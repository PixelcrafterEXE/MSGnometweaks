import { Clutter, GObject, Meta, Mtk, Shell } from '../../gi/ext';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { buildRectangle } from '../../utils/ui';
import {
    animateNextRect,
    enforceRect,
    getEnforcedRect,
    releaseRect,
} from '../../utils/enforceRect';
import { maximizeWindow, unmaximizeWindow } from '../../utils/gnomesupport';
import ExtendedWindow from '../tilingsystem/extendedWindow';
import { getOwnStripHeight } from './ownTabStrip';
import { TabBar } from './tabBar';
import TabSlide from './tabSlide';
import TabSection, { SECTION_COLORS } from './tabSection';

const DETACH_OFFSET = 48;
const DEFAULT_RESTORE_RATIO = 0.7;
const MAX_WAIT_FOR_SIZE_MS = 300;
const RESIZE_HIDDEN_DELAY_MS = 200;
const RESIZE_NEXT_DELAY_MS = 60;
const RESIZE_RETRY_DELAY_MS = 300;
const OWN_PLACE_EDGE = 0.2;
const ANIMATED_PROPERTIES = [
    'translation-x',
    'translation-y',
    'scale-x',
    'scale-y',
    'opacity',
];

const isMaximized = (window: Meta.Window) =>
    window.maximizedHorizontally || window.maximizedVertically;

/** A tab that is not drawn yet, since it still has its old size */
interface WaitingTab {
    window: Meta.Window;
    rect: Mtk.Rectangle;
    signalId: number;
    /** the previous tab, shown in the meantime */
    cover: Meta.Window | null;
}

const hasSizeOf = (window: Meta.Window, rect: Mtk.Rectangle) => {
    const { width, height } = window.get_frame_rect();
    return (
        !isMaximized(window) &&
        Math.abs(width - rect.width) <= 2 &&
        Math.abs(height - rect.height) <= 2
    );
};

// it may ask to save something, and then stay
const CLOSING_MS = 2000;

/** Where a tab is dropped: the place of a tab, and where in it */
export interface DropPlace {
    index: number;
    position: number;
}

export interface TabMove {
    windows: Meta.Window[];
    sections: Map<Meta.Window, TabSection | undefined>;
}

/** What a group needs from the manager that owns it */
export interface TabGroupOwner {
    openNewTab(_window: Meta.Window): void;
    /** Open a window of an application as a hidden tab */
    openApp(_group: TabGroup, _app: Shell.App, _place: DropPlace): void;
    /** Move some tabs, one of them is the dragged one */
    moveTabs(
        _windows: Meta.Window[],
        _dragged: Meta.Window,
        _to: TabGroup,
        _place: DropPlace,
    ): void;
    onGroupChanged(_group: TabGroup): void;
    onGroupDissolved(_group: TabGroup): void;
    /** Also if it was shown, hidden, or resized */
    onBarMoved(): void;
    /** The tabs, or which one is active, may have changed */
    onTabsSynced(): void;
    showTabOverview(_group: TabGroup): void;
    /** True if the window needs the tab bar even without other tabs */
    keepsBar(_window: Meta.Window): boolean;
    /** Give a tab bar to a window that has no title bar, if it needs one */
    ensureBar(_window: Meta.Window): void;
    /** Move some tabs together into a new group */
    splitTabs(
        _windows: Meta.Window[],
        _section: TabSection | null,
        _position?: { x: number; y: number },
    ): void;
    /** run later, when it is safe to change windows. Dropped on disable */
    defer(_callback: () => void, _delay?: number): void;
}

/**
 * Windows sharing the same place, with a tab bar on top. Only the active window
 * is shown, the others are minimized. Therefore everything that already skips
 * minimized windows (tiling, suggestions, overview) sees the group as a single
 * window.
 */
export default class TabGroup {
    private readonly _owner: TabGroupOwner;
    private readonly _bar: TabBar;
    private readonly _signals: Map<Meta.Window, [GObject.Object, number][]>;
    private _sections: TabSection[];

    private _windows: Meta.Window[];
    private _active: Meta.Window;
    private _fillsWorkArea: boolean;
    // last frame of the active window while neither maximized nor fullscreen
    private _lastRect: Mtk.Rectangle;
    // where the group was asked to be. A window may not fit it because of its
    // minimum size, but the next tab must not inherit that bigger size
    private _requestedRect: Mtk.Rectangle | null;
    private _dissolved: boolean;
    private _dragOffset: number = 0;
    private _slideEffect: TabSlide | null = null;
    private _waiting: WaitingTab | null = null;
    // empty, or at least two tabs
    private _selected: Set<Meta.Window> = new Set();
    // when the tabs were asked to close
    private readonly _closing: WeakMap<Meta.Window, number> = new WeakMap();
    // the active tab is still minimized, but it is about to be shown
    private _isShowingNext: boolean = false;
    private _anchor: Meta.Window | null = null;
    private _resizeQueue: number = 0;
    // the tab strips that applications draw, below the bar
    private readonly _stripHeights: WeakMap<Meta.Window, number> =
        new WeakMap();

    // to be applied as soon as the window moves
    private _pendingDragOffset: number = 0;

    constructor(owner: TabGroupOwner, window: Meta.Window) {
        this._owner = owner;
        this._windows = [window];
        this._active = window;
        this._signals = new Map();
        this._sections = [];
        this._fillsWorkArea = false;
        this._requestedRect = null;
        this._dissolved = false;
        this._lastRect =
            getEnforcedRect(window) ?? window.get_frame_rect().copy();
        this._bar = new TabBar(this);

        this._track(window);
        if (isMaximized(window)) {
            this._lastRect = this._defaultRestoreRect();
            this.fillWorkArea();
        } else if (!window.is_fullscreen()) {
            const workArea = window.get_work_area_current_monitor();
            if (
                (window as ExtendedWindow).assignedTile ||
                this._lastRect.y - this._bar.barHeight < workArea.y
            )
                this._place(window, this.reserveBar(this._lastRect));
        }
        this._sync();
    }

    public get windows(): Meta.Window[] {
        return this._windows;
    }

    public get active(): Meta.Window {
        return this._active;
    }

    public get bar(): TabBar {
        return this._bar;
    }

    /**
     * There is no room for a tab bar above a maximized window. A maximized group
     * is instead a window that fills the work area, except for the tab bar.
     */
    /** True if its tab bar is destroyed */
    public get isDissolved(): boolean {
        return this._dissolved;
    }

    public getStripHeight(window: Meta.Window): number {
        const known = this._stripHeights.get(window);
        if (known !== undefined) return known;
        const height = getOwnStripHeight(window);
        this._stripHeights.set(window, height);
        return height;
    }

    /** It is known only once the window has its title and class */
    private _updateStripHeight(window: Meta.Window) {
        const height = getOwnStripHeight(window);
        if (height === this.getStripHeight(window)) return;

        const before = this._bar.getHeightAbove(window);
        const rect = this._currentRect.copy();
        this._stripHeights.set(window, height);
        if (window !== this._active) return;
        const offset = this._bar.getHeightAbove(window) - before;
        rect.y += offset;
        rect.height = Math.max(1, rect.height - offset);
        if (this._requestedRect) this._requestedRect = rect.copy();
        if (!window.minimized && !window.is_fullscreen()) this.placeAt(rect);
        this.syncBar();
    }

    /** The place of a tab, for another one: the bar may cover a part of it */
    private _convertRect(
        rect: Mtk.Rectangle,
        from: Meta.Window,
        to: Meta.Window,
    ): Mtk.Rectangle {
        const offset =
            this._bar.getHeightAbove(to) - this._bar.getHeightAbove(from);
        return buildRectangle({
            x: rect.x,
            y: rect.y + offset,
            width: rect.width,
            height: Math.max(1, rect.height - offset),
        });
    }

    public get fillsWorkArea(): boolean {
        return this._fillsWorkArea;
    }

    /** The group is going to occupy the given area: leave room for the bar */
    public reserveBar(area: Mtk.Rectangle): Mtk.Rectangle {
        const height = this._bar.barHeight;
        const rect = buildRectangle({
            x: area.x,
            y: area.y + height,
            width: area.width,
            height: Math.max(1, area.height - height),
        });
        this._fillsWorkArea = false;
        this._requestedRect = rect;
        return rect;
    }

    /** The user is moving or resizing the active window */
    public onGrabbed() {
        this._slideEffect?.destroy();
        this._requestedRect = null;
        this._fillsWorkArea = false;
    }

    public onMaximized() {
        // it already looks maximized, so the user wants to restore it
        if (this._fillsWorkArea) this.restoreFromFill();
        else this.fillWorkArea();
    }

    public fillWorkArea() {
        const window = this._active as ExtendedWindow;
        window.originalSize ??= this._lastRect.copy();
        window.assignedTile = undefined;
        const wasMaximized = isMaximized(window);
        if (wasMaximized) unmaximizeWindow(window);
        const rect = this.reserveBar(window.get_work_area_current_monitor());
        this._fillsWorkArea = true;
        this._place(window, rect, !wasMaximized);
        this._sync();
    }

    public restoreFromFill() {
        const window = this._active as ExtendedWindow;
        const rect = window.originalSize ?? this._defaultRestoreRect();
        window.originalSize = undefined;
        const wasMaximized = isMaximized(window);
        if (wasMaximized) unmaximizeWindow(window);
        this._fillsWorkArea = false;
        this._requestedRect = rect.copy();
        this._place(window, rect, !wasMaximized);
        this._sync();
    }

    /** The work area changed (e.g. a panel was shown or hidden) */
    public onWorkAreaChanged() {
        if (this._fillsWorkArea && !this._active.minimized) this.fillWorkArea();
    }

    public add(window: Meta.Window, index: number = this._windows.length) {
        if (this._windows.includes(window)) return;

        this._windows.splice(index, 0, window);
        this._track(window);
        this._joinSurroundingSection(window);
        this._moveToWorkspaceOfActive(window);
        this._hide(window);
        this._sync();
        this._owner.onGroupChanged(this);
    }

    public applyMove({ windows, sections }: TabMove) {
        if (
            windows.length !== this._windows.length ||
            !windows.every((window) => this._windows.includes(window))
        )
            return;

        this._windows = windows;
        this._sections.forEach((section) => {
            section.windows = new Set(
                windows.filter((window) => sections.get(window) === section),
            );
        });
        this._sync();
    }

    /**
     * The order of the tabs if the dragged one, and those moved with it, took
     * the place of the one at the index. They may come from another group. Next
     * to a section there are two choices, to be in it or not: it depends on the
     * position of the pointer in that place, from 0 (left) to 1 (right).
     */
    public planMove(
        moving: Meta.Window[],
        dragged: Meta.Window,
        { index, position }: DropPlace,
    ): TabMove {
        const rest = this._windows.filter((window) => !moving.includes(window));
        const from = this._windows.indexOf(dragged);
        const target = this._windows[index];
        const isOwnPlace = !!target && moving.includes(target);
        let start = rest.length;
        if (isOwnPlace)
            start = rest.filter(
                (window) => this._windows.indexOf(window) < from,
            ).length;
        else if (target)
            start =
                rest.indexOf(target) + (from !== -1 && from < index ? 1 : 0);
        const windows = [
            ...rest.slice(0, start),
            ...moving,
            ...rest.slice(start),
        ];

        const before = rest[start - 1] && this.getSection(rest[start - 1]);
        const after = rest[start] && this.getSection(rest[start]);
        const current = this.getSection(dragged);
        // a tab would disappear in a collapsed one
        const canJoin = (section?: TabSection) =>
            !!section && (!section.collapsed || section === current);
        const choices: (TabSection | undefined)[] =
            before === after
                ? [before]
                : [
                      ...(canJoin(before) ? [before] : []),
                      undefined,
                      ...(canJoin(after) ? [after] : []),
                  ];
        let chosen =
            choices[
                Math.min(
                    choices.length - 1,
                    Math.floor(position * choices.length),
                )
            ];
        // it was not really moved yet: only leave the section at the very edge
        if (
            isOwnPlace &&
            choices.includes(current) &&
            position > OWN_PLACE_EDGE &&
            position < 1 - OWN_PLACE_EDGE
        )
            chosen = current;

        const sections = new Map(
            windows.map((window) => [window, this.getSection(window)]),
        );
        moving.forEach((window) => {
            const own = sections.get(window);
            // a section that is moved as a whole stays one
            const isWhole =
                !!own && !rest.some((other) => own.windows.has(other));
            if (chosen || !isWhole) sections.set(window, chosen);
        });
        return { windows, sections };
    }

    /** The selected tabs, in their order */
    public get selection(): Meta.Window[] {
        return this._windows.filter((window) => this._selected.has(window));
    }

    /** What an action on a tab applies to: all the selected ones, or just it */
    public getSelectionOf(window: Meta.Window): Meta.Window[] {
        return this._selected.has(window) ? this.selection : [window];
    }

    /** Ctrl + click. The active tab is always the first one */
    public toggleSelected(window: Meta.Window) {
        const selected = new Set(this._selected);
        if (selected.size === 0) selected.add(this._active);
        if (selected.has(window) && window !== this._active)
            selected.delete(window);
        else selected.add(window);
        this._anchor = window;
        this._select(selected);
    }

    /** Shift + click: from the last one that was clicked to this one */
    public selectTo(window: Meta.Window) {
        const shown = this.shownWindows;
        const anchor = shown.indexOf(this._anchor ?? this._active);
        const [first, last] = [
            anchor === -1 ? shown.indexOf(this._active) : anchor,
            shown.indexOf(window),
        ].sort((a, b) => a - b);
        this._select(new Set(shown.slice(first, last + 1)));
    }

    public clearSelection() {
        this._anchor = null;
        if (this._selected.size > 0) this._select(new Set());
    }

    private _select(windows: Set<Meta.Window>) {
        this._selected = windows.size > 1 ? windows : new Set();
        this._sync();
        // Ctrl+W and Ctrl+G are caught only while there is a selection
        this._owner.onGroupChanged(this);
    }

    public closeSelection() {
        this.selection.forEach((window) => this.closeWindow(window));
    }

    /** @param windows none or one to select nothing */
    public setSelection(windows: Set<Meta.Window>) {
        this._select(new Set(windows));
    }

    /** Move some tabs directly before or after another one */
    public moveNextTo(
        windows: Meta.Window[],
        target: Meta.Window,
        after: boolean,
    ) {
        const moving = this._windows.filter((win) => windows.includes(win));
        const rest = this._windows.filter((win) => !windows.includes(win));
        const place = rest.indexOf(target) + (after ? 1 : 0);
        if (moving.length === 0 || !rest.includes(target)) return;

        const section = this.getSection(target);
        const neighbour = rest[after ? place : place - 1];
        // in the middle of a section, or still in their own one
        const isInside =
            !!section &&
            ((!!neighbour && section.windows.has(neighbour)) ||
                moving.every((win) => section.windows.has(win)));
        const sections = new Map(
            this._windows.map((win) => [win, this.getSection(win)]),
        );
        moving.forEach((win) => {
            const own = sections.get(win);
            // a section that is moved as a whole stays one
            const isWhole = !!own && !rest.some((other) => own.windows.has(other));
            if (isInside) sections.set(win, section);
            else if (!isWhole) sections.set(win, undefined);
        });
        this.applyMove({
            windows: [...rest.slice(0, place), ...moving, ...rest.slice(place)],
            sections,
        });
    }

    /** Put the selected tabs together in a new section, and ask for its name */
    public groupSelection() {
        const windows = this.selection;
        if (windows.length < 2) return;
        const section = this.createSectionOf(windows);
        this.clearSelection();
        this.defer(() => this._bar.openSectionMenu(section));
    }

    /** Put some tabs together in a new section */
    public createSectionOf(windows: Meta.Window[]): TabSection {
        const [first, ...others] = windows;
        const section = this.createSection(first);
        others.forEach((window) => this.joinSection(window, section));
        return section;
    }

    /** Move some tabs together into their own window */
    public detachAll(
        windows: Meta.Window[],
        position?: { x: number; y: number },
    ) {
        if (windows.length === 1) this.detach(windows[0], position);
        else if (windows.length < this._windows.length)
            this._owner.splitTabs(windows, null, position);
    }

    public switchTo(
        window: Meta.Window,
        hidePrevious: boolean = true,
        slide: boolean = true,
    ) {
        if (!this._windows.includes(window)) return;

        const previous = this._active as ExtendedWindow;
        this._isShowingNext = false;
        if (previous !== window) {
            // switching again before the previous tab was drawn: what is on the
            // screen is still the one before it
            const cover = this._waiting ? this._waiting.cover : previous;
            const rect = this._convertRect(this._currentRect, previous, window);
            this._finishWaiting();
            const next = window as ExtendedWindow;
            this._selected.clear();
            this._anchor = null;
            // set first, since the calls below trigger the tracked signals
            this._active = window;
            next.assignedTile = previous.assignedTile;
            next.originalSize =
                previous.originalSize &&
                this._convertRect(previous.originalSize, previous, window);
            previous.assignedTile = undefined;
            previous.originalSize = undefined;

            this._showAt(next, rect, hidePrevious ? cover : null);
            this._requestedRect = rect;
            // it may be there already, and then nothing tells that it moved
            this._lastRect = rect.copy();
            next.activate(global.get_current_time());
            if (hidePrevious && slide && !this._waiting)
                this._slide(previous, window);
            if (hidePrevious && this._waiting?.cover !== previous)
                this._hide(previous);
            this._sync();
            this._owner.onGroupChanged(this);
        } else {
            if (!this._waiting) this._ensureOpaque(window);
            window.activate(global.get_current_time());
        }
    }

    public cycle(step: number) {
        const shown = this.shownWindows;
        const n = shown.length;
        const index = shown.indexOf(this._active);
        this.switchTo(shown[(index + step + n) % n]);
    }

    public closeWindow(window: Meta.Window) {
        this._closing.set(window, Date.now());
        window.delete(global.get_current_time());
    }

    /** Like closing a browser's window: every tab is asked to close */
    public closeAll() {
        [...this._windows].forEach((window) => this.closeWindow(window));
    }

    public minimize() {
        if (this._active.can_minimize()) this._active.minimize();
    }

    /**
     * Move the active window with the pointer that generated the event.
     * @param startY where the pointer was when the button was pressed
     */
    public beginMove(event: Clutter.Event, startY: number) {
        this._finishWaiting();
        const window = this._active as any;
        const offset = Math.max(0, window.get_frame_rect().y - startY);
        // Mutter keeps the pointer inside of the window that is moved, but the
        // title bar is above it: the first time the window moves, it jumps up.
        // From that moment draw it where it is expected to be, and really move it
        // there at the end
        this._pendingDragOffset = offset;
        const context = (global.stage as any).get_context?.();
        const sprite = context?.get_backend().get_sprite?.(global.stage, event);
        if (sprite) {
            window.begin_grab_op(
                Meta.GrabOp.MOVING,
                sprite,
                event.get_time(),
                // a hint outside of the window would be moved inside of it
                null,
            );
        } else if (window.begin_grab_op.length > 3) {
            // GNOME 45-48
            window.begin_grab_op(
                Meta.GrabOp.MOVING,
                (event as any).get_device(),
                event.get_event_sequence(),
                event.get_time(),
            );
        }
        if (!(global.display as any).is_grabbed?.()) this._pendingDragOffset = 0;
    }

    public onReleased() {
        this._pendingDragOffset = 0;
        const offset = this._dragOffset;
        if (offset === 0) return;

        this._dragOffset = 0;
        const window = this._active;
        this._setTranslation(window, 0);
        if (
            !(window as ExtendedWindow).assignedTile &&
            !isMaximized(window) &&
            !this._fillsWorkArea
        ) {
            const { x, y } = window.get_frame_rect();
            // as the user did: it may be partially out of the screen
            window.move_frame(true, x, y + offset);
        }
        this.syncBar();
    }

    private _setTranslation(window: Meta.Window, offset: number) {
        const actor = window.get_compositor_private() as Meta.WindowActor;
        if (actor) actor.translationY = offset;
    }

    public openNewTab(from: Meta.Window = this._active) {
        this._owner.openNewTab(from);
    }

    public openApp(app: Shell.App, place: DropPlace) {
        this._owner.openApp(this, app, place);
    }

    public showOverview() {
        this._owner.showTabOverview(this);
    }

    /** Run later, unless the group is gone by then */
    public defer(callback: () => void, delay: number = 0) {
        this._owner.defer(() => {
            if (!this._dissolved) callback();
        }, delay);
    }

    public dropTab(window: Meta.Window, place: DropPlace) {
        // the dragged tab can't be destroyed before the drag is completed
        const from = (window as ExtendedWindow).tabGroup;
        const windows = from?.getSelectionOf(window) ?? [window];
        this._owner.defer(() =>
            this._owner.moveTabs(windows, window, this, place),
        );
    }

    /** Put a dragged tab and the one it was dropped onto in the same section */
    public dropTabOnto(window: Meta.Window, target: Meta.Window) {
        const from = (window as ExtendedWindow).tabGroup;
        const windows = from?.getSelectionOf(window) ?? [window];
        this._owner.defer(() => {
            if (this._dissolved || !this._windows.includes(target)) return;
            if (from !== this) {
                const index = this._windows.indexOf(target) + 1;
                this._owner.moveTabs(windows, window, this, {
                    index,
                    position: 0,
                });
            }
            const existing = this.getSection(target);
            const section = existing ?? this.createSection(target);
            windows.forEach((win) => this.joinSection(win, section));
            // ask for its name
            if (!existing) this.defer(() => this._bar.openSectionMenu(section));
        });
    }

    /**
     * Give a hidden tab the size of the group. It is drawn again only while
     * something shows it, e.g. a thumbnail.
     */
    public matchSize(window: Meta.Window): Mtk.Rectangle {
        const rect = this._convertRect(
            this._currentRect,
            this._active,
            window,
        );
        if (window !== this._active && !hasSizeOf(window, rect)) {
            if (isMaximized(window)) unmaximizeWindow(window);
            window.move_resize_frame(
                true,
                rect.x,
                rect.y,
                rect.width,
                rect.height,
            );
        }
        return rect;
    }

    /**
     * Resize the hidden tabs once the window has its final size, to have them
     * ready when they are chosen. The active one comes first: the others wait
     * for it, and then go one at a time, beginning with the nearest ones.
     */
    private _queueResizeHidden() {
        const queued = ++this._resizeQueue;
        this._owner.defer(() => {
            if (queued !== this._resizeQueue || this._dissolved) return;
            // the user is still resizing it
            if ((global.display as any).is_grabbed?.()) {
                this._queueResizeHidden();
                return;
            }
            const active = this._windows.indexOf(this._active);
            const distance = (window: Meta.Window) =>
                Math.abs(this._windows.indexOf(window) - active);
            const hidden = this._windows
                .filter((window) => window !== this._active)
                .sort((a, b) => distance(a) - distance(b));
            this._resizeNext(hidden, queued);
            // some applications ignore a request that arrives too early
            this.defer(
                () => this._resizeNext(hidden, queued),
                hidden.length * RESIZE_NEXT_DELAY_MS + RESIZE_RETRY_DELAY_MS,
            );
        }, RESIZE_HIDDEN_DELAY_MS);
    }

    private _resizeNext(hidden: Meta.Window[], queued: number) {
        // it was resized again, or another tab was chosen
        if (queued !== this._resizeQueue || this._dissolved) return;
        if (this._active.minimized || this._active.is_fullscreen()) return;

        const [window, ...others] = hidden.filter(
            (other) =>
                other !== this._active &&
                this._windows.includes(other) &&
                !hasSizeOf(
                    other,
                    this._convertRect(this._currentRect, this._active, other),
                ),
        );
        if (!window) return;
        this.matchSize(window);
        this.defer(
            () => this._resizeNext(others, queued),
            RESIZE_NEXT_DELAY_MS,
        );
    }

    /**
     * Where a window is if it is moved out of the group.
     * @param position of the pointer that drags its tab: it will be on the tab
     */
    public getDetachedRect(
        window: Meta.Window,
        position?: { x: number; y: number },
    ): Mtk.Rectangle {
        const occupiesArea =
            this._fillsWorkArea || !!(this._active as ExtendedWindow).assignedTile;
        // it is on its own already: it is just moved
        const size =
            this._windows.length < 2
                ? window.get_frame_rect()
                : (occupiesArea &&
                      (this._active as ExtendedWindow).originalSize) ||
                  (this._fillsWorkArea
                      ? this._defaultRestoreRect()
                      : this._lastRect);
        const { width, height } =
            this._windows.length < 2
                ? size
                : this._convertRect(size, this._active, window);
        if (!position) {
            const { x, y } = this._lastRect;
            return buildRectangle({
                x: x + DETACH_OFFSET,
                y: y + DETACH_OFFSET,
                width,
                height,
            });
        }

        const bar = this.getDetachedBarHeight(window);
        const area = window.get_work_area_current_monitor();
        const { grabOffset } = this._bar;
        return buildRectangle({
            x: Math.round(position.x - Math.min(grabOffset, width / 2)),
            y: Math.max(area.y + bar, Math.round(position.y + bar / 2)),
            width,
            height,
        });
    }

    public getDetachedBarHeight(window: Meta.Window): number {
        return this._owner.keepsBar(window)
            ? this._bar.getHeightAbove(window)
            : 0;
    }

    /** Move a window out of the group, giving it its own place */
    public detach(
        window: Meta.Window,
        position?: { x: number; y: number },
        place?: Mtk.Rectangle,
    ) {
        if (!this._windows.includes(window)) return;
        const rect = place ?? this.getDetachedRect(window, position);
        const extWin = window as ExtendedWindow;
        if (this._windows.length < 2) {
            if (!position || this._fillsWorkArea) return;
            extWin.assignedTile = undefined;
            this._requestedRect = rect;
            this._place(window, rect, false, true);
            return;
        }

        this.remove(window, false);
        extWin.assignedTile = undefined;
        extWin.originalSize = undefined;
        this._show(window);
        if (isMaximized(window)) unmaximizeWindow(window);
        // as the user did: it may be partially out of the screen
        this._place(window, rect, false, !!position);
        this._owner.ensureBar(window);
        window.activate(global.get_current_time());
    }

    /**
     * Forget about a window, without moving it. If it is the active one then
     * another tab takes its place. A group of one window is dissolved, unless
     * that window has no other title bar.
     */
    public remove(window: Meta.Window, hide: boolean = true) {
        const index = this._windows.indexOf(window);
        if (index === -1) return;

        if (this._waiting?.cover === window) this._finishWaiting();
        if (window === this._active && this._windows.length > 1) {
            const wasMinimized = window.minimized;
            const neighbour =
                this._windows[index - 1] ?? this._windows[index + 1];
            this.switchTo(neighbour, hide);
            // the whole group was minimized, keep it like that
            if (wasMinimized) this._hide(neighbour);
        }
        this._untrack(window);
        this._windows.splice(this._windows.indexOf(window), 1);

        if (!this._isUseful()) {
            this.dissolve();
        } else {
            this._sync();
            this._owner.onGroupChanged(this);
        }
    }

    /**
     * Destroy the tab bar and forget all the windows.
     * @param restore true to show the hidden windows and to give the space of the
     * tab bar back to the active window
     */
    public dissolve(restore: boolean = true) {
        if (this._dissolved) return;

        this.onReleased();
        this._slideEffect?.destroy();
        this._finishWaiting();
        this._dissolved = true;
        const windows = [...this._windows];
        windows.forEach((window) => this._untrack(window));
        this._windows = [];
        this._bar.destroy();
        if (restore && windows.includes(this._active)) {
            const active = this._active as ExtendedWindow;
            if (!active.minimized) {
                windows
                    .filter((window) => window !== active)
                    .forEach((window) => this._show(window));
                active.raise();
            }
            if (this._fillsWorkArea) {
                // unmaximizing the window must bring it back to this size
                if (active.originalSize) {
                    const { x, y, width, height } = active.originalSize;
                    active.move_resize_frame(false, x, y, width, height);
                    active.originalSize = undefined;
                }
                maximizeWindow(active);
            } else if (active.assignedTile) {
                const height = this._bar.barHeight;
                const rect = this._currentRect.copy();
                rect.y -= height;
                rect.height += height;
                this._place(active, rect);
            }
        }
        this._owner.onGroupDissolved(this);
    }

    public onBarMoved() {
        this._owner.onBarMoved();
    }

    public syncBar() {
        if (!this._dissolved) this._bar.syncPosition();
    }

    // ---- sections

    public get sections(): TabSection[] {
        return this._sections;
    }

    public getSection(window: Meta.Window): TabSection | undefined {
        return this._sections.find(({ windows }) => windows.has(window));
    }

    /** False if the tab is hidden, because it is in a collapsed section */
    public isShown(window: Meta.Window): boolean {
        return window === this._active || !this.getSection(window)?.collapsed;
    }

    /** The windows whose tab can be seen, without those in collapsed sections */
    public get shownWindows(): Meta.Window[] {
        return this._windows.filter((window) => this.isShown(window));
    }

    public createSection(window: Meta.Window): TabSection {
        this.leaveSection(window);
        const used = this._sections.map(({ color }) => color);
        const [, color] =
            SECTION_COLORS.find(([, value]) => !used.includes(value)) ??
            SECTION_COLORS[0];
        const section = {
            name: '',
            color,
            collapsed: false,
            windows: new Set([window]),
        };
        this._sections.push(section);
        this._sync();
        return section;
    }

    public joinSection(window: Meta.Window, section: TabSection) {
        if (section.windows.has(window) || !this._windows.includes(window))
            return;

        this._sections.forEach(({ windows }) => windows.delete(window));
        this._windows.splice(this._windows.indexOf(window), 1);
        this._windows.splice(this._endOf(section), 0, window);
        section.windows.add(window);
        this._sync();
    }

    public leaveSection(window: Meta.Window) {
        const section = this.getSection(window);
        if (!section) return;

        // the tabs of a section stay together: move it after them
        const end = this._endOf(section);
        this._windows.splice(end, 0, window);
        this._windows.splice(this._windows.indexOf(window), 1);
        section.windows.delete(window);
        this._sync();
    }

    public updateSection(
        section: TabSection,
        changes: Partial<Pick<TabSection, 'name' | 'color' | 'collapsed'>>,
    ) {
        Object.assign(section, changes);
        this._sync();
    }

    /** Forget the section, its tabs stay where they are */
    public ungroupSection(section: TabSection) {
        this._sections = this._sections.filter((other) => other !== section);
        this._sync();
    }

    public closeSection(section: TabSection) {
        [...section.windows].forEach((window) => this.closeWindow(window));
    }

    /** Move the tabs of a section into their own group of windows */
    public splitSection(section: TabSection) {
        const windows = this._windows.filter((win) => section.windows.has(win));
        if (windows.length < this._windows.length)
            // a copy: the windows are removed from the section of this group
            this._owner.splitTabs(windows, {
                ...section,
                windows: new Set(windows),
            });
    }

    /** Take over sections whose windows were added to this group */
    public addSections(sections: TabSection[]) {
        sections.forEach((section) => {
            const windows = this._windows.filter(
                (win) => section.windows.has(win) && !this.getSection(win),
            );
            if (windows.length > 0)
                this._sections.push({ ...section, windows: new Set(windows) });
        });
        this._sync();
    }

    private _endOf(section: TabSection): number {
        return (
            Math.max(
                ...[...section.windows].map((win) => this._windows.indexOf(win)),
            ) + 1
        );
    }

    /** A tab placed among those of a section belongs to it, or else leaves it */
    private _joinSurroundingSection(window: Meta.Window) {
        const index = this._windows.indexOf(window);
        const [before, after] = [index - 1, index + 1].map((i) =>
            this._windows[i] ? this.getSection(this._windows[i]) : undefined,
        );
        const current = this.getSection(window);
        if (before && before === after) {
            if (current !== before) current?.windows.delete(window);
            before.windows.add(window);
        } else if (
            current &&
            current.windows.size > 1 &&
            current !== before &&
            current !== after
        ) {
            current.windows.delete(window);
        }
    }

    /** A single window has no need for a tab bar, if it has a title bar */
    private _isUseful(): boolean {
        return (
            this._windows.length > 1 ||
            (this._windows.length === 1 &&
                this._owner.keepsBar(this._windows[0]))
        );
    }

    private _sync() {
        if (this._dissolved) return;
        this._sections.forEach(({ windows }) =>
            windows.forEach((window) => {
                if (!this._windows.includes(window)) windows.delete(window);
            }),
        );
        this._sections = this._sections.filter(({ windows }) => windows.size);
        this._selected.forEach((window) => {
            if (!this._windows.includes(window)) this._selected.delete(window);
        });
        if (this._selected.size === 1) this._selected.clear();
        this._bar.syncTabs();
        this._bar.syncPosition();
        this._owner.onTabsSynced();
    }

    private _defaultRestoreRect(): Mtk.Rectangle {
        const area = this._active.get_work_area_current_monitor();
        const margin = (1 - DEFAULT_RESTORE_RATIO) / 2;
        return buildRectangle({
            x: Math.round(area.x + area.width * margin),
            y: Math.round(area.y + area.height * margin),
            width: Math.round(area.width * DEFAULT_RESTORE_RATIO),
            height: Math.round(area.height * DEFAULT_RESTORE_RATIO),
        });
    }

    private _place(
        window: Meta.Window,
        rect: Mtk.Rectangle,
        animate: boolean = false,
        // of a window that is there already, maybe partially out of the screen
        isCurrent: boolean = false,
    ) {
        if (animate && !rect.equal(window.get_frame_rect()))
            animateNextRect(window);
        releaseRect(window);
        window.move_resize_frame(
            isCurrent,
            rect.x,
            rect.y,
            rect.width,
            rect.height,
        );
        enforceRect(window, rect, isCurrent);
    }

    /**
     * Where the active window is, or is about to be. What was requested counts
     * only until it is applied: the window may be resized by anything later.
     */
    private get _currentRect(): Mtk.Rectangle {
        return (
            this._waiting?.rect ??
            getEnforcedRect(this._active) ??
            (this._fillsWorkArea ? this._requestedRect : null) ??
            this._lastRect
        );
    }

    /** Undo a change of size made by a window that is not a tab anymore */
    public placeAt(rect: Mtk.Rectangle) {
        this._finishWaiting();
        this._lastRect = rect.copy();
        this._place(this._active, rect, false, true);
    }

    /** Where the bar has to be, while the active tab is not drawn yet */
    public get waitingRect(): Mtk.Rectangle | null {
        return this._waiting?.rect ?? null;
    }

    /**
     * Show a hidden tab. If its size is not the right one (the others were
     * resized while it was hidden) the application needs some time to draw it
     * again: until then keep showing the previous tab.
     */
    private _showAt(
        window: Meta.Window,
        rect: Mtk.Rectangle,
        cover: Meta.Window | null,
    ) {
        const actor = window.get_compositor_private() as Meta.WindowActor;
        if (actor) {
            // it may have been hidden in the middle of an animation
            actor.remove_transition('opacity');
            actor.opacity = 255;
        }
        if (actor && window !== cover && !hasSizeOf(window, rect)) {
            const waiting: WaitingTab = {
                window,
                rect,
                cover,
                signalId: window.connect('size-changed', () => {
                    if (hasSizeOf(window, rect)) this._endWaiting();
                }),
            };
            this._waiting = waiting;
            actor.opacity = 0;
            // the application may not accept that size
            this.defer(() => {
                if (this._waiting === waiting) this._endWaiting();
            }, MAX_WAIT_FOR_SIZE_MS);
        }
        this._show(window);
        if (isMaximized(window)) unmaximizeWindow(window);
        this._place(window, rect, false, true);
    }

    /** The new tab is ready to be seen */
    private _endWaiting() {
        const waiting = this._waiting;
        this._finishWaiting();
        if (waiting?.cover) this._slide(waiting.cover, waiting.window);
    }

    /** Move the previous tab to the side, along with the new one */
    private _slide(from: Meta.Window, to: Meta.Window) {
        // the user has moved there already
        if (this._slideEffect?.isHeld) return;
        this._slideEffect?.destroy();
        if (from === to || to !== this._active || this._dissolved) return;

        const windows = this._windows.filter(
            (window) => window === from || window === to,
        );
        const effect = this._addSlide(windows, false);
        effect?.moveTo(windows.indexOf(from));
        effect?.finishAt(windows.indexOf(to));
    }

    private _addSlide(
        windows: Meta.Window[],
        isHeld: boolean,
    ): TabSlide | null {
        const effect = new TabSlide(windows, this._currentRect, isHeld);
        if (!effect.showAbove(this._active)) {
            effect.destroy();
            return null;
        }
        this._slideEffect = effect;
        effect.connect('destroy', () => {
            if (this._slideEffect === effect) this._slideEffect = null;
        });
        return effect;
    }

    /**
     * Show something between two tabs, while the user is choosing one.
     * @param position among the tabs that are shown
     */
    public holdAt(position: number) {
        if (this._active.minimized || this._active.is_fullscreen()) return;
        if (!this._slideEffect?.isHeld) {
            this._slideEffect?.destroy();
            this._finishWaiting();
            this._addSlide(this.shownWindows, true);
        }
        [Math.floor(position), Math.ceil(position)].forEach((index) => {
            const window = this._slideEffect?.windows[index];
            if (window) this.matchSize(window);
        });
        this._slideEffect?.moveTo(position);
    }

    /** The user has chosen a tab, or nothing if there is no window */
    public releaseAt(window: Meta.Window | null) {
        const effect = this._slideEffect?.isHeld ? this._slideEffect : null;
        const index = window ? (effect?.windows.indexOf(window) ?? -1) : -1;
        if (!window || index === -1) effect?.destroy();
        else effect?.finishAt(index);
        if (window && window !== this._active) this.switchTo(window);
    }

    /** @param closing a window that can't be touched anymore */
    private _finishWaiting(closing?: Meta.Window) {
        const waiting = this._waiting;
        if (!waiting) return;

        this._waiting = null;
        const { window, cover, signalId } = waiting;
        window.disconnect(signalId);
        const actor = window.get_compositor_private() as Meta.WindowActor;
        // never what it was before: it may have been transparent already
        if (actor && window !== closing) actor.opacity = 255;
        this.syncBar();
        // it is behind the other one. It can't be minimized while Mutter is
        // resizing a window
        if (cover && cover !== closing) {
            this.defer(() => {
                if (
                    cover !== this._active &&
                    cover !== this._waiting?.cover &&
                    this._windows.includes(cover)
                )
                    this._hide(cover);
            });
        }
    }

    /** Never leave a window that can't be seen, whatever made it transparent */
    private _ensureOpaque(window: Meta.Window) {
        const actor = window.get_compositor_private() as Meta.WindowActor;
        if (actor?.opacity === 0 && !actor.get_transition('opacity'))
            actor.opacity = 255;
    }

    private _show(window: Meta.Window) {
        if (!window.minimized) return;

        const actor = window.get_compositor_private() as Meta.WindowActor;
        if (actor) Main.wm.skipNextEffect(actor);
        window.unminimize();
    }

    private _hide(window: Meta.Window) {
        if (window.minimized) return;

        const actor = window.get_compositor_private() as Meta.WindowActor;
        if (actor) Main.wm.skipNextEffect(actor);
        window.minimize();
    }

    private _moveToWorkspaceOfActive(window: Meta.Window) {
        const workspace = this._active.get_workspace();
        if (
            !workspace ||
            this._active.is_on_all_workspaces() ||
            window.is_on_all_workspaces() ||
            window.get_workspace() === workspace
        )
            return;
        window.change_workspace(workspace);
    }

    private _track(window: Meta.Window) {
        (window as ExtendedWindow).tabGroup = this;
        this._ensureOpaque(window);
        const onGeometryChanged = () => {
            if (window !== this._active) return;
            this._slideEffect?.onMoved(this._currentRect);
            if (this._pendingDragOffset > 0) {
                this._dragOffset = this._pendingDragOffset;
                this._pendingDragOffset = 0;
                this._setTranslation(window, this._dragOffset);
            }
            if (
                !window.minimized &&
                !window.is_fullscreen() &&
                !isMaximized(window)
            )
                this._lastRect = window.get_frame_rect().copy();
            this.syncBar();
            this._queueResizeHidden();
        };
        const onStateChanged = () => {
            if (window === this._active) this.syncBar();
        };
        const ids = [
            window.connect('position-changed', onGeometryChanged),
            window.connect('size-changed', onGeometryChanged),
            window.connect('notify::minimized', () => {
                if (window.minimized && window === this._active)
                    this._slideEffect?.destroy();
                if (window.minimized && this._waiting?.window === window)
                    this._finishWaiting();
                onStateChanged();
            }),
            window.connect('notify::fullscreen', () => {
                this._slideEffect?.destroy();
                onStateChanged();
            }),
            window.connect('notify::title', () => {
                this._updateStripHeight(window);
                this._bar.updateTab(window);
            }),
            window.connect('notify::wm-class', () => {
                this._updateStripHeight(window);
                this._bar.updateTab(window);
            }),
            window.connect('workspace-changed', () => {
                if (window !== this._active) return;
                this._windows
                    .filter((other) => other !== window)
                    .forEach((other) => this._moveToWorkspaceOfActive(other));
                this.syncBar();
            }),
            window.connect('unmanaging', () => {
                this._slideEffect?.destroy();
                this._onUnmanaging(window);
            }),
        ];
        const tracked = ids.map((id): [GObject.Object, number] => [window, id]);
        // follow the animations of the window too
        const actor = window.get_compositor_private() as Meta.WindowActor;
        ANIMATED_PROPERTIES.forEach((name) =>
            tracked.push([
                actor,
                actor.connect(`notify::${name}`, onStateChanged),
            ]),
        );
        this._signals.set(window, tracked);
    }

    private _untrack(window: Meta.Window) {
        this._signals
            .get(window)
            ?.forEach(([object, id]) =>
                GObject.signal_handler_disconnect(object, id),
            );
        this._signals.delete(window);
        (window as ExtendedWindow).tabGroup = undefined;
    }

    private _onUnmanaging(window: Meta.Window) {
        if (this._waiting?.window === window || this._waiting?.cover === window)
            this._finishWaiting(window);
        this._untrack(window);
        const index = this._windows.indexOf(window);
        this._windows.splice(index, 1);
        if (window !== this._active) {
            if (!this._isUseful()) this.dissolve();
            else this._sync();
            return;
        }

        // the one on the left, preferably one that isn't about to be closed too
        const isClosing = (win: Meta.Window) =>
            Date.now() - (this._closing.get(win) ?? 0) < CLOSING_MS;
        const next =
            this._windows
                .slice(0, index)
                .reverse()
                .find((win) => !isClosing(win)) ??
            this._windows.slice(index).find((win) => !isClosing(win)) ??
            this._windows[index - 1] ??
            this._windows[index];
        if (!next) {
            this.dissolve(false);
            return;
        }
        // it may be closed before it was shown, when many are closed at once
        const wasMinimized = window.minimized && !this._isShowingNext;
        this._isShowingNext = !wasMinimized;
        this._bar.visible = false;
        // the closing window can't be touched, hand over its state right now...
        const closing = window as ExtendedWindow;
        const rect = this._convertRect(this._currentRect, window, next);
        (next as ExtendedWindow).assignedTile = closing.assignedTile;
        (next as ExtendedWindow).originalSize =
            closing.originalSize &&
            this._convertRect(closing.originalSize, window, next);
        this._active = next;
        this._requestedRect = rect;
        this._lastRect = rect;
        // ...and show the next tab once the window is gone
        this._owner.defer(() => {
            if (this._dissolved || this._active !== next) return;

            this._isShowingNext = false;
            if (!wasMinimized) {
                this._showAt(next, rect, null);
                next.activate(global.get_current_time());
            }
            if (!this._isUseful()) this.dissolve();
            else this._sync();
            this._owner.onGroupChanged(this);
        });
    }
}
