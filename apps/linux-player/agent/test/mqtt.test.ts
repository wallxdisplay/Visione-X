import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { ClockSync } from '../src/clock';
import { MqttBridge, MqttBuffer, MqttJsTransport, mqttValue, type BrokerConfig, type MqttTransport } from '../src/mqtt';

// Same cases as the Android player's MqttTest and SyncTest, so both players read payloads alike.

describe('MQTT payloads', () => {
  it('become channel values', () => {
    expect(mqttValue('23.5', null, 'number')).toBe(23.5);
    expect(mqttValue(' "23.5" ', null, 'number')).toBe(23.5);
    expect(mqttValue('ON', null, 'boolean')).toBe(true);
    expect(mqttValue('closed', null, 'boolean')).toBe(false);
    expect(mqttValue('1', null, 'boolean')).toBe(true);
    expect(mqttValue('warm', null, 'number')).toBeNull();
    const payload = '{"data":{"temp":4.2,"door":"open"},"sensors":[{"value":7},{"value":"8.5"}],"gone":null}';
    expect(mqttValue(payload, 'data.temp', 'number')).toBe(4.2);
    expect(mqttValue(payload, 'data.door', 'boolean')).toBe(true);
    expect(mqttValue(payload, 'sensors.1.value', 'number')).toBe(8.5);
    expect(mqttValue(payload, 'sensors.5.value', 'number')).toBeNull();
    expect(mqttValue(payload, 'gone', 'number')).toBeNull();
    expect(mqttValue('not json', 'data.temp', 'number')).toBeNull();
    expect(mqttValue('{"on":true}', 'on', 'number')).toBe(1);
    // Things JavaScript would turn into numbers but a sensor value is not.
    expect(mqttValue('', null, 'number')).toBeNull();
    expect(mqttValue('0x10', null, 'number')).toBeNull();
    expect(mqttValue('Infinity', null, 'number')).toBeNull();
    expect(mqttValue('null', null, 'number')).toBeNull();
  });
});

describe('MQTT upload buffer', () => {
  it('keeps the latest value per channel', () => {
    const b = new MqttBuffer();
    b.put('d1', 'temp', 4, 1_000);
    b.put('d1', 'temp', 5, 2_000);
    b.put('d1', 'temp', 3, 1_500); // late: ignored
    b.put('d1', 'door', true, 1_800);
    b.put('d2', 'temp', 9, 1_200);
    const batches = b.drain();
    expect(b.size).toBe(0);
    expect(batches.map((x) => x.sensorDeviceId)).toEqual(['d1', 'd2']);
    expect(batches[0]).toEqual({ sensorDeviceId: 'd1', ts: 2_000, readings: [{ channel: 'temp', value: 5 }, { channel: 'door', value: true }] });

    // A failed upload goes back, unless a newer value arrived meanwhile.
    b.put('d2', 'temp', 10, 3_000);
    b.restore(batches);
    const again = new Map(b.drain().map((x) => [x.sensorDeviceId, x]));
    expect(again.get('d2')!.readings).toEqual([{ channel: 'temp', value: 10 }]);
    expect(again.get('d1')!.readings).toHaveLength(2);
  });

  it('splits a device with many channels into batches the server accepts', () => {
    const b = new MqttBuffer();
    for (let i = 0; i < 20; i++) b.put('d1', `c${i}`, i, 1_000 + i);
    expect(b.drain().map((x) => x.readings.length)).toEqual([16, 4]);
  });
});

class FakeTransport implements MqttTransport {
  broker: BrokerConfig | null = null;
  topics: string[] = [];
  closed = false;
  deliver: (topic: string, payload: string) => void = () => undefined;
  state: (state: 'connecting' | 'connected' | 'error', error: string | null) => void = () => undefined;
  connect(broker: BrokerConfig, topics: string[], onMessage: FakeTransport['deliver'], onState: FakeTransport['state']) {
    this.broker = broker;
    this.topics = topics;
    this.deliver = onMessage;
    this.state = onState;
  }
  close() {
    this.closed = true;
  }
}

const broker = (over: Partial<BrokerConfig> = {}): BrokerConfig => ({
  id: 'b1',
  host: '10.0.0.2',
  port: 1883,
  tls: false,
  username: 'u',
  password: 'p',
  clientId: 'wxp-1',
  subscriptions: [
    { topic: 'plant/line1', path: 'temp', sensorDeviceId: 'd1', channel: 'temp', valueType: 'number' },
    { topic: 'plant/line1', path: 'door', sensorDeviceId: 'd1', channel: 'door', valueType: 'boolean' },
  ],
  ...over,
});

describe('MQTT bridge', () => {
  it('routes messages and reconnects only when needed', () => {
    const transports: FakeTransport[] = [];
    let now = 10_000;
    const local: Array<[string, number, number]> = [];
    const bridge = new MqttBridge(
      () => {
        const t = new FakeTransport();
        transports.push(t);
        return t;
      },
      () => now,
      (k, v, t) => local.push([k, v, t]),
    );

    bridge.apply([broker()]);
    const t = transports[0]!;
    expect(t.topics).toEqual(['plant/line1']);
    t.state('connected', null);
    t.deliver('plant/line1', '{"temp":6.5,"door":"closed"}');
    t.deliver('other/topic', '1');
    expect(local).toEqual([
      ['d1/temp', 6.5, 10_000],
      ['d1/door', 0, 10_000],
    ]);
    expect(bridge.buffer.drain()[0]!.readings).toHaveLength(2);
    expect(bridge.status()).toEqual([{ brokerId: 'b1', state: 'connected', messages: 2, lastMessageAt: 10_000 }]);

    // Same connection and topics (a channel's JSON field changed): no reconnect.
    bridge.apply([broker({ subscriptions: [{ topic: 'plant/line1', path: 't', sensorDeviceId: 'd1', channel: 'temp', valueType: 'number' }] })]);
    expect(transports).toHaveLength(1);
    t.deliver('plant/line1', '{"t":7}');
    expect(local.at(-1)![1]).toBe(7);

    // New host: reconnect. Failed start: retried after a minute.
    bridge.apply([broker({ host: '10.0.0.3' })]);
    expect(t.closed).toBe(true);
    const t2 = transports.at(-1)!;
    t2.state('error', 'Connection refused');
    expect(bridge.status()[0]).toMatchObject({ state: 'error', error: 'Connection refused' });
    bridge.maintain();
    expect(transports).toHaveLength(2);
    now += 60_000;
    bridge.maintain();
    expect(transports).toHaveLength(3);
    expect(t2.closed).toBe(true);

    // Not a bridge any more.
    bridge.stop();
    expect(transports.at(-1)!.closed).toBe(true);
    expect(bridge.status()).toEqual([]);
    expect(bridge.active).toBe(false);
  });
});

describe('server clock', () => {
  it('keeps the sample with the shortest round trip', () => {
    const c = new ClockSync(3);
    expect(c.offsetMs).toBeNull();
    c.add(1_000, 1_400, 10_000); // rtt 400: offset 10_000 - 1_200
    c.add(2_000, 2_040, 11_020); // rtt 40: offset 11_020 - 2_020 = 9_000
    c.add(3_000, 3_300, 12_000);
    expect(c.offsetMs).toBe(9_000);
    expect(c.accuracyMs).toBe(20);
    c.add(4_000, 3_999, 1); // clock went backwards: ignored
    c.add(5_000, 5_100, 1);
    c.add(6_000, 6_100, 1);
    c.add(7_000, 7_100, 1);
    // Only the last 3 samples count.
    expect(c.accuracyMs).toBe(50);
  });
});

/** A tiny MQTT 3.1.1 broker: accepts the connection and subscriptions, lets the test publish. */
function tinyBroker() {
  const sockets: Socket[] = [];
  let subscribed = 0;
  const server = createNetServer((sock) => {
    sockets.push(sock);
    let buf = Buffer.alloc(0);
    sock.on('error', () => undefined);
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) return;
        let len = 0;
        let mult = 1;
        let i = 1;
        let byte: number;
        do {
          if (i >= buf.length) return;
          byte = buf[i++]!;
          len += (byte & 127) * mult;
          mult *= 128;
        } while (byte & 128);
        if (buf.length < i + len) return;
        const type = buf[0]! >> 4;
        const body = buf.subarray(i, i + len);
        buf = buf.subarray(i + len);
        if (type === 1) sock.write(Buffer.from([0x20, 0x02, 0x00, 0x00])); // CONNECT → CONNACK accepted
        if (type === 8) {
          sock.write(Buffer.from([0x90, 0x03, body[0]!, body[1]!, 0x01])); // SUBSCRIBE → SUBACK QoS 1
          subscribed++;
        }
        if (type === 12) sock.write(Buffer.from([0xd0, 0x00])); // PINGREQ → PINGRESP
      }
    });
  });
  return {
    server,
    get subscribed() {
      return subscribed;
    },
    publish(topic: string, payload: string) {
      const t = Buffer.from(topic);
      const p = Buffer.from(payload);
      for (const s of sockets) s.write(Buffer.concat([Buffer.from([0x30, 2 + t.length + p.length, t.length >> 8, t.length & 255]), t, p]));
    },
    start: () => new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port))),
    stop: () => {
      sockets.forEach((s) => s.destroy());
      server.close();
    },
  };
}

async function waitFor(check: () => boolean, ms = 5_000) {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('MQTT.js transport', () => {
  it('connects to a broker, subscribes and receives values', async () => {
    const b = tinyBroker();
    const port = await b.start();
    const local: Array<[string, number]> = [];
    const bridge = new MqttBridge(() => new MqttJsTransport(), Date.now, (k, v) => local.push([k, v]));
    try {
      bridge.apply([broker({ host: '127.0.0.1', port, username: null, password: null })]);
      await waitFor(() => b.subscribed === 1 && bridge.status()[0]?.state === 'connected');
      b.publish('plant/line1', '{"temp": 21.5, "door": "open"}');
      await waitFor(() => local.length === 2);
      expect(local).toEqual([
        ['d1/temp', 21.5],
        ['d1/door', 1],
      ]);
      expect(bridge.status()[0]).toMatchObject({ state: 'connected', messages: 1 });
    } finally {
      bridge.stop();
      b.stop();
    }
  });

  it('reports a broker it cannot reach', async () => {
    const closed = tinyBroker();
    const port = await closed.start();
    closed.stop(); // nothing listens on this port any more
    const bridge = new MqttBridge(() => new MqttJsTransport(), Date.now);
    try {
      bridge.apply([broker({ host: '127.0.0.1', port })]);
      await waitFor(() => bridge.status()[0]?.state === 'error');
      expect(bridge.status()[0]!.error).toMatch(/ECONNREFUSED|could not connect/);
    } finally {
      bridge.stop();
    }
  });
});
