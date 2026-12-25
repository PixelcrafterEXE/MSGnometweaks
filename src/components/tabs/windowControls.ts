import { Clutter, Meta, St } from '../../gi/ext';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { registerGObjectClass } from '../../utils/gjs';
import TabGroup from './tabGroup';
import AppButtons from './appButtons';

const DRAG_THRESHOLD = 8;
const DOUBLE_CLICK_MS = 400;

const BUTTONS: { [name: string]: [string, (_group: TabGroup) => void] } = {
    minimize: ['window-minimize-symbolic', (group) => group.minimize()],
    maximize: ['window-maximize-symbolic', (group) => group.onMaximized()],
    close: ['window-close-symbolic', (group) => group.closeAll()],
};

/** The size is set on the icon, otherwise the button grows beyond the bar */
export function buildIconButton(
    styleClass: string,
    iconName: string,
    iconSize: number,
): St.Button {
    const button = new St.Button({
        styleClass,
        xAlign: Clutter.ActorAlign.CENTER,
        yAlign: Clutter.ActorAlign.CENTER,
        canFocus: false,
    });
    button.set_child(new St.Icon({ iconName, iconSize }));
    return button;
}

export type ControlsSide = 'left' | 'right';

/** Minimize, maximize and close buttons, as chosen in the system settings */
export class WindowControls extends St.BoxLayout {
    static { registerGObjectClass(this) }

    constructor(group: TabGroup, side: ControlsSide) {
        super({
            styleClass: 'shell-tab-controls',
            yAlign: Clutter.ActorAlign.CENTER,
        });
        const [left, right] = AppButtons.getLayout().split(':');
        ((side === 'left' ? left : right) ?? '').split(',').forEach((name) => {
            const button = BUTTONS[name.trim()];
            if (!button) return;

            const [iconName, callback] = button;
            const actor = buildIconButton(
                `shell-tab-control ${name.trim()}`,
                iconName,
                14,
            );
            actor.connect('clicked', () => callback(group));
            this.add_child(actor);
        });
        this.visible = this.get_n_children() > 0;
    }
}

/** True if the event is for a button inside the title bar */
function isOnButton(titleBar: Clutter.Actor, event: Clutter.Event): boolean {
    let actor: Clutter.Actor | null = (
        global.stage as Clutter.Stage
    ).get_event_actor(event);
    while (actor && actor !== titleBar) {
        if (actor instanceof St.Button) return true;
        actor = actor.get_parent();
    }
    return false;
}

/**
 * Make an actor behave like a title bar: drag to move the window, double click
 * to maximize it and right click to open its menu.
 */
export function makeTitleBar(actor: Clutter.Actor, group: TabGroup) {
    let pressed: { x: number; y: number } | null = null;
    let lastClick = 0;

    actor.connect('button-press-event', (_actor, event: Clutter.Event) => {
        if (isOnButton(actor, event)) return Clutter.EVENT_PROPAGATE;

        const [x, y] = event.get_coords();
        if (event.get_button() === Clutter.BUTTON_SECONDARY) {
            (Main.wm as any)._windowMenuManager.showWindowMenuForWindow(
                group.active,
                Meta.WindowMenuType.WM,
                { x, y, width: 0, height: 0 },
            );
            return Clutter.EVENT_STOP;
        }
        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;

        const now = Date.now();
        if (now - lastClick < DOUBLE_CLICK_MS) {
            lastClick = 0;
            pressed = null;
            group.onMaximized();
            return Clutter.EVENT_STOP;
        }
        lastClick = now;
        pressed = { x, y };
        group.active.activate(event.get_time());
        return Clutter.EVENT_STOP;
    });
    actor.connect('button-release-event', () => {
        pressed = null;
        return Clutter.EVENT_PROPAGATE;
    });

    // begin to move the window only if the pointer moves, since a grab would
    // swallow the double click
    const onMotion = (_actor: Clutter.Actor, event: Clutter.Event) => {
        if (!pressed) return Clutter.EVENT_PROPAGATE;
        if (!(event.get_state() & Clutter.ModifierType.BUTTON1_MASK)) {
            pressed = null;
            return Clutter.EVENT_PROPAGATE;
        }
        const [x, y] = event.get_coords();
        if (Math.hypot(x - pressed.x, y - pressed.y) < DRAG_THRESHOLD)
            return Clutter.EVENT_PROPAGATE;

        const { y: startY } = pressed;
        pressed = null;
        lastClick = 0;
        group.beginMove(event, startY);
        return Clutter.EVENT_STOP;
    };
    actor.connect('motion-event', onMotion);
    actor.connect('leave-event', onMotion);
}
