// Talks to tasks-helper.js, which reads and writes the to-dos and events of the accounts
// in GNOME. GNOME syncs them and keeps them for offline use.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {Timers, call} from './util.js';

const KEEP = 60 * 1000; // after the menu was closed

export class Helper {
    _timers = new Timers();
    _watchers = new Set();
    _waiting = new Map();
    _count = 0;

    // Tells when a slow list or calendar can be read now. Returns a function that ends it.
    watch(kind, callback) {
        const watcher = {kind, callback};
        this._watchers.add(watcher);
        return () => this._watchers.delete(watcher);
    }

    opened() {
        this._timers.clear('stop');
    }

    closed() {
        this._timers.set('stop', KEEP, () => this.stop());
    }

    request(command, args = {}) {
        if (!this._process)
            this._start();
        const id = ++this._count;
        return new Promise((resolve, reject) => {
            this._waiting.set(id, {resolve, reject});
            // Short enough for the buffer of the pipe, so this does not block
            this._process.get_stdin_pipe().write_all(
                new TextEncoder().encode(`${JSON.stringify({id, command, ...args})}\n`), null);
        });
    }

    _start() {
        const file = Gio.File.new_for_uri(import.meta.url).get_parent().get_child('tasks-helper.js');
        const process = Gio.Subprocess.new(['gjs', '-m', file.get_path()],
            Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
        this._process = process;
        this._read(process, new Gio.DataInputStream({base_stream: process.get_stdout_pipe()})).catch(e => {
            if (this._process === process)
                this.stop(e);
        });
    }

    async _read(process, stream) {
        for (;;) {
            const [line] = await call(stream, 'read_line_async', 'read_line_finish_utf8', GLib.PRIORITY_DEFAULT, null);
            if (line === null)
                throw new Error('the helper ended');
            const {id, result, error, changed} = JSON.parse(line);
            if (changed) {
                [...this._watchers].filter(w => w.kind === changed).forEach(w => w.callback());
                continue;
            }
            const {resolve, reject} = this._waiting.get(id);
            this._waiting.delete(id);
            if (error)
                reject(new Error(error));
            else
                resolve(result);
        }
    }

    // It has nothing to save, and could crash while it cleans up
    stop(reason = new Error('stopped')) {
        this._timers.clear('stop');
        this._process?.force_exit();
        this._process = null;
        this._waiting.forEach(({reject}) => reject(reason));
        this._waiting.clear();
    }
}
