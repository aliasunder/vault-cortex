import { describe, expect, it, onTestFinished, vi } from "vitest"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadConfig } from "../../config.js"
import { logger } from "../../../logger.js"
import { vaultFs } from "./helpers/writes-with-test-defaults.js"
import {
  readEffectiveOrphanExcludeFolders,
  resolveEffectiveOrphanExcludeFolders,
  resolveEffectiveProtectedPaths,
} from "../vault-folder-config.js"

const createVault = async (settings?: string): Promise<string> => {
  const vaultPath = await mkdtemp(join(tmpdir(), "vault-folder-config-"))
  onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))
  await mkdir(join(vaultPath, ".obsidian"))

  if (settings !== undefined) {
    await writeFile(join(vaultPath, ".obsidian/daily-notes.json"), settings)
  }
  return vaultPath
}

describe("resolveEffectiveProtectedPaths", () => {
  it("returns the user's list unchanged without reading malformed daily settings", async () => {
    const vaultPath = await createVault("broken")
    const requestLogger = { ...logger, warn: vi.fn() }
    const config = loadConfig({ PROTECTED_PATHS: "Secrets,Custom" })

    expect(await resolveEffectiveProtectedPaths({ config, vaultPath }, requestLogger)).toEqual([
      "Secrets",
      "Custom",
    ])
    expect(requestLogger.warn).not.toHaveBeenCalled()
  })

  it("protects the memory dir plus the file-configured daily folder", async () => {
    const vaultPath = await createVault('{"folder":"Journal"}')
    expect(
      await resolveEffectiveProtectedPaths({ config: loadConfig({}), vaultPath }, logger),
    ).toEqual(["About Me", "Journal"])
  })

  it("protects custom memory even when the memory feature is disabled", async () => {
    const vaultPath = await createVault()
    const config = loadConfig({ MEMORY_DIR: "Profile", MEMORY_ENABLED: "false" })
    expect(await resolveEffectiveProtectedPaths({ config, vaultPath }, logger)).toEqual([
      "Profile",
      "Daily Notes",
    ])
  })

  it("protects only memory when the file folder is whitespace-only", async () => {
    const vaultPath = await createVault('{"folder":"  "}')
    expect(
      await resolveEffectiveProtectedPaths({ config: loadConfig({}), vaultPath }, logger),
    ).toEqual(["About Me"])
  })

  it.each([
    { label: "daily notes in the vault root", settings: '{"folder":"/"}' },
    { label: "daily notes in Obsidian's new-note folder", settings: '{"folder":""}' },
  ])("protects only memory for $label", async ({ settings }) => {
    const vaultPath = await createVault(settings)
    await writeFile(
      join(vaultPath, ".obsidian/app.json"),
      '{"newFileLocation":"folder","newFileFolderPath":"Inbox"}',
    )
    expect(
      await resolveEffectiveProtectedPaths({ config: loadConfig({}), vaultPath }, logger),
    ).toEqual(["About Me"])
  })

  it("preserves spaces in a nonblank file-configured daily folder", async () => {
    const vaultPath = await createVault('{"folder":" Journal "}')
    expect(
      await resolveEffectiveProtectedPaths({ config: loadConfig({}), vaultPath }, logger),
    ).toEqual(["About Me", " Journal "])
  })

  it("refuses deletion under a file-configured folder with repeated trailing separators", async () => {
    const vaultPath = await createVault('{"folder":" Journal ///"}')
    await mkdir(join(vaultPath, " Journal "))
    await writeFile(join(vaultPath, " Journal /daily.md"), "daily body\n")
    const protectedPaths = await resolveEffectiveProtectedPaths(
      { config: loadConfig({}), vaultPath },
      logger,
    )

    await expect(
      vaultFs.deleteNote(
        {
          vaultPath,
          path: " Journal /daily.md",
          protectedPaths,
          pruneEmptyFolders: false,
          trashOption: "local",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot delete protected path " Journal /daily.md"'))
    expect(await readFile(join(vaultPath, " Journal /daily.md"), "utf8")).toBe("daily body\n")
  })

  it.each([
    {
      label: "MEMORY_DIR spelled with a leading ./",
      env: { MEMORY_DIR: "./Profile" },
      settings: undefined,
      notePath: "Profile/keep.md",
    },
    {
      label: "PROTECTED_PATHS spelled with repeated slashes",
      env: { PROTECTED_PATHS: "Area//Journal" },
      settings: undefined,
      notePath: "Area/Journal/keep.md",
    },
    {
      label: "DAILY_NOTES_FOLDER spelled with a backslash",
      env: { DAILY_NOTES_FOLDER: "Area\\Journal" },
      settings: undefined,
      notePath: "Area/Journal/keep.md",
    },
    {
      label: "daily-notes.json's folder spelled with a leading ./",
      env: {},
      settings: '{"folder":"./Journal"}',
      notePath: "Journal/keep.md",
    },
  ])("refuses deletion under $label", async ({ env, settings, notePath }) => {
    const vaultPath = await createVault(settings)
    await mkdir(join(vaultPath, notePath, ".."), { recursive: true })
    await writeFile(join(vaultPath, notePath), "keep body\n")
    const protectedPaths = await resolveEffectiveProtectedPaths(
      { config: loadConfig(env), vaultPath },
      logger,
    )

    await expect(
      vaultFs.deleteNote(
        {
          vaultPath,
          path: notePath,
          protectedPaths,
          pruneEmptyFolders: false,
          trashOption: "none",
        },
        logger,
      ),
    ).rejects.toThrow(new Error(`cannot delete protected path "${notePath}"`))
    expect(await readFile(join(vaultPath, notePath), "utf8")).toBe("keep body\n")
  })

  // Each case is a change loadConfig makes to a folder setting's spelling (a
  // trim, a no-break space read as a plain space). The folder stays stored
  // under the spelling the setting was written in, so the guard's fold must
  // undo the change; a loader change that adds a transform without a matching
  // fold fails here.
  it.each([
    { label: "a trailing space trimmed from MEMORY_DIR", env: { MEMORY_DIR: "Space End " } },
    { label: "a leading space trimmed from PROTECTED_PATHS", env: { PROTECTED_PATHS: " Lead" } },
    {
      label: "a no-break space read as a plain space in DAILY_NOTES_FOLDER",
      env: { DAILY_NOTES_FOLDER: "Journal\u00A0Log" },
    },
    {
      label: "a narrow no-break space read as a plain space in PROTECTED_PATHS",
      env: { PROTECTED_PATHS: "Journal\u202FLog" },
    },
    {
      label: "a trailing no-break space trimmed from MEMORY_DIR",
      env: { MEMORY_DIR: "Memory\u00A0" },
    },
  ])("protects the folder a setting names after $label", async ({ env }) => {
    const [storedFolder] = Object.values(env)

    if (!storedFolder) throw new Error("each case sets one folder setting")

    const notePath = `${storedFolder}/keep.md`
    const vaultPath = await createVault()
    await mkdir(join(vaultPath, storedFolder))
    await writeFile(join(vaultPath, notePath), "keep body\n")
    const protectedPaths = await resolveEffectiveProtectedPaths(
      { config: loadConfig(env), vaultPath },
      logger,
    )

    await expect(
      vaultFs.deleteNote(
        {
          vaultPath,
          path: notePath,
          protectedPaths,
          pruneEmptyFolders: false,
          trashOption: "none",
        },
        logger,
      ),
    ).rejects.toThrow(new Error(`cannot delete protected path "${notePath}"`))
    expect(await readFile(join(vaultPath, notePath), "utf8")).toBe("keep body\n")
  })

  it.each([
    { label: "a whitespace-only name after its last slash", folderSetting: "Journal/ " },
    { label: "a whitespace-only name before its first slash", folderSetting: " /Journal" },
  ])("protects the folder daily-notes.json names with $label", async ({ folderSetting }) => {
    const vaultPath = await createVault(JSON.stringify({ folder: folderSetting }))
    await mkdir(join(vaultPath, "Journal"))
    await writeFile(join(vaultPath, "Journal/keep.md"), "keep body\n")
    const protectedPaths = await resolveEffectiveProtectedPaths(
      { config: loadConfig({}), vaultPath },
      logger,
    )

    await expect(
      vaultFs.deleteNote(
        {
          vaultPath,
          path: "Journal/keep.md",
          protectedPaths,
          pruneEmptyFolders: false,
          trashOption: "none",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot delete protected path "Journal/keep.md"'))
    expect(await readFile(join(vaultPath, "Journal/keep.md"), "utf8")).toBe("keep body\n")
  })

  it("uses DAILY_NOTES_FOLDER without reading the file when the format is unset", async () => {
    const vaultPath = await createVault("broken")
    const requestLogger = { ...logger, warn: vi.fn() }
    const config = loadConfig({ DAILY_NOTES_FOLDER: "Journal" })
    expect(await resolveEffectiveProtectedPaths({ config, vaultPath }, requestLogger)).toEqual([
      "About Me",
      "Journal",
    ])
    expect(requestLogger.warn).not.toHaveBeenCalled()
  })

  it("protects only memory for DAILY_NOTES_FOLDER=/ without reading the file", async () => {
    const vaultPath = await createVault('{"folder":"Journal"}')
    const config = loadConfig({ DAILY_NOTES_FOLDER: "/" })
    expect(await resolveEffectiveProtectedPaths({ config, vaultPath }, logger)).toEqual([
      "About Me",
    ])
  })

  it("reads the file folder when only DAILY_NOTES_FORMAT is set", async () => {
    const vaultPath = await createVault('{"folder":"Journal"}')
    const config = loadConfig({ DAILY_NOTES_FORMAT: "DD-MM-YYYY" })
    expect(await resolveEffectiveProtectedPaths({ config, vaultPath }, logger)).toEqual([
      "About Me",
      "Journal",
    ])
  })

  it("rejects malformed existing settings and propagates the caller's logger", async () => {
    const vaultPath = await createVault("broken")
    const requestLogger = { ...logger.child({ requestId: "folder-request" }), warn: vi.fn() }
    await expect(
      resolveEffectiveProtectedPaths({ config: loadConfig({}), vaultPath }, requestLogger),
    ).rejects.toThrow(new Error("cannot read daily notes config from .obsidian/daily-notes.json"))
    expect(requestLogger.warn).toHaveBeenCalledTimes(1)
    expect(requestLogger.warn).toHaveBeenCalledWith("cannot read daily notes config", {
      error: expect.any(String),
    })
  })
})

describe("resolveEffectiveOrphanExcludeFolders", () => {
  it("keeps nonblank file spelling and default folder order", () => {
    expect(
      resolveEffectiveOrphanExcludeFolders({
        orphanExcludeFoldersOverride: null,
        memoryDir: "Profile",
        dailyNotesFolder: " Journal/Daily/ ",
      }),
    ).toEqual([" Journal/Daily/ ", "Templates", "Profile"])
  })

  it("omits a whitespace-only daily folder", () => {
    expect(
      resolveEffectiveOrphanExcludeFolders({
        orphanExcludeFoldersOverride: null,
        memoryDir: "About Me",
        dailyNotesFolder: "   ",
      }),
    ).toEqual(["Templates", "About Me"])
  })

  it("omits the daily folder when daily notes share a folder with other notes", () => {
    expect(
      resolveEffectiveOrphanExcludeFolders({
        orphanExcludeFoldersOverride: null,
        memoryDir: "About Me",
        dailyNotesFolder: null,
      }),
    ).toEqual(["Templates", "About Me"])
  })

  it("preserves an explicit empty list", () => {
    expect(
      resolveEffectiveOrphanExcludeFolders({
        orphanExcludeFoldersOverride: [],
        memoryDir: "About Me",
        dailyNotesFolder: "Journal",
      }),
    ).toEqual([])
  })
})

describe("readEffectiveOrphanExcludeFolders", () => {
  it.each([
    {
      label: "missing settings",
      settings: undefined,
      env: {},
      expected: ["Daily Notes", "Templates", "About Me"],
    },
    {
      label: "file-only nested folder",
      settings: '{"folder":"Planner/Daily"}',
      env: {},
      expected: ["Planner/Daily", "Templates", "About Me"],
    },
    {
      label: "custom memory with memory disabled",
      settings: undefined,
      env: { MEMORY_DIR: "Profile", MEMORY_ENABLED: "false" },
      expected: ["Daily Notes", "Templates", "Profile"],
    },
    {
      label: "format-only env",
      settings: '{"folder":"Journal"}',
      env: { DAILY_NOTES_FORMAT: "DD-MM-YYYY" },
      expected: ["Journal", "Templates", "About Me"],
    },
    {
      label: "blank file folder",
      settings: '{"folder":"   "}',
      env: {},
      expected: ["Templates", "About Me"],
    },
    {
      label: "vault-root file folder",
      settings: '{"folder":"/"}',
      env: {},
      expected: ["Templates", "About Me"],
    },
    {
      label: "empty file folder, which follows the new-note folder",
      settings: '{"folder":""}',
      env: {},
      expected: ["Templates", "About Me"],
    },
  ])("uses $label", async ({ settings, env, expected }) => {
    const vaultPath = await createVault(settings)
    // The new-note folder is where a blank daily folder resolves; it must not be excluded
    await writeFile(
      join(vaultPath, ".obsidian/app.json"),
      '{"newFileLocation":"folder","newFileFolderPath":"Inbox"}',
    )
    expect(
      await readEffectiveOrphanExcludeFolders({ config: loadConfig(env), vaultPath }, logger),
    ).toEqual(expected)
  })

  it.each([
    {
      label: "daily folder override",
      env: { DAILY_NOTES_FOLDER: "Env/Journal" },
      expected: ["Env/Journal", "Templates", "About Me"],
    },
    {
      label: "vault-root daily folder override",
      env: { DAILY_NOTES_FOLDER: "/" },
      expected: ["Templates", "About Me"],
    },
    {
      label: "explicit orphan override",
      env: { ORPHAN_EXCLUDE_FOLDERS: "Archive,Scratch" },
      expected: ["Archive", "Scratch"],
    },
    { label: "comma-only empty override", env: { ORPHAN_EXCLUDE_FOLDERS: ", ," }, expected: [] },
  ])("bypasses malformed settings for $label", async ({ env, expected }) => {
    const vaultPath = await createVault("broken")
    const requestLogger = { ...logger, warn: vi.fn() }
    expect(
      await readEffectiveOrphanExcludeFolders(
        { config: loadConfig(env), vaultPath },
        requestLogger,
      ),
    ).toEqual(expected)
    expect(requestLogger.warn).not.toHaveBeenCalled()
  })

  it("warns and falls back when existing settings are malformed", async () => {
    const vaultPath = await createVault("broken")
    const requestLogger = { ...logger, warn: vi.fn() }
    expect(
      await readEffectiveOrphanExcludeFolders({ config: loadConfig({}), vaultPath }, requestLogger),
    ).toEqual(["Daily Notes", "Templates", "About Me"])
    expect(requestLogger.warn).toHaveBeenCalledTimes(1)
    expect(requestLogger.warn).toHaveBeenCalledWith(
      "cannot read daily notes config, using defaults",
      {
        error: expect.any(String),
      },
    )
  })
})
