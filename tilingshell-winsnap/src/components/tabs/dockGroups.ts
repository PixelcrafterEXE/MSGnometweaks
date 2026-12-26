import { Clutter, Meta, Shell, St } from '../../gi/ext';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
// @ts-expect-error "there are no typings for this module"
import * as Dash from 'resource:///org/gnome/shell/ui/dash.js';
import { _ } from '../../translations';
import SignalHandling from '../../utils/signalHandling';
import { logger } from '../../utils/logger';
import ExtendedWindow from '../tilingsystem/extendedWindow';
import DockPreview from './dockPreview';
import { buildSlicedIcon, getApps, getGroupName, isMixed } from './groupIcon';
import TabGroup from './tabGroup';

const debug = logger('DockGroups');
const DASH_TO_DOCK = 'dash-to-dock@micxgx.gmail.com';

const DOUBLE_CLICK_MS = 1000;

interface Click {
    button: number;
    modifiers: number;
    clickCount?: number;
}

type GetWindows = (..._args: unknown[]) => Meta.Window[];

/** The items added to one dock */
class Dock {
    private readonly _dash: any;
    private readonly _signals: SignalHandling = new SignalHandling();
    // the display outlives the dock
    private readonly _focusSignal: SignalHandling = new SignalHandling();
    private readonly _items: Map<TabGroup, { item: any; key: string }> =
        new Map();

    private readonly _preview: DockPreview;
    private _menu: PopupMenu.PopupMenu | null = null;
    private _menuManager: PopupMenu.PopupMenuManager;

    constructor(dash: any, onChanged: () => void) {
        this._dash = dash;
        this._preview = new DockPreview(dash);
        this._menuManager = new PopupMenu.PopupMenuManager(dash);
        // the dock creates its items again when applications start and exit
        this._signals.connect(dash._box, 'child-added', (_box: any, item: any) => {
            if (!this._isOwn(item)) onChanged();
        });
        this._signals.connect(dash, 'icon-size-changed', onChanged);
        this._focusSignal.connect(
            global.display,
            'notify::focus-window',
            () => this._updateFocus(),
        );
    }

    public get dash(): any {
        return this._dash;
    }

    /** The items of the applications, not the ones of the groups */
    public get appItems(): any[] {
        return this._dash._box
            .get_children()
            .filter((item: any) => item.child?._delegate?.app);
    }

    public update(groups: TabGroup[], favorites: string[]) {
        this._items.forEach(({ item }, group) => {
            if (groups.includes(group)) return;
            item.destroy();
            this._items.delete(group);
        });
        groups.forEach((group) => this._updateGroup(group));
        this._preview.sync(groups);

        this.appItems.forEach((item) => {
            const icon = item.child._delegate;
            icon._updateWindows?.();
            // everything it had is shown by the items of the groups
            const { app } = icon;
            item.visible =
                favorites.includes(app.get_id()) ||
                (icon.getInterestingWindows?.().length ?? 1) > 0 ||
                !app
                    .get_windows()
                    .some((window: ExtendedWindow) => window.tabGroup);
        });
    }

    public destroy(alive: boolean) {
        this._focusSignal.disconnect();
        this._preview.destroy();
        if (alive) {
            this._signals.disconnect();
            this._items.forEach(({ item }) => item.destroy());
            this.appItems.forEach((item) => {
                item.visible = true;
                item.child._delegate._updateWindows?.();
            });
        }
        this._items.clear();
        this._menu?.destroy();
        this._menu = null;
    }

    private _isOwn(item: any): boolean {
        return [...this._items.values()].some((own) => own.item === item);
    }

    private _updateGroup(group: TabGroup) {
        const apps = getApps(group);
        const iconSize: number = this._dash.iconSize;
        const key = `${iconSize} ${apps.map((app) => app.get_id()).join(' ')}`;
        const old = this._items.get(group);
        if (old?.key === key) return;

        const isNew = !old;
        const index = old
            ? this._dash._box.get_children().indexOf(old.item)
            : -1;
        old?.item.destroy();

        const scale = St.ThemeContext.get_for_stage(
            global.stage as Clutter.Stage,
        ).scale_factor;
        const button = new St.Button({
            styleClass: 'overview-tile shell-tab-dock-item',
            canFocus: true,
            trackHover: true,
            buttonMask: 5 as St.ButtonMask, // the left and the right button
        });
        // the same structure as the icon of an application, to get its style
        const content = new St.Widget({
            layoutManager: new Clutter.BinLayout(),
            xExpand: true,
            yExpand: true,
        });
        content.add_child(
            new St.Bin({
                styleClass: 'overview-icon',
                xExpand: true,
                yExpand: true,
                child: new St.Icon({
                    gicon: buildSlicedIcon(apps, iconSize * scale * 2) as any,
                    iconSize,
                    fallbackIconName: 'view-grid-symbolic',
                    xAlign: Clutter.ActorAlign.CENTER,
                    yAlign: Clutter.ActorAlign.CENTER,
                }),
            }),
        );
        const dot = new St.Widget({
            styleClass: 'app-grid-running-dot',
            xAlign: Clutter.ActorAlign.CENTER,
            yAlign: Clutter.ActorAlign.END,
            xExpand: true,
            yExpand: true,
        });
        content.add_child(dot);
        button.set_child(content);

        const item = new Dash.DashItemContainer() as any;
        item.setChild(button);
        item.setLabelText(getGroupName(group));
        button.connect('notify::hover', () => {
            if (button.hover && !this._preview.isOpen) item.showLabel();
            else item.hideLabel();
            this._preview.onHover(button, group, () => item.hideLabel());
        });
        button.connect('clicked', (_button: St.Button, which: number) => {
            item.hideLabel();
            this._preview.close();
            if (which === Clutter.BUTTON_SECONDARY)
                this._openMenu(button, group);
            else if (group.active.has_focus() && !Main.overview.visible)
                group.minimize();
            else Main.activateWindow(group.active);
        });

        this._items.set(group, { item, key });
        this._updateFocus();
        if (index >= 0) this._dash._box.insert_child_at_index(item, index);
        else this._dash._box.add_child(item);
        item.show(isNew);
        item.connect('destroy', () => {
            if (this._items.get(group)?.item === item)
                this._items.delete(group);
        });
    }

    /** Highlight the focused group, as the dock does for the applications */
    private _updateFocus() {
        const focused = global.display.focus_window as ExtendedWindow | null;
        this._items.forEach(({ item }, group) => {
            if (focused?.tabGroup === group)
                item.child.add_style_class_name('focused');
            else item.child.remove_style_class_name('focused');
        });
    }

    private _openMenu(source: St.Widget, group: TabGroup) {
        this._menu?.destroy();
        const menu = new PopupMenu.PopupMenu(
            source as any,
            0.5,
            this._dash._position ?? St.Side.BOTTOM,
        );
        group.windows.forEach((window) => {
            const item = menu.addAction(window.get_title() ?? '', () => {
                group.switchTo(window);
                Main.activateWindow(window);
            }) as any;
            if (window === group.active)
                item.setOrnament(PopupMenu.Ornament.DOT);
        });
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction(_('Close all the tabs'), () => group.closeAll());
        Main.uiGroup.add_child(menu.actor);
        menu.actor.hide();
        this._menuManager.addMenu(menu);
        this._menu = menu;
        menu.open(true as any);
    }
}

/**
 * Shows a group of windows as a single one in Dash to Dock. The tabs of one
 * application count as one window; a group of different applications has its own
 * item, instead of being shown by each of them.
 */
export default class DockGroups {
    private readonly _getGroups: () => Iterable<TabGroup>;
    private readonly _defer: (_callback: () => void, _delay?: number) => void;
    private readonly _openAsTab: (_app: Shell.App) => boolean;
    private readonly _signals: SignalHandling = new SignalHandling();
    private _docks: Dock[] = [];
    private _dockModule: { dockManager: any } | null = null;
    private _patched: {
        prototype: any;
        original: GetWindows;
        cycle: (..._args: unknown[]) => unknown;
        closeAll: (..._args: unknown[]) => unknown;
        popupMenu: (..._args: unknown[]) => unknown;
        activate: ((_click: Click) => unknown) | undefined;
    } | null = null;

    private _queued: boolean = false;
    private _destroyed: boolean = false;

    constructor(
        getGroups: () => Iterable<TabGroup>,
        defer: (_callback: () => void, _delay?: number) => void,
        openAsTab: (_app: Shell.App) => boolean,
    ) {
        this._getGroups = getGroups;
        this._defer = defer;
        this._openAsTab = openAsTab;
        this._signals.connect(
            Main.extensionManager as any,
            'extension-state-changed',
            (_manager: unknown, extension: { uuid: string }) => {
                if (extension.uuid === DASH_TO_DOCK) this._load();
            },
        );
        this._signals.connect(global.settings, 'changed::favorite-apps', () =>
            this.queueUpdate(),
        );
        // some windows are assigned to their application later
        this._signals.connect(
            Shell.WindowTracker.get_default(),
            'tracked-windows-changed',
            () => this.queueUpdate(),
        );
        this._load();
    }

    public destroy() {
        this._destroyed = true;
        this._signals.disconnect();
        const alive = this._getDashes();
        if (this._patched) {
            const { prototype, original, cycle, closeAll, popupMenu, activate } =
                this._patched;
            prototype.getInterestingWindows = original;
            if (cycle) prototype._cycleThroughWindows = cycle;
            if (closeAll) prototype.closeAllWindows = closeAll;
            if (popupMenu) prototype.popupMenu = popupMenu;
            if (activate) prototype._activate = activate;
        }
        this._patched = null;
        this._docks.forEach((dock) => dock.destroy(alive.includes(dock.dash)));
        this._docks = [];
    }

    public queueUpdate() {
        if (this._queued || this._destroyed || !this._dockModule) return;
        this._queued = true;
        this._defer(() => {
            this._queued = false;
            if (this._destroyed) return;
            try {
                this._update();
            } catch (e) {
                console.error(`tilingshell: unable to update the dock: ${e}`);
            }
        }, 50);
    }

    private _load() {
        const extension = (Main.extensionManager as any).lookup(DASH_TO_DOCK);
        if (!extension?.stateObj) return;

        // the same module that the shell has loaded already
        import(extension.dir.get_child('extension.js').get_uri())
            .then((module) => {
                this._dockModule = module;
                this.queueUpdate();
            })
            .catch((e) => debug(`unable to load Dash to Dock: ${e}`));
    }

    private _getDashes(): any[] {
        const docks = this._dockModule?.dockManager?._allDocks ?? [];
        return docks.map((dock: any) => dock.dash).filter((dash: any) => dash);
    }

    private _update() {
        const dashes = this._getDashes();
        this._docks = this._docks.filter((dock) => {
            if (dashes.includes(dock.dash)) return true;
            dock.destroy(false);
            return false;
        });
        dashes
            .filter((dash) => !this._docks.some((dock) => dock.dash === dash))
            .forEach((dash) =>
                this._docks.push(new Dock(dash, () => this.queueUpdate())),
            );
        if (!this._patched) this._patch();

        const groups = [...this._getGroups()].filter(isMixed);
        const favorites = global.settings.get_strv('favorite-apps');
        this._docks.forEach((dock) => dock.update(groups, favorites));
    }

    /** To quit an application means to close the hidden tabs too */
    private _patchMenu(
        prototype: any,
        closeAll: (..._args: unknown[]) => unknown,
        popupMenu: (..._args: unknown[]) => unknown,
    ) {
        if (!closeAll || !popupMenu) return;
        prototype.closeAllWindows = function (...args: unknown[]) {
            const groups = (this.getInterestingWindows() as ExtendedWindow[])
                .map((window) => window.tabGroup)
                .filter((group) => group !== undefined);
            const hidden = groups.flatMap((group) =>
                group.windows.filter((window) => window !== group.active),
            );
            closeAll.call(this, ...args);
            hidden.forEach((window) =>
                window.delete(global.get_current_time()),
            );
        };
        prototype.popupMenu = function (...args: unknown[]) {
            const result = popupMenu.call(this, ...args);
            const windows = this.getInterestingWindows() as ExtendedWindow[];
            const count = windows.reduce(
                (sum, window) => sum + (window.tabGroup?.windows.length ?? 1),
                0,
            );
            if (count > windows.length) {
                this._menu?._quitMenuItem?.label.set_text(
                    `${_('Close all the tabs')} (${count})`,
                );
            }
            return result;
        };
    }

    /**
     * Shift + click, or a middle click, opens an application as a tab of the
     * current window. If its icon is shown as running, that keeps the action of
     * the dock. The windows in groups of different applications don't count.
     */
    private _patchClick(
        prototype: any,
        activate: ((_click: Click) => unknown) | undefined,
    ) {
        if (!activate) return;
        const openAsTab = this._openAsTab;
        let opened: { app: Shell.App; at: number } | null = null;
        prototype._activate = function (click: Click) {
            const { button, modifiers, clickCount = 1 } = click;
            // the second click of a double click, which comes without modifiers
            if (
                clickCount > 1 &&
                opened !== null &&
                opened.app === this.app &&
                Date.now() - opened.at < DOUBLE_CLICK_MS
            )
                return undefined;
            const { SHIFT_MASK, CONTROL_MASK } = Clutter.ModifierType;
            const held = modifiers & (SHIFT_MASK | CONTROL_MASK);
            const isForTab =
                (button === Clutter.BUTTON_PRIMARY && held === SHIFT_MASK) ||
                (button === Clutter.BUTTON_MIDDLE && held === 0);
            // the trash and the drives are not applications
            if (
                !isForTab ||
                this.updating ||
                this.app.location ||
                this.running
            )
                return activate.call(this, click);
            // it is on its way already
            if (this.app.state === Shell.AppState.STARTING) return undefined;
            if (!openAsTab(this.app)) return activate.call(this, click);
            opened = { app: this.app, at: Date.now() };
            this.animateLaunch?.();
            Main.overview.hide();
            return undefined;
        };
    }

    /** Do not count the windows that are represented by something else */
    private _patch() {
        const icon = this._docks.flatMap((dock) => dock.appItems)[0]?.child
            ._delegate;
        let prototype = icon ? Object.getPrototypeOf(icon) : null;
        while (
            prototype &&
            !Object.prototype.hasOwnProperty.call(
                prototype,
                'getInterestingWindows',
            )
        )
            prototype = Object.getPrototypeOf(prototype);
        if (!prototype) return;

        const original: GetWindows = prototype.getInterestingWindows;
        const cycle = prototype._cycleThroughWindows;
        const closeAll = prototype.closeAllWindows;
        const popupMenu = prototype.popupMenu;
        const activate = prototype._activate;
        this._patched = {
            prototype,
            original,
            cycle,
            closeAll,
            popupMenu,
            activate,
        };
        this._patchMenu(prototype, closeAll, popupMenu);
        this._patchClick(prototype, activate);
        prototype.getInterestingWindows = function (...args: unknown[]) {
            return original.call(this, ...args).filter((window) => {
                const group = (window as ExtendedWindow).tabGroup;
                return !group || (group.active === window && !isMixed(group));
            });
        };
        // a click on the application that is focused: there is nothing to cycle
        // through if its windows are the tabs of a single one
        if (!cycle) return;
        prototype._cycleThroughWindows = function (...args: unknown[]) {
            const windows: ExtendedWindow[] = this.getInterestingWindows();
            const group = windows.length === 1 ? windows[0].tabGroup : null;
            if (group?.active.has_focus()) group.minimize();
            else cycle.call(this, ...args);
        };
    }
}
