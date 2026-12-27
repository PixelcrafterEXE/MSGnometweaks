// Where the widgets are in the menu
import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

const NAMES = {
    player: 'Music player', notifications: 'Notifications', weather: 'Photo and weather', agenda: 'Events and to-dos',
    departures: 'Departures', canteen: 'Canteens', home: 'Home Assistant',
};
const COLUMNS = [
    ['Left', 'Beside the notifications. Without notifications, these move to the top of the right column'],
    ['Middle', 'Below the calendar'],
    ['Right', ''],
];

export function layoutPage(settings) {
    const page = new Adw.PreferencesPage({title: 'Layout', icon_name: 'view-dual-symbolic'});
    const groups = COLUMNS.map(([title, description]) => new Adw.PreferencesGroup({title, description}));
    const fill = new Adw.PreferencesGroup();
    const even = new Adw.SwitchRow({
        title: 'Fill the columns evenly',
        subtitle: 'Widgets of the fullest column move into the emptiest one when that makes the menu lower. Those below are their usual places. Events and to-dos stay.',
    });
    settings.bind('balance-columns', even, 'active', Gio.SettingsBindFlags.DEFAULT);
    fill.add(even);
    page.add(fill);
    groups.forEach(g => page.add(g));
    let rows = [];

    const read = () => settings.get_value('layout').deepUnpack();
    const move = (name, column, index) => {
        if (name === 'notifications' && column !== 0)
            return;
        const layout = read();
        const from = layout.findIndex(names => names.includes(name));
        const old = layout[from].indexOf(name);
        layout[from].splice(old, 1);
        // The place was counted with the row still there
        layout[column].splice(from === column && old < index ? index - 1 : index, 0, name);
        settings.set_value('layout', new GLib.Variant('aas', layout));
    };

    const dropOn = (row, column, index) => {
        const target = Gtk.DropTarget.new(GObject.TYPE_STRING, Gdk.DragAction.MOVE);
        target.connect('drop', (_t, name) => {
            if (!(name in NAMES))
                return false;
            // The rows are made again, which must not happen during the drop
            GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                move(name, column, index);
                return GLib.SOURCE_REMOVE;
            });
            return true;
        });
        row.add_controller(target);
    };

    const show = () => {
        rows.forEach(([group, row]) => group.remove(row));
        rows = [];
        const layout = read();
        layout.forEach((names, column) => {
            const add = row => {
                groups[column].add(row);
                rows.push([groups[column], row]);
            };
            names.forEach((name, index) => {
                const row = new Adw.ActionRow({title: NAMES[name] ?? name});
                row.add_prefix(new Gtk.Image({icon_name: 'list-drag-handle-symbolic', css_classes: ['dim-label']}));
                const button = (icon, tooltip, to) => {
                    const b = new Gtk.Button({
                        icon_name: icon, tooltip_text: tooltip, valign: Gtk.Align.CENTER, css_classes: ['flat'], sensitive: to !== null,
                    });
                    b.connect('clicked', () => move(name, ...to));
                    row.add_suffix(b);
                };
                const fixed = name === 'notifications';
                // At the end of a column on to the next one
                button('go-up-symbolic', 'Up', index > 0 ? [column, index - 1]
                    : column > 0 && !fixed ? [column - 1, layout[column - 1].length] : null);
                button('go-down-symbolic', 'Down', index < names.length - 1 ? [column, index + 2]
                    : column < 2 && !fixed ? [column + 1, 0] : null);
                const drag = new Gtk.DragSource({actions: Gdk.DragAction.MOVE});
                drag.connect('prepare', () => {
                    const value = new GObject.Value();
                    value.init(GObject.TYPE_STRING);
                    value.set_string(name);
                    return Gdk.ContentProvider.new_for_value(value);
                });
                drag.connect('drag-begin', source => source.set_icon(new Gtk.WidgetPaintable({widget: row}), 0, 0));
                row.add_controller(drag);
                dropOn(row, column, index);
                add(row);
            });
            const end = new Adw.ActionRow({title: names.length ? 'Drop here for the end' : 'Empty, drop a widget here', css_classes: ['dim-label']});
            dropOn(end, column, names.length);
            add(end);
        });
    };
    show();
    settings.connect('changed::layout', show);

    const reset = new Adw.PreferencesGroup();
    const button = new Adw.ButtonRow({title: 'Reset the layout'});
    button.connect('activated', () => settings.reset('layout'));
    reset.add(button);
    page.add(reset);
    return page;
}
