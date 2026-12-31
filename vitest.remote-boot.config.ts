import { defineConfig } from "vitest/config"

// The remote-boot tier boots the built `:remote` Docker image with a stubbed
// Sync client, and the built `:latest` image, so it is excluded from `npm test` (it
// needs Docker). The global setup builds both images for each run unless
// REMOTE_IMAGE and LOCAL_IMAGE name them (arch_smoke.yml builds via buildx and
// sets both), and removes what the run created.
export default defineConfig({
  test: {
    globals: false,
    environment: "node",
    globalSetup: ["src/__tests__/docker/helpers/remote-boot-global-setup.ts"],
    testTimeout: 30_000,
    // Container boots (and the restart) live in beforeAll hooks.
    hookTimeout: 180_000,
    // Vitest runs the global teardown while it closes, and ends the process
    // when closing takes longer than this limit (10 seconds by default). The
    // default would cut the teardown's Docker removals short.
    teardownTimeout: 120_000,
    fileParallelism: false,
    include: ["src/__tests__/docker/**/*.test.ts"],
  },
})
