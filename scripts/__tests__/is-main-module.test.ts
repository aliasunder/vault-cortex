import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it, onTestFinished } from "vitest"
import { isMainModule } from "../is-main-module.js"

/** Returns the real path, because Node gives a module's URL by its real path and
 *  macOS's temporary folder is a link. */
const createTempFolder = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "vault-cortex-is-main-module-"))
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }))
  return realpathSync(folder)
}

describe("isMainModule", () => {
  const originalArgv = process.argv

  afterEach(() => {
    process.argv = originalArgv
  })

  it("is true for the script the process was started with", () => {
    const scriptPath = join(createTempFolder(), "my script.ts")
    writeFileSync(scriptPath, "")
    process.argv = ["/usr/bin/node", scriptPath]

    expect(isMainModule(pathToFileURL(scriptPath).href)).toBe(true)
  })

  it("is true for a script that was started through a symlinked folder", () => {
    const folder = createTempFolder()
    const scriptPath = join(folder, "scripts/run.ts")
    mkdirSync(join(folder, "scripts"))
    writeFileSync(scriptPath, "")
    symlinkSync(join(folder, "scripts"), join(folder, "linked-scripts"))
    process.argv = ["/usr/bin/node", join(folder, "linked-scripts/run.ts")]

    expect(isMainModule(pathToFileURL(scriptPath).href)).toBe(true)
  })

  it("is false for a module that script imports", () => {
    const folder = createTempFolder()
    const importedPath = join(folder, "imported.ts")
    writeFileSync(join(folder, "run.ts"), "")
    writeFileSync(importedPath, "")
    process.argv = ["/usr/bin/node", join(folder, "run.ts")]

    expect(isMainModule(pathToFileURL(importedPath).href)).toBe(false)
  })

  it("is false when the first argument names no file", () => {
    const missingPath = join(createTempFolder(), "missing.ts")
    process.argv = ["/usr/bin/node", missingPath]

    expect(isMainModule(pathToFileURL(missingPath).href)).toBe(false)
  })

  it("is false when the process was started without a script", () => {
    process.argv = ["/usr/bin/node"]

    expect(isMainModule(import.meta.url)).toBe(false)
  })
})
