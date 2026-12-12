/** Reads files and folders through `node:fs`, with no vault rules. The `OrNull`
 *  helpers return null when nothing exists at the path. */

import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises"
import { createReadStream } from "node:fs"
import type { Dirent, Stats } from "node:fs"
import { join } from "node:path"
import { buffer as streamToBuffer } from "node:stream/consumers"
import { StringDecoder } from "node:string_decoder"
import { isErrnoException } from "./is-errno-exception.js"

/** True for the errors that mean nothing is reachable at a path: the entry is
 *  missing (ENOENT), or a component on the way to it is a file rather than a
 *  folder (ENOTDIR). Both read as "not there" to a caller that asked by path;
 *  the raw message names the absolute path, so it never leaves as an error. */
export const isMissingPathError = (error: unknown): boolean => {
  return isErrnoException(error, "ENOENT") || isErrnoException(error, "ENOTDIR")
}

/** Reads a UTF-8 file, returning null instead of throwing when no file exists
 *  at the path: nothing is there (ENOENT), a parent is a file (ENOTDIR), or the
 *  path is a folder (EISDIR). Any other error propagates. */
export const readFileOrNull = async (path: string): Promise<string | null> => {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (isMissingPathError(error) || isErrnoException(error, "EISDIR")) return null
    throw error
  }
}

/** Decodes as UTF-8 the way readFile does: an invalid byte becomes a
 *  replacement character and a byte-order mark stays. Reads at most one byte
 *  past maxBytes, and leaves out a character that the maxBytes cut splits.
 *  Throws when no file exists at the path. */
export const readFileTextPrefix = async (params: {
  path: string
  maxBytes: number
}): Promise<string> => {
  const byteLimit = Math.floor(params.maxBytes)

  if (byteLimit < 1) return ""

  // end is inclusive, so the stream stops after byteLimit + 1 bytes. The extra
  // byte shows whether the file goes on past byteLimit.
  const readBytes = await streamToBuffer(
    createReadStream(params.path, { start: 0, end: byteLimit }),
  )
  const decoder = new StringDecoder("utf8")
  const fileContinuesPastLimit = readBytes.length > byteLimit

  // At a cut, write() holds back the bytes of the character the cut splits, so
  // the text never ends in a replacement character. At the end of the file,
  // end() turns an unfinished character into one, as readFile does.
  return fileContinuesPastLimit
    ? decoder.write(readBytes.subarray(0, byteLimit))
    : decoder.end(readBytes)
}

/** Reads at most maxBytes from the start of a file, returning null instead of
 *  throwing when nothing exists at the path (ENOENT) or a parent is a file
 *  (ENOTDIR). Any other error propagates. A maxBytes below 1 returns an empty
 *  buffer without opening the path. */
export const readFileBytePrefixOrNull = async (params: {
  path: string
  maxBytes: number
}): Promise<Buffer | null> => {
  const byteLimit = Math.floor(params.maxBytes)

  if (byteLimit < 1) return Buffer.alloc(0)

  try {
    // end is inclusive, so the stream stops after byteLimit bytes
    return await streamToBuffer(createReadStream(params.path, { start: 0, end: byteLimit - 1 }))
  } catch (error) {
    if (isMissingPathError(error)) return null
    throw error
  }
}

/** Stats a path, returning null instead of throwing when nothing exists there
 *  (ENOENT) or a parent is a file (ENOTDIR). Any other error propagates. */
export const statOrNull = async (path: string): Promise<Stats | null> => {
  try {
    return await stat(path)
  } catch (error) {
    if (isMissingPathError(error)) return null
    throw error
  }
}

/** Like statOrNull, but does not follow symlinks — checks whether the
 *  directory entry itself exists, not its target. */
export const lstatOrNull = async (path: string): Promise<Stats | null> => {
  try {
    return await lstat(path)
  } catch (error) {
    if (isMissingPathError(error)) return null
    throw error
  }
}

/** True when reading a folder failed because no folder is at the path. The error
 *  alone does not show that: on a disk that reports no entry types, as some
 *  network disks do, Node looks up each entry, and one deleted meanwhile fails
 *  the whole read with the same code. */
const isFolderMissingAfterError = async (params: {
  error: unknown
  folderPath: string
}): Promise<boolean> => {
  if (!isMissingPathError(params.error)) return false

  const pathStats = await statOrNull(params.folderPath)
  return !pathStats?.isDirectory()
}

/** A subfolder's entries, or none when no folder is there any more, because it
 *  was deleted or replaced while the walk below ran. */
const readSubfolderEntriesOrNone = async (subfolderPath: string): Promise<Dirent[]> => {
  try {
    return await readdir(subfolderPath, { withFileTypes: true })
  } catch (error) {
    if (await isFolderMissingAfterError({ error, folderPath: subfolderPath })) return []
    throw error
  }
}

/** Reads every entry under a folder, at any depth and in no set order, and
 *  throws when no folder exists at the path.
 *  - A symlinked folder is returned as the link and never entered. `readdir`'s
 *    own `recursive` option can't be used here: on Node 26 it enters symlinked
 *    folders, so two links to a parent folder keep it running until memory runs
 *    out.
 *  - A subfolder that is deleted, or replaced by a file, during the walk is
 *    returned without contents, so that change never costs the caller the rest
 *    of the listing. */
export const readDescendantEntries = async (path: string): Promise<Dirent[]> => {
  const descendants = await readdir(path, { withFileTypes: true })

  // for...of also visits the entries added while it runs, so every folder is read
  for (const entry of descendants) {
    // False for a symlink, whatever it points to
    if (!entry.isDirectory()) continue

    const subfolderEntries = await readSubfolderEntriesOrNone(join(entry.parentPath, entry.name))

    for (const subfolderEntry of subfolderEntries) descendants.push(subfolderEntry)
  }
  return descendants
}

/** Like readDescendantEntries, but returns null instead of throwing when no
 *  folder exists at the path: nothing is there (ENOENT), or the path or one of
 *  its parents is a file (ENOTDIR). Any other error propagates. */
export const readDescendantEntriesOrNull = async (path: string): Promise<Dirent[] | null> => {
  try {
    return await readDescendantEntries(path)
  } catch (error) {
    if (await isFolderMissingAfterError({ error, folderPath: path })) return null
    throw error
  }
}

/** Resolves a path's canonical form (symlinks followed), returning null
 *  instead of throwing when a component does not exist (ENOENT) or is a file
 *  (ENOTDIR). Any other error propagates. */
export const realpathOrNull = async (path: string): Promise<string | null> => {
  try {
    return await realpath(path)
  } catch (error) {
    if (isMissingPathError(error)) return null
    throw error
  }
}
