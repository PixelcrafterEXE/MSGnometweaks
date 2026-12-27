import Adw from 'gi://Adw';
import EDataServer from 'gi://EDataServer?version=1.2';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Secret from 'gi://Secret';
import Soup from 'gi://Soup?version=3.0';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {cardsGroup, networkGroup} from './prefs-home.js';
import {layoutPage} from './prefs-layout.js';
import {mapGroup} from './prefs-map.js';
import {playersPage} from './prefs-players.js';
import {isLocked, keyring, saveProblem, setText, unlock} from './prefs-rows.js';
import {canteenSwitch, departuresSwitch, transitPage} from './prefs-transit.js';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');
Gio._promisify(Secret, 'password_store', 'password_store_finish');
Gio._promisify(Secret, 'password_lookup', 'password_lookup_finish');
Gio._promisify(EDataServer.SourceRegistry, 'new', 'new_finish');

const ROUGH = 1500; // meters, see src/departures.js
const SCHEMA = Secret.Schema.new('org.gnome.shell.extensions.calendar-widgets',
    Secret.SchemaFlags.NONE, {service: Secret.SchemaAttributeType.STRING});
const DEVICES = ['light', 'switch', 'scene', 'script', 'fan', 'cover', 'lock', 'media_player', 'climate',
    'input_boolean', 'button', 'input_button'];
const MAX_DEVICES = 6;
const AREAS = `{% set ns = namespace(r=[]) %}{% for a in areas() %}{% set ns.r = ns.r +
    [{'id': a, 'name': area_name(a), 'entities': area_entities(a) | list}] %}{% endfor %}{{ ns.r | to_json }}`;

export default class CalendarWidgetsPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        this._settings = this.getSettings();
        this._session = new Soup.Session({timeout: 15, user_agent: 'gnome-shell-extension'});
        window.set_default_size(640, 760);
        this._window = window;
        this._pages = {
            widgets: this._widgetsPage(),
            layout: layoutPage(this._settings),
            nearby: transitPage(this),
            photos: this._photosPage(),
            home: this._homePage(),
            players: playersPage(window, this._settings, this._session),
        };
        Object.values(this._pages).forEach(page => window.add(page));
        window.connect('close-request', () => {
            // It crashes when it is only freed at the end of the program
            this._registry?.then(registry => registry?.run_dispose()).catch(() => {});
            this._registry = Promise.resolve(null);
            return false;
        });
    }

    async _json(url, {method = 'GET', headers = {}, body = null} = {}) {
        const message = Soup.Message.new(method, url);
        if (!message)
            throw new Error('This is not a valid address');
        Object.entries(headers).forEach(([k, v]) => message.request_headers.append(k, v));
        if (Object.keys(headers).length)
            message.add_flags(Soup.MessageFlags.NO_REDIRECT);
        if (body) {
            message.set_request_body_from_bytes('application/json',
                new GLib.Bytes(new TextEncoder().encode(JSON.stringify(body))));
        }
        const bytes = await this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, null);
        const status = message.status_code;
        if (status === 401 || status === 403)
            throw new Error('The key was not accepted, or it lacks a permission');
        if (status >= 300 && status < 400)
            throw new Error('The server redirects. Enter the address that it redirects to, often https instead of http');
        if (status !== 200)
            throw new Error(`The server answered ${status}`);
        return JSON.parse(new TextDecoder().decode(bytes.toArray()));
    }

    _switch(group, key, title, subtitle = '') {
        const row = new Adw.SwitchRow({title, subtitle});
        this._settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(row);
    }

    // The switch of a widget that needs something first. `missing` answers with what that is and the page
    // where it can be set, or null. Until then the switch is off and grey, and a click says why. `empty` is why
    // it may have nothing to show although all is set.
    _widgetSwitch(group, key, title, subtitle, missing, empty) {
        const row = new Adw.ActionRow({title, subtitle, activatable: true});
        const button = new Gtk.Switch({valign: Gtk.Align.CENTER});
        let bound = false;
        row.add_suffix(button);
        group.add(row);
        let why = null;
        let run = null;
        const update = async () => {
            const own = run = {};
            const next = await missing();
            if (own !== run)
                return;
            why = next;
            // The setting itself stays, so that it is back when nothing is missing any more
            if (why && bound)
                Gio.Settings.unbind(button, 'active');
            else if (!why && !bound)
                this._settings.bind(key, button, 'active', Gio.SettingsBindFlags.DEFAULT);
            bound = !why;
            if (why)
                button.active = false;
            const hidden = !why && button.active && this._settings.get_strv('nothing-to-show').includes(key.replace('show-', ''));
            row.subtitle = hidden ? `Hidden when the menu was last open: ${empty}` : subtitle;
            button.sensitive = !why;
            button.can_target = !why; // clicks on it go to the row
            if (why)
                row.add_css_class('dim-label');
            else
                row.remove_css_class('dim-label');
        };
        row.connect('activated', () => {
            if (!why) {
                button.active = !button.active;
                return;
            }
            const toast = new Adw.Toast({title: GLib.markup_escape_text(why.text, -1)});
            const page = this._pages[why.page];
            if (page && page !== this._window.visible_page) {
                toast.button_label = 'Set up';
                toast.connect('button-clicked', () => (this._window.visible_page = page));
            }
            this._window.add_toast(toast);
        });
        const id = this._settings.connect('changed', () => update().catch(logError));
        this._window.connect('close-request', () => {
            this._settings.disconnect(id);
            return false;
        });
        update().catch(logError);
    }

    _needsPlace() {
        return this._settings.get_string('location-name') ? null
            : {text: 'Your place is not known yet. Set it under Widgets → Place', page: 'widgets'};
    }

    // What is missing of a server
    async _needsServer(key, service, name, keyName, page) {
        if (!this._settings.get_string(key))
            return {text: `Enter the address of ${name} first`, page};
        if (await isLocked())
            return {text: `Your keyring is locked, so the ${keyName} of ${name} can’t be read`, page};
        const secret = await keyring(() => Secret.password_lookup(SCHEMA, {service}, null));
        return secret ? null : {text: `Enter the ${keyName} of ${name} first`, page};
    }

    _spin(group, key, title, step) {
        const [, range] = this._settings.settings_schema.get_key(key).get_range().recursiveUnpack();
        const row = new Adw.SpinRow({
            title, adjustment: new Gtk.Adjustment({lower: range[0], upper: range[1], step_increment: step}),
        });
        this._settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(row);
    }

    _widgetsPage() {
        const page = new Adw.PreferencesPage({title: 'Widgets', icon_name: 'x-office-calendar-symbolic'});
        const show = new Adw.PreferencesGroup({title: 'Show'});
        this._widgetSwitch(show, 'show-player', 'Music player', 'With a progress bar, instead of the one of GNOME',
            async () => null, 'nothing was playing');
        this._switch(show, 'show-agenda', 'Events', 'Of the day and the week, in the colors of your calendars');
        this._widgetSwitch(show, 'show-todos', 'To-dos', '', async () => {
            const registry = await this._sources();
            if (!registry)
                return null;
            const lists = registry.list_sources(EDataServer.SOURCE_EXTENSION_TASK_LIST).filter(s => registry.check_enabled(s));
            const hidden = this._settings.get_strv('hidden-task-lists');
            return lists.some(s => !hidden.includes(s.get_uid())) ? null
                : {text: lists.length ? 'All task lists are switched off below' : 'There is no task list. Add an account in Settings → Online Accounts'};
        });
        this._widgetSwitch(show, 'show-weather', 'Weather', 'From Open-Meteo. The rain map comes from DWD or RainViewer',
            async () => this._needsPlace(), 'there was no answer from Open-Meteo');
        this._widgetSwitch(show, 'show-photos', 'Photos', '', async () =>
            await this._needsServer('immich-url', 'immich', 'Immich', 'API key', 'photos') ??
            (this._settings.get_string('immich-album') ? null : {text: 'Choose an album first', page: 'photos'}),
        'no photo could be loaded');
        this._widgetSwitch(show, 'show-home', 'Home Assistant', '', async () =>
            await this._needsServer('home-url', 'home-assistant', 'Home Assistant', 'access token', 'home'),
        'no device could be loaded');
        departuresSwitch(this, show);
        canteenSwitch(this, show);
        this._switch(show, 'collapse-notifications', 'Hide the notification pane while it is empty');
        this._switch(show, 'transparent-menus', 'See-through menus', 'This menu and the quick settings');
        page.add(show);

        const lyrics = new Adw.PreferencesGroup({title: 'Lyrics'});
        this._switch(lyrics, 'show-lyrics', 'Lyrics in the top bar',
            'Sends title, artist and album of the songs in Octo and Spotify to lrclib.net');
        this._spin(lyrics, 'lyrics-width', 'Width', 20);
        page.add(lyrics);

        const place = new Adw.PreferencesGroup({title: 'Place', description: 'For the weather, the map and the departures'});
        const current = new Adw.ActionRow({title: this._settings.get_string('location-name') || 'Not chosen yet'});
        this._settings.connect('changed::location-name', () =>
            (current.title = GLib.markup_escape_text(this._settings.get_string('location-name'), -1) || 'Not chosen yet'));
        this._switch(place, 'detect-location', 'Detect automatically');
        const off = new Adw.ActionRow({
            title: 'Location is off in the settings of the system', activatable: true,
            subtitle: 'Turn it on under Privacy &amp; Security → Location',
        });
        off.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
        off.connect('activated', () => Gio.Subprocess.new(['gnome-control-center', 'privacy', 'location'], Gio.SubprocessFlags.NONE));
        place.add(off);
        this._system = new Gio.Settings({schema_id: 'org.gnome.system.location'});
        const showOff = () => (off.visible = this._settings.get_boolean('detect-location') && !this._system.get_boolean('enabled'));
        this._settings.connect('changed::detect-location', showOff);
        this._system.connect('changed::enabled', showOff);
        showOff();
        place.add(current);
        const search = new Adw.EntryRow({title: 'Or search a town', show_apply_button: true});
        place.add(search);
        let results = [];
        search.connect('apply', async () => {
            results.forEach(r => place.remove(r));
            results = [];
            try {
                const found = await this._json(`https://geocoding-api.open-meteo.com/v1/search?count=5&name=${encodeURIComponent(search.text)}`);
                results = (found.results ?? []).map(town => {
                    const row = new Adw.ActionRow({
                        title: GLib.markup_escape_text(town.name, -1), activatable: true,
                        subtitle: GLib.markup_escape_text([town.admin1, town.country].filter(t => t).join(', '), -1),
                    });
                    row.connect('activated', () => {
                        // A place that was only guessed is corrected by this one, and stays until you travel
                        if (this._settings.get_int('location-accuracy') <= ROUGH)
                            this._settings.set_boolean('detect-location', false);
                        this._settings.set_int('location-accuracy', 0);
                        this._settings.set_string('location-name', town.name);
                        this._settings.set_double('longitude', town.longitude);
                        this._settings.set_double('latitude', town.latitude);
                        results.forEach(r => place.remove(r));
                        results = [];
                        setText(search, '');
                    });
                    return row;
                });
                if (!results.length)
                    results = [new Adw.ActionRow({title: 'Nothing found'})];
            } catch (e) {
                results = [new Adw.ActionRow({title: GLib.markup_escape_text(e.message, -1)})];
            }
            results.forEach(r => place.add(r));
        });
        page.add(place);
        page.add(mapGroup(this._settings));

        const lists = new Adw.PreferencesGroup({
            title: 'Task lists', description: 'Of the accounts in Settings → Online Accounts',
        });
        page.add(lists);
        this._taskLists(lists).catch(e => lists.add(new Adw.ActionRow({title: GLib.markup_escape_text(e.message, -1)})));
        return page;
    }

    _sources() {
        this._registry ??= EDataServer.SourceRegistry.new(null);
        return this._registry;
    }

    async _taskLists(group) {
        const registry = await this._sources();
        const sources = registry.list_sources(EDataServer.SOURCE_EXTENSION_TASK_LIST).filter(s => registry.check_enabled(s));
        const names = sources.map(s => {
            const account = registry.ref_source(s.get_parent() ?? '')?.get_display_name();
            return account ? `${s.get_display_name()} (${account})` : s.get_display_name();
        });
        sources.forEach((source, i) => {
            const uid = source.get_uid();
            const row = new Adw.SwitchRow({
                title: GLib.markup_escape_text(names[i], -1),
                active: !this._settings.get_strv('hidden-task-lists').includes(uid),
            });
            row.connect('notify::active', () => {
                const hidden = this._settings.get_strv('hidden-task-lists').filter(u => u !== uid);
                this._settings.set_strv('hidden-task-lists', row.active ? hidden : [...hidden, uid]);
            });
            group.add(row);
        });
        const wanted = this._settings.get_string('new-task-list') || registry.ref_default_task_list()?.get_uid();
        const target = new Adw.ComboRow({title: 'New to-dos go to', model: Gtk.StringList.new(names)});
        target.selected = Math.max(0, sources.findIndex(s => s.get_uid() === wanted));
        target.connect('notify::selected', () =>
            this._settings.set_string('new-task-list', sources[target.selected]?.get_uid() ?? ''));
        group.add(target);
    }

    // Address and key of a server. The key goes to the keyring.
    _server(page, {title, description, key, service, keyTitle, onReady}) {
        const group = new Adw.PreferencesGroup({title, description});
        const address = new Adw.EntryRow({title: 'Address', show_apply_button: true, text: this._settings.get_string(key)});
        const password = new Adw.PasswordEntryRow({title: keyTitle, show_apply_button: true});
        const status = new Adw.ActionRow({title: 'Not connected'});
        const open = new Gtk.Button({label: 'Unlock', valign: Gtk.Align.CENTER, visible: false});
        status.add_suffix(open);
        [address, password, status].forEach(r => group.add(r));
        page.add(group);

        const connect = async () => {
            const url = this._settings.get_string(key);
            open.visible = await isLocked();
            if (open.visible) {
                status.title = 'Your keyring is locked, so keys can’t be read or saved';
                return;
            }
            const secret = await keyring(() => Secret.password_lookup(SCHEMA, {service}, null));
            if (secret)
                password.title = `${keyTitle} (saved, enter another one to replace it)`;
            if (!url || !secret) {
                status.title = url ? `Not connected, enter the ${keyTitle} above` : secret ? 'Not connected, enter the address above' : 'Not connected';
                return;
            }
            status.title = 'Connecting…';
            try {
                await onReady(url, secret);
                status.title = 'Connected';
            } catch (e) {
                status.title = GLib.markup_escape_text(e.message, -1);
            }
        };
        open.connect('clicked', () => unlock().then(connect).catch(() => {}));
        address.connect('apply', () => {
            let url = address.text.trim().replace(/\/+$/, '');
            if (url && !/^https?:\/\//.test(url))
                url = `https://${url}`;
            setText(address, url);
            this._settings.set_string(key, url);
            connect().catch(logError);
        });
        password.connect('apply', async () => {
            try {
                await unlock();
                const saved = await keyring(() => Secret.password_store(SCHEMA, {service}, Secret.COLLECTION_DEFAULT,
                    `Calendar Widgets: ${title}`, password.text.trim(), null));
                if (!saved)
                    throw new Error('locked');
                setText(password, '');
                this._settings.set_int('secrets-changed', this._settings.get_int('secrets-changed') + 1);
                await connect();
            } catch (e) {
                status.title = GLib.markup_escape_text(saveProblem(e), -1);
            }
        });
        connect().catch(logError);
    }

    _photosPage() {
        const page = new Adw.PreferencesPage({title: 'Photos', icon_name: 'image-x-generic-symbolic'});
        const show = new Adw.PreferencesGroup({title: 'Slideshow'});
        let album = null;
        this._server(page, {
            title: 'Immich', key: 'immich-url', service: 'immich', keyTitle: 'API key',
            description: 'Create a key in Immich under Account Settings → API Keys, with the permissions album.read, asset.read and asset.view',
            onReady: async (url, key) => {
                const headers = {'x-api-key': key};
                const [own, shared] = await Promise.all(['', '?shared=true'].map(q => this._json(`${url}/api/albums${q}`, {headers})));
                const albums = [...new Map([...own, ...shared].map(a => [a.id, a])).values()]
                    .sort((a, b) => a.albumName.localeCompare(b.albumName));
                if (album)
                    show.remove(album);
                album = new Adw.ComboRow({
                    title: 'Album',
                    model: Gtk.StringList.new(['Choose…', ...albums.map(a => `${a.albumName} (${a.assetCount})`)]),
                });
                album.selected = albums.findIndex(a => a.id === this._settings.get_string('immich-album')) + 1;
                album.connect('notify::selected', row =>
                    this._settings.set_string('immich-album', albums[row.selected - 1]?.id ?? ''));
                show.add(album);
            },
        });
        this._spin(show, 'slideshow-seconds', 'Seconds for each photo', 1);
        this._switch(show, 'lock-screen-photos', 'Also on the lock screen', 'Everyone who can see the screen then sees the photos');
        page.add(show);
        return page;
    }

    _homePage() {
        const page = new Adw.PreferencesPage({title: 'Home', icon_name: 'user-home-symbolic'});
        const rooms = new Adw.PreferencesGroup({
            title: 'Rooms', description: `Choose up to ${MAX_DEVICES} devices for each room. Rooms are the areas of Home Assistant.`,
        });
        let rows = [];
        this._server(page, {
            title: 'Home Assistant', key: 'home-url', service: 'home-assistant', keyTitle: 'Access token',
            description: 'Create a long-lived access token in Home Assistant, in your profile under Security',
            onReady: async (url, token) => {
                const headers = {Authorization: `Bearer ${token}`};
                const [areas, states] = await Promise.all([
                    this._json(`${url}/api/template`, {method: 'POST', headers, body: {template: AREAS}}),
                    this._json(`${url}/api/states`, {headers}),
                ]);
                rows.forEach(r => rooms.remove(r));
                rows = this._rooms(areas, new Map(states.map(s => [s.entity_id, s])));
                rows.forEach(r => rooms.add(r));
                cards.connected(url, token);
            },
        });
        const cards = cardsGroup(this._settings);
        page.add(networkGroup(this._settings));
        page.add(cards.group);
        page.add(rooms);
        return page;
    }

    _rooms(areas, states) {
        let chosen = [];
        try {
            chosen = JSON.parse(this._settings.get_string('home-rooms'));
        } catch {
            // Start again
        }
        const name = id => states.get(id)?.attributes.friendly_name ?? id;
        return areas.map(area => {
            const known = area.entities.filter(id => states.has(id));
            const sensor = kind => known.find(id => id.startsWith('sensor.') &&
                states.get(id).attributes.device_class === kind) ?? null;
            const devices = known.filter(id => DEVICES.includes(id.split('.')[0]))
                .sort((a, b) => DEVICES.indexOf(a.split('.')[0]) - DEVICES.indexOf(b.split('.')[0]) || name(a).localeCompare(name(b)));
            const selected = new Set(chosen.find(r => r.id === area.id)?.devices ?? []);
            const row = new Adw.ExpanderRow({title: GLib.markup_escape_text(area.name, -1)});
            const switches = [];
            const sync = () => {
                row.subtitle = selected.size ? `${selected.size} of ${devices.length} devices` : devices.length ? 'Not shown' : 'No devices to switch';
                switches.forEach(s => (s.sensitive = s.active || selected.size < MAX_DEVICES));
            };
            devices.forEach(id => {
                const line = new Adw.SwitchRow({
                    title: GLib.markup_escape_text(name(id), -1), subtitle: GLib.markup_escape_text(id, -1), active: selected.has(id),
                });
                line.connect('notify::active', () => {
                    if (line.active)
                        selected.add(id);
                    else
                        selected.delete(id);
                    const entry = {
                        id: area.id, name: area.name, devices: [...selected],
                        temperature: sensor('temperature'), humidity: sensor('humidity'),
                    };
                    chosen = areas.map(a => a.id === area.id ? entry : chosen.find(r => r.id === a.id))
                        .filter(r => r?.devices.length);
                    this._settings.set_string('home-rooms', JSON.stringify(chosen));
                    sync();
                });
                switches.push(line);
                row.add_row(line);
            });
            sync();
            return row;
        });
    }
}
