# nautilus-extensions

Personal nautilus-python extensions for GNOME Files (tested on Nautilus 51).

| File | What it adds |
|---|---|
| `create_links.py` | **Links** submenu with **Create Link / Create Symlink / Create Hard Link** on selected items; **Paste as Symlink / Paste as Hard Link** on the folder background (uses the Ctrl+C clipboard) |
| `hide_files.py` | **Hide / Unhide** via the folder's `.hidden` file (no renaming) |
| `folder_colors.py` | Row of round **folder color swatches** at the top of the right-click menu (sets `metadata::custom-icon`) |
| `open_terminal_here.py` | **Open Terminal Here** (Ptyxis) |
| `open_claude_here.py` | **Open Claude Code Here** (runs `claude` in Ptyxis, drops to a shell afterwards) |
| `cloud_mode.py` | **Switch to Mount / Switch to Mirror**: cloud only, or a synced copy (see below) |
| `cloud_move.py` | Moving something from the mount into a synced folder happens **on the server**, without downloading and uploading it again (see below) |
| `readme_panel.py` | Shows a folder's **README.md** rendered beside or above its files. Drag its edge to resize it, or all the way to hide it; the slim tab at the edge or **Shift+F9** brings it back. Buttons open the file and switch between side and top |
| `tidy_menu.py` | Hides built-in entries (**Email…**, and **Create Link**, which is in the Links submenu) |
| `tab_shortcuts.py` | **Super+Ctrl+Down** moves the current tab into its own window |

## Install

Requires `nautilus-python` (Arch: `pacman -S nautilus-python`). `readme_panel.py`
also uses `python-mistune`; without it the README is shown as plain text.

```sh
./install.sh
nautilus -q   # restart Files
```

## Zip files as folders

A double-click on a zip mounts it with `fuse-zip` in `~/.ZipMounts` and opens it in Files, without unpacking it.
It is unmounted about 15 seconds after the last tab that shows it is closed and no program uses it any more.
**The mount is writable**: what you change, add or delete there changes the zip itself, when it is unmounted. For read-only
mounts, add `-r` to the `fuse-zip` line in `bin/zip-mount`.

The installer makes this the default for zip files the first time. To go back, choose another application in
*Open With*; a later update keeps your choice. Requires `fuse-zip` and `fuser` (psmisc).
`tests/zip-mount.sh` tests it.

## Mirror and mount

For a Nextcloud that is both synced by the desktop client (*mirror*) and mounted with
`rclone mount` (*mount*). Nothing is hard-coded: the folders come from
`nextcloud.cfg`, and the rclone remote with the same server and user is found by itself.

Both are in the **Nextcloud** submenu of the right-click menu.

- **Switch to Mount**: adds the item to `.sync-exclude.lst`, moves the local copy to the
  trash and puts a link into the mount in its place. Paths stay valid.
- **Switch to Mirror**: removes both, and the client downloads the item again.

Everything at the top of a synced folder is one or the other. What was left out in a different way (*Choose what to sync*
in the client, or a line in `.sync-exclude.lst`) has no link yet: Files makes the
missing ones when it starts, and so does `cloud-mode link`.

**Moving** from the mount into a synced folder (cut and paste, **Move to…**, or dragging with Shift) is done by the server, and
the client downloads the result, usually within seconds. Without this, Files downloads everything and the client uploads it again.
Items that the client would not sync, and moves while it is not running, are copied as usual. Undo copies too. This needs
a C compiler when installing: Files moves in the background, where Python can't be used (`src/cloud-move.c`).

For the switch, the client is closed for a moment and started again, so that it can't take the missing
copy for a deletion. Files that are only on this computer (e.g. an excluded `.git`) are
listed first, with the choice to cancel. `.sync-exclude.lst` is synced too, so another
computer that syncs the same folder stops updating the item as well.

**Setting it up**: `./install.sh cloud` in the repository, or `cloud-mode setup`, asks for everything in the terminal:

1. You sign in to your Nextcloud in the browser. It makes a password for this computer only, which
   you can revoke in the security settings of your account. One that is in rclone already can be used too.
2. You choose the folder for the mount, which shows the whole cloud (rclone, as a systemd user service).
3. You choose the folders to sync and where they go on this computer. It checks the free space, and asks before it
   merges with a folder that has something in it.
4. It shows a summary, and changes nothing before you agree. If you don't, it also revokes the new password.

Run it again to add more folders. The client is closed for a moment while its folders are added; the previous
configuration is kept as `nextcloud.cfg.before-setup`. The password is stored by rclone in `rclone.conf`
(only obscured, but readable by you only) and by the client in the keyring.

Also without Files: `cloud-mode mount|mirror|status PATH...`. Requires the Nextcloud
client, rclone, `fuser` (psmisc), and zenity. `tests/cloud-mode.sh` tests it with the real
client and a throwaway server in Docker, separate from your own account, and `tests/cloud-setup.sh` the setup.

## Notes

- `folder_colors.py` hooks into Files' internal context-menu popover (the extension
  API only allows text items). It relies on Files internals: if a Files update
  changes them, the swatches simply stop appearing. Debug log:
  `~/.cache/nautilus-folder-colors.log` (set `DEBUG = False` to disable).
- `readme_panel.py` wraps the file list of each tab, so it relies on Files internals
  too: if they change, the panel stops appearing. GIFs play while they are visible. Images from the internet are shown
  as links and never loaded. Layout and size are kept in
  `~/.config/nautilus-readme-panel.json`.
- The icons in `folder-colors/` are recolored copies of the Adwaita `folder.svg`
  icon (GNOME Project, CC BY-SA 3.0 / LGPL-3.0).
