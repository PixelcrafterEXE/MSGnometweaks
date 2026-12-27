// The music that Octo or Spotify plays on another device, as if it were a player of this computer.
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import {Timers, isCancelled} from './util.js';

const PLAYING = 10, PAUSED = 30, AWAY = 120, WATCHED = 3; // seconds between two questions
const SAVING = {playing: 20, paused: 60, away: 10 * 60}; // the same on battery
const IDLE = 5 * 60 * 1000;
const FORGET = 30 * 60 * 1000; // a phone stays connected long after the music has ended
const DRIFT = 500; // smaller differences would only make the lyrics jump
const REFUSED = 60 * 60, LIMITED = 5 * 60; // seconds, after a sign-in that expired or too many questions
const APPS = {
    octo: {title: 'Octo', files: ['octo-Octo.desktop']},
    spotify: {title: 'Spotify', files: ['spotify.desktop', 'spotify-launcher.desktop', 'com.spotify.Client.desktop']},
};

const clock = () => GLib.get_monotonic_time() / 1000;

// Has what the cards and the lyrics use of a player of the shell, and of its playback
class RemotePlayback {
    remote = true;

    constructor(remote, onChanged) {
        this._remote = remote;
        this._onChanged = onChanged;
        const playback = this;
        const {title, files} = APPS[remote.app];
        this.name = `${remote.app}.connect`;
        const system = Shell.AppSystem.get_default();
        const app = files.map(file => system.lookup_app(file)).find(a => a) ?? null;
        this.player = {
            _playerProxy: true, app, trackCoverUrl: '',
            get canGoNext() {
                return playback._now?.next ?? true;
            },
            get canGoPrevious() {
                return playback._now?.previous ?? true;
            },
            get source() {
                return {title: `${title} · ${playback._now?.name ?? ''}`};
            },
            get status() {
                return playback.playing ? 'Playing' : 'Paused';
            },
            get trackTitle() {
                return playback._now?.title ?? '';
            },
            get trackArtists() {
                return playback._now?.artist ? [playback._now.artist] : [];
            },
            raise: () => app?.activate(),
            playPause: () => {
                const {playing} = playback;
                playback._place(playback.position);
                playback._now.playing = !playing;
                playback._send({type: playing ? 'pause' : 'play'});
            },
            next: () => playback._send({type: 'next'}),
            previous: () => playback._send({type: 'previous'}),
        };
    }

    get playing() {
        return !!this._now?.playing;
    }

    get album() {
        return this._now?.album ?? '';
    }

    get trackId() {
        return this._now?.trackId ?? '';
    }

    changed() {
        this._onChanged(this);
    }

    get length() {
        return this._now?.length ?? 0;
    }

    get position() {
        const position = this._base + (this.playing ? (clock() - this._since) * this._now.rate : 0);
        return this.length ? Math.min(position, this.length) : position;
    }

    get song() {
        return this.player.trackTitle ? `${this.player.trackTitle}\n${this.player.trackArtists}` : '';
    }

    _place(position) {
        this._base = position;
        this._since = clock();
    }

    update(now) {
        const before = this._now;
        const same = before && before.track === now.track && before.playing === now.playing && before.name === now.name;
        const expected = before ? this.position : 0;
        this._now = now;
        if (same && Math.abs(expected - now.position) < DRIFT) {
            this._place(expected);
            return;
        }
        this._place(now.position);
        this._onChanged(this);
    }

    set cover(uri) {
        this.player.trackCoverUrl = uri;
        this._onChanged(this);
    }

    seek(ms) {
        this._place(ms);
        this._send({type: 'seek', positionMs: Math.round(ms)});
    }

    _send(action) {
        this._onChanged(this);
        this._remote.send(action);
    }

    destroy() {
        this._remote = {send() {}};
    }
}

export class Remote {
    // isHere tells whether a device is this computer, whose player is there already
    constructor(app, connect, {power, isHere, onAdded, onRemoved, onProblem}) {
        this._power = power;
        this._idleMonitor = global.backend.get_core_idle_monitor();
        this.app = app;
        this._onProblem = onProblem;
        this._connect = connect;
        this._isHere = isHere;
        this._onAdded = onAdded;
        this._onRemoved = onRemoved;
        this._timers = new Timers();
        this._covers = GLib.build_filenamev([GLib.get_user_cache_dir(), 'calendar-widgets', 'covers']);
        // The shell can start an extension several times in a row
        connect.watch(this, () => {
            this._rest = 0;
            this._timers.set('ask', this._open ? 0 : 1000, () => this._ask());
        });
    }

    opened() {
        this._open = true;
        this._ask();
    }

    // The music has just moved to or from another device
    moved() {
        this._ask();
    }

    closed() {
        this._open = false;
    }

    _ask() {
        this._timers.clear('ask');
        const service = this._connect.get(this.app);
        if (!service) {
            this._show(null);
            return;
        }
        const rest = (this._rest ?? 0) - clock();
        if (rest > 0) {
            this._timers.set('ask', rest, () => this._ask());
            return;
        }
        const run = this._run = {};
        service.now().then(now => {
            if (run === this._run && !this._destroyed)
                this._show(now && !(now.away > FORGET) && !this._isHere(now.device) ? now : null);
        }).catch(e => {
            if (isCancelled(e) || run !== this._run || this._destroyed)
                return;
            // Without the server the song goes on, but not for long
            if (!this._failed)
                console.warn(`[calendar-widgets] ${service.title}: ${e.message}`);
            const pause = e.code === 'sign_in' ? REFUSED : e.status === 429 ? LIMITED : 0;
            this._rest = clock() + pause * 1000;
            if (this._failed || pause)
                this._show(null);
            this._failed = true;
        }).then(() => {
            if (run === this._run && !this._destroyed)
                this._timers.set('ask', this._wait * 1000, () => this._ask());
        });
    }

    get _wait() {
        if (this._open)
            return WATCHED;
        const {saving} = this._power;
        const playing = !!this._playback?.playing;
        if ((saving || !playing) && this._idleMonitor.get_idletime() > IDLE) {
            // Up to date again as soon as somebody is back
            this._back ??= this._idleMonitor.add_user_active_watch(() => {
                this._back = null;
                this._timers.set('ask', 0, () => this._ask());
            });
            return saving ? SAVING.away : AWAY;
        }
        if (!playing)
            return saving ? SAVING.paused : PAUSED;
        const {length, position} = this._playback;
        const most = saving ? SAVING.playing : PLAYING;
        return length ? Math.min(most, Math.max(1, (length - position) / 1000 + 0.5)) : most;
    }

    _show(now) {
        if (now)
            this._failed = false;
        if (!now) {
            if (this._playback) {
                this._playback = null;
                this._cover = null;
                this._onRemoved();
            }
            return;
        }
        this._device = now.device;
        if (!this._playback)
            this._onAdded(onChanged => {
                this._playback = new RemotePlayback(this, onChanged);
                this._playback.update(now);
                return this._playback;
            });
        else
            this._playback.update(now);
        if (now.cover !== this._cover) {
            this._cover = now.cover;
            this._loadCover(now.cover).catch(e => isCancelled(e) || console.warn(`[calendar-widgets] cover: ${e.message}`));
        }
    }

    // The shell only shows pictures from files. Only the last one is kept.
    async _loadCover(id) {
        const bytes = id ? await this._connect.get(this.app)?.cover(id) : null;
        if (this._destroyed || id !== this._cover || !this._playback)
            return;
        if (!bytes) {
            this._playback.cover = '';
            return;
        }
        GLib.mkdir_with_parents(this._covers, 0o700);
        const name = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, id, -1);
        const path = GLib.build_filenamev([this._covers, name]);
        GLib.file_set_contents(path, bytes.toArray());
        this._playback.cover = GLib.filename_to_uri(path, null);
        if (this._path && this._path !== path)
            GLib.unlink(this._path);
        this._path = path;
    }

    send(action) {
        this._run = null; // an answer from before would undo it
        this._timers.clear('ask');
        const service = this._connect.get(this.app);
        service?.command(this._device, action).catch(e => {
            if (isCancelled(e) || this._destroyed)
                return;
            console.warn(`[calendar-widgets] ${service.title}: ${e.message}`);
            this._onProblem(service.title, service.explain(e, this._device.name));
        }).then(() => {
            if (!this._destroyed)
                this._timers.set('ask', 700, () => this._ask());
        });
    }

    destroy() {
        this._destroyed = true;
        this._connect.unwatch(this);
        if (this._back)
            this._idleMonitor.remove_watch(this._back);
        this._back = null;
        this._timers.clearAll();
    }
}
