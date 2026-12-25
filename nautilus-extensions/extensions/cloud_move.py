"""Moving from the mount into a synced folder happens on the server.

Otherwise Files downloads everything and the Nextcloud client uploads it again. Works
for cut and paste, dragging and Move to…, see src/cloud-move.c and bin/cloud-mode.
"""
import ctypes
import os

PROGRAM = os.environ.get("CLOUD_MODE", os.path.expanduser("~/.local/bin/cloud-mode"))
LIBRARY = os.environ.get("CLOUD_MOVE", os.path.expanduser("~/.local/lib/cloud-move.so"))

if os.path.exists(LIBRARY) and os.access(PROGRAM, os.X_OK):
    try:
        # it must stay loaded: Files uses it from now on
        library = ctypes.CDLL(LIBRARY)
        if not library.cloud_move_install(os.fsencode(PROGRAM)):
            print("cloud_move: not possible with this version of GLib")
    except (OSError, AttributeError) as error:  # Files must start in any case
        print("cloud_move:", error)
