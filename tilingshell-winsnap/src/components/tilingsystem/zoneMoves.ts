/** In parts of the work area, like a tile */
export interface Zone {
    x: number;
    y: number;
    width: number;
    height: number;
}

export type Direction = 'left' | 'right' | 'up' | 'down';

export type ZoneMove =
    // "freed" is what the window leaves of its place. If it "swaps", then a
    // window that has the new place takes the old one
    | { type: 'zone'; zone: Zone; freed: Zone | null; swaps: boolean }
    | { type: 'maximize' }
    | { type: 'minimize' }
    // already at the edge of the screen, and as big as possible there
    | { type: 'edge' };

const EPS = 0.01;
const eq = (a: number, b: number) => Math.abs(a - b) < EPS;
const right = (zone: Zone) => zone.x + zone.width;
const bottom = (zone: Zone) => zone.y + zone.height;
const areaOf = (zone: Zone) => zone.width * zone.height;

export const isSameZone = (a: Zone, b: Zone) =>
    eq(a.x, b.x) &&
    eq(a.y, b.y) &&
    eq(a.width, b.width) &&
    eq(a.height, b.height);

export const doZonesOverlap = (a: Zone, b: Zone) =>
    a.x < right(b) - EPS &&
    b.x < right(a) - EPS &&
    a.y < bottom(b) - EPS &&
    b.y < bottom(a) - EPS;

const isInside = (a: Zone, b: Zone) =>
    a.x > b.x - EPS &&
    a.y > b.y - EPS &&
    right(a) < right(b) + EPS &&
    bottom(a) < bottom(b) + EPS;

/** Without the ones that are almost the same */
function getEdges(values: number[]): number[] {
    return values
        .sort((a, b) => a - b)
        .filter((value, i, all) => i === 0 || !eq(value, all[i - 1]));
}

/** The smallest one by the first criterion, or by the next ones if equal */
function pick(zones: Zone[], ...criteria: ((zone: Zone) => number)[]) {
    return (
        [...zones].sort((a, b) => {
            for (const criterion of criteria) {
                const difference = criterion(a) - criterion(b);
                if (Math.abs(difference) >= EPS) return difference;
            }
            return 0;
        })[0] ?? null
    );
}

/**
 * [winsnap fork] Where the windows go with Super+Arrow, in any layout. A window
 * has one zone, or several ones that form a rectangle together:
 *   Left/Right: the zones next to it. At the edge of the screen it grows along
 *               the edge, into the neighbouring zones
 *   Up/Down:    it leaves the zones on the other side, or grows if it has only
 *               one: top, top + bottom, bottom. Then it is maximized at the top
 *               edge and minimized at the bottom one
 */
export default class ZoneMoves {
    // all the rectangles that consist of whole zones
    private readonly _spans: Zone[] = [];

    constructor(zones: Zone[]) {
        const xs = getEdges(zones.flatMap((zone) => [zone.x, right(zone)]));
        const ys = getEdges(zones.flatMap((zone) => [zone.y, bottom(zone)]));
        xs.forEach((x, i) =>
            xs.slice(i + 1).forEach((endX) =>
                ys.forEach((y, j) =>
                    ys.slice(j + 1).forEach((endY) => {
                        const span = { x, y, width: endX - x, height: endY - y };
                        const parts = zones.filter((zone) =>
                            doZonesOverlap(zone, span),
                        );
                        const area = parts.reduce(
                            (sum, zone) => sum + areaOf(zone),
                            0,
                        );
                        if (
                            parts.every((zone) => isInside(zone, span)) &&
                            Math.abs(area - areaOf(span)) < EPS
                        )
                            this._spans.push(span);
                    }),
                ),
            ),
        );
    }

    /** The given place, if it consists of whole zones */
    public find(place: Zone | null | undefined): Zone | null {
        return (
            (place && this._spans.find((span) => isSameZone(span, place))) ??
            null
        );
    }

    /** For a window that has no zone: all the zones along that edge */
    public getStart(direction: Direction): Zone | null {
        const spans = this._spans.filter((span) => {
            switch (direction) {
                case 'left':
                    return eq(span.x, 0);
                case 'right':
                    return eq(right(span), 1);
                case 'up':
                    return eq(span.y, 0);
                default:
                    return eq(bottom(span), 1);
            }
        });
        const isSideways = direction === 'left' || direction === 'right';
        const depth = (span: Zone) => (isSideways ? span.width : span.height);
        const length = (span: Zone) => (isSideways ? span.height : span.width);
        return pick(
            spans,
            // not the whole screen, if possible
            (span) => (eq(depth(span), 1) ? 1 : 0),
            (span) => -length(span),
            depth,
        );
    }

    /** What is left of a place without a part of it, if that is a rectangle */
    public getRest(
        part: Zone,
        place: Zone = { x: 0, y: 0, width: 1, height: 1 },
    ): Zone | null {
        return (
            this._spans.find(
                (span) =>
                    isInside(span, place) &&
                    !doZonesOverlap(span, part) &&
                    Math.abs(areaOf(span) + areaOf(part) - areaOf(place)) < EPS,
            ) ?? null
        );
    }

    /** The zones on that side of a window that are the most similar to its own */
    public getNext(from: Zone, direction: Direction): Zone | null {
        const isSideways = direction === 'left' || direction === 'right';
        const spans = this._spans.filter((span) => {
            const touches = {
                left: eq(right(span), from.x),
                right: eq(span.x, right(from)),
                up: eq(bottom(span), from.y),
                down: eq(span.y, bottom(from)),
            }[direction];
            const isBeside = isSideways
                ? span.y < bottom(from) - EPS && from.y < bottom(span) - EPS
                : span.x < right(from) - EPS && from.x < right(span) - EPS;
            return touches && isBeside;
        });
        return pick(
            spans,
            (span) =>
                isSideways
                    ? Math.abs(span.y - from.y) +
                      Math.abs(bottom(span) - bottom(from))
                    : Math.abs(span.x - from.x) +
                      Math.abs(right(span) - right(from)),
            (span) => (isSideways ? span.width : span.height),
        );
    }

    /**
     * With the next zones in that direction added, or null at the edge. It gets
     * wider or higher than that only if the zones there are.
     */
    public expand(from: Zone, direction: Direction): Zone | null {
        const isSideways = direction === 'left' || direction === 'right';
        const grows = (span: Zone) =>
            ({
                left: span.x < from.x - EPS,
                right: right(span) > right(from) + EPS,
                up: span.y < from.y - EPS,
                down: bottom(span) > bottom(from) + EPS,
            })[direction];
        const keepsOtherSide = (span: Zone) =>
            ({
                left: eq(right(span), right(from)),
                right: eq(span.x, from.x),
                up: eq(bottom(span), bottom(from)),
                down: eq(span.y, from.y),
            })[direction];
        return pick(
            this._spans.filter(
                (span) =>
                    isInside(from, span) && grows(span) && keepsOtherSide(span),
            ),
            (span) => (isSideways ? span.height : span.width),
            (span) => (isSideways ? span.width : span.height),
        );
    }

    /** @param from a place found with find() */
    public move(from: Zone, direction: Direction): ZoneMove {
        return direction === 'left' || direction === 'right'
            ? this._moveSideways(from, direction)
            : this._moveVertically(from, direction);
    }

    private _moveSideways(from: Zone, direction: 'left' | 'right'): ZoneMove {
        const next = this.getNext(from, direction);
        if (next) return { type: 'zone', zone: next, freed: null, swaps: true };

        const grown = this._growAlongEdge(from, direction);
        if (grown)
            return { type: 'zone', zone: grown, freed: null, swaps: false };

        const isAtEdge = (span: Zone) =>
            direction === 'left' ? eq(span.x, 0) : eq(right(span), 1);
        return this._shrink(
            from,
            (span) =>
                isAtEdge(span) &&
                eq(span.y, from.y) &&
                eq(span.height, from.height),
        );
    }

    private _growAlongEdge(
        from: Zone,
        direction: 'left' | 'right',
    ): Zone | null {
        const sameWidth = this._spans.filter(
            (span) =>
                eq(span.x, from.x) &&
                eq(span.width, from.width) &&
                span.height > from.height + EPS,
        );
        const height = (span: Zone) => span.height;
        const above = pick(
            sameWidth.filter((span) => eq(bottom(span), bottom(from))),
            height,
        );
        const below = pick(
            sameWidth.filter((span) => eq(span.y, from.y)),
            height,
        );
        if (above && below) {
            // in the middle: to both sides
            const both = this.find({
                ...above,
                height: bottom(below) - above.y,
            });
            if (both) return both;
        }
        if (above ?? below) return above ?? below;

        // the neighbours at the edge have other widths
        return pick(
            this._spans.filter(
                (span) =>
                    isInside(from, span) &&
                    span.height > from.height + EPS &&
                    span.width < 1 - EPS &&
                    (direction === 'left'
                        ? eq(span.x, 0)
                        : eq(right(span), 1)),
            ),
            areaOf,
        );
    }

    private _shrink(from: Zone, accepts: (_span: Zone) => boolean): ZoneMove {
        const smaller = pick(
            this._spans.filter(
                (span) =>
                    isInside(span, from) &&
                    areaOf(span) < areaOf(from) - EPS * EPS &&
                    !isSameZone(span, from) &&
                    accepts(span),
            ),
            (span) => -areaOf(span),
        );
        if (!smaller) return { type: 'edge' };
        const freed = this.getRest(smaller, from);
        return { type: 'zone', zone: smaller, freed, swaps: false };
    }

    private _moveVertically(from: Zone, direction: 'up' | 'down'): ZoneMove {
        const isUp = direction === 'up';
        const isColumn = (span: Zone) =>
            eq(span.x, from.x) && eq(span.width, from.width);
        const smaller = this._shrink(
            from,
            (span) =>
                isColumn(span) &&
                (isUp ? eq(span.y, from.y) : eq(bottom(span), bottom(from))),
        );
        if (smaller.type === 'zone') return smaller;
        if (isUp ? eq(from.y, 0) : eq(bottom(from), 1))
            return { type: isUp ? 'maximize' : 'minimize' };

        const grown = pick(
            this._spans.filter(
                (span) =>
                    isColumn(span) &&
                    span.height > from.height + EPS &&
                    (isUp
                        ? eq(bottom(span), bottom(from))
                        : eq(span.y, from.y)),
            ),
            (span) => span.height,
        );
        if (grown)
            return { type: 'zone', zone: grown, freed: null, swaps: false };

        // the zones there have other widths
        const next = this.getNext(from, direction);
        return next
            ? { type: 'zone', zone: next, freed: null, swaps: true }
            : { type: isUp ? 'maximize' : 'minimize' };
    }
}
