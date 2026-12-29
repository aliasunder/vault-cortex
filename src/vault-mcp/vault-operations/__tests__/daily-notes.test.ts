import { describe, it, expect, onTestFinished, vi } from "vitest"
import { writeFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { logger } from "../../../logger.js"
import { jsonParseFailureMessage } from "../../../__tests__/helpers/json-parse-failure-message.js"
import {
  readDailyNotesConfig,
  readProtectedDailyNotesFolder,
  getDailyNotePath,
  getDailyNote,
  mayBeDailyNotePath,
} from "../daily-notes.js"
import { PathTooLongError } from "../../../utils/assert-path-within-max-length.js"
import { createTempVault } from "./helpers/create-temp-vault.js"
import { folderReadFailureMessage } from "./helpers/folder-read-failure-message.js"

const createVault = async (): Promise<string> => {
  const vaultDir = await createTempVault("daily-notes-test-")
  await mkdir(join(vaultDir, ".obsidian"), { recursive: true })
  return vaultDir
}

const writeDailyNotesConfig = async (vaultDir: string, config: unknown): Promise<void> => {
  await writeFile(join(vaultDir, ".obsidian", "daily-notes.json"), JSON.stringify(config), "utf8")
}

const FALLBACK_CONFIG = {
  folder: "Daily Notes",
  format: "YYYY-MM-DD",
  dedicatedFolder: "Daily Notes",
  templatePath: null,
}

// ── readDailyNotesConfig ─────────────────────────────────────────

describe("readDailyNotesConfig", () => {
  it("reads folder and format from .obsidian/daily-notes.json", async () => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, { folder: "Journal", format: "YYYY-MM-DD-dddd" })

    const config = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)

    expect(config).toEqual({
      folder: "Journal",
      format: "YYYY-MM-DD-dddd",
      dedicatedFolder: "Journal",
      templatePath: null,
    })
  })

  it("falls back to defaults when file is missing", async () => {
    const vaultDir = await createVault()

    const config = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)

    expect(config).toEqual(FALLBACK_CONFIG)
  })

  it("falls back to defaults when .obsidian is a file rather than a folder", async () => {
    const vaultDir = await createTempVault("daily-notes-test-")
    await writeFile(join(vaultDir, ".obsidian"), "not a folder", "utf8")
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())

    const config = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)

    // No settings exist, so nothing is wrong to warn about.
    expect(config).toEqual(FALLBACK_CONFIG)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("falls back to defaults on malformed JSON and warns on the caller's logger, not the root logger", async () => {
    const vaultDir = await createVault()
    const malformedJson = "not valid json{{{"
    await writeFile(join(vaultDir, ".obsidian", "daily-notes.json"), malformedJson, "utf8")

    const requestLogger = logger.child({ requestId: "request-1" })
    const requestWarnSpy = vi.spyOn(requestLogger, "warn")
    const rootWarnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => rootWarnSpy.mockRestore())

    const config = await readDailyNotesConfig({ vaultPath: vaultDir }, requestLogger)

    expect(config).toEqual(FALLBACK_CONFIG)
    expect(requestWarnSpy).toHaveBeenCalledTimes(1)
    expect(requestWarnSpy).toHaveBeenCalledWith("cannot read daily notes config, using defaults", {
      error: `[SyntaxError]: ${jsonParseFailureMessage(malformedJson)}`,
    })
    expect(rootWarnSpy).not.toHaveBeenCalled()
  })

  it.each([
    { label: "Obsidian's vault-root setting, a lone slash", setting: "/" },
    { label: "a lone ./", setting: "./" },
    { label: "a lone dot", setting: "." },
  ])("reads $label as the vault root", async ({ setting }) => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, { folder: setting, format: "YYYY-MM-DD" })

    const config = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)

    expect(config).toEqual({
      folder: "",
      format: "YYYY-MM-DD",
      dedicatedFolder: null,
      templatePath: null,
    })
  })

  it.each([
    { label: "leading and trailing slashes", setting: "/Journal/", expected: "Journal" },
    { label: "repeated slashes", setting: "Journal//2026", expected: "Journal/2026" },
    { label: "backslashes", setting: "Journal\\2026", expected: "Journal/2026" },
    { label: "no-break spaces", setting: "Daily\u00A0Notes\u202FLog", expected: "Daily Notes Log" },
    // "e" plus a combining acute accent, composed into "é"
    { label: "decomposed accents", setting: "Journe\u0301es", expected: "Journ\u00E9es" },
  ])("normalizes $label in the folder the way Obsidian does", async ({ setting, expected }) => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, { folder: setting, format: "YYYY-MM-DD" })

    const config = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)

    expect(config).toEqual({
      folder: expected,
      format: "YYYY-MM-DD",
      dedicatedFolder: expected,
      templatePath: null,
    })
  })

  it.each([
    { label: "a leading ./", setting: "./Journal", expected: "Journal" },
    { label: "a trailing /.", setting: "Journal/.", expected: "Journal" },
    { label: "a .. segment", setting: "Area/../Journal", expected: "Journal" },
  ])("collapses $label in the folder to the folder it names", async ({ setting, expected }) => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, { folder: setting, format: "YYYY-MM-DD" })

    const config = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)

    expect(config).toEqual({
      folder: expected,
      format: "YYYY-MM-DD",
      dedicatedFolder: expected,
      templatePath: null,
    })
  })

  describe("blank folder in daily-notes.json", () => {
    const writeAppConfig = async (vaultDir: string, appConfig: unknown): Promise<void> => {
      await writeFile(join(vaultDir, ".obsidian", "app.json"), JSON.stringify(appConfig), "utf8")
    }

    it("uses the vault root when app.json does not exist, as Obsidian's default", async () => {
      const vaultDir = await createVault()
      await writeDailyNotesConfig(vaultDir, { folder: "", format: "YYYY-MM-DD" })
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())

      const config = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)

      expect(config).toEqual({
        folder: "",
        format: "YYYY-MM-DD",
        dedicatedFolder: null,
        templatePath: null,
      })
      // The unreadable-app.json fallback also gives the root, but with a warn
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it("uses the folder app.json sets for new notes, without treating it as daily-only", async () => {
      const vaultDir = await createVault()
      await writeDailyNotesConfig(vaultDir, { format: "DD-MM-YYYY" })
      await writeAppConfig(vaultDir, { newFileLocation: "folder", newFileFolderPath: "Inbox/" })

      const config = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)

      expect(config).toEqual({
        folder: "Inbox",
        format: "DD-MM-YYYY",
        dedicatedFolder: null,
        templatePath: null,
      })
    })

    it("uses the vault root when new notes go next to the current file", async () => {
      const vaultDir = await createVault()
      await writeDailyNotesConfig(vaultDir, { folder: "" })
      await writeAppConfig(vaultDir, { newFileLocation: "current", newFileFolderPath: "Inbox" })
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())

      const config = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)

      expect(config).toEqual({
        folder: "",
        format: "YYYY-MM-DD",
        dedicatedFolder: null,
        templatePath: null,
      })
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it.each([
      {
        label: "a non-string folder path",
        appConfig: { newFileLocation: "folder", newFileFolderPath: 42 },
      },
      { label: "no folder path", appConfig: { newFileLocation: "folder" } },
      { label: "the JSON literal null", appConfig: null },
    ])(
      "uses the vault root, without a warn, for an app.json with $label",
      async ({ appConfig }) => {
        const vaultDir = await createVault()
        await writeDailyNotesConfig(vaultDir, { folder: "" })
        await writeAppConfig(vaultDir, appConfig)
        const warnSpy = vi.spyOn(logger, "warn")
        onTestFinished(() => warnSpy.mockRestore())

        const config = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)

        expect(config).toEqual({
          folder: "",
          format: "YYYY-MM-DD",
          dedicatedFolder: null,
          templatePath: null,
        })
        expect(warnSpy).not.toHaveBeenCalled()
      },
    )

    it("uses the vault root, without a warn, when app.json is a directory", async () => {
      const vaultDir = await createVault()
      await writeDailyNotesConfig(vaultDir, { folder: "" })
      await mkdir(join(vaultDir, ".obsidian", "app.json"))
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())

      const config = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)

      expect(config).toEqual({
        folder: "",
        format: "YYYY-MM-DD",
        dedicatedFolder: null,
        templatePath: null,
      })
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it("reads a file holding the JSON literal null as a blank folder, without a warn", async () => {
      const vaultDir = await createVault()
      await writeDailyNotesConfig(vaultDir, null)
      await writeAppConfig(vaultDir, { newFileLocation: "folder", newFileFolderPath: "Inbox" })
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())

      const config = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)

      expect(config).toEqual({
        folder: "Inbox",
        format: "YYYY-MM-DD",
        dedicatedFolder: null,
        templatePath: null,
      })
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it("uses the vault root on a malformed app.json and warns on the caller's logger", async () => {
      const vaultDir = await createVault()
      await writeDailyNotesConfig(vaultDir, { folder: "" })
      const malformedJson = "not valid json{{{"
      await writeFile(join(vaultDir, ".obsidian", "app.json"), malformedJson, "utf8")
      const requestLogger = logger.child({ requestId: "request-1" })
      const requestWarnSpy = vi.spyOn(requestLogger, "warn")

      const config = await readDailyNotesConfig({ vaultPath: vaultDir }, requestLogger)

      expect(config).toEqual({
        folder: "",
        format: "YYYY-MM-DD",
        dedicatedFolder: null,
        templatePath: null,
      })
      expect(requestWarnSpy).toHaveBeenCalledTimes(1)
      expect(requestWarnSpy).toHaveBeenCalledWith(
        "cannot read new note location, using the vault root",
        { error: `[SyntaxError]: ${jsonParseFailureMessage(malformedJson)}` },
      )
    })

    it("lets a folder override win without reading app.json", async () => {
      const vaultDir = await createVault()
      await writeDailyNotesConfig(vaultDir, { folder: "", format: "DD-MM-YYYY" })
      await writeFile(join(vaultDir, ".obsidian", "app.json"), "not valid json{{{", "utf8")
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())

      const config = await readDailyNotesConfig(
        { vaultPath: vaultDir, envSettings: { folder: "Override Folder" } },
        logger,
      )

      expect(config).toEqual({
        folder: "Override Folder",
        format: "DD-MM-YYYY",
        dedicatedFolder: "Override Folder",
        templatePath: null,
      })
      expect(warnSpy).not.toHaveBeenCalled()
    })
  })

  it("uses default format when config has empty format string", async () => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, { folder: "Journal" })

    const config = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)

    expect(config).toEqual({
      folder: "Journal",
      format: "YYYY-MM-DD",
      dedicatedFolder: "Journal",
      templatePath: null,
    })
  })

  it("uses the default format in place of one too long to be real", async () => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, {
      folder: "Journal",
      format: "YYYY".padEnd(501, "-"),
    })

    expect(await readDailyNotesConfig({ vaultPath: vaultDir }, logger)).toEqual({
      folder: "Journal",
      format: "YYYY-MM-DD",
      dedicatedFolder: "Journal",
      templatePath: null,
    })
  })

  it("follows a folder and format change between two reads", async () => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, { folder: "Journal", format: "YYYY-MM-DD" })

    const first = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)
    expect(first).toEqual({
      folder: "Journal",
      format: "YYYY-MM-DD",
      dedicatedFolder: "Journal",
      templatePath: null,
    })

    await writeDailyNotesConfig(vaultDir, { folder: "Changed", format: "DD-MM-YYYY" })
    const second = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)
    expect(second).toEqual({
      folder: "Changed",
      format: "DD-MM-YYYY",
      dedicatedFolder: "Changed",
      templatePath: null,
    })
  })

  it("picks up a config file that appears after an earlier read", async () => {
    const vaultDir = await createVault()

    const beforeFileExists = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)
    expect(beforeFileExists).toEqual(FALLBACK_CONFIG)

    await writeDailyNotesConfig(vaultDir, { folder: "Journal", format: "DD-MM-YYYY" })
    const afterFileExists = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)
    expect(afterFileExists).toEqual({
      folder: "Journal",
      format: "DD-MM-YYYY",
      dedicatedFolder: "Journal",
      templatePath: null,
    })
  })

  it("picks up a repaired config file after a malformed read", async () => {
    const vaultDir = await createVault()
    const configFilePath = join(vaultDir, ".obsidian", "daily-notes.json")
    await writeFile(configFilePath, "not valid json{{{", "utf8")
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())

    const whileMalformed = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)
    expect(whileMalformed).toEqual(FALLBACK_CONFIG)

    await writeDailyNotesConfig(vaultDir, { folder: "Journal", format: "DD-MM-YYYY" })
    const afterFix = await readDailyNotesConfig({ vaultPath: vaultDir }, logger)
    expect(afterFix).toEqual({
      folder: "Journal",
      format: "DD-MM-YYYY",
      dedicatedFolder: "Journal",
      templatePath: null,
    })
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })

  describe("overrides precedence", () => {
    it("folder-only override wins over the file's folder, file keeps format", async () => {
      const vaultDir = await createVault()
      await writeDailyNotesConfig(vaultDir, { folder: "Journal", format: "DD-MM-YYYY" })

      const config = await readDailyNotesConfig(
        { vaultPath: vaultDir, envSettings: { folder: "Override Folder" } },
        logger,
      )

      expect(config).toEqual({
        folder: "Override Folder",
        format: "DD-MM-YYYY",
        dedicatedFolder: "Override Folder",
        templatePath: null,
      })
    })

    it("format-only override wins over the file's format, file keeps folder", async () => {
      const vaultDir = await createVault()
      await writeDailyNotesConfig(vaultDir, { folder: "Journal", format: "DD-MM-YYYY" })

      const config = await readDailyNotesConfig(
        { vaultPath: vaultDir, envSettings: { format: "YYYY_MM_DD" } },
        logger,
      )

      expect(config).toEqual({
        folder: "Journal",
        format: "YYYY_MM_DD",
        dedicatedFolder: "Journal",
        templatePath: null,
      })
    })

    it("both overrides win over a conflicting file", async () => {
      const vaultDir = await createVault()
      await writeDailyNotesConfig(vaultDir, { folder: "Journal", format: "DD-MM-YYYY" })

      const config = await readDailyNotesConfig(
        { vaultPath: vaultDir, envSettings: { folder: "Override Folder", format: "YYYY_MM_DD" } },
        logger,
      )

      expect(config).toEqual({
        folder: "Override Folder",
        format: "YYYY_MM_DD",
        dedicatedFolder: "Override Folder",
        templatePath: null,
      })
    })

    it("both overrides win over a file that cannot be read, which is logged once", async () => {
      const vaultDir = await createVault()
      await writeFile(join(vaultDir, ".obsidian", "daily-notes.json"), "not valid json{{{", "utf8")
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())

      const config = await readDailyNotesConfig(
        { vaultPath: vaultDir, envSettings: { folder: "Override Folder", format: "YYYY_MM_DD" } },
        logger,
      )

      expect(config).toEqual({
        folder: "Override Folder",
        format: "YYYY_MM_DD",
        dedicatedFolder: "Override Folder",
        templatePath: null,
      })
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith("cannot read daily notes config, using defaults", {
        error: `[SyntaxError]: ${jsonParseFailureMessage("not valid json{{{")}`,
      })
    })

    it("both overrides apply without a config file", async () => {
      const vaultDir = await createVault()

      const config = await readDailyNotesConfig(
        { vaultPath: vaultDir, envSettings: { folder: "Override Folder", format: "YYYY_MM_DD" } },
        logger,
      )

      expect(config).toEqual({
        folder: "Override Folder",
        format: "YYYY_MM_DD",
        dedicatedFolder: "Override Folder",
        templatePath: null,
      })
    })

    it.each([
      { label: "alone", envSettings: { folder: "" } },
      { label: "with a format", envSettings: { folder: "", format: "DD-MM-YYYY" } },
    ])(
      "treats a vault-root folder override ($label) as the shared root",
      async ({ envSettings }) => {
        const vaultDir = await createVault()
        // A named folder on disk, so falling through to the file would show
        await writeDailyNotesConfig(vaultDir, { folder: "Journal", format: "DD-MM-YYYY" })

        const config = await readDailyNotesConfig({ vaultPath: vaultDir, envSettings }, logger)

        expect(config).toEqual({
          folder: "",
          format: "DD-MM-YYYY",
          dedicatedFolder: null,
          templatePath: null,
        })
      },
    )

    it("folder-only override without a config file falls back to the default format", async () => {
      const vaultDir = await createVault()

      const config = await readDailyNotesConfig(
        { vaultPath: vaultDir, envSettings: { folder: "Override Folder" } },
        logger,
      )

      expect(config).toEqual({
        folder: "Override Folder",
        format: "YYYY-MM-DD",
        dedicatedFolder: "Override Folder",
        templatePath: null,
      })
    })
  })
})

// ── readProtectedDailyNotesFolder ────────────────────────────────

describe("readProtectedDailyNotesFolder", () => {
  it("reads the folder from .obsidian/daily-notes.json", async () => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, { folder: "Journal/", format: "DD-MM-YYYY" })

    const folder = await readProtectedDailyNotesFolder(vaultDir, logger)

    expect(folder).toBe("Journal")
  })

  it("falls back to Daily Notes when the file is missing", async () => {
    const vaultDir = await createVault()
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())

    const folder = await readProtectedDailyNotesFolder(vaultDir, logger)

    expect(folder).toBe("Daily Notes")
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("falls back to Daily Notes when .obsidian is a file rather than a folder", async () => {
    const vaultDir = await createTempVault("daily-notes-test-")
    await writeFile(join(vaultDir, ".obsidian"), "not a folder", "utf8")

    const folder = await readProtectedDailyNotesFolder(vaultDir, logger)

    expect(folder).toBe("Daily Notes")
  })

  it("refuses a folder longer than any path, which it could not compare", async () => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, { folder: "a".repeat(4_096) })

    await expect(readProtectedDailyNotesFolder(vaultDir, logger)).rejects.toThrow(
      new Error("cannot read daily notes config from .obsidian/daily-notes.json", {
        cause: new PathTooLongError(`ENAMETOOLONG: name too long, '${"a".repeat(4_096)}'`),
      }),
    )
  })

  it.each([
    { label: "the vault root", config: { folder: "/" } },
    { label: "a blank folder (Obsidian's new-note location)", config: { folder: "" } },
    { label: "the JSON literal null (a blank folder)", config: null },
  ])("protects no folder for $label", async ({ config }) => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, config)
    // A new-note folder in app.json must not become the protected folder
    await writeFile(
      join(vaultDir, ".obsidian", "app.json"),
      JSON.stringify({ newFileLocation: "folder", newFileFolderPath: "Inbox" }),
      "utf8",
    )
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())

    const folder = await readProtectedDailyNotesFolder(vaultDir, logger)

    expect(folder).toBeNull()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("throws on malformed JSON and warns on the caller's logger, not the root logger", async () => {
    const vaultDir = await createVault()
    const malformedJson = "not valid json{{{"
    await writeFile(join(vaultDir, ".obsidian", "daily-notes.json"), malformedJson, "utf8")

    const requestLogger = logger.child({ requestId: "request-1" })
    const requestWarnSpy = vi.spyOn(requestLogger, "warn")
    const rootWarnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => rootWarnSpy.mockRestore())

    await expect(readProtectedDailyNotesFolder(vaultDir, requestLogger)).rejects.toThrow(
      new Error("cannot read daily notes config from .obsidian/daily-notes.json"),
    )

    expect(requestWarnSpy).toHaveBeenCalledTimes(1)
    expect(requestWarnSpy).toHaveBeenCalledWith("cannot read daily notes config", {
      error: `[SyntaxError]: ${jsonParseFailureMessage(malformedJson)}`,
    })
    expect(rootWarnSpy).not.toHaveBeenCalled()
  })

  it("throws when daily-notes.json is a directory", async () => {
    const vaultDir = await createVault()
    const configPath = join(vaultDir, ".obsidian", "daily-notes.json")
    await mkdir(configPath, { recursive: true })
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())

    await expect(readProtectedDailyNotesFolder(vaultDir, logger)).rejects.toThrow(
      new Error("cannot read daily notes config from .obsidian/daily-notes.json"),
    )

    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith("cannot read daily notes config", {
      error: `[Error]: ${await folderReadFailureMessage(configPath)}`,
    })
  })

  it("follows a folder change between two reads", async () => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, { folder: "Journal" })

    const first = await readProtectedDailyNotesFolder(vaultDir, logger)
    expect(first).toBe("Journal")

    await writeDailyNotesConfig(vaultDir, { folder: "Diary" })
    const second = await readProtectedDailyNotesFolder(vaultDir, logger)
    expect(second).toBe("Diary")
  })
})

// ── getDailyNotePath ─────────────────────────────────────────────

describe("getDailyNotePath", () => {
  const JOURNAL_CONFIG = {
    folder: "Journal",
    format: "YYYY-MM-DD",
    dedicatedFolder: "Journal",
    templatePath: null,
  }

  it("puts the date in the config's format in its folder", () => {
    const config = { ...JOURNAL_CONFIG, format: "DD-MM-YYYY" }

    expect(getDailyNotePath({ config, date: "2026-05-13" })).toBe("Journal/13-05-2026.md")
  })

  it("builds a path at the vault root when daily notes live there", () => {
    const config = { ...JOURNAL_CONFIG, folder: "", dedicatedFolder: null }

    expect(getDailyNotePath({ config, date: "2026-05-13" })).toBe("2026-05-13.md")
  })

  it("trims spaces the format leaves at either end of the filename, as Obsidian does", () => {
    const config = { ...JOURNAL_CONFIG, format: " YYYY-MM-DD " }

    expect(getDailyNotePath({ config, date: "2026-05-13" })).toBe("Journal/2026-05-13.md")
  })

  it("defaults to today when no date provided", () => {
    // 11:30 PM in New York, when the UTC date is already May 14
    vi.stubEnv("TZ", "America/New_York")
    vi.useFakeTimers({ now: new Date("2026-05-14T03:30:00Z") })
    onTestFinished(() => {
      vi.useRealTimers()
      vi.unstubAllEnvs()
    })

    expect(getDailyNotePath({ config: JOURNAL_CONFIG })).toBe("Journal/2026-05-13.md")
  })

  it.each([
    { label: "text that is no date", date: "not-a-date" },
    { label: "a year only", date: "2026" },
    { label: "a year and month only", date: "2026-05" },
    { label: "a full ISO timestamp", date: "2026-05-13T14:30:00Z" },
  ])("rejects $label", ({ date }) => {
    expect(() => getDailyNotePath({ config: JOURNAL_CONFIG, date })).toThrow(
      new Error(`invalid date "${date}" — use YYYY-MM-DD format (e.g. "2026-05-13")`),
    )
  })

  it("rejects a well-formed date that is not on the calendar as not a calendar date", () => {
    expect(() => getDailyNotePath({ config: JOURNAL_CONFIG, date: "2026-02-30" })).toThrow(
      new Error('"2026-02-30" is not a calendar date. Pass a real date in YYYY-MM-DD format.'),
    )
  })

  it.each([
    { format: "MMMM Do, YYYY", expected: "Journal/May 13th, 2026.md" },
    { format: "YYYY-MM-DD dd", expected: "Journal/2026-05-13 We.md" },
    { format: "gggg/[W]ww/YYYY-MM-DD", expected: "Journal/2026/W20/2026-05-13.md" },
    { format: "YYYY/[W]WW/YYYY-MM-DD", expected: "Journal/2026/W20/2026-05-13.md" },
  ])("builds the path of the format $format", ({ format, expected }) => {
    const config = { ...JOURNAL_CONFIG, format }

    expect(getDailyNotePath({ config, date: "2026-05-13" })).toBe(expected)
  })
})

// ── mayBeDailyNotePath ──────────────────────────────────────────────

describe("mayBeDailyNotePath", () => {
  it.each([
    {
      label: "a date in the daily notes folder",
      settings: { folder: "Journal", format: "YYYY-MM-DD" },
      path: "Journal/2026-05-13.md",
      expected: true,
    },
    {
      label: "a date in a folder of the format",
      settings: { folder: "Journal", format: "YYYY/MM/YYYY-MM-DD" },
      path: "Journal/2026/05/2026-05-13.md",
      expected: true,
    },
    {
      label: "a date in the vault root, when daily notes are there",
      settings: { folder: "", format: "YYYY-MM-DD" },
      path: "2026-05-13.md",
      expected: true,
    },
    {
      label: "a name that is no date, in the daily notes folder",
      settings: { folder: "Journal", format: "YYYY-MM-DD" },
      path: "Journal/2026-W20.md",
      expected: false,
    },
    {
      label: "a date outside the daily notes folder",
      settings: { folder: "Journal", format: "YYYY-MM-DD" },
      path: "Projects/2026-05-13.md",
      expected: false,
    },
    {
      label: "a date in a folder whose name only starts like the daily notes folder's",
      settings: { folder: "Journal", format: "YYYY-MM-DD" },
      path: "Journal Archive/2026-05-13.md",
      expected: false,
    },
    {
      label: "any name in the folder, when the format's names hold no whole date",
      settings: { folder: "Journal", format: "YYYY/MM/DD" },
      path: "Journal/2026-W20.md",
      expected: true,
    },
    {
      label: "a name outside the folder, when the format's names hold no whole date",
      settings: { folder: "Journal", format: "YYYY/MM/DD" },
      path: "Projects/13.md",
      expected: false,
    },
  ])("is $expected for $label", ({ settings, path, expected }) => {
    const config = { ...settings, dedicatedFolder: null, templatePath: null }

    expect(mayBeDailyNotePath({ dailyNotesConfig: config, canonicalNotePath: path })).toBe(expected)
  })
})

// ── getDailyNote ─────────────────────────────────────────────────

describe("getDailyNote", () => {
  it("reads an existing daily note", async () => {
    const vaultDir = await createVault()
    await mkdir(join(vaultDir, "Daily Notes"), { recursive: true })
    await writeFile(
      join(vaultDir, "Daily Notes", "2026-05-13.md"),
      "---\ndate: 2026-05-13\n---\n\n# 2026-05-13\n\nToday's notes.\n",
      "utf8",
    )

    const result = await getDailyNote({ vaultPath: vaultDir, date: "2026-05-13" }, logger)

    expect(result).toEqual({
      path: "Daily Notes/2026-05-13.md",
      content: "---\ndate: 2026-05-13\n---\n\n# 2026-05-13\n\nToday's notes.\n",
      exists: true,
    })
  })

  it("returns exists: false for missing daily note", async () => {
    const vaultDir = await createVault()
    await mkdir(join(vaultDir, "Daily Notes"), { recursive: true })

    const result = await getDailyNote({ vaultPath: vaultDir, date: "2026-01-01" }, logger)

    expect(result).toEqual({ path: "Daily Notes/2026-01-01.md", content: null, exists: false })
  })

  it.each([
    { label: "without .md", template: "Templates/Daily" },
    { label: "with .md", template: "Templates/Daily.md" },
    { label: "with a leading slash", template: "/Templates/Daily" },
  ])("names the daily template for a missing note, saved $label", async ({ template }) => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, { folder: "Journal", template })

    const result = await getDailyNote({ vaultPath: vaultDir, date: "2026-01-01" }, logger)

    expect(result).toEqual({
      path: "Journal/2026-01-01.md",
      content: null,
      exists: false,
      template: "Templates/Daily.md",
    })
  })

  it("names the daily template when both the folder and the format come from the settings", async () => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, { folder: "Journal", template: "Templates/Daily" })

    const result = await getDailyNote(
      {
        vaultPath: vaultDir,
        date: "2026-01-01",
        settings: { source: "env", envSettings: { folder: "Diary", format: "DD-MM-YYYY" } },
      },
      logger,
    )

    expect(result).toEqual({
      path: "Diary/01-01-2026.md",
      content: null,
      exists: false,
      template: "Templates/Daily.md",
    })
  })

  it.each([
    { label: "empty", template: "" },
    { label: "a lone slash", template: "/" },
    { label: "not text", template: 7 },
  ])("names no template when the setting is $label", async ({ template }) => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, { folder: "Journal", template })

    const result = await getDailyNote({ vaultPath: vaultDir, date: "2026-01-01" }, logger)

    expect(result).toEqual({ path: "Journal/2026-01-01.md", content: null, exists: false })
  })

  it("still finds the path, and warns, when only the template needs a daily-notes.json it cannot read", async () => {
    const vaultDir = await createVault()
    await writeFile(join(vaultDir, ".obsidian", "daily-notes.json"), "{ broken", "utf8")
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())

    const result = await getDailyNote(
      {
        vaultPath: vaultDir,
        date: "2026-01-01",
        settings: { source: "env", envSettings: { folder: "Diary", format: "DD-MM-YYYY" } },
      },
      logger,
    )

    expect(result).toEqual({ path: "Diary/01-01-2026.md", content: null, exists: false })
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith("cannot read daily notes config, using defaults", {
      error: `[SyntaxError]: ${jsonParseFailureMessage("{ broken")}`,
    })
  })

  it("takes the path and the template from a resolved config, reading no config file", async () => {
    const vaultDir = await createVault()
    // Reading this file would log a warning
    await writeFile(join(vaultDir, ".obsidian", "daily-notes.json"), "{ broken", "utf8")
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())

    const result = await getDailyNote(
      {
        vaultPath: vaultDir,
        date: "2026-01-01",
        settings: {
          source: "resolved",
          config: {
            folder: "Diary",
            format: "DD-MM-YYYY",
            dedicatedFolder: "Diary",
            templatePath: "Templates/Daily.md",
          },
        },
      },
      logger,
    )

    expect(result).toEqual({
      path: "Diary/01-01-2026.md",
      content: null,
      exists: false,
      template: "Templates/Daily.md",
    })
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("leaves the template out for a note that exists", async () => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, { folder: "Journal", template: "Templates/Daily" })
    await mkdir(join(vaultDir, "Journal"))
    await writeFile(join(vaultDir, "Journal", "2026-01-01.md"), "written\n", "utf8")

    const result = await getDailyNote({ vaultPath: vaultDir, date: "2026-01-01" }, logger)

    expect(result).toEqual({ path: "Journal/2026-01-01.md", content: "written\n", exists: true })
  })

  it("follows a folder change in Obsidian between two calls", async () => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, { folder: "Journal" })

    const first = await getDailyNote({ vaultPath: vaultDir, date: "2026-05-13" }, logger)
    await writeDailyNotesConfig(vaultDir, { folder: "Diary" })
    const second = await getDailyNote({ vaultPath: vaultDir, date: "2026-05-13" }, logger)

    expect([first.path, second.path]).toEqual(["Journal/2026-05-13.md", "Diary/2026-05-13.md"])
  })

  it("rethrows non-ENOENT errors (e.g. path traversal)", async () => {
    const vaultDir = await createVault()
    await writeDailyNotesConfig(vaultDir, { folder: "../escape", format: "YYYY-MM-DD" })

    await expect(getDailyNote({ vaultPath: vaultDir, date: "2026-05-13" }, logger)).rejects.toThrow(
      new Error('path traversal blocked: "../escape/2026-05-13.md" escapes vault root'),
    )
  })
})
