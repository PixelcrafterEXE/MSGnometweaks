import { Gio } from '../../gi/ext';
import Settings from '../../settings/settings';

const NO_BUTTONS = ':';

function getPreferences(): Gio.Settings {
    return new Gio.Settings({ schemaId: 'org.gnome.desktop.wm.preferences' });
}

/**
 * The minimize, maximize and close buttons that the applications draw in their
 * own title bar. The shell shows the same ones in the tab bar. There is only one
 * setting for all the applications, therefore it is changed while every window
 * has a tab bar, and restored as soon as the extension is disabled.
 */
export default class AppButtons {
    static hide() {
        const preferences = getPreferences();
        const layout = preferences.get_string('button-layout');
        if (layout === NO_BUTTONS) return;

        // saved first, to restore it even if the shell doesn't exit cleanly
        Settings.ORIGINAL_BUTTON_LAYOUT = layout;
        preferences.set_string('button-layout', NO_BUTTONS);
    }

    static show() {
        const original = Settings.ORIGINAL_BUTTON_LAYOUT;
        if (original.length === 0) return;

        const preferences = getPreferences();
        if (preferences.get_string('button-layout') === NO_BUTTONS)
            preferences.set_string('button-layout', original);
        Settings.ORIGINAL_BUTTON_LAYOUT = '';
    }

    /** The buttons chosen by the user, even if they are hidden */
    static getLayout(): string {
        const layout = getPreferences().get_string('button-layout');
        return layout === NO_BUTTONS && Settings.ORIGINAL_BUTTON_LAYOUT
            ? Settings.ORIGINAL_BUTTON_LAYOUT
            : layout;
    }
}
