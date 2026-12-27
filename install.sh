#!/usr/bin/env bash
# One installer for everything in this repository.
#   ./install.sh                      choose from a menu
#   ./install.sh files tiling         install these parts
#   ./install.sh --all                every part that needs no administrator rights and no answers
#   ./install.sh --uninstall files    remove parts again
#   ./install.sh --list | --dry-run PART...
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

EXT="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions"
FILES_EXT="$HOME/.local/share/nautilus-python/extensions"
DESKTOP_FILE=/usr/share/applications/com.nextcloud.desktopclient.nextcloud.desktop
PHOTO=2026-07-16-17-49-31-52723746397_7c31e112aa_o.jpg # the name that living-wallpaper looks for
CAST_DAEMON="$HOME/.local/bin/gnome-shell-cast-daemon"
CAST_SERVICE="${XDG_DATA_HOME:-$HOME/.local/share}/dbus-1/services/org.gnome.ShellCast.service"
HOOK=/etc/pacman.d/hooks/nextcloud-hide-sidebar.hook
FIREFOX=/usr/lib/firefox
FOLD_RULE=/etc/udev/rules.d/70-rotation-lock.rules
FIREFOX_FILES=(autoconfig.cfg defaults/pref/autoconfig.js)

PARTS=(files cloud tiling corners gestures app-hider pinned url-search rotation-lock calendar tailscale casting zweisitzer wallpaper studip-backup nextcloud-sidebar firefox-tabs)
USER_PARTS=(files tiling corners gestures app-hider pinned url-search rotation-lock calendar tailscale casting zweisitzer wallpaper)
declare -A ABOUT=(
    [files]="Files: README panel, folder colors, links, hide, terminal here, cloud mode"
    [cloud]="Connect a Nextcloud: sign in, choose the folders to sync, mount the rest (asks questions)"
    [tiling]="Tiling Shell (Windows Snap): Super+Arrow zones, tabs for every application"
    [corners]="Window Corners: square where a window touches another one or the screen edge"
    [gestures]="Touchpad gestures: three fingers switch windows and open the overview"
    [app-hider]="App Hider: hides applications from the app grid"
    [pinned]="Keep the apps of the dock in the app grid too"
    [url-search]="Web addresses in the search of the overview open in Firefox"
    [rotation-lock]="Rotation lock in the quick settings of a convertible, that also keeps the keyboard on when it is folded"
    [calendar]="Widgets in the calendar menu: agenda, music, weather map, photos, departures, canteens, home; lyrics; see-through menus"
    [tailscale]="Tailscale in the VPN menu of the quick settings"
    [casting]="Casting: screen, window or sound to Chromecast and DLNA devices"
    [zweisitzer]="Zweisitzer: several desktops at the same time on one PC"
    [wallpaper]="Living Wallpaper: animates a rocket launch photo"
    [studip-backup]="Stud.IP backup with restic, every 12 hours (administrator)"
    [nextcloud-sidebar]="Hide Nextcloud from the sidebar of Files (administrator)"
    [firefox-tabs]="Firefox: tabs become windows, for the tabs of Tiling Shell (administrator)"
)

DRY=0; MODE=install; CHOSEN=(); NOTES=(); FAILED=()
bold() { printf '\033[1m%s\033[0m\n' "$*"; }
note() { NOTES+=("$*"); }
run() { if ((DRY)); then printf '  would run: %s\n' "$*"; else "$@"; fi; }
need() { # need COMMAND PACKAGE
    command -v "$1" >/dev/null || { echo "  missing: $1 (Arch package: $2)" >&2; return 1; }
}
enable_later() {
    note "Log out and back in, then: gnome-extensions enable $1"
}

# -- parts ----------------------------------------------------------------------

install_files() {
    python3 -c 'import mistune' 2>/dev/null || note "Install python-mistune, otherwise the README panel shows plain text."
    [ -e /usr/lib/nautilus/extensions-4/libnautilus-python.so ] || note "Install nautilus-python, Files needs it for these extensions."
    command -v fuse-zip >/dev/null || note "Install fuse-zip and run this again, to open zip files like folders."
    run nautilus-extensions/install.sh || return 1
    note "Restart Files to load its extensions (closes its windows): nautilus -q"
}
uninstall_files() {
    local f
    for f in nautilus-extensions/extensions/*.py; do run rm -f "$FILES_EXT/$(basename "$f")"; done
    run rm -f "$HOME/.local/bin/cloud-mode" "$HOME/.local/bin/cloud-mode-setup" "$HOME/.local/lib/cloud-move.so" || return 1
    run rm -f "$HOME/.local/bin/zip-mount" "$HOME/.local/bin/zip-mount-watch" "${XDG_DATA_HOME:-$HOME/.local/share}/applications/zip-mount.desktop"
    [ ! -e "$HOME/.config/mimeapps.list" ] || run sed -i '/^application\/zip=zip-mount\.desktop;*$/d' "$HOME/.config/mimeapps.list"
    note "Folders that you colored keep their icons in ~/.local/share/folder-colors."
}

install_cloud() {
    need rclone rclone && need nextcloud nextcloud-client && need fusermount3 fuse3 && need fuser psmisc || return 1
    # Files and its menu come first
    cmp -s nautilus-extensions/bin/cloud-mode-setup "$HOME/.local/bin/cloud-mode-setup" || install_files || return 1
    if ((!DRY)) && [ ! -t 0 ]; then
        note "Connect your Nextcloud in a terminal: ~/.local/bin/cloud-mode setup"
        return 0
    fi
    run "$HOME/.local/bin/cloud-mode" setup
}
uninstall_cloud() {
    note "Your mounts and synced folders stay. Remove folders and accounts in the Nextcloud client, and a mount with: systemctl --user disable --now rclone-NAME.service"
}

install_tiling() {
    local uuid=tilingshell-winsnap@local first=1
    need npm npm && need glib-compile-schemas glib2 && need glib-compile-resources glib2 || return 1
    [ -e "$EXT/$uuid/extension.js" ] && first=0
    run npm --prefix tilingshell-winsnap install --no-audit --no-fund --loglevel=error || return 1
    run npm --prefix tilingshell-winsnap run --silent build || return 1
    run tilingshell-winsnap/scripts/install-live.sh "$EXT/$uuid" || return 1
    if ((first)); then
        enable_later $uuid
        note "Disable the original first, if you have it: gnome-extensions disable tilingshell@ferrarodomenico.com"
    else
        note "Tiling Shell was updated. Switch to it without a logout: npm --prefix tilingshell-winsnap run reload"
    fi
}
uninstall_tiling() {
    echo "  In its preferences, turn off \"Configure the applications\" first: that restores their settings."
    if ((!DRY)); then
        read -rp "  Done? [y/N] " answer || answer=n
        [[ $answer == [yY]* ]] || { echo "  Skipped."; return 1; }
    fi
    run rm -rf "$EXT/tilingshell-winsnap@local" || return 1
}

install_corners() {
    run mkdir -p "$EXT/window-corners@local" || return 1
    run cp --remove-destination window-corners/{extension.js,metadata.json} "$EXT/window-corners@local/" || return 1
    enable_later window-corners@local
}
uninstall_corners() { run rm -rf "$EXT/window-corners@local"; }

# extensions by others: submodules, with my settings
fetch() { # FOLDER
    run git submodule --quiet update --init --remote "$1/source" && return
    echo "  The newest version can't be fetched, trying the one that belongs to this commit."
    run git submodule --quiet update --init "$1/source"
}
install_packed() { # UUID ZIP
    local is_new=1
    [ -e "$EXT/$1" ] && is_new=0
    run gnome-extensions install --force "$2" || return 1
    if ((is_new)); then enable_later "$1"; else note "Log out and back in to use the new version of $1."; fi
}
load_settings() { # FOLDER DCONF-NAME
    local path="/org/gnome/shell/extensions/$2/"
    need dconf dconf || return 1
    if [ -n "$(dconf dump "$path")" ]; then
        if ! diff -q <(dconf dump "$path") "$1/settings.dconf" >/dev/null; then
            note "Your settings of $2 were kept. To use the ones from here: dconf load $path < $PWD/$1/settings.dconf"
        fi
    elif ((DRY)); then
        echo "  would run: dconf load $path < $1/settings.dconf"
    else
        dconf load "$path" <"$1/settings.dconf"
    fi
}

install_gestures() {
    local uuid=touchpad-gesture-customization@coooolapps.com src=touchpad-gestures/source
    need git git && need npm npm && need glib-compile-schemas glib2 || return 1
    fetch touchpad-gestures || return 1
    run npm --prefix $src ci --no-audit --no-fund --loglevel=error || return 1
    run rm -rf $src/build || return 1
    run npm --prefix $src exec -- tsc -p $src || return 1
    run cp -r $src/extension/{assets,ui,schemas,stylesheet.css} $src/metadata.json $src/build/ || return 1
    run gnome-extensions pack --force --out-dir=$src/build --extra-source={common,constants.js,prefs,src,assets,ui} $src/build || return 1
    install_packed $uuid $src/build/$uuid.shell-extension.zip || return 1
    load_settings touchpad-gestures touchpad-gesture-customization
}
uninstall_gestures() { run rm -rf "$EXT/touchpad-gesture-customization@coooolapps.com"; }

install_app-hider() {
    local uuid=app-hider@lynith.dev out
    need git git && need msgfmt gettext || return 1
    fetch app-hider || return 1
    out=$(mktemp -d)
    run gnome-extensions pack --force --out-dir="$out" --extra-source=patches --podir=po app-hider/source || return 1
    install_packed $uuid "$out/$uuid.shell-extension.zip" || return 1
    rm -r "$out"
    load_settings app-hider app-hider
}
uninstall_app-hider() { run rm -rf "$EXT/app-hider@lynith.dev"; }

install_pinned() {
    run mkdir -p "$EXT/pinned-in-grid@local" || return 1
    run cp --remove-destination pinned-in-grid/{extension.js,metadata.json} "$EXT/pinned-in-grid@local/" || return 1
    enable_later pinned-in-grid@local
}
uninstall_pinned() { run rm -rf "$EXT/pinned-in-grid@local"; }

install_url-search() {
    run mkdir -p "$EXT/url-search@local" || return 1
    run cp --remove-destination url-search/{extension.js,address.js,tlds.txt,metadata.json} "$EXT/url-search@local/" || return 1
    enable_later url-search@local
}
uninstall_url-search() { run rm -rf "$EXT/url-search@local"; }

install_rotation-lock() {
    run mkdir -p "$EXT/rotation-lock@local" || return 1
    run cp --remove-destination rotation-lock/{extension.js,hold.py,metadata.json} "$EXT/rotation-lock@local/" || return 1
    [ -e "$FOLD_RULE" ] || note "Let the rotation lock keep the keyboard on, once: sudo install -m 644 $PWD/rotation-lock/70-rotation-lock.rules $FOLD_RULE && sudo udevadm control --reload && sudo udevadm trigger --subsystem-match=input --action=change"
    enable_later rotation-lock@local
}
uninstall_rotation-lock() {
    run rm -rf "$EXT/rotation-lock@local"
    [ ! -e "$FOLD_RULE" ] || note "One file is left: sudo rm $FOLD_RULE"
}

install_calendar() {
    local uuid=calendar-widgets@local
    need gjs gjs && need glib-compile-schemas glib2 || return 1
    run calendar-widgets/install-live.sh "$EXT/$uuid" || return 1
    if gnome-extensions list --active 2>/dev/null | grep -qx $uuid; then
        run calendar-widgets/reload.sh || return 1
        echo "  Updated, without a logout."
    else
        note "Load it without a logout: press Alt+F2, enter lg, and paste this line. Esc closes it again.
   $(tail -n 1 calendar-widgets/load.js)"
        note "Or log out and back in, then: gnome-extensions enable $uuid"
        note "Choose your place, album, rooms and so on: gnome-extensions prefs $uuid"
    fi
}
uninstall_calendar() {
    run rm -rf "$EXT/calendar-widgets@local" "${XDG_CACHE_HOME:-$HOME/.cache}/calendar-widgets"
    note "The keys of Immich and Home Assistant stay in your keyring, as \"Calendar Widgets\"."
}

install_tailscale() {
    local uuid=tailscale-vpn@local
    need tailscale tailscale || return 1
    run mkdir -p "$EXT/$uuid" || return 1
    run cp --remove-destination tailscale-vpn/{extension.js,metadata.json} "$EXT/$uuid/" || return 1
    enable_later $uuid
    note "Allow yourself to switch Tailscale, once: sudo tailscale set --operator=$(id -un)"
}
uninstall_tailscale() { run rm -rf "$EXT/tailscale-vpn@local"; }

install_casting() {
    local uuid=casting@local src=casting/extension/gnome-shell-cast@oxygenws.com
    local target="${CARGO_TARGET_DIR:-$PWD/casting/daemon/target}" po lang
    need cargo rust && need pkg-config pkgconf && need msgfmt gettext && need glib-compile-schemas glib2 && need pactl libpulse || return 1
    echo "  Building the cast daemon, which takes some minutes the first time."
    run cargo build --release --locked --quiet --target-dir "$target" --manifest-path casting/daemon/Cargo.toml || return 1
    run install -Dm 755 "$target/release/gnome-shell-cast-daemon" "$CAST_DAEMON" || return 1
    run mkdir -p "${CAST_SERVICE%/*}" || return 1
    if ((!DRY)); then
        sed "s|@BINDIR@|${CAST_DAEMON%/*}|" casting/data/org.gnome.ShellCast.service.in >"$CAST_SERVICE" || return 1
    fi
    run rm -rf "$EXT/$uuid" || return 1
    run mkdir -p "$EXT/$uuid" || return 1
    run cp -r $src/{icons,lib,schemas,extension.js,prefs.js,metadata.json,stylesheet.css} "$EXT/$uuid/" || return 1
    run glib-compile-schemas "$EXT/$uuid/schemas" || return 1
    for po in $src/po/*.po; do
        lang=$EXT/$uuid/locale/$(basename "$po" .po)/LC_MESSAGES
        run mkdir -p "$lang" || return 1
        run msgfmt "$po" -o "$lang/gnome-shell-cast@oxygenws.com.mo" || return 1
    done
    run pkill -x -f "$CAST_DAEMON" || true # the next cast starts the new one
    enable_later $uuid
    if grep -qs '^ENABLED=yes' /etc/ufw/ufw.conf; then
        note "DLNA devices fetch the stream from this computer. Let them through the firewall: sudo ufw allow from 192.168.0.0/16 to any port 47300:47309 proto tcp"
    fi
    if [ -e "$EXT/gnome-shell-cast@oxygenws.com" ]; then
        note "Casting replaces GNOME Shell Cast and keeps its settings. Turn the original off: gnome-extensions disable gnome-shell-cast@oxygenws.com"
    fi
}
uninstall_casting() {
    run rm -rf "$EXT/casting@local" || return 1
    if [ -e "$EXT/gnome-shell-cast@oxygenws.com" ]; then
        note "The cast daemon was kept for the original GNOME Shell Cast, which offers in its menu to replace it."
        return 0
    fi
    run pkill -x -f "$CAST_DAEMON" || true
    run rm -f "$CAST_DAEMON" "$CAST_SERVICE"
}

install_zweisitzer() {
    need make base-devel && need cc base-devel && need wayland-scanner wayland || return 1
    run make -C zweisitzer install || return 1
    enable_later zweisitzer@local
}
uninstall_zweisitzer() {
    if [ -e "$EXT/zweisitzer@local/system/remove" ]; then
        note "The system part of Zweisitzer was not removed. Before deleting $EXT/zweisitzer@local run: sudo bash $EXT/zweisitzer@local/system/remove"
    fi
}

install_wallpaper() {
    local uuid=living-wallpaper@local
    run mkdir -p "$EXT/$uuid" || return 1
    run cp --remove-destination living-wallpaper/{extension.js,metadata.json} living-wallpaper/*.png "$EXT/$uuid/" || return 1
    enable_later $uuid
    local photo="${XDG_DATA_HOME:-$HOME/.local/share}/backgrounds/$PHOTO"
    run mkdir -p "${photo%/*}" || return 1
    [ -e "$photo" ] || run cp "living-wallpaper/$PHOTO" "$photo" || return 1
    if [[ $(gsettings get org.gnome.desktop.background picture-uri 2>/dev/null) != *"/$PHOTO'" ]]; then
        note "Living Wallpaper needs its photo as the background: for k in picture-uri picture-uri-dark; do gsettings set org.gnome.desktop.background \$k 'file://$photo'; done"
    fi
}
uninstall_wallpaper() {
    run rm -rf "$EXT/living-wallpaper@local" || return 1
    note "The photo stays in ~/.local/share/backgrounds."
}

install_studip-backup() {
    need restic restic && need rclone rclone && need studip-fuse studip-fuse || return 1
    local unit
    unit=$(mktemp)
    sed "s/^User=.*/User=$(id -un)/; s/^Group=.*/Group=$(id -gn)/" studip-backup/studip-backup.service >"$unit"
    run sudo install -m 755 studip-backup/studip-backup.sh /usr/local/bin/ || return 1
    run sudo install -m 644 "$unit" /etc/systemd/system/studip-backup.service || return 1
    run sudo install -m 644 studip-backup/studip-backup.timer /etc/systemd/system/ || return 1
    rm "$unit"
    run sudo systemctl daemon-reload || return 1
    run sudo systemctl enable --now studip-backup.timer || return 1
}
uninstall_studip-backup() {
    run sudo systemctl disable --now studip-backup.timer || return 1
    run sudo rm -f /usr/local/bin/studip-backup.sh /etc/systemd/system/studip-backup.{service,timer} || return 1
    run sudo systemctl daemon-reload || return 1
    note "The backups themselves were not touched."
}

install_nextcloud-sidebar() {
    need pacman pacman || return 1
    run sudo install -Dm 644 nextcloud-sidebar/nextcloud-hide-sidebar.hook "$HOOK" || return 1
    if [ -e $DESKTOP_FILE ]; then
        run sudo sed -i /^Implements=org.freedesktop.CloudProviders/d $DESKTOP_FILE || return 1
    fi
    note "Restart Files to update its sidebar (closes its windows): nautilus -q"
}
uninstall_nextcloud-sidebar() {
    run sudo rm -f "$HOOK" || return 1
    note "Reinstall nextcloud-client to get its entry in the sidebar back."
}

install_firefox-tabs() {
    [ -d $FIREFOX/defaults/pref ] || { echo "  Firefox is not in $FIREFOX." >&2; return 1; }
    local f
    for f in "${FIREFOX_FILES[@]}"; do
        if [ -e "$FIREFOX/$f" ] && ! grep -q MSGnometweaks "$FIREFOX/$f"; then
            run sudo mv "$FIREFOX/$f" "$FIREFOX/$f.before-msgnometweaks" || return 1
        fi
        run sudo install -m 644 "firefox-tabs/$(basename "$f")" "$FIREFOX/$f" || return 1
    done
    note "Restart Firefox."
}
uninstall_firefox-tabs() {
    local f
    for f in "${FIREFOX_FILES[@]}"; do
        if [ -e "$FIREFOX/$f.before-msgnometweaks" ]; then
            run sudo mv "$FIREFOX/$f.before-msgnometweaks" "$FIREFOX/$f" || return 1
        elif grep -qs MSGnometweaks "$FIREFOX/$f"; then
            run sudo rm "$FIREFOX/$f" || return 1
        fi
    done
    note "Restart Firefox."
}

# -- choosing ---------------------------------------------------------------------

list() {
    local i
    for i in "${!PARTS[@]}"; do printf '  %d) %-18s %s\n' $((i + 1)) "${PARTS[i]}" "${ABOUT[${PARTS[i]}]}"; done
}
menu() {
    local answer word
    bold "MSGnometweaks"
    list
    read -rp "Numbers or names, separated by spaces (a = all without administrator rights or questions, Enter = cancel): " answer || answer=
    for word in $answer; do
        if [[ $word == a ]]; then CHOSEN+=("${USER_PARTS[@]}")
        elif [[ $word =~ ^[0-9]+$ ]] && ((word >= 1 && word <= ${#PARTS[@]})); then CHOSEN+=("${PARTS[word - 1]}")
        else CHOSEN+=("$word"); fi
    done
}

while (($#)); do
    case $1 in
        -h | --help) sed -n '2,7s/^# \{0,1\}//p' "$0"; list; exit ;;
        --list) list; exit ;;
        --all) CHOSEN+=("${USER_PARTS[@]}") ;;
        --uninstall) MODE=uninstall ;;
        --dry-run) DRY=1 ;;
        -*) echo "Unknown option: $1" >&2; exit 2 ;;
        *) CHOSEN+=("$1") ;;
    esac
    shift
done
if [ "$(id -u)" = 0 ]; then echo "Run this as yourself. It asks for sudo where it is needed." >&2; exit 2; fi
((${#CHOSEN[@]})) || menu
((${#CHOSEN[@]})) || { echo "Nothing chosen."; exit; }
for part in "${CHOSEN[@]}"; do
    [ -n "${ABOUT[$part]:-}" ] || { echo "Unknown part: $part" >&2; list >&2; exit 2; }
done

declare -A DONE=()
for part in "${CHOSEN[@]}"; do
    [ -z "${DONE[$part]:-}" ] || continue
    DONE[$part]=1
    bold "== $MODE $part"
    # "set -e" does not work inside of a condition, so the steps return their errors
    if ! "${MODE}_$part"; then FAILED+=("$part"); fi
done
if ((${#NOTES[@]})); then echo; bold "Still to do"; printf ' - %s\n' "${NOTES[@]}" | awk '!seen[$0]++'; fi
if ((${#FAILED[@]})); then echo; bold "Not done: ${FAILED[*]}"; exit 1; fi
