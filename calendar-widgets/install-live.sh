#!/bin/sh
# Install this version so that it can replace the running one without a logout.
# Usage: install-live.sh [extension folder]
set -e
cd "$(dirname "$0")"
target="${1:-${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/calendar-widgets@local}"
version="v$(date +%Y%m%d%H%M%S%N)"

mkdir -p "$target/live/$version" "$target/schemas"
cp -r src/*.js src/icons "$target/live/$version/"
cp --remove-destination src/homelink.js src/network.js extension.js prefs*.js metadata.json stylesheet.css "$target/"
cp --remove-destination schemas/*.xml "$target/schemas/"
glib-compile-schemas --strict "$target/schemas"
printf '%s\n' "$version" >"$target/live/current.new"
mv "$target/live/current.new" "$target/live/current"

# keep this version and the previous one
ls -d "$target"/live/v* | sort | head -n -2 | while read -r old; do
    rm -r "$old"
done
echo "$version"
