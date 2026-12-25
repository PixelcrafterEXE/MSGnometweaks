import { registerGObjectClass } from '../../utils/gjs';
import { GObject, St, Clutter, Mtk, Meta } from '../../gi/ext';
import EditableTilePreview from './editableTilePreview';
import { getScalingFactorOf } from '../../utils/ui';
import { getEventCoords } from '../../utils/gnomesupport';
import { Snap } from './snapping';

/** Where the slider should be instead, or null to leave it there */
export type SnapFunction = (
    _coord: number,
    _horizontal: boolean,
    _space: [number, number],
    _slider: Slider | null,
) => Snap | null;

export default class Slider extends St.Button {
    static { registerGObjectClass(this, {
        Signals: {
            slide: {
                param_types: [GObject.TYPE_INT], // movement
            },
            released: {},
        },
        GTypeName: 'Slider',
    })};

    private readonly _sliderSize: number = 48;
    private readonly _groupId: number;
    private readonly _signals: Map<EditableTilePreview, number[]>;

    private _dragging: boolean;
    private _grab: any;
    private _horizontalDir: boolean;
    // from the pointer to the center, while it is dragged
    private _grabOffset: number | null;
    private readonly _snap: SnapFunction | null;
    private _fraction: number | null = null;

    private _previousTiles: EditableTilePreview[];
    private _nextTiles: EditableTilePreview[];
    private _minTileCoord: number;
    private _maxTileCoord: number;
    private _scalingFactor: number;

    constructor(
        parent: Clutter.Actor,
        groupId: number,
        x: number,
        y: number,
        horizontal: boolean,
        snap: SnapFunction | null = null,
    ) {
        super({
            styleClass: 'layout-editor-slider',
            canFocus: true,
            xExpand: false,
            trackHover: true,
        });
        parent.add_child(this);

        this._signals = new Map<EditableTilePreview, number[]>();

        this._groupId = groupId;
        this._horizontalDir = horizontal;
        const [, scalingFactor] = getScalingFactorOf(this);
        this._scalingFactor = scalingFactor;
        this.set_width(this.desiredWidth);
        this.set_height(this.desiredHeight);

        this._previousTiles = [];
        this._nextTiles = [];
        this._minTileCoord = Number.MAX_VALUE;
        this._maxTileCoord = Number.MIN_VALUE;

        this._dragging = false;
        this._grabOffset = null;
        this._snap = snap;
        this.set_position(
            Math.round(Math.round(x - this.width / 2)),
            Math.round(y - this.height / 2),
        );

        this.connect('notify::hover', () => this._setPreferredCursor());
        this.connect('destroy', this._onDestroy.bind(this));
    }

    public get groupId(): number {
        return this._groupId;
    }

    public get isDragging(): boolean {
        return this._dragging;
    }

    public get isHorizontal(): boolean {
        return this._horizontalDir;
    }

    /** Where it divides the zones, in pixels */
    public get center(): number {
        return this._horizontalDir
            ? this.x + this.width / 2
            : this.y + this.height / 2;
    }

    /** The same in parts of the screen, if it is known exactly */
    public get fraction(): number | null {
        return this._fraction;
    }

    private get desiredWidth(): number {
        return (
            (this._horizontalDir ? 12 : this._sliderSize) * this._scalingFactor
        );
    }

    private get desiredHeight(): number {
        return (
            (this._horizontalDir ? this._sliderSize : 12) * this._scalingFactor
        );
    }

    private get preferredCursor(): Meta.Cursor {
        // These constants were renamed in Gnome 48 from NORTH/WEST_* to N/W_*
        // @ts-expect-error "WEST_RESIZE is valid for GNOME < 48"
        const horizCursor = Meta.Cursor.WEST_RESIZE ?? Meta.Cursor.W_RESIZE;
        // @ts-expect-error "NORTH_RESIZE is valid for GNOME < 48"
        const vertCursor = Meta.Cursor.NORTH_RESIZE ?? Meta.Cursor.N_RESIZE;

        return this.hover || this._dragging
            ? this._horizontalDir
                ? horizCursor
                : vertCursor
            : Meta.Cursor.DEFAULT;
    }

    private _setPreferredCursor(): void {
        if ('set_cursor_type' in this) {
            // @ts-expect-error "CursorType is available on GNOME 51+"
            const CursorType = Clutter.CursorType;
            const cursor =
                this.hover || this._dragging
                    ? this._horizontalDir
                        ? CursorType.W_RESIZE
                        : CursorType.N_RESIZE
                    : CursorType.DEFAULT;
            // @ts-expect-error "set_cursor_type is available on GNOME 51+"
            this.set_cursor_type(cursor);
        } else {
            global.display.set_cursor(this.preferredCursor);
        }
    }

    public addTile(tile: EditableTilePreview) {
        const isNext = this._horizontalDir
            ? this.x <= tile.rect.x
            : this.y <= tile.rect.y;
        if (isNext) this._nextTiles.push(tile);
        else this._previousTiles.push(tile);

        const side = this._horizontalDir
            ? isNext
                ? St.Side.LEFT
                : St.Side.RIGHT
            : isNext
              ? St.Side.TOP
              : St.Side.BOTTOM;
        tile.addSlider(this, side);

        this._minTileCoord = Math.min(
            this._minTileCoord,
            this._horizontalDir ? tile.rect.y : tile.rect.x,
        );
        this._maxTileCoord = Math.max(
            this._maxTileCoord,
            this._horizontalDir
                ? tile.rect.y + tile.rect.height
                : tile.rect.x + tile.rect.width,
        );

        this._updatePosition();

        this._createTileSignals(tile);
    }

    private _onTileSizeChanged(
        tile: EditableTilePreview,
        oldSize: Mtk.Rectangle,
        newSize: Mtk.Rectangle,
    ) {
        if (this._horizontalDir) {
            if (
                this._minTileCoord !== oldSize.y &&
                this._maxTileCoord !== oldSize.y + oldSize.height
            )
                return;

            if (this._minTileCoord === oldSize.y)
                this._minTileCoord = newSize.y;

            if (this._maxTileCoord === oldSize.y + oldSize.height)
                this._maxTileCoord = newSize.y + newSize.height;
        } else {
            if (
                this._minTileCoord !== oldSize.x &&
                this._maxTileCoord !== oldSize.x + oldSize.width
            )
                return;

            if (this._minTileCoord === oldSize.x)
                this._minTileCoord = newSize.x;

            if (this._maxTileCoord === oldSize.x + oldSize.width)
                this._maxTileCoord = newSize.x + newSize.width;
        }

        this._updatePosition();
    }

    private _updatePosition() {
        this.set_width(this.desiredWidth);
        this.set_height(this.desiredHeight);
        const newCoord = (this._minTileCoord + this._maxTileCoord) / 2;
        if (this._horizontalDir)
            this.set_y(Math.round(newCoord - this.height / 2));
        else this.set_x(Math.round(newCoord - this.width / 2));
    }

    private _onTileDeleted(tile: EditableTilePreview) {
        const isNext = this._horizontalDir
            ? this.x <= tile.rect.x
            : this.y <= tile.rect.y;
        const array = isNext ? this._nextTiles : this._previousTiles;
        const index = array.indexOf(tile, 0);
        if (index >= 0) array.splice(index, 1);

        // remove all the signals related to the tile
        const sig = this._signals.get(tile);
        if (sig) {
            sig.forEach((id) => tile.disconnect(id));
            this._signals.delete(tile);
        }
    }

    public onTileSplit(
        tileToRemove: EditableTilePreview,
        newTiles: EditableTilePreview[],
    ) {
        if (newTiles.length === 0) return;

        const isNext = this._horizontalDir
            ? this.x <= tileToRemove.rect.x
            : this.y <= tileToRemove.rect.y;
        const array = isNext ? this._nextTiles : this._previousTiles;
        // find in the array the tile to remove
        const index = array.indexOf(tileToRemove);
        if (index < 0) return;

        const side = this._horizontalDir
            ? isNext
                ? St.Side.LEFT
                : St.Side.RIGHT
            : isNext
              ? St.Side.TOP
              : St.Side.BOTTOM;

        // remove the signal of the tile to remove
        const sig = this._signals.get(tileToRemove);
        if (sig) {
            sig.forEach((id) => tileToRemove.disconnect(id));
            this._signals.delete(tileToRemove);
        }

        // put the first new tile in place of the tile to remove
        array[index] = newTiles[0];
        newTiles[0].addSlider(this, side);
        this._createTileSignals(newTiles[0]);

        // add all the other tiles
        for (let i = 1; i < newTiles.length; i++) {
            const tile = newTiles[i];
            array.push(tile);
            tile.addSlider(this, side);
            this._createTileSignals(tile);
        }
    }

    private _createTileSignals(tile: EditableTilePreview) {
        if (this._signals.has(tile)) return;

        this._signals.set(tile, []);
        this._signals
            .get(tile)
            ?.push(
                tile.connect(
                    'size-changed',
                    this._onTileSizeChanged.bind(this),
                ),
            );
        this._signals
            .get(tile)
            ?.push(tile.connect('destroy', this._onTileDeleted.bind(this)));
    }

    public deleteSlider(
        tileToDelete: EditableTilePreview,
        innerGaps: Clutter.Margin,
        outerGaps: Clutter.Margin,
    ): boolean {
        const isNext = this._horizontalDir
            ? this.x <= tileToDelete.rect.x
            : this.y <= tileToDelete.rect.y;
        const array = isNext ? this._nextTiles : this._previousTiles;

        if (array.length > 1 || array[0] !== tileToDelete) return false;

        array.pop();

        const oppositeSide = this._horizontalDir
            ? isNext
                ? St.Side.RIGHT
                : St.Side.LEFT
            : isNext
              ? St.Side.BOTTOM
              : St.Side.TOP;
        // extend the tiles on the opposite side of the tile to be deleted
        const extendTilesArray = isNext ? this._previousTiles : this._nextTiles;
        extendTilesArray.forEach((tileToExtend) => {
            tileToExtend.updateTile({
                x:
                    !isNext && this._horizontalDir
                        ? tileToDelete.tile.x
                        : tileToExtend.tile.x,
                y:
                    !isNext && !this._horizontalDir
                        ? tileToDelete.tile.y
                        : tileToExtend.tile.y,
                width: this._horizontalDir
                    ? tileToExtend.tile.width + tileToDelete.tile.width
                    : tileToExtend.tile.width,
                height: this._horizontalDir
                    ? tileToExtend.tile.height
                    : tileToExtend.tile.height + tileToDelete.tile.height,
                innerGaps,
                outerGaps,
            });
            tileToExtend.removeSlider(oppositeSide);
            tileToDelete.getSlider(oppositeSide)?.addTile(tileToExtend);
        });

        return true;
    }

    vfunc_button_press_event(event: Clutter.ButtonEvent) {
        return this._startDragging(event);
    }

    vfunc_button_release_event() {
        if (this._dragging) return this._endDragging();

        return Clutter.EVENT_PROPAGATE;
    }

    vfunc_motion_event(event: Clutter.MotionEvent) {
        if (this._dragging) {
            const [stageX, stageY] = getEventCoords(event);
            this._move(stageX, stageY);
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    private _startDragging(event: Clutter.ButtonEvent) {
        if (this._dragging) return Clutter.EVENT_PROPAGATE;

        this._dragging = true;
        this._setPreferredCursor();

        this._grab = global.stage.grab(this);

        const [stageX, stageY] = getEventCoords(event);
        this._grabOffset =
            this.center - (this._horizontalDir ? stageX : stageY);
        return Clutter.EVENT_STOP;
    }

    private _endDragging() {
        if (this._dragging) {
            if (this._grab) {
                this._grab.dismiss();
                this._grab = null;
            }

            this._dragging = false;
            this._grabOffset = null;
            this.emit('released');
        }
        this._setPreferredCursor();
        return Clutter.EVENT_STOP;
    }

    private _move(eventX: number, eventY: number) {
        if (this._grabOffset === null) return;
        const coord =
            (this._horizontalDir ? eventX : eventY) + this._grabOffset;

        // the zones on both sides must not get too small
        const start = (tile: EditableTilePreview) =>
            this._horizontalDir ? tile.rect.x : tile.rect.y;
        const end = (tile: EditableTilePreview) =>
            start(tile) +
            (this._horizontalDir ? tile.rect.width : tile.rect.height);
        const min =
            Math.max(...this._previousTiles.map(start)) +
            EditableTilePreview.MIN_TILE_SIZE;
        const max =
            Math.min(...this._nextTiles.map(end)) -
            EditableTilePreview.MIN_TILE_SIZE;
        if (min > max) return;

        const size = this._horizontalDir
            ? this.get_parent()!.width
            : this.get_parent()!.height;
        const snap =
            this._snap?.(
                coord,
                this._horizontalDir,
                [
                    (min - EditableTilePreview.MIN_TILE_SIZE) / size,
                    (max + EditableTilePreview.MIN_TILE_SIZE) / size,
                ],
                this,
            ) ?? null;
        const isAllowed = !!snap && snap.coord >= min && snap.coord <= max;
        const target = isAllowed
            ? snap.coord
            : Math.max(min, Math.min(Math.round(coord), max));
        const fraction = isAllowed ? snap.fraction : null;
        const movement = Math.round(target - this.center);
        if (movement === 0 && fraction === this._fraction) return;

        this._fraction = fraction;
        if (this._horizontalDir) this.set_x(this.x + movement);
        else this.set_y(this.y + movement);
        this.emit('slide', movement);
    }

    private _onDestroy(): void {
        this._signals.forEach((ids, tile) =>
            ids.forEach((id) => tile.disconnect(id)),
        );
        this._minTileCoord = Number.MAX_VALUE;
        this._maxTileCoord = Number.MIN_VALUE;
        this._previousTiles = [];
        this._nextTiles = [];
        this._grabOffset = null;
        if (this._grab) this._endDragging();
    }
}
