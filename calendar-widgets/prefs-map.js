import Adw from 'gi://Adw';
import Gio from 'gi://Gio';

// What is shown on the rain map
export function mapGroup(settings) {
    const group = new Adw.PreferencesGroup({
        title: 'Rain map', description: 'The sources get the area of the map. Rain and planes are also loaded in the background, buses and S-Bahn while the map is open',
    });
    for (const [key, title, subtitle] of [
        ['map-planes', 'Planes', 'From adsb.lol'],
        ['map-transit', 'Buses and S-Bahn', 'From Transitous. Buses are shown when you zoom in'],
    ]) {
        const row = new Adw.SwitchRow({title, subtitle});
        settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(row);
    }
    return group;
}
