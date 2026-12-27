// Cards of the dashboards of Home Assistant and devices of its rooms, as chosen in the preferences
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

import {HomeIcons} from './homeicons.js';
import {HomeLink, Refused} from './homelink.js';
import {inNetworks} from './network.js';
import {Timers, column, cover, decode, iconButton, label, row, scaleFactor, secret, toContent} from './util.js';

const LINGER = 60 * 1000; // milliseconds that the connection stays after the menu has closed
const AGAIN = [2, 5, 15, 60]; // seconds until another try
const PATIENCE = 5000;
const COLUMNS = 2;
const LIST_COLUMNS = 3; // of the small tiles in an automatic list
const ART = 44; // pixels
const TOGGLES = ['light', 'switch', 'input_boolean', 'fan', 'cover', 'lock', 'media_player', 'climate', 'automation', 'humidifier', 'siren', 'select', 'input_select'];
const MOST = 12; // devices of an automatic list
const TAB_STEP = 70; // pixels for a step of the wheel
const WALL_FRESH = 5 * 60 * 1e6; // microseconds
const MANY = 500; // of the library, to find those that were pinned
const RUN_ONLY = ['scene', 'script', 'button', 'input_button'];
const ICONS = {
    light: 'display-brightness-symbolic', switch: 'system-shutdown-symbolic', input_boolean: 'system-shutdown-symbolic',
    fan: 'weather-windy-symbolic', cover: 'view-dual-symbolic', lock: 'changes-prevent-symbolic',
    media_player: 'audio-speakers-symbolic', climate: 'temperature-symbolic', select: 'view-list-symbolic', input_select: 'view-list-symbolic',
    sensor: 'speedometer-symbolic', binary_sensor: 'dialog-information-symbolic',
};
// What on and off mean for a sensor
const MEANS = {
    door: ['Open', 'Closed'], window: ['Open', 'Closed'], opening: ['Open', 'Closed'], garage_door: ['Open', 'Closed'],
    motion: ['Detected', 'Clear'], occupancy: ['Detected', 'Clear'], presence: ['Home', 'Away'], connectivity: ['Connected', 'Disconnected'],
    running: ['Running', 'Not running'], problem: ['Problem', 'OK'], lock: ['Unlocked', 'Locked'], moisture: ['Wet', 'Dry'],
};

const words = state => state.charAt(0).toUpperCase() + state.slice(1).replaceAll('_', ' ');
const rounded = number => `${Math.round(number * 10) / 10}`;

// What a template makes: a list of names or of rows, or a text with names
function toItems(result) {
    const list = Array.isArray(result) ? result : typeof result === 'string' ? result.split(/[\s,]+/) : [];
    return list.map(e => typeof e === 'string' ? {entity: e.trim(), name: ''} : {entity: e?.entity ?? e?.entity_id, name: e?.name ?? ''})
        .filter(e => /^\w+\.\w+$/.test(e.entity ?? ''));
}

function read({state, attributes}, domain) {
    if (['unavailable', 'unknown'].includes(state))
        return words(state);
    if (domain === 'binary_sensor')
        return (MEANS[attributes.device_class] ?? ['On', 'Off'])[state === 'on' ? 0 : 1];
    if (attributes.device_class === 'timestamp')
        return GLib.DateTime.new_from_iso8601(state, null)?.to_local().format('%a %H:%M') ?? state;
    if (state !== '' && !Number.isNaN(Number(state)))
        return [rounded(Number(state)), attributes.unit_of_measurement].filter(t => t).join(' ');
    return words(state);
}
const ON = ['on', 'open', 'unlocked', 'playing', 'heat', 'cool', 'auto', 'heat_cool'];

export class Home {
    constructor(settings, http) {
        this._settings = settings;
        this._http = http;
        this._tries = 0;
        this._pending = new Map(); // what a click should lead to, until the device tells
        this._notes = new Map();
        this._covers = new Map(); // of the cover walls
        this._icons = new HomeIcons(this._http);
        this._found = new Map(); // of the automatic lists: template → devices
        this._timers = new Timers();
        this._states = new Map();
        this.actor = column({style_class: 'cw-card cw-home', visible: false});
        const header = row();
        header.add_child(label('Home', 'cw-heading', {x_expand: true}));
        this._climate = label('', 'cw-small');
        header.add_child(this._climate);
        this.actor.add_child(header);
        this._tabs = row({style_class: 'cw-tabs'});
        this._tabsView = new St.ScrollView({
            style_class: 'cw-tabs-view hfade', enable_mouse_scrolling: false, hscrollbar_policy: St.PolicyType.EXTERNAL, vscrollbar_policy: St.PolicyType.NEVER,
            x_expand: true, child: this._tabs,
        });
        this._tabsView.reactive = true;
        this._tabsView.connect('scroll-event', (_v, event) => this._scrollTabs(event));
        this.actor.add_child(this._tabsView);
        this._grid = column({style_class: 'cw-devices'});
        this.actor.add_child(this._grid);
        // Not while a layout is going on
        this._grid.connect('notify::width', () => this._timers.set('level', 30, () => this._level()));
        this._settingIds = ['home-url', 'home-network', 'home-pages', 'home-rooms', 'secrets-changed'].map(key =>
            settings.connect(`changed::${key}`, () => {
                this._drop();
                this._refused = false;
                this._build();
                // Several devices are chosen one after another
                this._timers.set('connect', 1000, () => this._connect());
            }));
        this._network = Gio.NetworkMonitor.get_default();
        // It takes a moment until there is an address
        this._networkId = this._network.connect('network-changed', () => {
            if (this._settings.get_string('home-network'))
                this._timers.set('network', 2000, () => this._connect());
        });
        this._build();
        // So that the first opened menu has the states already
        this._connect();
    }

    get _url() {
        return this._settings.get_string('home-url');
    }

    _build() {
        const list = key => {
            try {
                return JSON.parse(this._settings.get_string(key));
            } catch {
                return [];
            }
        };
        this._rooms = [
            ...list('home-pages'),
            ...list('home-rooms').map(r => ({...r, cards: r.devices.map(entity => ({kind: 'tile', entity, name: ''}))})),
        ];
        this._tabs.destroy_all_children();
        this._tabsView.visible = this._rooms.length > 1;
        this._buttons = this._rooms.map((room, i) => {
            const name = new St.Label({text: room.name, x_align: Clutter.ActorAlign.CENTER});
            // Tabs that don't fit are reached with the wheel
            name.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            const tab = new St.Button({child: name, style_class: 'cw-tab', can_focus: true, x_expand: true, accessible_name: room.name});
            tab.connect('clicked', () => this._select(i));
            this._tabs.add_child(tab);
            return tab;
        });
        this._usables = null;
        this._makePages();
        this._select(Math.min(this._room ?? 0, Math.max(0, this._rooms.length - 1)));
    }

    // Whether there is anything to see or to switch
    _available(id) {
        const known = this._states.get(id);
        return !!known && known.state !== 'unavailable';
    }

    _usable(card) {
        return card.kind === 'auto' || (card.entities ?? card.items?.map(i => i.entity) ?? [card.entity]).some(id => this._available(id));
    }

    // Only what is available has a place. Builds the page again when that has changed.
    _check() {
        const now = JSON.stringify(this._rooms.map(r => r.cards.map(c => c.items ? c.items.map(i => this._available(i.entity)) : this._usable(c))));
        if (now === this._usables)
            return false;
        this._usables = now;
        this._buttons.forEach((tab, i) => (tab.visible = this._rooms[i].cards.some(c => this._usable(c))));
        const shown = this._buttons.filter(tab => tab.visible);
        this._tabsView.visible = shown.length > 1;
        this._makePages();
        this._select(this._buttons[this._room]?.visible ? this._room : Math.max(0, this._buttons.indexOf(shown[0])));
        return true;
    }

    // The wheel goes up and down, but the tabs lie side by side
    _scrollTabs(event) {
        if (event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED)
            return Clutter.EVENT_STOP;
        const {hadjustment} = this._tabsView;
        const {UP, LEFT, DOWN, RIGHT, SMOOTH} = Clutter.ScrollDirection;
        const direction = event.get_scroll_direction();
        let by = [DOWN, RIGHT].includes(direction) ? 1 : [UP, LEFT].includes(direction) ? -1 : 0;
        if (direction === SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            by = Math.abs(dx) > Math.abs(dy) ? dx : dy;
        }
        const last = hadjustment.upper - hadjustment.page_size;
        const from = hadjustment.get_transition('value')?.get_interval().peek_final_value() ?? hadjustment.value;
        const to = Math.min(last, Math.max(0, from + by * TAB_STEP * scaleFactor()));
        hadjustment.remove_transition('value');
        // The steps of a touchpad are smooth already
        if (Math.abs(by) < 1)
            hadjustment.value = to;
        else
            hadjustment.ease(to, {duration: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        return Clutter.EVENT_STOP;
    }

    _select(index) {
        this._room = index;
        this._buttons.forEach((tab, i) => (tab.checked = i === index));
        const tab = this._buttons[index];
        const {hadjustment} = this._tabsView;
        if (tab?.has_allocation() && hadjustment.page_size) {
            hadjustment.ease(Math.max(0, tab.allocation.x1 + tab.width / 2 - hadjustment.page_size / 2), {
                duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        this._pages.forEach(({page}, i) => (page.visible = i === index));
        this._update();
    }

    // All of them are there from the start, so that changing between them loads nothing again
    _makePages() {
        this._grid.destroy_all_children();
        this._pages = this._rooms.map(room => this._makePage(room));
        this._pages.forEach(({page}) => this._grid.add_child(page));
    }

    _makePage(room) {
        const page = column({style_class: 'cw-devices', visible: false});
        const tiles = [];
        const flush = () => {
            this._tiles(page, tiles);
            tiles.length = 0;
        };
        this._shown = [];
        for (const card of (room.cards).filter(c => this._usable(c))) {
            if (card.kind === 'tile') {
                tiles.push(this._device(card.entity, card.name, card.brightness));
                continue;
            }
            const make = {media: () => this._media(card), climate: () => this._thermostat(card), entities: () => this._entities(card),
                auto: () => this._auto(card), wall: () => this._wall(card)}[card.kind];
            if (make) {
                flush();
                page.add_child(make());
            }
        }
        flush();
        return {page, shown: this._shown};
    }

    // Every page has the height of the tallest, or all other widgets would move with each change
    _level() {
        if (this._destroyed || !this._grid.get_stage())
            return;
        const width = this._grid.has_allocation() ? this._grid.width : -1;
        // Pages that were never shown don't have their spacing yet
        const style = actor => {
            actor.ensure_style?.();
            actor.get_children().forEach(style);
        };
        this._pages.filter(({page}) => !page.mapped).forEach(({page}) => style(page));
        this._pages.forEach(({shown}) => shown.forEach(({reserve}) => reserve?.(width)));
        const height = Math.max(0, ...this._pages.filter((_p, i) => this._buttons[i].visible).map(({page}) => page.get_preferred_height(width)[1]));
        if (height !== this._height) {
            this._height = height;
            // Not only the least height: the shell stops when that is above the natural one
            this._grid.height = height || -1;
        }
    }

    _tiles(box, tiles, columns = COLUMNS) {
        for (let i = 0; i < tiles.length; i += columns) {
            const line = row({style_class: 'cw-device-row'});
            line.layout_manager.homogeneous = true;
            tiles.slice(i, i + columns).forEach(tile => line.add_child(tile));
            // The last ones are as wide as the others
            for (let gap = tiles.length; i > 0 && gap < i + columns; gap++)
                line.add_child(new St.Widget({x_expand: true}));
            box.add_child(line);
        }
    }

    // The name of a device. "Office lamp" in the tab "Office" is "Lamp".
    _name(id, own) {
        if (own)
            return own;
        const room = this._rooms[this._room]?.name ?? '';
        let title = this._states.get(id)?.attributes.friendly_name ?? id;
        if (room && title.toLowerCase().startsWith(`${room.toLowerCase()} `))
            title = title.slice(room.length + 1);
        return title.charAt(0).toUpperCase() + title.slice(1);
    }

    _texts(...styles) {
        const texts = column({y_align: Clutter.ActorAlign.CENTER, x_expand: true});
        const labels = styles.map(style => label('', style));
        labels.forEach(l => {
            l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            texts.add_child(l);
        });
        return [texts, ...labels];
    }

    // onMove gets the value while it is dragged, but not for each pixel
    _slider(id, name, onMove) {
        const slider = new Slider(0);
        slider.set({x_expand: true, accessible_name: name});
        let ours = false;
        const send = () => onMove(slider.value);
        slider.connect('notify::value', () => {
            if (ours)
                return;
            slider.busy = true;
            if (!this._timers.has(`slide ${id}`))
                this._timers.set(`slide ${id}`, 250, send);
            // The device needs a moment, meanwhile its old value would make the slider jump
            this._timers.set(`busy ${id}`, 1500, () => (slider.busy = false));
        });
        slider.showValue = value => {
            if (slider.busy)
                return;
            ours = true;
            slider.value = value;
            ours = false;
        };
        return slider;
    }

    _device(id, own = '', brightness = false, small = false) {
        const [domain] = id.split('.');
        const content = small ? column({style_class: 'cw-device-small'}) : row({style_class: 'cw-device-content'});
        const icon = new St.Icon({
            icon_name: ICONS[domain] ?? 'media-playback-start-symbolic', icon_size: 16,
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
        });
        content.add_child(icon);
        let gone = false;
        icon.connect('destroy', () => (gone = true));
        let wanted = null;
        const showIcon = name => {
            if (name === wanted)
                return;
            wanted = name;
            this._icons.get(name).then(own => {
                if (!gone && own && name === wanted)
                    icon.gicon = own;
            }).catch(logError);
        };
        const [texts, name, state] = this._texts(small ? 'cw-bold cw-smaller' : 'cw-bold cw-small', 'cw-smaller');
        if (small)
            [name, state].forEach(l => (l.x_align = Clutter.ActorAlign.CENTER));
        content.add_child(texts);
        const button = new St.Button({style_class: small ? 'cw-device cw-device-tight' : 'cw-device', child: content, can_focus: true, x_expand: true});
        button.connect('clicked', () => this._activate(id));
        const slider = brightness ? this._slider(id, 'Brightness', value =>
            this._run(id, 'light', 'turn_on', {brightness_pct: Math.max(1, Math.round(value * 100))})) : null;
        if (slider)
            texts.add_child(slider);
        const acts = TOGGLES.includes(domain) || RUN_ONLY.includes(domain);
        this._shown.push({id, state, update: known => {
            name.text = this._name(id, own);
            showIcon(known?.attributes.icon);
            const lost = !known || known.state === 'unavailable';
            const now = this._pending.get(id)?.to ?? known?.state ?? '';
            const on = !lost && acts && ON.includes(now) && !RUN_ONLY.includes(domain);
            const song = domain === 'media_player' && now === 'playing' ? known.attributes.media_title : null;
            const level = known?.attributes.brightness;
            state.text = this._notes.get(id) ?? (lost ? 'Unavailable' : RUN_ONLY.includes(domain) ? 'Activate'
                : song || (on && level ? `${Math.round(level / 2.55)} %` : read({...known, state: now}, domain)));
            if (small && RUN_ONLY.includes(domain)) {
                // Its place is needed for the name, which gives way to what a click has done
                state.visible = false;
                name.text = this._notes.get(id) ?? name.text;
            }
            if (slider) {
                slider.visible = on;
                slider.showValue((level ?? 0) / 255);
            }
            button.checked = on;
            button.reactive = !lost && acts;
            button.can_focus = acts;
            button.accessible_name = `${name.text}, ${state.text}`;
        }});
        return button;
    }

    _media({entity: id, name: own}) {
        const card = column({style_class: 'cw-home-card'});
        const top = row({style_class: 'cw-device-content'});
        const art = new St.Bin({style: `width: ${ART}px; height: ${ART}px;`, y_align: Clutter.ActorAlign.CENTER});
        const [texts, name, title, artist] = this._texts('cw-dim cw-smaller', 'cw-bold cw-small', 'cw-smaller');
        const press = (icon, about, service) => iconButton(icon, about, 'cw-flat-button', () => this._run(id, 'media_player', service));
        const previous = press('media-skip-backward-symbolic', 'Previous', 'media_previous_track');
        const play = iconButton('media-playback-start-symbolic', 'Play or pause', 'cw-flat-button', () => this._activate(id));
        const next = press('media-skip-forward-symbolic', 'Next', 'media_next_track');
        [art, texts, previous, play, next].forEach(a => top.add_child(a));
        const volume = this._slider(id, 'Volume', value =>
            this._run(id, 'media_player', 'volume_set', {volume_level: Math.round(value * 100) / 100}));
        card.add_child(top);
        card.add_child(volume);
        let picture = null;
        this._shown.push({id, state: title, update: known => {
            const {media_title: song, media_artist: by, volume_level: level, entity_picture: path} = known?.attributes ?? {};
            const now = this._pending.get(id)?.to ?? known?.state ?? 'unavailable';
            const active = ['playing', 'paused', 'buffering'].includes(now);
            name.text = this._name(id, own);
            title.text = this._notes.get(id) ?? (active && song ? song : words(now));
            artist.text = active ? by ?? '' : '';
            artist.visible = artist.text !== '';
            previous.visible = next.visible = active;
            play.visible = now !== 'unavailable';
            play.child.icon_name = now === 'playing' ? 'media-playback-pause-symbolic' : active ? 'media-playback-start-symbolic' : 'system-shutdown-symbolic';
            volume.visible = level !== undefined && now !== 'unavailable';
            volume.showValue(level ?? 0);
            const wanted = active && path?.startsWith('/') ? path : null;
            art.visible = !!wanted;
            if (wanted === picture)
                return;
            picture = wanted;
            if (wanted) {
                this._picture(wanted).then(content => wanted === picture && !this._destroyed && art.get_stage() && (art.content = content))
                    .catch(e => console.warn(`[calendar-widgets] Home Assistant: ${e.message}`));
            }
        }});
        return card;
    }

    // The path has its own key for this one picture
    async _picture(path, size = ART * scaleFactor()) {
        const pixbuf = await decode(await this._http.bytes(path.startsWith('/') ? `${this._url}${path}` : path));
        return toContent(cover(pixbuf, size, size), 6 * scaleFactor());
    }

    _thermostat({entity: id, name: own}) {
        const card = column({style_class: 'cw-home-card'});
        const top = row({style_class: 'cw-device-content'});
        const [texts, name, state] = this._texts('cw-bold cw-small', 'cw-smaller');
        const target = label('', 'cw-bold cw-numbers', {y_align: Clutter.ActorAlign.CENTER});
        let wanted = null;
        const change = direction => {
            const {temperature, target_temp_step: step = 0.5, min_temp: min = 5, max_temp: max = 35} = this._states.get(id)?.attributes ?? {};
            const from = wanted ?? temperature;
            if (from === undefined || from === null)
                return;
            wanted = Math.min(max, Math.max(min, from + direction * step));
            target.text = `${rounded(wanted)}°`;
            // Several clicks are one change
            this._timers.set(`target ${id}`, 700, () => {
                this._run(id, 'climate', 'set_temperature', {temperature: wanted});
                this._timers.set(`target ${id}`, 3000, () => {
                    wanted = null;
                    this._update();
                });
            });
        };
        const less = iconButton('list-remove-symbolic', 'Colder', 'cw-flat-button', () => change(-1));
        const more = iconButton('list-add-symbolic', 'Warmer', 'cw-flat-button', () => change(1));
        [texts, less, target, more].forEach(a => top.add_child(a));
        const modes = row({style_class: 'cw-tabs'});
        card.add_child(top);
        card.add_child(modes);
        let list = '';
        this._shown.push({id, state, update: known => {
            const {current_temperature: current, temperature, hvac_modes: all = []} = known?.attributes ?? {};
            const now = known?.state ?? 'unavailable';
            name.text = this._name(id, own);
            state.text = this._notes.get(id) ?? [typeof current === 'number' ? `${rounded(current)}° now` : '', words(now)].filter(t => t).join(' · ');
            const goal = wanted ?? temperature;
            [less, target, more].forEach(a => (a.visible = typeof goal === 'number' && now !== 'unavailable'));
            target.text = typeof goal === 'number' ? `${rounded(goal)}°` : '';
            if (list !== all.join()) {
                list = all.join();
                modes.destroy_all_children();
                all.slice(0, 5).forEach(mode => {
                    const tab = new St.Button({label: words(mode), style_class: 'cw-tab', can_focus: true, x_expand: true});
                    tab.mode = mode;
                    tab.connect('clicked', () => this._run(id, 'climate', 'set_hvac_mode', {hvac_mode: mode}));
                    modes.add_child(tab);
                });
            }
            modes.visible = all.length > 1 && now !== 'unavailable';
            modes.get_children().forEach(tab => (tab.checked = tab.mode === now));
        }});
        return card;
    }

    _entities({title, items}) {
        const card = column({style_class: 'cw-home-card cw-home-list'});
        if (title)
            card.add_child(label(title, 'cw-bold cw-small'));
        items.filter(i => this._available(i.entity)).forEach(({entity, name}) => card.add_child(this._line(entity, name)));
        return card;
    }

    _line(id, own) {
        const [domain] = id.split('.');
        const acts = TOGGLES.includes(domain) || RUN_ONLY.includes(domain);
        const line = row({style_class: 'cw-device-content'});
        const name = label('', 'cw-small', {x_expand: true});
        name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const state = label('', 'cw-small cw-bold cw-numbers');
        line.add_child(name);
        line.add_child(state);
        const button = new St.Button({child: line, style_class: 'cw-home-line', x_expand: true, can_focus: acts, reactive: acts});
        button.connect('clicked', () => this._activate(id));
        this._shown.push({id, state, update: known => {
            name.text = this._name(id, own);
            state.text = this._notes.get(id) ?? (!known ? 'Unavailable' : RUN_ONLY.includes(domain) ? 'Activate'
                : read({...known, state: this._pending.get(id)?.to ?? known.state}, domain));
            button.reactive = acts && !!known && known.state !== 'unavailable';
            button.accessible_name = `${name.text}, ${state.text}`;
        }});
        return button;
    }

    // The devices that fit now, in the order of the card
    _sorted({templates, without, first, sort}) {
        const gone = new Set((this._found.get(without) ?? []).map(e => e.entity));
        const all = [...first, ...templates.flatMap(t => this._found.get(t) ?? []).filter(e => !gone.has(e.entity))];
        const items = all.filter((e, i) => this._available(e.entity) && all.findIndex(o => o.entity === e.entity) === i);
        if (!sort)
            return items;
        const value = ({entity: id, name}) => {
            const known = this._states.get(id);
            const text = {
                domain: id.split('.')[0], entity_id: id, state: known?.state, last_changed: known?.changed,
                name: name || this._name(id, ''), friendly_name: name || this._name(id, ''), attribute: known?.attributes[sort.attribute],
            }[sort.method] ?? '';
            return sort.numeric || sort.method === 'last_changed' ? Number(text) || 0 : String(text);
        };
        if (sort.method !== 'none')
            items.sort((a, b) => (([x, y]) => typeof x === 'number' ? x - y : x.localeCompare(y, undefined, {numeric: true}))([value(a), value(b)]));
        if (sort.reverse)
            items.reverse();
        return sort.count ? items.slice(sort.first, sort.first + sort.count) : items.slice(sort.first);
    }

    _auto(config) {
        const card = column({style_class: 'cw-devices'});
        if (config.title)
            card.add_child(label(config.title, 'cw-bold cw-small'));
        const box = column({style_class: 'cw-devices'});
        card.add_child(box);
        let before = null;
        let rows = [];
        this._shown.push({id: null, update: () => {
            const items = this._sorted(config);
            const now = JSON.stringify(items);
            if (now !== before) {
                before = now;
                box.destroy_all_children();
                const outside = this._shown;
                this._shown = rows = [];
                const some = items.slice(0, MOST);
                this._tiles(box, some.map(e => this._device(e.entity, e.name, false, true)), LIST_COLUMNS);
                this._shown = outside;
                if (items.length > MOST || !items.length)
                    box.add_child(label(items.length ? `${items.length - MOST} more` : 'Nothing right now', 'cw-dim cw-small'));
                card.visible = items.length > 0 || config.empty;
            }
            rows.forEach(({id, update}) => update(this._states.get(id)));
        }});
        return card;
    }

    // Covers of Music Assistant. The line below them tells the name of the one under the pointer.
    _wall(config) {
        const {entity: id, entities, columns, rows} = config;
        const card = column({style_class: 'cw-home-card'});
        const box = column({style_class: 'cw-devices'});
        const about = label('', 'cw-dim cw-smaller');
        about.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        card.add_child(box);
        card.add_child(about);
        let pointed = '';
        let width = 0;
        let loaded = 0;
        const tell = () => (about.text = this._notes.get(id) ?? (pointed || `On ${this._name(id, '')}`));
        const fill = (items, size) => {
            box.destroy_all_children();
            for (let r = 0; r < rows && (r === 0 || r * columns < items.length); r++) {
                const line = row({style_class: 'cw-device-row'});
                items.slice(r * columns, (r + 1) * columns).forEach(({uri, name, image}) => {
                    const picture = new St.Bin({width: size, height: size, style_class: 'cw-cover-tile'});
                    const button = new St.Button({child: picture, can_focus: true, track_hover: true, accessible_name: name});
                    ['notify::hover', 'key-focus-in', 'key-focus-out'].forEach(signal => button.connect(signal, () => {
                        pointed = button.hover || button.has_key_focus() ? name : '';
                        tell();
                    }));
                    button.connect('clicked', () => this._playOn(entities, uri, config).catch(logError));
                    line.add_child(button);
                    this._cover(image, size).then(content => {
                        if (this._destroyed || !picture.get_stage())
                            return;
                        if (content)
                            picture.content = content;
                        else
                            picture.child = label(name, 'cw-smaller');
                    }).catch(logError);
                });
                box.add_child(line);
            }
        };
        let turn = null;
        const timer = `wall ${this._walls = (this._walls ?? 0) + 1}`;
        const sizeIn = room => Math.floor((room - (columns - 1) * 6 * scaleFactor()) / columns);
        const load = async () => {
            const mine = turn = {};
            const size = sizeIn(width);
            const items = await this._library(config);
            if (!this._destroyed && mine === turn && box.get_stage()) {
                fill(items, size);
                box.height = -1;
                this._level();
            }
        };
        const update = () => {
            tell();
            // The room inside, as soon as it has a place
            if (!this._isOpen || !this._link || !card.mapped || !card.has_allocation())
                return;
            const {x1, x2} = card.get_allocation_box();
            const now = Math.floor(x2 - x1 - card.get_theme_node().get_horizontal_padding());
            if (now === width && GLib.get_monotonic_time() - loaded < WALL_FRESH)
                return;
            width = now;
            loaded = GLib.get_monotonic_time();
            load().catch(e => {
                if (!this._destroyed) {
                    console.warn(`[calendar-widgets] Music Assistant: ${e.message}`);
                    this._note(id, 'The covers can’t be loaded');
                }
            });
        };
        const reserve = room => {
            if (!loaded && room > 0) {
                const size = sizeIn(room - card.get_theme_node().get_horizontal_padding());
                box.height = Math.max(0, rows * size + (rows - 1) * 6 * scaleFactor());
            }
        };
        this._shown.push({id, update, reserve});
        // Not while a layout is going on
        card.connect('notify::allocation', () => this._timers.set(timer, 30, () => card.mapped && update()));
        return card;
    }

    async _library({media, order, manual, columns, rows}) {
        const link = this._link;
        const pinned = order === 'manual';
        const [entry] = await link.ask({type: 'config_entries/get', domain: 'music_assistant'});
        if (!entry)
            throw new Error('it is not set up in Home Assistant');
        const {items} = await link.fetch('music_assistant', 'get_library', {
            config_entry_id: entry.entry_id, media_type: media, limit: pinned ? MANY : columns * rows, ...!pinned && {order_by: order},
        });
        if (!pinned)
            return items;
        return manual.slice(0, columns * rows).map(own => {
            const known = items.find(i => i.uri === own.uri);
            return {uri: own.uri, name: own.name || known?.name || own.uri, image: own.image || known?.image};
        });
    }

    // null when there is none
    async _cover(url, size) {
        if (!/^(https?:\/)?\//.test(url ?? ''))
            return null;
        const key = `${size} ${url}`;
        if (!this._covers.has(key)) {
            this._covers.set(key, this._picture(url, size).catch(() => {
                this._covers.delete(key);
                return null;
            }));
            if (this._covers.size > 100)
                this._covers.delete(this._covers.keys().next().value);
        }
        return this._covers.get(key);
    }

    async _playOn(entities, uri, {media, enqueue, shuffle}) {
        // A helper can tell which player it is
        const players = entities.map(e => e.startsWith('media_player.') ? e : this._states.get(e)?.state)
            .filter(e => e?.startsWith('media_player.'));
        const [first] = entities;
        if (!players.length) {
            this._note(first, 'No player is chosen');
            return;
        }
        this._note(first, 'Starting…');
        const done = await Promise.all(players.map(async player => {
            if (shuffle)
                await this._run(player, 'media_player', 'shuffle_set', {shuffle: true});
            return this._run(player, 'music_assistant', 'play_media', {media_id: uri, media_type: media, enqueue});
        }));
        if (!this._destroyed)
            this._note(first, done.every(ok => ok) ? 'Done' : 'Didn’t work');
    }

    _update() {
        if (this._check())
            return; // it has updated the new ones
        this._pages.forEach(({shown}) => shown.forEach(({id, update}) => update(this._states.get(id))));
        const value = (key, unit) => {
            const known = this._states.get(this._rooms[this._room]?.[key]);
            const number = Number(known?.state);
            return known && !Number.isNaN(number) ? `${rounded(number)}${unit}` : null;
        };
        this._climate.text = [value('temperature', '°'), value('humidity', '%')].filter(v => v).join(' · ');
        if (this._isOpen)
            this._level();
    }

    opened() {
        this._isOpen = true;
        this._tries = 0;
        this._timers.clear('linger');
        this._connect();
        // What only loads in an open menu
        this._update();
    }

    closed() {
        this._isOpen = false;
        this._timers.clear('again');
        this._linger();
    }

    // The menu is often opened again right away
    _linger() {
        this._timers.set('linger', LINGER, () => this._drop());
    }

    _drop() {
        this._link?.close();
        this._link = null;
    }

    _show() {
        this.actor.visible = this._buttons.some(tab => tab.visible);
    }

    async _connect() {
        this._timers.clear('connect');
        this._timers.clear('again');
        const network = this._settings.get_string('home-network');
        if (network && !inNetworks(network)) {
            this._turn = null;
            this._drop();
            this._tries = 0;
            this.actor.visible = false;
            return;
        }
        const ids = [...new Set(this._rooms.flatMap(r => [
            ...r.cards.flatMap(c => c.entities ?? (c.items ?? c.first)?.map(i => i.entity) ?? [c.entity]), r.temperature, r.humidity]).filter(id => id))];
        const templates = [...new Set(this._rooms.flatMap(r => r.cards).flatMap(c => [...c.templates ?? [], c.without]).filter(t => t))];
        if (!this._url || !(ids.length || templates.length)) {
            this.actor.visible = false;
            return;
        }
        // Home Assistant locks out who comes with a wrong token again and again
        if (this._link || this._refused)
            return;
        const turn = this._turn = {};
        let token = null;
        try {
            token = await secret('home-assistant');
        } catch (e) {
            console.warn(`[calendar-widgets] Home Assistant: ${e.message}`);
        }
        if (this._destroyed || this._link || turn !== this._turn)
            return;
        if (!token) {
            this.actor.visible = false;
            return;
        }
        this._link = new HomeLink(this._url, token, ids, {
            onStates: states => {
                this._tries = 0;
                this._states = states;
                this._settle();
                this._update();
                this._show();
            },
            onLost: e => this._lost(e),
        });
        const link = this._link;
        templates.forEach(template => link.template(template, result => {
            const items = toItems(result);
            this._found.set(template, items);
            link.watch(items.map(e => e.entity)).catch(() => {});
            this._update();
            this._show();
        }).catch(e => {
            if (link === this._link)
                console.warn(`[calendar-widgets] Home Assistant, a template: ${e.message}`);
        }));
        if (!this._isOpen)
            this._linger();
    }

    _lost(e) {
        this._link = null;
        if (this._destroyed)
            return;
        this._refused = e instanceof Refused;
        if (this._tries === 0 || this._refused)
            console.warn(`[calendar-widgets] Home Assistant: ${e.message}`);
        // A short break doesn't matter, but not at home there is nothing to switch
        if (this._tries > 0 || this._refused)
            this.actor.visible = false;
        if (this._isOpen && !this._refused)
            this._timers.set('again', AGAIN[Math.min(this._tries, AGAIN.length - 1)] * 1000, () => this._connect());
        this._tries++;
    }

    // Forgets what was expected of devices that have told their state
    _settle() {
        for (const [id, {from}] of this._pending) {
            if (this._states.get(id)?.state !== from)
                this._forget(id);
        }
    }

    _forget(id) {
        this._pending.delete(id);
        this._timers.clear(`pending ${id}`);
    }

    _note(id, text) {
        this._notes.set(id, text);
        this._timers.set(`note ${id}`, 2000, () => {
            this._notes.delete(id);
            this._update();
        });
        this._update();
    }

    async _activate(id) {
        const [domain] = id.split('.');
        const state = this._states.get(id)?.state;
        const music = domain === 'media_player' && ['playing', 'paused'].includes(state);
        const service = {
            scene: 'turn_on', script: 'turn_on', button: 'press', input_button: 'press',
            lock: state === 'locked' ? 'unlock' : 'lock', select: 'select_next', input_select: 'select_next',
        }[domain] ?? (music ? 'media_play_pause' : 'toggle');
        const runs = RUN_ONLY.includes(domain);
        // Shown at once, and taken back when the device doesn't follow. Not for locks: that must be true.
        const next = {on: 'off', off: 'on', playing: 'paused', paused: 'playing'}[state];
        if (!runs && next && !this._pending.has(id)) {
            this._pending.set(id, {from: state, to: next});
            this._timers.set(`pending ${id}`, PATIENCE, () => {
                this._forget(id);
                this._update();
            });
            this._update();
        }
        if (await this._run(id, domain, service) && runs)
            this._note(id, 'Done');
    }

    // Whether it worked
    async _run(id, domain, service, data = {}) {
        try {
            await this._connect();
            if (!this._link)
                throw new Error('not connected');
            await this._link.run(domain, service, id, data);
            return !this._destroyed;
        } catch (e) {
            if (!this._destroyed) {
                console.warn(`[calendar-widgets] Home Assistant: ${e.message}`);
                this._forget(id);
                this._note(id, 'Didn’t work');
            }
            return false;
        }
    }

    destroy() {
        this._destroyed = true;
        this._timers.clearAll();
        this._tabsView.hadjustment.remove_transition('value');
        this._drop();
        this._network.disconnect(this._networkId);
        this._settingIds.forEach(id => this._settings.disconnect(id));
        this.actor.destroy();
    }
}
