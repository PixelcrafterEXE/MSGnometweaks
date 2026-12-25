"""Folder color swatches at the top of GNOME Files' right-click menu.

The extension API only allows text items, so this hooks into the context
GtkPopoverMenu directly: when the menu for selected folders opens, a section
with a `custom` placeholder is inserted at the top of its menu model and a row
of round color buttons is attached via Gtk.PopoverMenu.add_child().
Relies on Files internals; if they change, the swatches simply don't appear.

Colors are applied via gvfs metadata::custom-icon pointing to recolored
Adwaita folders in ~/.local/share/folder-colors/.
"""
import os
import re
import time

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Gdk", "4.0")
from gi.repository import Gdk, Gio, GLib, GObject, Gtk, Nautilus  # noqa: E402

ICON_DIR = os.path.expanduser("~/.local/share/folder-colors")
ATTR = "metadata::custom-icon"
COLORS = ["red", "orange", "yellow", "green", "teal", "purple", "pink", "brown", "grey", "white"]
DEFAULT_SWATCH = "#62a0ea"  # Adwaita blue folder
CUSTOM_ID = "folder-colors-swatches"
SELECTION_MARKER = "view.open-with-default-application"

DEBUG = True
LOG = os.path.expanduser("~/.cache/nautilus-folder-colors.log")


def _log(msg):
    if DEBUG:
        with open(LOG, "a") as fh:
            fh.write(f"{time.strftime('%H:%M:%S')} {msg}\n")


def _swatch_color(color):
    try:
        svg = open(os.path.join(ICON_DIR, f"folder-{color}.svg")).read()
        m = re.search(r'stop-color="(#[0-9a-fA-F]{6})"', svg)
        return m.group(1) if m else "#888888"
    except OSError:
        return "#888888"


def _install_css():
    css = """
    .fc-row { padding: 6px 10px 4px 10px; }
    button.fc-swatch {
        min-width: 22px; min-height: 22px; padding: 0; margin: 0 2px;
        border-radius: 9999px; border: 1px solid alpha(black, 0.15);
        box-shadow: none;
    }
    button.fc-swatch:hover { outline: 2px solid alpha(currentColor, 0.35); outline-offset: 1px; }
    button.fc-default { border: 2px dashed alpha(currentColor, 0.45); }
    """
    for c in COLORS:
        css += f"button.fc-{c} {{ background: {_swatch_color(c)}; }}\n"
    css += f"button.fc-default {{ background: {DEFAULT_SWATCH}; }}\n"
    provider = Gtk.CssProvider()
    provider.load_from_string(css)
    Gtk.StyleContext.add_provider_for_display(
        Gdk.Display.get_default(), provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)


def _reload(window):
    focus = window.get_focus() if window else None
    if focus is not None:
        focus.activate_action("slot.reload", None)
    return False


def _poke(path):
    """Make Files re-read just this item: re-applying the current mode is a
    no-op but emits an inotify attribute-change event. Returns False when that
    isn't possible (e.g. some network mounts), so the caller can reload."""
    try:
        if not path or _is_fuse(path):
            return False
        os.chmod(path, os.stat(path).st_mode & 0o7777)
        return True
    except OSError:
        return False


def _is_fuse(path):
    try:
        best, fstype = "", ""
        with open("/proc/self/mounts") as fh:
            for line in fh:
                parts = line.split()
                mnt = parts[1].encode().decode("unicode_escape")
                if (path == mnt or path.startswith(mnt.rstrip("/") + "/")) and len(mnt) > len(best):
                    best, fstype = mnt, parts[2]
        return fstype.startswith("fuse")
    except OSError:
        return False


def _has_action(model, action, depth=0):
    if model is None or depth > 4:
        return False
    for i in range(model.get_n_items()):
        v = model.get_item_attribute_value(i, "action", GLib.VariantType.new("s"))
        if v is not None and v.get_string() == action:
            return True
        for link in ("section", "submenu"):
            if _has_action(model.get_item_link(i, link), action, depth + 1):
                return True
    return False


def _has_custom(model):
    for i in range(model.get_n_items()):
        sec = model.get_item_link(i, "section")
        if sec is None:
            continue
        for j in range(sec.get_n_items()):
            v = sec.get_item_attribute_value(j, "custom", GLib.VariantType.new("s"))
            if v is not None and v.get_string() == CUSTOM_ID:
                return True
    return False


def _walk(widget):
    child = widget.get_first_child()
    while child is not None:
        yield child
        yield from _walk(child)
        child = child.get_next_sibling()


class FolderColors(GObject.GObject, Nautilus.MenuProvider):
    def __init__(self):
        super().__init__()
        self._files = []
        self._css = False
        GLib.timeout_add(500, self._hook_windows)

    # -- applying ---------------------------------------------------------
    def _apply(self, files, color, window):
        need_reload = False
        for f in files:
            loc = f.get_location()
            try:
                if color is None:
                    loc.set_attribute(ATTR, Gio.FileAttributeType.INVALID, None,
                                      Gio.FileQueryInfoFlags.NONE, None)
                else:
                    uri = GLib.filename_to_uri(os.path.join(ICON_DIR, f"folder-{color}.svg"), None)
                    loc.set_attribute_string(ATTR, uri, Gio.FileQueryInfoFlags.NONE, None)
            except GLib.Error as e:
                _log(f"set color failed: {e.message}")
            f.invalidate_extension_info()
            poked = _poke(loc.get_path())
            _log(f"color {color} -> {loc.get_path()} poked={poked}")
            if not poked:
                need_reload = True
        if need_reload:
            _log("falling back to full reload")
            GLib.timeout_add(150, _reload, window)

    # -- swatch row ---------------------------------------------------------
    def _make_row(self, popover):
        row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=2, halign=Gtk.Align.CENTER)
        row.add_css_class("fc-row")
        for color in COLORS + [None]:
            b = Gtk.Button()
            b.add_css_class("fc-swatch")
            b.add_css_class(f"fc-{color or 'default'}")
            b.set_tooltip_text(color.capitalize() if color else "Default")
            b.set_focus_on_click(False)
            b.connect("clicked", self._on_swatch, popover, color)
            row.append(b)
        return row

    def _on_swatch(self, button, popover, color):
        files = list(self._files)
        window = button.get_root()
        popover.popdown()
        if files:
            self._apply(files, color, window)

    def _inject(self, popover):
        try:
            model = popover.get_menu_model()
            is_sel = _has_action(model, SELECTION_MARKER)
            _log(f"menu opened: model={type(model).__name__} selection={is_sel} files={len(self._files)}")
            if not isinstance(model, Gio.Menu) or not is_sel or not self._files:
                return
            # The model outlives the popover (Files makes a new popover per
            # right-click), so the placeholder may already be there.
            if not _has_custom(model):
                section = Gio.Menu()
                item = Gio.MenuItem.new(None, None)
                item.set_attribute_value("custom", GLib.Variant.new_string(CUSTOM_ID))
                section.append_item(item)
                model.insert_section(0, None, section)
            ok = popover.add_child(self._make_row(popover), CUSTOM_ID)
            _log(f"swatches added: {ok}")
        except Exception as e:  # never break the menu
            _log(f"error: {e!r}")

    def _on_focus(self, win, _pspec):
        # Files creates a new popover for every right-click; focus moving into
        # it is the first moment we can see it.
        w = win.get_focus()
        while w is not None and not isinstance(w, Gtk.PopoverMenu):
            w = w.get_parent()
        if w is None or getattr(w, "_fc_done", False):
            return
        parent = w.get_parent()
        if parent is None or type(parent).__name__ != "NautilusFilesView":
            return
        w._fc_done = True
        self._inject(w)

    def _hook_windows(self):
        app = Gtk.Application.get_default()
        if app is None:
            return True  # try again later
        if not self._css:
            _install_css()
            self._css = True
        for win in app.get_windows():
            if not getattr(win, "_fc_hooked", False):
                win._fc_hooked = True
                win.connect("notify::focus-widget", self._on_focus)
                _log(f"hooked window {type(win).__name__}")
        return False

    # -- Nautilus API ---------------------------------------------------------
    def get_file_items(self, *args):
        files = args[-1]
        if files and all(f.is_directory() and f.get_location().get_path() for f in files):
            self._files = list(files)
        else:
            self._files = []
        self._hook_windows()
        return []

    def get_background_items(self, *args):
        self._hook_windows()
        return []
