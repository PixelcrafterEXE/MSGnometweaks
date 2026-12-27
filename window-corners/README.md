# Window Corners

A round corner of a window becomes square while it touches another window or the edge of the screen, the top bar or a dock.
The other corners of the window stay round, and it is round again when the windows move apart.

- Touching means that the edges meet, with a tolerance of 2 pixels. With a gap between the windows, or above the middle of another window, corners stay round.
- Applications draw the round corners themselves. The extension covers a corner with a small patch in the colors next to it, and finds its radius by itself (up to about 26 pixels). Windows that are square already do not change.
- In the overview, windows look as they do on the desktop.
- Windows with a transparent background can keep a very faint line where the round corner was. With a scale like 125 %, the outermost pixel of a filled corner can be slightly softer than the rest of the edge.

There are no settings.
