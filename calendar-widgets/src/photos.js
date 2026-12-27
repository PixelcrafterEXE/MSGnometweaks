// Slideshow of an album in Immich
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Timers, cover, decode, iconButton, isCancelled, scaleFactor, secret, toContent} from './util.js';

const RADIUS = 12;
const FRESH = 60 * 60 * 1e6;

export class Photos {
    constructor(settings, http) {
        this._settings = settings;
        this._http = http;
        this._timers = new Timers();
        this._assets = [];
        this._index = 0;
        this._fits = true;
        this.actor = new St.Widget({
            style_class: 'cw-photo', layout_manager: new Clutter.BinLayout(), reactive: true, track_hover: true,
            x_expand: true, y_expand: true, visible: false,
        });
        this._pictures = new St.Widget({layout_manager: new Clutter.BinLayout(), x_expand: true, y_expand: true});
        const open = new St.Button({x_expand: true, y_expand: true, child: this._pictures, accessible_name: 'Open the photo in Immich'});
        open.connect('clicked', () => this._open());
        this.actor.add_child(open);

        this._arrows = [['go-previous-symbolic', 'Previous photo', -1, Clutter.ActorAlign.START],
            ['go-next-symbolic', 'Next photo', 1, Clutter.ActorAlign.END]].map(([icon, name, by, align]) => {
            const button = iconButton(icon, name, 'cw-photo-arrow', () => this._go(by));
            button.set({x_align: align, y_align: Clutter.ActorAlign.CENTER, x_expand: true, y_expand: true, opacity: 0});
            button.connect('key-focus-in', () => this._showArrows());
            button.connect('key-focus-out', () => this._showArrows());
            this.actor.add_child(button);
            return button;
        });
        this.actor.connect('notify::hover', () => this._showArrows());
        this.actor.connect('notify::allocation', () => this._resized());
        this._settingIds = ['immich-url', 'immich-album', 'secrets-changed'].map(key =>
            settings.connect(`changed::${key}`, () => {
                this._listed = null;
                this._key = null;
                if (this._isOpen)
                    this.opened();
            }));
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
        this._isOpen = true;
        this._start().catch(e => {
            if (isCancelled(e) || this._destroyed)
                return;
            // Not at home, for example
            console.warn(`[calendar-widgets] Immich: ${e.message}`);
            this.ready = false;
            this._listed = null;
        });
    }

    closed() {
        this._isOpen = false;
        this._timers.clear('next');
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
        const index = (this._index + by + this._assets.length) % this._assets.length;
        this._show(index).catch(e => {
            if (isCancelled(e) || this._destroyed)
                return;
            console.warn(`[calendar-widgets] Immich: ${e.message}`);
            this._schedule();
        });
    }

    async _show(index) {
        this._index = index;
        this._timers.clear('next');
        // Cropped and turned as in Immich, which else sends the original
        const bytes = await this._http.bytes(`${this._url}/api/assets/${this._assets[index]}/thumbnail?size=preview&edited=true`,
            {headers: {'x-api-key': this._key}});
        if (this._destroyed || index !== this._index)
            return;
        const pixbuf = await decode(bytes);
        if (this._destroyed || index !== this._index)
            return;
        this._shown = true;
        this._add(pixbuf);
        this._schedule();
    }

    _schedule() {
        if (this._isOpen && this._assets.length > 1)
            this._timers.set('next', this._settings.get_int('slideshow-seconds') * 1000, () => this._go(1));
    }

    // Cuts the pictures anew while the new size is laid out. Even a frame later, the old ones would
    // be seen stretched.
    _resized() {
        this._pictures.get_children().forEach(picture => this._fill(picture));
    }

    _fill(picture) {
        const [width, height] = this.actor.allocation.get_size().map(Math.round);
        if (width < 1 || height < 1 || picture._size === `${width}x${height}`)
            return;
        picture._size = `${width}x${height}`;
        picture.content = toContent(cover(picture._pixbuf, width, height), RADIUS * scaleFactor());
    }

    // Fades a new photo in over the one before
    _add(pixbuf) {
        const picture = new St.Widget({x_expand: true, y_expand: true, opacity: 0});
        picture._pixbuf = pixbuf;
        this._fill(picture);
        this._pictures.add_child(picture);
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
        Gio.AppInfo.launch_default_for_uri(`${this._url}/photos/${this._assets[this._index]}`,
            global.create_app_launch_context(0, -1));
        Main.panel.closeCalendar();
    }

    destroy() {
        this._destroyed = true;
        this._timers.clearAll();
        this._settingIds.forEach(id => this._settings.disconnect(id));
        this.actor.destroy();
    }
}
