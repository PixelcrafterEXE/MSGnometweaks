import { canBeTab, getRootWindow } from './tabUtils';
import ClosedTabs, { REOPEN_SHORTCUT } from './closedTabs';
import { getTouchingCorners } from './sharpCorners';
import { Clutter, GLib, Meta, Mtk, Shell, St } from '../../gi/ext';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import Settings from '../../settings/settings';
import { ActivationKey } from '../../settings/settings';
import SignalHandling from '../../utils/signalHandling';
import { logger } from '../../utils/logger';
import { getEnforcedRect } from '../../utils/enforceRect';
import { KeyBindingsDirection } from '../../keybindings';
import { isPointInsideRect } from '../../utils/ui';
import ExtendedWindow from '../tilingsystem/extendedWindow';
import TilingShellWindowManager from '../windowManager/tilingShellWindowManager';
import TabGroup, { DropPlace, TabGroupOwner } from './tabGroup';
import TabSection from './tabSection';
import WindowFlight from './windowFlight';
import { getAppOf, getNativeTabShortcut, hasNoTitleBar, needsCloseShortcut, openNewWindow, isAuxiliary, isAutostarted, isEmptyChromiumTab } from './nativeTabs';
import AppConfigurator from './appConfigurator';
import { removeTitleBar, restoreTitleBars } from './appTitleBars';
import AppButtons from './appButtons';
import PinchGesture from './pinchGesture';
import FileDrag from './fileDrag';
import OverviewDrop from './overviewDrop';
import OverviewGroups from './overviewGroups';
import DockGroups from './dockGroups';
import Favicons from './favicons';
import SwitcherIcons from './switcherIcons';
import TabOverview, { TopRightCorner } from './tabOverview';

const debug = logger('TabManager');

const OPENED_TOGETHER_MS = 2000;
const RESIZE_NEW_TAB_MS = 300;
// the windows are compared this long after one of them has moved
const CORNERS_DELAY_MS = 40;
// files that are opened at once may take some time to appear one by one
const OPENED_IN_A_ROW_MS = 8000;
const CHECK_TAB_MS = 1500;
// between the centers of two windows
const MIN_NEIGHBOUR_DISTANCE = 64;
const WAIT_FOR_TITLE_MS = 5000;
// a shortcut of the system may have opened a window, e.g. of the terminal
const SHORTCUT_MS = 5000;
// terminals have a size that is a multiple of the one of a character
const MAX_SIZE_DIFFERENCE = 0.1;
const NEW_TAB_TIMEOUT_MS = 10000;
// big applications take long to start, and show a splash screen before
const START_TIMEOUT_MS = 60000;
// the windows that an application opens when it starts appear within this time
const STARTED_MS = 5000;
// dialogs that the system shows for an application
const PORTAL = /^(org\.freedesktop\.impl\.portal|xdg-desktop-portal)/i;
// an application that is dropped onto a tab bar may have to be started first
const DROPPED_APP_TIMEOUT_MS = 30000;
// a running application that has not opened another window by then has only one
const ONLY_WINDOW_TIMEOUT_MS = 5000;
// it showed its window instead of a new one, unless that one is just slower
const ONLY_WINDOW_SHOWN_MS = 1000;
// it may ask for the focus again when it is ready
const BACKGROUND_MS = 2000;
// the shell isn't told about modifiers pressed inside a window: look at them
const NUMBERS_POLL_MS = 100;
// without any input for that long, nothing is polled until there is some again
const NUMBERS_IDLE_MS = 1000;
// shortcuts like CTRL+C must not show the numbers
const NUMBERS_DELAY_MS = 350;
const DROP_POLL_MS = 50;
const DROP_DWELL_MS = 350;
// the pointer has to rest on a window for longer than on its title bar, to be
// able to just move a window over another one
const DROP_REST_MS = 500;
const DROP_REST_DISTANCE = 12;
const SCREEN_EDGE = 24;
const TITLE_BAR_HEIGHT = 40;
const MIN_AUTO_TAB_SIZE = 400;
const PICTURE_IN_PICTURE = /picture.in.picture|bild.im.bild/i;

const TAB_KEYBINDINGS = [
    Settings.SETTING_TAB_NEW,
    Settings.SETTING_TAB_NEXT,
    Settings.SETTING_TAB_PREV,
    Settings.SETTING_TAB_MERGE,
    Settings.SETTING_TAB_DETACH,
];

const TILING_KEY_MASKS: { [key: number]: number } = {
    [ActivationKey.CTRL]: Clutter.ModifierType.CONTROL_MASK,
    [ActivationKey.ALT]: Clutter.ModifierType.MOD1_MASK,
    [ActivationKey.SUPER]: Clutter.ModifierType.MOD4_MASK,
};

/** An application that was dropped onto a tab bar */
interface DroppedApp {
    app: Shell.App;
    group: TabGroup;
    // the tab that will be after the new one, if any
    before: Meta.Window | null;
    position: number;
    loading: St.Widget;
    // its window, if it is the only one: it may not be able to open another
    existing: Meta.Window | null;
    // the window that had the focus
    focused: Meta.Window | null;
    // switch to it, instead of leaving it in the background
    show: boolean;
}

type SavedGroup = {
    windows: Meta.Window[];
    active: Meta.Window;
    sections: TabSection[];
};
// The extension is disabled while the screen is locked: remember the groups to
// bring them back when the screen is unlocked. It is stored in the shell, since
// another version of the extension may be the one that is enabled then
const store = global as unknown as { tilingshellSavedGroups?: SavedGroup[] };


/** Where the window is or is about to be, with its tab bar */
function getOuterRect(window: Meta.Window): Mtk.Rectangle {
    const rect = getEnforcedRect(window) ?? window.get_frame_rect().copy();
    const height = (window as ExtendedWindow).tabGroup?.bar.barHeight ?? 0;
    rect.y -= height;
    rect.height += height;
    return rect;
}

/** True if most of the smaller one is in the other one */
function isMostlyIn(a: Mtk.Rectangle, b: Mtk.Rectangle): boolean {
    const [overlaps, common] = a.intersect(b);
    return (
        overlaps &&
        common.width * common.height >=
            0.5 * Math.min(a.width * a.height, b.width * b.height)
    );
}


/** Tabs provided by the shell, for the windows of any application */
export class TabManager implements TabGroupOwner {
    private static _instance: TabManager | null = null;

    private readonly _signals: SignalHandling;
    private readonly _settingsSignals: SignalHandling;
    private readonly _groups: Set<TabGroup>;
    private readonly _deferred: Set<number>;
    private readonly _firstFrames: Map<Meta.WindowActor, number>;
    // window that had the focus when a new window was created
    private _origins: WeakMap<Meta.Window, Meta.Window>;
    // the same, for the windows that a splash screen makes room for
    private readonly _openers: WeakMap<Meta.Window, Meta.Window> = new WeakMap();
    private _shortcutAt: number = 0;
    private _closedTabs: ClosedTabs | null = null;
    private _isCheckingCorners: boolean = false;
    // the order in which the windows were created
    private readonly _createdAs: WeakMap<Meta.Window, number> = new WeakMap();
    private _createdCount: number = 0;
    // new windows about to become a tab
    private _adopting: WeakSet<Meta.Window>;

    private _enabled: boolean;
    // when the windows were drawn for the first time
    private readonly _openedAt: WeakMap<Meta.Window, number> = new WeakMap();
    private _originalGetTabList: Meta.Display['get_tab_list'] | null = null;
    // applications the user launched from the shell: they want a window, not a tab
    private readonly _launched: Map<Shell.App, { at: number; count: number }> =
        new Map();

    // when the user started an application that was not running, from the shell
    private readonly _startedAt: WeakMap<Shell.App, number> = new WeakMap();
    private _restoreLaunchers: (() => void) | null = null;
    private _pending: { origin: Meta.Window; app: Shell.App; at: number } | null;
    private _droppedApps: DroppedApp[] = [];
    // new tabs that must not take the focus
    private readonly _inBackground: Set<Meta.Window> = new Set();
    // accelerator action => callback
    private _grabbed: Map<number, () => void>;
    private _grabbedKey: string;
    // the tabs of this group are numbered while CTRL is held
    private _numbersPollId: number = 0;
    private _numbersWatchId: number = 0;
    private _numbersGroup: TabGroup | null = null;

    private _overviewDrop: OverviewDrop | null = null;
    private _overviewGroups: OverviewGroups | null = null;
    private _dockGroups: DockGroups | null = null;
    private _pinchGesture: PinchGesture | null = null;
    private _fileDrag: FileDrag | null = null;
    private _tabOverview: TabOverview | null = null;
    private _corner: TopRightCorner | null = null;
    private _dropPollId: number;
    /** Tell if a tile is offered for the window that is being dragged */
    public static readonly tileOffers: Set<() => boolean> = new Set();

    private _dropAnchor: { x: number; y: number } = { x: 0, y: 0 };
    private _dropTarget: Meta.Window | null;
    private _dropSince: number;
    private _dropHighlight: St.Widget | null;

    static get(): TabManager | null {
        return this._instance;
    }

    /** True if the grabbed window becomes a tab as soon as it is released */
    static get isDropArmed(): boolean {
        return this._instance?._dropHighlight?.visible ?? false;
    }

    constructor() {
        this._signals = new SignalHandling();
        this._settingsSignals = new SignalHandling();
        this._groups = new Set();
        this._deferred = new Set();
        this._firstFrames = new Map();
        this._origins = new WeakMap();
        this._adopting = new WeakSet();
        this._enabled = false;
        this._pending = null;
        this._grabbed = new Map();
        this._grabbedKey = '';
        this._dropPollId = 0;
        this._dropTarget = null;
        this._dropSince = 0;
        this._dropHighlight = null;
    }

    public enable() {
        TabManager._instance = this;
        if (Settings.ENABLE_SHELL_TABS) this._turnOn();
        this._configureApps();
        [
            Settings.KEY_DISABLE_NATIVE_TABS,
            Settings.KEY_CONFIGURE_APPS,
        ].forEach((key) =>
            this._settingsSignals.connect(Settings, key, () =>
                this._configureApps(),
            ),
        );
        this._settingsSignals.connect(Settings, Settings.KEY_TAB_FAVICONS, () =>
            this._groups.forEach((group) =>
                group.windows.forEach((window) => group.bar.updateTab(window)),
            ),
        );
        // the bar has a different height: build the groups again
        [
            Settings.KEY_TAB_BAR_TITLE_ROW,
            Settings.KEY_HIDE_APP_BUTTONS,
        ].forEach((key) =>
            this._settingsSignals.connect(Settings, key, () => {
                if (!this._enabled) return;
                this._turnOff();
                this._turnOn();
            }),
        );
        this._settingsSignals.connect(
            Settings,
            Settings.KEY_ENABLE_SHELL_TABS,
            () => {
                if (Settings.ENABLE_SHELL_TABS) this._turnOn();
                else this._turnOff();
                this._configureApps();
            },
        );
    }

    public destroy() {
        this._settingsSignals.disconnect();
        AppConfigurator.unwatch();
        this._turnOff();
        TabManager._instance = null;
    }

    /**
     * The applications are left configured when the extension is disabled, since
     * that happens every time the screen is locked.
     */
    private _configureApps() {
        if (
            Settings.ENABLE_SHELL_TABS &&
            Settings.DISABLE_NATIVE_TABS &&
            Settings.CONFIGURE_APPS
        )
        {
            AppConfigurator.apply();
            AppConfigurator.watch();
        }
        else {
            AppConfigurator.unwatch();
            AppConfigurator.revert();
        }
    }

    private _turnOn() {
        if (this._enabled) return;
        this._enabled = true;
        if (Settings.HIDE_APP_BUTTONS) AppButtons.hide();
        this._removeTitleBars();

        const display = global.display;
        this._signals.connect(display, 'notify::focus-window', () => {
            this._onFocusChanged();
            this._onWindowShown(getRootWindow(display.focus_window));
        });
        // or it only asks for the focus
        ['window-demands-attention', 'window-marked-urgent'].forEach((name) =>
            this._signals.connect(
                display,
                name,
                (_display: Meta.Display, window: Meta.Window) =>
                    this._onWindowShown(getRootWindow(window)),
            ),
        );
        this._signals.connect(display, 'restacked', () =>
            this._groups.forEach((group) => group.syncBar()),
        );
        this._signals.connect(
            display,
            'window-created',
            (_display: Meta.Display, window: Meta.Window) => {
                if (Settings.HIDE_APP_BUTTONS) removeTitleBar(window);
                this._onWindowCreated(window);
            },
        );
        this._signals.connect(
            display,
            'grab-op-begin',
            (_display: Meta.Display, window: Meta.Window, op: Meta.GrabOp) =>
                this._onGrabBegin(window, op),
        );
        this._signals.connect(
            display,
            'grab-op-end',
            (_display: Meta.Display, window: Meta.Window) =>
                this._onGrabEnd(window),
        );
        this._signals.connect(display, 'workareas-changed', () =>
            this.defer(() =>
                this._groups.forEach((group) => group.onWorkAreaChanged()),
            ),
        );
        this._signals.connect(
            display,
            'accelerator-activated',
            (_display: Meta.Display, action: number) => {
                const callback = this._grabbed.get(action);
                if (callback) callback();
                else this._shortcutAt = Date.now();
            },
        );
        this._signals.connect(
            global.workspaceManager,
            'active-workspace-changed',
            () => this._groups.forEach((group) => group.syncBar()),
        );
        this._signals.connect(
            TilingShellWindowManager.get(),
            'maximized',
            (_: unknown, window: Meta.Window) => {
                const group = (window as ExtendedWindow).tabGroup;
                if (group?.active !== window) return;
                this.defer(() => {
                    if (this._groups.has(group)) group.onMaximized();
                });
            },
        );
        [Settings.KEY_DISABLE_NATIVE_TABS, Settings.KEY_NATIVE_TAB_APPS].forEach(
            (key) =>
                this._signals.connect(Settings, key, () =>
                    this._updateGrabs(),
                ),
        );

        this._closedTabs = new ClosedTabs({
            defer: (callback, delay) => this.defer(callback, delay),
            isAlive: (group) => this._groups.has(group),
            expect: (app, origin) => {
                if (origin) this._pending = { origin, app, at: Date.now() };
            },
            onChanged: () => this._updateGrabs(),
        });
        // before the groups do the same
        global.get_window_actors().forEach(({ metaWindow }) => {
            if (metaWindow) this._watchClosing(metaWindow);
        });

        this._addKeybindings();
        this._restoreGroups();
        global
            .get_window_actors()
            .forEach(({ metaWindow }) => {
                if (metaWindow) this.ensureBar(metaWindow);
            });
        this._hideTabsInSwitchers();
        SwitcherIcons.enable();
        this._watchLaunchers();
        this._tabOverview = new TabOverview(
            () =>
                (
                    getRootWindow(
                        global.display.focus_window,
                    ) as ExtendedWindow | null
                )?.tabGroup ?? null,
            (group) => this._groups.has(group),
            (window) => this._getCandidates(window),
            (windows, target) => this._sendTabs(windows, target),
        );
        this._updateCorner();
        this._signals.connect(
            Settings,
            Settings.KEY_TAB_OVERVIEW_HOT_CORNER,
            () => this._updateCorner(),
        );
        this._dockGroups = new DockGroups(
            () => this._groups,
            (callback, delay) => this.defer(callback, delay),
            (app) => this._openInCurrentWindow(app),
        );
        this._pinchGesture = new PinchGesture();
        this._fileDrag = new FileDrag();
        this._overviewGroups = new OverviewGroups();
        this._overviewDrop = new OverviewDrop(
            (window, target) =>
                window !== target && canBeTab(window) && canBeTab(target),
            // the preview can't be destroyed before the drag is completed
            (window, target, onMerged) =>
                this.defer(() => {
                    if (
                        !window.get_compositor_private() ||
                        !target.get_compositor_private()
                    )
                        return;
                    this._merge(window, target);
                    onMerged();
                }),
        );
        this._updateGrabs();
    }

    private _removeTitleBars() {
        if (!Settings.HIDE_APP_BUTTONS) return;
        global.get_window_actors().forEach(({ metaWindow }) => {
            if (metaWindow) removeTitleBar(metaWindow);
        });
    }

    private _turnOff() {
        if (!this._enabled) return;
        this._enabled = false;
        restoreTitleBars();
        Favicons.stop();
        this._pinchGesture?.destroy();
        this._pinchGesture = null;
        this._fileDrag?.destroy();
        this._fileDrag = null;

        this._signals.disconnect();
        this._closedTabs?.destroy();
        this._closedTabs = null;
        TAB_KEYBINDINGS.forEach((name) => Main.wm.removeKeybinding(name));
        this._setGrabs([]);
        this._setNumbersGroup(null);
        if (this._originalGetTabList)
            Meta.Display.prototype.get_tab_list = this._originalGetTabList;
        this._originalGetTabList = null;
        SwitcherIcons.disable();
        this._restoreLaunchers?.();
        this._restoreLaunchers = null;
        this._stopDropDetection();
        this._corner?.destroy();
        this._corner = null;
        this._tabOverview?.close(false);
        this._tabOverview = null;
        this._overviewDrop?.destroy();
        this._overviewDrop = null;
        this._overviewGroups?.destroy();
        this._overviewGroups = null;
        this._firstFrames.forEach((id, actor) => actor.disconnect(id));
        this._firstFrames.clear();
        this._deferred.forEach((id) => GLib.Source.remove(id));
        this._deferred.clear();
        this._isCheckingCorners = false;
        this._adopting = new WeakSet();
        this._pending = null;
        this._droppedApps = [];
        this._inBackground.clear();

        store.tilingshellSavedGroups = [...this._groups].map((group) => ({
            windows: [...group.windows],
            active: group.active,
            sections: group.sections,
        }));
        [...this._groups].forEach((group) => group.dissolve());
        this._groups.clear();
        this._dockGroups?.destroy();
        this._dockGroups = null;
        AppButtons.show();
    }

    private _restoreGroups() {
        const alive = new Set(
            global.get_window_actors().map((actor) => actor.metaWindow),
        );
        const savedGroups = store.tilingshellSavedGroups ?? [];
        store.tilingshellSavedGroups = [];
        savedGroups.forEach(({ windows, active, sections }) => {
            const remaining = windows.filter((window) => alive.has(window));
            if (remaining.length < 2) return;

            const base = alive.has(active) ? active : remaining[0];
            const group = this._createGroup(base);
            remaining.forEach((window, index) => group.add(window, index));
            group.addSections(sections);
        });
    }

    private _addKeybindings() {
        const handlers: [string, (_window: Meta.Window) => void][] = [
            [Settings.SETTING_TAB_NEW, (window) => this.openNewTab(window)],
            [
                Settings.SETTING_TAB_NEXT,
                (window) => (window as ExtendedWindow).tabGroup?.cycle(1),
            ],
            [
                Settings.SETTING_TAB_PREV,
                (window) => (window as ExtendedWindow).tabGroup?.cycle(-1),
            ],
            [
                Settings.SETTING_TAB_MERGE,
                (window) => this._mergeWithWindowBehind(window),
            ],
            [
                Settings.SETTING_TAB_DETACH,
                (window) => (window as ExtendedWindow).tabGroup?.detach(window),
            ],
        ];
        handlers.forEach(([name, handler]) => {
            Main.wm.addKeybinding(
                name,
                Settings.gioSetting,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL,
                () => {
                    const window = getRootWindow(global.display.focus_window);
                    if (window) handler(window);
                },
            );
        });
    }

    // ---- TabGroupOwner

    public defer(callback: () => void, delay: number = 0) {
        const run = () => {
            this._deferred.delete(id);
            callback();
            return GLib.SOURCE_REMOVE;
        };
        const id: number =
            delay > 0
                ? GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, run)
                : GLib.idle_add(GLib.PRIORITY_DEFAULT, run);
        this._deferred.add(id);
    }

    public openNewTab(window: Meta.Window) {
        const app = getAppOf(window);
        if (!app || !canBeTab(window)) return;

        debug(`open a new window of ${app.get_id()} as a tab`);
        this._pending = { origin: window, app, at: Date.now() };
        openNewWindow(app);
        this._forgetLaunch(app);
    }

    /**
     * Open an application as a tab of the window that is used now, next to its
     * active tab, and switch to it.
     * @returns false if there is no window that can take it
     */
    private _openInCurrentWindow(app: Shell.App): boolean {
        const focused = getRootWindow(global.display.focus_window);
        const candidates = this._getCandidates(null);
        const target =
            focused && candidates.includes(focused) ? focused : candidates[0];
        if (!target) return false;

        if (target === focused && getAppOf(target) === app) {
            this.openNewTab(target);
            return true;
        }
        const group =
            (target as ExtendedWindow).tabGroup ?? this._createGroup(target);
        const index = group.windows.indexOf(group.active) + 1;
        this.openApp(group, app, { index, position: 0.5 }, true);
        return true;
    }

    public openApp(
        group: TabGroup,
        app: Shell.App,
        place: DropPlace,
        show: boolean = false,
    ) {
        const before = group.windows[place.index] ?? null;
        const { position } = place;
        const focused = getRootWindow(global.display.focus_window);
        const windows = app.get_windows().filter((window) => canBeTab(window));
        // it has only one window: take that one
        if (windows.length > 0 && !app.can_open_new_window()) {
            this._moveToDrop(
                windows[0],
                group,
                before,
                position,
                focused,
                show,
            );
            return;
        }

        const dropped: DroppedApp = {
            app,
            group,
            before,
            position,
            loading: group.bar.addLoadingTab(app, before),
            existing: windows.length === 1 ? windows[0] : null,
            focused,
            show,
        };
        this._droppedApps.push(dropped);
        this.defer(
            () => this._forgetDropped(dropped, false),
            DROPPED_APP_TIMEOUT_MS,
        );
        // many applications don't tell that they can have only one window
        if (dropped.existing)
            this.defer(
                () => this._takeOnlyWindow(dropped),
                ONLY_WINDOW_TIMEOUT_MS,
            );
        try {
            app.open_new_window(-1);
        } catch (error) {
            this._forgetDropped(dropped, false);
            Main.notifyError(app.get_name(), `${error}`);
        }
        this._forgetLaunch(app);
    }

    /** The application showed its window, maybe instead of opening another */
    private _onWindowShown(window: Meta.Window | null) {
        if (!window) return;
        this._droppedApps
            .filter(
                ({ existing, focused }) =>
                    existing === window && focused !== window,
            )
            .forEach((dropped) =>
                this.defer(
                    () => this._takeOnlyWindow(dropped),
                    ONLY_WINDOW_SHOWN_MS,
                ),
            );
    }

    /** No other window was opened: move the one that the application has */
    private _takeOnlyWindow(dropped: DroppedApp) {
        const { existing, group, before, position, focused, show } = dropped;
        // a new window has taken the place, or is about to
        if (
            !this._droppedApps.includes(dropped) ||
            !existing?.get_compositor_private() ||
            dropped.app.get_windows().filter((window) => canBeTab(window))
                .length !== 1
        )
            return;

        this._forgetDropped(dropped, true);
        if (this._groups.has(group))
            this._moveToDrop(
                existing,
                group,
                before,
                position,
                focused,
                show,
            );
    }

    /** Move a window, which may be a tab already, to where its icon was dropped */
    private _moveToDrop(
        window: Meta.Window,
        group: TabGroup,
        before: Meta.Window | null,
        position: number,
        focused: Meta.Window | null,
        show: boolean,
    ) {
        const from = (window as ExtendedWindow).tabGroup;
        if (from === group) {
            const index = before ? group.windows.indexOf(before) : -1;
            group.applyMove(
                group.planMove(
                    [window],
                    window,
                    index === -1
                        ? { index: group.windows.length, position: 1 }
                        : { index, position },
                ),
            );
            if (show) group.switchTo(window);
            return;
        }
        from?.remove(window);
        this._addInBackground(
            window,
            group,
            before,
            position,
            focused === window ? group.active : focused,
            show,
        );
    }

    private _forgetDropped(dropped: DroppedApp, isReplaced: boolean) {
        const index = this._droppedApps.indexOf(dropped);
        if (index === -1) return;
        this._droppedApps.splice(index, 1);
        // or else it was destroyed with the bar
        if (this._groups.has(dropped.group))
            dropped.group.bar.removeLoadingTab(dropped.loading, isReplaced);
        // a window that got its tab bar only for this one
        const { group } = dropped;
        if (
            !isReplaced &&
            this._groups.has(group) &&
            group.windows.length === 1 &&
            !this.keepsBar(group.windows[0]) &&
            !this._droppedApps.some((other) => other.group === group)
        )
            group.dissolve();
    }

    /**
     * @param focused gets the focus back, if the new tab took it
     * @param show switch to the new tab instead
     */
    private _addInBackground(
        window: Meta.Window,
        group: TabGroup,
        before: Meta.Window | null,
        position: number,
        focused: Meta.Window | null,
        show: boolean = false,
    ) {
        if (!show) {
            this._inBackground.add(window);
            this.defer(() => this._inBackground.delete(window), BACKGROUND_MS);
        }

        const hadFocus = getRootWindow(global.display.focus_window) === window;
        // the bar it had while it was on its own
        (window as ExtendedWindow).tabGroup?.dissolve(false);
        group.add(window);
        const index = before ? group.windows.indexOf(before) : -1;
        group.applyMove(
            group.planMove(
                [window],
                window,
                index === -1
                    ? { index: group.windows.length, position: 1 }
                    : { index, position },
            ),
        );
        if (show) {
            group.switchTo(window);
            return;
        }
        if (hadFocus) this._giveFocusBack(focused);
        // it is ready when it is chosen
        this.defer(() => {
            if (group.windows.includes(window)) group.matchSize(window);
        }, RESIZE_NEW_TAB_MS);
    }

    private _giveFocusBack(window: Meta.Window | null) {
        if (!window?.get_compositor_private()) return;
        const { tabGroup } = window as ExtendedWindow;
        (tabGroup?.active ?? window).activate(global.get_current_time());
    }

    public moveTabs(
        windows: Meta.Window[],
        dragged: Meta.Window,
        to: TabGroup,
        place: DropPlace,
    ) {
        // some may have been closed in the meantime
        const alive = windows.filter((window) => window.get_compositor_private());
        if (!this._groups.has(to) || !alive.includes(dragged)) return;

        if ((dragged as ExtendedWindow).tabGroup === to) {
            to.applyMove(to.planMove(alive, dragged, place));
            return;
        }
        const move = to.planMove(alive, dragged, place);
        alive.forEach((window) => {
            (window as ExtendedWindow).tabGroup?.remove(window);
            to.add(window);
        });
        to.applyMove(move);
        to.switchTo(dragged);
    }

    public keepsBar(window: Meta.Window): boolean {
        if (hasNoTitleBar(window)) return true;
        return (
            Settings.HIDE_APP_BUTTONS &&
            !window.is_above() &&
            !PICTURE_IN_PICTURE.test(window.get_title() ?? '')
        );
    }

    public ensureBar(window: Meta.Window) {
        if (
            this._enabled &&
            !(window as ExtendedWindow).tabGroup &&
            window.get_compositor_private() &&
            canBeTab(window) &&
            this.keepsBar(window)
        )
            this._createGroup(window);
    }

    /** For debugging. Without the titles, which are private */
    public describe(): object[] {
        const describe = (window: Meta.Window) => {
            const { x, y, width, height } = window.get_frame_rect();
            const actor = window.get_compositor_private() as Meta.WindowActor;
            return {
                app: getAppOf(window)?.get_id(),
                class: window.get_wm_class(),
                minimized: window.minimized,
                focused: window.has_focus(),
                opacity: actor?.opacity,
                visible: actor?.visible,
                scale: [actor?.scaleX, actor?.scaleY],
                translation: [actor?.translationX, actor?.translationY],
                rect: [x, y, width, height],
            };
        };
        return [...this._groups].map((group) => ({
            active: group.windows.indexOf(group.active),
            waiting: group.waitingRect !== null,
            bar: [group.bar.visible, group.bar.opacity],
            windows: group.windows.map(describe),
        }));
    }

    public splitTabs(
        windows: Meta.Window[],
        section: TabSection | null,
        position?: { x: number; y: number },
    ) {
        const [first, ...others] = windows;
        const from = (first as ExtendedWindow).tabGroup;
        if (!from) return;

        from.detach(first, position);
        const to =
            (first as ExtendedWindow).tabGroup ??
            (others.length > 0 ? this._createGroup(first) : null);
        others.forEach((window) => {
            (window as ExtendedWindow).tabGroup?.remove(window);
            to?.add(window);
        });
        if (section) to?.addSections([section]);
    }

    public onGroupChanged(_group: TabGroup) {
        this._updateGrabs();
    }

    public onBarMoved() {
        if (this._isCheckingCorners || !this._enabled) return;
        this._isCheckingCorners = true;
        this.defer(() => {
            this._isCheckingCorners = false;
            this._updateCorners();
        }, CORNERS_DELAY_MS);
    }

    /** A corner is sharp where it touches another window or the screen edge */
    private _updateCorners() {
        const shown = [...this._groups]
            .filter(({ bar }) => bar.visible)
            .map((group) => {
                const rect = group.active.get_frame_rect().copy();
                rect.y -= group.bar.barHeight;
                rect.height += group.bar.barHeight;
                return { group, rect };
            });
        shown.forEach(({ group, rect }) => {
            const window = group.active;
            const monitor = window.get_monitor();
            group.bar.sharpCorners = group.fillsWorkArea
                ? [true, true, true, true]
                : getTouchingCorners(
                      rect,
                      shown
                          .filter((other) => other.group !== group)
                          .map((other) => other.rect),
                      monitor < 0
                          ? []
                          : [
                                global.display.get_monitor_geometry(monitor),
                                window.get_work_area_for_monitor(monitor),
                            ],
                  );
        });
    }

    public onTabsSynced() {
        this._dockGroups?.queueUpdate();
        this._syncOverview();
    }

    public showTabOverview(group: TabGroup) {
        this._tabOverview?.toggle(group);
    }

    /** A button of the overview may be running: it can't be destroyed now */
    private _syncOverview() {
        if (!this._enabled) return;
        this.defer(() => {
            this._tabOverview?.sync();
            this._overviewGroups?.sync();
        });
    }

    private _updateCorner() {
        this._corner?.destroy();
        this._corner = Settings.TAB_OVERVIEW_HOT_CORNER
            ? new TopRightCorner(() => {
                  if (!Main.overview.visible) this._tabOverview?.toggle();
              })
            : null;
    }

    public onGroupDissolved(group: TabGroup) {
        this.onBarMoved();
        this._groups.delete(group);
        this._dockGroups?.queueUpdate();
        this._syncOverview();
        this._updateGrabs();
    }

    /**
     * Show a group as a single window in ALT+TAB and in the similar popups of
     * the shell. The hidden tabs are minimized windows, which are listed too.
     */
    private _watchLaunchers() {
        const { _launched: launched, _startedAt: startedAt } = this;
        const prototype = Shell.App.prototype as any;
        // used by the dash, the grid of applications, the search and the menus.
        const openers = ['open_new_window', 'launch', 'launch_action'];
        // these start it only if it has no windows
        const originals = [...openers, 'activate', 'activate_full'].map(
            (name) => [name, prototype[name]] as const,
        );
        const openTab = (app: Shell.App) => this._openInsteadOfNativeTab(app);
        originals.forEach(([name, original]) => {
            prototype[name] = function (...args: unknown[]) {
                // "New Tab" in the menu of its icon
                if (
                    name === 'launch_action' &&
                    args[0] === 'new-tab' &&
                    openTab(this)
                )
                    return undefined;
                if (this.state !== Shell.AppState.RUNNING)
                    startedAt.set(this, Date.now());
                if (openers.includes(name)) {
                    const count = launched.get(this)?.count ?? 0;
                    launched.set(this, { at: Date.now(), count: count + 1 });
                }
                return original.call(this, ...args);
            };
        });
        this._restoreLaunchers = () => {
            originals.forEach(([name, original]) => {
                prototype[name] = original;
            });
            launched.clear();
        };
    }

    /** @returns false if the application may open a tab of its own */
    private _openInsteadOfNativeTab(app: Shell.App): boolean {
        if (!this._enabled || !Settings.DISABLE_NATIVE_TABS) return false;
        // the one that was used last is the first
        const window = app.get_windows().find((win) => canBeTab(win));
        if (!window || !getNativeTabShortcut(window)) return false;
        this.openNewTab(window);
        return true;
    }

    /** True if the user launched the application a moment ago */
    private _forgetLaunch(app: Shell.App): boolean {
        const launch = this._launched.get(app);
        if (!launch) return false;

        if (--launch.count <= 0) this._launched.delete(app);
        const recent = Date.now() - launch.at < NEW_TAB_TIMEOUT_MS;
        if (!recent) this._launched.delete(app);
        return recent;
    }

    private _hideTabsInSwitchers() {
        const original = Meta.Display.prototype.get_tab_list;
        this._originalGetTabList = original;
        Meta.Display.prototype.get_tab_list = function (type, workspace) {
            return original.call(this, type, workspace).filter((window) => {
                const group = (window as ExtendedWindow).tabGroup;
                return !group || group.active === window;
            });
        };
    }

    // ---- grouping

    private _createGroup(window: Meta.Window): TabGroup {
        const group = new TabGroup(this, window);
        this._groups.add(group);
        return group;
    }

    /** Add a window, along with all of its tabs, to the group of the target */
    private _merge(window: Meta.Window, target: Meta.Window) {
        const from = (window as ExtendedWindow).tabGroup;
        const existing = (target as ExtendedWindow).tabGroup;
        if (window === target || (from && from === existing)) return;

        const windows = from ? [...from.windows] : [window];
        const sections = from?.sections ?? [];
        from?.dissolve(false);
        const group = existing ?? this._createGroup(target);
        windows.forEach((win) => group.add(win));
        group.addSections(sections);
        group.switchTo(window);
    }

    /** Visible windows that can receive a tab, topmost first */
    private _getCandidates(window: Meta.Window | null): Meta.Window[] {
        const workspace = global.workspaceManager.get_active_workspace();
        const candidates = workspace
            .list_windows()
            .filter(
                (win) =>
                    win !== window &&
                    !win.minimized &&
                    !win.is_fullscreen() &&
                    canBeTab(win),
            );
        return global.display.sort_windows_by_stacking(candidates).reverse();
    }

    /**
     * The nearest window that is seen next to the given one in that direction.
     * Not one that is behind it.
     */
    private _getNeighbour(
        window: Meta.Window,
        direction: KeyBindingsDirection,
    ): Meta.Window | null {
        const own = getOuterRect(window);
        const isSideways =
            direction === KeyBindingsDirection.LEFT ||
            direction === KeyBindingsDirection.RIGHT;
        const sign =
            direction === KeyBindingsDirection.RIGHT ||
            direction === KeyBindingsDirection.DOWN
                ? 1
                : -1;
        const above = [own];
        let nearest: Meta.Window | null = null;
        let shortest = Infinity;
        // topmost first
        this._getCandidates(window).forEach((win) => {
            const rect = getOuterRect(win);
            const isCovered = above.some((other) => isMostlyIn(rect, other));
            above.push(rect);
            if (isCovered) return;

            const dx = rect.x + rect.width / 2 - own.x - own.width / 2;
            const dy = rect.y + rect.height / 2 - own.y - own.height / 2;
            // they must be next to each other, not only somewhere on that side
            const isAligned = isSideways
                ? rect.y < own.y + own.height && own.y < rect.y + rect.height
                : rect.x < own.x + own.width && own.x < rect.x + rect.width;
            const ahead = sign * (isSideways ? dx : dy);
            const distance = Math.hypot(dx, dy);
            if (!isAligned || ahead < MIN_NEIGHBOUR_DISTANCE) return;
            // rather below than below on the right
            if (ahead < Math.abs(isSideways ? dy : dx) / 2) return;
            if (distance >= shortest) return;
            nearest = win;
            shortest = distance;
        });
        return nearest;
    }

    /**
     * Move the current tab, with its section, into the window next to it.
     * @param onEmptied called before, if nothing is left in its own window
     * @returns the tab, if there is no such window
     */
    public moveIntoNeighbour(
        focused: Meta.Window | null,
        direction: KeyBindingsDirection,
        onEmptied: (_window: Meta.Window, _target: Meta.Window) => void,
    ): Meta.Window | null {
        const window = getRootWindow(focused);
        if (!this._enabled || !canBeTab(window) || window.is_fullscreen())
            return null;
        const target = this._getNeighbour(window, direction);
        if (!target) return window;
        if (!this.canMoveOut(window)) onEmptied(window, target);
        this._moveInto(
            window,
            target,
            direction === KeyBindingsDirection.RIGHT,
        );
        return null;
    }

    /** The tab and the ones of its section */
    private _getMovedTabs(window: Meta.Window): Meta.Window[] {
        const group = (window as ExtendedWindow).tabGroup;
        const section = group?.getSection(window);
        return group && section
            ? group.windows.filter((win) => section.windows.has(win))
            : [window];
    }

    /** True if there would be something left in its window */
    public canMoveOut(window: Meta.Window): boolean {
        const group = (window as ExtendedWindow).tabGroup;
        return (
            !!group && group.windows.length > this._getMovedTabs(window).length
        );
    }

    /**
     * Take a tab, with its section, out of its window. It stays in its place,
     * to be moved from there.
     * @returns the tab that is shown in the window it was in
     */
    public moveOut(window: Meta.Window): Meta.Window | null {
        const from = (window as ExtendedWindow).tabGroup;
        if (!from || !this.canMoveOut(window)) return null;

        const moved = this._getMovedTabs(window);
        const section = from.getSection(window);
        const rest = from.windows.find((win) => !moved.includes(win))!;
        const place = window.get_frame_rect().copy();
        // the hidden ones first: none of them should be shown instead
        moved.forEach((win) => {
            if (win !== window) from.remove(win);
        });
        from.detach(window, undefined, place);
        const to =
            (window as ExtendedWindow).tabGroup ??
            (moved.length > 1 ? this._createGroup(window) : null);
        moved.forEach((win, index) => {
            if (win !== window) to?.add(win, index);
        });
        if (section)
            to?.addSections([{ ...section, windows: new Set(moved) }]);
        return (rest as ExtendedWindow).tabGroup?.active ?? rest;
    }

    /**
     * Move some tabs into another window, behind the tab that is shown there.
     * Sections that are moved as a whole stay together.
     */
    private _sendTabs(windows: Meta.Window[], target: Meta.Window) {
        const from = (windows[0] as ExtendedWindow | undefined)?.tabGroup;
        const existing = (target as ExtendedWindow).tabGroup;
        const moved = from?.windows.filter((win) => windows.includes(win)) ?? [];
        if (
            !from ||
            from === existing ||
            moved.length === 0 ||
            !target.get_compositor_private()
        )
            return;

        const { active } = from;
        const isAll = moved.length === from.windows.length;
        const sections = from.sections
            .filter((section) =>
                [...section.windows].every((win) => moved.includes(win)),
            )
            .map((section) => ({
                ...section,
                windows: new Set(section.windows),
            }));
        // the shown one last: none of the others should be shown instead
        [...moved]
            .sort((a, b) => Number(a === active) - Number(b === active))
            .forEach((win) => from.remove(win));
        const to = existing ?? this._createGroup(target);
        moved.forEach((win) => to.add(win));
        to.addSections(sections);
        // nothing is left where they were
        if (isAll) to.switchTo(active);
    }

    private _moveInto(window: Meta.Window, target: Meta.Window, first: boolean) {
        const from = (window as ExtendedWindow).tabGroup;
        const section = from?.getSection(window);
        const moved = this._getMovedTabs(window);
        const flight = WindowFlight.of(window);

        // the hidden ones first: none of them should be shown instead
        moved.forEach((win) => {
            if (win !== window) from?.remove(win);
        });
        from?.remove(window, false);
        const to =
            (target as ExtendedWindow).tabGroup ?? this._createGroup(target);
        const place = (
            getEnforcedRect(target) ?? target.get_frame_rect()
        ).copy();
        moved.forEach((win, index) =>
            to.add(win, first ? index : to.windows.length),
        );
        if (section) to.addSections([{ ...section, windows: new Set(moved) }]);
        to.switchTo(window, true, !flight);
        flight?.flyTo(place);
    }

    private _mergeWithWindowBehind(window: Meta.Window) {
        if (!canBeTab(window) || window.is_fullscreen()) return;

        const behind = this._getCandidates(window).find(
            (win) => win.get_monitor() === window.get_monitor(),
        );
        // the focused window joins the other one, which stays as it is
        if (behind) this._merge(window, behind);
    }

    private _watchClosing(window: Meta.Window) {
        this._signals.connect(window, 'unmanaging', () => {
            this._closedTabs?.onClosing(window);
            this._signals.disconnect(window);
        });
    }

    private _onWindowCreated(window: Meta.Window) {
        const origin =
            this._pending?.origin ?? getRootWindow(global.display.focus_window);
        const actor = window.get_compositor_private() as Meta.WindowActor;
        if (!actor) return;

        this._watchClosing(window);
        this._createdAs.set(window, ++this._createdCount);
        if (origin && origin !== window) this._origins.set(window, origin);
        const forget = () => {
            const id = this._firstFrames.get(actor);
            if (id) actor.disconnect(id);
            this._firstFrames.delete(actor);
        };
        // only now the application and the type of the window are known
        this._firstFrames.set(
            actor,
            actor.connect('first-frame', () => {
                forget();
                // see adopt() about why it can't be done now
                if (!this.adopt(window))
                    this.defer(() => this.ensureBar(window));
            }),
        );
        actor.connect('destroy', () => this._firstFrames.delete(actor));
    }

    /**
     * An application that is started with many documents opens all the windows
     * at once, before the first one is focused.
     */
    private _findOpenedTogether(
        window: Meta.Window,
        app: Shell.App,
    ): Meta.Window | undefined {
        const other = app
            .get_windows()
            .find(
                (win) =>
                    win !== window &&
                    canBeTab(win) &&
                    this._isResizable(win) &&
                    Date.now() - (this._openedAt.get(win) ?? 0) <
                        OPENED_TOGETHER_MS,
            );
        return (other as ExtendedWindow | undefined)?.tabGroup?.active ?? other;
    }

    /**
     * Make a new window a tab of the window it was opened from, if needed.
     * This is called while a frame is being painted. Mutter aborts, taking the
     * whole session down, if windows are restacked or minimized at that time. So
     * the choice is made now, but the windows are grouped later.
     * @returns true if the window is, or is about to be, a tab
     */
    public adopt(window: Meta.Window): boolean {
        if ((window as ExtendedWindow).tabGroup || this._adopting.has(window))
            return true;

        let origin = this._origins.get(window);
        const focused = origin ?? null;
        this._origins.delete(window);
        if (origin) this._openers.set(window, origin);
        if (!this._enabled || !canBeTab(window)) return false;

        const app = getAppOf(window);
        const dropped = this._droppedApps.find((other) => other.app === app);
        if (dropped) {
            if (app) this._forgetLaunch(app);
            this._openedAt.set(window, Date.now());
            this._joinDropped(window, dropped, origin ?? null);
            return true;
        }
        if (app && (!origin || getAppOf(origin) !== app))
            origin = this._findOpenedTogether(window, app) ?? origin;
        // a splash screen: what opened it has opened this window too
        const isSplash = (win: Meta.Window) =>
            app !== null && getAppOf(win) === app && !this._isResizable(win);
        while (origin && isSplash(origin)) origin = this._openers.get(origin);
        if (origin) this._openers.set(window, origin);
        this._openedAt.set(window, Date.now());
        const launched = app !== null && this._forgetLaunch(app);
        if (
            app &&
            !launched &&
            !this._pending &&
            Date.now() - this._shortcutAt > SHORTCUT_MS &&
            isEmptyChromiumTab(window) &&
            this._joinInBackground(window, app, focused)
        )
            return true;
        if (!origin) return false;
        const pending = this._pending;
        const requested =
            pending !== null &&
            pending.origin === origin &&
            pending.app === app &&
            Date.now() - pending.at < NEW_TAB_TIMEOUT_MS;
        if (pending && (requested || Date.now() - pending.at >= NEW_TAB_TIMEOUT_MS))
            this._pending = null;
        if (
            !requested &&
            (launched || !this._shouldAutoTab(window, app, origin))
        )
            return false;

        // the origin may have been closed in the meantime
        if (!origin.get_compositor_private()) return false;
        if (!requested && this._isAuxiliary(window, origin)) {
            this._waitForTitle(window, app, origin);
            return false;
        }

        this._join(window, origin, requested);
        return true;
    }

    /**
     * To the right of the other tabs of the application, without the focus.
     * @returns false if it has no window that can take it
     */
    private _joinInBackground(
        window: Meta.Window,
        app: Shell.App,
        focused: Meta.Window | null,
    ): boolean {
        if (!Settings.DISABLE_NATIVE_TABS || !Settings.AUTO_TAB_NEW_WINDOWS)
            return false;
        const shown = (win: Meta.Window) =>
            (win as ExtendedWindow).tabGroup?.active ?? win;
        // the one used last is the first
        const target = app
            .get_windows()
            .find(
                (win) =>
                    win !== window &&
                    canBeTab(win) &&
                    this._isResizable(win) &&
                    win.get_workspace() === window.get_workspace() &&
                    !shown(win).minimized &&
                    !shown(win).is_fullscreen(),
            );
        if (!target) return false;

        this._adopting.add(window);
        // see adopt() about why it can't be done now
        this.defer(() => {
            this._adopting.delete(window);
            if (!window.get_compositor_private()) return;
            if (!target.get_compositor_private()) {
                this.ensureBar(window);
                return;
            }
            const group =
                (target as ExtendedWindow).tabGroup ??
                this._createGroup(target);
            const { windows } = group;
            const last = windows.map(getAppOf).lastIndexOf(app);
            this._addInBackground(
                window,
                group,
                windows[last + 1] ?? null,
                0.5,
                focused,
            );
        });
        return true;
    }

    private _joinDropped(
        window: Meta.Window,
        dropped: DroppedApp,
        focused: Meta.Window | null,
    ) {
        this._adopting.add(window);
        // see adopt() about why it can't be done now
        this.defer(() => {
            this._adopting.delete(window);
            const { group, before, position, show } = dropped;
            const isAlive = !!window.get_compositor_private();
            this._forgetDropped(dropped, isAlive);
            if (!isAlive) return;
            if (this._groups.has(group))
                this._addInBackground(
                    window,
                    group,
                    before,
                    position,
                    focused,
                    show,
                );
            else this.ensureBar(window);
        });
    }

    /** Some applications show a temporary title while they load a window */
    private _waitForTitle(
        window: Meta.Window,
        app: Shell.App | null,
        origin: Meta.Window,
    ) {
        let isDone = false;
        const id = window.connect('notify::title', () => {
            if (
                isDone ||
                !origin.get_compositor_private() ||
                !window.get_title()?.trim() ||
                this._isAuxiliary(window, origin)
            )
                return;
            isDone = true;
            // the user may have made something else with it
            const { length } = (window as ExtendedWindow).tabGroup?.windows ?? [];
            if (length > 1 || window.minimized) return;
            if (this._shouldAutoTab(window, app, origin))
                this._join(window, origin, false);
        });
        this.defer(() => {
            isDone = true;
            if (window.get_compositor_private()) window.disconnect(id);
        }, WAIT_FOR_TITLE_MS);
    }

    private _join(
        window: Meta.Window,
        origin: Meta.Window,
        requested: boolean,
    ) {
        const rect = window.get_frame_rect().copy();
        this._adopting.add(window);
        this.defer(() => {
            this._adopting.delete(window);
            if (
                !window.get_compositor_private() ||
                !origin.get_compositor_private()
            )
                return;

            // the bar it had while it was on its own
            (window as ExtendedWindow).tabGroup?.dissolve(false);
            const group =
                (origin as ExtendedWindow).tabGroup ??
                this._createGroup(origin);
            const opener = requested
                ? origin
                : this._getFirstOpener(origin, group);
            group.add(window, this._getPlaceAfter(opener, window, group));
            const section = group.getSection(opener);
            if (section) group.joinSection(window, section);
            const tabRect = group.active.get_frame_rect().copy();
            group.switchTo(window);
            if (!requested) this._checkTab(window, origin, rect, tabRect);
        });
    }

    private _wasJustOpened(window: Meta.Window): boolean {
        return (
            Date.now() - (this._openedAt.get(window) ?? 0) < OPENED_IN_A_ROW_MS
        );
    }

    /** Of many files that are opened at once, one seems to open the next */
    private _getFirstOpener(origin: Meta.Window, group: TabGroup): Meta.Window {
        let first = origin;
        while (this._wasJustOpened(first)) {
            const opener = this._openers.get(first);
            if (!opener || !group.windows.includes(opener)) break;
            first = opener;
        }
        return first;
    }

    /** Next to the opener, but after the ones that it opened just before */
    private _getPlaceAfter(
        opener: Meta.Window,
        window: Meta.Window,
        group: TabGroup,
    ): number {
        const order = (win: Meta.Window) => this._createdAs.get(win) ?? 0;
        const { windows } = group;
        let index = windows.indexOf(opener) + 1;
        while (
            index < windows.length &&
            this._wasJustOpened(windows[index]) &&
            this._openers.has(windows[index]) &&
            this._getFirstOpener(windows[index], group) === opener &&
            order(windows[index]) < order(window)
        )
            index++;
        return index;
    }

    /**
     * A window that became a tab by itself may not be suitable: give it its own
     * place back.
     * @param rect where the application had put it
     * @param tabRect where the tabs are
     */
    private _checkTab(
        window: Meta.Window,
        origin: Meta.Window,
        rect: Mtk.Rectangle,
        tabRect: Mtk.Rectangle,
    ) {
        const group = (window as ExtendedWindow).tabGroup;
        if (!group) return;
        const undo = () => {
            // the user may have moved it in the meantime
            if ((window as ExtendedWindow).tabGroup !== group) return;
            if (group.active === window && group.windows.includes(origin))
                group.switchTo(origin);
            group.detach(window, undefined, rect);
            if ((origin as ExtendedWindow).tabGroup === group)
                group.placeAt(tabRect);
            window.activate(global.get_current_time());
        };
        this.defer(() => {
            // a hidden one didn't get its size yet
            if (
                group.active === window &&
                window.get_compositor_private() &&
                origin.get_compositor_private()
            ) {
                const current = window.get_frame_rect();
                const refused = (['width', 'height'] as const).some(
                    (side) =>
                        Math.abs(rect[side] - tabRect[side]) >
                            tabRect[side] * MAX_SIZE_DIFFERENCE &&
                        Math.abs(current[side] - rect[side]) <= 2,
                );
                if (refused || this._isAuxiliary(window, origin)) undo();
            }
        }, CHECK_TAB_MS);
    }

    /**
     * Without its own tabs, an application opens a new window instead (e.g. when
     * clicking on a link): show it as a tab.
     */
    private _shouldAutoTab(
        window: Meta.Window,
        app: Shell.App | null,
        origin: Meta.Window,
    ): boolean {
        if (!Settings.DISABLE_NATIVE_TABS || !Settings.AUTO_TAB_NEW_WINDOWS)
            return false;

        const isSameApp = getAppOf(origin) === app;
        // it may be a hidden tab since it opened another window
        const shown = (origin as ExtendedWindow).tabGroup?.active ?? origin;
        // GTK gives a path to the main windows only, not to the preferences
        if (
            isSameApp &&
            origin.get_gtk_window_object_path() &&
            !window.get_gtk_window_object_path()
        )
            return false;

        const { width, height } = window.get_frame_rect();
        return (
            app !== null &&
            canBeTab(origin) &&
            !shown.minimized &&
            !shown.is_fullscreen() &&
            (isSameApp || this._isOpenedFromOther(window, app)) &&
            window.get_workspace() === origin.get_workspace() &&
            // small and floating windows, like picture-in-picture
            !window.is_above() &&
            // a maximized window can't be resized either
            this._isResizable(window) &&
            width >= MIN_AUTO_TAB_SIZE &&
            height >= MIN_AUTO_TAB_SIZE &&
            !PICTURE_IN_PICTURE.test(window.get_title() ?? '')
        );
    }

    /**
     * True for a window that another application has opened, e.g. a link, a
     * document or a command in a terminal. False if the user started the
     * application from the shell or with a shortcut, or if the session did
     */
    private _isOpenedFromOther(window: Meta.Window, app: Shell.App): boolean {
        if (
            Date.now() - this._shortcutAt <= SHORTCUT_MS ||
            PORTAL.test(window.get_wm_class() ?? '')
        )
            return false;

        // what matters is how it was started only until it is in use
        const isInUse = app
            .get_windows()
            .some(
                (other) =>
                    other !== window &&
                    canBeTab(other) &&
                    this._isResizable(other) &&
                    Date.now() - (this._openedAt.get(other) ?? 0) > STARTED_MS,
            );
        if (isInUse) return true;
        return (
            Date.now() - (this._startedAt.get(app) ?? 0) > START_TIMEOUT_MS &&
            !isAutostarted(window)
        );
    }

    private _isResizable(window: Meta.Window): boolean {
        return (
            window.allows_resize() ||
            window.maximizedHorizontally ||
            window.maximizedVertically
        );
    }

    /** Compared with another window of the same application, if there is one */
    private _isAuxiliary(window: Meta.Window, origin: Meta.Window): boolean {
        const app = getAppOf(window);
        const main =
            getAppOf(origin) === app
                ? origin
                : app?.get_windows().find((other) => other !== window);
        return !!main && isAuxiliary(window, main);
    }

    // ---- focus and native tabs

    private _onFocusChanged() {
        const window = getRootWindow(global.display.focus_window);
        // a hidden tab was activated from the dash, ALT+TAB or by its application
        const group = (window as ExtendedWindow | null)?.tabGroup;
        if (window && group && group.active !== window) {
            this.defer(() => {
                if (
                    !this._groups.has(group) ||
                    getRootWindow(global.display.focus_window) !== window
                )
                    return;
                if (this._inBackground.has(window)) {
                    window.minimize();
                    this._giveFocusBack(group.active);
                } else {
                    group.switchTo(window);
                }
            });
        }
        this._updateGrabs();
    }

    /** Catch the tab shortcuts of the focused application */
    private _updateGrabs() {
        const window = getRootWindow(global.display.focus_window);
        const shortcut =
            this._enabled && Settings.DISABLE_NATIVE_TABS && canBeTab(window)
                ? getNativeTabShortcut(window)
                : undefined;
        const grabs: [string, () => void][] = [];
        const focused = () => getRootWindow(global.display.focus_window);
        const cycle = (step: number) => () =>
            (focused() as ExtendedWindow | null)?.tabGroup?.cycle(step);
        const group = (window as ExtendedWindow | null)?.tabGroup;
        const hasTabs = this._enabled && !!group && group.windows.length > 1;
        this._setNumbersGroup(hasTabs ? group : null);
        if (group && group.selection.length > 1) {
            const close = () => group.closeSelection();
            grabs.push(
                ['<Control>w', close],
                ['<Control><Shift>w', close],
                ['<Control>g', () => group.groupSelection()],
                ['<Control><Shift>g', () => group.groupSelection()],
            );
        } else if (this._enabled && window && needsCloseShortcut(window)) {
            grabs.push([
                '<Control>w',
                () => focused()?.delete(global.get_current_time()),
            ]);
        }
        if (hasTabs) {
            for (let n = 1; n <= 9; n++) {
                const choose = () => {
                    const current = (focused() as ExtendedWindow | null)
                        ?.tabGroup;
                    const chosen = current?.shownWindows[n - 1];
                    if (chosen) current.switchTo(chosen);
                };
                grabs.push(
                    [`<Control>${n}`, choose],
                    [`<Control>KP_${n}`, choose],
                );
            }
        }
        if (!window || shortcut === undefined) {
            this._setGrabs(grabs);
            return;
        }

        // an application without tabs may use the other shortcuts, for example to
        // switch the sheets of a spreadsheet
        if (shortcut.length === 0) {
            if (hasTabs) {
                grabs.push(
                    ['<Control>Tab', cycle(1)],
                    ['<Control><Shift>Tab', cycle(-1)],
                );
            }
            this._setGrabs(grabs);
            return;
        }
        grabs.push([
            shortcut,
            () => {
                const win = focused();
                if (win) this.openNewTab(win);
            },
        ]);
        // a separate window. Terminals use Shift for their shortcuts, since the
        // programs that run inside need the others
        grabs.push([
            shortcut.toLowerCase().includes('<shift>')
                ? '<Control><Shift>n'
                : '<Control>n',
            () => {
                const win = focused();
                if (win) getAppOf(win)?.open_new_window(-1);
            },
        ]);
        // catch them even without a group: the application must not switch its
        // own tabs
        grabs.push(
            ['<Control>Tab', cycle(1)],
            ['<Control><Shift>Tab', cycle(-1)],
            ['<Control>Page_Down', cycle(1)],
            ['<Control>Page_Up', cycle(-1)],
        );
        this._setGrabs(grabs);
    }

    private _setGrabs(wanted: [string, () => void][]) {
        let grabs = wanted;
        let key = '';
        if (
            this._closedTabs?.canReopen(
                getRootWindow(global.display.focus_window),
            )
        ) {
            // a terminal uses the same one to open a tab
            grabs = grabs.filter(
                ([accelerator]) =>
                    accelerator.toLowerCase() !== REOPEN_SHORTCUT.toLowerCase(),
            );
            grabs.push([REOPEN_SHORTCUT, () => this._closedTabs?.reopen()]);
            key = 'reopen ';
        }
        key += grabs.map(([accelerator]) => accelerator).join(' ');
        if (key === this._grabbedKey) return;
        this._grabbedKey = key;

        this._grabbed.forEach((_callback, action) => {
            global.display.ungrab_accelerator(action);
            Main.wm.allowKeybinding(
                Meta.external_binding_name_for_action(action),
                Shell.ActionMode.NONE,
            );
        });
        this._grabbed.clear();
        grabs.forEach(([accelerator, callback]) => {
            const action = global.display.grab_accelerator(
                accelerator,
                Meta.KeyBindingFlags.NONE,
            );
            if (action === Meta.KeyBindingAction.NONE) {
                debug(`unable to grab ${accelerator}`);
                return;
            }
            Main.wm.allowKeybinding(
                Meta.external_binding_name_for_action(action),
                Shell.ActionMode.NORMAL,
            );
            this._grabbed.set(action, callback);
        });
    }

    /** Number the tabs of the focused group while only CTRL is held */
    private _setNumbersGroup(group: TabGroup | null) {
        const previous = this._numbersGroup;
        if (previous === group) return;
        // the bar is destroyed along with its group
        if (previous && this._groups.has(previous))
            previous.bar.showsNumbers = false;
        this._numbersGroup = group;
        if (this._numbersPollId) GLib.Source.remove(this._numbersPollId);
        this._numbersPollId = 0;
        if (this._numbersWatchId)
            global.backend
                .get_core_idle_monitor()
                .remove_watch(this._numbersWatchId);
        this._numbersWatchId = 0;
        if (group) this._pollNumbers(group);
    }

    private _pollNumbers(group: TabGroup) {
        const idleMonitor = global.backend.get_core_idle_monitor();
        let since = 0;
        this._numbersPollId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            NUMBERS_POLL_MS,
            () => {
                const { CONTROL_MASK, SHIFT_MASK, MOD1_MASK, MOD4_MASK } =
                    Clutter.ModifierType;
                const modifiers =
                    global.get_pointer()[2] &
                    (CONTROL_MASK | SHIFT_MASK | MOD1_MASK | MOD4_MASK);
                if (modifiers !== CONTROL_MASK) since = 0;
                else if (since === 0) since = Date.now();
                group.bar.showsNumbers =
                    since > 0 && Date.now() - since >= NUMBERS_DELAY_MS;
                if (since > 0 || idleMonitor.get_idletime() < NUMBERS_IDLE_MS)
                    return GLib.SOURCE_CONTINUE;
                this._numbersPollId = 0;
                this._numbersWatchId = idleMonitor.add_user_active_watch(() => {
                    this._numbersWatchId = 0;
                    this._pollNumbers(group);
                });
                return GLib.SOURCE_REMOVE;
            },
        );
    }

    // ---- drop a window on the title bar or on the tab bar of another one

    private _onGrabBegin(window: Meta.Window, op: Meta.GrabOp) {
        if (!window) return;
        const group = (window as ExtendedWindow).tabGroup;
        if (group?.active === window) group.onGrabbed();

        const moving = (op & ~1024) === Meta.GrabOp.MOVING;
        if (!moving || !canBeTab(window)) return;

        this._stopDropDetection();
        this._dropPollId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            DROP_POLL_MS,
            () => {
                this._detectDropTarget(window);
                return GLib.SOURCE_CONTINUE;
            },
        );
    }

    private _onGrabEnd(window: Meta.Window) {
        (window as ExtendedWindow | null)?.tabGroup?.onReleased();
        const target = TabManager.isDropArmed ? this._dropTarget : null;
        if (this._dropPollId) GLib.Source.remove(this._dropPollId);
        this._dropPollId = 0;
        // keep it armed until the tiling managers have handled this signal too
        this.defer(() => {
            if (this._dropPollId) return; // another grab began
            this._stopDropDetection();
            if (
                target?.get_compositor_private() &&
                window?.get_compositor_private()
            )
                this._merge(window, target);
        });
    }

    private _detectDropTarget(window: Meta.Window) {
        const [x, y, modifiers] = global.get_pointer();
        // the user is choosing a tile instead
        const tiling =
            Settings.TILING_SYSTEM &&
            modifiers &
                (TILING_KEY_MASKS[Settings.TILING_SYSTEM_ACTIVATION_KEY] ?? 0);
        const target = tiling ? null : this._getDropTarget(window, { x, y });

        if (target !== this._dropTarget) {
            this._dropTarget = target;
            this._dropSince = Date.now();
            this._dropAnchor = { x, y };
            this._dropHighlight?.hide();
        }
        if (!target) return;
        if (!TabManager.isDropArmed) {
            const onBar = isPointInsideRect({ x, y }, this._getBarArea(target));
            const moved = Math.hypot(
                x - this._dropAnchor.x,
                y - this._dropAnchor.y,
            );
            if (!onBar && moved > DROP_REST_DISTANCE) {
                this._dropSince = Date.now();
                this._dropAnchor = { x, y };
            }
            const delay = onBar ? DROP_DWELL_MS : DROP_REST_MS;
            if (Date.now() - this._dropSince < delay) return;
        }

        if (!this._dropHighlight) {
            this._dropHighlight = new St.Widget({
                styleClass: 'shell-tab-drop-highlight',
                reactive: false,
                visible: false,
            });
            Main.uiGroup.add_child(this._dropHighlight);
        }
        const area = this._getDropArea(target);
        this._dropHighlight.set_position(area.x, area.y);
        this._dropHighlight.set_size(area.width, area.height);
        this._dropHighlight.show();
    }

    /** The whole window, including its tab bar */
    private _getDropArea(window: Meta.Window) {
        const area = window.get_frame_rect().copy();
        const height = (window as ExtendedWindow).tabGroup?.bar.barHeight ?? 0;
        area.y -= height;
        area.height += height;
        return area;
    }

    /** Its tab bar, or its title bar */
    private _getBarArea(window: Meta.Window) {
        const area = window.get_frame_rect().copy();
        if ((window as ExtendedWindow).tabGroup) {
            const { bar } = (window as ExtendedWindow).tabGroup!;
            area.height = bar.fullHeight;
            area.y -= bar.barHeight;
        } else {
            area.height = Math.min(
                area.height,
                TITLE_BAR_HEIGHT *
                    St.ThemeContext.get_for_stage(global.stage as Clutter.Stage)
                        .scale_factor,
            );
        }
        return area;
    }

    private _getDropTarget(
        window: Meta.Window,
        pointer: { x: number; y: number },
    ): Meta.Window | null {
        // look at the topmost window below the pointer only
        const target = this._getCandidates(window).find(
            (win) =>
                isPointInsideRect(pointer, win.get_frame_rect()) ||
                (win as ExtendedWindow).tabGroup?.bar.contains_point(pointer),
        );
        if (!target) return null;
        if (isPointInsideRect(pointer, this._getBarArea(target))) return target;

        // the edges of the screen are used to tile the window
        const { x, y, width, height } =
            target.get_work_area_current_monitor();
        const atEdge =
            pointer.x < x + SCREEN_EDGE ||
            pointer.y < y + SCREEN_EDGE ||
            pointer.x >= x + width - SCREEN_EDGE ||
            pointer.y >= y + height - SCREEN_EDGE;
        const tileOffered = [...TabManager.tileOffers].some((offer) => offer());
        return atEdge || tileOffered ? null : target;
    }

    private _stopDropDetection() {
        if (this._dropPollId) GLib.Source.remove(this._dropPollId);
        this._dropPollId = 0;
        this._dropTarget = null;
        this._dropHighlight?.destroy();
        this._dropHighlight = null;
    }
}
