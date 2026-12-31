import { defineConfig } from "vitest/config"

// The image-boot tier boots both Docker images, `:remote` with a stubbed Sync
// client and `:latest` as it was built. `npm test` excludes it because it needs
// Docker. The global setup builds each image for the run unless REMOTE_IMAGE or
// LOCAL_IMAGE names one (arch_smoke.yml builds both via buildx and sets both
// variables), and removes what the run created.
export default defineConfig({
  test: {
    globals: false,
    environment: "node",
    globalSetup: ["src/__tests__/docker/helpers/image-boot-global-setup.ts"],
    testTimeout: 30_000,
    // Most `:remote` scenarios boot a shared container in a beforeAll hook, which
    // waits up to 120 seconds for /healthz. A test that boots its own container
    // runs under testTimeout or sets its own.
    hookTimeout: 180_000,
    // Vitest runs the global teardown while it closes, and ends the process
    // when closing takes longer than this limit (10 seconds by default). The
    // default would cut the teardown's Docker removals short.
    teardownTimeout: 120_000,
    fileParallelism: false,
    include: ["src/__tests__/docker/**/*.test.ts"],
  },
})
