import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { parseLeadingCalloutSpan } from "../callouts.js"
import { parseHeadings } from "../headings.js"
import { fixedRuns } from "./helpers/property-test-settings.js"
import { inlineText, markdownLines } from "./helpers/random-markdown.js"

/** Lines that can stand above a leading callout, and some that cannot. */
const linesAbove = fc.array(
  fc.constantFrom("", "  ", "# Title", "Title\n===", "## Section", "text"),
  { maxLength: 3 },
)

/** A line that starts a callout or comes close to it. */
const calloutOpener = fc
  .tuple(
    fc.constantFrom("> ", ">", ">  ", "> > ", " > "),
    fc.constantFrom("[!note]", "[!WARNING]-", "[!my-type]+", "[!note", "[!]", "[! note]"),
    fc.constantFrom("", " ", "\t"),
    inlineText,
  )
  .map((parts) => parts.join(""))

const quoteLine = fc
  .tuple(fc.constantFrom(">", "> ", ">\t", "> > "), inlineText)
  .map((parts) => parts.join(""))

/** The lines below the opener, where a second callout can start. */
const quoteLines = fc.array(
  fc.oneof({ weight: 4, arbitrary: quoteLine }, { weight: 1, arbitrary: calloutOpener }),
  { maxLength: 4 },
)

/** Notes that open near a callout, since a random first line almost never is one. */
const noteLines = fc
  .tuple(linesAbove, calloutOpener, quoteLines, markdownLines)
  .map(([above, opener, quoted, below]) => {
    // The underlined title is two lines in one string
    return [...above, opener, ...quoted, ...below].join("\n").split("\n")
  })

/** Matches a quote line that starts no callout, which belongs to the callout above it. */
const PLAIN_QUOTE_LINE = /^>(?!\s*\[![a-z][\w-]*\])/i

/** Matches a callout's first line, and captures its type and its title. */
const CALLOUT_OPENER = /^>\s*\[!([^\]]+)\][+-]?(.*)$/

describe("parseLeadingCalloutSpan on random Markdown", () => {
  it("gives a callout made of the note's first quote lines, or none, and never throws", async () => {
    const outcomes = new Set<string>()

    await fc.assert(
      fc.property(fc.oneof(noteLines, markdownLines), (lines) => {
        const span = parseLeadingCalloutSpan(lines)

        if (!span) {
          outcomes.add("no callout")
          return
        }

        const { callout, startLine, endLine } = span
        const [openerLine = "", ...bodyLines] = lines.slice(startLine, endLine)
        const textLinesAbove = lines.slice(0, startLine).filter((line) => line.trim() !== "")
        const [title] = parseHeadings(textLinesAbove)
        const [, type, titleText] = CALLOUT_OPENER.exec(openerLine) ?? []

        outcomes.add(callout.body ? "callout with a body" : "callout without a body")
        outcomes.add(`callout below ${textLinesAbove.length} title lines`)

        expect(endLine).toBeLessThanOrEqual(lines.length)
        expect(lines[endLine] ?? "").not.toMatch(PLAIN_QUOTE_LINE)
        // Only one H1 can stand above the callout, on one line or underlined with ===
        expect(title?.level ?? 1).toBe(1)
        expect(title?.startLine ?? 0).toBe(0)
        expect(textLinesAbove).toHaveLength(title?.bodyStartLine ?? 0)
        expect(bodyLines.filter((line) => !PLAIN_QUOTE_LINE.test(line))).toEqual([])
        expect(callout).toEqual({
          type: type?.toLowerCase(),
          title: titleText?.trim(),
          // The blank lines that end the body are left out
          body: bodyLines
            .map((line) => line.replace(/^>\s?/, ""))
            .join("\n")
            .replace(/(?:^|\n)\s*$/, ""),
        })
      }),
      fixedRuns(1_000),
    )

    // The notes reached every side of the property
    expect(outcomes).toEqual(
      new Set([
        "no callout",
        "callout with a body",
        "callout without a body",
        "callout below 0 title lines",
        "callout below 1 title lines",
        "callout below 2 title lines",
      ]),
    )
  })
})
