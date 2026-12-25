import { Clutter, GLib, Meta, St } from '../../gi/ext';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import TabGroup from './tabGroup';
import { buildTabCard, CARD_PADDING, TITLE_HEIGHT } from './tabOverview';

const OPEN_DELAY_MS = 300;
const CLOSE_DELAY_MS = 300;
const FADE_MS = 120;
const THUMBNAIL = { width: 220, height: 140 };
const PADDING = 10;
const SPACING = 8;
const DISTANCE = 8;

/** The tabs of a group, shown while the pointer is on its icon in the dock */
export default class DockPreview {
    private readonly _dash: any;
    private _panel: St.BoxLayout | null = null;
    private _source: St.Widget | null = null;
    private _group: TabGroup | null = null;
    private _timeoutId: number = 0;

    constructor(dash: any) {
        this._dash = dash;
    }

    public get isOpen(): boolean {
        return this._panel !== null;
    }

    public onHover(source: St.Widget, group: TabGroup, onOpen: () => void) {
        if (source.hover) {
            // already open for another icon: no need to wait
            const delay = this.isOpen ? 0 : OPEN_DELAY_MS;
            this._schedule(delay, () => {
                if (!source.hover) return;
                onOpen();
                if (this._group !== group) this._open(source, group);
            });
        } else if (this._panel) {
            this._closeLater();
        } else {
            this._cancel();
        }
    }

    /** The tabs may have changed */
    public sync(groups: TabGroup[]) {
        if (!this._panel || !this._group) return;
        if (groups.includes(this._group)) this._build();
        else this.close();
    }

    public close(animate: boolean = true) {
        this._cancel();
        const panel = this._panel;
        this._panel = null;
        this._source = null;
        this._group = null;
        if (!panel) return;

        // let the dock hide again
        this._dash.requiresVisibility = false;
        if (!animate) {
            panel.destroy();
            return;
        }
        panel.reactive = false;
        (panel as any).ease({
            opacity: 0,
            duration: FADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => panel.destroy(),
        });
    }

    public destroy() {
        this.close(false);
    }

    private _cancel() {
        if (this._timeoutId) GLib.Source.remove(this._timeoutId);
        this._timeoutId = 0;
    }

    private _schedule(delay: number, callback: () => void) {
        this._cancel();
        this._timeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            delay,
            () => {
                this._timeoutId = 0;
                callback();
                return GLib.SOURCE_REMOVE;
            },
        );
    }

    private _closeLater() {
        this._schedule(CLOSE_DELAY_MS, () => {
            // the card below the pointer may have been destroyed
            this._panel?.sync_hover();
            this._source?.sync_hover();
            if (!this._panel?.hover && !this._source?.hover) this.close();
        });
    }

    private _open(source: St.Widget, group: TabGroup) {
        this.close(false);
        const panel = new St.BoxLayout({
            styleClass: 'shell-tab-overview shell-tab-dock-preview',
            reactive: true,
            trackHover: true,
            opacity: 0,
        });
        this._panel = panel;
        this._source = source;
        this._group = group;
        this._dash.requiresVisibility = true;
        panel.connect('notify::hover', () => {
            if (this._panel !== panel) return;
            if (panel.hover) this._cancel();
            else this._closeLater();
        });
        let sourceAlive = true;
        const destroyId = source.connect('destroy', () => {
            sourceAlive = false;
            if (this._source === source) this.close(false);
        });
        panel.connect('destroy', () => {
            if (sourceAlive) source.disconnect(destroyId);
        });
        Main.layoutManager.addTopChrome(panel);
        this._build();
        (panel as any).ease({
            opacity: 255,
            duration: FADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    private _build() {
        const [panel, source, group] = [this._panel, this._source, this._group];
        if (!panel || !source || !group) return;

        const scale = St.ThemeContext.get_for_stage(
            global.stage as Clutter.Stage,
        ).scale_factor;
        const monitor =
            Main.layoutManager.findMonitorForActor(source) ??
            Main.layoutManager.primaryMonitor!;
        const { windows } = group;
        // smaller thumbnails if there are many
        const available =
            (monitor.width / scale - 2 * PADDING - 2 * DISTANCE) /
            windows.length;
        const ratio = Math.min(
            1,
            (available - SPACING - 2 * CARD_PADDING) / THUMBNAIL.width,
        );
        const width = Math.max(48, Math.floor(THUMBNAIL.width * ratio)) * scale;
        const height =
            Math.max(32, Math.floor(THUMBNAIL.height * ratio)) * scale;

        // do not shrink while it is open: the pointer, that has just closed a tab,
        // would be outside of it
        const previousWidth = panel.width;
        panel.set_width(-1);
        panel.destroy_all_children();
        windows.forEach((window: Meta.Window) => {
            const card = buildTabCard(
                group,
                window,
                null,
                { width, height },
                () => {
                    this.close();
                    group.switchTo(window);
                    Main.activateWindow(window);
                },
            );
            card.set_size(
                width + 2 * CARD_PADDING * scale,
                height + (2 * CARD_PADDING + TITLE_HEIGHT) * scale,
            );
            panel.add_child(card);
        });

        // next to the icon, away from the edge of the screen
        const [, naturalWidth] = panel.get_preferred_width(-1);
        const panelWidth = Math.max(previousWidth, naturalWidth);
        panel.set_width(panelWidth);
        const [, panelHeight] = panel.get_preferred_height(-1);
        const [x, y] = source.get_transformed_position();
        const [w, h] = source.get_transformed_size();
        const distance = DISTANCE * scale;
        let left = x + (w - panelWidth) / 2;
        let top = y + (h - panelHeight) / 2;
        switch (this._dash._position ?? St.Side.BOTTOM) {
            case St.Side.TOP:
                top = y + h + distance;
                break;
            case St.Side.LEFT:
                left = x + w + distance;
                break;
            case St.Side.RIGHT:
                left = x - panelWidth - distance;
                break;
            default:
                top = y - panelHeight - distance;
        }
        const clamp = (value: number, min: number, max: number) =>
            Math.round(Math.max(min, Math.min(value, max)));
        panel.set_position(
            clamp(
                left,
                monitor.x + distance,
                monitor.x + monitor.width - panelWidth - distance,
            ),
            clamp(
                top,
                monitor.y + distance,
                monitor.y + monitor.height - panelHeight - distance,
            ),
        );
    }
}
