# Testing the Linux player on a Banana Pi

Before you start: the server must accept Linux players (deployed with the Linux player work).

## 1. What you need
- Banana Pi with 2 GB RAM or more (e.g. BPI-M5, M2 Pro, M7, F3), power supply, 16 GB+ microSD card
- HDMI screen, USB keyboard, network cable (or Wi-Fi)
- Your Windows PC on the same network
- A WallX Play test organization (not a customer's)

## 2. Prepare the board
1. On armbian.com find your exact board model and download the **Debian 12 (Bookworm)** image:
   "Minimal / IOT" is best for a screen player; "Desktop" also works.
2. Write it to the microSD card with balenaEtcher (or Rufus).
3. Put the card in the board, connect HDMI, keyboard and network, switch it on.
4. First login on the screen: Armbian asks you to set a root password and create a user. Remember them.
5. Find the board's IP address: `ip -4 addr` (the `inet` line of `eth0` or `wlan0`).
6. Record the board details (send these with your results):
   ```bash
   cat /proc/device-tree/model; echo
   grep PRETTY_NAME /etc/os-release
   uname -m
   free -h
   ```

## 3. Copy the package from the PC (PowerShell on Windows)
```powershell
scp D:\Visione-x\apps\linux-player\dist\wallx-player-linux-0.1.3.tar.gz YOUR_USER@BOARD_IP:~/
```

## 4. Install (on the board)
```bash
tar xzf wallx-player-linux-0.1.3.tar.gz
cd wallx-player-linux-0.1.3
sudo ./install.sh
```
- It installs Node.js, Chromium, cage and fonts (takes 5–15 minutes).
- If it says "Restart the board", run `sudo reboot`.
- If it stops with an error, copy the message and send it.

Expected: the screen shows the WallX Play pairing code and a QR code.

## 5. Tests
Tick each one; note anything different.

| # | Do this | Expected |
|---|---|---|
| 1 | Screens → Add screen, enter the code, name it "Banana Pi test" | Board shows the screen name, then "Ready". Screens row: Online, board model, "Armbian … · Linux … · arm64" |
| 2 | Make a playlist: 1 image, 1 video (MP4), 1 clock widget, 10 s each. Set it as the screen's default playlist, Publish | All three play in turn within about 30 s. Video smooth, no black gaps |
| 3 | Open the screen in Screens | Now playing is filled in, content version matches |
| 4 | Screenshot | An image of what the screen shows appears |
| 5 | Diagnostics | "Done"; Details show memory and storage |
| 6 | Refresh content | Content reloads, keeps playing |
| 7 | Clear cache | Downloads again, keeps playing |
| 8 | Restart player | Screen goes black for a few seconds, comes back playing |
| 9 | Reboot box | Board restarts and plays again without any key press |
| 10 | Pull the network cable for 5 minutes | Keeps playing. Screens shows Offline, then Online again after plugging back |
| 11 | Switch the power off and on with the network unplugged | Plays the last content |
| 12 | Rotate output 90° in the screen's settings, Save | Picture turns within about 30 s |
| 13 | Upload a large video (1080p, 1–2 minutes) | Plays smoothly; note any stutter |
| 14 | Touch screen only: publish a touch page with buttons | Taps work |
| 15 | Leave it running overnight | Still playing next day; Diagnostics memory similar |

## 6. If something goes wrong
- **Black screen after install:** `cd ~/wallx-player-linux-0.1.3 && sudo ./install.sh --session x11`, then `sudo reboot`.
- **Screen flashes black/white, log says "GPU process isn't usable":** the player switches to a lower rendering tier by itself within a few seconds of the GPU crashes and remembers it. To pin one: `sudo nano /etc/wallx-player/config.json`, set `"render": "minimal"`, then `sudo systemctl restart wallx-player-kiosk`. The tier in use: `sudo grep -h 'rendering tier' /home/wallx/.wallx-chromium/kiosk.log`.
- **Get a console while the player runs:** Ctrl+Alt+F2 (log in); Ctrl+Alt+F7 back to the player.
- **Is it running?** `systemctl status wallx-player-agent wallx-player-kiosk`

## 7. Send back
On the board:
```bash
journalctl -u wallx-player-agent -u wallx-player-kiosk -b --no-pager > ~/wallx-logs.txt
```
On the PC (PowerShell):
```powershell
scp YOUR_USER@BOARD_IP:~/wallx-logs.txt $HOME\Desktop\
```
Send: the board details from step 2, the test table with pass/fail, wallx-logs.txt, and photos of anything wrong on screen.

## 8. Remove after testing (optional)
```bash
sudo /opt/wallx-player/install.sh --uninstall --purge
```
Also remove the screen in WallX Play → Screens.
