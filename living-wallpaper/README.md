# Living Wallpaper

A GNOME Shell extension that animates the exhaust and the smoke of one particular
rocket launch photo. It repaints only those regions, and stands still whenever nobody
can see them: behind windows, in the overview, on battery, in the Power Saver mode, and
after two minutes without input.

It is made for a single picture. Set the photo as the background with the file name in
`WALLPAPER` at the top of `extension.js`; with any other background it does nothing.
Frame rate, speed and idle time are there too.

| File | Purpose |
|---|---|
| `extension.js` | shaders, and when to pause |
| `flame.png`, `smoke-*.png` | the moving regions, cut from the photo. Alpha says where things move |

For GNOME 51. Install with `./install.sh wallpaper` in the main folder.

The regions are cut from a photo by somebody else and are not covered by the license of
the code.
