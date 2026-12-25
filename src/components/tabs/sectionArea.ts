import { St } from '../../gi/ext';
import { registerGObjectClass } from '../../utils/gjs';

const RADIUS = 14;
export const AREA_OPACITY = 72;

export interface Rect {
    x: number;
    y: number;
    width: number;
    height: number;
}

/**
 * The background of a tab group that may continue in the next rows. It is a
 * single shape: its parts may overlap without being less transparent there.
 */
export default class SectionArea extends St.DrawingArea {
    static { registerGObjectClass(this) }

    private readonly _parts: Rect[];
    private readonly _color: number[];

    /** @param rows from the top, with some space between them */
    constructor(rows: Rect[], color: string, scale: number) {
        super({ styleClass: 'shell-tab-overview-section', opacity: AREA_OPACITY });
        this._color = [1, 3, 5].map(
            (i) => parseInt(color.slice(i, i + 2), 16) / 255,
        );
        const radius = RADIUS * scale;
        const parts = rows.map((row) => ({ ...row }));
        const bridges: Rect[] = [];
        rows.slice(1).forEach((below, i) => {
            const above = rows[i];
            const start = above.y + above.height;
            // both reach the other one
            parts[i].height = below.y - above.y;
            parts[i + 1].y = start;
            parts[i + 1].height = below.y + below.height - start;
            const shared =
                Math.min(above.x + above.width, below.x + below.width) -
                Math.max(above.x, below.x);
            if (shared >= 2 * radius) return;
            const x = Math.min(above.x, below.x);
            bridges.push({
                x,
                y: start,
                width:
                    Math.max(above.x + above.width, below.x + below.width) - x,
                height: below.y - start,
            });
        });
        // a row in the middle was extended at both ends
        rows.forEach((row, i) => {
            const next = rows[i + 1];
            const end = next ? next.y : row.y + row.height;
            parts[i].height = end - parts[i].y;
        });

        const all = [...parts, ...bridges];
        const left = Math.min(...all.map((part) => part.x));
        const top = Math.min(...all.map((part) => part.y));
        this.set_position(left, top);
        this.set_size(
            Math.max(...all.map((part) => part.x + part.width)) - left,
            Math.max(...all.map((part) => part.y + part.height)) - top,
        );
        this._parts = all.map((part) => ({
            ...part,
            x: part.x - left,
            y: part.y - top,
        }));
        this.connect('repaint', () => this._paint(radius));
    }

    private _paint(radius: number) {
        const context = this.get_context() as any;
        const [red, green, blue] = this._color;
        context.setSourceRGBA(red, green, blue, 1);
        this._parts.forEach(({ x, y, width, height }) => {
            const r = Math.min(radius, width / 2, height / 2);
            context.newSubPath();
            context.arc(x + width - r, y + r, r, -Math.PI / 2, 0);
            context.arc(x + width - r, y + height - r, r, 0, Math.PI / 2);
            context.arc(x + r, y + height - r, r, Math.PI / 2, Math.PI);
            context.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
            context.closePath();
            context.fill();
        });
        context.$dispose();
    }
}
