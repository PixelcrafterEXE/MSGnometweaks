// Next buses and trains at stations nearby, of Transitous.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Timers, column, isCancelled, label, query, row} from './util.js';

const API = 'https://api.transitous.org/api';
const FRESH = 60; // seconds
const PRELOAD = 10 * 60; // seconds, while the menu is closed
const TICK = 10;
const AHEAD = 90 * 60; // what leaves later only gets a line with its time
const ROUGH = 1500; // meters, then the stations nearby are not known
const STOPS_FRESH = 24 * 3600;
const WALK = 60; // meters in a minute, along a straight line, as streets are longer than that
const MAX_STATIONS = 6;
const SPARE = 2; // stations, for those where nothing leaves
const MAX_TRAINS = 6; // at one station
const MAX_BUSES = 9;
const BUSES_IN_ROW = 3;
const TRAINS_IN_ROW = 2;
const BUS_COLOR = 'b3261e';

// Kinds in the settings → modes of Transitous
const MODES = {
    bus: ['BUS'],
    suburban: ['SUBURBAN'],
    subway: ['SUBWAY'],
    tram: ['TRAM'],
    regional: ['REGIONAL_RAIL', 'REGIONAL_FAST_RAIL'],
};

const now = () => Date.now() / 1000;

function meters(a, b) {
    const y = (a.lat - b.lat) * 111320;
    const x = (a.lon - b.lon) * 111320 * Math.cos(a.lat * Math.PI / 180);
    return Math.hypot(x, y);
}

// “U Gänsemarkt (Oper)” and “Gänsemarkt” are the same station
const plain = name => name.replace(/^((S\+U|U\+S|[SU])\s+)+/, '').replace(/\s*\(.*?\)/g, '').trim() || name;

// A station is there many times: for each platform, and in more than one timetable
function group(stops) {
    const stations = [];
    for (const stop of stops) {
        const name = plain(stop.name);
        const known = stations.find(s => s.name === name && meters(s.stops[0], stop) < 400);
        if (known)
            known.stops.push(stop);
        else
            stations.push({name, stops: [stop]});
    }
    return stations;
}

function textColor(hex) {
    const [r, g, b] = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16));
    return r * 0.299 + g * 0.587 + b * 0.114 > 160 ? '#000000' : '#ffffff';
}

export class Departures {
    // memory: what the widget knew before the screen was locked
    constructor(settings, http, memory = {}) {
        this._settings = settings;
        this._http = http;
        this._memory = memory;
        this._timers = new Timers();
        this._boards = memory.boards ?? [];
        this._shown = new Set(memory.shown); // names of stations
        this.actor = column({style_class: 'cw-card cw-departures'});
        this.actor.add_child(label('Departures', 'cw-heading'));
        this._list = column({style_class: 'cw-departures-list'});
        this.actor.add_child(this._list);
        settings.connectObject(...['departures-mode', 'departures-count', 'departures-walk',
            'departures-stations', 'departures-kinds'].flatMap(key => [`changed::${key}`, () => {
                this._boards = [];
                this._reset();
            }]),
        // What is known stays until there is something for the new place
        'changed::latitude', () => this._reset(),
        // It is a little different every time
        'changed::location-accuracy', () => this._rough !== this._wasRough && this._reset(),
        'changed::departures-hide-missed', () => this._show(), this);
        this._reset();
    }

    get _place() {
        return this._settings.get_string('location-name') === '' ? null
            : {lat: this._settings.get_double('latitude'), lon: this._settings.get_double('longitude')};
    }

    get _rough() {
        return !this._fixed && this._settings.get_int('location-accuracy') > ROUGH;
    }

    get _fixed() {
        if (this._settings.get_string('departures-mode') !== 'fixed')
            return null;
        try {
            return JSON.parse(this._settings.get_string('departures-stations'));
        } catch {
            return [];
        }
    }

    get _modes() {
        return this._settings.get_strv('departures-kinds').flatMap(kind => MODES[kind] ?? []);
    }

    _reset() {
        this._stations = null;
        this._wasRough = this._rough;
        this._fetched = 0;
        this._run = {}; // answers to older questions don't count any more
        this._loading = false;
        this._on = this._modes.length > 0 && (this._fixed ? this._fixed.length > 0 : this._place !== null);
        this._show();
        if (this._open)
            this._tick();
    }

    opened() {
        this._open = true;
        this._tick();
    }

    preload() {
        if (this._on && !this._rough && !this._loading && now() - this._fetched > PRELOAD)
            this._refresh();
    }

    closed() {
        this._open = false;
        this._timers.clearAll();
    }

    _tick() {
        this._timers.set('tick', TICK * 1000, () => this._tick());
        this._show();
        if (this._on && !this._rough && !this._loading && now() - this._fetched > FRESH)
            this._refresh();
    }

    async _refresh() {
        const run = this._run;
        this._loading = true;
        try {
            if (!this._stations || now() - this._found > STOPS_FRESH) {
                const stations = await this._find();
                if (run !== this._run)
                    return;
                this._stations = stations;
                this._found = now();
            }
            const results = await Promise.allSettled(this._stations.map(s => this._board(s)));
            if (run !== this._run || this._destroyed)
                return;
            const failed = results.find(r => r.status === 'rejected');
            if (failed && results.every(r => r.status === 'rejected'))
                throw failed.reason;
            // A station that can't be asked right now keeps what it had
            this._boards = results.map((r, i) => r.value ??
                this._boards.find(b => b.station.name === this._stations[i].name) ?? {station: this._stations[i], departures: []});
        } catch (e) {
            if (isCancelled(e) || run !== this._run)
                return;
            console.warn(`[calendar-widgets] departures: ${e.message}`);
        } finally {
            if (run === this._run) {
                this._loading = false;
                this._fetched = now(); // also after a failure, to not ask all the time
            }
        }
        if (this._destroyed)
            return;
        this._memory.boards = this._boards;
        this._show();
    }

    async _find() {
        const place = this._place;
        const fixed = this._fixed;
        if (fixed) {
            const stations = fixed.map(s => ({name: plain(s.name), center: s, radius: 250}));
            return place ? this._walks(place, stations) : stations;
        }
        const mode = this._settings.get_string('departures-mode');
        const minutes = this._settings.get_int('departures-walk');
        const count = mode === 'walk' ? MAX_STATIONS : this._settings.get_int('departures-count');
        let stations = [];
        for (let radius = mode === 'walk' ? minutes * WALK * 1.4 : 700; ; radius *= 2.5) {
            stations = await this._around(place, radius);
            if (mode === 'walk' || stations.length >= count || radius > 4000)
                break;
        }
        // The nearest ones along a straight line are not always the nearest ones on foot
        stations = await this._walks(place, stations.slice(0, count + 6));
        return stations.sort((a, b) => a.walk - b.walk)
            .filter(s => mode !== 'walk' || s.walk <= minutes * 60).slice(0, count + SPARE);
    }

    async _around(place, radius) {
        const dLat = radius / 111320;
        const dLon = dLat / Math.cos(place.lat * Math.PI / 180);
        const stops = await this._http.json(query(`${API}/v1/map/stops`, {
            min: `${place.lat - dLat},${place.lon - dLon}`, max: `${place.lat + dLat},${place.lon + dLon}`,
        }));
        const modes = this._modes;
        return group(stops.filter(s => s.modes?.some(m => modes.includes(m)))).map(({name, stops: own}) => {
            const lat = own.reduce((sum, s) => sum + s.lat, 0) / own.length;
            const lon = own.reduce((sum, s) => sum + s.lon, 0) / own.length;
            const nearest = own.reduce((a, b) => meters(place, a) <= meters(place, b) ? a : b);
            return {
                name, center: {lat, lon}, entrance: nearest, distance: meters(place, nearest),
                radius: Math.ceil(Math.max(...own.map(s => meters({lat, lon}, s))) + 30),
            };
        }).filter(s => s.distance <= radius).sort((a, b) => a.distance - b.distance);
    }

    async _walks(place, stations) {
        if (!stations.length)
            return stations;
        const at = p => `${p.lat};${p.lon}`;
        let durations = [];
        try {
            durations = await this._http.json(query(`${API}/v1/one-to-many`, {
                one: at(place), many: stations.map(s => at(s.entrance ?? s.center)).join(','),
                mode: 'WALK', max: 3600, maxMatchingDistance: 250, arriveBy: false,
            }));
        } catch (e) {
            if (isCancelled(e))
                throw e;
            // Estimated below
        }
        return stations.map((s, i) => ({
            ...s, walk: durations[i]?.duration ?? meters(place, s.entrance ?? s.center) / WALK * 60,
        }));
    }

    async _board(station) {
        const modes = this._modes;
        const data = await this._http.json(query(`${API}/v5/stoptimes`, {
            center: `${station.center.lat},${station.center.lon}`, radius: station.radius, n: 60, mode: modes.join(','),
        }));
        const seen = new Set();
        const departures = [];
        for (const {place, mode, displayName, routeShortName, headsign, routeColor, realTime, cancelled, tripCancelled} of data.stopTimes) {
            const line = displayName || routeShortName;
            if (cancelled || tripCancelled || place.cancelled || !line || !place.departure ||
                !modes.includes(mode) || plain(place.name) !== station.name)
                continue;
            const planned = Date.parse(place.scheduledDeparture) / 1000;
            const key = [line, headsign, planned].join('|');
            if (seen.has(key))
                continue;
            seen.add(key);
            departures.push({
                line, headsign, bus: mode === 'BUS', time: Date.parse(place.departure) / 1000,
                late: realTime ? Math.round((Date.parse(place.departure) / 1000 - planned) / 60) : 0,
                color: mode === 'BUS' ? BUS_COLOR : /^[\da-f]{6}$/i.test(routeColor ?? '') ? routeColor : '55555c',
            });
        }
        return {station, departures: departures.sort((a, b) => a.time - b.time)};
    }

    _show() {
        this._list.destroy_all_children();
        if (this._on && this._rough) {
            const text = label(`Your place is only guessed as near ${this._settings.get_string('location-name')}. Click to choose it.`, 'cw-dim');
            text.clutter_text.set({line_wrap: true, ellipsize: Pango.EllipsizeMode.NONE});
            const button = new St.Button({child: text, can_focus: true, x_expand: true, accessible_name: text.text});
            button.connect('clicked', () => {
                Main.panel.closeCalendar();
                Main.extensionManager.openExtensionPrefs('calendar-widgets@local', '', {});
            });
            this._list.add_child(button);
            this.actor.visible = true;
            this.onChanged?.();
            return;
        }
        const time = now();
        const hideMissed = this._settings.get_boolean('departures-hide-missed');
        const boards = this._boards.map(({station, departures}) => {
            const from = time + (hideMissed ? station.walk ?? 0 : -20);
            const next = departures.filter(d => d.time >= from);
            return {station, next, departures: next.filter(d => d.time < time + AHEAD)};
        });
        // Those that you chose always show, others only when something leaves there
        const mode = this._settings.get_string('departures-mode');
        const count = mode === 'fixed' ? boards.length : mode === 'walk' ? MAX_STATIONS : this._settings.get_int('departures-count');
        // While newer ones are loaded, those that were there keep their place
        const old = now() - this._fetched > FRESH;
        const busy = mode === 'fixed' ? boards
            : boards.filter(b => b.departures.length || (old && this._shown.has(b.station.name)));
        const shown = busy.slice(0, count);
        if (!old)
            this._memory.shown = this._shown = new Set(shown.map(b => b.station.name));
        shown.forEach(b => this._list.add_child(this._station(b.station, b.departures, time)));
        const soon = shown.some(b => b.departures.length || (old && this._shown.has(b.station.name)));
        // At night for example
        const later = soon ? [] : boards.filter(b => b.next.length).slice(0, count);
        if (later.length) {
            this._list.destroy_all_children();
            later.forEach(b => this._list.add_child(this._later(b.station, b.next[0])));
        }
        // No empty card where nothing leaves at all
        this.actor.visible = this._on && (soon || later.length > 0);
        // Nor does the card get lower until then
        if (!this._list.get_stage()) {
            // Has no style yet, so its height would be wrong
        } else if (!old) {
            this._memory.height = this._list.get_preferred_height(-1)[1];
        } else if (this._list.get_preferred_height(-1)[1] < (this._memory.height ?? 0)) {
            // Not with a least height for the list: the shell ends when that is more than the natural one
            const rest = new St.Widget({height: 0});
            this._list.add_child(rest);
            rest.height = Math.max(0, this._memory.height - this._list.get_preferred_height(-1)[1]);
        }
        this.onChanged?.();
    }

    // The first one after a long break
    _later(station, departure) {
        const line = row({style_class: 'cw-later'});
        const name = label(station.name, 'cw-dim cw-bold', {x_expand: true});
        name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        line.add_child(name);
        line.add_child(label('next', 'cw-dim'));
        line.add_child(this._badge(departure));
        line.add_child(label(GLib.DateTime.new_from_unix_local(Math.floor(departure.time)).format('%H:%M'), 'cw-small cw-bold cw-numbers'));
        return line;
    }

    _station(station, departures, time) {
        const box = column({style_class: 'cw-station'});
        const head = row();
        const name = label(station.name, 'cw-dim cw-bold', {x_expand: true});
        name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        head.add_child(name);
        if (station.walk !== undefined)
            head.add_child(label(`${Math.max(1, Math.round(station.walk / 60))} min walk`, 'cw-dim'));
        box.add_child(head);

        const minutes = d => Math.max(0, Math.floor((d.time - time) / 60));
        const lines = new Map();
        departures.filter(d => !d.bus).forEach(d => {
            const key = `${d.line}|${d.headsign}`;
            lines.set(key, [...lines.get(key) ?? [], d]);
        });
        const cut = (text, style) => {
            const line = label(text, style, {x_expand: true, natural_width: 40});
            line.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            return line;
        };
        const trains = [...lines.values()].slice(0, MAX_TRAINS).map(next => {
            const tile = column({style_class: 'cw-train'});
            const about = row({style_class: 'cw-departure'});
            about.add_child(this._badge(next[0]));
            about.add_child(cut(`${next.slice(0, 2).map(minutes).join(', ')} min`, 'cw-small cw-bold cw-numbers'));
            if (next[0].late > 0)
                about.add_child(label(`+${next[0].late}`, 'cw-late'));
            tile.add_child(about);
            tile.add_child(cut(next[0].headsign, 'cw-dim'));
            return tile;
        });
        this._rows(box, trains, TRAINS_IN_ROW);

        // Only the next one of each line
        const buses = departures.filter((d, i) => d.bus && departures.findIndex(o => o.bus && o.line === d.line) === i)
            .slice(0, MAX_BUSES).map(bus => {
                const tile = row({style_class: 'cw-bus'});
                tile.add_child(this._badge(bus));
                const wait = label(`${minutes(bus)} min`, 'cw-small cw-bold cw-numbers', {x_expand: true});
                wait.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                tile.add_child(wait);
                return tile;
            });
        this._rows(box, buses, BUSES_IN_ROW);
        if (!departures.length)
            box.add_child(label(this._loading ? 'Loading…' : 'Nothing soon', 'cw-dim'));
        return box;
    }

    // Tiles that fill the width, also when the last row is not full
    _rows(box, tiles, inRow) {
        for (let i = 0; i < tiles.length; i += inRow) {
            const line = row({style_class: 'cw-tiles'});
            line.layout_manager.homogeneous = true;
            tiles.slice(i, i + inRow).forEach(tile => line.add_child(tile));
            box.add_child(line);
        }
    }

    _badge({line, color}) {
        return new St.Label({
            text: line, style_class: 'cw-badge', y_align: Clutter.ActorAlign.CENTER,
            style: `background-color: #${color}; color: ${textColor(color)};`,
        });
    }

    destroy() {
        this._destroyed = true;
        this._run = null;
        this._timers.clearAll();
        this._settings.disconnectObject(this);
        this.actor.destroy();
    }
}
