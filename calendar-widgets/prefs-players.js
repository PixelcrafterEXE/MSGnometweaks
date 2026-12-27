// Sign-in to the services that move the music to another device
import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Secret from 'gi://Secret';
import Soup from 'gi://Soup?version=3.0';

import {keyring, saveProblem, setText, unlock} from './prefs-rows.js';

const ACCOUNTS = 'https://accounts.spotify.com';
const PORT = 8898;
const REDIRECT = `http://127.0.0.1:${PORT}/callback`;
const SCOPES = 'user-read-playback-state user-modify-playback-state user-library-read user-library-modify';
const WAIT = 300; // seconds for the sign-in in the browser

const SCHEMA = Secret.Schema.new('org.gnome.shell.extensions.calendar-widgets',
    Secret.SchemaFlags.NONE, {service: Secret.SchemaAttributeType.STRING});

const plain = text => GLib.markup_escape_text(text, -1);
const form = params => Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');

function call(object, method, finish, ...args) {
    return new Promise((resolve, reject) => object[method](...args, (_o, result) => {
        try {
            resolve(object[finish](result));
        } catch (e) {
            reject(e);
        }
    }));
}

class Page {
    constructor(window, settings, session) {
        this._window = window;
        this._settings = settings;
        this._session = session;
        this.page = new Adw.PreferencesPage({title: 'Players', icon_name: 'audio-speakers-symbolic'});
        this._octo();
        this._spotify();
        window.connect('close-request', () => {
            this._stopListening();
            return false;
        });
    }

    _load(service) {
        return keyring(() => call(Secret, 'password_lookup', 'password_lookup_finish', SCHEMA, {service}, null));
    }

    async _save(service, title, value) {
        if (value) {
            await unlock();
            const saved = await keyring(() => call(Secret, 'password_store', 'password_store_finish', SCHEMA, {service},
                Secret.COLLECTION_DEFAULT, `Calendar Widgets: ${title}`, value, null));
            if (!saved)
                throw new Error('locked');
        } else {
            await call(Secret, 'password_clear', 'password_clear_finish', SCHEMA, {service}, null);
        }
        this._settings.set_int('secrets-changed', this._settings.get_int('secrets-changed') + 1);
    }

    async _send(message) {
        message.add_flags(Soup.MessageFlags.NO_REDIRECT);
        const bytes = await call(this._session, 'send_and_read_async', 'send_and_read_finish',
            message, GLib.PRIORITY_DEFAULT, null);
        if (message.status_code >= 300 && message.status_code < 400)
            throw new Error('The server redirects. Enter the address that it redirects to, often https instead of http');
        if (message.status_code !== 200)
            throw Object.assign(new Error(`The server answered ${message.status_code}`), {status: message.status_code});
        return JSON.parse(new TextDecoder().decode(bytes.toArray()));
    }

    _octo() {
        const group = new Adw.PreferencesGroup({
            title: 'Octo Connect',
            description: 'Moves the music to your other devices that run Octo. Needs an Octo server from 2026.12.18 on.',
        });
        const address = new Adw.EntryRow({title: 'Address', show_apply_button: true, text: this._settings.get_string('octo-url')});
        const user = new Adw.EntryRow({title: 'User name', show_apply_button: true, text: this._settings.get_string('octo-user')});
        const password = new Adw.PasswordEntryRow({title: 'Password', show_apply_button: true});
        const status = new Adw.ActionRow({title: 'Not connected'});
        [address, user, password, status].forEach(r => group.add(r));
        this.page.add(group);

        const check = async () => {
            const [url, name, secret] = [this._settings.get_string('octo-url'), this._settings.get_string('octo-user'), await this._load('octo')];
            password.title = secret ? 'Password (saved, enter another one to replace it)' : 'Password';
            if (!url || !name || !secret) {
                const missing = [[url, 'address'], [name, 'user name'], [secret, 'password']].filter(([value]) => !value);
                status.title = missing.length === 3 ? 'Not connected' : `Not connected, enter the ${missing[0][1]} above`;
                return;
            }
            status.title = 'Connecting…';
            try {
                status.title = await this._askOcto(url, name, secret);
            } catch (e) {
                status.title = plain(e.status === 404 ? 'This server has no Octo Connect' : e.message);
            }
        };
        address.connect('apply', () => {
            let url = address.text.trim().replace(/\/+$/, '');
            if (url && !/^https?:\/\//.test(url))
                url = `https://${url}`;
            setText(address, url);
            this._settings.set_string('octo-url', url);
            check().catch(logError);
        });
        user.connect('apply', () => {
            this._settings.set_string('octo-user', user.text.trim());
            check().catch(logError);
        });
        password.connect('apply', async () => {
            try {
                await this._save('octo', 'Octo', password.text);
                setText(password, '');
                await check();
            } catch (e) {
                status.title = plain(saveProblem(e));
            }
        });
        check().catch(logError);
    }

    async _askOcto(url, user, password) {
        if (!this._settings.get_string('octo-client-id'))
            this._settings.set_string('octo-client-id', GLib.uuid_string_random());
        const salt = GLib.uuid_string_random().replaceAll('-', '');
        const message = Soup.Message.new('GET', `${url}/rest/octoConnectDevices?${form({
            u: user, t: GLib.compute_checksum_for_string(GLib.ChecksumType.MD5, password + salt, -1), s: salt,
            v: '1.16.1', c: 'calendar-widgets', f: 'json',
        })}`);
        if (!message)
            throw new Error('This is not a valid address');
        message.request_headers.append('X-Octo-Device-Id', this._settings.get_string('octo-client-id'));
        message.request_headers.append('X-Octo-Device-Name', 'Calendar%20widgets');
        const {'subsonic-response': answer} = await this._send(message);
        if (answer?.status !== 'ok')
            throw new Error(answer?.error?.message ?? 'This is not an Octo server');
        const count = (answer.octoConnect?.devices ?? []).filter(d => d.online).length;
        return `Connected, ${count} ${count === 1 ? 'device' : 'devices'} online`;
    }

    _spotify() {
        const group = new Adw.PreferencesGroup({
            title: 'Spotify Connect',
            description: 'Shows what your other Spotify devices play, and moves the music to them. Needs Premium and an app of your own: create one at ' +
                '<a href="https://developer.spotify.com/dashboard">developer.spotify.com</a>, with the Web API and the redirect URI below.',
        });
        const redirect = new Adw.ActionRow({title: 'Redirect URI', subtitle: REDIRECT, subtitle_selectable: true});
        const copy = new Gtk.Button({
            icon_name: 'edit-copy-symbolic', tooltip_text: 'Copy', valign: Gtk.Align.CENTER, css_classes: ['flat'],
        });
        copy.connect('clicked', () => Gdk.Display.get_default().get_clipboard().set(REDIRECT));
        redirect.add_suffix(copy);
        const client = new Adw.EntryRow({title: 'Client ID', show_apply_button: true, text: this._settings.get_string('spotify-client')});
        const status = new Adw.ActionRow({title: 'Not signed in'});
        const button = new Gtk.Button({label: 'Sign In', valign: Gtk.Align.CENTER});
        status.add_suffix(button);
        [redirect, client, status].forEach(r => group.add(r));
        this.page.add(group);

        let signedIn = false;
        const show = async () => {
            signedIn = !!await this._load('spotify');
            status.title = signedIn ? 'Signed in' : 'Not signed in';
            button.label = signedIn ? 'Sign Out' : 'Sign In';
            button.sensitive = signedIn || this._settings.get_string('spotify-client') !== '';
        };
        client.connect('apply', () => {
            const id = client.text.trim();
            if (id === this._settings.get_string('spotify-client'))
                return;
            this._settings.set_string('spotify-client', id);
            // A sign-in belongs to the app that it was made with
            this._save('spotify', 'Spotify', '').then(show).catch(logError);
        });
        button.connect('clicked', async () => {
            button.sensitive = false;
            try {
                if (signedIn) {
                    await this._save('spotify', 'Spotify', '');
                } else {
                    status.title = 'Continue in the browser…';
                    await this._save('spotify', 'Spotify', await this._signIn());
                }
                await show();
            } catch (e) {
                await show().catch(logError);
                status.title = plain(e.message);
            }
        });
        show().catch(logError);
    }

    _stopListening() {
        this._server?.disconnect();
        this._server = null;
        if (this._timeout)
            GLib.source_remove(this._timeout);
        this._timeout = 0;
    }

    // Authorization code with PKCE: the browser hands the code to this address of the own computer
    async _signIn() {
        this._stopListening();
        const client = this._settings.get_string('spotify-client');
        const random = () => (GLib.uuid_string_random() + GLib.uuid_string_random()).replaceAll('-', '');
        const [verifier, state] = [random(), random()];
        const digest = new GLib.Checksum(GLib.ChecksumType.SHA256);
        digest.update(new TextEncoder().encode(verifier));
        const bytes = Uint8Array.from(digest.get_string().match(/../g), h => parseInt(h, 16));
        const challenge = GLib.base64_encode(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

        const server = this._server = new Soup.Server();
        try {
            server.listen_local(PORT, Soup.ServerListenOptions.IPV4_ONLY);
        } catch {
            // Taken. With PKCE, Spotify accepts any port on this address.
            server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
        }
        const redirect = REDIRECT.replace(`:${PORT}`, `:${server.get_uris()[0].get_port()}`);
        try {
            const code = await new Promise((resolve, reject) => {
                this._timeout = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, WAIT, () => {
                    this._timeout = 0;
                    reject(new Error('The sign-in took too long'));
                    return GLib.SOURCE_REMOVE;
                });
                server.add_handler('/callback', (_s, message, _path, params) => {
                    if (params?.state !== state) {
                        message.set_status(400, null);
                        return;
                    }
                    message.set_status(200, null);
                    message.set_response('text/html; charset=utf-8', Soup.MemoryUse.COPY, new TextEncoder().encode(
                        `<!doctype html><title>Calendar Widgets</title><p>${params.code ? 'Signed in.' : 'Not signed in.'} You can close this page.`));
                    // Once the page was sent, as the server ends afterwards
                    message.connect('finished', () => params.code
                        ? resolve(params.code) : reject(new Error('Spotify did not allow the sign-in')));
                });
                Gio.AppInfo.launch_default_for_uri(`${ACCOUNTS}/authorize?${form({
                    client_id: client, response_type: 'code', redirect_uri: redirect, state, scope: SCOPES,
                    code_challenge_method: 'S256', code_challenge: challenge,
                })}`, this._window.get_display().get_app_launch_context());
            });
            const message = Soup.Message.new('POST', `${ACCOUNTS}/api/token`);
            message.set_request_body_from_bytes('application/x-www-form-urlencoded', new GLib.Bytes(new TextEncoder().encode(form({
                grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: client, code_verifier: verifier,
            }))));
            const {refresh_token: token} = await this._send(message);
            if (!token)
                throw new Error('Spotify sent no key');
            return token;
        } finally {
            this._stopListening();
        }
    }
}

export const playersPage = (window, settings, session) => new Page(window, settings, session).page;
