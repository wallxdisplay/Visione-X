/**
 * The player as an MQTT bridge (Enterprise MQTT sensors), as on the Android player (Mqtt.kt): it
 * connects to the brokers this screen bridges, routes each message to its sensor channels, keeps
 * the latest value per channel for upload to /devices/mqtt/readings every MQTT_FLUSH_SEC, shows it
 * on this screen at once, and reports each connection's state in the heartbeat.
 */
import { connect, type MqttClient } from 'mqtt';
import type { DeviceMqttResponse, MqttBridgeStatus, MqttReadingsBody, MqttState } from '@wallx-play/shared';

export type BrokerConfig = DeviceMqttResponse['brokers'][number];
type Subscription = BrokerConfig['subscriptions'][number];
export type MqttBatch = MqttReadingsBody['batches'][number];

// ---------------------------------------------------------------- payload → value

const TRUE = new Set(['true', 'on', 'yes', '1', 'open', 'high', 'active']);
const FALSE = new Set(['false', 'off', 'no', '0', 'closed', 'close', 'low', 'inactive']);
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** A JSON scalar: its text and whether it was a string (as kotlinx JsonPrimitive). */
interface Scalar {
  content: string;
  isString: boolean;
}

const asScalar = (v: unknown): Scalar | null => {
  if (typeof v === 'string') return { content: v, isString: true };
  if (typeof v === 'number' || typeof v === 'boolean') return { content: String(v), isString: false };
  return null;
};

function wholePayload(payload: string): Scalar | null {
  const t = payload.trim();
  if (!t) return null;
  try {
    const parsed: unknown = JSON.parse(t);
    if (parsed === null) return { content: 'null', isString: false };
    return asScalar(parsed) ?? { content: t, isString: true };
  } catch {
    return { content: t, isString: true };
  }
}

function atPath(payload: string, path: string): Scalar | null {
  let node: unknown;
  try {
    node = JSON.parse(payload);
  } catch {
    return null;
  }
  for (const key of path.split('.')) {
    if (Array.isArray(node)) node = /^\d+$/.test(key) ? node[Number(key)] : undefined;
    else if (node && typeof node === 'object') node = (node as Record<string, unknown>)[key];
    else return null;
    if (node === undefined || node === null) return null;
  }
  return asScalar(node);
}

/**
 * The channel value in an MQTT payload: [path] picks a field of a JSON payload ("data.temp",
 * "sensors.0.value"); without it the whole payload is the value ("23.5", "ON", "true"). Null when
 * the value is missing or of the wrong kind.
 */
export function mqttValue(payload: string, path: string | null, valueType: 'number' | 'boolean'): number | boolean | null {
  const raw = path === null ? wholePayload(payload) : atPath(payload, path);
  if (!raw) return null;
  const s = raw.content.trim();
  if (valueType === 'boolean') {
    const lower = s.toLowerCase();
    if (TRUE.has(lower)) return true;
    if (FALSE.has(lower)) return false;
    return DECIMAL.test(s) ? Number(s) !== 0 : null;
  }
  if (!raw.isString && (s === 'true' || s === 'false')) return s === 'true' ? 1 : 0;
  if (!DECIMAL.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------- latest values to upload

/** Latest value per channel since the last upload: a chatty topic costs one reading per upload. */
export class MqttBuffer {
  private latest = new Map<string, { sensorDeviceId: string; channel: string; value: number | boolean; ts: number }>();

  put(sensorDeviceId: string, channel: string, value: number | boolean, ts: number): void {
    const key = `${sensorDeviceId}\u0000${channel}`;
    const prev = this.latest.get(key);
    if (!prev || prev.ts <= ts) this.latest.set(key, { sensorDeviceId, channel, value, ts });
  }

  /** Takes everything, one batch per sensor device (at most 16 readings each, the server's limit). */
  drain(): MqttBatch[] {
    const byDevice = new Map<string, Array<{ channel: string; value: number | boolean; ts: number }>>();
    for (const e of this.latest.values()) {
      const list = byDevice.get(e.sensorDeviceId) ?? [];
      list.push(e);
      byDevice.set(e.sensorDeviceId, list);
    }
    this.latest.clear();
    const batches: MqttBatch[] = [];
    for (const [sensorDeviceId, entries] of byDevice) {
      for (let i = 0; i < entries.length; i += 16) {
        const part = entries.slice(i, i + 16);
        batches.push({ sensorDeviceId, ts: Math.max(...part.map((e) => e.ts)), readings: part.map((e) => ({ channel: e.channel, value: e.value })) });
      }
    }
    return batches;
  }

  /** Puts back values of a failed upload unless newer ones arrived meanwhile. */
  restore(batches: MqttBatch[]): void {
    for (const b of batches) {
      for (const r of b.readings) {
        const key = `${b.sensorDeviceId}\u0000${r.channel}`;
        if (!this.latest.has(key)) this.latest.set(key, { sensorDeviceId: b.sensorDeviceId, channel: r.channel, value: r.value, ts: b.ts });
      }
    }
  }

  get size(): number {
    return this.latest.size;
  }
}

// ---------------------------------------------------------------- broker connections

/** One broker connection (MQTT.js on a player; a fake in tests). */
export interface MqttTransport {
  connect(broker: BrokerConfig, topics: string[], onMessage: (topic: string, payload: string) => void, onState: (state: MqttState, error: string | null) => void): void;
  close(): void;
}

interface Conn {
  broker: BrokerConfig;
  transport: MqttTransport;
  routes: Map<string, Subscription[]>;
  state: MqttState;
  error: string | null;
  messages: number;
  lastMessageAt: number | null;
  failedAt: number;
}

const routesOf = (b: BrokerConfig) => {
  const m = new Map<string, Subscription[]>();
  for (const s of b.subscriptions) m.set(s.topic, [...(m.get(s.topic) ?? []), s]);
  return m;
};

const topicSet = (b: BrokerConfig) => [...new Set(b.subscriptions.map((s) => s.topic))].sort().join('\n');

/** Same server, account and topics: the connection can stay. */
const sameConnection = (a: BrokerConfig, b: BrokerConfig) =>
  a.host === b.host && a.port === b.port && a.tls === b.tls && a.username === b.username && a.password === b.password && a.clientId === b.clientId && topicSet(a) === topicSet(b);

export class MqttBridge {
  readonly buffer = new MqttBuffer();
  private conns = new Map<string, Conn>();

  constructor(
    private readonly newTransport: () => MqttTransport,
    private readonly now: () => number,
    private readonly onLocal: (key: string, value: number, ts: number) => void = () => undefined,
  ) {}

  /** Applies the configuration from GET /devices/mqtt (empty = not a bridge any more). */
  apply(brokers: BrokerConfig[]): void {
    const wanted = new Map(brokers.map((b) => [b.id, b]));
    for (const [id, old] of [...this.conns]) {
      const next = wanted.get(id);
      if (!next || !sameConnection(old.broker, next)) {
        old.transport.close();
        this.conns.delete(id);
      } else {
        old.broker = next;
        old.routes = routesOf(next);
      }
    }
    for (const b of brokers) if (!this.conns.has(b.id) && b.subscriptions.length > 0) this.open(b);
  }

  private open(b: BrokerConfig): void {
    const conn: Conn = { broker: b, transport: this.newTransport(), routes: routesOf(b), state: 'connecting', error: null, messages: 0, lastMessageAt: null, failedAt: 0 };
    this.conns.set(b.id, conn);
    conn.transport.connect(
      b,
      [...conn.routes.keys()],
      (topic, payload) => this.receive(conn, topic, payload),
      (state, error) => {
        conn.state = state;
        conn.error = error ? error.slice(0, 200) : null;
        if (state === 'error') conn.failedAt = this.now();
      },
    );
  }

  private receive(conn: Conn, topic: string, payload: string): void {
    const at = this.now();
    conn.messages++;
    conn.lastMessageAt = at;
    for (const sub of conn.routes.get(topic) ?? []) {
      const v = mqttValue(payload, sub.path, sub.valueType);
      if (v === null) continue;
      this.buffer.put(sub.sensorDeviceId, sub.channel, v, at);
      this.onLocal(`${sub.sensorDeviceId}/${sub.channel}`, typeof v === 'boolean' ? (v ? 1 : 0) : v, at);
    }
  }

  /** Retries connections that failed to start (reconnecting is automatic only after a first success). */
  maintain(retryAfterMs = 60_000): void {
    const t = this.now();
    for (const [id, c] of [...this.conns]) {
      if (c.state === 'error' && t - c.failedAt >= retryAfterMs) {
        c.transport.close();
        this.conns.delete(id);
        this.open(c.broker);
      }
    }
  }

  status(): MqttBridgeStatus[] {
    return [...this.conns.values()].map((c) => ({
      brokerId: c.broker.id,
      state: c.state,
      ...(c.error ? { error: c.error } : {}),
      messages: c.messages,
      ...(c.lastMessageAt !== null ? { lastMessageAt: c.lastMessageAt } : {}),
    }));
  }

  get active(): boolean {
    return this.conns.size > 0;
  }

  stop(): void {
    this.apply([]);
  }
}

/**
 * MQTT.js: TCP or TLS (certificates checked), keep-alive 60 s, QoS 1 subscriptions. After a first
 * successful connection it reconnects by itself; a connection that never succeeded reports
 * "error" and the bridge tries again a minute later.
 */
export class MqttJsTransport implements MqttTransport {
  private client: MqttClient | null = null;

  connect(broker: BrokerConfig, topics: string[], onMessage: (topic: string, payload: string) => void, onState: (state: MqttState, error: string | null) => void): void {
    const host = broker.host.includes(':') && !broker.host.startsWith('[') ? `[${broker.host}]` : broker.host;
    let connected = false;
    let failed = false;
    const fail = (message: string) => {
      if (connected || failed) return;
      failed = true;
      onState('error', message);
      this.close();
    };
    onState('connecting', null);
    try {
      const c = connect(`${broker.tls ? 'mqtts' : 'mqtt'}://${host}:${broker.port}`, {
        protocolVersion: 4,
        clientId: broker.clientId,
        username: broker.username ?? undefined,
        password: broker.password ?? undefined,
        clean: true,
        keepalive: 60,
        connectTimeout: 20_000,
        reconnectPeriod: 10_000,
      });
      this.client = c;
      c.on('connect', () => {
        connected = true;
        if (topics.length === 0) return onState('connected', null);
        c.subscribe(topics, { qos: 1 }, (err) => (err ? onState('error', `subscribe failed: ${err.message}`) : onState('connected', null)));
      });
      c.on('message', (topic, payload) => onMessage(topic, payload.toString('utf8')));
      c.on('error', (err) => (connected ? onState('connecting', err.message) : fail(err.message)));
      c.on('close', () => (connected ? onState('connecting', 'connection lost') : fail('could not connect')));
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    }
  }

  close(): void {
    const c = this.client;
    this.client = null;
    c?.end(true);
  }
}
