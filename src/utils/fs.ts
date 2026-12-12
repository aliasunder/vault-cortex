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

/** Reads one folder's entries, returning null instead of throwing when no folder
 *  is at the path. Any other error propagates. */
const readFolderEntriesOrNull = async (folderPath: string): Promise<Dirent[] | null> => {
  try {
    return await readdir(folderPath, { withFileTypes: true })
  } catch (error) {
    if (!isMissingPathError(error)) throw error

    // The error alone does not show that the folder is gone. On a disk that
    // reports no entry types, as some network disks do, Node looks up each
    // entry, and one deleted meanwhile fails the whole read with the same code.
    const pathStats = await statOrNull(folderPath)
    const folderStillExists = pathStats?.isDirectory() ?? false

    if (folderStillExists) throw error
    return null
  }
}

/** Reads every entry under a folder, at any depth and in no set order. Returns
 *  null instead of throwing when no folder exists at the path: nothing is there,
 *  or the path or one of its parents is a file. Any other error propagates.
 *  - A symlinked folder is returned as the link and never entered. `readdir`'s
 *    own `recursive` option can't be used here: on Node 26 it enters symlinked
 *    folders, so two links to a parent folder keep it running until memory runs
 *    out.
 *  - A subfolder that is deleted, or replaced by a file, during the walk is
 *    returned without contents, so that change never costs the caller the rest
 *    of the listing. */
export const readDescendantEntriesOrNull = async (path: string): Promise<Dirent[] | null> => {
  const descendants = await readFolderEntriesOrNull(path)

  if (!descendants) return null

  // for...of also visits the entries added while it runs, so every folder is read
  for (const entry of descendants) {
    // False for a symlink, whatever it points to
    if (!entry.isDirectory()) continue

    const subfolderPath = join(entry.parentPath, entry.name)
    const subfolderEntries = (await readFolderEntriesOrNull(subfolderPath)) ?? []

    for (const subfolderEntry of subfolderEntries) descendants.push(subfolderEntry)
  }
  return descendants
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
