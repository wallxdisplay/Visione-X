/**
 * The renderer's data on the Linux player: files are already local (/media/…), live sensor
 * values, readings and data sources are polled from the agent, which keeps a copy for offline.
 * Polling starts only for what the published content uses (manifest liveChannels / dataSources).
 */
import { useSyncExternalStore } from 'react';
import type { LiveValue } from '@wallx-play/layout-spec';
import type { DataSourceValue, DeviceDataResponse, DeviceHistoryResponse, DeviceLiveResponse } from '@wallx-play/shared';
import type { RenderDataSource } from '@wallx-play/render';

interface Snapshot {
  live: Map<string, DeviceLiveResponse['values'][number]>;
  history: Map<string, Array<[number, number]>>;
  sources: Map<string, DataSourceValue>;
  loaded: boolean;
}

let snapshot: Snapshot = { live: new Map(), history: new Map(), sources: new Map(), loaded: false };
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const set = (patch: Partial<Snapshot>) => {
  snapshot = { ...snapshot, ...patch };
  listeners.forEach((l) => l());
};
const useSnapshot = () => useSyncExternalStore(subscribe, () => snapshot);

const key = (sourceId: string, field: string) => `${sourceId}/${field}`;

async function getJson<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(path, { cache: 'no-store' });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

let timers: number[] = [];
/** Fetches live values now (set while live values are polled). */
let liveNow: (() => void) | null = null;

/** The agent got new values over MQTT: show them now instead of at the next poll. */
export function refreshLiveNow(): void {
  liveNow?.();
}

/** Starts (or stops) polling for what the current manifest shows. */
export function pollData(needs: { live: boolean; history: boolean; data: boolean }): void {
  timers.forEach((t) => clearTimeout(t));
  timers = [];
  liveNow = null;
  const loop = (fn: () => Promise<number>, first = 0) => {
    const run = async () => {
      const nextSec = await fn();
      timers.push(window.setTimeout(run, nextSec * 1000));
    };
    timers.push(window.setTimeout(run, first));
  };
  if (needs.live) {
    const fetchLive = async () => {
      const r = await getJson<DeviceLiveResponse>('/local/live');
      if (r) set({ live: new Map(r.values.map((v) => [key(v.sourceId, v.field), v])), loaded: true });
      return Math.max(5, r?.refreshSec ?? 15);
    };
    loop(fetchLive);
    liveNow = () => void fetchLive();
  }
  if (needs.history) {
    loop(async () => {
      const r = await getJson<DeviceHistoryResponse>('/local/live/history');
      if (r) set({ history: new Map(r.series.map((s) => [key(s.sourceId, s.field), s.points])) });
      return 60;
    }, 500);
  }
  if (needs.data) {
    loop(async () => {
      const r = await getJson<DeviceDataResponse>('/local/data');
      if (r) set({ sources: new Map(r.sources.map((s) => [s.id, s])) });
      return 5 * 60;
    }, 250);
  }
}

export const agentRenderData: RenderDataSource = {
  useFileUrl: (path) => path,
  useLiveValue(_orgId, binding) {
    const s = useSnapshot();
    if (!binding || binding.source !== 'sensor') return null;
    const v = s.live.get(key(binding.sourceId, binding.field));
    if (!v) return s.loaded ? null : undefined;
    return { value: v.value, ts: v.ts, staleAfterSec: v.staleAfterSec, deviceOnline: v.deviceOnline, unit: v.unit } satisfies LiveValue;
  },
  useReadings(_orgId, sensorDeviceId, channelId) {
    const s = useSnapshot();
    const points = sensorDeviceId && channelId ? s.history.get(key(sensorDeviceId, channelId)) : undefined;
    return { points: points ?? [], loading: false };
  },
  useChannelName(_orgId, sensorDeviceId, channelId) {
    const s = useSnapshot();
    return sensorDeviceId && channelId ? (s.live.get(key(sensorDeviceId, channelId))?.name ?? null) : null;
  },
  useDataSourceValue(_orgId, dataSourceId) {
    const s = useSnapshot();
    if (!dataSourceId) return { value: null };
    return { value: s.sources.get(dataSourceId) ?? (s.sources.size ? null : undefined) };
  },
};
