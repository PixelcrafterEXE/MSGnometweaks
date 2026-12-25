"""Hide entries that are built into the right-click menu of GNOME Files.

There is no setting for them, so they are taken out of the model of the menu when it
opens. Relies on Files internals; if they change, the entries simply stay.
"""
import gi

gi.require_version("Gtk", "4.0")
from gi.repository import Gio, GLib, GObject, Gtk, Nautilus  # noqa: E402

HIDDEN = {
    "view.send-email",
    "view.create-link-in-place",  # it is in the submenu of create_links.py
}


def _remove(model, depth=0):
    if not isinstance(model, Gio.Menu) or depth > 4:
        return
    for i in reversed(range(model.get_n_items())):
        action = model.get_item_attribute_value(i, "action", GLib.VariantType.new("s"))
        if action is not None and action.get_string() in HIDDEN:
            model.remove(i)
            continue
        for link in ("section", "submenu"):
            _remove(model.get_item_link(i, link), depth + 1)


def _on_focus(window, _pspec):
    # Files makes a new popover for every right-click, and it gets the focus
    widget = window.get_focus()
    while widget is not None and not isinstance(widget, Gtk.PopoverMenu):
        widget = widget.get_parent()
    if widget is None or type(widget.get_parent()).__name__ != "NautilusFilesView":
        return
    try:
        _remove(widget.get_menu_model())
    except Exception as error:  # never break the menu
        print("tidy_menu:", error)


class TidyMenu(GObject.GObject, Nautilus.MenuProvider):
    def _hook_windows(self):
        app = Gtk.Application.get_default()
        for window in app.get_windows() if app else []:
            if not getattr(window, "_tidy_menu_hooked", False):
                window._tidy_menu_hooked = True
                window.connect("notify::focus-widget", _on_focus)

    # called right before a menu opens
    def get_file_items(self, *_args):
        self._hook_windows()
        return []

    def get_background_items(self, *_args):
        self._hook_windows()
        return []
