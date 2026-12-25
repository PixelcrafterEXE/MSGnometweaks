import { Clutter, Meta, Mtk, Shell, St } from '../../gi/ext';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const SHOW_MS = 140;
const HIDE_MS = 110;
// the application may need a moment to draw the window in its new place
const KEEP_AFTER_DROP_MS = 120;
const OPACITY = 235;
const START_SCALE = 0.35;

/**
 * The window that a dragged tab would become, as it would look like, while the
 * tab is out of the tab bars.
 */
export default class TabDragPreview {
    private readonly _widget: St.Widget;
    private readonly _barHeight: number;
    private _shown: boolean = false;

    /**
     * @param size of the window, once it is dropped
     * @param tab shown in the bar above it
     */
    constructor(
        window: Meta.Window,
        size: { width: number; height: number },
        barHeight: number,
        barStyle: string,
        tab: Clutter.Actor,
    ) {
        this._barHeight = barHeight;
        this._widget = new St.Widget({
            styleClass: 'shell-tab-drag-preview',
            width: size.width,
            height: size.height + barHeight,
            clipToAllocation: true,
            visible: false,
            opacity: 0,
        });

        const content = new Clutter.Actor({ clipToAllocation: true });
        content.set_position(0, barHeight);
        content.set_size(size.width, size.height);
        const frame = window.get_frame_rect();
        const buffer = window.get_buffer_rect();
        const clone = new Clutter.Clone({
            source: window.get_compositor_private() as Meta.WindowActor,
        });
        // without the shadow, which is outside of the frame
        clone.set_position(buffer.x - frame.x, buffer.y - frame.y);
        content.add_child(clone);
        this._widget.add_child(content);

        if (barHeight > 0) {
            const bar = new St.Widget({
                styleClass: barStyle,
                width: size.width,
                height: barHeight,
            });
            const tabClone = new Clutter.Clone({ source: tab });
            tabClone.set_position(4, Math.round((barHeight - tab.height) / 2));
            bar.add_child(tabClone);
            this._widget.add_child(bar);
        }

        Main.uiGroup.add_child(this._widget);
        // or the drop targets below it would not be found
        Shell.util_set_hidden_from_pick(this._widget, true);
    }

    /** @param rect where the window would be, below its bar */
    public showAt(
        rect: Mtk.Rectangle,
        pointer: { x: number; y: number },
        dragActor: Clutter.Actor,
    ) {
        const widget = this._widget as any;
        widget.set_position(rect.x, rect.y - this._barHeight);
        widget.set_pivot_point(
            (pointer.x - widget.x) / widget.width,
            (pointer.y - widget.y) / widget.height,
        );
        if (this._shown) return;

        this._shown = true;
        // what is dragged is always above everything else
        if (dragActor.get_parent() === Main.uiGroup)
            Main.uiGroup.set_child_below_sibling(widget, dragActor);
        dragActor.opacity = 0;
        if (!widget.visible) widget.set_scale(START_SCALE, START_SCALE);
        widget.visible = true;
        widget.ease({
            opacity: OPACITY,
            scale_x: 1,
            scale_y: 1,
            duration: SHOW_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    /** The tab is over a tab bar, which has its own preview */
    public hide(dragActor: Clutter.Actor | null) {
        if (!this._shown) return;
        this._shown = false;
        if (dragActor) dragActor.opacity = 255;
        const widget = this._widget as any;
        widget.ease({
            opacity: 0,
            scale_x: START_SCALE,
            scale_y: START_SCALE,
            duration: HIDE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => widget.hide(),
        });
    }

    /** @param dropped true if the window takes its place */
    public finish(dropped: boolean) {
        const widget = this._widget as any;
        widget.remove_all_transitions();
        if (!dropped || !this._shown) {
            widget.destroy();
            return;
        }
        widget.set_scale(1, 1);
        widget.opacity = 255;
        widget.ease({
            opacity: 0,
            delay: KEEP_AFTER_DROP_MS,
            duration: HIDE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => widget.destroy(),
        });
    }
}
