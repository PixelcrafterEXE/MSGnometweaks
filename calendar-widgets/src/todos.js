// Open to-dos of the accounts in GNOME (Nextcloud and other CalDAV, Google).
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {Timers, column, iconButton, label, row} from './util.js';

const ROWS = 6; // more only where there is room, or by scrolling
const KEEP_DONE = 5 * 1000; // so that a click can bring one back

export class Todos {
    constructor(settings, helper) {
        this._settings = settings;
        this._helper = helper;
        this._changed = helper.watch('todos', () => this._reload());
        this._timers = new Timers();
        this.actor = column({style_class: 'cw-todos'});
        const header = row();
        header.add_child(label('To do', 'cw-heading', {x_expand: true}));
        this._add = iconButton('list-add-symbolic', 'Add to-do', 'cw-flat-button', () => this._showEntry());
        header.add_child(this._add);
        this.actor.add_child(header);

        this._entry = new St.Entry({
            style_class: 'cw-entry', hint_text: 'New to-do', can_focus: true, visible: false, x_expand: true,
        });
        this._entry.clutter_text.connect('activate', () => this._create().catch(e => this._failed(e)));
        this._entry.clutter_text.connect('key-press-event', (_text, event) => {
            if (event.get_key_symbol() !== Clutter.KEY_Escape)
                return Clutter.EVENT_PROPAGATE;
            this._hideEntry();
            return Clutter.EVENT_STOP;
        });
        this.actor.add_child(this._entry);
        this.actor.y_expand = true;
        this._list = column();
        this._view = new St.ScrollView({
            style_class: 'vfade cw-todo-view', child: this._list, x_expand: true, y_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.EXTERNAL,
        });
        this.actor.add_child(this._view);
        this._message = label('', 'cw-dim');
        this.actor.add_child(this._message);
    }

    preload() {
        return this.refresh();
    }

    opened() {
        this._reload();
    }

    _reload() {
        this.refresh().catch(e => this._failed(e));
    }

    closed() {
        this._hideEntry();
        this._timers.clear('done');
    }

    get _hidden() {
        return this._settings.get_strv('hidden-task-lists');
    }

    async refresh() {
        const {lists, failed, todos} = await this._helper.request('list', {hidden: this._hidden});
        if (this._destroyed)
            return;
        this.actor.visible = lists > 0;
        // Those of later days come up when their day has come
        const today = GLib.DateTime.new_now_local().format('%Y-%m-%d');
        const sorted = todos.filter(t => !t.due || t.due <= today).sort((a, b) =>
            (a.due ?? '9').localeCompare(b.due ?? '9') || a.title.localeCompare(b.title));
        this._list.destroy_all_children();
        sorted.forEach(todo => this._list.add_child(this._row(todo)));
        this._view.visible = sorted.length > 0;
        const height = this._list.get_children().slice(0, ROWS).reduce((all, r) => all + r.get_preferred_height(-1)[1], 0);
        this._view.set({min_height: height, natural_height: height});
        this._say(failed && failed === lists ? 'Waiting for the lists…' : sorted.length ? '' : 'Nothing to do');
    }

    _row(todo) {
        const content = row({style_class: 'cw-todo-content'});
        const check = new St.Icon({style_class: 'cw-check', icon_name: 'object-select-symbolic', icon_size: 12});
        check.y_align = Clutter.ActorAlign.CENTER;
        content.add_child(check);
        const title = label(todo.title, '', {x_expand: true});
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        content.add_child(title);
        if (todo.due) {
            const today = GLib.DateTime.new_now_local();
            const overdue = todo.due < today.format('%Y-%m-%d');
            content.add_child(label(this._dueText(todo.due, today), overdue ? 'cw-overdue' : 'cw-dim'));
        }
        const button = new St.Button({
            style_class: 'cw-todo', child: content, can_focus: true, toggle_mode: true, x_expand: true,
            accessible_name: todo.title,
        });
        let gone = false;
        button.connect('destroy', () => (gone = true));
        button.connect('clicked', () => {
            const done = button.checked;
            title.clutter_text.set_markup(done
                ? `<s>${GLib.markup_escape_text(todo.title, -1)}</s>`
                : GLib.markup_escape_text(todo.title, -1));
            button.reactive = false;
            this._timers.clear('done');
            this._helper.request('done', {uid: todo.uid, done}).then(() => {
                if (!gone)
                    this._timers.set('done', KEEP_DONE, () => this._reload());
            }).catch(e => {
                if (gone)
                    return;
                button.checked = !done;
                title.text = todo.title;
                this._failed(e);
            }).finally(() => {
                if (!gone)
                    button.reactive = true;
            });
        });
        return button;
    }

    _dueText(due, today) {
        const [y, m, d] = due.split('-').map(Number);
        const date = GLib.DateTime.new_local(y, m, d, 0, 0, 0);
        const midnight = GLib.DateTime.new_local(...today.get_ymd(), 0, 0, 0);
        const days = Math.round(date.difference(midnight) / GLib.TIME_SPAN_DAY);
        if (days >= -1 && days <= 1)
            return ['Yesterday', 'Today', 'Tomorrow'][days + 1];
        return date.format(days > 1 && days < 7 ? '%a' : y === today.get_year() ? '%b %-d' : '%b %-d %Y');
    }

    async _create() {
        const title = this._entry.text.trim();
        if (!title) {
            this._hideEntry();
            return;
        }
        await this._helper.request('add', {title, hidden: this._hidden, wanted: this._settings.get_string('new-task-list')});
        if (this._destroyed)
            return;
        this._entry.text = '';
        await this.refresh();
    }

    _showEntry() {
        this._entry.visible = true;
        this._entry.grab_key_focus();
    }

    _hideEntry() {
        this._entry.text = '';
        this._entry.visible = false;
    }

    _say(text) {
        this._message.text = text;
        this._message.visible = text !== '';
    }

    _failed(error) {
        if (this._destroyed)
            return;
        console.warn(`[calendar-widgets] to-dos: ${error.message}`);
        this._say('That didn’t work, please try again');
    }

    destroy() {
        this._destroyed = true;
        this._timers.clearAll();
        this._changed();
        this.actor.destroy();
    }
}
