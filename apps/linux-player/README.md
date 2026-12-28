# WallX Play player for Linux (Banana Pi and similar boards)

Turns a Linux board with an HDMI screen into a WallX Play screen: it pairs with a code, plays what
you publish (schedules, playlists, layouts, widgets, emergency messages), keeps playing without
network, and answers the remote controls in Screens (refresh, restart, reboot, clear cache,
screenshot, diagnostics).

It is the same player as the Android app, built for Linux: a small background service (the
*agent*) talks to WallX Play and keeps your content on the board, and Chromium shows it full
screen.

## What you need

- A Banana Pi (or similar) board with **2 GB RAM or more**, e.g. BPI-M2 Pro, M5, M7 or F3.
- A **Debian 12 based** image with systemd: Armbian (bookworm, minimal or desktop) or Debian 12.
  Ubuntu 24.04 based images should work too. 64-bit (arm64) is recommended.
- An HDMI screen (a touch screen works for touch pages) and a network connection.
- Internet access on the board during installation (packages come from your distribution).

## Install

1. Copy `wallx-player-linux-<version>.tar.gz` to the board (USB stick, or `scp` from your computer).
2. On the board (keyboard and screen, or SSH):

   ```bash
   tar xzf wallx-player-linux-*.tar.gz
   cd wallx-player-linux-*/
   sudo ./install.sh
   ```

   The installer adds Node.js, Chromium, the kiosk session (cage) and fonts with `apt`, creates a
   `wallx` user, installs the player in `/opt/wallx-player` and starts it.
3. If the board had a desktop, the installer switches the desktop's login screen off (the board
   becomes a screen player) and asks you to restart: `sudo reboot`.
4. The screen shows a **pairing code** and a QR code. In WallX Play open **Screens → Add screen**
   and enter the code (or scan the QR code with your phone).

From now on the player starts by itself whenever the board is switched on.

### Installer options

| Option | What it does |
|---|---|
| `--session x11` | Use an X11 session instead of cage (Wayland). Try this if the screen stays black. |
| `--keep-desktop` | Do not switch off the desktop's login screen. |
| `--no-deps` | Do not install packages (you installed Node.js 18.15+, Chromium and cage yourself). |
| `--api-base URL` | Talk to another WallX Play server (testing only). |
| `--uninstall` | Remove the player. Add `--purge` to also delete its pairing and content. |

## Upgrade

Unpack the new package and run its `sudo ./install.sh`. Pairing, content and settings are kept.
(Linux players do not update themselves yet; "Install update" in Screens answers that the
installer must be run.)

## Settings

`/etc/wallx-player/config.json`:

| Setting | Default | Meaning |
|---|---|---|
| `apiBase` | `https://wallx-play.web.app/api/v1` | WallX Play server |
| `port` | `4510` | Local port of the player page (127.0.0.1 only) |
| `cdpPort` | `9222` | Chromium's local DevTools port, used for screenshots and the page watchdog; `0` turns both off |
| `session` | `cage` | `cage` or `x11` (change it by running the installer with `--session`) |
| `render` | `auto` | `auto`: the board's GPU on 64-bit boards, minimal software rendering on 32-bit ARM, and a step down whenever Chromium's GPU process keeps crashing · `gpu`: always the GPU · `software`: never the GPU · `minimal`: software rendering inside the browser process (for boards where even software mode crashes) |
| `chromiumFlags` | `[]` | Extra Chromium switches for your board, e.g. `["--use-gl=egl"]` |

After a change: `sudo systemctl restart wallx-player-agent wallx-player-kiosk`.

Content, cached media and the pairing live in `/var/lib/wallx-player` (readable by the `wallx`
user only).

## Troubleshooting

- **Logs:** `journalctl -u wallx-player-agent -u wallx-player-kiosk -f`
- **Black screen:** reinstall with `sudo ./install.sh --session x11`. Check that Chromium starts
  at all on your image (`chromium --version`).
- **Black or white screen that comes and goes, "GPU process isn't usable" in the log:** Chromium's
  GPU process is crashing (no working GL driver, or a 32-bit build). The kiosk notices three
  GPU-process crashes within seconds and switches to a lower rendering tier by itself; the tier it
  reaches is kept for later starts. `/home/wallx/.wallx-chromium/kiosk.log` shows the `rendering
  tier` in use and Chromium's own output. To pin a tier, set `"render": "software"` or
  `"render": "minimal"` in the config and restart the kiosk. Software rendering is fine for images
  and simple layouts; 1080p video needs the GPU.
- **Screen resolution:** the board picks it from the screen. To force one, add for example
  `video=HDMI-A-1:1920x1080@60` to the kernel command line (Armbian: `extraargs=` in
  `/boot/armbianEnv.txt`) and restart.
- **Portrait screens:** choose the rotation for the screen in WallX Play (Screens → the screen →
  Rotate output); no Linux setting is needed.
- **Video stutters:** use WallX Play's display variants (1080p H.264). Hardware video decoding in
  Chromium depends on the board and image; board-specific switches go in `chromiumFlags`.
- **Reboot from WallX Play does nothing:** the installer adds `/etc/sudoers.d/wallx-player` so
  the player may run `/sbin/reboot`; without it the player restarts itself instead.
- **The page froze:** the agent notices when the page stops reporting (3 minutes) and restarts
  the browser by itself.
- **Get a console:** press Ctrl+Alt+F2 for a login prompt; Ctrl+Alt+F7 returns to the player.

## How it fits together

```
wallx-player-agent.service   Node.js, /opt/wallx-player/agent.cjs, user wallx
  registers and pairs, downloads each published version and its media (checked by SHA-256)
  before switching to it, heartbeats, remote commands, proof-of-play;
  serves the player page and cached media on http://127.0.0.1:4510 only
wallx-player-kiosk.service   cage (or X11) on tty7, Chromium --kiosk on the player page
  restarts when the browser exits; Chromium's DevTools port is local only
```

## Checklist for a new board or image

1. Install, restart if asked, and pair. The screen shows the screen's name and "Ready".
2. Publish a playlist with an image, a video and a clock widget. All three play in turn.
3. In Screens: the row shows Online, the board model and the OS; Now playing is filled in.
4. Run each remote control: Refresh content, Screenshot (an image of the screen appears),
   Diagnostics, Clear cache (content downloads again), Restart player, Reboot box.
5. Unplug the network: content keeps playing. Restart the board without network: it plays again.
6. Rotate the output to 90° in WallX Play: the picture turns within about 30 seconds.
7. Touch screen: publish a touch page and tap its buttons.
8. Leave it running for a day: no freezes, memory steady (Diagnostics shows free memory).
