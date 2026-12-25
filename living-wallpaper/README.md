# Living Wallpaper

A GNOME Shell extension that animates the exhaust and the smoke of one particular
rocket launch photo. It repaints only those regions, and stands still whenever nobody
can see them: behind windows, in the overview, on battery, in the Power Saver mode, and
after two minutes without input.

It is made for a single picture, which is included. The installer copies it to
`~/.local/share/backgrounds` and shows the command that sets it as the background; with any
other background the extension does nothing. The file name, frame rate, speed and idle time
are at the top of `extension.js`.

| File | Purpose |
|---|---|
| `extension.js` | shaders, and when to pause |
| `2026-07-16-….jpg` | the photo |
| `flame.png`, `smoke-*.png` | the moving regions, cut from the photo. Alpha says where things move |

For GNOME 51. Install with `./install.sh wallpaper` in the main folder.

The photo is by somebody else, its author and license are not known here. It and the regions
cut from it are not covered by any license of this repository.
