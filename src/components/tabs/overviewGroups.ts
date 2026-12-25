import { Clutter, Meta, St } from '../../gi/ext';
import * as WindowPreviewModule from 'resource:///org/gnome/shell/ui/windowPreview.js';
import * as WorkspaceModule from 'resource:///org/gnome/shell/ui/workspace.js';
import ExtendedWindow from '../tilingsystem/extendedWindow';
import { buildSlicedIcon, getApps, isMixed } from './groupIcon';
import { getAppOf } from './nativeTabs';
import TabGroup from './tabGroup';

const ICON_SIZE = 64; // the same as the shell

const getGroup = (window: Meta.Window): TabGroup | undefined =>
    (window as ExtendedWindow).tabGroup;

/** A hidden tab. The shell shows the minimized windows in the overview too */
const isHiddenTab = (window: Meta.Window) => {
    const group = getGroup(window);
    return !!group && group.active !== window;
};

/** Shows a group as one window in the overview: with its tab bar and its icon */
export default class OverviewGroups {
    // those that exist, i.e. while the overview is open
    private readonly _workspaces: Set<any> = new Set();
    private readonly _bars: Map<any, { group: TabGroup; bar: Clutter.Clone }> =
        new Map();

    private readonly _restore: (() => void)[] = [];

    constructor() {
        const workspaces = this._workspaces;
        this._override(
            (WorkspaceModule as any).Workspace?.prototype,
            '_isOverviewWindow',
            (original) =>
                function (this: any, window: Meta.Window) {
                    if (!workspaces.has(this)) {
                        workspaces.add(this);
                        this.connect('destroy', () => workspaces.delete(this));
                    }
                    return original.call(this, window) && !isHiddenTab(window);
                },
        );
        const decorate = (preview: any) => this._decorate(preview);
        this._override(
            (WindowPreviewModule as any).WindowPreview?.prototype,
            '_init',
            (original) =>
                function (this: any, ...args: unknown[]) {
                    original.call(this, ...args);
                    try {
                        decorate(this);
                    } catch (e) {
                        console.error(`tilingshell: overview: ${e}`);
                    }
                },
        );
    }

    /** The groups changed: they may do that while the overview is open */
    public sync() {
        this._workspaces.forEach((workspace) => {
            const previews: any[] = [...workspace._windows];
            previews
                .filter(({ metaWindow }) => isHiddenTab(metaWindow))
                .forEach(({ metaWindow }) =>
                    workspace._doRemoveWindow(metaWindow),
                );
            // another tab took the place of the active one
            global
                .get_window_actors()
                .map((actor) => (actor as Meta.WindowActor).metaWindow)
                .filter((window) => window !== null)
                .filter(
                    (window) =>
                        getGroup(window)?.active === window &&
                        workspace._isMyWindow(window) &&
                        !workspace.containsMetaWindow(window),
                )
                .forEach((window) => workspace._doAddWindow(window));
            workspace._windows.forEach((preview: any) =>
                this._decorate(preview),
            );
        });
    }

    public destroy() {
        this._restore.reverse().forEach((restore) => restore());
        this._bars.forEach(({ bar }) => bar.destroy());
        this._bars.clear();
        this._workspaces.clear();
    }

    private _override(
        prototype: any,
        name: string,
        build: (
            _original: (..._args: unknown[]) => unknown,
        ) => (..._args: any[]) => unknown,
    ) {
        const original = prototype?.[name];
        if (!original) return;

        prototype[name] = build(original);
        this._restore.push(() => {
            prototype[name] = original;
        });
    }

    private _decorate(preview: any) {
        const window: Meta.Window = preview.metaWindow;
        const group = getGroup(window);
        const old = this._bars.get(preview);

        const scale = St.ThemeContext.get_for_stage(
            global.stage as Clutter.Stage,
        ).scale_factor;
        const gicon =
            group && isMixed(group)
                ? buildSlicedIcon(getApps(group), ICON_SIZE * scale)
                : getAppOf(window)?.get_icon();
        if (gicon && (group || old)) preview._icon?.set_gicon?.(gicon);

        if (old?.group === group) return;
        old?.bar.destroy();
        const container = preview.window_container;
        if (!group || !container) return;

        const bar = new Clutter.Clone({ source: group.bar, reactive: false });
        bar.add_constraint(
            new Clutter.BindConstraint({
                source: container,
                coordinate: Clutter.BindCoordinate.POSITION,
            }),
        );
        // it is as wide as the window, whatever the size of the preview is
        const resize = () => {
            // the group may have been merged into another one just now
            if (group.isDissolved) return;
            const { width } = group.bar;
            // "width" may still be the old one when it is being allocated
            const box = container.get_allocation_box();
            const [boxWidth, boxHeight] = [box.get_width(), box.get_height()];
            if (width <= 0 || !(boxWidth > 0)) return;
            // the container grows from its center when it is hovered
            const factor = (boxWidth * container.scaleX) / width;
            // the preview may give it less space than it asks for
            const given = bar.get_allocation_box().get_width();
            bar.set_scale(
                given > 0 ? (boxWidth * container.scaleX) / given : factor,
                factor,
            );
            bar.translationX = (boxWidth * (1 - container.scaleX)) / 2;
            bar.translationY =
                (boxHeight * (1 - container.scaleY)) / 2 -
                group.bar.barHeight * factor;
        };
        const ids = ['notify::allocation', 'notify::scale-x'].map((signal) =>
            container.connect(signal, resize),
        );
        this._bars.set(preview, { group, bar });
        let alive = true;
        const destroyId = preview.connect('destroy', () => {
            alive = false;
            this._bars.delete(preview);
        });
        bar.connect('destroy', () => {
            if (this._bars.get(preview)?.bar === bar)
                this._bars.delete(preview);
            if (!alive) return;
            ids.forEach((id) => container.disconnect(id));
            preview.disconnect(destroyId);
        });
        bar.connect('notify::allocation', resize);
        preview.insert_child_above(bar, container);
        resize();
    }
}
