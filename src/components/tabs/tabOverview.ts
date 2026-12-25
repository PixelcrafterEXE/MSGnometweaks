import { Clutter, Meta, Pango, Shell, St } from '../../gi/ext';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { _ } from '../../translations';
import SignalHandling from '../../utils/signalHandling';
import { widgetOrientation } from '../../utils/gnomesupport';
import ExtendedWindow from '../tilingsystem/extendedWindow';
import { getAppOf } from './nativeTabs';
import TabGroup from './tabGroup';
import SectionArea, { AREA_OPACITY, Rect } from './sectionArea';
import { TabMenus } from './tabMenus';
import TabSection from './tabSection';
import { buildIconButton } from './windowControls';

const { SHIFT_MASK, CONTROL_MASK } = Clutter.ModifierType;
const { ONE: BUTTON_PRIMARY, THREE: BUTTON_SECONDARY } = St.ButtonMask;
const FADE_MS = 150;
const ZOOM_MS = 220;
const CARD_DELAY_MS = 18;
const PADDING = 24;
const SPACING = 16;
export const CARD_PADDING = 8;
export const TITLE_HEIGHT = 28;
const SECTION_NAME_HEIGHT = 26;
// the other windows, to drop tabs onto them
const OTHERS_HEIGHT = 116;
const OTHERS_WIDTH = 150;
// of a card, at both sides: the tab is placed there instead of grouped with it
const CARD_EDGE = 0.25;
const DRAG_WIDTH = 220;
const DRAG_OFFSET = 12;
const DRAGGED_OPACITY = 90;
const AREA_OPACITY_DROP = 150;
const MIN_SIZE = { width: 560, height: 380 };
// the same as the hot corner of the shell
const PRESSURE_THRESHOLD = 100;
const PRESSURE_TIMEOUT = 1000;

/** What happens if the dragged tabs are dropped */
type Drop =
    | { type: 'window'; window: Meta.Window; rect: Rect }
    | { type: 'place'; window: Meta.Window; after: boolean; rect: Rect }
    | { type: 'create'; window: Meta.Window; rect: Rect }
    | { type: 'join'; section: TabSection }
    | { type: 'leave' };

const contains = (rect: Rect, x: number, y: number) =>
    x >= rect.x &&
    x < rect.x + rect.width &&
    y >= rect.y &&
    y < rect.y + rect.height;

/** The thumbnail of a window, without its shadow. It may be minimized */
function buildThumbnail(
    window: Meta.Window,
    rect: { width: number; height: number },
    width: number,
    height: number,
): Clutter.Actor {
    const scale = Math.min(width / rect.width, height / rect.height, 1);
    const thumbnail = new St.Widget({
        width: Math.round(rect.width * scale),
        height: Math.round(rect.height * scale),
        clipToAllocation: true,
        xAlign: Clutter.ActorAlign.CENTER,
        yAlign: Clutter.ActorAlign.CENTER,
        xExpand: true,
        yExpand: true,
    });
    const clone = new Clutter.Clone({
        source: window.get_compositor_private() as Meta.WindowActor,
    });
    thumbnail.add_child(clone);
    const fill = () => {
        const frame = window.get_frame_rect();
        const buffer = window.get_buffer_rect();
        if (frame.width <= 0 || frame.height <= 0) return;
        const scaleX = thumbnail.width / frame.width;
        const scaleY = thumbnail.height / frame.height;
        clone.set_size(buffer.width * scaleX, buffer.height * scaleY);
        clone.set_position(
            (buffer.x - frame.x) * scaleX,
            (buffer.y - frame.y) * scaleY,
        );
    };
    fill();
    // the application needs some time to draw it again
    const id = window.connect('size-changed', fill);
    thumbnail.connect('destroy', () => window.disconnect(id));
    return thumbnail;
}

/** The thumbnail of a tab with its title and a button to close it */
export function buildTabCard(
    group: TabGroup,
    window: Meta.Window,
    index: number | null,
    size: { width: number; height: number },
    onChosen: () => void,
    onMenu?: (_card: St.Button) => void,
): St.Button {
    const card = new St.Button({
        styleClass: 'shell-tab-card',
        buttonMask: BUTTON_PRIMARY | BUTTON_SECONDARY,
        canFocus: true,
        trackHover: true,
    });
    if (window === group.active) card.add_style_pseudo_class('checked');
    const content = new St.BoxLayout({
        xExpand: true,
        yExpand: true,
        ...widgetOrientation(true),
    });
    const titleRow = new St.BoxLayout({
        styleClass: 'shell-tab-card-title',
        xExpand: true,
    });
    const section = group.getSection(window);
    if (index !== null && index < 9) {
        titleRow.add_child(
            new St.Label({
                styleClass: 'shell-tab-number',
                text: `${index + 1}`,
                style: section
                    ? `background-color: ${section.color}; color: #000000;`
                    : null,
                yAlign: Clutter.ActorAlign.CENTER,
            }),
        );
    }
    const icon = getAppOf(window)?.create_icon_texture(16);
    if (icon) titleRow.add_child(icon);
    const title = new St.Label({
        text: window.get_title() ?? '',
        xExpand: true,
        yAlign: Clutter.ActorAlign.CENTER,
    });
    title.clutterText.ellipsize = Pango.EllipsizeMode.END;
    titleRow.add_child(title);
    if (onMenu) {
        const menuButton = buildIconButton(
            'shell-tab-close',
            'view-more-symbolic',
            14,
        );
        menuButton.connect('clicked', () => onMenu(card));
        titleRow.add_child(menuButton);
    }
    const closeButton = buildIconButton(
        'shell-tab-close',
        'window-close-symbolic',
        14,
    );
    closeButton.connect('clicked', () => group.closeWindow(window));
    titleRow.add_child(closeButton);
    content.add_child(titleRow);
    // all the tabs have the size of the active one, even if they were hidden
    // when it was resized
    const rect = group.matchSize(window);
    content.add_child(buildThumbnail(window, rect, size.width, size.height));
    card.set_child(content);
    card.connect('clicked', (_card: St.Button, button: number) => {
        if (button !== Clutter.BUTTON_SECONDARY) onChosen();
        else onMenu?.(card);
    });
    return card;
}

/** Shows the tabs of a window as thumbnails, over the window itself */
export default class TabOverview {
    private readonly _getFocusedGroup: () => TabGroup | null;
    private readonly _isAlive: (_group: TabGroup) => boolean;
    private _group: TabGroup | null = null;
    private _overlay: St.Widget | null = null;
    // in the order of the tabs
    private _cards: St.Widget[] = [];
    private _names: Map<TabSection, St.Widget> = new Map();
    private _menus: TabMenus | null = null;
    // the menus point to it: everything else is built again when something changes
    private _menuSource: St.Widget | null = null;
    // still on the screen, until its animation ends
    private _closing: St.Widget | null = null;
    private _grab: any = null;
    // one tab, or the same as the selection of the group
    private _selected: Set<Meta.Window> = new Set();
    private readonly _getOthers: (_window: Meta.Window) => Meta.Window[];
    private readonly _sendTabs: (
        _windows: Meta.Window[],
        _target: Meta.Window,
    ) => void;

    private _others: { window: Meta.Window; item: St.Widget }[] = [];
    private _areas: { section: TabSection; area: St.Widget; rows: Rect[] }[] =
        [];

    private _dragged: Meta.Window[] = [];
    // something changed during the drag
    private _isStale: boolean = false;
    private _indicator: St.Widget | null = null;

    constructor(
        getFocusedGroup: () => TabGroup | null,
        isAlive: (_group: TabGroup) => boolean,
        // the ones that can take the tabs of this one, topmost first
        getOthers: (_window: Meta.Window) => Meta.Window[],
        sendTabs: (_windows: Meta.Window[], _target: Meta.Window) => void,
    ) {
        this._getOthers = getOthers;
        this._sendTabs = sendTabs;
        this._getFocusedGroup = getFocusedGroup;
        this._isAlive = isAlive;
    }

    public toggle(group: TabGroup | null = this._getFocusedGroup()) {
        if (this._group) this.close();
        else if (group) this._open(group);
    }

    /** The tabs may have changed while they are shown */
    public sync() {
        if (!this._group) return;
        if (!this._isAlive(this._group)) this.close();
        // the dragged card must not be destroyed
        else if (this._dragged.length > 0) this._isStale = true;
        else this._build();
    }

    /** The overview isn't used anymore, but may still be animated */
    private _release() {
        const overlay = this._overlay;
        if (this._group && this._isAlive(this._group))
            this._group.clearSelection();
        this._selected.clear();
        this._dragged = [];
        this._isStale = false;
        this._indicator = null;
        this._menus?.destroy();
        this._menus = null;
        this._group = null;
        this._overlay = null;
        if (this._grab) Main.popModal(this._grab);
        this._grab = null;
        if (!overlay) return;

        overlay.reactive = false;
        global.focus_manager.remove_group(overlay);
        this._closing?.destroy();
        this._closing = overlay;
        overlay.connect('destroy', () => {
            if (this._closing === overlay) this._closing = null;
        });
    }

    public close(animate: boolean = true) {
        const overlay = this._overlay;
        this._release();
        if (!animate) this._closing?.destroy();
        if (!overlay) return;

        if (!animate) return;
        (overlay as any).ease({
            opacity: 0,
            duration: FADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => overlay.destroy(),
        });
    }

    private _open(group: TabGroup) {
        const { active } = group;
        if (active.minimized || active.is_fullscreen()) return;

        // it covers everything, to be closed by a click anywhere else
        const overlay = new St.Widget({ reactive: true, opacity: 0 });
        overlay.set_size(global.screenWidth, global.screenHeight);
        Main.uiGroup.add_child(overlay);
        const grab = Main.pushModal(overlay, {
            actionMode: Shell.ActionMode.POPUP,
        });
        // GNOME 51 always grabs
        const state = (grab as any).get_seat_state?.();
        if (state === Clutter.GrabState?.NONE && state !== undefined) {
            Main.popModal(grab);
            overlay.destroy();
            return;
        }

        this._grab = grab;
        this._group = group;
        this._overlay = overlay;
        global.focus_manager.add_group(overlay);
        this._menuSource = new St.Widget({ reactive: false });
        overlay.add_child(this._menuSource);
        this._menus = new TabMenus(overlay, group, (section) => {
            // the group was just created
            this._build();
            this._openSectionMenu(section);
        });
        (overlay as any)._delegate = {
            handleDragOver: (
                _source: unknown,
                _actor: unknown,
                x: number,
                y: number,
            ) => {
                const drop = this._findDrop(x, y);
                this._showDrop(drop);
                return drop
                    ? DND.DragMotionResult.MOVE_DROP
                    : DND.DragMotionResult.NO_DROP;
            },
            acceptDrop: (
                _source: unknown,
                _actor: unknown,
                x: number,
                y: number,
            ) => this._drop(this._findDrop(x, y)),
        };
        overlay.connect('button-release-event', () => {
            if (this._selected.size > 0) this._setSelected(new Set());
            else this.close();
            return Clutter.EVENT_STOP;
        });
        overlay.connect('key-press-event', (_actor, event: Clutter.Event) =>
            this._onKeyPressed(event.get_key_symbol(), event.get_state()),
        );
        this._build();
        this._animateCards();
        (overlay as any).ease({
            opacity: 255,
            duration: FADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    /** The active tab shrinks from the whole window, the others pop up */
    private _animateCards() {
        const panel = this._overlay?.get_first_child();
        const active = this._group?.active;
        if (!panel || !active) return;

        const frame = active.get_frame_rect();
        this._cards.forEach((actor, index) => {
            const card = actor as any;
            const position = panel.get_children().indexOf(actor);
            const isActive = this._group?.windows[index] === active;
            const [x, y] = [panel.x + card.x, panel.y + card.y];
            card.set_pivot_point(0.5, 0.5);
            if (isActive) {
                // above the others only during the animation: the order is the
                // one of the Tab key too
                panel.set_child_above_sibling(card, null);
                const scale = frame.width / card.width;
                card.set_scale(scale, scale);
                card.translationX = frame.x + frame.width / 2 - x - card.width / 2;
                card.translationY =
                    frame.y + frame.height / 2 - y - card.height / 2;
            } else {
                card.set_scale(0.85, 0.85);
                card.opacity = 0;
            }
            card.ease({
                scale_x: 1,
                scale_y: 1,
                translation_x: 0,
                translation_y: 0,
                opacity: 255,
                delay: isActive ? 0 : Math.min(index, 8) * CARD_DELAY_MS,
                duration: ZOOM_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onStopped: () => {
                    if (isActive && card.get_parent() === panel)
                        panel.set_child_at_index(card, position);
                },
            });
        });
    }

    private _onKeyPressed(symbol: number, state: Clutter.ModifierType): boolean {
        // Shift may still be held from selecting the tabs
        const isCapital = symbol >= Clutter.KEY_A && symbol <= Clutter.KEY_Z;
        const key = isCapital
            ? symbol + Clutter.KEY_a - Clutter.KEY_A
            : symbol;
        const group = this._group;
        if (key === Clutter.KEY_Escape) {
            if (this._selected.size > 0) this._setSelected(new Set());
            else this.close();
            return Clutter.EVENT_STOP;
        }
        if (group && this._selected.size > 0 && state & CONTROL_MASK) {
            const windows = this._sort(this._selected);
            if (key === Clutter.KEY_w) {
                windows.forEach((window) => group.closeWindow(window));
                return Clutter.EVENT_STOP;
            }
            if (key === Clutter.KEY_g) {
                this._createSection(windows);
                return Clutter.EVENT_STOP;
            }
        }
        const digit = key - Clutter.KEY_1;
        const window = this._group?.windows[digit];
        if (digit >= 0 && digit < 9 && window) {
            this._choose(window);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    /** In the order of the tabs */
    private _sort(windows: Set<Meta.Window>): Meta.Window[] {
        return this._group?.windows.filter((win) => windows.has(win)) ?? [];
    }

    private _onCardClicked(window: Meta.Window) {
        const [, , modifiers] = global.get_pointer();
        if (!(modifiers & (SHIFT_MASK | CONTROL_MASK))) {
            this._choose(window);
            return;
        }
        const selected = new Set(this._selected);
        if (!selected.delete(window)) selected.add(window);
        this._setSelected(selected);
    }

    private _setSelected(selected: Set<Meta.Window>) {
        this._selected = selected;
        this._showSelected();
        // for the menu. It has no selection of a single tab
        this._group?.setSelection(selected);
    }

    private _showSelected() {
        this._cards.forEach((card, index) => {
            const window = this._group?.windows[index];
            if (window && this._selected.has(window))
                card.add_style_pseudo_class('selected');
            else card.remove_style_pseudo_class('selected');
        });
    }

    private _createSection(windows: Meta.Window[]) {
        const group = this._group;
        if (!group) return;
        this._selected.clear();
        const section = group.createSectionOf(windows);
        group.clearSelection();
        // ask for its name
        group.defer(() => {
            if (this._group !== group) return;
            this._build();
            this._openSectionMenu(section);
        });
    }

    // ---- drag and drop

    private _makeDraggable(card: St.Widget, window: Meta.Window) {
        (card as any)._delegate = {
            getDragActor: () => this._buildDragActor(window),
            getDragActorSource: () => card,
        };
        const draggable = DND.makeDraggable(card as any, {
            dragActorOpacity: 220,
        } as any) as any;
        draggable.connect('drag-begin', () => {
            this._dragged = this._getDragged(window);
            this._cards.forEach((other, index) => {
                const win = this._group?.windows[index];
                if (!win || !this._dragged.includes(win)) return;
                other.remove_all_transitions();
                other.opacity = DRAGGED_OPACITY;
            });
        });
        draggable.connect('drag-end', () => {
            // it was closed in the meantime
            if (this._dragged.length === 0) return;
            this._dragged = [];
            this._showDrop(null);
            this._cards.forEach((other) => (other.opacity = 255));
            if (!this._isStale) return;
            this._isStale = false;
            const group = this._group;
            // the card is still used by the drag
            group?.defer(() => {
                if (this._group === group) this.sync();
            });
        });
    }

    private _getDragged(window: Meta.Window): Meta.Window[] {
        return this._selected.has(window) ? this._sort(this._selected) : [window];
    }

    /** The dragged cards, one behind the other */
    private _buildDragActor(window: Meta.Window): Clutter.Actor {
        const group = this._group;
        const actor = new St.Widget();
        const windows = this._getDragged(window);
        const shown = [window, ...windows.filter((win) => win !== window)]
            .slice(0, 3)
            .reverse();
        shown.forEach((win, index) => {
            const card = this._cards[group?.windows.indexOf(win) ?? -1];
            if (!card) return;
            const scale = Math.min(1, DRAG_WIDTH / card.width);
            const clone = new Clutter.Clone({ source: card });
            clone.set_size(card.width * scale, card.height * scale);
            const offset = (shown.length - 1 - index) * DRAG_OFFSET;
            clone.set_position(offset, offset);
            actor.add_child(clone);
        });
        if (windows.length > 1) {
            actor.add_child(
                new St.Label({
                    styleClass: 'shell-tab-overview-count',
                    text: `${windows.length}`,
                }),
            );
        }
        return actor;
    }

    private _findDrop(x: number, y: number): Drop | null {
        const group = this._group;
        const panel = this._overlay?.get_first_child();
        const moved = this._dragged;
        if (!group || !panel || moved.length === 0) return null;

        const [px, py] = [x - panel.x, y - panel.y];
        if (!contains(panel, x, y)) {
            // a window that can be seen next to the overview
            const seen = this._getOthers(group.active).find((win) =>
                contains(win.get_frame_rect(), x, y),
            );
            if (!seen) return null;
            const frame = seen.get_frame_rect();
            const rect = {
                x: frame.x - panel.x,
                y: frame.y - panel.y,
                width: frame.width,
                height: frame.height,
            };
            return { type: 'window', window: seen, rect };
        }

        const other = this._others.find(({ item }) => contains(item, px, py));
        if (other)
            return { type: 'window', window: other.window, rect: other.item };

        // the space between two cards belongs to them
        const margin = SPACING / 2;
        const index = this._cards.findIndex((card) =>
            contains(
                {
                    x: card.x - margin,
                    y: card.y,
                    width: card.width + 2 * margin,
                    height: card.height,
                },
                px,
                py,
            ),
        );
        const window = group.windows[index];
        if (window) {
            if (moved.includes(window)) return null;
            const card = this._cards[index];
            const position = (px - card.x) / card.width;
            const section = group.getSection(window);
            const isOwn =
                !!section && moved.every((win) => section.windows.has(win));
            if (isOwn || position < CARD_EDGE || position > 1 - CARD_EDGE)
                return {
                    type: 'place',
                    window,
                    after: position > 0.5,
                    rect: card,
                };
            return section
                ? { type: 'join', section }
                : { type: 'create', window, rect: card };
        }

        const area = this._areas.find(({ rows }) =>
            rows.some((row) => contains(row, px, py)),
        );
        if (area) {
            const { section } = area;
            return moved.every((win) => section.windows.has(win))
                ? null
                : { type: 'join', section };
        }
        return moved.some((win) => group.getSection(win))
            ? { type: 'leave' }
            : null;
    }

    private _showDrop(drop: Drop | null) {
        const panel = this._overlay?.get_first_child();
        if (!panel) return;
        this._areas.forEach(({ section, area }) => {
            const isTarget = drop?.type === 'join' && drop.section === section;
            area.opacity = isTarget ? AREA_OPACITY_DROP : AREA_OPACITY;
        });
        if (!drop || !('rect' in drop)) {
            this._indicator?.hide();
            return;
        }
        if (!this._indicator) {
            this._indicator = new St.Widget({ reactive: false });
            panel.add_child(this._indicator);
        }
        const { x, y, width, height } = drop.rect;
        if (drop.type === 'place') {
            // a line between the cards
            const thickness = 4;
            const at = drop.after ? x + width + SPACING / 2 : x - SPACING / 2;
            this._indicator.styleClass = 'shell-tab-overview-line';
            this._indicator.set_position(Math.round(at - thickness / 2), y);
            this._indicator.set_size(thickness, height);
        } else {
            this._indicator.styleClass = 'shell-tab-overview-drop';
            this._indicator.set_position(x, y);
            this._indicator.set_size(width, height);
        }
        this._indicator.show();
    }

    private _drop(drop: Drop | null): boolean {
        const group = this._group;
        const windows = this._dragged;
        if (!group || !drop) return false;

        // the cards can't be destroyed before the drag is completed
        group.defer(() => {
            this._selected.clear();
            switch (drop.type) {
                case 'window':
                    group.clearSelection();
                    this._sendTabs(windows, drop.window);
                    return;
                case 'create':
                    this._createSection([drop.window, ...windows]);
                    return;
                case 'place':
                    group.moveNextTo(windows, drop.window, drop.after);
                    break;
                case 'join':
                    windows.forEach((win) =>
                        group.joinSection(win, drop.section),
                    );
                    break;
                case 'leave':
                    windows.forEach((win) => group.leaveSection(win));
                    break;
            }
            group.clearSelection();
        });
        return true;
    }

    private _choose(window: Meta.Window) {
        const group = this._group;
        const overlay = this._overlay;
        const card = this._cards[group?.windows.indexOf(window) ?? -1];
        if (!group || !overlay || !card) {
            this.close();
            group?.switchTo(window);
            return;
        }
        const frame = group.matchSize(window);
        this._release();
        // it is below the overview until the card has the same size
        group.switchTo(window);
        this._zoomInto(overlay, card, frame);
    }

    /** The reverse of the opening animation */
    private _zoomInto(
        overlay: St.Widget,
        actor: Clutter.Actor,
        frame: { x: number; y: number; width: number; height: number },
    ) {
        const panel = overlay.get_first_child()!;
        const card = actor as any;
        const options = {
            duration: ZOOM_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        };
        panel.get_children().forEach((other) => {
            if (other === actor) return;
            other.remove_all_transitions();
            (other as any).ease({ ...options, opacity: 0 });
        });
        // the thumbnail has to cover the window, not the card around it
        const thumbnail = card.get_child().get_last_child();
        const [cardX, cardY] = card.get_transformed_position();
        const [thumbX, thumbY] = thumbnail.get_transformed_position();
        const [thumbWidth] = thumbnail.get_transformed_size();
        const pivotX = (thumbX - cardX) / card.width;
        const pivotY = (thumbY - cardY) / card.height;
        card.remove_all_transitions();
        panel.set_child_above_sibling(card, null);
        card.set_pivot_point(pivotX, pivotY);
        const scale = frame.width / thumbWidth;
        card.ease({
            ...options,
            // with names like scaleX the shell doesn't wait for the end
            scale_x: scale,
            scale_y: scale,
            translation_x: frame.x - thumbX,
            translation_y: frame.y - thumbY,
            onStopped: () =>
                (overlay as any).ease({
                    opacity: 0,
                    duration: FADE_MS / 2,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onStopped: () => overlay.destroy(),
                }),
        });
    }

    private _build() {
        const group = this._group;
        const overlay = this._overlay;
        if (!group || !overlay) return;

        const scale = St.ThemeContext.get_for_stage(
            global.stage as Clutter.Stage,
        ).scale_factor;
        const area = this._getArea(group, scale);
        overlay
            .get_children()
            .filter((child) => child !== this._menuSource)
            .forEach((child) => child.destroy());
        const panel = new St.Widget({
            styleClass: 'shell-tab-overview',
            reactive: true,
        });
        panel.set_position(area.x, area.y);
        panel.set_size(area.width, area.height);
        overlay.insert_child_at_index(panel, 0);
        this._indicator = null;
        // a menu or a shortcut may have ended the selection
        const { selection } = group;
        if (selection.length > 1) this._selected = new Set(selection);
        else if (this._selected.size > 1) this._selected.clear();
        this._selected.forEach((window) => {
            if (!group.windows.includes(window)) this._selected.delete(window);
        });
        const othersHeight = this._addOthers(group, panel, area, scale);
        const cardsHeight = area.height - othersHeight;

        // as many columns as needed to have the biggest thumbnails
        const { windows, active } = group;
        const nameHeight = group.sections.length
            ? SECTION_NAME_HEIGHT * scale
            : 0;
        const padding = PADDING * scale;
        const spacing = SPACING * scale;
        const cardExtra = (2 * CARD_PADDING + TITLE_HEIGHT) * scale;
        const extra = cardExtra + nameHeight;
        const frame = active.get_frame_rect();
        const ratio = frame.width / frame.height;
        let best = { columns: 1, width: 0 };
        for (let columns = 1; columns <= windows.length; columns++) {
            const rows = Math.ceil(windows.length / columns);
            const cellWidth =
                (area.width - 2 * padding - (columns - 1) * spacing) / columns;
            const cellHeight =
                (cardsHeight - 2 * padding - (rows - 1) * spacing) / rows;
            const width = Math.min(
                cellWidth - 2 * CARD_PADDING * scale,
                (cellHeight - extra) * ratio,
            );
            if (width > best.width) best = { columns, width };
        }
        const thumbWidth = Math.max(32, Math.floor(best.width));
        const thumbHeight = Math.max(24, Math.floor(best.width / ratio));
        const cardWidth = thumbWidth + 2 * CARD_PADDING * scale;
        const cardHeight = thumbHeight + cardExtra;
        const rowHeight = cardHeight + nameHeight;
        const rows = Math.ceil(windows.length / best.columns);
        const top =
            (cardsHeight - rows * rowHeight - (rows - 1) * spacing) / 2;

        const cards: St.Widget[] = [];
        windows.forEach((window, index) => {
            const row = Math.floor(index / best.columns);
            const inRow = Math.min(
                best.columns,
                windows.length - row * best.columns,
            );
            const left =
                (area.width - inRow * cardWidth - (inRow - 1) * spacing) / 2;
            const card = buildTabCard(group, window, index, { width: thumbWidth, height: thumbHeight }, () => this._onCardClicked(window),
                (source) =>
                    this._menus?.openForTab(
                        this._placeMenuSource(source),
                        window,
                    ),
            );
            card.set_position(
                Math.round(
                    left + (index % best.columns) * (cardWidth + spacing),
                ),
                Math.round(top + nameHeight + row * (rowHeight + spacing)),
            );
            card.set_size(cardWidth, cardHeight);
            panel.add_child(card);
            this._makeDraggable(card, window);
            cards.push(card);
            if (window === active && !this._menus?.isOpen)
                card.grab_key_focus();
        });
        this._cards = cards;
        this._showSelected();
        this._addSections(
            group,
            panel,
            spacing / 2 - scale,
            nameHeight,
            scale,
        );
    }

    /**
     * The other windows, below the tabs.
     * @returns the height that they need
     */
    private _addOthers(
        group: TabGroup,
        panel: St.Widget,
        area: { width: number; height: number },
        scale: number,
    ): number {
        const [width, height] = [OTHERS_WIDTH * scale, OTHERS_HEIGHT * scale];
        const spacing = SPACING * scale;
        const available = area.width - 2 * PADDING * scale;
        const count = Math.floor((available + spacing) / (width + spacing));
        const windows = this._getOthers(group.active).slice(0, count);
        this._others = [];
        if (windows.length === 0) return 0;

        const rowWidth = windows.length * (width + spacing) - spacing;
        const left = Math.round((area.width - rowWidth) / 2);
        const y = area.height - height - (PADDING * scale) / 2;
        const line = new St.Widget({ styleClass: 'shell-tab-overview-others' });
        line.set_position(PADDING * scale, y - spacing / 2);
        line.set_size(available, scale);
        panel.add_child(line);
        windows.forEach((window, index) => {
            const content = new St.BoxLayout({
                xExpand: true,
                yExpand: true,
                ...widgetOrientation(true),
            });
            const padding = 2 * CARD_PADDING * scale;
            content.add_child(
                buildThumbnail(
                    window,
                    window.get_frame_rect(),
                    width - padding,
                    height - padding - TITLE_HEIGHT * scale,
                ),
            );
            const tabs = (window as ExtendedWindow).tabGroup?.windows.length ?? 1;
            const title = new St.Label({
                text: `${tabs > 1 ? `(${tabs}) ` : ''}${window.get_title() ?? ''}`,
                xAlign: Clutter.ActorAlign.CENTER,
            });
            title.clutterText.ellipsize = Pango.EllipsizeMode.END;
            content.add_child(title);
            const item = new St.Button({
                styleClass: 'shell-tab-card',
                child: content,
                canFocus: true,
                trackHover: true,
            });
            item.connect('clicked', () => {
                this.close();
                window.activate(global.get_current_time());
            });
            item.set_position(left + index * (width + spacing), Math.round(y));
            item.set_size(width, height);
            panel.add_child(item);
            this._others.push({ window, item });
        });
        return height + (PADDING * scale) / 2;
    }

    /** A colored area behind the tabs of each section, with its name */
    private _addSections(
        group: TabGroup,
        panel: St.Widget,
        margin: number,
        nameHeight: number,
        scale: number,
    ) {
        this._names.clear();
        this._areas = [];
        group.sections.forEach((section) => {
            const cards = this._cards.filter((_card, index) =>
                section.windows.has(group.windows[index]),
            );
            if (cards.length === 0) return;
            const rows = [...new Set(cards.map((card) => card.y))].map((y) => {
                const inRow = cards.filter((card) => card.y === y);
                const first = inRow[0];
                const last = inRow[inRow.length - 1];
                return {
                    x: first.x - margin,
                    y: y - nameHeight,
                    width: last.x + last.width - first.x + 2 * margin,
                    height: first.height + nameHeight + margin,
                };
            });
            const area = new SectionArea(rows, section.color, scale);
            panel.insert_child_at_index(area, 0);
            this._areas.push({ section, area, rows });

            const label = new St.Label({
                text: section.name || _('Unnamed group'),
            });
            label.clutterText.ellipsize = Pango.EllipsizeMode.END;
            const name = new St.Button({
                child: label,
                styleClass: 'shell-tab-overview-section-name',
                style: `background-color: ${section.color};`,
                canFocus: true,
                buttonMask: BUTTON_PRIMARY | BUTTON_SECONDARY,
            });
            name.connect('clicked', () => this._openSectionMenu(section));
            panel.insert_child_above(name, area);
            const width = Math.min(
                name.get_preferred_width(-1)[1],
                rows[0].width - 2 * margin,
            );
            const height = name.get_preferred_height(-1)[1];
            name.set_size(width, height);
            name.set_position(
                cards[0].x,
                Math.round(rows[0].y + (nameHeight - height) / 2),
            );
            this._names.set(section, name);
        });
    }

    /** The menu stays open while what it changes is built again */
    private _placeMenuSource(target: St.Widget): St.Widget {
        const source = this._menuSource!;
        const [x, y] = target.get_transformed_position();
        source.set_position(x, y);
        source.set_size(target.width, Math.min(target.height, TITLE_HEIGHT));
        return source;
    }

    private _openSectionMenu(section: TabSection) {
        const name = this._names.get(section);
        if (name)
            this._menus?.openForSection(this._placeMenuSource(name), section);
    }

    /** The place of the window and its bar, enlarged if it is too small */
    private _getArea(group: TabGroup, scale: number) {
        const frame = group.active.get_frame_rect();
        const workArea = group.active.get_work_area_current_monitor();
        const bar = group.bar.barHeight;
        const width = Math.min(
            workArea.width,
            Math.max(frame.width, MIN_SIZE.width * scale),
        );
        const height = Math.min(
            workArea.height,
            Math.max(frame.height + bar, MIN_SIZE.height * scale),
        );
        const clamp = (value: number, min: number, max: number) =>
            Math.max(min, Math.min(value, max));
        return {
            x: clamp(
                frame.x + (frame.width - width) / 2,
                workArea.x,
                workArea.x + workArea.width - width,
            ),
            y: clamp(
                frame.y - bar,
                workArea.y,
                workArea.y + workArea.height - height,
            ),
            width,
            height,
        };
    }
}

/** Push the pointer into the top right corner of a monitor, to do something */
export class TopRightCorner {
    private readonly _callback: () => void;
    private readonly _signals: SignalHandling = new SignalHandling();
    private _pressure: any = null;
    private _barriers: Meta.Barrier[] = [];

    constructor(callback: () => void) {
        this._callback = callback;
        this._signals.connect(Main.layoutManager, 'hot-corners-changed', () =>
            this._update(),
        );
        this._signals.connect(Main.layoutManager, 'monitors-changed', () =>
            this._update(),
        );
        // the shell creates its barrier again when the panel changes
        this._signals.connect(
            Main.layoutManager.panelBox,
            'notify::height',
            () => this._update(),
        );
        this._update();
    }

    public destroy() {
        this._signals.disconnect();
        this._clear();
    }

    private _clear() {
        this._pressure?.destroy();
        this._pressure = null;
        this._barriers.forEach((barrier) => barrier.destroy());
        this._barriers = [];
    }

    private _update() {
        this._clear();
        this._pressure = new (Layout as any).PressureBarrier(
            PRESSURE_THRESHOLD,
            PRESSURE_TIMEOUT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.POPUP,
        );
        this._pressure.connect('trigger', this._callback);

        const { monitors, panelBox } = Main.layoutManager;
        const size = Math.max(1, panelBox.height);
        monitors.forEach((monitor) => {
            const x = monitor.x + monitor.width;
            const { y } = monitor;
            // the pointer has to be able to go to the next monitor
            const continues = monitors.some(
                (other) =>
                    other !== monitor &&
                    ((other.x === x &&
                        other.y <= y &&
                        other.y + other.height > y) ||
                        (other.y + other.height === y &&
                            other.x < x &&
                            other.x + other.width >= x)),
            );
            if (continues) return;

            const { NEGATIVE_X, POSITIVE_Y } = Meta.BarrierDirection;
            // there is one at the end of the panel already. Only one of two
            // barriers in the same place is hit by the pointer
            const existing =
                monitor === Main.layoutManager.primaryMonitor
                    ? (Main.layoutManager as any)._rightPanelBarrier
                    : null;
            if (existing) this._pressure.addBarrier(existing);
            const vertical = [x, x, y, y + size, NEGATIVE_X] as const;
            [
                ...(existing ? [] : [vertical]),
                [x - size, x, y, y, POSITIVE_Y] as const,
            ].forEach(([x1, x2, y1, y2, directions]) => {
                const barrier = new Meta.Barrier({
                    backend: (global as any).backend,
                    x1,
                    x2,
                    y1,
                    y2,
                    directions,
                } as any);
                this._pressure.addBarrier(barrier);
                this._barriers.push(barrier);
            });
        });
    }
}
