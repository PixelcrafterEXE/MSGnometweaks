// Rain radar: around Germany of the DWD, with a forecast of two hours, from Bright Sky or else from
// its own server. Elsewhere of RainViewer, which only has the last two hours. Planes, buses and S-Bahn move over it.
// The pictures of the rain are loaded in the background, so that they are there when it unfolds.
import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {brightSky} from './radar.js';
import {Traffic, project} from './traffic.js';
import {Http, Timers, decode, iconButton, isCancelled, label, query, row, toContent} from './util.js';

const RAIN_ZOOM = 7; // the highest that RainViewer has
const MIN_ZOOM = 6, MAX_ZOOM = 14;
const TILE = 256;
const HALF_EARTH = 20037508.342789244; // in the meters of EPSG:3857
const RADIUS = 8;
const STEP = 15 * 60;
const FRESH = 10 * 60;
const OLD = 30 * 60; // not worth showing any more
const RETRY = 5 * 60;
const CHECK = 60 * 1000; // milliseconds
const AWAY = 5 * 60 * 1000;
const PATIENCE = 45; // the DWD can need this long
const AT_ONCE = 4;
const GAP = 8;
const SLIDER = 30;
const CREDIT = 5000; // milliseconds
const QUICK = 1500; // milliseconds until another source fills in
const WAIT = 4000; // milliseconds until it plays on after the time was chosen

// Makes a dark, grey map of the light one
function darken(data) {
    for (let i = 0; i < data.length; i += 4)
        data[i] = data[i + 1] = data[i + 2] = 38 + (255 - (data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11)) * 0.75;
}

const seconds = () => Date.now() / 1000;

let creditShown = false; // once in a session

export class RainMap {
    constructor(settings, http, onClose) {
        this._settings = settings;
        this._http = http;
        this._patient = new Http(PATIENCE);
        this._timers = new Timers();
        this._frames = [];
        this.shown = false;
        this.actor = new St.Widget({clip_to_allocation: true, visible: false, height: 0, x_expand: true});
        // The color of a widget would cover its picture, so it has one of its own
        this._back = new St.Widget({style_class: 'cw-map'});
        this._base = new St.Widget();
        this._rain = new St.Widget();
        this._base.set_pivot_point(0.5, 0.5);
        this._traffic = new Traffic(settings, http, () => this._updateCredit());
        this._dot = new St.Widget({style_class: 'cw-map-dot'});
        this._top = row({style_class: 'cw-map-top'});
        this._time = label('', 'cw-map-label');
        this._top.add_child(this._time);
        this._top.add_child(new St.Widget({x_expand: true}));
        this._top.add_child(iconButton('list-remove-symbolic', 'Show more of the map', 'cw-map-button', () => this._zoomBy(-1)));
        this._top.add_child(iconButton('list-add-symbolic', 'Show the map closer', 'cw-map-button', () => this._zoomBy(1)));
        this.close = iconButton('window-close-symbolic', 'Close the rain map', 'cw-map-button', onClose);
        this._top.add_child(this.close);
        // OpenStreetMap allows to fold its credit away after 5 seconds, but not to leave it out
        this._credit = row({style_class: 'cw-map-credit', x_expand: false});
        const about = new St.Button({label: 'ⓘ', can_focus: true, accessible_name: 'Who made the map'});
        about.connect('clicked', () => this._showCredit(!this._creditText.visible));
        this._creditText = label('', 'cw-map-credit-text');
        this._credit.add_child(about);
        this._credit.add_child(this._creditText);
        this._track = new St.Widget({style_class: 'cw-map-track'});
        this._bar = new St.Widget({style_class: 'cw-map-bar'});
        this._track.add_child(this._bar);
        this._now = new St.Widget({style_class: 'cw-map-now', visible: false});
        this._nowLabel = label('now', 'cw-map-now-label', {visible: false});
        // Easier to hit than the thin track
        this._slider = new St.Widget({reactive: true, height: SLIDER});
        [this._track, this._now, this._nowLabel].forEach(a => this._slider.add_child(a));
        this._slider.connect('button-press-event', (_a, event) => {
            this._grab ??= global.stage.grab(this._slider);
            this._seek(event);
            return Clutter.EVENT_STOP;
        });
        this._slider.connect('motion-event', (_a, event) => {
            if (this._grab)
                this._seek(event);
            return Clutter.EVENT_PROPAGATE;
        });
        this._slider.connect('button-release-event', () => {
            this._release();
            return Clutter.EVENT_STOP;
        });
        [this._back, this._base, this._rain, this._traffic.actor, this._dot, this._top, this._slider, this._credit].forEach(a => this.actor.add_child(a));

        this.actor.reactive = true;
        this._scrolled = 0;
        this.actor.connect('scroll-event', (_a, event) => {
            this._scroll(event);
            return Clutter.EVENT_STOP;
        });
        this._zoomChanged = settings.connect('changed::map-zoom', () => this._zoomed());
        this._timers.set('check', 5000, () => this._check());
    }

    // Loads new pictures before the old ones are too old, but not for somebody who is away
    _check() {
        this._timers.set('check', CHECK, () => this._check());
        const network = Gio.NetworkMonitor.get_default();
        if (this._settings.get_string('location-name') === '' || !network.network_available || network.network_metered ||
            global.backend.get_core_idle_monitor().get_idletime() > AWAY)
            return;
        this._refresh();
        this._traffic.record(this._view(this._settings.get_int('map-zoom'), this._settings.get_value('map-size').deepUnpack()))
            .catch(e => isCancelled(e) || console.warn(`[calendar-widgets] adsb.lol: ${e.message}`));
    }

    _scroll(event) {
        // A wheel sends each step twice, once as a smooth one
        if (event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED)
            return;
        const direction = event.get_scroll_direction();
        if (direction === Clutter.ScrollDirection.SMOOTH)
            this._scrolled -= event.get_scroll_delta()[1];
        else if (direction === Clutter.ScrollDirection.UP)
            this._scrolled += 1;
        else if (direction === Clutter.ScrollDirection.DOWN)
            this._scrolled -= 1;
        if (Math.abs(this._scrolled) >= 1) {
            this._zoomBy(Math.sign(this._scrolled));
            this._scrolled = 0;
        }
    }

    _zoomBy(step) {
        const zoom = this._settings.get_int('map-zoom') + step;
        this._settings.set_int('map-zoom', Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom)));
    }

    _zoomed() {
        if (!this.shown)
            return;
        // The old map grows until the new one is there
        const scale = 2 ** (this._settings.get_int('map-zoom') - (this._baseZoom ?? 0));
        if (this._base.content)
            this._base.set_scale(scale, scale);
        this._rain.content = null;
        this._timers.clear('frame');
        this._traffic.hide();
        this._traffic.actor.hide();
        // Several steps at once only load the last one
        this._timers.set('zoom', 300, () => this._update());
    }

    show(width, height, animate = true) {
        if (this.shown && this._size === `${width}x${height}`)
            return;
        this._size = `${width}x${height}`;
        this.shown = true;
        this.actor.visible = true;
        const inner = Math.round(height) - GAP;
        const w = Math.round(width);
        [this._back, this._base, this._rain, this._traffic.actor].forEach(a => a.set_size(w, inner));
        this._dot.set_position(w / 2 - 6, inner / 2 - 6);
        this._top.set_width(w);
        this._slider.set_position(0, inner - SLIDER);
        this._slider.set_width(w);
        this._track.set_position(8, SLIDER - 14);
        this._track.set_width(w - 16);
        this._credit.set_position(8, inner - 32);
        this.actor.remove_all_transitions();
        this.actor.ease({height: Math.round(height), duration: animate ? 250 : 0, mode: Clutter.AnimationMode.EASE_OUT_QUAD});

        this._shape = [w, inner];
        const [known, most] = this._settings.get_value('map-size').deepUnpack();
        if (w !== known || inner > most)
            this._settings.set_value('map-size', new GLib.Variant('(ii)', [w, Math.max(inner, most)]));
        this._showCredit(!creditShown);
        creditShown = true;
        this._update();
    }

    // Pixels of the whole map at one zoom
    _view(zoom, [width, height]) {
        const world = TILE * 2 ** zoom;
        const [x, y] = project(this._settings.get_double('latitude'), this._settings.get_double('longitude'));
        return {zoom, world, width, height, left: Math.round(x * world - width / 2), top: Math.round(y * world - height / 2)};
    }

    // The pictures are as high as the map ever was. This cuts out what is seen of them now
    _cut(picture, change = null) {
        const shape = this._shape.join();
        if (picture.shape !== shape) {
            const {pixbuf} = picture;
            const width = Math.min(this._shape[0], pixbuf.width), height = Math.min(this._shape[1], pixbuf.height);
            picture.content = toContent(pixbuf.new_subpixbuf(
                Math.floor((pixbuf.width - width) / 2), Math.floor((pixbuf.height - height) / 2), width, height), RADIUS, change);
            picture.shape = shape;
        }
        return picture.content;
    }

    _update() {
        const zoom = this._settings.get_int('map-zoom');
        this._traffic.actor.show();
        this._traffic.show(this._view(zoom, this._shape));
        this._refresh();
        this._showBase();
        if (this._present) {
            this._play();
            return;
        }
        // An animation of the old pictures must not go on
        this._timers.clear('frame');
        this._rain.content = null;
        this._traffic.setTime(null);
        [this._now, this._nowLabel].forEach(a => a.hide());
        this._time.text = this._key ? 'Loading…' : 'No rain data';
        if (this._key && this._german)
            this._timers.set('quick', QUICK, () => this._loadQuick(this._key).catch(e =>
                isCancelled(e) || console.warn(`[calendar-widgets] rain map: ${e.message}`)));
    }

    // Loads what is missing or old
    _refresh() {
        const view = this._view(this._settings.get_int('map-zoom'), this._settings.get_value('map-size').deepUnpack());
        const key = JSON.stringify(view);
        if (key !== this._baseKey) {
            this._baseKey = key;
            this._loadBase(key, view).catch(e => {
                if (isCancelled(e) || this._destroyed)
                    return;
                console.warn(`[calendar-widgets] map: ${e.message}`);
                if (key === this._baseKey)
                    this._baseKey = null;
            });
        }

        const age = seconds() - (this._loaded ?? 0);
        if (key !== this._key || (this._present && age > OLD)) {
            this._key = key;
            this._loaded = 0;
            this._run = null;
            this._frames = [];
            this._present = this._chosen = this._next = null;
        } else if (this._run || (this._present && age < FRESH) || (!this.shown && seconds() - this._failed < RETRY)) {
            return;
        }
        const run = this._run = {};
        this._load(run, view).catch(e => {
            if (isCancelled(e) || run !== this._run || this._destroyed)
                return;
            console.warn(`[calendar-widgets] rain map: ${e.message}`);
            this._failed = seconds();
            if (!this._present) {
                this._key = null;
                this._time.text = 'No rain data';
            }
        }).finally(() => {
            if (run === this._run)
                this._run = null;
        });
    }

    async _loadBase(key, view) {
        const pixbuf = await this._tiles(view, (x, y) => this._street(view.zoom, x, y));
        if (key !== this._baseKey || this._destroyed)
            return;
        this._streets = {pixbuf, zoom: view.zoom};
        if (this.shown)
            this._showBase();
    }

    _showBase() {
        if (this._streets?.zoom !== this._settings.get_int('map-zoom'))
            return;
        this._base.set_scale(1, 1);
        this._base.content = this._cut(this._streets, darken);
        this._baseZoom = this._streets.zoom;
    }

    _showCredit(visible) {
        this._creditText.visible = visible;
        this._timers.clear('credit');
        if (visible)
            this._timers.set('credit', CREDIT, () => this._showCredit(false));
    }

    _updateCredit() {
        this._creditText.text = `© ${['OpenStreetMap', this._source, ...this._traffic.sources].filter(t => t).join(', ')}`;
    }

    hide(animate) {
        if (!this.shown)
            return;
        this.shown = false;
        this._release();
        this._chosen = null;
        ['zoom', 'frame', 'credit', 'quick'].forEach(name => this._timers.clear(name));
        this._traffic.hide();
        this.actor.remove_all_transitions();
        this.actor.ease({
            height: 0, duration: animate ? 200 : 0, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => (this.actor.visible = false),
        });
    }

    async _load(run, view) {
        const lat = this._settings.get_double('latitude'), lon = this._settings.get_double('longitude');
        const german = this._german = lat > 46.9 && lat < 55.4 && lon > 5.4 && lon < 15.5;
        const current = () => run === this._run && !this._destroyed;
        const sources = [{name: 'RainViewer', opacity: 255, get: () => this._rainViewer(view)}];
        if (german) {
            sources.unshift(
                {name: 'DWD, Bright Sky', opacity: 230, get: () => brightSky(this._http, lat, lon, view)},
                // Its pictures would hide the map
                {name: 'DWD', opacity: 150, get: () => this._dwd(view)});
        }
        let next = null;
        for (const [i, source] of sources.entries()) {
            try {
                next = {...await this._first(await source.get()), source};
                // The better source gets its next chance sooner
                if (i > 0)
                    next.loaded -= FRESH - RETRY;
                break;
            } catch (e) {
                // Older pictures with a forecast are better than new ones without
                if (!current() || i === sources.length - 1 || (this._present && i === sources.length - 2))
                    throw e;
                console.warn(`[calendar-widgets] rain map, ${source.name}: ${e.message}`);
            }
        }
        if (!current())
            return;
        const {frames: queue, present} = next;
        // Plays what is there while the others are loading. Old pictures stay until all the new ones are there
        const replaces = !!this._present;
        if (!replaces) {
            this._adopt(next);
            if (this.shown)
                this._play();
        }
        const rest = queue.filter(f => f !== present);
        await Promise.all(Array.from({length: AT_ONCE}, async () => {
            while (rest.length && current())
                await rest.shift().fetch().catch(e => isCancelled(e) || console.warn(`[calendar-widgets] rain map: ${e.message}`));
        }));
        if (!replaces || !current())
            return;
        this._next = next;
        if (!this.shown)
            this._adopt(next);
        else if (!this._chosen)
            this._play();
    }

    // Loads the present picture, the others follow in the order of time
    async _first(frames) {
        const started = seconds();
        const queue = [...frames].sort((a, b) => a.time - b.time);
        const present = queue.findLast(f => f.time <= started) ?? queue[0];
        // Only once, also when it was chosen with the slider before its turn
        queue.forEach(frame => (frame.fetch = () => (frame.fetching ??= frame.load().then(pixbuf => (frame.pixbuf = pixbuf)))));
        await present.fetch();
        return {frames: queue, present, loaded: started};
    }

    _adopt({frames, present, source, loaded}) {
        this._next = null;
        this._frames = frames;
        this._present = present;
        this._loaded = loaded;
        this._source = source.name;
        this._rain.opacity = source.opacity;
        this._updateCredit();
    }

    _markNow() {
        const x = this._track.x + Math.round(this._track.width * this._part(this._present));
        this._now.set_position(x - 1, this._track.y - 4);
        const [, width] = this._nowLabel.get_preferred_width(-1);
        this._nowLabel.set_position(Math.min(this._slider.width - width - 4, Math.round(x - width / 2)), 0);
        [this._now, this._nowLabel].forEach(a => a.show());
    }

    // Where a picture is on the slider, from 0 to 1
    _part(frame) {
        const first = this._frames[0].time, last = this._frames.at(-1).time;
        return last > first ? (frame.time - first) / (last - first) : 1;
    }

    // The server of the DWD often needs many seconds. Until then, the last picture of RainViewer is there.
    async _loadQuick(key) {
        const view = this._view(this._settings.get_int('map-zoom'), this._shape);
        const frame = (await this._rainViewer(view)).filter(f => f.time <= seconds()).at(-1);
        const pixbuf = await frame?.load();
        if (!pixbuf || key !== this._key || this._destroyed || this._present || !this.shown)
            return;
        this._rain.opacity = 255;
        this._rain.content = toContent(pixbuf, RADIUS);
        this._time.text = `${GLib.DateTime.new_from_unix_local(frame.time).format('%H:%M')} · loading…`;
        this._source = 'RainViewer';
        this._updateCredit();
    }

    // One picture for each time
    async _dwd({left, top, width, height, world}) {
        const meters = px => px / world * 2 * HALF_EARTH;
        const bbox = [
            meters(left) - HALF_EARTH, HALF_EARTH - meters(top + height),
            meters(left + width) - HALF_EARTH, HALF_EARTH - meters(top),
        ].join();
        // A picture is there some minutes after its time
        const latest = Math.floor((Date.now() / 1000 - 240) / 300) * 300;
        return Array.from({length: 13}, (_, i) => latest + (i - 4) * STEP).map(time => ({
            time,
            load: async () => decode(await this._patient.bytes(query('https://maps.dwd.de/geoserver/dwd/wms', {
                service: 'WMS', version: '1.3.0', request: 'GetMap', layers: 'dwd:Niederschlagsradar', styles: '',
                crs: 'EPSG:3857', bbox, width, height, format: 'image/png', transparent: 'true',
                time: GLib.DateTime.new_from_unix_utc(time).format('%Y-%m-%dT%H:%M:%S.000Z'),
            }))),
        }));
    }

    async _rainViewer(view) {
        const {host, radar} = await this._http.json('https://api.rainviewer.com/public/weather-maps.json');
        return [...radar.past, ...radar.nowcast ?? []].map(({time, path}) => ({
            time,
            load: () => this._rainTiles(view, (x, y, zoom) => this._http.bytes(`${host}${path}/${TILE}/${zoom}/${x}/${y}/2/1_1.png`)),
        }));
    }

    // Closer than the radar goes, a small part of its picture is made larger
    async _rainTiles(view, address) {
        const {zoom} = view;
        if (zoom <= RAIN_ZOOM)
            return this._tiles(view, (x, y) => address(x, y, zoom));
        const scale = 2 ** (zoom - RAIN_ZOOM);
        const left = Math.floor(view.left / scale) - 1, top = Math.floor(view.top / scale) - 1;
        const small = await this._tiles({
            left, top, zoom: RAIN_ZOOM,
            width: Math.ceil(view.width / scale) + 3, height: Math.ceil(view.height / scale) + 3,
        }, (x, y) => address(x, y, RAIN_ZOOM));
        return small.scale_simple(small.width * scale, small.height * scale, GdkPixbuf.InterpType.BILINEAR)
            .new_subpixbuf(view.left - left * scale, view.top - top * scale, view.width, view.height);
    }

    // OpenStreetMap asks to keep its tiles
    async _street(zoom, x, y) {
        const folder = GLib.build_filenamev([GLib.get_user_cache_dir(), 'calendar-widgets', 'map']);
        const path = GLib.build_filenamev([folder, `${zoom}-${x}-${y}.png`]);
        try {
            return new GLib.Bytes(GLib.file_get_contents(path)[1]);
        } catch {
            const bytes = await this._http.bytes(`https://tile.openstreetmap.org/${zoom}/${x}/${y}.png`);
            GLib.mkdir_with_parents(folder, 0o700);
            GLib.file_set_contents(path, bytes.toArray());
            return bytes;
        }
    }

    async _tiles({left, top, width, height, zoom}, address) {
        const count = 2 ** zoom;
        const picture = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, width, height);
        picture.fill(0);
        const jobs = [];
        for (let x = Math.floor(left / TILE); x * TILE < left + width; x++) {
            for (let y = Math.floor(top / TILE); y * TILE < top + height; y++) {
                if (y < 0 || y >= count)
                    continue;
                jobs.push(address((x + count) % count, y).then(decode).then(tile => {
                    const image = tile.has_alpha ? tile : tile.add_alpha(false, 0, 0, 0);
                    const dx = x * TILE - left, dy = y * TILE - top;
                    const sx = Math.max(0, -dx), sy = Math.max(0, -dy);
                    image.copy_area(sx, sy, Math.min(TILE - sx, width - Math.max(0, dx)),
                        Math.min(TILE - sy, height - Math.max(0, dy)), picture, Math.max(0, dx), Math.max(0, dy));
                }));
            }
        }
        await Promise.all(jobs);
        return picture;
    }

    _showFrame(frame) {
        this._rain.content = frame.pixbuf ? this._cut(frame) : null;
        const ahead = frame.time > this._present.time;
        this._traffic.setTime(frame === this._present ? null : frame.time, ahead);
        const time = GLib.DateTime.new_from_unix_local(frame.time).format('%H:%M');
        this._time.text = frame === this._present ? `${time} now` : ahead ? `${time} forecast` : time;
        this._bar.width = Math.round(this._track.width * this._part(frame));
    }

    // Shows the picture of the time under the pointer
    _seek(event) {
        const frames = this._frames;
        if (!this._present)
            return;
        const [x] = event.get_coords();
        const [left] = this._track.get_transformed_position();
        const part = Math.min(1, Math.max(0, (x - left) / this._track.width));
        const first = this._frames[0].time, last = this._frames.at(-1).time;
        const time = first + part * (last - first);
        const frame = frames.reduce((a, b) => Math.abs(b.time - time) < Math.abs(a.time - time) ? b : a);
        this._timers.clear('frame');
        if (frame === this._chosen)
            return;
        this._chosen = frame;
        this._showFrame(frame);
        if (!frame.pixbuf) {
            this._time.text += ' · loading…';
            frame.fetch().catch(() => {}).then(() => {
                if (frame === this._chosen && this.shown && !this._destroyed)
                    this._showFrame(frame);
            });
        }
    }

    _release() {
        this._grab?.dismiss();
        this._grab = null;
        const chosen = this._chosen;
        if (chosen) {
            this._timers.set('frame', WAIT, () => {
                this._chosen = null;
                this._play(chosen.pixbuf ? chosen : this._present);
            });
        }
    }

    _play(from = this._present) {
        if (this._next) {
            this._adopt(this._next);
            from = this._present;
        }
        this._markNow();
        let current = from;
        const next = () => {
            this._showFrame(current);
            const frames = this._frames.filter(f => f.pixbuf);
            const index = frames.indexOf(current);
            const pause = current === this._present || index === frames.length - 1;
            current = frames[(index + 1) % frames.length];
            this._timers.set('frame', pause ? 1200 : 400, next);
        };
        next();
    }

    destroy() {
        this._destroyed = true;
        this._settings.disconnect(this._zoomChanged);
        this._traffic.destroy();
        this._release();
        this._timers.clearAll();
        this._patient.destroy();
        this._frames = [];
    }
}
