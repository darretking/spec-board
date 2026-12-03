import { defineConfig } from 'vitest/config';

// Git-heavy tests on Windows can exceed vitest's 5 s default under parallel load.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
