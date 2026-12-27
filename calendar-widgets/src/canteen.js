// Dishes of canteens, of OpenMensa.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {column, isCancelled, label, row} from './util.js';

const API = 'https://openmensa.org/api/v2/canteens';
const PAGE = 'https://openmensa.org/c';
const FRESH = 3 * 3600; // seconds
const RETRY = 60;
const FEW = 4; // dishes, a button shows all
const COLUMNS = 2;

// Allergens in the name of a dish, like “(3,Mi,GlW)”
const plain = name => name.replace(/\s*\((?:[A-Za-z]{1,3}\d?|\d{1,2})(?:\s*,\s*(?:[A-Za-z]{1,3}\d?|\d{1,2}))*\)/g, '').trim();

export class Canteen {
    // memory: what the widget knew before the screen was locked
    constructor(settings, http, memory = {}) {
        this._settings = settings;
        this._http = http;
        this._memory = memory;
        this._menus = memory.menus ?? new Map(); // id → days, null when it could not be read
        this._all = new Set(); // canteens that show all dishes
        this.actor = column({style_class: 'cw-card cw-canteen'});
        const head = this._head = row();
        head.add_child(label('Canteen', 'cw-heading', {x_expand: true}));
        this._date = label('', 'cw-dim');
        head.add_child(this._date);
        this.actor.add_child(head);
        this._list = column({style_class: 'cw-canteens'});
        this.actor.add_child(this._list);
        settings.connectObject(
            'changed::canteens', () => {
                this._fetched = 0;
                this._show();
                if (this._open)
                    this.opened();
            },
            ...['canteen-prices', 'canteen-wanted', 'canteen-hidden']
                .flatMap(key => [`changed::${key}`, () => this._show()]), this);
        this._show();
    }

    get _canteens() {
        try {
            return JSON.parse(this._settings.get_string('canteens'));
        } catch {
            return [];
        }
    }

    opened() {
        this._open = true;
        this.preload();
    }

    preload() {
        const time = Date.now() / 1000;
        const today = GLib.DateTime.new_now_local().format('%F');
        if (this._canteens.length && (!this._fetched || time - this._fetched > this._wait || this._day !== today)) {
            this._fetched = time;
            this._wait = RETRY;
            this._day = today;
            this._fetch().catch(e => {
                if (!isCancelled(e))
                    logError(e);
            });
        }
    }

    closed() {
        this._open = false;
    }

    async _fetch() {
        const results = await Promise.all(this._canteens.map(async ({id}) => {
            try {
                return [id, await this._http.json(`${API}/${encodeURIComponent(id)}/meals`)];
            } catch (e) {
                if (isCancelled(e))
                    throw e;
                // This is the answer for canteens that have no menu
                if (e.status === 404)
                    return [id, []];
                console.warn(`[calendar-widgets] canteen: ${e.message}`);
                return [id, this._menus.get(id) ?? null];
            }
        }));
        if (this._destroyed)
            return;
        this._menus = this._memory.menus = new Map(results);
        if (results.every(([, days]) => days))
            this._wait = FRESH;
        this._show();
    }

    _wanted(dish) {
        const text = [dish.name, dish.category, ...dish.notes ?? []].join('\n').toLowerCase();
        const has = key => this._settings.get_strv(key).some(word => text.includes(word.toLowerCase()));
        return (!this._settings.get_strv('canteen-wanted').length || has('canteen-wanted')) && !has('canteen-hidden');
    }

    _show() {
        const canteens = this._canteens;
        this._list.destroy_all_children();
        const today = GLib.DateTime.new_now_local().format('%F');
        // The first day on which one of them has something
        const date = canteens.flatMap(({id}) => this._menus.get(id) ?? [])
            .filter(d => d.date >= today && !d.closed && d.meals.length).map(d => d.date).sort()[0];
        this._date.text = !date ? '' : date === today ? 'Today'
            : GLib.DateTime.new_from_iso8601(`${date}T12:00:00Z`, null).format('%a %b %-d');
        // Those without dishes only get a small line, below the others. Unknown ones hide.
        const known = canteens.filter(({id}) => this._menus.get(id));
        const some = known.filter(({id}) => this._menus.get(id).some(d =>
            d.date === date && !d.closed && d.meals.some(dish => this._wanted(dish))));
        this._head.visible = some.length > 0;
        this.actor.visible = known.length > 0;
        some.forEach(canteen => this._list.add_child(this._canteen(canteen, date)));
        known.filter(c => !some.includes(c)).forEach(canteen =>
            this._list.add_child(this._without(canteen, some.length ? date : today)));
        this.onChanged?.();
    }

    // The name, a click opens its page
    _name({id, name}, style) {
        const title = label(name, style);
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const button = new St.Button({
            child: title, style_class: 'cw-canteen-name', can_focus: true, x_expand: true, x_align: Clutter.ActorAlign.START,
            accessible_name: `${name}, open on OpenMensa`,
        });
        button.connect('clicked', () => {
            Gio.AppInfo.launch_default_for_uri(`${PAGE}/${encodeURIComponent(id)}`, global.create_app_launch_context(0, -1));
            Main.panel.closeCalendar();
        });
        return button;
    }

    _without(canteen, date) {
        const {id} = canteen;
        const day = this._menus.get(id).find(d => d.date === date);
        const why = day?.closed ? 'Closed' : day?.meals.length ? 'Nothing you want' : 'No menu';
        const line = row();
        line.add_child(this._name(canteen, 'cw-dim'));
        line.add_child(label(why, 'cw-canteen-closed', {y_align: Clutter.ActorAlign.CENTER}));
        return line;
    }

    _canteen(canteen, date) {
        const {id, name} = canteen;
        const days = this._menus.get(id);
        const day = days?.find(d => d.date === date && !d.closed);
        const wanted = day?.meals.filter(d => this._wanted(d)) ?? [];
        const all = this._all.has(id);
        const dishes = all ? wanted : wanted.slice(0, FEW);

        const box = column({style_class: 'cw-canteen-one'});
        const head = row();
        head.add_child(this._name(canteen, 'cw-dim cw-bold'));
        if (wanted.length > FEW) {
            const more = new St.Button({
                child: label(all ? 'less' : `+${wanted.length - FEW}`, 'cw-dim'), style_class: 'cw-canteen-name', can_focus: true,
                accessible_name: `${name}, ${all ? 'show less' : 'show all dishes'}`,
            });
            more.connect('clicked', () => {
                if (all)
                    this._all.delete(id);
                else
                    this._all.add(id);
                this._show();
            });
            head.add_child(more);
        }
        box.add_child(head);

        const lines = column({style_class: 'cw-dishes'});
        for (let i = 0; i < dishes.length; i += COLUMNS) {
            const line = row({style_class: 'cw-dish-row'});
            line.layout_manager.homogeneous = true;
            for (let j = i; j < i + COLUMNS; j++)
                line.add_child(dishes[j] ? this._dish(dishes[j]) : new St.Widget({x_expand: true}));
            lines.add_child(line);
        }
        box.add_child(lines);
        return box;
    }

    _dish({name, category, notes, prices}) {
        const box = column();
        const price = prices?.[this._settings.get_string('canteen-prices')];
        // Long names must not make the menu wider
        const text = (words, style) => {
            const line = label(words, style, {x_expand: true, natural_width: 40});
            line.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            return line;
        };
        const title = text(plain(name), 'cw-small cw-bold');
        box.add_child(title);
        const detail = row({style_class: 'cw-dish-detail'});
        detail.add_child(text(notes?.[0] || category || '', 'cw-dim'));
        if (typeof price === 'number')
            detail.add_child(label(`${price.toFixed(2)} €`, 'cw-dim'));
        box.add_child(detail);
        const button = new St.Button({child: box, style_class: 'cw-dish', can_focus: true, x_expand: true, accessible_name: plain(name)});
        // A click shows the whole name
        button.connect('clicked', () => {
            const cut = title.clutter_text.ellipsize !== Pango.EllipsizeMode.NONE;
            title.clutter_text.set({
                line_wrap: cut, line_wrap_mode: Pango.WrapMode.WORD_CHAR,
                ellipsize: cut ? Pango.EllipsizeMode.NONE : Pango.EllipsizeMode.END,
            });
        });
        return button;
    }

    destroy() {
        this._destroyed = true;
        this._settings.disconnectObject(this);
        this.actor.destroy();
    }
}
