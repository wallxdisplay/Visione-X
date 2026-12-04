/**
 * The kiosk page: follows the agent's state (server-sent events) and shows pairing, waiting,
 * or the player. Reports to the agent every 30 s (what is on screen, screen size, errors).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import type { PageState } from '../../agent/src/agent';
import { refreshLiveNow } from './agentData';
import { Player, type Playing } from './Player';

/** GET /devices/brand: the organization's white-label brand (null = WallX Play). */
interface Brand {
  brand?: { name: string; logo: string | null; primaryColor: string } | null;
}

function useAgentState(): PageState | null {
  const [state, setState] = useState<PageState | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  useEffect(() => {
    const events = new EventSource('/local/events');
    events.addEventListener('state', (e) => setState(JSON.parse((e as MessageEvent<string>).data) as PageState));
    events.addEventListener('progress', (e) => setProgress(JSON.parse((e as MessageEvent<string>).data) as number));
    events.addEventListener('reload', () => location.reload());
    events.addEventListener('live', () => refreshLiveNow());
    return () => events.close();
  }, []);
  return state && progress !== null && state.downloading !== null ? { ...state, downloading: progress } : state;
}

export function App() {
  const state = useAgentState();
  const playing = useRef<Playing | null>(null);
  const errors = useRef<string[]>([]);

  // Report to the agent: alive, screen size, what plays, page errors.
  const send = useCallback(() => {
    const body = {
      display: { width: Math.round(screen.width * devicePixelRatio), height: Math.round(screen.height * devicePixelRatio) },
      playing: playing.current,
      errors: errors.current.splice(0),
    };
    void fetch('/local/report', { method: 'POST', body: JSON.stringify(body) }).catch(() => undefined);
  }, []);
  const onPlaying = useCallback(
    (p: Playing) => {
      const first = playing.current === null;
      playing.current = p;
      if (first) send(); // WallX Play shows what plays right after a start, not 30 s later
    },
    [send],
  );

  useEffect(() => {
    const onError = (e: ErrorEvent) => errors.current.push(String(e.message).slice(0, 300));
    window.addEventListener('error', onError);
    send();
    const id = setInterval(send, 30_000);
    return () => {
      clearInterval(id);
      window.removeEventListener('error', onError);
    };
  }, [send]);

  if (!state) return <Message title="Starting…" />;
  const brand = (state.brand as Brand | null)?.brand ?? null;
  const name = brand?.name ?? 'WallX Play';

  if (state.status === 'authorized' && state.manifest) {
    return (
      <>
        <Player manifest={state.manifest} clockOffsetMs={state.clockOffsetMs} onPlaying={onPlaying} />
        {state.downloading !== null ? <div className="player-badge">Updating content… {state.downloading}%</div> : null}
      </>
    );
  }
  if (state.status === 'pairing' && state.pairing) return <Pairing code={state.pairing.code} url={state.pairing.url} name={name} logo={brand?.logo ?? null} online={state.online} />;
  if (state.status === 'pending_authorization') return <Message title={state.screenName ?? 'Paired'} body={`Waiting for an administrator of ${state.orgName ?? 'your organization'} to authorize this screen.`} logo={brand?.logo} />;
  if (state.status === 'authorized') {
    return (
      <Message
        title={state.screenName ?? name}
        body={state.downloading !== null ? `Downloading content… ${state.downloading}%` : 'Ready. Publish content to this screen from WallX Play.'}
        logo={brand?.logo}
      />
    );
  }
  if (state.status === 'offline_unpaired') return <Message title="No internet connection" body="Connect the board to the network (cable or Wi-Fi). It keeps trying." logo={brand?.logo} />;
  return <Message title={`${name}`} body="Connecting…" logo={brand?.logo} />;
}

function Message({ title, body, logo }: { title: string; body?: string; logo?: string | null }) {
  return (
    <div className="screen-message">
      {logo ? <img className="screen-message__logo" src={logo} alt="" /> : null}
      <h1>{title}</h1>
      {body ? <p>{body}</p> : null}
    </div>
  );
}

function Pairing({ code, url, name, logo, online }: { code: string; url: string | null; name: string; logo: string | null; online: boolean }) {
  const [qr, setQr] = useState<string | null>(null);
  useEffect(() => {
    if (!url) return setQr(null);
    QRCode.toDataURL(url, { margin: 1, width: 480 }).then(setQr, () => setQr(null));
  }, [url]);
  return (
    <div className="screen-message screen-message--pairing">
      {logo ? <img className="screen-message__logo" src={logo} alt="" /> : <div className="screen-message__brand">{name}</div>}
      <div className="pairing">
        <div>
          <p>Add this screen in {name}: Screens → Add screen, and enter</p>
          <div className="pairing__code">{code.replace(/(...)(...)/, '$1 $2')}</div>
          <p className="pairing__hint">Or scan the code with your phone.</p>
          {!online ? <p className="pairing__offline">Offline — waiting for the network…</p> : null}
        </div>
        {qr ? <img className="pairing__qr" src={qr} alt="" /> : null}
      </div>
    </div>
  );
}
