/**
 * Agent settings. Defaults suit an installed board; each can be overridden by
 * /etc/wallx-player/config.json (written by the installer) or an environment variable
 * (development). Nothing secret lives here: the device credentials are in the state file.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface AgentConfig {
  /** Device API base, e.g. https://wallx-play.web.app/api/v1. */
  apiBase: string;
  /** Where credentials, the current manifest, cached media and play counts are kept. */
  dataDir: string;
  /** Local web server for the kiosk browser (127.0.0.1 only). */
  port: number;
  /** Chromium's DevTools port on 127.0.0.1 (screenshots); 0 = no screenshots. */
  cdpPort: number;
  /** Player version reported to WallX Play. */
  appVersion: string;
  /** Directory with the built player page (index.html and assets). */
  uiDir: string;
  /** Command that reboots the board (the installer allows it with a sudoers rule). */
  rebootCommand: string[];
}

export const APP_VERSION = '0.1.0';

export function loadConfig(env: NodeJS.ProcessEnv = process.env, file = env.WALLX_CONFIG ?? '/etc/wallx-player/config.json'): AgentConfig {
  let fromFile: Partial<AgentConfig> = {};
  try {
    fromFile = JSON.parse(readFileSync(file, 'utf8')) as Partial<AgentConfig>;
  } catch {
    // No config file (development): defaults and environment.
  }
  const dataDir = env.WALLX_DATA_DIR ?? fromFile.dataDir ?? '/var/lib/wallx-player';
  return {
    apiBase: (env.WALLX_API_BASE ?? fromFile.apiBase ?? 'https://wallx-play.web.app/api/v1').replace(/\/+$/, ''),
    dataDir,
    port: Number(env.WALLX_PORT ?? fromFile.port ?? 4510),
    cdpPort: Number(env.WALLX_CDP_PORT ?? fromFile.cdpPort ?? 9222),
    appVersion: APP_VERSION,
    // Installed as /opt/wallx-player/agent.cjs with the page in /opt/wallx-player/ui.
    uiDir: env.WALLX_UI_DIR ?? fromFile.uiDir ?? join(dirname(process.argv[1] ?? '.'), 'ui'),
    rebootCommand: fromFile.rebootCommand ?? ['sudo', '-n', '/sbin/reboot'],
  };
}
