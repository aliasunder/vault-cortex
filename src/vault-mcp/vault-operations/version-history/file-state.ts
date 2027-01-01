/** Reads the state version history compares a file by: whether it exists, its
 *  text when it has versions, and a fingerprint. */

import { isUtf8 } from "node:buffer"
import { createHash } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import type { BigIntStats } from "node:fs"
import { isMissingPathError } from "../../../utils/fs.js"
import { isErrnoException } from "../../../utils/is-errno-exception.js"
import { getFileKind } from "../../obsidian-markdown/file-kinds.js"
import { MAX_CLIENT_TEXT_BYTES } from "../client-text-limit.js"

/** The largest file, other than a note, that has versions. */
export const MAX_VERSIONED_FILE_BYTES = MAX_CLIENT_TEXT_BYTES

/** MAX_VERSIONED_FILE_BYTES as the messages and tool texts give it. */
export const MAX_VERSIONED_FILE_MIB = MAX_VERSIONED_FILE_BYTES / (1024 * 1024)

// Read, write and execute for owner, group and others
const PERMISSION_BITS = 0o777

export type FileState =
  | Readonly<{ kind: "absent" }>
  /** A file whose text is stored: a note, or another text file up to
   *  MAX_VERSIONED_FILE_BYTES. */
  | Readonly<{ kind: "text"; bytes: Buffer; mode: number; fingerprint: string }>
  /** A folder, or a file whose text is not stored: an image, a PDF, a file over the
   *  limit, one that is not UTF-8, or one the server may not read. */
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

/** Returns null for a file the server has no permission to read. Moving or
 *  deleting such a file needs no read. */
const readPermittedFileOrNull = async (fullPath: string): Promise<Buffer | null> => {
  try {
    return await readFile(fullPath)
  } catch (error) {
    if (isErrnoException(error, "EACCES")) return null
    throw error
  }
}

/** Reads the state of the file at a path.
 *  - A symlink is followed, as every read of the vault follows it, so a broken one
 *    counts as absent.
 *  - The size is read before the content, so a large file that is not a note never
 *    enters memory. */
export const readFileState = async (fullPath: string): Promise<FileState> => {
  const stats = await statBigintOrNull(fullPath)

  if (!stats) return { kind: "absent" }

  const mode = Number(stats.mode) & PERMISSION_BITS
  const unversionedState: FileState = {
    kind: "unversioned",
    mode,
    fingerprint: statFingerprint(stats),
  }
  const isNote = fullPath.endsWith(".md")
  // Never stored, so moving or deleting one does not depend on a read, which can
  // fail for a file that a cloud drive has not downloaded
  const isImageOrPdf = ["image", "pdf"].includes(getFileKind(fullPath))
  const needsRead =
    stats.isFile() && !isImageOrPdf && (isNote || stats.size <= MAX_VERSIONED_FILE_BYTES)

  if (!needsRead) return unversionedState

  // A note that cannot be read refuses the change, because its text would be lost
  const bytes = await (isNote ? readFile(fullPath) : readPermittedFileOrNull(fullPath))

  // A note with bytes that are not UTF-8 is stored too, because the edit tools
  // change such a note
  const isVersioned = bytes && (isNote || isUtf8(bytes))

  if (!isVersioned) return unversionedState
  return { kind: "text", bytes, mode, fingerprint: contentFingerprint(bytes) }
}
