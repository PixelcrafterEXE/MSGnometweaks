// Puts the widgets into the three columns of the calendar menu, in the order of the setting `layout`:
// beside the notifications, below the calendar, and in a column of its own at the right.
// Without notifications their column goes away, and its widgets move to the top of the right one.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Agenda} from './agenda.js';
import {Canteen} from './canteen.js';
import {Connect} from './connect.js';
import {Departures} from './departures.js';
import {Glass} from './glass.js';
import {Helper} from './helper.js';
import {balance} from './balance.js';
import {Home} from './home.js';
import {LockPhotos} from './lockphotos.js';
import {Location} from './location.js';
import {Lyrics} from './lyrics.js';
import {Morph} from './morph.js';
import {Photos} from './photos.js';
import {Playback, PlayerCard} from './player.js';
import {Power} from './power.js';
import {Remote} from './remote.js';
import {Http, Timers, column, scaleFactor, row} from './util.js';
import {Weather} from './weather.js';

const MAP_HEIGHT = 300; // over the notifications, when there is no photo to cover
// Height of the photo for its width. Further from a square, too much of the picture is cut off.
const SPACE = 8; // between the widgets, as in stylesheet.css
const PHOTO_USUAL = 0.8;
const BALANCE = 400; // milliseconds, until the menu has closed or a widget is laid out
const PHOTO_LEAST = 0.5; // of the width of its column, else it is hidden
const MAP_LEAST = 140; // pixels that are empty, then the map stays open there
const BLANK = 60; // pixels that the agenda can be higher than its content

const PRELOAD = 15 * 60; // seconds, while the menu is closed
const SETTLED = 3000; // milliseconds that the menu is open until most widgets have their data

// What the widgets know. They go when the screen is locked, and the shell also starts an extension
// again when another one before it stops.
const memory = {photos: {}, weather: {}, departures: {}, canteen: {}};

const SHOW = ['player', 'agenda', 'todos', 'weather', 'photos', 'home', 'departures', 'canteen']
    .map(name => `show-${name}`);

// Every widget is in there once, also when the setting comes from another version
function layoutOf(settings) {
    const defaults = settings.get_default_value('layout').deepUnpack();
    const seen = new Set();
    const known = defaults.flat();
    const layout = defaults.map((_c, i) => (settings.get_value('layout').deepUnpack()[i] ?? [])
        .filter(name => known.includes(name) && !seen.has(name) && seen.add(name)));
    defaults.forEach((names, i) => layout[i].push(...names.filter(name => !seen.has(name))));
    // The notifications can't leave their column
    if (!layout[0].includes('notifications')) {
        layout.forEach((names, i) => (layout[i] = names.filter(name => name !== 'notifications')));
        layout[0].push('notifications');
    }
    return layout;
}

export default class CalendarWidgets {
    constructor(extension) {
        this._extension = extension;
    }

    enable() {
        this._settings = this._extension.getSettings();
        // The shell reads metadata.json only at login, but an update should not need one
        const known = Main.extensionManager.lookup(this._extension.uuid);
        if (known && !known.sessionModes.includes('unlock-dialog'))
            known.sessionModes = ['user', 'unlock-dialog'];
        Main.sessionMode.connectObject('updated', () => this._switchMode(), this);
        this._switchMode();
    }

    // While the screen is locked, there are only the photos, if they are wanted
    _switchMode() {
        const locked = Main.sessionMode.currentMode === 'unlock-dialog';
        if (locked === this._locked)
            return;
        this._stopMode();
        this._locked = locked;
        if (!locked)
            this._start();
        else if (this._settings.get_boolean('lock-screen-photos') && Main.screenShield?._dialog)
            this._lockPhotos = new LockPhotos(this._settings, Main.screenShield._dialog);
    }

    _stopMode() {
        this._lockPhotos?.destroy();
        this._lockPhotos = null;
        if (this._locked === false)
            this._end();
        this._locked = undefined;
    }

    _start() {
        this._build();
        this._settings.connectObject(
            ...SHOW.flatMap(key => [`changed::${key}`, () => {
                this._remove();
                this._build();
            }]),
            'changed::collapse-notifications', () => this._balance(true),
            'changed::layout', () => this._balance(true),
            'changed::balance-columns', () => this._balance(true),
            // Not with those above, as a button in the menu switches it
            'changed::show-lyrics', () => this._switchLyrics(),
            'changed::lyrics-players', () => this._updateLyrics(),
            'changed::transparent-menus', () => this._updateGlass(), this);
        this._updateGlass();
    }

    disable() {
        Main.sessionMode.disconnectObject(this);
        this._stopMode();
        this._settings = null;
    }

    _end() {
        this._settings.disconnectObject(this);
        this._remove();
        this._glasses.forEach(g => g.destroy());
        this._glasses = [];
    }

    _updateGlass() {
        this._glasses?.forEach(g => g.destroy());
        this._glasses = this._settings.get_boolean('transparent-menus')
            ? [Main.panel.statusArea.dateMenu.menu, Main.panel.statusArea.quickSettings.menu].map(m => new Glass(m)) : [];
    }

    _build() {
        const shown = name => this._settings.get_boolean(`show-${name}`);
        const menu = Main.panel.statusArea.dateMenu;
        this._http = new Http();
        this._widgets = [];
        this._timers = new Timers();
        this._power = new Power(() => this._lyrics?.refresh());
        this._moved = new Map(); // widgets that left their column, and where they are
        this._pane = menu._messageList;
        this._view = this._pane._messageView;
        this._menu = menu.menu;

        this._area = this._pane.get_parent();
        this._box = this._pane._scrollView.get_parent();
        this._controls = this._box.get_last_child(); // with the button that clears
        this._area.add_style_class_name('cw-menu');
        this._morph = new Morph(this._area, () => this._fitPhoto());

        // Not only for the weather, the departures need it too
        this._addWidget(new Location(this._settings));

        // Right column
        this._column = column({style_class: 'cw-column', x_expand: false});
        this._area.add_child(this._column);
        this._photos = this._weather = this._stack = null;
        this._pinned = 0;
        if (shown('weather') || shown('photos')) {
            // The weather lies over the photo, which leaves room for it while it is small
            this._stack = new St.Widget({style_class: 'cw-stack', layout_manager: new Clutter.BinLayout(), x_expand: true, y_expand: false});
            const below = column({style_class: 'cw-below', y_expand: true});
            this._stack.add_child(below);
            this._stack.connect('notify::width', () => this._fitPhoto());
            if (shown('photos')) {
                this._photos = this._addWidget(new Photos(this._settings, this._http, false, memory.photos));
                this._photos.onReady = () => {
                    this._showColumn();
                    this._fitPhoto();
                };
                below.add_child(this._photos.actor);
            }
            if (shown('weather')) {
                const weather = this._addWidget(new Weather(this._settings, this._http, this._power, memory.weather));
                this._weather = weather;
                weather.space = () => {
                    const closed = weather.closedHeight;
                    if (this._photos?.actor.visible)
                        return this._stack.height - closed;
                    return Math.min(MAP_HEIGHT * scaleFactor(), this._area.height / 2);
                };
                // It unfolds over the notifications, instead of making the menu taller
                weather._map.actor.connect('notify::visible', actor => {
                    const over = actor.visible && !this._pinned && this._stack.get_parent() === this._box;
                    this._pane.height = over ? this._pane.height : -1;
                });
                const space = new St.Widget({x_expand: true});
                below.add_child(space);
                this._stack.add_child(weather.actor);
                this._resizeWeather = () => (space.height = weather.closedHeight + this._pinned);
                const resize = () => {
                    // Not while a layout is going on
                    global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
                        if (!weather._destroyed)
                            this._resizeWeather();
                        return false;
                    });
                };
                weather._button.connect('notify::height', resize);
                weather.actor.connect('notify::visible', () => {
                    resize();
                    this._showColumn();
                    this._fitPhoto();
                });
            }
        }
        this._departures = shown('departures') ? this._addWidget(new Departures(this._settings, this._http, memory.departures)) : null;
        this._canteen = shown('canteen') ? this._addWidget(new Canteen(this._settings, this._http, memory.canteen)) : null;
        this._home = shown('home') ? this._addWidget(new Home(this._settings, this._http)) : null;
        [this._departures, this._canteen, this._home].filter(w => w).forEach(widget => {
            const {actor} = widget;
            // Before the layout, or the menu would be too high for a frame
            widget.onChanged = () => this._fitPhoto();
            actor.connect('notify::height', () => this._fitPhoto());
            actor.connect('notify::visible', () => {
                this._showColumn();
                this._fitPhoto();
            });
        });

        this._displays = menu._eventsItem.get_parent();
        this._agenda = null;
        // Events and to-dos in one card. Without the events, those of the shell stay.
        if (shown('agenda') || shown('todos')) {
            this._helper = new Helper();
            this._events = menu._eventsItem;
            this._agenda = this._addWidget(new Agenda(this._settings, this._helper, shown('agenda') ? menu : null, shown('todos')));
            this._agenda.actor.connect('notify::visible', () => this._showColumn());
            this._agenda.actor.connect('notify::height', () => this._fitPhoto());
            if (shown('agenda'))
                this._displays.remove_child(this._events);
        }

        // Players: these cards instead of those of the shell
        this._playbacks = new Map();
        this._connect = new Connect(this._settings);
        this._ownPlayers = shown('player');
        this._players = column({style_class: 'cw-players', reactive: true});
        this._dots = row({style_class: 'cw-dots', x_expand: false, x_align: Clutter.ActorAlign.CENTER, visible: false});
        this._players.add_child(this._dots);
        this._page = null;
        this._scrolled = 0;
        this._players.connect('scroll-event', (_a, event) => this._scrollPlayers(event));
        this._lyrics = null;
        const source = this._view._mediaSource;
        if (this._ownPlayers) {
            source.disconnectObject(this._view);
            [...this._view._playerToMessage.keys()].forEach(p => this._view._removePlayer(p));
        }
        source.connectObject(
            'player-added', (_s, player) => this._addPlayer(player),
            'player-removed', (_s, player) => this._removePlayer(player), this);
        source.players.forEach(player => this._addPlayer(player));
        this._remotes = ['octo', 'spotify'].map(app => this._addWidget(new Remote(app, this._connect, {
            power: this._power,
            isHere: device => [...this._playbacks.values()].some(({playback}) => playback && !playback.remote &&
                playback.name.split('.')[0] === app && this._connect.get(app).isHere(device, playback)),
            onAdded: create => this._addPlayer(`remote ${app}`, create),
            onRemoved: () => this._removePlayer(`remote ${app}`),
            onProblem: (title, text) => Main.notifyError(title, text),
        })));
        this._switchLyrics();

        this._view.connectObject(
            'notify::empty', () => this._balance(true),
            'notify::height', () => this._fitPhoto(), this);
        this._arrange();
        this._balanceSoon();
        this._menu.connectObject('open-state-changed', (_m, open) => {
            // Also after it has closed, so that it doesn't open with the old arrangement
            this._held = false;
            this._morph.stop();
            open ? this._balance() : this._balanceSoon();
            this._held = open; // nothing moves to another column while someone looks
            if (open) {
                this._opened = Date.now();
                this._fitPhoto();
                this._frontPlaying();
            } else {
                this._report();
            }
            this._widgets.forEach(w => open ? w.opened() : w.closed());
        }, this);
        if (this._menu.isOpen)
            this._widgets.forEach(w => w.opened());
        // It takes a moment until names can be resolved
        Gio.NetworkMonitor.get_default().connectObject('network-changed', (_m, available) =>
            available && this._timers.set('preload', 3000, () => this._preload()), this);
        this._timers.set('preload', 500, () => this._preload());
    }

    // So that the menu opens with everything in its place, and not one widget after another
    _preload() {
        this._timers.set('preload', PRELOAD * 1000, () => this._preload());
        if (!this._menu.isOpen && Gio.NetworkMonitor.get_default().network_available)
            this._widgets.forEach(w => w.preload?.());
    }

    _addWidget(widget) {
        this._widgets.push(widget);
        return widget;
    }

    get _actors() {
        return {
            player: this._players, weather: this._stack, agenda: this._agenda?.actor,
            departures: this._departures?.actor, canteen: this._canteen?.actor, home: this._home?.actor,
        };
    }

    _balanceSoon() {
        this._timers.set('balance', BALANCE, () => this._balance());
    }

    // Moves widgets from full columns to emptier ones, when that makes the menu lower
    _balance(always = false) {
        // Not under the pointer while the map is used
        const busy = this._held || (this._menu.isOpen && this._weather?.grown);
        const moved = busy ? this._moved : this._settings.get_boolean('balance-columns') ? this._best() : new Map();
        const same = moved.size === this._moved.size && [...moved].every(([name, column]) => this._moved.get(name) === column);
        this._moved = moved;
        if (always || !same)
            this._arrange();
    }

    _best() {
        const [, middle] = this._area.get_children();
        const collapse = this._settings.get_boolean('collapse-notifications') && this._view.empty;
        const space = SPACE * scaleFactor();
        const actors = this._actors;
        const height = (actor, width) => actor.get_preferred_height(width)[1];
        const width = (actor, usual) => actor.has_allocation() && actor.width > 1 ? actor.width : usual * scaleFactor();
        const widths = [width(this._box, 414), width(this._displays, 344), width(this._column, 290)];
        const own = Object.values(actors).filter(a => a?.visible && a.get_parent() === this._displays);
        const agenda = actors.agenda?.visible ? layoutOf(this._settings).findIndex(names => names.includes('agenda')) : -1;
        const inColumn = column => column === 0 && collapse ? 2 : column;

        const bases = [
            collapse ? 0 : height(this._view, widths[0]) + height(this._controls, widths[0]) + space,
            height(middle, -1) - own.reduce((all, a) => all + height(a, widths[1]) + space, 0),
            0,
        ];
        // The events belong to the calendar and stay. They fill what is left.
        const filled = inColumn(agenda);
        if (agenda >= 0)
            bases[filled] += height(actors.agenda, widths[filled]) + space;
        const widgets = layoutOf(this._settings).flatMap((names, column) => names
            .filter(name => !['agenda', 'notifications'].includes(name) && actors[name]?.visible)
            .map(name => ({
                name, home: inColumn(column),
                grows: name === 'weather' && this._weather?.actor.visible ? MAP_LEAST * scaleFactor() : undefined,
                heights: widths.map((w, i) => {
                    if (i === 0 && collapse)
                        return null;
                    if (name !== 'weather')
                        return height(actors[name], w);
                    // Each photo has another shape, for which nothing should move
                    const photo = this._photos?.ready ? w * PHOTO_USUAL : 0;
                    const weather = this._weather?.actor.visible ? this._weather.closedHeight : 0;
                    return photo + weather + (photo && weather ? space : 0);
                }),
            })));
        return balance(bases.map((base, i) => ({
            base, fills: i === 0 && collapse ? Infinity : i === filled ? BLANK * scaleFactor() : 0,
        })), widgets, space, this._moved);
    }

    // Smoothly while someone looks
    _change(change) {
        if (!this._held || !this._area.mapped) {
            change();
            return;
        }
        const own = () => Object.values(this._actors).filter(actor => actor);
        // Not the whole pane, as other widgets slide into it
        const fade = () => [...own(), this._pane._scrollView, this._controls];
        fade.parents = [this._displays];
        this._morph.run(() => {
            change();
            // The first time, some heights are still those of the old widths
            this._fitNow();
            this._area.get_allocation_box();
            this._fitNow();
        }, () => [this._area.get_children()[1], ...own().filter(actor => actor.get_parent() !== this._displays)], fade);
    }

    _arrange() {
        this._change(() => this._arrangeNow());
    }

    _arrangeNow() {
        const collapse = this._settings.get_boolean('collapse-notifications') && this._view.empty;
        this._collapsed = collapse;
        this._pane.visible = !collapse && Main.sessionMode.hasNotifications;
        this._weather?.collapse(false);
        this._players.visible = this._players.get_children().some(actor => actor.visible);

        const actors = this._actors;
        Object.values(actors).filter(actor => actor).forEach(actor => {
            actor.get_parent()?.remove_child(actor);
            ['cw-above', 'cw-under'].forEach(name => actor.remove_style_class_name(name));
        });
        const [left, middle, right] = layoutOf(this._settings).map(names => names.filter(name => !this._moved.has(name)));
        this._moved.forEach((column, name) => [left, middle, right][column].push(name));
        const above = left.slice(0, left.indexOf('notifications'));
        const below = left.slice(above.length + 1);
        const add = (names, parent, index) => names.map(name => actors[name]).filter(actor => actor)
            .forEach((actor, i) => parent.insert_child_at_index(actor, index + i));
        if (collapse) {
            add([...above, ...below, ...right], this._column, 0);
        } else {
            add(above, this._box, 0);
            // Below the button that clears the notifications
            add(below, this._box, this._box.get_n_children());
            add(right, this._column, 0);
            above.forEach(name => actors[name]?.add_style_class_name('cw-above'));
            below.forEach(name => actors[name]?.add_style_class_name('cw-under'));
        }
        // Above the clocks and the weather of the shell, but below its events if those are there
        add(middle, this._displays, this._events || Main.panel.statusArea.dateMenu._eventsItem.get_parent() !== this._displays ? 0 : 1);

        const wide = this._players.get_parent() === this._box;
        this._playbacks.forEach(({card}) => card?.setNarrow(!wide));
        const stretch = this._settings.get_boolean('balance-columns');
        // It takes what is left in its column, but the notifications need that in theirs
        if (this._agenda)
            this._agenda.actor.y_expand = this._agenda.actor.get_parent() !== this._box;
        // Without it, the last card does when no column should have a gap
        const cards = ['departures', 'canteen', 'home'].map(name => actors[name]).filter(actor => actor);
        cards.forEach(actor => (actor.y_expand = false));
        if (stretch) {
            for (const parent of [this._column, this._displays]) {
                if (this._agenda?.actor.visible && this._agenda.actor.get_parent() === parent)
                    continue;
                const last = parent.get_children().findLast(actor => cards.includes(actor) && actor.visible);
                if (last)
                    last.y_expand = true;
            }
        }
        this._showColumn();
        // The placeholder would lie behind the widgets
        if (!collapse) {
            const alone = !(wide && this._players.visible) && !(this._stack?.visible && this._stack.get_parent() === this._box);
            this._pane._placeholder.opacity = alone ? 255 : 0;
        }
        this._fitPhoto();
    }

    // Tells the preferences which widgets had nothing to show
    _report() {
        if (Date.now() - (this._opened ?? Date.now()) < SETTLED)
            return;
        const visible = {
            player: !this._ownPlayers || this._players.visible,
            weather: this._weather?.actor.visible, photos: this._photos?.ready, home: this._home?.actor.visible,
            departures: this._departures?.actor.visible, canteen: this._canteen?.actor.visible,
        };
        const empty = Object.keys(visible).filter(name => this._settings.get_boolean(`show-${name}`) && !visible[name]);
        if (empty.join() !== this._settings.get_strv('nothing-to-show').join())
            this._settings.set_strv('nothing-to-show', empty);
    }

    // Widgets with nothing to show hide, and without any the column would only be an empty place
    _showColumn() {
        const visible = Object.values(this._actors).map(actor => !!actor?.visible).join();
        if (visible !== this._visible)
            this._balanceSoon();
        this._visible = visible;
        if (this._stack)
            this._stack.visible = !!this._weather?.actor.visible || !!this._photos?.ready;
        const some = this._column.get_children().some(actor => actor.visible);
        if (some !== this._column.visible)
            this._change(() => (this._column.visible = some));
    }

    // The photo gets the height that is left beside the other columns, and only shows when that is
    // enough.
    _fitPhoto() {
        if (this._fitting || this._morph.running)
            return;
        this._fitting = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._fitting = 0;
            if (!this._morph.running)
                this._fitNow();
            return false;
        });
    }

    // Not while a layout is going on
    _fitNow() {
        const natural = actor => actor.visible ? actor.get_preferred_height(actor.width || -1)[1] : 0;
        const space = SPACE * scaleFactor();
        const between = actors => Math.max(0, actors.filter(a => a.visible).length - 1) * space;
        const [, middle] = this._area.get_children();
        if (!middle)
            return; // the menu is being taken apart
        // Its height without the photo, which takes what is left
        const fixed = actor => actor !== this._stack ? natural(actor)
            : this._weather?.actor.visible ? this._weather.closedHeight + (this._photos ? space : 0) : 0;
        const sum = (actors, height) => actors.reduce((all, actor) => all + height(actor), 0);
        // Of a column, without the photo and the map
        const used = parent => {
            const actors = parent.get_children();
            if (parent === this._box)
                return sum(actors.filter(a => a !== this._pane._scrollView), fixed) + natural(this._view) + space;
            if (parent === this._column)
                return sum(actors, fixed) + between(actors);
            return natural(middle) - sum(actors, natural) + sum(actors, fixed);
        };

        if (!this._stack) {
            this._pane._scrollView.y_expand = true;
            return;
        }
        // Lays out what was just opened or moved. Until then, the widths are only what the widgets
        // would like, and the photo would jump a frame later.
        this._stack.get_allocation_box();
        const own = this._stack.get_parent();
        const most = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex).height - 5 * space;
        const room = most - used(own);
        const others = [this._pane.visible && this._box, this._displays, this._column.visible && this._column]
            .filter(parent => parent && parent !== own);
        // What the highest of the other columns leaves empty here
        const empty = this._settings.get_boolean('balance-columns')
            ? Math.min(room, Math.max(0, ...others.map(used)) - used(own)) : 0;
        // Decided for the highest photo, so that the map doesn't come and go with each of them
        const least = MAP_LEAST * scaleFactor() + (this._photos?.ready ? this._stack.width : 0);
        const pin = !!this._weather?.actor.visible && empty >= least;
        let photo = 0;
        if (this._photos) {
            // As wide as the column, and a square or as low as a wide picture is
            const {width} = this._stack;
            const shape = Math.max(PHOTO_LEAST, Math.min(1, this._photos.shape));
            // Without the map, it fills what it can
            const wanted = Math.max(width * shape, pin ? 0 : Math.min(width, empty));
            const height = Math.floor(Math.min(room, wanted));
            this._photos.fits = width > 0 && height >= width * PHOTO_LEAST - 1;
            if (this._photos.fits)
                // Only for another photo, and not when the map moves with it at once
                this._photos.resize(Math.round(width), height, shape !== this._shape && !pin);
            this._shape = shape;
            photo = this._photos.actor.visible ? height : 0;
        }
        const pinned = pin ? Math.floor(empty - photo) : 0;
        if (pinned !== this._pinned) {
            this._pinned = pinned;
            this._resizeWeather();
        }
        this._weather?.pin(pinned);
        this._pane._scrollView.y_expand = true;
    }

    _addPlayer(player, create = onChanged => new Playback(player, onChanged)) {
        if (this._playbacks.has(player))
            return;
        const entry = {};
        entry.playback = create(() => {
            entry.card?.update();
            this._updateLyrics();
        });
        this._playbacks.set(player, entry);
        if (this._ownPlayers) {
            entry.card = new PlayerCard(entry.playback, this._connect, {
                settings: this._settings,
                onMoved: () => this._remotes.forEach(remote => remote.moved()),
            });
            this._players.insert_child_below(entry.card.actor, this._dots);
        }
        this._updateLyrics();
        this._showPlayers();
    }

    _removePlayer(player) {
        const entry = this._playbacks.get(player);
        if (!entry)
            return;
        this._playbacks.delete(player);
        entry.playback.destroy();
        entry.card?.destroy();
        this._updateLyrics();
        this._showPlayers();
    }

    _switchLyrics() {
        this._lyrics?.destroy();
        this._lyrics = this._settings.get_boolean('show-lyrics') ? new Lyrics(this._settings, this._http, this._connect, this._power) : null;
        this._updateLyrics();
    }

    _hasLyrics(playback) {
        return this._settings.get_strv('lyrics-players').some(n => playback.name === n || playback.name.startsWith(`${n}.`));
    }

    // After music has moved, an app has the same song here and on the other device. That is one player.
    // The web player of Spotify is a device too, and here it is the browser that plays.
    _oneOfEach() {
        const entries = [...this._playbacks.values()].filter(e => e.playback);
        const locals = entries.filter(e => !e.playback.remote);
        locals.forEach(e => (e.hidden = false));
        for (const remote of entries.filter(e => e.playback.remote)) {
            const appOf = e => e.playback.name.split('.')[0];
            const same = locals.filter(e => e.playback.player.trackTitle === remote.playback.player.trackTitle);
            const here = same.some(e => e.playback.playing && (appOf(e) === appOf(remote) || appOf(remote) === 'spotify'));
            same.filter(e => appOf(e) === appOf(remote)).forEach(e => (e.hidden = !here));
            remote.hidden = here;
        }
    }

    // One player at a time, with a dot for each. One that starts to play comes to the front.
    _choosePlayer() {
        const shown = [...this._playbacks.values()].filter(e => e.card && !e.hidden);
        let page = shown.includes(this._page) ? this._page : null;
        for (const entry of shown) {
            const {playing} = entry.playback;
            if (playing && !entry.played && !page?.playback.playing)
                page = entry;
            entry.played = playing;
        }
        page ??= shown.find(e => e.playback.playing) ?? shown[0] ?? null;
        this._turnTo(page, shown);
    }

    // An opened menu starts with what is heard
    _frontPlaying() {
        const shown = [...this._playbacks.values()].filter(e => e.card && !e.hidden);
        const playing = shown.find(e => e.playback.playing);
        if (playing && !this._page?.playback.playing)
            this._turnTo(playing, shown);
    }

    _turnTo(page, shown) {
        const turned = page !== this._page && shown.includes(this._page);
        this._page = page;
        this._playbacks.forEach(e => e.card?.actor.set({visible: e === page}));
        if (turned) {
            page.card.actor.opacity = 0;
            page.card.actor.ease({opacity: 255, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
        const many = shown.length > 1;
        this._dots.visible = many;
        while (this._dots.get_n_children() > (many ? shown.length : 0))
            this._dots.get_last_child().destroy();
        while (many && this._dots.get_n_children() < shown.length) {
            const dot = new St.Button({style_class: 'cw-dot', can_focus: true, child: new St.Widget({style_class: 'cw-dot-mark'})});
            dot.connect('clicked', () => this._goTo(this._dots.get_children().indexOf(dot)));
            this._dots.add_child(dot);
        }
        this._dots.get_children().forEach((dot, i) => {
            dot.checked = shown[i] === page;
            dot.accessible_name = `Player ${i + 1} of ${shown.length}: ${shown[i].playback.player.source?.title ?? ''}`;
        });
        this._showPlayers();
    }

    _goTo(index) {
        const shown = [...this._playbacks.values()].filter(e => e.card && !e.hidden);
        if (shown[index])
            this._turnTo(shown[index], shown);
    }

    _scrollPlayers(event) {
        const count = this._dots.get_n_children();
        if (count < 2 || event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED)
            return Clutter.EVENT_PROPAGATE;
        const {UP, LEFT, DOWN, RIGHT, SMOOTH} = Clutter.ScrollDirection;
        const direction = event.get_scroll_direction();
        if (direction === SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            this._scrolled += Math.abs(dx) > Math.abs(dy) ? dx : dy;
        } else {
            this._scrolled += [DOWN, RIGHT].includes(direction) ? 1 : [UP, LEFT].includes(direction) ? -1 : 0;
        }
        if (Math.abs(this._scrolled) >= 1) {
            const now = this._dots.get_children().findIndex(dot => dot.checked);
            this._goTo(Math.min(count - 1, Math.max(0, now + Math.sign(this._scrolled))));
            this._scrolled = 0;
        }
        return Clutter.EVENT_STOP;
    }

    // Only the first and the last player change where the other widgets are
    _showPlayers() {
        const visible = this._players.get_children().some(actor => actor.visible);
        const wide = this._players.get_parent() === this._box;
        if (visible !== this._players.visible || !this._players.get_parent()) {
            this._arrange();
            return;
        }
        this._playbacks.forEach(({card}) => card?.setNarrow(!wide));
        this._fitPhoto();
    }

    _updateLyrics() {
        this._oneOfEach();
        this._choosePlayer();
        this._playbacks.forEach(({playback, card}) => card?.setLyrics(this._hasLyrics(playback)));
        if (!this._lyrics)
            return;
        const candidates = [...this._playbacks.values()].filter(e => !e.hidden && e.playback).map(e => e.playback)
            .filter(p => this._hasLyrics(p) && p.player.status !== 'Stopped');
        this._lyrics.update(candidates.find(p => p.playing) ?? candidates[0] ?? null);
    }

    _remove() {
        this._held = false;
        this._morph.stop(false);
        Gio.NetworkMonitor.get_default().disconnectObject(this);
        this._timers.clearAll();
        if (this._fitting)
            global.compositor.get_laters().remove(this._fitting);
        this._fitting = 0;
        this._http.destroy();
        this._menu.disconnectObject(this);
        this._view.disconnectObject(this);
        this._view._mediaSource.disconnectObject(this);
        this._playbacks.forEach(({playback, card}) => {
            playback.destroy();
            card?.destroy();
        });
        this._playbacks.clear();
        this._remotes.forEach(remote => remote.destroy());
        this._connect.destroy();
        this._connect = null;
        this._power.destroy();
        this._lyrics?.destroy();
        this._lyrics = null;
        if (this._ownPlayers)
            this._view._setupMpris();
        if (this._events && !this._events.get_parent())
            this._displays.insert_child_at_index(this._events, 0);
        this._events = null;
        this._widgets.forEach(w => w.destroy());
        this._widgets = [];
        this._helper?.stop();
        this._helper = null;
        this._players.destroy();
        this._stack?.destroy();
        this._stack = null;
        this._column.destroy();
        this._area.remove_style_class_name('cw-menu');
        this._pane._scrollView.y_expand = true;
        this._pane.height = -1;
        this._pane._placeholder.opacity = 255;
        this._pane.visible = Main.sessionMode.hasNotifications && !Main.sessionMode.isGreeter;
    }
}
