import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Meta } from '../../gi/ext';
import SignalHandling from '../../utils/signalHandling';
import { logger } from '../../utils/logger';
import ExtendedWindow from '../tilingsystem/extendedWindow';

const debug = logger('PinchGesture');
const GESTURES = 'touchpad-gesture-customization@coooolapps.com';
const PINCH_IN = -1;
const PINCH_OUT = 1;

/**
 * The extension "Touchpad Gesture Customization" closes and opens documents by
 * typing CTRL+W and CTRL+T, which don't do that in every application. The tabs
 * are known by the shell instead.
 */
export default class PinchGesture {
    private readonly _signals: SignalHandling = new SignalHandling();
    private _restore: (() => void) | null = null;
    private _destroyed: boolean = false;

    constructor() {
        this._signals.connect(
            Main.extensionManager as any,
            'extension-state-changed',
            (_manager: unknown, extension: { uuid: string }) => {
                if (extension.uuid === GESTURES) this._load();
            },
        );
        this._load();
    }

    public destroy() {
        this._destroyed = true;
        this._signals.disconnect();
        this._restore?.();
        this._restore = null;
    }

    private _load() {
        const extension = (Main.extensionManager as any).lookup(GESTURES);
        if (this._restore || !extension?.stateObj) return;

        const load = (path: string) =>
            // the same modules that the shell has loaded already
            import(extension.dir.resolve_relative_path(path).get_uri());
        Promise.all([
            load('src/pinchGestures/openCloseWindowTab.js'),
            load('common/settings.js'),
        ])
            .then(([gesture, settings]) => {
                const prototype = gesture.OpenCloseWindowTabExtension?.prototype;
                const type =
                    settings.PinchGestureType?.OPEN_CLOSE_DOCUMENT ?? null;
                if (this._destroyed || this._restore || type === null) return;
                if (prototype) this._patch(prototype, type);
            })
            .catch((e) => debug(`unable to load the gestures: ${e}`));
    }

    private _patch(prototype: any, documentType: unknown) {
        const original = prototype._invokeGestureCompleteAction;
        if (!original) return;

        prototype._invokeGestureCompleteAction = function (progress: number) {
            const window: Meta.Window | undefined = this._focusWindow;
            const group = (window as ExtendedWindow | undefined)?.tabGroup;
            if (this._actionType === documentType && window && group) {
                if (progress === PINCH_IN) {
                    group.closeWindow(window);
                    return;
                }
                if (progress === PINCH_OUT) {
                    group.openNewTab(window);
                    return;
                }
            }
            original.call(this, progress);
        };
        this._restore = () => {
            prototype._invokeGestureCompleteAction = original;
        };
    }
}
