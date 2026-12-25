#!/bin/bash
# Tests bin/cloud-mode with the real Nextcloud client and a throwaway server in
# Docker. It has its own home, account and keyring: yours are not used.
# Usage: tests/cloud-mode.sh [switch|refusals], both by default.
# Requires docker, nextcloud, rclone, gnome-keyring, sqlite3.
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
sleep 900
E
setsid dbus-run-session -- bash "$D/session.sh" >"$D/session.out" 2>&1 &
setsid rclone mount "T$$:" "$D/M" --vfs-cache-mode full --dir-cache-time 2s >/dev/null 2>&1 &
cd "$D/L" || exit 1
until_ok '[ -f proj/two.txt ] && [ -f single.txt ] && [ -f "big folder/sub/b.txt" ] && [ -f "Üb [1]/x.txt" ] && [ -f keep/k.txt ]' 120 || { echo "the client does not sync"; tail -3 "$D/session.out"; exit 1; }
sleep 2; ITEMS=(proj "Üb [1]" single.txt "big folder/sub"); mode() { "$CM" status "$1" | cut -d' ' -f1; }

if [ "$PART" != refusals ]; then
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
if [ "$PART" != switch ]; then
echo "== refusals"; printf 'node_modules\n' >.sync-exclude.lst; sleep 4; mkdir proj/node_modules; echo z >proj/node_modules/z.js
CLOUD_MODE_ANSWER=no "$CM" mount proj; ok "$(cat proj/node_modules/z.js)" z "only on this computer, answer no: nothing changes"
ok "$(cat .sync-exclude.lst)" node_modules "and it is still synced"
pkill -f "^nextcloud .*$D/client.log"; until_ok '! pgrep -f "logfile $D/client.log" >/dev/null' 40
"$CM" mount keep; ok "$([ -L keep ] && echo link || cat keep/k.txt)" k "the client is not running: refused"
docker stop -t 1 "$NAME" >/dev/null; "$CM" mount keep; ok "$([ -L keep ] && echo link || cat keep/k.txt)" k "the server is not reachable: refused"
fi
[ $FAILED = 0 ] && echo "ALL PASSED"; exit $FAILED
