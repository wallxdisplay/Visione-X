/**
 * Server clock from round trips to /devices/time (NTP-style), as on the Android player
 * (ClockSync in Sync.kt): of the recent samples, the one with the shortest round trip is the most
 * accurate; its offset is server time minus local monotonic time at the middle of the trip.
 * Monotonic time does not jump when the board's wall clock is set (boards without a clock
 * battery start with a wrong time until NTP corrects it).
 */
export class ClockSync {
  private samples: Array<{ rttMs: number; offsetMs: number }> = [];

  constructor(private readonly keep = 8) {}

  add(sentAt: number, receivedAt: number, serverTime: number): void {
    const rttMs = receivedAt - sentAt;
    if (rttMs < 0) return;
    this.samples.push({ rttMs, offsetMs: serverTime - (sentAt + rttMs / 2) });
    if (this.samples.length > this.keep) this.samples.shift();
  }

  private best() {
    return this.samples.reduce<{ rttMs: number; offsetMs: number } | null>((b, s) => (!b || s.rttMs < b.rttMs ? s : b), null);
  }

  /** Server time minus monotonic time, or null before the first sample. */
  get offsetMs(): number | null {
    return this.best()?.offsetMs ?? null;
  }

  /** Half the best round trip: how far off the estimate can be at most. */
  get accuracyMs(): number | null {
    const b = this.best();
    return b ? b.rttMs / 2 : null;
  }
}
