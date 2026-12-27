import { Clutter, Meta, Mtk } from '../../gi/ext';
import { registerGObjectClass } from '../../utils/gjs';

// windows may be placed next to each other with a rounding error
const TOUCH_DISTANCE = 2;

/** Top left, top right, bottom left, bottom right */
export type Corners = [boolean, boolean, boolean, boolean];

type Rect = Pick<Mtk.Rectangle, 'x' | 'y' | 'width' | 'height'>;

const isNear = (p: number, q: number) => Math.abs(p - q) <= TOUCH_DISTANCE;

function cornersOf({ x, y, width, height }: Rect): [number, number][] {
    return [
        [x, y],
        [x + width, y],
        [x, y + height],
        [x + width, y + height],
    ];
}

/**
 * Which corners of a window lie on the edge of another one or of the screen.
 * @param areas the monitor of the window, and the part of it without panels
 */
export function getTouchingCorners(
    rect: Rect,
    others: Rect[],
    areas: Rect[],
): Corners {
    return cornersOf(rect).map(([x, y], i) => {
        const touchesScreen = areas.some((area) => {
            const [edgeX, edgeY] = cornersOf(area)[i];
            return isNear(x, edgeX) || isNear(y, edgeY);
        });
        return (
            touchesScreen ||
            others.some((other) => {
                // how far it is inside of the other window, negative outside
                const depth = Math.min(
                    x - other.x,
                    y - other.y,
                    other.x + other.width - x,
                    other.y + other.height - y,
                );
                // the same corner of a window behind it is round too
                const [otherX, otherY] = cornersOf(other)[i];
                return (
                    Math.abs(depth) <= TOUCH_DISTANCE &&
                    !(isNear(x, otherX) && isNear(y, otherY))
                );
            })
        );
    }) as Corners;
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
        rect: Rect,
        [, , isLeftSharp, isRightSharp]: Corners,
    ) {
        const size = this._size;
        const top = rect.height - size;
        this.set_position(rect.x, rect.y);
        this._parts.forEach(({ box, clone }, index) => {
            const isLeft = index === 0;
            const left = isLeft ? 0 : rect.width - size;
            box.visible = isLeft ? isLeftSharp : isRightSharp;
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
