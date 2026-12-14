import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // tsconfig keeps jsx "preserve" for Next; tests that load page loaders need JSX compiled.
  oxc: { jsx: { runtime: "automatic" } },
  resolve: {
    tsconfigPaths: true,
    // `server-only` throws outside React Server Components; tests run server code directly.
    alias: { "server-only": fileURLToPath(new URL("./tests/support/server-only.ts", import.meta.url)) },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 60000,
    hookTimeout: 120000,
    pool: "forks",
    // The demo's clock (see the file): results do not change as real time passes.
    setupFiles: ["./tests/support/clock.ts"],
    env: { TZ: "UTC", DATABASE_URL: "pglite://memory", ALEX_ENABLED: "false", ANTHROPIC_API_KEY: "", LOG_LEVEL: "error" },
  },
});
