import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { Agent } from '../src/agent';
import type { BrokerConfig, MqttTransport } from '../src/mqtt';
import type { AgentConfig } from '../src/config';
import { PlayLog } from '../src/playlog';
import { createLocalServer } from '../src/server';

const HOUR = 3_600_000;
const video = Buffer.from('fake video bytes '.repeat(500));
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** A fake WallX Play device API with one screen. */
function fakeApi() {
  const s = {
    status: 'pending_pairing' as string,
    manifestVersion: 0,
    revoked: false,
    commands: [] as Array<{ id: string; type: string; createdAt: number }>,
    results: [] as Array<{ id: string; status: string; result?: unknown }>,
    heartbeats: [] as unknown[],
    plays: [] as unknown[],
    registered: 0,
    assetBytes: video,
    mqttConfigAt: null as number | null,
    readings: [] as unknown[],
    readingsStatus: 200,
    timeCalls: 0,
    serverClock: () => Date.now() + 5000,
  };
  let base = '';
  const manifest = () => ({
    specVersion: 1,
    orgId: 'org1',
    screenId: 'scr1',
    version: s.manifestVersion,
    generatedAt: 1,
    layouts: [],
    playlists: [{ id: 'p1', items: [{ id: 'i1', content: { kind: 'media', mediaId: 'm1' }, durationSec: 10, transition: 'none' }] }],
    schedules: [],
    defaultPlaylistId: 'p1',
    fallbackMediaId: null,
    emergency: null,
    assets: [{ mediaId: 'm1', url: `${base}/files/m1`, sha256: sha(video), bytes: video.length, mimeType: 'video/mp4' }],
  });
  const server = createServer((req, res) => {
    const body: Buffer[] = [];
    req.on('data', (c: Buffer) => body.push(c));
    req.on('end', () => {
      const json = (status: number, b: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(b));
      const parsed = body.length ? JSON.parse(Buffer.concat(body).toString()) : null;
      const authed = req.headers.authorization === 'Device dev1:secret1';
      if (req.url === '/files/m1') return res.writeHead(200).end(s.assetBytes);
      if (req.url === '/devices/time') {
        s.timeCalls++;
        return json(200, { serverTime: s.serverClock() });
      }
      if (req.url === '/devices/register') {
        s.registered++;
        expect(parsed.hardware).toMatchObject({ platform: 'linux', appVersion: '0.1.0' });
        return json(201, { deviceId: 'dev1', deviceSecret: 'secret1', pairingCode: 'ABC123', pairingExpiresAt: 9e12, pairingUrl: 'https://x/screens?pair=ABC123' });
      }
      if (!authed || s.revoked) return json(401, { error: 'unauthenticated' });
      switch (req.url) {
        case '/devices/me':
          return json(200, {
            deviceId: 'dev1',
            status: s.status,
            pairingCode: s.status === 'pending_pairing' ? 'ABC123' : null,
            pairingExpiresAt: null,
            pairingUrl: null,
            orgName: 'Acme',
            screen: s.status === 'authorized' ? { id: 'scr1', name: 'Lobby', orientation: 'landscape', resolution: { width: 1920, height: 1080 }, manifestVersion: s.manifestVersion } : null,
            commandsPending: s.commands.length,
            config: { pollSec: 30, heartbeatSec: 300 },
            update: null,
            mqttConfigAt: s.mqttConfigAt,
            brandAt: null,
            serverTime: Date.now() + 5000,
          });
        case '/devices/manifest':
          return json(200, manifest());
        case '/devices/commands': {
          const c = s.commands;
          s.commands = [];
          return json(200, { commands: c });
        }
        case '/devices/commands/result':
          s.results.push(parsed);
          return json(200, { ok: true });
        case '/devices/heartbeat':
          s.heartbeats.push(parsed);
          return json(200, { ok: true });
        case '/devices/plays':
          s.plays.push(parsed);
          return json(200, { ok: true });
        case '/devices/mqtt':
          return json(200, {
            brokers: [{ id: 'b1', host: '10.0.0.2', port: 1883, tls: false, username: null, password: null, clientId: 'wxp-1', subscriptions: [{ topic: 'plant/line1', path: 'temp', sensorDeviceId: 'd1', channel: 'temp', valueType: 'number' }] }],
            serverTime: Date.now(),
          });
        case '/devices/mqtt/readings':
          s.readings.push(parsed);
          return json(200, { results: parsed.batches.map((b: { sensorDeviceId: string }) => ({ sensorDeviceId: b.sensorDeviceId, status: s.readingsStatus, accepted: 1, error: null })), serverTime: Date.now() });
        case '/devices/live':
          return json(200, {
            serverTime: Date.now(),
            refreshSec: 15,
            values: [{ sourceId: 'd1', field: 'temp', name: 'Temp', value: 3, ts: 1_000, staleAfterSec: 600, deviceOnline: false, unit: '°C', valueType: 'number' }],
          });
        default:
          return json(404, { error: 'not_found' });
      }
    });
  });
  return {
    s,
    server,
    start: () => new Promise<string>((r) => server.listen(0, '127.0.0.1', () => r((base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`)))),
  };
}

let dir: string;
let api: ReturnType<typeof fakeApi>;
let agent: Agent;
const servers: Server[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'wallx-agent-'));
  api = fakeApi();
  const base = await api.start();
  servers.push(api.server);
  const config: AgentConfig = { apiBase: base, dataDir: dir, port: 0, cdpPort: 0, appVersion: '0.1.0', uiDir: join(dir, 'ui'), rebootCommand: ['true'] };
  agent = new Agent(config);
});

afterEach(() => {
  agent.stop();
  servers.splice(0).forEach((s) => s.close());
  rmSync(dir, { recursive: true, force: true });
});

describe('Linux player agent', () => {
  it('registers as a Linux player and shows the pairing code', async () => {
    await agent.tick();
    expect(api.s.registered).toBe(1);
    expect(agent.pageState()).toMatchObject({ status: 'pairing', online: true, pairing: { code: 'ABC123' } });
    expect(agent.pageState().clockOffsetMs).toBeGreaterThan(3000);
  });

  it('downloads a published manifest and its media, then switches to it', async () => {
    await agent.tick();
    api.s.status = 'authorized';
    api.s.manifestVersion = 1;
    await agent.tick();
    const state = agent.pageState();
    expect(state.status).toBe('authorized');
    expect(state.manifest?.version).toBe(1);
    expect(state.manifest?.assets[0]?.url).toBe(`/media/${sha(video)}?type=video%2Fmp4`);
    expect(existsSync(join(dir, 'media', sha(video)))).toBe(true);
    expect(api.s.heartbeats.length).toBeGreaterThan(0);

    // Restarted offline: the saved manifest still plays.
    const again = new Agent({ ...agent.config });
    expect(again.pageState().manifest?.version).toBe(1);
  });

  it('never switches to content whose file fails its checksum', async () => {
    await agent.tick();
    api.s.status = 'authorized';
    api.s.manifestVersion = 1;
    api.s.assetBytes = Buffer.from('corrupted');
    await agent.tick();
    expect(agent.pageState().manifest).toBeNull();
    await agent.heartbeat();
    expect(JSON.stringify(api.s.heartbeats.at(-1))).toContain('Checksum mismatch');
  });

  it('runs remote commands and reports their results', async () => {
    await agent.tick();
    api.s.status = 'authorized';
    api.s.commands = [
      { id: 'c1', type: 'diagnostics', createdAt: 1 },
      { id: 'c2', type: 'install_update', createdAt: 1 },
      { id: 'c3', type: 'screenshot', createdAt: 1 },
    ];
    await agent.tick();
    expect(api.s.results.map((r) => [r.id, r.status])).toEqual([['c1', 'done'], ['c2', 'failed'], ['c3', 'failed']]);
    expect(api.s.results[0]!.result).toMatchObject({ platform: 'linux', appVersion: '0.1.0' });
  });

  it('starts over as a new device when the server no longer knows it', async () => {
    await agent.tick();
    api.s.revoked = true;
    await agent.tick();
    api.s.revoked = false;
    await agent.tick();
    expect(api.s.registered).toBe(2);
    expect(agent.pageState().status).toBe('pairing');
  });
});

/** A fake kiosk browser: the DevTools HTTP endpoints and WebSocket, recording what it was asked. */
function fakeBrowser(pageUrl: string) {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    const ws = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
    res.setHeader('content-type', 'application/json');
    if (req.url === '/json') return res.end(JSON.stringify([{ type: 'page', url: 'edge://newtab/', webSocketDebuggerUrl: `${ws}/other` }, { type: 'page', url: pageUrl, webSocketDebuggerUrl: `${ws}/page` }]));
    if (req.url === '/json/version') return res.end(JSON.stringify({ webSocketDebuggerUrl: `${ws}/browser` }));
    res.statusCode = 404;
    res.end('{}');
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (socket, req) => {
    socket.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: { clip?: { scale: number } } };
      calls.push(`${req.url} ${msg.method}${msg.params?.clip ? ` scale=${msg.params.clip.scale.toFixed(3)}` : ''}`);
      const reply = (result: unknown) => socket.send(JSON.stringify({ id: msg.id, result }));
      if (msg.method === 'Page.getLayoutMetrics') reply({ cssVisualViewport: { clientWidth: 1920, clientHeight: 1080 } });
      else if (msg.method === 'Page.captureScreenshot') reply({ data: Buffer.from('jpeg').toString('base64') });
      else if (msg.method === 'Browser.close') {
        reply({});
        socket.close();
      }
    });
  });
  return {
    calls,
    server,
    start: () => new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port))),
  };
}

class FakeTransport implements MqttTransport {
  topics: string[] = [];
  closed = false;
  deliver: (topic: string, payload: string) => void = () => undefined;
  state: (state: 'connecting' | 'connected' | 'error', error: string | null) => void = () => undefined;
  connect(_broker: BrokerConfig, topics: string[], onMessage: FakeTransport['deliver'], onState: FakeTransport['state']) {
    this.topics = topics;
    this.deliver = onMessage;
    this.state = onState;
  }
  close() {
    this.closed = true;
  }
}

describe('MQTT bridge and server clock', () => {
  it('bridges MQTT: connects to the broker, shows values at once and uploads them', async () => {
    const transports: FakeTransport[] = [];
    const bridge = new Agent({ ...agent.config }, undefined, Date.now, {
      mqttTransport: () => {
        const t = new FakeTransport();
        transports.push(t);
        return t;
      },
    });
    await bridge.tick();
    api.s.status = 'authorized';
    api.s.mqttConfigAt = 5;
    await bridge.tick();
    expect(transports).toHaveLength(1);
    expect(transports[0]!.topics).toEqual(['plant/line1']);
    transports[0]!.state('connected', null);
    transports[0]!.deliver('plant/line1', '{"temp": 6.5}');

    // This screen shows the value before the cloud has it.
    const live = JSON.parse((await bridge.passthrough('/devices/live'))!);
    expect(live.values[0]).toMatchObject({ value: 6.5, deviceOnline: true });

    await bridge.flushMqtt();
    expect(api.s.readings).toEqual([{ batches: [{ sensorDeviceId: 'd1', ts: expect.any(Number), readings: [{ channel: 'temp', value: 6.5 }] }] }]);
    await bridge.heartbeat();
    expect(api.s.heartbeats.at(-1)).toMatchObject({ mqtt: [{ brokerId: 'b1', state: 'connected', messages: 1 }] });

    // A busy server: the value is sent again next time.
    api.s.readingsStatus = 429;
    transports[0]!.deliver('plant/line1', '{"temp": 7}');
    await bridge.flushMqtt();
    expect(bridge.mqtt.buffer.size).toBe(1);

    // Not a bridge any more.
    api.s.mqttConfigAt = null;
    await bridge.tick();
    expect(transports[0]!.closed).toBe(true);
    expect(bridge.mqtt.active).toBe(false);
    bridge.stop();
  });

  it('measures the server clock and tells the page when the board clock jumps', async () => {
    let wall = Date.UTC(2026, 11, 4, 10);
    let mono = 50_000;
    api.s.serverClock = () => wall + 7_000;
    const synced = new Agent({ ...agent.config }, undefined, () => wall, { mono: () => mono });
    await synced.measureClock(3, 0);
    expect(api.s.timeCalls).toBe(3);
    expect(synced.pageState().clockOffsetMs).toBe(7_000);

    let states = 0;
    synced.on('state', () => states++);
    await synced.clockCheck();
    expect(states).toBe(1);
    await synced.clockCheck();
    expect(states).toBe(1); // nothing changed

    // NTP sets the board clock an hour forward; the measured server time does not move.
    wall += 3_600_000;
    mono += 1_000;
    await synced.clockCheck();
    expect(states).toBe(2);
    expect(synced.pageState().clockOffsetMs).toBe(7_000 + 1_000 - 3_600_000);
  });
});

describe('kiosk browser (DevTools)', () => {
  it('takes screenshots of the player page, at most 1280 px wide', async () => {
    const browser = fakeBrowser('http://127.0.0.1:4510/');
    const cdpPort = await browser.start();
    servers.push(browser.server);
    const withCdp = new Agent({ ...agent.config, port: 4510, cdpPort });
    await withCdp.tick();
    api.s.status = 'authorized';
    api.s.commands = [{ id: 's1', type: 'screenshot', createdAt: 1 }];
    await withCdp.tick();
    expect(api.s.results.map((r) => [r.id, r.status])).toEqual([['s1', 'done']]);
    expect(browser.calls).toEqual(['/page Page.getLayoutMetrics', '/page Page.captureScreenshot scale=0.667']);
  });

  it('gives a page that stopped reporting a fresh browser, at most every few minutes', async () => {
    const browser = fakeBrowser('http://127.0.0.1:4510/');
    const cdpPort = await browser.start();
    servers.push(browser.server);
    let now = Date.UTC(2026, 11, 4, 10);
    const watched = new Agent({ ...agent.config, port: 4510, cdpPort }, undefined, () => now);
    watched.report({ playing: null });
    now += 2 * 60_000;
    expect(await watched.checkPage()).toBe(false); // reported 2 minutes ago: fine
    now += 2 * 60_000;
    expect(await watched.checkPage()).toBe(true); // 4 minutes of silence: restart
    expect(browser.calls).toEqual(['/browser Browser.close']);
    now += 60_000;
    expect(await watched.checkPage()).toBe(false); // just restarted: give it time
    watched.report({ playing: null });
    now += 60_000;
    expect(await watched.checkPage()).toBe(false);
  });
});

describe('local server', () => {
  it('serves cached media with Range, the state, reports and play counts', async () => {
    await agent.tick();
    api.s.status = 'authorized';
    api.s.manifestVersion = 1;
    await agent.tick();
    writeFileSync(join(dir, 'index.html'), '<html></html>');
    const local = createLocalServer(agent);
    servers.push(local);
    await new Promise<void>((r) => local.listen(0, '127.0.0.1', () => r()));
    const port = (local.address() as AddressInfo).port;
    const get = (path: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; body: Buffer; headers: Record<string, unknown> }>((resolve) => {
        request({ host: '127.0.0.1', port, path, headers }, (res) => {
          const c: Buffer[] = [];
          res.on('data', (d: Buffer) => c.push(d));
          res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(c), headers: res.headers }));
        }).end();
      });
    const post = (path: string, body: unknown) =>
      fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }).then((r) => r.json());

    const part = await get(`/media/${sha(video)}?type=video%2Fmp4`, { Range: 'bytes=0-99' });
    expect(part.status).toBe(206);
    expect(part.body.length).toBe(100);
    expect(part.headers['content-range']).toBe(`bytes 0-99/${video.length}`);
    expect((await get('/media/..%2F..%2Fetc%2Fpasswd')).status).toBe(400);
    expect((await get('/media/../../etc/passwd')).status).not.toBe(200);

    const state = JSON.parse((await get('/local/state')).body.toString());
    expect(state).toMatchObject({ status: 'authorized', manifest: { version: 1 } });

    await post('/local/report', { display: { width: 3840, height: 2160 }, playing: { playlistId: 'p1', itemId: 'i1', source: 'default' } });
    await agent.heartbeat();
    expect(api.s.heartbeats.at(-1)).toMatchObject({ display: { width: 3840, height: 2160 }, playing: { itemId: 'i1' } });
    expect((await post('/local/play/start', { kind: 'media', id: 'm1' })).handle).toBeGreaterThan(0);
    expect(agent.plays.snapshot()[0]).toMatchObject({ kind: 'media', id: 'm1', plays: 1 });
    expect(await post('/local/play/start', { kind: 'nope', id: 'x' })).toEqual({ error: 'invalid' });
  });
});

describe('play log', () => {
  it('splits time across hours and keeps a batch until the server confirms it', () => {
    let now = 10 * HOUR + 30 * 60_000;
    const log = new PlayLog(null, () => now);
    const h = log.start('media', 'm1');
    now += 45 * 60_000; // 30 min in hour 10, 15 min in hour 11
    log.end(h);
    log.addUptime(120, true);
    now = 12 * HOUR + 1;
    const batch = log.nextBatch()!;
    expect(batch.buckets.map((b) => [b.hour / HOUR, b.plays, b.seconds])).toEqual([[10, 1, 1800], [11, 0, 900]]);
    expect(log.nextBatch()!.id).toBe(batch.id); // not confirmed yet: same batch
    log.acknowledge(batch.id);
    expect(log.nextBatch()).toBeNull();
  });
});
