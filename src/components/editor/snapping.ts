const THRESHOLD = 14;
// two of them at the same place are one
const SAME = 1.5;
const FRACTIONS: [number, string][] = [
    [1 / 2, '½'],
    [1 / 3, '⅓'],
    [2 / 3, '⅔'],
    [1 / 4, '¼'],
    [3 / 4, '¾'],
];

export interface Snap {
    /** in pixels */
    coord: number;
    /** exactly, in parts of the screen */
    fraction: number;
    /** empty if it is only aligned with another zone */
    label: string;
}

/**
 * [winsnap fork] The nearest place that makes sense for an edge of a zone:
 * parts of the screen, the edges of other zones, or parts of the space that is
 * divided there.
 * @param size of the screen in that direction
 * @param edges of the other zones, in parts of the screen
 * @param space that is divided by the edge, in parts of the screen
 */
export function findSnap(
    coord: number,
    size: number,
    edges: number[],
    space: [number, number],
    scale: number = 1,
): Snap | null {
    const [start, end] = space;
    // the first one is preferred if there are several ones at the same place
    const places: [number, string][] = [
        ...FRACTIONS,
        ...edges.map((edge): [number, string] => [edge, '']),
        ...FRACTIONS.slice(0, 3).map(([part, label]): [number, string] => [
            start + (end - start) * part,
            `${label} ↔`,
        ]),
    ];
    let nearest: Snap | null = null;
    let shortest = THRESHOLD * scale;
    places.forEach(([fraction, label]) => {
        const distance = Math.abs(fraction * size - coord);
        if (nearest ? distance >= shortest - SAME : distance > shortest) return;
        nearest = { coord: Math.round(fraction * size), fraction, label };
        shortest = distance;
    });
    return nearest;
}
