# Casting

Shows the whole screen, a window or the sound of the computer on another device, from the quick settings or the top bar.
Choose the place in the preferences.

| Device | Screen and windows | Sound | Delay |
|---|:-:|:-:|---|
| Chromecast, Google TV | ✓ | ✓ | below a second |
| Google/Nest speakers, cast groups | | ✓ | some seconds |
| DLNA/UPnP TVs that play MPEG transport streams | ✓ | ✓ | some seconds, the TV buffers |
| DLNA/UPnP speakers and AV receivers, Sonos | | ✓ | some seconds |
| AirPlay | | | [not supported yet](#airplay) |

DLNA devices carry a tag in the menu. A TV that speaks both is listed once, as a Chromecast.

## Install

In the main folder of this repository:

```sh
./install.sh casting                   # then log out and back in
gnome-extensions enable casting@local
```

This compiles the daemon, which takes some minutes the first time. DLNA devices fetch the stream from your computer, so a
firewall has to allow TCP ports 47300 to 47309 from your network. With ufw:

```sh
sudo ufw allow from 192.168.0.0/16 to any port 47300:47309 proto tcp
```

If something does not work: [TROUBLESHOOTING.md](TROUBLESHOOTING.md)

## DLNA

- The screen is sent in Full HD with borders where the shape differs, unless you set another resolution.
- The stream has an address that can't be guessed, and is not encrypted.
- A Sonos stereo pair is one device. Rooms that are grouped in the Sonos app play together.
- The renderer of your own computer (Rygel) is left out, because it would play what it records.
- It was tested with Rygel as the receiver. Sonos speakers are found and read correctly, but playing on them, and on a real
  TV, has not been tried yet.

## AirPlay

Looked into, not included. Sound can be done, the screen can't in a sensible way:

- **Sound** (AirPlay 1, "RAOP"): PipeWire has it already. With the Arch package `pipewire-zeroconf`, `pactl load-module
  module-raop-discover` should add AirPlay speakers as sound outputs, if they accept unencrypted or RSA streams (`et=0` or
  `et=1` in what they announce). Sonos speakers announce `et=0` and answer the AirPlay 1 requests; playing has not been tried.
  The menu could offer such speakers by loading that module.
- **Screen** (mirroring to an Apple TV or a TV with AirPlay): there is no free sender that could be used. It would need HomeKit
  pairing with a PIN, encrypted control channels, precise clock sync, and on many receivers Apple's proprietary FairPlay.
  Many TVs with AirPlay also speak Google Cast or DLNA.

## How it works

`extension/` is the menu. `daemon/` does the work: it finds the devices, records the screen through the portal of GNOME,
encodes with GStreamer and controls the device. D-Bus starts it when needed, and it exits after ten minutes without use.

## Changes to the original

Based on version **6** of [omid/gnome-shell-cast](https://github.com/omid/gnome-shell-cast) ([MIT](LICENSE)). The first commit of
this folder has the original files, without its packaging. It installs as `casting@local` and shares the settings and the daemon's
name with the original, so turn that one off.

- `daemon/src/dlna/`: everything for DLNA. `discovery.rs` finds the devices (SSDP), `renderer.rs` reads their description,
  `media.rs` chooses the format, `serve.rs` serves the stream, `session.rs` runs the cast and `soap.rs` has the requests.
- `daemon/src/{discovery,session,main}.rs`: a device has a `Kind`, and a DLNA device takes its own way.
- The extension has the tag, and asks for this repository's daemon (6.1.0) instead of downloading the original one.

Tests: `cargo test` in `daemon/`. To play a test picture on a real renderer:
`GSC_TEST_RENDERER=<URL of its description> GSC_TEST_MONITOR=$(pactl get-default-sink).monitor cargo test -- --ignored`
