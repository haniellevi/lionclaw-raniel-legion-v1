import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    root: '.',
    include: [
      'tests/**/*.test.ts',
      'electron/main/__tests__/**/*.test.ts',
      'electron/main/codex-sdk/__tests__/**/*.test.ts',
      'electron/main/claude-compat-sdk/__tests__/**/*.test.ts',
      'electron/main/lion-sdk/__tests__/**/*.test.ts',
      'electron/main/lion-sdk/compaction/__tests__/**/*.test.ts',
      'electron/main/lion-sdk/adapters/__tests__/**/*.test.ts',
      'src/lib/__tests__/**/*.test.ts',
      'src/__tests__/**/*.test.ts',
      'src/components/chat/__tests__/**/*.test.ts',
      'src/components/agents/__tests__/**/*.test.ts',
      'src/components/pipeline/__tests__/**/*.test.ts',
      'src/components/settings/__tests__/**/*.test.ts',
    ],
    globals: true,
    environment: 'node',
    testTimeout: 10000,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
});
