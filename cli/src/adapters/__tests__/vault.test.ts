import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"

import { runsAsRoot } from "../../../../src/__tests__/runs-as-root.js"
import {
  validateVaultFolder,
  expandTilde,
  toAbsoluteVaultPath,
  validateVaultPath,
} from "../vault.js"

// Creates a temp folder and registers its removal at creation time, so the
// suite self-cleans even when an assertion throws mid-test.
const makeTempDir = (): string => {
  const tempDir = mkdtempSync(join(tmpdir(), "vault-cli-"))
  onTestFinished(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })
  return tempDir
}

describe("expandTilde", () => {
  it("expands a leading ~/ to the home directory", () => {
    const expanded = expandTilde("~/Documents/MyVault", "/Users/somebody")

    expect(expanded).toBe(join("/Users/somebody", "Documents/MyVault"))
  })

  it("expands a bare ~ to the home directory", () => {
    const expanded = expandTilde("~", "/Users/somebody")

    expect(expanded).toBe("/Users/somebody")
  })

  it("leaves absolute paths untouched", () => {
    const expanded = expandTilde("/var/vaults/MyVault", "/Users/somebody")

    expect(expanded).toBe("/var/vaults/MyVault")
  })

  it("leaves a mid-path tilde untouched", () => {
    const expanded = expandTilde("/data/~backup", "/Users/somebody")

    expect(expanded).toBe("/data/~backup")
  })
})

describe("toAbsoluteVaultPath", () => {
  it("expands ~/ and returns an absolute path", () => {
    vi.stubEnv("HOME", "/Users/somebody")
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })

    expect(toAbsoluteVaultPath("~/Notes")).toBe("/Users/somebody/Notes")
  })

  it("resolves a relative path against the working folder", () => {
    vi.spyOn(process, "cwd").mockReturnValue("/home/user/work")
    onTestFinished(() => {
      vi.restoreAllMocks()
    })

    expect(toAbsoluteVaultPath("./notes")).toBe("/home/user/work/notes")
  })
})

describe("validateVaultFolder", () => {
  // Glob characters are an init input rule; a folder already named with one
  // is still a folder.
  it("accepts a folder whose name holds a glob character", () => {
    const vaultDir = join(makeTempDir(), "Notes [old]")
    mkdirSync(join(vaultDir, ".obsidian"), { recursive: true })

    expect(validateVaultFolder(vaultDir)).toEqual({ kind: "ok", path: vaultDir })
  })

  it("returns an error when the folder is missing", () => {
    const missingPath = join(makeTempDir(), "moved-away")

    expect(validateVaultFolder(missingPath)).toEqual({
      kind: "error",
      message: `Path does not exist: ${missingPath}.`,
    })
  })
})

describe("validateVaultPath", () => {
  it("returns an error for an empty answer", () => {
    const validation = validateVaultPath("   ", "linux")

    expect(validation).toEqual({
      kind: "error",
      message: "Vault path is required.",
    })
  })

  it("rejects a path containing an asterisk glob character", () => {
    const validation = validateVaultPath("/path/to/my*vault", "linux")

    expect(validation).toEqual({
      kind: "error",
      message: "Vault path must not contain glob characters (*, ?, [).",
    })
  })

  it("rejects a path containing a question-mark glob character", () => {
    const validation = validateVaultPath("/path/to/my?vault", "linux")

    expect(validation).toEqual({
      kind: "error",
      message: "Vault path must not contain glob characters (*, ?, [).",
    })
  })

  it("rejects a path containing a bracket glob character", () => {
    const validation = validateVaultPath("/path/to/my[vault", "linux")

    expect(validation).toEqual({
      kind: "error",
      message: "Vault path must not contain glob characters (*, ?, [).",
    })
  })

  it("returns an error when the path does not exist", () => {
    const missingPath = join(tmpdir(), "vault-cortex-test-does-not-exist")

    const validation = validateVaultPath(missingPath, "linux")

    expect(validation).toEqual({
      kind: "error",
      message: `Path does not exist: ${missingPath}.`,
    })
  })

  it.each([
    { label: "a line feed", lineBreak: String.fromCodePoint(0x0a) },
    { label: "a carriage return", lineBreak: String.fromCodePoint(0x0d) },
    { label: "a Unicode line separator", lineBreak: String.fromCodePoint(0x2028) },
    { label: "a Unicode paragraph separator", lineBreak: String.fromCodePoint(0x2029) },
  ])("rejects a path containing $label", ({ lineBreak }) => {
    const validation = validateVaultPath(`/home/user/notes${lineBreak}MCP_AUTH_TOKEN=x`, "linux")

    expect(validation).toEqual({
      kind: "error",
      message: "Vault path must not contain a line break.",
    })
  })

  it("rejects a relative path whose working folder holds a line break", () => {
    vi.spyOn(process, "cwd").mockReturnValue(`/home/user/a${String.fromCodePoint(0x2028)}b`)
    onTestFinished(() => {
      vi.restoreAllMocks()
    })

    expect(validateVaultPath("notes", "linux")).toEqual({
      kind: "error",
      message: "Vault path must not contain a line break.",
    })
  })

  it.each([
    { label: "an escape", controlCharacter: String.fromCodePoint(0x1b) },
    { label: "a tab", controlCharacter: String.fromCodePoint(0x09) },
    { label: "a C1 control character", controlCharacter: String.fromCodePoint(0x9b) },
  ])("rejects a path containing $label", ({ controlCharacter }) => {
    expect(validateVaultPath(`/home/user/no${controlCharacter}tes`, "linux")).toEqual({
      kind: "error",
      message: "Vault path must not contain a control character.",
    })
  })

  it.skipIf(runsAsRoot)(
    "returns the does-not-exist error for a path behind a folder it cannot open",
    () => {
      const lockedDir = join(makeTempDir(), "locked")
      mkdirSync(lockedDir)
      chmodSync(lockedDir, 0o000)
      const pathBehindLockedDir = join(lockedDir, "MyVault")

      try {
        expect(validateVaultPath(pathBehindLockedDir, "linux")).toEqual({
          kind: "error",
          message: `Path does not exist: ${pathBehindLockedDir}.`,
        })
      } finally {
        // The temp folder's removal needs the locked folder readable again.
        chmodSync(lockedDir, 0o700)
      }
    },
  )

  it("returns the does-not-exist error for a path that runs through a file", () => {
    const tempDir = makeTempDir()
    const filePath = join(tempDir, "note.md")
    writeFileSync(filePath, "# hi")
    const pathThroughFile = join(filePath, "MyVault")

    const validation = validateVaultPath(pathThroughFile, "linux")

    expect(validation).toEqual({
      kind: "error",
      message: `Path does not exist: ${pathThroughFile}.`,
    })
  })

  it("returns an error when the path is a file, not a directory", () => {
    const tempDir = makeTempDir()
    const filePath = join(tempDir, "note.md")
    writeFileSync(filePath, "# hi")

    const validation = validateVaultPath(filePath, "linux")

    expect(validation).toEqual({
      kind: "error",
      message: `Path is not a directory: ${filePath}.`,
    })
  })

  it("warns when the directory has no .obsidian folder", () => {
    const tempDir = makeTempDir()

    const validation = validateVaultPath(tempDir, "linux")

    expect(validation).toEqual({
      kind: "warn",
      path: tempDir,
      message: `${tempDir} doesn't look like an Obsidian vault (no .obsidian folder).`,
    })
  })

  it("accepts a typed path with spaces around it", () => {
    const tempDir = makeTempDir()
    mkdirSync(join(tempDir, ".obsidian"))

    expect(validateVaultPath(`  ${tempDir}  `, "linux")).toEqual({ kind: "ok", path: tempDir })
  })

  it("refuses a folder ending in a space when the path ends in a slash", () => {
    const vaultDir = join(makeTempDir(), "My Vault ")
    mkdirSync(join(vaultDir, ".obsidian"), { recursive: true })

    expect(validateVaultPath(`${vaultDir}/`, "linux")).toEqual({
      kind: "error",
      message: "Vault path must not start or end with a space.",
    })
  })

  it("returns ok for a directory containing .obsidian", () => {
    const tempDir = makeTempDir()
    mkdirSync(join(tempDir, ".obsidian"))

    const validation = validateVaultPath(tempDir, "linux")

    expect(validation).toEqual({ kind: "ok", path: tempDir })
  })
})

describe("validateVaultPath with a pasted or dragged path", () => {
  // Creates a vault folder with the given name inside a fresh temp folder.
  const makeNamedVault = (folderName: string): { tempDir: string; vaultDir: string } => {
    const tempDir = makeTempDir()
    const vaultDir = join(tempDir, folderName)
    mkdirSync(join(vaultDir, ".obsidian"), { recursive: true })
    return { tempDir, vaultDir }
  }

  it.each([
    { label: "double quotes on Linux", quote: '"', platform: "linux" as const },
    { label: "single quotes on Linux", quote: "'", platform: "linux" as const },
    { label: "double quotes on Windows", quote: '"', platform: "win32" as const },
    { label: "single quotes on Windows", quote: "'", platform: "win32" as const },
  ])("accepts a folder in $label", ({ quote, platform }) => {
    const { vaultDir } = makeNamedVault("My Vault")

    expect(validateVaultPath(`${quote}${vaultDir}${quote} `, platform)).toEqual({
      kind: "ok",
      path: vaultDir,
    })
  })

  it("accepts a backslash-escaped folder off Windows", () => {
    const { vaultDir } = makeNamedVault("Mobile Documents")
    const draggedPath = vaultDir.replaceAll(" ", "\\ ")

    expect(validateVaultPath(draggedPath, "linux")).toEqual({ kind: "ok", path: vaultDir })
  })

  it("ignores whitespace typed before a dragged path", () => {
    const { vaultDir } = makeNamedVault("Mobile Documents")
    const draggedPath = `  ${vaultDir.replaceAll(" ", "\\ ")}`

    expect(validateVaultPath(draggedPath, "linux")).toEqual({ kind: "ok", path: vaultDir })
  })

  it("reports an empty pair of quotes as a missing answer", () => {
    expect(validateVaultPath('""', "linux")).toEqual({
      kind: "error",
      message: "Vault path is required.",
    })
  })

  it("drops the drag's trailing space after a folder name ending in an escaped backslash", () => {
    const { vaultDir } = makeNamedVault("Notes\\")
    const draggedPath = `${vaultDir.replaceAll("\\", "\\\\")} `

    expect(validateVaultPath(draggedPath, "darwin")).toEqual({ kind: "ok", path: vaultDir })
  })

  it("refuses a quoted path that ends in a space, which .env cannot hold", () => {
    const { vaultDir } = makeNamedVault("My Vault ")

    expect(validateVaultPath(`'${vaultDir}'`, "linux")).toEqual({
      kind: "error",
      message: "Vault path must not start or end with a space.",
    })
  })

  it("refuses a quoted path that starts with a space, which .env cannot hold", () => {
    const { vaultDir } = makeNamedVault("My Vault")

    expect(validateVaultPath(`" ${vaultDir}"`, "linux")).toEqual({
      kind: "error",
      message: "Vault path must not start or end with a space.",
    })
  })

  it("reads an apostrophe that a GNOME or KDE drag writes as '\\'' inside single quotes", () => {
    const { vaultDir } = makeNamedVault("John's Vault")
    const draggedPath = `'${vaultDir.replaceAll("'", "'\\''")}' `

    expect(validateVaultPath(draggedPath, "linux")).toEqual({ kind: "ok", path: vaultDir })
  })

  it("keeps backslashes on Windows, where they separate folders", () => {
    const { vaultDir } = makeNamedVault("Mobile Documents")
    const draggedPath = vaultDir.replaceAll(" ", "\\ ")

    expect(validateVaultPath(draggedPath, "win32")).toEqual({
      kind: "error",
      message: `Path does not exist: ${draggedPath}.`,
    })
  })

  it("keeps a backslash inside quotes as part of the folder name", () => {
    const { tempDir, vaultDir } = makeNamedVault("A\\B")
    mkdirSync(join(tempDir, "AB", ".obsidian"), { recursive: true })

    expect(validateVaultPath(`'${vaultDir}'`, "linux")).toEqual({ kind: "ok", path: vaultDir })
  })

  it("picks the folder as typed when its unescaped twin also exists", () => {
    const { tempDir, vaultDir } = makeNamedVault("My\\ Vault")
    mkdirSync(join(tempDir, "My Vault", ".obsidian"), { recursive: true })

    expect(validateVaultPath(vaultDir, "linux")).toEqual({ kind: "ok", path: vaultDir })
  })

  it("does not unescape a relative path, so an escaped ~ never names the home folder", () => {
    const workingDir = makeTempDir()
    vi.spyOn(process, "cwd").mockReturnValue(workingDir)
    onTestFinished(() => {
      vi.restoreAllMocks()
    })

    expect(validateVaultPath("\\~/My Vault", "linux")).toEqual({
      kind: "error",
      message: `Path does not exist: ${join(workingDir, "\\~/My Vault")}.`,
    })
  })

  it("names the unwrapped path when a pasted path does not exist", () => {
    const missingPath = join(makeTempDir(), "Missing Vault")

    expect(validateVaultPath(`"${missingPath}"`, "linux")).toEqual({
      kind: "error",
      message: `Path does not exist: ${missingPath}.`,
    })
  })
})
