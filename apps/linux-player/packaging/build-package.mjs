// Builds the installable package: dist/wallx-player-linux-<version>.tar.gz (+ .sha256).
// The agent is one plain JavaScript file and the page is static files, so the same package
// installs on arm64, armhf and x86_64 boards (Node.js and Chromium come from the distribution).
//
//   node packaging/build-package.mjs [--skip-build]
//
// The tarball is written here (no tar program needed) so file modes and owners are right even
// when it is built on Windows: scripts 0755, everything else 0644, owner root.
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
const version = pkg.version;

// The version the agent reports must be the package version.
const agentVersion = /APP_VERSION = '([^']+)'/.exec(readFileSync(join(app, 'agent/src/config.ts'), 'utf8'))?.[1];
if (agentVersion !== version) {
  console.error(`Version mismatch: package.json ${version}, agent/src/config.ts APP_VERSION ${agentVersion}`);
  process.exit(1);
}

if (!process.argv.includes('--skip-build')) execSync('npm run build', { cwd: app, stdio: 'inherit' });

const root = `wallx-player-linux-${version}`;
const TEXT = /\.(sh|service|md|cjs|json|txt)$|(^|\/)(VERSION|wallx-kiosk)$/;
const EXEC = /\.sh$/;

/** [path inside the package, file on disk or Buffer] */
const entries = [
  ['install.sh', join(app, 'packaging/install.sh')],
  ['README.md', join(app, 'README.md')],
  ['VERSION', Buffer.from(`${version}\n`)],
  ['files/agent.cjs', join(app, 'dist/agent.cjs')],
  ['files/configure.cjs', join(app, 'packaging/configure.cjs')],
  ['files/kiosk-browser.sh', join(app, 'packaging/kiosk-browser.sh')],
  ['files/kiosk-x11.sh', join(app, 'packaging/kiosk-x11.sh')],
  ['files/systemd/wallx-player-agent.service', join(app, 'packaging/systemd/wallx-player-agent.service')],
  ['files/systemd/wallx-player-kiosk.service', join(app, 'packaging/systemd/wallx-player-kiosk.service')],
  ['files/pam/wallx-kiosk', join(app, 'packaging/pam/wallx-kiosk')],
];
const walk = (dir) => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
const uiDir = join(app, 'dist/ui');
for (const file of walk(uiDir).sort()) entries.push([`files/ui/${relative(uiDir, file).split('\\').join('/')}`, file]);
entries.push(['THIRD-PARTY-NOTICES.txt', thirdPartyNotices()]);

/**
 * Licenses of the open-source packages bundled into the agent and the page (the build steps
 * record which files went in: dist/agent-packages.json, dist/ui-packages.json).
 */
function thirdPartyNotices() {
  const inputs = ['agent-packages.json', 'ui-packages.json'].flatMap((f) => JSON.parse(readFileSync(join(app, 'dist', f), 'utf8')));
  const dirs = new Set();
  for (const input of inputs) {
    const path = resolve(app, input).split('\\').join('/');
    const m = /^(.*\/node_modules\/)((@[^/]+\/)?[^/]+)\//.exec(path);
    if (m) dirs.add(m[1] + m[2]);
  }
  const seen = new Set();
  const sections = [];
  for (const dir of [...dirs].sort()) {
    const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const id = `${meta.name}@${meta.version}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const licenseFile = readdirSync(dir).find((n) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(n));
    const license = typeof meta.license === 'string' ? meta.license : (meta.license?.type ?? 'see package');
    const text = licenseFile ? readFileSync(join(dir, licenseFile), 'utf8').replace(/\r\n/g, '\n').trim() : `License: ${license} (no license file in the package)`;
    sections.push(`== ${meta.name} ${meta.version} (${license}) ==\n\n${text}\n`);
  }
  return Buffer.from(`WallX Play player for Linux includes the following open-source packages.\n\n${sections.join('\n')}`);
}

// ------------------------------------------------------------------ ustar writer
const mtime = Math.floor(Date.now() / 1000);

function header(name, size, mode, type) {
  const h = Buffer.alloc(512);
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', 155);
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
    if (cut < 0 || Buffer.byteLength(name) > 100) throw new Error(`Path too long for tar: ${prefix}/${name}`);
  }
  const put = (value, offset, length) => h.write(value, offset, length, 'utf8');
  const oct = (n, length) => n.toString(8).padStart(length - 1, '0') + '\0';
  put(name, 0, 100);
  put(oct(mode, 8), 100, 8);
  put(oct(0, 8), 108, 8); // uid root
  put(oct(0, 8), 116, 8); // gid root
  put(oct(size, 12), 124, 12);
  put(oct(mtime, 12), 136, 12);
  put('        ', 148, 8); // checksum placeholder
  put(type, 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  put('root', 265, 32);
  put('root', 297, 32);
  put(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}

const blocks = [];
const dirs = new Set();
const addDir = (path) => {
  const parts = path.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const d = parts.slice(0, i).join('/');
    if (dirs.has(d)) continue;
    dirs.add(d);
    blocks.push(header(`${d}/`, 0, 0o755, '5'));
  }
};
addDir(root);
for (const [path, source] of entries) {
  const full = `${root}/${path}`;
  addDir(dirname(full));
  let data = Buffer.isBuffer(source) ? source : readFileSync(source);
  // Scripts and units must have Unix line endings, whatever the checkout did.
  if (TEXT.test(path)) data = Buffer.from(data.toString('utf8').replace(/\r\n/g, '\n'));
  blocks.push(header(full, data.length, EXEC.test(path) ? 0o755 : 0o644, '0'), data, Buffer.alloc((512 - (data.length % 512)) % 512));
}
blocks.push(Buffer.alloc(1024));

const tgz = gzipSync(Buffer.concat(blocks), { level: 9 });
const out = join(app, 'dist', `${root}.tar.gz`);
writeFileSync(out, tgz);
const sha = createHash('sha256').update(tgz).digest('hex');
writeFileSync(`${out}.sha256`, `${sha}  ${root}.tar.gz\n`);
console.log(`${relative(process.cwd(), out)}  ${(tgz.length / 1024).toFixed(0)} KB  sha256 ${sha}`);
