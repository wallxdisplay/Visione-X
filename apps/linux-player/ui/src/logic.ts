/**
 * Pure player logic, ported from the Android player so both behave the same:
 * the shared sync timeline (core/Sync.kt), video drift correction, the touch kiosk state
 * (core/Touch.kt), and turning a manifest into the renderer's library.
 */
import type { Manifest, PlaylistItem, ZoneAction } from '@wallx-play/layout-spec';
import type { LayoutDoc, MediaDoc, PlaylistDoc } from '@wallx-play/shared';
import type { RenderLibrary } from '@wallx-play/render';

// ---------------------------------------------------------------- sync timeline

export interface TimelinePosition {
  index: number;
  startedAt: number;
  endsAt: number;
}

/** Item playing at server time `now` for items of `durationsMs` repeating from `anchor`. */
export function timelinePosition(durationsMs: number[], anchor: number, now: number): TimelinePosition {
  const cycle = durationsMs.reduce((s, d) => s + d, 0);
  if (!durationsMs.length || cycle <= 0) return { index: 0, startedAt: now, endsAt: Number.MAX_SAFE_INTEGER };
  const intoCycle = (((now - anchor) % cycle) + cycle) % cycle;
  const cycleStart = now - intoCycle;
  let t = 0;
  for (let i = 0; i < durationsMs.length; i++) {
    const d = durationsMs[i]!;
    if (intoCycle < t + d) return { index: i, startedAt: cycleStart + t, endsAt: cycleStart + t + d };
    t += d;
  }
  const last = durationsMs[durationsMs.length - 1]!;
  return { index: durationsMs.length - 1, startedAt: cycleStart + cycle - last, endsAt: cycleStart + cycle };
}

/** Below this a video counts as in step; beyond SEEK_MS a jump beats a long catch-up. */
export const DRIFT_TOLERANCE_MS = 40;
export const DRIFT_SEEK_MS = 500;

/** Signed drift of `positionMs` from `expectedMs` on a loop of `durationMs` (−d/2 … d/2]. */
export function videoDrift(positionMs: number, expectedMs: number, durationMs: number): number {
  if (durationMs <= 0) return positionMs - expectedMs;
  const d = (((positionMs - expectedMs) % durationMs) + durationMs) % durationMs;
  return d > durationMs / 2 ? d - durationMs : d;
}

/** Ahead → play slightly slower; behind → slightly faster; far off → jump. */
export function driftFix(driftMs: number): { kind: 'none' } | { kind: 'speed'; speed: number } | { kind: 'seek' } {
  if (Math.abs(driftMs) > DRIFT_SEEK_MS) return { kind: 'seek' };
  if (driftMs > DRIFT_TOLERANCE_MS) return { kind: 'speed', speed: 0.95 };
  if (driftMs < -DRIFT_TOLERANCE_MS) return { kind: 'speed', speed: 1.05 };
  return { kind: 'none' };
}

// ---------------------------------------------------------------- touch kiosk

export interface TouchInfo {
  homeLayoutId: string;
  idleSec: number;
  attract: boolean;
}

export interface TouchState {
  pages: string[];
  lastTouch: number;
}

export const TOUCH_IDLE: TouchState = { pages: [], lastTouch: 0 };
const MAX_HISTORY = 20;

/** The page on screen, or null while the schedule plays (attract loop, no visit). */
export const touchPage = (s: TouchState, info: TouchInfo): string | null => s.pages[s.pages.length - 1] ?? (info.attract ? null : info.homeLayoutId);

/** Any touch: keeps the visit alive, or starts one on the home page. */
export const touched = (s: TouchState, info: TouchInfo, now: number): TouchState => ({ pages: s.pages.length ? s.pages : [info.homeLayoutId], lastTouch: now });

/** A zone's tap action. */
export function touchAct(s: TouchState, info: TouchInfo, action: ZoneAction, now: number): TouchState {
  const current = s.pages.length ? s.pages : [info.homeLayoutId];
  let next = current;
  if (action.kind === 'page' && action.layoutId !== current[current.length - 1]) next = [...current, action.layoutId].slice(-MAX_HISTORY);
  else if (action.kind === 'back' && current.length > 1) next = current.slice(0, -1);
  else if (action.kind === 'home') next = [info.homeLayoutId];
  return { pages: next, lastTouch: now };
}

/** When the visit ends without further touches (null when there is no visit). */
export const touchEndsAt = (s: TouchState, info: TouchInfo): number | null => (s.pages.length ? s.lastTouch + info.idleSec * 1000 : null);

// ---------------------------------------------------------------- manifest → renderer library

const typeOf = (mime: string): MediaDoc['type'] => (mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : 'image');

/** The renderer's library from a manifest: media point at the agent's local copies. */
export function libraryFor(m: Manifest): RenderLibrary {
  const media = new Map<string, MediaDoc>();
  for (const a of m.assets) {
    media.set(a.mediaId, {
      id: a.mediaId,
      name: a.mediaId,
      type: typeOf(a.mimeType),
      status: 'ready',
      originalPath: a.url,
      display: { path: a.url },
    } as unknown as MediaDoc);
  }
  const playlists = new Map(m.playlists.map((p) => [p.id, { id: p.id, name: p.id, items: p.items } as unknown as PlaylistDoc]));
  const layouts = new Map(m.layouts.map((l) => [l.id, l as unknown as LayoutDoc]));
  return { media, playlists, layouts, orgId: m.orgId };
}

/** What a playlist item counts as for proof-of-play. */
export function playKey(item: PlaylistItem): { kind: 'media' | 'layout'; id: string } | null {
  if (item.content.kind === 'media') return { kind: 'media', id: item.content.mediaId };
  if (item.content.kind === 'layout') return { kind: 'layout', id: item.content.layoutId };
  return null;
}
