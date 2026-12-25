# Stud.IP backup

Backs up the files of all your Stud.IP courses with [restic](https://restic.net) every 12 hours, also
those that are deleted there later: no snapshot is ever removed.

It reads them from the mount of [studip-fuse](https://github.com/PixelcrafterEXE/studip-fuse) at `~/StudIP` and stores them in a
cloud with [rclone](https://rclone.org). Notifications tell you whether it worked.

It is written for one setup. Change these in `studip-backup.sh` for yours:

| Setting | Meaning |
|---|---|
| `https://e-learning.tuhh.de/...` | the address that tells if Stud.IP is reachable |
| `PASSWORD_FILE` | where rclone finds the password of the restic repository |
| `REPO` | the restic repository |
| `MOUNT_POINT` | needs a user service `studip-fuse.service` that mounts it |

Install with `./install.sh studip-backup` in the main folder.

```sh
sudo systemctl start studip-backup     # back up now
journalctl -u studip-backup            # what happened
```
