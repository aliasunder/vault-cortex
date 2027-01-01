import codspeedPlugin from "@codspeed/vitest-plugin"
import { defineConfig } from "vitest/config"

// Benchmarks for CodSpeed (.github/workflows/codspeed.yml). Outside CodSpeed,
// `npm run bench` runs them as plain vitest benchmarks.
export default defineConfig({
  plugins: [codspeedPlugin()],
  // Vite's module runner turns every import into a getter call, which would
  // add its own cost to each call between modules. Node runs the sources
  // natively instead, with tsx loading the TypeScript.
  experimental: { viteModuleRunner: false },
  test: {
    globals: false,
    environment: "node",
    execArgv: ["--import", "tsx"],
    benchmark: {
      include: ["src/__tests__/benchmarks/**/*.bench.ts"],
      // Without the module runner there are no export getters, but vitest
      // still prints its getter warning, with an empty list
      suppressExportGetterWarnings: true,
    },
    // Log lines would add their writes to every measurement
    env: { LOG_LEVEL: "error", LOG_DIR: "none" },
  },
})
