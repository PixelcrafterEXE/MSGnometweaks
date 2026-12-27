<div align="center">

# MSGnometweaks

**Tweaks that make GNOME work the way I want it to**

README files next to your files, Windows-style window snapping, tabs for every application,
and several people on one PC.

![GNOME 51](https://img.shields.io/badge/GNOME-51-4a86cf?logo=gnome&logoColor=white)
![Wayland](https://img.shields.io/badge/Wayland-only-ffbc00?logo=wayland&logoColor=white)
![Arch Linux](https://img.shields.io/badge/tested_on-Manjaro-35bfa4?logo=manjaro&logoColor=white)

</div>

## Install

```sh
git clone https://github.com/PixelcrafterEXE/MSGnometweaks
cd MSGnometweaks
./install.sh
```

The installer shows a menu, and says at the end what is left to do, such as logging out. Every part works without the others, only `cloud` brings `files` with it.

| Part | What you get | Needs administrator rights |
|---|---|:-:|
| [`files`](#files) | README panel, folder colors, zip files as folders, and more for the Files app | |
| [`cloud`](nautilus-extensions/README.md#mirror-and-mount) | connects a Nextcloud: sign in, choose the folders to sync, mount the rest | |
| [`tiling`](#tiling-and-tabs) | <kbd>Super</kbd>+arrow keys, tabs for every application | |
| [`corners`](window-corners) | the round corners of a window become square where it touches another one or the screen edge | |
| [`gestures`](touchpad-gestures) | three-finger gestures for windows and the overview | |
| [`app-hider`](app-hider) | hides applications from the app grid | |
| [`pinned`](pinned-in-grid/extension.js) | apps in the dock stay in the app grid too | |
| [`url-search`](url-search/extension.js) | a web address in the search of the overview opens in Firefox, instead of finding programs | |
| [`rotation-lock`](rotation-lock/extension.js) | a rotation lock in the quick settings of a convertible, that also keeps the keyboard on when it is folded | python; a udev rule, which the installer tells |
| [`calendar`](calendar-widgets) | widgets in the calendar menu: agenda, music, weather map, photos, departures, canteens, home. Lyrics in the top bar, see-through menus | |
| [`tailscale`](tailscale-vpn/extension.js) | Tailscale as an entry in the VPN menu of the quick settings | once, to allow switching it |
| [`casting`](casting) | the screen, a window or the sound on Chromecast and DLNA devices | |
| [`zweisitzer`](#zweisitzer) | several desktops at the same time on one PC | for its setup |
| [`wallpaper`](#living-wallpaper) | a wallpaper with moving fire and smoke | |
| [`studip-backup`](studip-backup) | a backup of your Stud.IP courses, twice a day | ✓ |
| [`nextcloud-sidebar`](nextcloud-sidebar) | removes Nextcloud from the sidebar of Files | ✓ |
| [`firefox-tabs`](firefox-tabs) | tabs of Firefox become windows, for the tabs of Tiling Shell | ✓ |

```sh
./install.sh files tiling         # only these
./install.sh --all                # all that need no administrator rights and no answers
./install.sh --dry-run --all      # only show what would be done
./install.sh --uninstall files    # remove again
```

There are no numbered versions: `main` is always the current one. To update, run `git pull` and the installer again.

<details>
<summary><b>Packages to install first</b> (Arch, Manjaro)</summary>

| Part | Packages |
|---|---|
| `files` | `nautilus-python python-mistune gcc glib2 fuse-zip psmisc` |
| `cloud` | those of `files`, `nextcloud-client rclone fuse3 psmisc zenity` |
| `tiling` | `npm glib2 python-gobject` |
| `gestures` | `npm glib2` |
| `app-hider` | `glib2 gettext` |
| `calendar` | `gjs glib2 libsecret evolution-data-server` |
| `tailscale` | `tailscale` |
| `casting` | `rust pkgconf gettext glib2 libpulse gst-plugins-base gst-plugins-good gst-plugins-bad gst-plugins-ugly gst-libav gst-plugin-pipewire` |
| `zweisitzer` | `freerdp gnome-remote-desktop python-gobject libadwaita sdl3 ufw base-devel wayland` |
| `studip-backup` | `restic rclone`, and `studip-fuse` from the AUR |

</details>

## Files

Extensions for the GNOME file manager.

**README panel.** Shows the README of a folder beside or above its files. Drag
its edge to resize it, or all the way to hide it. The slim tab at the edge or <kbd>Shift</kbd>+<kbd>F9</kbd>
brings it back. It remembers size and position, and never loads images from the internet.

<img src="docs/readme.gif" width="840" alt="The README panel in Files is resized, dragged to the edge to hide it, opened again, and moved above the files">

**Folder colors.** One click in the right-click menu:

<img src="docs/colors.gif" width="840" alt="Two folders are colored from the right-click menu">

**Zip files open like folders.** A double-click mounts the zip and shows it in Files. Changes are written back into it,
and it is unmounted when nothing uses it any more.

**Also in the right-click menu:** symbolic and hard links, hide without renaming, open a terminal or Claude Code here,
and switch a Nextcloud folder between a synced copy and the cloud only. Moving files from a mounted cloud into its synced folder happens on the server. Entries that are only in the way are removed.

[More about the Files extensions →](nautilus-extensions)

## Tiling and tabs

A fork of [Tiling Shell](https://github.com/domferr/tilingshell) that snaps windows like Windows does.
The window behind fills the space that becomes free.

<img src="docs/tiling.gif" width="800" alt="Three windows are arranged in quarters with Super and the arrow keys">

Any window can become a tab of another one, across applications. A group moves and snaps as one window.
Browser tabs show the icon of the web page.

<img src="docs/tabs.gif" width="800" alt="Three windows of different applications are joined into one window with tabs">

| Keys | |
|---|---|
| <kbd>Super</kbd>+arrow | move to the next zone, maximize, minimize |
| <kbd>Shift</kbd>+<kbd>Super</kbd>+arrow | expand into the next zone |
| <kbd>Super</kbd>+<kbd>G</kbd> | move into the window behind, as a tab |
| <kbd>Super</kbd>+<kbd>Ctrl</kbd>+<kbd>Page Up</kbd> / <kbd>Page Down</kbd> | previous or next tab |
| <kbd>Super</kbd>+<kbd>Ctrl</kbd>+arrow | move the tab into the window next to it |

Turn off the original Tiling Shell while you use this one, they share their settings.

[All changes to the original →](tilingshell-winsnap/FORK.md)

## Touchpad gestures and App Hider

Two extensions by others that belong to my setup. They are submodules that follow the original repositories, together with my settings:

- [**Touchpad Gesture Customization**](touchpad-gestures): three fingers sideways switch windows, up and down open the overview.
- [**App Hider**](app-hider): hides applications from the app grid.

Settings that you already have for them are kept.

## Casting

Shows the whole screen, a window or the sound of the computer on another device, from the quick settings.
Works with Chromecast, and with DLNA (UPnP) devices such as TVs, AV receivers and Sonos speakers.
A fork of [GNOME Shell Cast](https://github.com/omid/gnome-shell-cast) by Omid Rad, which brings Chromecast. DLNA is new.

[Devices, limits and AirPlay →](casting)

## Zweisitzer

German for *two-seater*: several people use one PC at the same time, each with their own monitor, keyboard, mouse, sound and
account. One graphics card is enough. Drag the hardware to a desktop and switch it on.

<img src="docs/zwei.gif" width="840" alt="Two monitors side by side. In the enlarged Zweisitzer window, the second monitor, keyboard, mouse and headphones are dragged to Desktop 2. It is switched on, its monitor shows a login form, and then both desktops are used at the same time, each with its own pointer">

<sub>Put together from recordings of two virtual desktops.</sub>

It needs a second monitor and a setup with administrator rights.

[Requirements, setup and limits →](zweisitzer)

## Living Wallpaper

<img src="docs/wallpaper.gif" width="640" alt="Fire and smoke move in a photo of a rocket launch">

Animates the fire and smoke of one particular photo, and pauses whenever nobody can see it. The photo is included: ["NASA Crew-6 Mission"](https://www.flickr.com/photos/spacex/52723746397/) by [SpaceX](https://www.flickr.com/photos/spacex/), [CC BY-NC 2.0](https://creativecommons.org/licenses/by-nc/2.0/).

[Settings →](living-wallpaper)

## Stud.IP backup

Saves the files of all your Stud.IP courses with restic every 12 hours, and keeps those that are deleted from Stud.IP. It
reads them from [studip-fuse](https://github.com/PixelcrafterEXE/studip-fuse), which shows the courses as a folder: a submodule with
my fork of the project by Niko Fink. The installer uses its AUR package.
It is written for my own setup, so read its settings first.

[Settings →](studip-backup)

## Good to know

- Made for GNOME 51. The Files extensions and Tiling Shell rely on internals of GNOME, so an update can break them until they are adapted.
- The full history of the former separate repositories is in this one.

## Licenses

| Folder | License |
|---|---|
| `tilingshell-winsnap` | [GPL-3.0](tilingshell-winsnap/LICENSE), based on Tiling Shell by Domenico Ferraro |
| `touchpad-gestures` | submodule, GPL-3.0, by HieuTNg |
| `app-hider` | submodule, GPL-2.0, by LynithDev |
| `studip-fuse` | submodule, GPL-3.0, by Niko Fink, my fork |
| `casting` | [MIT](casting/LICENSE), based on GNOME Shell Cast by Omid Rad; parts are [BSD-3-Clause](casting/NOTICE) |
| `zweisitzer` | [GPL-2.0](zweisitzer/LICENSE) |
| `nautilus-extensions/folder-colors` | recolored icons of the GNOME Project, CC BY-SA 3.0 or LGPL-3.0 |
| `living-wallpaper/*.jpg`, `*.png`, `docs/wallpaper.gif` | a photo by SpaceX and adaptations of it, [CC BY-NC 2.0](living-wallpaper/README.md#photo): with credit, not for commercial purposes |
| everything else | [GPL-3.0](LICENSE) or later |
