import { defineConfig } from "vitest/config"

// The remote-boot tier boots both built Docker images, `:remote` with a stubbed
// Sync client and `:latest` unchanged. `npm test` excludes it because it needs
// Docker. The global setup builds each image for the run unless REMOTE_IMAGE or
// LOCAL_IMAGE names one (arch_smoke.yml builds both via buildx and sets both
// variables), and removes what the run created.
export default defineConfig({
  test: {
    globals: false,
    environment: "node",
    globalSetup: ["src/__tests__/docker/helpers/remote-boot-global-setup.ts"],
    testTimeout: 30_000,
    // The `:remote` scenarios boot or restart their shared container in a beforeAll
    // hook. local-image-boot.test.ts boots inside its tests, which set their own timeout.
    hookTimeout: 180_000,
    // Vitest runs the global teardown while it closes, and ends the process
    // when closing takes longer than this limit (10 seconds by default). The
    // default would cut the teardown's Docker removals short.
    teardownTimeout: 120_000,
    fileParallelism: false,
    include: ["src/__tests__/docker/**/*.test.ts"],
  },
})
