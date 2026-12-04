# Linux player for Banana Pi — plan

Customers want to run WallX Play on Banana Pi boards. This is the plan for a Linux player that
behaves like the Android player (0.19.0) and talks to the same device API.

## What the Android player does (and where each piece goes)

| Android player feature | Linux player | Notes |
|---|---|---|
| Register, pairing code + QR, wait for authorization | ✅ same device API | `POST /devices/register`, poll `GET /devices/me` |
| Manifest download, offline cache (sha256-checked assets) | ✅ | Agent keeps files on disk; plays offline from the cache |
| Schedules, playlists, layouts, widgets, transitions | ✅ reuse | Shared web renderer + `@wallx-play/layout-spec` schedule logic (same code as the web previews) |
| Weather / AQI / RSS / sensor widgets, charts | ✅ reuse | Values from `/devices/data`, `/devices/live`, `/devices/live/history` through the agent |
| Emergency override | ✅ | Comes in the manifest |
| Rotation (90/180/270) | ✅ | CSS rotation in the player page (no X/Wayland rotation needed) |
| Heartbeat, health, vitals, errors | ✅ | Linux values: free disk, memory, uptime, network |
| Remote commands: refresh, restart player, reboot, clear cache, screenshot | ✅ | Screenshot through Chromium's DevTools protocol (works on any display server); reboot needs one sudoers line set by the installer |
| Proof-of-play counts, uptime (diagnostics) | ✅ | Same upload format as Android |
| Touch pages, buttons, kiosk | ✅ | Pointer/touch events in the page; the kiosk browser has no address bar or exit |
| White label (brand on pairing screen) | ✅ | `/devices/brand` |
| Multi-screen sync | ✅ | Shared timeline + video drift correction in the page; server clock from `/devices/time` (best of 5 round trips, monotonic, every 10 min) |
| MQTT bridge | ✅ | In the agent (MQTT.js); values show on the bridge screen at once, also offline |
| Automatic player updates | ⏭ later | Android updates are signed APKs. Linux v1 updates by re-running the installer; an update channel for Linux comes later |
| Device Owner / lock task | n/a | The kiosk session is the lock |

## Architecture (chosen) — local agent + kiosk browser

```
Banana Pi (Debian / Armbian / Ubuntu, arm64 or armhf)
 ├─ wallx-player-agent   (systemd service, Node.js, one bundled JS file)
 │    device API client · state + credentials · asset cache · heartbeat · commands
 │    local web server on 127.0.0.1 → player page, cached files, live/data proxies, events
 └─ kiosk session        (systemd: cage Wayland compositor + Chromium --kiosk, or X11 fallback)
      shows http://127.0.0.1:<port>/ full screen, starts at boot, no screen blanking
```

Why this approach:
- **Same rendering as the web previews.** The player page uses the existing React renderer and
  the shared schema/schedule code, so what customers see in Layout Studio is what the screen
  shows, and new widgets reach Linux players without a second implementation.
- **Uses the board's own Chromium.** Distributions for these boards (Armbian in particular) ship
  Chromium with the board's video and GPU support, which a bundled browser (e.g. Electron) would
  not have, and the footprint stays smaller.
- **Small, inspectable install.** One agent file plus static page files, systemd units and an
  install script; no build tools on the board.

Considered and not chosen: a native Qt/GStreamer player (would re-implement every widget and
diverge from the previews) and Electron (heavier, ships its own Chromium without board-specific
video support, weaker armhf support).

## Assumptions (to confirm on real boards)

- Banana Pi models with **2 GB RAM or more** (e.g. BPI-M2 Pro, M5, M7, F3); 512 MB–1 GB boards are
  not targeted for video.
- A Debian-based OS with systemd and a Chromium package (Armbian, Debian 12, Ubuntu 22.04+,
  Bianbu/Banana Pi images). arm64 first; armhf (32-bit) if Node.js and Chromium are available.
- HDMI output; touch screens work as pointer input.
- Video: Chromium's decoding on these SoCs varies. Display variants made by WallX Play (H.264,
  1080p) are expected to play; 4K or high-bitrate video needs testing per board.

## Phases

1. **Foundation (server + shared):** devices report `platform: 'linux'` (Android unchanged); no APK
   update offers to Linux players; Screens and Admin show "Linux …". Move the renderer into a
   shared package with pluggable data (media URLs, sensor values, data sources) so the web app
   and the Linux player both use it.
2. **Agent:** register/pair, state and credentials on disk, manifest + asset cache, heartbeat,
   commands, local server and events, tests.
3. **Player page:** pairing screen, schedule resolution, playlists/layouts/widgets, emergency,
   rotation, touch pages, data and sensor values from the agent, proof-of-play and uptime.
4. **Packaging:** systemd units, kiosk session (cage + Chromium, X11 fallback), install script,
   tarball for arm64/armhf, install guide.
5. **Parity extras:** multi-screen sync, MQTT bridge. Later: an update channel for Linux.

## Verification

- Unit tests for the agent (API client with a fake server, cache, commands) and the player page
  (schedule/playlist logic); emulator tests for the server changes.
- Run the agent and player page on a development machine against the emulators and pair it from
  the web app.
- Real hardware: install on a Banana Pi with the guide, pair, publish, unplug network (offline),
  reboot, rotate, run each remote command — steps listed in the install guide.

## Status (4 Dec 2026)

Phases 1–5 are built. Not committed or deployed yet.

**Verified on a development machine (Windows) against the emulators:**
- The agent registers as a Linux player; the page shows the pairing code and QR; pairing from Screens works.
- Published playlists play (text, clock, image); media is served from the agent's cache with Range.
- The agent restarts straight into the cached content; Screens shows Online, the OS label, Now playing and the content version.
- Remote commands: Diagnostics, and Screenshot through Chromium's DevTools protocol (tested with headless Edge).
- Unit tests: agent (registration, manifest and checksum, commands, revoke, local server, play log, screenshots, watchdog, MQTT round trip, clock), MQTT payloads/buffer/bridge (Android cases) and the real MQTT.js client against a small in-test broker, installer config, page logic.
- The package builds and unpacks with GNU tar: modes, owners and line endings are right.

**Needs a real board** (checklist in `apps/linux-player/README.md`): the installer, cage and X11 sessions, Chromium kiosk start at boot, video decoding per SoC, touch, reboot through sudo, a day-long run. No Linux machine, VM or container was available here.

**Known limits of v1:**
- Proof-of-play counts top-level playlist items and touch pages; playlists inside layout zones are not counted separately.
- No self-update: upgrades by running the new installer.
- One package for all architectures; Node.js and Chromium come from the distribution (Debian 12's Node 18.19 is enough; Ubuntu 22.04 needs a newer Node.js).
