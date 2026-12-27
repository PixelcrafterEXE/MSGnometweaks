// Settings of the departures and the canteens
import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {setText} from './prefs-rows.js';

const TRANSITOUS = 'https://api.transitous.org/api/v1/geocode';
const OPENMENSA = 'https://openmensa.org/api/v2/canteens';
const KINDS = [['bus', 'Buses'], ['suburban', 'S-Bahn'], ['subway', 'U-Bahn'], ['tram', 'Trams'], ['regional', 'Regional trains']];
const MODES = [['nearest', 'The nearest ones'], ['walk', 'All within a walk'], ['fixed', 'Chosen ones']];
const PRICES = [['students', 'Students'], ['employees', 'Employees'], ['others', 'Guests']];
const RESULTS = 10;

const escape = text => GLib.markup_escape_text(text, -1);

function list(settings, key) {
    try {
        return JSON.parse(settings.get_string(key));
    } catch {
        return [];
    }
}

function choice(settings, group, key, title, options) {
    const row = new Adw.ComboRow({title, model: Gtk.StringList.new(options.map(o => o[1]))});
    row.selected = Math.max(0, options.findIndex(o => o[0] === settings.get_string(key)));
    row.connect('notify::selected', () => settings.set_string(key, options[row.selected][0]));
    group.add(row);
}

// The chosen entries, each with a button to remove it
function chosen(settings, group, key, about = null) {
    let rows = [];
    const show = () => {
        rows.forEach(r => group.remove(r));
        const entries = list(settings, key);
        rows = entries.map((entry, i) => {
            const row = new Adw.ActionRow({title: escape(entry.name)});
            const button = new Gtk.Button({
                icon_name: 'user-trash-symbolic', valign: Gtk.Align.CENTER, tooltip_text: 'Remove', css_classes: ['flat'],
            });
            button.connect('clicked', () =>
                settings.set_string(key, JSON.stringify(entries.filter((_e, j) => j !== i))));
            row.add_suffix(button);
            about?.(entry).then(text => (row.subtitle = escape(text))).catch(() => {});
            return row;
        });
        if (!rows.length)
            rows = [new Adw.ActionRow({title: 'None chosen yet', sensitive: false})];
        rows.forEach(r => group.add(r));
    };
    show();
    const id = settings.connect(`changed::${key}`, show);
    group.connect('destroy', () => settings.disconnect(id));
}

// Shows what `find` answers. A click adds it to the setting
function search(settings, group, key, title, find) {
    const entry = new Adw.EntryRow({title, show_apply_button: true});
    group.add(entry);
    let rows = [];
    let run = null;
    const show = next => {
        rows.forEach(r => group.remove(r));
        rows = next;
        rows.forEach(r => group.add(r));
    };
    const start = async text => {
        const own = run = {};
        show([new Adw.ActionRow({title: 'Searching…', sensitive: false})]);
        let next;
        try {
            const found = await find(text);
            next = found.map(({value, subtitle, later}) => {
                const row = new Adw.ActionRow({title: escape(value.name), subtitle: escape(subtitle), activatable: true});
                row.add_suffix(new Gtk.Image({icon_name: 'list-add-symbolic'}));
                row.connect('activated', () => {
                    settings.set_string(key, JSON.stringify([...list(settings, key), value]));
                    group.remove(row);
                    rows = rows.filter(r => r !== row);
                });
                later?.then(text => (row.subtitle = escape([text, subtitle].filter(t => t).join(' · ')))).catch(() => {});
                return row;
            });
            if (!next.length)
                next = [new Adw.ActionRow({title: 'Nothing found'})];
        } catch (e) {
            next = [new Adw.ActionRow({title: escape(e.message)})];
        }
        if (own === run)
            show(next);
    };
    entry.connect('apply', () => start(entry.text.trim()));
    // Without a text, for what is nearby
    return () => {
        setText(entry, '');
        start('');
    };
}

function words(settings, group, key, title) {
    const row = new Adw.EntryRow({title, show_apply_button: true, text: settings.get_strv(key).join(', ')});
    row.connect('apply', () =>
        settings.set_strv(key, row.text.split(',').map(w => w.trim()).filter(w => w)));
    group.add(row);
}

// Both are on this page and in the list of all widgets
export function departuresSwitch(prefs, group) {
    const settings = prefs._settings;
    prefs._widgetSwitch(group, 'show-departures', 'Departures', 'Buses and trains near you, from transitous.org', async () => {
        if (settings.get_string('departures-mode') !== 'fixed')
            return prefs._needsPlace();
        return list(settings, 'departures-stations').length ? null : {text: 'Choose a station under Nearby first', page: 'nearby'};
    }, 'nothing was leaving within 90 minutes');
}

export function canteenSwitch(prefs, group) {
    prefs._widgetSwitch(group, 'show-canteen', 'Canteens', 'Dishes from openmensa.org', async () =>
        list(prefs._settings, 'canteens').length ? null : {text: 'Choose a canteen under Nearby first', page: 'nearby'},
    'the chosen canteens could not be loaded');
}

export function transitPage(prefs) {
    const settings = prefs._settings;
    const place = () => settings.get_string('location-name') === '' ? null
        : [settings.get_double('latitude'), settings.get_double('longitude')];
    const page = new Adw.PreferencesPage({title: 'Nearby', icon_name: 'mark-location-symbolic'});

    const departures = new Adw.PreferencesGroup({
        title: 'Departures', description: 'From transitous.org, around the place of the weather',
    });
    departuresSwitch(prefs, departures);
    choice(settings, departures, 'departures-mode', 'Stations', MODES);
    prefs._spin(departures, 'departures-count', 'How many of the nearest ones', 1);
    prefs._spin(departures, 'departures-walk', 'Longest walk in minutes', 1);
    prefs._switch(departures, 'departures-hide-missed', 'Hide what you can’t reach any more',
        'Leaves out departures that are sooner than the walk takes');
    const kinds = new Adw.ExpanderRow({title: 'Kinds'});
    KINDS.forEach(([kind, title]) => {
        const row = new Adw.SwitchRow({title, active: settings.get_strv('departures-kinds').includes(kind)});
        row.connect('notify::active', () => {
            const others = settings.get_strv('departures-kinds').filter(k => k !== kind);
            settings.set_strv('departures-kinds', row.active ? [...others, kind] : others);
        });
        kinds.add_row(row);
    });
    departures.add(kinds);
    page.add(departures);

    const stations = new Adw.PreferencesGroup({title: 'Chosen stations'});
    const picker = new Adw.PreferencesGroup();
    chosen(settings, stations, 'departures-stations');
    search(settings, picker, 'departures-stations', 'Search a station', async text => {
        const near = place();
        const found = await prefs._json(`${TRANSITOUS}?type=STOP&text=${encodeURIComponent(text)}${near ? `&place=${near.join(',')}` : ''}`);
        // Each platform and timetable has its own entry
        const seen = new Set();
        return found.filter(s => !seen.has(s.name) && seen.add(s.name)).slice(0, RESULTS).map(s => ({
            value: {name: s.name, lat: s.lat, lon: s.lon},
            subtitle: (s.areas ?? []).filter(a => a.adminLevel >= 4).slice(0, 2).map(a => a.name).join(', '),
        }));
    });
    const onlyFixed = () => [stations, picker].forEach(g =>
        (g.visible = settings.get_string('departures-mode') === 'fixed'));
    const mode = settings.connect('changed::departures-mode', onlyFixed);
    page.connect('destroy', () => settings.disconnect(mode));
    onlyFixed();
    page.add(stations);
    page.add(picker);

    const canteen = new Adw.PreferencesGroup({title: 'Canteens', description: 'From openmensa.org'});
    canteenSwitch(prefs, canteen);
    choice(settings, canteen, 'canteen-prices', 'Prices for', PRICES);
    page.add(canteen);
    const filter = new Adw.PreferencesGroup({
        title: 'Dishes', description: 'Words in the name or the tags of a dish, with commas between them',
    });
    words(settings, filter, 'canteen-wanted', 'Only with one of these, like: vegan, vegetarisch');
    words(settings, filter, 'canteen-hidden', 'Never with one of these');
    page.add(filter);

    const canteens = new Adw.PreferencesGroup({title: 'Chosen canteens'});
    const menu = ({id}) => prefs._json(`${OPENMENSA}/${id}/days`)
        .then(days => days.some(d => !d.closed) ? '' : 'No menu right now');
    chosen(settings, canteens, 'canteens', menu);
    page.add(canteens);
    const canteenPicker = new Adw.PreferencesGroup({
        description: 'Some canteens are there twice, and only one of them has a menu',
    });
    let all = null;
    const everything = async () => (await Promise.all([1, 2, 3, 4].map(n =>
        prefs._json(`${OPENMENSA}?limit=500&page=${n}`)))).flat();
    const start = search(settings, canteenPicker, 'canteens', 'Search a canteen or a town, nothing for those nearby', async text => {
        let found;
        if (text) {
            all ??= everything();
            all.catch(() => (all = null));
            const parts = text.toLowerCase().split(/\s+/);
            found = (await all).filter(c => parts.every(p => `${c.name} ${c.city}`.toLowerCase().includes(p)));
        } else {
            const near = place();
            if (!near)
                throw new Error('Your place is not known yet. Set it under Widgets → Place');
            found = await prefs._json(`${OPENMENSA}?near[lat]=${near[0]}&near[lng]=${near[1]}&near[dist]=5`);
        }
        const known = new Set(list(settings, 'canteens').map(c => c.id));
        return found.filter(c => !known.has(c.id)).slice(0, 2 * RESULTS).map(c => ({
            value: {id: c.id, name: c.name.replace(`${c.city}, `, '').replace(/\p{Extended_Pictographic}/gu, '').trim()},
            // This is how some mark the newer one of two
            subtitle: [c.name.includes('🆕') ? 'New entry' : '', c.address?.trim() || c.city || ''].filter(t => t).join(' · '),
            later: menu(c),
        }));
    });
    const nearby = new Gtk.Button({label: 'Nearby', valign: Gtk.Align.CENTER, css_classes: ['flat']});
    nearby.connect('clicked', () => {
        if (place())
            start();
        else
            page.get_root().add_toast(new Adw.Toast({title: 'Your place is not known yet. Set it under Widgets → Place'}));
    });
    canteenPicker.header_suffix = nearby;
    page.add(canteenPicker);
    return page;
}
