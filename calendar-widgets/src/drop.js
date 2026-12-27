// A card that floats over the calendar menu
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {column, scaleFactor} from './util.js';

const FOLD = 200; // milliseconds
const GAP = 6;

// Floats over what is below a card, or above it when there is more room, so that nothing has to
// make room for it. It glides to the height of what is in it.
export class Drop {
    // A joined one looks like a part of the card that unfolds
    constructor(card, style, joined = false) {
        this._card = card;
        this._joined = joined;
        // Without expand the layer would ignore the place
        this.actor = column({
            style_class: style, visible: false, reactive: true, track_hover: true, clip_to_allocation: true,
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.START, y_align: Clutter.ActorAlign.START,
        });
    }

    // beside: a part of the card. Then it opens next to the card at that height, and leaves the card free,
    // if there is another column.
    open(least, beside = null) {
        // The layer over all columns of the menu
        const layer = Main.panel.statusArea.dateMenu._messageList.get_parent().get_parent();
        if (!this.actor.get_parent())
            layer.add_child(this.actor);
        layer.set_child_above_sibling(this.actor, null);
        const [x, y] = this._card.get_transformed_position();
        const [left, top] = layer.get_transformed_position();
        const margin = GAP * scaleFactor();
        const gap = this._joined ? 0 : margin;
        const below = y - top + this._card.height + gap;
        const roomBelow = layer.height - below - margin, roomAbove = y - top - gap - margin;
        this._up = roomBelow < least && roomAbove > roomBelow;
        this._edge = this._up ? y - top - gap : below;
        this.room = Math.max(0, this._up ? roomAbove : roomBelow);
        let at = x - left;
        const {width} = this._card;
        this._side = beside && [at + width + margin, at - width - margin].find(v => v >= 0 && v + width <= layer.width);
        this._side ??= null;
        if (this._side !== null) {
            at = this._side;
            this._up = false;
            this._edge = beside.get_transformed_position()[1] - top;
            this.room = layer.height - 2 * margin;
        }
        this.actor.remove_all_transitions();
        this.actor.set({
            translation_x: Math.round(at), translation_y: Math.round(this._edge),
            width: this._card.width, height: 0, opacity: this._joined ? 255 : 0,
        });
        this._join(this._joined);
        this.actor.show();
        this.isOpen = true;
        this._layer = layer;
    }

    // One frame around both: the corners between them are square
    _join(joined) {
        const names = this._up ? ['cw-lower', 'cw-upper'] : ['cw-upper', 'cw-lower'];
        [this._card, this.actor].forEach((actor, i) => {
            ['cw-upper', 'cw-lower'].forEach(name => actor.remove_style_class_name(name));
            if (joined)
                actor.add_style_class_name(names[i]);
        });
    }

    fit() {
        if (!this.isOpen)
            return;
        const {height, width} = this.actor;
        this.actor.remove_all_transitions();
        this.actor.height = -1;
        const wanted = Math.min(this.actor.get_preferred_height(width)[1], this.room);
        this.actor.height = height;
        if (this._side !== null) {
            const margin = GAP * scaleFactor();
            this._edge = Math.max(margin, Math.min(this._edge, this._layer.height - wanted - margin));
        }
        this._glide(wanted, 255, FOLD);
    }

    _glide(height, opacity, duration, onComplete = () => {}) {
        this.actor.ease({
            height, opacity, duration, translation_y: Math.round(this._up ? this._edge - height : this._edge),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD, onComplete,
        });
    }

    close(animate = true) {
        if (!this.isOpen)
            return;
        this.isOpen = false;
        this.actor.remove_all_transitions();
        this._glide(0, this._joined ? 255 : 0, animate ? FOLD : 0, () => {
            this.actor.hide();
            this._join(false);
        });
    }

    onOutside(callback) {
        const id = this._layer.connect('captured-event', (_l, event) => {
            if (event.type() === Clutter.EventType.BUTTON_PRESS) {
                const target = global.stage.get_event_actor(event);
                if (!this.actor.contains(target) && !this._card.contains(target))
                    callback();
            }
            return Clutter.EVENT_PROPAGATE;
        });
        return () => this._layer.disconnect(id);
    }

    destroy() {
        this.isOpen = false;
        this.actor.destroy();
    }
}
