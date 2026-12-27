# Tiling Shell — Windows Snap fork

Fork of [domferr/tilingshell](https://github.com/domferr/tilingshell) (GPL-3.0),
based on release **18.0**. Installs as a separate extension:
`tilingshell-winsnap@local` ("MSGnometweaks: Tiling Shell (Windows Snap)"). It shares the
original's settings schema, so disable the original when using this one.

## Changes

All changes are marked `[winsnap fork]` in the source.

**Windows-style Super+Arrow** (`src/components/tilingsystem/zoneMoves.ts` for the
rules, `_winSnap` in `tilingManager.ts`): moves the window through the zones of the
layout that is selected in the status bar.

- ←/→ to the zones next to it, swapping with a window there. At the outer edge it
  grows along the edge into the neighbouring zones, then goes to the next monitor.
- ↑/↓ leaves the zones on the other side (the window behind fills them), or grows if
  it has only one: top, top + bottom, bottom. Then ↑ maximizes, ↓ minimizes.

With the layout of four quarters:

| Current state | Super+↑ | Super+↓ | Super+← / → |
|---|---|---|---|
| Floating | Maximize | Minimize | Left/right half |
| Maximized | (next monitor) | Restore | Half; the window behind fills the other half |
| Half | Top quarter; window behind fills the bottom one | Bottom quarter; window behind fills the top one | Other half, swapping with its occupant; at the edge → next monitor |
| Top quarter | Maximize | Half | Other side (same row), swapping with its occupant; at the edge → half |
| Bottom quarter | Half | Minimize | Other side (same row), swapping with its occupant; at the edge → half |

**Shift+Super+Arrow** (`expand` in `zoneMoves.ts`) expands the window into the next
zones in that direction and keeps the ones it has. It replaces GNOME's shortcuts for
moving a window to another monitor.

**Layout editor** (`src/components/editor/snapping.ts`): the edges snap to halves,
thirds and quarters of the screen, to the edges of other zones, and to the middle and
thirds of the space that they divide (↔). A line shows it. Hold Shift to place them
anywhere. The size of the zones is shown in percent too.
A floating toolbar (`editorToolbar.ts`), which can be dragged away, has the tools:
split side by side, split into top and bottom (Ctrl), delete (right click), snapping
(Shift), all layouts, discard (Esc) and save (Enter). Its tooltips replace the
tutorial.

**Alt+Tab** shows windows only. The entry for all tiled windows at once
(`override-alt-tab`) is off by default.

**Ctrl+Super+Arrow** (`src/components/tabs/tabManager.ts`, `moveIntoNeighbour`)
moves the current tab, with its tab group, into the window next to it in that
direction. If there is none (a window behind does not count), it pops out into a new
window on that side (`popOutTab`); a maximized window, or a half for ↑/↓, makes room.
Nothing happens at the edge of the screen or if it is the only tab. If the last tab
of a snapped window joins the one next to it, that one grows into the freed place,
unless there is another window (`expandInto`).

**Maximized + Left/Right** (`src/extension.ts`): snaps straight to a half even
with auto-tiling enabled (upstream only unmaximizes).

**Wayland placement race** (`tilingManager.ts`, `_enforceRect`): resizes are
asynchronous on Wayland; a late unmaximize-restore or the centered initial
placement of a new window could override the snap (window half-width but
still centered). For 0.8 s after a snap the target rect is re-applied
(max. 4 times, stops as soon as the user grabs the window).

**Tabs for every application** (`src/components/tabs/`): windows of any
application can be grouped into tabs, with a tab bar drawn by the shell above
the window. A group is tiled, maximized and moved as a single window; its hidden
tabs are minimized windows.

| Action | How |
|---|---|
| Group windows | Drag a window onto another one and hold it still until it is highlighted (half a second; release earlier to just move it), or Super+G to move into the window behind, which keeps its place and size |
| New tab | `+`, Super+T, or the application's own shortcut (e.g. Ctrl+T) |
| Open an application as a tab | Drag its icon from the dock onto a tab bar. The new tab stays in the background. If the application can have only one window, that one is moved there. Shift + click, or a middle click, on an icon that is not shown as running opens the application as a tab of the current window and switches to it |
| Switch tab | Click, scroll on the bar (on a touchpad the highlight and the windows follow the fingers, and can be held between two tabs), Super+Ctrl+PageUp/PageDown; Ctrl+Tab and Ctrl+PageUp/PageDown in applications with their own tabs |
| Go to the n-th tab | Ctrl+1…9; hold Ctrl to see the numbers |
| Close tab | `×` or middle click, and the tab on its left takes over; the pinch of the extension Touchpad Gesture Customization (`pinchGesture.ts`) |
| Close all the tabs | Right click on the icon in the dock |
| See all the tabs of a window | The grid button of the bar, or push the pointer into the top right corner of the screen |
| Tab groups (named, colored, collapsible) | Hold a dragged tab over the middle of another one until it is highlighted, or right click on a tab; click a group's name to collapse it, right click it for more. In the overview of the tabs: right click on a tab, or click a group's name |
| Group windows in the overview | Drop a window onto another one |
| Arrange tabs in the overview of tabs | Shift + click (or Ctrl + click) selects tabs. Drag them onto the middle of a tab to group them, onto a tab group to join it, between two tabs to reorder, to the empty space to leave the group, or onto another window (shown at the bottom, or visible next to the overview) to move them there. Ctrl+G groups the selection, Ctrl+W closes it |
| Drop a file into another tab | Drag it onto the tab and wait until its window is shown (`fileDrag.ts`), then go on into the window |
| Select several tabs | Ctrl + click adds one, Shift + click a range. Then drag them together, group them with Ctrl+G, close them with Ctrl+W, or right click for more |
| Reorder / move to another group / detach | Drag the tab, the others move aside to show where it will be. At the edge of a tab group, the half of the place nearer to it means inside of it (the tab gets its color), the other half outside. Out of the bar, the window itself is shown where it will be; Super+Shift+G detaches too |

New windows become tabs of the window they were opened from (the one with the focus),
whatever application they belong to: links, files, commands in a terminal. Those
launched from the shell (dock, application grid, search), with a system shortcut, at
login, or with Ctrl+N (Ctrl+Shift+N in terminals) are separate windows.

An empty tab of Chromium that the user did not open comes from an extension, such as
Claude: it goes to the right of the other Chromium tabs, in the background
(`isEmptyChromiumTab`).

A group is a single window in the overview (`overviewGroups.ts`), with its tab bar.
It is a single entry in Alt+Tab and in Dash to Dock (`dockGroups.ts`), where
a group of different applications gets one icon with a slice for each of them. Hover
that icon in the dock to see its tabs.

*Replacing the tabs of the applications.* A shell extension can't switch off a
feature inside another program. It catches the tab shortcuts of the applications
listed in the `native-tab-apps` setting (`application id=shortcut`) before they
get them, and shows the new windows of these applications as tabs (this includes
Ctrl+N; see "Open new windows as tabs" in the preferences).
Any window that is opened from another one of the same application becomes a tab.
Reminders and tools stay windows: those without the name of the application in the
title, if its other windows have it, and those that do not accept the size of the
tabs.

It also changes the configuration of some applications ("Configure the
applications" in the preferences, `appConfigurator.ts`). Restart them to apply:

- Firefox: a marked block in the `user.js` of every profile. Links open windows
  and the tab strip is hidden (the sidebar button shows it).
  Tabs that are opened anyway, e.g. with `--new-tab`, are moved into windows by
  [`firefox-tabs`](../firefox-tabs), which is installed separately.
- Chromium: a small extension that turns every new tab into a window, loaded by
  `~/.config/chromium-flags.conf`. The strip can't be hidden, so the tab bar covers
  it (`ownTabStrip.ts`). Popups become tabs too, since they can't be told apart.
  The tabs of a tab group (e.g. those of the Claude extension) have to share a
  window: a toolbar button, to be pinned once, shows their number and lists them
  (`chromiumExtension.ts`).
  `userChrome.css` hides the buttons and menu items that would open an
  invisible tab.
- Ptyxis: tab shortcuts removed, session (and its old tabs) not restored. A D-Bus
  service in `~/.local/share/dbus-1/services` starts it with its title bar hidden
  (a GLib resource overlay, made from the installed version at every start). It
  needs `gresource`, and does not apply to `ptyxis` started by hand from a shell
  when it is not running yet.

The original values are saved first and written back when the option is turned
off. Turn it off *before* uninstalling: disabling the extension is not enough,
since GNOME does that at every screen lock.

- Thunderbird: the add-on No tabs (`resources/addons`, MIT license) is installed in
  its profiles and enabled at the next start; it hides the tab bar. Messages open in
  their own window. GIMP and OnlyOffice: one window
  for each image or document. The last two are configured only while they are not
  running, since they write their settings when they are closed.
- OnlyOffice: told to use the title bar of the system, which `appTitleBars.ts` then
  removes with `xprop`, because it can't hide its own buttons. This is done once it
  is closed. Ctrl+W, which it lacks, is handled by the shell.
- Obsidian: a small plugin (`resources/addons/obsidian`) is added to the vaults that
  allow community plugins, once Obsidian is closed. It opens every tab in its own
  window and hides the tab strip and the window buttons. A synchronized vault takes
  it to other computers, where it does nothing. The windows belong to the first one:
  closing that one closes them all.
- Files: an add-on (`resources/addons/nautilus`) goes back and forward with a
  two-finger swipe, like browsers do. It needs the package nautilus-python, and Files
  has to be restarted (`nautilus -q`). It also turns new tabs of Files, e.g. from a
  middle click, into tabs of this extension: Files hides its own ones in narrow windows.
- Not changed: applications whose tabs are parts of one window (VS Code,
  Krita, FreeCAD, Arduino IDE...). Without tabs there would be no way to reach
  the other documents. Tor Browser is left alone, for the sake of anonymity.

**Icons of web pages** (`favicons.ts`): the tabs of Firefox, Chromium, Chrome, Brave and
Vivaldi have the icon of the page, with an outline in the colors of the
browser that follows its shape. The shell
knows only the title of a window, so a helper (`resources/addons/favicons`) looks for the
page with this title that was visited last, in the history and icon databases of the
browser. It works with copies in memory, since the browsers lock them, writes nothing
and does not use the network. It needs Python with PyGObject. Private windows, pages that
are not in the history and browsers from Flatpak or Snap keep the icon of the browser.
Chromium saves its history every 10 seconds, so the icon of a new page can take that long.
While a page is loaded, the tab keeps the icon it had.
Can be turned off in the preferences ("Show the icons of web pages").

**Closed browser tabs**: for a minute after one was closed, Ctrl+Shift+T brings it back
from any application, in the window where it was. The shell focuses a window of the
browser and types the shortcut there (`closedTabs.ts`), since only the browser knows
the address. During that time a terminal doesn't get this shortcut.

**Sharp corners**: a corner that touches another window or the edge of the screen is
not round, the other corners of the window stay round. The top ones belong to the tab bar. The bottom ones are drawn by the
application: `sharpCorners.ts` shows a part of the same window behind them.

**Window decorations**: every window gets a tab bar with the window buttons, and
the applications do not draw theirs ("Hide the window buttons of the
applications"). There is only one system setting for that (`button-layout`), so
it is changed while the extension is enabled and restored when it is disabled.
Dialogs have no tab bar, hence no close button: use Esc or Alt+F4. A title row is
shown above the tabs only for applications without a title bar of their own.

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

**Updating without a logout**: `npm run build && npm run install:live` installs
the build into its own folder, `npm run reload` switches the running shell to it.
The shell never loads the same file twice, so `resources/live/extension.js` stays
the same and loads the current version. It has to be loaded once, by a logout.
To see the state of all the tabs: `gdbus call --session --dest org.gnome.Shell
--object-path /org/gnome/Shell/Extensions/TilingShell --method
org.gnome.Shell.Extensions.TilingShell.getTabGroups`.
