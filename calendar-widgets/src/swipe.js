// Swipes to the sides over an actor: with two fingers on the touchpad, with a finger on the screen, or
// with the mouse. What goes up or down is left to the others, such as the login of the lock screen.
import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';

import {SwipeTracker} from 'resource:///org/gnome/shell/ui/swipeTracker.js';

const TOUCHPAD = 400, FASTER = 10; // as in the shell

export class Swipe {
    // onBegin returns the width of a page, or 0 when there is nothing to swipe
    constructor(actor, {onBegin, onUpdate, onEnd}) {
        const modes = Shell.ActionMode.POPUP | Shell.ActionMode.UNLOCK_SCREEN;
        this._tracker = new SwipeTracker(actor, Clutter.Orientation.HORIZONTAL, modes, {allowScroll: false, name: 'Photo swipe'});
        this._tracker.connect('begin', () => {
            const width = onBegin();
            if (width)
                this._tracker.confirmSwipe(width, [-1, 0, 1], 0, 0);
        });
        this._tracker.connect('update', (_t, progress) => onUpdate(progress));
        this._tracker.connect('end', (_t, duration, progress) => onEnd(duration, progress));
        actor.connect('scroll-event', (_a, event) => this._scroll(event));
    }

    // The tracker of the shell would take every direction
    _scroll(event) {
        if (event.get_scroll_source() !== Clutter.ScrollSource.FINGER || event.get_scroll_direction() !== Clutter.ScrollDirection.SMOOTH)
            return Clutter.EVENT_PROPAGATE;
        const [dx, dy] = event.get_scroll_delta();
        const time = event.get_time();
        if (dx === 0 && dy === 0) {
            const mine = this._sideways;
            this._sideways = null;
            if (!mine)
                return Clutter.EVENT_PROPAGATE;
            this._tracker._endTouchpadGesture(null, time, TOUCHPAD);
            return Clutter.EVENT_STOP;
        }
        if (this._sideways === null || this._sideways === undefined) {
            this._sideways = Math.abs(dx) > Math.abs(dy);
            if (this._sideways)
                this._tracker._beginTouchpadGesture(null, time, ...event.get_coords());
        }
        if (!this._sideways)
            return Clutter.EVENT_PROPAGATE;
        this._tracker._updateTouchpadGesture(null, time, dx * FASTER, TOUCHPAD);
        return Clutter.EVENT_STOP;
    }

    destroy() {
        this._tracker.destroy();
    }
}
