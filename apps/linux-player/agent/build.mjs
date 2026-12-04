// Bundles the agent into one file (dist/agent.cjs) for Node.js 18+, with no node_modules needed on the board.
// Also records which packages went into it (dist/agent-packages.json) for the package's
// third-party notices.
import { build } from 'esbuild';
import { writeFileSync } from 'node:fs';

const result = await build({
  entryPoints: ['agent/src/main.ts'],
  outfile: 'dist/agent.cjs',
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  sourcemap: false,
  minify: false,
  legalComments: 'none',
  metafile: true,
  // Optional native speedups of the ws package; it works without them.
  external: ['bufferutil', 'utf-8-validate'],
  banner: { js: '#!/usr/bin/env node' },
  logLevel: 'info',
});

writeFileSync('dist/agent-packages.json', JSON.stringify(Object.keys(result.metafile.inputs), null, 2));
