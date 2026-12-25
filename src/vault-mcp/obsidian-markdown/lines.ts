/** Low-level Markdown line primitives shared across the parsing domain: the link
 *  grammar (links.ts), the heading/section parser (headings.ts), and — via
 *  splitIntoLines — the note-editing layer that turns raw note content into lines.
 *
 *  Two per-line state machines live here, so the consumers of one can never
 *  disagree about which lines it hides:
 *  - advanceLineState (fences plus Obsidian `%% %%` comments) for headings, tasks
 *    and memory entries. findLineKinds runs it over a whole body.
 *  - advanceFence (CommonMark §4.5 fenced code) alone for links, because Obsidian
 *    stores the links inside comments.
 *
 *  Single-line rules that more than one module needs are here too:
 *  isThematicBreak, findListItemTextStart, findMathBlockOpenerRunLength and
 *  closesMathBlock.
 *
 *  pageTextByLines is the shared line-paging primitive used by both vault_read_note
 *  and vault_read_file to deliver text in 1-based line windows, and
 *  collapseEmptyLineRunsAtEdits shrinks the run of empty lines a note edit leaves. */

// ── Line splitting ──────────────────────────────────────────────

/** Splits note content into lines, stripping a trailing CR so CRLF-authored
 *  (Windows) notes split into LF-only lines. The single home for this
 *  normalization: every site that turns a note's body into lines for parsing or
 *  editing should use it, so heading/section/callout parsing and empty-line
 *  handling behave identically regardless of the file's line endings.
 *  - A CR at the very end of the content ends a line, as Obsidian's editor reads
 *    it: `"a\n\r"` splits like `"a\n\n"`, so its last line is kept as empty.
 *  - Any other CR not followed by LF is text and stays in its line. */
export const splitIntoLines = (content: string): string[] => {
  const lineBrokenContent = content.endsWith("\r") ? `${content}\n` : content

  return lineBrokenContent
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
}

// ── Line paging ────────────────────────────────────────────────

/** The 1-based line window a paged text read covered, plus the total line count
 *  of the rendition (the text being paged, such as a note or a canvas converted
 *  to markdown) so the caller can tell a final page from a mid-file one. */
export type LineWindow = Readonly<{
  startLine: number
  endLine: number
  totalLines: number
}>

/** A paged text result: the windowed text (LF-joined) and the line window
 *  metadata describing what was served and how much remains. */
export type PagedTextResult = Readonly<{
  text: string
  lineWindow: LineWindow
}>

/**
 * Pages a text string by line range — the shared primitive behind both
 * vault_read_note and vault_read_file paging. Lines are counted wc -l style
 * (a trailing newline's empty final element is not a line of content) and the
 * window is rejoined with "\n", so CRLF sources come back LF-normalized.
 *
 * `path` is used only in error messages — the function does no I/O.
 */
export const pageTextByLines = (params: {
  text: string
  path: string
  startLine?: number | undefined
  limit?: number | undefined
}): PagedTextResult => {
  const { text, path, startLine, limit } = params

  const splitLines = splitIntoLines(text)
  // wc -l semantics: a rendition ending in a line break (an LF, or a CR that
  // closes it) splits into a trailing "" that isn't a line of content — drop
  // exactly that one element.
  const hasTrailingNewlineArtifact = splitLines.at(-1) === ""
  const contentLines = hasTrailingNewlineArtifact ? splitLines.slice(0, -1) : splitLines
  const totalLines = contentLines.length

  const firstLine = startLine ?? 1
  // The tool schema already enforces >= 1, but a negative slice start would
  // silently serve lines from the END of the rendition — guard here too so a
  // future direct caller gets a loud error, never the wrong window.
  const hasInvalidLineRange = firstLine < 1 || (limit !== undefined && limit < 1)

  if (hasInvalidLineRange) {
    throw new Error(`invalid line range: "${path}" needs a start line and limit of at least 1`)
  }
  // An empty rendition has no lines to overshoot — any window of it is the
  // empty window; only a non-empty rendition can have a start past its end.
  const isStartPastEnd = totalLines > 0 && firstLine > totalLines

  if (isStartPastEnd) {
    throw new Error(`start line past the end: "${path}" renders to ${totalLines} lines`)
  }

  const windowLines = contentLines.slice(
    firstLine - 1,
    limit === undefined ? undefined : firstLine - 1 + limit,
  )
  const windowText = windowLines.join("\n")
  const endLine = firstLine - 1 + windowLines.length

  return {
    text: windowText,
    lineWindow: { startLine: firstLine, endLine, totalLines },
  }
}

// ── Blank-edge trimming ─────────────────────────────────────────

/** Drops blank lines from both ends of a line array, keeping interior blanks
 *  intact. A caller that turns a line region into reportable text — an outline's
 *  leading content, a byte count in a write confirmation — wants the region's
 *  real extent, not the blank padding that separates it from its neighbours. */
export const trimBlankEdgeLines = (lines: readonly string[]): readonly string[] => {
  const firstContentIndex = lines.findIndex((line) => line.trim() !== "")

  if (firstContentIndex === -1) return []
  const lastContentIndex = lines.findLastIndex((line) => line.trim() !== "")
  return lines.slice(firstContentIndex, lastContentIndex + 1)
}

// ── Edit-gap collapsing ─────────────────────────────────────────

/** A point where an edit brought two sides together. A side is note text that
 *  stayed, or content the edit inserted.
 *  - `boundary`: the index, in the edited lines, where the side below starts.
 *  - `gapAbove` / `gapBelow`: the empty lines each side had at its facing edge
 *    before the edit, up to its nearest line of text or the body's edge. */
export type EmptyLineEdit = Readonly<{ boundary: number; gapAbove: number; gapBelow: number }>

/** A run of consecutive empty lines, as a half-open index range. */
type EmptyLineRun = Readonly<{ start: number; end: number }>

/** A run of empty lines that one or more edits touch, with the widest gap any of
 *  those edits brought to it. */
type PooledRun = Readonly<{ run: EmptyLineRun; widestGap: number }>

/** The empty lines directly above `boundary` plus those at and below it. */
const findEmptyRunAt = (lines: readonly string[], boundary: number): EmptyLineRun => {
  // Two cursors walk outward from the boundary until each meets text or the
  // body's edge, so the cost is the run's length rather than the note's.
  let start = boundary
  while (start > 0 && lines[start - 1] === "") {
    start--
  }
  let end = boundary
  while (end < lines.length && lines[end] === "") {
    end++
  }
  return { start, end }
}

/** The indexes, in the edited lines, of the empty lines a run drops: every line
 *  after the ones it keeps. */
const listExcessEmptyLineIndexes = ({ run, widestGap }: PooledRun): number[] => {
  const runIndexes = Array.from({ length: run.end - run.start }, (_, offset) => run.start + offset)

  // The run keeps its widest gap and at least one line: lines emptied by
  // removing their text can form a run with no gap on either side, and two
  // emptied lines should leave the same single empty line one emptied line
  // leaves. A gap wider than the run (it can count line breaks the edit
  // removed) keeps the whole run.
  const keptLength = Math.max(widestGap, 1)

  return runIndexes.slice(keptLength)
}

/** Shrinks each run of empty lines that an edit point touches to the widest gap
 *  among its edits (`gapAbove` or `gapBelow`), and never below one line. Runs no
 *  edit touches stay as they are.
 *
 *  - "Empty" means exactly `""`: a line of spaces is text here, unlike in
 *    trimBlankEdgeLines.
 *  - Every run is measured on the lines as given, so dropping lines in one run
 *    never shifts another edit's boundary. */
export const collapseEmptyLineRunsAtEdits = (params: {
  lines: readonly string[]
  edits: readonly EmptyLineEdit[]
}): string[] => {
  const { lines, edits } = params

  // Keyed by the run's first line, so a second edit in the same run widens the
  // pooled gap instead of replacing it.
  const pooledRunsByStart = new Map<number, PooledRun>()

  // Many edits can land in one long run (every match of a replace-all), so an
  // edit inside the previous edit's run reuses it rather than rescanning it,
  // which would be quadratic. Starts as an empty range before line 0.
  let previousRun: EmptyLineRun = { start: -1, end: -1 }
  for (const edit of edits) {
    // The run found around a boundary always has start <= boundary <= end, so a
    // boundary at either end of the previous run touches that same run.
    const isInPreviousRun = edit.boundary >= previousRun.start && edit.boundary <= previousRun.end
    const run = isInPreviousRun ? previousRun : findEmptyRunAt(lines, edit.boundary)
    const pooledGap = pooledRunsByStart.get(run.start)?.widestGap ?? 0
    const widestGap = Math.max(pooledGap, edit.gapAbove, edit.gapBelow)
    pooledRunsByStart.set(run.start, { run, widestGap })
    previousRun = run
  }

  const excessLineIndexes = [...pooledRunsByStart.values()].flatMap(listExcessEmptyLineIndexes)
  const droppedIndexes = new Set(excessLineIndexes)
  return lines.filter((_, index) => !droppedIndexes.has(index))
}

// ── Thematic breaks ─────────────────────────────────────────────

/** Matches a thematic break's marks once the spaces and tabs between them are
 *  removed: three or more of one character from `-`, `*` and `_`. */
const THEMATIC_BREAK_MARKS = /^(?:-{3,}|\*{3,}|_{3,})$/

/** Whether a line is a thematic break per CommonMark §4.1: `***`, `---` or
 *  `_ _ _`, indented by at most three spaces. */
export const isThematicBreak = (line: string): boolean => {
  return /^ {0,3}[-*_]/.test(line) && THEMATIC_BREAK_MARKS.test(line.replace(/[ \t]/g, ""))
}

// ── Blockquote prefix stripping ─────────────────────────────────

/** Matches one blockquote marker: up to 3 spaces indent + `>` + optional
 *  space or tab (CommonMark §5.1). Applied iteratively to count nesting depth. */
const BLOCKQUOTE_MARKER = /^ {0,3}>[ \t]?/

/** Counts the blockquote nesting depth of a line and returns the content
 *  after all markers are stripped, so fence matching runs on the inner
 *  content — a `> \`\`\`` line has depth 1 and inner content `\`\`\``.
 *  With `maxDepth`, markers past that many stay in the content. */
const stripBlockquotePrefix = (
  line: string,
  maxDepth = Infinity,
): { depth: number; innerContent: string } => {
  // Iterative prefix stripping — depth and remaining track the cursor across
  // successive `> ` markers.
  let depth = 0
  let remaining = line
  while (depth < maxDepth) {
    const match = BLOCKQUOTE_MARKER.exec(remaining)

    if (match === null) break
    depth++
    remaining = remaining.slice(match[0].length)
  }
  return { depth, innerContent: remaining }
}

// ── Fenced-code state machine ───────────────────────────────────

/** Matches fenced code block openers: 0-3 spaces indent + 3+ backticks or tildes
 *  (CommonMark §4.5). No backtick may follow on a backtick fence's line, because
 *  ```` ```npm install``` ```` on one line is inline code. Applied to the inner
 *  content after blockquote markers are stripped. */
const FENCE_OPEN = /^ {0,3}(`{3,}(?![^`]*`)|~{3,})/

/** The currently-open fence: its delimiter run (e.g. "```") plus the blockquote
 *  depth it opened at, or null when not inside a fenced code block. A fence
 *  opened at depth N closes only at the same depth; a line at lower depth
 *  closes it implicitly (the container ended per CommonMark §5.1). */
export type OpenFence = { delimiter: string; quoteDepth: number } | null

type FenceResult = {
  openFence: OpenFence
  isFenceDelimiter: boolean
  /** Whether this line is inside a fenced code block, its opening and closing
   *  delimiter lines included — accounts for blockquote depth, including
   *  implicit fence closure when the container ends. Consumers
   *  should use this instead of computing `isFenceDelimiter || openFence !== null`. */
  lineIsCode: boolean
}

/** Attempts to match a fence delimiter in `innerContent` and, if matched,
 *  returns a new fence opened at `quoteDepth`. */
const tryOpenFence = (innerContent: string, quoteDepth: number): FenceResult | null => {
  const fenceMatch = FENCE_OPEN.exec(innerContent)
  const fenceChars = fenceMatch?.[1]

  if (fenceChars === undefined) return null
  return {
    openFence: { delimiter: fenceChars, quoteDepth },
    isFenceDelimiter: true,
    lineIsCode: true,
  }
}

/** Advances the fenced-code state machine by one line — the single CommonMark
 *  §4.5 fence transition shared by every fence-aware walk.
 *
 *  The line's `> ` markers are stripped before fence matching, so fences inside
 *  callouts/blockquotes (e.g. `> \`\`\``) are recognized. A fence opened at
 *  blockquote depth N closes only at the same depth; a line at lower depth
 *  closes it implicitly (the blockquote container ended), and a line at higher
 *  depth is content inside the fence.
 *
 *  Returns `lineIsCode` — whether this line is inside a fenced code block —
 *  which accounts for depth changes. Callers should use it rather than
 *  recomputing it from `isFenceDelimiter` and `openFence`.
 *
 *  Lazy continuation (CommonMark allows omitting `> ` on continuation lines
 *  inside a blockquote) is out of scope: Obsidian's own renderer does not fully
 *  support it either, and real vaults almost always include the `> ` prefix on
 *  every line. */
export const advanceFence = (line: string, openFence: OpenFence): FenceResult => {
  const { depth: lineQuoteDepth, innerContent } = stripBlockquotePrefix(line)

  // No fence is open, or this line's blockquote depth is below the fence's, so
  // the container that held the fence has ended and closed it. The line is code
  // only when it opens a new fence at its own depth.
  if (openFence === null || lineQuoteDepth < openFence.quoteDepth) {
    return (
      tryOpenFence(innerContent, lineQuoteDepth) ?? {
        openFence: null,
        isFenceDelimiter: false,
        lineIsCode: false,
      }
    )
  }

  // Deeper depth — content inside the fence, not a delimiter at this depth.
  if (lineQuoteDepth > openFence.quoteDepth) {
    return { openFence, isFenceDelimiter: false, lineIsCode: true }
  }

  const fenceMatch = FENCE_OPEN.exec(innerContent)
  const fenceChars = fenceMatch?.[1]

  if (fenceChars === undefined) return { openFence, isFenceDelimiter: false, lineIsCode: true }

  // Inside a fence at the same depth: only a matching closer ends it.
  const closesFence =
    fenceChars[0] === openFence.delimiter[0] &&
    fenceChars.length >= openFence.delimiter.length &&
    innerContent.trim() === fenceChars
  return {
    openFence: closesFence ? null : openFence,
    isFenceDelimiter: true,
    lineIsCode: true,
  }
}

// ── Math blocks ─────────────────────────────────────────────────

/** Matches a line that opens a `$$` math block, and captures its run of `$`: two
 *  or more after at most three spaces, with no other `$` on the line. A line that
 *  also holds a closer is inline math. */
const MATH_BLOCK_OPENER = /^ {0,3}(\$\$+)[^$]*$/

/** The length of the `$` run that opens a `$$` math block on this line, or null
 *  when the line opens none. */
export const findMathBlockOpenerRunLength = (line: string): number | null => {
  return MATH_BLOCK_OPENER.exec(line)?.[1]?.length ?? null
}

/** Matches a line that ends in a run of `$`, and captures the run: no `$` stands
 *  before it and only spaces after it. */
const MATH_BLOCK_CLOSER = /^[^$]*(\$+) *$/

/** Whether a line closes a `$$` math block that a run of `openerRunLength` `$`
 *  opened. The closing run is at least as long. `a $$` closes a block, and `$ $$`
 *  or a run with a tab after it does not. */
export const closesMathBlock = (line: string, openerRunLength: number): boolean => {
  const closerRun = MATH_BLOCK_CLOSER.exec(line)?.[1]
  return Boolean(closerRun && closerRun.length >= openerRunLength)
}

// ── Fence and comment state ─────────────────────────────────────

/** Marks the start and end of an Obsidian comment. */
const COMMENT_DELIMITER = "%%"

/** Matches text that opens a comment running past its own line: `%%` first, and
 *  no other `%`, single or doubled. Obsidian reads `%% 50% done`, an inline
 *  `%%note%%` and `100%%` as part of their line, so they hide nothing. Only
 *  spaces and tabs may come before it, because any other space, such as the
 *  full-width U+3000, is text to Obsidian. */
const COMMENT_OPENER = /^[ \t]*%%[^%]*$/

/** Matches everything before a list item's own text: indentation, the list
 *  marker and a checkbox, if any. A marker alone on its line is an empty item. */
const LIST_ITEM_START = /^[ \t]*(?:[-*+]|\d+[.)])(?:[ \t]+(?:\[.\][ \t]+)?|$)/

/** Matches a list marker and the spaces between it and the item's text. With
 *  five or more spaces, the text starts one space past the marker (CommonMark
 *  §5.2, https://spec.commonmark.org/0.31.2/#list-items). */
const LIST_MARKER_AND_PADDING = /^[ \t]*(?:[-*+]|\d+[.)])(?: {1,4}(?! )| |\t|$)/

/** Where a list item's text starts in a line without quote markers, which is the
 *  least indent that keeps a line below it inside the item. Null when the line
 *  is not a list item. */
export const findListItemTextStart = (text: string): number | null => {
  return LIST_MARKER_AND_PADDING.exec(text)?.[0].length ?? null
}

/** Matches a list marker, a heading or `%%` at the start of a line. Like a code
 *  fence or a rule, each ends the list item right above it, with no blank line
 *  between them. */
const LIST_ITEM_END = /^[ \t]*(?:(?:[-*+]|\d+[.)]|#{1,6})(?:[ \t]|$)|%%)/

/** Matches a line indented by four or more columns. Outside a list, Obsidian
 *  opens no comment on one. */
export const DEEP_INDENT = /^(?: {4}| {0,3}\t)/

/** An open comment, as the limits of the quote or list item it is in. A line
 *  belongs to it while its blockquote depth is at least `quoteDepth` and the
 *  line is blank, indented by at least `minIndent` characters, or a lazy
 *  continuation of the list item. */
type OpenComment = Readonly<{ quoteDepth: number; minIndent: number }>

/** Where a list item's text starts, inside how many blockquotes. */
type ItemText = Readonly<{ quoteDepth: number; indent: number }>

/** How far past an item's text a line starts its own block, as CommonMark's
 *  indented code does (§4.4, https://spec.commonmark.org/0.31.2/#indented-code-blocks). */
export const OWN_BLOCK_INDENT = 4

/** What a line-by-line walk carries from one line to the next. A fence and a
 *  comment are never both open, because each treats the other's marker as
 *  plain text. */
export type LineState = Readonly<{
  openFence: OpenFence
  openComment: OpenComment | null
  isListOpen: boolean
  /** Where the last list item line's text starts, while that item stays open. */
  lastItemText: ItemText | null
  isLastLineBlank: boolean
}>

/** The state before a note body's first line. */
export const INITIAL_LINE_STATE: LineState = {
  openFence: null,
  openComment: null,
  isListOpen: false,
  lastItemText: null,
  isLastLineBlank: false,
}

/** What a line is to a reader of headings, tasks or memory entries: part of a
 *  fenced code block (its fence lines included), part of a comment that runs
 *  past its own line, or text to read. */
export type LineKind = "code" | "comment" | "text"

export type LineStep = Readonly<{
  state: LineState
  lineKind: LineKind
  /** Whether the line belongs to a comment opened on a line above it. */
  continuesComment: boolean
}>

/** Matches the spaces and tabs that indent a line. Obsidian reads any other
 *  space, such as U+3000 or U+00A0, as text. */
const LINE_INDENT = /^[ \t]*/

const countIndent = (text: string): number => LINE_INDENT.exec(text)?.[0].length ?? 0

/** Whether a line continues the list item above it without being indented into it.
 *  - CommonMark allows such a lazy continuation line for paragraph continuation
 *    text (§5.1 and §5.2, https://spec.commonmark.org/0.31.2/#lazy-continuation-line).
 *  - Obsidian allows one inside an item's comment too, so a wrapped line there does
 *    not end the comment.
 *  - Obsidian, unlike CommonMark, also reads an unindented quote right below an
 *    item as part of the item. */
const isLazyContinuation = (text: string, state: LineState): boolean => {
  // The rule check keeps the indentation: below a nested item, Obsidian reads a
  // rule indented by a tab as part of the item.
  const endsItem =
    LIST_ITEM_END.test(text) ||
    FENCE_OPEN.test(text.slice(countIndent(text))) ||
    isThematicBreak(text)
  return state.isListOpen && !state.isLastLineBlank && !endsItem
}

/** The comment open after a line inside `openComment`. The first `%%` closes the
 *  comment wherever it stands, and the text after it can open the next one in
 *  the same quote or list item. */
const advanceOpenComment = (line: string, openComment: OpenComment): OpenComment | null => {
  const closeIndex = line.indexOf(COMMENT_DELIMITER)

  if (closeIndex === -1) return openComment
  const textAfterClose = line.slice(closeIndex + COMMENT_DELIMITER.length)
  return COMMENT_OPENER.test(textAfterClose) ? openComment : null
}

/** The comment that a line outside code and comments opens, or null. */
const findOpenedComment = ({
  innerContent,
  listItemStart,
  quoteDepth,
  indent,
  listStaysOpen,
  lastItemText,
}: {
  innerContent: string
  listItemStart: string | undefined
  quoteDepth: number
  indent: number
  listStaysOpen: boolean
  lastItemText: ItemText | null
}): OpenComment | null => {
  if (listItemStart) {
    // One character deeper than the marker, not the marker's width, because a
    // tab counts as one character.
    const itemText = innerContent.slice(listItemStart.length)
    return COMMENT_OPENER.test(itemText) ? { quoteDepth, minIndent: indent + 1 } : null
  }

  if (!COMMENT_OPENER.test(innerContent)) return null
  if (!listStaysOpen) return DEEP_INDENT.test(innerContent) ? null : { quoteDepth, minIndent: 0 }

  // A comment in the last item's text lasts until a line indented less than
  // that text, so a sub-item at that indent stays inside it. Any other comment
  // keeps its own indent as the limit:
  // - one OWN_BLOCK_INDENT or more columns past that text, or in a different
  //   number of quotes, which Obsidian also measures by its own indent;
  // - one indented less than that text. Obsidian uses the text of the nearest
  //   item around it, which this walk does not track.
  const textIndent = lastItemText?.quoteDepth === quoteDepth ? lastItemText.indent : null
  const isInItemText =
    textIndent !== null && indent >= textIndent && indent < textIndent + OWN_BLOCK_INDENT
  return { quoteDepth, minIndent: isInItemText ? textIndent : indent }
}

/** Where the text of a line's own list item starts, or of the last item above it
 *  while that item stays open. */
const findLastItemText = ({
  innerContent,
  listItemStart,
  quoteDepth,
  indent,
  listStaysOpen,
  state,
}: {
  innerContent: string
  listItemStart: string | undefined
  quoteDepth: number
  indent: number
  listStaysOpen: boolean
  state: LineState
}): ItemText | null => {
  const textIndent = listItemStart ? findListItemTextStart(innerContent) : null

  if (textIndent !== null) return { quoteDepth, indent: textIndent }
  const { lastItemText } = state

  if (!listStaysOpen || !lastItemText) return null
  // After a blank line, a line indented less than the item's text is outside
  // the item, though it can still be inside an item above it.
  const closesLastItem =
    state.isLastLineBlank &&
    innerContent.trim() !== "" &&
    lastItemText.quoteDepth === quoteDepth &&
    indent < lastItemText.indent
  return closesLastItem ? null : lastItemText
}

/** Advances the fence and comment state by one line, as Obsidian's metadata
 *  cache reads comments. The answers Obsidian gave are recorded in
 *  obsidian-comment-vectors.json (CONTRIBUTING.md → "Upgrading remark-parse").
 *  - A comment ends with the blockquote or list item it opened in, and the line
 *    that ends it can open a fence or another comment.
 *  - A comment can open right after a list marker. The bullet or task on that
 *    line is still text, and the comment holds the lines indented deeper.
 *  - A list stays open through indented lines, blank lines and lazy continuation
 *    lines (isLazyContinuation). While it is open, an indented `%%` line is taken
 *    to be inside an item. */
export const advanceLineState = (line: string, state: LineState): LineStep => {
  const { openComment } = state

  if (openComment) {
    // Only the quote markers the comment itself is in are stripped. A quote inside
    // a list item's comment (`  > text`) keeps the indent before its own marker,
    // which is what puts it in the item.
    const { depth, innerContent: commentText } = stripBlockquotePrefix(line, openComment.quoteDepth)
    const isCommentTextBlank = commentText.trim() === ""
    const isInItem =
      isCommentTextBlank ||
      countIndent(commentText) >= openComment.minIndent ||
      isLazyContinuation(commentText, state)

    if (depth === openComment.quoteDepth && isInItem) {
      return {
        state: {
          ...state,
          openComment: advanceOpenComment(line, openComment),
          isLastLineBlank: isCommentTextBlank,
        },
        lineKind: "comment",
        continuesComment: true,
      }
    }
  }

  const { openFence, lineIsCode } = advanceFence(line, state.openFence)
  const { depth: quoteDepth, innerContent } = stripBlockquotePrefix(line)
  const indent = countIndent(innerContent)

  // A quote inside a list item (`  > text`) is indented before its marker.
  const isIndented = indent > 0 || countIndent(line) > 0
  const isBlank = innerContent.trim() === ""
  const listStaysOpen =
    state.isListOpen && (isBlank || isIndented || isLazyContinuation(line, state))

  if (lineIsCode) {
    return {
      state: {
        openFence,
        openComment: null,
        isListOpen: listStaysOpen,
        lastItemText: listStaysOpen ? state.lastItemText : null,
        isLastLineBlank: isBlank,
      },
      lineKind: "code",
      continuesComment: false,
    }
  }

  // A spaced rule (`- - -`) starts like a bullet but opens no list.
  const listItemStart = isThematicBreak(innerContent)
    ? undefined
    : LIST_ITEM_START.exec(innerContent)?.[0]
  const openedComment = findOpenedComment({
    innerContent,
    listItemStart,
    quoteDepth,
    indent,
    listStaysOpen,
    lastItemText: state.lastItemText,
  })
  return {
    state: {
      openFence,
      openComment: openedComment,
      isListOpen: Boolean(listItemStart) || listStaysOpen,
      lastItemText: findLastItemText({
        innerContent,
        listItemStart,
        quoteDepth,
        indent,
        listStaysOpen,
        state,
      }),
      isLastLineBlank: isBlank,
    },
    lineKind: openedComment && !listItemStart ? "comment" : "text",
    continuesComment: false,
  }
}

/** The kind of each line of a note's body, from one pass. */
export const findLineKinds = (lines: readonly string[]): LineKind[] => {
  const lineKinds: LineKind[] = []

  // The walk threads the fence and comment state from line to line.
  let state = INITIAL_LINE_STATE

  for (const line of lines) {
    const step = advanceLineState(line, state)
    state = step.state
    lineKinds.push(step.lineKind)
  }
  return lineKinds
}

/** Whether a note shows a sign that a code block is missing its closing fence. The
 *  fences below such a block pair up wrongly, so a block there that looks closed
 *  can hold the note's own text. The signs are:
 *  - a block outside any blockquote is still open at the end of the note. A quoted
 *    block ends with its quote, so it hides nothing below it;
 *  - a block holds a fence of its own character, at least as long as its own, that
 *    has a language tag or follows a list marker. A closing fence has neither, and a
 *    sample that shows such a fence needs a longer fence around it, or one of the
 *    other character. */
export const hasSignOfMissingFence = (lines: readonly string[]): boolean => {
  // The walk threads the fence and comment state from line to line.
  let state = INITIAL_LINE_STATE

  for (const line of lines) {
    const fenceAbove = state.openFence
    state = advanceLineState(line, state).state

    // Lines outside a block are skipped, and so are its own opening and closing
    // fences.
    if (!fenceAbove || !state.openFence) continue

    // The block's own closing fence was skipped above, so a fence here of the same
    // character and quote depth, at least as long, carries a tag or follows a list
    // marker.
    const innerFence = advanceFence(line.replace(LIST_ITEM_START, ""), null).openFence
    const holdsOpeningFence =
      innerFence?.quoteDepth === fenceAbove.quoteDepth &&
      innerFence.delimiter.startsWith(fenceAbove.delimiter)

    if (holdsOpeningFence) return true
  }
  return state.openFence?.quoteDepth === 0
}

// ── Line classification ─────────────────────────────────────────

/** One line tagged with whether it sits in a fenced code block (a fence
 *  delimiter line counts as code — it never bears links or headings). */
type ClassifiedLine = { text: string; inCode: boolean }

/** Walks markdown content line by line, threading fence state via advanceFence
 *  and tagging each line as code or not. Used by link extraction (skips code
 *  lines) and link rewriting (passes code lines through unchanged).
 *
 *  Splits on raw "\n", preserving each line verbatim (including any trailing CR),
 *  so a rewriter that rejoins with "\n" round-trips the content unchanged. A
 *  caller that wants CRLF normalized should splitIntoLines first. */
export const classifyLines = function* (content: string): Generator<ClassifiedLine> {
  // A fenced-code scan is inherently sequential, so this generator threads one
  // mutable open fence across the loop rather than folding line-state pairs.
  let openFence: OpenFence = null
  for (const text of content.split("\n")) {
    const result = advanceFence(text, openFence)
    openFence = result.openFence
    yield { text, inCode: result.lineIsCode }
  }
}
