// A web address in the search of the overview opens in Firefox. The other providers aren't asked for
// it, as they would find programs with a similar name, and the first of those would be started.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import {readTlds, toAddress} from './address.js';

const BROWSER = 'firefox.desktop';

function open(address) {
    const context = global.create_app_launch_context(0, -1);
    const firefox = Shell.AppSystem.get_default().lookup_app(BROWSER)?.get_app_info();
    if (firefox)
        firefox.launch_uris([address], context);
    else
        Gio.AppInfo.launch_default_for_uri(address, context);
}

class Provider {
    constructor(toUrl) {
        this._toUrl = toUrl;
        this.id = 'url-search';
        this.isRemoteProvider = false;
        this.canLaunchSearch = false;
        this.appInfo = Shell.AppSystem.get_default().lookup_app(BROWSER)?.get_app_info() ??
            Gio.AppInfo.get_default_for_uri_scheme('https');
    }

    async getInitialResultSet(terms) {
        const address = this._toUrl(terms);
        return address ? [address] : [];
    }

    getSubsearchResultSet(_results, terms) {
        return this.getInitialResultSet(terms);
    }

    filterResults(results, max) {
        return results.slice(0, max);
    }

    async getResultMetas(addresses) {
        return addresses.map(address => ({
            id: address, name: address.replace(/^https?:\/\//i, ''), description: 'Open this address',
            createIcon: size => new St.Icon({gicon: this.appInfo.get_icon(), icon_size: size}),
        }));
    }

    activateResult(address) {
        open(address);
    }
}

export default class UrlSearch extends Extension {
    enable() {
        const [, bytes] = GLib.file_get_contents(this.dir.get_child('tlds.txt').get_path());
        const tlds = readTlds(new TextDecoder().decode(bytes));
        const toUrl = terms => terms.length === 1 ? toAddress(terms[0], tlds) : null;

        const controller = this._controller = Main.overview.searchController;
        const view = controller._searchResults;
        const provider = this._provider = new Provider(toUrl);
        if (!provider.appInfo)
            return;
        controller.addProvider(provider);
        // Its result is the first one, which Enter opens
        if (view._providers.includes(provider)) {
            view._providers.splice(view._providers.indexOf(provider), 1);
            view._providers.unshift(provider);
            view._content.set_child_at_index(provider.display, 0);
        }

        this._injections = new InjectionManager();
        this._injections.overrideMethod(view, '_doProviderSearch', original => async function (asked, previous) {
            if (asked === provider || !toUrl(this._terms)) {
                await original.call(this, asked, previous);
                return;
            }
            // Without a result set, a longer text that is no address starts a new search
            await this._updateResults(asked, this._terms, []);
        });
        // The search only starts a moment after the last key
        this._injections.overrideMethod(view, 'activateDefault', original => function () {
            const address = toUrl(this._terms);
            if (!address) {
                original.call(this);
                return;
            }
            open(address);
            Main.overview.hide();
        });
    }

    disable() {
        this._injections?.clear();
        this._injections = null;
        this._controller.removeProvider(this._provider);
        this._controller = this._provider = null;
    }
}
