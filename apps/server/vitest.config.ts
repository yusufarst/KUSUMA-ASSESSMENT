import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    fileParallelism: false,
    maxWorkers: 1,
    api: false,
    ui: false,
    open: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
