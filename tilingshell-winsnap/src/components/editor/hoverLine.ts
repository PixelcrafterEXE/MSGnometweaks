import { registerGObjectClass } from '../../utils/gjs';
import { GLib, St, Clutter, Shell } from '../../gi/ext';
import EditableTilePreview from './editableTilePreview';
import { getScalingFactorOf } from '../../utils/ui';

export default class HoverLine extends St.Widget {
    static { registerGObjectClass(this) }
    
    private readonly _hoverTimer: number;
    private readonly _size: number;

    private _hoveredTile: EditableTilePreview | null;

    // side by side or not, or null if a click doesn't split the tile
    private readonly _getDirection: (_modifiers: number) => boolean | null;
    private readonly _snap: (
        _tile: EditableTilePreview,
        _horizontal: boolean,
        _coord: number,
    ) => number;

    constructor(
        parent: Clutter.Actor,
        getDirection: (_modifiers: number) => boolean | null,
        // where the tile would be split
        snap: (
            _tile: EditableTilePreview,
            _horizontal: boolean,
            _coord: number,
        ) => number,
    ) {
        super({ styleClass: 'hover-line' });
        parent.add_child(this);

        this._hoveredTile = null;
        this._getDirection = getDirection;
        this._snap = snap;

        const [, scalingFactor] = getScalingFactorOf(this);
        this._size = 16 * scalingFactor;

        this.hide();

        this._hoverTimer = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT_IDLE,
            100,
            this._handleModifierChange.bind(this),
        );

        this.connect('destroy', this._onDestroy.bind(this));
    }

    public handleTileDestroy(tile: EditableTilePreview) {
        if (this._hoveredTile === tile) {
            this._hoveredTile = null;
            this.hide();
        }
    }

    public handleMouseMove(tile: EditableTilePreview, x: number, y: number) {
        this._hoveredTile = tile;

        const modifier = Shell.Global.get().get_pointer()[2];

        const splitHorizontally = this._getDirection(modifier);
        this._drawLine(splitHorizontally, x, y);
    }

    private _handleModifierChange(): boolean {
        if (!this._hoveredTile) return GLib.SOURCE_CONTINUE;

        // if the button is not hovered, remove this timer
        if (!this._hoveredTile.hover) {
            this.hide();
            return GLib.SOURCE_CONTINUE;
        }

        const [x, y, modifier] = global.get_pointer();
        const splitHorizontally = this._getDirection(modifier);

        this._drawLine(
            splitHorizontally,
            x - (this.get_parent()?.x || 0),
            y - (this.get_parent()?.y || 0),
        );

        return GLib.SOURCE_CONTINUE;
    }

    private _drawLine(splitHorizontally: boolean | null, x: number, y: number) {
        if (!this._hoveredTile) return;
        if (splitHorizontally === null) {
            this.hide();
            return;
        }

        if (splitHorizontally) x = this._snap(this._hoveredTile, true, x);
        else y = this._snap(this._hoveredTile, false, y);

        if (splitHorizontally) {
            const newX = x - this._size / 2;
            if (
                newX < this._hoveredTile.x ||
                newX + this._size >
                    this._hoveredTile.x + this._hoveredTile.width
            )
                return;

            this.set_size(this._size, this._hoveredTile.height);
            this.set_position(newX, this._hoveredTile.y);
        } else {
            const newY = y - this._size / 2;
            if (
                newY < this._hoveredTile.y ||
                newY + this._size >
                    this._hoveredTile.y + this._hoveredTile.height
            )
                return;

            this.set_size(this._hoveredTile.width, this._size);
            this.set_position(this._hoveredTile.x, newY);
        }

        this.show();
    }

    private _onDestroy() {
        GLib.Source.remove(this._hoverTimer);
        this._hoveredTile = null;
    }
}
