/**
 * Proof-of-play and uptime, a port of the Android PlayLog: counts what the page shows (media,
 * layouts, taps) per UTC hour, keeps the counts in a file so they survive restarts and offline
 * days, and hands finished hours to the uploader as batches. A batch keeps its id until the
 * server confirms it, so an upload retried after a lost response is counted once.
 */
import { randomUUID } from 'node:crypto';
import type { PlayBucket, PlayKind, UptimeBucket } from '@wallx-play/shared';
import { readJson, writeJson } from './store';

const HOUR_MS = 3_600_000;
const MAX_BUCKETS = 2000;
const MAX_STORED = 20_000;
const hourOf = (ms: number) => ms - (((ms % HOUR_MS) + HOUR_MS) % HOUR_MS);
const key = (hour: number, kind: string, id: string) => `${hour}|${kind}|${id}`;

export interface PlayBatch {
  id: string;
  buckets: PlayBucket[];
  uptime: UptimeBucket[];
}

interface Saved {
  buckets: PlayBucket[];
  uptime: UptimeBucket[];
  pending: PlayBatch | null;
}

export class PlayLog {
  private readonly buckets = new Map<string, PlayBucket>();
  private readonly uptime = new Map<number, UptimeBucket>();
  private readonly showing = new Map<number, { kind: PlayKind; id: string; since: number }>();
  private nextHandle = 1;
  private pending: PlayBatch | null = null;

  constructor(
    private readonly file: string | null,
    private readonly clock: () => number = Date.now,
  ) {
    const saved = file ? readJson<Saved | null>(file, null) : null;
    for (const b of saved?.buckets ?? []) this.buckets.set(key(b.hour, b.kind, b.id), b);
    for (const u of saved?.uptime ?? []) this.uptime.set(u.hour, u);
    this.pending = saved?.pending ?? null;
  }

  /** Something came on screen; returns a handle for end(). A tap counts once, with no time. */
  start(kind: PlayKind, id: string): number {
    const now = this.clock();
    this.update(hourOf(now), kind, id, (b) => ({ ...b, plays: b.plays + 1 }));
    const handle = this.nextHandle++;
    if (kind !== 'tap') this.showing.set(handle, { kind, id, since: now });
    return handle;
  }

  /** It left the screen: its time is added to the hours it covered. */
  end(handle: number): void {
    const s = this.showing.get(handle);
    if (!s) return;
    this.showing.delete(handle);
    this.addSeconds(s.kind, s.id, s.since, this.clock());
  }

  /** The page went away (reload, crash): close everything it was showing. */
  endAll(): void {
    for (const handle of [...this.showing.keys()]) this.end(handle);
  }

  /** The player ran for the last `seconds`; `online` when its last contact with the server worked. */
  addUptime(seconds: number, online: boolean): void {
    const to = this.clock();
    let t = to - seconds * 1000;
    while (t < to) {
      const hour = hourOf(t);
      const until = Math.min(to, hour + HOUR_MS);
      const secs = Math.floor((until - t) / 1000);
      const c = this.uptime.get(hour) ?? { hour, on: 0, online: 0 };
      this.uptime.set(hour, { hour, on: Math.min(3600, c.on + secs), online: Math.min(3600, c.online + (online ? secs : 0)) });
      t = until;
    }
  }

  /** Counts the time so far of what is still on screen. */
  checkpoint(): void {
    const now = this.clock();
    for (const s of this.showing.values()) {
      this.addSeconds(s.kind, s.id, s.since, now);
      s.since = now;
    }
  }

  /** The batch to upload: the one waiting for confirmation, else the finished hours. */
  nextBatch(): PlayBatch | null {
    if (this.pending) return this.pending;
    this.checkpoint();
    const current = hourOf(this.clock());
    const done = [...this.buckets.values()].filter((b) => b.hour < current).sort((a, b) => a.hour - b.hour).slice(0, MAX_BUCKETS);
    const up = [...this.uptime.values()].filter((u) => u.hour < current).sort((a, b) => a.hour - b.hour).slice(0, MAX_BUCKETS);
    if (!done.length && !up.length) return null;
    for (const b of done) this.buckets.delete(key(b.hour, b.kind, b.id));
    for (const u of up) this.uptime.delete(u.hour);
    this.pending = { id: randomUUID().replace(/-/g, ''), buckets: done, uptime: up };
    this.save();
    return this.pending;
  }

  /** The server confirmed (or permanently refused) this batch. */
  acknowledge(batchId: string): void {
    if (this.pending?.id === batchId) {
      this.pending = null;
      this.save();
    }
  }

  save(): void {
    if (!this.file) return;
    // A box offline for weeks keeps only the newest hours.
    if (this.buckets.size > MAX_STORED) {
      [...this.buckets.values()].sort((a, b) => a.hour - b.hour).slice(0, this.buckets.size - MAX_STORED).forEach((b) => this.buckets.delete(key(b.hour, b.kind, b.id)));
    }
    if (this.uptime.size > MAX_STORED) [...this.uptime.keys()].sort((a, b) => a - b).slice(0, this.uptime.size - MAX_STORED).forEach((h) => this.uptime.delete(h));
    writeJson(this.file, { buckets: [...this.buckets.values()], uptime: [...this.uptime.values()], pending: this.pending } satisfies Saved);
  }

  /** The box became a different screen: forget everything. */
  clear(): void {
    this.buckets.clear();
    this.uptime.clear();
    this.showing.clear();
    this.pending = null;
    this.save();
  }

  snapshot(): PlayBucket[] {
    return [...this.buckets.values()].sort((a, b) => a.hour - b.hour || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  }

  private addSeconds(kind: PlayKind, id: string, from: number, to: number): void {
    let t = from;
    while (t < to) {
      const hour = hourOf(t);
      const until = Math.min(to, hour + HOUR_MS);
      const secs = Math.floor((until - t) / 1000);
      if (secs > 0) this.update(hour, kind, id, (b) => ({ ...b, seconds: b.seconds + secs }));
      t = until;
    }
  }

  private update(hour: number, kind: PlayKind, id: string, change: (b: PlayBucket) => PlayBucket): void {
    const k = key(hour, kind, id);
    this.buckets.set(k, change(this.buckets.get(k) ?? { hour, kind, id, plays: 0, seconds: 0 }));
  }
}
