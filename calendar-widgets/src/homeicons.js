// The icons that devices have in Home Assistant, such as "mdi:sofa". Each is loaded once and kept.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

const SOURCE = 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/';
const LARGEST = 20000; // bytes

export class HomeIcons {
    constructor(http) {
        this._http = http;
        this._folder = GLib.build_filenamev([GLib.get_user_cache_dir(), 'calendar-widgets', 'icons']);
        this._loads = new Map();
    }

    // null when there is none of that name, or no connection
    get(name) {
        const [, own] = /^mdi:([a-z0-9-]{1,60})$/.exec(name ?? '') ?? [];
        if (!own)
            return Promise.resolve(null);
        if (!this._loads.has(own)) {
            this._loads.set(own, this._load(own).catch(e => {
                // Without a connection, the next opening tries again
                if (e.status !== 404)
                    this._loads.delete(own);
                return null;
            }));
        }
        return this._loads.get(own);
    }

    async _load(own) {
        // The shell gives an icon the color of the text when its file is called like this
        const file = Gio.File.new_for_path(GLib.build_filenamev([this._folder, `${own}-symbolic.svg`]));
        if (!file.query_exists(null)) {
            const bytes = await this._http.bytes(`${SOURCE}${own}.svg`);
            if (bytes.get_size() > LARGEST || !new TextDecoder().decode(bytes.toArray()).startsWith('<svg'))
                throw new Error('Not an icon');
            GLib.mkdir_with_parents(this._folder, 0o700);
            file.replace_contents(bytes.toArray(), null, false, Gio.FileCreateFlags.NONE, null);
        }
        return new Gio.FileIcon({file});
    }
}
