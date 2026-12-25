# Living Wallpaper

A GNOME Shell extension that animates the exhaust and the smoke of one particular
rocket launch photo. It repaints only those regions, and stands still whenever nobody
can see them: behind windows, in the overview, and after two minutes without input. On
battery and in the Power Saver mode it shows just the photo.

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

## Photo

["NASA Crew-6 Mission"](https://www.flickr.com/photos/spacex/52723746397/) by [SpaceX](https://www.flickr.com/photos/spacex/), [CC BY-NC 2.0](https://creativecommons.org/licenses/by-nc/2.0/).

The photo is unchanged. `flame.png` and `smoke-*.png` are adapted from it (scaled, cut out, with a mask
in the alpha channel), and so is the recording `docs/wallpaper.gif` (animated). They are under the same
license: share them with this credit, and not for commercial purposes.
