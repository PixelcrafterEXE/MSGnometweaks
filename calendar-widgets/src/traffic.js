// What moves on the map: planes of adsb.lol, buses and S-Bahn of Transitous
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {Timers, isCancelled, label, query} from './util.js';

const TICK = 100; // milliseconds
const PLANES_EVERY = 10, TRANSIT_EVERY = 60; // seconds
const PLANES_STALE = 45;
const MAX_PLANES = 15, MAX_TRAINS = 40, MAX_BUSES = 25;
const BUS_ZOOM = 12, TRAIN_ZOOM = 9; // below, they would only be a heap
const RECORD_EVERY = 5 * 60; // seconds, the times of the rain are multiples of it
const KEEP = 130 * 60; // RainViewer has the last two hours
const NEAR = 3 * 60; // further from the time of a picture, planes would be at a wrong place
const RECORD_RADIUS = 100; // nautical miles, to have them also when the map shows more later
const EQUATOR = 40075016.686; // meters

// Places are kept as parts of the whole map, from 0 to 1, which do not depend on the zoom
export function project(lat, lon) {
    const sin = Math.sin(lat * Math.PI / 180);
    return [(lon + 180) / 360, 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)];
}

export function unproject(x, y) {
    return [Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI, x * 360 - 180];
}

// The format of Google for lines
function decodeLine(text) {
    const points = [];
    let i = 0, lat = 0, lon = 0;
    const number = () => {
        let result = 0, shift = 0, byte;
        do {
            byte = text.charCodeAt(i++) - 63;
            result |= (byte & 31) << shift;
            shift += 5;
        } while (byte >= 32);
        return result & 1 ? ~(result >> 1) : result >> 1;
    };
    while (i < text.length) {
        lat += number();
        lon += number();
        points.push(project(lat / 1e5, lon / 1e5));
    }
    return points;
}

// adsb.lol only knows the present, so the past is what was noted here. Outside of the class,
// as the widgets are built again after the screen was locked.
let records = [];

const now = () => Date.now() / 1000;
const seconds = text => Date.parse(text) / 1000;

class Plane {
    constructor(id) {
        this.id = id;
        this.actor = new St.BoxLayout({style_class: 'cw-plane'});
        this._icon = new St.Icon({icon_name: 'airplane-mode-symbolic', icon_size: 14, y_align: Clutter.ActorAlign.CENTER});
        this._icon.set_pivot_point(0.5, 0.5);
        this._label = label('', 'cw-plane-label');
        this.actor.add_child(this._icon);
        this.actor.add_child(this._label);
    }

    update(data, time = now()) {
        this._from = project(data.lat, data.lon);
        this._time = time - (data.seen_pos ?? 0);
        const heading = (data.track ?? data.true_heading ?? 0) * Math.PI / 180;
        const speed = (data.gs ?? 0) * 0.514444 / (EQUATOR * Math.cos(data.lat * Math.PI / 180));
        this._speed = [Math.sin(heading) * speed, -Math.cos(heading) * speed];
        this._icon.rotation_angle_z = heading * 180 / Math.PI - 90; // the icon flies to the right
        const km = Math.max(0, data.alt_baro * 0.3048 / 1000);
        this._label.text = [data.flight?.trim(), `${km < 10 ? km.toFixed(1) : Math.round(km)} km`].filter(t => t).join(' · ');
    }

    get gone() {
        return now() - this._time > PLANES_STALE;
    }

    get place() {
        return this.placeAt(now());
    }

    placeAt(time) {
        const passed = time - this._time;
        return this._from.map((v, i) => v + this._speed[i] * passed);
    }

    // The icon is at the place, not the middle of icon and text
    get anchor() {
        return [this._icon.width / 2, this.actor.height / 2];
    }
}

class Vehicle {
    constructor(id, bus) {
        this.id = id;
        this.actor = label('', `cw-line-badge ${bus ? 'cw-bus' : 'cw-train'}`);
        this._parts = [];
    }

    update(parts) {
        const {trips, routeColor} = parts[0];
        this.actor.text = trips[0].displayName ?? trips[0].routeShortName ?? '';
        if (/^[0-9a-f]{6}$/i.test(routeColor ?? '')) {
            const [r, g, b] = [0, 2, 4].map(i => parseInt(routeColor.slice(i, i + 2), 16));
            const light = r * 0.3 + g * 0.59 + b * 0.11 > 160;
            this.actor.style = `background-color: #${routeColor}; color: ${light ? '#000000' : '#ffffff'};`;
        }
        this._parts = parts.map(part => {
            const line = decodeLine(part.polyline);
            const lengths = [0];
            for (let i = 1; i < line.length; i++)
                lengths.push(lengths[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
            return {line, lengths, start: seconds(part.departure), end: seconds(part.arrival)};
        }).filter(part => part.line.length).sort((a, b) => a.start - b.start);
    }

    get gone() {
        return !this._parts.length || now() > this._parts.at(-1).end + 30;
    }

    get place() {
        const time = now();
        // Between two parts it waits at the stop
        const part = this._parts.findLast(p => p.start <= time) ?? this._parts[0];
        const {line, lengths, start, end} = part;
        const done = Math.min(1, Math.max(0, (time - start) / Math.max(1, end - start))) * lengths.at(-1);
        const i = Math.max(1, lengths.findIndex(l => l >= done));
        if (line.length < 2)
            return line[0];
        const share = (done - lengths[i - 1]) / (lengths[i] - lengths[i - 1] || 1);
        return line[i].map((v, axis) => line[i - 1][axis] + (v - line[i - 1][axis]) * share);
    }

    get anchor() {
        return [this.actor.width / 2, this.actor.height / 2];
    }
}

export class Traffic {
    constructor(settings, http, onSources) {
        this._settings = settings;
        this._http = http;
        this._onSources = onSources;
        this._timers = new Timers();
        this._marks = {planes: new Map(), transit: new Map()};
        this.sources = [];
        this.actor = new St.Widget({clip_to_allocation: true});
        // Lines lie over planes, whose texts are long
        this._layers = {planes: new St.Widget(), transit: new St.Widget()};
        this._past = new St.Widget({visible: false});
        [this._layers.planes, this._past, this._layers.transit].forEach(l => this.actor.add_child(l));
        settings.connectObject('changed::map-planes', () => this._restart(),
            'changed::map-transit', () => this._restart(), this);
    }

    // view: zoom, and in pixels of the whole map left, top, width, height, world
    show(view) {
        if (JSON.stringify(view) !== JSON.stringify(this._view)) {
            const before = this._view;
            this._view = view;
            this._pastKey = null;
            if (before?.world === view.world) {
                // Only moved: what is there stays at its place
                for (const mark of Object.values(this._marks).flatMap(marks => [...marks.values()]))
                    mark.at &&= [mark.at[0] + before.left - view.left, mark.at[1] + before.top - view.top];
                this._move();
            } else {
                this._clear();
            }
        }
        this._restart();
    }

    // Shows the planes of the time of a picture, or without one those of now. Where they will be is not known.
    setTime(time, ahead) {
        this._layers.planes.visible = !time;
        this._past.visible = !!time && !ahead && this._settings.get_boolean('map-planes');
        if (this._past.visible)
            this._showPast(time);
    }

    _showPast(time) {
        const record = records.filter(r => r.place === this._place && r.radius >= this._radius(this._view).radius)
            .reduce((a, b) => a && Math.abs(a.time - time) <= Math.abs(b.time - time) ? a : b, null);
        const key = `${time} ${record?.time}`;
        if (key === this._pastKey)
            return;
        this._pastKey = key;
        this._past.destroy_all_children();
        if (!record || Math.abs(record.time - time) > NEAR)
            return;
        const {left, top, width, height, world} = this._view;
        this._nearest(record.planes, a => project(a.lat, a.lon), MAX_PLANES).forEach(data => {
            const plane = new Plane(data.hex);
            plane.update(data, record.time);
            const [px, py] = plane.placeAt(time);
            const x = px * world - left, y = py * world - top;
            this._past.add_child(plane.actor);
            plane.actor.visible = x > -10 && y > -10 && x < width + 10 && y < height + 10;
            const [ax, ay] = plane.anchor;
            plane.actor.translation_x = x - ax;
            plane.actor.translation_y = y - ay;
        });
    }

    get _place() {
        return `${this._settings.get_double('latitude')} ${this._settings.get_double('longitude')}`;
    }

    // Notes where the planes are, for when the map shows the past
    async record(view) {
        const slot = Math.floor(now() / RECORD_EVERY);
        const place = this._place;
        if (!this._settings.get_boolean('map-planes') || this._slot === slot ||
            records.some(r => r.place === place && Math.floor(r.time / RECORD_EVERY) === slot))
            return;
        this._slot = slot;
        const area = this._radius(view);
        const radius = Math.max(RECORD_RADIUS, area.radius);
        const planes = (await this._flying({...area, radius})).map(({hex, lat, lon, seen_pos, track, true_heading, gs, alt_baro, flight}) =>
            ({hex, lat, lon, seen_pos, track, true_heading, gs, alt_baro, flight}));
        const time = now();
        records = [...records.filter(r => r.place === place && r.time > time - KEEP), {place, radius, time, planes}];
    }

    hide() {
        this._shown = false;
        this._timers.clearAll();
    }

    _restart() {
        if (!this._view)
            return;
        this._shown = true;
        this._timers.clearAll();
        this.sources = [];
        const planes = this._settings.get_boolean('map-planes');
        const transit = this._settings.get_boolean('map-transit') && this._view.zoom >= TRAIN_ZOOM;
        if (!planes)
            this._clear('planes');
        if (!transit)
            this._clear('transit');
        this._onSources();
        if (planes)
            this._repeat('planes', 'adsb.lol', PLANES_EVERY, view => this._loadPlanes(view));
        if (transit)
            this._repeat('transit', 'Transitous', TRANSIT_EVERY, view => this._loadTransit(view));
        if (planes || transit)
            this._tick();
    }

    // Each source on its own, so that one that fails does not stop the other
    _repeat(name, credit, every, load) {
        const view = this._view;
        load(view).then(() => {
            if (this._destroyed || view !== this._view || !this._shown || this.sources.includes(credit))
                return;
            this.sources.push(credit);
            this._onSources();
        }).catch(e => {
            if (!isCancelled(e))
                console.warn(`[calendar-widgets] ${credit}: ${e.message}`);
        });
        this._timers.set(name, every * 1000, () => this._repeat(name, credit, every, load));
    }

    _bounds({left, top, width, height, world}) {
        return [unproject(left / world, (top + height) / world), unproject((left + width) / world, top / world)];
    }

    // The ones nearest to the middle, when there are too many
    _nearest(list, place, count) {
        const {left, top, width, height, world} = this._view;
        const x = (left + width / 2) / world, y = (top + height / 2) / world;
        return list.map(entry => [entry, Math.hypot(place(entry)[0] - x, place(entry)[1] - y)])
            .sort((a, b) => a[1] - b[1]).slice(0, count).map(([entry]) => entry);
    }

    // The middle of the map, and how far it is to the corner and a bit further, in nautical miles
    _radius(view) {
        const [[south, west], [north, east]] = this._bounds(view);
        const lat = (south + north) / 2, lon = (west + east) / 2;
        const radius = Math.hypot((north - south) / 2 * 60, (east - west) / 2 * 60 * Math.cos(lat * Math.PI / 180)) * 1.3 + 3;
        return {lat, lon, radius: Math.min(250, Math.ceil(radius))};
    }

    async _flying({lat, lon, radius}) {
        const {ac} = await this._http.json(`https://api.adsb.lol/v2/point/${lat.toFixed(3)}/${lon.toFixed(3)}/${radius}`);
        return (ac ?? []).filter(a => typeof a.alt_baro === 'number' && a.lat !== undefined && (a.seen_pos ?? 0) < 30);
    }

    async _loadPlanes(view) {
        const flying = await this._flying(this._radius(view));
        if (this._destroyed || view !== this._view)
            return;
        this._put('planes', this._nearest(flying, a => project(a.lat, a.lon), MAX_PLANES)
            .map(a => [a.hex, () => new Plane(a.hex), a]));
    }

    async _loadTransit(view) {
        const [min, max] = this._bounds(view).map(p => p.map(v => v.toFixed(4)).join());
        const time = offset => GLib.DateTime.new_from_unix_utc(Math.floor(now()) + offset).format('%Y-%m-%dT%H:%M:%SZ');
        const parts = await this._http.json(query('https://api.transitous.org/api/v5/map/trips', {
            zoom: view.zoom, min, max, startTime: time(0), endTime: time(TRANSIT_EVERY + 60),
        }));
        if (this._destroyed || view !== this._view)
            return;
        const trips = new Map();
        for (const part of parts) {
            if (part.mode !== 'SUBURBAN' && (part.mode !== 'BUS' || view.zoom < BUS_ZOOM))
                continue;
            const id = part.trips[0].tripId;
            trips.set(id, [...trips.get(id) ?? [], part]);
        }
        const place = ([, [{from}]]) => project(from.lat, from.lon);
        const all = [...trips], isBus = ([, [part]]) => part.mode === 'BUS';
        this._put('transit', [
            ...this._nearest(all.filter(t => !isBus(t)), place, MAX_TRAINS),
            ...this._nearest(all.filter(isBus), place, MAX_BUSES),
        ].map(trip => [trip[0], () => new Vehicle(trip[0], isBus(trip)), trip[1]]));
    }

    _put(kind, entries) {
        const marks = this._marks[kind];
        const ids = new Set(entries.map(([id]) => id));
        [...marks.values()].filter(m => !ids.has(m.id)).forEach(m => this._drop(kind, m));
        for (const [id, create, data] of entries) {
            if (!marks.has(id)) {
                const mark = create();
                marks.set(id, mark);
                this._layers[kind].add_child(mark.actor);
            }
            marks.get(id).update(data);
        }
        this._move();
    }

    _drop(kind, mark) {
        this._marks[kind].delete(mark.id);
        mark.actor.destroy();
    }

    _clear(...kinds) {
        (kinds.length ? kinds : Object.keys(this._marks))
            .forEach(kind => [...this._marks[kind].values()].forEach(m => this._drop(kind, m)));
    }

    _tick() {
        this._move();
        this._timers.set('tick', TICK, () => this._tick());
    }

    _move() {
        const {left, top, width, height, world} = this._view;
        for (const [kind, marks] of Object.entries(this._marks)) {
            for (const mark of [...marks.values()]) {
                if (mark.gone) {
                    this._drop(kind, mark);
                    continue;
                }
                const target = [mark.place[0] * world - left, mark.place[1] * world - top];
                // A new report is a bit off from the guess, so it glides there
                const far = !mark.at || Math.hypot(target[0] - mark.at[0], target[1] - mark.at[1]) > 60;
                mark.at = far ? target : mark.at.map((v, i) => v + (target[i] - v) * 0.2);
                const [x, y] = mark.at;
                mark.actor.visible = x > -10 && y > -10 && x < width + 10 && y < height + 10;
                const [ax, ay] = mark.anchor;
                mark.actor.translation_x = x - ax;
                mark.actor.translation_y = y - ay;
            }
        }
    }

    destroy() {
        this._destroyed = true;
        this._settings.disconnectObject(this);
        this.hide();
        this._clear();
    }
}
