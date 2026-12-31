import { defineConfig } from "vitest/config";

// Integration tests start their own Postgres 18 container.
export default defineConfig({
  test: { include: ["test/integration.test.ts"], testTimeout: 60_000, hookTimeout: 120_000 },
});
