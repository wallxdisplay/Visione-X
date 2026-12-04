#!/usr/bin/env bash
# WallX Play kiosk browser. Started by the kiosk session (cage on Wayland, or X11 through
# kiosk-x11.sh) as the wallx user. Waits for the local agent, then runs Chromium full screen on
# the player page. When Chromium exits, the session ends and systemd starts it again.
#
#   kiosk-browser.sh wayland|x11
set -uo pipefail

PLATFORM="${1:-wayland}"
OPT=/opt/wallx-player
CONFIG=/etc/wallx-player/config.json
NODE="$OPT/node"

cfg() { "$NODE" "$OPT/configure.cjs" get "$CONFIG" "$1" 2>/dev/null; }

PORT="$(cfg port)"
CDP_PORT="$(cfg cdpPort)"
PAGE="http://127.0.0.1:${PORT:-4510}/"

# The player page comes from the agent: wait for it (up to a minute) so Chromium never shows an error page.
for _ in $(seq 1 60); do
  if "$NODE" -e "fetch(process.argv[1] + 'local/state').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" "$PAGE"; then
    break
  fi
  sleep 1
done

CHROMIUM=""
for c in chromium chromium-browser google-chrome-stable google-chrome; do
  if command -v "$c" >/dev/null 2>&1; then CHROMIUM="$(command -v "$c")"; break; fi
done
if [ -z "$CHROMIUM" ]; then
  echo "WallX Play: Chromium is not installed (apt install chromium)" >&2
  sleep 30
  exit 1
fi

PROFILE="$HOME/.wallx-chromium"
mkdir -p "$PROFILE/Default"
# After a power cut Chromium thinks it crashed and offers to restore tabs; tell it all went well.
PREFS="$PROFILE/Default/Preferences"
if [ -f "$PREFS" ]; then
  sed -i -e 's/"exited_cleanly":false/"exited_cleanly":true/' -e 's/"exit_type":"[^"]*"/"exit_type":"Normal"/' "$PREFS" || true
fi

FLAGS=(
  --kiosk
  --no-first-run
  --no-default-browser-check
  --noerrdialogs
  --disable-infobars
  --disable-session-crashed-bubble
  --disable-features=Translate,TranslateUI,MediaRouter,OptimizationHints
  --disable-component-update
  --check-for-update-interval=31536000
  --autoplay-policy=no-user-gesture-required
  --password-store=basic
  --disable-pinch
  --overscroll-history-navigation=0
  # Media is already kept by the agent; a small browser cache avoids storing it twice.
  --disk-cache-size=52428800
  --user-data-dir="$PROFILE"
)

if [ "${CDP_PORT:-0}" != "0" ]; then
  # Screenshots and the page watchdog. Chromium binds this port to 127.0.0.1 only.
  FLAGS+=(--remote-debugging-port="$CDP_PORT")
fi

if [ "$PLATFORM" = "x11" ]; then
  FLAGS+=(--ozone-platform=x11)
  SIZE="$(xrandr 2>/dev/null | awk '/\*/ { print $1; exit }')"
  if [ -n "$SIZE" ]; then FLAGS+=(--window-position=0,0 --window-size="${SIZE/x/,}"); fi
else
  FLAGS+=(--ozone-platform=wayland)
fi

# Board-specific flags from the config (for example GPU or video decoding switches), one per line.
while IFS= read -r flag; do
  [ -n "$flag" ] && FLAGS+=("$flag")
done < <(cfg chromiumFlags)

exec "$CHROMIUM" "${FLAGS[@]}" "$PAGE"
