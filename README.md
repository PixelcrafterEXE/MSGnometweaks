# nautilus-extensions

Personal nautilus-python extensions for GNOME Files (tested on Nautilus 51).

| File | What it adds |
|---|---|
| `create_links.py` | **Create Symlink / Create Hard Link** on selected items; **Paste as Symlink / Paste as Hard Link** on the folder background (uses the Ctrl+C clipboard) |
| `hide_files.py` | **Hide / Unhide** via the folder's `.hidden` file (no renaming) |
| `folder_colors.py` | Row of round **folder color swatches** at the top of the right-click menu (sets `metadata::custom-icon`) |
| `open_terminal_here.py` | **Open Terminal Here** (Ptyxis) |
| `open_claude_here.py` | **Open Claude Code Here** (runs `claude` in Ptyxis, drops to a shell afterwards) |
| `tab_shortcuts.py` | **Super+Ctrl+Down** moves the current tab into its own window |

## Install

Requires `nautilus-python` (Arch: `pacman -S nautilus-python`).

```sh
./install.sh
nautilus -q   # restart Files
```

## Notes

- `folder_colors.py` hooks into Files' internal context-menu popover (the extension
  API only allows text items). It relies on Files internals: if a Files update
  changes them, the swatches simply stop appearing. Debug log:
  `~/.cache/nautilus-folder-colors.log` (set `DEBUG = False` to disable).
- The icons in `folder-colors/` are recolored copies of the Adwaita `folder.svg`
  icon (GNOME Project, CC BY-SA 3.0 / LGPL-3.0).
