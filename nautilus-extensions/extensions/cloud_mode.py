"""Context menu: switch an item between mirror (synced copy) and mount (cloud only).

The work is done by the program `cloud-mode`, see bin/cloud-mode.
"""
import importlib.machinery
import importlib.util
import os
import subprocess

import gi

gi.require_version("Gtk", "4.0")
from gi.repository import GObject, Nautilus  # noqa: E402

PROGRAM = os.environ.get("CLOUD_MODE", os.path.expanduser("~/.local/bin/cloud-mode"))


def _load():
    loader = importlib.machinery.SourceFileLoader("cloud_mode_program", PROGRAM)
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(module)
    return module


try:
    cloud = _load()
except Exception as error:  # Files must start in any case
    print("cloud_mode:", error)
    cloud = None


class CloudMode(GObject.GObject, Nautilus.MenuProvider):
    def _run(self, _item, mode, paths):
        subprocess.Popen([PROGRAM, mode, *paths], start_new_session=True)

    def get_file_items(self, *args):
        paths = [f.get_location().get_path() for f in args[-1]]
        if cloud is None or not paths or any(p is None for p in paths):
            return []
        try:
            modes = {cloud.get_mode(p) for p in paths}
        except Exception as error:
            print("cloud_mode:", error)
            return []
        if modes == {"mirror"}:
            label, mode = "Switch to Mount (cloud only)", "mount"
        elif modes == {"mount"}:
            label, mode = "Switch to Mirror (keep a copy here)", "mirror"
        else:
            return []
        item = Nautilus.MenuItem(name="CloudMode::" + mode, label=label)
        item.connect("activate", self._run, mode, paths)
        return [item]
