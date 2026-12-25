#!/bin/sh
# Install the extensions for the current user. Requires nautilus-python.
# Restart Files afterwards (nautilus -q) to load them.
set -e
cd "$(dirname "$0")"
mkdir -p ~/.local/share/nautilus-python/extensions ~/.local/share/folder-colors
cp extensions/*.py ~/.local/share/nautilus-python/extensions/
mkdir -p ~/.local/bin
install -m 755 bin/cloud-mode ~/.local/bin/
cp folder-colors/*.svg ~/.local/share/folder-colors/
echo "Installed. Restart Files (nautilus -q) to load the extensions."
