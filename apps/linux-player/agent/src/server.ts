/**
 * The agent's local web server for the kiosk page, bound to 127.0.0.1 only:
 *
 *   GET  /                      the player page (static files from uiDir)
 *   GET  /media/<sha256>?type=  a cached media file (Range for video)
 *   GET  /local/state           PageState (status, pairing, manifest with local URLs, brand…)
 *   GET  /local/events          server-sent events: state, progress, reload, live (new MQTT values)
 *   GET  /local/live, /local/live/history, /local/data   device API values (last copy offline)
 *   POST /local/report          what the page shows, its size, errors (every 30 s)
 *   POST /local/play/start      {kind, id} → {handle}     proof-of-play
 *   POST /local/play/end        {handle}
 */
import { createReadStream, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { PLAY_KINDS, type PlayKind } from '@wallx-play/shared';
import type { Agent, PageReport } from './agent';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};

const MAX_BODY = 64 * 1024;

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (e) {
        reject(e as Error);
      }
    });
    req.on('error', reject);
  });
}

const sendJson = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
};

export function createLocalServer(agent: Agent): Server {
  const clients = new Set<ServerResponse>();
  const push = (event: string, data: unknown) => {
    const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of clients) c.write(line);
  };
  agent.on('state', () => push('state', agent.pageState()));
  agent.on('progress', (p: number) => push('progress', p));
  agent.on('reload', () => push('reload', {}));
  agent.on('live', () => push('live', {}));

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const path = url.pathname;

      if (req.method === 'GET' && path.startsWith('/media/')) {
        agent.cache.serve(path.slice('/media/'.length), url.searchParams.get('type') || 'application/octet-stream', req, res);
        return;
      }
      if (req.method === 'GET' && path === '/local/state') return sendJson(res, 200, agent.pageState());
      if (req.method === 'GET' && path === '/local/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(`event: state\ndata: ${JSON.stringify(agent.pageState())}\n\n`);
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
        req.on('close', () => {
          clearInterval(ping);
          clients.delete(res);
          // The page went away (reload, browser restart): close what it was showing.
          if (clients.size === 0) agent.plays.endAll();
        });
        return;
      }
      if (req.method === 'GET' && (path === '/local/live' || path === '/local/live/history' || path === '/local/data')) {
        const text = await agent.passthrough(path.replace('/local', '/devices') as '/devices/live' | '/devices/live/history' | '/devices/data');
        if (text === null) return sendJson(res, 503, { error: 'unavailable' });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(text);
        return;
      }
      if (req.method === 'POST' && path === '/local/report') {
        agent.report((await readBody(req)) as PageReport);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && path === '/local/play/start') {
        const b = (await readBody(req)) as { kind?: string; id?: string };
        if (!PLAY_KINDS.includes(b.kind as PlayKind) || typeof b.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(b.id)) return sendJson(res, 400, { error: 'invalid' });
        return sendJson(res, 200, { handle: agent.plays.start(b.kind as PlayKind, b.id) });
      }
      if (req.method === 'POST' && path === '/local/play/end') {
        const b = (await readBody(req)) as { handle?: number };
        if (typeof b.handle === 'number') agent.plays.end(b.handle);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(agent.config.uiDir, path, res);
      sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      sendJson(res, 500, { error: 'internal', message: String(err instanceof Error ? err.message : err) });
    }
  });
}

/** The built page; unknown paths get index.html (single-page app). */
function serveStatic(root: string, path: string, res: ServerResponse) {
  const safe = normalize(decodeURIComponent(path)).replace(/^([/\\])+/, '');
  if (safe.split(/[/\\]/).includes('..')) return sendJson(res, 400, { error: 'bad_path' });
  let file = join(root, safe || 'index.html');
  try {
    if (!statSync(file).isFile()) file = join(root, 'index.html');
  } catch {
    file = join(root, 'index.html');
  }
  try {
    statSync(file);
  } catch {
    return sendJson(res, 404, { error: 'player_page_missing' });
  }
  const type = TYPES[extname(file)] ?? 'application/octet-stream';
  // Hashed assets never change; index.html must always be fresh.
  const cache = file.endsWith('index.html') ? 'no-store' : 'public, max-age=31536000, immutable';
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache });
  createReadStream(file).pipe(res);
}
