#!/bin/sh
# Switch the running shell to the installed version, without a logout
uuid=calendar-widgets@local
gnome-extensions disable $uuid
sleep 1
gnome-extensions enable $uuid
sleep 2
gnome-extensions info $uuid | grep -q 'State: \(ACTIVE\|ENABLED\)'
