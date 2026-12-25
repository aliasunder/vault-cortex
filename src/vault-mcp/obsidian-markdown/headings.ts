/** Reads a note's headings (ATX and setext) and the line span of each section,
 * and finds one section by its heading. When no heading matches, the lookup's
 * error lists the note's headings, and when several match, it lists those.
 *
 * Both the read side (`vault_read_note` outline + section reads) and the write
 * side (`vault_patch_note`) target sections by heading, so they share one
 * parser: "read section X" and "edit section X" resolve to the exact same span.
 */

import {
  advanceLineState,
  DEEP_INDENT,
  findLineKinds,
  INITIAL_LINE_STATE,
  isThematicBreak,
  type LineKind,
  MATH_BLOCK_CLOSER,
} from "./lines.js"

// ── Types ───────────────────────────────────────────────────────

export type HeadingInfo = Readonly<{
  text: string
  level: number
  startLine: number
  bodyStartLine: number
  bodyEndLine: number
}>

// ── Internal helpers ────────────────────────────────────────────

/** Matches ATX headings H1–H6 per CommonMark §4.2: 0-3 leading spaces,
 *  1-6 `#` characters, then optionally a space/tab separator and heading text.
 *  Empty headings (`##` alone on a line) are valid — group 2 is undefined. */
const HEADING_REGEX = /^ {0,3}(#{1,6})(?:[ \t](.*))?$/

const isSpaceOrTab = (character: string | undefined): boolean => {
  return character === " " || character === "\t"
}

/** Removes an ATX heading's optional closing sequence per CommonMark §4.2: one
 *  or more `#` at the end of the text, after a space or tab or as the whole
 *  text. `## Title ##` reads as `Title`, and `### ###` as an empty heading. */
const stripClosingHashes = (text: string): string => {
  // Three backward scans, each over its own run of characters, keep the work
  // linear in the text's length. When no `#` sits before the trailing spaces,
  // the scan stops and the text comes back unchanged.
  let boundary = text.length

  while (boundary > 0 && isSpaceOrTab(text[boundary - 1])) boundary -= 1
  const hashEnd = boundary

  while (boundary > 0 && text[boundary - 1] === "#") boundary -= 1
  if (boundary === hashEnd) return text
  const hashStart = boundary

  while (boundary > 0 && isSpaceOrTab(text[boundary - 1])) boundary -= 1
  const hashesAreWholeText = hashStart === 0
  const hashesFollowSpace = boundary < hashStart
  const isClosingSequence = hashesAreWholeText || hashesFollowSpace

  return isClosingSequence ? text.slice(0, boundary) : text
}

/** Matches the underline of a setext heading as Obsidian reads one: `=` (H1) or
 *  `-` (H2) characters and nothing else on the line. CommonMark §4.3 also allows
 *  spaces around them. Obsidian does not, so an empty bullet (`- `) below a line
 *  of text underlines nothing. */
const SETEXT_UNDERLINE_REGEX = /^(=+|-+)$/

/** Matches block-level line openers (list items, blockquotes) that can't be
 *  setext heading content per CommonMark §4.3 — only paragraph text qualifies.
 *  A space, a tab or the line's end follows a list marker. */
const BLOCK_LEVEL_LINE_REGEX = /^(?:[-*+]|\d+[.)])(?:[ \t]|$)|^>/

/** Matches an inline comment, such as `%% note %%`. */
const INLINE_COMMENT = /%%.*?%%/g

/** Whether a line holds inline comments and nothing else. */
const holdsOnlyComments = (line: string): boolean => {
  return line.trim() !== "" && line.replace(INLINE_COMMENT, "").trim() === ""
}

/** Whether a line outside code and comments can be a setext heading's text,
 *  which only paragraph text can be. A line that is only a comment cannot, unlike
 *  in Obsidian, so a private note right above a `---` rule does not become a
 *  heading. */
const canBeSetextHeadingText = (line: string): boolean => {
  return (
    line.trim() !== "" &&
    !BLOCK_LEVEL_LINE_REGEX.test(line.trimStart()) &&
    !isThematicBreak(line) &&
    !holdsOnlyComments(line)
  )
}

/** Matches a line with text after its first `%%`. */
const TEXT_AFTER_DELIMITER = /%%\s*\S/

/**
 * Finds the exclusive end of the content above a trailing Obsidian comment
 * block. The blank lines right above the block are left out too. With no such
 * block, the end is `lines.length`, trailing blank lines included.
 *
 * A trailing block is a comment that starts a line outside any blockquote or
 * list item, and that either never closes or has only blank lines after its
 * closing `%%`. A line that holds only inline comments counts as one too.
 */
export const findEndBeforeTrailingComment = (lines: readonly string[]): number => {
  // The walk carries the fence and comment state, and the start of the last
  // comment block for as long as only blank lines follow it.
  let lineState = INITIAL_LINE_STATE
  let trailingBlockStart: number | null = null

  for (const [lineIndex, line] of lines.entries()) {
    const { state: stateAfterLine, lineKind, continuesComment } = advanceLineState(line, lineState)
    lineState = stateAfterLine

    if (line.trim() === "") continue

    if (continuesComment) {
      // Text after a closing `%%` on the same line is content below the block,
      // so a block that closes mid-line cannot be the trailing one.
      const closesMidLine = !stateAfterLine.openComment && TEXT_AFTER_DELIMITER.test(line)

      if (closesMidLine) trailingBlockStart = null
      continue
    }

    // A comment in a quote or list item is part of it, so it starts no block.
    // A task or heading added right below ends the quote or item, so the comment
    // does not hide it.
    const isInQuoteOrList = line.trimStart().startsWith(">") || stateAfterLine.isListOpen
    const isCommentLine = lineKind === "comment" || (lineKind === "text" && holdsOnlyComments(line))
    // Outside a list, a line indented four or more columns is indented code or
    // part of the paragraph above, not a comment block of its own.
    const startsBlock = !isInQuoteOrList && isCommentLine && !DEEP_INDENT.test(line)
    trailingBlockStart = startsBlock ? lineIndex : null
  }

  if (trailingBlockStart === null) return lines.length

  // Absorb blank lines before the block so the section body keeps no dangling
  // blanks. findLastIndex returns -1 when only blanks precede it, so +1 → 0.
  return lines.slice(0, trailingBlockStart).findLastIndex((line) => line.trim() !== "") + 1
}

// ── Formulas ────────────────────────────────────────────────────

/** Matches the line that opens a `$$` math block, and captures its run of `$`:
 *  two or more after at most three spaces, with no other `$` on the line. */
const MATH_BLOCK_OPENER = /^ {0,3}(\$\$+)[^$]*$/

const isLoneSign = (line: string): boolean => line === "=" || line === "-"

/** Finds the lines that hold a formula's own `=` or `-` and nothing else: the
 *  ones between a `$$` line and the line that closes it. They underline nothing.
 *
 *  Obsidian reads no heading at all in a math block, and lets a stray `$$` hide
 *  the text below it. Doing the same here would let a replace of the section
 *  above delete every heading the `$$` hides, so this stops short of Obsidian:
 *  - only a lone sign is skipped, never a `#` heading or a longer underline;
 *  - a blank line, a `#` heading, or a code or comment line below the `$$` shows
 *    that it opened no formula. */
const findFormulaSignLines = (
  lines: readonly string[],
  lineKinds: readonly LineKind[],
): ReadonlySet<number> => {
  const formulaSignLines = new Set<number>()

  // The `$$` line above the current one and the lone signs since then, until a
  // line closes the formula or shows there is none.
  let openFormula: { delimiterLength: number; signLines: number[] } | null = null

  for (const [i, line] of lines.entries()) {
    const canBeInFormula =
      lineKinds[i] === "text" && line.trim() !== "" && !HEADING_REGEX.test(line)

    if (!canBeInFormula) {
      openFormula = null
      continue
    }

    if (!openFormula) {
      const openingRun = MATH_BLOCK_OPENER.exec(line)?.[1]
      openFormula = openingRun ? { delimiterLength: openingRun.length, signLines: [] } : null
      continue
    }

    if (isLoneSign(line)) {
      openFormula.signLines.push(i)
      continue
    }

    const closingRun = MATH_BLOCK_CLOSER.exec(line)?.[1]
    const closesFormula = Boolean(closingRun && closingRun.length >= openFormula.delimiterLength)

    if (!closesFormula) continue

    for (const signLine of openFormula.signLines) {
      formulaSignLines.add(signLine)
    }
    openFormula = null
  }
  return formulaSignLines
}

// ── Collecting headings ─────────────────────────────────────────

/** A heading before its section's end is known. */
type CollectedHeading = Omit<HeadingInfo, "bodyEndLine">

/** The note's headings in document order, without their section ends. */
const collectHeadings = (lines: readonly string[]): CollectedHeading[] => {
  const collectedHeadings: CollectedHeading[] = []
  const lineKinds = findLineKinds(lines)
  const formulaSignLines = findFormulaSignLines(lines, lineKinds)

  // The previous line when it is paragraph text — a candidate for setext
  // heading text if the current line is an underline. Carried across lines.
  // The last line of a longer paragraph is a candidate too, unlike in Obsidian.
  // An edit writes its text right above the next heading, so a setext heading
  // there would stop counting, and the next replace would delete its section.
  let setextCandidate: { text: string; index: number } | null = null

  for (const [i, line] of lines.entries()) {
    if (lineKinds[i] !== "text" || formulaSignLines.has(i)) {
      setextCandidate = null
      continue
    }

    const atxMatch = HEADING_REGEX.exec(line)
    const matchedHashes = atxMatch?.[1]

    if (matchedHashes) {
      const matchedText = atxMatch?.[2] ?? ""
      collectedHeadings.push({
        text: stripClosingHashes(matchedText).trim(),
        level: matchedHashes.length,
        startLine: i,
        bodyStartLine: i + 1,
      })
      setextCandidate = null
      continue
    }

    // Setext underline check — a setext heading is a paragraph line followed
    // by a `===` (H1) or `---` (H2) underline (CommonMark §4.3).
    if (setextCandidate) {
      const setextMatch = SETEXT_UNDERLINE_REGEX.exec(line)
      const underlineChars = setextMatch?.[1]

      if (underlineChars) {
        collectedHeadings.push({
          text: setextCandidate.text.trim(),
          level: underlineChars.startsWith("=") ? 1 : 2,
          startLine: setextCandidate.index,
          bodyStartLine: i + 1,
        })
        setextCandidate = null
        continue
      }
    }

    setextCandidate = canBeSetextHeadingText(line) ? { text: line, index: i } : null
  }
  return collectedHeadings
}

// ── Section ends ────────────────────────────────────────────────

/** Adds each heading's section end: the next heading of the same or a higher
 *  level, or `lastSectionEnd` when no such heading follows. */
const addSectionEnds = (
  collectedHeadings: readonly CollectedHeading[],
  lastSectionEnd: number,
): HeadingInfo[] => {
  // Every body starts out ending at `lastSectionEnd`; the loop below moves the
  // end up for each heading that a later heading closes.
  const completedHeadings = collectedHeadings.map((heading) => ({
    ...heading,
    bodyEndLine: lastSectionEnd,
  }))

  // The stack holds the same objects as completedHeadings, so closing a
  // heading sets the bodyEndLine this function returns.
  const openHeadings: Array<(typeof completedHeadings)[number]> = []

  // Each heading is pushed and closed once; only same-or-deeper levels close
  // here. An empty stack reads as level 0, below every heading's level.
  for (const heading of completedHeadings) {
    while ((openHeadings.at(-1)?.level ?? 0) >= heading.level) {
      const closedHeading = openHeadings.pop()

      if (closedHeading) closedHeading.bodyEndLine = heading.startLine
    }
    openHeadings.push(heading)
  }
  return completedHeadings
}

// ── Exported parser ─────────────────────────────────────────────

/**
 * Heading parser for H1–H6 with code-block and comment awareness. Recognizes
 * both ATX (`## Title`) and setext (`Title` over `===`/`---`) headings.
 * Skips content inside fenced code blocks and `%% %%` comment blocks.
 * Section body = heading line(s)+1 through next same-or-higher heading (or EOF).
 */
export const parseHeadings = (lines: readonly string[]): HeadingInfo[] => {
  // The last sections stop before a trailing `%% %%` comment block (e.g. a
  // Kanban board's `%% kanban:settings %%`) so replace/append don't clobber it.
  return addSectionEnds(collectHeadings(lines), findEndBeforeTrailingComment(lines))
}

/**
 * Returns the body lines above the note's first heading of any level (H1–H6) —
 * the region a no-heading `prepend` lands in, and the only content a prepended
 * heading can pull into its own section. A note whose first line is a heading
 * returns an empty array.
 *
 * With no headings the region runs to the start of any trailing `%% %%` comment
 * block rather than to EOF, mirroring how parseHeadings bounds a final section's
 * bodyEndLine. Without that, an empty Kanban board — no lanes yet, just its
 * trailing `%% kanban:settings %%` block — would report the settings JSON as
 * body content.
 *
 * Takes an already-parsed heading list so a caller holding one (an outline read)
 * doesn't parse twice. Deriving the boundary from parseHeadings also makes the
 * region fence- and comment-aware for free: a `## foo` inside a code fence is
 * not the first heading, so the fenced block stays inside the region.
 */
export const linesBeforeFirstHeading = (
  lines: readonly string[],
  headings: readonly HeadingInfo[],
): readonly string[] => {
  const regionEndLine = headings[0]?.startLine ?? findEndBeforeTrailingComment(lines)
  return lines.slice(0, regionEndLine)
}

// Thirty covers every heading of nearly every real note. A listed heading runs
// about 75 characters in an error, so a note with 200 headings gets an error
// of about 2 KB instead of 15 KB.
export const MAX_LISTED_HEADINGS = 30

/** Formats `<lead>: <labels>`, where `lead` is the text before the list and the
 *  labels are comma-joined in document order.
 *  - With no labels, it says `<lead>: (none)`.
 *  - Past `MAX_LISTED_HEADINGS` labels, only the first 30 are listed, and the
 *    count follows the lead: `<lead> (first 30 of 202): <first 30 labels>`.
 *  - The count sits before the list, because a count after it would read as
 *    part of a last heading that ends in parentheses, such as "Log (newest first)". */
export const formatHeadingList = ({
  lead,
  labels,
}: {
  lead: string
  labels: readonly string[]
}): string => {
  if (labels.length === 0) return `${lead}: (none)`
  if (labels.length <= MAX_LISTED_HEADINGS) return `${lead}: ${labels.join(", ")}`

  const listedLabels = labels.slice(0, MAX_LISTED_HEADINGS).join(", ")
  return `${lead} (first ${MAX_LISTED_HEADINGS} of ${labels.length}): ${listedLabels}`
}

/** Case-sensitive heading lookup. Errors on 0 or 2+ matches. Headings are
 *  parsed from a note's body, so the ambiguity error adds `bodyStartFileLine`,
 *  the 0-based file line the body starts on, to name the file's own lines. */
export const findHeading = ({
  headings,
  text,
  level,
  bodyStartFileLine,
}: {
  headings: readonly HeadingInfo[]
  text: string
  level?: number | undefined
  bodyStartFileLine: number
}): HeadingInfo => {
  if (!text.trim()) {
    throw new Error("heading cannot be empty")
  }

  const searchText = text.trim()
  const matches = headings.filter(
    (heading) => heading.text === searchText && (level === undefined || heading.level === level),
  )
  const [firstMatch] = matches

  if (!firstMatch) {
    const availableHeadings = formatHeadingList({
      lead: "Available headings",
      labels: headings.map((heading) => `${"#".repeat(heading.level)} ${heading.text}`),
    })
    throw new Error(`heading not found: "${searchText}". ${availableHeadings}`)
  }

  if (matches.length > 1) {
    const describeMatch = (heading: HeadingInfo): string => {
      const fileLine = bodyStartFileLine + heading.startLine + 1
      return `${"#".repeat(heading.level)} ${heading.text} (line ${fileLine})`
    }
    const matchedHeadings = matches.map(describeMatch).join(", ")

    // The message states facts only; each tool's description gives the remedy
    // that fits it, since a read and an edit recover differently.
    throw new Error(
      `ambiguous heading: "${searchText}" matches ${matches.length} sections: ${matchedHeadings}`,
    )
  }
  return firstMatch
}
