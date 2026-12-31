/** Periodic notes: finds the weekly, monthly, quarterly or yearly note of a date,
 *  and what a period's template puts into a new one.
 *  - The Periodic Notes plugin's settings say where the notes are. Two versions of
 *    that plugin are in use, the released one and a 1.0 beta. They keep their
 *    settings in different shapes and name a weekly note from different days.
 *  - The Calendar plugin's settings can say how the user's weeks are numbered. When
 *    neither they nor the note's format settle it, a date can be in either of two
 *    weeks, and getPeriodicNote gives both. */

import { join, posix } from "node:path"
import { DateTime } from "luxon"
import type { DateTimeUnit } from "luxon"
import type { Logger } from "../../logger.js"
import {
  canNameDecemberLikeJanuary,
  findLocaleWeekRule,
  formatObsidianDate,
  ISO_WEEK_RULE,
  parseFormatSetting,
  US_WEEK_RULE,
  usesOnlyIsoWeeks,
} from "../obsidian-markdown/moment-format.js"
import type { WeekRule } from "../obsidian-markdown/moment-format.js"
import type { PeriodTemplateValues } from "../obsidian-markdown/template-placeholders.js"
import { normalizePathSetting, parseTemplateSetting } from "../obsidian-markdown/vault-paths.js"
import { describeError, describeErrorForLog } from "../../utils/describe-error.js"
import { readFileOrNull } from "../../utils/fs.js"
import { isRecord } from "../../utils/is-record.js"
import { parseNoteDate, parseNoteDateOrNow } from "./daily-notes.js"
import { vaultFs } from "./vault-filesystem.js"

const NOTE_PERIODS = ["weekly", "monthly", "quarterly", "yearly"] as const

export type NotePeriod = (typeof NOTE_PERIODS)[number]

type PeriodDefinition = Readonly<{
  /** Luxon's name for the period's length. The 1.0 beta's settings file uses the
   *  same word as the period's key. */
  unit: DateTimeUnit
  /** The plugin's format for a period whose format setting is blank. */
  defaultFormat: string
}>

const PERIOD_DEFINITIONS: Readonly<Record<NotePeriod, PeriodDefinition>> = {
  weekly: { unit: "week", defaultFormat: "gggg-[W]ww" },
  monthly: { unit: "month", defaultFormat: "YYYY-MM" },
  quarterly: { unit: "quarter", defaultFormat: "YYYY-[Q]Q" },
  yearly: { unit: "year", defaultFormat: "YYYY" },
}

// ── Settings ────────────────────────────────────────────────────

type PeriodSettings = Readonly<{
  period: NotePeriod
  /** Vault-relative, with no leading or trailing slash; "" is the vault root. */
  folder: string
  format: string
  /** The vault-relative path of the period's template, or null when none is set. */
  templatePath: string | null
  /** The 1.0 beta names a note from the day the user opened it, the released
   *  plugin from the period's first day. */
  namedFromDayOpened: boolean
}>

const PERIODIC_NOTES_SETTINGS_FILE = ".obsidian/plugins/periodic-notes/data.json"

/** The plugin's settings, or null when it has none in this vault. Throws when
 *  the file exists but cannot be read or parsed: a guessed folder would send the
 *  next write to the wrong place. */
const readPeriodicNotesSettingsFile = async (
  vaultPath: string,
): Promise<Record<string, unknown> | null> => {
  try {
    // Read on every call, so a change in the plugin applies to the next one
    const fileContent = await readFileOrNull(join(vaultPath, PERIODIC_NOTES_SETTINGS_FILE))

    if (fileContent === null) return null

    const parsedFile: unknown = JSON.parse(fileContent)
    // Valid JSON can be `null` or a bare value, which turns no period on
    return isRecord(parsedFile) ? parsedFile : {}
  } catch (error) {
    throw new Error(`cannot read periodic notes settings from ${PERIODIC_NOTES_SETTINGS_FILE}`, {
      cause: error,
    })
  }
}

/** The settings of a period that is turned on, or null for one that is off. The
 *  file has one of two shapes:
 *  - The released plugin keeps a record for each period at the top of the file.
 *  - Its 1.0 beta keeps the records in calendar sets, of which the active one
 *    counts, and calls the template `templatePath`. Without an active set, every
 *    period is off. A file with an empty list of sets is the released plugin's. */
const findPeriodSettings = (params: {
  pluginSettings: Readonly<Record<string, unknown>>
  period: NotePeriod
}): PeriodSettings | null => {
  const { pluginSettings, period } = params
  const { unit, defaultFormat } = PERIOD_DEFINITIONS[period]
  const { calendarSets: calendarSetList, activeCalendarSet } = pluginSettings
  const calendarSets = Array.isArray(calendarSetList) ? calendarSetList.filter(isRecord) : []
  // The beta keeps the released version's keys beside its calendar sets, but no
  // longer reads them
  const isBetaFile = calendarSets.length > 0
  const activeSet = calendarSets.find((calendarSet) => calendarSet.id === activeCalendarSet)
  const periodRecord = isBetaFile ? activeSet?.[unit] : pluginSettings[period]

  if (!isRecord(periodRecord) || periodRecord.enabled !== true) return null

  const { folder, format } = periodRecord
  const template = isBetaFile ? periodRecord.templatePath : periodRecord.template
  // The plugin trims the folder and the template path, but not the format
  return {
    period,
    folder: typeof folder === "string" ? normalizePathSetting(folder.trim()) : "",
    format: parseFormatSetting({ formatSetting: format, defaultFormat }),
    templatePath: typeof template === "string" ? parseTemplateSetting(template.trim()) : null,
    namedFromDayOpened: isBetaFile,
  }
}

/** The settings of a period that is turned on. Throws when it is off, or when
 *  the vault has no settings of the plugin. */
const readPeriodSettings = async (params: {
  vaultPath: string
  period: NotePeriod
}): Promise<PeriodSettings> => {
  const { vaultPath, period } = params
  const pluginSettings = await readPeriodicNotesSettingsFile(vaultPath)

  if (!pluginSettings) {
    throw new Error(`periodic notes settings not found: ${PERIODIC_NOTES_SETTINGS_FILE}`)
  }

  const settings = findPeriodSettings({ pluginSettings, period })

  if (!settings) throw new Error(`${period} notes are not turned on in the Periodic Notes plugin`)
  return settings
}

// ── Week rule ───────────────────────────────────────────────────

/** The Calendar plugin's names for the day a week starts on, in Moment's order. */
const WEEKDAYS_FROM_SUNDAY = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
]

/** What the Calendar plugin's settings say about weeks. That plugin changes the
 *  week rule of the whole app, so it decides how Periodic Notes names a week. */
type CalendarWeekSettings = Readonly<{
  /** The rule of the locale the user chose there, or null when none is chosen. */
  localeRule: WeekRule | null
  /** The first day of the week the user chose there (0 is Sunday), or null. */
  firstWeekday: number | null
}>

const NO_CALENDAR_SETTINGS: CalendarWeekSettings = { localeRule: null, firstWeekday: null }

/** Reads the Calendar plugin's settings. A missing file gives no locale and no
 *  first weekday. So does one that cannot be read or parsed, with a `warn`, and
 *  findPossibleWeekRules then gives both rules unless the format settles it. */
const readCalendarWeekSettings = async (
  params: { vaultPath: string },
  logger: Logger,
): Promise<CalendarWeekSettings> => {
  try {
    const fileContent = await readFileOrNull(
      join(params.vaultPath, ".obsidian", "plugins", "calendar", "data.json"),
    )

    if (fileContent === null) return NO_CALENDAR_SETTINGS

    const parsedFile: unknown = JSON.parse(fileContent)
    const { localeOverride, weekStart } = isRecord(parsedFile) ? parsedFile : {}
    // "system-default" and "locale" are the plugin's words for "not chosen".
    // Neither names a locale or a weekday, so both lookups find nothing.
    const localeRule =
      typeof localeOverride === "string" ? findLocaleWeekRule(localeOverride) : null
    const weekdayIndex = WEEKDAYS_FROM_SUNDAY.findIndex((weekday) => weekday === weekStart)
    return { localeRule, firstWeekday: weekdayIndex === -1 ? null : weekdayIndex }
  } catch (error) {
    logger.warn("cannot read calendar settings, week rule unknown", {
      error: describeError(error),
    })
    return NO_CALENDAR_SETTINGS
  }
}

/** The one or two week rules the user's Obsidian may follow for the format.
 *  Asked for every period, because a month's format can hold a week token too. When
 *  it holds none, both rules give the same month and the same note.
 *  1. ISO weeks alone, when the format has only ISO week tokens. The plugin works
 *     with such a format only where weeks start on Monday. Where they start on
 *     Sunday, it names the note after the ISO week that ends on that Sunday, and
 *     cannot open it a second time.
 *  2. The rule of the locale chosen in the Calendar plugin, when there is one.
 *  3. Otherwise US weeks and then ISO weeks. Obsidian takes the rule from the
 *     language and region of the user's system, which no file in the vault names.
 *     getPeriodicNote answers with the first rule's note and gives the second's as
 *     `alternative`.
 *
 *  In 2 and 3, a first weekday set in the Calendar plugin replaces the rule's own. */
const findPossibleWeekRules = (params: {
  format: string
  calendarSettings: CalendarWeekSettings
}): readonly [WeekRule, ...WeekRule[]] => {
  const { format, calendarSettings } = params
  const { localeRule, firstWeekday } = calendarSettings

  if (usesOnlyIsoWeeks(format)) return [ISO_WEEK_RULE]

  // The Calendar plugin replaces the first weekday and leaves `firstWeekOffset` as
  // it is
  const applyFirstWeekday = (rule: WeekRule): WeekRule => {
    return firstWeekday === null ? rule : { ...rule, firstWeekday }
  }

  if (localeRule) return [applyFirstWeekday(localeRule)]

  // With a first weekday set, both weeks start on the same day and can still have
  // different numbers
  return [applyFirstWeekday(US_WEEK_RULE), applyFirstWeekday(ISO_WEEK_RULE)]
}

// ── A period and its note ───────────────────────────────────────

/** One week, month, quarter or year under a week rule, such as the US week from
 *  March 7 to 13, 2027. */
type DatedPeriod = Readonly<{
  start: DateTime
  /** The last day of the period. */
  end: DateTime
  weekRule: WeekRule
}>

const findPeriodStart = (params: {
  date: DateTime
  period: NotePeriod
  weekRule: WeekRule
}): DateTime => {
  const { date, period, weekRule } = params

  if (period !== "weekly") return date.startOf(PERIOD_DEFINITIONS[period].unit)

  // Luxon's own weeks always start on Monday, so the first day is counted back by
  // hand. Luxon numbers Sunday 7, and the week rule numbers it 0.
  const weekday = date.weekday % 7
  const daysIntoWeek = (weekday - weekRule.firstWeekday + 7) % 7
  return date.startOf("day").minus({ days: daysIntoWeek })
}

/** The start of every path in the folder; "" for the vault root. */
const toFolderPrefix = (folder: string): string => (folder ? `${folder}/` : "")

/** The path the settings give a note named from the day. The name is not
 *  trimmed, because the plugin does not trim it. */
const buildNotePath = (params: {
  settings: PeriodSettings
  day: DateTime
  weekRule: WeekRule
}): string => {
  const { settings, day, weekRule } = params
  const name = formatObsidianDate({ dateTime: day, momentFormat: settings.format, weekRule })
  return normalizePathSetting(`${toFolderPrefix(settings.folder)}${name}.md`)
}

/** The period that holds the date, which can be any day in it. */
const findDatedPeriod = (params: {
  period: NotePeriod
  date: DateTime
  weekRule: WeekRule
}): DatedPeriod => {
  const { period, date, weekRule } = params
  const start = findPeriodStart({ date, period, weekRule })
  return {
    start,
    end: start.plus({ [PERIOD_DEFINITIONS[period].unit]: 1 }).minus({ days: 1 }),
    weekRule,
  }
}

/** The days whose date can name the week's note, for the 1.0 beta:
 *  - In most formats, such as `YYYY-MM-DD-[w]ww`, all seven.
 *  - A format such as `YYYY-[W]ww` gives the last days of a year the name of a
 *    week in its January. In US weeks, the last days of December 2026 are in week
 *    1 of 2027, and their `2026-W01` is a week in January 2026. So only the days
 *    in the year the week belongs to count, and there may be none. */
const listDaysThatNameWeek = (params: {
  momentFormat: string
  datedPeriod: DatedPeriod
}): DateTime[] => {
  const { momentFormat, datedPeriod } = params
  const { start, weekRule } = datedPeriod
  const daysOfWeek = [0, 1, 2, 3, 4, 5, 6].map((dayIndex) => start.plus({ days: dayIndex }))

  if (!canNameDecemberLikeJanuary(momentFormat)) return daysOfWeek

  // `gggg` is the year the week belongs to, which can differ from the day's year
  const weekYear = formatObsidianDate({ dateTime: start, momentFormat: "gggg", weekRule })
  return daysOfWeek.filter((day) => day.year === Number(weekYear))
}

/** The paths the period's note may have. The first is the one the server gives a
 *  new note. There are others only in the 1.0 beta, which names a weekly note from
 *  the day the user opened it. */
const listPossibleNotePaths = (params: {
  settings: PeriodSettings
  datedPeriod: DatedPeriod
}): readonly [string, ...string[]] => {
  const { settings, datedPeriod } = params
  const { start, weekRule } = datedPeriod
  const pathFromFirstDay = buildNotePath({ settings, day: start, weekRule })

  // Only a week's other days are tried. In a longer period they could name a
  // different note: with the format `YYYY-MM-DD`, a daily note would pass for the
  // month's.
  if (!settings.namedFromDayOpened || settings.period !== "weekly") return [pathFromFirstDay]

  const namingDays = listDaysThatNameWeek({ momentFormat: settings.format, datedPeriod })
  const paths = namingDays.map((day) => buildNotePath({ settings, day, weekRule }))

  // No day may be left. When the Calendar plugin starts ISO weeks on Saturday, the
  // first week is the one that holds January 9, so January 2 to 8, 2027 is the last
  // week of 2026. The first day names the note then.
  const [firstPath = pathFromFirstDay, ...otherPaths] = new Set(paths)
  return [firstPath, ...otherPaths]
}

// ── Reading a period's note ─────────────────────────────────────

/** The days as the client sees them, in YYYY-MM-DD form. */
type PeriodDates = { period_start: string; period_end: string }

type PeriodNoteLocation = PeriodDates & { path: string }

export type PeriodicNoteResult = PeriodNoteLocation &
  ({ content: string; exists: true } | { content: null; exists: false }) & {
    /** The note of the date under the other possible week rule, when the vault does
     *  not say which rule the user's Obsidian follows and the path or the days
     *  differ. */
    alternative?: PeriodNoteLocation
    /** The period's template, when one is set. A note that exists has it too,
     *  because the alternative may still have to be made. */
    template?: string
  }

const toPeriodDates = ({ start, end }: DatedPeriod): PeriodDates => {
  return { period_start: start.toFormat("yyyy-MM-dd"), period_end: end.toFormat("yyyy-MM-dd") }
}

/** Reads the first note that exists among the paths, or returns null. */
const readFirstExistingNote = async (
  { vaultPath, paths }: { vaultPath: string; paths: readonly string[] },
  logger: Logger,
): Promise<{ path: string; content: string } | null> => {
  for (const path of paths) {
    const content = await vaultFs.readNoteOrNull({ vaultPath, path }, logger)

    if (content !== null) return { path, content }
  }
  return null
}

/** The date's period under the other week rule, or null when there is no other rule
 *  or it gives the same path and the same days. */
const findAlternativePeriod = (params: {
  settings: PeriodSettings
  date: DateTime
  datedPeriod: DatedPeriod
  otherWeekRule: WeekRule | undefined
}): DatedPeriod | null => {
  const { settings, date, datedPeriod, otherWeekRule } = params

  if (!otherWeekRule) return null

  const otherPeriod = findDatedPeriod({ period: settings.period, date, weekRule: otherWeekRule })
  const hasSameDays = otherPeriod.start.equals(datedPeriod.start)
  const [path] = listPossibleNotePaths({ settings, datedPeriod })
  const [otherPath] = listPossibleNotePaths({ settings, datedPeriod: otherPeriod })
  return hasSameDays && path === otherPath ? null : otherPeriod
}

/** The path of the note under the other week rule: the note that exists, or else
 *  the first path it may have. With only one possible path nothing is read, because
 *  the answer gives the alternative's path and not its text. */
const findAlternativeNotePath = async (
  params: {
    vaultPath: string
    settings: PeriodSettings
    alternativePeriod: DatedPeriod
  },
  logger: Logger,
): Promise<string> => {
  const { vaultPath, settings, alternativePeriod } = params
  const paths = listPossibleNotePaths({ settings, datedPeriod: alternativePeriod })
  const [firstPath] = paths

  if (paths.length === 1) return firstPath

  const note = await readFirstExistingNote({ vaultPath, paths }, logger)
  return note?.path ?? firstPath
}

/** Reads the weekly, monthly, quarterly or yearly note of a date, or of today
 *  without a date. Throws when the Periodic Notes plugin's settings do not say
 *  where that period's notes are. */
export const getPeriodicNote = async (
  params: { vaultPath: string; period: NotePeriod; date?: string | undefined },
  logger: Logger,
): Promise<PeriodicNoteResult> => {
  const { vaultPath, period } = params
  const date = parseNoteDateOrNow(params.date)
  const settings = await readPeriodSettings({ vaultPath, period })
  const calendarSettings = await readCalendarWeekSettings({ vaultPath }, logger)
  const [weekRule, otherWeekRule] = findPossibleWeekRules({
    format: settings.format,
    calendarSettings,
  })
  const datedPeriod = findDatedPeriod({ period, date, weekRule })
  const alternativePeriod = findAlternativePeriod({ settings, date, datedPeriod, otherWeekRule })

  const paths = listPossibleNotePaths({ settings, datedPeriod })
  const note = await readFirstExistingNote({ vaultPath, paths }, logger)
  const alternative = alternativePeriod && {
    path: await findAlternativeNotePath({ vaultPath, settings, alternativePeriod }, logger),
    ...toPeriodDates(alternativePeriod),
  }

  const periodDetails = {
    ...toPeriodDates(datedPeriod),
    ...(settings.templatePath && { template: settings.templatePath }),
    ...(alternative && { alternative }),
  }

  if (note) return { ...note, exists: true, ...periodDetails }

  const [path] = paths
  logger.info("periodic note not found", { period, path })
  return { path, content: null, exists: false, ...periodDetails }
}

// ── Notes made from a period's template ─────────────────────────

/** The settings of each period that is turned on and starts its notes from the
 *  template. The plugin lets periods share a template. A canonical path, here and
 *  below, is one that resolveVaultRelativePath returned. */
const listPeriodSettingsUsingTemplate = (params: {
  pluginSettings: Readonly<Record<string, unknown>>
  canonicalTemplatePath: string
}): PeriodSettings[] => {
  const { pluginSettings, canonicalTemplatePath } = params

  return NOTE_PERIODS.flatMap((period) => {
    const settings = findPeriodSettings({ pluginSettings, period })
    return settings?.templatePath === canonicalTemplatePath ? [settings] : []
  })
}

type PeriodWithSettings = Readonly<{ settings: PeriodSettings; datedPeriod: DatedPeriod }>

/** The periods that hold the day, one for each period's settings and each week rule
 *  possible for them. The order matters, because findPeriodStartingOnDay takes the
 *  first one when the note's path matches none: weeks before longer periods, and US
 *  weeks before ISO weeks. */
const listPeriodsHoldingDay = (params: {
  settingsUsingTemplate: readonly PeriodSettings[]
  calendarSettings: CalendarWeekSettings
  day: DateTime
}): PeriodWithSettings[] => {
  const { settingsUsingTemplate, calendarSettings, day } = params

  const listPeriodsForSettings = (settings: PeriodSettings): PeriodWithSettings[] => {
    const { period, format } = settings
    const weekRules = findPossibleWeekRules({ format, calendarSettings })
    return weekRules.map((weekRule) => {
      return { settings, datedPeriod: findDatedPeriod({ period, date: day, weekRule }) }
    })
  }

  return settingsUsingTemplate.flatMap(listPeriodsForSettings)
}

/** The periods' first days, such as "2027-03-07 (weekly) or 2027-03-08 (weekly)". */
const describeFirstDays = (periods: readonly PeriodWithSettings[]): string => {
  const firstDays = periods.map(({ settings, datedPeriod }) => {
    return `${toPeriodDates(datedPeriod).period_start} (${settings.period})`
  })
  return [...new Set(firstDays)].join(" or ")
}

/** The period that starts on the day, or undefined when none does. */
const findPeriodStartingOnDay = (params: {
  periodsHoldingDay: readonly PeriodWithSettings[]
  day: DateTime
  canonicalNotePath: string
}): PeriodWithSettings | undefined => {
  const { periodsHoldingDay, day, canonicalNotePath } = params
  const periodsStartingOnDay = periodsHoldingDay.filter(({ datedPeriod }) => {
    return datedPeriod.start.hasSame(day, "day")
  })
  // Several periods can start on the day: periods that share the template, or the
  // same week numbered by two rules. The note's path tells them apart. A note with a
  // name of the user's own matches none and gets the first.
  const periodWithPath = periodsStartingOnDay.find((period) => {
    return listPossibleNotePaths(period).includes(canonicalNotePath)
  })
  return periodWithPath ?? periodsStartingOnDay[0]
}

/** The title the plugin gives a period's note: the note's path below the period's
 *  folder, so a format with folders keeps them. A note the client puts outside that
 *  folder gets its file name. */
const buildPeriodNoteTitle = (params: { canonicalNotePath: string; folder: string }): string => {
  const { canonicalNotePath, folder } = params
  const folderPrefix = toFolderPrefix(folder)
  const titlePath = canonicalNotePath.startsWith(folderPrefix)
    ? canonicalNotePath.slice(folderPrefix.length)
    : posix.basename(canonicalNotePath)
  return titlePath.slice(0, -".md".length)
}

/** What the placeholders stand for in a note made from a period's template. The
 *  client names the period by its first day and the note's path, which also settle
 *  the week rule where the vault does not. Throws when:
 *  - the plugin's settings are missing or cannot be read, unlike
 *    findPeriodUsingTemplate
 *  - the template starts no period's notes
 *  - the date is not the first day of a period that uses the template */
export const findPeriodTemplateValues = async (
  params: {
    vaultPath: string
    canonicalNotePath: string
    canonicalTemplatePath: string
    /** The period's first day, in YYYY-MM-DD form. */
    periodStart: string
  },
  logger: Logger,
): Promise<PeriodTemplateValues> => {
  const { vaultPath, canonicalNotePath, canonicalTemplatePath, periodStart } = params
  const startDay = parseNoteDate(periodStart)
  const pluginSettings = await readPeriodicNotesSettingsFile(vaultPath)

  if (!pluginSettings) {
    throw new Error(`periodic notes settings not found: ${PERIODIC_NOTES_SETTINGS_FILE}`)
  }

  const settingsUsingTemplate = listPeriodSettingsUsingTemplate({
    pluginSettings,
    canonicalTemplatePath,
  })

  if (settingsUsingTemplate.length === 0) {
    throw new Error(
      `"${canonicalTemplatePath}" is not the template of a period that is turned on in the Periodic Notes plugin`,
    )
  }

  const calendarSettings = await readCalendarWeekSettings({ vaultPath }, logger)
  const periodsHoldingDay = listPeriodsHoldingDay({
    settingsUsingTemplate,
    calendarSettings,
    day: startDay,
  })
  const chosenPeriod = findPeriodStartingOnDay({
    periodsHoldingDay,
    day: startDay,
    canonicalNotePath,
  })

  if (!chosenPeriod) {
    throw new Error(
      `${periodStart} is not the first day of a period that uses "${canonicalTemplatePath}"; the first day is ${describeFirstDays(periodsHoldingDay)}`,
    )
  }

  const { settings, datedPeriod } = chosenPeriod
  const now = DateTime.now()
  return {
    title: buildPeriodNoteTitle({ canonicalNotePath, folder: settings.folder }),
    firstDayAtCurrentTime: startDay.set({ hour: now.hour, minute: now.minute, second: now.second }),
    dateFormat: settings.format,
    weekRule: datedPeriod.weekRule,
    isWeek: settings.period === "weekly",
  }
}

/** The first period whose template this is, or null. Unlike in
 *  findPeriodTemplateValues, settings that cannot be read count as none, with a
 *  `warn`: every note from a template asks this, and an error would also refuse the
 *  templates no period uses. */
export const findPeriodUsingTemplate = async (
  params: { vaultPath: string; canonicalTemplatePath: string },
  logger: Logger,
): Promise<NotePeriod | null> => {
  const { vaultPath, canonicalTemplatePath } = params

  try {
    const pluginSettings = await readPeriodicNotesSettingsFile(vaultPath)

    if (!pluginSettings) return null

    const [firstSettings] = listPeriodSettingsUsingTemplate({
      pluginSettings,
      canonicalTemplatePath,
    })
    return firstSettings?.period ?? null
  } catch (error) {
    logger.warn("cannot tell whether the template belongs to a period", describeErrorForLog(error))
    return null
  }
}
