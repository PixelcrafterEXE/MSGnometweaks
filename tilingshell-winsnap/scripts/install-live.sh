#!/bin/sh
# Install the build of "npm run build" so that it can replace the running version
# without a logout. Usage: install-live.sh [extension folder]
set -e
cd "$(dirname "$0")/.."
target="${1:-$HOME/.local/share/gnome-shell/extensions/tilingshell-winsnap@local}"
version="v$(date +%Y%m%d%H%M%S)"
new="$target/live/$version"

mkdir -p "$new"
for item in dist/*; do
    case "$(basename "$item")" in
        schemas|icons|addons|locale|resources.gresource|stylesheet.css|prefs.*|metadata.json) ;;
        *) cp -r "$item" "$new/" ;;
    esac
done
# the shell keeps the classes of the previous version: use other names
find "$new" -name '*.js' -exec sed -i \
    -e "s/GTypeName: \"\([A-Za-z_]*\)\"/GTypeName: \"\1_$version\"/" \
    -e "s/\`TilingShell\\\${/\`TilingShell_${version}_\${/" {} +

# a running shell may have these files mapped: replace, never overwrite them
for item in dist/*; do
    [ "$(basename "$item")" = extension.js ] && continue
    cp -r --remove-destination "$item" "$target/"
done
cp --remove-destination resources/live/extension.js "$target/extension.js"
printf '%s\n' "$version" > "$target/live/current.new"
mv "$target/live/current.new" "$target/live/current"

# keep this version and the previous one
ls -d "$target"/live/v* | sort | head -n -2 | while read -r old; do
    rm -r "$old"
done
echo "$version"
