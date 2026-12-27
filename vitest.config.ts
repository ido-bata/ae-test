import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Only test/ holds vitest suites; ae-test DSL specs elsewhere (e.g.
    // fixtures/) are executed by the ae-test runner, never by vitest.
    include: ["test/**/*.test.ts"],
    exclude: ["node_modules/**", "dist/**", ".ae-test-results/**"],
    setupFiles: ["test/pending-dir.setup.ts"],
    // Some tests exec the real npm CLI or tsc; a cold spawn alone can take
    // tens of seconds on a loaded machine, so the 5s default is too tight.
    testTimeout: 60000,
    hookTimeout: 60000,
  },
});
