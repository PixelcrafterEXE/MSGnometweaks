// Puts the widgets into the three columns of the calendar menu, in the order of the setting `layout`:
// beside the notifications, below the calendar, and in a column of its own at the right.
// Without notifications their column goes away, and its widgets move to the top of the right one.
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Agenda} from './agenda.js';
import {Canteen} from './canteen.js';
import {Connect} from './connect.js';
import {Departures} from './departures.js';
import {Glass} from './glass.js';
import {Helper} from './helper.js';
import {Home} from './home.js';
import {Location} from './location.js';
import {Lyrics} from './lyrics.js';
import {Photos} from './photos.js';
import {Playback, PlayerCard} from './player.js';
import {Remote} from './remote.js';
import {Http, column, scaleFactor, row} from './util.js';
import {Weather} from './weather.js';

const MAP_HEIGHT = 300; // over the notifications, when there is no photo to cover
// Height of the photo for its width. Further from a square, too much of the picture is cut off.
const SPACE = 8; // between the widgets, as in stylesheet.css
const PHOTO_LEAST = 0.5; // of the width of its column, else it is hidden

const SETTLED = 3000; // milliseconds that the menu is open until most widgets have their data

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
        this._build();
        this._settings.connectObject(
            ...SHOW.flatMap(key => [`changed::${key}`, () => {
                this._remove();
                this._build();
            }]),
            'changed::collapse-notifications', () => this._arrange(),
            'changed::layout', () => this._arrange(),
            // Not with those above, as a button in the menu switches it
            'changed::show-lyrics', () => this._switchLyrics(),
            'changed::lyrics-players', () => this._updateLyrics(),
            'changed::transparent-menus', () => this._updateGlass(), this);
        this._updateGlass();
    }

    disable() {
        this._settings.disconnectObject(this);
        this._remove();
        this._glasses.forEach(g => g.destroy());
        this._glasses = [];
        this._settings = null;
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
        this._pane = menu._messageList;
        this._view = this._pane._messageView;
        this._menu = menu.menu;

        this._area = this._pane.get_parent();
        this._box = this._pane._scrollView.get_parent();
        this._controls = this._box.get_last_child(); // with the button that clears
        this._area.add_style_class_name('cw-menu');

        // Not only for the weather, the departures need it too
        this._addWidget(new Location(this._settings));

        // Right column
        this._column = column({style_class: 'cw-column', x_expand: false});
        this._area.add_child(this._column);
        this._photos = this._weather = this._stack = null;
        if (shown('weather') || shown('photos')) {
            // The weather lies over the photo, which leaves room for it while it is small
            this._stack = new St.Widget({style_class: 'cw-stack', layout_manager: new Clutter.BinLayout(), x_expand: true, y_expand: true});
            const below = column({style_class: 'cw-below', y_expand: true});
            this._stack.add_child(below);
            this._stack.connect('notify::width', () => this._fitPhoto());
            if (shown('photos')) {
                this._photos = this._addWidget(new Photos(this._settings, this._http));
                this._photos.onReady = () => {
                    this._showColumn();
                    this._fitPhoto();
                };
                below.add_child(this._photos.actor);
            }
            if (shown('weather')) {
                const weather = this._addWidget(new Weather(this._settings, this._http));
                this._weather = weather;
                weather.space = () => {
                    const closed = weather.closedHeight;
                    if (this._photos?.actor.visible)
                        return this._stack.height - closed;
                    return Math.min(MAP_HEIGHT * scaleFactor(), this._area.height / 2);
                };
                // It unfolds over the notifications, instead of making the menu taller
                weather._map.actor.connect('notify::visible', actor => {
                    const over = actor.visible && this._stack.get_parent() === this._box;
                    this._pane.height = over ? this._pane.height : -1;
                });
                const space = new St.Widget({x_expand: true});
                below.add_child(space);
                this._stack.add_child(weather.actor);
                const resize = () => {
                    // Not while a layout is going on
                    global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
                        if (!weather._destroyed)
                            space.height = weather.closedHeight;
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
        this._departures = shown('departures') ? this._addWidget(new Departures(this._settings, this._http)) : null;
        this._canteen = shown('canteen') ? this._addWidget(new Canteen(this._settings, this._http)) : null;
        this._home = shown('home') ? this._addWidget(new Home(this._settings, this._http)) : null;
        [this._departures, this._canteen, this._home].filter(w => w).forEach(({actor}) => {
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
        this._remote = this._addWidget(new Remote(this._connect, {
            isHere: device => [...this._playbacks.values()].some(({playback}) => !playback.remote &&
                playback.name.split('.')[0] === 'octo' && this._connect.octo.isHere(device, playback)),
            onAdded: create => this._addPlayer('remote', create),
            onRemoved: () => this._removePlayer('remote'),
        }));
        this._switchLyrics();

        this._view.connectObject(
            'notify::empty', () => this._arrange(),
            'notify::height', () => this._fitPhoto(), this);
        this._arrange();
        this._menu.connectObject('open-state-changed', (_m, open) => {
            if (open) {
                this._opened = Date.now();
                this._frontPlaying();
            } else {
                this._report();
            }
            this._widgets.forEach(w => open ? w.opened() : w.closed());
        }, this);
        if (this._menu.isOpen)
            this._widgets.forEach(w => w.opened());
    }

    _addWidget(widget) {
        this._widgets.push(widget);
        return widget;
    }

    _arrange() {
        const collapse = this._settings.get_boolean('collapse-notifications') && this._view.empty;
        this._collapsed = collapse;
        this._pane.visible = !collapse && Main.sessionMode.hasNotifications;
        this._weather?.collapse(false);
        this._players.visible = this._players.get_children().some(actor => actor.visible);

        const actors = {
            player: this._players, weather: this._stack, agenda: this._agenda?.actor,
            departures: this._departures?.actor, canteen: this._canteen?.actor, home: this._home?.actor,
        };
        Object.values(actors).filter(actor => actor).forEach(actor => {
            actor.get_parent()?.remove_child(actor);
            ['cw-above', 'cw-under'].forEach(name => actor.remove_style_class_name(name));
        });
        const [left, middle, right] = layoutOf(this._settings);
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
        if (this._agenda)
            // It takes what is left in its column, but the notifications need that in theirs
            this._agenda.actor.y_expand = this._agenda.actor.get_parent() !== this._box;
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
        if (this._stack)
            this._stack.visible = !!this._weather?.actor.visible || !!this._photos?.ready;
        this._column.visible = this._column.get_children().some(actor => actor.visible);
    }

    // The photo gets the height that is left beside the other columns, and only shows when that is
    // enough.
    _fitPhoto() {
        if (this._fitting)
            return;
        this._fitting = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._fitting = 0;
            const natural = actor => actor.visible ? actor.get_preferred_height(actor.width || -1)[1] : 0;
            const space = SPACE * scaleFactor();
            const between = actors => Math.max(0, actors.filter(a => a.visible).length - 1) * space;
            const [, middle] = this._area.get_children();
            if (!middle)
                return false; // the menu is being taken apart
            // Its height without the photo, which takes what is left
            const fixed = actor => actor !== this._stack ? natural(actor)
                : this._weather?.actor.visible ? this._weather.closedHeight + (this._photos ? space : 0) : 0;
            const sum = (actors, height) => actors.reduce((all, actor) => all + height(actor), 0);
            // How high it may be
            const room = actor => {
                const parent = actor.get_parent();
                const inPane = parent === this._box;
                const used = inPane
                    ? sum(parent.get_children().filter(a => a !== this._pane._scrollView), fixed) + natural(this._view) + space
                    : parent === this._column ? sum(parent.get_children(), fixed) + between(parent.get_children())
                        : natural(middle) - sum(parent.get_children(), natural) + sum(parent.get_children(), fixed);
                const others = inPane ? Math.max(natural(middle), natural(this._column))
                    : natural(parent === this._column ? middle : this._column);
                // The menu may get taller for it, but not beside the notifications, which come and go
                const most = inPane ? others
                    : Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex).height - 5 * space;
                return most - used;
            };

            if (!this._stack) {
                this._pane._scrollView.y_expand = true;
                return false;
            }
            // Lays out what was just opened or moved. Until then, the widths are only what the widgets
            // would like, and the photo would jump a frame later.
            this._stack.get_allocation_box();
            const width = this._stack.width || this._column.width;
            // Always a square, a smaller one where there is less room
            const side = Math.floor(Math.min(width, room(this._stack)));
            if (this._photos) {
                this._photos.fits = width > 0 && side >= width * PHOTO_LEAST;
                // A width of its own only when it is smaller, or it would keep the column from getting narrower
                const small = side < width;
                this._photos.actor.set({
                    x_align: small ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.FILL,
                    width: small ? side : -1, height: side, y_expand: false,
                });
            }
            this._pane._scrollView.y_expand = true;
            return false;
        });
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
                onMoved: () => this._remote.moved(),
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
        this._lyrics = this._settings.get_boolean('show-lyrics') ? new Lyrics(this._settings, this._http, this._connect) : null;
        this._updateLyrics();
    }

    _hasLyrics(playback) {
        return this._settings.get_strv('lyrics-players').some(n => playback.name === n || playback.name.startsWith(`${n}.`));
    }

    // After music has moved, Octo has the same song here and on the other device. That is one player.
    _oneOcto() {
        const remote = this._playbacks.get('remote');
        if (!remote?.playback)
            return;
        const local = [...this._playbacks.values()].filter(e =>
            e.playback && e !== remote && e.playback.name.split('.')[0] === 'octo');
        const same = local.filter(e => e.playback.player.trackTitle === remote.playback.player.trackTitle);
        const here = same.some(e => e.playback.playing);
        local.forEach(e => (e.hidden = same.includes(e) && !here));
        remote.hidden = here;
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
        this._oneOcto();
        this._choosePlayer();
        this._playbacks.forEach(({playback, card}) => card?.setLyrics(this._hasLyrics(playback)));
        if (!this._lyrics)
            return;
        const candidates = [...this._playbacks.values()].filter(e => !e.hidden && e.playback).map(e => e.playback)
            .filter(p => this._hasLyrics(p) && p.player.status !== 'Stopped');
        this._lyrics.update(candidates.find(p => p.playing) ?? candidates[0] ?? null);
    }

    _remove() {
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
        this._remote.destroy();
        this._connect.destroy();
        this._connect = null;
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
