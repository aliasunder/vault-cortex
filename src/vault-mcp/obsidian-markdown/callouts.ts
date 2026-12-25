/** Markdown leading-callout parser — extracts the first callout block at the
 * top of a note body (an info/warning/etc. block flagging context or state),
 * so it can be surfaced cheaply
 * (outline, discovery, search) without reading the whole file.
 *
 * A "leading callout" is the first Obsidian callout block appearing before any
 * other body content, allowing a single optional H1 title line above it. This
 * covers both "callout immediately after frontmatter" and "callout right after
 * the H1" (the About Me/ memory-file pattern). Frontmatter is assumed already
 * stripped by the caller (parseNote), matching headings.ts.
 */

import { canBeSetextHeadingText } from "./headings.js"

// ── Types ───────────────────────────────────────────────────────

export type LeadingCallout = Readonly<{
  type: string
  title: string
  body: string
}>

/** A leading callout plus the body-line span it occupies — `startLine` is its
 *  opener, `endLine` is one past its last `>` line. The span lets a caller
 *  describe the rest of the region the callout sits in (an outline's
 *  `leading_content`) without double-counting the callout's own lines. */
export type LeadingCalloutSpan = Readonly<{
  callout: LeadingCallout
  startLine: number
  endLine: number
}>

// ── Internal regexes ────────────────────────────────────────────

/** Matches a callout opener line `> [!type] Title`: captures the type, an
 *  optional fold marker (+/-), and the (possibly empty) title. A title that is
 *  not empty starts at a non-space character, so any line is read in linear
 *  time. */
const CALLOUT_OPENER_REGEX = /^>\s*\[!([A-Za-z][\w-]*)\]([+-]?)\s*((?:\S.*)?)$/

/** Matches any blockquote/callout body line `> text` (one optional space). A
 *  blank line has no `>` and so does not match — it ends the callout body. */
const CALLOUT_BODY_REGEX = /^>\s?(.*)$/

/** Matches an ATX H1 heading line per CommonMark §4.2: 0-3 leading spaces,
 *  one `#`, then optionally a space/tab separator and text. Empty H1
 *  (`#` alone on a line) is valid. Only one leading H1 is skipped. */
const H1_REGEX = /^ {0,3}#(?:[ \t].*)?$/

/** Matches a setext H1 underline: 0-3 leading spaces, one or more `=`,
 *  optional trailing whitespace. Only `=` (H1), not `-` (H2) — the
 *  function skips exactly one H1 title, and only H1 is relevant here. */
const SETEXT_H1_UNDERLINE_REGEX = /^ {0,3}=+[ \t]*$/

/** Returns the index of the first non-blank line at or after `startIndex`, or
 *  lines.length when there is none. */
const findNonBlankLineIndex = (lines: readonly string[], startIndex: number): number => {
  const nonBlankIndex = lines.findIndex((line, index) => index >= startIndex && line.trim() !== "")
  return nonBlankIndex === -1 ? lines.length : nonBlankIndex
}

/** Returns how many lines the H1 title at `index` takes: one for `# Title`, two
 *  for a title above a `===` underline, and zero when no H1 starts there. */
const countH1TitleLines = (lines: readonly string[], index: number): number => {
  const line = lines[index]

  if (line === undefined) return 0
  if (H1_REGEX.test(line)) return 1

  // parseHeadings applies the same test, so a callout opener or list item above
  // a `===` line is body content to both.
  if (!canBeSetextHeadingText(line)) return 0
  const nextLine = lines[index + 1]
  const hasSetextUnderline = nextLine !== undefined && SETEXT_H1_UNDERLINE_REGEX.test(nextLine)
  return hasSetextUnderline ? 2 : 0
}

/**
 * Returns the index of the first body line — the first line that is neither
 * blank nor the note's single leading H1 title. Returns lines.length when no
 * such line exists (an empty, blank-only, or H1-only note).
 */
const firstBodyLineIndex = (lines: readonly string[]): number => {
  const firstContentIndex = findNonBlankLineIndex(lines, 0)
  const titleLineCount = countH1TitleLines(lines, firstContentIndex)
  return findNonBlankLineIndex(lines, firstContentIndex + titleLineCount)
}

// ── Exported parser ─────────────────────────────────────────────

/**
 * Returns the note's leading callout together with the body lines it occupies,
 * or null when the first body content is not a callout. Walks from the top,
 * skipping blank lines and at most one H1 title line; the next non-blank line
 * must be a callout opener (so a leading code fence or prose yields null). The
 * body is the run of following `>` lines, stopping at the next callout opener
 * (a stacked sibling callout), the first non-blockquote line, or EOF.
 *
 * Indices are positions in the array passed in — the CRLF normalization below
 * is a 1:1 map, so a span stays valid against the caller's own lines. `endLine`
 * covers the whole `>` run, including trailing blank `>` lines that the rendered
 * `body` string drops: those are still callout lines on disk and must not leak
 * into a caller's view of what sits beside the callout.
 */
export const parseLeadingCalloutSpan = (lines: readonly string[]): LeadingCalloutSpan | null => {
  // Callers split on "\n", so a CRLF (Windows-authored) file leaves a trailing
  // "\r" on each line. `.` never matches "\r" and a non-multiline `$` only
  // anchors at end-of-input, so a stray "\r" would defeat the regexes below
  // (and leak into the captured body) — strip it once, up front.
  const normalizedLines = lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))

  // Find where the first real body content begins (past blank lines + one H1).
  const cursor = firstBodyLineIndex(normalizedLines)

  const openerLine = normalizedLines[cursor]
  const openerMatch = openerLine !== undefined ? CALLOUT_OPENER_REGEX.exec(openerLine) : null

  if (!openerMatch) return null

  const matchedType = openerMatch[1]
  const matchedTitle = openerMatch[3]

  if (matchedType === undefined || matchedTitle === undefined) return null
  const type = matchedType.toLowerCase()
  const title = matchedTitle.trim()

  // Body = consecutive `>` lines after the opener, until the next callout
  // opener (stacked callout), a non-blockquote line (incl. a blank line), or EOF.
  const afterOpener = normalizedLines.slice(cursor + 1)
  const stopIndex = afterOpener.findIndex(
    (line) => CALLOUT_OPENER_REGEX.test(line) || !CALLOUT_BODY_REGEX.test(line),
  )
  const bodyRange = stopIndex === -1 ? afterOpener : afterOpener.slice(0, stopIndex)
  const bodyLines = bodyRange.map((line) => CALLOUT_BODY_REGEX.exec(line)?.[1] ?? "")

  // Drop trailing blank body lines so the body ends cleanly.
  const lastContentIndex = bodyLines.findLastIndex((line) => line.trim() !== "")
  const body = bodyLines.slice(0, lastContentIndex + 1).join("\n")

  return {
    callout: { type, title, body },
    startLine: cursor,
    // bodyRange, not the blank-trimmed bodyLines — trailing blank `>` lines are
    // still callout lines, so the span must cover them (see docstring).
    endLine: cursor + 1 + bodyRange.length,
  }
}

/** Returns the note's leading callout, or null when the first body content is
 *  not a callout — the span-free view every wire consumer takes (outline,
 *  search results, memory-file listings). Delegates the walk to
 *  parseLeadingCalloutSpan so there is one implementation of it. */
export const parseLeadingCallout = (lines: readonly string[]): LeadingCallout | null =>
  parseLeadingCalloutSpan(lines)?.callout ?? null
