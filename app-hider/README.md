# App Hider

[App Hider](https://github.com/LynithDev/gnome-app-hider) by LynithDev hides applications from the
app grid, with an entry in their right-click menu. `source` is a submodule that
follows its `master` branch, and `settings.dconf` has the list of what I hide, mostly tools for the terminal and those that come with other
packages.

`./install.sh app-hider` in the main folder fetches the newest version and installs it. The list is only applied if you have none yet. To apply it anyway:

```sh
dconf load /org/gnome/shell/extensions/app-hider/ < settings.dconf
```

License: GPL-2.0, see its repository.
