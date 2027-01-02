/** Decides which files have versions, and reads the state version history
 *  compares a file by: whether it exists, its text when it has versions, and a
 *  fingerprint. */

import { isUtf8 } from "node:buffer"
import { createHash } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import type { BigIntStats } from "node:fs"
import { isMissingPathError } from "../../../../utils/fs.js"
import { getFileKind } from "../../../obsidian-markdown/file-kinds.js"
import { MAX_VERSIONED_FILE_BYTES } from "../contract/version-history-contract.js"

// Read, write and execute for owner, group and others
const PERMISSION_BITS = 0o777

export type FileState =
  | Readonly<{ kind: "absent" }>
  /** A file whose text is stored: a note, or another text file up to
   *  MAX_VERSIONED_FILE_BYTES. */
  | Readonly<{ kind: "text"; bytes: Buffer; mode: number; fingerprint: string }>
  /** A folder, or a file whose text is not stored: an image, a PDF, a file over the
   *  limit, or one that is not UTF-8. */
  | Readonly<{ kind: "unversioned"; mode: number; fingerprint: string }>

export const contentFingerprint = (content: string | Uint8Array): string => {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`
}

/** The fingerprint of a file that is not read, such as a large PDF.
 *  - A move by rename or by hard link leaves both parts as they are.
 *  - A move that has to copy the file gives it a new time, so the copy reads as
 *    changed since. */
const statFingerprint = (stats: BigIntStats): string => `stat:${stats.size}:${stats.mtimeNs}`

const statBigintOrNull = async (fullPath: string): Promise<BigIntStats | null> => {
  try {
    return await stat(fullPath, { bigint: true })
  } catch (error) {
    if (isMissingPathError(error)) return null
    throw error
  }
}

/** True for a note, judged by the spelling opened and not by the name on disk. */
export const isNotePath = (fullPath: string): boolean => fullPath.endsWith(".md")

/** Reads the state of the file at a path.
 *  - A symlink is followed, as every read of the vault follows it, so a broken one
 *    counts as absent.
 *  - The size is read before the content, so a large file that is not a note never
 *    enters memory.
 *  - It throws for a file whose text may be stored and that the server has no
 *    permission to read. */
export const readFileState = async (fullPath: string): Promise<FileState> => {
  const stats = await statBigintOrNull(fullPath)

  if (!stats) return { kind: "absent" }

  const mode = Number(stats.mode) & PERMISSION_BITS
  const unversionedState: FileState = {
    kind: "unversioned",
    mode,
    fingerprint: statFingerprint(stats),
  }
  const isNote = isNotePath(fullPath)
  // Never stored, so moving or deleting one does not depend on a read, which can
  // fail for a file that a cloud drive has not downloaded
  const isImageOrPdf = ["image", "pdf"].includes(getFileKind(fullPath))
  const needsRead =
    stats.isFile() && !isImageOrPdf && (isNote || stats.size <= MAX_VERSIONED_FILE_BYTES)

  if (!needsRead) return unversionedState

  const bytes = await readFile(fullPath)

  // A note with bytes that are not UTF-8 is stored too, because the edit tools
  // change such a note
  const isVersioned = isNote || isUtf8(bytes)

  if (!isVersioned) return unversionedState
  return { kind: "text", bytes, mode, fingerprint: contentFingerprint(bytes) }
}
