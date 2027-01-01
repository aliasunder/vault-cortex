import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { isMainModule } from "../is-main-module.js"

describe("isMainModule", () => {
  const originalArgv = process.argv

  beforeEach(() => {
    process.argv = ["/usr/bin/node", "/repo/scripts/my script.ts"]
  })

  afterEach(() => {
    process.argv = originalArgv
  })

  it("is true for the script the process was started with", () => {
    expect(isMainModule("file:///repo/scripts/my%20script.ts")).toBe(true)
  })

  it("is false for a module that script imports", () => {
    expect(isMainModule("file:///repo/scripts/imported.ts")).toBe(false)
  })

  it("is false when the process was started without a script", () => {
    process.argv = ["/usr/bin/node"]
    expect(isMainModule("file:///repo/scripts/my%20script.ts")).toBe(false)
  })
})
