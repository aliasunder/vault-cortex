import { chmod } from "node:fs/promises"
import { join } from "node:path"
import { DateTime } from "luxon"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { jsonParseFailureMessage } from "../../../__tests__/helpers/json-parse-failure-message.js"
import { runsAsRoot } from "../../../__tests__/runs-as-root.js"
import { logger } from "../../../logger.js"
import { getPeriodicNote } from "../periodic-notes.js"
import type { PeriodicNoteResult } from "../periodic-notes.js"
import { createVaultWithFiles } from "./helpers/create-vault-with-files.js"

const PERIODIC_NOTES_FILE = ".obsidian/plugins/periodic-notes/data.json"
const CALENDAR_FILE = ".obsidian/plugins/calendar/data.json"

/** The settings file of a vault that keeps weekly notes in P. */
const weeklySettings = ({ format }: { format: string }): string => {
  return JSON.stringify({ weekly: { enabled: true, format, folder: "P", template: "" } })
}

/** The Calendar plugin's file as it is saved, with the given week settings. */
const calendarSettings = (settings: { weekStart?: string; localeOverride?: string }): string => {
  return JSON.stringify({ weekStart: "locale", localeOverride: "system-default", ...settings })
}

const readWeeklyNote = async (
  files: Record<string, string>,
  date: string,
): Promise<PeriodicNoteResult> => {
  const vaultPath = await createVaultWithFiles(files)
  return getPeriodicNote({ vaultPath, period: "weekly", date }, logger)
}

describe("getPeriodicNote", () => {
  const DEFAULT_SETTINGS = JSON.stringify({
    weekly: { enabled: true, format: "", folder: "", template: "" },
    monthly: { enabled: true, format: "", folder: "/Journal/Months/", template: "Meta/Month" },
    quarterly: { enabled: true, format: "", folder: "Journal", template: "Meta/Quarter.md" },
    yearly: { enabled: true, format: "", folder: "Journal", template: "" },
  })

  it.each([
    {
      period: "weekly" as const,
      expected: {
        path: "2026-W21.md",
        content: null,
        exists: false,
        period_start: "2026-05-17",
        period_end: "2026-05-23",
        // One name under both week rules, but not the same days
        alternative: {
          path: "2026-W21.md",
          period_start: "2026-05-18",
          period_end: "2026-05-24",
        },
      },
    },
    {
      period: "monthly" as const,
      expected: {
        path: "Journal/Months/2026-05.md",
        content: null,
        exists: false,
        template: "Meta/Month.md",
        period_start: "2026-05-01",
        period_end: "2026-05-31",
      },
    },
    {
      period: "quarterly" as const,
      expected: {
        path: "Journal/2026-Q2.md",
        content: null,
        exists: false,
        template: "Meta/Quarter.md",
        period_start: "2026-04-01",
        period_end: "2026-06-30",
      },
    },
    {
      period: "yearly" as const,
      expected: {
        path: "Journal/2026.md",
        content: null,
        exists: false,
        period_start: "2026-01-01",
        period_end: "2026-12-31",
      },
    },
  ])(
    "gives the $period note's path in the plugin's default format, with the period's days and template",
    async ({ period, expected }) => {
      const vaultPath = await createVaultWithFiles({ [PERIODIC_NOTES_FILE]: DEFAULT_SETTINGS })

      expect(await getPeriodicNote({ vaultPath, period, date: "2026-05-20" }, logger)).toEqual(
        expected,
      )
    },
  )

  it("reads the note when it exists, and still names the template", async () => {
    const vaultPath = await createVaultWithFiles({
      [PERIODIC_NOTES_FILE]: DEFAULT_SETTINGS,
      "Journal/Months/2026-05.md": "# May\n",
      "Journal/Months/2026-04.md": "# April\n",
    })

    const result = await getPeriodicNote(
      { vaultPath, period: "monthly", date: "2026-05-31" },
      logger,
    )

    expect(result).toEqual({
      path: "Journal/Months/2026-05.md",
      content: "# May\n",
      exists: true,
      template: "Meta/Month.md",
      period_start: "2026-05-01",
      period_end: "2026-05-31",
    })
  })

  it("takes today without a date", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: DateTime.local(2026, 6, 30, 23, 30).toJSDate() })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const vaultPath = await createVaultWithFiles({ [PERIODIC_NOTES_FILE]: DEFAULT_SETTINGS })

    const result = await getPeriodicNote({ vaultPath, period: "quarterly" }, logger)

    expect(result).toEqual({
      path: "Journal/2026-Q2.md",
      content: null,
      exists: false,
      template: "Meta/Quarter.md",
      period_start: "2026-04-01",
      period_end: "2026-06-30",
    })
  })

  // Every name was recorded from Obsidian 1.16.2 with Periodic Notes 0.0.17, for
  // a weekly note opened on the day.
  describe("names a week as the plugin does", () => {
    const DAYS = ["2026-12-26", "2026-12-27", "2026-12-28", "2027-01-01", "2027-01-03"]
    const FORMATS = ["", "YYYY-[W]ww", "YYYY-MM-DD-[w]ww"]

    const US_NAMES = {
      "": ["2026-W52", "2027-W01", "2027-W01", "2027-W01", "2027-W02"],
      "YYYY-[W]ww": ["2026-W52", "2026-W01", "2026-W01", "2026-W01", "2027-W02"],
      "YYYY-MM-DD-[w]ww": [
        "2026-12-20-w52",
        "2026-12-27-w01",
        "2026-12-27-w01",
        "2026-12-27-w01",
        "2027-01-03-w02",
      ],
    }
    const BRITISH_NAMES = {
      "": ["2026-W52", "2026-W52", "2026-W53", "2026-W53", "2026-W53"],
      "YYYY-[W]ww": ["2026-W52", "2026-W52", "2026-W53", "2026-W53", "2026-W53"],
      "YYYY-MM-DD-[w]ww": [
        "2026-12-21-w52",
        "2026-12-21-w52",
        "2026-12-28-w53",
        "2026-12-28-w53",
        "2026-12-28-w53",
      ],
    }
    const US_NAMES_FROM_MONDAY = {
      "": ["2026-W52", "2026-W52", "2027-W01", "2027-W01", "2027-W01"],
      "YYYY-[W]ww": ["2026-W52", "2026-W52", "2026-W01", "2026-W01", "2026-W01"],
      "YYYY-MM-DD-[w]ww": [
        "2026-12-21-w52",
        "2026-12-21-w52",
        "2026-12-28-w01",
        "2026-12-28-w01",
        "2026-12-28-w01",
      ],
    }
    const US_NAMES_FROM_SATURDAY = {
      "": ["2026-W52", "2026-W52", "2026-W52", "2026-W52", "2027-W01"],
      "YYYY-[W]ww": ["2026-W52", "2026-W52", "2026-W52", "2026-W52", "2027-W01"],
      "YYYY-MM-DD-[w]ww": [
        "2026-12-26-w52",
        "2026-12-26-w52",
        "2026-12-26-w52",
        "2026-12-26-w52",
        "2027-01-02-w01",
      ],
    }
    const BRITISH_NAMES_FROM_SUNDAY = {
      "": ["2026-W52", "2026-W53", "2026-W53", "2026-W53", "2027-W01"],
      "YYYY-[W]ww": ["2026-W52", "2026-W53", "2026-W53", "2026-W53", "2027-W01"],
      "YYYY-MM-DD-[w]ww": [
        "2026-12-20-w52",
        "2026-12-27-w53",
        "2026-12-27-w53",
        "2026-12-27-w53",
        "2027-01-03-w01",
      ],
    }

    /** The note names for each format and day: the first answer's, and those of
     *  the alternative, which repeats the first answer's name when it is absent. */
    const collectNames = async (
      calendar?: string,
    ): Promise<{ first: Record<string, string[]>; other: Record<string, string[]> }> => {
      const first: Record<string, string[]> = {}
      const other: Record<string, string[]> = {}
      for (const format of FORMATS) {
        const results = await Promise.all(
          DAYS.map((day) => {
            return readWeeklyNote(
              {
                [PERIODIC_NOTES_FILE]: weeklySettings({ format }),
                ...(calendar && { [CALENDAR_FILE]: calendar }),
              },
              day,
            )
          }),
        )
        const nameFromPath = (path: string): string => path.slice("P/".length, -".md".length)
        first[format] = results.map((result) => nameFromPath(result.path))
        other[format] = results.map((result) =>
          nameFromPath(result.alternative?.path ?? result.path),
        )
      }
      return { first, other }
    }

    it("on a US system first and a British one second, when the vault settles nothing", async () => {
      expect(await collectNames()).toEqual({ first: US_NAMES, other: BRITISH_NAMES })
      expect(await collectNames(calendarSettings({}))).toEqual({
        first: US_NAMES,
        other: BRITISH_NAMES,
      })
    })

    it("with the first weekday set in Calendar", async () => {
      expect(await collectNames(calendarSettings({ weekStart: "monday" }))).toEqual({
        first: US_NAMES_FROM_MONDAY,
        other: BRITISH_NAMES,
      })
      expect(await collectNames(calendarSettings({ weekStart: "sunday" }))).toEqual({
        first: US_NAMES,
        other: BRITISH_NAMES_FROM_SUNDAY,
      })
      const fromSaturday = await collectNames(calendarSettings({ weekStart: "saturday" }))
      expect(fromSaturday.first).toEqual(US_NAMES_FROM_SATURDAY)
    })

    it("with the locale set in Calendar, which leaves one answer", async () => {
      expect(await collectNames(calendarSettings({ localeOverride: "en-gb" }))).toEqual({
        first: BRITISH_NAMES,
        other: BRITISH_NAMES,
      })
      expect(
        await collectNames(calendarSettings({ localeOverride: "en-gb", weekStart: "sunday" })),
      ).toEqual({ first: BRITISH_NAMES_FROM_SUNDAY, other: BRITISH_NAMES_FROM_SUNDAY })
      expect(await collectNames(calendarSettings({ localeOverride: "en" }))).toEqual({
        first: US_NAMES,
        other: US_NAMES,
      })
    })
  })

  it("gives the other possible note with its days, whether or not the first one exists", async () => {
    const files = { [PERIODIC_NOTES_FILE]: weeklySettings({ format: "" }) }
    const days = { period_start: "2027-03-07", period_end: "2027-03-13" }
    const alternative = {
      path: "P/2027-W10.md",
      period_start: "2027-03-08",
      period_end: "2027-03-14",
    }

    expect(await readWeeklyNote(files, "2027-03-10")).toEqual({
      path: "P/2027-W11.md",
      content: null,
      exists: false,
      ...days,
      alternative,
    })
    expect(
      await readWeeklyNote(
        { ...files, "P/2027-W11.md": "Eleven", "P/2027-W10.md": "Ten" },
        "2027-03-10",
      ),
    ).toEqual({ path: "P/2027-W11.md", content: "Eleven", exists: true, ...days, alternative })
  })

  it("gives no other note when Calendar's locale settles how weeks are counted", async () => {
    const result = await readWeeklyNote(
      {
        [PERIODIC_NOTES_FILE]: weeklySettings({ format: "" }),
        [CALENDAR_FILE]: calendarSettings({ localeOverride: "en-gb" }),
      },
      "2026-05-20",
    )

    expect(result).toEqual({
      path: "P/2026-W21.md",
      content: null,
      exists: false,
      period_start: "2026-05-18",
      period_end: "2026-05-24",
    })
  })

  it("applies the week rule to a month whose format names the year by its week", async () => {
    const vaultPath = await createVaultWithFiles({
      [PERIODIC_NOTES_FILE]: JSON.stringify({ monthly: { enabled: true, format: "gggg/MM" } }),
    })

    const result = await getPeriodicNote(
      { vaultPath, period: "monthly", date: "2027-01-20" },
      logger,
    )

    const days = { period_start: "2027-01-01", period_end: "2027-01-31" }
    expect(result).toEqual({
      path: "2027/01.md",
      content: null,
      exists: false,
      ...days,
      alternative: { path: "2026/01.md", ...days },
    })
  })

  it.each([
    { label: "no Calendar settings", calendar: undefined },
    {
      label: "a Calendar week that starts on Sunday",
      calendar: calendarSettings({ weekStart: "sunday" }),
    },
    { label: "a US locale in Calendar", calendar: calendarSettings({ localeOverride: "en" }) },
  ])("follows ISO weeks for a format of ISO week tokens, with $label", async ({ calendar }) => {
    const result = await readWeeklyNote(
      {
        [PERIODIC_NOTES_FILE]: weeklySettings({ format: "GGGG-[W]WW" }),
        ...(calendar && { [CALENDAR_FILE]: calendar }),
      },
      "2026-12-27",
    )

    expect(result).toEqual({
      path: "P/2026-W52.md",
      content: null,
      exists: false,
      period_start: "2026-12-21",
      period_end: "2026-12-27",
    })
  })

  it("counts an unreadable Calendar file as no settings and logs why", async () => {
    const requestLogger = logger.child({ requestId: "request-1" })
    const warnSpy = vi.spyOn(requestLogger, "warn")
    const vaultPath = await createVaultWithFiles({
      [PERIODIC_NOTES_FILE]: weeklySettings({ format: "" }),
      [CALENDAR_FILE]: "{broken",
    })

    const result = await getPeriodicNote(
      { vaultPath, period: "weekly", date: "2027-03-10" },
      requestLogger,
    )

    expect(result).toEqual({
      path: "P/2027-W11.md",
      content: null,
      exists: false,
      period_start: "2027-03-07",
      period_end: "2027-03-13",
      alternative: {
        path: "P/2027-W10.md",
        period_start: "2027-03-08",
        period_end: "2027-03-14",
      },
    })
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith("cannot read calendar settings, week rule unknown", {
      error: `[SyntaxError]: ${jsonParseFailureMessage("{broken")}`,
    })
  })

  describe("with the settings of the plugin's 1.0 beta", () => {
    const betaSettings = ({ weekFormat }: { weekFormat: string }): string => {
      return JSON.stringify({
        // Older keys the beta keeps in the file and no longer reads
        weekly: { enabled: true, format: "", folder: "Old", template: "Old" },
        yearly: { enabled: true, format: "", folder: "Old", template: "Old" },
        activeCalendarSet: "Work",
        calendarSets: [
          { id: "Default", week: { enabled: true, format: "", folder: "Home" } },
          {
            id: "Work",
            week: { enabled: true, format: weekFormat, folder: "Work", templatePath: "Meta/Week" },
            year: { enabled: false, format: "", folder: "Work" },
          },
        ],
      })
    }

    it("reads the active calendar set", async () => {
      expect(
        await readWeeklyNote(
          { [PERIODIC_NOTES_FILE]: betaSettings({ weekFormat: "" }) },
          "2026-05-20",
        ),
      ).toEqual({
        path: "Work/2026-W21.md",
        content: null,
        exists: false,
        template: "Meta/Week.md",
        period_start: "2026-05-17",
        period_end: "2026-05-23",
        alternative: {
          path: "Work/2026-W21.md",
          period_start: "2026-05-18",
          period_end: "2026-05-24",
        },
      })
    })

    it("counts a period that is off there as off, although the older key is on", async () => {
      const vaultPath = await createVaultWithFiles({
        [PERIODIC_NOTES_FILE]: betaSettings({ weekFormat: "" }),
      })

      await expect(getPeriodicNote({ vaultPath, period: "yearly" }, logger)).rejects.toThrow(
        new Error("yearly notes are not turned on in the Periodic Notes plugin"),
      )
    })

    it("counts every period as off when no calendar set is the active one", async () => {
      const settings = JSON.stringify({
        activeCalendarSet: "Deleted",
        calendarSets: [{ id: "Default", week: { enabled: true, format: "", folder: "Home" } }],
      })

      await expect(
        readWeeklyNote({ [PERIODIC_NOTES_FILE]: settings }, "2026-05-20"),
      ).rejects.toThrow(new Error("weekly notes are not turned on in the Periodic Notes plugin"))
    })

    it("finds such a note for the other possible week, when weeks are counted another way", async () => {
      const result = await readWeeklyNote(
        {
          [PERIODIC_NOTES_FILE]: betaSettings({ weekFormat: "YYYY-MM-DD-[w]ww" }),
          "Work/2026-12-30-w53.md": "Opened on Wednesday",
        },
        "2026-12-30",
      )

      expect(result).toEqual({
        path: "Work/2026-12-27-w01.md",
        content: null,
        exists: false,
        template: "Meta/Week.md",
        period_start: "2026-12-27",
        period_end: "2027-01-02",
        alternative: {
          path: "Work/2026-12-30-w53.md",
          period_start: "2026-12-28",
          period_end: "2027-01-03",
        },
      })
    })

    it.each([
      { format: "gggg-[W]ww-ddd", name: "2027-W01-Tue" },
      { format: "YYYY-[Q]Q-[W]ww", name: "2026-Q4-W01" },
    ])(
      "finds a note opened in December in the week that ends in January, as $format",
      async ({ format, name }) => {
        const result = await readWeeklyNote(
          {
            [PERIODIC_NOTES_FILE]: betaSettings({ weekFormat: format }),
            [CALENDAR_FILE]: calendarSettings({ localeOverride: "en" }),
            [`Work/${name}.md`]: "The week",
          },
          "2027-01-01",
        )

        expect(result).toEqual({
          path: `Work/${name}.md`,
          content: "The week",
          exists: true,
          template: "Meta/Week.md",
          period_start: "2026-12-27",
          period_end: "2027-01-02",
        })
      },
    )

    it("does not take last January's note for the week a year ends in", async () => {
      const files = {
        [PERIODIC_NOTES_FILE]: betaSettings({ weekFormat: "YYYY-[W]ww" }),
        [CALENDAR_FILE]: calendarSettings({ localeOverride: "en" }),
        "Work/2026-W01.md": "January 2026",
      }
      const week = {
        path: "Work/2027-W01.md",
        template: "Meta/Week.md",
        period_start: "2026-12-27",
        period_end: "2027-01-02",
      }

      expect(await readWeeklyNote(files, "2026-12-29")).toEqual({
        ...week,
        content: null,
        exists: false,
      })
      expect(
        await readWeeklyNote({ ...files, "Work/2027-W01.md": "January 2027" }, "2026-12-29"),
      ).toEqual({ ...week, content: "January 2027", exists: true })
    })

    it("keeps the year-end week separate from January for a four-digit padded year", async () => {
      const result = await readWeeklyNote(
        {
          [PERIODIC_NOTES_FILE]: betaSettings({ weekFormat: "YYYY-[W]ww" }),
          [CALENDAR_FILE]: calendarSettings({ localeOverride: "en" }),
          "Work/0001-W01.md": "January of year one",
        },
        "0001-12-31",
      )

      expect(result).toEqual({
        path: "Work/0002-W01.md",
        content: null,
        exists: false,
        template: "Meta/Week.md",
        period_start: "0001-12-30",
        period_end: "0002-01-05",
      })
    })

    it("names the last week of a year after that year, although it ends in the next", async () => {
      const result = await readWeeklyNote(
        {
          [PERIODIC_NOTES_FILE]: betaSettings({ weekFormat: "YYYY-[W]WW" }),
          "Work/2026-W53.md": "The last week",
        },
        "2027-01-02",
      )

      expect(result).toEqual({
        path: "Work/2026-W53.md",
        content: "The last week",
        exists: true,
        template: "Meta/Week.md",
        period_start: "2026-12-28",
        period_end: "2027-01-03",
      })
    })

    it("names the other possible week after the year it belongs to, not the year it starts in", async () => {
      const result = await readWeeklyNote(
        { [PERIODIC_NOTES_FILE]: betaSettings({ weekFormat: "YYYY-[W]ww" }) },
        "2025-12-30",
      )

      expect(result).toEqual({
        path: "Work/2026-W01.md",
        content: null,
        exists: false,
        template: "Meta/Week.md",
        period_start: "2025-12-28",
        period_end: "2026-01-03",
        alternative: {
          path: "Work/2026-W01.md",
          period_start: "2025-12-29",
          period_end: "2026-01-04",
        },
      })
    })

    it("keeps an alternative when identical week dates have different possible note paths", async () => {
      const result = await readWeeklyNote(
        {
          [PERIODIC_NOTES_FILE]: betaSettings({ weekFormat: "YYYY" }),
          [CALENDAR_FILE]: calendarSettings({ weekStart: "monday" }),
        },
        "2026-12-30",
      )

      expect(result).toEqual({
        path: "Work/2027.md",
        content: null,
        exists: false,
        template: "Meta/Week.md",
        period_start: "2026-12-28",
        period_end: "2027-01-03",
        alternative: {
          path: "Work/2026.md",
          period_start: "2026-12-28",
          period_end: "2027-01-03",
        },
      })
    })

    it("names a week after its days when it belongs to a year that none of them is in", async () => {
      const result = await readWeeklyNote(
        {
          [PERIODIC_NOTES_FILE]: betaSettings({ weekFormat: "YYYY-[W]ww" }),
          [CALENDAR_FILE]: calendarSettings({ localeOverride: "en-gb", weekStart: "saturday" }),
        },
        "2027-01-05",
      )

      expect(result).toEqual({
        path: "Work/2027-W53.md",
        content: null,
        exists: false,
        template: "Meta/Week.md",
        period_start: "2027-01-02",
        period_end: "2027-01-08",
      })
    })

    it("finds a weekly note named from the day the user opened it", async () => {
      const result = await readWeeklyNote(
        {
          [PERIODIC_NOTES_FILE]: betaSettings({ weekFormat: "YYYY-MM-DD-[w]ww" }),
          "Work/2026-05-19-w21.md": "Opened on Tuesday",
          "Work/2026-05-26-w22.md": "The week after",
        },
        "2026-05-22",
      )

      expect(result).toEqual({
        path: "Work/2026-05-19-w21.md",
        content: "Opened on Tuesday",
        exists: true,
        template: "Meta/Week.md",
        period_start: "2026-05-17",
        period_end: "2026-05-23",
        alternative: {
          path: "Work/2026-05-19-w21.md",
          period_start: "2026-05-18",
          period_end: "2026-05-24",
        },
      })
    })

    it("reads the note named from the week's first day when another day's exists too", async () => {
      const result = await readWeeklyNote(
        {
          [PERIODIC_NOTES_FILE]: betaSettings({ weekFormat: "YYYY-MM-DD-[w]ww" }),
          "Work/2026-05-17-w21.md": "Opened on Sunday",
          "Work/2026-05-19-w21.md": "Opened on Tuesday",
        },
        "2026-05-19",
      )

      expect(result).toEqual({
        path: "Work/2026-05-17-w21.md",
        content: "Opened on Sunday",
        exists: true,
        template: "Meta/Week.md",
        period_start: "2026-05-17",
        period_end: "2026-05-23",
        alternative: {
          path: "Work/2026-05-19-w21.md",
          period_start: "2026-05-18",
          period_end: "2026-05-24",
        },
      })
    })

    it("does not take a daily note for a month's note that is named by its first day", async () => {
      const vaultPath = await createVaultWithFiles({
        [PERIODIC_NOTES_FILE]: JSON.stringify({
          activeCalendarSet: "Default",
          calendarSets: [
            { id: "Default", month: { enabled: true, format: "YYYY-MM-DD", folder: "Journal" } },
          ],
        }),
        "Journal/2026-05-03.md": "The third of May",
      })

      const result = await getPeriodicNote(
        { vaultPath, period: "monthly", date: "2026-05-20" },
        logger,
      )

      expect(result).toEqual({
        path: "Journal/2026-05-01.md",
        content: null,
        exists: false,
        period_start: "2026-05-01",
        period_end: "2026-05-31",
      })
    })
  })

  it("does not take a note named from another day for the released plugin's", async () => {
    const result = await readWeeklyNote(
      {
        [PERIODIC_NOTES_FILE]: weeklySettings({ format: "YYYY-MM-DD-[w]ww" }),
        "P/2026-05-19-w21.md": "Named by hand",
      },
      "2026-05-22",
    )

    expect(result).toEqual({
      path: "P/2026-05-17-w21.md",
      content: null,
      exists: false,
      period_start: "2026-05-17",
      period_end: "2026-05-23",
      alternative: {
        path: "P/2026-05-18-w21.md",
        period_start: "2026-05-18",
        period_end: "2026-05-24",
      },
    })
  })

  it("does not take next year's note for a year whose last days its format counts to the next", async () => {
    const vaultPath = await createVaultWithFiles({
      [PERIODIC_NOTES_FILE]: JSON.stringify({
        calendarSets: [{ id: "Default", year: { enabled: true, format: "gggg/gggg" } }],
        activeCalendarSet: "Default",
      }),
      "2027/2027.md": "Next year",
    })

    const result = await getPeriodicNote(
      { vaultPath, period: "yearly", date: "2026-06-01" },
      logger,
    )

    expect(result).toEqual({
      path: "2026/2026.md",
      content: null,
      exists: false,
      period_start: "2026-01-01",
      period_end: "2026-12-31",
    })
  })

  it("keeps the spaces around a name, as the plugin does", async () => {
    const vaultPath = await createVaultWithFiles({
      [PERIODIC_NOTES_FILE]: JSON.stringify({
        monthly: { enabled: true, format: " YYYY-MM ", folder: " Months " },
      }),
    })

    const result = await getPeriodicNote(
      { vaultPath, period: "monthly", date: "2026-05-20" },
      logger,
    )

    expect(result).toEqual({
      path: "Months/ 2026-05 .md",
      content: null,
      exists: false,
      period_start: "2026-05-01",
      period_end: "2026-05-31",
    })
  })

  it.each([
    {
      label: "drops the spaces around a template path",
      template: " Meta/Month ",
      expected: "Meta/Month.md",
    },
    { label: "names no template for a path of spaces alone", template: "  ", expected: undefined },
  ])("$label, as the plugin does", async ({ template, expected }) => {
    const vaultPath = await createVaultWithFiles({
      [PERIODIC_NOTES_FILE]: JSON.stringify({ monthly: { enabled: true, template } }),
    })

    const result = await getPeriodicNote(
      { vaultPath, period: "monthly", date: "2026-05-20" },
      logger,
    )

    expect(result).toEqual({
      path: "2026-05.md",
      content: null,
      exists: false,
      period_start: "2026-05-01",
      period_end: "2026-05-31",
      ...(expected && { template: expected }),
    })
  })

  it.each([
    { label: "is turned off", file: '{"weekly":{"enabled":false,"folder":"P"}}' },
    { label: "is missing from the settings", file: '{"monthly":{"enabled":true}}' },
    { label: "is in a file that holds no settings", file: "null" },
  ])("refuses a period that $label", async ({ file }) => {
    await expect(readWeeklyNote({ [PERIODIC_NOTES_FILE]: file }, "2026-05-20")).rejects.toThrow(
      new Error("weekly notes are not turned on in the Periodic Notes plugin"),
    )
  })

  it("refuses a vault without the plugin's settings", async () => {
    await expect(readWeeklyNote({ "Note.md": "" }, "2026-05-20")).rejects.toThrow(
      new Error("periodic notes settings not found: .obsidian/plugins/periodic-notes/data.json"),
    )
  })

  it.skipIf(runsAsRoot)("answers when the other week's note cannot be read", async () => {
    const vaultPath = await createVaultWithFiles({
      [PERIODIC_NOTES_FILE]: JSON.stringify({ weekly: { enabled: true } }),
      "2027-W10.md": "The other week",
      "2027-W11.md": "This week",
    })
    await chmod(join(vaultPath, "2027-W10.md"), 0o000)

    expect(
      await getPeriodicNote({ vaultPath, period: "weekly", date: "2027-03-10" }, logger),
    ).toEqual({
      path: "2027-W11.md",
      content: "This week",
      exists: true,
      period_start: "2027-03-07",
      period_end: "2027-03-13",
      alternative: {
        path: "2027-W10.md",
        period_start: "2027-03-08",
        period_end: "2027-03-14",
      },
    })
  })

  it.skipIf(runsAsRoot)(
    "refuses settings it may not read, instead of counting the plugin as absent",
    async () => {
      const vaultPath = await createVaultWithFiles({
        [PERIODIC_NOTES_FILE]: weeklySettings({ format: "" }),
      })
      await chmod(join(vaultPath, PERIODIC_NOTES_FILE), 0o000)

      await expect(getPeriodicNote({ vaultPath, period: "weekly" }, logger)).rejects.toThrow(
        new Error(
          "cannot read periodic notes settings from .obsidian/plugins/periodic-notes/data.json",
          { cause: expect.objectContaining({ code: "EACCES" }) },
        ),
      )
    },
  )

  it("uses the default format in place of one too long to be real", async () => {
    const result = await readWeeklyNote(
      {
        [PERIODIC_NOTES_FILE]: weeklySettings({ format: "YYYY".padEnd(501, "-") }),
        [CALENDAR_FILE]: calendarSettings({ localeOverride: "en" }),
      },
      "2026-05-20",
    )

    expect(result).toEqual({
      path: "P/2026-W21.md",
      content: null,
      exists: false,
      period_start: "2026-05-17",
      period_end: "2026-05-23",
    })
  })

  it("refuses settings it cannot parse", async () => {
    const vaultPath = await createVaultWithFiles({ [PERIODIC_NOTES_FILE]: "{broken" })

    await expect(getPeriodicNote({ vaultPath, period: "weekly" }, logger)).rejects.toThrow(
      new Error(
        "cannot read periodic notes settings from .obsidian/plugins/periodic-notes/data.json",
        { cause: new SyntaxError(jsonParseFailureMessage("{broken")) },
      ),
    )
  })

  it.each([
    {
      label: "outside the vault",
      folder: "../Journal",
      message: 'path traversal blocked: "../Journal/2026.md" escapes vault root',
    },
    {
      label: "that is hidden",
      folder: ".journal",
      message: 'hidden path blocked: ".journal/2026.md" targets a hidden file or folder',
    },
  ])("refuses a period's folder $label", async ({ folder, message }) => {
    const vaultPath = await createVaultWithFiles({
      [PERIODIC_NOTES_FILE]: JSON.stringify({ yearly: { enabled: true, folder } }),
    })

    await expect(
      getPeriodicNote({ vaultPath, period: "yearly", date: "2026-05-20" }, logger),
    ).rejects.toThrow(new Error(message))
  })

  it("refuses a day the calendar lacks", async () => {
    await expect(
      readWeeklyNote({ [PERIODIC_NOTES_FILE]: weeklySettings({ format: "" }) }, "2026-02-30"),
    ).rejects.toThrow(
      new Error('"2026-02-30" is not a calendar date. Pass a real date in YYYY-MM-DD format.'),
    )
  })
})
