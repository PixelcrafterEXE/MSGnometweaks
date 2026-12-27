// Lets the open menu glide to another arrangement. The new one is laid out at once, at its final size.
// Until the end, a frame that grows or shrinks shows it, and what was elsewhere slides to its place.
import Clutter from 'gi://Clutter';
import Graphene from 'gi://Graphene';

const DURATION = 300; // milliseconds
const HOW = {duration: DURATION, mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC};

export class Morph {
    // area holds the columns. Its parent becomes the frame, so nothing else may be in there.
    constructor(area, onDone) {
        this._area = area;
        this._frame = area.get_parent();
        this._onDone = onDone;
        this._moving = [];
    }

    get running() {
        return !!this._layout;
    }

    _place(actor, parent) {
        const {x, y} = actor.apply_relative_transform_to_point(parent, new Graphene.Point3D());
        return {x, y};
    }

    // change makes the new arrangement. slide gives the actors that slide, and fade those that do not
    // when they come into another parent, as something there would cut them off on their way.
    run(change, slide, fade) {
        if (this._changing) {
            change();
            return;
        }
        const seen = actor => actor.mapped && actor.has_allocation();
        const before = new Map([...slide(), ...fade()].filter(seen)
            .map(actor => [actor, {...this._place(actor, this._frame), parent: actor.get_parent()}]));
        const [oldWidth, oldHeight] = this._frame.allocation.get_size();
        this.stop(false);
        this._changing = true;
        try {
            change();
        } finally {
            this._changing = false;
        }

        const area = this._area, frame = this._frame;
        const width = Math.ceil(area.get_preferred_width(-1)[1]);
        const height = Math.ceil(area.get_preferred_height(width)[1]);
        this._layout = frame.layout_manager;
        frame.layout_manager = new Clutter.FixedLayout();
        frame.clip_to_allocation = true;
        frame.set_size(oldWidth, oldHeight);
        area.set_size(width, height);
        // The columns at the right stay, the one of the notifications comes and goes at the left
        area.set_position(oldWidth - width, 0);
        frame.get_allocation_box(); // lays it out

        const ease = (actor, from, to) => {
            actor.set(from);
            actor.ease({...to, ...HOW});
            this._moving.push(actor);
        };
        const cut = fade();
        for (const actor of new Set([...slide(), ...cut])) {
            // What was moved has a place now, but doesn't count as laid out yet
            if (!actor.mapped)
                continue;
            const old = before.get(actor);
            if (!old || (old.parent !== actor.get_parent() && fade.parents.some(p => p === old.parent || p === actor.get_parent()))) {
                ease(actor, {opacity: 0}, {opacity: 255});
            } else if (!cut.includes(actor) || !fade.parents.includes(actor.get_parent())) {
                const now = this._place(actor, frame);
                const by = {translation_x: old.x - now.x, translation_y: old.y - now.y};
                if (Number.isNaN(now.x) || Number.isNaN(old.x))
                    continue;
                if (Math.abs(by.translation_x) >= 1 || Math.abs(by.translation_y) >= 1)
                    ease(actor, by, {translation_x: 0, translation_y: 0});
            }
        }
        if (!this._moving.length && Math.abs(width - oldWidth) < 1 && Math.abs(height - oldHeight) < 1) {
            this.stop();
            return;
        }
        area.ease({x: 0, ...HOW});
        frame.ease({width, height, ...HOW, onComplete: () => this.stop()});
    }

    // Goes to the end
    stop(tell = true) {
        if (!this._layout)
            return;
        const layout = this._layout;
        this._layout = null; // first, as the end of an animation comes here too
        const {_frame: frame, _area: area} = this;
        [frame, area, ...this._moving].forEach(actor => actor.remove_all_transitions());
        this._moving.forEach(actor => actor.set({opacity: 255, translation_x: 0, translation_y: 0}));
        this._moving = [];
        frame.layout_manager = layout;
        frame.clip_to_allocation = false;
        frame.set_size(-1, -1);
        area.set_size(-1, -1);
        area.set_position(0, 0);
        area.fixed_position_set = false;
        if (tell)
            this._onDone();
    }
}
