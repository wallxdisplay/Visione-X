/**
 * What the board is: model (device tree), distribution and kernel, and its vitals for the
 * heartbeat. Everything is read from /proc, /sys and /etc so it works on any distribution
 * without extra tools; values that cannot be read fall back to something generic.
 */
import { readdirSync, readFileSync, statfsSync } from 'node:fs';
import { arch, freemem, release, totalmem, uptime } from 'node:os';

const read = (file: string): string | null => {
  try {
    return readFileSync(file, 'utf8').replace(/\0/g, '').trim() || null;
  } catch {
    return null;
  }
};

/** "Banana Pi BPI-M5" from the device tree, else the DMI product name, else "Linux device". */
export function boardModel(): { manufacturer: string; model: string } {
  const model = read('/proc/device-tree/model') ?? read('/sys/firmware/devicetree/base/model') ?? read('/sys/class/dmi/id/product_name') ?? 'Linux device';
  const vendor = read('/sys/class/dmi/id/sys_vendor');
  const manufacturer = vendor ?? (/banana\s*pi|bpi/i.test(model) ? 'Banana Pi' : model.split(/\s+/)[0] ?? 'Linux');
  return { manufacturer: manufacturer.slice(0, 80), model: model.slice(0, 80) };
}

/** "Armbian 24.5.1 Bookworm · Linux 6.6.31 · arm64". */
export function osDescription(): string {
  const osRelease = read('/etc/os-release') ?? '';
  const pretty = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(osRelease)?.[1];
  const kernel = release().split('-')[0];
  return [pretty, `Linux ${kernel}`, arch()].filter(Boolean).join(' · ').slice(0, 80);
}

export function freeDiskMb(dir: string): number | null {
  try {
    const s = statfsSync(dir);
    return Math.floor((s.bavail * s.bsize) / 1_048_576);
  } catch {
    return null;
  }
}

/** Ethernet, Wi-Fi or other from the first network interface that is up (not loopback). */
export function networkType(): 'ethernet' | 'wifi' | 'cellular' | 'other' | 'none' {
  try {
    for (const name of readdirSync('/sys/class/net')) {
      if (name === 'lo') continue;
      if (read(`/sys/class/net/${name}/operstate`) !== 'up') continue;
      if (read(`/sys/class/net/${name}/wireless`) !== null || /^wl/.test(name)) return 'wifi';
      if (/^(ww|usb|rmnet)/.test(name)) return 'cellular';
      if (/^(en|eth)/.test(name)) return 'ethernet';
      return 'other';
    }
    return 'none';
  } catch {
    return 'other';
  }
}

export function vitals(startedAt: number, now: number) {
  return {
    memAvailMb: Math.floor(freemem() / 1_048_576),
    memTotalMb: Math.floor(totalmem() / 1_048_576),
    deviceUptimeMin: Math.floor(uptime() / 60),
    appUptimeMin: Math.floor((now - startedAt) / 60_000),
    network: networkType(),
  };
}
