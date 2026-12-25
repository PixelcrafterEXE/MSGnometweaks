#!/bin/bash
# Tests "cloud-mode setup" from the sign-in to the synced folders, with the real Nextcloud
# client and a throwaway server in Docker. It has its own home, account and keyring.
# Only the browser and systemctl are replaced by small scripts. Requires the same as cloud-mode.sh.
REPO=$(cd "$(dirname "$0")/.." && pwd); CM=$REPO/bin/cloud-mode
IMAGE=${IMAGE:-nextcloud:35-apache}; NAME=cloud-setup-test-$$; PW=test-only-pw1; D=$(mktemp -d); FAILED=0
cleanup() { [ -f "$D/session" ] && kill "$(cat "$D/session")" 2>/dev/null; for p in $(pgrep -x nextcloud); do grep -qsz "^HOME=$D/h" "/proc/$p/environ" && kill "$p"; done; fusermount3 -uz "$D/h/My Cloud" 2>/dev/null; docker rm -f "$NAME" >/dev/null 2>&1; sleep 1; rm -rf --one-file-system "$D"; }
trap cleanup EXIT
ok() { if [ "$1" = "$2" ]; then echo "PASS $3"; else echo "FAIL $3: [$1] wanted [$2]"; FAILED=1; fi; }
until_ok() { for _ in $(seq "${2:-60}"); do eval "$1" && return 0; sleep .5; done; return 1; }
mkdir -p "$D"/{h,r,c/rclone,d,bin}; chmod 700 "$D/r"
PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
docker run -d --rm --name "$NAME" -p "127.0.0.1:$PORT:80" -e SQLITE_DATABASE=nc -e NEXTCLOUD_ADMIN_USER=admin \
    -e NEXTCLOUD_ADMIN_PASSWORD=$PW -e NEXTCLOUD_TRUSTED_DOMAINS="127.0.0.1:$PORT" "$IMAGE" >/dev/null || exit 1
URL=http://127.0.0.1:$PORT; DAV=$URL/remote.php/dav/files/admin
until_ok 'curl -s -m 2 $URL/status.php | grep -q "\"installed\":true"' 120 || { echo "no server"; exit 1; }
curl -s -u "admin:$PW" -X PROPFIND -H "Depth: 1" "$DAV/" | grep -oE '<d:href>[^<]*' | sed 's|.*files/admin/||' | grep . | while read -r f; do curl -s -u "admin:$PW" -X DELETE "$DAV/$f"; done
folder() { curl -s -u "admin:$PW" -X MKCOL "$DAV/$1"; }; put() { echo "$2" | curl -s -u "admin:$PW" -T - "$DAV/$1"; }
folder Alpha; put Alpha/a.txt a; folder Beta; folder Beta/%C3%9Cb%2C%20deep; put Beta/%C3%9Cb%2C%20deep/b.txt b; folder Gamma; put Gamma/g.txt g; folder Delta; put Delta/d.txt d

export HOME=$D/h XDG_RUNTIME_DIR=$D/r XDG_CONFIG_HOME=$D/c XDG_DATA_HOME=$D/d XDG_CACHE_HOME=$D/h/.cache QT_QPA_PLATFORM=offscreen CLOUD_MODE_SPARE=0
unset WAYLAND_DISPLAY DISPLAY DBUS_SESSION_BUS_ADDRESS
cat >"$D/bin/xdg-open" <<'E'
#!/usr/bin/env python3
# signs in like a person in the browser
import base64, html, http.cookiejar, json, os, re, sys, urllib.parse, urllib.request
o = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
base = sys.argv[1].split("/index.php")[0].split("/login")[0]
def get(url, **data):
    r = urllib.request.Request(url, data=urllib.parse.urlencode(data).encode() if data else None, headers={"Origin": base})
    page = o.open(r).read().decode(); t = re.search(r'data-requesttoken="([^"]+)"', page)
    return page, html.unescape(t[1]) if t else ""
def state(page, name): return json.loads(base64.b64decode(re.search(name + '" value="([^"]+)"', page)[1]))
auth = state(get(sys.argv[1])[0], "loginFlowAuth")
get(base + "/index.php/login", user="admin", password=os.environ["TEST_PW"], requesttoken=get(base + "/index.php/login")[1])
page, token = get(auth["loginRedirectUrl"]); grant = state(page, "loginFlowGrant")
get(grant["actionUrl"], stateToken=grant["stateToken"], requesttoken=token)
print("granted")
E
cat >"$D/bin/systemctl" <<E
#!/usr/bin/env python3
import re, shlex, subprocess, sys
if "enable" in sys.argv:
    text = open("$D/c/systemd/user/" + sys.argv[-1]).read().replace("\\\\\\n", " ")
    command = [a.replace("%%", "%") for a in shlex.split(re.search(r"ExecStart=(.*)", text)[1])]
    subprocess.Popen(command, start_new_session=True, stdout=subprocess.DEVNULL, stderr=open("$D/mount.log", "w"))
E
chmod +x "$D"/bin/*; export PATH=$D/bin:$PATH TEST_PW=$PW
cat >"$D/session.sh" <<E
echo \$\$ >$D/session; echo "\$DBUS_SESSION_BUS_ADDRESS" >$D/bus
printf test | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1
sleep 900
E
setsid dbus-run-session -- bash "$D/session.sh" >/dev/null 2>&1 &
until_ok '[ -s "$D/bus" ]'; sleep 1; DBUS_SESSION_BUS_ADDRESS=$(cat "$D/bus"); export DBUS_SESSION_BUS_ADDRESS
setup() { printf '%s\n' "$@" | timeout 150 "$CM" setup >"$D/out" 2>&1; echo $?; }

echo "== cancelled at the summary"
ok "$(setup "127.0.0.1" "$URL/index.php/apps/files" my "" 1 "" "" "" n)" 1 "answering no"; tail -2 "$D/out"
ok "$(cat "$D"/c/rclone/rclone.conf | grep -c '\[my\]'):$(ls "$D/c/systemd" "$D/c/Nextcloud" 2>/dev/null | wc -l):$(ls "$HOME")" "0:0:" "nothing was changed"

ok "$(setup "$URL" my)" 1 "input ends right after signing in"
ok "$(docker exec -u www-data "$NAME" php occ user:auth-tokens:list admin 2>/dev/null | grep -c cloud-mode)" 0 "the access is revoked"

echo "== a new connection with two folders"
mkdir -p "$HOME/Alpha"; echo local >"$HOME/Alpha/mine.txt"
ok "$(setup "$URL" "bad name" my "~/My Cloud" 1 "" y Alpha/x "Beta/Üb, deep" "~/Alpha/in" "Beta/Üb, deep" "~/Tief, Ü" Beta "~/Beta" "" y y)" 0 "it works"; [ $FAILED = 0 ] || cat "$D/out"
grep -E 'is not in the cloud|Only letters|inside of each other|not empty' "$D/out"
ok "$(cat "$HOME/My Cloud/Gamma/g.txt")" g "the mount works"
until_ok '[ -f "$HOME/Alpha/a.txt" ] && [ -f "$HOME/Tief, Ü/b.txt" ]' 80; ok $? 0 "both folders are synced"
until_ok 'curl -s -u "admin:$PW" "$DAV/Alpha/mine.txt" | grep -q local' 80; ok $? 0 "what was there before is uploaded"
ok "$("$CM" status "$HOME/Alpha/a.txt" "$HOME/Tief, Ü/b.txt" | cut -d' ' -f1 | tr '\n' ' ')" "mirror mirror " "they can be switched"
ok "$(stat -c %a "$D/c/rclone/rclone.conf")" 600 "nobody else can read the password"
grep -hE '^useNew|Folders.*(local|target)' "$D/c/Nextcloud/nextcloud.cfg"

echo "== again, one more folder"
ok "$(setup 1 Gamma "~/My Cloud/x" Gamma "" "" y)" 0 "it works"; [ $FAILED = 0 ] || cat "$D/out"
until_ok '[ -f "$HOME/Gamma/g.txt" ]' 80; ok $? 0 "it is synced"
ok "$(setup n "$URL" Delta "" "" y)" 0 "signing in again to the same account"
until_ok '[ -f "$HOME/Delta/d.txt" ]' 80; ok $? 0 "it is synced"
ok "$(docker exec -u www-data "$NAME" php occ user:auth-tokens:list admin 2>/dev/null | grep -c cloud-mode)" 1 "only the password in use is left"
echo more | curl -s -u "admin:$PW" -T - "$DAV/Alpha/more.txt"; T0=$SECONDS; until_ok '[ -f "$HOME/Alpha/more.txt" ]' 240; ok $? 0 "the others still are"; echo "(after $((SECONDS - T0)) s)"
[ $FAILED = 0 ] || { grep -E 'Folders' "$D/c/Nextcloud/nextcloud.cfg"; ls -la "$HOME/Alpha"; tail -30 "$D"/d/Nextcloud/*sync.log "$D"/c/Nextcloud/logs/* 2>/dev/null; }
"$CM" mount "$HOME/Gamma/g.txt" >/dev/null; ok "$?:$(readlink "$HOME/Gamma/g.txt")" "0:$HOME/My Cloud/Gamma/g.txt" "Switch to Mount works with it"
[ $FAILED = 0 ] && echo "ALL PASSED"; exit $FAILED
