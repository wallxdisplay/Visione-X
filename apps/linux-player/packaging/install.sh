#!/usr/bin/env bash
# WallX Play player for Linux (Banana Pi and similar boards): installer and upgrader.
#
#   sudo ./install.sh                         install, or upgrade keeping pairing and content
#   sudo ./install.sh --session x11           X11 kiosk session instead of cage (Wayland)
#   sudo ./install.sh --api-base URL          another WallX Play server (testing only)
#   sudo ./install.sh --no-deps               skip apt: Node.js 18.15+, Chromium and cage are already there
#   sudo ./install.sh --keep-desktop          leave the desktop login screen switched on
#   sudo ./install.sh --uninstall [--purge]   remove the player (--purge also deletes pairing and content)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FILES="$HERE/files"
VERSION="$(cat "$HERE/VERSION" 2>/dev/null || echo unknown)"
APP_USER=wallx
OPT=/opt/wallx-player
ETC=/etc/wallx-player
DATA=/var/lib/wallx-player
UNITS=/etc/systemd/system
NODE_MIN=18.15.0

SESSION=""
API_BASE=""
DEPS=1
KEEP_DESKTOP=0
UNINSTALL=0
PURGE=0

say() { printf '\033[1m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[33mWarning: %s\033[0m\n' "$*" >&2; }
die() {
  printf '\033[31mError: %s\033[0m\n' "$*" >&2
  exit 1
}
need_value() { [ "$2" -ge 2 ] || die "$1 needs a value (see --help)"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --session) need_value "$1" $#; SESSION="$2"; shift 2 ;;
    --session=*) SESSION="${1#*=}"; shift ;;
    --api-base) need_value "$1" $#; API_BASE="$2"; shift 2 ;;
    --api-base=*) API_BASE="${1#*=}"; shift ;;
    --no-deps) DEPS=0; shift ;;
    --keep-desktop) KEEP_DESKTOP=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --purge) PURGE=1; shift ;;
    -h | --help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "Unknown option: $1 (see --help)" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "Run it as root: sudo $0"
command -v systemctl >/dev/null 2>&1 || die "This installer needs systemd."

# ------------------------------------------------------------------ uninstall
if [ "$UNINSTALL" = 1 ]; then
  say "Removing the WallX Play player"
  systemctl disable --now wallx-player-kiosk.service wallx-player-agent.service 2>/dev/null || true
  rm -f "$UNITS/wallx-player-kiosk.service" "$UNITS/wallx-player-agent.service" /etc/sudoers.d/wallx-player /etc/pam.d/wallx-kiosk
  systemctl daemon-reload
  if [ -f "$ETC/display-manager" ]; then
    dm="$(cat "$ETC/display-manager")"
    say "Switching the desktop login screen ($dm) back on"
    systemctl enable "$dm" 2>/dev/null || warn "Could not switch $dm back on"
    rm -f "$ETC/display-manager"
  fi
  rm -rf "$OPT"
  if [ "$PURGE" = 1 ]; then
    say "Deleting pairing, content and settings"
    rm -rf "$DATA" "$ETC"
    if id "$APP_USER" >/dev/null 2>&1; then userdel -r "$APP_USER" 2>/dev/null || warn "Could not remove the $APP_USER user"; fi
  else
    echo "Pairing and content stay in $DATA (add --purge to delete them)."
  fi
  say "Done. Restart the board to get the normal console or desktop back."
  exit 0
fi

# ------------------------------------------------------------------ checks
[ -f "$FILES/agent.cjs" ] || die "Run this from the unpacked WallX Play package (files/agent.cjs is missing)."
case "$SESSION" in "" | cage | x11) ;; *) die "--session must be cage or x11" ;; esac
# Upgrades keep the session chosen before.
if [ -z "$SESSION" ] && [ -f "$ETC/config.json" ]; then
  SESSION="$(sed -n 's/.*"session": *"\([a-z0-9]*\)".*/\1/p' "$ETC/config.json" | head -n1)"
fi
SESSION="${SESSION:-cage}"

ARCH="$(uname -m)"
MODEL="$(tr -d '\0' 2>/dev/null </proc/device-tree/model || cat /sys/class/dmi/id/product_name 2>/dev/null || echo 'unknown board')"
MEM_MB="$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo)"
say "WallX Play player $VERSION on $MODEL ($ARCH, ${MEM_MB} MB RAM), $SESSION kiosk session"
case "$ARCH" in
  aarch64 | arm64 | x86_64) ;;
  armv7l | armhf) warn "32-bit ARM: minimal software rendering only (images and simple layouts); needs Node.js and Chromium for armhf from the distribution." ;;
  *) warn "Untested architecture $ARCH." ;;
esac
[ "${MEM_MB:-0}" -ge 1500 ] || warn "Less than 2 GB of RAM: images and simple layouts only; video may stutter."

# ------------------------------------------------------------------ packages
have_pkg() { [ -n "$(apt-cache policy "$1" 2>/dev/null | sed -n 's/^ *Candidate: *//p' | grep -v '(none)')" ]; }
apt_install() { DEBIAN_FRONTEND=noninteractive apt-get install -y "$@"; }

if [ "$DEPS" = 1 ]; then
  command -v apt-get >/dev/null 2>&1 || die "No apt-get here: install Node.js $NODE_MIN+, Chromium and cage yourself, then run with --no-deps."
  say "Installing packages: Node.js, Chromium, kiosk session, fonts"
  apt-get update
  pkgs=(nodejs sudo)
  if have_pkg chromium; then
    pkgs+=(chromium)
  elif have_pkg chromium-browser; then
    pkgs+=(chromium-browser)
  else
    warn "No Chromium package in apt; install Chromium yourself."
  fi
  if [ "$SESSION" = x11 ]; then pkgs+=(xserver-xorg xinit x11-xserver-utils xserver-xorg-legacy); else pkgs+=(cage); fi
  apt_install "${pkgs[@]}"
  # Fonts for Hindi and Marathi, the app's typeface and emoji; skipped where the distribution lacks one.
  for f in fonts-noto-core fonts-inter fonts-noto-color-emoji; do
    if have_pkg "$f"; then apt_install "$f" || warn "Could not install $f"; fi
  done
fi

NODE_BIN="$(command -v node || command -v nodejs || true)"
[ -n "$NODE_BIN" ] || die "Node.js is not installed. Install Node.js $NODE_MIN or newer (Debian 12 / Armbian bookworm: apt install nodejs)."
case "$(readlink -f "$NODE_BIN")" in
  /home/* | /root/*) die "Node.js at $NODE_BIN belongs to one user (nvm?); the player needs a system-wide Node.js (apt install nodejs)." ;;
esac
NODE_VER="$("$NODE_BIN" -p 'process.versions.node')"
if [ "$(printf '%s\n%s\n' "$NODE_MIN" "$NODE_VER" | sort -V | head -n1)" != "$NODE_MIN" ]; then
  die "Node.js $NODE_VER is too old; $NODE_MIN or newer is needed. Ubuntu 22.04: install Node.js 20 from nodejs.org or NodeSource, then run this again."
fi

CHROMIUM=""
for c in chromium chromium-browser google-chrome-stable google-chrome; do
  if command -v "$c" >/dev/null 2>&1; then CHROMIUM="$(command -v "$c")"; break; fi
done
[ -n "$CHROMIUM" ] || die "Chromium is not installed (Debian / Armbian: apt install chromium)."
case "$(readlink -f "$CHROMIUM")" in
  /snap/*) warn "Chromium comes from a snap here; that is untested in the kiosk session. A Debian or Armbian (bookworm) image is recommended." ;;
esac
if [ "$SESSION" = x11 ]; then
  XINIT="$(command -v xinit || true)"
  [ -n "$XINIT" ] || die "xinit is not installed (apt install xserver-xorg xinit x11-xserver-utils)."
else
  CAGE="$(command -v cage || true)"
  [ -n "$CAGE" ] || die "cage is not installed (apt install cage), or use --session x11."
fi

# ------------------------------------------------------------------ user
if ! id "$APP_USER" >/dev/null 2>&1; then
  say "Creating the $APP_USER user"
  useradd --system --user-group --create-home --home-dir "/home/$APP_USER" --shell /usr/sbin/nologin "$APP_USER"
fi
for g in video render input audio; do
  if getent group "$g" >/dev/null; then usermod -aG "$g" "$APP_USER"; fi
done

# ------------------------------------------------------------------ desktop login screen
# A desktop's login screen would take the display (and tty7) from the player.
DM_RUNNING=0
if systemctl is-enabled display-manager.service >/dev/null 2>&1; then
  dm="$(basename "$(readlink -f /etc/systemd/system/display-manager.service)")"
  systemctl is-active display-manager.service >/dev/null 2>&1 && DM_RUNNING=1
  if [ "$KEEP_DESKTOP" = 1 ]; then
    warn "The desktop login screen ($dm) stays on and may cover the player."
  else
    say "Switching off the desktop login screen ($dm) from the next start: this board becomes a screen player"
    install -d -m 0755 "$ETC"
    echo "$dm" >"$ETC/display-manager"
    systemctl disable "$dm" >/dev/null 2>&1 || warn "Could not switch off $dm"
  fi
fi

# ------------------------------------------------------------------ files
say "Installing to $OPT"
install -d -m 0755 "$OPT"
install -m 0644 "$FILES/agent.cjs" "$OPT/agent.cjs"
install -m 0644 "$FILES/configure.cjs" "$OPT/configure.cjs"
install -m 0755 "$FILES/kiosk-browser.sh" "$OPT/kiosk-browser.sh"
install -m 0755 "$FILES/kiosk-x11.sh" "$OPT/kiosk-x11.sh"
install -m 0755 "$HERE/install.sh" "$OPT/install.sh"
install -m 0644 "$HERE/README.md" "$OPT/README.md"
install -m 0644 "$HERE/THIRD-PARTY-NOTICES.txt" "$OPT/THIRD-PARTY-NOTICES.txt"
rm -rf "$OPT/ui.new"
cp -r "$FILES/ui" "$OPT/ui.new"
chmod -R u=rwX,go=rX "$OPT/ui.new"
rm -rf "$OPT/ui"
mv "$OPT/ui.new" "$OPT/ui"
ln -sfn "$NODE_BIN" "$OPT/node"
echo "$VERSION" >"$OPT/VERSION"

install -d -m 0750 -o "$APP_USER" -g "$APP_USER" "$DATA"
install -d -m 0755 "$ETC"
SESSION="$("$OPT/node" "$OPT/configure.cjs" write "$ETC/config.json" "$API_BASE" "$SESSION")"

# Reboot command from WallX Play: the agent may run exactly this one command as root.
if command -v visudo >/dev/null 2>&1; then
  tmp="$(mktemp)"
  echo "$APP_USER ALL=(root) NOPASSWD: /sbin/reboot" >"$tmp"
  if visudo -cf "$tmp" >/dev/null; then
    install -m 0440 "$tmp" /etc/sudoers.d/wallx-player
  else
    warn "Could not add the reboot rule; the Reboot command will restart the player instead."
  fi
  rm -f "$tmp"
else
  warn "sudo is not installed; the Reboot command will restart the player instead."
fi

install -m 0644 "$FILES/pam/wallx-kiosk" /etc/pam.d/wallx-kiosk

if [ "$SESSION" = x11 ]; then
  # Let the kiosk user start the X server (Debian's xserver-xorg-legacy wrapper).
  if ! grep -qs '^allowed_users=anybody' /etc/X11/Xwrapper.config; then
    [ -f /etc/X11/Xwrapper.config ] && cp /etc/X11/Xwrapper.config /etc/X11/Xwrapper.config.wallx-backup
    install -d -m 0755 /etc/X11
    printf 'allowed_users=anybody\nneeds_root_rights=yes\n' >/etc/X11/Xwrapper.config
  fi
  EXEC_START="$XINIT $OPT/kiosk-x11.sh -- :0 vt7 -keeptty -nolisten tcp -nocursor -s 0 -dpms"
  SESSION_TYPE=x11
else
  EXEC_START="$CAGE -d -s -- $OPT/kiosk-browser.sh wayland"
  SESSION_TYPE=wayland
fi

# ------------------------------------------------------------------ services
install -m 0644 "$FILES/systemd/wallx-player-agent.service" "$UNITS/wallx-player-agent.service"
sed -e "s|@EXEC_START@|$EXEC_START|" -e "s|@SESSION_TYPE@|$SESSION_TYPE|" "$FILES/systemd/wallx-player-kiosk.service" >"$UNITS/wallx-player-kiosk.service"
chmod 0644 "$UNITS/wallx-player-kiosk.service"
systemctl daemon-reload
systemctl enable wallx-player-agent.service wallx-player-kiosk.service >/dev/null
systemctl restart wallx-player-agent.service

say "WallX Play player $VERSION is installed"
if [ "$DM_RUNNING" = 1 ] && [ "$KEEP_DESKTOP" = 0 ]; then
  echo "Restart the board (sudo reboot): the desktop is still running and the player starts in its place."
else
  systemctl restart wallx-player-kiosk.service
  echo "The screen now shows a pairing code."
fi
echo "Pair it in WallX Play: Screens > Add screen, then enter the code (or scan the QR code)."
echo "Settings: $ETC/config.json   Logs: journalctl -u wallx-player-agent -u wallx-player-kiosk -f"
