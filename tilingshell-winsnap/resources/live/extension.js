// [winsnap fork] The shell never loads the same file twice, so that a new
// version would need a logout. This file stays the same: it loads the current
// version from its own folder, whenever the extension is enabled.
import GLib from 'gi://GLib';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

export default class LiveExtension extends Extension {
    constructor(metadata) {
        super(metadata);
        this._metadata = metadata;
        this._run = 0;
        this._current = null;
    }

    async enable() {
        const run = ++this._run;
        const live = this.dir.get_child('live');
        const [, bytes] = GLib.file_get_contents(
            live.get_child('current').get_path(),
        );
        const version = new TextDecoder().decode(bytes).trim();
        const file = live.get_child(version).get_child('extension.js');
        const module = await import(file.get_uri());
        // disabled again in the meantime
        if (run !== this._run) return;

        this._current = new module.default(this._metadata);
        console.log(`[tilingshell] running version ${version}`);
        await this._current.enable();
    }

    disable() {
        this._run++;
        const current = this._current;
        this._current = null;
        current?.disable();
    }
}
