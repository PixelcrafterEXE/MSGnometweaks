#!/bin/bash
# Tests bin/cloud-mode with the real Nextcloud client and a throwaway server in
# Docker. It has its own home, account and keyring: yours are not used.
# Usage: tests/cloud-mode.sh [switch|link|refusals|move], all by default.
# Requires docker, nextcloud, rclone, gnome-keyring, sqlite3; for move also gcc, mutter and Files.
REPO=$(cd "$(dirname "$0")/.." && pwd); CM=$REPO/bin/cloud-mode
IMAGE=${IMAGE:-nextcloud:35-apache}; NAME=cloud-mode-test-$$; PART=${1:-all}; PW=test-only-pw1
D=$(mktemp -d); FAILED=0
cleanup() { [ -f "$D/session" ] && kill "$(cat "$D/session")" 2>/dev/null; pkill -f "logfile $D/client.log"; fusermount3 -uz "$D/M" 2>/dev/null; docker rm -f "$NAME" >/dev/null 2>&1; sleep 1; rm -rf "$D"; }
trap cleanup EXIT
ok() { if [ "$1" = "$2" ]; then echo "PASS $3"; else echo "FAIL $3: [$1] wanted [$2]"; FAILED=1; fi; }
until_ok() { for _ in $(seq "${2:-60}"); do eval "$1" && return 0; sleep .5; done; return 1; }

mkdir -p "$D"/{h,r,c/rclone,d,bin,M,L}; chmod 700 "$D/r"
PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
docker run -d --rm --name "$NAME" -p "127.0.0.1:$PORT:80" -e SQLITE_DATABASE=nc -e NEXTCLOUD_ADMIN_USER=admin \
    -e NEXTCLOUD_ADMIN_PASSWORD=$PW -e NEXTCLOUD_TRUSTED_DOMAINS=127.0.0.1 "$IMAGE" >/dev/null || exit 1
URL=http://127.0.0.1:$PORT; DAV=$URL/remote.php/dav/files/admin
until_ok 'curl -s -m 2 $URL/status.php | grep -q "\"installed\":true"' 120 || { echo "no server"; exit 1; }
put() { printf '%s\n' "$2" | curl -s -u "admin:$PW" -T - "$DAV/P/$1"; }
folder() { curl -s -u "admin:$PW" -X MKCOL "$DAV/$1"; }
files() { curl -s -u "admin:$PW" -X PROPFIND -H "Depth: infinity" "$DAV/P/" | grep -oE '<d:href>[^<]*' | sed 's|.*files/admin/P/||' | grep -vE '^$|sync-exclude' | sort | tr '\n' ' '; }
folder P; folder P/proj; folder P/keep; folder P/big%20folder; folder P/big%20folder/sub; folder P/%C3%9Cb%20%5B1%5D
put proj/one.txt one; put proj/two.txt two; put keep/k.txt k; put big%20folder/a.txt a; put big%20folder/sub/b.txt b; put %C3%9Cb%20%5B1%5D/x.txt x; put single.txt s
APP=$(docker exec -u www-data -e NC_PASS=$PW "$NAME" php occ user:auth-tokens:add --password-from-env admin 2>/dev/null | tail -1)

export HOME=$D/h XDG_RUNTIME_DIR=$D/r XDG_CONFIG_HOME=$D/c XDG_DATA_HOME=$D/d XDG_CACHE_HOME=$D/h/.cache QT_QPA_PLATFORM=offscreen
unset WAYLAND_DISPLAY DISPLAY DBUS_SESSION_BUS_ADDRESS
printf '#!/bin/sh\n' >"$D/bin/notify-send"; chmod +x "$D/bin/notify-send"; export PATH=$D/bin:$PATH
export CLOUD_MODE_WAIT=30 CLOUD_MODE_SPARE=0
printf '[T%s]\ntype = webdav\nurl = %s/\nvendor = nextcloud\nuser = admin\npass = %s\n' $$ "$DAV" "$(rclone obscure $PW)" >"$D/c/rclone/rclone.conf"
cat >"$D/session.sh" <<E
echo \$\$ >$D/session
printf test | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1; sleep .5
nextcloud --background --userid admin --apppassword "$APP" --serverurl $URL --localdirpath $D/L --remotedirpath /P
nextcloud --background --logfile $D/client.log &
while [ ! -e $D/files ]; do sleep .3; done
mkdir -p $D/d/nautilus-python/extensions; cp $REPO/extensions/cloud_move.py $D/d/nautilus-python/extensions/
export GDK_BACKEND=wayland GSETTINGS_BACKEND=memory GTK_A11Y=none CLOUD_MODE=$CM CLOUD_MOVE=$D/cloud-move.so
mutter --headless --virtual-monitor 1000x700 --wayland-display cm-$$ -- nautilus --new-window $D/h >$D/files.out 2>&1 &
sleep 900
E
setsid dbus-run-session -- bash "$D/session.sh" >"$D/session.out" 2>&1 &
setsid rclone mount "T$$:" "$D/M" --vfs-cache-mode full --dir-cache-time 2s >/dev/null 2>&1 &
cd "$D/L" || exit 1
until_ok '[ -f proj/two.txt ] && [ -f single.txt ] && [ -f "big folder/sub/b.txt" ] && [ -f "Üb [1]/x.txt" ] && [ -f keep/k.txt ]' 120 || { echo "the client does not sync"; tail -3 "$D/session.out"; exit 1; }
sleep 2; ITEMS=(proj "Üb [1]" single.txt "big folder/sub"); mode() { "$CM" status "$1" | cut -d' ' -f1; }

if [ "$PART" = all ] || [ "$PART" = switch ]; then
echo "== to mount"; B=$(files)
ok "$(mode proj)" mirror "a synced folder is a mirror"
"$CM" mount "${ITEMS[@]}" || FAILED=1
for p in "${ITEMS[@]}"; do ok "$(readlink "$p")" "$D/M/P/$p" "$p: link into the mount"; ok "$(mode "$p")" mount "$p: is a mount"; done
ok "$(cat proj/one.txt)" one "readable through the mount"
ok "$(files)" "$B" "nothing was deleted on the server"
ok "$(mode proj/one.txt)" - "not offered inside a mounted folder"
ok "$(mode "$D/M/P/proj")" mount "the same from the side of the mount"
echo new >proj/three.txt; until_ok 'files | grep -q three' 40; ok "$?" 0 "a file written in the mount is on the server"

echo "== to mirror"; B=$(files)
"$CM" mirror "$D/M/P/proj" "${ITEMS[@]:1}" || FAILED=1
until_ok '[ -f proj/three.txt ] && [ ! -L proj ] && [ -f single.txt ] && [ ! -L single.txt ] && [ -f "Üb [1]/x.txt" ] && [ -f "big folder/sub/b.txt" ]' 80
ok "$?" 0 "all are downloaded again"
for p in "${ITEMS[@]}"; do ok "$(mode "$p")" mirror "$p: is a mirror"; done
ok "$(files)" "$B" "the server still has everything"

fi
if [ "$PART" = all ] || [ "$PART" = link ]; then
echo "== links for what is not synced and has none"
python3 - "$CM" "$D/L/keep" "$DAV/P/" "admin:$PW" <<'P' || FAILED=1
import importlib.machinery, importlib.util, sqlite3, subprocess, sys
sys.dont_write_bytecode = True
program, path, dav, login = sys.argv[1:]
loader = importlib.machinery.SourceFileLoader("cm", program)
cm = importlib.util.module_from_spec(importlib.util.spec_from_loader("cm", loader)); loader.exec_module(cm)
pair, _ = cm.find(path)
with cm.client_closed(pair):
    for name in ("hand", "black%20box", "black%20box/in"):
        subprocess.run(["curl", "-s", "-u", login, "-X", "MKCOL", dav + name], check=True)
    for name in ("hand/h.txt", "black%20box/in/b.txt"):
        subprocess.run(["curl", "-s", "-u", login, "-T", "-", dav + name], input=b"x", check=True)
    cm._write_lines(pair, ["node_modules", "/hand", "/gone", "keep/build"])
    with sqlite3.connect(pair.journal) as db:
        db.executemany("insert into selectivesync values (?, 1)", [("hand/",), ("black box/",)])
P
sleep 10; ok "$(ls -d hand "black box" 2>/dev/null)" "" "not checked in the client, one is also in the list: neither is here"
until_ok '[ -d "$D/M/P/hand" ] && [ -d "$D/M/P/black box" ]' 40; B=$(files)
"$CM" link >"$D/linked" || FAILED=1; ok "$(wc -l <"$D/linked")" 2 "two links are made"
for p in hand "black box"; do ok "$(readlink "$p")" "$D/M/P/$p" "$p: link into the mount"; ok "$(mode "$p")" mount "$p: is a mount"; done
ok "$([ -L gone ] && echo link)" "" "not in the cloud: no link"
ok "$([ -L keep ] || cat keep/k.txt)" k "what is synced stays as it is"
ok "$("$CM" link)" "" "nothing to do the second time"; sleep 12
ok "$(files)" "$B" "the server still has everything"; ok "$(readlink hand)" "$D/M/P/hand" "the client leaves the links alone"
"$CM" mirror hand "black box" || FAILED=1
until_ok '[ ! -L hand ] && [ -f hand/h.txt ] && [ ! -L "black box" ] && [ -f "black box/in/b.txt" ]' 120; ok $? 0 "both can be synced again"
ok "$(files)" "$B" "and the server still has everything"
fi
if [ "$PART" = all ] || [ "$PART" = move ]; then
echo "== moving from the mount into the synced folder, with Files"
gcc -shared -fPIC -Wall -Wextra -Werror -o "$D/cloud-move.so" "$REPO/src/cloud-move.c" $(pkg-config --cflags --libs gio-2.0) || FAILED=1
for f in Out Out/tree Out/tree/sub Out/again Out/late Out/build; do folder $f; done
up() { printf '%s\n' "$2" | curl -s -u "admin:$PW" -T - "$DAV/$1"; }
up Out/tree/a.txt a; up Out/tree/sub/b.txt b; up Out/one.txt one; up Out/two.txt two; up Out/single.txt other; up Out/late/l.txt l; up Out/build/x x; up Out/hidden.txt mount
id() { curl -s -u "admin:$PW" -X PROPFIND -H "Depth: 0" -d '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><oc:fileid/></d:prop></d:propfind>' "$DAV/$1" | grep -oE 'fileid>[0-9]+'; }
sleep 2.5; ls -R "$D/M/Out" >/dev/null; touch "$D/files"
bus() { DBUS_SESSION_BUS_ADDRESS=$(tr '\0' '\n' <"/proc/$(pgrep -f "logfile $D/client.log" | tail -1)/environ" | sed -n 's/^DBUS_SESSION_BUS_ADDRESS=//p') timeout 20 "$@"; }
files_move() { local to=$1 list=; shift; for f; do list="$list'file://$f',"; done; bus gdbus call --session --dest org.gnome.Nautilus --object-path /org/gnome/Nautilus/FileOperations2 --method org.gnome.Nautilus.FileOperations2.MoveURIs "[${list%,}]" "file://$to" '{}' >/dev/null; }
# not over D-Bus: that would start another one
until_ok 'grep -qs "$D/cloud-move.so" /proc/[0-9]*/maps' 40 || { echo "FAIL Files did not load the add-on"; tail -5 "$D/files.out"; FAILED=1; }; sleep 1
T1=$(id Out/tree/sub/b.txt); O1=$(id Out/one.txt); START=$(date +%s%N)
files_move "$D/L/keep" "$D/M/Out/tree" "$D/M/Out/one.txt" "$D/M/Out/two.txt"
until_ok '[ -f keep/tree/sub/b.txt ] && [ -f keep/one.txt ] && [ -f keep/two.txt ]' 100; ok $? 0 "a folder and two files are here"
echo "     after $((($(date +%s%N) - START) / 1000000)) ms"
ok "$(id P/keep/tree/sub/b.txt)" "$T1" "the folder is the same one on the server, not a new upload"
ok "$(id P/keep/one.txt)" "$O1" "the file too"
ok "$(cat keep/tree/sub/b.txt keep/one.txt | tr '\n' ' ')" "b one " "the content is right"
ls "$D/M/Out" >/dev/null; ok "$(ls "$D/M/Out" | tr '\n' ' ')" "again build hidden.txt late single.txt " "they are gone from the old place"
mkdir -p fresh/new; L1=$(id Out/late); files_move "$D/L/fresh/new" "$D/M/Out/late"
until_ok '[ -f fresh/new/late/l.txt ]' 100; ok $? 0 "into a folder that was made just now"
ok "$(id P/fresh/new/late)" "$L1" "also on the server"
"$CM" move "$D/M/Out/single.txt" "$D/L/single.txt"; ok "$?:$(cat single.txt)" 4:s "something is there: Files asks"
put later.txt server; "$CM" move "$D/M/Out/hidden.txt" "$D/L/later.txt"; R=$?; ok "$([ $R = 1 ] || [ $R = 4 ] && curl -s -u "admin:$PW" "$DAV/P/later.txt")" server "not synced yet: the one in the cloud is not replaced"
until_ok '[ -f later.txt ]' 160 # the client may take a minute to look
"$CM" move "$D/M/P/later.txt" "$D/L/later.txt"; ok "$?:$(cat later.txt)" 1:server "onto itself: refused"
"$CM" move "$D/M/Out" "$D/L/x"; ok "$?" 0 "the whole folder"
until_ok '[ -d x/again ]' 80; printf 'build\n' >.sync-exclude.lst; "$CM" move "$D/M/P/x/build" "$D/L/build"; ok $? 3 "excluded from the sync: left to Files"
CLOUD_MODE_SPARE=999999999999999 "$CM" move "$D/M/P/x/hidden.txt" "$D/L/h2.txt"; ok "$?:$(files | grep -c 'x/hidden')" 1:1 "no space: refused, nothing is moved"
"$CM" move "$D/L/single.txt" "$D/L/keep/single.txt"; ok $? 3 "inside the synced folder: left to Files"
ok "$(files | grep -ciE 'conflict|cloud-move')" 0 "no conflicts and no leftovers"
bus nautilus -q; sleep 1; grep -iE 'cloud_move|Traceback|critical|segfault' "$D/files.out"
fi
if [ "$PART" = all ] || [ "$PART" = refusals ]; then
echo "== refusals"; printf 'node_modules\n' >.sync-exclude.lst; sleep 4; mkdir proj/node_modules; echo z >proj/node_modules/z.js
CLOUD_MODE_ANSWER=no "$CM" mount proj; ok "$(cat proj/node_modules/z.js)" z "only on this computer, answer no: nothing changes"
ok "$(cat .sync-exclude.lst)" node_modules "and it is still synced"
pkill -f "^nextcloud .*$D/client.log"; until_ok '! pgrep -f "logfile $D/client.log" >/dev/null' 40
"$CM" mount keep; ok "$([ -L keep ] && echo link || cat keep/k.txt)" k "the client is not running: refused"
docker stop -t 1 "$NAME" >/dev/null; "$CM" mount keep; ok "$([ -L keep ] && echo link || cat keep/k.txt)" k "the server is not reachable: refused"
fi
[ $FAILED = 0 ] && echo "ALL PASSED"; exit $FAILED
