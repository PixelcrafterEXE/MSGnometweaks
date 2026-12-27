// Weather of Open-Meteo. Hidden until there is some. Under the pointer the card grows over the photo and shows the rain radar.
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {RainMap} from './rainmap.js';
import {Timers, column, isCancelled, label, query, row} from './util.js';

const API = 'https://api.open-meteo.com/v1/forecast';
const FRESH = 15 * 60; // seconds
const HOURS = 6;
const MAP_HEIGHT = 300; // when there is no photo to cover
const HOVER_IN = 200, HOVER_OUT = 300; // milliseconds

// WMO weather codes
function describe(code, isDay) {
    const time = isDay ? '' : '-night';
    if (code <= 1)
        return ['Clear', `weather-clear${time}-symbolic`];
    if (code === 2)
        return ['Partly cloudy', `weather-few-clouds${time}-symbolic`];
    if (code === 3)
        return ['Cloudy', 'weather-overcast-symbolic'];
    if (code <= 48)
        return ['Fog', 'weather-fog-symbolic'];
    if (code <= 57)
        return ['Drizzle', 'weather-showers-scattered-symbolic'];
    if (code <= 67)
        return ['Rain', 'weather-showers-symbolic'];
    if (code <= 77 || code === 85 || code === 86)
        return ['Snow', 'weather-snow-symbolic'];
    if (code <= 82)
        return ['Showers', 'weather-showers-scattered-symbolic'];
    return ['Thunderstorm', 'weather-storm-symbolic'];
}

export class Weather {
    // memory: what the widget knew before the screen was locked
    constructor(settings, http, memory = {}) {
        this._settings = settings;
        this._http = http;
        this._memory = memory;
        this.actor = column({style_class: 'cw-card cw-weather', x_expand: true, y_expand: true, y_align: Clutter.ActorAlign.END, visible: false});
        this._timers = new Timers();
        this.grown = false; // over the photo, under the pointer
        this._pinned = 0;
        // How many pixels above the closed card the map may cover
        this.space = () => this.actor.get_parent().height - this.closedHeight;
        this._map = new RainMap(settings, http, () => {
            this._shut = true;
            this.collapse();
        });
        this.actor.add_child(this._map.actor);

        const info = column();
        const now = row({style_class: 'cw-weather-now'});
        this._icon = new St.Icon({icon_name: 'weather-overcast-symbolic', icon_size: 24, y_align: Clutter.ActorAlign.CENTER});
        const texts = column();
        this._title = label('Weather', 'cw-bold');
        this._detail = label('', 'cw-dim');
        this._detail.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        texts.add_child(this._title);
        texts.add_child(this._detail);
        this._temperature = label('', 'cw-temperature');
        [this._icon, texts, this._temperature].forEach(a => now.add_child(a));
        info.add_child(now);
        this._hours = row({style_class: 'cw-hours'});
        info.add_child(this._hours);

        this._button = new St.Button({child: info, can_focus: true, x_expand: true, accessible_name: 'Weather and rain map'});
        this._button.connect('clicked', () => {
            if (this.grown && !this.actor.hover)
                this.collapse(); // with the keyboard
            else
                this._expand();
        });
        this.actor.add_child(this._button);

        this.actor.reactive = true;
        this.actor.track_hover = true;
        this.actor.connect('notify::hover', () => {
            if (!this.actor.hover) {
                this._shut = false;
                this._timers.set('hover', HOVER_OUT, () => this.collapse());
            } else if (this.grown) {
                this._timers.clear('hover');
            } else if (!this._shut) {
                this._timers.set('hover', HOVER_IN, () => this._expand());
            }
        });
        this._changed = settings.connect('changed::latitude', () => {
            this._fetched = 0;
            this._load();
        });
        if (memory.data) {
            this._fetched = memory.fetched;
            this._show(memory.data);
        }
    }

    get _located() {
        return this._settings.get_string('location-name') !== '';
    }

    get closedHeight() {
        return this.actor.visible ? this.actor.get_preferred_height(-1)[1] - this._map.actor.height : 0;
    }

    preload() {
        this._load();
    }

    opened() {
        this._isOpen = true;
        this._rest(false);
        this._load();
    }

    _load() {
        if (!this._located) {
            this._fetched = 0;
            this.actor.visible = false;
            return;
        }
        // The monotonic time would stand still while the computer sleeps
        if (Date.now() / 1000 - (this._fetched ?? 0) < FRESH)
            return;
        this._fetch().catch(e => {
            if (isCancelled(e))
                return;
            console.warn(`[calendar-widgets] weather: ${e.message}`);
        });
    }

    async _fetch() {
        const data = await this._http.json(query(API, {
            latitude: this._settings.get_double('latitude'),
            longitude: this._settings.get_double('longitude'),
            current: 'temperature_2m,weather_code,is_day',
            hourly: 'temperature_2m,weather_code,is_day',
            forecast_hours: 13,
            timezone: 'auto',
        }));
        if (this._destroyed)
            return;
        this._fetched = Date.now() / 1000;
        Object.assign(this._memory, {data, fetched: this._fetched});
        this._show(data);
    }

    _show({current, hourly}) {
        const [name, icon] = describe(current.weather_code, current.is_day);
        this._icon.icon_name = icon;
        this._title.text = name;
        this._temperature.text = `${Math.round(current.temperature_2m)}°`;
        this._detail.text = `${this._settings.get_string('location-name')} · ${this._rain(current, hourly)}`;
        this._hours.destroy_all_children();
        for (let i = 1; i <= HOURS; i++) {
            const box = column();
            box.add_child(label(hourly.time[i].slice(11, 13), 'cw-dim', {x_align: Clutter.ActorAlign.CENTER}));
            const value = new St.BoxLayout({style_class: 'cw-hour', x_align: Clutter.ActorAlign.CENTER, x_expand: true});
            value.add_child(new St.Icon({
                icon_name: describe(hourly.weather_code[i], hourly.is_day[i])[1], icon_size: 14,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            value.add_child(label(`${Math.round(hourly.temperature_2m[i])}°`, 'cw-small'));
            box.add_child(value);
            this._hours.add_child(box);
        }
        this.actor.visible = this._located;
    }

    // Tells the same as the icons of the hours
    _rain(current, hourly) {
        const codes = hourly.weather_code;
        const wet = code => code >= 51;
        const name = code => (code >= 71 && code <= 77) || code === 85 || code === 86 ? 'snow' : 'rain';
        const change = codes.findIndex((code, i) => i >= 1 && wet(code) !== wet(current.weather_code));
        const time = hourly.time[change]?.slice(11);
        if (wet(current.weather_code))
            return change === -1 ? `${name(current.weather_code)} for hours` : `${name(current.weather_code)} until ${time}`;
        return change === -1 ? 'no rain ahead' : `${name(codes[change])} from ${time}`;
    }

    _expand() {
        this._timers.clear('hover');
        // One that stays open is large enough
        if (!this._located || this.grown || this._pinned)
            return;
        const covered = this.space();
        this.grown = true;
        this._map.close.visible = true;
        this._map.show(this._button.width, Math.max(covered, covered < 150 ? MAP_HEIGHT : 0));
    }

    // Keeps the map open with this height, where the column would be empty. 0 is not at all.
    pin(height) {
        this._pinned = height;
        if (this._isOpen && !this.grown)
            this._rest(false);
    }

    // As it is without the pointer
    _rest(animate) {
        this._map.close.visible = false;
        if (!this._isOpen || !this._located || !this._pinned)
            this._map.hide(animate);
        else if (this._button.width > 1)
            this._map.show(this._button.width, this._pinned, animate);
    }

    collapse(animate = true) {
        this._timers.clear('hover');
        this.grown = false;
        this._rest(animate);
    }

    closed() {
        this._isOpen = false;
        this._shut = false;
        this.collapse(false);
    }

    destroy() {
        this._destroyed = true;
        this._settings.disconnect(this._changed);
        this._timers.clearAll();
        this._map.destroy();
        this.actor.destroy();
    }
}
