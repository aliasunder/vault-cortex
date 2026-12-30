/** One replacement in a text: the characters from `start` up to `end`, offsets
 *  in the text before any edit, become `replacement`. */
export type TextEdit = Readonly<{ start: number; end: number; replacement: string }>

/** Applies edits to a text, in any order. The edits must not overlap. */
export const applyTextEdits = (text: string, edits: readonly TextEdit[]): string => {
  if (edits.length === 0) return text
  const orderedEdits = edits.toSorted((left, right) => left.start - right.start)

  // Splice replacements left-to-right; the cursor state is sequential, so a
  // plain loop. The pieces are joined once at the end, because V8 keeps a text
  // built with `+=` as a chain of its pieces, which takes many times the memory
  // of the text when there are many edits.
  const pieces: string[] = []
  let cursor = 0
  for (const edit of orderedEdits) {
    pieces.push(text.slice(cursor, edit.start), edit.replacement)
    cursor = edit.end
  }
  return [...pieces, text.slice(cursor)].join("")
}
