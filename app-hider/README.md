# App Hider

[App Hider](https://github.com/LynithDev/gnome-app-hider) by LynithDev, version 27, unchanged. It hides applications from the
app grid, with an entry in their right-click menu. `settings.dconf` has the list of what I hide, mostly tools that come with other
packages.

`./install.sh app-hider` in the main folder installs it. The list is only applied if you have none yet. To apply it anyway:

```sh
dconf load /org/gnome/shell/extensions/app-hider/ < settings.dconf
```

License: [GPL-2.0](LICENSE)
