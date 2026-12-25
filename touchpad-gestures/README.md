# Touchpad gestures

[Touchpad Gesture Customization](https://github.com/HieuTNg/touchpad-gesture-customization) by HieuTNg, version 29,
unchanged, with my settings:

| Gesture | Action |
|---|---|
| three fingers left or right | switch windows |
| three fingers up or down | overview |
| back and forward gesture | on, with the right keys for browsers, editors, image viewers and music players |

`./install.sh gestures` in the main folder installs it. The settings in `settings.dconf` are only applied if you have none for
this extension yet. To apply them anyway:

```sh
dconf load /org/gnome/shell/extensions/touchpad-gesture-customization/ < settings.dconf
```

License: [GPL-3.0](LICENSE)
