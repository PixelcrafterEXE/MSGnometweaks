import { Clutter, GLib } from '../../gi/ext';
import { TabButton } from './tabBar';

// often enough to notice a short stop on a tab
const POLL_MS = 50;
// dragging something across the bar must not switch the tabs
const HOVER_MS = 400;

/**
 * Something that is dragged out of a window, such as a file: hold it over a tab
 * to switch to it, and go on into its window.
 *
 * On Wayland the shell gets no events of such a drag, except in the overview. But
 * its icon is added to the feedback group when it begins, and removed at the end.
 */
export default class FileDrag {
    private readonly _feedback: Clutter.Actor;
    private readonly _signals: number[];
    private readonly _icons: Set<Clutter.Actor> = new Set();
    private _timer = 0;
    private _hovered: TabButton | null = null;
    private _since = 0;

    constructor() {
        this._feedback = (
            global as any
        ).compositor.get_feedback_group() as Clutter.Actor;
        this._signals = [
            this._feedback.connect('child-added', (_group, icon) => {
                this._icons.add(icon);
                this._start();
            }),
            this._feedback.connect('child-removed', (_group, icon) => {
                this._icons.delete(icon);
                if (this._icons.size === 0) this._stop();
            }),
        ];
    }

    public destroy() {
        this._signals.forEach((id) => this._feedback.disconnect(id));
        this._icons.clear();
        this._stop();
    }

    private _start() {
        if (this._timer) return;
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            this._check();
            return GLib.SOURCE_CONTINUE;
        });
    }

    private _stop() {
        if (this._timer) GLib.source_remove(this._timer);
        this._timer = 0;
        this._hover(null);
    }

    private _hover(tab: TabButton | null) {
        if (tab === this._hovered) return;
        this._hovered = tab;
        this._since = Date.now();
    }

    private _check() {
        const [x, y] = global.get_pointer();
        let actor: Clutter.Actor | null = (
            global.stage as Clutter.Stage
        ).get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
        while (actor && !(actor instanceof TabButton))
            actor = actor.get_parent();
        this._hover(actor);

        if (!actor || Date.now() - this._since < HOVER_MS) return;
        const { group, window } = actor;
        if (group.active !== window) group.switchTo(window);
    }
}
