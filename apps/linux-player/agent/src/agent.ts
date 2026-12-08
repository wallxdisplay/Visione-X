/**
 * The Linux player's agent: everything the Android PlayerEngine does except drawing. It
 * registers and pairs the board, polls /devices/me, downloads each new manifest and its media
 * before switching to it (so the screen never shows half-downloaded content), runs remote
 * commands, sends heartbeats, counts uptime and uploads proof-of-play. The kiosk page asks it
 * for the current state and reports what it shows.
 */
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { Manifest } from '@wallx-play/layout-spec';
import { DEVICE_HEARTBEAT_SEC, DEVICE_POLL_SEC, MQTT_CONFIG_REFRESH_SEC, MQTT_FLUSH_SEC, type DeviceLiveResponse, type DeviceStateResponse } from '@wallx-play/shared';
import { ApiError, DeviceApi, type CommandItem } from './api';
import { AssetCache } from './cache';
import { captureScreenshot, closeBrowser } from './cdp';
import { ClockSync } from './clock';
import type { AgentConfig } from './config';
import { MqttBridge, MqttJsTransport, type MqttTransport } from './mqtt';
import { PlayLog } from './playlog';
import { EMPTY_STATE, readJson, writeJson, type AgentState } from './store';
import { boardModel, freeDiskMb, osDescription, vitals } from './system';

/** The page reports every 30 s; this long without a report means it hung or crashed. */
export const PAGE_STALL_MS = 3 * 60_000;
/** Sync groups: measure the server clock again this often. */
export const CLOCK_RESYNC_MS = 10 * 60_000;

export type PlayerStatus = 'starting' | 'pairing' | 'pending_authorization' | 'authorized' | 'offline_unpaired';

/** What the page needs to draw (GET /local/state). */
export interface PageState {
  status: PlayerStatus;
  online: boolean;
  pairing: { code: string; url: string | null; expiresAt: number | null } | null;
  orgName: string | null;
  screenName: string | null;
  /** Current manifest with asset URLs pointing at the local cache; null before the first publish. */
  manifest: Manifest | null;
  /** Download progress of a new manifest (0–100), null when idle. */
  downloading: number | null;
  /** Raw /devices/brand response, null for WallX Play. */
  brand: unknown;
  /** Server time minus local time (ms), for sync groups. */
  clockOffsetMs: number;
  appVersion: string;
}

export interface PageReport {
  display?: { width: number; height: number };
  playing?: { playlistId: string | null; itemId: string | null; source: string } | null;
  errors?: string[];
}

export class Agent extends EventEmitter {
  readonly cache: AssetCache;
  readonly plays: PlayLog;
  private state: AgentState;
  private status: PlayerStatus = 'starting';
  private online = false;
  private me: DeviceStateResponse | null = null;
  private manifest: Manifest | null = null;
  private downloading: number | null = null;
  private brand: unknown = null;
  /** Server time minus local wall-clock time, from the last /devices/me (rough, ± network delay). */
  private meOffsetMs = 0;
  /** Precise server clock (round trips to /devices/time), measured while a sync group plays. */
  private readonly clockSync = new ClockSync();
  private lastClockMeasure = Number.NEGATIVE_INFINITY;
  private publishedOffset = 0;
  private measuring = false;
  readonly mqtt: MqttBridge;
  /** undefined = not fetched yet (or fetching failed): fetch on the next poll. */
  private mqttConfigAt: number | null | undefined = undefined;
  private mqttFetchedAt = 0;
  /** MQTT values this bridge received, shown at once (key sourceId/field). */
  private readonly localLive = new Map<string, { value: number; ts: number }>();
  private liveNudge: NodeJS.Timeout | null = null;
  private readonly mono: () => number;
  private display = { width: 1920, height: 1080 };
  private playing: PageReport['playing'] = null;
  private errors: string[] = [];
  private lastPageReport = 0;
  private syncing = false;
  private lastBrowserRestart = 0;
  private readonly startedAt: number;
  private readonly passCache = new Map<string, string>();
  private timers: NodeJS.Timeout[] = [];

  constructor(
    readonly config: AgentConfig,
    readonly api = new DeviceApi(config.apiBase),
    private readonly clock: () => number = Date.now,
    options: { mono?: () => number; mqttTransport?: () => MqttTransport } = {},
  ) {
    super();
    this.startedAt = clock();
    this.mono = options.mono ?? (() => performance.now());
    this.mqtt = new MqttBridge(options.mqttTransport ?? (() => new MqttJsTransport()), () => this.serverNow(), (key, value, ts) => this.applyLocal(key, value, ts));
    this.state = readJson<AgentState>(this.file('state.json'), EMPTY_STATE);
    this.cache = new AssetCache(join(config.dataDir, 'media'));
    this.plays = new PlayLog(this.file('plays.json'), clock);
    this.manifest = this.loadManifest();
    this.brand = readJson<unknown>(this.file('brand.json'), null);
  }

  private file(name: string) {
    return join(this.config.dataDir, name);
  }

  private get auth(): string | null {
    return this.state.deviceId && this.state.deviceSecret ? `Device ${this.state.deviceId}:${this.state.deviceSecret}` : null;
  }

  private saveState() {
    // Credentials: readable by the agent's user only.
    writeJson(this.file('state.json'), this.state, 0o600);
  }

  /** The saved manifest (works offline), with asset URLs rewritten to the local cache. */
  private loadManifest(): Manifest | null {
    const path = this.file('manifest.json');
    if (!existsSync(path)) return null;
    try {
      return Manifest.parse(JSON.parse(readFileSync(path, 'utf8')));
    } catch {
      return null;
    }
  }

  pageState(): PageState {
    const pairingCode = this.me?.pairingCode ?? null;
    return {
      status: this.status,
      online: this.online,
      pairing: pairingCode ? { code: pairingCode, url: this.me?.pairingUrl ?? null, expiresAt: this.me?.pairingExpiresAt ?? null } : null,
      orgName: this.me?.orgName ?? null,
      screenName: this.me?.screen?.name ?? null,
      manifest: this.manifest ? localManifest(this.manifest) : null,
      downloading: this.downloading,
      brand: this.brand,
      clockOffsetMs: Math.round(this.serverNow() - this.clock()),
      appVersion: this.config.appVersion,
    };
  }

  /** The page's periodic report: what it shows, its size, errors. Also tells the agent the page is alive. */
  report(r: PageReport): void {
    // The first thing the page shows after a start goes to WallX Play now, not at the next heartbeat.
    const firstPlaying = this.playing === null && !!r.playing;
    this.lastPageReport = this.clock();
    if (r.display) this.display = r.display;
    if (r.playing !== undefined) this.playing = r.playing;
    for (const e of r.errors ?? []) this.addError(e);
    if (firstPlaying) void this.heartbeat();
  }

  addError(message: string): void {
    this.errors = [...this.errors, message.slice(0, 300)].slice(-20);
  }

  private changed() {
    this.emit('state');
  }

  // ---------------------------------------------------------------- loops

  start(): void {
    void this.tick();
    this.timers.push(setInterval(() => void this.tick(), DEVICE_POLL_SEC * 1000));
    this.timers.push(setInterval(() => void this.heartbeat(), DEVICE_HEARTBEAT_SEC * 1000));
    this.timers.push(setInterval(() => this.countUptime(60), 60_000));
    this.timers.push(setInterval(() => void this.uploadPlays(), 5 * 60_000));
    this.timers.push(setInterval(() => void this.checkPage(), 60_000));
    this.timers.push(setInterval(() => void this.clockCheck(), 15_000));
    this.timers.push(setInterval(() => void this.mqttLoop(), MQTT_FLUSH_SEC * 1000));
  }

  stop(): void {
    this.timers.forEach(clearInterval);
    this.timers = [];
    if (this.liveNudge) clearTimeout(this.liveNudge);
    this.liveNudge = null;
    this.mqtt.stop();
    this.plays.checkpoint();
    this.plays.save();
  }

  /** One poll: register if needed, read the device state, follow manifest / command / brand changes. */
  async tick(): Promise<void> {
    try {
      if (!this.auth) await this.register();
      const me = await this.api.me(this.auth!);
      this.me = me;
      this.online = true;
      this.meOffsetMs = me.serverTime - this.clock();
      const before = this.status;
      this.status = me.status === 'authorized' ? 'authorized' : me.status === 'pending_authorization' ? 'pending_authorization' : 'pairing';
      if (me.status === 'authorized' && me.screen && me.screen.manifestVersion > 0 && me.screen.manifestVersion !== this.state.manifestVersion) {
        await this.syncManifest();
      }
      const mqttConfigAt = me.status === 'authorized' ? (me.mqttConfigAt ?? null) : null;
      if (mqttConfigAt !== this.mqttConfigAt) {
        this.mqttConfigAt = mqttConfigAt;
        await this.refreshMqtt();
      }
      if (me.commandsPending > 0) await this.runCommands();
      if (me.brandAt !== this.state.brandAt) await this.syncBrand(me.brandAt);
      if (before !== this.status) {
        if (before === 'starting' || before === 'pairing') void this.heartbeat();
        this.changed();
      }
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        // Revoked or unknown to the server: start over as a new device (pairing again).
        this.reset();
        this.changed();
        return;
      }
      if (this.online) {
        this.online = false;
        this.changed();
      }
      if (!this.auth && this.status === 'starting') {
        this.status = 'offline_unpaired';
        this.changed();
      }
    }
  }

  private async register(): Promise<void> {
    const r = await this.api.register({
      platform: 'linux',
      ...boardModel(),
      os: osDescription(),
      appVersion: this.config.appVersion,
      display: this.display,
    });
    this.state = { ...EMPTY_STATE, deviceId: r.deviceId, deviceSecret: r.deviceSecret };
    this.saveState();
  }

  /** Forget the device (revoked or reset): credentials, content, counts. */
  private reset(): void {
    this.state = { ...EMPTY_STATE };
    this.saveState();
    rmSync(this.file('manifest.json'), { force: true });
    rmSync(this.file('brand.json'), { force: true });
    this.cache.clear();
    this.plays.clear();
    this.manifest = null;
    this.brand = null;
    this.me = null;
    this.status = 'starting';
    this.mqtt.stop();
    this.mqttConfigAt = undefined;
    this.localLive.clear();
  }

  /** Downloads the published manifest and all its media, then switches to it. */
  async syncManifest(): Promise<void> {
    if (this.syncing || !this.auth) return;
    this.syncing = true;
    try {
      const text = await this.api.manifestText(this.auth);
      const manifest = Manifest.parse(JSON.parse(text));
      this.downloading = 0;
      this.changed();
      await this.cache.ensureAll(manifest.assets, (p) => {
        if (p !== this.downloading) {
          this.downloading = p;
          this.emit('progress', p);
        }
      });
      writeJson(this.file('manifest.json'), manifest);
      this.manifest = manifest;
      this.state.manifestVersion = manifest.version;
      this.saveState();
      this.cache.prune(manifest.assets);
      await this.heartbeat(); // tell WallX Play the new content is on screen
    } catch (err) {
      this.addError(`Content download failed: ${String(err instanceof Error ? err.message : err)}`);
    } finally {
      this.syncing = false;
      this.downloading = null;
      this.changed();
    }
  }

  private async syncBrand(brandAt: number | null): Promise<void> {
    if (!this.auth) return;
    if (brandAt === null) {
      this.brand = null;
      rmSync(this.file('brand.json'), { force: true });
    } else {
      this.brand = JSON.parse(await this.api.passthrough(this.auth, '/devices/brand'));
      writeJson(this.file('brand.json'), this.brand);
    }
    this.state.brandAt = brandAt;
    this.saveState();
    this.changed();
  }

  // ---------------------------------------------------------------- commands

  async runCommands(): Promise<void> {
    if (!this.auth) return;
    const { commands } = await this.api.commands(this.auth);
    for (const c of commands) await this.runCommand(c);
  }

  private async runCommand(c: CommandItem): Promise<void> {
    const auth = this.auth!;
    const done = (result: Record<string, unknown> | null = null, screenshotJpegBase64: string | null = null) =>
      this.api.commandResult(auth, { id: c.id, status: 'done', result, screenshotJpegBase64 });
    const failed = (message: string) => this.api.commandResult(auth, { id: c.id, status: 'failed', result: { error: message } });
    try {
      switch (c.type) {
        case 'refresh':
          this.state.manifestVersion = 0; // fetch again even if the version did not change
          await this.syncManifest();
          this.emit('reload');
          await done();
          break;
        case 'restart_app':
          await done();
          this.restart();
          break;
        case 'reboot':
          await done({ note: 'Rebooting the board' });
          this.reboot();
          break;
        case 'clear_cache':
          this.cache.clear();
          this.state.manifestVersion = 0;
          this.saveState();
          await this.syncManifest();
          await done();
          break;
        case 'screenshot': {
          if (!this.config.cdpPort) {
            await failed('Screenshots are switched off on this player.');
            break;
          }
          const jpeg = await captureScreenshot(this.config.cdpPort, `http://127.0.0.1:${this.config.port}`);
          await done(null, jpeg);
          break;
        }
        case 'diagnostics':
          await done(this.diagnostics());
          break;
        case 'install_update':
          await failed('Linux players are updated by running the installer again.');
          break;
        default:
          await failed(`Unknown command: ${c.type}`);
      }
    } catch (err) {
      await failed(String(err instanceof Error ? err.message : err)).catch(() => undefined);
    }
  }

  /** Restart the whole player: a fresh browser and agent (systemd starts both again). */
  private restart(): void {
    this.emit('reload');
    this.stop();
    const exit = () => setTimeout(() => process.exit(0), 500);
    if (this.config.cdpPort) void closeBrowser(this.config.cdpPort).catch(() => undefined).finally(exit);
    else exit();
  }

  /** Watchdog: a page that stopped reporting (hung or crashed renderer) gets a fresh browser. */
  async checkPage(): Promise<boolean> {
    if (!this.config.cdpPort) return false;
    const now = this.clock();
    if (now - Math.max(this.lastPageReport, this.startedAt, this.lastBrowserRestart) < PAGE_STALL_MS) return false;
    this.lastBrowserRestart = now;
    const message = this.lastPageReport
      ? 'The player page stopped responding; restarting the browser.'
      : 'The player page has not reported since the browser started (blank page or crashed renderer?); restarting the browser.';
    this.addError(message);
    console.warn(`WallX Play agent: ${message}`);
    await closeBrowser(this.config.cdpPort).catch((e: unknown) => console.warn(`WallX Play agent: could not close the browser: ${String(e)}`));
    return true;
  }

  private reboot(): void {
    const [cmd, ...args] = this.config.rebootCommand;
    const child = spawn(cmd!, args, { stdio: 'ignore', detached: true });
    child.on('error', () => this.restart());
    child.on('exit', (code) => code !== 0 && this.restart());
    child.unref();
  }

  private diagnostics(): Record<string, unknown> {
    return {
      platform: 'linux',
      ...boardModel(),
      os: osDescription(),
      appVersion: this.config.appVersion,
      manifestVersion: this.state.manifestVersion,
      storageFreeMb: freeDiskMb(this.config.dataDir),
      vitals: vitals(this.startedAt, this.clock()),
      pageSeenSecondsAgo: this.lastPageReport ? Math.round((this.clock() - this.lastPageReport) / 1000) : null,
      errors: this.errors,
    };
  }

  // ---------------------------------------------------------------- reports

  async heartbeat(): Promise<void> {
    if (!this.auth || this.status !== 'authorized') return;
    const errors = this.errors;
    try {
      await this.api.heartbeat(this.auth, {
        appVersion: this.config.appVersion,
        display: this.display,
        storageFreeMb: freeDiskMb(this.config.dataDir),
        playing: this.playing ?? null,
        manifestVersion: this.state.manifestVersion || null,
        errors,
        vitals: vitals(this.startedAt, this.clock()),
        ...(this.mqtt.active ? { mqtt: this.mqtt.status() } : {}),
      });
      this.errors = this.errors.slice(errors.length);
    } catch {
      // Next heartbeat retries; errors are kept.
    }
  }

  /** Counts uptime while the page is on screen (it reports every 30 s). */
  countUptime(seconds: number): void {
    const pageAlive = this.clock() - this.lastPageReport < 2 * 60_000;
    if (pageAlive && this.status === 'authorized') this.plays.addUptime(seconds, this.online);
    this.plays.save();
  }

  async uploadPlays(): Promise<void> {
    if (!this.auth || this.status !== 'authorized') return;
    for (let i = 0; i < 10; i++) {
      const batch = this.plays.nextBatch();
      if (!batch) return;
      try {
        await this.api.plays(this.auth, { batchId: batch.id, buckets: batch.buckets, uptime: batch.uptime });
        this.plays.acknowledge(batch.id);
      } catch (err) {
        // Refused for good (e.g. too old): drop it; network trouble: try again later.
        if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429) this.plays.acknowledge(batch.id);
        else return;
      }
    }
  }

  /** Live values, readings and data sources for the page: fresh when online, last copy when not. */
  async passthrough(path: '/devices/live' | '/devices/live/history' | '/devices/data'): Promise<string | null> {
    if (this.auth && this.status === 'authorized') {
      try {
        const text = await this.api.passthrough(this.auth, path);
        this.passCache.set(path, text);
        return path === '/devices/live' ? this.withLocalValues(text) : text;
      } catch {
        // Offline: last copy below.
      }
    }
    const cached = this.passCache.get(path) ?? null;
    return cached !== null && path === '/devices/live' ? this.withLocalValues(cached) : cached;
  }

  /** Live values with newer readings this bridge got over MQTT (also offline: the broker is local). */
  private withLocalValues(text: string): string {
    if (this.localLive.size === 0) return text;
    try {
      const live = JSON.parse(text) as DeviceLiveResponse;
      for (const v of live.values) {
        const local = this.localLive.get(`${v.sourceId}/${v.field}`);
        if (local && (v.ts === null || v.ts < local.ts)) Object.assign(v, { value: local.value, ts: local.ts, deviceOnline: true });
      }
      return JSON.stringify(live);
    } catch {
      return text;
    }
  }

  private applyLocal(key: string, value: number, ts: number): void {
    this.localLive.set(key, { value, ts });
    // Tell the page (at most once a second) so it asks for the values now, not at its next poll.
    this.liveNudge ??= setTimeout(() => {
      this.liveNudge = null;
      this.emit('live');
    }, 1000);
  }

  // ---------------------------------------------------------------- MQTT bridge

  async refreshMqtt(): Promise<void> {
    if (this.mqttConfigAt === null || !this.auth) {
      this.mqtt.stop();
      return;
    }
    try {
      this.mqtt.apply((await this.api.mqtt(this.auth)).brokers);
      this.mqttFetchedAt = this.clock();
    } catch (err) {
      this.mqttConfigAt = undefined; // try again on the next poll
      this.addError(`MQTT configuration failed: ${String(err instanceof Error ? err.message : err)}`);
    }
  }

  /** Every MQTT_FLUSH_SEC: keep the connections up, refresh the configuration now and then, upload. */
  async mqttLoop(): Promise<void> {
    if (!this.mqtt.active) return;
    this.mqtt.maintain();
    if (this.clock() - this.mqttFetchedAt > MQTT_CONFIG_REFRESH_SEC * 1000) await this.refreshMqtt();
    await this.flushMqtt();
  }

  async flushMqtt(): Promise<void> {
    if (!this.auth) return;
    const batches = this.mqtt.buffer.drain();
    for (let i = 0; i < batches.length; i += 50) {
      const chunk = batches.slice(i, i + 50);
      try {
        const res = await this.api.mqttReadings(this.auth, { batches: chunk });
        // Busy or failing server: keep those values for the next upload; refused ones are dropped.
        const retry = new Set(res.results.filter((r) => r.status === 429 || r.status >= 500).map((r) => r.sensorDeviceId));
        if (retry.size) this.mqtt.buffer.restore(chunk.filter((b) => retry.has(b.sensorDeviceId)));
      } catch {
        this.mqtt.buffer.restore(batches.slice(i));
        return;
      }
    }
  }

  // ---------------------------------------------------------------- server clock

  /** Server time as best known: the measured clock (monotonic) when there is one, else the device clock corrected by /me. */
  serverNow(): number {
    const offset = this.clockSync.offsetMs;
    return offset !== null ? this.mono() + offset : this.clock() + this.meOffsetMs;
  }

  /** A few quick round trips to /devices/time; ClockSync keeps the most accurate. */
  async measureClock(samples = 5, gapMs = 200): Promise<void> {
    this.measuring = true;
    try {
      for (let i = 0; i < samples; i++) {
        try {
          const sentAt = this.mono();
          const { serverTime } = await this.api.time();
          this.clockSync.add(sentAt, this.mono(), serverTime);
        } catch {
          // Next sample.
        }
        if (i < samples - 1) await new Promise((r) => setTimeout(r, gapMs));
      }
      this.lastClockMeasure = this.mono();
    } finally {
      this.measuring = false;
    }
  }

  /**
   * Every 15 s: in a sync group, measure the clock (first time, then every CLOCK_RESYNC_MS). And
   * when the board's wall clock jumps (NTP after boot) the page gets the new offset at once.
   */
  async clockCheck(): Promise<void> {
    if (this.manifest?.sync && !this.measuring && (this.clockSync.offsetMs === null || this.mono() - this.lastClockMeasure > CLOCK_RESYNC_MS)) {
      await this.measureClock();
    }
    const offset = Math.round(this.serverNow() - this.clock());
    if (Math.abs(offset - this.publishedOffset) > 50) {
      this.publishedOffset = offset;
      this.changed();
    }
  }
}

/** Asset URLs → the agent's local media route (the page never downloads from the internet). */
export function localManifest(m: Manifest): Manifest {
  return { ...m, assets: m.assets.map((a) => ({ ...a, url: `/media/${a.sha256}?type=${encodeURIComponent(a.mimeType)}` })) };
}
