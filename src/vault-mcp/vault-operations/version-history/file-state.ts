/** What version history reads of a file before and after a change: whether it
 *  exists, its text when that is kept, and a fingerprint to compare it by. */

import { createHash } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import type { BigIntStats } from "node:fs"
import { decodeTextBuffer } from "../../../utils/decode-text-buffer.js"
import { isMissingPathError } from "../../../utils/fs.js"
import { isErrnoException } from "../../../utils/is-errno-exception.js"
import { getFileKind } from "../../obsidian-markdown/file-kinds.js"

/** The largest file, other than a note, whose text is kept. No client can write
 *  a larger text: it is the body limit of POST /mcp and the limit of an upload
 *  link for text. */
export const MAX_KEPT_FILE_BYTES = 5 * 1024 * 1024

/** MAX_KEPT_FILE_BYTES as the messages and tool texts give it. */
export const MAX_KEPT_FILE_MIB = MAX_KEPT_FILE_BYTES / (1024 * 1024)

// Read, write and execute for owner, group and others
const PERMISSION_BITS = 0o777

export type FileState =
  | Readonly<{ kind: "absent" }>
  /** A file whose text is kept: a note, or another text file up to
   *  MAX_KEPT_FILE_BYTES. */
  | Readonly<{ kind: "text"; bytes: Buffer; mode: number; fingerprint: string }>
  /** Anything else at the path. */
  | Readonly<{ kind: "other"; mode: number; fingerprint: string }>

/** The fingerprint of a file's content. */
export const contentFingerprint = (content: string | Uint8Array): string => {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`
}

/** The fingerprint of a file that is not read, such as a large PDF. A move by
 *  rename or by hard link keeps both parts. A move that has to copy the file gives
 *  it a new time, so the copy reads as changed since. */
const statFingerprint = (stats: BigIntStats): string => `stat:${stats.size}:${stats.mtimeNs}`

const statBigintOrNull = async (fullPath: string): Promise<BigIntStats | null> => {
  try {
    return await stat(fullPath, { bigint: true })
  } catch (error) {
    if (isMissingPathError(error)) return null
    throw error
  }
}

/** Reads a file whose text may be kept, or returns null for one that is not a note
 *  and that the server has no permission to read. Whether such a file is text is
 *  unknown, and moving or deleting it needs no read. */
const readKeptBytesOrNull = async (fullPath: string, isNote: boolean): Promise<Buffer | null> => {
  try {
    return await readFile(fullPath)
  } catch (error) {
    if (!isNote && isErrnoException(error, "EACCES")) return null
    throw error
  }
}

/** Reads the state of the file at a path. A symlink is followed, as every read
 *  of the vault follows it, so a broken one counts as absent. The size is read
 *  before the content, so a large file that is not a note never enters memory. */
export const readFileState = async (fullPath: string): Promise<FileState> => {
  const stats = await statBigintOrNull(fullPath)

  if (!stats) return { kind: "absent" }

  const mode = Number(stats.mode) & PERMISSION_BITS
  const isNote = fullPath.endsWith(".md")
  // Never kept, so moving or deleting one does not depend on a read, which can
  // fail for a file that a cloud drive has not downloaded
  const isImageOrPdf = ["image", "pdf"].includes(getFileKind(fullPath))
  const needsRead = stats.isFile() && !isImageOrPdf && (isNote || stats.size <= MAX_KEPT_FILE_BYTES)

  if (!needsRead) return { kind: "other", mode, fingerprint: statFingerprint(stats) }

  const bytes = await readKeptBytesOrNull(fullPath, isNote)

  // A note is kept with bytes that are not UTF-8 too, because the edit tools
  // change such a note
  const isKept = bytes && (isNote || decodeTextBuffer(bytes).status === "text")

  if (!isKept) return { kind: "other", mode, fingerprint: statFingerprint(stats) }
  return { kind: "text", bytes, mode, fingerprint: contentFingerprint(bytes) }
}

/** True when the file at the path has the content or the stat a fingerprint was
 *  made from. Null stands for a file that does not exist. */
export const matchesFingerprint = async (params: {
  fullPath: string
  fingerprint: string | null
}): Promise<boolean> => {
  const { fullPath, fingerprint } = params
  const stats = await statBigintOrNull(fullPath)

  if (!fingerprint) return !stats
  if (!stats) return false
  if (fingerprint.startsWith("stat:")) return statFingerprint(stats) === fingerprint
  return stats.isFile() && contentFingerprint(await readFile(fullPath)) === fingerprint
}
