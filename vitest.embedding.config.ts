import { defineConfig } from "vitest/config"

// The embedding tests boot the real server with the search models on, so they
// are excluded from `npm test`: the models download on first use (about
// 59 MB), and every boot embeds the whole fixture vault.
export default defineConfig({
  test: {
    globals: false,
    environment: "node",
    include: ["src/__tests__/embedding/**/*.test.ts"],
    // The SDK client's own request timeout is 60 s, so a slower test fails there.
    testTimeout: 60_000,
    // A server's boot, its embedding pass and the reranker's first load run in
    // one beforeAll hook. The per-server budgets at the top of
    // src/__tests__/embedding/hybrid-search.test.ts sum to 390 s, inside this
    // limit.
    hookTimeout: 420_000,
    // Test files run one at a time. In parallel, their servers would download
    // into the shared model folder together and embed their vaults together,
    // pushing each embedding pass toward its budget.
    fileParallelism: false,
  },
})
