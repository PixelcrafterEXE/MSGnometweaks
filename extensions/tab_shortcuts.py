"""Extra keyboard shortcuts for Files (nautilus)."""
import gi

gi.require_version("Gtk", "4.0")
from gi.repository import GLib, GObject, Gtk, Nautilus  # noqa: E402

ACCELS = {
    # Move the current tab into its own window
    "win.tab-move-new-window": ["<Super><Control>Down"],
}


def _apply():
    app = Gtk.Application.get_default()
    if app is None:
        return True  # not ready yet, try again
    for action, keys in ACCELS.items():
        app.set_accels_for_action(action, keys)
    return False


class TabShortcuts(GObject.GObject, Nautilus.MenuProvider):
    def __init__(self):
        super().__init__()
        GLib.timeout_add(200, _apply)
