/** Says what a recorded change did to a file, and sums up what one operation did
 *  to each. Two calls change a file more than once: a letter-case rename moves the
 *  note, then saves its links, and the undo of a move updates a file's links, then
 *  puts its exact text back. */

import type { RecordedChange } from "./db/versions-store.js"

/** What was done to one file. `path` is the one from before the change, or a
 *  created file's own path. */
export type FileChange =
  | Readonly<{ change: "created" | "edited" | "deleted"; path: string }>
  | Readonly<{ change: "moved"; path: string; newPath: string }>

/** What an operation did to one file in all. */
export type NetChange = FileChange &
  Readonly<{
    /** The text from before the operation; null when none is kept. */
    earlierText: Readonly<{ operationId: string; textId: number }> | null
    /** The permission bits from before the operation; null for a created file. */
    modeBefore: number | null
    /** What the operation left, in fingerprint form (file-state.ts); null for a
     *  deleted file. */
    resultFingerprint: string | null
    /** The operation's last change to the file. Later changes have a higher ID. */
    lastChangeId: number
  }>

export type MovedFile = Extract<NetChange, { change: "moved" }>
export type UnmovedFile = Exclude<NetChange, { change: "moved" }>

export const isMovedFile = (file: NetChange): file is MovedFile => file.change === "moved"

export const describeFileChange = ({
  pathBefore,
  pathAfter,
}: Pick<RecordedChange, "pathBefore" | "pathAfter">): FileChange => {
  if (pathBefore && pathAfter) {
    return pathBefore === pathAfter
      ? { change: "edited", path: pathBefore }
      : { change: "moved", path: pathBefore, newPath: pathAfter }
  }
  if (pathBefore) return { change: "deleted", path: pathBefore }
  if (pathAfter) return { change: "created", path: pathAfter }
  throw new Error("version history: a change names no path")
}

/** The first and the last change an operation made to one file. */
type FirstAndLastChange = Readonly<{ first: RecordedChange; last: RecordedChange }>

const toNetChange = ({ first, last }: FirstAndLastChange): NetChange => {
  const { operationId, textId } = first
  return {
    ...describeFileChange({ pathBefore: first.pathBefore, pathAfter: last.pathAfter }),
    earlierText: textId === null ? null : { operationId, textId },
    modeBefore: first.modeBefore,
    resultFingerprint: last.resultFingerprint,
    lastChangeId: last.changeId,
  }
}

/** Takes an operation's changes in the order they were made, and returns one entry
 *  for each file, in the order the files were first changed. A change belongs to the
 *  file that is at its starting path by then. A deleted file is at none, so a file
 *  made later at its path has an entry of its own. */
export const groupChangesByFile = (changes: readonly RecordedChange[]): FirstAndLastChange[] => {
  // Each file by the ID of its first change
  const files = new Map<number, FirstAndLastChange>()
  // The file that is at a path now, by the ID of its first change
  const fileIdByPath = new Map<string, number>()

  for (const change of changes) {
    const { pathBefore, pathAfter, changeId } = change
    const knownFileId = pathBefore ? fileIdByPath.get(pathBefore) : undefined
    const fileId = knownFileId ?? changeId
    files.set(fileId, { first: files.get(fileId)?.first ?? change, last: change })

    if (pathBefore) fileIdByPath.delete(pathBefore)
    if (pathAfter) fileIdByPath.set(pathAfter, fileId)
  }

  return [...files.values()]
}

/** What an operation did to each file. Throws for a file that it created and deleted
 *  again, which no tool does. */
export const sumUpChanges = (changes: readonly RecordedChange[]): NetChange[] => {
  return groupChangesByFile(changes).map(toNetChange)
}
