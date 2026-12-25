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
| `readme_panel.py` | Shows a folder's **README.md** rendered beside or above its files. Drag its edge to resize it, or all the way to hide it; the slim tab at the edge, **Shift+F9** or **Show README** in the right-click menu brings it back. Buttons open the file and switch between side and top |
| `tidy_menu.py` | Hides built-in entries (**Email…**, and **Create Link**, which is in the Links submenu) |
| `tab_shortcuts.py` | **Super+Ctrl+Down** moves the current tab into its own window |

## Install

Requires `nautilus-python` (Arch: `pacman -S nautilus-python`). `readme_panel.py`
also uses `python-mistune`; without it the README is shown as plain text.

```sh
./install.sh
nautilus -q   # restart Files
```

## Mirror and mount

For a Nextcloud that is both synced by the desktop client (*mirror*) and mounted with
`rclone mount` (*mount*). Nothing is hard-coded: the folders come from
`nextcloud.cfg`, and the rclone remote with the same server and user is found by itself.

Both are in the **Nextcloud** submenu of the right-click menu.

- **Switch to Mount**: adds the item to `.sync-exclude.lst`, moves the local copy to the
  trash and puts a link into the mount in its place. Paths stay valid.
- **Switch to Mirror**: removes both, and the client downloads the item again.

The client is closed for a moment and started again, so that it can't take the missing
copy for a deletion. Files that are only on this computer (e.g. an excluded `.git`) are
listed first, with the choice to cancel. `.sync-exclude.lst` is synced too, so another
computer that syncs the same folder stops updating the item as well.

Also without Files: `cloud-mode mount|mirror|status PATH...`. Requires the Nextcloud
client, rclone, `fuser` (psmisc), and zenity. `tests/cloud-mode.sh` tests it with the real
client and a throwaway server in Docker, separate from your own account.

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
