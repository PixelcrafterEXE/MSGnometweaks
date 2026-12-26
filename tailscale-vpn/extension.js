// GNOME lists only the VPNs of NetworkManager in its VPN menu. This adds an entry for
// Tailscale to it, which looks and works like the others.
import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const SOCKET = '/run/tailscale/tailscaled.sock';
const KEY = 'tailscale';
const RETRY_SECONDS = 5;
// ipn.State and ipn.NotifyWatchOpt of Tailscale
const NEEDS_LOGIN = 2, STARTING = 5, RUNNING = 6;
const NOTIFY_INITIAL_STATE = 2;

// Its modification time is when Tailscale was switched on last. A click on the VPN
// button connects the VPN that was used last.
const LAST_USED = GLib.build_filenamev([GLib.get_user_state_dir(), 'tailscale-vpn-last-used']);

// Sends a request to tailscaled. HTTP 1.0, so that the answer is not chunked.
async function request(method, path, body, cancellable) {
    const connection = await new Promise((resolve, reject) => {
        const client = new Gio.SocketClient();
        client.connect_async(Gio.UnixSocketAddress.new(SOCKET), cancellable, (c, result) => {
            try {
                resolve(c.connect_finish(result));
            } catch (e) {
                reject(e);
            }
        });
    });
    const bytes = new TextEncoder().encode(body);
    const head = `${method} /localapi/v0/${path} HTTP/1.0\r\nHost: local-tailscaled.sock\r\n` +
        `Content-Length: ${bytes.length}\r\n\r\n`;
    // Small enough for the buffer of the socket, so this does not block
    connection.get_output_stream().write_all(head + body, cancellable);

    const stream = new Gio.DataInputStream({
        base_stream: connection.get_input_stream(),
        newline_type: Gio.DataStreamNewlineType.ANY,
    });
    const readLine = () => new Promise((resolve, reject) => {
        stream.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (s, result) => {
            try {
                resolve(s.read_line_finish_utf8(result)[0]);
            } catch (e) {
                reject(e);
            }
        });
    });
    const status = Number((await readLine())?.split(' ')[1]);
    while (await readLine())
        ; // headers
    if (status !== 200) {
        const message = await readLine();
        connection.close(null);
        throw new Error(message || `tailscaled answered ${status}`);
    }
    return {connection, readLine};
}

const TailscaleItem = GObject.registerClass({
    Properties: {
        'is-active': GObject.ParamSpec.boolean('is-active', null, null,
            GObject.ParamFlags.READABLE, false),
        'name': GObject.ParamSpec.string('name', null, null,
            GObject.ParamFlags.READABLE, ''),
        'icon-name': GObject.ParamSpec.string('icon-name', null, null,
            GObject.ParamFlags.READABLE, ''),
    },
}, class TailscaleItem extends PopupMenu.PopupBaseMenuItem {
    constructor() {
        super();
        this._state = 0;
        this._cancellable = new Gio.Cancellable();
        this.accessible_role = Atk.Role.CHECK_MENU_ITEM;

        this.label_actor = new St.Label({
            text: this.name,
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this.label_actor);

        this._switch = new PopupMenu.Switch(false);
        this.add_child(this._switch);
        this.bind_property('is-active', this._switch, 'state', GObject.BindingFlags.SYNC_CREATE);
        // The handle of the switch can be dragged, which does not activate the item
        this._switch.connect('notify::state', () => {
            if (this._switch.state !== this.is_active)
                this.activate();
        });

        this.connect('destroy', () => {
            this._cancellable.cancel();
            if (this._retryId)
                GLib.source_remove(this._retryId);
            this._retryId = 0;
        });
        this._watch();
    }

    get name() {
        return 'Tailscale';
    }

    get is_active() {
        return this._state === STARTING || this._state === RUNNING;
    }

    get icon_name() {
        if (this._state === RUNNING)
            return 'network-vpn-symbolic';
        return this.is_active ? 'network-vpn-acquiring-symbolic' : 'network-vpn-disabled-symbolic';
    }

    get timestamp() {
        try {
            return Gio.File.new_for_path(LAST_USED)
                .query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null)
                .get_attribute_uint64('time::modified');
        } catch {
            return 0;
        }
    }

    // The menu calls this for all of its entries, for connections of NetworkManager
    setActiveConnection() {
    }

    activate() {
        super.activate(Clutter.get_current_event());
        this._setRunning(!this.is_active).catch(e => {
            if (this._cancellable.is_cancelled())
                return;
            this.notify('is-active'); // puts the switch back
            Main.notifyError('Tailscale', e.message);
        });
    }

    async _setRunning(on) {
        if (on && this._state === NEEDS_LOGIN)
            throw new Error('Log in first, in a terminal: tailscale up');
        const {connection} = await request('PATCH', 'prefs',
            JSON.stringify({WantRunning: on, WantRunningSet: true}), this._cancellable);
        connection.close(null);
        if (on) {
            GLib.mkdir_with_parents(GLib.get_user_state_dir(), 0o700);
            GLib.file_set_contents(LAST_USED, '');
            this.notify('name'); // sorts the menu again
        }
    }

    _setState(state) {
        if (this._state === state)
            return;
        this._state = state;
        if (this.is_active)
            this.add_accessible_state(Atk.StateType.CHECKED);
        else
            this.remove_accessible_state(Atk.StateType.CHECKED);
        this.notify('is-active');
        this.notify('icon-name');
    }

    // Follows the state, also when it is changed in a terminal
    async _watch() {
        try {
            const {connection, readLine} = await request('GET',
                `watch-ipn-bus?mask=${NOTIFY_INITIAL_STATE}`, '', this._cancellable);
            try {
                for (let line; (line = await readLine()) !== null;) {
                    const state = line ? JSON.parse(line).State : null;
                    if (typeof state === 'number')
                        this._setState(state);
                }
            } finally {
                connection.close(null);
            }
        } catch (e) {
            if (!this._cancellable.is_cancelled())
                console.debug(`Tailscale: ${e.message}`);
        }
        if (this._cancellable.is_cancelled())
            return;
        // tailscaled was stopped or is not there yet
        this._setState(0);
        this._retryId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, RETRY_SECONDS, () => {
            this._retryId = 0;
            this._watch();
            return GLib.SOURCE_REMOVE;
        });
    }
});

export default class TailscaleVpn extends Extension {
    enable() {
        if (this._addItem())
            return;
        // While the shell starts, the menu is not there yet
        this._waitId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            if (!this._addItem())
                return GLib.SOURCE_CONTINUE;
            this._waitId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    disable() {
        if (this._waitId)
            GLib.source_remove(this._waitId);
        this._waitId = 0;
        this._toggle?._removeItem(KEY);
        this._toggle = null;
    }

    _addItem() {
        // The menu is emptied when it gets its client, so not before that
        const toggle = Main.panel.statusArea.quickSettings?._network?._vpnToggle;
        if (!toggle?._client)
            return false;
        this._toggle = toggle;
        toggle._addItem(KEY, new TailscaleItem());
        return true;
    }
}
