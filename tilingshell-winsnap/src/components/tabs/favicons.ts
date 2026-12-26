import { Clutter, Gio, GLib, Meta, St } from '../../gi/ext';
import Settings from '../../settings/settings';
import { logger } from '../../utils/logger';
import ExtendedWindow from '../tilingsystem/extendedWindow';
import { getAppOf } from './nativeTabs';

/**
 * [winsnap fork] The icons of the web pages. A browser tells the shell nothing but
 * the title of its window, so a helper looks for the page with this title in the
 * history of the browser. See resources/addons/favicons.
 */

const debug = logger('Favicons');
const HELPER = 'addons/favicons/favicons.py';
// sharp on screens with a scale of 200% too
const IMAGE_SCALE = 2;
// The browser saves the page and its icon a bit after the title was changed:
// Firefox at once, Chromium every 10 seconds. Look again, also because an older
// page may have the same title.
const DELAYS_MS = [500, 2000, 10000];
// keep the previous icon for this many lookups that found nothing
const KEEP_FOR = 2;
// a title that changes all the time, e.g. a clock, must not start the helper often
const RESTLESS_MS = 5000;

const NAMES: [browser: string, wmClass: RegExp, name: RegExp][] = [
    [
        'firefox',
        /^(org\.mozilla\.)?firefox/i,
        /^(Mozilla )?Firefox( Nightly| Developer Edition)?$/,
    ],
    ['chromium', /^chromium(-browser)?$/i, /^Chromium$/],
    ['chrome', /^google-chrome$/i, /^Google Chrome$/],
    ['brave', /^brave-browser$/i, /^Brave$/],
    ['vivaldi', /^vivaldi(-stable)?$/i, /^Vivaldi$/],
];

interface Page {
    browser: string;
    title: string;
}

interface Favicon {
    gicon: Gio.Icon;
    tone: string;
}

interface State {
    page: Page;
    icon: Favicon | null;
    tries: number;
    changedAt: number;
}

const now = () => GLib.get_monotonic_time() / 1000;

/**
 * The title of a page without the name of the browser. Null for windows without a
 * page, and private ones: these have more than the name at the end.
 */
function getPage(window: Meta.Window): Page | null {
    const wmClass = window.get_wm_class() ?? '';
    const entry = NAMES.find(([, pattern]) => pattern.test(wmClass));
    const parts = (window.get_title() ?? '').match(/^(.+)\s[-–—]\s(.+?)$/s);
    if (!entry || !parts || !entry[2].test(parts[2])) return null;
    return { browser: entry[0], title: parts[1] };
}

export default class Favicons {
    static extensionPath: string = '';

    private static _states: WeakMap<Meta.Window, State> = new WeakMap();
    // window => when to look for its icon
    private static _due: Map<Meta.Window, number> = new Map();
    private static _timer: number | null = null;
    private static _running: Gio.Cancellable | null = null;

    /** The icon that is known now. The tab is updated when another one is found */
    static get(window: Meta.Window): Favicon | null {
        const page = Settings.TAB_FAVICONS ? getPage(window) : null;
        const state = this._states.get(window);
        if (!page) {
            this._states.delete(window);
            this._due.delete(window);
            return null;
        }
        if (
            state?.page.title === page.title &&
            state.page.browser === page.browser
        )
            return state.icon;

        const time = now();
        const isRestless = !!state && time - state.changedAt < RESTLESS_MS;
        this._states.set(window, {
            page,
            icon: state?.icon ?? null,
            tries: 0,
            changedAt: time,
        });
        this._due.set(
            window,
            time + (isRestless && state.icon ? RESTLESS_MS : DELAYS_MS[0]),
        );
        this._schedule();
        return state?.icon ?? null;
    }

    /** Stop looking for icons. The ones that were found are kept */
    static stop() {
        if (this._timer !== null) GLib.Source.remove(this._timer);
        this._timer = null;
        this._running?.cancel();
        this._running = null;
        // begin again when they are shown the next time
        this._due.forEach((_time, window) => this._states.delete(window));
        this._due.clear();
    }

    private static _schedule() {
        if (this._timer !== null) GLib.Source.remove(this._timer);
        this._timer = null;
        // continues when the helper is done
        if (this._running || this._due.size === 0) return;

        const delay = Math.max(0, Math.min(...this._due.values()) - now());
        this._timer = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT_IDLE,
            Math.ceil(delay),
            () => {
                this._timer = null;
                this._lookUp();
                return GLib.SOURCE_REMOVE;
            },
        );
    }

    private static _lookUp() {
        const time = now();
        const wanted: [Meta.Window, State][] = [];
        this._due.forEach((due, window) => {
            const state = this._states.get(window);
            // the window may have been closed
            if (!state || !window.get_compositor_private())
                this._due.delete(window);
            else if (due <= time) wanted.push([window, state]);
        });
        if (wanted.length === 0) {
            this._schedule();
            return;
        }

        const cancellable = new Gio.Cancellable();
        this._running = cancellable;
        this._runHelper(
            wanted.map(([, state]) => state.page),
            cancellable,
            (icons) => {
                // the extension was disabled, and maybe enabled again
                if (this._running !== cancellable) return;
                this._running = null;
                wanted.forEach(([window, state], index) => {
                    // the title was changed meanwhile: it is looked up again
                    if (this._states.get(window) !== state) return;
                    this._onLookedUp(window, state, icons[index] ?? null);
                });
                this._schedule();
            },
        );
    }

    private static _onLookedUp(
        window: Meta.Window,
        state: State,
        icon: Favicon | null,
    ) {
        state.tries++;
        if (state.tries < DELAYS_MS.length)
            this._due.set(window, now() + DELAYS_MS[state.tries]);
        else this._due.delete(window);

        if (!icon && (!state.icon || state.tries < KEEP_FOR)) return;
        // it was found by an earlier lookup for the same title
        const isSame =
            !!icon && !!state.icon && icon.gicon.equal(state.icon.gicon);
        if (isSame || !window.get_compositor_private()) return;
        state.icon = icon;
        (window as ExtendedWindow).tabGroup?.bar.updateTab(window);
    }

    private static _runHelper(
        pages: Page[],
        cancellable: Gio.Cancellable,
        onDone: (_icons: (Favicon | null)[]) => void,
    ) {
        const scale = St.ThemeContext.get_for_stage(
            global.stage as Clutter.Stage,
        ).scale_factor;
        const request = { size: 16 * scale * IMAGE_SCALE, pages };
        try {
            const process = Gio.Subprocess.new(
                ['python3', '-I', `${this.extensionPath}/${HELPER}`],
                Gio.SubprocessFlags.STDIN_PIPE |
                    Gio.SubprocessFlags.STDOUT_PIPE |
                    Gio.SubprocessFlags.STDERR_SILENCE,
            );
            process.communicate_utf8_async(
                JSON.stringify(request),
                cancellable,
                (_process, result) => {
                    let icons: (Favicon | null)[] = [];
                    try {
                        const [, output] =
                            process.communicate_utf8_finish(result);
                        icons = JSON.parse(output || '[]').map(
                            (icon: { png: string; tone: string } | null) =>
                                icon && {
                                    gicon: new Gio.BytesIcon({
                                        bytes: new GLib.Bytes(
                                            GLib.base64_decode(icon.png),
                                        ) as any,
                                    }),
                                    tone: icon.tone,
                                },
                        );
                    } catch (e) {
                        if (!cancellable.is_cancelled())
                            debug(`unable to read the icons: ${e}`);
                    }
                    onDone(icons);
                },
            );
        } catch (e) {
            // without Python the tabs have the icon of the browser
            debug(`unable to look for icons: ${e}`);
            onDone([]);
        }
    }
}

/** The page in a small frame, or else the icon of the application */
export function buildWindowIcon(
    window: Meta.Window,
    iconSize: number,
): St.Widget {
    const favicon = Favicons.get(window);
    if (!favicon) {
        return (getAppOf(window)?.create_icon_texture(iconSize) ??
            new St.Icon({
                iconName: 'application-x-executable-symbolic',
                iconSize,
            })) as St.Widget;
    }
    return new St.Bin({
        styleClass: `shell-tab-favicon ${favicon.tone}`.trim(),
        yAlign: Clutter.ActorAlign.CENTER,
        child: new St.Icon({ gicon: favicon.gicon as any, iconSize }),
    });
}
