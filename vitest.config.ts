import { defineConfig } from 'vitest/config';

// Unit tests only. Security-rules tests need the emulator: see tests/rules and `npm run test:rules`.
export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'functions/src/**/*.test.ts', 'apps/web/src/locales/*.test.ts', 'apps/web/src/pages/**/*.test.ts', 'apps/linux-player/agent/test/**/*.test.ts', 'apps/linux-player/ui/src/**/*.test.ts'],
    environment: 'node',
  },
});
