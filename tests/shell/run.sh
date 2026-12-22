#!/usr/bin/env bash
# Installs the packed extension in an invisible, separate GNOME desktop and operates it with real clicks.
# It uses its own settings and runtime folder. Screenshots: build/shell-test/*.png
set -euo pipefail
cd "$(dirname "$0")"; T="$(realpath -m ../../build/shell-test)"; ZIP="$(realpath ../../build/*.zip)"; HERE="$PWD"
rm -rf "$T"; mkdir -p -m 700 "$T"/{rt,bin,conf/desktop2,data/gnome-shell/extensions/desktops@local}
python3 -m zipfile -e "$ZIP" "$T/data/gnome-shell/extensions/desktops@local"
echo '{"seats": [{"n": 2, "monitors": [], "devices": [], "sound": ""}]}' >"$T/conf/desktop2/seats.json"; echo /p:x >"$T/conf/desktop2/rdp.args"
# No systemd in there: start the window directly.
printf '#!/bin/bash\nwhile [[ "$1" == --* ]]; do shift; done\nexec env WAYLAND_DISPLAY=desktops-test GDK_BACKEND=wayland GTK_A11Y=none "$@"\n' >"$T/bin/systemd-run"; chmod +x "$T/bin/systemd-run"
export XDG_RUNTIME_DIR="$T/rt" XDG_DATA_HOME="$T/data" XDG_CONFIG_HOME="$T/conf" GIO_USE_VFS=local PATH="$T/bin:$PATH" T HERE
timeout 70 dbus-run-session -- bash -c '
gsettings set org.gnome.shell enabled-extensions "[\"desktops@local\"]"; gsettings set org.gnome.shell welcome-dialog-last-shown-version 99
gnome-shell --headless --unsafe-mode --wayland-display desktops-test --virtual-monitor 1600x900 >"$T/shell.log" 2>&1 & M=$!
for _ in {1..80}; do grep -q "Using Wayland display" "$T/shell.log" && break; sleep .1; done; sleep 3
timeout 50 python3 "$HERE/drive.py" "$T"; R=$?; pkill -f "$T/data/.*/window.py"; kill $M; sleep .5; kill -9 $M 2>/dev/null; exit $R' 2>"$T/other.log" | grep -vE '^(discover_other|SSH_AUTH|GNOME_KEYRING)' || { grep -E "extension.js|Bail|JS ERROR" "$T/shell.log"; exit 1; }
