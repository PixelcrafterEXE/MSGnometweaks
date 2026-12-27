// Rotation Lock in the quick settings. The toggle of GNOME is only there while the computer is folded, and
// knows nothing of the keyboard, which hold.py keeps on meanwhile.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {QuickToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const LINGER = 3; // seconds

// The shell turns extensions off and on again when the screen is locked. Without the helper in between, a
// folded computer would turn its keyboard off, so it stays for a moment.
let helper = null;
let ending = 0;

function hold(path, onState) {
    if (ending)
        GLib.source_remove(ending);
    ending = 0;
    if (helper) {
        helper.onState = onState;
        onState(helper.state);
        return;
    }
    let process;
    try {
        process = Gio.Subprocess.new(['python3', '-I', path],
            Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
    } catch (e) {
        console.warn(`Rotation Lock: ${e.message}`);
        onState('failed');
        return;
    }
    const mine = helper = {process, state: '', onState};
    const tell = state => {
        mine.state = state;
        if (helper === mine)
            mine.onState?.(state);
    };
    const output = new Gio.DataInputStream({base_stream: process.get_stdout_pipe()});
    output.read_line_async(GLib.PRIORITY_DEFAULT, null, (_o, result) => {
        try {
            tell(output.read_line_finish_utf8(result)[0] ?? 'failed');
        } catch {
            tell('failed');
        }
    });
    process.wait_async(null, () => {
        if (mine.state === 'holding')
            tell('failed');
        if (helper === mine)
            helper = null;
    });
}

function release() {
    if (ending)
        GLib.source_remove(ending);
    ending = 0;
    helper?.process.send_signal(15);
    helper = null;
}

const RotationLock = GObject.registerClass(
class RotationLock extends QuickToggle {
    _init(path) {
        super._init({title: 'Rotation Lock', toggleMode: true});
        this._path = path;
        this._settings = new Gio.Settings({schema_id: 'org.gnome.settings-daemon.peripherals.touchscreen'});
        this._settings.bind('orientation-lock', this, 'checked', Gio.SettingsBindFlags.DEFAULT);
        this.connect('notify::checked', () => this._update());
        this._update();
    }

    _update() {
        this.icon_name = this.checked ? 'rotation-locked-symbolic' : 'rotation-allowed-symbolic';
        this.subtitle = null;
        if (this.checked) {
            hold(this._path, state => {
                if (this._gone || !this.checked)
                    return;
                this.subtitle = {holding: 'Keyboard stays on', denied: 'Screen only', failed: 'Screen only'}[state] ?? null;
            });
        } else {
            release();
        }
    }

    end() {
        this._gone = true;
        if (helper)
            helper.onState = null;
        this.destroy();
    }
});

export default class RotationLockExtension extends Extension {
    enable() {
        this._indicator = new SystemIndicator();
        this._toggle = new RotationLock(this.dir.get_child('hold.py').get_path());
        this._indicator.quickSettingsItems.push(this._toggle);
        const menu = Main.panel.statusArea.quickSettings;
        menu.addExternalIndicator(this._indicator);
        // That of GNOME would be a second one for the same
        this._other = menu._autoRotate?.quickSettingsItems[0];
        this._other?.connectObject('notify::visible', () => this._other.hide(), this);
        this._other?.hide();
    }

    disable() {
        this._other?.disconnectObject(this);
        if (this._other)
            this._other.visible = this._other._systemActions.can_lock_orientation;
        this._other = null;
        this._toggle.end();
        this._indicator.destroy();
        this._toggle = this._indicator = null;
        if (helper) {
            ending ||= GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, LINGER, () => {
                ending = 0;
                release();
                return GLib.SOURCE_REMOVE;
            });
        }
    }
}
