#!/bin/sh
# X11 kiosk session (installer option --session x11), started by xinit on tty7: no screen
# saver, no power saving, then the kiosk browser. The X server runs with -nocursor.
xset s off
xset s noblank
xset -dpms
exec /opt/wallx-player/kiosk-browser.sh x11
