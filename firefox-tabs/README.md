# Tabs of Firefox become windows

With [Tiling Shell](../tilingshell-winsnap/FORK.md) every page is a window of its own, and the
tab strip of Firefox is hidden. Some tabs are opened nevertheless, e.g. by
`firefox --new-tab`, by add-ons or with a restored session, and can't be seen. This script,
which Firefox loads at its start, moves each of them into its own window.

- Pinned and hidden tabs, tab groups and split views stay as they are.
- It does nothing while "Configure the applications" is turned off in Tiling Shell.
- <kbd>Super</kbd>+<kbd>Ctrl</kbd>+<kbd>↓</kbd> moves the current tab into its own window.

Install with `./install.sh firefox-tabs` in the main folder, then restart Firefox. It needs
administrator rights, since the files belong in `/usr/lib/firefox`. Updates of Firefox keep them.
Files that were there before are kept as `.before-msgnometweaks`, and `--uninstall` puts them back.
