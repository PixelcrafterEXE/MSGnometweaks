// Loads the extension into the running shell, as the extension store does. Shells only look for new
// extensions at the login. Paste the line into the console of the shell: Alt+F2, then lg
(async (m, u) => { await m.loadExtension(m.createExtensionObject(u, Gio.File.new_for_path(`${GLib.get_user_data_dir()}/gnome-shell/extensions/${u}`), 2)); return m.enableExtension(u); })(Main.extensionManager, 'calendar-widgets@local')
