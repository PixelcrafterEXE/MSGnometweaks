// The events of the day or week that is selected in the calendar, and the to-dos below.
// Also marks the days of the calendar in the colors of their events.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {formatTime} from 'resource:///org/gnome/shell/misc/dateUtils.js';

import {Details} from './details.js';
import {Todos} from './todos.js';
import {Timers, column, isCancelled, label, row} from './util.js';

const MAX_DAY = 3; // events
const MAX_WEEK = 4; // in the column of a day
const WEEK_DAYS = 5;
const SHORT = 8; // letters of a title that fit in one line there
const MAX_DOTS = 3;
const DAY = 24 * 60 * 60;
const IMPORTANT = 'cw-important';

const dayOf = date => new Date(date.getFullYear(), date.getMonth(), date.getDate());
// Not by adding hours, for the days when the clock changes
const plusDays = (date, n) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + n);
const unix = date => date.getTime() / 1000;
const format = (date, text) => GLib.DateTime.new_from_unix_local(unix(date)).format(text);
// Without the space that the shell puts before short hours
const clock = seconds => formatTime(new Date(seconds * 1000), {timeOnly: true}).trim();

function ellipsized(text, style, props) {
    const actor = label(text, style, props);
    actor.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return actor;
}

// Comes from the calendar, as a number or an English name. Anything else must not get
// into a style of the shell.
function safeColor(...texts) {
    const color = new Pango.Color();
    return texts.some(t => t && color.parse(t)) ? color.to_string().replace(/(..)../g, '$1') : '#62a0ea';
}

class Page {
    constructor() {
        this.actor = column({style_class: 'cw-agenda-page'});
    }

    clear() {
        this.actor.destroy_all_children();
    }
}

export class Agenda {
    // menu is the calendar menu, or null for the to-dos alone
    constructor(settings, helper, menu, withTodos) {
        this._settings = settings;
        this._helper = helper;
        this._timers = new Timers();
        this._events = [];
        this.actor = column({style_class: 'cw-card cw-agenda'});
        if (menu)
            this._buildEvents(menu);
        if (withTodos) {
            this.todos = new Todos(settings, helper);
            this.actor.add_child(this.todos.actor);
            this.todos.actor.connect('notify::visible', () => this._sync());
        }
        this._sync();
    }

    _buildEvents(menu) {
        this._menu = menu;
        this._calendar = menu._calendar;
        this._day = dayOf(this._calendar._selectedDate);
        this._details = new Details(this.actor, event => this._when(event));
        this._part = column();
        const bar = row({style_class: 'cw-agenda-tabs'});
        bar.layout_manager.homogeneous = true;
        const add = page => {
            const tab = new St.Button({style_class: 'cw-tab', can_focus: true, x_expand: true});
            tab.connect('clicked', () => {
                this._settings.set_string('agenda-tab', page);
                this._select(page);
            });
            bar.add_child(tab);
            return tab;
        };
        this._tabs = {day: add('day'), week: add('week')};
        this._tabs.week.label = 'Week';
        this._part.add_child(bar);
        this._pages = {day: new Page(), week: new Page()};
        Object.values(this._pages).forEach(p => this._part.add_child(p.actor));
        this._line = new St.Widget({style_class: 'cw-line', x_expand: true});
        this._part.add_child(this._line);
        this.actor.add_child(this._part);

        // The shell builds the days again for every change, so the dots follow each time
        const agenda = this;
        this._calendar._rebuildCalendar = function () {
            Object.getPrototypeOf(this)._rebuildCalendar.call(this);
            agenda._markDays();
            agenda._later();
        };
        this._calendar.connectObject('selected-date-changed', (_c, date) => {
            this._day = dayOf(new Date(date.to_unix() * 1000));
            this._render();
            this._later();
        }, this);
        // The shell watches the calendars already
        this._calendar._eventSource.connectObject('changed', () => {
            this._stale = true;
            this._later();
        }, this);
        this._unwatch = this._helper.watch('events', () => {
            this._stale = true;
            this._later();
        });
        this._select(this._settings.get_string('agenda-tab'));
    }

    _select(page) {
        this._page = page;
        for (const name of ['day', 'week']) {
            this._tabs[name].checked = name === page;
            this._pages[name].actor.visible = name === page;
        }
        this._render();
    }

    opened() {
        this._helper.opened();
        this._open = true;
        this._stale = true;
        if (this._calendar) {
            this._later();
            // Events pass while the menu is open
            const tick = () => this._timers.set('tick', 60 * 1000, () => {
                if (!this._details.isOpen)
                    this._render();
                tick();
            });
            tick();
        }
        this.todos?.opened();
    }

    // Only once: the calendars tell when something changes, and the to-dos are read quickly
    preload() {
        if (this._open || this._preloaded)
            return;
        this._preloaded = true;
        this._stale = true;
        const done = [this._calendar ? this._fetch() : null, this.todos?.preload()];
        Promise.allSettled(done).then(results => {
            if (this._destroyed)
                return;
            results.filter(r => r.status === 'rejected')
                .forEach(r => console.warn(`[calendar-widgets] events: ${r.reason.message}`));
            if (!this._open)
                this._helper.closed();
        });
    }

    closed() {
        this._open = false;
        this._timers.clearAll();
        this._details?.close(false);
        this._helper.closed();
        this.todos?.closed();
        // A click on a day of the week only shows that day until the menu closes
        if (this._calendar)
            this._select(this._settings.get_string('agenda-tab'));
    }

    // Several changes at once make one request
    _later() {
        if (this._open) {
            this._timers.set('fetch', 50, () => this._fetch().catch(e => {
                if (!this._destroyed && !isCancelled(e))
                    console.warn(`[calendar-widgets] events: ${e.message}`);
            }));
        }
    }

    // The days that the calendar shows, and the week from the selected one
    get _range() {
        const buttons = this._calendar._buttons;
        const first = Math.min(buttons[0]._date, plusDays(this._day, -1));
        const last = Math.max(buttons.at(-1)._date, plusDays(this._day, 7));
        return [unix(dayOf(new Date(first))), unix(plusDays(new Date(last), 1))];
    }

    async _fetch() {
        const [from, to] = this._range;
        if (!this._stale && this._from <= from && this._to >= to)
            return;
        this._stale = false;
        const id = this._request = (this._request ?? 0) + 1;
        const {calendars, failed, events} = await this._helper.request('events', {from, to});
        if (this._destroyed || id !== this._request)
            return;
        // A calendar that is slow this time still has the events from before
        if (failed && failed === calendars && this._from !== undefined)
            return;
        this._calendars = calendars;
        this._from = from;
        this._to = to;
        this._events = events.map(e => ({...e, color: safeColor(e.color, e.calendarColor)}))
            .sort((a, b) => b.allDay - a.allDay || a.start - b.start || a.title.localeCompare(b.title));
        this._markDays();
        this._render();
        this._sync();
    }

    _on(date) {
        const from = unix(dayOf(date));
        const to = unix(plusDays(date, 1));
        return this._events.filter(e => e.start < to && (e.end > from || e.start >= from));
    }

    _markDays() {
        if (this._from === undefined)
            return;
        for (const button of this._calendar._buttons) {
            const date = unix(dayOf(button._date));
            if (date < this._from || date >= this._to)
                continue;
            button.remove_style_class_name('calendar-day-with-events');
            const colors = [...new Set(this._on(button._date).map(e => e.color))].slice(0, MAX_DOTS);
            button._cwDots?.destroy();
            button._cwDots = null;
            if (!colors.length)
                continue;
            if (!button._cwBox) {
                const text = button.label;
                button.y_expand = false; // or its content would stretch the row in a tall menu
                button._cwBox = new St.Widget({layout_manager: new Clutter.BinLayout(), x_expand: true, y_expand: true});
                button._cwBox.add_child(new St.Label({
                    text, x_expand: true, y_expand: true,
                    x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
                }));
                button.accessible_name = text;
                button.child = button._cwBox;
            }
            button._cwDots = new St.BoxLayout({
                style_class: 'cw-dots', x_expand: true, y_expand: true,
                x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.END,
            });
            colors.forEach(color => button._cwDots.add_child(this._dot(color, 'cw-day-dot')));
            button._cwBox.add_child(button._cwDots);
        }
    }

    _dot(color, style) {
        return new St.Widget({style_class: style, style: `background-color: ${color};`, y_align: Clutter.ActorAlign.CENTER});
    }

    _render() {
        const today = dayOf(new Date());
        const isToday = this._day.getTime() === today.getTime();
        this._tabs.day.label = isToday ? 'Today' : format(this._day, '%a %b %-d');
        // One at a time, the other is made when it is shown
        this._pages.day.clear();
        this._pages.week.clear();
        if (this._from === undefined)
            return;
        if (this._page === 'day')
            this._renderDay(isToday);
        else
            this._renderWeek(today);
    }

    _renderDay(isToday) {
        const page = this._pages.day.actor;
        const now = Date.now() / 1000;
        const past = e => e.end <= now && e.start < now;
        let events = this._on(this._day);
        const more = events.length - MAX_DAY;
        // Those that are over leave first
        if (more > 0) {
            const over = events.filter(past);
            const gone = new Set(over.slice(0, more));
            events = events.filter(e => !gone.has(e)).slice(0, MAX_DAY);
        }
        events.forEach(e => page.add_child(this._event(e, past(e))));
        page[events.length ? 'remove_style_class_name' : 'add_style_class_name']('cw-agenda-empty');
        if (!events.length)
            page.add_child(label('No events', 'cw-dim'));
        if (more > 0)
            page.add_child(label(`${more} more`, 'cw-dim'));
        const next = this._on(plusDays(this._day, 1)).filter(e => e.start >= unix(plusDays(this._day, 1)));
        const first = next.find(e => !e.allDay) ?? next[0];
        if (first) {
            const day = isToday ? 'Tomorrow' : format(plusDays(this._day, 1), '%A');
            page.add_child(ellipsized(first.allDay
                ? `${day}: ${first.title}`
                : `${day} starts at ${clock(first.start)} with “${first.title}”`, 'cw-dim', {y_align: Clutter.ActorAlign.START}));
        }
    }

    _event(event, past) {
        const box = row({style_class: 'cw-event-content'});
        box.add_child(new St.Widget({style_class: 'cw-event-bar', style: `background-color: ${event.color};`, y_expand: true}));
        const texts = column();
        const top = row({style_class: 'cw-event-top'});
        top.add_child(ellipsized(event.title, 'cw-bold cw-small'));
        if (event.important)
            top.add_child(label('!', IMPORTANT, {accessible_name: 'Important'}));
        if (event.categories.length)
            top.add_child(ellipsized(event.categories[0], 'cw-chip'));
        texts.add_child(top);
        texts.add_child(ellipsized([this._time(event), event.place.split('\n')[0]].filter(t => t).join(' · '), 'cw-dim'));
        box.add_child(texts);
        const button = new St.Button({
            style_class: 'cw-event', child: box, can_focus: true, x_expand: true, y_expand: false,
            accessible_name: event.title, opacity: past ? 130 : 255,
        });
        button.connect('clicked', () => {
            if (this._menu._eventsItem._calendarApp)
                this._menu._eventsItem.vfunc_clicked();
        });
        this._details.watch(button, event);
        return button;
    }

    // With the days, for the details
    _when({start, end, allDay}) {
        const day = seconds => format(new Date(seconds * 1000), '%a, %b %-d');
        if (allDay) {
            // The end is the midnight after the last day
            const first = day(start), last = day(Math.max(start, end - 1));
            return first === last ? `${first} · all day` : `${first} – ${last}`;
        }
        if (end <= start)
            return `${day(start)} · ${clock(start)}`;
        return day(start) === day(end) ? `${day(start)} · ${clock(start)} – ${clock(end)}`
            : `${day(start)}, ${clock(start)} – ${day(end)}, ${clock(end)}`;
    }

    // On the selected day
    _time(event) {
        const from = unix(this._day);
        const to = unix(plusDays(this._day, 1));
        if (event.start <= from && event.end >= to) {
            if (event.end - event.start < 1.5 * DAY)
                return 'All day';
            // The end is the midnight after the last day
            return `Until ${format(new Date((event.end - 1) * 1000), '%b %-d')}`;
        }
        if (event.start < from)
            return `Until ${clock(event.end)}`;
        if (event.end <= event.start)
            return clock(event.start);
        return `${clock(event.start)} – ${event.end > to ? format(new Date(event.end * 1000), '%a ') : ''}${clock(event.end)}`;
    }

    // A column for each of the next days
    _renderWeek(today) {
        const days = row({style_class: 'cw-week'});
        days.layout_manager.homogeneous = true;
        for (let i = 0; i < WEEK_DAYS; i++) {
            const date = plusDays(this._day, i);
            const events = this._on(date);
            const box = column({style_class: 'cw-week-column'});
            const isToday = date.getTime() === today.getTime();
            box.add_child(label(format(date, '%a %-d'), isToday ? 'cw-week-day cw-week-today' : 'cw-week-day', {x_align: Clutter.ActorAlign.CENTER}));
            const shown = events.length > MAX_WEEK ? MAX_WEEK - 1 : MAX_WEEK;
            events.slice(0, shown).forEach(event => box.add_child(this._weekEvent(event, date)));
            if (events.length > shown)
                box.add_child(label(`+${events.length - shown}`, 'cw-week-text cw-dim', {x_align: Clutter.ActorAlign.CENTER}));
            const button = new St.Button({
                style_class: 'cw-week-button', child: box, can_focus: true, x_expand: true, y_expand: true,
                accessible_name: `${format(date, '%A %-d')}, ${events.map(e => e.title).join(', ') || 'no events'}`,
            });
            // At the top, however many events there are
            box.set({y_expand: true, y_align: Clutter.ActorAlign.START});
            button.connect('clicked', () => {
                this._calendar.setDate(date);
                this._select('day');
            });
            days.add_child(button);
        }
        days.y_expand = true;
        this._pages.week.actor.add_child(days);
    }

    _weekEvent(event, date) {
        const box = row({style_class: 'cw-week-event', y_expand: false, reactive: true, track_hover: true});
        this._details.watch(box, event);
        box.add_child(new St.Widget({style_class: 'cw-week-bar', style: `background-color: ${event.color};`, y_expand: true}));
        const texts = column();
        const time = label(!event.allDay && event.start >= unix(date) ? clock(event.start) : 'All day', 'cw-week-text cw-dim');
        time.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        texts.add_child(time);
        const title = label(event.title, event.title.length > SHORT ? 'cw-week-text cw-bold cw-week-two' : 'cw-week-text cw-bold', {natural_width: 40, x_expand: true});
        // Two lines, as the height of the style allows
        title.clutter_text.set({line_wrap: event.title.length > SHORT, line_wrap_mode: Pango.WrapMode.WORD_CHAR, ellipsize: Pango.EllipsizeMode.END});
        const line = row({style_class: 'cw-week-title'});
        if (event.important)
            line.add_child(label('!', `${IMPORTANT} cw-week-text`, {accessible_name: 'Important', y_align: Clutter.ActorAlign.START}));
        line.add_child(title);
        texts.add_child(line);
        box.add_child(texts);
        return box;
    }

    // Hides what is not set up, and the card when nothing is left
    _sync() {
        const events = !!this._part && this._calendars !== 0;
        const todos = this.todos?.actor.visible ?? false;
        if (this._part) {
            this._part.visible = events;
            this._line.visible = todos;
            // The to-dos get the room that is left
            this._part.y_expand = !todos;
        }
        this.actor.visible = events || todos;
    }

    destroy() {
        this._destroyed = true;
        this._timers.clearAll();
        this._details?.destroy();
        this._unwatch?.();
        this.todos?.destroy();
        if (this._calendar) {
            this._calendar.disconnectObject(this);
            this._calendar._eventSource.disconnectObject(this);
            delete this._calendar._rebuildCalendar;
            this._calendar._rebuildCalendar();
            this._calendar._update();
        }
        this.actor.destroy();
    }
}
