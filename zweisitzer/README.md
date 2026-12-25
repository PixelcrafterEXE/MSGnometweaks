# Zweisitzer

*Zweisitzer* (German for two-seater) is a GNOME Shell extension that turns one PC into several desktops that are used **at the same time**. Each has its
own monitors, keyboard, mouse, sound output and login screen. One graphics card is enough.

Click the icon in the top bar, drag hardware from one desktop to another, and switch the desktop on.
The window is in German at the moment.

## Requirements

- GNOME 51 on Wayland, with GDM and systemd. Developed on Manjaro with an AMD graphics card; nothing else has been tried.
- At least two monitors, and a second keyboard and mouse
- Another user account for each further desktop. GNOME can't run the same account twice.
- Your account must be allowed to read input devices: `sudo usermod -aG input $USER`, then log in again.
  This lets every program you run read all keyboards and mice.
- Arch/Manjaro packages: `freerdp gnome-remote-desktop python-gobject libadwaita sdl3 ufw`, and to build: `base-devel wayland`

## Install

Download `zweisitzer@local.shell-extension.zip` from the [latest release](https://github.com/PixelcrafterEXE/zweisitzer/releases/latest) and run:

```sh
gnome-extensions install --force zweisitzer@local.shell-extension.zip      # then log out and back in
gnome-extensions enable zweisitzer@local
```

The package contains a helper compiled for 64-bit PCs (x86_64, glibc 2.38 or newer). To build it yourself, run `make install` instead of the first line.

Click the icon. The window offers the one-time setup, which asks for your password. [`extension/system/setup`](extension/system/setup)
shows what it does: it turns on GNOME's remote login service, blocks its port from the network (with ufw), allows
logging out extra desktops, and gives them a hidden placeholder screen so that games survive losing their monitor.

## How it works

1. GNOME releases a monitor for leasing (`monitors-for-lease`, a DRM lease). Windows and pointer can't go there any more.
2. `sdl-freerdp3` connects to GNOME's own remote login service on the same PC and shows the login screen, then the session.
3. `lease-shim.so` is preloaded into it. It takes the lease, so the picture goes straight to the monitor, and
   takes the assigned input devices away from the main desktop.

| Path | Purpose |
|---|---|
| `extension/extension.js` | icon in the top bar, places the window |
| `extension/window.py` | window with drag and drop |
| `extension/seats.py` | assignment, monitor layout, starting and stopping; also usable in a terminal |
| `extension/system/` | setup, removal and the parts that run with administrator rights |
| `helper/` | source of `lease-shim.so` |

Settings are in `~/.config/zweisitzer/`. `rdp.args` there contains a random password for the login service: keep it private.

## Limits

- The desktops share graphics card, processor and memory.
- The picture travels through RDP on the same PC. That costs some performance and may be visible in fast games.
- The main desktop always keeps one monitor, keyboard and mouse. Monitors change hands when a desktop is switched on.
- Several monitors for one extra desktop work in simulations, but haven't been tried on real hardware.
- The one-time setup and the removal script haven't been tried on a freshly installed PC yet. Please report problems.
- "Ausschalten und abmelden" ends all programs on that desktop without asking.
- It contains a compiled file and Python programs, so it probably can't be published on extensions.gnome.org as it is.

## Tests

`make check` tests layout, safeguards and the helper. `make check-shell` clicks through the icon and window in an invisible, separate GNOME desktop.

## Remove

```sh
sudo bash ~/.local/share/gnome-shell/extensions/zweisitzer@local/system/remove
gnome-extensions uninstall zweisitzer@local
```

## Licence

GPL-2.0-or-later, see [LICENSE](LICENSE). `helper/drm-lease-v1.xml` comes from wayland-protocols and has its own (MIT) licence.
