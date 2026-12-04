/**
 * Plays a manifest: emergency > touch visit > schedule / sync group > default playlist >
 * fallback media, with the shared renderer (@wallx-play/render) — the same drawing as the web
 * previews. Reports what is on screen to the agent (heartbeat "playing", proof-of-play).
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { resolvePlaylist, type Manifest, type PlaylistItem, type ZoneAction } from '@wallx-play/layout-spec';
import { LayoutView, MediaView, RenderLibraryProvider, WidgetView, useRenderLibrary } from '@wallx-play/render';
import { pollData } from './agentData';
import { TOUCH_IDLE, driftFix, libraryFor, playKey, timelinePosition, touchAct, touchEndsAt, touchPage, touched, videoDrift, type TouchInfo, type TouchState } from './logic';

export interface Playing {
  playlistId: string | null;
  itemId: string | null;
  source: string;
}

/** Counts something on screen with the agent while it is mounted (proof-of-play). */
function useCounted(kind: 'media' | 'layout' | null, id: string | null) {
  useEffect(() => {
    if (!kind || !id) return;
    const handle = fetch('/local/play/start', { method: 'POST', body: JSON.stringify({ kind, id }) })
      .then((r) => r.json() as Promise<{ handle?: number }>)
      .then((r) => r.handle ?? null)
      .catch(() => null);
    return () => {
      void handle.then((h) => {
        if (h !== null) void fetch('/local/play/end', { method: 'POST', body: JSON.stringify({ handle: h }) }).catch(() => undefined);
      });
    };
  }, [kind, id]);
}

function useServerNow(offsetMs: number, everyMs: number): number {
  const [now, setNow] = useState(() => Date.now() + offsetMs);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now() + offsetMs), everyMs);
    return () => clearInterval(id);
  }, [offsetMs, everyMs]);
  return now;
}

export function Player({ manifest, clockOffsetMs, onPlaying }: { manifest: Manifest; clockOffsetMs: number; onPlaying: (p: Playing) => void }) {
  const library = useMemo(() => libraryFor(manifest), [manifest]);
  const now = useServerNow(clockOffsetMs, 1000);
  const [touch, setTouch] = useState<TouchState>(TOUCH_IDLE);
  const info: TouchInfo | null = manifest.touch;

  // Live values and data sources only when the content shows them.
  useEffect(() => {
    pollData({ live: manifest.liveChannels.length > 0, history: manifest.liveChannels.some((c) => c.historyMinutes !== null), data: manifest.dataSources.length > 0 });
    return () => pollData({ live: false, history: false, data: false });
  }, [manifest]);

  // A touch visit ends after idleSec without touches.
  const endsAt = info ? touchEndsAt(touch, info) : null;
  useEffect(() => {
    if (endsAt === null) return;
    const id = setTimeout(() => setTouch(TOUCH_IDLE), Math.max(0, endsAt - Date.now()));
    return () => clearTimeout(id);
  }, [endsAt]);

  const resolution = resolvePlaylist({ schedules: manifest.schedules, defaultPlaylistId: manifest.defaultPlaylistId, emergency: manifest.emergency }, now);
  const page = info && resolution.source !== 'emergency' ? touchPage(touch, info) : null;
  const playlist = resolution.playlistId ? manifest.playlists.find((p) => p.id === resolution.playlistId) : undefined;

  let content: ReactNode;
  if (page) {
    const layout = library.layouts.get(page);
    content = layout ? (
      <TouchPage layout={layout as unknown as Manifest['layouts'][number]} onAction={(a) => info && setTouch((s) => touchAct(s, info, a, Date.now()))} onPlaying={onPlaying} />
    ) : null;
  } else if (playlist && playlist.items.length) {
    content = (
      <PlaylistLoop
        key={playlist.id}
        playlistId={playlist.id}
        items={playlist.items}
        source={resolution.source}
        sync={resolution.source === 'emergency' ? null : manifest.sync}
        clockOffsetMs={clockOffsetMs}
        onPlaying={onPlaying}
      />
    );
  } else if (manifest.fallbackMediaId) {
    content = <Fallback mediaId={manifest.fallbackMediaId} onPlaying={onPlaying} />;
  } else {
    content = <div className="player-idle">Nothing is scheduled right now.</div>;
  }

  return (
    <RenderLibraryProvider value={library}>
      <Rotated degrees={manifest.rotation}>
        <div className="player-stage" onPointerDown={info && !page ? () => setTouch((s) => touched(s, info, Date.now())) : undefined}>
          {content}
        </div>
      </Rotated>
    </RenderLibraryProvider>
  );
}

/** Rotates the whole output for portrait walls driven by a landscape HDMI signal. */
function Rotated({ degrees, children }: { degrees: 0 | 90 | 180 | 270; children: ReactNode }) {
  if (!degrees) return <div className="player-root">{children}</div>;
  const quarter = degrees === 90 || degrees === 270;
  const style: CSSProperties = quarter
    ? { width: '100vh', height: '100vw', transform: `translate(-50%, -50%) rotate(${degrees}deg)`, left: '50%', top: '50%' }
    : { inset: 0, transform: 'rotate(180deg)' };
  return (
    <div className="player-root player-root--rotated" style={style}>
      {children}
    </div>
  );
}

function Fallback({ mediaId, onPlaying }: { mediaId: string; onPlaying: (p: Playing) => void }) {
  useCounted('media', mediaId);
  useEffect(() => onPlaying({ playlistId: null, itemId: null, source: 'fallback' }), [onPlaying]);
  return <MediaView mediaId={mediaId} fit="cover" />;
}

/**
 * Cycles a playlist. Alone: each item for its duration. In a sync group: the item and its
 * timing come from the group's shared timeline, and video walls show their tile.
 */
function PlaylistLoop({
  playlistId,
  items,
  source,
  sync,
  clockOffsetMs,
  onPlaying,
}: {
  playlistId: string;
  items: PlaylistItem[];
  source: string;
  sync: Manifest['sync'];
  clockOffsetMs: number;
  onPlaying: (p: Playing) => void;
}) {
  const [step, setStep] = useState(0); // independent mode: how many items have played
  const [syncPos, setSyncPos] = useState(() => (sync ? timelinePosition(items.map((i) => i.durationSec * 1000), sync.anchor, Date.now() + clockOffsetMs) : null));
  const index = sync && syncPos ? syncPos.index : step % items.length;
  const item = items[index]!;

  useEffect(() => {
    if (sync) {
      const pos = timelinePosition(items.map((i) => i.durationSec * 1000), sync.anchor, Date.now() + clockOffsetMs);
      setSyncPos(pos);
      const id = setTimeout(() => setSyncPos(timelinePosition(items.map((i) => i.durationSec * 1000), sync.anchor, Date.now() + clockOffsetMs)), Math.max(50, pos.endsAt - (Date.now() + clockOffsetMs)));
      return () => clearTimeout(id);
    }
    if (items.length < 2) return;
    const id = setTimeout(() => setStep((s) => s + 1), item.durationSec * 1000);
    return () => clearTimeout(id);
  }, [sync, items, item, clockOffsetMs, syncPos?.endsAt]);

  useEffect(() => onPlaying({ playlistId, itemId: item.id, source }), [onPlaying, playlistId, item.id, source]);

  const counted = playKey(item);
  useCounted(counted?.kind ?? null, counted?.id ?? null);

  const ref = useRef<HTMLDivElement>(null);
  // Sync groups: keep videos on the shared timeline (small drift → speed, large → seek).
  useEffect(() => {
    if (!sync || !syncPos) return;
    const id = setInterval(() => {
      const video = ref.current?.querySelector('video');
      if (!video || !video.duration || !Number.isFinite(video.duration)) return;
      const durMs = video.duration * 1000;
      const expected = (Date.now() + clockOffsetMs - syncPos.startedAt) % durMs;
      const fix = driftFix(videoDrift(video.currentTime * 1000, expected, durMs));
      if (fix.kind === 'seek') {
        video.currentTime = expected / 1000;
        video.playbackRate = 1;
      } else video.playbackRate = fix.kind === 'speed' ? fix.speed : 1;
    }, 1000);
    return () => clearInterval(id);
  }, [sync, syncPos, clockOffsetMs]);

  const body = (
    <div key={`${item.id}-${index}-${sync ? syncPos?.startedAt : step}`} ref={ref} className={`r-fill r-transition-${item.transition}`}>
      <ItemContent item={item} />
    </div>
  );
  // Video wall: this screen shows its tile of the group's large canvas.
  if (sync?.mode === 'wall' && sync.tile) {
    const { rows, cols, row, col } = sync.tile;
    return (
      <div className="player-wall" style={{ width: `${cols * 100}%`, height: `${rows * 100}%`, left: `${-col * 100}%`, top: `${-row * 100}%` }}>
        {body}
      </div>
    );
  }
  return body;
}

function ItemContent({ item }: { item: PlaylistItem }) {
  const c = item.content;
  const lib = useRenderLibrary().layouts;
  if (c.kind === 'media') return <MediaView mediaId={c.mediaId} fit="cover" />;
  if (c.kind === 'widget') return <WidgetView widget={c.widget} />;
  const layout = lib.get(c.layoutId);
  return layout ? <LayoutView layout={layout} fill /> : null;
}

/** Touch pages: zones with a tap action navigate; everything else behaves like a normal layout. */
function TouchPage({ layout, onAction, onPlaying }: { layout: Manifest['layouts'][number]; onAction: (a: ZoneAction) => void; onPlaying: (p: Playing) => void }) {
  useCounted('layout', layout.id);
  useEffect(() => onPlaying({ playlistId: null, itemId: layout.id, source: 'touch' }), [onPlaying, layout.id]);
  return (
    <LayoutView
      layout={layout}
      fill
      renderZone={(zone, content) => {
        const action = (zone as { action?: ZoneAction }).action;
        if (!action) return content;
        return (
          <div
            className="player-tap"
            onPointerUp={(e) => {
              e.stopPropagation();
              void fetch('/local/play/start', { method: 'POST', body: JSON.stringify({ kind: 'tap', id: layout.id }) }).catch(() => undefined);
              onAction(action);
            }}
          >
            {content}
          </div>
        );
      }}
    />
  );
}
