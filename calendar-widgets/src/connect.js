// Moves the music to another device, with what the apps have for it: Octo Connect asks the
// server of Octo, Spotify Connect the Web API of Spotify. Both need a sign-in in the preferences.
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Http, isCancelled, query, saveSecret, secret} from './util.js';

const ACCOUNTS = 'https://accounts.spotify.com';
const API = 'https://api.spotify.com/v1';
const PATIENCE = 45; // seconds, Octo waits up to 32 for the other device to start
const FRESH = 30 * 1000 * 1000; // microseconds
const SIGN_IN = 'Sign in again in the preferences.';

class Problem extends Error {
    constructor(code, message = code) {
        super(message);
        this.code = code;
    }
}

const unreachable = (e, server) => e instanceof GLib.Error || e.status >= 500
    ? `${server} can’t be reached.` : `${server} gave an unexpected answer.`;

class Octo {
    title = 'Octo Connect';
    hint = 'Open Octo on another device.';

    constructor(settings, http, password) {
        this._settings = settings;
        this._http = http;
        this._password = password;
        if (!settings.get_string('octo-client-id'))
            settings.set_string('octo-client-id', GLib.uuid_string_random());
    }

    _request(endpoint, params = {}) {
        const salt = GLib.uuid_string_random().replaceAll('-', '');
        return [query(`${this._settings.get_string('octo-url')}/rest/${endpoint}`, {
            u: this._settings.get_string('octo-user'),
            t: GLib.compute_checksum_for_string(GLib.ChecksumType.MD5, this._password + salt, -1),
            s: salt, v: '1.16.1', c: 'calendar-widgets', f: 'json', ...params,
        }), {
            'X-Octo-Device-Id': this._settings.get_string('octo-client-id'),
            'X-Octo-Device-Name': 'Calendar%20widgets',
        }];
    }

    // What every server of this kind knows has params, and Octo Connect has a body
    async _post(endpoint, body = {}, params = null) {
        const [url, headers] = this._request(endpoint, params ?? {});
        const {'subsonic-response': answer} = await this._http.json(url, params ? {headers} : {method: 'POST', headers, body});
        if (answer?.status !== 'ok')
            throw new Problem(answer?.error?.code ?? 0, answer?.error?.message ?? 'no answer of Octo');
        if (answer.octoConnect?.ok === false)
            throw new Problem(answer.octoConnect.errorCode);
        return params ? answer : answer.octoConnect ?? {};
    }

    async devices(playback) {
        const {devices = [], activeDeviceId, selfDeviceId} = await this._post('octoConnectDevices');
        const online = devices.filter(d => d.online && d.deviceId !== selfDeviceId &&
            d.capabilities?.canReceivePlayback !== false);
        const here = this._findHere(online, playback);
        return online.map(d => ({
            id: d.deviceId, name: d.name || 'Unnamed device', here: d === here,
            active: d.deviceId === activeDeviceId, playing: d.playing,
        })).sort((a, b) => b.here - a.here || a.name.localeCompare(b.name));
    }

    // Octo doesn't tell which of the devices runs here. It is the one that plays the song of the
    // local player, and is remembered from then on. Until then the name of the computer decides.
    _findHere(devices, playback) {
        const id = d => d.baseDeviceId || d.deviceId;
        const computers = devices.filter(d => d.platform === 'desktop');
        const known = computers.find(d => id(d) === this._settings.get_string('octo-computer'));
        if (known)
            return known;
        const {player} = playback;
        const same = playback.remote ? [] : computers.filter(d => playback.playing && d.playing && d.current?.title === player.trackTitle);
        if (same.length === 1) {
            this._settings.set_string('octo-computer', id(same[0]));
            return same[0];
        }
        const name = this._computerName();
        const named = computers.filter(d => d.name === name);
        return named.length === 1 ? named[0] : null;
    }

    // As Octo names a computer
    _computerName() {
        try {
            const [, data] = GLib.file_get_contents('/etc/machine-info');
            const line = new TextDecoder().decode(data).split('\n').find(l => l.startsWith('PRETTY_HOSTNAME='));
            return line?.slice(16).trim().replace(/^["']|["']$/g, '') || 'Linux PC';
        } catch {
            return 'Linux PC';
        }
    }

    // What the active device plays, or null
    async now() {
        const {devices = [], activeDeviceId, serverNowMs} = await this._post('octoConnectDevices');
        const device = devices.find(d => d.deviceId === activeDeviceId && d.online && d.current);
        if (!device)
            return null;
        const {current} = device;
        const passed = Math.max(0, serverNowMs - device.updatedAtServerMs);
        const rate = device.playbackRate || 1;
        const playing = device.playing && !device.buffering;
        return {
            device, name: device.name || 'Another device', playing, rate, away: device.playing ? 0 : passed,
            track: current.trackId || current.title, trackId: current.trackId ?? '', next: true, previous: true, title: current.title || current.stationName || '',
            artist: current.artist || '', album: current.album || '', cover: current.coverArtId || '',
            length: current.durationMs ?? 0, position: device.positionMs + (playing ? passed * rate : 0),
        };
    }

    // The song in the library of the server, or null. The local player doesn't tell its number, but
    // this computer is also one of the devices.
    async favourite(playback) {
        const {trackTitle: title, trackArtists: artists = []} = playback.player;
        let id = playback.remote ? playback.trackId : '';
        if (!id) {
            const {devices = []} = await this._post('octoConnectDevices');
            id = devices.find(d => d.platform === 'desktop' && d.current?.title === title)?.current.trackId;
        }
        if (!id) {
            const {searchResult3: found} = await this._post('search3', {}, {query: title, songCount: 30, artistCount: 0, albumCount: 0});
            id = found?.song?.find(s => s.title === title && artists.some(a => s.artist?.includes(a) || a.includes(s.artist)) &&
                (!playback.length || Math.abs(s.duration - playback.length / 1000) <= 3))?.id;
        }
        if (!id)
            return null;
        const {song} = await this._post('getSong', {}, {id});
        return song ? {id, on: !!song.starred} : null;
    }

    setFavourite(id, on) {
        return this._post(on ? 'star' : 'unstar', {}, {id});
    }

    isHere(device, playback) {
        return this._findHere([device], playback) !== null;
    }

    cover(id) {
        const [url] = this._request('getCoverArt');
        return this._http.bytes(`${url}&id=${encodeURIComponent(id)}&size=600`);
    }

    command(device, action) {
        return this._connected(() => this._post('octoConnectCommand', {
            targetDeviceId: device.deviceId, commandId: GLib.uuid_string_random(), action,
        }));
    }

    move(device) {
        return this._connected(() => this._post('octoConnectTransfer', {toDeviceId: device.id, play: true}));
    }

    // Only a device with an open event stream may control others, so there is one for that long
    async _connected(run) {
        const [url, headers] = this._request('octoConnectEvents');
        const {stream, type} = await this._http.open(url, {headers: {...headers, Accept: 'text/event-stream'}});
        try {
            if (type !== 'text/event-stream')
                throw new Problem(40, 'the event stream was refused');
            await run();
        } finally {
            // Else this would stay in the lists of the other devices for a while
            this._post('octoConnectLeave').catch(() => {});
            stream.close_async(GLib.PRIORITY_DEFAULT, null, null);
        }
    }

    explain(e, device = 'The device') {
        switch (e.code) {
        case 40: case 41: case 43: case 44: case 50:
            return `The sign-in was not accepted. ${SIGN_IN}`;
        case 'nothing_playing':
            return 'Nothing is playing that could move.';
        case 'already_there':
            return `${device} already has this music.`;
        case 'target_offline':
            return `${device} is offline.`;
        case 'source_offline':
            return 'The device that plays went offline.';
        case 'target_unresponsive': case 'target_slow':
            return `${device} didn’t start in time, so the music stayed where it was.`;
        case 'autoplay_blocked':
            return `${device} needs a tap first. Open Octo there and press play.`;
        case 'all_tracks_local':
            return 'These songs are only on this computer.';
        case 'radio_not_transferable':
            return 'This station can’t move.';
        case 'outside_music_disabled':
            return `${device} can’t play songs from outside your library.`;
        case 'rate_limited':
            return 'Too many tries. Wait a moment.';
        }
        if (e.status === 401 || e.status === 403)
            return `The sign-in was not accepted. ${SIGN_IN}`;
        if (e.status === 404)
            return 'This server has no Octo Connect. It needs Octo 2026.12.18 or newer.';
        return e instanceof Problem ? `The music couldn’t move to ${device}.` : unreachable(e, 'The Octo server');
    }
}

// The sign-in outlives the widgets, which go with every lock of the screen. Spotify can replace the
// refresh token at each use, so an answer that nobody waits for any more would sign out.
let known = null; // {from, refresh, access}
let renewing = null;

export class Spotify {
    title = 'Spotify Connect';
    hint = 'Open Spotify on another device.';

    constructor(settings, http, refreshToken) {
        this._settings = settings;
        this._http = http;
        this._refreshToken = refreshToken;
    }

    get _token() {
        return known?.refresh === this._refreshToken ? known.access : null;
    }

    // Two requests at once would use up the same refresh token
    async _signIn() {
        renewing ??= this._renew().finally(() => (renewing = null));
        await renewing;
        if (known?.from === this._refreshToken)
            this._refreshToken = known.refresh;
    }

    async _renew() {
        let answer;
        try {
            answer = await new Http().json(`${ACCOUNTS}/api/token`, {method: 'POST', form: {
                grant_type: 'refresh_token', refresh_token: this._refreshToken,
                client_id: this._settings.get_string('spotify-client'),
            }});
        } catch (e) {
            throw e.status === 400 || e.status === 401 ? new Problem('sign_in', 'the sign-in expired') : e;
        }
        const from = this._refreshToken, refresh = answer.refresh_token || from;
        known = {from, refresh, access: answer.access_token};
        if (refresh !== from)
            await saveSecret('spotify', 'Spotify', refresh);
    }

    async _ask(path, options = {}) {
        if (!this._token)
            await this._signIn();
        const send = () => this._http.text(`${API}${path}`, {...options, headers: {Authorization: `Bearer ${this._token}`}});
        try {
            return await send();
        } catch (e) {
            if (e.status !== 401)
                throw e;
            await this._signIn();
            return send();
        }
    }

    async devices(playback) {
        const {devices = []} = JSON.parse(await this._ask('/me/player/devices'));
        const usable = devices.filter(d => d.id && !d.is_restricted);
        const names = usable.filter(d => d.type === 'Computer' && d.name === GLib.get_host_name());
        const active = usable.find(d => d.is_active);
        return usable.map(d => ({
            id: d.id, name: d.name, here: names.length === 1 && d === names[0],
            active: d === active, playing: playback.remote || d === names[0] ? playback.playing : true,
        })).sort((a, b) => b.here - a.here || a.name.localeCompare(b.name));
    }

    // What the active device plays, or null
    async now() {
        const text = await this._ask(query('/me/player', {additional_types: 'track,episode'}));
        const {device, item, is_playing: playing, progress_ms: position, timestamp, actions} = text ? JSON.parse(text) : {};
        if (!device || !item)
            return null;
        const show = item.show?.name; // of a podcast
        return {
            device, name: device.name || 'Another device', playing: !!playing, rate: 1,
            away: playing ? 0 : Math.max(0, Date.now() - (timestamp ?? 0)),
            track: item.uri ?? item.name, trackId: item.uri ?? '', title: item.name ?? '',
            artist: show ?? (item.artists ?? []).map(a => a.name).join(', '), album: show ?? item.album?.name ?? '',
            cover: (item.images ?? item.album?.images)?.[0]?.url ?? '',
            length: item.duration_ms ?? 0, position: position ?? 0,
            next: !actions?.disallows?.skipping_next, previous: !actions?.disallows?.skipping_prev,
        };
    }

    isHere(device) {
        return device.type === 'Computer' && device.name === GLib.get_host_name();
    }

    // Without the key, as it comes from another server
    async cover(url) {
        return url.startsWith('https://') ? this._http.bytes(url) : null;
    }

    async command(device, {type, positionMs}) {
        const [method, path] = {
            play: ['PUT', 'play'], pause: ['PUT', 'pause'], next: ['POST', 'next'], previous: ['POST', 'previous'], seek: ['PUT', 'seek'],
        }[type];
        const params = {...type === 'seek' ? {position_ms: positionMs} : {}, ...device.id ? {device_id: device.id} : {}};
        await this._ask(query(`/me/player/${path}`, params), {method});
    }

    async favourite(playback) {
        const id = playback.trackId?.match(/^(?:\/com\/spotify\/track\/|spotify:track:)(\w+)$/)?.[1];
        if (!id)
            return null;
        const uri = `spotify:track:${id}`;
        const [on] = JSON.parse(await this._ask(query('/me/library/contains', {uris: uri})));
        return {id: uri, on: !!on};
    }

    async setFavourite(uri, on) {
        await this._ask(query('/me/library', {uris: uri}), {method: on ? 'PUT' : 'DELETE'});
    }

    async move(device) {
        await this._ask('/me/player', {method: 'PUT', body: {device_ids: [device.id], play: true}});
    }

    explain(e, device = 'The device') {
        if (e.code === 'sign_in' || e.status === 401)
            return `The sign-in has expired. ${SIGN_IN}`;
        if (e.status === 403) {
            return /PREMIUM/i.test(e.answer) ? 'Spotify only allows this with Premium.'
                : /restrict/i.test(e.answer) ? `${device} doesn’t allow this right now.`
                : 'Spotify refused this. Is your account added to your app at developer.spotify.com?';
        }
        if (e.status === 404)
            return `${device} is offline.`;
        if (e.status === 429)
            return 'Too many tries. Wait a moment.';
        return unreachable(e, 'Spotify');
    }
}

const WATCHED = ['octo-url', 'octo-user', 'spotify-client', 'secrets-changed'];

export class Connect {
    constructor(settings) {
        this._settings = settings;
        this._http = new Http(PATIENCE);
        this._watchers = new Map();
        this._services = {};
        this._setUp().catch(logError);
        settings.connectObject(...WATCHED.flatMap(key => [`changed::${key}`, () => this._setUp().catch(logError)]), this);
    }

    async _setUp() {
        const turn = this._turn = (this._turn ?? 0) + 1;
        // It may be about to save another one
        await renewing?.catch(() => {});
        const has = key => this._settings.get_string(key) !== '';
        const [password, token] = await Promise.all([
            has('octo-url') && has('octo-user') ? secret('octo') : null,
            has('spotify-client') ? secret('spotify') : null,
        ]);
        if (this._destroyed || turn !== this._turn)
            return;
        this._services = {
            octo: password ? new Octo(this._settings, this._http, password) : null,
            spotify: token ? new Spotify(this._settings, this._http, token) : null,
        };
        this._ready = true;
        this._watchers.forEach(callback => callback());
    }

    get(app) {
        return this._services[app] ?? null;
    }

    // The name of the app when it could do more, but is not signed in yet
    missingFor(playback) {
        const app = playback.name.split('.')[0];
        return this._ready && app in this._services && !this._services[app] ? {octo: 'Octo', spotify: 'Spotify'}[app] : null;
    }

    serviceFor(playback) {
        return this._services[playback.name.split('.')[0]] ?? null;
    }

    // Whether the song is a favourite is kept with the playback, because several cards show it.
    // It can also change in the app, so it is asked again after a while.
    async loadFavourite(playback) {
        const service = this.serviceFor(playback);
        const {song, favourite: known} = playback;
        const same = known?.song === song && known.service === service;
        if (same && GLib.get_monotonic_time() - known.time < FRESH)
            return;
        const mine = playback.favourite = {
            id: same ? known.id : null, on: same && known.on, song, service, time: GLib.get_monotonic_time(),
        };
        if (!service || !song)
            return;
        try {
            const found = await service.favourite(playback);
            // Another song, or a click, by now
            if (this._destroyed || playback.favourite !== mine)
                return;
            Object.assign(mine, found ?? {id: null, on: false});
            playback.changed();
        } catch (e) {
            if (!isCancelled(e))
                console.warn(`[calendar-widgets] favourite: ${e.message}`);
        }
    }

    async toggleFavourite(playback) {
        const before = playback.favourite;
        if (!before?.id)
            return;
        const mine = playback.favourite = {...before, on: !before.on, time: GLib.get_monotonic_time()};
        playback.changed();
        try {
            await before.service.setFavourite(mine.id, mine.on);
        } catch (e) {
            if (isCancelled(e) || this._destroyed)
                return;
            console.warn(`[calendar-widgets] favourite: ${e.message}`);
            Main.notifyError('The favourite was not saved', [401, 403].includes(e.status) || e.code === 'sign_in' ? SIGN_IN : '');
            if (playback.favourite === mine) {
                playback.favourite = before;
                playback.changed();
            }
        }
    }

    watch(owner, callback) {
        this._watchers.set(owner, callback);
    }

    unwatch(owner) {
        this._watchers.delete(owner);
    }

    destroy() {
        this._destroyed = true;
        this._watchers.clear();
        this._settings.disconnectObject(this);
        this._http.destroy();
    }
}
