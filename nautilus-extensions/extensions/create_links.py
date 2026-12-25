"""Context-menu entries for creating symbolic and hard links.

On selected items:   Links > Create Link / Create Symlink / Create Hard Link
                     (next to the original; the first one is the one of Files)
On folder background: Paste as Symlink / Paste as Hard Link  (from Ctrl+C clipboard)
"""
import os
import shutil
import subprocess
from urllib.parse import unquote, urlparse

import gi

gi.require_version("Gdk", "4.0")
gi.require_version("Gtk", "4.0")
from gi.repository import Gdk, Gio, GLib, GObject, Gtk, Nautilus  # noqa: E402


def _path(f):
    loc = f.get_location() if hasattr(f, "get_location") else f
    return loc.get_path()


def _notify(msg):
    if shutil.which("notify-send"):
        subprocess.Popen(["notify-send", "-a", "Files", "-i", "dialog-error", "Link failed", msg])


def _free_name(directory, base, suffix):
    """Return a non-existing path: 'base' or 'base (link)', 'base (link 2)', ..."""
    stem, ext = os.path.splitext(base)
    if os.path.isdir(os.path.join(directory, base)) or stem.startswith("."):
        stem, ext = base, ""
    candidates = [base] if suffix is None else []
    tag = suffix or "link"
    candidates += [f"{stem} ({tag}){ext}"] + [f"{stem} ({tag} {i}){ext}" for i in range(2, 1000)]
    for name in candidates:
        p = os.path.join(directory, name)
        if not os.path.lexists(p):
            return p
    raise FileExistsError(base)


def _make(kind, src, dest_dir, same_dir):
    base = os.path.basename(src.rstrip("/"))
    dest = _free_name(dest_dir, base, "link" if same_dir else None)
    if kind == "sym":
        os.symlink(src, dest)
    else:
        if os.path.isdir(src):
            raise IsADirectoryError(f"Hard links to folders are not possible: {base}")
        os.link(src, dest)


def _run(kind, sources, dest_dir=None):
    errors = []
    for src in sources:
        try:
            d = dest_dir or os.path.dirname(src.rstrip("/"))
            _make(kind, src, d, dest_dir is None)
        except OSError as e:
            if e.errno == 18:  # EXDEV
                errors.append(f"{os.path.basename(src)}: hard links only work on the same filesystem")
            else:
                errors.append(f"{os.path.basename(src)}: {e.strerror or e}")
    if errors:
        _notify("\n".join(errors))


def _uris_to_paths(text):
    paths = []
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("file://"):
            paths.append(unquote(urlparse(line).path))
    return paths


class CreateLinks(GObject.GObject, Nautilus.MenuProvider):
    # ---- selected files -------------------------------------------------
    def _on_create(self, _item, kind, paths):
        _run(kind, paths)

    def _on_create_builtin(self, _item):
        app = Gtk.Application.get_default()
        window = app.get_active_window() if app else None
        focus = window.get_focus() if window else None
        if focus is None or not focus.activate_action("view.create-link-in-place", None):
            _notify("A link can't be created here.")

    def get_file_items(self, *args):
        files = args[-1]
        paths = [_path(f) for f in files]
        if not paths or any(p is None for p in paths):
            return []
        sym = Nautilus.MenuItem(name="CreateLinks::sym", label="Create Symlink")
        sym.connect("activate", self._on_create, "sym", paths)
        # its entry is taken out of the menu by tidy_menu.py
        link = Nautilus.MenuItem(name="CreateLinks::link", label="Create Link")
        link.connect("activate", self._on_create_builtin)
        # Files ignores the action while its own entry is turned off in the preferences
        is_on = Gio.Settings.new("org.gnome.nautilus.preferences").get_boolean("show-create-link")
        items = [link, sym] if is_on else [sym]
        if not any(f.is_directory() for f in files):
            hard = Nautilus.MenuItem(name="CreateLinks::hard", label="Create Hard Link")
            hard.connect("activate", self._on_create, "hard", paths)
            items.append(hard)
        menu = Nautilus.Menu()
        for item in items:
            menu.append_item(item)
        top = Nautilus.MenuItem(name="CreateLinks::menu", label="Links")
        top.set_submenu(menu)
        return [top]

    # ---- paste from clipboard --------------------------------------------
    def _on_paste(self, _item, kind, dest_dir):
        clipboard = Gdk.Display.get_default().get_clipboard()

        def got_text(cb, res):
            try:
                text = cb.read_text_finish(res) or ""
            except GLib.Error:
                text = ""
            paths = _uris_to_paths(text)
            if paths:
                _run(kind, paths, dest_dir)
            else:
                _notify("Clipboard contains no files. Copy files with Ctrl+C first.")

        def got_files(cb, res):
            try:
                value = cb.read_value_finish(res)
                paths = [f.get_path() for f in value.get_files() if f.get_path()]
            except (GLib.Error, AttributeError, TypeError):
                paths = []
            if paths:
                _run(kind, paths, dest_dir)
            else:
                cb.read_text_async(None, got_text)

        clipboard.read_value_async(Gdk.FileList.__gtype__, GLib.PRIORITY_DEFAULT, None, got_files)

    def get_background_items(self, *args):
        folder = args[-1]
        d = _path(folder)
        if not d:
            return []
        sym = Nautilus.MenuItem(name="CreateLinks::paste_sym", label="Paste as Symlink")
        sym.connect("activate", self._on_paste, "sym", d)
        hard = Nautilus.MenuItem(name="CreateLinks::paste_hard", label="Paste as Hard Link")
        hard.connect("activate", self._on_paste, "hard", d)
        return [sym, hard]
