#!/bin/sh
# Switch the running shell to the installed version
uuid=tilingshell-winsnap@local
gnome-extensions disable $uuid
sleep 1
gnome-extensions enable $uuid
sleep 2
gnome-extensions info $uuid | grep -E 'State|Enabled'
