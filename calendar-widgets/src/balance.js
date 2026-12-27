// Which column each widget goes to, so that the menu is as low as it can be

const WORTH = 24; // pixels that a new arrangement must save, or widgets would move for nothing
const MOVE = 10; // pixels that must be saved for each widget that leaves its place
const GAP = 0.2; // how much an empty place counts against the height of the menu

// columns: [{base, fills}], the height that is always there, and how many more pixels something in it
// can fill without looking empty.
// widgets: [{name, home, heights, grows}], its own column, its height in each of them, null where it
// can't be, and from how many empty pixels on it fills them all.
// Returns name → column for those that leave their own one.
export function balance(columns, widgets, space, before = new Map()) {
    const cost = places => {
        const heights = columns.map(c => c.base);
        places.forEach((column, i) => {
            heights[column] += widgets[i].heights[column] + (heights[column] > 0 ? space : 0);
        });
        const highest = Math.max(...heights);
        const empty = heights.reduce((all, h, i) => {
            const grows = places.some((column, w) => column === i && highest - h >= (widgets[w].grows ?? Infinity));
            return all + (grows ? 0 : Math.max(0, highest - h - columns[i].fills));
        }, 0);
        return highest + empty * GAP + places.filter((column, i) => column !== widgets[i].home).length * MOVE;
    };
    const allowed = (widget, column) => column < columns.length && widget.heights[column] !== null && widget.heights[column] !== undefined;
    let best = null, least = Infinity;
    const tryAll = places => {
        if (places.length === widgets.length) {
            const now = cost(places);
            if (now < least)
                [best, least] = [places, now];
            return;
        }
        const widget = widgets[places.length];
        columns.forEach((_c, column) => allowed(widget, column) && tryAll([...places, column]));
    };
    tryAll([]);
    const old = widgets.map(w => before.get(w.name) ?? w.home);
    if (!best || (old.every((column, i) => allowed(widgets[i], column)) && cost(old) - least < WORTH))
        best = old;
    return new Map(widgets.map((w, i) => [w.name, best[i]]).filter(([_n, column], i) => column !== widgets[i].home));
}
