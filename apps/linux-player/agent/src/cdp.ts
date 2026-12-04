/**
 * Screenshots through Chromium's DevTools protocol on 127.0.0.1 (the kiosk browser starts with
 * --remote-debugging-port bound to localhost). Works under any display server (Wayland, X11,
 * cage) without extra tools. JPEG, at most 1280 px wide, like the Android player.
 */
import WebSocket from 'ws';

const MAX_WIDTH = 1280;

/**
 * Closes the kiosk browser. The kiosk session ends with it and systemd starts it again: a fresh
 * browser (restart command, or a page that stopped reporting). Throws if the browser cannot be reached.
 */
export async function closeBrowser(cdpPort: number, timeoutMs = 5_000): Promise<void> {
  const version = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(timeoutMs) })).json()) as {
    webSocketDebuggerUrl?: string;
  };
  if (!version.webSocketDebuggerUrl) throw new Error('The browser has no DevTools connection.');
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('The browser did not answer.'));
    }, timeoutMs);
    ws.on('error', (e) => {
      clearTimeout(timer);
      reject(e instanceof Error ? e : new Error(String(e)));
    });
    ws.on('open', () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })));
    // The browser answers and closes the connection as it exits.
    ws.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function captureScreenshot(cdpPort: number, pageUrlPrefix: string, timeoutMs = 15_000): Promise<string> {
  const targets = (await (await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(timeoutMs) })).json()) as Array<{
    type: string;
    url: string;
    webSocketDebuggerUrl?: string;
  }>;
  const page = targets.find((t) => t.type === 'page' && t.url.startsWith(pageUrlPrefix) && t.webSocketDebuggerUrl);
  if (!page?.webSocketDebuggerUrl) throw new Error('The player page is not open in the browser.');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  // A timeout, a crash of the browser or a socket error fails whatever is still waiting.
  const failAll = (e: Error) => {
    for (const p of pending.values()) p.reject(e);
    pending.clear();
  };
  ws.on('error', (e) => failAll(e instanceof Error ? e : new Error(String(e))));
  ws.on('close', () => failAll(new Error('The browser closed the screenshot connection.')));
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw)) as { id?: number; result?: unknown; error?: { message: string } };
    const p = msg.id !== undefined ? pending.get(msg.id) : undefined;
    if (!p) return;
    pending.delete(msg.id!);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
  });
  const send = <T>(method: string, params: Record<string, unknown> = {}) =>
    new Promise<T>((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return reject(new Error('The screenshot connection is closed.'));
      const id = nextId++;
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const timer = setTimeout(() => ws.terminate(), timeoutMs);
  try {
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
      ws.once('close', () => reject(new Error('The browser refused the screenshot connection.')));
    });
    const metrics = await send<{ cssVisualViewport: { clientWidth: number; clientHeight: number } }>('Page.getLayoutMetrics');
    const { clientWidth: width, clientHeight: height } = metrics.cssVisualViewport;
    const scale = Math.min(1, MAX_WIDTH / Math.max(1, width));
    const shot = await send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality: 70, clip: { x: 0, y: 0, width, height, scale } });
    return shot.data;
  } finally {
    clearTimeout(timer);
    ws.close();
  }
}
