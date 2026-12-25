import { Clutter, Meta, Pango, Shell, St } from '../../gi/ext';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import { registerGObjectClass } from '../../utils/gjs';

const PULSE_MS = 700;

/** Stands for the window that a dragged application will open */
export const NEW_WINDOW = {} as Meta.Window;

/** The application of an icon that is dragged from the dock */
export function getDraggedApp(source: unknown): Shell.App | null {
    const app = (source as { app?: unknown } | null)?.app;
    return app instanceof Shell.App ? app : null;
}

let watched: unknown = null;

/** The icon isn't ours: find out when it leaves the bar, or is dropped */
export function watchAppDrag(
    source: any,
    onMotion: (_target: Clutter.Actor | null) => void,
    onCancelled: () => void,
) {
    if (watched === source) return;
    const draggable = source._draggable;
    if (!draggable) return;
    watched = source;
    const monitor = {
        dragMotion: (event: { targetActor: Clutter.Actor | null }) => {
            onMotion(event.targetActor);
            return DND.DragMotionResult.CONTINUE;
        },
    };
    DND.addDragMonitor(monitor as any);
    const id = draggable.connect(
        'drag-end',
        (_draggable: unknown, _time: number, accepted: boolean) => {
            draggable.disconnect(id);
            DND.removeDragMonitor(monitor as any);
            watched = null;
            if (!accepted) onCancelled();
        },
    );
}

/** Keeps the place of a tab until the window of the application is there */
export class LoadingTab extends St.Bin {
    static { registerGObjectClass(this) }

    constructor(
        app: Shell.App,
        iconSize: number,
        minWidth: number,
        naturalWidth: number,
    ) {
        super({
            styleClass: 'shell-tab shell-tab-loading',
            minWidth,
            naturalWidth,
            clipToAllocation: true,
        });
        const box = new St.BoxLayout({
            styleClass: 'shell-tab-content',
            xExpand: true,
        });
        const icon = app.create_icon_texture(iconSize);
        icon.yAlign = Clutter.ActorAlign.CENTER;
        box.add_child(icon);
        const label = new St.Label({
            text: app.get_name(),
            xExpand: true,
            yAlign: Clutter.ActorAlign.CENTER,
        });
        label.clutterText.ellipsize = Pango.EllipsizeMode.END;
        box.add_child(label);
        this.set_child(box);
        this.opacity = 255;
        (this as any).ease({
            opacity: 140,
            duration: PULSE_MS,
            mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
            repeatCount: -1,
            autoReverse: true,
        });
    }
}
