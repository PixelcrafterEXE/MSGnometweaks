// Applications round the corners of their windows themselves, and can't be told to leave
// one of them square. So a small patch is put on top of each corner that touches something:
// it shows the same part of the window with the round corner filled up. The window itself is
// drawn as always, which keeps its text sharp and costs next to nothing.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const TOLERANCE = 2; // pixels between edges that still count as touching
const PATCH = 32;    // size of a patch, corners up to a radius of about 26 fit in
const OUTSIDE = 2;   // how far a patch reaches out of the window, see below

const TYPES = [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.MODAL_DIALOG];

// In order: top left, top right, bottom left, bottom right
const CORNERS = [
    {right: false, bottom: false},
    {right: true, bottom: false},
    {right: false, bottom: true},
    {right: true, bottom: true},
];

// All positions are distances from the corner of the window, in pixels.
const DECLARATIONS = `
uniform vec2 uFlip;
const float PATCH = ${PATCH}.0;
const float OUTSIDE = ${OUTSIDE}.0;

// Clutter makes the texture of an effect larger than the actor: 2 pixels before, 1 after it
vec4 window(vec2 p) {
    vec2 q = mix(p + OUTSIDE, PATCH - OUTSIDE - p, uFlip);
    return texture2D(cogl_sampler0, (q + 2.0) / (PATCH + 3.0));
}

// Follows the line 1.5 pixels below the edge until the window is as opaque as further inside.
// That gives the radius of the corner, or 0 when it is square already.
float findRadius() {
    float inside = window(vec2(PATCH - OUTSIDE - 2.0)).a;
    if (inside < 0.1)
        return 0.0;
    for (float x = 0.75; x < 16.0; x += 0.25) {
        if (window(vec2(x, 1.5)).a > inside - 0.02)
            return x < 1.0 ? 0.0 : x + 1.5 + sqrt(3.0 * x);
    }
    return 0.0;
}
`;
const CODE = `
    vec2 q = cogl_tex_coord0_in.xy * (PATCH + 3.0) - 2.0;
    vec2 p = mix(q - OUTSIDE, PATCH - OUTSIDE - q, uFlip);
    float radius = findRadius();
    vec2 toCenter = vec2(radius) - p;
    float away = length(toCenter);
    cogl_color_out = vec4(0.0);
    // The arc has a thin line in many applications, which has to go as well
    if (min(p.x, p.y) > -1.0 && max(p.x, p.y) < radius && away > radius - 2.0) {
        // Extend the lines along the edges, and take the rest from the nearest place inside.
        // With a scale like 125 % the window ends in the middle of a pixel, so the lines
        // begin a little outside of it.
        vec4 fill;
        if (min(p.x, p.y) < 1.5)
            fill = p.y < p.x ? window(vec2(radius + 1.0, p.y)) : window(vec2(p.x, radius + 1.0));
        else
            fill = window(vec2(radius) - toCenter / away * (radius - 3.0));
        // The shadow and the smooth edge below the patch are taken into account, so that
        // windows with a transparent background get the same transparency in the corner
        vec4 below = window(p);
        float alpha = below.a < 0.99 ? clamp((fill.a - below.a) / (1.0 - below.a), 0.0, 1.0) : 1.0;
        vec3 color = clamp(fill.rgb - below.rgb * (1.0 - alpha), 0.0, alpha);
        cogl_color_out = vec4(color, alpha) * cogl_color_in.a;
    }
`;

const FillCorner = GObject.registerClass(
class FillCorner extends Clutter.ShaderEffect {
    _init({right, bottom}) {
        super._init();
        this.set_uniform_float('uFlip', 2, [right ? 1 : 0, bottom ? 1 : 0]);
    }

    vfunc_get_static_snippet() {
        const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, DECLARATIONS, null);
        snippet.set_replace(CODE);
        return snippet;
    }
});

// Mutter doesn't draw the parts of a window that are covered by others or did not change.
// The patches would remember these holes and show them later. This effect does nothing, but
// windows with an effect are drawn completely.
const NO_CULLING = 'window-corners-no-culling';
const NoCulling = GObject.registerClass(class NoCulling extends Clutter.Effect {});

// The patches of one window
class Patches {
    constructor(window) {
        this._window = window;
        this._patches = [null, null, null, null];
    }

    update(touching) {
        const actor = this._window.get_compositor_private();
        if (!actor)
            return;
        // The other child holds the surfaces of the window. Those of X11 come after the actor,
        // and can be replaced.
        const source = actor.get_children().find(child => !this._patches.includes(child));
        if (source !== this._source)
            this._patches.forEach(patch => patch?.destroy());
        this._source = source;
        if (!source)
            return;
        const frame = this._window.get_frame_rect();
        const buffer = this._window.get_buffer_rect();
        // Too small to have separate corners
        const fits = frame.width >= 2 * PATCH && frame.height >= 2 * PATCH;
        CORNERS.forEach((corner, i) => {
            if (!touching[i] || !fits) {
                this._patches[i]?.destroy();
                this._patches[i] = null;
                return;
            }
            this._patches[i] ??= this._create(actor, source, corner);
            const x = frame.x - buffer.x + (corner.right ? frame.width - PATCH + OUTSIDE : -OUTSIDE);
            const y = frame.y - buffer.y + (corner.bottom ? frame.height - PATCH + OUTSIDE : -OUTSIDE);
            this._patches[i].set_position(x, y);
            this._patches[i].get_first_child().set_position(-x, -y);
        });
        if (!this._patches.some(patch => patch))
            source.remove_effect_by_name(NO_CULLING);
        else if (!source.get_effect(NO_CULLING))
            source.add_effect_with_name(NO_CULLING, new NoCulling());
    }

    _create(actor, source, corner) {
        const patch = new Clutter.Actor({width: PATCH, height: PATCH, clip_to_allocation: true});
        patch.add_child(new Clutter.Clone({source}));
        patch.add_effect(new FillCorner(corner));
        patch.connect('destroy', () => {
            this._patches = this._patches.map(p => p === patch ? null : p);
        });
        actor.add_child(patch);
        return patch;
    }

    destroy() {
        this.update([false, false, false, false]);
    }
}

const near = (a, b) => Math.abs(a - b) <= TOLERANCE;

// How far a point is inside of a rectangle, negative when it is outside
const depth = (x, y, r) => Math.min(x - r.x, y - r.y, r.x + r.width - x, r.y + r.height - y);

const cornerOf = (r, right, bottom) => [right ? r.x + r.width : r.x, bottom ? r.y + r.height : r.y];

export default class WindowCorners extends Extension {
    enable() {
        this._windows = new Map();
        this._later = 0;
        const update = () => this._queueUpdate();
        global.display.connectObject(
            'window-created', (_display, window) => this._add(window),
            'restacked', update,
            'workareas-changed', update, this);
        global.backend.get_monitor_manager().connectObject('monitors-changed', update, this);
        global.get_window_actors().forEach(actor => this._add(actor.meta_window));
        update();
    }

    disable() {
        global.display.disconnectObject(this);
        global.backend.get_monitor_manager().disconnectObject(this);
        if (this._later)
            global.compositor.get_laters().remove(this._later);
        this._later = 0;
        for (const [window, patches] of this._windows) {
            window.disconnectObject(this);
            window.get_compositor_private()?.disconnectObject(this);
            patches.destroy();
        }
        this._windows = null;
    }

    _add(window) {
        if (window.is_override_redirect() || this._windows.has(window))
            return;
        const update = () => this._queueUpdate();
        this._windows.set(window, new Patches(window));
        window.connectObject(
            'position-changed', update,
            'size-changed', update,
            'workspace-changed', update,
            'shown', update,
            'notify::minimized', update,
            'notify::fullscreen', update,
            'notify::maximized-horizontally', update,
            'notify::maximized-vertically', update,
            'unmanaged', () => {
                window.disconnectObject(this);
                this._windows.delete(window);
                update();
            }, this);
        window.get_compositor_private()?.connectObject('first-frame', update, this);
        update();
    }

    // Many windows can change at once, one update before the next frame is enough for all
    _queueUpdate() {
        this._later ||= global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._later = 0;
            this._update();
            return false;
        });
    }

    _update() {
        // From bottom to top. Windows on other workspaces are included, so that nothing
        // changes in the middle of the animation between workspaces.
        const windows = global.display.sort_windows_by_stacking([...this._windows.keys()])
            .filter(w => TYPES.includes(w.window_type) && !w.minimized && w.get_workspace())
            .map(window => ({window, rect: window.get_frame_rect()}));
        const touching = new Map();
        windows.forEach(({window, rect}, index) => {
            if (window.is_fullscreen() || window.is_maximized())
                return;
            const others = windows.map((other, i) => ({...other, isBelow: i < index}))
                .filter(o => o.window !== window && this._shareWorkspace(o.window, window));
            touching.set(window, CORNERS.map(({right, bottom}) => {
                const [x, y] = cornerOf(rect, right, bottom);
                return this._touchesScreen(window, x, y, right, bottom) ||
                    this._touchesWindow(others, x, y, right, bottom);
            }));
        });
        for (const [window, patches] of this._windows)
            patches.update(touching.get(window) ?? [false, false, false, false]);
    }

    _shareWorkspace(a, b) {
        return a.located_on_workspace(b.get_workspace()) || b.located_on_workspace(a.get_workspace());
    }

    // The edge of a monitor, the top bar or a dock
    _touchesScreen(window, x, y, right, bottom) {
        const {display} = global;
        for (let i = 0; i < display.get_n_monitors(); i++) {
            const monitor = display.get_monitor_geometry(i);
            // A corner between two monitors belongs to the one that its window is on
            const inwards = TOLERANCE + 1;
            if (depth(x + (right ? -inwards : inwards), y + (bottom ? -inwards : inwards), monitor) < 0)
                continue;
            for (const area of [monitor, window.get_work_area_for_monitor(i)]) {
                if (near(x, right ? area.x + area.width : area.x) ||
                    near(y, bottom ? area.y + area.height : area.y))
                    return true;
            }
        }
        return false;
    }

    // Only at its edge: above the middle of another window, a corner stays round
    _touchesWindow(others, x, y, right, bottom) {
        return others.some(({rect}, i) => Math.abs(depth(x, y, rect)) <= TOLERANCE &&
            // not when it lies on the same corner of the other window, which is round too
            !cornerOf(rect, right, bottom).every((c, axis) => near(c, [x, y][axis])) &&
            // not when another window in between hides that edge
            !others.some((o, j) => j > i && o.isBelow && depth(x, y, o.rect) > TOLERANCE));
    }
}
