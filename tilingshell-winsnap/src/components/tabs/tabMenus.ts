import { Clutter, Gio, Meta, St } from '../../gi/ext';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { _ } from '../../translations';
import { getDefaultSeat } from '../../utils/gnomesupport';
import TabGroup from './tabGroup';
import TabSection, { SECTION_COLORS } from './tabSection';

const PTYXIS = 'org.gnome.Ptyxis';
const PTYXIS_PATH = '/org/gnome/Ptyxis';
// the keyboard must be released by the menu before a shortcut is sent
const AFTER_MENU_MS = 250;
const MODIFIERS: { [name: string]: number } = {
    ctrl: Clutter.KEY_Control_L,
    control: Clutter.KEY_Control_L,
    primary: Clutter.KEY_Control_L,
    shift: Clutter.KEY_Shift_L,
    alt: Clutter.KEY_Alt_L,
    super: Clutter.KEY_Super_L,
};

/** Shows one menu at a time, built every time it is opened */
export class TabMenus {
    private readonly _group: TabGroup;
    private readonly _manager: PopupMenu.PopupMenuManager;
    private _menu: PopupMenu.PopupMenu | null = null;

    private readonly _openSection: (_section: TabSection) => void;

    constructor(
        owner: St.Widget,
        group: TabGroup,
        openSection: (_section: TabSection) => void = (section) =>
            group.bar.openSectionMenu(section),
    ) {
        this._group = group;
        this._openSection = openSection;
        this._manager = new PopupMenu.PopupMenuManager(owner as any);
    }

    public destroy() {
        this._menu?.destroy();
        this._menu = null;
    }

    public get isOpen(): boolean {
        return !!this._menu?.isOpen;
    }

    public openForTab(source: St.Widget, window: Meta.Window) {
        const group = this._group;
        const selection = group.getSelectionOf(window);
        if (selection.length > 1) {
            this._openForSelection(source, selection);
            return;
        }
        group.clearSelection();
        const menu = this._create(source);
        const section = group.getSection(window);

        menu.addAction(_('Add to new group'), () => {
            const created = group.createSection(window);
            // ask for its name
            group.defer(() => this._openSection(created));
        });
        group.sections
            .filter((other) => other !== section)
            .forEach((other) => {
                const name = other.name || _('Unnamed group');
                this._addColored(menu, _('Add to group') + `: ${name}`, other, () =>
                    group.joinSection(window, other),
                );
            });
        if (section) {
            menu.addAction(_('Remove from group'), () =>
                group.leaveSection(window),
            );
        }
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction(_('New tab'), () => group.openNewTab(window));
        if (group.windows.length > 1) {
            menu.addAction(_('Move the tab to its own window'), () =>
                group.detach(window),
            );
        }
        menu.addAction(_('Close tab'), () => group.closeWindow(window));
        this._open(menu);
    }

    private _openForSelection(source: St.Widget, windows: Meta.Window[]) {
        const group = this._group;
        const menu = this._create(source);
        const count = `(${windows.length})`;

        menu.addAction(`${_('Group the selected tabs')} ${count}`, () => {
            const created = group.createSectionOf(windows);
            group.clearSelection();
            // ask for its name
            group.defer(() => this._openSection(created));
        });
        group.sections.forEach((other) => {
            const name = other.name || _('Unnamed group');
            this._addColored(menu, `${_('Add to group')}: ${name}`, other, () => {
                windows.forEach((window) => group.joinSection(window, other));
                group.clearSelection();
            });
        });
        if (windows.some((window) => group.getSection(window))) {
            menu.addAction(_('Remove from group'), () => {
                windows.forEach((window) => group.leaveSection(window));
                group.clearSelection();
            });
        }
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        if (windows.length < group.windows.length) {
            menu.addAction(
                `${_('Move the selected tabs to their own window')} ${count}`,
                () => group.detachAll(windows),
            );
        }
        menu.addAction(`${_('Close the selected tabs')} ${count}`, () =>
            group.closeSelection(),
        );
        this._open(menu);
    }

    public openForSection(source: St.Widget, section: TabSection) {
        const group = this._group;
        const menu = this._create(source);

        const nameItem = new PopupMenu.PopupBaseMenuItem({
            activate: false,
            hover: false,
        });
        const entry = new St.Entry({
            styleClass: 'shell-tab-section-entry',
            hintText: _('Name of the group'),
            text: section.name,
            xExpand: true,
            canFocus: true,
        });
        entry.clutterText.connect('text-changed', () =>
            group.updateSection(section, { name: entry.get_text().trim() }),
        );
        entry.clutterText.connect('activate', () => menu.close(true as any));
        nameItem.add_child(entry);
        menu.addMenuItem(nameItem);

        const colorsItem = new PopupMenu.PopupBaseMenuItem({
            activate: false,
            hover: false,
        });
        const colorsBox = new St.BoxLayout({
            styleClass: 'shell-tab-section-colors',
        });
        const colorButtons = SECTION_COLORS.map(([name, color]) => {
            const button = new St.Button({
                styleClass: 'shell-tab-section-color',
                accessibleName: name,
                style: `background-color: ${color};`,
                toggleMode: false,
                checked: section.color === color,
                canFocus: true,
            });
            button.connect('clicked', () => {
                group.updateSection(section, { color });
                colorButtons.forEach((other) => (other.checked = false));
                button.checked = true;
            });
            colorsBox.add_child(button);
            return button;
        });
        colorsItem.add_child(colorsBox);
        menu.addMenuItem(colorsItem);

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction(
            section.collapsed ? _('Expand group') : _('Collapse group'),
            () => group.updateSection(section, { collapsed: !section.collapsed }),
        );
        if (section.windows.size < group.windows.length) {
            menu.addAction(_('Move the group to its own window'), () =>
                group.splitSection(section),
            );
        }
        menu.addAction(_('Ungroup'), () => group.ungroupSection(section));
        menu.addAction(_('Close group'), () => group.closeSection(section));
        this._open(menu);
        entry.grab_key_focus();
    }

    /** What the title bar of Ptyxis offers, when it is hidden */
    public openForApp(source: St.Widget) {
        const group = this._group;
        const menu = this._create(source);
        const activate = (action: string) =>
            Gio.DBusActionGroup.get(
                Gio.DBus.session,
                PTYXIS,
                PTYXIS_PATH,
            ).activate_action(action, null);

        menu.addAction(_('Search…'), () =>
            group.defer(() => this._sendPtyxisShortcut('search'), AFTER_MENU_MS),
        );
        menu.addAction(_('Fullscreen'), () => group.active.make_fullscreen());
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction(_('Preferences'), () => activate('preferences'));
        menu.addAction(_('About'), () => activate('about'));
        this._open(menu);
    }

    private _create(source: St.Widget): PopupMenu.PopupMenu {
        this.destroy();
        const menu = new PopupMenu.PopupMenu(source as any, 0.5, St.Side.TOP);
        Main.uiGroup.add_child(menu.actor);
        menu.actor.hide();
        this._manager.addMenu(menu);
        this._menu = menu;
        return menu;
    }

    private _open(menu: PopupMenu.PopupMenu) {
        menu.open(true as any);
    }

    private _addColored(
        menu: PopupMenu.PopupMenu,
        text: string,
        section: TabSection,
        callback: () => void,
    ) {
        const item = menu.addAction(text, callback) as any;
        item.insert_child_at_index(
            new St.Widget({
                styleClass: 'shell-tab-section-dot',
                style: `background-color: ${section.color};`,
                yAlign: Clutter.ActorAlign.CENTER,
            }),
            0,
        );
    }

    /** Its search can't be opened in another way from the outside */
    private _sendPtyxisShortcut(name: string) {
        const schema = Gio.SettingsSchemaSource.get_default()?.lookup(
            `${PTYXIS}.Shortcuts`,
            true,
        );
        if (!schema?.has_key(name)) return;

        const accelerator = new Gio.Settings({
            settingsSchema: schema,
        }).get_string(name);
        const modifiers = [...accelerator.matchAll(/<(\w+)>/g)].map(
            ([, modifier]) => MODIFIERS[modifier.toLowerCase()],
        );
        const key = (Clutter as any)[
            `KEY_${accelerator.replace(/<\w+>/g, '')}`
        ] as number | undefined;
        if (key === undefined || modifiers.includes(undefined as any)) return;

        const keyboard = getDefaultSeat().create_virtual_device(
            Clutter.InputDeviceType.KEYBOARD_DEVICE,
        );
        const keys = [...modifiers, key];
        const time = Clutter.get_current_event_time() * 1000;
        keys.forEach((value) =>
            keyboard.notify_keyval(time, value, Clutter.KeyState.PRESSED),
        );
        keys.reverse().forEach((value) =>
            keyboard.notify_keyval(time, value, Clutter.KeyState.RELEASED),
        );
    }
}
