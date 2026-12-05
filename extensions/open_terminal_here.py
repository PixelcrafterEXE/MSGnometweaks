import shlex
import subprocess

from gi.repository import GObject, Nautilus

TERMINAL = "ptyxis"


def _path(f):
    # get_path() resolves GVfs locations (davs://, sftp://, smb://...) to their
    # FUSE mount under /run/user/<uid>/gvfs when available.
    return f.get_location().get_path()


class OpenTerminalHere(GObject.GObject, Nautilus.MenuProvider):
    def _open(self, _item, path):
        # Ptyxis ignores --working-directory for GVfs FUSE paths, so cd explicitly.
        script = 'cd "$1" && exec "${SHELL:-sh}"'
        cmd = f"sh -c {shlex.quote(script)} sh {shlex.quote(path)}"
        subprocess.Popen([TERMINAL, "--new-window", "-x", cmd], start_new_session=True)

    def _item(self, name, path):
        item = Nautilus.MenuItem(name=f"OpenTerminalHere::{name}", label="Open Terminal Here")
        item.connect("activate", self._open, path)
        return [item]

    def get_file_items(self, *args):
        files = args[-1]
        if len(files) != 1 or not files[0].is_directory():
            return []
        p = _path(files[0])
        return self._item("file", p) if p else []

    def get_background_items(self, *args):
        folder = args[-1]
        p = _path(folder)
        return self._item("bg", p) if p else []
