import { Clutter, Meta, Mtk, St } from '../../gi/ext';
import { registerGObjectClass } from '../../utils/gjs';

const FLIGHT_MS = 260;
const FADE_MS = 110;

/**
 * A picture of a window that moves to another place, while the window itself
 * is already there as a tab of another one.
 */
export default class WindowFlight extends St.Widget {
    static { registerGObjectClass(this) }

    private static readonly _flying: WeakMap<Meta.Window, WindowFlight> =
        new WeakMap();

    /** Must be called before the window is changed */
    static of(window: Meta.Window): WindowFlight | null {
        // it turns around
        const flying = this._flying.get(window);
        if (flying) return flying;
        const actor = window.get_compositor_private() as Meta.WindowActor;
        if (!actor || window.minimized) return null;
        const rect = window.get_frame_rect();
        const content = actor.paint_to_content(rect);
        if (!content) return null;
        const flight = new WindowFlight(content, rect);
        this._flying.set(window, flight);
        flight.connect('destroy', () => this._flying.delete(window));
        return flight;
    }

    constructor(content: Clutter.Content, rect: Mtk.Rectangle) {
        super({ content });
        this.set_position(rect.x, rect.y);
        this.set_size(rect.width, rect.height);
        global.windowGroup.add_child(this);
    }

    public flyTo(rect: Mtk.Rectangle) {
        // another window may have been raised in the meantime
        global.windowGroup.set_child_above_sibling(this, null);
        this.remove_all_transitions();
        this.opacity = 255;
        const self = this as any;
        self.ease({
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
            duration: FLIGHT_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        self.ease({
            opacity: 0,
            delay: FLIGHT_MS - FADE_MS,
            duration: FADE_MS,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            // not if it turns around
            onComplete: () => this.destroy(),
        });
    }
}
