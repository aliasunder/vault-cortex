import { defineConfig } from "vitest/config"

// This tier needs caller-built images and Docker, so npm test excludes it.
export default defineConfig({
  test: {
    globals: false,
    environment: "node",
    globalSetup: ["src/__tests__/upgrade/helpers/upgrade-global-setup.ts"],
    // Two starts and background settling share one hook per image.
    hookTimeout: 300_000,
    // Docker removals must finish before Vitest closes the process.
    teardownTimeout: 120_000,
    fileParallelism: false,
    include: ["src/__tests__/upgrade/**/*.test.ts"],
  },
})
