// The photos of the calendar menu on the lock screen, between the clock and the login. The shell shows
// those two at the same place, one after the other. Here the clock is above and stays, and the photo
// takes the place of the picture of the user.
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
const SMALLEST = 200; // pixels, between the clock and the login. Else it is beside them.
const LOGIN = 240; // pixels that the login needs without the picture of the user
const SPACE = 32;
const LOWEST = 0.5; // height by width

export class LockPhotos {
    constructor(settings, dialog) {
        this._http = new Http();
        this._dialog = dialog;
        this._top = new St.Bin({x_align: Clutter.ActorAlign.CENTER});
        dialog.insert_child_above(this._top, dialog._backgroundGroup);
        this._photos = new Photos(settings, this._http, true);
        this._photos.onReady = () => this._place();
        this._photos.actor.set({y_align: Clutter.ActorAlign.CENTER, y_expand: false});
        this.actor = new St.Widget({layout_manager: new Clutter.BinLayout()});
        this.actor.add_child(this._photos.actor);
        // Behind the clock and the password
        dialog.insert_child_above(this.actor, dialog._backgroundGroup);
        // The dialog goes with every unlock
        this.actor.connect('destroy', () => this._stop());
        // After the shell has faded the clock out and the login in
        this._fades = dialog._adjustment.connect('notify::value', () => this._keepClock());
        this._moves = dialog._stack.connect('notify::allocation', () => this._lowerLogin());
        // The login is made when it is needed, and the user in it anew with every try
        this._logins = dialog._promptBox.connect('child-added', (_box, login) => this._watchUser(login));
        if (dialog._authPrompt)
            this._watchUser(dialog._authPrompt);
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
        const scale = scaleFactor(), space = SPACE * scale;
        const margin = Math.round(monitor.height * MARGIN);
        const clock = this._dialog._clock.get_preferred_height(-1)[1];
        const free = monitor.height - 2 * margin - clock - LOGIN * scale - 2 * space;
        // Without photos, such as when their server can't be reached, all is as the shell makes it
        const between = this._photos.ready && free >= SMALLEST * scale;
        const width = Math.round(Math.min(LARGEST * scale, monitor.width * PART, between ? free : Infinity));
        this._takeClock(between);
        this._top.set_position(monitor.x, monitor.y + margin);
        this._top.width = monitor.width;
        this.actor.set_size(width, width);
        const top = Math.round(between ? margin + clock + space : (monitor.height - width) / 2);
        this.actor.set_position(
            monitor.x + Math.round(between ? (monitor.width - width) / 2 : monitor.width * MARGIN), monitor.y + top);
        this._login = top + width + space;
        this._lowerLogin();
        this._photos.resize(width, Math.floor(width * Math.max(LOWEST, Math.min(1, this._photos.shape))));
    }

    _watchUser(login) {
        login._userWell?.connectObject('child-added', () => this._showUser(), this);
        this._showUser();
    }

    _showUser() {
        const user = this._dialog._authPrompt?._userWell?.get_child() ??
            this._dialog._promptBox.get_first_child()?._userWell?.get_child();
        // The shell shows it again with every question, such as the one for the password
        if (user?._avatar && user._avatar !== this._avatar) {
            this._avatar = user._avatar;
            this._avatar.connectObject(
                'notify::visible', () => this._between && user.hideAvatar(),
                'destroy', () => (this._avatar = null), this);
        }
        this._between ? user?.hideAvatar?.() : user?.showAvatar?.();
    }

    // Into its place above the photo, or back to where the shell had it
    _takeClock(take) {
        const {_clock: clock, _stack: stack} = this._dialog;
        if (take === (clock.get_parent() === this._top))
            return;
        clock.get_parent().remove_child(clock);
        if (take)
            this._top.child = clock;
        else
            stack.add_child(clock);
        this._between = take;
        this._showUser();
        this._dialog._setTransitionProgress(this._dialog._adjustment.value);
        this._keepClock();
    }

    _keepClock() {
        const {_clock: clock, _adjustment: fade, _notificationsBox: messages} = this._dialog;
        if (!this._between) {
            messages.opacity = 255;
            return;
        }
        clock.set({visible: true, opacity: 255, scale_x: 1, scale_y: 1, translation_y: 0});
        // "Click or press a key" is done by then
        if (fade.value > 0) {
            clock._hint.remove_all_transitions();
            clock._hint.opacity = 0;
        }
        // There is little room below the login
        const room = this._dialog.height - this._login - LOGIN * scaleFactor();
        messages.opacity = messages.height > room ? 255 * (1 - Math.min(1, fade.value)) : 255;
    }

    _lowerLogin() {
        const {_stack: stack} = this._dialog;
        const {y1, y2} = stack.allocation;
        // Never off the screen, however much the login has to say
        const lowest = this._dialog.height - (y2 - y1) - SPACE * scaleFactor();
        stack.translation_y = this._between ? Math.round(Math.min(this._login, lowest)) - y1 : 0;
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
        if (this._stopped)
            return;
        // The screen can still be locked, without the extension
        this._dialog._adjustment.disconnect(this._fades);
        this._dialog._stack.disconnect(this._moves);
        this._dialog._promptBox.disconnect(this._logins);
        this._dialog._authPrompt?._userWell?.disconnectObject(this);
        this._takeClock(false);
        this._avatar?.disconnectObject(this);
        this._keepClock();
        this._lowerLogin();
        this._top.destroy();
        this.actor.destroy();
    }
}
