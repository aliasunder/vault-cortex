import { createTextJoiner } from "./batched-text.js"

/** The first combining mark; no character below it is one. */
const FIRST_COMBINING_MARK = 0x300

const mayBeMarkAt = (text: string, position: number): boolean => {
  return text.charCodeAt(position) >= FIRST_COMBINING_MARK
}

/** Whether a text may hold a run of 31 combining marks. False means it holds
 *  none. It reads one character in 31, because a run that long covers one of
 *  the positions tested here and also the character 15 before or after it. A
 *  search for \p{M} reads every character, which is most of the time a move
 *  spends folding the notes of a vault. */
const mayHoldLongMarkRun = (text: string): boolean => {
  for (let position = 30; position < text.length; position += 31) {
    const isLongRunPossible =
      mayBeMarkAt(text, position) &&
      (mayBeMarkAt(text, position - 15) || mayBeMarkAt(text, position + 15))

    if (isLongRunPossible) return true
  }
  return false
}

/** Matches a run of combining marks, up to the 30 that Unicode's Stream-Safe
 *  Text Format allows (https://www.unicode.org/reports/tr15/#Stream_Safe_Text_Format),
 *  and one mark more in `markPastLimit` when the run is longer. A match takes
 *  the whole run or 31 marks of it, so no mark is read twice. */
const MARK_RUN_RE = /\p{M}{1,30}(?<markPastLimit>\p{M})?/gu

/** Composes accents, so an "e" followed by a combining acute accent becomes the
 *  one character "é" (Unicode's NFC form).
 *  - A plain normalize("NFC") sorts each run of combining marks in quadratic
 *    time, so one crafted run in a long text could hold the thread for minutes.
 *  - A run past 30 marks is therefore cut into blocks of 31, which stay as
 *    written. No name in a real language holds such a run. */
export const toComposedUnicode = (text: string): string => {
  // Nearly every text has no run to cut.
  if (!mayHoldLongMarkRun(text)) return text.normalize("NFC")
  const joiner = createTextJoiner()
  // How much of the text the joiner already holds.
  let copiedThrough = 0

  for (const { 0: marks, index, groups } of text.matchAll(MARK_RUN_RE)) {
    if (!groups?.markPastLimit) continue
    joiner.push(text.slice(copiedThrough, index).normalize("NFC"))
    joiner.push(marks)
    copiedThrough = index + marks.length
  }
  joiner.push(text.slice(copiedThrough).normalize("NFC"))
  return joiner.join()
}
