/** One replacement in a text: the characters from `start` up to `end`, offsets
 *  in the text before any edit, become `replacement`. */
export type TextEdit = Readonly<{ start: number; end: number; replacement: string }>

/** Applies edits to a text, in any order. The edits must not overlap. */
export const applyTextEdits = (text: string, edits: readonly TextEdit[]): string => {
  if (edits.length === 0) return text
  const orderedEdits = edits.toSorted((left, right) => left.start - right.start)

  // Splice replacements left-to-right; the cursor state is sequential, so a
  // plain loop.
  let result = ""
  let cursor = 0
  for (const edit of orderedEdits) {
    result += text.slice(cursor, edit.start) + edit.replacement
    cursor = edit.end
  }
  return result + text.slice(cursor)
}
