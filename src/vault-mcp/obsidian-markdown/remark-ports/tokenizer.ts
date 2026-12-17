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
 * A TypeScript port of remark-parse 8.0.3 `lib/tokenizer.js`. Changes:
 * - `reset` and `test` put back the string that was there before the eat.
 *   Upstream joins the eaten text and the text after it into a new string,
 *   which the next `slice` has to copy whole, so every list, table and table
 *   row costs as much as the rest of the document. The saved string is the
 *   same text only while nothing else is eaten through the same `eat` in
 *   between, so a caller must chain the two calls directly, as in
 *   `eat(subvalue).reset(node)`. Every caller in remark-parse 8.0.3 and in
 *   this folder does.
 * - `reset.test`, which no tokenizer calls, is dropped.
 *
 * Two parts never act in this parser and are kept so the port reads against
 * its source: the `onlyAtStart`, `notInList` and `notInBlock` checks, which no
 * tokenizer here asks for, and the merging of quotes, which CommonMark mode
 * turns off.
 */

import type {
  Eat,
  EatenNodeAdder,
  ParsedNode,
  RemarkParserMembers,
  SourcePoint,
  SourcePosition,
  Tokenizer,
  TokenizeText,
} from "../remark-parse-types.js"

const LINE_FEED = "\n"

/** Creates the parser's `tokenizeBlock` or `tokenizeInline`. */
export const createTokenizer = (type: "block" | "inline"): TokenizeText => {
  return function (value, location) {
    const offset = this.offset
    const tokens: ParsedNode[] = []
    const methods = type === "block" ? this.blockMethods : this.inlineMethods
    const tokenizers = type === "block" ? this.blockTokenizers : this.inlineTokenizers
    // Every eat shortens the text left to read and moves the position past
    // what it took, so all three are mutable parser state
    let remaining = value
    let { line, column } = location

    if (!value) return tokens

    /** Moves the line and column past `subvalue`. */
    const updatePosition = (subvalue: string): void => {
      // The scan steps from line feed to line feed, so both are mutable
      let lastIndex = -1
      let index = subvalue.indexOf(LINE_FEED)

      while (index !== -1) {
        line += 1
        lastIndex = index
        index = subvalue.indexOf(LINE_FEED, index + 1)
      }

      column = lastIndex === -1 ? column + subvalue.length : subvalue.length - lastIndex

      const lineOffset = offset[line]

      if (lineOffset === undefined) return

      // `lineOffset` is the width of the prefix stripped from this line:
      // - on a line the text moved onto, the column was counted without it,
      //   so it is added;
      // - on the line already being read, a column still inside the prefix
      //   moves past it.
      if (lastIndex !== -1) {
        column += lineOffset
      } else if (column <= lineOffset) {
        column = lineOffset + 1
      }
    }

    /** Called before an eat. The function it returns is called after it, and
     *  gives the content column of each line the eat moved onto. */
    const getOffset = (): (() => number[]) => {
      const firstLine = line + 1

      return () => {
        const indentation: number[] = []

        for (let eatenLine = firstLine; eatenLine <= line; eatenLine += 1) {
          indentation.push((offset[eatenLine] ?? 0) + 1)
        }

        return indentation
      }
    }

    const now = (): SourcePoint => {
      const point = { line, column }

      return { ...point, offset: this.toOffset(point) }
    }

    const validateEat = (subvalue: string): void => {
      if (remaining.startsWith(subvalue)) return

      this.file.fail(
        new Error("Incorrectly eaten value: please report this warning on https://git.io/vg5Ft"),
        now(),
      )
    }

    /** Called before an eat. The function it returns is called after it, and
     *  gives the node the position of the eaten text. */
    const position = (): ((node: ParsedNode, indent?: number[]) => void) => {
      const before = now()

      return (node, indent = []) => {
        const previous = node.position
        const start = previous ? previous.start : before
        const earlierIndent = previous ? getEarlierIndent(previous, before) : []

        node.position = { start, end: now(), indent: [...earlierIndent, ...indent] }
      }
    }

    /** The indents of the lines a node already held when it was merged with
     *  the text at `before`, then of the lines between the two, which no eat
     *  recorded, and last the column of `before` itself, for the line the new
     *  text starts on. */
    const getEarlierIndent = (previous: SourcePosition, before: SourcePoint): number[] => {
      const combined = [...(previous.indent ?? [])]

      if (previous.end.line >= before.line) return combined

      for (let between = previous.end.line + 1; between < before.line; between += 1) {
        combined.push((offset[between] ?? 0) + 1)
      }

      combined.push(before.column)

      return combined
    }

    /** Adds the node to its parent, or to the top level, merging it into the
     *  node before it where the two are one run of text or one quote. */
    const add = (node: ParsedNode, parent: ParsedNode | undefined): ParsedNode => {
      const children = parent ? parent.children : tokens

      if (!children) throw new Error("a parent node has no children list")

      const previous = children.at(-1)
      const merged = previous && mergeIntoPrevious(previous, node, this)

      if (!merged) children.push(node)
      if (this.atStart && tokens.length !== 0) this.exitStart()

      return merged ? previous : node
    }

    const eat: Eat = Object.assign(
      (subvalue: string): EatenNodeAdder => {
        const getIndent = getOffset()
        const setPosition = position()
        const current = now()
        const remainingBefore = remaining

        validateEat(subvalue)

        remaining = remaining.slice(subvalue.length)

        updatePosition(subvalue)

        const indent = getIndent()

        const restore = (): void => {
          line = current.line
          column = current.column
          remaining = remainingBefore
        }

        const apply = (node: ParsedNode, parent?: ParsedNode): ParsedNode => {
          // Set before `add`, which compares positions when it merges text, and
          // again after, so that a node the text merged into ends where the
          // text does
          setPosition(node)

          const added = add(node, parent)

          setPosition(added, indent)

          return added
        }

        // Attaches the node like `apply`, then goes back to before the eat,
        // for a node whose children are eaten from the same text (a list, a
        // table)
        const reset = (node: ParsedNode, parent?: ParsedNode): ParsedNode => {
          const added = apply(node, parent)

          restore()

          return added
        }

        const test = (): SourcePosition => {
          const tested = { start: current, end: now(), indent: [] }

          restore()

          return tested
        }

        return Object.assign(apply, { reset, test })
      },
      { now, file: this.file },
    )

    // Nothing is eaten yet; this moves the start past a prefix stripped from
    // the first line
    updatePosition("")

    // Each pass offers the text left to every tokenizer in turn, until one
    // eats some of it
    while (remaining) {
      const lengthBefore = remaining.length

      for (const name of methods) {
        const method = tokenizers[name]

        if (!method || !mayRun(method, this)) continue

        method.call(this, eat, remaining)

        if (remaining.length !== lengthBefore) break
      }

      if (remaining.length === lengthBefore) {
        this.file.fail(new Error("Infinite loop"), now())
      }
    }

    this.eof = now()

    return tokens
  }
}

/** False when the parser is in a state the tokenizer opts out of. */
const mayRun = (method: Tokenizer, parser: RemarkParserMembers): boolean => {
  return (
    (!method.onlyAtStart || parser.atStart) &&
    (!method.notInList || !parser.inList) &&
    (!method.notInBlock || !parser.inBlock) &&
    (!method.notInLink || !parser.inLink)
  )
}

/** Merges `node` into `previous` when both are text, or both are quotes
 *  outside CommonMark and GFM mode, and returns whether it did. */
const mergeIntoPrevious = (
  previous: ParsedNode,
  node: ParsedNode,
  parser: RemarkParserMembers,
): boolean => {
  if (node.type !== previous.type || !mergeable(previous) || !mergeable(node)) return false

  if (node.type === "text") {
    previous.value = (previous.value ?? "") + (node.value ?? "")
    return true
  }

  if (node.type !== "blockquote" || parser.options.commonmark || parser.options.gfm) return false

  previous.children = [...(previous.children ?? []), ...(node.children ?? [])]
  return true
}

/** A text node on one line may merge only when its value is as long as its
 *  source, which a decoded entity's is not. */
const mergeable = (node: ParsedNode): boolean => {
  if (node.type !== "text" || !node.position) return true

  const { start, end } = node.position

  return start.line !== end.line || end.column - start.column === node.value?.length
}
