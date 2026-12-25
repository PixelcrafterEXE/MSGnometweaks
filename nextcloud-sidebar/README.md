# Hide Nextcloud from the sidebar of Files

The Nextcloud client registers its accounts as "cloud providers", and Files lists them in
its sidebar. There is no setting for that. Files reads it from the client's system-wide
launcher file, a copy in the home folder is not enough.

The pacman hook removes that line, and does it again after every update of the client.
Syncing and the emblems on files are not affected.

Install with `./install.sh nextcloud-sidebar` in the main folder. To undo it, use
`--uninstall` and reinstall `nextcloud-client`.
