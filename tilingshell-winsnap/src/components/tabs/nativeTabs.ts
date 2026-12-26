import { GLib, Meta, Shell } from '../../gi/ext';
import Settings from '../../settings/settings';

const DESKTOP_SUFFIX = /\.desktop$/;

// set by the launcher that hides the title bar, see appConfigurator.ts
export const NO_TITLE_BAR_MARK = 'tilingshell-ptyxis';

const MIN_NAME_LENGTH = 4;

const titleBars: WeakMap<Meta.Window, boolean> = new WeakMap();

/** True if the application was started without its own title bar */
export function hasNoTitleBar(window: Meta.Window): boolean {
    let result = titleBars.get(window);
    if (result !== undefined) return result;

    result = false;
    // the other windows of the application (e.g. its preferences) have no path
    if (/^\/org\/gnome\/Ptyxis/.test(window.get_gtk_window_object_path() ?? '')) {
        try {
            const [, environ] = GLib.file_get_contents(
                `/proc/${window.get_pid()}/environ`,
            );
            result = new TextDecoder()
                .decode(environ)
                .split('\0')
                .some(
                    (entry) =>
                        entry.startsWith('G_RESOURCE_OVERLAYS=') &&
                        entry.includes(NO_TITLE_BAR_MARK),
                );
        } catch (_unused) {
            // the process is gone
        }
    }
    titleBars.set(window, result);
    return result;
}

// the session starts its applications right after the shell
const AUTOSTART_S = 30;
const CLOCK_TICKS_PER_S = 100;

/** Seconds from the start of the computer to the one of the process */
function getStartTime(pid: number | 'self'): number | null {
    try {
        const [, stat] = GLib.file_get_contents(`/proc/${pid}/stat`);
        // the name of the process, in parentheses, may contain spaces
        const fields = new TextDecoder().decode(stat).split(') ').pop();
        const ticks = Number(fields?.split(' ')[19]);
        return Number.isFinite(ticks) ? ticks / CLOCK_TICKS_PER_S : null;
    } catch (_unused) {
        return null;
    }
}

/** True if the application was started together with the session */
export function isAutostarted(window: Meta.Window): boolean {
    const started = getStartTime(window.get_pid());
    const shell = getStartTime('self');
    return (
        started !== null && shell !== null && started - shell < AUTOSTART_S
    );
}

/** Applications that have no shortcut to close a window with one document */
const NO_CLOSE_SHORTCUT = ['onlyoffice', 'desktopeditors'];

export function needsCloseShortcut(window: Meta.Window): boolean {
    return NO_CLOSE_SHORTCUT.includes(
        (window.get_wm_class() ?? '').toLowerCase(),
    );
}

// opens a window of Obsidian, see resources/addons/obsidian
const OBSIDIAN_NEW_TAB = 'obsidian://tilingshell-new-tab';

/** Applications that can't be asked for a new window in the usual way */
export function openNewWindow(app: Shell.App) {
    if (app.get_id() === 'obsidian.desktop') {
        const context = global.create_app_launch_context(0, -1);
        const info = app.get_app_info() as any;
        info?.launch_uris([OBSIDIAN_NEW_TAB], context);
        return;
    }
    app.open_new_window(-1);
}

export function getAppOf(window: Meta.Window): Shell.App | null {
    return Shell.WindowTracker.get_default().get_window_app(window);
}

function hasCategory(window: Meta.Window, category: string): boolean {
    const info = getAppOf(window)?.get_app_info() as any;
    const categories: string = info?.get_categories() ?? '';
    return categories.split(';').includes(category);
}

const CHROMIUM = /^chromium(-browser)?$/i;
// its new tab page, in English and German
const NEW_TAB_TITLE = /^(new tab|neuer tab)\b/i;

/**
 * True for an empty tab of Chromium. The ones that the user opens are requested
 * from the shell, so any other was opened by an extension, such as Claude.
 */
export function isEmptyChromiumTab(window: Meta.Window): boolean {
    return (
        CHROMIUM.test(window.get_wm_class() ?? '') &&
        NEW_TAB_TITLE.test(window.get_title() ?? '')
    );
}

export function isBrowser(window: Meta.Window): boolean {
    return hasCategory(window, 'WebBrowser');
}

/** True if the title ends with the name of the application, e.g. "a - App" */
function hasAppName(window: Meta.Window): boolean {
    const names = `${getAppOf(window)?.get_name() ?? ''} ${window.get_wm_class() ?? ''}`
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((name) => name.length >= MIN_NAME_LENGTH);
    const end = (window.get_title() ?? '').split(/\s[-–—|]\s/).pop() ?? '';
    return names.some((name) => end.toLowerCase().includes(name));
}

/**
 * Applications also open reminders, tools and other windows, that look like any
 * other to the shell. But if the windows with documents have the name of the
 * application in the title, those don't.
 * @param main another window of the application
 */
export function isAuxiliary(window: Meta.Window, main: Meta.Window): boolean {
    return (
        !!window.get_title()?.trim() && hasAppName(main) && !hasAppName(window)
    );
}

/**
 * GNOME Shell has no way to tell an application to stop using its own tabs.
 * What it can do is to catch the shortcuts that open and switch tabs before the
 * application sees them. The shortcut that opens a tab depends on the
 * application (e.g. CTRL+T is used by the shell inside a terminal), so the
 * setting is a list of "application id=shortcut".
 *
 * @returns the shortcut the application uses to open a tab, or undefined if the
 * application is not known to have its own tabs
 */
export function getNativeTabShortcut(window: Meta.Window): string | undefined {
    const ids = [getAppOf(window)?.get_id(), window.get_wm_class()]
        .filter((id) => id !== null && id !== undefined)
        .map((id) => id.replace(DESKTOP_SUFFIX, '').toLowerCase());

    for (const entry of Settings.NATIVE_TAB_APPS) {
        const separator = entry.indexOf('=');
        if (separator <= 0) continue;

        if (ids.includes(entry.substring(0, separator).trim().toLowerCase()))
            return entry.substring(separator + 1).trim();
    }
    return undefined;
}
