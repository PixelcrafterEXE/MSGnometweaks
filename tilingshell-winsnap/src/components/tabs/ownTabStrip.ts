import { Meta, St } from '../../gi/ext';
import Settings from '../../settings/settings';

/**
 * The tab strip of Chromium can't be hidden. Its windows have only one tab, see
 * appConfigurator.ts, so the tab bar is put on top of the strip instead of above
 * the window.
 */
const STRIP_HEIGHT = 40;
const CHROMIUM = /^chromium(-browser)?$/i;
// a window of its own, which has no strip. A page may have the same title
const DEVTOOLS = /^DevTools\b(?!.* - Chromium$)/;

/** Without our extension there may be other tabs, which must be seen */
function hasOneTab(): boolean {
    try {
        return !!JSON.parse(Settings.CONFIGURED_APPS).chromium;
    } catch (_unused) {
        return false;
    }
}

/** The height of the tab strip at the top of the window, 0 if there is none */
export function getOwnStripHeight(window: Meta.Window): number {
    if (
        !CHROMIUM.test(window.get_wm_class() ?? '') ||
        DEVTOOLS.test(window.get_title() ?? '') ||
        !hasOneTab()
    )
        return 0;
    return (
        STRIP_HEIGHT *
        St.ThemeContext.get_for_stage(global.stage as any).scale_factor
    );
}
