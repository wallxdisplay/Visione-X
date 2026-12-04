/** Small JSON files on disk, written atomically (temp file + rename) so a power cut never leaves half a file. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(file: string, value: unknown, mode?: number): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), mode !== undefined ? { mode } : undefined);
  renameSync(tmp, file);
}

/** What the agent keeps between restarts. The secret file is readable by the agent's user only. */
export interface AgentState {
  deviceId: string | null;
  deviceSecret: string | null;
  /** Version of the manifest saved as manifest.json (0 = none yet). */
  manifestVersion: number;
  /** When the brand was last fetched (from /devices/me brandAt). */
  brandAt: number | null;
}

export const EMPTY_STATE: AgentState = { deviceId: null, deviceSecret: null, manifestVersion: 0, brandAt: null };
