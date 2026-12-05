# Tiling Shell — Windows Snap fork

Fork of [domferr/tilingshell](https://github.com/domferr/tilingshell) (GPL-3.0),
based on release **18.0**. Installs as a separate extension:
`tilingshell-winsnap@local` ("Tiling Shell (Windows Snap)"). It shares the
original's settings schema, so disable the original when using this one.

## Changes

All changes are marked `[winsnap fork]` in the source.

**Windows-style Super+Arrow** (`src/components/tilingsystem/tilingManager.ts`, `_winSnap`):
uses fixed halves/quarters of the screen, independent of the selected layout.

| Current state | Super+↑ | Super+↓ | Super+← / → |
|---|---|---|---|
| Floating | Maximize | Minimize | Left/right half |
| Maximized | (next monitor) | Restore | Half; the window behind fills the other half |
| Half | Top quarter; window behind fills the bottom one | Bottom quarter; window behind fills the top one | Other half, swapping with its occupant; at the edge → next monitor |
| Top quarter | Maximize | Half | Other side (same row), swapping with its occupant |
| Bottom quarter | Half | Minimize | Other side (same row), swapping with its occupant |

**Maximized + Left/Right** (`src/extension.ts`): snaps straight to a half even
with auto-tiling enabled (upstream only unmaximizes).

**Wayland placement race** (`tilingManager.ts`, `_enforceRect`): resizes are
asynchronous on Wayland; a late unmaximize-restore or the centered initial
placement of a new window could override the snap (window half-width but
still centered). For 0.8 s after a snap the target rect is re-applied
(max. 4 times, stops as soon as the user grabs the window).

## Build & install

```sh
npm install
npm run build
npm run install:extension     # -> ~/.local/share/gnome-shell/extensions/tilingshell-winsnap@local
gnome-extensions disable tilingshell@ferrarodomenico.com
# log out and back in (Wayland), then:
gnome-extensions enable tilingshell-winsnap@local
```

## Updating from upstream

```sh
git fetch upstream --tags
git merge <new-release-tag>   # resolve conflicts in the [winsnap fork] blocks
```
