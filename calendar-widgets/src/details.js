// More of an event, in a card that floats over the menu while the pointer is on the event
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Drop} from './drop.js';
import {Timers, column, label, row} from './util.js';

const HOVER_IN = 400, HOVER_OUT = 250; // milliseconds
const LEAST = 180;
const MOST_LINES = 8, MOST_LETTERS = 420;

const LINK = /https?:\/\/[^\s<>"')\]]+/;

function wrapped(text, style) {
    const actor = label(text, style, {x_expand: true});
    actor.clutter_text.set({line_wrap: true, line_wrap_mode: Pango.WrapMode.WORD_CHAR, ellipsize: Pango.EllipsizeMode.NONE});
    return actor;
}

// Some calendars write HTML into the description
export function plain(text) {
    const words = /<(br|p|div|span|a|b|ul|li|html)\b[^>]*>/i.test(text)
        ? text.replace(/<(br|\/p|\/div|\/li)\b[^>]*>/gi, '\n').replace(/<[^>]*>/g, '')
            .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
        : text;
    return words.replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function shorten(text) {
    const lines = text.split('\n').slice(0, MOST_LINES).join('\n').slice(0, MOST_LETTERS).trim();
    return lines.length < text.length ? `${lines} …` : lines;
}

export class Details {
    // card: the one whose width it has
    constructor(card, timeOf) {
        this._timeOf = timeOf;
        this._timers = new Timers();
        this._drop = new Drop(card, 'cw-targets cw-details');
        this._drop.actor.connect('notify::hover', () => this._hovered());
    }

    get isOpen() {
        return !!this._drop.isOpen;
    }

    // actor: what stands for the event in the card
    watch(actor, event) {
        actor.connect('notify::hover', () => {
            if (actor.hover)
                this._timers.set('hover', this.isOpen ? 80 : HOVER_IN, () => this._show(actor, event));
            else
                this._hovered();
        });
        actor.connect('key-focus-in', () => this._show(actor, event));
        actor.connect('key-focus-out', () => this.close());
        actor.connect('destroy', () => {
            if (this._source === actor)
                this.close(false);
        });
    }

    _hovered() {
        if (this._drop.actor.hover)
            this._timers.clear('hover');
        else
            this._timers.set('hover', HOVER_OUT, () => this.close());
    }

    _show(actor, event) {
        this._timers.clear('hover');
        if (!actor.mapped || (this.isOpen && this._source === actor))
            return;
        this._source = actor;
        this._fill(event);
        this._drop.open(LEAST, actor);
        this._drop.fit();
    }

    _fill(event) {
        const box = this._drop.actor;
        box.destroy_all_children();
        const top = row({style_class: 'cw-details-top'});
        top.add_child(new St.Widget({style_class: 'cw-event-bar', style: `background-color: ${event.color};`, y_expand: true}));
        const texts = column();
        texts.add_child(wrapped(event.title || 'Without a title', 'cw-bold'));
        texts.add_child(wrapped([this._timeOf(event), event.repeats && 'repeats'].filter(t => t).join(' · '), 'cw-small'));
        top.add_child(texts);
        box.add_child(top);
        const notes = plain(event.notes ?? '');
        const people = [event.organizer && `From ${event.organizer}`, event.guests > 1 && `${event.guests} people`].filter(t => t).join(' · ');
        const lines = [
            ['mark-location-symbolic', event.place.trim()],
            ['x-office-calendar-symbolic', [event.calendar, ...event.categories, event.important && 'Important'].filter(t => t).join(' · ')],
            ['system-users-symbolic', people],
        ].filter(([, text]) => text);
        for (const [icon, text] of lines) {
            const line = row({style_class: 'cw-details-line'});
            line.add_child(new St.Icon({icon_name: icon, icon_size: 14, y_align: Clutter.ActorAlign.START}));
            line.add_child(wrapped(text, 'cw-small'));
            box.add_child(line);
        }
        if (notes)
            box.add_child(wrapped(shorten(notes), 'cw-dim'));
        const link = [event.url, event.place, notes].map(t => t?.match(LINK)?.[0]).find(l => l);
        const host = link && GLib.Uri.is_valid(link, GLib.UriFlags.NONE) && GLib.Uri.parse(link, GLib.UriFlags.NONE).get_host();
        if (host) {
            const button = new St.Button({style_class: 'cw-details-link', label: `Open ${host}`, can_focus: true, x_align: Clutter.ActorAlign.START});
            button.connect('clicked', () => {
                Gio.AppInfo.launch_default_for_uri(link, global.create_app_launch_context(0, -1));
                Main.panel.closeCalendar();
            });
            box.add_child(button);
        }
    }

    close(animate = true) {
        this._timers.clear('hover');
        this._source = null;
        this._drop.close(animate);
    }

    destroy() {
        this._timers.clearAll();
        this._drop.destroy();
    }
}
