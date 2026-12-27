// Whether to save energy: on battery, or with the power mode for it
import Gio from 'gi://Gio';

import {isCancelled} from './util.js';

export class Power {
    constructor(onChanged) {
        this._onChanged = onChanged;
        this._battery = false;
        this._cancellable = new Gio.Cancellable();
        this._monitor = Gio.PowerProfileMonitor.dup_default();
        this._monitor.connectObject('notify::power-saver-enabled', () => this._update(), this);
        this.saving = this._monitor.power_saver_enabled;
        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.NONE, null, 'org.freedesktop.UPower',
            '/org/freedesktop/UPower', 'org.freedesktop.UPower', this._cancellable, (_o, result) => {
                try {
                    this._upower = Gio.DBusProxy.new_for_bus_finish(result);
                } catch (e) {
                    if (!isCancelled(e))
                        console.warn(`[calendar-widgets] battery: ${e.message}`);
                    return;
                }
                if (this._cancellable.is_cancelled())
                    return;
                this._upower.connectObject('g-properties-changed', () => this._update(), this);
                this._update();
            });
    }

    _update() {
        const battery = this._upower?.get_cached_property('OnBattery')?.unpack() ?? false;
        const saving = battery || this._monitor.power_saver_enabled;
        if (saving === this.saving)
            return;
        this.saving = saving;
        this._onChanged();
    }

    destroy() {
        this._cancellable.cancel();
        this._monitor.disconnectObject(this);
        this._upower?.disconnectObject(this);
    }
}
