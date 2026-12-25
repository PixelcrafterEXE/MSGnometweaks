# Touchpad gestures

[Touchpad Gesture Customization](https://github.com/HieuTNg/touchpad-gesture-customization) by HieuTNg, with my settings.
`source` is a submodule that follows its `main` branch:

| Gesture | Action |
|---|---|
| three fingers left or right | switch windows |
| three fingers up or down | overview |
| back and forward gesture | on, with the right keys for browsers, editors, image viewers and music players |

`./install.sh gestures` in the main folder fetches the newest version, builds and installs it. The settings in `settings.dconf` are only applied if you have none for
this extension yet. To apply them anyway:

```sh
dconf load /org/gnome/shell/extensions/touchpad-gesture-customization/ < settings.dconf
```

License: GPL-3.0, see its repository.
