import { Clutter, GLib, Meta, Shell, St } from '../../gi/ext';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WindowPreviewModule from 'resource:///org/gnome/shell/ui/windowPreview.js';
import SignalHandling from '../../utils/signalHandling';

const { WindowPreview } = WindowPreviewModule;

type Preview = Clutter.Actor & {
    metaWindow?: Meta.Window;
    _workspace?: Workspace;
    _draggable?: Draggable;
};
type Workspace = {
    _doRemoveWindow?(_window: Meta.Window): void;
    _container?: Clutter.Actor;
    _layoutFrozenId?: number;
};
// what is needed to put a dragged actor back
type Draggable = {
    _dragActor?: Clutter.Actor | null;
    _dragOrigParent?: Clutter.Actor | null;
    _dragOrigScale?: number;
    _dragOrigOpacity?: number;
};
type DropHandler = (_source: Preview, ..._args: unknown[]) => unknown;

const FADE_IN_MS = 200;

/**
 * Put the dragged preview back into the workspace, so that the drag ends now.
 * Otherwise the shell shows it at its old place first, and it can't be used
 * until it has faded in there.
 * @returns moves it from where it was dropped to its new place
 */
function endDrag(source: Preview): () => void {
    const drag = source._draggable;
    const parent = drag?._dragOrigParent;
    if (!parent || drag._dragActor !== source) return () => {};

    const [stageX, stageY] = source.get_transformed_position();
    const [width, height] = source.get_transformed_size();
    source.get_parent()?.remove_child(source);
    parent.add_child(source);
    const scale = drag._dragOrigScale ?? 1;
    source.set_scale(scale, scale);
    source.fixedPositionSet = false;
    source.set_size(-1, -1);
    (source as any).ease({
        opacity: drag._dragOrigOpacity ?? 255,
        duration: FADE_IN_MS,
        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
    });
    return () => {
        if (source.get_parent() !== parent) return;
        const [ok, x, y] = parent.transform_stage_point(stageX, stageY);
        const [parentWidth] = parent.get_transformed_size();
        const zoom = parentWidth > 0 ? parentWidth / parent.width : 1;
        if (!ok) return;
        // the layout animates from here
        const box = new Clutter.ActorBox();
        box.set_origin(x, y);
        box.set_size(width / zoom, height / zoom);
        source.allocate(box);
    };
}

/**
 * The windows are arranged again only once the pointer has left them, for the
 * user who closes one after the other. Here it always is on the new one.
 */
function arrangeNow(workspace?: Workspace) {
    const layout = workspace?._container?.layoutManager as any;
    if (!workspace || !layout) return;
    if (workspace._layoutFrozenId) {
        GLib.Source.remove(workspace._layoutFrozenId);
        workspace._layoutFrozenId = 0;
    }
    layout.layout_frozen = false;
}

/** Drop a window onto another one in the overview to show them as tabs */
export default class OverviewDrop {
    private readonly _canMerge: (
        _window: Meta.Window,
        _target: Meta.Window,
    ) => boolean;

    private readonly _originals: Map<string, DropHandler> = new Map();
    private readonly _signals: SignalHandling = new SignalHandling();
    private readonly _monitor: object;
    private _highlight: St.Widget | null = null;

    constructor(
        canMerge: (_window: Meta.Window, _target: Meta.Window) => boolean,
        merge: (
            _window: Meta.Window,
            _target: Meta.Window,
            _onMerged: () => void,
        ) => void,
    ) {
        this._canMerge = canMerge;
        const accepts = (source: Preview, target: Preview) =>
            this._accepts(source, target);
        const hide = () => this._hideHighlight();
        this._override(
            'handleDragOver',
            (original) =>
                function (this: Preview, source, ...args) {
                    return accepts(source, this)
                        ? DND.DragMotionResult.MOVE_DROP
                        : original.call(this, source, ...args);
                },
        );
        this._override(
            'acceptDrop',
            (original) =>
                function (this: Preview, source, ...args) {
                    hide();
                    if (!accepts(source, this))
                        return original.call(this, source, ...args);
                    const target = this.metaWindow!;
                    const workspace = this._workspace;
                    const glide = endDrag(source);
                    // it is a hidden tab now, but the overview looks at which
                    // windows are minimized only when it is opened
                    merge(source.metaWindow!, target, () => {
                        glide();
                        workspace?._doRemoveWindow?.(target);
                        arrangeNow(workspace);
                    });
                    return true;
                },
        );

        this._monitor = {
            dragMotion: (event: {
                source: Preview;
                targetActor: Clutter.Actor | null;
            }) => {
                let target = event.targetActor;
                while (target && !(target instanceof WindowPreview))
                    target = target.get_parent();
                if (target && this._accepts(event.source, target as Preview))
                    this._showHighlight(target);
                else this._hideHighlight();
                return DND.DragMotionResult.CONTINUE;
            },
        };
        DND.addDragMonitor(this._monitor as any);
        ['window-drag-end', 'window-drag-cancelled', 'hidden'].forEach((name) =>
            this._signals.connect(Main.overview as any, name, hide),
        );
    }

    public destroy() {
        const prototype = WindowPreview.prototype as any;
        this._originals.forEach((original, name) => {
            prototype[name] = original;
        });
        this._originals.clear();
        DND.removeDragMonitor(this._monitor as any);
        this._signals.disconnect();
        this._hideHighlight();
    }

    private _override(
        name: string,
        build: (
            _original: DropHandler,
        ) => (this: Preview, _source: Preview, ..._args: unknown[]) => unknown,
    ) {
        const prototype = WindowPreview.prototype as any;
        this._originals.set(name, prototype[name]);
        prototype[name] = build(prototype[name]);
    }

    private _accepts(source: Preview, target: Preview): boolean {
        return (
            !!source?.metaWindow &&
            !!target.metaWindow &&
            this._canMerge(source.metaWindow, target.metaWindow)
        );
    }

    private _showHighlight(target: Clutter.Actor) {
        if (!this._highlight) {
            this._highlight = new St.Widget({
                styleClass: 'shell-tab-drop-highlight',
                reactive: false,
            });
            // otherwise the window would be dropped onto the highlight
            Shell.util_set_hidden_from_pick(this._highlight, true);
        }
        // the dragged window stays above it
        if (!this._highlight.get_parent())
            Main.uiGroup.insert_child_above(
                this._highlight,
                Main.layoutManager.overviewGroup,
            );
        const [x, y] = target.get_transformed_position();
        const [width, height] = target.get_transformed_size();
        this._highlight.set_position(x, y);
        this._highlight.set_size(width, height);
    }

    private _hideHighlight() {
        this._highlight?.destroy();
        this._highlight = null;
    }
}
