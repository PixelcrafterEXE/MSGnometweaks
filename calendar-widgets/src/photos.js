// Slideshow of an album in Immich
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Swipe} from './swipe.js';
import {Timers, cover, decode, iconButton, isCancelled, scaleFactor, secret, toContent} from './util.js';

const RADIUS = 12;
const GAP = 12; // between two photos while they are swiped
const FRESH = 60 * 60 * 1e6;
const RETRY = [2, 60]; // seconds until the first try after a failure, and at most

export class Photos {
    // plain: without the buttons and the link
    // memory: what the widget knew before the screen was locked
    constructor(settings, http, plain = false, memory = {}) {
        this._settings = settings;
        this._http = http;
        this._memory = memory;
        this._timers = new Timers();
        this._assets = [];
        this._index = 0; // of the photo that is wanted
        this._at = 0; // and of the one that is shown
        this._near = new Map(); // that one and its neighbours, by their id
        this._fits = true;
        this.actor = new St.Widget({
            style_class: 'cw-photo', layout_manager: new Clutter.BinLayout(), reactive: true, track_hover: !plain,
            x_expand: true, y_expand: true, visible: false,
        });
        // Each picture lies in the middle, also while the frame changes its height. The frame must not
        // take its size from them.
        this._pictures = new St.Widget({
            layout_manager: new Clutter.FixedLayout(), clip_to_allocation: true, x_expand: true, y_expand: true,
            min_width: 0, natural_width: 0, min_height: 0, natural_height: 0,
        });
        if (plain) {
            this.actor.add_child(this._pictures);
        } else {
            const open = new St.Button({x_expand: true, y_expand: true, child: this._pictures, accessible_name: 'Open the photo in Immich'});
            open.connect('clicked', () => this._open());
            this.actor.add_child(open);
        }

        this._arrows = (plain ? [] : [['go-previous-symbolic', 'Previous photo', -1, Clutter.ActorAlign.START],
            ['go-next-symbolic', 'Next photo', 1, Clutter.ActorAlign.END]]).map(([icon, name, by, align]) => {
            const button = iconButton(icon, name, 'cw-photo-arrow', () => this._go(by));
            button.set({x_align: align, y_align: Clutter.ActorAlign.CENTER, x_expand: true, y_expand: true, opacity: 0});
            button.connect('key-focus-in', () => this._showArrows());
            button.connect('key-focus-out', () => this._showArrows());
            this.actor.add_child(button);
            return button;
        });
        this.actor.connect('notify::hover', () => this._showArrows());
        this._swipe = new Swipe(this.actor, {
            onBegin: () => this._beginSwipe(),
            onUpdate: progress => this._moveSwipe(progress),
            onEnd: (duration, progress) => this._endSwipe(duration, progress),
        });
        this.actor.connect('notify::allocation', () => this._resized());
        this._settingIds = ['immich-url', 'immich-album', 'secrets-changed'].map(key =>
            settings.connect(`changed::${key}`, () => {
                this._listed = null;
                this._key = null;
                delete memory.pixbuf;
                this._near.clear();
                if (this._isOpen)
                    this.opened();
            }));
        if (memory.pixbuf) {
            this._assets = memory.assets;
            this._listed = memory.listed;
            this._index = this._at = memory.index;
            this._near.set(this._assets[this._at], Promise.resolve(memory.pixbuf));
            this._shown = true;
            this._add(memory.pixbuf);
            this.ready = true;
        }
    }

    // The menu starts with a photo. Without a network, the one from before stays.
    preload() {
        if (!this._isOpen && !this._shown)
            this._start().catch(e => isCancelled(e) || console.warn(`[calendar-widgets] Immich: ${e.message}`));
    }

    // Whether there is a photo to show
    get ready() {
        return this._ready ?? false;
    }

    set ready(ready) {
        if (this._destroyed)
            return;
        this._ready = ready;
        this.actor.visible = ready && this._fits;
        this.onReady?.();
    }

    // Height by width of the picture that is shown
    get shape() {
        return this._shape ?? 1;
    }

    get fits() {
        return this._fits ?? false;
    }

    // Whether the menu has room for it
    set fits(fits) {
        this._fits = fits;
        this.actor.visible = this.ready && fits;
    }

    get _url() {
        return this._settings.get_string('immich-url');
    }

    _showArrows() {
        const shown = this.actor.hover || this._arrows.some(a => a.has_key_focus());
        this._arrows.forEach(a => a.ease({opacity: shown ? 255 : 0, duration: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD}));
    }

    opened() {
        this._retry = RETRY[0];
        this._try();
    }

    _try() {
        this._isOpen = true;
        this._timers.clear('retry');
        this._start().catch(e => {
            if (isCancelled(e) || this._destroyed)
                return;
            // Not at home, for example
            console.warn(`[calendar-widgets] Immich: ${e.message}`);
            this.ready = false;
            this._listed = null;
            // After the computer wakes up, the network takes a few seconds
            if (this._isOpen) {
                this._timers.set('retry', this._retry * 1000, () => this._try());
                this._retry = Math.min(this._retry * 2, RETRY[1]);
            }
        });
    }

    closed() {
        this._isOpen = false;
        this._timers.clear('next');
        this._timers.clear('retry');
    }

    async _start() {
        const album = this._settings.get_string('immich-album');
        if (!this._url || !album) {
            this.ready = false;
            return;
        }
        this._key ??= await secret('immich');
        if (!this._key || this._destroyed) {
            this.ready = false;
            return;
        }
        if (!this._listed || GLib.get_monotonic_time() - this._listed > FRESH) {
            const assets = await this._list(album);
            if (this._destroyed)
                return;
            this._assets = assets;
            this._listed = GLib.get_monotonic_time();
            this._index = 0;
            this._near.clear();
            this._shown = false;
        }
        if (!this._assets.length) {
            this.ready = false;
            return;
        }
        this.ready = true;
        if (this._shown)
            this._schedule();
        else
            await this._show(this._index);
    }

    async _list(album) {
        const ids = [];
        for (let page = 1; page;) {
            const {assets} = await this._http.json(`${this._url}/api/search/metadata`, {
                method: 'POST', headers: {'x-api-key': this._key}, body: {albumIds: [album], type: 'IMAGE', size: 1000, page},
            });
            ids.push(...assets.items.map(a => a.id));
            page = Number(assets.nextPage) || 0;
        }
        for (let i = ids.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [ids[i], ids[j]] = [ids[j], ids[i]];
        }
        return ids;
    }

    _go(by) {
        this._settle();
        const index = (this._index + by + this._assets.length) % this._assets.length;
        this._show(index).catch(e => {
            if (isCancelled(e) || this._destroyed)
                return;
            console.warn(`[calendar-widgets] Immich: ${e.message}`);
            this._schedule();
        });
    }

    // Cropped and turned as in Immich, which else sends the original
    _load(index) {
        const id = this._assets[index];
        if (!this._near.has(id)) {
            const picture = this._http.bytes(`${this._url}/api/assets/${id}/thumbnail?size=preview&edited=true`,
                {headers: {'x-api-key': this._key}}).then(decode);
            this._near.set(id, picture);
            picture.catch(() => this._near.get(id) === picture && this._near.delete(id));
        }
        return this._near.get(id);
    }

    _beside(by) {
        return (this._at + by + this._assets.length) % this._assets.length;
    }

    async _show(index) {
        this._index = index;
        this._timers.clear('next');
        this._settle();
        const run = this._run = {};
        const pixbuf = await this._load(index);
        if (this._destroyed || run !== this._run)
            return;
        this._add(pixbuf);
        this._arrived(index, pixbuf);
    }

    _arrived(index, pixbuf) {
        this._shown = true;
        this._index = this._at = index;
        Object.assign(this._memory, {pixbuf, index, assets: this._assets, listed: this._listed});
        const near = [-1, 0, 1].map(by => this._assets[this._beside(by)]);
        [...this._near.keys()].filter(id => !near.includes(id)).forEach(id => this._near.delete(id));
        // Comes next anyway, and is there for a swipe
        if (this._isOpen && this._assets.length > 1)
            this._load(this._beside(1)).catch(() => {});
        this._schedule();
    }

    // The photos follow the finger. Returns how far it is to the next one.
    _beginSwipe() {
        if (!this._shown || this._assets.length < 2 || !this._pictures.get_n_children())
            return 0;
        this._settle();
        this._timers.clear('next');
        // One that was about to come would replace those under the finger
        this._run = null;
        this._index = this._at;
        this._still(this._pictures.get_last_child());
        this._swiped = {current: this._pictures.get_last_child(), side: 0, next: null, progress: 0};
        return this._pictures.width + GAP;
    }

    // Without what is still fading
    _still(picture) {
        picture.remove_transition('opacity');
        picture.opacity = 255;
        this._pictures.get_children().filter(p => p !== picture).forEach(p => p.destroy());
    }

    _moveSwipe(progress) {
        const swiped = this._swiped;
        if (!swiped)
            return;
        swiped.progress = progress;
        const side = Math.sign(progress);
        if (side && side !== swiped.side) {
            swiped.side = side;
            swiped.next?.destroy();
            swiped.next = swiped.pixbuf = null;
            this._load(this._beside(side)).then(pixbuf => {
                if (this._destroyed || swiped !== this._swiped || side !== swiped.side || swiped.next)
                    return;
                swiped.pixbuf = pixbuf;
                swiped.next = this._picture(pixbuf);
                this._pictures.add_child(swiped.next);
                this._placeSwipe();
            }).catch(e => isCancelled(e) || console.warn(`[calendar-widgets] Immich: ${e.message}`));
        }
        this._placeSwipe();
    }

    _placeSwipe() {
        const {current, next, side, progress, ending} = this._swiped;
        const page = this._pictures.width + GAP;
        if (ending) {
            // It came while the one before was gliding away
            if (next)
                next.translation_x = (side - ending.progress) * page;
            return;
        }
        current.translation_x = -progress * page;
        if (next)
            next.translation_x = (side - progress) * page;
    }

    _endSwipe(duration, progress) {
        const swiped = this._swiped;
        if (!swiped)
            return;
        const page = this._pictures.width + GAP;
        const how = {duration, mode: Clutter.AnimationMode.EASE_OUT_CUBIC};
        swiped.ending = {progress};
        swiped.next?.ease({translation_x: (swiped.side - progress) * page, ...how});
        swiped.current.ease({translation_x: -progress * page, ...how, onStopped: () => this._settle(swiped)});
    }

    // Ends a swipe, wherever it is
    _settle(swiped = this._swiped) {
        if (!swiped || swiped !== this._swiped || this._destroyed)
            return;
        this._swiped = null;
        const {current, next, pixbuf, ending} = swiped;
        const by = ending?.progress ?? 0;
        const [stays, goes] = by && next ? [next, current] : [current, next];
        stays.remove_transition('translation-x');
        stays.translation_x = by && !next ? -by * (this._pictures.width + GAP) : 0;
        goes?.destroy();
        if (!by) {
            this._schedule();
            return;
        }
        const index = this._beside(by);
        if (!next) {
            this._go(by); // not loaded yet, so it fades in when it is
            return;
        }
        this._arrived(index, pixbuf);
        this._shape = pixbuf.get_height() / pixbuf.get_width();
        this.onReady?.();
    }

    _schedule() {
        if (this._isOpen && this._assets.length > 1)
            this._timers.set('next', this._settings.get_int('slideshow-seconds') * 1000, () => this._go(1));
    }

    // Cuts the pictures anew while the new size is laid out. Even a frame later, the old ones would
    // be seen stretched.
    _resized() {
        // The picture has the final size before the frame around it does
        const picture = this._pictures.get_last_child();
        if (picture && !this.actor.get_transition('height')) {
            this._fill(picture, ...this.actor.allocation.get_size());
            picture.y = 0;
        }
    }

    // With the next picture, the height may change
    resize(width, height, animate = true) {
        if (this._height === height)
            return;
        this._height = height;
        this.actor.y_expand = false;
        this.actor.remove_transition('height');
        if (!animate || !this.actor.mapped || !this.actor.has_allocation()) {
            this.actor.height = height;
            return;
        }
        const now = this.actor.height;
        const how = {duration: 250, mode: Clutter.AnimationMode.EASE_OUT_QUAD};
        const next = this._pictures.get_last_child();
        this._pictures.get_children().forEach(picture => {
            if (picture === next) {
                this._fill(picture, width, height);
                picture.y = (now - height) / 2;
            }
            // Those that fade grow with the frame, or it would be empty around them
            const scale = picture === next ? 1 : Math.max(1, height / picture.height * 1.01);
            picture.ease({y: (height - picture.height) / 2, scale_x: scale, scale_y: scale, ...how});
        });
        this.actor.ease({
            height, ...how, onComplete: () => this._resized(),
        });
    }

    _fill(picture, ...size) {
        const [width, height] = size.map(Math.round);
        if (width < 1 || height < 1 || picture._size === `${width}x${height}`)
            return;
        picture._size = `${width}x${height}`;
        picture.set_size(width, height);
        picture.content = toContent(cover(picture._pixbuf, width, height), RADIUS * scaleFactor());
    }

    _picture(pixbuf) {
        const picture = new St.Widget();
        picture.set_pivot_point(0.5, 0.5);
        picture._pixbuf = pixbuf;
        this._fill(picture, ...this.actor.allocation.get_size());
        return picture;
    }

    // Fades a new photo in over the one before
    _add(pixbuf) {
        const picture = this._picture(pixbuf);
        picture.opacity = 0;
        this._shape = pixbuf.get_height() / pixbuf.get_width();
        this._pictures.add_child(picture);
        this.onReady?.();
        picture.ease({
            opacity: 255, duration: 500, mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
            onComplete: () => {
                while (this._pictures.get_first_child() !== picture)
                    this._pictures.get_first_child().destroy();
            },
        });
    }

    _open() {
        if (!this._assets.length)
            return;
        Gio.AppInfo.launch_default_for_uri(`${this._url}/photos/${this._assets[this._at]}`,
            global.create_app_launch_context(0, -1));
        Main.panel.closeCalendar();
    }

    destroy() {
        this._destroyed = true;
        this._timers.clearAll();
        this._swipe.destroy();
        this._settingIds.forEach(id => this._settings.disconnect(id));
        this.actor.destroy();
    }
}
