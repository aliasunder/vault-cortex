import * as fc from "fast-check"
import { DateTime } from "luxon"
import moment from "moment"
import { describe, it, expect, onTestFinished, vi } from "vitest"
import {
  dailyNoteFormatToNameFormat,
  findLocaleWeekRule,
  formatObsidianDate,
  ISO_WEEK_RULE,
  matchesDailyNoteName,
  parseFormatSetting,
  canNameDecemberLikeJanuary,
  usesOnlyIsoWeeks,
} from "../moment-format.js"
import { fixedRuns } from "./helpers/property-test-settings.js"

describe("formatObsidianDate", () => {
  // Every expected text was recorded from Obsidian 1.16.2 running in English,
  // for 3:04:05 PM on the day named by the column.
  const DAYS = ["2024-12-29", "2025-12-31", "2026-01-01", "2026-05-03", "2026-12-26"]

  it.each([
    {
      format: "YYYY-MM-DD",
      expected: ["2024-12-29", "2025-12-31", "2026-01-01", "2026-05-03", "2026-12-26"],
    },
    {
      format: "YYYY/MM/YYYY-MM-DD",
      expected: [
        "2024/12/2024-12-29",
        "2025/12/2025-12-31",
        "2026/01/2026-01-01",
        "2026/05/2026-05-03",
        "2026/12/2026-12-26",
      ],
    },
    {
      format: "dddd, MMMM Do, YYYY",
      expected: [
        "Sunday, December 29th, 2024",
        "Wednesday, December 31st, 2025",
        "Thursday, January 1st, 2026",
        "Sunday, May 3rd, 2026",
        "Saturday, December 26th, 2026",
      ],
    },
    {
      format: "dd D.M.YY",
      expected: ["Su 29.12.24", "We 31.12.25", "Th 1.1.26", "Su 3.5.26", "Sa 26.12.26"],
    },
    // Weeks that start on Sunday, which Periodic Notes uses by default
    {
      format: "gggg-[W]ww",
      expected: ["2025-W01", "2026-W01", "2026-W01", "2026-W19", "2026-W52"],
    },
    // ISO weeks, which start on Monday
    {
      format: "GGGG-[W]WW",
      expected: ["2024-W52", "2026-W01", "2026-W01", "2026-W18", "2026-W52"],
    },
    {
      format: "gg ww wo",
      expected: ["25 01 1st", "26 01 1st", "26 01 1st", "26 19 19th", "26 52 52nd"],
    },
    {
      format: "e E d do",
      expected: ["0 7 0 0th", "3 3 3 3rd", "4 4 4 4th", "0 7 0 0th", "6 6 6 6th"],
    },
    { format: "Q Qo", expected: ["4 4th", "4 4th", "1 1st", "2 2nd", "4 4th"] },
    {
      format: "DDDo DDDD",
      expected: ["364th 364", "365th 365", "1st 001", "123rd 123", "360th 360"],
    },
    {
      format: "k kk h hh H HH A a",
      expected: Array(5).fill("15 15 3 03 15 15 PM pm"),
    },
    {
      format: "L",
      expected: ["12/29/2024", "12/31/2025", "01/01/2026", "05/03/2026", "12/26/2026"],
    },
    {
      format: "l LT LTS",
      expected: [
        "12/29/2024 3:04 PM 3:04:05 PM",
        "12/31/2025 3:04 PM 3:04:05 PM",
        "1/1/2026 3:04 PM 3:04:05 PM",
        "5/3/2026 3:04 PM 3:04:05 PM",
        "12/26/2026 3:04 PM 3:04:05 PM",
      ],
    },
    {
      format: "[it's] YYYY",
      expected: ["it's 2024", "it's 2025", "it's 2026", "it's 2026", "it's 2026"],
    },
    {
      format: "[Week A] YYYY",
      expected: ["Week A 2024", "Week A 2025", "Week A 2026", "Week A 2026", "Week A 2026"],
    },
    {
      format: "YYYY年MM月DD日",
      expected: [
        "2024年12月29日",
        "2025年12月31日",
        "2026年01月01日",
        "2026年05月03日",
        "2026年12月26日",
      ],
    },
    // A word outside brackets is read as tokens: its "a" is am or pm, its "l" a date
    {
      format: "YYYY-MM-DD journal",
      expected: [
        "2024-12-29 journpm12/29/2024",
        "2025-12-31 journpm12/31/2025",
        "2026-01-01 journpm1/1/2026",
        "2026-05-03 journpm5/3/2026",
        "2026-12-26 journpm12/26/2026",
      ],
    },
  ])("writes $format as Obsidian does", ({ format, expected }) => {
    const written = DAYS.map((day) => {
      return formatObsidianDate({
        dateTime: DateTime.fromISO(`${day}T15:04:05`),
        momentFormat: format,
      })
    })
    expect(written).toEqual(expected)
  })

  it("keeps the day of a date whose time zone offset then held seconds", () => {
    // New York was 4 h 56 min 2 s behind UTC until 1883
    const day = DateTime.fromISO("1850-01-01", { zone: "America/New_York" })
    expect(formatObsidianDate({ dateTime: day, momentFormat: "YYYY-MM-DD HH:mm" })).toBe(
      "1850-01-01 00:00",
    )
  })

  it("keeps the offset of a time in the hour that clocks repeat in autumn", () => {
    vi.stubEnv("TZ", "America/New_York")
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    // New York reads 1:30 AM twice that night, first at -04:00, then at -05:00
    const secondHalfPastOne = DateTime.fromISO("2026-11-01T01:30:00-05:00")
    const written = formatObsidianDate({
      dateTime: secondHalfPastOne,
      momentFormat: "YYYY-MM-DDTHH:mmZ",
    })
    expect(written).toBe("2026-11-01T01:30-05:00")
  })
})

describe("formatObsidianDate with an empty format", () => {
  it("writes no text", () => {
    const dateTime = DateTime.fromISO("2026-12-26T15:04:05")
    expect(formatObsidianDate({ dateTime, momentFormat: "" })).toBe("")
  })
})

describe("formatObsidianDate on random formats", () => {
  // Single characters reach the escapes and some letters Moment does not know.
  // Whole tokens reach the long tokens and the ways two tokens join, such as "M"
  // before "L".
  const randomFormat = fc
    .array(
      fc.oneof(
        fc.constantFrom(..."[]\\-:/ .|abceotéLlTSMDYQwWgGdDEAhHkmsxXzZNy"),
        fc.constantFrom("MMMM", "Do", "DDDo", "dddd", "gggg", "[W]", "LTS", "LLLL", "llll"),
        fc.constantFrom("eHHmm", "\\e", "Hmmss", "YYYYYY", "yyyy", "SSSSSSSSS", "NNNNN", "ZZ"),
      ),
      { minLength: 1, maxLength: 20 },
    )
    .map((formatParts) => formatParts.join(""))

  it("writes the text Moment writes for the whole format", async () => {
    const dates = [
      DateTime.fromISO("2026-01-01T00:05:09.007"),
      DateTime.fromISO("2026-12-26T15:04:05.678"),
    ]

    await fc.assert(
      fc.property(fc.constantFrom(...dates), randomFormat, (dateTime, momentFormat) => {
        const momentText = moment(dateTime.toMillis()).format(momentFormat)
        expect(formatObsidianDate({ dateTime, momentFormat })).toBe(momentText)
      }),
      fixedRuns(5_000),
    )
  })

  it("gives Moment single tokens only, because it keeps every format it has written", async () => {
    const formatSpy = vi.spyOn(moment.fn, "format")
    onTestFinished(() => {
      formatSpy.mockRestore()
    })
    const now = DateTime.fromISO("2026-12-26T15:04:05")

    await fc.assert(
      fc.property(randomFormat, (momentFormat) => {
        formatObsidianDate({ dateTime: now, momentFormat })
      }),
      fixedRuns(5_000),
    )

    const formatsKept = new Set(formatSpy.mock.calls.map(([format]) => format ?? ""))
    expect(formatsKept).toContain("MMMM")
    // A [literal] or a character outside A-Z is the template's own text, so
    // Moment would keep any number of them
    const formatsWithOtherText = [...formatsKept].filter((format) => !/^[A-Za-z]+$/.test(format))
    expect(formatsWithOtherText).toEqual([])
    // Moment has 79 tokens besides the localized ones, and the 27 letters that
    // are no token count too
    expect(formatsKept.size).toBeLessThan(120)
  })
})

describe("formatObsidianDate with a week rule", () => {
  it("numbers weeks by the rule and writes the rest of the date in English", () => {
    const date = DateTime.local(2026, 12, 28)

    expect(
      formatObsidianDate({
        dateTime: date,
        momentFormat: "gggg-[W]ww MMMM Do",
        weekRule: ISO_WEEK_RULE,
      }),
    ).toBe("2026-W53 December 28th")
  })

  it("leaves a later date without a rule on weeks that start on Sunday", () => {
    // A rule with no other user in these tests, so this call defines its locale
    formatObsidianDate({
      dateTime: DateTime.local(2026, 12, 28),
      momentFormat: "ww",
      weekRule: { firstWeekday: 5, firstWeekOffset: 9 },
    })

    expect(
      formatObsidianDate({ dateTime: DateTime.local(2026, 12, 28), momentFormat: "gggg-[W]ww" }),
    ).toBe("2027-W01")
    expect(moment.locale()).toBe("en")
  })
})

describe("findLocaleWeekRule", () => {
  it.each([
    { localeName: "en-gb", expected: { firstWeekday: 1, firstWeekOffset: 4 } },
    { localeName: "en-GB", expected: { firstWeekday: 1, firstWeekOffset: 4 } },
    { localeName: "de", expected: { firstWeekday: 1, firstWeekOffset: 4 } },
    { localeName: "en-au", expected: { firstWeekday: 0, firstWeekOffset: 4 } },
    { localeName: "en", expected: { firstWeekday: 0, firstWeekOffset: 6 } },
    { localeName: "en-us", expected: { firstWeekday: 0, firstWeekOffset: 6 } },
  ])("gives the rule of $localeName", ({ localeName, expected }) => {
    expect(findLocaleWeekRule(localeName)).toEqual(expected)
  })

  it("gives a region that Moment lacks the rule of its language", () => {
    expect(moment.localeData("de-lu")).toBe(moment.localeData("de"))
    expect(findLocaleWeekRule("de-lu")).toEqual({ firstWeekday: 1, firstWeekOffset: 4 })
  })

  it.each([
    { localeName: "system-default" },
    { localeName: "xx" },
    { localeName: "" },
    { localeName: "../locale/de" },
    { localeName: "__proto__" },
  ])('is null for "$localeName", which Moment does not know', ({ localeName }) => {
    expect(findLocaleWeekRule(localeName)).toBeNull()
  })

  it("gives a name of 35 characters the rule of its language", () => {
    const longestName = "de".padEnd(35, "-x")

    expect(findLocaleWeekRule(longestName)).toEqual({ firstWeekday: 1, firstWeekOffset: 4 })
  })

  it("is null for a name longer than any locale's, instead of its first part's rule", () => {
    expect(findLocaleWeekRule("de".padEnd(36, "-x"))).toBeNull()
  })

  it("leaves a week rule working after its locale's own name is looked up", () => {
    // No other test uses this rule, so its locale is not defined yet. Weeks start on
    // Wednesday and January 4 is in week 1, so week 1 of 2027 ends on January 5.
    const weekRule = { firstWeekday: 3, firstWeekOffset: 6 }

    expect(findLocaleWeekRule("en-week-3-6")).toEqual({ firstWeekday: 0, firstWeekOffset: 6 })
    expect(
      formatObsidianDate({
        dateTime: DateTime.local(2027, 1, 5),
        momentFormat: "gggg-[W]ww",
        weekRule,
      }),
    ).toBe("2027-W01")
  })

  it("keeps writing dates in English after a locale is looked up", () => {
    findLocaleWeekRule("fr")

    expect(
      formatObsidianDate({ dateTime: DateTime.local(2026, 12, 28), momentFormat: "MMMM" }),
    ).toBe("December")
  })
})

describe("parseFormatSetting", () => {
  const longestFormat = "YYYY".padEnd(500, "-")

  it.each([
    { label: "a format", setting: "gggg-[W]ww", expected: "gggg-[W]ww" },
    { label: "the longest format allowed", setting: longestFormat, expected: longestFormat },
    { label: "a longer one", setting: `${longestFormat}-`, expected: "YYYY-MM-DD" },
    { label: "an empty one", setting: "", expected: "YYYY-MM-DD" },
    { label: "a missing one", setting: undefined, expected: "YYYY-MM-DD" },
    { label: "one that is not text", setting: 5, expected: "YYYY-MM-DD" },
  ])("reads $label", ({ setting, expected }) => {
    expect(parseFormatSetting({ formatSetting: setting, defaultFormat: "YYYY-MM-DD" })).toBe(
      expected,
    )
  })
})

describe("usesOnlyIsoWeeks", () => {
  it.each([
    { format: "GGGG-[W]WW", expected: true },
    { format: "YYYY-[w]WW", expected: true },
    { format: "gggg-[W]ww", expected: false },
    { format: "gggg-[W]WW", expected: false },
    { format: "YYYY-[Week]", expected: false },
    { format: String.raw`YYYY-MM-DD \W`, expected: false },
  ])("is $expected for $format", ({ format, expected }) => {
    expect(usesOnlyIsoWeeks(format)).toBe(expected)
  })
})

describe("canNameDecemberLikeJanuary", () => {
  it.each([
    { format: "YYYY-[W]ww", expected: true },
    { format: "yyyy-[W]ww", expected: true },
    { format: "YYYY-[Monday]-[W]WW", expected: true },
    { format: "YYYY-[W]ww-ddd", expected: true },
    { format: String.raw`YYYY-\M-[W]ww`, expected: true },
    { format: "YYYY-MM-[w]ww", expected: false },
    { format: "YYYY-DDDD-[w]ww", expected: false },
    { format: "YYYY-[Q]Q-[W]ww", expected: false },
    { format: "YYYY/gggg-[W]ww", expected: false },
    { format: "YYYY/GGGG-[W]WW", expected: false },
    { format: "YYYY/[W]ww ll", expected: false },
    { format: "YYYY/[W]ww L", expected: false },
    { format: "[W]ww", expected: false },
  ])("is $expected for $format", ({ format, expected }) => {
    expect(canNameDecemberLikeJanuary(format)).toBe(expected)
  })
})

describe("dailyNoteFormatToNameFormat", () => {
  it("keeps a plain date format", () => {
    expect(dailyNoteFormatToNameFormat("YYYY-MM-DD")).toEqual({ momentFormat: "YYYY-MM-DD" })
  })

  it("keeps only the part after the last slash, which names the file", () => {
    expect(dailyNoteFormatToNameFormat("YYYY/MM/YYYY-MM-DD")).toEqual({
      momentFormat: "YYYY-MM-DD",
    })
  })

  it("splits at a slash inside a [literal] escape, which Obsidian also makes a folder", () => {
    expect(dailyNoteFormatToNameFormat("YYYY/[Week/Day] YYYY-MM-DD")).toEqual({
      momentFormat: "[Day] YYYY-MM-DD",
    })
  })

  it("drops a literal that ends at the slash", () => {
    expect(dailyNoteFormatToNameFormat("[Journal/]YYYY-MM-DD")).toEqual({
      momentFormat: "YYYY-MM-DD",
    })
  })

  it("accepts a year with a day of the year", () => {
    expect(dailyNoteFormatToNameFormat("YYYY-DDDD")).toEqual({ momentFormat: "YYYY-DDDD" })
  })

  it("returns null when the file name has no year", () => {
    expect(dailyNoteFormatToNameFormat("YYYY/MM/DD")).toBeNull()
  })

  it("returns null when the file name has a year but no month and day", () => {
    expect(dailyNoteFormatToNameFormat("YYYY")).toBeNull()
  })

  it("returns null when the file name has a month but no day", () => {
    expect(dailyNoteFormatToNameFormat("YYYY-MM")).toBeNull()
  })

  it("returns null when the file name has a day but no month", () => {
    expect(dailyNoteFormatToNameFormat("YYYY-DD")).toBeNull()
  })

  it("returns null when the year appears only inside a [literal]", () => {
    expect(dailyNoteFormatToNameFormat("[YYYY] MM-DD")).toBeNull()
  })

  it("returns null when a [literal] parts two days of the month and no month is named", () => {
    expect(dailyNoteFormatToNameFormat("YYYY-D[ to ]DD")).toBeNull()
  })

  it("returns null when the file name names a week, not a day", () => {
    expect(dailyNoteFormatToNameFormat("gggg-[W]ww")).toBeNull()
  })

  it("accepts an ordinal day of the month", () => {
    expect(dailyNoteFormatToNameFormat("Do MMMM YYYY")).toEqual({ momentFormat: "Do MMMM YYYY" })
  })

  it("accepts a week beside the date", () => {
    expect(dailyNoteFormatToNameFormat("YYYY-MM-DD [W]WW")).toEqual({
      momentFormat: "YYYY-MM-DD [W]WW",
    })
  })

  it("keeps the words of a [literal]", () => {
    expect(dailyNoteFormatToNameFormat("YYYY-MM-DD [Week]")).toEqual({
      momentFormat: "YYYY-MM-DD [Week]",
    })
  })
})

describe("matchesDailyNoteName", () => {
  /** The name format for a daily-note format the test knows is complete. */
  const toNameFormat = (momentFormat: string): { momentFormat: string } => {
    const nameFormat = dailyNoteFormatToNameFormat(momentFormat)

    if (!nameFormat) throw new Error(`no name format for "${momentFormat}"`)
    return nameFormat
  }

  it("matches a name of 255 characters, the most a file name holds, and no longer one", () => {
    const longestLiteral = "a".repeat(255 - " 2026-10-07".length)
    const matchesWithLiteral = (literal: string): boolean => {
      return matchesDailyNoteName({
        name: `${literal} 2026-10-07`,
        format: toNameFormat(`[${literal}] YYYY-MM-DD`),
      })
    }

    expect(matchesWithLiteral(longestLiteral)).toBe(true)
    expect(matchesWithLiteral(`${longestLiteral}a`)).toBe(false)
  })

  it.each([
    { label: "a date in the default format", name: "2026-10-07", momentFormat: "YYYY-MM-DD" },
    {
      label: "the file-name part of a format with folders",
      name: "2026-10-07",
      momentFormat: "YYYY/MM/YYYY-MM-DD",
    },
    {
      label: "the file-name part after a slash inside a literal",
      name: "2026-10-07",
      momentFormat: "[Journal/]YYYY-MM-DD",
    },
    {
      label: "a weekday name in other letter case",
      name: "2026-10-07 wednesday",
      momentFormat: "YYYY-MM-DD dddd",
    },
    { label: "a format with a trailing space", name: "2026-10-07", momentFormat: "YYYY-MM-DD " },
    { label: "a format with a leading space", name: "2026-10-07", momentFormat: " YYYY-MM-DD" },
    {
      label: "a format with a space inside brackets at its start",
      name: "2026-10-07",
      momentFormat: "[ ]YYYY-MM-DD",
    },
    {
      label: "a format with a space inside brackets at its end",
      name: "2026-10-07",
      momentFormat: "YYYY-MM-DD[ ]",
    },
    { label: "unpadded numbers under unpadded tokens", name: "2026-1-7", momentFormat: "YYYY-M-D" },
    { label: "a year in lowercase tokens", name: "2026-10-07", momentFormat: "yyyy-MM-DD" },
    { label: "a day of the year", name: "2026-280", momentFormat: "YYYY-DDDD" },
    { label: "an ordinal day", name: "October 7th, 2026", momentFormat: "MMMM Do, YYYY" },
    {
      label: "a week beside the date",
      name: "2026-W41 2026-10-07",
      momentFormat: "gggg-[W]ww YYYY-MM-DD",
    },
    {
      label: "a literal in other letter case",
      name: "daily 2026-10-07",
      momentFormat: "[Daily] YYYY-MM-DD",
    },
    {
      label: "a literal with a number in other letter case",
      name: "week 1 2026-10-07",
      momentFormat: "[Week 1] YYYY-MM-DD",
    },
    {
      label: "a capital letter outside brackets that is no token",
      name: "2026-10-07T0000",
      momentFormat: "YYYY-MM-DDTHHmm",
    },
    {
      label: "an apostrophe in a literal",
      name: "it's 2026-10-07",
      momentFormat: "[it's] YYYY-MM-DD",
    },
  ])("matches $label", ({ name, momentFormat }) => {
    expect(matchesDailyNoteName({ name, format: toNameFormat(momentFormat) })).toBe(true)
  })

  it.each([
    {
      label: "padded numbers that Obsidian writes unpadded",
      name: "2026-01-07",
      momentFormat: "YYYY-M-D",
    },
    {
      label: "a weekday that is not the date's",
      name: "2026-10-07 Thursday",
      momentFormat: "YYYY-MM-DD dddd",
    },
    {
      label: "a week that is not the date's",
      name: "2026-W40 2026-10-07",
      momentFormat: "gggg-[W]ww YYYY-MM-DD",
    },
    { label: "an ordinary note name", name: "Meeting notes", momentFormat: "YYYY-MM-DD" },
    { label: "a day the calendar lacks", name: "2026-13-40", momentFormat: "YYYY-MM-DD" },
    {
      label: "the words Moment writes for a date it cannot read",
      name: "Invalid date",
      momentFormat: "YYYY-MM-DD",
    },
  ])("does not match $label", ({ name, momentFormat }) => {
    expect(matchesDailyNoteName({ name, format: toNameFormat(momentFormat) })).toBe(false)
  })
})
