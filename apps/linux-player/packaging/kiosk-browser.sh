#!/usr/bin/env bash
# WallX Play kiosk browser. Started by the kiosk session (cage on Wayland, or X11 through
# kiosk-x11.sh) as the wallx user. Waits for the local agent, then runs Chromium full screen on
# the player page. When Chromium exits, the session ends and systemd starts it again.
#
#   kiosk-browser.sh wayland|x11
#
# Rendering: Chromium's GPU process is the part that fails most often on small boards (no working
# GL driver, 32-bit builds, little RAM): it aborts a few times, Chromium gives up with "GPU process
# isn't usable" and the screen stays black. So the browser runs in one of three rendering tiers and
# steps down a tier by itself when Chromium's GPU process keeps crashing or Chromium keeps exiting:
#   0  hardware    the board's GPU driver (default on 64-bit boards)
#   1  software    no GPU: software compositing, still in a separate GPU process
#   2  minimal     software, GL off, compositing inside the browser process, no GPU sandbox
#                  (default on 32-bit ARM: the separate GPU process aborts there, and one process
#                  less saves memory on 1 GB boards)
# `render` in /etc/wallx-player/config.json: "auto" (default), "gpu" (stay at tier 0), "software"
# (tier 1 or lower) or "minimal" (tier 2). The tier in use is logged on every start.
set -uo pipefail

PLATFORM="${1:-wayland}"
OPT=/opt/wallx-player
CONFIG=/etc/wallx-player/config.json
NODE="$OPT/node"

cfg() { "$NODE" "$OPT/configure.cjs" get "$CONFIG" "$1" 2>/dev/null; }
log() { echo "WallX Play kiosk: $*" >&2; [ -n "${KLOG:-}" ] && echo "$(date -Is) WallX Play kiosk: $*" >>"$KLOG"; }

PORT="$(cfg port)"
CDP_PORT="$(cfg cdpPort)"
RENDER="$(cfg render)"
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
  log "Chromium is not installed (apt install chromium)"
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

# ---- rendering tier -------------------------------------------------------------------------
# State: "<tier> <short runs in a row>", kept in the profile so it survives restarts. A run shorter
# than SHORT_RUN seconds that was not a clean exit counts as a crash; CRASHES_TO_STEP of them in a
# row step the tier down. Repeated GPU-process crashes during a run step it down at once.
# Delete the file (or set render to "gpu") to try the GPU again after a driver update.
STATE="$PROFILE/render-state"
SHORT_RUN=300
CRASHES_TO_STEP=3
MAX_TIER=2

ARCH="$(uname -m)"
START_TIER=0
case "$ARCH" in armv7l | armv6l | armhf) START_TIER=2 ;; esac
case "$RENDER" in
  gpu) START_TIER=0 ;;
  software) [ "$START_TIER" -ge 1 ] || START_TIER=1 ;;
  minimal) START_TIER=2 ;;
esac

TIER=$START_TIER
SHORT=0
if [ -f "$STATE" ]; then
  read -r SAVED_TIER SAVED_SHORT <"$STATE" || true
  case "${SAVED_TIER:-}" in [0-2]) TIER=$SAVED_TIER ;; esac
  case "${SAVED_SHORT:-}" in [0-9]*) SHORT=$SAVED_SHORT ;; esac
fi
if [ "$RENDER" = "gpu" ]; then TIER=0; fi
if [ "$TIER" -lt "$START_TIER" ]; then TIER=$START_TIER; fi

FLAGS=(
  --kiosk
  --no-first-run
  --no-default-browser-check
  --noerrdialogs
  --disable-infobars
  --disable-session-crashed-bubble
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
# Chromium reads only the last --disable-features; everything is merged into one below.
DISABLED_FEATURES="Translate,TranslateUI,MediaRouter,OptimizationHints"

case "$TIER" in
  1)
    FLAGS+=(--disable-gpu --disable-gpu-compositing --disable-software-rasterizer)
    DISABLED_FEATURES+=",Vulkan"
    ;;
  2)
    FLAGS+=(--disable-gpu --disable-gpu-compositing --disable-software-rasterizer --use-gl=disabled --in-process-gpu --disable-gpu-sandbox)
    DISABLED_FEATURES+=",Vulkan"
    ;;
esac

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
  case "$flag" in
    '') ;;
    --disable-features=*) DISABLED_FEATURES+=",${flag#--disable-features=}" ;;
    *) FLAGS+=("$flag") ;;
  esac
done < <(cfg chromiumFlags)
FLAGS+=(--disable-features="$DISABLED_FEATURES")

TIER_NAMES=(hardware software minimal)
KLOG="$PROFILE/kiosk.log"
[ -f "$KLOG" ] && mv -f "$KLOG" "$KLOG.1"
{ echo "== $(date -Is) tier $TIER (${TIER_NAMES[$TIER]}) $ARCH $PLATFORM"; echo "$CHROMIUM ${FLAGS[*]} $PAGE"; } >"$KLOG"
log "rendering tier $TIER (${TIER_NAMES[$TIER]}) on $ARCH, $PLATFORM, render=${RENDER:-auto}, $SHORT short run(s) so far"

# Chromium's own output also goes to a file (this run and the one before), so a crash can be read
# without the journal: /home/wallx/.wallx-chromium/kiosk.log

STARTED=$(date +%s)
STOPPED=0
GPU_FAILED="$PROFILE/gpu-failed"
rm -f "$GPU_FAILED"
"$CHROMIUM" "${FLAGS[@]}" "$PAGE" > >(tee -a "$KLOG" >&2) 2>&1 &
CHILD=$!
WATCHER=""
trap 'STOPPED=1; kill -TERM "$CHILD" 2>/dev/null' TERM INT HUP

# GPU watch: Chromium restarts a crashed GPU process again and again before it gives up ("GPU
# process isn't usable"), which takes minutes on a slow board. Three GPU-process crashes in one run
# are enough: stop Chromium and step down a tier now. Not needed at the last tier (no GPU process).
if [ "$TIER" -lt "$MAX_TIER" ] && [ "$RENDER" != "gpu" ]; then
  (
    while kill -0 "$CHILD" 2>/dev/null; do
      sleep 3
      CRASHES="$(grep -cE "GPU process exited unexpectedly|GPU process crashed" "$KLOG" 2>/dev/null)"
      if [ "${CRASHES:-0}" -ge 3 ] || grep -q "GPU process isn't usable" "$KLOG" 2>/dev/null; then
        : >"$GPU_FAILED"
        kill -TERM "$CHILD" 2>/dev/null
        break
      fi
    done
  ) &
  WATCHER=$!
fi

wait "$CHILD"
STATUS=$?
# A stop signal ends `wait` early; give Chromium a moment to exit, then collect its status.
if kill -0 "$CHILD" 2>/dev/null; then wait "$CHILD"; STATUS=$?; fi
[ -n "$WATCHER" ] && kill "$WATCHER" 2>/dev/null
RAN=$(( $(date +%s) - STARTED ))

# Bookkeeping for the next start: a short run that was not a clean exit or a stop by systemd is a
# crash; a long run clears the count.
if [ -f "$GPU_FAILED" ] && [ "$TIER" -lt "$MAX_TIER" ]; then
  TIER=$((TIER + 1))
  SHORT=0
  log "Chromium's GPU process kept crashing (${RAN}s); switching to rendering tier $TIER (${TIER_NAMES[$TIER]})"
elif [ "$STOPPED" = 1 ] || [ "$STATUS" = 0 ]; then
  :
elif [ "$RAN" -lt "$SHORT_RUN" ]; then
  SHORT=$((SHORT + 1))
  if [ "$SHORT" -ge "$CRASHES_TO_STEP" ] && [ "$TIER" -lt "$MAX_TIER" ] && [ "$RENDER" != "gpu" ]; then
    TIER=$((TIER + 1))
    SHORT=0
    log "Chromium exited after ${RAN}s $CRASHES_TO_STEP times in a row; switching to rendering tier $TIER (${TIER_NAMES[$TIER]})"
  else
    log "Chromium exited after ${RAN}s (status $STATUS)"
  fi
else
  [ "$STOPPED" = 1 ] || log "Chromium exited after ${RAN}s (status $STATUS)"
  SHORT=0
fi
echo "$TIER $SHORT" >"$STATE"
exit "$STATUS"
