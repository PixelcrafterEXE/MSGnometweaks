import { Clutter, Meta, Mtk } from '../../gi/ext';
import { registerGObjectClass } from '../../utils/gjs';

// windows may be placed next to each other with a rounding error
const TOUCH_DISTANCE = 2;

/** True if the windows are side by side, not if one covers the other */
export function areTouching(a: Mtk.Rectangle, b: Mtk.Rectangle): boolean {
    const isNear = (p: number, q: number) => Math.abs(p - q) <= TOUCH_DISTANCE;
    const right = [a.x + a.width, b.x + b.width];
    const bottom = [a.y + a.height, b.y + b.height];
    const overlapX = Math.min(...right) - Math.max(a.x, b.x);
    const overlapY = Math.min(...bottom) - Math.max(a.y, b.y);
    return (
        (overlapY > TOUCH_DISTANCE &&
            (isNear(right[0], b.x) || isNear(right[1], a.x))) ||
        (overlapX > TOUCH_DISTANCE &&
            (isNear(bottom[0], b.y) || isNear(bottom[1], a.y)))
    );
}

/**
 * Fills the round bottom corners of a window. The application draws them, and
 * leaves them transparent. What is seen through them is this: the same window,
 * moved sideways so that the pixels next to the corner are behind it.
 */
@registerGObjectClass
export class CornerFill extends Clutter.Actor {
    private readonly _size: number;
    private readonly _parts: { box: Clutter.Actor; clone: Clutter.Clone }[];

    constructor(size: number) {
        super({ visible: false, reactive: false });
        this._size = size;
        this._parts = [0, 1].map(() => {
            const box = new Clutter.Actor({
                width: size,
                height: size,
                clipToAllocation: true,
            });
            const clone = new Clutter.Clone();
            box.add_child(clone);
            this.add_child(box);
            return { box, clone };
        });
    }

    /** @param rect where the window is, without its shadow */
    public follow(
        actor: Meta.WindowActor,
        rect: { x: number; y: number; width: number; height: number },
    ) {
        const size = this._size;
        const top = rect.height - size;
        this.set_position(rect.x, rect.y);
        this._parts.forEach(({ box, clone }, index) => {
            const isLeft = index === 0;
            const left = isLeft ? 0 : rect.width - size;
            box.set_position(left, top);
            if (clone.source !== actor) clone.source = actor;
            clone.set_position(
                actor.x - rect.x - left + (isLeft ? -size : size),
                actor.y - rect.y - top,
            );
        });
    }

    /** A clone keeps its source alive as long as it has one */
    public release() {
        this._parts.forEach(({ clone }) => {
            if (clone.source) clone.source = null as any;
        });
    }
}
