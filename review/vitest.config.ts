import { defineConfig } from 'vitest/config';

// Its own file: the app's vite.config is rooted in client/.
export default defineConfig({ test: { include: ['tests/**/*.test.ts'], testTimeout: 20_000, hookTimeout: 40_000 } });
