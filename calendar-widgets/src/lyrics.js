// Lyrics that run through the left of the top bar, in time with the song. A click shows all lines below it.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Glass} from './glass.js';
import {PlayerCard} from './player.js';
import {Timers, column, isCancelled, label, query, row, scaleFactor} from './util.js';

const API = 'https://lrclib.net/api';
const LEAD = 56; // the line being sung starts here, so that its words stay readable for a moment
const GAP = 28;
const READ = 4000; // milliseconds
const LEAST = 340;
const FRAME = 33; // milliseconds between two steps of the strip. More of them can't be seen, but take twice the energy.
const GLIDE = 400;

export function parse(lrc) {
    const lines = [];
    for (const text of lrc.split('\n')) {
        const times = [...text.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
        const words = text.replace(/\[[^\]]*\]|<\d+:[\d.]+>/g, '').trim() || '♪';
        times.forEach(([, min, sec]) => lines.push({time: (min * 60 + Number(sec)) * 1000, text: words}));
    }
    return lines.sort((a, b) => a.time - b.time);
}

// Spotify doesn't tell the name of its desktop file when a launcher has installed it, but its windows do
function appIcon(player) {
    const app = player.app ?? Shell.AppSystem.get_default().lookup_startup_wmclass(player.source?.title ?? '');
    return app?.get_icon() ?? new Gio.ThemedIcon({name: 'audio-x-generic-symbolic'});
}

// The player and all lines, one below the other. The one that is sung stays in the middle, and a click goes to a line.
class Sheet {
    constructor(source, settings, connect, onSeek) {
        this._connect = connect;
        this._onSeek = onSeek;
        this._settings = settings;
        this._timers = new Timers();
        this._menu = new PopupMenu.PopupMenu(source, 0.5, St.Side.TOP);
        this._source = source;
        this._menu.actor.hide();
        Main.uiGroup.add_child(this._menu.actor);
        this._manager = new PopupMenu.PopupMenuManager(source);
        this._manager.addMenu(this._menu);
        this._glass = settings.get_boolean('transparent-menus') ? new Glass(this._menu) : null;
        this._lines = column({style_class: 'cw-sheet-lines'});
        this._view = new St.ScrollView({
            style_class: 'cw-sheet vfade', hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.EXTERNAL,
            overlay_scrollbars: true, child: this._lines, x_expand: true,
        });
        this._box = column({style_class: 'cw-sheet-box'});
        this._box.add_child(this._view);
        this._menu.box.add_child(this._box);
        // Who scrolls wants to read elsewhere, so it doesn't follow the song for a moment
        this._view.connect('scroll-event', () => {
            this._view.vadjustment.remove_transition('value');
            this._reading = true;
            this._timers.set('follow', READ, () => {
                this._reading = false;
                this._follow(true);
            });
            return Clutter.EVENT_PROPAGATE;
        });
        this._menu.connect('open-state-changed', (_m, open) => {
            this._reading = false;
            if (open)
                this._timers.set('layout', 0, () => this._follow(false));
            else
                this._timers.clearAll();
        });
    }

    get isOpen() {
        return this._menu.isOpen;
    }

    // Both edges below those of the lyrics, if these are wide enough
    toggle() {
        if (!this.isOpen) {
            const frame = this._menu.box.get_theme_node().get_horizontal_padding() + this._box.get_theme_node().get_horizontal_padding();
            this._box.style = `width: ${Math.max(LEAST, Math.round((this._source.width - frame) / scaleFactor()))}px;`;
        }
        this._menu.toggle();
    }

    close() {
        this._menu.close();
    }

    set playback(playback) {
        if (playback !== this._playback) {
            this._playback = playback;
            this._card?.destroy();
            this._card = playback && new PlayerCard(playback, this._connect, {
                settings: this._settings, plain: true, onOpen: () => this.close(),
            });
            if (this._card)
                this._box.insert_child_at_index(this._card.actor, 0);
        }
        this._card?.update();
        if (!playback)
            this.close();
    }

    show(lines) {
        this._current = null;
        this._lines.destroy_all_children();
        this._buttons = lines.map(({time, text}) => {
            const words = label(text, 'cw-sheet-line', {x_expand: true});
            words.clutter_text.set({line_wrap: true, ellipsize: Pango.EllipsizeMode.NONE});
            const button = new St.Button({child: words, style_class: 'cw-sheet-button', can_focus: true, x_expand: true, accessible_name: text});
            button.connect('clicked', () => this._onSeek(time));
            this._lines.add_child(button);
            return button;
        });
        // It stays open meanwhile, because the lines of the next song may still come
        this._view.visible = lines.length > 0;
        if (this.isOpen)
            this._timers.set('layout', 0, () => this._follow(false));
    }

    set current(index) {
        if (index === this._current)
            return;
        this._buttons[this._current]?.remove_style_class_name('cw-sung');
        this._buttons[index]?.add_style_class_name('cw-sung');
        this._current = index;
        this._follow(true);
    }

    _follow(smooth) {
        if (!this.isOpen || this._reading)
            return;
        const button = this._buttons[Math.max(0, this._current ?? 0)];
        const {vadjustment} = this._view;
        if (!button || !vadjustment.page_size)
            return;
        const middle = button.allocation.y1 + button.height / 2 - vadjustment.page_size / 2;
        const value = Math.min(vadjustment.upper - vadjustment.page_size, Math.max(0, middle));
        vadjustment.remove_transition('value');
        if (smooth)
            vadjustment.ease(value, {duration: 350, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        else
            vadjustment.value = value;
    }

    destroy() {
        this._timers.clearAll();
        this._view.vadjustment.remove_transition('value');
        this._card?.destroy();
        this._glass?.destroy();
        this._menu.destroy();
    }
}

export class Lyrics {
    constructor(settings, http, connect, power) {
        this._settings = settings;
        this._power = power;
        this._http = http;
        this._timers = new Timers();
        this._lines = [];
        this._cache = GLib.build_filenamev([GLib.get_user_cache_dir(), 'calendar-widgets', 'lyrics']);

        this._strip = new St.BoxLayout({style_class: 'cw-lyrics-strip', y_align: Clutter.ActorAlign.CENTER});
        this._view = new St.ScrollView({
            style_class: 'cw-lyrics hfade',
            hscrollbar_policy: St.PolicyType.EXTERNAL,
            vscrollbar_policy: St.PolicyType.NEVER,
            enable_mouse_scrolling: false,
            y_align: Clutter.ActorAlign.CENTER,
            child: this._strip,
        });
        const content = row();
        this._icon = new St.Icon({style_class: 'cw-lyrics-icon', y_align: Clutter.ActorAlign.CENTER});
        content.add_child(this._icon);
        content.add_child(this._view);
        this.actor = new St.Button({
            style_class: 'panel-button cw-lyrics-button', child: content, visible: false, accessible_name: 'Lyrics',
        });
        this.actor.connect('clicked', () => this._sheet.toggle());
        this._sheet = new Sheet(this.actor, settings, connect, time => {
            this._playback?.seek(time);
            this._step();
        });
        this._view.hadjustment.connect('notify::upper', () => this._timers.set('layout', 0, () => this._step()));
        // Nothing moves while the top bar is hidden, behind a video for example
        this._view.connect('notify::mapped', () => !this._destroyed && this._timers.set('layout', 0, () => this._step()));
        Main.panel._leftBox.add_child(this.actor);
    }

    // The song that is on now, or null
    update(playback) {
        this._playback = playback;
        const song = playback?.song ?? '';
        this.actor.visible = song !== '';
        this._sheet.playback = song ? playback : null;
        if (playback && playback.player !== this._iconOf) {
            this._iconOf = playback.player;
            this._icon.gicon = appIcon(playback.player);
        }
        if (song !== this._song) {
            this._song = song;
            this._show([]);
            if (song)
                this._load(playback, song).catch(e => !isCancelled(e) && console.warn(`[calendar-widgets] lyrics: ${e.message}`));
        }
        this._step();
    }

    async _load(playback, song) {
        const {trackTitle: title, trackArtists: artists} = playback.player;
        const seconds = Math.round(playback.length / 1000);
        const id = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, `${song}\n${seconds}`, -1);
        const file = Gio.File.new_for_path(GLib.build_filenamev([this._cache, `${id}.lrc`]));
        let lrc = null;
        try {
            lrc = new TextDecoder().decode(GLib.file_get_contents(file.get_path())[1]);
        } catch {
            lrc = await this._fetch(title, artists[0] ?? '', playback.album, seconds);
            if (lrc) {
                GLib.mkdir_with_parents(this._cache, 0o700);
                GLib.file_set_contents(file.get_path(), lrc);
            }
        }
        // Another song by now
        if (this._destroyed || song !== this._song)
            return;
        this._show(lrc ? parse(lrc) : []);
        this._step();
    }

    async _fetch(title, artist, album, seconds) {
        const params = {track_name: title, artist_name: artist};
        try {
            const exact = await this._http.json(query(`${API}/get`,
                {...params, ...album && {album_name: album}, ...seconds && {duration: seconds}}));
            if (exact.syncedLyrics)
                return exact.syncedLyrics;
        } catch (e) {
            if (e.status !== 404)
                throw e;
        }
        const found = await this._http.json(query(`${API}/search`, params));
        const off = s => Math.abs((s.duration ?? 0) - seconds);
        return found.filter(s => s.syncedLyrics && (!seconds || off(s) <= 3))
            .sort((a, b) => off(a) - off(b))[0]?.syncedLyrics ?? null;
    }

    _show(lines) {
        this._lines = lines;
        this._sheet.show(lines);
        this._current = null;
        this._view.hadjustment?.remove_transition('value');
        this._strip.destroy_all_children();
        this._labels = lines.map(({text}) => label(text, 'cw-lyric'));
        // Otherwise the strip shrinks them instead of getting longer
        this._labels.forEach(l => (l.clutter_text.ellipsize = Pango.EllipsizeMode.NONE));
        if (!lines.length && this._playback) {
            const {player} = this._playback;
            this._strip.add_child(label([player.trackTitle, player.trackArtists.join(', ')].filter(t => t).join(' – ')));
        }
        this._strip.style = lines.length ? `spacing: ${GAP}px;` : '';
        this._view.style = lines.length
            ? `width: ${this._settings.get_int('lyrics-width')}px;`
            : `max-width: ${this._settings.get_int('lyrics-width')}px;`;
        if (lines.length) {
            // Room before the first line, and after the last one to scroll it to the start.
            // As padding it would stay empty while the strip moves.
            const space = width => new St.Widget({style: `width: ${width}px;`});
            [space(LEAD - GAP), ...this._labels, space(2000)].forEach(a => this._strip.add_child(a));
        }
        this._view.hadjustment.value = 0;
    }

    _offset(index) {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        return this._labels.slice(0, index)
            .reduce((x, l) => x + l.get_preferred_width(-1)[1] + GAP * scale, 0);
    }

    // Puts the strip where it belongs now and lets it run to the start of the next line
    _step() {
        this._timers.clear('step');
        this._timers.clear('glide');
        const {hadjustment} = this._view;
        hadjustment.remove_transition('value');
        if (!this._lines.length || !this._playback || !this._view.mapped)
            return;
        const now = this._playback.position;
        const next = this._lines.findIndex(l => l.time > now);
        const line = next === -1 ? this._lines.length - 1 : next - 1;
        if (line !== this._current) {
            this._labels[this._current]?.remove_style_pseudo_class('active');
            this._labels[line]?.add_style_pseudo_class('active');
            this._current = line;
        }
        this._sheet.current = line;
        const from = line < 0 ? 0 : this._offset(line);
        const start = line < 0 ? 0 : this._lines[line].time;
        const smooth = St.Settings.get().enable_animations;
        if (next === -1 || line < 0) {
            hadjustment.value = from;
        } else {
            const to = this._offset(next);
            const length = this._lines[next].time - start;
            const part = () => Math.min(1, Math.max(0, (this._playback.position - start) / length));
            if (this._power.saving || !smooth) {
                this._rest(from, to, part(), length, smooth);
            } else {
                const run = () => {
                    hadjustment.value = from + (to - from) * part();
                    if (this._playback.playing)
                        this._timers.set('glide', FRAME, run);
                };
                run();
            }
        }
        if (next !== -1 && this._playback.playing)
            this._timers.set('step', this._lines[next].time - now + 1, () => this._step());
    }

    // Saves energy: the strip glides to a line and stays there. A line that is too long for the view
    // gets several stops.
    _rest(from, to, part, length, smooth) {
        const {hadjustment} = this._view;
        const room = Math.max(1, hadjustment.page_size - 2 * LEAD * scaleFactor());
        const stops = Math.max(1, Math.ceil((to - from) / room));
        const stop = Math.min(stops - 1, Math.floor(part * stops));
        const value = from + (to - from) * stop / stops;
        if (smooth && this._playback.playing)
            hadjustment.ease(value, {duration: GLIDE, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        else
            hadjustment.value = value;
        if (stop < stops - 1 && this._playback.playing) {
            const next = (stop + 1) / stops;
            this._timers.set('glide', (next - part) * length + 1, () => this._rest(from, to, next, length, smooth));
        }
    }

    // The power supply has changed
    refresh() {
        this._step();
    }

    destroy() {
        this._destroyed = true;
        this._timers.clearAll();
        this._view.hadjustment?.remove_transition('value');
        this._sheet.destroy();
        this.actor.destroy();
    }
}
