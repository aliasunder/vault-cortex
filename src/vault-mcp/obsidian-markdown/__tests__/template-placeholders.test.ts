import { DateTime } from "luxon"
import { describe, expect, it } from "vitest"
import {
  expandTemplatePlaceholders,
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

describe("expandTemplatePlaceholders", () => {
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
    expect(expandTemplatePlaceholders({ templateText: template, values: VALUES })).toBe(expected)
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
    expect(expandTemplatePlaceholders({ templateText: template, values: VALUES })).toBe(template)
  })

  it("uses the given default formats", () => {
    const expanded = expandTemplatePlaceholders({
      templateText: "{{date}} {{time}} {{date:YYYY}}",
      values: { ...VALUES, dateFormat: "DD.MM.YYYY", timeFormat: "h:mm A" },
    })
    expect(expanded).toBe("26.12.2026 2:08 PM 2026")
  })

  it("does not fill in a placeholder that the title itself holds", () => {
    const expanded = expandTemplatePlaceholders({
      templateText: "# {{title}}",
      values: { ...VALUES, title: "{{date}} $& $1" },
    })
    expect(expanded).toBe("# {{date}} $& $1")
  })

  it("fills in a format of 100 characters and leaves a longer one as written", () => {
    const longestFormat = `[${"x".repeat(94)}]YYYY`
    const placeholderWithTooLongFormat = `{{date:[${"x".repeat(95)}]YYYY}}`

    expect(
      expandTemplatePlaceholders({ templateText: `{{date:${longestFormat}}}`, values: VALUES }),
    ).toBe(`${"x".repeat(94)}2026`)
    expect(
      expandTemplatePlaceholders({ templateText: placeholderWithTooLongFormat, values: VALUES }),
    ).toBe(placeholderWithTooLongFormat)
  })

  it("fills in 1,000 placeholders and refuses one more", () => {
    expect(
      expandTemplatePlaceholders({ templateText: "{{title}}".repeat(1_000), values: VALUES }),
    ).toBe("New note".repeat(1_000))
    expect(() =>
      expandTemplatePlaceholders({ templateText: "{{title}}".repeat(1_001), values: VALUES }),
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
            expandTemplatePlaceholders({ templateText: template, values: VALUES }) === expected,
          ).toBe(true)
        }
      },
    })

    assertLinearGrowth({ label: "unclosed placeholders", sizes, medians, floorMs: TIMING_FLOOR_MS })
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
