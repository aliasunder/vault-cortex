/** Sums up what one operation did to each file. An operation can change a file more
 *  than once: a letter-case rename moves the note, then saves its links. */

import type { RecordedChange } from "./db/versions-store.js"

/** One file an operation changed: what it was before the operation, and what the
 *  operation left. Paths are vault-relative. */
export type NetChange = Readonly<{
  /** Null when the operation created the file. */
  pathBefore: string | null
  /** Null when the operation deleted the file. */
  pathAfter: string | null
  /** The text from before the operation; null when none is kept. */
  earlierTextId: number | null
  /** The permission bits from before the operation; null for a created file. */
  modeBefore: number | null
  /** What the operation left, in fingerprint form (file-state.ts); null for a
   *  deleted file. */
  resultFingerprint: string | null
  /** The operation's last change to the file. Later changes have a higher ID. */
  lastChangeId: number
}>

const startNetChange = (change: RecordedChange): NetChange => {
  const { pathBefore, pathAfter, textId, modeBefore, resultFingerprint, changeId } = change
  return {
    pathBefore,
    pathAfter,
    earlierTextId: textId,
    modeBefore,
    resultFingerprint,
    lastChangeId: changeId,
  }
}

/** Takes an operation's changes in the order they were made, and returns one entry
 *  for each file, in the order the files were first changed. A change continues a
 *  file's entry when it starts from the path the entry ends at. A deleted file's
 *  entry ends there, so a file made later at its path has an entry of its own. */
export const sumUpChanges = (changes: readonly RecordedChange[]): NetChange[] => {
  // Each file's entry by the ID of its first change, replaced as later ones are read
  const entries = new Map<number, NetChange>()
  // The first change of the file that is at a path now
  const firstChangeIdByPath = new Map<string, number>()

  for (const change of changes) {
    const { pathBefore, pathAfter, resultFingerprint, changeId } = change
    const firstChangeId = pathBefore ? firstChangeIdByPath.get(pathBefore) : undefined
    const entry = firstChangeId === undefined ? undefined : entries.get(firstChangeId)
    const updatedEntry = entry
      ? { ...entry, pathAfter, resultFingerprint, lastChangeId: changeId }
      : startNetChange(change)
    entries.set(firstChangeId ?? changeId, updatedEntry)

    if (pathBefore) firstChangeIdByPath.delete(pathBefore)
    if (pathAfter) firstChangeIdByPath.set(pathAfter, firstChangeId ?? changeId)
  }
  return [...entries.values()]
}
