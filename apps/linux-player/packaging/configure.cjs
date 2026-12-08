#!/usr/bin/env node
/**
 * Writes /etc/wallx-player/config.json for the installer: keeps what is already there (an
 * upgrade changes nothing the owner set) and fills in defaults. Also reads one value for the
 * kiosk script. Plain Node, no packages.
 *
 *   node configure.cjs write <file> [apiBase] [session]   → prints the session in use
 *   node configure.cjs get <file> <key>                    → prints the value (arrays: one per line)
 */
'use strict';
const fs = require('node:fs');

const DEFAULTS = {
  apiBase: 'https://wallx-play.web.app/api/v1',
  port: 4510,
  cdpPort: 9222,
  session: 'cage',
  render: 'auto',
  chromiumFlags: [],
};

function read(file) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    return c && typeof c === 'object' && !Array.isArray(c) ? c : {};
  } catch {
    return {};
  }
}

function write(file, apiBase, session) {
  if (session && session !== 'cage' && session !== 'x11') throw new Error(`Unknown session "${session}" (use cage or x11)`);
  if (apiBase && !/^https?:\/\/[^\s]+$/.test(apiBase)) throw new Error(`Not a URL: ${apiBase}`);
  const c = { ...DEFAULTS, ...read(file) };
  if (apiBase) c.apiBase = apiBase.replace(/\/+$/, '');
  if (session) c.session = session;
  fs.writeFileSync(file, JSON.stringify(c, null, 2) + '\n', { mode: 0o644 });
  return c.session;
}

function get(file, key) {
  const v = { ...DEFAULTS, ...read(file) }[key];
  if (v === undefined || v === null) return '';
  return Array.isArray(v) ? v.map(String).join('\n') : String(v);
}

if (require.main === module) {
  const [cmd, file, a, b] = process.argv.slice(2);
  try {
    if (cmd === 'write' && file) process.stdout.write(write(file, a, b) + '\n');
    else if (cmd === 'get' && file && a) process.stdout.write(get(file, a));
    else throw new Error('usage: configure.cjs write <file> [apiBase] [session] | get <file> <key>');
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}

module.exports = { DEFAULTS, read, write, get };
