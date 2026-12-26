import { Gio, GLib, Shell } from '../../gi/ext';
import Settings from '../../settings/settings';
import { logger } from '../../utils/logger';
import { canRemoveTitleBars } from './appTitleBars';
import { NO_TITLE_BAR_MARK } from './nativeTabs';

const debug = logger('AppConfigurator');
// "No tabs" by Eric Morris (MIT license), see resources/addons. Thunderbird
// updates it like any other add-on
const NO_TABS_ID = '{3341d8a8-69f5-4ae3-a365-980a65d560f8}';
const NO_TABS_FILE = 'addons/no-tabs.xpi';
// add-ons that were not installed by Thunderbird are disabled, depending on
// where they are. 1 is the profile
const ADDON_SCOPES_PREF = 'extensions.autoDisableScopes';
const ADDON_SCOPES_DEFAULT = '15';
const ADDON_SCOPES_ALLOW_PROFILE = '14';

// our own plugin, see resources/addons/obsidian
const OBSIDIAN = 'obsidian';
const OBSIDIAN_PLUGIN_ID = 'tilingshell-no-tabs';
const OBSIDIAN_PLUGIN_FILES = ['manifest.json', 'main.js', 'styles.css'];

// two-finger swipes, see resources/addons/nautilus
const FILES_ADDON = 'tilingshell_swipe.py';
const FILES_ADDON_MARK = 'Made by Tiling Shell';

const RETRY_SECONDS = 2;
const MAX_RETRIES = 5;

/** GSettings of the applications: [schema, key, value as printed variant] */
const GSETTINGS: [string, string, string][] = [
    ['org.gnome.Ptyxis', 'restore-session', 'false'], // brings old tabs back
    ['org.gnome.Ptyxis.Shortcuts', 'new-tab', "''"],
    ['org.gnome.Ptyxis.Shortcuts', 'undo-close-tab', "''"],
    ['org.gnome.Ptyxis.Shortcuts', 'tab-overview', "''"],
    ['org.gnome.Ptyxis.Shortcuts', 'detach-tab', "''"],
];

/**
 * Firefox preferences: [name, value, default value]. A null default means that
 * it depends on the installation, so it is not written back if it was not set.
 */
const FIREFOX_PREFS: [string, string, string | null][] = [
    // links open a new window instead of a new tab
    ['browser.link.open_newwindow', '2', '3'],
    ['browser.link.open_newwindow.restriction', '0', '2'],
    ['browser.link.open_newwindow.override.external', '2', '-1'],
    ['browser.tabs.opentabfor.middleclick', 'false', 'true'],
    // move the tabs to the sidebar and hide it
    ['sidebar.revamp', 'true', null],
    ['sidebar.verticalTabs', 'true', 'false'],
    ['sidebar.visibility', '"hide-sidebar"', '"always-show"'],
    // read userChrome.css, see below
    ['toolkit.legacyUserProfileCustomizations.stylesheets', 'true', 'false'],
];
/** Thunderbird preferences, as above. Its tab bar hides itself if not needed */
const THUNDERBIRD_PREFS: [string, string, string | null][] = [
    ['mail.openMessageBehavior', '0', '2'], // messages open a new window
];

/** A line of the configuration file of an application */
interface FileSetting {
    // its desktop files begin with this. It must not be running: it writes the
    // file when it is closed
    app: string;
    getPaths(): string[];
    regex: RegExp;
    line: string;
    /** add the line after this one, or at the end of the file */
    after?: string;
    /** needed if there is more than one setting in the same file */
    name?: string;
    /** its program, which writes the file when it exits */
    program?: string;
    isAvailable?(): boolean;
}

const FILE_SETTINGS: FileSetting[] = [
    {
        // every image in its own window
        app: 'gimp',
        getPaths: () => {
            const root = GLib.build_filenamev([
                GLib.get_user_config_dir(),
                'GIMP',
            ]);
            return listFolder(root).map((version) =>
                GLib.build_filenamev([root, version, 'sessionrc']),
            );
        },
        regex: /^\(single-window-mode .*\)$/m,
        line: '(single-window-mode no)',
    },
    {
        // every document in its own window
        app: 'onlyoffice',
        getPaths: () => [getOnlyOfficePath()],
        regex: /^editorWindowMode=.*$/m,
        line: 'editorWindowMode=true',
        after: '[General]',
        program: 'desktopeditors/DesktopEditors',
    },
    {
        // it draws its own buttons otherwise. The title bar of the system is
        // then removed by the shell, see appTitleBars.ts
        app: 'onlyoffice',
        name: 'titlebar',
        getPaths: () => [getOnlyOfficePath()],
        regex: /^titlebar=.*$/m,
        line: 'titlebar=system',
        after: '[General]',
        program: 'desktopeditors/DesktopEditors',
        isAvailable: canRemoveTitleBars,
    },
];
const BLOCK_BEGIN = '// BEGIN Tiling Shell: no native tabs';
const BLOCK_END = '// END Tiling Shell: no native tabs';

/**
 * Buttons and menu items of Firefox that open a tab, which would be invisible
 * since the tabs are hidden. There is no preference to open a window instead.
 */
const FIREFOX_TAB_OPENERS = [
    '#new-tab-button',
    '#tabs-newtab-button',
    '#vertical-tabs-newtab-button',
    '#appMenu-new-tab-button2',
    '#menu_newNavigatorTab',
    '#context_openANewTab',
    '#toolbar-context-openANewTab',
    '#context-openlinkintab',
    '#context-openlinkincontainertab',
    '#context-openlinkinusercontext-menu',
    '#context-openframeintab',
    '#placesContext_open\\:newtab',
    '#placesContext_openContainer\\:tabs',
    '#placesContext_openLinks\\:tabs',
    '#placesContext_openBookmarkContainer\\:tabs',
    '#placesContext_openBookmarkLinks\\:tabs',
];
const CSS_BEGIN = '/* BEGIN Tiling Shell: no native tabs */';
const CSS_END = '/* END Tiling Shell: no native tabs */';

const CHROMIUM_MANIFEST = `{
  "manifest_version": 3,
  "name": "No native tabs",
  "description": "Opens every new tab in its own window, so that Tiling Shell can group the windows into tabs.",
  "version": "1.0",
  "background": { "service_worker": "background.js" }
}
`;
const CHROMIUM_BACKGROUND = `// Move every new tab into its own window, unless it is the only one already.
// Popups become windows with a tab strip too: Tiling Shell covers the strips
chrome.tabs.onCreated.addListener(async (tab) => {
    const window = await chrome.windows.get(tab.windowId, { populate: true });
    const isPopup = window.type === 'popup';
    if (!isPopup && (window.type !== 'normal' || window.tabs.length < 2)) return;

    await chrome.windows.create({ tabId: tab.id, focused: true });
});
`;

/** What was changed, along with the original values */
type State = {
    gsettings?: { [schemaAndKey: string]: string };
    // profile folder => preference => original value, null if it was not set
    firefox?: { [profile: string]: { [pref: string]: string | null } };
    /**
     * The add-on of each Thunderbird profile: "found" if it was there already,
     * "installing" until Thunderbird has started with it. And the original value
     * of the preference that lets it be enabled.
     */
    noTabs?: {
        [profile: string]: {
            step: 'found' | 'installing' | 'installed';
            scopes: string | null;
        };
    };
    // the same for Thunderbird
    thunderbird?: { [profile: string]: { [pref: string]: string | null } };
    // file => original line, null if there was none
    files?: { [path: string]: string | null };
    chromium?: string; // the line added to the flags file
    // folder of the vault => true if the plugin was put there
    obsidian?: { [vault: string]: boolean };
};

const PTYXIS_SERVICE_MARK = '# Made by Tiling Shell: no native tabs';
/**
 * Starts Ptyxis with its title bar hidden, which is where its tab buttons are.
 * The layout of the window is taken from the installed version every time, so
 * that an update of Ptyxis can't break it. Without the extension, or if
 * anything goes wrong, Ptyxis is started as usual.
 */
const PTYXIS_LAUNCHER = `#!/bin/sh
${PTYXIS_SERVICE_MARK}
bin=/usr/bin/ptyxis
res=/org/gnome/Ptyxis
dir="\${XDG_RUNTIME_DIR:-}/${NO_TITLE_BAR_MARK}"
if [ -n "\${XDG_RUNTIME_DIR:-}" ] &&
    gsettings get org.gnome.shell enabled-extensions | grep -q tilingshell &&
    mkdir -p "$dir" &&
    gresource extract "$bin" "$res/ptyxis-window.ui" |
        sed 's|<object class="PtyxisShrinker">|&<property name="visible">false</property>|' > "$dir/window.ui" &&
    grep -q '<object class="PtyxisShrinker"><property name="visible">false' "$dir/window.ui" &&
    gresource extract "$bin" "$res/style.css" > "$dir/style.css" &&
    mkdir -p "$dir/bin" &&
    cat > "$dir/bin/systemd-run" << 'EOF' &&
#!/bin/sh
# Ptyxis starts the shells with this command: hide from them how it was started
PATH="$TILINGSHELL_PATH"
export PATH
unset G_RESOURCE_OVERLAYS TILINGSHELL_PATH
exec systemd-run "$@"
EOF
    chmod +x "$dir/bin/systemd-run" &&
    echo 'window.ptyxis-window.csd, window.ptyxis-window.csd > * { border-top-left-radius: 0; border-top-right-radius: 0; }' >> "$dir/style.css"
then
    export G_RESOURCE_OVERLAYS="$res/ptyxis-window.ui=$dir/window.ui:$res/style.css=$dir/style.css"
    export TILINGSHELL_PATH="$PATH"
    export PATH="$dir/bin:$PATH"
fi
exec "$bin" "$@"
`;

function getPtyxisPaths() {
    const data = GLib.get_user_data_dir();
    return {
        launcher: GLib.build_filenamev([data, 'tilingshell', 'ptyxis.sh']),
        services: GLib.build_filenamev([data, 'dbus-1', 'services']),
        service: GLib.build_filenamev([
            data,
            'dbus-1',
            'services',
            'org.gnome.Ptyxis.service',
        ]),
    };
}

/** Make the session bus notice that a service was added or removed */
function reloadServices() {
    Gio.DBus.session.call(
        'org.freedesktop.DBus',
        '/org/freedesktop/DBus',
        'org.freedesktop.DBus',
        'ReloadConfig',
        null,
        null,
        Gio.DBusCallFlags.NONE,
        -1,
        null,
        null,
    );
}

function readFile(path: string): string | null {
    if (!GLib.file_test(path, GLib.FileTest.EXISTS)) return null;
    const [, contents] = GLib.file_get_contents(path);
    return new TextDecoder().decode(contents);
}

function writeFile(path: string, contents: string) {
    // follow symlinks (e.g. dotfiles) instead of replacing them
    const file = Gio.File.new_for_path(path);
    file.replace_contents(
        new TextEncoder().encode(contents),
        null,
        false,
        Gio.FileCreateFlags.NONE,
        null,
    );
}

function getGSettings(schemaId: string, key: string): Gio.Settings | null {
    const schema = Gio.SettingsSchemaSource.get_default()?.lookup(
        schemaId,
        true,
    );
    return schema?.has_key(key) ? new Gio.Settings({ schemaId }) : null;
}

function listFolder(path: string): string[] {
    if (!GLib.file_test(path, GLib.FileTest.IS_DIR)) return [];
    const names: string[] = [];
    const dir = GLib.Dir.open(path, 0);
    for (let name = dir.read_name(); name; name = dir.read_name())
        names.push(name);
    dir.close();
    return names;
}

function getOnlyOfficePath(): string {
    return GLib.build_filenamev([
        GLib.get_user_config_dir(),
        'onlyoffice',
        'DesktopEditors.conf',
    ]);
}

/** In the saved state, the original value of a setting */
function getSavedKey(setting: FileSetting, path: string): string {
    return setting.name ? `${path}#${setting.name}` : path;
}

/** An application may still be exiting when its windows are closed */
function hasProcess(program: string): boolean {
    return listFolder('/proc').some((pid) => {
        if (!/^\d+$/.test(pid)) return false;
        try {
            return GLib.file_read_link(`/proc/${pid}/exe`).endsWith(program);
        } catch (_unused) {
            return false; // of another user, or gone
        }
    });
}

function getFilesAddonPath(): string {
    return GLib.build_filenamev([
        GLib.get_user_data_dir(),
        'nautilus-python',
        'extensions',
        FILES_ADDON,
    ]);
}

/** The vaults where the user has allowed plugins that are not from Obsidian */
function getObsidianVaults(): string[] {
    const text = readFile(
        GLib.build_filenamev([
            GLib.get_user_config_dir(),
            OBSIDIAN,
            'obsidian.json',
        ]),
    );
    if (text === null) return [];
    const vaults: { path: string }[] = Object.values(
        JSON.parse(text).vaults ?? {},
    );
    return vaults
        .map(({ path }) => path)
        .filter((path) => (readObsidianPlugins(path)?.length ?? 0) > 0);
}

function getObsidianPath(vault: string, ...names: string[]): string {
    return GLib.build_filenamev([vault, '.obsidian', ...names]);
}

function readObsidianPlugins(vault: string): string[] | null {
    const text = readFile(getObsidianPath(vault, 'community-plugins.json'));
    if (text === null) return null;
    const plugins = JSON.parse(text);
    return Array.isArray(plugins) ? plugins : null;
}

function writeObsidianPlugins(vault: string, plugins: string[]) {
    writeFile(
        getObsidianPath(vault, 'community-plugins.json'),
        JSON.stringify(plugins, null, 2),
    );
}

/** The plugin does nothing without this file: vaults may be synchronized */
function getObsidianMark(): string {
    return GLib.build_filenamev([
        GLib.get_user_data_dir(),
        'tilingshell',
        'obsidian-no-tabs',
    ]);
}

function isRunning(app: string): boolean {
    return Shell.AppSystem.get_default()
        .get_running()
        .some((other) => other.get_id().toLowerCase().includes(app));
}

function getThunderbirdProfiles(): string[] {
    return getProfiles([
        GLib.build_filenamev([GLib.get_home_dir(), '.thunderbird']),
    ]);
}

function getNoTabsPath(profile: string): string {
    return GLib.build_filenamev([profile, 'extensions', `${NO_TABS_ID}.xpi`]);
}

function writeThunderbirdPrefs(profile: string, addonScopes?: string) {
    writeFirefoxPrefs(profile, [
        ...THUNDERBIRD_PREFS.map(([name, value]): [string, string] => [
            name,
            value,
        ]),
        ...(addonScopes === undefined
            ? []
            : [[ADDON_SCOPES_PREF, addonScopes] as [string, string]]),
    ]);
}

/** True if Thunderbird has found the add-on */
function isNoTabsKnown(profile: string): boolean {
    const text = readFile(GLib.build_filenamev([profile, 'extensions.json']));
    try {
        return JSON.parse(text ?? '{}').addons?.some(
            ({ id }: { id: string }) => id === NO_TABS_ID,
        );
    } catch (_unused) {
        return false; // it is being written
    }
}

function getFirefoxProfiles(): string[] {
    return getProfiles([
        GLib.build_filenamev([
            GLib.get_user_config_dir(),
            'mozilla',
            'firefox',
        ]),
        GLib.build_filenamev([GLib.get_home_dir(), '.mozilla', 'firefox']),
    ]);
}

function getProfiles(roots: string[]): string[] {
    const profiles: string[] = [];
    roots.forEach((root) => {
        const ini = readFile(GLib.build_filenamev([root, 'profiles.ini']));
        for (const match of ini?.matchAll(/^Path=(.+)$/gm) ?? []) {
            const path = match[1].trim();
            const profile = path.startsWith('/')
                ? path
                : GLib.build_filenamev([root, path]);
            if (GLib.file_test(profile, GLib.FileTest.IS_DIR))
                profiles.push(profile);
        }
    });
    return profiles;
}

/**
 * Replace the lines managed by the extension, between two markers, in a file
 * that may have other contents. Without lines the markers are removed too.
 */
function writeBlock(path: string, from: string, to: string, lines: string[]) {
    const old = readFile(path);
    const text = old ?? '';
    const begin = text.indexOf(from);
    const end = text.indexOf(to);
    let rest = text;
    if (begin !== -1 && end > begin) {
        rest =
            text.substring(0, begin) +
            text.substring(end + to.length).replace(/^\n/, '');
    }
    if (lines.length > 0) {
        if (rest.length > 0 && !rest.endsWith('\n')) rest += '\n';
        rest += `${[from, ...lines, to].join('\n')}\n`;
    }
    if (rest === text) return;
    if (rest.length === 0 && old !== null) GLib.unlink(path);
    else writeFile(path, rest);
}

function writeFirefoxPrefs(profile: string, prefs: [string, string][]) {
    writeBlock(
        GLib.build_filenamev([profile, 'user.js']),
        BLOCK_BEGIN,
        BLOCK_END,
        prefs.map(([key, val]) => `user_pref("${key}", ${val});`),
    );
}

function writeFirefoxStyle(profile: string, hidden: string[]) {
    const folder = GLib.build_filenamev([profile, 'chrome']);
    if (hidden.length > 0) GLib.mkdir_with_parents(folder, 0o700);
    writeBlock(
        GLib.build_filenamev([folder, 'userChrome.css']),
        CSS_BEGIN,
        CSS_END,
        hidden.length > 0
            ? [`${hidden.join(',\n')} {\n    display: none !important;\n}`]
            : [],
    );
}

function readFirefoxPref(profile: string, name: string): string | null {
    const escaped = name.replace(/\./g, '\\.');
    const regex = new RegExp(`^user_pref\\("${escaped}", (.*)\\);`, 'gm');
    // user.js wins over prefs.js, and the last line wins
    for (const file of ['user.js', 'prefs.js']) {
        const contents = readFile(GLib.build_filenamev([profile, file])) ?? '';
        const last = [...contents.matchAll(regex)].pop();
        if (last) return last[1];
    }
    return null;
}

function getChromiumFlagsPath(): string {
    return GLib.build_filenamev([
        GLib.get_user_config_dir(),
        'chromium-flags.conf',
    ]);
}

/**
 * Changes the configuration of the installed applications so that they do not
 * open their own tabs, where they allow it. The original values are saved in
 * the settings before anything is changed, to be able to revert.
 */
export default class AppConfigurator {
    /** Where the files that come with the extension are */
    static extensionPath: string = '';

    private static _watchId: number = 0;
    private static _retryId: number = 0;

    /** Some applications can be configured only once they are closed */
    static watch() {
        if (this._watchId) return;
        const system = Shell.AppSystem.get_default();
        this._watchId = system.connect(
            'app-state-changed',
            (_system: Shell.AppSystem, app: Shell.App) => {
                const id = app.get_id().toLowerCase();
                if (
                    app.state !== Shell.AppState.STOPPED ||
                    !['thunderbird', OBSIDIAN, ...FILE_SETTINGS.map(({ app }) => app)].some(
                        (name) => id.includes(name),
                    )
                )
                    return;
                if (this._retryId) GLib.Source.remove(this._retryId);
                let attempts = 0;
                this._retryId = GLib.timeout_add_seconds(
                    GLib.PRIORITY_LOW,
                    RETRY_SECONDS,
                    () => {
                        const state = this._load();
                        this._run('thunderbird', () =>
                            this._applyNoTabs(state),
                        );
                        this._run(OBSIDIAN, () => this._applyObsidian(state));
                        FILE_SETTINGS.forEach((setting) =>
                            this._run(setting.app, () =>
                                this._applyFile(state, setting),
                            ),
                        );
                        if (++attempts < MAX_RETRIES)
                            return GLib.SOURCE_CONTINUE;
                        this._retryId = 0;
                        return GLib.SOURCE_REMOVE;
                    },
                );
            },
        );
    }

    static unwatch() {
        if (this._watchId)
            Shell.AppSystem.get_default().disconnect(this._watchId);
        this._watchId = 0;
        if (this._retryId) GLib.Source.remove(this._retryId);
        this._retryId = 0;
    }

    /** Safe to call many times: only what is missing is changed */
    static apply() {
        const state = this._load();
        this._run('gsettings', () => this._applyGSettings(state));
        this._run('firefox', () => this._applyFirefox(state));
        this._run('chromium', () => this._applyChromium(state));
        this._run('thunderbird', () => {
            this._applyThunderbird(state);
            this._applyNoTabs(state);
        });
        FILE_SETTINGS.forEach((setting) =>
            this._run(setting.app, () => this._applyFile(state, setting)),
        );
        this._run('ptyxis', () => this._applyPtyxis());
        this._run(OBSIDIAN, () => this._applyObsidian(state));
        this._run('nautilus', () => this._applyFilesAddon());
    }

    static revert() {
        const state = this._load();
        this._run('ptyxis', () => {
            const { launcher, service } = getPtyxisPaths();
            if (!readFile(service)?.includes(PTYXIS_SERVICE_MARK)) return;
            GLib.unlink(service);
            GLib.unlink(launcher);
            reloadServices();
        });
        this._run('gsettings', () => {
            Object.entries(state.gsettings ?? {}).forEach(([id, value]) => {
                const [schemaId, key] = id.split(' ');
                getGSettings(schemaId, key)?.set_value(
                    key,
                    GLib.Variant.parse(null, value, null, null) as any,
                );
            });
            delete state.gsettings;
            this._save(state);
        });
        this._run('firefox', () => {
            Object.entries(state.firefox ?? {}).forEach(([profile, old]) => {
                if (!GLib.file_test(profile, GLib.FileTest.IS_DIR)) return;
                // Firefox copied the values into its own preferences: removing
                // them from user.js is not enough, write the old ones
                const prefs: [string, string][] = [];
                FIREFOX_PREFS.forEach(([name, , defaultValue]) => {
                    const value = old[name] ?? defaultValue;
                    if (value !== null) prefs.push([name, value]);
                });
                writeFirefoxPrefs(profile, prefs);
                writeFirefoxStyle(profile, []);
            });
            delete state.firefox;
            this._save(state);
        });
        this._run('thunderbird', () => {
            Object.entries(state.thunderbird ?? {}).forEach(
                ([profile, old]) => {
                    if (!GLib.file_test(profile, GLib.FileTest.IS_DIR)) return;
                    const prefs = THUNDERBIRD_PREFS.map(
                        ([name, , defaultValue]): [string, string] => [
                            name,
                            old[name] ?? defaultValue ?? '',
                        ],
                    );
                    const addon = state.noTabs?.[profile];
                    if (addon && addon.step !== 'found') {
                        const path = getNoTabsPath(profile);
                        if (GLib.file_test(path, GLib.FileTest.EXISTS))
                            GLib.unlink(path);
                        prefs.push([
                            ADDON_SCOPES_PREF,
                            addon.scopes ?? ADDON_SCOPES_DEFAULT,
                        ]);
                    }
                    writeFirefoxPrefs(profile, prefs);
                },
            );
            delete state.thunderbird;
            delete state.noTabs;
            this._save(state);
        });
        FILE_SETTINGS.forEach((setting) =>
            this._run(setting.app, () => {
                setting.getPaths().forEach((path) => {
                    const key = getSavedKey(setting, path);
                    const old = state.files?.[key];
                    const text = readFile(path);
                    if (old === undefined) return;
                    if (text !== null) {
                        writeFile(
                            path,
                            old === null
                                ? text.replace(`${setting.line}\n`, '')
                                : text.replace(setting.regex, () => old),
                        );
                    }
                    delete state.files![key];
                    this._save(state);
                });
            }),
        );
        this._run(OBSIDIAN, () => this._revertObsidian(state));
        this._run('nautilus', () => {
            const path = getFilesAddonPath();
            if (readFile(path)?.includes(FILES_ADDON_MARK)) GLib.unlink(path);
        });
        this._run('chromium', () => {
            const added = state.chromium;
            const path = getChromiumFlagsPath();
            const flags = added ? readFile(path) : null;
            if (flags !== null) {
                writeFile(
                    path,
                    flags
                        .split('\n')
                        .filter((line) => line !== added)
                        .join('\n'),
                );
            }
            delete state.chromium;
            this._save(state);
        });
    }

    private static _applyGSettings(state: State) {
        const saved = (state.gsettings ??= {});
        GSETTINGS.forEach(([schemaId, key, value]) => {
            const settings = getGSettings(schemaId, key);
            const id = `${schemaId} ${key}`;
            // done already. If the user changed it later, respect that
            if (!settings || id in saved) return;

            saved[id] = settings.get_value(key).print(true);
            this._save(state);
            settings.set_value(
                key,
                GLib.Variant.parse(null, value, null, null) as any,
            );
        });
    }

    private static _applyPtyxis() {
        if (
            GLib.find_program_in_path('ptyxis') !== '/usr/bin/ptyxis' ||
            !GLib.find_program_in_path('gresource')
        )
            return;

        const { launcher, services, service } = getPtyxisPaths();
        const current = readFile(service);
        // do not replace a service made by the user
        if (current !== null && !current.includes(PTYXIS_SERVICE_MARK)) return;

        const wanted = `${PTYXIS_SERVICE_MARK}
[D-BUS Service]
Name=org.gnome.Ptyxis
Exec=/bin/sh ${GLib.shell_quote(launcher)} --gapplication-service
`;
        if (readFile(launcher) !== PTYXIS_LAUNCHER) {
            GLib.mkdir_with_parents(GLib.path_get_dirname(launcher), 0o755);
            writeFile(launcher, PTYXIS_LAUNCHER);
        }
        if (current === wanted) return;
        GLib.mkdir_with_parents(services, 0o755);
        writeFile(service, wanted);
        reloadServices();
    }

    private static _applyFirefox(state: State) {
        const saved = (state.firefox ??= {});
        getFirefoxProfiles().forEach((profile) => {
            // a profile may have been configured by an older version, which
            // changed less preferences
            const old = saved[profile] ?? {};
            const missing = FIREFOX_PREFS.filter(([name]) => !(name in old));
            if (missing.length === 0) return;

            missing.forEach(([name]) => {
                old[name] = readFirefoxPref(profile, name);
            });
            saved[profile] = old;
            this._save(state);
            writeFirefoxStyle(profile, FIREFOX_TAB_OPENERS);
            writeFirefoxPrefs(
                profile,
                FIREFOX_PREFS.map(([name, value]) => [name, value]),
            );
            debug(`configured the Firefox profile ${profile}`);
        });
    }

    private static _applyThunderbird(state: State) {
        const saved = (state.thunderbird ??= {});
        getThunderbirdProfiles().forEach((profile) => {
            if (profile in saved) return;

            saved[profile] = Object.fromEntries(
                THUNDERBIRD_PREFS.map(([name]) => [
                    name,
                    readFirefoxPref(profile, name),
                ]),
            );
            this._save(state);
            writeThunderbirdPrefs(profile);
        });
    }

    /**
     * Hides the tab bar of Thunderbird. It is installed only once, so that the
     * user can remove it.
     */
    private static _applyNoTabs(state: State) {
        const saved = (state.noTabs ??= {});
        const source = GLib.build_filenamev([this.extensionPath, NO_TABS_FILE]);
        getThunderbirdProfiles().forEach((profile) => {
            const path = getNoTabsPath(profile);
            const old = saved[profile];
            if (!old) {
                if (!GLib.file_test(source, GLib.FileTest.EXISTS)) return;
                if (
                    GLib.file_test(path, GLib.FileTest.EXISTS) ||
                    isNoTabsKnown(profile)
                ) {
                    saved[profile] = { step: 'found', scopes: null };
                    this._save(state);
                    return;
                }
                const scopes = readFirefoxPref(profile, ADDON_SCOPES_PREF);
                saved[profile] = { step: 'installing', scopes };
                this._save(state);
                GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
                Gio.File.new_for_path(source).copy(
                    Gio.File.new_for_path(path),
                    Gio.FileCopyFlags.NONE,
                    null,
                    null,
                );
                writeThunderbirdPrefs(profile, ADDON_SCOPES_ALLOW_PROFILE);
            } else if (old.step === 'installing' && isNoTabsKnown(profile)) {
                // do not let other programs add something in the same way
                writeThunderbirdPrefs(
                    profile,
                    old.scopes ?? ADDON_SCOPES_DEFAULT,
                );
                old.step = 'installed';
                this._save(state);
            }
        });
    }

    private static _applyFile(state: State, setting: FileSetting) {
        const saved = (state.files ??= {});
        const { app, regex, line, after } = setting;
        setting.getPaths().forEach((path) => {
            const text = readFile(path);
            // it is tried again when the extension is enabled the next time
            const key = getSavedKey(setting, path);
            if (key in saved || text === null || isRunning(app)) return;
            if (setting.isAvailable && !setting.isAvailable()) return;
            if (setting.program && hasProcess(setting.program)) return;

            const old = text.match(regex)?.[0] ?? null;
            let changed: string;
            if (old !== null) {
                changed = text.replace(regex, () => line);
            } else if (after) {
                if (!text.includes(`${after}\n`)) return;
                changed = text.replace(`${after}\n`, `${after}\n${line}\n`);
            } else {
                const separator = text.endsWith('\n') || !text ? '' : '\n';
                changed = `${text}${separator}${line}\n`;
            }
            saved[key] = old;
            this._save(state);
            writeFile(path, changed);
        });
    }

    /** Files loads it when it starts, if nautilus-python is installed */
    private static _applyFilesAddon() {
        const path = getFilesAddonPath();
        const contents = readFile(
            `${this.extensionPath}/addons/nautilus/${FILES_ADDON}`,
        );
        const current = readFile(path);
        if (contents === null || contents === current) return;
        if (current !== null && !current.includes(FILES_ADDON_MARK)) return;
        GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
        writeFile(path, contents);
    }

    /** Obsidian reads its plugins when it starts */
    private static _applyObsidian(state: State) {
        const saved = (state.obsidian ??= {});
        getObsidianVaults().forEach((vault) => {
            const plugins = readObsidianPlugins(vault) ?? [];
            // removed by the user: leave it so
            const isListed = plugins.includes(OBSIDIAN_PLUGIN_ID);
            if (vault in saved && !isListed) return;
            if (!(vault in saved) && isRunning(OBSIDIAN)) return;

            const folder = getObsidianPath(
                vault,
                'plugins',
                OBSIDIAN_PLUGIN_ID,
            );
            GLib.mkdir_with_parents(folder, 0o755);
            OBSIDIAN_PLUGIN_FILES.forEach((name) => {
                const contents = readFile(
                    `${this.extensionPath}/addons/obsidian/${name}`,
                );
                const path = `${folder}/${name}`;
                if (contents !== null && contents !== readFile(path))
                    writeFile(path, contents);
            });
            if (!(vault in saved)) {
                // it may have come from another computer
                saved[vault] = !isListed;
                this._save(state);
            }
            if (!isListed)
                writeObsidianPlugins(vault, [...plugins, OBSIDIAN_PLUGIN_ID]);
        });
        if (Object.keys(saved).length === 0) return;
        const mark = getObsidianMark();
        if (GLib.file_test(mark, GLib.FileTest.EXISTS)) return;
        GLib.mkdir_with_parents(GLib.path_get_dirname(mark), 0o755);
        // GLib can't write an empty file this way
        writeFile(mark, 'Tiling Shell replaces the tabs of Obsidian\n');
    }

    private static _revertObsidian(state: State) {
        const mark = getObsidianMark();
        if (GLib.file_test(mark, GLib.FileTest.EXISTS)) GLib.unlink(mark);
        Object.entries(state.obsidian ?? {}).forEach(([vault, isOurs]) => {
            if (!isOurs) return;
            const plugins = readObsidianPlugins(vault);
            if (plugins?.includes(OBSIDIAN_PLUGIN_ID)) {
                writeObsidianPlugins(
                    vault,
                    plugins.filter((id) => id !== OBSIDIAN_PLUGIN_ID),
                );
            }
            const folder = getObsidianPath(
                vault,
                'plugins',
                OBSIDIAN_PLUGIN_ID,
            );
            OBSIDIAN_PLUGIN_FILES.forEach((name) =>
                GLib.unlink(`${folder}/${name}`),
            );
            GLib.rmdir(folder);
        });
        delete state.obsidian;
        this._save(state);
    }

    private static _applyChromium(state: State) {
        const folder = GLib.build_filenamev([
            GLib.get_user_data_dir(),
            'tilingshell',
            'no-native-tabs',
        ]);
        const writeExtension = () => {
            GLib.mkdir_with_parents(folder, 0o755);
            Object.entries({
                'manifest.json': CHROMIUM_MANIFEST,
                'background.js': CHROMIUM_BACKGROUND,
            }).forEach(([name, contents]) => {
                const file = `${folder}/${name}`;
                if (readFile(file) !== contents) writeFile(file, contents);
            });
        };
        if (state.chromium) {
            // it may be from an older version
            writeExtension();
            return;
        }
        if (!GLib.find_program_in_path('chromium')) return;

        const path = getChromiumFlagsPath();
        const flags = readFile(path) ?? '';
        // only one of these flags is used: do not disable the user's one
        if (flags.includes('--load-extension')) {
            debug(`${path} already loads an extension, skip Chromium`);
            return;
        }

        writeExtension();

        const line = `--load-extension=${folder}`;
        state.chromium = line;
        this._save(state);
        const separator = flags.length > 0 && !flags.endsWith('\n') ? '\n' : '';
        writeFile(path, `${flags}${separator}${line}\n`);
    }

    private static _run(name: string, callback: () => void) {
        try {
            callback();
        } catch (e) {
            console.error(`tilingshell: unable to configure ${name}: ${e}`);
        }
    }

    private static _load(): State {
        try {
            return JSON.parse(Settings.CONFIGURED_APPS);
        } catch (_unused) {
            return {};
        }
    }

    private static _save(state: State) {
        Settings.CONFIGURED_APPS = JSON.stringify(state);
    }
}
