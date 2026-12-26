#!/bin/bash
# Mounts a zip with a home folder of its own, changes it, and waits until it is unmounted (about 35 seconds).
set -eu
cd "$(dirname "$0")/.."
export HOME=$(mktemp -d) ZIP_NO_OPEN=1
cleanup() { for m in "$HOME"/.ZipMounts/*/; do mountpoint -q "$m" && fusermount3 -u "$m"; done; rm -rf "$HOME"; }
trap cleanup EXIT
mkdir -p "$HOME/.local/bin"
install -m 755 bin/zip-mount bin/zip-mount-watch "$HOME/.local/bin/"
zip="$HOME/some files.zip"
python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1], "w").writestr("a/hello.txt", "hello")' "$zip"
"$HOME/.local/bin/zip-mount" "$zip"
mount=$(echo "$HOME"/.ZipMounts/*)
[ "$(cat "$mount/a/hello.txt")" = hello ]
echo new > "$mount/new.txt"
echo "ok: mounted and writable"
"$HOME/.local/bin/zip-mount" "$zip" # a second click uses the same mount
[ "$(ls "$HOME/.ZipMounts" | wc -l)" = 1 ]
echo "ok: mounted once"
for _ in $(seq 60); do [ -e "$mount" ] || break; sleep 1; done
[ ! -e "$mount" ]
echo "ok: unmounted when unused"
for _ in $(seq 10); do
    python3 -c 'import sys, zipfile; assert zipfile.ZipFile(sys.argv[1]).read("new.txt") == b"new\n"' "$zip" 2>/dev/null && { echo "ok: change is in the zip"; exit 0; }
    sleep 1
done
echo "FAILED: the change is not in the zip"; exit 1
