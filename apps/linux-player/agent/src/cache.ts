/**
 * Content-addressed media cache, as on Android (AssetCache.kt): each asset is stored as
 * `<sha256>` and only becomes visible after its checksum is verified. A partial download
 * (`<sha256>.part`) resumes with an HTTP Range request. Files are served to the kiosk browser
 * with Range support so videos can seek.
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface Asset {
  mediaId: string;
  url: string;
  sha256: string;
  bytes: number;
  mimeType: string;
}

const SHA = /^[a-f0-9]{64}$/;

export class AssetCache {
  constructor(
    readonly dir: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  fileFor(sha256: string): string {
    return join(this.dir, sha256);
  }

  has(asset: Pick<Asset, 'sha256' | 'bytes'>): boolean {
    try {
      return statSync(this.fileFor(asset.sha256)).size === asset.bytes;
    } catch {
      return false;
    }
  }

  /** Downloads every missing asset (one at a time). Throws on the first failure; finished files are kept. */
  async ensureAll(assets: Asset[], onProgress: (percent: number) => void = () => undefined): Promise<void> {
    const unique = [...new Map(assets.map((a) => [a.sha256, a])).values()];
    const total = Math.max(1, unique.reduce((s, a) => s + a.bytes, 0));
    let done = unique.filter((a) => this.has(a)).reduce((s, a) => s + a.bytes, 0);
    onProgress(Math.floor((done * 100) / total));
    for (const asset of unique) {
      if (this.has(asset)) continue;
      await this.download(asset, (n) => {
        done += n;
        onProgress(Math.min(99, Math.floor((done * 100) / total)));
      });
    }
    onProgress(100);
  }

  private async download(asset: Asset, onBytes: (n: number) => void): Promise<void> {
    if (!SHA.test(asset.sha256)) throw new Error(`Bad checksum for ${asset.mediaId}`);
    const part = `${this.fileFor(asset.sha256)}.part`;
    let offset = existsSync(part) ? statSync(part).size : 0;
    if (offset > asset.bytes) {
      rmSync(part, { force: true });
      offset = 0;
    }
    const res = await this.fetchImpl(asset.url, { headers: offset > 0 ? { Range: `bytes=${offset}-` } : {} });
    if (!res.ok || !res.body) throw new Error(`Download failed (${res.status}) for ${asset.mediaId}`);
    // The server ignored the Range header: start over.
    const append = offset > 0 && res.status === 206;
    const body = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>);
    body.on('data', (chunk: Buffer) => onBytes(chunk.length));
    await pipeline(body, createWriteStream(part, { flags: append ? 'a' : 'w' }));
    const actual = await sha256File(part);
    if (actual !== asset.sha256) {
      rmSync(part, { force: true });
      throw new Error(`Checksum mismatch for ${asset.mediaId}`);
    }
    renameSync(part, this.fileFor(asset.sha256));
  }

  /** Deletes cached files the given assets do not use (keeps their in-progress parts). */
  prune(keep: Array<Pick<Asset, 'sha256'>>): void {
    const names = new Set(keep.flatMap((a) => [a.sha256, `${a.sha256}.part`]));
    for (const name of readdirSync(this.dir)) if (!names.has(name)) rmSync(join(this.dir, name), { force: true });
  }

  clear(): void {
    for (const name of readdirSync(this.dir)) rmSync(join(this.dir, name), { force: true });
  }

  /** Serves a cached file, honouring a single Range ("bytes=a-b") so video can seek. */
  serve(sha256: string, mimeType: string, req: IncomingMessage, res: ServerResponse): void {
    if (!SHA.test(sha256)) {
      res.writeHead(400).end();
      return;
    }
    const file = this.fileFor(sha256);
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      res.writeHead(404).end();
      return;
    }
    const headers = { 'Content-Type': mimeType, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=31536000, immutable' };
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
      if (start > end || start >= size) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
        return;
      }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
      createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { ...headers, 'Content-Length': size });
    createReadStream(file).pipe(res);
  }
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}
