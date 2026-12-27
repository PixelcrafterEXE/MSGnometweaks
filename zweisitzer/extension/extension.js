// Top bar icon for window.py: a click shows the window below the icon, a click elsewhere hides it.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

const APP = 'local.zweisitzer.Window', PATH = '/local/zweisitzer/Window';

export default class Zweisitzer extends Extension {
    enable() {
        this._button = new PanelMenu.Button(0.5, 'Zweisitzer', true);
        this._icon = new St.Icon({style_class: 'system-status-icon'});
        this._button.add_child(this._icon);
        this._button.connect('button-press-event', () => { this._toggle(); return Clutter.EVENT_STOP; });
        this._button.connect('touch-event', (_a, e) => {
            if (e.type() === Clutter.EventType.TOUCH_BEGIN) this._toggle();
            return Clutter.EVENT_STOP;
        });
        this._button.connect('key-press-event', (_a, e) => {
            if (![Clutter.KEY_Return, Clutter.KEY_space].includes(e.get_key_symbol())) return Clutter.EVENT_PROPAGATE;
            this._toggle(); return Clutter.EVENT_STOP;
        });
        Main.panel.addToStatusArea('zweisitzer', this._button);
        this._mapped = global.window_manager.connect('map', (_wm, actor) => this._watch(actor.meta_window));
        // Moved anyway (Super + drag, keyboard): back below the icon.
        this._moved = global.display.connect('grab-op-end', (_d, w) => { if (w === this._window) this._later(w); });
        // Clicks on the top bar, dock or background don't take the focus away from the window.
        this._clicks = global.stage.connect('captured-event', (_s, e) => {
            if (this._window && e.type() === Clutter.EventType.BUTTON_PRESS) {
                // Clicks on other windows are noticed by the app itself.
                let a = global.stage.get_event_actor(e);
                const [x, y] = e.get_coords(), r = this._window.get_frame_rect();
                const inside = x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
                while (a && a !== this._button && !(a instanceof Meta.WindowActor)) a = a.get_parent();
                if (!inside && !a) this._call('hide');
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._run = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'zweisitzer']);
        // Each seat has a folder there, with the file pid while it is on
        GLib.mkdir_with_parents(this._run, 0o700);
        this._monitors = new Map();
        this._monitor(this._run);
        this._update();
    }

    disable() {
        this._monitors.forEach(m => m.cancel());
        this._monitors.clear();
        global.window_manager.disconnect(this._mapped);
        global.display.disconnect(this._moved);
        global.stage.disconnect(this._clicks);
        this._forget();
        this._button.destroy();
        this._button = this._icon = null;
    }

    _monitor(path) {
        const monitor = Gio.File.new_for_path(path).monitor_directory(Gio.FileMonitorFlags.NONE, null);
        monitor.connect('changed', (_m, file, _o, type) => {
            if (type === Gio.FileMonitorEvent.DELETED) {
                this._monitors.get(file.get_path())?.cancel();
                this._monitors.delete(file.get_path());
            }
            this._update();
        });
        this._monitors.set(path, monitor);
    }

    _update() {
        let on = false;
        for (let n = 2; n < 10; n++) {
            const seat = `${this._run}/seat-${n}`;
            if (!GLib.file_test(seat, GLib.FileTest.IS_DIR)) continue;
            if (!this._monitors.has(seat)) this._monitor(seat);
            on ||= GLib.file_test(`${seat}/pid`, GLib.FileTest.EXISTS);
        }
        this._icon.icon_name = on ? 'video-joined-displays-symbolic' : 'video-display-symbolic';
    }

    _call(action) {
        const args = action ? new GLib.Variant('(sava{sv})', [action, [], {}]) : new GLib.Variant('(a{sv})', [{}]);
        Gio.DBus.session.call(APP, PATH, 'org.freedesktop.Application', action ? 'ActivateAction' : 'Activate', args,
            null, Gio.DBusCallFlags.NO_AUTO_START, 15000, null, (c, r) => {
                try {
                    c.call_finish(r);
                } catch (e) {
                    if (action) return;
                    if (e.matches?.(Gio.DBusError, Gio.DBusError.SERVICE_UNKNOWN) || e.matches?.(Gio.DBusError, Gio.DBusError.NAME_HAS_NO_OWNER)) this._start();
                    else Main.notifyError('Zweisitzer', e.message);
                }
            });
    }

    // Not running yet. It gets its own unit, so it doesn't depend on GNOME Shell, and stays loaded afterwards.
    _start() {
        try {
            Gio.Subprocess.new(['systemd-run', '--user', '--quiet', '--collect', 'python3', `${this.path}/window.py`], Gio.SubprocessFlags.NONE);
        } catch (e) { Main.notifyError('Zweisitzer', e.message); }
    }

    _toggle() { this._call(this._window ? 'hide' : null); }

    _forget() {
        if (this._place) GLib.source_remove(this._place);
        if (this._window) this._window.disconnect(this._gone);
        this._window = null;
        this._place = 0;
    }

    _watch(w) {
        if (w.get_transient_for() || (w.get_gtk_application_id() !== APP && w.get_wm_class() !== APP)) return;
        this._forget();
        this._window = w;
        w.hide_from_window_list();      // no entry without an icon in the dash or the Alt+Tab switcher
        this._gone = w.connect('unmanaged', () => this._forget());
        this._later(w);
    }

    // Not right away: GNOME may be drawing, and crashes when windows are rearranged meanwhile.
    _later(w) {
        if (this._place) return;
        this._place = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._place = 0;
            try { this._show(w); } catch (e) { logError(e, 'Zweisitzer'); }
            return GLib.SOURCE_REMOVE;
        });
    }

    _show(w) {
        const [x] = this._button.get_transformed_position(), r = w.get_frame_rect();
        const area = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
        if (w.is_maximized()) w.unmaximize();
        const left = Math.round(x + this._button.width / 2 - r.width / 2);
        w.move_frame(true, Math.max(area.x + 6, Math.min(left, area.x + area.width - r.width - 6)), area.y + 6);
        w.make_above();
        w.stick();
        Main.activateWindow(w);
    }
}
