import { Meta } from '../../gi/ext';

export function canBeTab(window: Meta.Window | null): window is Meta.Window {
    return (
        !!window &&
        window.get_window_type() === Meta.WindowType.NORMAL &&
        window.get_transient_for() === null &&
        !window.is_skip_taskbar() &&
        window.get_wm_class() !== 'gjs' &&
        window.can_minimize() &&
        window.allows_move()
    );
}

/** Follow the dialogs up to the window they belong to */
export function getRootWindow(window: Meta.Window | null): Meta.Window | null {
    let root = window;
    while (root?.get_transient_for()) root = root.get_transient_for();
    return root;
}
