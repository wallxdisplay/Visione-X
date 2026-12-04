// The kiosk page. Built into dist/ui and served by the agent on 127.0.0.1.
// In development (npm run dev:ui) the agent's routes are proxied to a locally running agent.
import react from '@vitejs/plugin-react';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const agent = `http://127.0.0.1:${process.env.WALLX_PORT ?? 4510}`;

/** Records the files that went into the page (dist/ui-packages.json) for the third-party notices. */
function recordInputs(): Plugin {
  return {
    name: 'wallx-record-inputs',
    apply: 'build',
    generateBundle() {
      const ids = [...this.getModuleIds()].filter((id) => !id.startsWith('\0'));
      writeFileSync(fileURLToPath(new URL('../dist/ui-packages.json', import.meta.url)), JSON.stringify(ids, null, 2));
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: '/',
  plugins: [react(), recordInputs()],
  build: {
    outDir: fileURLToPath(new URL('../dist/ui', import.meta.url)),
    emptyOutDir: true,
    // Chromium on the boards may be a few versions old.
    target: 'chrome100',
  },
  server: {
    port: 5180,
    proxy: { '/local': agent, '/media': agent },
  },
});
