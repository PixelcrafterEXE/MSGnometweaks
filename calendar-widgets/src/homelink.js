// The live connection to Home Assistant. It only tells about the devices that are shown, and as
// soon as they change, while /api/states would be the whole house again and again.
// The preferences read the dashboards with it too, so it has no imports of the shell.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

const PATIENCE = 10; // seconds

export class Refused extends Error {}

export class HomeLink {
    // onStates gets the map of all states at each change, onLost is for a connection that ends by itself
    constructor(url, token, ids, {onStates, onLost}) {
        this._ids = ids;
        this._onStates = onStates;
        this._onLost = onLost;
        this._states = new Map();
        this._answers = new Map();
        this._events = new Map();
        this._last = 0;
        this._cancellable = new Gio.Cancellable();
        this._session = new Soup.Session({timeout: PATIENCE, user_agent: 'gnome-shell-extension'});
        this.ready = this._connect(url, token);
        // Who needs it waits for it, and everyone else learns it from onLost
        this.ready.catch(e => this._end(e));
    }

    async _connect(url, token) {
        const message = Soup.Message.new('GET', `${url.replace(/^http/, 'ws')}/api/websocket`);
        if (!message)
            throw new Error('Not a valid address');
        message.add_flags(Soup.MessageFlags.NO_REDIRECT);
        const socket = await new Promise((resolve, reject) => {
            this._session.websocket_connect_async(message, null, null, GLib.PRIORITY_DEFAULT, this._cancellable, (session, result) => {
                try {
                    resolve(session.websocket_connect_finish(result));
                } catch (e) {
                    reject(e);
                }
            });
        });
        if (this._closed) {
            socket.close(Soup.WebsocketCloseCode.NORMAL, null);
            throw new Error('closed');
        }
        this._socket = socket;
        socket.max_incoming_payload_size = 4 * 1024 * 1024;
        socket.keepalive_interval = 30;
        this._signals = [
            socket.connect('message', (_s, _type, bytes) => this._receive(JSON.parse(new TextDecoder().decode(bytes.toArray())))),
            socket.connect('closed', () => this._end(new Error('the connection ended'))),
        ];
        await new Promise((resolve, reject) => {
            this._signedIn = {resolve, reject};
            this._token = token;
        });
        await this._subscribe(this._ids);
    }

    _receive(message) {
        switch (message.type) {
        case 'auth_required':
            this._send({type: 'auth', access_token: this._token});
            this._token = null;
            break;
        case 'auth_ok':
            this._signedIn.resolve();
            break;
        case 'auth_invalid':
            this._signedIn.reject(new Refused('the access token was refused'));
            break;
        case 'result': {
            const answer = this._answers.get(message.id);
            this._answers.delete(message.id);
            if (message.success)
                answer?.resolve(message.result);
            else
                answer?.reject(new Error(message.error?.message ?? 'refused'));
            break;
        }
        case 'event':
            this._events.get(message.id)?.(message.event);
            break;
        }
    }

    // Added, changed and removed ones, with short names: s is the state and a are the attributes
    _change({a: added = {}, c: changed = {}, r: removed = []}) {
        for (const [id, {s, a, lc}] of Object.entries(added))
            this._states.set(id, {state: s, attributes: a ?? {}, changed: lc ?? 0});
        for (const [id, {'+': more = {}, '-': less = {}}] of Object.entries(changed)) {
            const {state = '', attributes = {}, changed: time = 0} = this._states.get(id) ?? {};
            const next = {...attributes, ...more.a};
            (less.a ?? []).forEach(key => delete next[key]);
            this._states.set(id, {state: more.s ?? state, attributes: next, changed: more.lc ?? time});
        }
        removed.forEach(id => this._states.delete(id));
        this._onStates(this._states);
    }

    _send(message) {
        this._socket.send_text(JSON.stringify(message));
    }

    _ask(message, onEvent = null) {
        return new Promise((resolve, reject) => {
            const id = ++this._last;
            if (onEvent)
                this._events.set(id, onEvent);
            this._answers.set(id, {resolve, reject});
            this._send({id, ...message});
        });
    }

    async _subscribe(ids) {
        if (ids.length)
            await this._ask({type: 'subscribe_entities', entity_ids: ids}, event => this._change(event));
    }

    // Also tells about these from now on
    async watch(ids) {
        await this.ready;
        const more = ids.filter(id => !this._ids.includes(id));
        this._ids = [...this._ids, ...more];
        await this._subscribe(more);
    }

    // onResult gets what the template makes, now and at each change
    template(template, onResult) {
        return this.ask({type: 'render_template', template, report_errors: true}, event => {
            if (event.error === undefined)
                onResult(event.result);
            else if (event.level === 'ERROR')
                console.warn(`[calendar-widgets] Home Assistant, a template: ${event.error}`);
        });
    }

    async ask(message, onEvent = null) {
        await this.ready;
        if (this._closed)
            throw new Error('the connection ended');
        return this._ask(message, onEvent);
    }

    // For services that answer
    async fetch(domain, service, data) {
        return (await this.ask({type: 'call_service', domain, service, service_data: data, return_response: true})).response;
    }

    run(domain, service, id, data = {}) {
        return this.ask({type: 'call_service', domain, service, service_data: data, target: {entity_id: id}});
    }

    _end(error) {
        if (this._closed)
            return;
        this.close(error);
        this._onLost(error);
    }

    close(error = new Error('closed')) {
        if (this._closed)
            return;
        this._closed = true;
        this._cancellable.cancel();
        this._signals?.forEach(id => this._socket.disconnect(id));
        if (this._socket?.state === Soup.WebsocketState.OPEN)
            this._socket.close(Soup.WebsocketCloseCode.NORMAL, null);
        this._signedIn?.reject(error);
        this._answers.forEach(({reject}) => reject(error));
        this._answers.clear();
    }
}
