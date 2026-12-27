// The photos of the calendar menu on the lock screen, beside the clock
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Photos} from './photos.js';
import {Http, scaleFactor} from './util.js';

const DISPLAY = 'org.gnome.Mutter.DisplayConfig';
const LARGEST = 460; // pixels
const PART = 0.24; // of the width of the screen
const MARGIN = 0.05;
const LOWEST = 0.5; // height by width

export class LockPhotos {
    constructor(settings, dialog) {
        this._http = new Http();
        this._photos = new Photos(settings, this._http, true);
        this._photos.onReady = () => this._place();
        this._photos.actor.set({y_align: Clutter.ActorAlign.CENTER, y_expand: false});
        this.actor = new St.Widget({layout_manager: new Clutter.BinLayout()});
        this.actor.add_child(this._photos.actor);
        // Behind the clock and the password
        dialog.insert_child_above(this.actor, dialog._backgroundGroup);
        // The dialog goes with every unlock
        this.actor.connect('destroy', () => this._stop());
        this._place();

        Main.layoutManager.connectObject('monitors-changed', () => this._place(), this);
        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_AUTO_START, null,
            DISPLAY, `/${DISPLAY.replaceAll('.', '/')}`, DISPLAY, null, (_o, result) => {
                try {
                    const display = Gio.DBusProxy.new_for_bus_finish(result);
                    if (this._stopped)
                        return;
                    this._display = display;
                    display.connectObject('g-properties-changed', () => this._watch(), this);
                } catch (e) {
                    console.warn(`[calendar-widgets] The state of the display: ${e.message}`);
                }
                this._watch();
            });
    }

    // Nothing is loaded while the screen is off
    _watch() {
        if (this._stopped)
            return;
        // 0 is on, and -1 a display that can't tell
        const on = (this._display?.get_cached_property('PowerSaveMode')?.unpack() ?? 0) <= 0;
        if (on !== this._on)
            on ? this._photos.opened() : this._photos.closed();
        this._on = on;
    }

    _place() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor || this._stopped)
            return;
        const width = Math.round(Math.min(LARGEST * scaleFactor(), monitor.width * PART));
        this.actor.set_size(width, width);
        this.actor.set_position(
            monitor.x + Math.round(monitor.width * MARGIN), monitor.y + Math.round((monitor.height - width) / 2));
        this._photos.resize(width, Math.floor(width * Math.max(LOWEST, Math.min(1, this._photos.shape))));
    }

    _stop() {
        if (this._stopped)
            return;
        this._stopped = true;
        this._display?.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        this._http.destroy();
        this._photos.destroy();
    }

    destroy() {
        if (!this._stopped)
            this.actor.destroy();
    }
}
