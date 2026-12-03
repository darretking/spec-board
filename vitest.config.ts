import { defineConfig } from 'vitest/config';

// Git-heavy tests on Windows can exceed vitest's 5 s default under parallel load.
export default defineConfig({
  test: {
    // M9/M10 added several real-git suites; under full parallel load a git-heavy test can pass 30 s
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // happy-dom's Node.prototype.nodeName returns '', which makes DOMPurify 3.5 strip every element
    setupFiles: ['test/setup-dom.ts'],
  },
});
