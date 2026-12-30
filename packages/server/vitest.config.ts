import path from "node:path";
import { defineConfig } from "vitest/config";

const isWindows = process.platform === "win32";
const ciMaxWorkers = isWindows ? 2 : "100%";

// Real-provider and local-resource suites start real agents and write to the user's homes, so a
// plain `vitest run <dir>` skips them; test:integration:real / :local opt in through these vars.
const optInSuites = [
  ...(process.env.PASEO_REAL_E2E === "1" ? [] : ["**/*.real.e2e.test.ts"]),
  ...(process.env.PASEO_LOCAL_E2E === "1" ? [] : ["**/*.local.e2e.test.ts"]),
];

export default defineConfig({
  resolve: {
    alias: {
      "@server": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    // Fake-timer suites freeze p-throttle's clock, so a real per-second cap deadlocks them.
    env: {
      PASEO_GIT_MAX_PROCESSES_PER_SECOND: "10000",
    },
    testTimeout: 30000,
    hookTimeout: 60000,
    globals: true,
    environment: "node",
    setupFiles: [
      path.resolve(__dirname, "../../scripts/vitest-isolated-home.mjs"),
      path.resolve(__dirname, "./src/test-utils/vitest-setup.ts"),
    ],
    pool: "forks",
    fileParallelism: false,
    // On 4-CPU CI runners: non-Windows uses 100% of cores; Windows caps at 2 fork workers
    // so 2 vCPUs remain free for spawned git/daemon/ConPTY/OS I/O. CLI --maxWorkers overrides this.
    maxWorkers: process.env.CI ? ciMaxWorkers : undefined,
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.claude/**",
      "**/.dev/**",
      ...(isWindows ? ["**/*.posix.test.ts"] : []),
      ...optInSuites,
    ],
  },
});
