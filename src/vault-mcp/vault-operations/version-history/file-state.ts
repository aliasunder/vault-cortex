/** What version history reads of a file before and after a change: whether it
 *  exists, its text when that is kept, and a fingerprint to compare it by. */

import { isUtf8 } from "node:buffer"
import { createHash } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import type { BigIntStats } from "node:fs"
import { isMissingPathError } from "../../../utils/fs.js"
import { isErrnoException } from "../../../utils/is-errno-exception.js"
import { getFileKind } from "../../obsidian-markdown/file-kinds.js"
import { MAX_CLIENT_TEXT_BYTES } from "../client-text-limit.js"

/** The largest file, other than a note, whose text is kept. */
export const MAX_KEPT_FILE_BYTES = MAX_CLIENT_TEXT_BYTES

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

const getPermissionBits = (stats: BigIntStats): number => Number(stats.mode) & PERMISSION_BITS

/** The state of a file whose text is not kept. */
const toUnkeptState = (stats: BigIntStats): FileState => {
  return { kind: "other", mode: getPermissionBits(stats), fingerprint: statFingerprint(stats) }
}

/** Reads the state of the file at a path.
 *  - A symlink is followed, as every read of the vault follows it, so a broken one
 *    counts as absent.
 *  - The size is read before the content, so a large file that is not a note never
 *    enters memory.
 *  - It throws for a file whose text may be kept and that the server has no
 *    permission to read. */
export const readFileState = async (fullPath: string): Promise<FileState> => {
  const stats = await statBigintOrNull(fullPath)

  if (!stats) return { kind: "absent" }

  const isNote = fullPath.endsWith(".md")
  // Never kept, so moving or deleting one does not depend on a read, which can
  // fail for a file that a cloud drive has not downloaded
  const isImageOrPdf = ["image", "pdf"].includes(getFileKind(fullPath))
  const needsRead = stats.isFile() && !isImageOrPdf && (isNote || stats.size <= MAX_KEPT_FILE_BYTES)

  if (!needsRead) return toUnkeptState(stats)

  const bytes = await readFile(fullPath)

  // A note is kept with bytes that are not UTF-8 too, because the edit tools
  // change such a note
  const isKept = isNote || isUtf8(bytes)

  if (!isKept) return toUnkeptState(stats)
  return {
    kind: "text",
    bytes,
    mode: getPermissionBits(stats),
    fingerprint: contentFingerprint(bytes),
  }
}

/** Reads the state of a file as readFileState does, except that a file other than a
 *  note that the server has no permission to read counts as one whose text is not
 *  kept. For a change that needs no read of the file, such as a move or a delete. */
export const readFileStateAllowingUnreadable = async (fullPath: string): Promise<FileState> => {
  try {
    return await readFileState(fullPath)
  } catch (error) {
    const isNote = fullPath.endsWith(".md")

    if (isNote || !isErrnoException(error, "EACCES")) throw error
    const stats = await statBigintOrNull(fullPath)
    return stats ? toUnkeptState(stats) : { kind: "absent" }
  }
}
