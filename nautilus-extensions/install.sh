#!/bin/sh
# Install the extensions for the current user. Requires nautilus-python.
# Restart Files afterwards (nautilus -q) to load them.
set -e
cd "$(dirname "$0")"
mkdir -p ~/.local/share/nautilus-python/extensions ~/.local/share/folder-colors
cp extensions/*.py ~/.local/share/nautilus-python/extensions/
mkdir -p ~/.local/bin
install -m 755 bin/cloud-mode bin/cloud-mode-setup bin/zip-mount bin/zip-mount-watch ~/.local/bin/
# a click on a zip mounts it; only the first time, so that another choice in "Open With" stays
if command -v fuse-zip >/dev/null; then
    apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
    [ -e "$apps/zip-mount.desktop" ] && first=0 || first=1
    mkdir -p "$apps" "${XDG_CONFIG_HOME:-$HOME/.config}"
    sed "s|@HOME@|$HOME|" applications/zip-mount.desktop > "$apps/zip-mount.desktop"
    [ $first = 0 ] || xdg-mime default zip-mount.desktop application/zip
fi
# lets the server move files, see src/cloud-move.c; Files copies them without it
if command -v cc >/dev/null && pkg-config --exists gio-2.0 2>/dev/null; then
    mkdir -p ~/.local/lib
    # a new file: Files may have the old one loaded
    cc -shared -fPIC -O2 -o ~/.local/lib/cloud-move.so.new src/cloud-move.c $(pkg-config --cflags --libs gio-2.0)
    mv ~/.local/lib/cloud-move.so.new ~/.local/lib/cloud-move.so
else
    echo "Without a C compiler and glib2, files moved from a mounted cloud folder are still copied."
fi
cp folder-colors/*.svg ~/.local/share/folder-colors/
echo "Installed. Restart Files (nautilus -q) to load the extensions."
