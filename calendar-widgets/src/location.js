// Where this computer is, of the location service of the system (GeoClue), as for the weather of the
// shell. Only asks while the menu is open. Without imports of the shell, so that it runs in tests.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GWeather from 'gi://GWeather?version=4.0';

const NAME = 'org.freedesktop.GeoClue2';
const MANAGER = '/org/freedesktop/GeoClue2/Manager';
const EXACT = 8;

const FRESH = 10 * 60; // seconds
const RETRY = 60;
const BETTER = 20; // seconds, the first answer is often a rough one
const TRIES = 5;
const MOVED = 150; // meters, less is only noise
const GUESS = 5000; // meters, so rough is only a place found from the address in the internet
const GUESS_OFF = 50000; // and it is often further off than it says

const now = () => GLib.get_monotonic_time() / 1e6;

const call = (path, iface, method, args = null, cancellable = null) => new Promise((resolve, reject) => {
    Gio.DBus.system.call(NAME, path, iface, method, args, null, Gio.DBusCallFlags.NONE, 20000, cancellable, (bus, result) => {
        try {
            resolve(bus.call_finish(result).recursiveUnpack());
        } catch (e) {
            reject(e);
        }
    });
});

function meters(a, b) {
    const y = (a.latitude - b.latitude) * 111320;
    const x = (a.longitude - b.longitude) * 111320 * Math.cos(a.latitude * Math.PI / 180);
    return Math.hypot(x, y);
}

export class Location {
    constructor(settings) {
        this._settings = settings;
        this._system = new Gio.Settings({schema_id: 'org.gnome.system.location'});
        this._ids = [
            [settings, settings.connect('changed::detect-location', () => this._again())],
            [this._system, this._system.connect('changed::enabled', () => this._again())],
        ];
    }

    get _wanted() {
        return this._settings.get_boolean('detect-location') && this._system.get_boolean('enabled');
    }

    _again() {
        this._stop();
        this._next = 0;
        if (this._open)
            this.opened();
    }

    opened() {
        this._open = true;
        if (!this._wanted || this._cancellable || now() < (this._next ?? 0))
            return;
        this._next = now() + RETRY;
        const cancellable = this._cancellable = new Gio.Cancellable();
        this._ask(cancellable).catch(e => {
            if (cancellable !== this._cancellable)
                return;
            console.warn(`[calendar-widgets] location: ${e.message}`);
            this._stop();
        });
    }

    async _ask(cancellable) {
        // A client of its own, as the weather of the shell has one too
        const [client] = await call(MANAGER, `${NAME}.Manager`, 'CreateClient');
        if (cancellable !== this._cancellable) {
            this._delete(client);
            return;
        }
        this._client = client;
        const set = (name, value) => call(client, 'org.freedesktop.DBus.Properties', 'Set',
            new GLib.Variant('(ssv)', [`${NAME}.Client`, name, value]), cancellable);
        await set('DesktopId', GLib.Variant.new_string('org.gnome.Shell'));
        await set('RequestedAccuracyLevel', GLib.Variant.new_uint32(EXACT));
        if (cancellable !== this._cancellable)
            return;
        this._signal = Gio.DBus.system.signal_subscribe(NAME, `${NAME}.Client`, 'LocationUpdated', client, null,
            Gio.DBusSignalFlags.NONE, (_b, _s, _p, _i, _n, args) => {
                this._read(args.deepUnpack()[1], cancellable)
                    .catch(e => cancellable === this._cancellable && console.warn(`[calendar-widgets] location: ${e.message}`));
            });
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, BETTER, () => {
            this._timer = 0;
            this._stop();
            return GLib.SOURCE_REMOVE;
        });
        // The service refuses until the shell has told it that locations are allowed
        for (let i = 0; ; i++) {
            try {
                await call(client, `${NAME}.Client`, 'Start', null, cancellable);
                return;
            } catch (e) {
                if (i === TRIES || cancellable !== this._cancellable)
                    throw e;
                await new Promise(resolve => GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
                    resolve();
                    return GLib.SOURCE_REMOVE;
                }));
                if (cancellable !== this._cancellable)
                    return;
            }
        }
    }

    async _read(path, cancellable) {
        const [{Latitude: latitude, Longitude: longitude, Accuracy: accuracy}] = await call(path, 'org.freedesktop.DBus.Properties', 'GetAll',
            new GLib.Variant('(s)', [`${NAME}.Location`]), cancellable);
        if (cancellable === this._cancellable)
            this._use({latitude, longitude, accuracy: Math.round(accuracy)});
    }

    // Also stops it
    _delete(client) {
        call(MANAGER, `${NAME}.Manager`, 'DeleteClient', new GLib.Variant('(o)', [client])).catch(() => {});
    }

    closed() {
        this._open = false;
        this._stop();
    }

    _use({latitude, longitude, accuracy}) {
        // A rough one is asked again sooner
        this._next = now() + (accuracy > GUESS ? RETRY : FRESH);
        const settings = this._settings;
        const old = {latitude: settings.get_double('latitude'), longitude: settings.get_double('longitude')};
        const known = settings.get_int('location-accuracy');
        if (settings.get_string('location-name')) {
            const moved = meters(old, {latitude, longitude});
            // A better place that fits to this one stays, such as one chosen by hand
            if (known >= 0 && known < accuracy && moved < (accuracy > GUESS ? Math.max(accuracy, GUESS_OFF) : accuracy))
                return;
            if (moved < MOVED) {
                settings.set_int('location-accuracy', accuracy);
                return;
            }
        }
        // The name comes from a list on this computer. The widgets wait for the latitude, so it is last.
        const town = GWeather.Location.get_world()?.find_nearest_city(latitude, longitude)?.get_name();
        settings.set_string('location-name', town || 'Here');
        settings.set_int('location-accuracy', accuracy);
        settings.set_double('longitude', longitude);
        settings.set_double('latitude', latitude);
    }

    // The top bar shows that the location is in use until then
    _stop() {
        this._cancellable?.cancel();
        this._cancellable = null;
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        if (this._signal)
            Gio.DBus.system.signal_unsubscribe(this._signal);
        this._signal = 0;
        if (this._client)
            this._delete(this._client);
        this._client = null;
    }

    destroy() {
        this._stop();
        this._ids.forEach(([object, id]) => object.disconnect(id));
    }
}
