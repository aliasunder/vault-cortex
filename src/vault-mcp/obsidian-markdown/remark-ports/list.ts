/*
 * (The MIT License)
 *
 * Copyright (c) Titus Wormer <tituswormer@gmail.com>
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 *
 * A TypeScript port of remark-parse 8.0.3 `lib/tokenize/list.js`. Changes:
 * - A task marker is `[` + any one character + `]`, not only a space, `x`,
 *   `X` or a tab, because Obsidian 1.14.4 strips `[/]`, `[?]`, `[✓]` and
 *   the like from an item before reading its content (a fence that follows
 *   such a marker is a code block, not text).
 * - `String.prototype.trim` and `String.prototype.repeat` replace the `trim`
 *   and `repeat-string` packages, and a character test (`isAsciiDigit`,
 *   exported for the Obsidian tokenizers) replaces `is-decimal`.
 * - The pedantic list-item path is dropped, because the parser never runs in
 *   pedantic mode.
 * - The bullet rule is written once: the per-line scan reads a line's bullet
 *   through the same `readBulletMarker` as the list's opening check, where
 *   upstream repeats the rule inline.
 * - A kept line is appended to its item's and the list's lines in place,
 *   where upstream copies both arrays for every line.
 */

import { getIndentation } from "./get-indentation.js"
import { interrupt } from "./interrupt.js"
import { removeIndentation } from "./remove-indentation.js"
import type {
  Eat,
  ParsedNode,
  RemarkParserMembers,
  SourcePoint,
  TokenizerResult,
} from "../remark-parse-types.js"

const ASTERISK = "*"
const PLUS_SIGN = "+"
const DASH = "-"
const DOT = "."
const SPACE = " "
const LINE_FEED = "\n"
const TAB = "\t"
const RIGHT_PARENTHESIS = ")"
const LOWERCASE_X = "x"
const TAB_SIZE = 4

/** Matches one whitespace character, including the Unicode whitespace in JavaScript's `\s`. */
const WHITESPACE_RE = /\s/
/** Matches a task marker at the start of an item's content: any one
 *  character between the brackets, then a space or tab. */
const TASK_ITEM_RE = /^\[(.)\][ \t]/
/** Matches an item's bullet: indent, marker, the spacing after it (one to
 *  four spaces not followed by a fifth, one space, a tab, or nothing), and
 *  the rest of the first line. */
const BULLET_RE = /^([ \t]*)([*+-]|\d+[.)])( {1,4}(?! )| |\t|$|(?=\n))([^\n]*)/

/** Whether a list item is spread (loose): true when anything but whitespace
 *  follows a blank line (`\n\n`) in its content, the test remark-parse makes
 *  with `/\n\n(?!\s*$)/`. The loop replaces that regex, which rescans
 *  trailing blank lines once for each of them. */
const hasContentAfterBlankLine = (content: string): boolean => {
  const blankLineIndex = content.indexOf("\n\n")

  if (blankLineIndex === -1) return false

  // Only the first blank line needs checking: text after a later one also
  // follows the first.
  for (let index = blankLineIndex + 2; index < content.length; index += 1) {
    if (!WHITESPACE_RE.test(content.charAt(index))) return true
  }

  return false
}

export const isAsciiDigit = (character: string): boolean => character >= "0" && character <= "9"

type ListItemLines = {
  value: string[]
  /** The column the item's content starts at, after its bullet. A later line
   *  indented this far continues the item. */
  contentColumn: number
  /** Blank separators consumed after this item, outside its parsed content. */
  trail: string[]
}

type LineScan = {
  /** The index of the line's line feed, or the end of `value`. */
  lineEnd: number
  columnReached: number
  /** Where the item's content starts after a bullet, or the line's start
   *  when the line has none. */
  contentStart: number
  currentMarker: string | null
  indented: boolean
}

// eslint-disable-next-line complexity -- this function is over the limit; split it before adding a branch
export const list = function (
  this: RemarkParserMembers,
  eat: Eat,
  value: string,
  silent?: boolean,
): TokenizerResult {
  // The Obsidian parser runs remark in CommonMark mode, so this is always
  // true. The `!commonmark` branches are upstream's, kept so the port reads
  // against its source.
  const commonmark = this.options.commonmark
  const tokenizers = this.blockTokenizers
  const interruptors = this.interruptList
  const length = value.length
  // The end of the first line's indent, where its bullet marker starts.
  let indentEnd = 0

  while (indentEnd < length) {
    const character = value.charAt(indentEnd)

    if (character !== TAB && character !== SPACE) break

    indentEnd += 1
  }

  const bulletMarker = readBulletMarker(value, indentEnd, commonmark)

  if (!bulletMarker) return undefined

  const { ordered, marker, start, digits, markerIndex } = bulletMarker

  // In silent mode the question is whether this list may interrupt a
  // paragraph, and `2. here` may not, because the list does not start at 1
  if (silent && ordered && digits !== "1") return undefined

  const afterMarker = value.charAt(markerIndex + 1)

  if (
    afterMarker !== SPACE &&
    afterMarker !== TAB &&
    afterMarker !== LINE_FEED &&
    afterMarker !== ""
  ) {
    return undefined
  }

  if (silent) return true

  // The loop below threads line-by-line scanning state (the index into
  // `value`, the item being filled, pending blank lines), so these are
  // mutable parser state, as in the upstream file.
  let index = 0
  const items: ListItemLines[] = []
  const listLines: string[] = []

  // Blank lines join the list only when a continuation or another item follows.
  let pendingBlankLines: string[] = []
  let item: ListItemLines | null = null
  let spread = false
  let empty = false

  while (index < length) {
    const startIndex = index
    const scan = scanItemLine(value, index, item, commonmark)
    const { lineEnd, currentMarker, indented } = scan
    const prefixed = Boolean(currentMarker)

    if (currentMarker && marker !== currentMarker) break

    index = scan.contentStart

    const line = value.slice(startIndex, lineEnd)
    const content = value.slice(index, lineEnd)

    if (currentMarker === ASTERISK || currentMarker === DASH) {
      if (tokenizers.thematicBreak?.call(this, eat, line, true)) break
    }

    const previousEmpty = empty

    empty = !prefixed && !content.trim().length
    // Every branch below either ends the list or moves on to the next line. In order, the line
    // is an indented continuation, a new item, a blank line, or a lazy continuation or list end.
    index = lineEnd + 1

    if (indented && item) {
      appendLines(item.value, pendingBlankLines, line)
      appendLines(listLines, pendingBlankLines, line)
      pendingBlankLines = []
      continue
    }

    if (prefixed) {
      if (pendingBlankLines.length !== 0 && item) {
        spread = true
        // The empty entry ends the previous item's text with the line break
        // after its last line; the blank lines after it become its trail.
        item.value.push("")
        item.trail = [...pendingBlankLines]
      }

      item = { value: [line], contentColumn: scan.columnReached, trail: [] }
      items.push(item)
      appendLines(listLines, pendingBlankLines, line)
      pendingBlankLines = []
      continue
    }

    if (empty) {
      if (previousEmpty && !commonmark) break

      pendingBlankLines.push(line)
      continue
    }

    if (previousEmpty) break
    if (interrupt(interruptors, tokenizers, this, [eat, line, true])) break
    if (!item) break

    appendLines(item.value, pendingBlankLines, line)
    appendLines(listLines, pendingBlankLines, line)
    pendingBlankLines = []
  }

  // reset gives the list node the position of all its lines, then moves the
  // parser back to their start, so each item below is eaten and positioned
  // on its own.
  const node = eat(listLines.join(LINE_FEED)).reset({
    type: "list",
    ordered,
    start,
    spread,
    children: [],
  })
  const exitList = this.enterList()
  const exitBlock = this.enterBlock()

  items.forEach((listItem, itemIndex) => {
    const itemText = listItem.value.join(LINE_FEED)
    const now = eat.now()

    eat(itemText)(tokenizeListItem(this, itemText, now), node)

    const trail = listItem.trail.join(LINE_FEED)

    // The items' text, their trails and the line feed after every item but
    // the last add up to the list's text, so the parser ends where the list does.
    eat(itemIndex === items.length - 1 ? trail : trail + LINE_FEED)
  })

  exitList()
  exitBlock()

  return node
}

/** Appends a line to `lines`, after the blank lines that waited for it. One
 *  `push` per line, because spreading a very long run of blank lines into a
 *  single `push` overflows the stack. */
const appendLines = (lines: string[], blankLines: ReadonlyArray<string>, line: string): void => {
  for (const blankLine of blankLines) lines.push(blankLine)

  lines.push(line)
}

type BulletMarker = {
  ordered: boolean
  marker: string
  start: number | null
  /** The number as written, so `01` and `1` stay distinct. */
  digits: string
  /** The index of the marker character (`-`, `.`, `)`). */
  markerIndex: number
}

/** Reads the bullet at `index`, which is a `*`, `+` or `-`, or digits
 *  followed by `.` (or by `)` in CommonMark mode). */
const readBulletMarker = (
  value: string,
  index: number,
  commonmark: boolean,
): BulletMarker | null => {
  const character = value.charAt(index)

  if (character === ASTERISK || character === PLUS_SIGN || character === DASH) {
    return { ordered: false, marker: character, start: null, digits: "", markerIndex: index }
  }

  const digits = readDigits(value, index)
  const markerIndex = index + digits.length
  const afterDigits = value.charAt(markerIndex)
  const isOrderedMarker = afterDigits === DOT || (commonmark && afterDigits === RIGHT_PARENTHESIS)

  if (!digits || !isOrderedMarker) return null

  return { ordered: true, marker: afterDigits, start: parseInt(digits, 10), digits, markerIndex }
}

const readDigits = (value: string, fromIndex: number): string => {
  // The scan collects the run of digits at `fromIndex`, so the counter is
  // mutable parser state.
  let index = fromIndex

  while (index < value.length && isAsciiDigit(value.charAt(index))) index += 1

  return value.slice(fromIndex, index)
}

/** Reads one line of a list: its indent, whether it carries a bullet, and
 *  where its content starts. */
const scanItemLine = (
  value: string,
  lineStart: number,
  item: ListItemLines | null,
  commonmark: boolean,
  // eslint-disable-next-line complexity -- this function is over the limit; split it before adding a branch
): LineScan => {
  const length = value.length
  const lineFeedIndex = value.indexOf(LINE_FEED, lineStart)
  const lineEnd = lineFeedIndex === -1 ? length : lineFeedIndex
  // The scan threads the index into the line and the column it reached, so
  // both are mutable parser state.
  let index = lineStart
  let size = 0

  while (index < length) {
    const character = value.charAt(index)

    if (character === TAB) {
      size += TAB_SIZE - (size % TAB_SIZE)
    } else if (character === SPACE) {
      size += 1
    } else {
      break
    }

    index += 1
  }

  const indentedByItem = Boolean(item && size >= item.contentColumn)
  let currentMarker: string | null = null

  if (!indentedByItem) {
    const bullet = readBulletMarker(value, index, commonmark)

    if (bullet) {
      const markerWidth = bullet.markerIndex + 1 - index

      currentMarker = bullet.marker
      index += markerWidth
      size += markerWidth

      const character = value.charAt(index)

      if (character === TAB) {
        size += TAB_SIZE - (size % TAB_SIZE)
        index += 1
      } else if (character === SPACE) {
        const end = index + TAB_SIZE

        while (index < end && value.charAt(index) === SPACE) {
          index += 1
          size += 1
        }

        // Five or more spaces after the marker are one space of bullet
        // spacing and then indented code, so the scan keeps only the first
        if (index === end && value.charAt(index) === SPACE) {
          index -= TAB_SIZE - 1
          size -= TAB_SIZE - 1
        }
      } else if (character !== LINE_FEED && character !== "") {
        currentMarker = null
      }
    }
  }

  if (currentMarker) {
    return {
      lineEnd,
      columnReached: size,
      contentStart: index,
      currentMarker,
      indented: indentedByItem,
    }
  }

  // `size` now includes a marker that turned out not to be a bullet (`**`,
  // `1.x`), as upstream's does. Under an item whose bullet ends its line (`-`
  // alone, content column 1), such a line therefore counts as indented.
  const indentedByColumns = Boolean(
    commonmark && item && (size >= item.contentColumn || size > TAB_SIZE),
  )
  const indented = indentedByItem || indentedByColumns
  const indentedByLeadingSpace = !commonmark && !indentedByItem && value.charAt(lineStart) === SPACE

  // A line without a bullet is handed back from its own start, so the
  // advance past a marker that was not a bullet is discarded
  return {
    lineEnd,
    columnReached: size,
    contentStart: lineStart,
    currentMarker,
    indented: indented || indentedByLeadingSpace,
  }
}

const tokenizeListItem = (
  parser: RemarkParserMembers,
  value: string,
  position: SourcePoint,
): ParsedNode => {
  const offsets = parser.offset
  const withoutBullet = removeListItemBullet(parser, value, position)
  const task = parser.options.gfm ? TASK_ITEM_RE.exec(withoutBullet) : null
  const taskMarker = task ? task[0] : ""
  const taskCharacter = task?.[1]

  // Nested tokenizeBlock keeps source coordinates; offsets restore the stripped marker widths.
  if (taskMarker) offsets[position.line] = (offsets[position.line] ?? 0) + taskMarker.length

  const content = withoutBullet.slice(taskMarker.length)

  return {
    type: "listItem",
    spread: hasContentAfterBlankLine(content),
    checked: taskCharacter ? taskCharacter.toLowerCase() === LOWERCASE_X : null,
    children: parser.tokenizeBlock(content, position),
  }
}

/** Strips the bullet from an item's first line and the matching indent from
 *  the lines below, recording what was removed in the parser's offset table. */
const removeListItemBullet = (
  parser: RemarkParserMembers,
  value: string,
  position: SourcePoint,
): string => {
  const offsets = parser.offset
  const bulletMatch = BULLET_RE.exec(value)

  // The list tokenizer hands over only lines it read a bullet from
  if (!bulletMatch) throw new Error("list item has no bullet")

  const [bulletText, bulletIndent = "", markerText = "", bulletSpacing = "", firstLineRest = ""] =
    bulletMatch
  const bullet = bulletIndent + markerText + bulletSpacing
  // Copied unchanged from remark's normalListItem (lib/tokenize/list.js): a
  // dot-numbered item below 10 whose bullet has an odd length (`1. `) is
  // widened by one space, so its later lines may indent one column more.
  // `Number` reads `1.` but not `1)` or `-`, so only dot-marked items widen.
  // Obsidian agrees.
  const widenedMarker =
    Number(markerText) < 10 && bullet.length % 2 === 1 ? SPACE + markerText : markerText

  // Spaces stand in for the bullet so that removeIndentation takes the
  // matching indent off the lines below
  const bulletAsSpaces = bulletIndent + SPACE.repeat(widenedMarker.length) + bulletSpacing
  const replaced = bulletAsSpaces + firstLineRest + value.slice(bulletText.length)
  const lines = replaced.split(LINE_FEED)
  const trimmedLines = removeIndentation(replaced, getIndentation(bulletAsSpaces).indent).split(
    LINE_FEED,
  )

  // The first line gets its own text back, since those spaces are not part
  // of it
  const contentLines = trimmedLines.map((trimmedLine, lineIndex) =>
    lineIndex === 0 ? firstLineRest : trimmedLine,
  )

  offsets[position.line] = (offsets[position.line] ?? 0) + bullet.length

  lines.forEach((line, lineIndex) => {
    if (lineIndex === 0) return

    const trimmedLine = contentLines[lineIndex] ?? ""
    const offsetLine = position.line + lineIndex

    offsets[offsetLine] = (offsets[offsetLine] ?? 0) + line.length - trimmedLine.length
  })

  return contentLines.join(LINE_FEED)
}
