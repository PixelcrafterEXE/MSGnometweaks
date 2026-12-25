import { Clutter, St } from '../../gi/ext';
import { registerGObjectClass } from '../../utils/gjs';

const SLIDE_MS = 220;

/** The tabs, and the highlight of the active one that slides between them */
export default class TabStrip extends St.Widget {
    static { registerGObjectClass(this) }

    private readonly _tabs: Clutter.Actor;
    private readonly _highlight: St.Widget;
    private readonly _progress: St.Adjustment;
    private _active: Clutter.Actor | null = null;
    private _translationId = 0;
    private _destroyId = 0;
    // where the highlight started, and where it is
    private _from: { x: number; width: number } | null = null;
    private _current: { x: number; width: number } | null = null;
    // between two tabs, while the user is choosing one
    private _held: {
        from: Clutter.Actor;
        to: Clutter.Actor;
        fraction: number;
    } | null = null;

    constructor(tabs: Clutter.Actor) {
        super({ layoutManager: new Clutter.BinLayout() });
        this._tabs = tabs;
        this._highlight = new St.Widget({
            styleClass: 'shell-tab-highlight',
            reactive: false,
            visible: false,
        });
        // below the tabs
        this.add_child(this._highlight);
        this.add_child(tabs);
        this._progress = new St.Adjustment({
            actor: this,
            lower: 0,
            upper: 1,
            value: 1,
        });
        this._progress.connect('notify::value', () => this.queue_relayout());
        this.connect('destroy', () => {
            this._progress.remove_transition('value');
            this._unfollow();
        });
    }

    public setStyle(style: string | null) {
        this._highlight.set_style(style);
    }

    public setActive(tab: Clutter.Actor | null, animate: boolean) {
        if (tab === this._active) return;

        this._unfollow();
        this._active = tab;
        this._highlight.visible = tab !== null;
        this._progress.remove_transition('value');
        if (tab) {
            // it is moved aside while another one is dragged
            this._translationId = tab.connect('notify::translation-x', () =>
                this.queue_relayout(),
            );
            this._destroyId = tab.connect('destroy', () => {
                if (this._active === tab) this.setActive(null, false);
            });
        }
        if (tab && animate && this._current) {
            this._animate();
            return;
        }
        this._from = this._current;
        this._progress.value = 1;
        this.queue_relayout();
    }

    /** @param fraction 0 is the first tab, 1 is the second one */
    public holdBetween(
        from: Clutter.Actor,
        to: Clutter.Actor,
        fraction: number,
    ) {
        this._progress.remove_transition('value');
        this._held = { from, to, fraction };
        this.queue_relayout();
    }

    /** Go back to the active tab, which may be changed right after this */
    public release() {
        if (!this._held) return;
        this._held = null;
        this._animate();
    }

    private _animate() {
        this._from = this._current;
        this._progress.value = 0;
        (this._progress as any).ease(1, {
            duration: SLIDE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        this.queue_relayout();
    }

    private _unfollow() {
        if (this._translationId) this._active?.disconnect(this._translationId);
        if (this._destroyId) this._active?.disconnect(this._destroyId);
        this._translationId = 0;
        this._destroyId = 0;
    }

    // follows the size of the tab in every frame, they are animated too
    vfunc_allocate(box: Clutter.ActorBox) {
        this.set_allocation(box);
        const width = box.get_width();
        const height = box.get_height();
        this._tabs.allocate(
            new Clutter.ActorBox({ x1: 0, y1: 0, x2: width, y2: height }),
        );
        const tab = this._active;
        if (!tab || !tab.visible) {
            this._highlight.allocate(
                new Clutter.ActorBox({ x1: 0, y1: 0, x2: 0, y2: 0 }),
            );
            return;
        }

        const target = tab.get_allocation_box();
        const getPlace = (actor: Clutter.Actor) => ({
            x: actor.get_allocation_box().x1 + actor.translationX,
            width: actor.get_allocation_box().get_width(),
        });
        const to = getPlace(this._held?.to ?? tab);
        const value = this._held?.fraction ?? this._progress.value;
        const from = this._held ? getPlace(this._held.from) : (this._from ?? to);
        this._current = {
            x: from.x + (to.x - from.x) * value,
            width: from.width + (to.width - from.width) * value,
        };
        this._highlight.allocate(
            new Clutter.ActorBox({
                x1: this._current.x,
                y1: target.y1,
                x2: this._current.x + this._current.width,
                y2: target.y2,
            }),
        );
    }
}
