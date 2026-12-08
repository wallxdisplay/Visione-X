import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';

// The installer's config helper is plain CommonJS (it runs on the board without a build).
const configure = createRequire(import.meta.url)('../../packaging/configure.cjs') as {
  write: (file: string, apiBase?: string, session?: string) => string;
  get: (file: string, key: string) => string;
};

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wallx-config-'));
  file = join(dir, 'config.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('installer config', () => {
  it('writes defaults on a fresh install, and the agent reads them', () => {
    expect(configure.write(file)).toBe('cage');
    const config = loadConfig({}, file);
    expect(config).toMatchObject({ apiBase: 'https://wallx-play.web.app/api/v1', port: 4510, cdpPort: 9222, dataDir: '/var/lib/wallx-player' });
  });

  it('keeps what the owner set when the installer runs again', () => {
    writeFileSync(file, JSON.stringify({ apiBase: 'https://example.test/api/v1', cdpPort: 0, session: 'x11', chromiumFlags: ['--use-gl=egl', '--foo'] }));
    expect(configure.write(file)).toBe('x11');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved).toMatchObject({ apiBase: 'https://example.test/api/v1', cdpPort: 0, port: 4510, session: 'x11' });
    expect(configure.get(file, 'chromiumFlags')).toBe('--use-gl=egl\n--foo');
    expect(configure.get(file, 'cdpPort')).toBe('0');
    expect(configure.get(file, 'render')).toBe('auto');
    // Options given to the installer win.
    expect(configure.write(file, 'http://192.168.1.5:5001/api/v1/', 'cage')).toBe('cage');
    expect(configure.get(file, 'apiBase')).toBe('http://192.168.1.5:5001/api/v1');
  });

  it('refuses a session or server address it does not know', () => {
    expect(() => configure.write(file, undefined, 'gnome')).toThrow(/cage or x11/);
    expect(() => configure.write(file, 'not a url')).toThrow(/Not a URL/);
  });

  it('starts again from defaults if the file is damaged', () => {
    writeFileSync(file, '{ broken');
    expect(configure.write(file)).toBe('cage');
    expect(configure.get(file, 'port')).toBe('4510');
  });
});
