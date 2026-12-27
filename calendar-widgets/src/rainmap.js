// Rain radar: around Germany of the DWD, with a forecast of two hours, from Bright Sky or else from
// its own server. Elsewhere of RainViewer, which only has the last two hours. Planes, buses and S-Bahn move over it.
// The pictures of the rain are loaded in the background, so that they are there when it unfolds.
import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {RoundCorners} from './glass.js';
import {brightSky} from './radar.js';
import {Traffic, project, unproject} from './traffic.js';
import {Http, Timers, decode, iconButton, isCancelled, label, query, row, scaleFactor, toContent} from './util.js';

const RAIN_ZOOM = 7; // the highest that RainViewer has
const MIN_ZOOM = 6, MAX_ZOOM = 14;
const TILE = 256;
const HALF_EARTH = 20037508.342789244; // in the meters of EPSG:3857
const RADIUS = 8;
const STEP = 15 * 60;
const FRESH = 10 * 60;
const OLD = 30 * 60; // not worth showing any more
const SAVING = 25 * 60; // the pictures can be that old on battery, while the map is closed
const RETRY = 5 * 60;
const CHECK = 60 * 1000; // milliseconds
const AWAY = 5 * 60 * 1000;
const PATIENCE = 45; // the DWD can need this long
const AT_ONCE = 4;
const GAP = 8;
const MARGIN = 96; // pixels of streets around what is seen, for moving the map
const ZOOMING = 250; // milliseconds
const COAST = 180; // milliseconds that a pushed map runs on
const KNOB = 12;
const SLIDER = 30;
const CREDIT = 5000; // milliseconds
const QUICK = 1500; // milliseconds until another source fills in
const SNAP = 150; // milliseconds

// Makes a dark, grey map of the light one
function darken(data) {
    for (let i = 0; i < data.length; i += 4)
        data[i] = data[i + 1] = data[i + 2] = 38 + (255 - (data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11)) * 0.75;
}

const seconds = () => Date.now() / 1000;

let creditShown = false; // once in a session

export class RainMap {
    constructor(settings, http, power) {
        this._power = power;
        this._settings = settings;
        this._http = http;
        this._patient = new Http(PATIENCE);
        this._timers = new Timers();
        this._frames = [];
        this.shown = false;
        this.actor = new St.Widget({clip_to_allocation: true, visible: false, height: 0, x_expand: true});
        // The color of a widget would cover its picture, so it has one of its own
        this._back = new St.Widget({style_class: 'cw-map'});
        // Pictures of a part of the world. The camera looks at them: see _place()
        this._base = new St.Widget();
        this._rain = new St.Widget();
        this._canvas = new St.Widget({clip_to_allocation: true, reactive: true});
        this._corners = new RoundCorners();
        this._canvas.add_effect(this._corners);
        this._camera = null; // x and y of the middle, as parts of the whole map, and zoom
        this._picked = null; // the time that was chosen with the slider, until the map closes
        this._moved = null; // the middle, when it is not the location
        this._traffic = new Traffic(settings, http, () => this._updateCredit());
        this._dot = new St.Widget({style_class: 'cw-map-dot'});
        this._top = row({style_class: 'cw-map-top'});
        this._time = label('', 'cw-map-label');
        this._top.add_child(this._time);
        this._top.add_child(new St.Widget({x_expand: true}));
        this._top.add_child(iconButton('list-remove-symbolic', 'Show more of the map', 'cw-map-button', () => this._zoomBy(-1)));
        this._top.add_child(iconButton('list-add-symbolic', 'Show the map closer', 'cw-map-button', () => this._zoomBy(1)));
        this._home = iconButton('find-location-symbolic', 'Back to the location', 'cw-map-button', () => this._goHome());
        this._home.hide();
        this._top.add_child(this._home);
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
        this._knob = new St.Widget({style_class: 'cw-map-knob', visible: false});
        this._now = new St.Widget({style_class: 'cw-map-now', visible: false});
        this._nowLabel = label('now', 'cw-map-now-label', {visible: false});
        // Easier to hit than the thin track
        this._slider = new St.Widget({reactive: true, height: SLIDER});
        [this._track, this._now, this._nowLabel, this._knob].forEach(a => this._slider.add_child(a));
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
        [this._back, this._base, this._rain, this._traffic.actor, this._dot].forEach(a => this._canvas.add_child(a));
        [this._canvas, this._top, this._slider, this._credit].forEach(a => this.actor.add_child(a));
        const pan = new Clutter.PanGesture();
        pan.connect('recognize', () => this._beginPan());
        pan.connect('pan-update', () => {
            const delta = pan.get_delta_abs();
            this._pan(delta.get_x(), delta.get_y());
        });
        pan.connect('end', () => {
            const velocity = pan.get_velocity();
            this._endPan(velocity.get_x(), velocity.get_y());
        });
        pan.connect('cancel', () => this._endPan(0, 0));
        this._canvas.add_action(pan);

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
        const {saving} = this._power;
        if (saving && !this.shown && this._present && seconds() - this._loaded < SAVING)
            return;
        this._refresh();
        if (saving)
            return;
        this._traffic.record(this._view(this._zoom, this._settings.get_value('map-size').deepUnpack()))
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
            const [x, y] = event.get_coords(), [left, top] = this._canvas.get_transformed_position();
            this._zoomBy(Math.sign(this._scrolled), [x - left, y - top]);
            this._scrolled = 0;
        }
    }

    // at: the point of the map that stays where it is, or else its middle
    _zoomBy(step, at = null) {
        const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this._zoom + step));
        this._fixed = at;
        this._settings.set_int('map-zoom', zoom);
        this._fixed = null;
    }

    get _zoom() {
        return this._settings.get_int('map-zoom');
    }

    get _location() {
        return project(this._settings.get_double('latitude'), this._settings.get_double('longitude'));
    }

    // Where the camera is, or is going to
    get _middle() {
        return this._moved ?? this._location;
    }

    _zoomed() {
        if (!this.shown)
            return;
        const {_shape: [width, height], _camera: from, _zoom: zoom} = this;
        const off = this._fixed ? [this._fixed[0] - width / 2, this._fixed[1] - height / 2] : [0, 0];
        const worldAt = z => TILE * 2 ** z;
        const start = this._fixed ? [from.x, from.y] : this._middle;
        const fixed = [start[0] + off[0] / worldAt(from.zoom), start[1] + off[1] / worldAt(from.zoom)];
        const middle = z => fixed.map((v, i) => v - off[i] / worldAt(z));
        if (this._fixed)
            this._moveTo(middle(zoom), zoom);
        // The pictures of before grow until the new ones are there
        this._animate(ZOOMING, part => {
            const z = from.zoom + (zoom - from.zoom) * part;
            const [x, y] = this._fixedMiddle(middle(z), from, part, off);
            return {x, y, zoom: z};
        });
        this._settle();
    }

    // Without a fixed point, a map that is still running arrives at its middle
    _fixedMiddle([x, y], from, part, off) {
        return off[0] || off[1] ? [x, y] : [from.x + (x - from.x) * part, from.y + (y - from.y) * part];
    }

    // Several steps at once only load the last one
    _settle() {
        this._timers.clear('frame');
        this._timers.clear('quick');
        this._timers.set('zoom', 300, () => this._update(true));
    }

    _moveTo([x, y], zoom = this._zoom) {
        const edge = Math.min(0.5, this._shape[1] / 2 / (TILE * 2 ** zoom));
        this._moved = [Math.min(1, Math.max(0, x)), Math.min(1 - edge, Math.max(edge, y))];
        this._home.show();
    }

    _goHome() {
        this._moved = null;
        this._home.hide();
        const from = this._camera, [x, y] = this._middle;
        this._animate(ZOOMING, part => ({x: from.x + (x - from.x) * part, y: from.y + (y - from.y) * part, zoom: from.zoom}));
        this._settle();
    }

    _beginPan() {
        this._stopCamera();
        this._timers.clear('zoom');
        this.busy = true;
        // One that was still zooming goes on from where it is
        this._camera.zoom = this._zoom;
        this._place();
    }

    _pan(dx, dy) {
        if (!this.busy)
            return;
        const world = TILE * 2 ** this._camera.zoom;
        this._moveTo([this._camera.x - dx / world, this._camera.y - dy / world]);
        [this._camera.x, this._camera.y] = this._moved;
        this._place();
    }

    _endPan(vx, vy) {
        if (!this.busy)
            return;
        this.busy = false;
        const from = {...this._camera};
        const world = TILE * 2 ** from.zoom;
        if (Math.hypot(vx, vy) > 0.2) {
            this._moveTo([from.x - vx * COAST / world, from.y - vy * COAST / world]);
            const [x, y] = this._moved;
            this._animate(COAST * 2, part => ({x: from.x + (x - from.x) * part, y: from.y + (y - from.y) * part, zoom: from.zoom}));
        }
        this._settle();
    }

    _animate(duration, cameraAt) {
        this._stopCamera();
        if (!St.Settings.get().enable_animations || !this._canvas.mapped) {
            this._camera = cameraAt(1);
            this._place();
            return;
        }
        const timeline = this._timeline = new Clutter.Timeline({
            actor: this._canvas, duration, progress_mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        timeline.connect('new-frame', () => {
            this._camera = cameraAt(timeline.get_progress());
            this._place();
        });
        timeline.connect('completed', () => {
            this._timeline = null;
            this._camera = cameraAt(1);
            this._place();
        });
        timeline.start();
    }

    _stopCamera() {
        this._timeline?.stop();
        this._timeline = null;
    }

    // Puts each picture where the camera sees it
    _place() {
        const {x, y, zoom} = this._camera;
        const [width, height] = this._shape;
        const world = TILE * 2 ** zoom;
        const left = x * world - width / 2, top = y * world - height / 2;
        for (const actor of [this._base, this._rain, this._traffic.actor]) {
            const {view} = actor;
            if (!view)
                continue;
            const scale = world / view.world;
            const same = Math.abs(scale - 1) < 1e-6;
            const place = v => same ? Math.round(v) : v;
            actor.set_scale(scale, scale);
            actor.translation_x = place(view.left * scale - left);
            actor.translation_y = place(view.top * scale - top);
            // Its texts would grow too
            if (actor === this._traffic.actor)
                actor.opacity = same ? 255 : 0;
        }
        const [px, py] = this._location;
        this._dot.translation_x = Math.round(px * world - left) - 6;
        this._dot.translation_y = Math.round(py * world - top) - 6;
    }

    _setPicture(actor, content, view) {
        actor.content = content;
        actor.view = view;
        if (!content)
            return;
        actor.set_size(view.width, view.height);
        this._place();
    }

    show(width, height, animate = true) {
        if (this.shown && this._size === `${width}x${height}`)
            return;
        this._size = `${width}x${height}`;
        this.shown = true;
        this.actor.visible = true;
        const inner = Math.round(height) - GAP;
        const w = Math.round(width);
        [this._canvas, this._back, this._traffic.actor].forEach(a => a.set_size(w, inner));
        this._corners.resize(0, 0, w, inner, RADIUS * scaleFactor());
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
        const [x, y] = this._middle;
        return {zoom, world, width, height, left: Math.round(x * world - width / 2), top: Math.round(y * world - height / 2)};
    }

    // keep: the rain of before stays until the new one is there
    _update(keep = false) {
        const zoom = this._zoom;
        if (!this._timeline)
            this._camera = {x: this._middle[0], y: this._middle[1], zoom};
        const view = this._view(zoom, this._shape);
        this._traffic.show(view);
        this._traffic.actor.view = view;
        this._refresh();
        this._showBase();
        this._place();
        if (this._present) {
            this._play();
            return;
        }
        // An animation of the old pictures must not go on
        this._timers.clear('frame');
        if (!keep)
            this._rain.content = null;
        this._traffic.setTime(null);
        [this._now, this._nowLabel, this._knob].forEach(a => a.hide());
        this._time.text = this._key ? 'Loading…' : 'No rain data';
        if (this._key && this._german)
            this._timers.set('quick', QUICK, () => this._loadQuick(this._key).catch(e =>
                isCancelled(e) || console.warn(`[calendar-widgets] rain map: ${e.message}`)));
    }

    // Loads what is missing or old
    _refresh() {
        const view = this._view(this._zoom, this._settings.get_value('map-size').deepUnpack());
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
                this._rain.content = null;
                this._time.text = 'No rain data';
            }
        }).finally(() => {
            if (run === this._run)
                this._run = null;
        });
    }

    async _loadBase(key, view) {
        const wide = {...view, left: view.left - MARGIN, top: view.top - MARGIN, width: view.width + 2 * MARGIN, height: view.height + 2 * MARGIN};
        const pixbuf = await this._tiles(wide, (x, y) => this._street(view.zoom, x, y));
        if (key !== this._baseKey || this._destroyed)
            return;
        this._streets = {pixbuf, view: wide};
        if (this.shown)
            this._showBase();
    }

    _showBase() {
        if (!this._streets)
            return;
        this._streets.content ??= toContent(this._streets.pixbuf, 0, darken);
        if (this._base.view !== this._streets.view)
            this._setPicture(this._base, this._streets.content, this._streets.view);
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
        this._chosen = this._picked = null;
        this.busy = false;
        this._stopCamera();
        ['zoom', 'frame', 'credit', 'quick'].forEach(name => this._timers.clear(name));
        this._traffic.hide();
        this.actor.remove_all_transitions();
        this.actor.ease({
            height: 0, duration: animate ? 200 : 0, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => (this.actor.visible = false),
        });
        if (this._moved) {
            // So that it opens at the location, with everything there
            this._moved = null;
            this._home.hide();
            this._refresh();
        }
    }

    async _load(run, view) {
        const [lat, lon] = unproject((view.left + view.width / 2) / view.world, (view.top + view.height / 2) / view.world);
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
                next = {...await this._first((await source.get()).map(frame => Object.assign(frame, {view}))), source};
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
        else if (!this._grab)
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
        const view = this._view(this._zoom, this._shape);
        const frame = (await this._rainViewer(view)).filter(f => f.time <= seconds()).at(-1);
        const pixbuf = await frame?.load();
        if (!pixbuf || key !== this._key || this._destroyed || this._present || !this.shown)
            return;
        this._rain.opacity = 255;
        this._setPicture(this._rain, toContent(pixbuf), view);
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
        if (frame.pixbuf)
            frame.content ??= toContent(frame.pixbuf);
        this._setPicture(this._rain, frame.content ?? null, frame.view);
        const ahead = frame.time > this._present.time;
        this._traffic.setTime(frame === this._present ? null : frame.time, ahead);
        const time = GLib.DateTime.new_from_unix_local(frame.time).format('%H:%M');
        this._time.text = frame === this._present ? `${time} now` : ahead ? `${time} forecast` : time;
        // Under the pointer, the handle goes where that is
        if (!this._grab)
            this._moveKnob(this._part(frame), SNAP);
    }

    // The handle, at the time that is shown
    _moveKnob(part, duration = 0) {
        const width = Math.round(this._track.width * part);
        const how = {duration: this._knob.visible ? duration : 0, mode: Clutter.AnimationMode.EASE_OUT_QUAD};
        this._knob.y = this._track.y + 2 - KNOB / 2;
        this._knob.show();
        [this._bar, this._knob].forEach(a => a.remove_all_transitions());
        this._bar.ease({width, ...how});
        this._knob.ease({x: this._track.x + width - KNOB / 2, ...how});
    }

    // Shows the picture that is nearest to the time under the pointer
    _seek(event) {
        if (!this._present)
            return;
        const [x] = event.get_coords();
        const [left] = this._track.get_transformed_position();
        const part = Math.min(1, Math.max(0, (x - left) / this._track.width));
        const first = this._frames[0].time, last = this._frames.at(-1).time;
        this._picked = first + part * (last - first);
        this._moveKnob(part);
        this._choose();
    }

    _choose() {
        this._timers.clear('frame');
        const frame = this._frames.reduce((a, b) => Math.abs(b.time - this._picked) < Math.abs(a.time - this._picked) ? b : a);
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

    // The handle goes to the time of the picture, and stays there
    _release() {
        if (!this._grab)
            return;
        this._grab.dismiss();
        this._grab = null;
        if (!this._chosen || !this._frames.length)
            return;
        this._picked = this._chosen.time;
        this._moveKnob(this._part(this._chosen), SNAP);
        if (this._next)
            this._play();
    }

    _play(from = this._present) {
        if (this._next) {
            this._adopt(this._next);
            from = this._present;
        }
        this._markNow();
        if (this._picked !== null) {
            this._chosen = null;
            this._choose();
            return;
        }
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
        this._stopCamera();
        this._timers.clearAll();
        this._patient.destroy();
        this._frames = [];
    }
}
