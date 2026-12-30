import { defineConfig } from "vitest/config"

// This tier needs caller-built images and Docker, so npm test excludes it.
export default defineConfig({
  test: {
    globals: false,
    environment: "node",
    globalSetup: ["src/__tests__/upgrade/helpers/upgrade-global-setup.ts"],
    // Two 120-second starts, two 120-second meaning polls and a 60-second PDF poll need headroom.
    hookTimeout: 600_000,
    // Docker removals must finish before Vitest closes the process.
    teardownTimeout: 120_000,
    fileParallelism: false,
    include: ["src/__tests__/upgrade/**/*.test.ts"],
  },
})
