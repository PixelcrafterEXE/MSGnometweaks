// Lets a menu shine through, with what lies behind it blurred.
// The blur of the shell only does rectangles, so this blurs a live copy of the windows and
// the wallpaper, and cuts that to the shape of the menu.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const BLUR = 40;

export const RoundCorners = GObject.registerClass(
class CalendarWidgetsRoundCorners extends Clutter.ShaderEffect {
    vfunc_get_static_snippet() {
        const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, `
            uniform float w;
            uniform float h;
            uniform vec2 offset;
            uniform vec2 whole;
            uniform float radius;`, `
            vec2 size = vec2(w, h);
            vec2 corner = abs(cogl_tex_coord_in[0].xy * whole - offset - size / 2.0) - size / 2.0 + radius;
            float edge = length(max(corner, 0.0)) - radius;
            cogl_color_out *= clamp(0.5 - edge, 0.0, 1.0);`);
        return snippet;
    }

    // The picture that the shader gets is a bit larger than the menu: see
    // clutter_actor_box_enlarge_for_effects()
    resize(x, y, width, height, radius) {
        const whole = [width, height].map(size => Math.round(size) + 3);
        const offset = [x + width, y + height].map((end, i) => [x, y][i] - (Math.ceil(end + 0.75) - whole[i]));
        this.set_uniform_float('whole', 2, whole);
        this.set_uniform_float('offset', 2, offset);
        this.set_uniform_float('w', 1, [width]);
        this.set_uniform_float('h', 1, [height]);
        this.set_uniform_float('radius', 1, [radius]);
        this.queue_repaint();
    }
});

export class Glass {
    constructor(menu) {
        this._menu = menu;
        this._box = menu.box;
        this._pointer = menu._boxPointer;
        this._box.add_style_class_name('cw-glass');

        this._actor = new St.Widget({clip_to_allocation: true, reactive: false});
        this._corners = new RoundCorners();
        this._actor.add_effect(this._corners);
        // Larger than the menu, because the blur gets darker at its edge
        this._blurred = new Clutter.Actor({clip_to_allocation: true});
        this._blurred.add_effect(new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR, radius: BLUR, brightness: 0.9}));
        this._clone = new Clutter.Clone();
        this._blurred.add_child(this._clone);
        this._actor.add_child(this._blurred);
        // Behind the menu, and moving and fading with it
        this._actor.visible = false;
        this._pointer.get_parent().insert_child_below(this._actor, this._pointer);
        this._bindings = ['opacity', 'translation-x', 'translation-y'].map(name =>
            this._pointer.bind_property(name, this._actor, name, GObject.BindingFlags.SYNC_CREATE));

        menu.connectObject('open-state-changed', (_m, open) => open && this._update(), this);
        this._box.connectObject('notify::allocation', () => this._later(), this);
        this._pointer.connectObject(
            'notify::allocation', () => this._later(),
            'notify::mapped', () => this._later(), this);
        if (menu.isOpen)
            this._later();
    }

    // Not while a layout is going on
    _later() {
        if (this._pending)
            return;
        this._pending = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._pending = 0;
            this._update();
            return false;
        });
    }

    _update() {
        this._actor.visible = this._box.mapped && this._box.has_allocation() && this._box.width > 0;
        if (!this._actor.visible) {
            // An opened menu gets its place within the next frame
            if (this._box.mapped)
                this._later();
            return;
        }
        this._clone.source = Main.overview.visible ? Main.layoutManager.overviewGroup : global.window_group;
        const margin = BLUR * 3;
        const {width, height} = this._box;
        const inner = this._box.apply_relative_transform_to_point(this._pointer, new Graphene.Point3D());
        const x = this._pointer.x + inner.x;
        const y = this._pointer.y + inner.y;
        this._actor.set_position(x, y);
        this._actor.set_size(width, height);
        this._blurred.set_position(-margin, -margin);
        this._blurred.set_size(width + 2 * margin, height + 2 * margin);
        this._clone.set_position(margin - x, margin - y);
        const node = this._box.get_theme_node();
        this._corners.resize(x, y, width, height, node.get_border_radius(St.Corner.TOPLEFT));
    }

    destroy() {
        if (this._pending)
            global.compositor.get_laters().remove(this._pending);
        this._menu.disconnectObject(this);
        this._box.disconnectObject(this);
        this._pointer.disconnectObject(this);
        this._box.remove_style_class_name('cw-glass');
        this._bindings.forEach(b => b.unbind());
        this._actor.destroy();
    }
}
