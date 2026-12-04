/**
 * Client for the device endpoints under /api/v1/devices — the same contract as the Android
 * player (apps/android-player/.../data/Api.kt). Credentials go in the Authorization header as
 * "Device <id>:<secret>".
 */
import type { DeviceHardware, DeviceMqttResponse, DeviceStateResponse, MqttReadingsBody, MqttReadingsResponse } from '@wallx-play/shared';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
  }
}

export interface RegisterResponse {
  deviceId: string;
  deviceSecret: string;
  pairingCode: string;
  pairingExpiresAt: number;
  pairingUrl: string;
}

export interface CommandItem {
  id: string;
  type: string;
  createdAt: number;
}

type Fetch = typeof fetch;

export class DeviceApi {
  constructor(
    private readonly base: string,
    private readonly fetchImpl: Fetch = fetch,
    private readonly timeoutMs = 60_000,
  ) {}

  register(hardware: Omit<DeviceHardware, 'androidVersion' | 'sdkInt'>): Promise<RegisterResponse> {
    return this.json('POST', '/devices/register', null, { hardware });
  }

  me(auth: string): Promise<DeviceStateResponse> {
    return this.json('GET', '/devices/me', auth);
  }

  /** Server clock (no credentials), for sync groups. */
  time(): Promise<{ serverTime: number }> {
    return this.json('GET', '/devices/time', null);
  }

  /** The manifest exactly as published (kept as text so it can be reloaded offline). */
  manifestText(auth: string): Promise<string> {
    return this.text('GET', '/devices/manifest', auth);
  }

  commands(auth: string): Promise<{ commands: CommandItem[] }> {
    return this.json('GET', '/devices/commands', auth);
  }

  commandResult(auth: string, body: { id: string; status: 'done' | 'failed'; result?: Record<string, unknown> | null; screenshotJpegBase64?: string | null }): Promise<unknown> {
    return this.json('POST', '/devices/commands/result', auth, body);
  }

  heartbeat(auth: string, body: unknown): Promise<unknown> {
    return this.json('POST', '/devices/heartbeat', auth, body);
  }

  plays(auth: string, body: unknown): Promise<unknown> {
    return this.json('POST', '/devices/plays', auth, body);
  }

  /** MQTT bridge configuration of this screen (brokers, credentials, topics). */
  mqtt(auth: string): Promise<DeviceMqttResponse> {
    return this.json('GET', '/devices/mqtt', auth);
  }

  mqttReadings(auth: string, body: MqttReadingsBody): Promise<MqttReadingsResponse> {
    return this.json('POST', '/devices/mqtt/readings', auth, body);
  }

  /** Raw JSON text of a read-only endpoint the page needs (live values, data sources, brand). */
  passthrough(auth: string, path: '/devices/live' | '/devices/live/history' | '/devices/data' | '/devices/brand'): Promise<string> {
    return this.text('GET', path, auth);
  }

  private async json<T>(method: string, path: string, auth: string | null, body?: unknown): Promise<T> {
    return JSON.parse(await this.text(method, path, auth, body)) as T;
  }

  private async text(method: string, path: string, auth: string | null, body?: unknown): Promise<string> {
    const res = await this.fetchImpl(this.base + path, {
      method,
      headers: { ...(auth ? { Authorization: auth } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      let code: string | null = null;
      try {
        code = (JSON.parse(text) as { error?: string }).error ?? null;
      } catch {
        // Not JSON (proxy error page): no code.
      }
      throw new ApiError(res.status, code, `HTTP ${res.status}${code ? ` ${code}` : ''}`);
    }
    return text;
  }
}
