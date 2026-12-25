import { Gio, GLib, Meta } from '../../gi/ext';

const TOOL = 'xprop';
const PROPERTY = '_MOTIF_WM_HINTS';
// flags (2: the third number is set), functions, decorations, input mode, status
const NO_TITLE_BAR = '0x2, 0x0, 0x0, 0x0, 0x0';
const TITLE_BAR = '0x2, 0x0, 0x1, 0x0, 0x0';
// applications told to use the title bar of the system, see appConfigurator.ts
const WM_CLASSES = ['onlyoffice', 'desktopeditors'];

const stripped: Set<Meta.Window> = new Set();

export function canRemoveTitleBars(): boolean {
    return GLib.find_program_in_path(TOOL) !== null;
}

function setHints(window: Meta.Window, hints: string) {
    // the description of an X11 window begins with its id
    const id = window.get_description().match(/^0x[0-9a-f]+/)?.[0];
    if (!id) return;
    try {
        Gio.Subprocess.new(
            [TOOL, '-id', id, '-f', PROPERTY, '32c', '-set', PROPERTY, hints],
            Gio.SubprocessFlags.STDERR_SILENCE,
        );
    } catch (e) {
        console.error(`tilingshell: unable to change a title bar: ${e}`);
    }
}

/** The tab bar takes the place of the title bar that the shell adds */
export function removeTitleBar(window: Meta.Window) {
    if (
        stripped.has(window) ||
        !window.decorated ||
        window.get_window_type() !== Meta.WindowType.NORMAL ||
        window.get_transient_for() ||
        !WM_CLASSES.includes((window.get_wm_class() ?? '').toLowerCase()) ||
        !canRemoveTitleBars()
    )
        return;
    stripped.add(window);
    window.connect('unmanaging', () => stripped.delete(window));
    setHints(window, NO_TITLE_BAR);
}

export function restoreTitleBars() {
    stripped.forEach((window) => setHints(window, TITLE_BAR));
    stripped.clear();
}
