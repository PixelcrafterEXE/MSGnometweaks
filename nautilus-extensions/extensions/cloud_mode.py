"""Context menu: switch an item between mirror (synced copy) and mount (cloud only).

The entry is in the "Nextcloud" submenu, which belongs to the add-on of the desktop
client. That one has no menu for what is only mounted: then it is made here.

The work is done by the program `cloud-mode`, see bin/cloud-mode.
"""
import importlib.machinery
import importlib.util
import os
import subprocess
import sys

import gi

gi.require_version("Gtk", "4.0")
from gi.repository import GLib, GObject, Nautilus  # noqa: E402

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


def _run(_item, mode, paths):
    subprocess.Popen([PROGRAM, mode, *paths], start_new_session=True)


def _link_missing():
    """What is not synced gets its link, if it has none"""
    subprocess.Popen([PROGRAM, "link"], start_new_session=True, stdout=subprocess.DEVNULL)
    return False


def _get_entry(files):
    paths = [f.get_location().get_path() for f in files]
    if cloud is None or not paths or any(p is None for p in paths):
        return None
    try:
        modes = {cloud.get_mode(p) for p in paths}
    except Exception as error:
        print("cloud_mode:", error)
        return None
    if modes == {"mirror"}:
        label, mode = "Switch to Mount (cloud only)", "mount"
    elif modes == {"mount"}:
        label, mode = "Switch to Mirror (keep a copy here)", "mirror"
    else:
        return None
    item = Nautilus.MenuItem(name="CloudMode::" + mode, label=label)
    item.connect("activate", _run, mode, paths)
    return item


def _make_submenu(entry):
    top = Nautilus.MenuItem(name="CloudMode::menu", label="Nextcloud")
    menu = Nautilus.Menu()
    menu.append_item(entry)
    top.set_submenu(menu)
    return [top]


def _join_nextcloud():
    """Add the entry to the menu of the client's add-on (syncstate-Nextcloud.py)"""
    for name, module in list(sys.modules.items()):
        provider = getattr(module, "MenuExtension_Nextcloud", None) if name.startswith("syncstate") else None
        if provider is None:
            continue
        original = provider.get_file_items

        def get_file_items(self, *args):
            entry = _get_entry(args[-1])
            # it changes the list
            items = original(self, *args[:-1], list(args[-1]))
            if entry is None:
                return items
            menu = items[0].get_property("menu") if items else None
            if menu is None:
                return [*items, *_make_submenu(entry)]
            menu.append_item(entry)
            return items

        provider.get_file_items = get_file_items
        CloudMode.is_joined = True
    return False


class CloudMode(GObject.GObject, Nautilus.MenuProvider):
    is_joined = False

    def __init__(self):
        super().__init__()
        # once all add-ons are loaded
        GLib.idle_add(_join_nextcloud)
        if cloud is not None:
            GLib.idle_add(_link_missing)

    def get_file_items(self, *args):
        entry = None if self.is_joined else _get_entry(args[-1])
        return _make_submenu(entry) if entry else []
