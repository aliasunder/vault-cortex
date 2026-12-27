/** Daily notes: reads the settings Obsidian keeps for them, and finds a date's
 *  note path and content. */

import { readFile } from "node:fs/promises"
import { join, posix } from "node:path"
import { DateTime } from "luxon"
import type { Logger } from "../../logger.js"
import { NoteNotFoundError, vaultFs } from "./vault-filesystem.js"
import {
  dailyNoteFormatToNameFormat,
  formatObsidianDate,
  matchesDailyNoteName,
} from "../obsidian-markdown/moment-format.js"
import { normalizePathSetting } from "../obsidian-markdown/vault-paths.js"
import { describeError } from "../../utils/describe-error.js"
import { isMissingPathError, readFileOrNull } from "../../utils/fs.js"
import { isRecord } from "../../utils/is-record.js"

// ── Config reading ──────────────────────────────────────────────
//
// File readers:
//   readDailyNotesFile            — parses .obsidian/daily-notes.json; throws on an unreadable file
//   readNewNoteFolder             — Obsidian's new-note folder from .obsidian/app.json; warns + falls back
// Their callers:
//   readProtectedDailyNotesFolder — strict: rethrows an unreadable daily-notes.json (for the delete/move guard)
//   readDailyNotesFileOrFallback  — tolerant: warns + falls back (for reads, prompts and notes from a template)
//   readDailyNotesConfig          — public: env → file → fallbacks, through the tolerant reader

type DailyNotesConfig = {
  /** Where daily notes are read from: vault-relative, with no leading or
   *  trailing slash; "" is the vault root. */
  folder: string
  format: string
  /** The folder when it holds daily notes apart from other notes, for the
   *  delete guard, orphan exclusion, and links to daily notes not yet
   *  created inside it. Null when the setting is the vault root or blank (Obsidian's
   *  new-note folder), since treating those as daily-only would cover every
   *  other note there. */
  dedicatedFolder: string | null
  /** The vault-relative path of the daily template, or null when none is set. */
  templatePath: string | null
}

/** The folder setting in daily-notes.json:
 *  - `no-file`: no usable file. It does not exist, or the tolerant reader
 *    could not read or parse it.
 *  - `blank`: the file exists with a missing or empty folder, so Obsidian
 *    puts daily notes in its location for new notes.
 *  - `named`: the normalized folder; "" is the vault root. */
type DailyNotesFolderSetting =
  { kind: "no-file" } | { kind: "blank" } | { kind: "named"; folder: string }

type DailyNotesFileSettings = {
  folderSetting: DailyNotesFolderSetting
  format: string
  /** The vault-relative path of the daily template, or null when none is set. */
  templatePath: string | null
}

/** Per-field settings from the DAILY_NOTES_FOLDER / DAILY_NOTES_FORMAT env
 *  vars; each set field takes precedence over .obsidian/daily-notes.json.
 *  A folder of "" is the vault root. */
export type DailyNotesEnvSettings = {
  folder?: string | undefined
  format?: string | undefined
}

/** Where a daily note's folder, format and template come from:
 *  - `env`: the env settings, with unset fields and the template read from the
 *    vault's config.
 *  - `resolved`: a config readDailyNotesConfig already returned, used as is,
 *    so a caller that needs the config itself reads the files only once. */
type DailyNotesSettings =
  | { source: "env"; envSettings: DailyNotesEnvSettings }
  | { source: "resolved"; config: DailyNotesConfig }

// The server's own choice for a vault with no daily-notes.json. Obsidian then
// uses its location for new notes, which is not a sensible folder to assume.
export const DEFAULT_DAILY_NOTES_FOLDER = "Daily Notes"

// Obsidian's own default format.
const DEFAULT_DAILY_NOTES_FORMAT = "YYYY-MM-DD"

/** The settings when daily-notes.json is missing, and when the tolerant
 *  reader cannot read it. */
const FALLBACK_FILE_SETTINGS: DailyNotesFileSettings = {
  folderSetting: { kind: "no-file" },
  format: DEFAULT_DAILY_NOTES_FORMAT,
  templatePath: null,
}

/** The vault-relative path of a template that Obsidian or the Periodic Notes
 *  plugin has saved. Both save it with or without ".md", and read either. Null
 *  when no template is set. */
export const parseTemplateSetting = (templateSetting: unknown): string | null => {
  if (typeof templateSetting !== "string") return null

  const templatePath = normalizePathSetting(templateSetting)

  if (!templatePath) return null
  return templatePath.endsWith(".md") ? templatePath : `${templatePath}.md`
}

/** Reads and parses .obsidian/daily-notes.json. A missing file gives the
 *  `no-file` setting; any other failure propagates. */
const readDailyNotesFile = async (vaultPath: string): Promise<DailyNotesFileSettings> => {
  try {
    // Read on every call, so a folder or format change in Obsidian applies
    // to the next operation rather than after a restart. readFile, not
    // readFileOrNull: that helper returns null for a folder at this path,
    // which the delete guard must refuse as unreadable, not treat as missing.
    const configFileContent = await readFile(
      join(vaultPath, ".obsidian", "daily-notes.json"),
      "utf8",
    )
    const parsedConfig: unknown = JSON.parse(configFileContent)
    // Valid JSON can be `null` or a bare value, which has no keys to read.
    const settings = isRecord(parsedConfig) ? parsedConfig : {}
    // A whitespace-only folder stays `named`: reads use it as written, while
    // the delete guard and orphan exclusion treat it as no folder
    // (pickDailyFolderToAdd in vault-folder-config.ts).
    const folderSetting: DailyNotesFolderSetting =
      typeof settings.folder === "string" && settings.folder.length > 0
        ? { kind: "named", folder: normalizePathSetting(settings.folder) }
        : { kind: "blank" }
    return {
      folderSetting,
      format:
        typeof settings.format === "string" && settings.format.length > 0
          ? settings.format
          : DEFAULT_DAILY_NOTES_FORMAT,
      templatePath: parseTemplateSetting(settings.template),
    }
  } catch (error) {
    // No file, or no .obsidian/ folder at all: on a fresh remote deploy the
    // config can arrive after boot, so the fallbacks stand in until it does.
    if (isMissingPathError(error)) return FALLBACK_FILE_SETTINGS
    throw error
  }
}

/** Where Obsidian's "Default location for new notes" setting puts a daily
 *  note, read from `newFileLocation` and `newFileFolderPath` in
 *  .obsidian/app.json. "" is the vault root.
 *  - "In the folder specified below": that folder.
 *  - "Vault folder": the root.
 *  - "Same folder as current file": the root. Obsidian creates a daily note
 *    without reference to an open note, so it has no folder to follow.
 *  - A missing or unreadable app.json: the root, Obsidian's default.
 *  - Unlike Obsidian, a set folder that no longer exists is not swapped for
 *    the root; the daily note then reads as missing. */
const readNewNoteFolder = async (vaultPath: string, logger: Logger): Promise<string> => {
  try {
    const appConfigContent = await readFileOrNull(join(vaultPath, ".obsidian", "app.json"))

    if (appConfigContent === null) return ""

    const parsedConfig: unknown = JSON.parse(appConfigContent)
    const settings = isRecord(parsedConfig) ? parsedConfig : {}
    const { newFileLocation, newFileFolderPath } = settings

    if (newFileLocation === "folder" && typeof newFileFolderPath === "string") {
      return normalizePathSetting(newFileFolderPath)
    }
    return ""
  } catch (error) {
    // The vault root is a safe default: this folder only locates daily notes,
    // and the delete and move guard never protects a blank folder setting. A
    // wrong folder can make a daily note read as missing, so that a client
    // creates a second one in the vault root, or put the folder in the title of
    // a new one.
    logger.warn("cannot read new note location, using the vault root", {
      error: describeError(error),
    })
    return ""
  }
}

/** The folder daily notes are read from; a blank setting follows Obsidian to
 *  its new-note folder. */
const resolveDailyNotesFolder = async (
  { folderSetting, vaultPath }: { folderSetting: DailyNotesFolderSetting; vaultPath: string },
  logger: Logger,
): Promise<string> => {
  if (folderSetting.kind === "no-file") return DEFAULT_DAILY_NOTES_FOLDER
  if (folderSetting.kind === "blank") return readNewNoteFolder(vaultPath, logger)
  return folderSetting.folder
}

/** The folder that holds daily notes apart from other notes, or null. Unlike
 *  resolveDailyNotesFolder, a blank or vault-root setting gives null, because
 *  that folder also holds other new notes. */
const resolveDedicatedFolder = (folderSetting: DailyNotesFolderSetting): string | null => {
  if (folderSetting.kind === "no-file") return DEFAULT_DAILY_NOTES_FOLDER
  if (folderSetting.kind === "blank") return null

  // normalizePathSetting spells every vault-root setting ("/", "./") "".
  const isVaultRoot = folderSetting.folder === ""

  if (isVaultRoot) return null
  return folderSetting.folder
}

/** Reads the daily notes folder the delete and move guard protects, from
 *  .obsidian/daily-notes.json.
 *  - Returns "Daily Notes" when the file is missing, and null when its
 *    folder is the vault root or blank.
 *  - Throws when the file exists but cannot be read or parsed. */
export const readProtectedDailyNotesFolder = async (
  vaultPath: string,
  logger: Logger,
): Promise<string | null> => {
  try {
    const { folderSetting } = await readDailyNotesFile(vaultPath)
    return resolveDedicatedFolder(folderSetting)
  } catch (error) {
    // A fallback here would protect "Daily Notes" while the user's folder is
    // whatever the broken file says. The warn carries the raw cause; only the
    // thrown message reaches the client.
    logger.warn("cannot read daily notes config", { error: describeError(error) })
    throw new Error("cannot read daily notes config from .obsidian/daily-notes.json", {
      cause: error,
    })
  }
}

/** The file settings, or the fallbacks with a `warn` when the file exists but
 *  cannot be read or parsed. Reads, prompts and notes made from a template use
 *  these settings. For them, a wrong setting never changes an existing note. It
 *  can make a daily note read as missing or be listed as an orphan, make a link
 *  to a day not yet written count as broken, send a new daily note to the wrong
 *  folder or file name, or give it the title and date formats of an ordinary
 *  note. The delete and move guard throws
 *  instead (readProtectedDailyNotesFolder). */
const readDailyNotesFileOrFallback = async (
  vaultPath: string,
  logger: Logger,
): Promise<DailyNotesFileSettings> => {
  try {
    return await readDailyNotesFile(vaultPath)
  } catch (error) {
    logger.warn("cannot read daily notes config, using defaults", {
      error: describeError(error),
    })
    return FALLBACK_FILE_SETTINGS
  }
}

/** Resolves the vault's daily note folder and filename format with
 *  per-field precedence: env setting → .obsidian/daily-notes.json →
 *  the fallbacks ("Daily Notes", "YYYY-MM-DD"). The daily template comes from
 *  the file alone, because no env setting names one.
 *  - A blank folder in daily-notes.json means Obsidian's location for new
 *    notes, read from .obsidian/app.json.
 *  - A daily-notes.json that exists but cannot be read or parsed logs a
 *    `warn` and counts as absent. */
export const readDailyNotesConfig = async (
  params: {
    vaultPath: string
    envSettings?: DailyNotesEnvSettings | undefined
  },
  logger: Logger,
): Promise<DailyNotesConfig> => {
  const { vaultPath, envSettings } = params
  const envFolder = envSettings?.folder
  const {
    folderSetting,
    format: fileFormat,
    templatePath,
  } = await readDailyNotesFileOrFallback(vaultPath, logger)
  const format = envSettings?.format ?? fileFormat

  // DAILY_NOTES_FOLDER="/" arrives as "" (the vault root). That is still a set
  // folder, so test for undefined; its dedicatedFolder is null, as for a
  // vault-root setting in daily-notes.json.
  if (envFolder !== undefined) {
    return { folder: envFolder, format, dedicatedFolder: envFolder || null, templatePath }
  }

  const folder = await resolveDailyNotesFolder({ folderSetting, vaultPath }, logger)
  return { folder, format, dedicatedFolder: resolveDedicatedFolder(folderSetting), templatePath }
}

// ── Path resolution + read ──────────────────────────────────────

/** Matches strict YYYY-MM-DD date strings (no time component, no partial dates). */
export const STRICT_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** The refusal for a YYYY-MM-DD date the calendar lacks, such as February 30.
 *  Shared so the daily-note tool and the daily-review prompt refuse it in the
 *  same words. */
export const describeNonCalendarDate = (date: string): string => {
  return `"${date}" is not a calendar date. Pass a real date in YYYY-MM-DD format.`
}

/** The day a client's YYYY-MM-DD date names, or now without a date. */
export const parseNoteDate = (date: string | undefined): DateTime => {
  if (date && !STRICT_ISO_DATE_RE.test(date)) {
    throw new Error(`invalid date "${date}" — use YYYY-MM-DD format (e.g. "2026-05-13")`)
  }

  const dateTime = date ? DateTime.fromISO(date) : DateTime.now()

  // The shape check above passed, so Luxon rejects only a day the calendar
  // lacks, such as February 30. The message says so, because a caller told
  // only the format would send the same date again
  if (date && !dateTime.isValid) {
    throw new Error(describeNonCalendarDate(date))
  }
  return dateTime
}

/** The vault-relative path of a date's daily note, or of today's without a
 *  date. */
export const getDailyNotePath = (params: {
  config: DailyNotesConfig
  date?: string | undefined
}): string => {
  const { config, date } = params
  const dateTime = parseNoteDate(date)

  // Obsidian trims the formatted date before building the path, so a format
  // with a space at either end still names "2026-05-13.md".
  const filename = formatObsidianDate(dateTime, config.format).trim()

  return config.folder ? `${config.folder}/${filename}.md` : `${filename}.md`
}

/** The title Obsidian gives a daily note made from the daily template: the
 *  note's path below the daily notes folder, so a format with folders keeps
 *  them ("2026/05/2026-05-13").
 *  - Null when the template is not the daily one, or the note is outside the
 *    daily notes folder. The note's name is not checked, so with that folder at
 *    the vault root, every note made from the daily template counts.
 *  - Both paths end in ".md" and are canonical, as resolveVaultRelativePath
 *    returns them. */
export const findDailyNoteTitle = async (
  params: {
    vaultPath: string
    canonicalNotePath: string
    canonicalTemplatePath: string
    /** The DAILY_NOTES_FOLDER setting, when it is set. */
    dailyNotesFolder: string | undefined
  },
  logger: Logger,
): Promise<string | null> => {
  const { vaultPath, canonicalNotePath, canonicalTemplatePath, dailyNotesFolder } = params
  const { folder, templatePath } = await readDailyNotesConfig(
    { vaultPath, envSettings: { folder: dailyNotesFolder } },
    logger,
  )

  if (canonicalTemplatePath !== templatePath) return null

  const folderPrefix = folder ? `${folder}/` : ""

  if (!canonicalNotePath.startsWith(folderPrefix)) return null
  return canonicalNotePath.slice(folderPrefix.length, -".md".length)
}

/** Whether the path is a daily note's: inside the daily notes folder, with a name
 *  the date format writes. A format whose names cannot be read back as a date
 *  leaves the folder to decide. */
export const isDailyNotePath = async (
  params: {
    vaultPath: string
    canonicalNotePath: string
    envSettings: DailyNotesEnvSettings
  },
  logger: Logger,
): Promise<boolean> => {
  const { vaultPath, canonicalNotePath, envSettings } = params
  const { folder, format } = await readDailyNotesConfig({ vaultPath, envSettings }, logger)

  if (folder && !canonicalNotePath.startsWith(`${folder}/`)) return false

  const nameFormat = dailyNoteFormatToNameFormat(format)

  if (!nameFormat) return true
  return matchesDailyNoteName({
    name: posix.basename(canonicalNotePath, ".md"),
    format: nameFormat,
  })
}

/** The note's text, or null when no note exists at the path. */
export const readNoteOrNull = async (
  params: { vaultPath: string; path: string },
  logger: Logger,
): Promise<string | null> => {
  try {
    return await vaultFs.readNote(params, logger)
  } catch (error) {
    if (error instanceof NoteNotFoundError) return null
    throw error
  }
}

export type DailyNoteResult =
  | { path: string; content: string; exists: true }
  /** `template` is the vault's daily template, when one is set. */
  | { path: string; content: null; exists: false; template?: string }

/** Reads a daily note by date. When the note does not exist, the result names
 *  the template Obsidian would create it from. */
export const getDailyNote = async (
  params: {
    vaultPath: string
    date?: string | undefined
    settings?: DailyNotesSettings | undefined
  },
  logger: Logger,
): Promise<DailyNoteResult> => {
  const { vaultPath, date, settings } = params
  const config =
    settings?.source === "resolved"
      ? settings.config
      : await readDailyNotesConfig({ vaultPath, envSettings: settings?.envSettings }, logger)
  const path = getDailyNotePath({ config, date })

  const content = await readNoteOrNull({ vaultPath, path }, logger)

  if (content !== null) return { path, content, exists: true }

  logger.info("daily note not found", { path })
  return {
    path,
    content: null,
    exists: false,
    ...(config.templatePath && { template: config.templatePath }),
  }
}
