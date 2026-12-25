import * as AltTab from 'resource:///org/gnome/shell/ui/altTab.js';
import { Clutter, Meta, St } from '../../gi/ext';
import ExtendedWindow from '../tilingsystem/extendedWindow';
import { buildSlicedIcon, getApps, getGroupName, isMixed } from './groupIcon';

const ICON_SIZE = 96;

/** Alt+Tab: a group of different applications is shown with its sliced icon */
export default class SwitcherIcons {
    private static _original: ((..._args: unknown[]) => void) | null = null;

    static enable() {
        const prototype = (AltTab as any).WindowIcon?.prototype;
        if (this._original || !prototype) return;

        const original = prototype._init;
        this._original = original;
        prototype._init = function (window: Meta.Window, ...args: unknown[]) {
            original.call(this, window, ...args);
            const group = (window as ExtendedWindow).tabGroup;
            if (!group || !isMixed(group)) return;

            const scale = St.ThemeContext.get_for_stage(
                global.stage as Clutter.Stage,
            ).scale_factor;
            const gicon = buildSlicedIcon(getApps(group), ICON_SIZE * scale);
            if (!gicon) return;

            this._icon.destroy_all_children();
            this._icon.add_child(
                new St.Icon({
                    gicon: gicon as any,
                    iconSize: ICON_SIZE,
                    xExpand: true,
                    yExpand: true,
                    xAlign: Clutter.ActorAlign.CENTER,
                    yAlign: Clutter.ActorAlign.CENTER,
                }),
            );
            this.label.set_text(getGroupName(group));
        };
    }

    static disable() {
        if (this._original)
            (AltTab as any).WindowIcon.prototype._init = this._original;
        this._original = null;
    }
}
