import { Clutter, GLib, Meta, Shell } from '../../gi/ext';
import ExtendedWindow from '../tilingsystem/extendedWindow';
import type TabGroup from './tabGroup';
import { canBeTab, getRootWindow } from './tabUtils';
import { getAppOf, isBrowser } from './nativeTabs';

// for this long after a tab was closed the shortcut brings it back
const REMEMBER_MS = 60000;
const POLL_MS = 20;
const FOCUS_TIMEOUT_MS = 1500;
const START_TIMEOUT_MS = 15000;
// a browser that has just been started doesn't listen to the keyboard yet
const START_DELAY_MS = 1500;
const REOPEN_TIMEOUT_MS = 5000;

export const REOPEN_SHORTCUT = '<Control><Shift>t';
const KEYS = [Clutter.KEY_Control_L, Clutter.KEY_Shift_L, Clutter.KEY_t];

interface ClosedTab {
    app: Shell.App;
    /** The window where it was a tab */
    group: TabGroup | null;
    at: number;
}

interface Owner {
    defer(_callback: () => void, _delay?: number): void;
    isAlive(_group: TabGroup): boolean;
    /** The next window of the application becomes a tab of this window */
    expect(_app: Shell.App, _origin: Meta.Window | null): void;
    onChanged(): void;
}

/**
 * Only the browser knows the address of a closed tab. So the shortcut that
 * brings it back is typed into one of its windows, wherever the focus is.
 */
export default class ClosedTabs {
    private readonly _owner: Owner;
    private _closed: ClosedTab[] = [];
    private _keyboard: Clutter.VirtualInputDevice | null = null;
    private _isBusy: boolean = false;
    private _destroyed: boolean = false;

    constructor(owner: Owner) {
        this._owner = owner;
    }

    public destroy() {
        this._destroyed = true;
        this._closed = [];
        this._keyboard = null;
    }

    /** To be called before the window is removed from its group */
    public onClosing(window: Meta.Window) {
        const app = getAppOf(window);
        if (!app || !canBeTab(window) || !isBrowser(window)) return;
        const group = (window as ExtendedWindow).tabGroup ?? null;
        this._closed.push({ app, group, at: Date.now() });
        this._owner.defer(() => this._owner.onChanged());
        this._owner.defer(() => this._owner.onChanged(), REMEMBER_MS + 100);
    }

    /** True if the shortcut has to be caught while this window is focused */
    public canReopen(focused: Meta.Window | null): boolean {
        this._closed = this._closed.filter(
            ({ at }) => Date.now() - at < REMEMBER_MS,
        );
        return (
            this._closed.length > 0 &&
            !this._isBusy &&
            // it does that by itself
            !(focused && isBrowser(focused))
        );
    }

    public reopen() {
        const focused = getRootWindow(global.display.focus_window);
        if (!this.canReopen(focused)) return;
        const closed = this._closed.pop()!;
        this._isBusy = true;
        this._owner.onChanged();
        this._reopen(closed, focused)
            .catch((e) => console.error(`tilingshell: ${e}`))
            .finally(() => {
                this._isBusy = false;
                if (!this._destroyed) this._owner.onChanged();
            });
    }

    private async _reopen(closed: ClosedTab, focused: Meta.Window | null) {
        const { app } = closed;
        const group =
            closed.group && this._owner.isAlive(closed.group)
                ? closed.group
                : null;
        const isUsable = (window: Meta.Window) =>
            canBeTab(window) && !!window.get_compositor_private();
        const windows = app.get_windows().filter(isUsable);
        // one that is visible already, if possible
        let browser =
            windows.find(
                (window) => (window as ExtendedWindow).tabGroup?.active === window,
            ) ?? windows[0];
        const helper = (browser as ExtendedWindow | undefined)?.tabGroup;
        const previous = helper?.active;

        // the keys that are held would be mixed with the typed ones
        await this._until(() => {
            const { CONTROL_MASK, SHIFT_MASK } = Clutter.ModifierType;
            return !(global.get_pointer()[2] & (CONTROL_MASK | SHIFT_MASK));
        }, FOCUS_TIMEOUT_MS);

        if (browser) {
            browser.activate(global.get_current_time());
        } else {
            app.activate();
            await this._until(() => {
                browser = app.get_windows().filter(isUsable)[0];
                return !!browser;
            }, START_TIMEOUT_MS);
            if (!browser) return;
            await this._sleep(START_DELAY_MS);
        }
        const hasFocus = () =>
            getRootWindow(global.display.focus_window) === browser;
        await this._until(hasFocus, FOCUS_TIMEOUT_MS);
        // never type into another application
        if (this._destroyed || !hasFocus()) return;

        const known = new Set(app.get_windows());
        const origin = group?.active ?? focused;
        this._owner.expect(app, origin && isUsable(origin) ? origin : browser);
        this._type();
        const isReopened = () =>
            app.get_windows().some((window) => !known.has(window));
        await this._until(isReopened, REOPEN_TIMEOUT_MS);
        if (this._destroyed) return;

        // the hidden tab that was needed for this
        if (
            helper &&
            previous &&
            previous !== browser &&
            helper.active === browser &&
            this._owner.isAlive(helper)
        )
            helper.switchTo(previous);
        if (!isReopened() && focused && isUsable(focused))
            focused.activate(global.get_current_time());
    }

    private _type() {
        // GNOME 48 and later have it in the context
        const stage = global.stage as any;
        const backend =
            stage.get_context?.().get_backend() ??
            (Clutter as any).get_default_backend();
        this._keyboard ??= backend
            .get_default_seat()
            .create_virtual_device(
                Clutter.InputDeviceType.KEYBOARD_DEVICE,
            ) as Clutter.VirtualInputDevice;
        const send = (key: number, state: Clutter.KeyState) =>
            this._keyboard?.notify_keyval(
                GLib.get_monotonic_time(),
                key,
                state,
            );
        KEYS.forEach((key) => send(key, Clutter.KeyState.PRESSED));
        [...KEYS]
            .reverse()
            .forEach((key) => send(key, Clutter.KeyState.RELEASED));
    }

    private _sleep(delay: number): Promise<void> {
        return new Promise((resolve) => {
            this._owner.defer(resolve, delay);
        });
    }

    private async _until(condition: () => boolean, timeout: number) {
        const end = Date.now() + timeout;
        while (!this._destroyed && !condition() && Date.now() < end)
            // eslint-disable-next-line no-await-in-loop
            await this._sleep(POLL_MS);
    }
}
