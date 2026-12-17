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
 * - A node's `position.indent`, the content column of each line the node
 *   continues on, is dropped, because nothing reads it.
 * - The `onlyAtStart`, `notInList` and `notInBlock` checks are dropped,
 *   because no tokenizer in remark-parse 8.0.3 or in this parser sets them.
 *   The call to `exitStart`, whose flag only `onlyAtStart` reads, goes too.
 * - The merging of neighbouring quotes is dropped, because upstream does it
 *   only with CommonMark and GFM both off, and this parser turns both on.
 */

import type {
  Eat,
  EatenNodeAdder,
  ParsedNode,
  SourcePoint,
  SourcePosition,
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
    const position = (): ((node: ParsedNode) => void) => {
      const before = now()

      return (node) => {
        // A node the eaten text merged into keeps the start it had
        const start = node.position?.start ?? before

        node.position = { start, end: now() }
      }
    }

    /** Adds the node to its parent, or to the top level, merging it into the
     *  node before it where the two are one run of text. */
    const add = (node: ParsedNode, parent: ParsedNode | undefined): ParsedNode => {
      const children = parent ? parent.children : tokens

      if (!children) throw new Error("a parent node has no children list")

      const previous = children.at(-1)

      if (previous && mergeText(previous, node)) return previous

      children.push(node)

      return node
    }

    const eat: Eat = Object.assign(
      (subvalue: string): EatenNodeAdder => {
        const setPosition = position()
        const current = now()
        const remainingBefore = remaining

        validateEat(subvalue)

        remaining = remaining.slice(subvalue.length)

        updatePosition(subvalue)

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

          setPosition(added)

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
          const tested = { start: current, end: now() }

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
        const barredInsideLink = method?.notInLink && this.inLink

        if (!method || barredInsideLink) continue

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

/** Merges `node` into `previous` when both are mergeable text, and returns
 *  whether it did. */
const mergeText = (previous: ParsedNode, node: ParsedNode): boolean => {
  const bothText = previous.type === "text" && node.type === "text"

  if (!bothText || !mergeable(previous) || !mergeable(node)) return false

  previous.value = (previous.value ?? "") + (node.value ?? "")

  return true
}

/** A text node on one line may merge only when its value is as long as its
 *  source, which a decoded entity's is not. */
const mergeable = (text: ParsedNode): boolean => {
  // Every eaten node has a position; the check narrows the optional field
  if (!text.position) return true

  const { start, end } = text.position

  return start.line !== end.line || end.column - start.column === text.value?.length
}
