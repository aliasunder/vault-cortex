import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"

import { getPinnedProgram, type PinnedProgram } from "../pinned-program.js"

const createTempDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "vault-cortex-pinned-program-"))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

/** A release archive with a program and a file it needs, served from disk. */
const createRelease = (): PinnedProgram => {
  const releaseDirectory = createTempDirectory()
  mkdirSync(join(releaseDirectory, "tool"))
  writeFileSync(join(releaseDirectory, "tool", "tool"), "the program\n", { mode: 0o755 })
  writeFileSync(join(releaseDirectory, "tool", "tool-plugin"), "the plugin\n", { mode: 0o755 })
  const archivePath = join(releaseDirectory, "tool-v1.2.3.tar.gz")
  spawnSync("tar", ["-czf", archivePath, "-C", releaseDirectory, "tool"])

  return {
    displayName: "Tool",
    fileName: "tool",
    version: "1.2.3",
    archiveFolder: "tool",
    archives: new Map([
      [
        `${process.platform}-${process.arch}`,
        {
          url: `file://${archivePath}`,
          sha256: createHash("sha256").update(readFileSync(archivePath)).digest("hex"),
        },
      ],
    ]),
  }
}

// lint-shell.test.ts covers the refusals and the cache folder's choice.
describe("getPinnedProgram", () => {
  it("installs the program with the files beside it, and leaves no download behind", () => {
    const cacheHome = createTempDirectory()
    vi.stubEnv("XDG_CACHE_HOME", cacheHome)
    const downloadNotice = vi.spyOn(console, "error").mockImplementation(() => undefined)
    onTestFinished(() => {
      vi.unstubAllEnvs()
      downloadNotice.mockRestore()
    })

    const result = getPinnedProgram(createRelease())

    const installDirectory = join(cacheHome, "vault-cortex", "tool-1.2.3")
    const programPath = join(installDirectory, "tool")
    expect(result).toEqual({ status: "ready", programPath })
    expect(readdirSync(installDirectory).toSorted()).toEqual(["tool", "tool-plugin"])
    expect(readFileSync(programPath, "utf8")).toBe("the program\n")
    expect(statSync(programPath).mode & 0o777).toBe(0o755)
    expect(downloadNotice).toHaveBeenCalledTimes(1)
    expect(downloadNotice).toHaveBeenCalledWith(`Downloading Tool 1.2.3 into ${installDirectory}`)
  })
})
