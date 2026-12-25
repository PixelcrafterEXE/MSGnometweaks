import { Clutter, Meta, Mtk, St } from '../../gi/ext';
import { registerGObjectClass } from '../../utils/gjs';

const SLIDE_MS = 220;

/**
 * Shows the tabs as if they were next to each other, to move from one to
 * another. It is above the window of the active one.
 */
export default class TabSlide extends St.Widget {
    static { registerGObjectClass(this) }

    /** True if it follows the fingers of the user */
    public readonly isHeld: boolean;
    private readonly _windows: Meta.Window[];
    private readonly _strip: Clutter.Actor;
    private readonly _clones: Map<Meta.Window, Clutter.Actor> = new Map();

    constructor(windows: Meta.Window[], rect: Mtk.Rectangle, isHeld: boolean) {
        super({ clipToAllocation: true });
        this.set_position(rect.x, rect.y);
        this.set_size(rect.width, rect.height);
        this.isHeld = isHeld;
        this._windows = windows;
        this._strip = new Clutter.Actor();
        this.add_child(this._strip);
    }

    public get windows(): Meta.Window[] {
        return this._windows;
    }

    /** @returns false if there is nothing to cover */
    public showAbove(window: Meta.Window): boolean {
        const actor = window.get_compositor_private() as Meta.WindowActor;
        const parent = actor?.get_parent();
        if (!parent) return false;
        parent.insert_child_above(this, actor);
        return true;
    }

    /** @param position the index of a tab, or something between two of them */
    public moveTo(position: number) {
        this._addAround(position);
        this._strip.remove_transition('translation-x');
        this._strip.translationX = -position * this.width;
    }

    /** Reach a tab, and then show the real window */
    public finishAt(index: number) {
        this._addAround(index);
        (this._strip as any).ease({
            translation_x: -index * this.width,
            duration: SLIDE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onStopped: () => this.destroy(),
        });
    }

    private _addAround(position: number) {
        [Math.floor(position), Math.ceil(position)].forEach((index) => {
            const window = this._windows[index];
            if (window && !this._clones.has(window))
                this._addWindow(window, index * this.width);
        });
    }

    private _addWindow(window: Meta.Window, x: number) {
        const actor = window.get_compositor_private() as Meta.WindowActor;
        if (!actor) return;
        // without the shadow, which is outside of the frame
        const frame = window.get_frame_rect();
        const buffer = window.get_buffer_rect();
        const clone = new Clutter.Clone({ source: actor });
        clone.set_position(x + buffer.x - frame.x, buffer.y - frame.y);
        this._strip.add_child(clone);
        this._clones.set(window, clone);
    }

    /** It can't follow a window that is moved or resized */
    public onMoved(rect: Mtk.Rectangle) {
        if (
            rect.x !== this.x ||
            rect.y !== this.y ||
            rect.width !== this.width ||
            rect.height !== this.height
        )
            this.destroy();
    }
}
