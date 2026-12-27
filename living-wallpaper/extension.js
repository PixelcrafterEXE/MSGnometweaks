import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Mtk from 'gi://Mtk';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// ---- Settings -------------------------------------------------------------
const FPS_AC = 20;        // frame rate when plugged in
const FPS_BATTERY = 0;    // frame rate on battery; 0 = only the photo
const SPEED = 0.4;        // 1 = original speed, lower = calmer
const LEAST = 48;         // pixels, smaller gaps between the windows don't count
const IDLE_SECONDS = 120; // pause after this long without input
const WALLPAPER = '2026-07-16-17-49-31-52723746397_7c31e112aa_o.jpg';
// The "Power Saver" power mode always pauses the animation.
// ---------------------------------------------------------------------------

// Layers are cut from the photo scaled to 1920x1280, minus 40px at the top.
const PHOTO_W = 1920, PHOTO_H = 1280, CROP_Y = 40;
const LAYERS = [
    {file: 'smoke-left.png', x: 0, y: 176, w: 740, h: 1024},
    {file: 'smoke-bottom.png', x: 660, y: 1016, w: 770, h: 184},
    {file: 'smoke-right.png', x: 1118, y: 680, w: 148, h: 332},
    {file: 'flame.png', x: 712, y: 364, w: 504, h: 656, flame: true},
];

// Layer textures store alpha = 1 - mask / 2, with mask = 1 where things move.
const COMMON = `
uniform vec2 uOrigin;
uniform vec2 uSize;
uniform float uPhase;
uniform float uScroll;

float hash(vec2 p) {
    p = mod(p, 64.0);
    return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
}
float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
               mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
// rgb = photo, a = mask
vec4 photo(vec2 p) {
    vec4 c = texture2D(cogl_sampler0, clamp((p - uOrigin) / uSize, 0.002, 0.998));
    // The outermost pixels blend with the transparent surroundings: not usable.
    vec2 edge = min(p - uOrigin, uOrigin + uSize - p);
    float inside = step(3.0, min(edge.x, edge.y));
    return vec4(c.rgb / max(c.a, 0.01), clamp((1.0 - c.a) * 2.0, 0.0, 1.0) * inside);
}
// Two copies of the photo drifting along "travel", crossfaded so that each one
// jumps back while invisible. Weighting by mask keeps solid objects out.
vec3 drift(vec2 p, vec2 travel, float phase, vec3 still) {
    float a = fract(phase), b = fract(phase + 0.5);
    vec4 ca = photo(p - travel * (a - 0.5));
    vec4 cb = photo(p - travel * (b - 0.5));
    float wa = (1.0 - abs(2.0 * a - 1.0)) * ca.a;
    float wb = (1.0 - abs(2.0 * b - 1.0)) * cb.a;
    return (ca.rgb * wa + cb.rgb * wb + still * 0.02) / (wa + wb + 0.02);
}
`;
const FLAME = `
    vec2 p = uOrigin + cogl_tex_coord0_in.xy * uSize;
    vec4 still = photo(p);
    if (still.a < 0.01) {
        cogl_color_out = vec4(0.0);
    } else {
        float jitter = noise(vec2(p.x / 26.0, 3.0)) * 0.7;
        float sway = (noise(vec2(p.x / 40.0, p.y / 70.0 - uScroll)) - 0.5) * 7.0;
        vec3 c = drift(p + vec2(sway, 0.0), vec2(0.0, 110.0), uPhase + jitter, still.rgb);
        float streak = noise(vec2(p.x / 7.0, p.y / 90.0 - uScroll * 2.0));
        // A gamma change flickers the orange but keeps white-hot areas white.
        c = pow(clamp(c, 0.0, 1.0), vec3(exp2((0.5 - streak) * 1.3)));
        cogl_color_out = vec4(c * still.a, still.a);
    }
`;
const SMOKE = `
    vec2 p = uOrigin + cogl_tex_coord0_in.xy * uSize;
    vec4 still = photo(p);
    if (still.a < 0.01) {
        cogl_color_out = vec4(0.0);
    } else {
        vec2 dir = normalize(p - vec2(980.0, 850.0));
        float turn = (noise(p / 110.0) - 0.5) * 1.6;
        dir = mat2(cos(turn), sin(turn), -sin(turn), cos(turn)) * dir;
        vec3 c = drift(p, dir * 64.0, uPhase + noise(p / 90.0 + 17.0), still.rgb);
        cogl_color_out = vec4(c * still.a, still.a);
    }
`;

function makeSnippet(body) {
    const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, COMMON, null);
    snippet.set_replace(body);
    return snippet;
}

const FlameEffect = GObject.registerClass(
class LivingWallpaperFlame extends Clutter.ShaderEffect {
    vfunc_get_static_snippet() {
        return makeSnippet(FLAME);
    }
});

const SmokeEffect = GObject.registerClass(
class LivingWallpaperSmoke extends Clutter.ShaderEffect {
    vfunc_get_static_snippet() {
        return makeSnippet(SMOKE);
    }
});

// What is left of a part of the screen beside a window. Not with Mtk.Region: reading its rectangles
// crashes the shell.
function without([x1, y1, x2, y2], {x, y, width, height}) {
    const left = Math.max(x1, x), right = Math.min(x2, x + width);
    const top = Math.max(y1, y), bottom = Math.min(y2, y + height);
    if (left >= right || top >= bottom)
        return [[x1, y1, x2, y2]];
    return [[x1, y1, x2, top], [x1, bottom, x2, y2], [x1, top, left, bottom], [right, top, x2, bottom]]
        .filter(([a, b, c, d]) => c > a && d > b);
}

export default class LivingWallpaper extends Extension {
    enable() {
        this._time = 0;
        this._layers = [];
        this._onBattery = false;
        this._idle = false;
        this._settings = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
        this._interface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._powerProfile = Gio.PowerProfileMonitor.dup_default();

        const update = () => this._queueUpdate();
        const rebuild = () => this._rebuild();
        this._settings.connectObject(
            'changed::picture-uri', rebuild,
            'changed::picture-uri-dark', rebuild,
            'changed::picture-options', rebuild, this);
        this._interface.connectObject(
            'changed::color-scheme', rebuild,
            'changed::enable-animations', update, this);
        this._powerProfile.connectObject('notify::power-saver-enabled', update, this);
        Main.layoutManager.connectObject('monitors-changed', rebuild, this);
        Main.overview.connectObject('showing', update, 'hidden', update, this);
        global.display.connectObject(
            'restacked', update,
            'grab-op-end', update,
            'in-fullscreen-changed', update, this);
        global.window_manager.connectObject(
            'switch-workspace', update,
            'size-changed', update,
            'minimize', update,
            'unminimize', update,
            'destroy', update, this);

        this._cancellable = new Gio.Cancellable();
        this._watchBattery(this._cancellable).catch(e => {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.warn(`living-wallpaper: no battery information: ${e.message}`);
        });

        this._idleMonitor = global.backend.get_core_idle_monitor();
        this._idleWatch = this._idleMonitor.add_idle_watch(IDLE_SECONDS * 1000, () => {
            this._idle = true;
            this._update();
            this._activeWatch = this._idleMonitor.add_user_active_watch(() => {
                this._activeWatch = 0;
                this._idle = false;
                this._update();
            });
        });

        this._rebuild();
    }

    disable() {
        for (const o of [this._settings, this._interface, this._powerProfile,
            Main.layoutManager, Main.overview, global.display, global.window_manager])
            o.disconnectObject(this);
        this._cancellable.cancel();
        this._upower?.disconnectObject(this);
        this._idleMonitor.remove_watch(this._idleWatch);
        if (this._activeWatch)
            this._idleMonitor.remove_watch(this._activeWatch);
        if (this._updateId)
            GLib.source_remove(this._updateId);
        this._setFps(0);
        this._clear();
        this._updateId = this._activeWatch = this._idleWatch = 0;
        this._settings = this._interface = this._powerProfile = null;
        this._upower = this._idleMonitor = this._cancellable = null;
    }

    async _watchBattery(cancellable) {
        const upower = await new Promise((resolve, reject) => {
            Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.NONE, null,
                'org.freedesktop.UPower', '/org/freedesktop/UPower', 'org.freedesktop.UPower',
                cancellable, (_o, res) => {
                    try {
                        resolve(Gio.DBusProxy.new_for_bus_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
        if (cancellable.is_cancelled())
            return;
        this._upower = upower;
        const read = () => {
            this._onBattery = upower.get_cached_property('OnBattery')?.unpack() ?? false;
            this._update();
        };
        upower.connectObject('g-properties-changed', read, this);
        read();
    }

    _clear() {
        this._layers.forEach(l => l.actor.destroy());
        this._layers = [];
    }

    _isOurWallpaper() {
        const dark = this._interface.get_string('color-scheme') === 'prefer-dark';
        const uri = this._settings.get_string(dark ? 'picture-uri-dark' : 'picture-uri');
        return uri.endsWith(`/${WALLPAPER}`) &&
            this._settings.get_string('picture-options') === 'zoom';
    }

    _loadContent(file) {
        const pixbuf = GdkPixbuf.Pixbuf.new_from_file(`${this.path}/${file}`);
        const content = St.ImageContent.new_with_preferred_size(pixbuf.width, pixbuf.height);
        content.set_bytes(global.stage.context.get_backend().get_cogl_context(),
            pixbuf.read_pixel_bytes(), Cogl.PixelFormat.RGBA_8888,
            pixbuf.width, pixbuf.height, pixbuf.rowstride);
        return content;
    }

    _rebuild() {
        this._clear();
        if (this._isOurWallpaper()) {
            const contents = LAYERS.map(l => this._loadContent(l.file));
            for (const [index, monitor] of Main.layoutManager.monitors.entries()) {
                // Same maths as the "zoom" background style: cover and centre.
                const scale = Math.max(monitor.width / PHOTO_W, monitor.height / PHOTO_H);
                const left = (monitor.width - PHOTO_W * scale) / 2;
                const top = (monitor.height - PHOTO_H * scale) / 2;
                LAYERS.forEach((l, i) => {
                    const rect = new Mtk.Rectangle({
                        x: Math.round(monitor.x + left + l.x * scale),
                        y: Math.round(monitor.y + top + (l.y + CROP_Y) * scale),
                        width: Math.round(l.w * scale),
                        height: Math.round(l.h * scale),
                    });
                    // Layers must not leak onto a neighbouring monitor.
                    const clip = new Clutter.Actor({
                        x: monitor.x, y: monitor.y,
                        width: monitor.width, height: monitor.height,
                        clip_to_allocation: true,
                    });
                    const actor = new Clutter.Actor({
                        x: rect.x - monitor.x, y: rect.y - monitor.y,
                        width: rect.width, height: rect.height,
                        content: contents[i],
                    });
                    const effect = l.flame ? new FlameEffect() : new SmokeEffect();
                    effect.set_uniform_float('uOrigin', 2, [l.x, l.y]);
                    effect.set_uniform_float('uSize', 2, [l.w, l.h]);
                    actor.add_effect(effect);
                    clip.add_child(actor);
                    Main.layoutManager._backgroundGroup.add_child(clip);
                    const [, seen] = rect.intersect(new Mtk.Rectangle({
                        x: monitor.x, y: monitor.y,
                        width: monitor.width, height: monitor.height,
                    }));
                    const layer = {actor: clip, effect, rect: seen, index, flame: !!l.flame, seen: true};
                    this._layers.push(layer);
                    this._draw(layer);
                });
            }
        }
        this._update();
    }

    _draw({effect, flame}) {
        // Wrapped here because the GPU's floats lose precision as time grows.
        effect.set_uniform_float('uPhase', 1, [flame ? this._time / 0.55 % 1 : this._time / 3.6 % 1]);
        effect.set_uniform_float('uScroll', 1, [this._time * 2.4 % 64]);
        effect.queue_repaint();
    }

    // Window signals come in bursts, so react to them once.
    _queueUpdate() {
        this._updateId ||= GLib.timeout_add(GLib.PRIORITY_LOW, 250, () => {
            this._updateId = 0;
            this._update();
            return GLib.SOURCE_REMOVE;
        });
    }

    _updateVisibility() {
        const workspace = global.workspace_manager.get_active_workspace();
        const windows = global.get_window_actors()
            .map(a => a.meta_window)
            .filter(w => w && !w.minimized && w.located_on_workspace(workspace))
            .map(w => w.get_frame_rect());
        for (const layer of this._layers) {
            // What is left behind the top bar, the dock or the tabs above a window is not worth it
            const [some, rect] = layer.rect.intersect(Main.layoutManager.getWorkAreaForMonitor(layer.index));
            layer.seen = false;
            if (!some)
                continue;
            const free = windows.reduce((parts, w) => parts.flatMap(part => without(part, w)),
                [[rect.x, rect.y, rect.x + rect.width, rect.y + rect.height]]);
            layer.seen = free.some(([x1, y1, x2, y2]) => x2 - x1 >= LEAST && y2 - y1 >= LEAST);
        }
    }

    _update() {
        this._updateVisibility();
        // GNOME shows the bare photo while workspaces are switched. A frozen frame
        // differs from it, so show the photo too when nothing moves for long.
        const off = this._powerProfile.power_saver_enabled ||
            !this._interface.get_boolean('enable-animations') ||
            (this._onBattery && !FPS_BATTERY);
        this._layers.forEach(l => (l.actor.visible = !off));
        const paused = off || this._idle || Main.overview.visible ||
            !this._layers.some(l => l.seen);
        this._setFps(paused ? 0 : this._onBattery ? FPS_BATTERY : FPS_AC);
    }

    _setFps(fps) {
        if (fps === (this._fps ?? 0))
            return;
        this._fps = fps;
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        if (!fps)
            return;
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 1000 / fps, () => {
            this._time += SPEED / fps;
            this._even = !this._even;
            for (const layer of this._layers) {
                // The smoke is slow and large, so half of the frames are enough for it
                if (layer.seen && (layer.flame || this._even))
                    this._draw(layer);
            }
            return GLib.SOURCE_CONTINUE;
        });
    }
}
