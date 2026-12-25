import { registerGObjectClass } from '../../utils/gjs';
import { Clutter, Gio, GLib, GObject, St } from '../../gi/ext';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { getEventCoords } from '../../utils/gnomesupport';
import { _ } from '../../translations';

/** What a click on a zone does */
export type EditorTool = 'columns' | 'rows' | 'delete';

const TOOLTIP_DELAY = 250;

/**
 * [winsnap fork] The tools of the layout editor. It floats above the zones and
 * can be dragged away. The tooltips tell the shortcuts.
 */
export default class EditorToolbar extends St.BoxLayout {
    static { registerGObjectClass(this, {
        Signals: {
            'tool-changed': {},
            layouts: {},
            cancel: {},
            save: {},
        },
        GTypeName: 'EditorToolbar',
    })};

    private readonly _path: string;
    private readonly _tools = new Map<EditorTool, St.Button>();
    private readonly _tooltip: St.BoxLayout;
    private readonly _tooltipTitle: St.Label;
    private readonly _tooltipShortcut: St.Label;
    private _tooltipTimer: number | null = null;
    private _tool: EditorTool = 'columns';
    private _isSnapping = true;
    private _grab: Clutter.Grab | null = null;
    // from the pointer to the position, while it is dragged
    private _offset: [number, number] = [0, 0];

    constructor(path: string) {
        super({ styleClass: 'layout-editor-toolbar', reactive: true });
        this._path = path;

        this._tooltip = new St.BoxLayout({
            styleClass: 'layout-editor-tooltip',
            visible: false,
        });
        this._tooltipTitle = new St.Label({
            yAlign: Clutter.ActorAlign.CENTER,
        });
        this._tooltipShortcut = new St.Label({
            styleClass: 'layout-editor-tooltip-shortcut',
            yAlign: Clutter.ActorAlign.CENTER,
        });
        this._tooltip.add_child(this._tooltipTitle);
        this._tooltip.add_child(this._tooltipShortcut);

        this._addTool(
            'columns',
            'split-columns-symbolic',
            _('Split side by side'),
            _('Click'),
        );
        this._addTool(
            'rows',
            'split-rows-symbolic',
            _('Split into top and bottom'),
            _('Ctrl + click'),
        );
        this._addTool(
            'delete',
            'delete-symbolic',
            _('Delete a zone'),
            _('Right click'),
        );
        this._addSeparator();
        const snap = this._addButton(
            'snap-symbolic',
            _('Snap to halves, thirds and other zones'),
            _('Hold Shift for the opposite'),
        );
        snap.checked = true;
        snap.connect('clicked', () => {
            this._isSnapping = !this._isSnapping;
            snap.checked = this._isSnapping;
        });
        this._addSeparator();
        this._addButton('menu-symbolic', _('All layouts'), '').connect(
            'clicked',
            () => this.emit('layouts'),
        );
        this._addButton(
            'cancel-symbolic',
            _('Discard the changes'),
            _('Esc'),
        ).connect('clicked', () => this.emit('cancel'));
        const save = this._addButton('save-symbolic', _('Save'), _('Enter'));
        save.add_style_class_name('suggested');
        save.connect('clicked', () => this.emit('save'));
        this._showTool();

        this.connect('button-press-event', (_actor, event: Clutter.Event) =>
            this._startDragging(event),
        );
        this.connect('motion-event', (_actor, event: Clutter.Event) =>
            this._drag(event),
        );
        this.connect('button-release-event', () => this._endDragging());
        this.connect('destroy', () => {
            this._endDragging();
            this._hideTooltip();
            this._tooltip.destroy();
        });

        Main.layoutManager.addChrome(this);
        Main.layoutManager.addChrome(this._tooltip);
        global.windowGroup.bind_property(
            'visible',
            this,
            'visible',
            GObject.BindingFlags.DEFAULT,
        );
        this.connect('notify::visible', () => this._hideTooltip());
    }

    public get tool(): EditorTool {
        return this._tool;
    }

    public get isSnapping(): boolean {
        return this._isSnapping;
    }

    /** At the bottom of the work area, but not over the dock */
    public placeIn(area: { x: number; y: number; width: number; height: number }) {
        const [, width] = this.get_preferred_width(-1);
        const [, height] = this.get_preferred_height(-1);
        this.set_position(
            Math.round(area.x + (area.width - width) / 2),
            Math.round(area.y + area.height * 0.88 - height),
        );
    }

    private _addTool(
        tool: EditorTool,
        icon: string,
        title: string,
        shortcut: string,
    ) {
        const button = this._addButton(icon, title, shortcut);
        this._tools.set(tool, button);
        button.connect('clicked', () => {
            this._tool = tool;
            this._showTool();
            this.emit('tool-changed');
        });
    }

    private _showTool() {
        this._tools.forEach((button, tool) => {
            button.checked = tool === this._tool;
        });
    }

    private _addSeparator() {
        this.add_child(
            new St.Widget({
                styleClass: 'layout-editor-toolbar-separator',
                yExpand: true,
            }),
        );
    }

    private _addButton(
        iconName: string,
        title: string,
        shortcut: string,
    ): St.Button {
        const button = new St.Button({
            styleClass: 'layout-editor-toolbar-button',
            // Enter saves
            canFocus: false,
            trackHover: true,
            accessibleName: title,
            child: new St.Icon({
                gicon: Gio.icon_new_for_string(
                    `${this._path}/icons/${iconName}.svg`,
                ) as never,
                iconSize: 20,
            }),
        });
        button.connect('notify::hover', () => {
            this._hideTooltip();
            if (!button.hover) return;
            this._tooltipTimer = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                TOOLTIP_DELAY,
                () => {
                    this._tooltipTimer = null;
                    this._showTooltip(button, title, shortcut);
                    return GLib.SOURCE_REMOVE;
                },
            );
        });
        this.add_child(button);
        return button;
    }

    private _showTooltip(button: St.Button, title: string, shortcut: string) {
        this._tooltipTitle.text = title;
        this._tooltipShortcut.text = shortcut;
        this._tooltipShortcut.visible = shortcut.length > 0;
        const [, width] = this._tooltip.get_preferred_width(-1);
        const [, height] = this._tooltip.get_preferred_height(-1);
        const [x] = button.get_transformed_position();
        const monitor = Main.layoutManager.findMonitorForActor(this);
        const left = monitor?.x ?? 0;
        const right = left + (monitor?.width ?? global.stage.width);
        const above = this.y - height - 8;
        this._tooltip.set_position(
            Math.round(
                Math.max(
                    left,
                    Math.min(x + (button.width - width) / 2, right - width),
                ),
            ),
            Math.round(
                above > (monitor?.y ?? 0) ? above : this.y + this.height + 8,
            ),
        );
        this._tooltip.opacity = 0;
        this._tooltip.show();
        this._tooltip.ease({
            opacity: 255,
            duration: 120,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    private _hideTooltip() {
        if (this._tooltipTimer) GLib.Source.remove(this._tooltipTimer);
        this._tooltipTimer = null;
        this._tooltip.remove_all_transitions();
        this._tooltip.hide();
    }

    private _startDragging(event: Clutter.Event): boolean {
        const target = global.stage.get_event_actor(event);
        if (!target) return Clutter.EVENT_PROPAGATE;
        const isOnButton = this.get_children().some(
            (child) => child instanceof St.Button && child.contains(target),
        );
        if (this._grab || isOnButton) return Clutter.EVENT_PROPAGATE;
        const [x, y] = getEventCoords(event);
        this._offset = [this.x - x, this.y - y];
        this._grab = global.stage.grab(this);
        return Clutter.EVENT_STOP;
    }

    private _drag(event: Clutter.Event): boolean {
        if (!this._grab) return Clutter.EVENT_PROPAGATE;
        const [x, y] = getEventCoords(event);
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor) return Clutter.EVENT_STOP;
        const clamp = (value: number, min: number, max: number) =>
            Math.round(Math.max(min, Math.min(value, max)));
        this.set_position(
            clamp(
                x + this._offset[0],
                monitor.x,
                monitor.x + monitor.width - this.width,
            ),
            clamp(
                y + this._offset[1],
                monitor.y + Main.panel.height,
                monitor.y + monitor.height - this.height,
            ),
        );
        return Clutter.EVENT_STOP;
    }

    private _endDragging(): boolean {
        if (!this._grab) return Clutter.EVENT_PROPAGATE;
        this._grab.dismiss();
        this._grab = null;
        return Clutter.EVENT_STOP;
    }
}
