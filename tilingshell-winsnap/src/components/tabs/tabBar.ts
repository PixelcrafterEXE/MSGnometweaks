import { Clutter, Gio, Meta, Pango, Shell, St } from '../../gi/ext';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { registerGObjectClass } from '../../utils/gjs';
import { isPointInsideRect, buildRectangle } from '../../utils/ui';
import { buildWindowIcon } from './favicons';
import { hasNoTitleBar } from './nativeTabs';
import TabGroup, { DropPlace } from './tabGroup';
import TabDragPreview from './tabDragPreview';
import TabSection, { buildSectionStyle } from './tabSection';
import TabStrip from './tabStrip';
import {
    LoadingTab,
    NEW_WINDOW,
    getDraggedApp,
    watchAppDrag,
} from './appDrop';
import { TabMenus } from './tabMenus';
import Settings from '../../settings/settings';
import { _ } from '../../translations';
import { widgetOrientation } from '../../utils/gnomesupport';
import { CornerFill, Corners } from './sharpCorners';
import { WindowControls, buildIconButton, makeTitleBar } from './windowControls';

const TAB_BAR_HEIGHT = 34;
const TITLE_ROW_HEIGHT = 32;
const TAB_ICON_SIZE = 16;
// the icon of a web page has an outline
const TAB_ICON_FRAME = 22;
// the names of St.ButtonMask changed in GNOME 51, the values did not
const BUTTON_PRIMARY = 1 as St.ButtonMask;
const BUTTON_MIDDLE = 2 as St.ButtonMask;
const BUTTON_SECONDARY = 4 as St.ButtonMask;
const MIN_TAB_WIDTH = 40;
const TAB_WIDTH = 240;
const ANIMATION_MS = 180;
const NUMBER_ANIMATION_MS = 120;
// how much the fingers have to move, where 1 is a step of a mouse wheel
const SCROLL_PER_TAB = 8;
// a tab is chosen if this much of the way to it was done
const MIN_PART_OF_TAB = 0.3;
const DROP_ANIMATION_MS = 150;
const DRAGGED_OPACITY = 170;
// hold a tab over another one for this long to group them
const GROUP_DELAY_MS = 600;

/** What is dragged over a bar */
interface DraggedTabs {
    windows: Meta.Window[];
    /** The one below the pointer */
    window: Meta.Window;
    /** How many of them have a visible tab */
    count: number;
    label: string;
}

/** The bar that shows where the dragged tab would be dropped */
let previewBar: TabBar | null = null;
// at least as big as the radius of the corners of the windows
const CORNER_SIZE = 18;

/** Where the window is drawn, which differs from its frame if it is animated */
function getVisibleRect(window: Meta.Window, actor: Meta.WindowActor) {
    const frame = window.get_frame_rect();
    const info = (actor as any).__animationInfo;
    // it is not drawn at its new place until the animation begins
    if (info?.frozen) return info.oldRect as typeof frame;

    const buffer = window.get_buffer_rect();
    return buildRectangle({
        x: Math.round(
            buffer.x + actor.translationX + (frame.x - buffer.x) * actor.scaleX,
        ),
        y: Math.round(
            buffer.y + actor.translationY + (frame.y - buffer.y) * actor.scaleY,
        ),
        width: Math.round(frame.width * actor.scaleX),
        height: Math.round(frame.height * actor.scaleY),
    });
}

/** An application without buttons still shows its title: do not repeat it */
function needsTitleRow(window: Meta.Window): boolean {
    return (
        Settings.TAB_BAR_TITLE_ROW &&
        (!Settings.HIDE_APP_BUTTONS || hasNoTitleBar(window))
    );
}

function isOverTabBar(actor: Clutter.Actor | null): boolean {
    for (let other = actor; other; other = other.get_parent())
        if (other instanceof TabBar) return true;
    // the place where the tab would be
    return !!actor && !!previewBar?.isDropTarget(actor);
}

function getTabBarHeight(titleRow: boolean): number {
    return (
        (TAB_BAR_HEIGHT + (titleRow ? TITLE_ROW_HEIGHT : 0)) *
        St.ThemeContext.get_for_stage(global.stage as Clutter.Stage)
            .scale_factor
    );
}

export class TabButton extends St.Button {
    static { registerGObjectClass(this) }

    public readonly window: Meta.Window;
    public readonly group: TabGroup;
    // used by the shell's drag and drop
    public _delegate: unknown;

    private readonly _label: St.Label;
    private readonly _icon: St.Bin;
    private readonly _iconSize: number;
    private readonly _minWidth: number;
    private readonly _naturalWidth: number;
    private _dropPosition: { x: number; y: number } | null = null;
    private _number: number | null = null;
    // all the tabs that are moved with this one
    private _dragged: TabButton[] = [];
    private _shown: boolean = true;
    private _timeline: Clutter.Timeline | null = null;

    constructor(group: TabGroup, window: Meta.Window) {
        super({
            styleClass: 'shell-tab',
            canFocus: false,
            trackHover: true,
            buttonMask: BUTTON_PRIMARY | BUTTON_MIDDLE | BUTTON_SECONDARY,
        });
        this.window = window;
        this.group = group;
        // every tab has the same width, whatever its title is. They do not fill
        // the bar: the empty space is there to drag the window
        const scale = St.ThemeContext.get_for_stage(
            global.stage as Clutter.Stage,
        ).scale_factor;
        this._iconSize = TAB_ICON_SIZE * scale;
        this._minWidth = MIN_TAB_WIDTH * scale;
        this._naturalWidth = TAB_WIDTH * scale;
        this.minWidth = this._minWidth;
        this.naturalWidth = this._naturalWidth;
        this._delegate = this;

        const box = new St.BoxLayout({
            styleClass: 'shell-tab-content',
            xExpand: true,
        });
        // always the same, so that the titles do not move
        this._icon = new St.Bin({
            width: TAB_ICON_FRAME * scale,
            height: TAB_ICON_FRAME * scale,
            yAlign: Clutter.ActorAlign.CENTER,
        });
        this._label = new St.Label({
            xExpand: true,
            yAlign: Clutter.ActorAlign.CENTER,
        });
        this._label.clutterText.ellipsize = Pango.EllipsizeMode.END;
        const closeButton = buildIconButton(
            'shell-tab-close',
            'window-close-symbolic',
            14,
        );
        closeButton.connect('clicked', () => group.closeWindow(window));
        box.add_child(this._icon);
        box.add_child(this._label);
        box.add_child(closeButton);
        this.set_child(box);
        this.update();

        this.connect('clicked', (_btn: St.Button, button: number) => {
            if (button === Clutter.BUTTON_MIDDLE) group.closeWindow(window);
            else if (button === Clutter.BUTTON_SECONDARY)
                group.bar.menus.openForTab(this, window);
            else {
                const modifiers = global.get_pointer()[2];
                if (modifiers & Clutter.ModifierType.SHIFT_MASK)
                    group.selectTo(window);
                else if (modifiers & Clutter.ModifierType.CONTROL_MASK)
                    group.toggleSelected(window);
                else {
                    group.clearSelection();
                    group.switchTo(window);
                }
            }
        });

        // drag a tab to reorder it, to move it into another tab bar or to
        // detach it. When the drag is aborted with ESC, "dragDrop" isn't called.
        let preview: TabDragPreview | null = null;
        const monitor = {
            dragMotion: (event: {
                targetActor: Clutter.Actor | null;
                dragActor: Clutter.Actor;
                x: number;
                y: number;
            }) => {
                const { targetActor, dragActor, x, y } = event;
                if (!targetActor || !previewBar?.isDropTarget(targetActor))
                    previewBar?.clearDropPreview();
                if (isOverTabBar(targetActor)) {
                    preview?.hide(dragActor);
                } else {
                    preview ??= this._buildDragPreview();
                    preview.showAt(
                        group.getDetachedRect(window, { x, y }),
                        { x, y },
                        dragActor,
                    );
                }
                return DND.DragMotionResult.CONTINUE;
            },
            dragDrop: (event: { clutterEvent: Clutter.Event }) => {
                const [x, y] = event.clutterEvent.get_coords();
                this._dropPosition = { x, y };
                return DND.DragDropResult.CONTINUE;
            },
        };
        const draggable = DND.makeDraggable(this, {
            dragActorOpacity: 200,
        } as any) as any;
        draggable.connect('drag-begin', () => {
            this._dropPosition = null;
            group.bar.grabOffset = this._getGrabOffset();
            this._dragged = group.bar.getTabs(group.getSelectionOf(window));
            this._dragged.forEach((tab) => tab._setDragged(true));
            DND.addDragMonitor(monitor as any);
        });
        draggable.connect('drag-cancelled', () => {
            // it was dropped out of the tab bars: do not wait for the icon to
            // go back to the tab
            if (this._dropPosition) draggable._dragActor?.destroy();
        });
        draggable.connect(
            'drag-end',
            (_draggable: unknown, _time: number, accepted: boolean) => {
                DND.removeDragMonitor(monitor as any);
                const dragged = this._dragged;
                this._dragged = [];
                dragged.forEach((tab) => tab._setDragged(false));
                // if it was accepted, keep it until the tab is really there
                if (!accepted) previewBar?.clearDropPreview();
                const position = this._dropPosition;
                this._dropPosition = null;
                const isDetached = !accepted && !!position;
                preview?.finish(isDetached);
                preview = null;
                if (isDetached)
                    group.detachAll(group.getSelectionOf(window), position);
            },
        );
        this.connect('destroy', () => {
            this._stopAnimation();
            DND.removeDragMonitor(monitor as any);
            preview?.finish(false);
            preview = null;
        });
    }

    /** From the left of the bar that the window will have */
    private _getGrabOffset(): number {
        const [x] = global.get_pointer();
        const offset = x - this.get_transformed_position()[0];
        return Math.max(0, Math.min(offset, this.width)) + 4;
    }

    private _buildDragPreview(): TabDragPreview {
        const { group, window } = this;
        return new TabDragPreview(
            window,
            group.getDetachedRect(window),
            group.getDetachedBarHeight(window),
            group.bar.styleClass,
            this,
        );
    }

    public update() {
        this._label.set_text(this.window.get_title() ?? '');
        this._icon.set_child(
            this._number === null
                ? buildWindowIcon(this.window, TAB_ICON_SIZE)
                : new St.Label({
                      styleClass: 'shell-tab-number shell-tab-icon-number',
                      text: `${this._number}`,
                      width: this._iconSize,
                      height: this._iconSize,
                      xAlign: Clutter.ActorAlign.CENTER,
                      yAlign: Clutter.ActorAlign.CENTER,
                  }),
        );
    }

    private _setDragged(dragged: boolean) {
        this._stopAnimation();
        this.opacity = dragged ? DRAGGED_OPACITY : 255;
        if (dragged) this.add_style_class_name('shell-tab-dragged');
        else this.remove_style_class_name('shell-tab-dragged');
    }

    /** Grow from nothing, or shrink and then disappear */
    public setShown(shown: boolean, animate: boolean, onDone?: () => void) {
        if (shown === this._shown && !onDone) return;

        const from = this.visible ? this.width : 0;
        this._shown = shown;
        this._stopAnimation();
        const finish = () => {
            this.minWidth = this._minWidth;
            this.naturalWidth = this._naturalWidth;
            this.opacity = 255;
            this.visible = shown;
            onDone?.();
        };
        if (
            !animate ||
            !St.Settings.get().enableAnimations
        ) {
            finish();
            return;
        }

        // the natural width can't be animated by Clutter
        const to = shown ? this._naturalWidth : 0;
        const setProgress = (progress: number) => {
            this.naturalWidth = from + (to - from) * progress;
            this.opacity = Math.round(255 * (shown ? progress : 1 - progress));
        };
        this.minWidth = 0;
        setProgress(0);
        this.visible = true;
        const timeline = new Clutter.Timeline({
            actor: this,
            duration: ANIMATION_MS,
            progressMode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        this._timeline = timeline;
        timeline.connect('new-frame', () =>
            setProgress(timeline.get_progress()),
        );
        timeline.connect('completed', () => {
            this._timeline = null;
            finish();
        });
        timeline.start();
    }

    private _stopAnimation() {
        const timeline = this._timeline;
        this._timeline = null;
        timeline?.stop();
    }

    /** Show a number instead of the icon, or the icon again if it is null */
    public setNumber(value: number | null) {
        if (value === this._number) return;
        this._number = value;
        this.update();
        const child = this._icon.get_child() as any;
        if (!child) return;
        child.set_pivot_point(0.5, 0.5);
        child.set_scale(0.4, 0.4);
        child.ease({
            scaleX: 1,
            scaleY: 1,
            duration: NUMBER_ANIMATION_MS,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
        });
    }

    public getDragActor(): Clutter.Actor {
        return buildWindowIcon(this.window, TAB_ICON_SIZE);
    }

    public getDragActorSource(): Clutter.Actor {
        return this._icon;
    }
}

/** The name of a section, before its tabs. Click to collapse them */
export class SectionChip extends St.Button {
    static { registerGObjectClass(this) }

    public readonly section: TabSection;

    constructor(group: TabGroup, section: TabSection) {
        super({
            styleClass: 'shell-tab-section',
            yAlign: Clutter.ActorAlign.CENTER,
            canFocus: false,
            buttonMask: BUTTON_PRIMARY | BUTTON_SECONDARY,
        });
        this.section = section;
        this.connect('clicked', (_btn: St.Button, button: number) => {
            if (button === Clutter.BUTTON_SECONDARY)
                group.bar.menus.openForSection(this, section);
            else group.updateSection(section, { collapsed: !section.collapsed });
        });
        this.update();
    }

    public update() {
        const { name, color, collapsed, windows } = this.section;
        const count = collapsed ? `${windows.size}` : '';
        this.set_label([name, count].filter(Boolean).join('  ') || ' ');
        this.set_style(`background-color: ${color};`);
    }
}

const isNaturalScroll = (event: Clutter.Event): boolean => {
    const isTouchpad =
        event.get_source_device()?.get_device_type() ===
        Clutter.InputDeviceType.TOUCHPAD_DEVICE;
    return new Gio.Settings({
        schema_id: `org.gnome.desktop.peripherals.${isTouchpad ? 'touchpad' : 'mouse'}`,
    }).get_boolean('natural-scroll');
};

export class TabBar extends St.BoxLayout {
    static { registerGObjectClass(this) }

    // used by the shell's drag and drop
    public _delegate: unknown;

    // fixed when created: the setting may change while the bar exists
    private readonly _ownHeight: number;
    /** Where the dragged tab was grabbed */
    public grabOffset: number = 0;

    private readonly _group: TabGroup;
    private readonly _tabsBox: St.BoxLayout;
    private readonly _strip: TabStrip;
    private readonly _title: St.Label | null;
    private readonly _interfaceSettings: Gio.Settings;
    private readonly _appMenuButton: St.Button;
    private readonly _overviewButton: St.Button;
    // fills the rounded corners of the window, below it
    private readonly _corners: St.BoxLayout;
    private readonly _bottomCorners: CornerFill;
    private _sharpCorners: Corners = [false, false, false, false];
    public readonly menus: TabMenus;
    private _showsNumbers: boolean = false;
    // the fingers are on the touchpad
    private _hold: {
        windows: Meta.Window[];
        position: number;
        direction: number;
        isSideways: boolean;
        sign: number;
    } | null = null;

    private readonly _leaving: Set<TabButton> = new Set();
    private readonly _newTabButton: St.Button;
    // the empty space after the tabs
    private readonly _dragArea: St.Widget;
    private _dropIndex: number | null = null;
    private _dropSection: TabSection | undefined = undefined;
    private _dropGhost: St.Bin | null = null;
    // the space for it among the tabs
    private _dropSpacer: St.Widget | null = null;
    // the next new tab takes the place of one that was loading
    private _replacesLoading: boolean = false;
    // the tab below the dragged one, and if they would be grouped
    private _hovered: { tab: TabButton; groups: boolean } | null = null;

    constructor(group: TabGroup) {
        super({
            styleClass: 'shell-tab-bar',
            reactive: true,
            trackHover: true,
            visible: false,
            ...widgetOrientation(true),
        });
        this._group = group;
        this._delegate = this;
        const hasTitleRow = needsTitleRow(group.active);
        this._ownHeight = getTabBarHeight(hasTitleRow);
        this.menus = new TabMenus(this, group);

        const scale = St.ThemeContext.get_for_stage(
            global.stage as Clutter.Stage,
        ).scale_factor;
        const row = new St.BoxLayout({
            styleClass: 'shell-tab-row',
            xExpand: true,
            yExpand: true,
        });
        const controls = [
            new WindowControls(group, 'left'),
            new WindowControls(group, 'right'),
        ];
        this._appMenuButton = buildIconButton(
            'shell-tab-new shell-tab-app-menu',
            'open-menu-symbolic',
            16,
        );
        this._appMenuButton.connect('clicked', () =>
            this.menus.openForApp(this._appMenuButton),
        );
        this._overviewButton = buildIconButton(
            'shell-tab-new',
            'view-grid-symbolic',
            16,
        );
        this._overviewButton.connect('clicked', () => group.showOverview());
        if (hasTitleRow) {
            // the window decorations above the tabs
            const titleRow = new St.BoxLayout({
                styleClass: 'shell-tab-title-row',
                xExpand: true,
                height: TITLE_ROW_HEIGHT * scale,
            });
            this._title = new St.Label({
                styleClass: 'shell-tab-title',
                xExpand: true,
                xAlign: Clutter.ActorAlign.CENTER,
                yAlign: Clutter.ActorAlign.CENTER,
            });
            this._title.clutterText.ellipsize = Pango.EllipsizeMode.END;
            titleRow.add_child(controls[0]);
            titleRow.add_child(this._title);
            titleRow.add_child(this._overviewButton);
            titleRow.add_child(this._appMenuButton);
            titleRow.add_child(controls[1]);
            this.add_child(titleRow);
        } else {
            this._title = null;
            row.add_child(controls[0]);
        }
        makeTitleBar(this, group);

        this._tabsBox = new St.BoxLayout({
            styleClass: 'shell-tab-list',
        });
        this._strip = new TabStrip(this._tabsBox);
        row.add_child(this._strip);

        this._newTabButton = buildIconButton(
            'shell-tab-new',
            'list-add-symbolic',
            16,
        );
        this._newTabButton.connect('clicked', () => group.openNewTab());
        row.add_child(this._newTabButton);
        this._dragArea = new St.Widget({ xExpand: true });
        row.add_child(this._dragArea);
        if (!hasTitleRow) {
            row.add_child(this._overviewButton);
            row.add_child(this._appMenuButton);
            row.add_child(controls[1]);
        }
        this.add_child(row);

        this.connect('leave-event', () => {
            const [x, y] = global.get_pointer();
            if (!this.contains_point({ x, y })) this._endHold();
            return Clutter.EVENT_PROPAGATE;
        });
        this.connect('scroll-event', (_actor, event: Clutter.Event) => {
            const source = event.get_scroll_source();
            if (
                source === Clutter.ScrollSource.FINGER ||
                source === Clutter.ScrollSource.CONTINUOUS
            ) {
                this._onFingersMoved(event);
                return Clutter.EVENT_STOP;
            }
            const { UP, DOWN, LEFT, RIGHT } = Clutter.ScrollDirection;
            const direction = event.get_scroll_direction();
            // sideways, the chosen tab follows the fingers. With natural
            // scrolling the event has the opposite direction
            const natural = isNaturalScroll(event);
            const previous = natural ? RIGHT : LEFT;
            const next = natural ? LEFT : RIGHT;
            if (direction === UP || direction === previous) {
                group.cycle(-1);
                return Clutter.EVENT_STOP;
            }
            if (direction === DOWN || direction === next) {
                group.cycle(1);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._corners = new St.BoxLayout({ visible: false, reactive: false });
        const cornerSize = CORNER_SIZE * scale;
        [Clutter.ActorAlign.START, Clutter.ActorAlign.END].forEach((xAlign) =>
            this._corners.add_child(
                new St.Widget({
                    styleClass: 'shell-tab-bar-corner',
                    width: cornerSize,
                    height: cornerSize,
                    xExpand: true,
                    xAlign,
                }),
            ),
        );

        this._bottomCorners = new CornerFill(cornerSize);

        // follow the light/dark style of the applications
        this._interfaceSettings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.interface',
        });
        const styleId = this._interfaceSettings.connect(
            'changed::color-scheme',
            () => this._updateStyle(),
        );
        this._updateStyle();

        // stay in the windows' group, so that other windows can cover the bar
        global.windowGroup.add_child(this._bottomCorners);
        global.windowGroup.add_child(this._corners);
        global.windowGroup.add_child(this);
        // needed on X11 only, to receive pointer events. The default parameters
        // are the right ones, and GNOME 51 dropped "affectsInputRegion"
        Main.layoutManager.trackChrome(this);

        this.connect('destroy', () => {
            if (previewBar === this) previewBar = null;
            this._dropGhost?.destroy();
            this._dropGhost = null;
            this._interfaceSettings.disconnect(styleId);
            this.menus.destroy();
            this._corners.destroy();
            this._bottomCorners.release();
            this._bottomCorners.destroy();
        });
    }

    /** The highlight follows the fingers, and can be held between two tabs */
    private _onFingersMoved(event: Clutter.Event) {
        // the shell makes up the steps of a wheel too
        if (event.get_scroll_direction() !== Clutter.ScrollDirection.SMOOTH)
            return;
        const [dx, dy] = event.get_scroll_delta();
        const windows = this._group.shownWindows;
        if ((dx !== 0 || dy !== 0) && windows.length > 1) {
            this._hold ??= {
                windows,
                position: windows.indexOf(this._group.active),
                direction: 0,
                isSideways: Math.abs(dx) > Math.abs(dy),
                sign: isNaturalScroll(event) ? -1 : 1,
            };
            const hold = this._hold;
            const delta = hold.isSideways ? dx * hold.sign : dy;
            if (delta !== 0) {
                hold.direction = Math.sign(delta);
                hold.position = Math.max(
                    0,
                    Math.min(
                        hold.position + delta / SCROLL_PER_TAB,
                        windows.length - 1,
                    ),
                );
                this._showHold();
            }
        }
        if (event.get_scroll_finish_flags() !== Clutter.ScrollFinishFlags.NONE)
            this._endHold();
    }

    private _showHold() {
        const { position, windows } = this._hold!;
        const [from, to] = [Math.floor(position), Math.ceil(position)].map(
            (index) => this._tabs.find((tab) => tab.window === windows[index]),
        );
        if (!from || !to) return;
        this._strip.holdBetween(from, to, position - Math.floor(position));
        const nearest = this._group.getSection(windows[Math.round(position)]);
        this._strip.setStyle(
            nearest ? buildSectionStyle(nearest.color, 0.45) : null,
        );
        this._group.holdAt(position);
    }

    /** Choose the tab that the user was moving to */
    private _endHold(isCancelled: boolean = false) {
        const hold = this._hold;
        if (!hold) return;
        this._hold = null;
        const { position, direction, windows } = hold;
        const index =
            direction > 0
                ? Math.floor(position + 1 - MIN_PART_OF_TAB)
                : Math.ceil(position - 1 + MIN_PART_OF_TAB);
        this._strip.release();
        this._group.releaseAt(isCancelled ? null : windows[index]);
        this._styleTabs((window) => this._group.getSection(window));
    }

    public openSectionMenu(section: TabSection) {
        const chip = this._chips.find((other) => other.section === section);
        if (chip) this.menus.openForSection(chip, section);
    }

    /** The corners that are not round, e.g. next to another window */
    public set sharpCorners(corners: Corners) {
        if (corners.every((isSharp, i) => isSharp === this._sharpCorners[i]))
            return;
        this._sharpCorners = corners;
        ['sharp-left', 'sharp-right'].forEach((name, i) => {
            if (corners[i]) this.add_style_class_name(name);
            else this.remove_style_class_name(name);
        });
        this.syncPosition();
    }

    private _updateStyle() {
        const dark =
            this._interfaceSettings.get_string('color-scheme') === 'prefer-dark';
        [this, ...this._corners.get_children()].forEach((actor) => {
            const widget = actor as St.Widget;
            if (dark) widget.remove_style_class_name('light');
            else widget.add_style_class_name('light');
        });
    }

    /** The space that the bar needs above a tab, the active one by default */
    public getHeightAbove(window: Meta.Window = this._group.active): number {
        return Math.max(
            0,
            this._ownHeight - this._group.getStripHeight(window),
        );
    }

    /** The space that it takes above the active window */
    public get barHeight(): number {
        return this.getHeightAbove();
    }

    /** Its real height: it may cover the top of the active window */
    public get fullHeight(): number {
        return (
            this.barHeight + this._group.getStripHeight(this._group.active)
        );
    }

    /** Without those that are disappearing */
    private get _tabs(): TabButton[] {
        return this._tabsBox
            .get_children()
            .filter((child) => child instanceof TabButton)
            .filter((tab) => !this._leaving.has(tab));
    }

    private get _chips(): SectionChip[] {
        return this._tabsBox
            .get_children()
            .filter((child) => child instanceof SectionChip);
    }

    public getTabs(windows: Meta.Window[]): TabButton[] {
        return this._tabs.filter((tab) => windows.includes(tab.window));
    }

    /** Create, remove and reorder the tabs to match the windows of the group */
    public syncTabs() {
        // it may be about tabs that are gone
        this._endHold(true);
        const { windows, active, sections, selection } = this._group;
        // not when the bar is created
        const animate = this.visible && this._tabs.length > 0;
        this._tabs
            .filter((tab) => !windows.includes(tab.window))
            .forEach((tab) => {
                this._leaving.add(tab);
                tab.reactive = false;
                tab.setShown(false, animate, () => {
                    this._leaving.delete(tab);
                    tab.destroy();
                });
            });
        this._chips
            .filter((chip) => !sections.includes(chip.section))
            .forEach((chip) => chip.destroy());
        // those that are disappearing keep their place among the others
        let index = 0;
        const skipLeaving = () => {
            const child = () => this._tabsBox.get_child_at_index(index);
            while (this._leaving.has(child() as TabButton)) index++;
        };
        let previous: TabSection | undefined;
        windows.forEach((window) => {
            skipLeaving();
            const section = this._group.getSection(window);
            if (section && section !== previous) {
                let chip = this._chips.find((c) => c.section === section);
                if (chip) {
                    chip.update();
                } else {
                    chip = new SectionChip(this._group, section);
                    this._tabsBox.add_child(chip);
                }
                this._tabsBox.set_child_at_index(chip, index++);
            }
            previous = section;
            let tab = this._tabs.find((other) => other.window === window);
            if (!tab) {
                tab = new TabButton(this._group, window);
                this._tabsBox.add_child(tab);
                const isReplacing = this._replacesLoading;
                this._replacesLoading = false;
                if (animate && !isReplacing && this._group.isShown(window)) {
                    tab.setShown(false, false);
                    tab.setShown(true, true);
                }
            }
            this._tabsBox.set_child_at_index(tab, index++);
            tab.setShown(this._group.isShown(window), animate);
            if (window === active) this._strip.setActive(tab, animate);
            if (window === active) tab.add_style_pseudo_class('checked');
            else tab.remove_style_pseudo_class('checked');
            if (selection.includes(window))
                tab.add_style_class_name('shell-tab-selected');
            else tab.remove_style_class_name('shell-tab-selected');
        });
        this._styleTabs((window) => this._group.getSection(window));
        this._title?.set_text(active.get_title() ?? '');
        const isOnlyHandle = hasNoTitleBar(active) && !this._title;
        this._dragArea.styleClass = isOnlyHandle ? 'shell-tab-drag-area' : '';
        this._appMenuButton.visible = hasNoTitleBar(active);
        this._overviewButton.visible = windows.length > 1;
        this._syncNumbers();
    }

    /** Give the tabs the color of their section, or of the one they'd be in */
    private _styleTabs(
        getSection: (_window: Meta.Window) => TabSection | undefined,
    ) {
        this._tabs.forEach((tab) => {
            const color = getSection(tab.window)?.color;
            tab.set_style(color ? buildSectionStyle(color, 0.3) : null);
            if (tab.window === this._group.active)
                this._strip.setStyle(
                    color ? buildSectionStyle(color, 0.45) : null,
                );
        });
    }

    /** Number the tabs, as long as they can be chosen with a digit */
    public set showsNumbers(value: boolean) {
        if (value === this._showsNumbers) return;
        this._showsNumbers = value;
        this._syncNumbers();
    }

    private _syncNumbers() {
        const shown = this._group.shownWindows;
        this._tabs.forEach((tab) => {
            const index = shown.indexOf(tab.window);
            tab.setNumber(
                this._showsNumbers && index !== -1 && index < 9
                    ? index + 1
                    : null,
            );
        });
    }

    public updateTab(window: Meta.Window) {
        this._tabs.find((tab) => tab.window === window)?.update();
        if (window === this._group.active)
            this._title?.set_text(window.get_title() ?? '');
    }

    /** Place the bar on top of the active window */
    public syncPosition() {
        const window = this._group.active;
        const actor = window.get_compositor_private() as Meta.WindowActor;
        const visible =
            !!actor &&
            !window.minimized &&
            !window.is_fullscreen() &&
            !window.maximizedVertically &&
            window.located_on_workspace(
                global.workspaceManager.get_active_workspace(),
            );
        this.visible = visible;
        // the corners of the window are below the bar if it covers the top of it
        const isAbove = this.fullHeight === this.barHeight;
        this._corners.visible = visible && isAbove;
        this._group.onBarMoved();
        if (!visible) {
            this._bottomCorners.visible = false;
            this._bottomCorners.release();
            return;
        }

        const { waitingRect } = this._group;
        const { x, y, width } = waitingRect ?? getVisibleRect(window, actor);
        const height = this.barHeight;
        this.set_position(x, y - height);
        this.set_size(width, this.fullHeight);
        this._corners.set_position(x, y);
        this._corners.set_width(width);
        // wait for the end of the other animations (e.g. unminimize) instead of
        // being squeezed with the window
        const scaled = actor.scaleX !== 1 || actor.scaleY !== 1;
        if (waitingRect) this.opacity = 255;
        else
            this.opacity =
                scaled && !(actor as any).__animationInfo ? 0 : actor.opacity;
        this._corners.opacity = this.opacity;
        // the picture of the window would not fit while it is animated
        this._bottomCorners.visible =
            (this._sharpCorners[2] || this._sharpCorners[3]) &&
            !waitingRect &&
            !scaled &&
            actor.translationX === 0 &&
            actor.translationY === 0;
        if (this._bottomCorners.visible) {
            this._bottomCorners.opacity = actor.opacity;
            this._bottomCorners.follow(
                actor,
                window.get_frame_rect(),
                this._sharpCorners,
            );
        } else {
            this._bottomCorners.release();
        }

        const parent = this.get_parent();
        if (!parent || actor.get_parent() !== parent) return;
        // called for every frame of an animation: restack only if needed
        if (actor.get_next_sibling() !== this)
            parent.set_child_above_sibling(this, actor);
        if (actor.get_previous_sibling() !== this._corners)
            parent.set_child_below_sibling(this._corners, actor);
        if (this._corners.get_previous_sibling() !== this._bottomCorners)
            parent.set_child_below_sibling(this._bottomCorners, this._corners);
    }

    public contains_point(point: { x: number; y: number }): boolean {
        const [x, y] = this.get_transformed_position();
        return (
            this.visible &&
            isPointInsideRect(
                point,
                buildRectangle({ x, y, width: this.width, height: this.height }),
            )
        );
    }

    // drag and drop of tabs
    public handleDragOver(
        source: unknown,
        _actor: Clutter.Actor,
        x: number,
    ): DND.DragMotionResult {
        const app = getDraggedApp(source);
        if (app) {
            watchAppDrag(
                source,
                (target) => {
                    if (!target || !previewBar?.isDropTarget(target))
                        previewBar?.clearDropPreview();
                },
                () => previewBar?.clearDropPreview(),
            );
            this._previewDrop(
                {
                    windows: [NEW_WINDOW],
                    window: NEW_WINDOW,
                    count: 1,
                    label: app.get_name(),
                },
                x,
            );
            return DND.DragMotionResult.COPY_DROP;
        }
        if (!(source instanceof TabButton)) return DND.DragMotionResult.CONTINUE;

        this._hover(source, x);
        if (!this._hovered?.groups)
            this._previewDrop(this._describe(source), x);
        return DND.DragMotionResult.MOVE_DROP;
    }

    public acceptDrop(
        source: unknown,
        _actor: Clutter.Actor,
        x: number,
    ): boolean {
        const app = getDraggedApp(source);
        if (app) {
            const place = this._getDropPlace(x);
            this._group.defer(() => {
                this.clearDropPreview(false);
                this._group.openApp(app, place);
            });
            return true;
        }
        if (!(source instanceof TabButton)) return false;

        if (this._hovered?.groups)
            this._group.dropTabOnto(source.window, this._hovered.tab.window);
        else this._group.dropTab(source.window, this._getDropPlace(x));
        // the tab is moved later, then the preview is not needed anymore
        this._group.defer(() => this.clearDropPreview(false));
        return true;
    }

    /**
     * The dragged tab takes the place of the one below the pointer. The places
     * are the ones without the preview, or else it would move them endlessly.
     */
    private _getDropPlace(x: number): DropPlace {
        const start =
            this._tabsBox.get_transformed_position()[0] -
            this.get_transformed_position()[0];
        const tabs = this._tabs;
        const index = tabs.findIndex(
            (tab) => tab.visible && x < start + tab.x + tab.width,
        );
        if (index === -1) return { index: tabs.length, position: 1 };
        const tab = tabs[index];
        const position = (x - start - tab.x) / tab.width;
        return { index, position: Math.max(0, position) };
    }

    /** Group two tabs when one is held over the middle of the other */
    private _hover(source: TabButton, x: number) {
        const moving = source.group.getSelectionOf(source.window);
        const start =
            this._tabsBox.get_transformed_position()[0] -
            this.get_transformed_position()[0];
        const tab = this._tabs.find(
            (other) =>
                !moving.includes(other.window) &&
                other.visible &&
                Math.abs(x - start - other.x - other.width / 2) <
                    other.width / 4,
        );
        if (tab === this._hovered?.tab) return;

        this._stopHovering();
        if (!tab) return;
        // they are together already
        const section = this._group.getSection(tab.window);
        if (section && moving.every((window) => section.windows.has(window)))
            return;
        const hovered = { tab, groups: false };
        this._hovered = hovered;
        this._group.defer(() => {
            if (this._hovered !== hovered) return;
            // back to their places: it isn't moved, but added to this one
            this.clearDropPreview();
            previewBar = this;
            this._hovered = { tab, groups: true };
            tab.add_style_class_name('shell-tab-group-target');
        }, GROUP_DELAY_MS);
    }

    private _stopHovering() {
        const hovered = this._hovered;
        this._hovered = null;
        if (hovered?.groups && this._tabs.includes(hovered.tab))
            hovered.tab.remove_style_class_name('shell-tab-group-target');
    }

    private get _scale(): number {
        return St.ThemeContext.get_for_stage(global.stage as Clutter.Stage)
            .scale_factor;
    }

    private _describe(source: TabButton): DraggedTabs {
        const windows = source.group.getSelectionOf(source.window);
        return {
            windows,
            window: source.window,
            count: source.group.bar
                .getTabs(windows)
                .filter((tab) => tab.visible).length,
            label:
                windows.length > 1
                    ? `${windows.length} ${_('tabs')}`
                    : (source.window.get_title() ?? ''),
        };
    }

    /** Show that a window is about to be a tab at that place */
    public addLoadingTab(app: Shell.App, before: Meta.Window | null): St.Widget {
        const loading = new LoadingTab(
            app,
            TAB_ICON_SIZE,
            MIN_TAB_WIDTH * this._scale,
            TAB_WIDTH * this._scale,
        );
        const tab = this._tabs.find((other) => other.window === before);
        if (tab) this._tabsBox.insert_child_below(loading, tab);
        else this._tabsBox.add_child(loading);
        return loading;
    }

    /** @param isReplaced if its window becomes a tab right now */
    public removeLoadingTab(loading: St.Widget, isReplaced: boolean) {
        loading.destroy();
        this._replacesLoading = isReplaced;
    }

    private _previewDrop(dragged: DraggedTabs, x: number) {
        this._makeSpace(dragged);
        this._showDropPreview(dragged, this._getDropPlace(x));
    }

    /**
     * Tabs from another bar need space: the others shrink if the bar is full,
     * like they will after the drop. The places are the ones after that.
     */
    private _makeSpace({ window, count }: DraggedTabs) {
        if (this._dropSpacer || this._group.windows.includes(window)) return;
        const spacing = this._tabsBox.get_theme_node().get_length('spacing');
        const spacer = new St.Widget({
            minWidth: count * (MIN_TAB_WIDTH * this._scale + spacing) - spacing,
            naturalWidth: count * (TAB_WIDTH * this._scale + spacing) - spacing,
        });
        this._changeInPlace(() => this._tabsBox.add_child(spacer));
        this._dropSpacer = spacer;
    }

    /** Move the tabs aside, to show where the dragged one would be */
    private _showDropPreview(dragged: DraggedTabs, place: DropPlace) {
        if (previewBar !== this) previewBar?.clearDropPreview();
        previewBar = this;
        const { windows: moving } = dragged;
        // where everything will be after the drop
        const { windows, sections } = this._group.planMove(
            moving,
            dragged.window,
            place,
        );
        const section = sections.get(dragged.window);
        if (this._dropIndex === place.index && this._dropSection === section)
            return;
        this._dropIndex = place.index;
        this._dropSection = section;

        const tabs = this._tabs;
        const spacing = this._tabsBox
            .get_theme_node()
            .get_length('spacing');
        const isForeign = !this._group.windows.includes(dragged.window);
        const width = this._dropSpacer?.width ?? 0;
        const space = width + spacing;
        const first = this._tabsBox.get_children().find((child) => child.visible);
        let end = first ? first.x - first.marginLeft : 0;
        // the place of the tabs that come from another bar
        let x = -1;
        const placed = new Set<Clutter.Actor>();
        const add = (child: Clutter.Actor) => {
            placed.add(child);
            end += child.marginLeft;
            this._slide(child, end - child.x);
            end += child.width + child.marginRight + spacing;
        };
        windows.forEach((window) => {
            const chip = this._chips.find(
                (other) => other.section === sections.get(window),
            );
            if (chip && !placed.has(chip)) add(chip);
            const tab = tabs.find((other) => other.window === window);
            const loading = tab?.get_previous_sibling();
            if (loading instanceof LoadingTab) add(loading);
            if (tab?.visible) add(tab);
            if (!tab && x === -1) {
                x = end;
                end += space;
            }
        });
        this._tabsBox
            .get_children()
            .filter((child) => child instanceof LoadingTab)
            .forEach((child) => !placed.has(child) && add(child));
        this._styleTabs((window) => sections.get(window));
        if (!isForeign) return;

        // it comes from another bar
        this._slide(this._newTabButton, 0);
        const [left, top] = this._tabsBox.get_transformed_position();
        const isNew = !this._dropGhost;
        this._dropGhost ??= new St.Bin({
            styleClass: 'shell-tab-drop-ghost',
            reactive: false,
            height: this._tabsBox.height,
            child: new St.Label({
                text: dragged.label,
                xExpand: true,
                xAlign: Clutter.ActorAlign.START,
                yAlign: Clutter.ActorAlign.CENTER,
            }),
        });
        const ghost = this._dropGhost;
        if (isNew) {
            // it is below the pointer, not the bar: pass everything on
            const getOffset = () =>
                ghost.get_transformed_position()[0] -
                this.get_transformed_position()[0];
            (ghost as any)._delegate = {
                handleDragOver: (
                    dragged: unknown,
                    actor: Clutter.Actor,
                    x: number,
                ) => this.handleDragOver(dragged, actor, x + getOffset()),
                acceptDrop: (
                    dragged: unknown,
                    actor: Clutter.Actor,
                    x: number,
                ) => this.acceptDrop(dragged, actor, x + getOffset()),
            };
            ghost.set_position(left + x, top);
            ghost.opacity = 0;
            global.windowGroup.insert_child_above(ghost, this);
        }
        // it stays inside of the bar, even if there is no space left
        const available = this.x + this.width - left - x;
        ghost.width = Math.max(0, Math.min(width, available));
        ghost.set_style(
            section
                ? `${buildSectionStyle(section.color, 0.45)} border: 1px solid ${section.color};`
                : null,
        );
        (ghost as any).ease({
            x: left + x,
            opacity: 255,
            duration: DROP_ANIMATION_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    /** The drop preview is on top of the bar, but isn't one of its children */
    public isDropTarget(actor: Clutter.Actor): boolean {
        return this.contains(actor) || !!this._dropGhost?.contains(actor);
    }

    public clearDropPreview(animate: boolean = true) {
        if (previewBar === this) previewBar = null;
        this._stopHovering();
        this._dropGhost?.destroy();
        this._dropGhost = null;
        if (this._dropIndex === null) return;

        this._dropIndex = null;
        this._dropSection = undefined;
        this._styleTabs((window) => this._group.getSection(window));
        const spacer = this._dropSpacer;
        if (spacer) this._changeInPlace(() => spacer.destroy());
        this._dropSpacer = null;
        [...this._tabsBox.get_children(), this._newTabButton].forEach((child) =>
            this._slide(child, 0, animate),
        );
    }

    /** Change the layout, but leave everything where it is seen for now */
    private _changeInPlace(change: () => void) {
        const getX = (actor: Clutter.Actor) => actor.get_allocation_box().x1;
        const places = [
            ...this._tabsBox.get_children(),
            this._newTabButton as Clutter.Actor,
        ]
            .filter((actor) => actor !== this._dropSpacer && actor.visible)
            .map((actor) => ({
                actor,
                x: getX(actor) + actor.translationX,
            }));
        change();
        // only this one knows that the layout is outdated
        this._tabsBox.get_allocation_box();
        places
            .filter(({ actor }) => actor.get_parent())
            .forEach(({ actor, x }) => {
                actor.remove_transition('translation-x');
                actor.translationX = x - getX(actor);
            });
    }

    private _slide(
        actor: Clutter.Actor,
        translationX: number,
        animate: boolean = true,
    ) {
        actor.remove_transition('translation-x');
        if (!animate) {
            actor.translationX = translationX;
            return;
        }
        if (actor.translationX === translationX) return;
        (actor as any).ease({
            translationX,
            duration: DROP_ANIMATION_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }
}
