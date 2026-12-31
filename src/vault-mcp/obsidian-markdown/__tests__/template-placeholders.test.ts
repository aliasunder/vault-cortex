import { DateTime } from "luxon"
import { describe, expect, it } from "vitest"
import { ISO_WEEK_RULE, US_WEEK_RULE } from "../moment-format.js"
import {
  expandPeriodPlaceholders,
  expandCorePluginPlaceholders,
  hasTemplaterCommands,
  TooManyPlaceholdersError,
} from "../template-placeholders.js"
import { assertLinearGrowth, measureCpuMedians, TIMING_FLOOR_MS } from "./helpers/linear-timing.js"

const VALUES = {
  title: "New note",
  now: DateTime.local(2026, 12, 26, 14, 8),
  dateFormat: "YYYY-MM-DD",
  timeFormat: "HH:mm",
}

describe("expandCorePluginPlaceholders", () => {
  // Every expected text was recorded from Obsidian 1.16.2 on 2026-12-26 at 2:08 PM.
  it.each([
    { label: "the title", template: "# {{title}}", expected: "# New note" },
    { label: "the date", template: "{{date}}", expected: "2026-12-26" },
    { label: "the time", template: "{{time}}", expected: "14:08" },
    {
      label: "names in other letter case",
      template: "{{Title}} {{Date}} {{DATE:YYYY}}",
      expected: "New note 2026-12-26 2026",
    },
    {
      label: "a date with its own format",
      template: "{{date:dddd, MMMM Do, YYYY}}",
      expected: "Saturday, December 26th, 2026",
    },
    {
      label: "a time with a date format",
      template: "{{time:YYYY-MM-DD HH}}",
      expected: "2026-12-26 14",
    },
    { label: "a week of the year", template: "{{date:gggg-[W]ww}}", expected: "2026-W52" },
    {
      label: "an apostrophe in a literal",
      template: "{{date:[it's] dddd}}",
      expected: "it's Saturday",
    },
    { label: "a format that starts with a space", template: "{{date: YYYY}}", expected: " 2026" },
    {
      label: "an empty format as the default one",
      template: "{{date:}} {{time:}}",
      expected: "2026-12-26 14:08",
    },
    {
      label: "two placeholders side by side",
      template: "{{date:YYYY}}{{date:MM}}",
      expected: "202612",
    },
    {
      label: "a format up to the first closing braces",
      template: "{{date:YYYY}}} {{{date}}} {{date:[}] YYYY}}",
      expected: "2026} {2026-12-26} } 2026",
    },
    { label: "a placeholder in inline code", template: "`{{date}}`", expected: "`2026-12-26`" },
    {
      label: "a placeholder in the properties block",
      template: '---\ndate: "{{date}}"\nbare: {{date}}\n---\n',
      expected: '---\ndate: "2026-12-26"\nbare: 2026-12-26\n---\n',
    },
    {
      label: "placeholders on lines that end in CRLF",
      template: "{{title}}\r\n{{date}}\r\nend",
      expected: "New note\r\n2026-12-26\r\nend",
    },
  ])("fills in $label", ({ template, expected }) => {
    expect(expandCorePluginPlaceholders({ templateText: template, values: VALUES })).toBe(expected)
  })

  it.each([
    { label: "spaces inside the braces", template: "{{ date }} {{ title }} {{ date:YYYY }}" },
    { label: "a space before the format", template: "{{date :YYYY}}" },
    { label: "a title with a format", template: "{{title:x}}" },
    { label: "a name Obsidian does not know", template: "{{yesterday}} {{date+1d}}" },
    { label: "a format that runs over two lines", template: "{{date:YYYY\nMM}}" },
    { label: "a Templater command", template: "<% tp.file.title %>" },
    { label: "a placeholder that never closes", template: "{{title}\n{{date:YYYY}" },
  ])("leaves $label as written", ({ template }) => {
    expect(expandCorePluginPlaceholders({ templateText: template, values: VALUES })).toBe(template)
  })

  it("uses the given default formats", () => {
    const expanded = expandCorePluginPlaceholders({
      templateText: "{{date}} {{time}} {{date:YYYY}}",
      values: { ...VALUES, dateFormat: "DD.MM.YYYY", timeFormat: "h:mm A" },
    })
    expect(expanded).toBe("26.12.2026 2:08 PM 2026")
  })

  it("does not fill in a placeholder that the title itself holds", () => {
    const expanded = expandCorePluginPlaceholders({
      templateText: "# {{title}}",
      values: { ...VALUES, title: "{{date}} $& $1" },
    })
    expect(expanded).toBe("# {{date}} $& $1")
  })

  it("fills in a format of 100 characters and leaves a longer one as written", () => {
    const longestFormat = `[${"x".repeat(94)}]YYYY`
    const placeholderWithTooLongFormat = `{{date:[${"x".repeat(95)}]YYYY}}`

    expect(
      expandCorePluginPlaceholders({ templateText: `{{date:${longestFormat}}}`, values: VALUES }),
    ).toBe(`${"x".repeat(94)}2026`)
    expect(
      expandCorePluginPlaceholders({ templateText: placeholderWithTooLongFormat, values: VALUES }),
    ).toBe(placeholderWithTooLongFormat)
  })

  it("fills in 1,000 placeholders and refuses one more", () => {
    expect(
      expandCorePluginPlaceholders({ templateText: "{{title}}".repeat(1_000), values: VALUES }),
    ).toBe("New note".repeat(1_000))
    expect(() =>
      expandCorePluginPlaceholders({ templateText: "{{title}}".repeat(1_001), values: VALUES }),
    ).toThrow(new TooManyPlaceholdersError("more than 1000 placeholders"))
  })

  it("reads a line of unclosed placeholders in linear time", () => {
    const sizes = [10_000, 20_000, 40_000]
    const medians = measureCpuMedians({
      sizes,
      prepareRun: (size) => {
        const template = `{{title}}${"{{date:".repeat(size)}`
        const expected = `New note${"{{date:".repeat(size)}`
        return () => {
          expect(
            expandCorePluginPlaceholders({ templateText: template, values: VALUES }) === expected,
          ).toBe(true)
        }
      },
    })

    assertLinearGrowth({ label: "unclosed placeholders", sizes, medians, floorMs: TIMING_FLOOR_MS })
  })
})

describe("expandPeriodPlaceholders", () => {
  // The week of December 20 to 26, 2026, for a note made at 1:45:30 PM
  const WEEK = {
    title: "2026-W52",
    firstDayAtCurrentTime: DateTime.local(2026, 12, 20, 13, 45, 30),
    dateFormat: "gggg-[W]ww",
    weekRule: US_WEEK_RULE,
    isWeek: true,
  }

  // Every expected text was recorded from Obsidian 1.16.2 with Periodic Notes 0.0.17
  it.each([
    {
      label: "the title",
      template: "{{title}} {{ title }} {{TITLE}}",
      expected: "2026-W52 2026-W52 2026-W52",
    },
    { label: "the date in the note's own format", template: "{{date}}", expected: "2026-W52" },
    {
      label: "a date with its own format",
      template: "{{date:YYYY-MM-DD}}",
      expected: "2026-12-20",
    },
    {
      label: "spaces between the parts",
      template: "{{ date : YYYY-MM-DD ddd }} {{date +1w :YYYY-MM-DD}}",
      expected: "2026-12-20 Sun 2026-12-27",
    },
    {
      label: "a time with a date format",
      template: "{{time:YYYY-MM-DD}}",
      expected: "2026-12-20",
    },
    {
      label: "offsets of days, weeks, quarters and years",
      template:
        "{{date+4d:YYYY-MM-DD}} {{date-7d:gggg-[W]ww}} {{date+1Q:YYYY-MM-DD}} {{date+1y:YYYY}}",
      expected: "2026-12-24 2026-W51 2027-03-20 2027",
    },
    {
      label: "M as months and m as minutes",
      template: "{{date+1M:YYYY-MM}} {{date+1m:HH}}",
      expected: "2027-01 13",
    },
    { label: "an offset without a format", template: "{{date+1d}}", expected: "2026-W52" },
    {
      label: "an offset with a unit Moment lacks as no offset",
      template: "{{date+1q:YYYY-MM-DD}}",
      expected: "2026-12-20",
    },
    {
      label: "weekdays of the week",
      template:
        "{{monday:YYYY-MM-DD}} {{ sunday : ddd DD }} {{saturday:YYYY-MM-DD}} {{SUNDAY:YYYY-MM-DD}}",
      expected: "2026-12-21 Sun 20 2026-12-26 2026-12-20",
    },
    {
      label: "a format up to the first closing braces",
      template: "{{date:[}] YYYY}}",
      expected: "} 2026",
    },
    { label: "an offset of ten thousand days", template: "{{date+10000d:YYYY}}", expected: "2054" },
  ])("fills in $label", ({ template, expected }) => {
    expect(expandPeriodPlaceholders({ templateText: template, values: WEEK })).toBe(expected)
  })

  it("adds nothing for D, which Moment reads as the day of the month", () => {
    expect(expandPeriodPlaceholders({ templateText: "{{date+4D:YYYY-MM-DD}}", values: WEEK })).toBe(
      "2026-12-20",
    )
  })

  // Every expected text is what Moment itself gives for the offset
  it.each([
    { unit: "d", expected: "2026-12-22 13:45:30" },
    { unit: "w", expected: "2027-01-03 13:45:30" },
    { unit: "W", expected: "2027-01-03 13:45:30" },
    { unit: "M", expected: "2027-02-20 13:45:30" },
    { unit: "Q", expected: "2027-06-20 13:45:30" },
    { unit: "y", expected: "2028-12-20 13:45:30" },
    { unit: "Y", expected: "2028-12-20 13:45:30" },
    { unit: "h", expected: "2026-12-20 15:45:30" },
    { unit: "H", expected: "2026-12-20 15:45:30" },
    { unit: "m", expected: "2026-12-20 13:47:30" },
    { unit: "s", expected: "2026-12-20 13:45:32" },
    { unit: "S", expected: "2026-12-20 13:45:32" },
  ])("adds two of the unit $unit", ({ unit, expected }) => {
    expect(
      expandPeriodPlaceholders({
        templateText: `{{date+2${unit}:YYYY-MM-DD HH:mm:ss}}`,
        values: WEEK,
      }),
    ).toBe(expected)
  })

  it("counts weekdays and week numbers by the week rule", () => {
    const isoWeek = {
      ...WEEK,
      title: "2026-W53",
      firstDayAtCurrentTime: DateTime.local(2026, 12, 28, 13, 45, 30),
      weekRule: ISO_WEEK_RULE,
    }

    expect(
      expandPeriodPlaceholders({
        templateText: "{{date}} {{monday:YYYY-MM-DD}} {{sunday:YYYY-MM-DD}} {{date-7d:gggg-[W]ww}}",
        values: isoWeek,
      }),
    ).toBe("2026-W53 2026-12-28 2027-01-03 2026-W52")
  })

  // The timestamp recorded for "{{monday:}}" ends in T00:00:00
  it("gives a weekday midnight as its time of day, as the plugin does", () => {
    expect(
      expandPeriodPlaceholders({ templateText: "{{monday:YYYY-MM-DD HH:mm}}", values: WEEK }),
    ).toBe("2026-12-21 00:00")
  })

  it("leaves weekdays as written in the note of another period", () => {
    const quarter = {
      ...WEEK,
      title: "2026-Q2",
      firstDayAtCurrentTime: DateTime.local(2026, 4, 1, 13, 45, 30),
      dateFormat: "YYYY-[Q]Q",
      isWeek: false,
    }

    expect(
      expandPeriodPlaceholders({ templateText: "{{date}} {{monday:YYYY-MM-DD}}", values: quarter }),
    ).toBe("2026-Q2 {{monday:YYYY-MM-DD}}")
  })

  // For these the plugin writes text no user can want: the note's name for the
  // time, the text up to a later "}}", and an ISO timestamp
  it("writes the time of day, and the default format for an empty one", () => {
    expect(
      expandPeriodPlaceholders({
        templateText: "{{time}} {{ time }} {{time:}} {{date:}}",
        values: WEEK,
      }),
    ).toBe("13:45 13:45 13:45 2026-W52")
  })

  it.each([
    { label: "a weekday without a format", template: "{{monday}} {{monday:}} {{monday: }}" },
    {
      label: "names the plugin does not know in a week",
      template: "{{yesterday}} {{month}} {{year}}",
    },
    { label: "a title with a format", template: "{{title:x}}" },
    { label: "an offset that leaves the range of dates", template: "{{date+999999999y:YYYY}}" },
    { label: "a format that runs over two lines", template: "{{date:YYYY\nMM}}" },
    {
      label: "a format with a line break before the closing braces",
      template: "{{date:YYYY\n}} {{sunday:DD\n}}",
    },
    { label: "more than ten spaces in one place", template: `{{${" ".repeat(11)}date}}` },
    { label: "a Templater command", template: "<% tp.file.title %>" },
  ])("leaves $label as written", ({ template }) => {
    expect(expandPeriodPlaceholders({ templateText: template, values: WEEK })).toBe(template)
  })

  it("does not fill in a placeholder that the title itself holds", () => {
    expect(
      expandPeriodPlaceholders({
        templateText: "{{title}}",
        values: { ...WEEK, title: "{{date}} $& $1" },
      }),
    ).toBe("{{date}} $& $1")
  })

  it("fills in ten spaces between the parts and leaves eleven as written", () => {
    const buildSpacedTemplate = (spaces: string): string => {
      return `{{${spaces}date${spaces}+1d${spaces}:YYYY-MM-DD}} {{${spaces}monday${spaces}:DD}}`
    }

    expect(
      expandPeriodPlaceholders({ templateText: buildSpacedTemplate(" ".repeat(10)), values: WEEK }),
    ).toBe("2026-12-21 21")
    expect(
      expandPeriodPlaceholders({ templateText: buildSpacedTemplate(" ".repeat(11)), values: WEEK }),
    ).toBe(buildSpacedTemplate(" ".repeat(11)))
  })

  it("fills in a format of 100 characters and leaves a longer one as written", () => {
    const longestFormat = `[${"x".repeat(94)}]YYYY`
    const tooLong = `{{date:[${"x".repeat(95)}]YYYY}} {{monday:[${"x".repeat(95)}]YYYY}}`

    expect(
      expandPeriodPlaceholders({
        templateText: `{{date:${longestFormat}}} {{monday:${longestFormat}}}`,
        values: WEEK,
      }),
    ).toBe(`${"x".repeat(94)}2026 ${"x".repeat(94)}2026`)
    expect(expandPeriodPlaceholders({ templateText: tooLong, values: WEEK })).toBe(tooLong)
  })

  it("fills in 1,000 placeholders and refuses one more", () => {
    expect(
      expandPeriodPlaceholders({ templateText: "{{title}}".repeat(1_000), values: WEEK }),
    ).toBe("2026-W52".repeat(1_000))
    expect(() =>
      expandPeriodPlaceholders({ templateText: "{{title}}".repeat(1_001), values: WEEK }),
    ).toThrow(new TooManyPlaceholdersError("more than 1000 placeholders"))
  })

  it.each([
    { label: "unclosed placeholders", unit: "{{date:" },
    { label: "a long run of spaces", unit: " " },
    { label: "unclosed placeholders with spaces", unit: "{{date         " },
  ])("reads $label in linear time", ({ label, unit }) => {
    const sizes = [10_000, 20_000, 40_000]
    const medians = measureCpuMedians({
      sizes,
      prepareRun: (size) => {
        const unclosedText = `{{date${unit.repeat(size)}x`
        const template = `{{title}}${unclosedText}`
        const expected = `2026-W52${unclosedText}`
        return () => {
          expect(
            expandPeriodPlaceholders({ templateText: template, values: WEEK }) === expected,
          ).toBe(true)
        }
      },
    })

    assertLinearGrowth({ label, sizes, medians, floorMs: TIMING_FLOOR_MS })
  })

  it("fills in a template as quickly with ten spaces before each colon as with one", () => {
    // Both templates have this length, so only the spaces can cost time
    const templateLength = 500_000
    const medians = measureCpuMedians({
      sizes: [1, 10],
      prepareRun: (spaceCount) => {
        const unclosedDate = `{{date${" ".repeat(spaceCount)}:`
        const unclosedText = unclosedDate
          .repeat(Math.ceil(templateLength / unclosedDate.length))
          .slice(0, templateLength)
        const template = `{{title}}\n${unclosedText}`
        const expected = `2026-W52\n${unclosedText}`
        return () => {
          expect(
            expandPeriodPlaceholders({ templateText: template, values: WEEK }) === expected,
          ).toBe(true)
        }
      },
    })

    assertLinearGrowth({
      label: "spaces before a colon",
      sizes: [templateLength, templateLength],
      medians,
      floorMs: TIMING_FLOOR_MS,
    })
  })
})

describe("hasTemplaterCommands", () => {
  it.each([
    { label: "a command", text: "# <% tp.file.title %>", expected: true },
    { label: "a command over two lines", text: "<%*\nlet day = 1\n%>", expected: true },
    { label: "no command", text: "# {{title}}", expected: false },
    { label: "an opening sign alone", text: "a <% b", expected: false },
    { label: "a closing sign before the opening one", text: "50 %> a <% b", expected: false },
  ])("is $expected for $label", ({ text, expected }) => {
    expect(hasTemplaterCommands(text)).toBe(expected)
  })
})
