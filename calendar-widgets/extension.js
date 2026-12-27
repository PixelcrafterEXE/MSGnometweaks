// The shell never loads the same file twice, so a new version would need a logout.
// This file stays the same: it loads the current version from its own folder,
// whenever the extension is enabled. install-live.sh puts it there.
import GLib from 'gi://GLib';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

export default class LiveExtension extends Extension {
    _run = 0;

    async enable() {
        const run = ++this._run;
        const live = this.dir.get_child('live');
        const [, bytes] = GLib.file_get_contents(live.get_child('current').get_path());
        const version = new TextDecoder().decode(bytes).trim();
        const module = await import(live.get_child(version).get_child('main.js').get_uri());
        // disabled again in the meantime
        if (run !== this._run)
            return;
        this._current = new module.default(this);
        this._current.enable();
        console.log(`[calendar-widgets] running version ${version}`);
    }

    disable() {
        this._run++;
        const current = this._current;
        this._current = null;
        current?.disable();
    }
}
