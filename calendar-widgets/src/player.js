// The players of the shell, with a progress bar. They know their position, which the
// lyrics need too.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

import {Drop} from './drop.js';
import {Timers, call, column, cover, decode, iconButton, isCancelled, label, row, scaleFactor, toContent} from './util.js';

const PATH = '/org/mpris/MediaPlayer2';
const IFACE = 'org.mpris.MediaPlayer2.Player';
// The icons of GNOME have none for this
const ownIcon = name => new Gio.FileIcon({
    file: Gio.File.new_for_uri(import.meta.url).get_parent().resolve_relative_path(`icons/${name}-symbolic.svg`),
});
const CAST = ownIcon('cast');
const HEART = ownIcon('heart'), NO_HEART = ownIcon('heart-outline');
const COVER = 56, ROUND = 7, ROUND_BIG = 12; // pixels
const LEAST = 150; // room for the list of devices
const HOVER_IN = 500, HOVER_OUT = 300;

// Where a player is in its song. Players only tell about jumps, so the time in between is counted here.
export class Playback {
    constructor(player, onChanged) {
        this.player = player;
        this._onChanged = onChanged;
        this._timers = new Timers();
        this._base = 0;
        this._since = GLib.get_monotonic_time();
        player.connectObject('changed', () => this._sync(), this);
        this._seeked = Gio.DBus.session.signal_subscribe(player._busName, IFACE, 'Seeked', PATH, null,
            Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _n, params) => {
                this._setPosition(Number(params.deepUnpack()[0]));
                this._onChanged(this);
            });
        this._sync();
    }

    get name() {
        return this.player._busName.replace('org.mpris.MediaPlayer2.', '');
    }

    get playing() {
        return this.player.status === 'Playing';
    }

    get _metadata() {
        return this.player._playerProxy?.Metadata ?? {};
    }

    get album() {
        return this._metadata['xesam:album']?.deepUnpack() ?? '';
    }

    get trackId() {
        return this._metadata['mpris:trackid']?.deepUnpack() ?? '';
    }

    changed() {
        this._onChanged(this);
    }

    get length() { // in milliseconds
        return Number(this._metadata['mpris:length']?.deepUnpack() ?? 0) / 1000;
    }

    get position() { // in milliseconds
        const passed = this._playing ? GLib.get_monotonic_time() - this._since : 0;
        const position = (this._base + passed) / 1000;
        return this.length ? Math.min(position, this.length) : position;
    }

    get song() {
        return this.player.trackTitle ? `${this.player.trackTitle}\n${this.player.trackArtists}` : '';
    }

    _setPosition(us) {
        this._base = us;
        this._since = GLib.get_monotonic_time();
        this._playing = this.playing;
    }

    _sync() {
        if (!this.player._playerProxy)
            return;
        // Keep counting from here until the answer is there
        this._setPosition(this._song === this.song ? this.position * 1000 : 0);
        this._song = this.song;
        this._ask();
        // Some players still tell the position of the last song right after a change
        this._timers.set('ask', 1500, () => this._ask());
        this._onChanged(this);
    }

    _ask() {
        Gio.DBus.session.call(this.player._busName, PATH, 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [IFACE, 'Position']), null, Gio.DBusCallFlags.NO_AUTO_START, 2000, null,
            (bus, result) => {
                try {
                    const position = Number(bus.call_finish(result).recursiveUnpack()[0]);
                    if (this._destroyed)
                        return;
                    this._setPosition(position);
                    this._onChanged(this);
                } catch {
                    // The player does not tell
                }
            });
    }

    seek(ms) {
        const id = this._metadata['mpris:trackid']?.deepUnpack();
        if (!id)
            return;
        this._setPosition(ms * 1000);
        Gio.DBus.session.call(this.player._busName, PATH, IFACE, 'SetPosition',
            new GLib.Variant('(ox)', [id, Math.round(ms * 1000)]), null, Gio.DBusCallFlags.NONE, 2000, null, null);
        this._onChanged(this);
    }

    destroy() {
        this._destroyed = true;
        this._timers.clearAll();
        this.player.disconnectObject(this);
        Gio.DBus.session.signal_unsubscribe(this._seeked);
    }
}

// The other devices of the app that plays
class DeviceList {
    constructor(card, playback, service, {onFold, onMoved}) {
        this._drop = new Drop(card, 'cw-targets');
        this._onMoved = onMoved;
        this._playback = playback;
        this._service = service;
        this._onFold = onFold;
        this._timers = new Timers();
        this.actor = this._drop.actor;
        this._rows = new Map();
        this.actor.add_child(label(`Play on · ${service.title}`, 'cw-dim'));
        this._list = column({style_class: 'cw-target-list'});
        this.actor.add_child(this._list);
        this._message = label('', 'cw-dim', {visible: false, x_expand: true});
        this._message.clutter_text.set({line_wrap: true, ellipsize: Pango.EllipsizeMode.NONE});
        this.actor.add_child(this._message);
    }

    get unfolded() {
        return !!this._drop.isOpen;
    }

    unfold() {
        this._drop.open(LEAST);
        this._forget = this._drop.onOutside(() => this.fold());
        this._say(this._rows.size ? '' : 'Looking for devices…');
        this._refresh();
    }

    fold(animate = true) {
        if (!this.unfolded)
            return;
        this._forget();
        this._timers.clearAll();
        this._drop.close(animate);
        this._onFold();
    }

    _say(text) {
        if (this._destroyed)
            return;
        this._message.text = text;
        this._message.visible = text !== '';
        this._drop.fit();
    }

    async _refresh(keep = '') {
        try {
            const devices = await this._service.devices(this._playback);
            if (this._destroyed || !this.unfolded)
                return;
            this._fill(devices);
            this._say(keep || (devices.some(d => !d.here) ? '' : `No other device is online. ${this._service.hint}`));
        } catch (e) {
            if (isCancelled(e))
                return;
            console.warn(`[calendar-widgets] ${this._service.title}: ${e.message}`);
            this._say(keep || this._service.explain(e));
        }
    }

    _fill(devices) {
        const stateOf = device => device.active ? device.playing ? 'Playing' : 'Paused' : '';
        // The same devices keep their rows, so that nothing blinks
        if ([...this._rows.keys()].join() === devices.map(d => d.id).join()) {
            devices.forEach(device => {
                const known = this._rows.get(device.id);
                Object.assign(known.device, device);
                known.state.text = stateOf(device);
                known.button.checked = device.active;
            });
            return;
        }
        this._list.destroy_all_children();
        this._rows.clear();
        for (const device of devices) {
            const line = row();
            const name = label(device.here ? 'This computer' : device.name, '', {x_expand: true});
            name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            const state = label(stateOf(device), 'cw-smaller');
            line.add_child(name);
            line.add_child(state);
            const button = new St.Button({
                style_class: 'cw-target', child: line, can_focus: true, x_expand: true,
                checked: device.active, accessible_name: name.text,
            });
            button.connect('clicked', () => {
                if (!device.active && !this._moving)
                    this._move(device, name.text, state);
            });
            this._list.add_child(button);
            this._rows.set(device.id, {device, state, button});
        }
    }

    async _move(device, name, state) {
        this._moving = true;
        this._say('');
        state.text = 'Moving…';
        let problem = '';
        try {
            await this._service.move(device, this._playback);
        } catch (e) {
            if (isCancelled(e))
                return;
            console.warn(`[calendar-widgets] ${this._service.title}: ${e.message}`);
            problem = this._service.explain(e, name);
        }
        this._moving = false;
        if (!problem)
            this._onMoved();
        if (this._destroyed || !this.unfolded)
            return;
        state.text = '';
        // It can take a moment until the servers tell the new device
        this._timers.set('refresh', problem ? 0 : 700, () => this._refresh(problem));
    }

    destroy() {
        if (this.unfolded)
            this._forget();
        this._destroyed = true;
        this._timers.clearAll();
        this._drop.destroy();
    }
}

const clock = ms => {
    const s = Math.floor(ms / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export class PlayerCard {
    // connect knows the other devices of the apps, and is optional. A plain card is for other menus
    // than that of the calendar, over which the large cover floats.
    constructor(playback, connect, {settings, onMoved, onOpen, plain = false}) {
        this._plain = plain;
        this._onMoved = onMoved;
        this._playback = playback;
        this._settings = settings;
        this._connect = connect;
        const {player} = playback;
        this._timers = new Timers();
        this.actor = column({style_class: 'cw-card cw-player'});

        // Under the pointer, or after a click on it, the cover glides out large
        this._drop = new Drop(this.actor, 'cw-cover-drop', true);
        this._bigCover = new St.Widget({x_align: Clutter.ActorAlign.CENTER});
        this._drop.actor.add_child(this._bigCover);
        this.actor.reactive = true;
        this.actor.track_hover = true;
        [this.actor, this._drop.actor].forEach(a => a.connect('notify::hover', () => this._hovered()));
        const top = row({style_class: 'cw-player-top'});
        this._cover = new St.Bin({style: `width: ${COVER}px; height: ${COVER}px;`});
        this._small = new St.Button({child: this._cover, can_focus: true, accessible_name: 'Show the cover large'});
        this._small.reactive = !plain;
        this._small.connect('clicked', () => this._drop.isOpen ? this._hideCover() : this._showCover());
        top.add_child(this._small);
        const texts = column({y_align: Clutter.ActorAlign.CENTER});
        this._app = label('', 'cw-dim');
        this._title = label('', 'cw-bold');
        this._artist = label('');
        for (const text of [this._app, this._title, this._artist]) {
            text.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            texts.add_child(text);
        }
        const open = new St.Button({x_expand: true, can_focus: true, accessible_name: 'Open the player'});
        open.child = texts;
        open.connect('clicked', () => {
            player.raise();
            Main.panel.closeCalendar();
            onOpen?.();
        });
        top.add_child(open);
        this._previous = iconButton('media-skip-backward-symbolic', 'Previous', 'cw-flat-button', () => player.previous());
        this._play = iconButton('media-playback-start-symbolic', 'Play or pause', 'cw-accent-button', () => player.playPause());
        this._next = iconButton('media-skip-forward-symbolic', 'Next', 'cw-flat-button', () => player.next());
        this._controls = row({x_expand: false, style_class: 'cw-controls'});
        [this._previous, this._play, this._next].forEach(b => this._controls.add_child(b));
        top.add_child(this._controls);
        this._elsewhere = iconButton(CAST, 'Play on another device', 'cw-flat-button cw-elsewhere', () => {
            if (this._askToSignIn())
                return;
            if (this._devices.unfolded) {
                this._devices.fold();
            } else {
                this._hideCover();
                this._elsewhere.checked = true;
                this._devices.unfold();
            }
        });
        this._elsewhere.hide();
        this._lyrics = iconButton('media-view-subtitles-symbolic', 'Lyrics in the top bar', 'cw-flat-button cw-elsewhere',
            () => settings.set_boolean('show-lyrics', !settings.get_boolean('show-lyrics')));
        this._lyrics.hide();
        const showLyrics = () => (this._lyrics.checked = settings.get_boolean('show-lyrics'));
        this._lyricsId = settings.connect('changed::show-lyrics', showLyrics);
        showLyrics();
        this._extras = new St.BoxLayout({y_align: Clutter.ActorAlign.CENTER});
        this._extras.add_child(this._lyrics);
        this._extras.add_child(this._elsewhere);
        top.add_child(this._extras);
        this._top = top;
        this.actor.add_child(top);

        this._bar = row({style_class: 'cw-progress'});
        this._elapsed = label('', 'cw-dim cw-numbers');
        this._length = label('', 'cw-dim cw-numbers');
        this._slider = new Slider(0);
        this._slider.set({x_expand: true, y_align: Clutter.ActorAlign.CENTER, accessible_name: 'Position'});
        this._slider.connect('drag-begin', () => (this._dragging = true));
        this._slider.connect('drag-end', () => {
            this._dragging = false;
            playback.seek(this._slider.value * playback.length);
        });
        this._slider.connect('notify::value', () => {
            if (this._ours)
                return;
            // Moved with the keyboard or the wheel
            if (!this._dragging)
                playback.seek(this._slider.value * playback.length);
        });
        this._heart = iconButton(NO_HEART, 'Favourite', 'cw-flat-button cw-heart', () => {
            if (!this._askToSignIn())
                connect.toggleFavourite(playback);
        });
        this._heart.hide();
        [this._elapsed, this._slider, this._length, this._heart].forEach(a => this._bar.add_child(a));
        this.actor.add_child(this._bar);
        this.actor.connect('notify::mapped', () => {
            if (!this.actor.mapped) {
                this._devices?.fold(false);
                this._hideCover(false);
            }
            this.update();
        });
        this._connect?.watch(this, () => this._findDevices());
        this._findDevices();
        this.update();
    }

    // The button is only there when the app is set up in the preferences
    _findDevices() {
        this._devices?.destroy();
        this._devices = null;
        this._elsewhere.checked = false;
        this._showHeart();
        // The list of a plain card would be in the wrong menu
        const service = this._plain ? null : this._connect?.serviceFor(this._playback) ?? null;
        const missing = !!this._connect?.missingFor(this._playback);
        this._elsewhere.visible = service !== null || (missing && !this._plain);
        [this._elsewhere, this._heart].forEach(b => (b.opacity = missing ? 110 : 255));
        if (service) {
            this._devices = new DeviceList(this.actor, this._playback, service, {
                onFold: () => (this._elsewhere.checked = false),
                onMoved: () => this._onMoved?.(),
            });
        }
    }

    // In the narrow column the buttons go beside the progress bar, so that the title has room
    setNarrow(narrow) {
        this._controls.get_parent().remove_child(this._controls);
        if (narrow)
            this._bar.insert_child_at_index(this._controls, 0);
        else
            this._top.insert_child_below(this._controls, this._extras);
        this._extras.orientation = narrow ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL;
        this._length.visible = !narrow;
        this._narrow = narrow;
        this.update();
    }

    // Whether there can be lyrics for this player
    setLyrics(possible) {
        this._lyrics.visible = possible;
    }

    _hovered() {
        if (!this.actor.hover && !this._drop.actor.hover)
            this._timers.set('hover', HOVER_OUT, () => this._hideCover());
        else if (this._drop.isOpen)
            this._timers.clear('hover');
        else
            this._timers.set('hover', HOVER_IN, () => this._showCover());
    }

    _showCover() {
        if (this._plain || !this._art || !this.actor.mapped || this._dragging || this._devices?.unfolded || this._drop.isOpen)
            return;
        this._drop.open(this.actor.width);
        this._fillCover();
    }

    _fillCover() {
        const node = this._drop.actor.get_theme_node();
        const [left, right, top, bottom] = [St.Side.LEFT, St.Side.RIGHT, St.Side.TOP, St.Side.BOTTOM].map(s => node.get_border_width(s));
        const size = Math.min(this.actor.width - node.get_horizontal_padding() - left - right,
            this._drop.room - node.get_vertical_padding() - top - bottom);
        // Not every picture is a square, that of a video for example
        const {width, height} = this._art;
        const scale = size / Math.max(width, height);
        const [w, h] = [width, height].map(side => Math.max(1, Math.round(side * scale)));
        this._bigCover.content = toContent(cover(this._art, w, h), ROUND_BIG * scaleFactor());
        this._bigCover.set_size(w, h);
        this._drop.fit();
    }

    _hideCover(animate = true) {
        this._timers.clear('hover');
        this._drop.close(animate);
    }

    // The old one stays until the new one is there
    async _loadCover(url) {
        let art = null;
        try {
            if (url)
                art = await decode((await call(Gio.File.new_for_uri(url), 'load_bytes_async', 'load_bytes_finish', null))[0]);
        } finally {
            if (!this._destroyed && url === this._coverUrl) {
                this._art = art;
                const size = COVER * scaleFactor();
                this._cover.child = art ? null : new St.Icon({icon_name: 'audio-x-generic-symbolic', icon_size: COVER});
                this._cover.content = art && toContent(cover(art, size, size), ROUND * scaleFactor());
                if (this._drop.isOpen)
                    art ? this._fillCover() : this._hideCover();
            }
        }
    }

    // Grey buttons tell what they need
    _askToSignIn() {
        const app = this._connect?.missingFor(this._playback);
        if (!app)
            return false;
        Main.notify(`Sign in to ${app} first`, 'Favourites and other devices need it. The settings have it under Players.');
        Main.panel.closeCalendar();
        Main.extensionManager.openExtensionPrefs('calendar-widgets@local', '', {});
        return true;
    }

    _showHeart() {
        const {favourite, song} = this._playback;
        this._heart.visible = (!!favourite?.id && favourite.song === song) || !!this._connect?.missingFor(this._playback);
        this._heart.checked = !!favourite?.on;
        this._heart.child.gicon = favourite?.on ? HEART : NO_HEART;
        if (this.actor.mapped)
            this._connect?.loadFavourite(this._playback);
    }

    update() {
        const {player} = this._playback;
        if (!player._playerProxy)
            return;
        this._app.text = player.source.title ?? '';
        this._title.text = player.trackTitle ?? '';
        this._artist.text = (player.trackArtists ?? []).join(', ');
        if (this._coverUrl !== player.trackCoverUrl) {
            this._coverUrl = player.trackCoverUrl;
            this._loadCover(this._coverUrl).catch(e => console.warn(`[calendar-widgets] cover: ${e.message}`));
        }
        this._play.child.icon_name = `media-playback-${this._playback.playing ? 'pause' : 'start'}-symbolic`;
        this._previous.reactive = !!player.canGoPrevious;
        this._next.reactive = !!player.canGoNext;
        this._showHeart();
        const timed = this._playback.length > 0;
        this._bar.visible = timed || this._narrow || this._heart.visible;
        [this._elapsed, this._slider].forEach(a => (a.visible = timed));
        this._tick();
    }

    _tick() {
        const {position, length, playing} = this._playback;
        if (length > 0 && !this._dragging) {
            this._ours = true;
            this._slider.value = position / length;
            this._ours = false;
            this._elapsed.text = clock(position);
            this._length.text = clock(length);
        }
        if (playing && this.actor.mapped)
            this._timers.set('tick', 1000 - position % 1000, () => this._tick());
        else
            this._timers.clear('tick');
    }

    destroy() {
        this._destroyed = true;
        this._settings.disconnect(this._lyricsId);
        this._connect?.unwatch(this);
        this._devices?.destroy();
        this._timers.clearAll();
        this._drop.destroy();
        this.actor.destroy();
    }
}
