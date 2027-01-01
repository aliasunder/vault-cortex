import Database from "better-sqlite3"
import { sanitizeFtsQuery, sanitizeFtsQueryAnyTerm } from "./fts-query.js"

/** A note or a file's search row over this size gets its snippet from buildLargeTextSnippet,
 *  because the cost of FTS5's snippet() grows with the square of how often the query's words occur
 *  in the text. Near this size, both cost about the same for a question with one common word in it.
 *  The deep parts of files, most of which are larger, always do. */
export const LARGE_TEXT_BYTES = 32 * 1024

/** Small enough that a part full of the query's words takes tens of milliseconds at most, and far
 *  longer than the longest snippet, which is 64 words. */
const SNIPPET_PART_CHARACTERS = 8_192

/** Matches a text up to its last character that is part of no word. Letters, digits, private-use
 *  characters and the marks on letters form words, as in the tokenizer of the keyword tables. Half
 *  of a surrogate pair counts as part of a word too, so a cut after the match never splits one. */
const UP_TO_LAST_WORD_BREAK_RE = /^.*[^\p{L}\p{N}\p{M}\p{Co}\p{Cs}]/su

/** Matches the second half of a surrogate pair, which a cut in front of it would split. */
const LOW_SURROGATE_RE = /^[\uDC00-\uDFFF]/

/** Where the part that begins at `start` ends: after the last line break in its second half, else
 *  after the last space there, else between the last two words there, else at the full length
 *  without splitting a character. */
const findPartEnd = (text: string, start: number): number => {
  const maxEnd = start + SNIPPET_PART_CHARACTERS

  if (maxEnd >= text.length) return text.length

  const secondHalfStart = start + SNIPPET_PART_CHARACTERS / 2
  const secondHalf = text.slice(secondHalfStart, maxEnd)
  const lastLineBreak = secondHalf.lastIndexOf("\n")

  if (lastLineBreak !== -1) return secondHalfStart + lastLineBreak + 1

  // Before a word break, because the search takes a term such as vault-cortex as one phrase
  const lastSpace = secondHalf.lastIndexOf(" ")

  if (lastSpace !== -1) return secondHalfStart + lastSpace + 1

  const upToLastWordBreak = UP_TO_LAST_WORD_BREAK_RE.exec(secondHalf)?.[0]

  if (upToLastWordBreak) return secondHalfStart + upToLastWordBreak.length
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

/** The snippet of one part. Parts are numbered from 1, in the order of the text. */
type PartSnippetRow = { part_number: number; snippet: string }

/** A snippet of a large text, in time that grows with its size and not with the square of it.
 *  - The text's parts go into a keyword table of their own, in memory, with the tokenizer of the
 *    index's keyword tables, and the snippet comes from the part that matches the query best.
 *  - A part that satisfies closeMatchQuery comes before any other.
 *  - Any content word of the query can match, because the words can lie in different parts. A query
 *    of common words alone has none, so there all of them must match.
 *  - With no match in the text, as for a note found by its title, it is the start of the text. */
export const buildLargeTextSnippet = (params: {
  text: string
  query: string
  snippetTokens: number
  /** An FTS5 query that finds the query's words close together. */
  closeMatchQuery?: string | undefined
}): string => {
  const { text, query, snippetTokens, closeMatchQuery } = params
  const parts = splitIntoParts(text)
  const partsDb = new Database(":memory:")

  try {
    partsDb.exec("CREATE VIRTUAL TABLE parts USING fts5(text, tokenize='porter unicode61')")
    const insertPartStmt = partsDb.prepare<[string]>("INSERT INTO parts (text) VALUES (?)")
    partsDb.transaction(() => {
      for (const part of parts) insertPartStmt.run(part)
    })()

    const bestPartStmt = partsDb.prepare<[number, string], PartSnippetRow>(
      `SELECT rowid AS part_number, snippet(parts, 0, '', '', '...', ?) AS snippet
       FROM parts WHERE parts MATCH ?
       ORDER BY rank, rowid LIMIT 1`,
    )
    const openingStmt = partsDb.prepare<[number], PartSnippetRow>(
      `SELECT rowid AS part_number, snippet(parts, 0, '', '', '...', ?) AS snippet
       FROM parts WHERE rowid = 1`,
    )

    const closeMatchRow = closeMatchQuery
      ? bestPartStmt.get(snippetTokens, closeMatchQuery)
      : undefined
    const snippetRow =
      closeMatchRow ??
      bestPartStmt.get(snippetTokens, sanitizeFtsQueryAnyTerm(query)) ??
      bestPartStmt.get(snippetTokens, sanitizeFtsQuery(query)) ??
      openingStmt.get(snippetTokens)

    if (!snippetRow) return ""

    // snippet() sees one part, so it gives no "..." where the snippet reaches the part's edge and
    // the text goes on
    const { part_number: partNumber, snippet } = snippetRow
    const leadingMark = partNumber > 1 && !snippet.startsWith("...") ? "..." : ""
    const trailingMark = partNumber < parts.length && !snippet.endsWith("...") ? "..." : ""
    return `${leadingMark}${snippet}${trailingMark}`
  } finally {
    partsDb.close()
  }
}
