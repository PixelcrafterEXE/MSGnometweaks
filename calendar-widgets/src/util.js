import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Secret from 'gi://Secret';
import Soup from 'gi://Soup';
import St from 'gi://St';

// Calls an asynchronous function of a library: call(object, 'method', 'method_finish', ...args)
export function call(object, method, finish, ...args) {
    return new Promise((resolve, reject) => {
        object[method](...args, (source, result) => {
            try {
                // Constructors and static functions finish on the class
                const target = typeof object[finish] === 'function' ? object : source;
                resolve(target[finish](result));
            } catch (e) {
                reject(e);
            }
        });
    });
}

export const isCancelled = e => e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);

export class Http {
    // Seconds that a server may stay silent
    constructor(timeout = 15) {
        this._session = new Soup.Session({timeout, user_agent: 'gnome-shell-extension'});
        this._cancellable = new Gio.Cancellable();
    }

    _message(url, {method = 'GET', headers = {}, body = null, form = null} = {}) {
        const message = Soup.Message.new(method, url);
        if (!message)
            throw new Error('Not a valid address');
        for (const [name, value] of Object.entries(headers))
            message.request_headers.append(name, value);
        // A redirect could carry a key to another server
        if (Object.keys(headers).length || form)
            message.add_flags(Soup.MessageFlags.NO_REDIRECT);
        if (body !== null || form) {
            message.set_request_body_from_bytes(form ? 'application/x-www-form-urlencoded' : 'application/json',
                new GLib.Bytes(new TextEncoder().encode(form ? encode(form) : JSON.stringify(body))));
        }
        return message;
    }

    _check(message, answer = '') {
        if (message.status_code >= 200 && message.status_code <= 299)
            return;
        const error = new Error(`${message.get_uri().get_host()} answered ${message.status_code}`);
        error.status = message.status_code;
        error.answer = answer;
        throw error;
    }

    async bytes(url, options) {
        const message = this._message(url, options);
        const bytes = await call(this._session, 'send_and_read_async', 'send_and_read_finish',
            message, GLib.PRIORITY_DEFAULT, this._cancellable);
        this._check(message, new TextDecoder().decode(bytes.toArray().slice(0, 2000)));
        return bytes;
    }

    // An answer that goes on. The caller closes it.
    async open(url, options) {
        const message = this._message(url, options);
        const stream = await call(this._session, 'send_async', 'send_finish',
            message, GLib.PRIORITY_DEFAULT, this._cancellable);
        this._check(message);
        return {stream, type: message.response_headers.get_content_type()[0] ?? ''};
    }

    async text(url, options) {
        return new TextDecoder().decode((await this.bytes(url, options)).toArray());
    }

    async json(url, options) {
        return JSON.parse(await this.text(url, options));
    }

    destroy() {
        this._cancellable.cancel();
        this._session.abort();
    }
}

const encode = params => Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');

export function query(url, params) {
    return `${url}?${encode(params)}`;
}

const SCHEMA = Secret.Schema.new('org.gnome.shell.extensions.calendar-widgets',
    Secret.SchemaFlags.NONE, {service: Secret.SchemaAttributeType.STRING});

// After a restart of the keyring, the connection that this process still has is of no use
async function keyring(use) {
    try {
        return await use();
    } catch {
        Secret.Service.disconnect();
        return use();
    }
}

let asked = false;

// Asks to unlock the keyring only once, and not again whenever the menu opens
export async function secret(service) {
    const items = await keyring(() =>
        call(Secret, 'password_search', 'password_search_finish', SCHEMA, {service}, Secret.SearchFlags.NONE, null));
    if (!items.length || (items[0].get_locked() && asked))
        return null;
    asked ||= items[0].get_locked();
    return keyring(() => call(Secret, 'password_lookup', 'password_lookup_finish', SCHEMA, {service}, null));
}

export function saveSecret(service, title, value) {
    return keyring(() => call(Secret, 'password_store', 'password_store_finish', SCHEMA, {service},
        Secret.COLLECTION_DEFAULT, `Calendar Widgets: ${title}`, value, null));
}

// Decodes in a thread
export function decode(bytes) {
    return call(GdkPixbuf.Pixbuf, 'new_from_stream_async', 'new_from_stream_finish',
        Gio.MemoryInputStream.new_from_bytes(bytes), null);
}

export function cover(pixbuf, width, height) {
    const scale = Math.max(width / pixbuf.width, height / pixbuf.height);
    const w = Math.max(width, Math.round(pixbuf.width * scale));
    const h = Math.max(height, Math.round(pixbuf.height * scale));
    return pixbuf.scale_simple(w, h, GdkPixbuf.InterpType.BILINEAR)
        .new_subpixbuf((w - width) >> 1, (h - height) >> 1, width, height);
}

// The shell can't clip to round corners, so they are cut out of the picture
export function toContent(pixbuf, radius = 0, change = null) {
    const image = pixbuf.add_alpha(false, 0, 0, 0);
    const {width, height, rowstride} = image;
    const data = image.read_pixel_bytes().toArray();
    change?.(data);
    for (let y = 0; y < radius; y++) {
        for (let x = 0; x < radius; x++) {
            const distance = Math.hypot(radius - x - 0.5, radius - y - 0.5);
            const alpha = Math.min(1, Math.max(0, radius - distance + 0.5));
            for (const [px, py] of [[x, y], [width - 1 - x, y], [x, height - 1 - y], [width - 1 - x, height - 1 - y]])
                data[py * rowstride + px * 4 + 3] *= alpha;
        }
    }
    const content = St.ImageContent.new_with_preferred_size(width, height);
    content.set_bytes(global.stage.context.get_backend().get_cogl_context(),
        new GLib.Bytes(data), Cogl.PixelFormat.RGBA_8888, width, height, rowstride);
    return content;
}

export const scaleFactor = () => St.ThemeContext.get_for_stage(global.stage).scale_factor;

export function label(text, style = '', props = {}) {
    return new St.Label({text, style_class: style, y_align: Clutter.ActorAlign.CENTER, ...props});
}

export function iconButton(icon, name, style, onClick) {
    const button = new St.Button({
        style_class: style,
        can_focus: true,
        accessible_name: name,
        y_align: Clutter.ActorAlign.CENTER,
        child: new St.Icon({...typeof icon === 'string' ? {icon_name: icon} : {gicon: icon}, icon_size: 16}),
    });
    button.connect('clicked', onClick);
    return button;
}

export const row = (props = {}) => new St.BoxLayout({x_expand: true, ...props});
export const column = (props = {}) => new St.BoxLayout({
    orientation: Clutter.Orientation.VERTICAL, x_expand: true, ...props,
});

// Timeouts that end together with their widget
export class Timers {
    _ids = new Map();

    set(name, ms, callback) {
        this.clear(name);
        this._ids.set(name, GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(0, Math.round(ms)), () => {
            this._ids.delete(name);
            callback();
            return GLib.SOURCE_REMOVE;
        }));
    }

    has(name) {
        return this._ids.has(name);
    }

    clear(name) {
        if (this._ids.has(name))
            GLib.source_remove(this._ids.get(name));
        this._ids.delete(name);
    }

    clearAll() {
        [...this._ids.keys()].forEach(name => this.clear(name));
    }
}
