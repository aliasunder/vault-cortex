import { defineConfig } from "vitest/config"

// The embedding tier boots the real server with the search models on, so it is
// excluded from `npm test`: the models download on first use (about 59 MB), and
// every boot embeds the whole fixture vault.
export default defineConfig({
  test: {
    globals: false,
    environment: "node",
    include: ["src/__tests__/embedding/**/*.test.ts"],
    // The SDK client's own request timeout is 60 s, so a slower test fails there.
    testTimeout: 60_000,
    // A server's boot, its embedding pass and the reranker's first load run in
    // one beforeAll hook. The deadline table in hybrid-search.test.ts sums to
    // 390 s for one server, inside this limit.
    hookTimeout: 420_000,
    fileParallelism: false,
  },
})
