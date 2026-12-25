#!/usr/bin/env bash
set -e
export PATH=/usr/local/bin:/usr/bin:/bin

# Desktop notifications (system service -> user session bus). Never fatal.
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
notify() { # notify <urgency> <message>
    notify-send -a "Stud.IP Backup" -u "$1" -h string:x-canonical-private-synchronous:studip-backup "Stud.IP Backup" "$2" || true
}
trap 'notify critical "Backup FAILED (line $LINENO). See: journalctl -u studip-backup"' ERR

# 0. Preflight: abort early if Stud.IP is unreachable
if ! curl -sf --max-time 15 -o /dev/null https://e-learning.tuhh.de/jsonapi.php/v1/discovery; then
    echo "Stud.IP (e-learning.tuhh.de) unreachable" >&2
    notify critical "Stud.IP unreachable - backup skipped."
    trap - ERR
    exit 1
fi

# 1. Securely fetch the password from MSCloud on the fly (same as the AStA backup)
PASSWORD_FILE="MSCloud:Backups/ResticPassword"
RESTIC_PASSWORD=""
for attempt in 1 2 3 4 5 6; do
    # MSCloud may answer "503 waking up" for a while, so retry before giving up
    RESTIC_PASSWORD=$(rclone cat "$PASSWORD_FILE" 2>/dev/null | tr -d '\n') || true
    [ -n "$RESTIC_PASSWORD" ] && break
    echo "Could not read the restic password from MSCloud (attempt $attempt/6), retrying in 30s..." >&2
    sleep 30
done
if [ -z "$RESTIC_PASSWORD" ]; then
    echo "MSCloud unreachable or password file empty, aborting." >&2
    notify critical "MSCloud unreachable - backup skipped."
    trap - ERR
    exit 1
fi
export RESTIC_PASSWORD

REPO="rclone:MSCloud:Backups/StudIP-Restic"
# The ~/StudIP mount of studip-fuse.service (user service); its download cache is reused between runs
MOUNT_POINT="$HOME/StudIP"

# 2. Make sure the Stud.IP mount is up
if ! mountpoint -q "$MOUNT_POINT"; then
    # restart, not start: the service may be running but stuck without a mount
    echo "Mount missing, restarting studip-fuse.service..."
    systemctl --user restart studip-fuse.service
    if ! timeout 180 sh -c "until mountpoint -q '$MOUNT_POINT'; do sleep 2; done"; then
        echo "Stud.IP mount did not come up, see: journalctl --user -u studip-fuse" >&2
        notify critical "Stud.IP mount did not come up - backup skipped. See: journalctl --user -u studip-fuse"
        trap - ERR
        exit 1
    fi
fi

# 2b. Create the repository on the first run, remove stale locks (only removes locks of dead processes)
if ! restic -r "$REPO" cat config >/dev/null 2>&1; then
    # Only create the repository if MSCloud confirms it doesn't exist, never because of some other error
    if rclone lsf --dirs-only "MSCloud:Backups/" 2>/dev/null | grep -qx "StudIP-Restic/"; then
        echo "Repository $REPO exists but can't be opened, aborting." >&2
        exit 1
    elif rclone lsf --dirs-only "MSCloud:Backups/" >/dev/null 2>&1; then
        echo "Initializing restic repository $REPO"
        restic -r "$REPO" init
    else
        echo "Can't list MSCloud:Backups/, aborting." >&2
        exit 1
    fi
fi
restic -r "$REPO" unlock

# 3. Take Snapshot
notify low "Backup started"
echo "Starting backup at $(date)..."
# Fail instead of saving an empty/incomplete snapshot if the mount is dead
if [ -z "$(timeout 120 ls -A "$MOUNT_POINT" 2>/dev/null)" ]; then
    echo "Mount $MOUNT_POINT is empty or unreadable, aborting." >&2
    notify critical "Stud.IP mount is empty/unreadable - backup aborted."
    exit 1
fi
# studip-fuse inode numbers change with every mount, so only compare size and mtime
# Exit code 3: the snapshot was saved, but some files could not be read (e.g. a Stud.IP server error)
rc=0
restic -r "$REPO" --compression max backup --ignore-inode "$MOUNT_POINT" || rc=$?
if [ "$rc" -eq 3 ]; then
    echo "Snapshot saved, but some files could not be read (see above)" >&2
    notify normal "Snapshot saved, but some files could not be read. See: journalctl -u studip-backup"
elif [ "$rc" -ne 0 ]; then
    notify critical "Backup FAILED (restic exit code $rc). See: journalctl -u studip-backup"
    exit "$rc"
fi

# 4. Keep every snapshot. Automatic forget/prune is intentionally disabled so
# files deleted from Stud.IP remain recoverable from earlier snapshots.

notify normal "Backup complete"
echo "Backup complete at $(date)!"
