import Database from "better-sqlite3"
import { sanitizeFtsQuery, sanitizeFtsQueryAnyTerm } from "./fts-query.js"

/** A text over this size gets its snippet from buildLargeTextSnippet, because the cost of FTS5's
 *  snippet() grows with the square of how often the query's words occur in the text. Near this size,
 *  both cost about the same for a question with one common word in it. */
export const LARGE_TEXT_BYTES = 32 * 1024

/** Small enough that a part full of the query's words takes tens of milliseconds at most, and far
 *  longer than the longest snippet, which is 64 words. */
const SNIPPET_PART_CHARACTERS = 8_192

const LOW_SURROGATE_RE = /^[\uDC00-\uDFFF]/

/** Where the part that begins at `start` ends: after the last line break in its second half, else
 *  after the last space there, else at the full length without splitting a character. */
const findPartEnd = (text: string, start: number): number => {
  const maxEnd = start + SNIPPET_PART_CHARACTERS

  if (maxEnd >= text.length) return text.length

  const secondHalfStart = start + SNIPPET_PART_CHARACTERS / 2
  const secondHalf = text.slice(secondHalfStart, maxEnd)
  const lastLineBreak = secondHalf.lastIndexOf("\n")

  if (lastLineBreak !== -1) return secondHalfStart + lastLineBreak + 1

  const lastSpace = secondHalf.lastIndexOf(" ")

  if (lastSpace !== -1) return secondHalfStart + lastSpace + 1
  return LOW_SURROGATE_RE.test(text.charAt(maxEnd)) ? maxEnd - 1 : maxEnd
}

const splitIntoParts = (text: string): string[] => {
  const parts: string[] = []
  // Moves to the end of each part, so each part starts where the one before it ended
  let start = 0
  while (start < text.length) {
    const end = findPartEnd(text, start)
    parts.push(text.slice(start, end))
    start = end
  }
  return parts
}

/** A snippet of a large text, in time that grows with its size and not with the square of it.
 *  - The text's parts go into a keyword table of their own, in memory, with the tokenizer of the
 *    index's keyword tables, and the snippet comes from the part that matches the query best.
 *  - Any content word of the query can match, because the words can lie in different parts. A query
 *    of common words alone has none, so there all of them must match.
 *  - With no match in the text, as for a note found by its title, it is the start of the text. */
export const buildLargeTextSnippet = (params: {
  text: string
  query: string
  snippetTokens: number
}): string => {
  const { text, query, snippetTokens } = params
  const partsDb = new Database(":memory:")

  try {
    partsDb.exec("CREATE VIRTUAL TABLE parts USING fts5(text, tokenize='porter unicode61')")
    const insertPartStmt = partsDb.prepare<[string]>("INSERT INTO parts (text) VALUES (?)")
    partsDb.transaction(() => {
      for (const part of splitIntoParts(text)) insertPartStmt.run(part)
    })()

    const bestPartStmt = partsDb.prepare<[number, string], { snippet: string }>(
      `SELECT snippet(parts, 0, '', '', '...', ?) AS snippet
       FROM parts WHERE parts MATCH ?
       ORDER BY rank, rowid LIMIT 1`,
    )
    const openingStmt = partsDb.prepare<[number], { snippet: string }>(
      "SELECT snippet(parts, 0, '', '', '...', ?) AS snippet FROM parts WHERE rowid = 1",
    )

    const snippetRow =
      bestPartStmt.get(snippetTokens, sanitizeFtsQueryAnyTerm(query)) ??
      bestPartStmt.get(snippetTokens, sanitizeFtsQuery(query)) ??
      openingStmt.get(snippetTokens)
    return snippetRow?.snippet ?? ""
  } finally {
    partsDb.close()
  }
}
