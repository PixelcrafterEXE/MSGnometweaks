"""Context-menu "Hide" / "Unhide" for files and folders.

Uses the per-folder `.hidden` file (one name per line), which GNOME Files
honours like a dot-prefix, so nothing gets renamed and paths stay valid.
"""
import os
import shutil
import subprocess
import time

import gi

gi.require_version("Gtk", "4.0")
from gi.repository import Gio, GLib, GObject, Gtk, Nautilus  # noqa: E402

HIDDEN = ".hidden"


def _notify(msg):
    if shutil.which("notify-send"):
        subprocess.Popen(["notify-send", "-a", "Files", "-i", "dialog-error", "Hide failed", msg])


def _read(directory):
    try:
        with open(os.path.join(directory, HIDDEN), encoding="utf-8") as fh:
            return [line.rstrip("\n") for line in fh]
    except FileNotFoundError:
        return []


def _write(directory, lines):
    path = os.path.join(directory, HIDDEN)
    lines = [l for l in lines if l.strip()]
    if not lines:
        if os.path.exists(path):
            os.remove(path)
        return
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")
    os.replace(tmp, path)


def _group(paths):
    by_dir = {}
    for p in paths:
        p = p.rstrip("/")
        by_dir.setdefault(os.path.dirname(p), []).append(os.path.basename(p))
    return by_dir


def _reload_when(paths, want_hidden, window):
    """GLib caches .hidden for a few seconds; wait until it agrees, then reload."""
    files = [Gio.File.new_for_path(p) for p in paths]
    deadline = time.monotonic() + 15

    def is_hidden(f):
        try:
            return f.query_info("standard::is-hidden", Gio.FileQueryInfoFlags.NONE, None).get_is_hidden()
        except GLib.Error:
            return want_hidden  # gone or unreadable: don't wait for it

    def tick():
        if all(is_hidden(f) == want_hidden for f in files) or time.monotonic() > deadline:
            focus = window.get_focus() if window else None
            if focus is not None:
                focus.activate_action("slot.reload", None)
            return False
        return True

    GLib.timeout_add(400, tick)


class HideFiles(GObject.GObject, Nautilus.MenuProvider):
    def _apply(self, _item, paths, hide):
        window = None
        app = Gtk.Application.get_default()
        if app is not None:
            window = app.get_active_window()
        errors = []
        for directory, names in _group(paths).items():
            try:
                lines = _read(directory)
                if hide:
                    lines += [n for n in names if n not in lines]
                else:
                    lines = [l for l in lines if l not in names]
                _write(directory, lines)
            except OSError as e:
                errors.append(f"{directory}: {e.strerror or e}")
        if errors:
            _notify("\n".join(errors))
        _reload_when(paths, hide, window)

    def get_file_items(self, *args):
        files = args[-1]
        paths = [f.get_location().get_path() for f in files]
        if not paths or any(p is None for p in paths):
            return []
        names = [os.path.basename(p.rstrip("/")) for p in paths]
        if any(n.startswith(".") for n in names):
            return []  # dotfiles are hidden by their name
        listed = {d: set(_read(d)) for d in _group(paths)}
        in_list = [os.path.basename(p.rstrip("/")) in listed[os.path.dirname(p.rstrip("/"))] for p in paths]

        if all(in_list):
            item = Nautilus.MenuItem(name="HideFiles::unhide", label="Unhide")
            item.connect("activate", self._apply, paths, False)
            return [item]
        if not any(in_list):
            item = Nautilus.MenuItem(name="HideFiles::hide", label="Hide")
            item.connect("activate", self._apply, paths, True)
            return [item]
        return []
