import { Clutter, GLib, Meta, Mtk } from '../gi/ext';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// [winsnap fork] running rect enforcers, so a new snap cancels the previous one
const enforcers = new WeakMap<
    Meta.Window,
    { stop: () => void; rect: Mtk.Rectangle }
>();

/** Where the window is about to be, if it was asked to move just now */
export function getEnforcedRect(window: Meta.Window): Mtk.Rectangle | null {
    return enforcers.get(window)?.rect.copy() ?? null;
}

/**
 * Must be called before the window is moved somewhere else: it would be moved
 * back at once.
 */
export function releaseRect(window: Meta.Window) {
    enforcers.get(window)?.stop();
}

/** Where the window is seen: it may be on its way to another place */
function getVisibleRect(
    window: Meta.Window,
    actor: Clutter.Actor,
): Mtk.Rectangle {
    const rect = window.get_frame_rect().copy();
    const { scaleX, scaleY, translationX, translationY } = actor;
    if (scaleX === 1 && scaleY === 1 && !translationX && !translationY)
        return rect;
    // the shadow is around the frame, and the actor is scaled with it
    const buffer = window.get_buffer_rect();
    const [left, top] = [rect.x - buffer.x, rect.y - buffer.y];
    rect.x = Math.round(buffer.x + translationX + left * scaleX);
    rect.y = Math.round(buffer.y + translationY + top * scaleY);
    rect.width = Math.max(1, Math.round(rect.width * scaleX));
    rect.height = Math.max(1, Math.round(rect.height * scaleY));
    return rect;
}

/**
 * Animate the next change of size and position of the window, as the shell does
 * when a window is maximized. Must be followed by enforceRect.
 */
export function animateNextRect(window: Meta.Window) {
    const actor = window.get_compositor_private() as Clutter.Actor;
    if (!actor || window.minimized) return;
    const from = getVisibleRect(window, actor);
    const { scaleX, scaleY, translationX, translationY } = actor;
    actor.remove_all_transitions();
    (Main.wm as any)._prepareAnimationInfo(
        global.windowManager,
        actor,
        window.get_frame_rect().copy(),
        Meta.SizeChange.UNMAXIMIZE,
    );
    // go on from there, if the last animation was not finished
    const info = (actor as any).__animationInfo;
    if (!info?.clone) return;
    info.oldRect = from;
    info.clone.set_position(from.x, from.y);
    info.clone.set_size(from.width, from.height);
    // stay there until the application has resized it
    actor.set_scale(scaleX, scaleY);
    actor.translationX = translationX;
    actor.translationY = translationY;
}

/** The application did not resize the window: show it again anyway */
function thaw(window: Meta.Window) {
    const actor = window.get_compositor_private() as any;
    if (!actor?.__animationInfo?.frozen) return;
    (Main.wm as any)._sizeChangeWindowDone(global.windowManager, actor);
    actor.set_scale(1, 1);
    actor.translationX = 0;
    actor.translationY = 0;
}

/**
 * [winsnap fork] On Wayland, resizes are applied asynchronously and a late
 * unmaximize-restore or the initial (centered) placement of a new window
 * can override the requested size/position. For a short time, re-apply
 * the target rect (bounded, and stopped as soon as the user grabs it).
 */
export function enforceRect(
    window: Meta.Window,
    destRect: Mtk.Rectangle,
    // as if the user did it: it may be partially out of the screen
    asUser: boolean = false,
): void {
    enforcers.get(window)?.stop();
    const { x, y, width: w, height: h } = destRect;
    let attempts = 0;
    const fix = () => {
        if (
            window.maximizedHorizontally ||
            window.maximizedVertically ||
            window.minimized
        )
            return;
        const r = window.get_frame_rect();
        const sizeOk =
            Math.abs(r.width - w) <= 2 && Math.abs(r.height - h) <= 2;
        const posOk = r.x === x && r.y === y;
        if (sizeOk && posOk) return;
        if (attempts++ >= 4) return;
        if (sizeOk) window.move_frame(asUser, x, y);
        else window.move_resize_frame(asUser, x, y, w, h);
    };
    const ids = [
        window.connect('size-changed', fix),
        window.connect('position-changed', fix),
    ];
    let timeoutId = 0;
    let grabId = 0;
    const stop = () => {
        if (timeoutId) GLib.Source.remove(timeoutId);
        timeoutId = 0;
        ids.splice(0).forEach((id) => {
            try {
                window.disconnect(id);
            } catch {
                /* window already gone */
            }
        });
        if (grabId) global.display.disconnect(grabId);
        grabId = 0;
        enforcers.delete(window);
    };
    ids.push(window.connect('unmanaging', stop));
    grabId = global.display.connect(
        'grab-op-begin',
        (_d: Meta.Display, win: Meta.Window) => {
            if (win !== window) return;
            stop();
            thaw(window);
        },
    );
    enforcers.set(window, { stop, rect: destRect.copy() });
    timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
        timeoutId = 0;
        fix();
        stop();
        thaw(window);
        return GLib.SOURCE_REMOVE;
    });
}
