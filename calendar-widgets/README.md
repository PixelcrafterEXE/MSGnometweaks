# Calendar widgets

Widgets around the calendar of GNOME, lyrics in the top bar, and see-through menus.

- **Today and week** below the calendar, in the colors of your calendars. Tags and important events are marked. Days with events have dots.
- **To-dos** in the same card. Check them off or add new ones. Both come from the accounts in Settings → Online Accounts, such as Nextcloud, and sync back.
- **Music** with a progress bar that you can drag. Point at it for half a second to see the cover large. With several players there is one at a time, with dots to change between them. Octo and Spotify can move the music to another device, and a heart makes the song a favourite there. What Octo or Spotify plays on another device, such as your phone, shows up too, with its lyrics.
- **Lyrics** that run through the left of the top bar in time with the song, for the [Octo](https://github.com/winters27/octo-player) player and Spotify. A button beside the song turns them on and off. Click them to see all lines and the controls of the player; a click on a line goes there.
- Point at an **event** of the agenda to see its place, notes, calendar and people, and to open its link.
- **Weather**. Point at it, and it unfolds a live map with rain, planes, buses and S-Bahn trains. Drag it to look elsewhere, scroll to zoom, and choose a time with the handle below; it starts over when the menu closes. When the columns are evened out and there is room left in its column, a part of the map stays open.
  The place comes from the location service of GNOME (Settings → Privacy & Security → Location), or choose a town.
- **Photos** of an [Immich](https://immich.app) album, on the lock screen too if you like, between the clock and the login, in place of the picture of the user. Swipe to the sides to see another one: with two fingers on the touchpad, on the touchscreen, or with the mouse.
- **Departures** of the stations around you, or of those that you choose. Without stations nearby there is no card.
- **Canteens** of [OpenMensa](https://openmensa.org), with a filter for the dishes.
- **Home Assistant**: cards of your dashboards, which you fetch and choose in the preferences, and devices of your rooms. It can hide outside of your home network. The auto-entities card and the cover wall of Music Assistant work too, other cards that have code of their own only in Home Assistant itself. They show changes at once, over the live connection of Home Assistant.

The columns and the order can be changed in the preferences, under Layout. Widgets can also move to emptier columns by themselves, so that the menu stays low. By default, photo and weather sit below the notifications, and the photo hides rather than being cropped to a thin strip. Without notifications their pane goes away, and the menu gets narrower.

Weather, departures, canteens and the first photo are loaded after the login and kept up to date in the background, every 15 minutes at most. On battery, the map and what plays on other devices are asked for less often, and the lyrics glide from line to line instead of running. So the menu opens complete, and nothing changes its column while it is open.

```sh
./install.sh calendar                             # install, or update without a logout
gnome-extensions prefs calendar-widgets@local     # choose place, album, rooms and so on
```

The first time, the shell has to find the extension: log out and back in, or press Alt+F2, enter `lg` and paste the last line of `load.js`. `reload.sh` switches to the installed version by hand.

## Connecting

| | Needs |
|---|---|
| Immich | an API key with `album.read`, `asset.read` and `asset.view` |
| Home Assistant | a long-lived access token of an administrator |
| Octo Connect | your Octo server (2026.12.18 or newer) and sign-in. It plays on devices that run Octo, not on Chromecast or DLNA |
| Spotify Connect | Premium, and an app of your own from the [Spotify dashboard](https://developer.spotify.com/dashboard) with the redirect URI `http://127.0.0.1:8898/callback` |

Keys and passwords are kept in the keyring of GNOME, and are only sent to the service that they belong to. A widget hides while its server can't be reached.

## What is asked online

| Service | Gets |
|---|---|
| GeoClue, the location service of the system | nothing from here, but it may send Wi-Fi networks nearby to its own provider to find the place |
| [Open-Meteo](https://open-meteo.com) | the place of the weather |
| [Bright Sky](https://brightsky.dev), [DWD](https://www.dwd.de) or [RainViewer](https://www.rainviewer.com), [OpenStreetMap](https://www.openstreetmap.org/copyright), [adsb.lol](https://adsb.lol) | the area of the map. The rain is loaded every 10 minutes while you are at the computer, the planes every 5 minutes, to show where they were |
| [Material Design Icons](https://pictogrammers.com/library/mdi/) at jsDelivr | the names of the icons of your devices in Home Assistant, once each |
| [Transitous](https://transitous.org) | that area too, and your place or stations for the departures |
| [OpenMensa](https://openmensa.org) | the canteens that you choose |
| [LRCLIB](https://lrclib.net) | title, artist and album of the songs in Octo and Spotify |

Each can be turned off in the preferences. Buses and trains on the map are placed by timetable and delay, not by GPS.

## Files

`extension.js` only loads the current version from `live/`, which `install-live.sh` fills from `src/`. `tasks-helper.js` reads the calendars and runs as a process of its own.
