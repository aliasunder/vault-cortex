/** Compares the vault's files with what the index stored for them, so a start reads only the files
 *  that are new or changed before the server listens (updateFromVault in search-index.ts). */

import type { Dirent } from "node:fs"
import { join, relative, resolve } from "node:path"
import type Database from "better-sqlite3"
import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"
import { filterValidSymlinks } from "../../utils/filter-valid-symlinks.js"
import { readDescendantEntriesOrNull, statOrNull } from "../../utils/fs.js"
import { mapWithConcurrency } from "../../utils/map-with-concurrency.js"
import { hasHiddenPathSegment } from "../obsidian-markdown/vault-paths.js"

/** Files statted at once, so a large vault does not queue thousands of calls to the disk. */
const STAT_CONCURRENCY = 16

/** A visible file of the vault, with the size and modified time it had when the start listed it. */
export type VaultFile = Readonly<{
  relativePath: string
  absolutePath: string
  modifiedAtMs: number
  sizeBytes: number
}>

/** Stats a file, or returns null for one that vanished or cannot be statted, which is logged. */
export const statVaultFile = async (
  file: Pick<VaultFile, "relativePath" | "absolutePath">,
  logger: Logger,
): Promise<VaultFile | null> => {
  try {
    const fileStat = await statOrNull(file.absolutePath)

    if (!fileStat) return null
    return {
      relativePath: file.relativePath,
      absolutePath: file.absolutePath,
      modifiedAtMs: fileStat.mtimeMs,
      sizeBytes: fileStat.size,
    }
  } catch (error) {
    logger.warn("skipped a file that could not be statted", {
      path: file.relativePath,
      error: describeError(error),
    })
    return null
  }
}

/** Lists the vault's visible files, notes first. A file that cannot be statted is left out, so the
 *  index treats it as gone. Throws when the vault folder is missing or cannot be listed. */
export const listVaultFiles = async (vaultPath: string, logger: Logger): Promise<VaultFile[]> => {
  const allEntries = await readDescendantEntriesOrNull(vaultPath)

  // Startup stops here instead of serving an empty index
  if (!allEntries) throw new Error(`vault folder not found: ${vaultPath}`)

  const normalizedVault = resolve(vaultPath)
  // Symlinks may point outside the vault (e.g. ARCHITECTURE.md →
  // ~/Code/repo/ARCHITECTURE.md) — Obsidian supports this natively, so we
  // follow suit. Only broken symlinks and non-file targets are excluded.
  const entries = await filterValidSymlinks({
    entries: allEntries,
    normalizedRoot: normalizedVault,
    logger,
  })

  const isFileEntry = (entry: Dirent): boolean => entry.isFile() || entry.isSymbolicLink()
  const visibleFiles = entries
    .filter(isFileEntry)
    .map((entry) => join(entry.parentPath, entry.name))
    .map((absolutePath) => ({
      relativePath: relative(normalizedVault, absolutePath),
      absolutePath,
    }))
    .filter((file) => !hasHiddenPathSegment(file.relativePath))

  const isNote = (file: { relativePath: string }): boolean => file.relativePath.endsWith(".md")
  const statResults = await mapWithConcurrency({
    items: [...visibleFiles.filter(isNote), ...visibleFiles.filter((file) => !isNote(file))],
    concurrency: STAT_CONCURRENCY,
    mapper: (file) => statVaultFile(file, logger),
  })
  return statResults.filter((file) => file !== null)
}

type StoredTimeAndSize = Readonly<{ mtime: number; bytes: number }>

type StoredFiles = Readonly<{
  notes: ReadonlyMap<string, StoredTimeAndSize>
  /** Every non-markdown file's size; the asset table stores no time. */
  assetSizes: ReadonlyMap<string, number | null>
  /** The files with a search row; empty while file tools are off. */
  fileContent: ReadonlyMap<string, StoredTimeAndSize>
}>

export type VaultComparison = Readonly<{
  /** Files whose stored rows match them; the re-read pass reads them once the server listens. */
  keptFiles: readonly VaultFile[]
  /** New and changed files, read before the server listens. */
  filesToRead: readonly VaultFile[]
  /** Paths that no list links resolve against held, which can claim links that name them. */
  addedPaths: readonly string[]
  /** Paths a table holds and the vault does not. */
  removedPaths: readonly string[]
}>

/** A time no file has, so a row that holds it never matches its file. */
const UNREAD_FILE_TIME = -1

/** Makes the next comparison read every file before the server listens. Call it when a schema change
 *  drops a table that holds what files say, or when a release changes what a stored column holds.
 *  The rows stay, because each keyword row is paired with its table's row by rowid: emptying one
 *  table would leave keyword rows that no later write removes. */
export const readEveryFileAtNextStart = (db: Database.Database): void => {
  const existingTables = db
    .prepare<[], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('notes', 'file_content')",
    )
    .all()

  for (const { name } of existingTables) {
    db.prepare(`UPDATE ${name} SET mtime = ?`).run(UNREAD_FILE_TIME)
  }
}

/** Creates the indexes readStoredFiles reads. The text sits before the time and size in each row, so
 *  without them the read goes through every note's text. */
export const createStoredFileIndexes = (
  db: Database.Database,
  params: { fileToolsEnabled: boolean },
): void => {
  db.exec("CREATE INDEX IF NOT EXISTS idx_notes_file_state ON notes(path, mtime, bytes)")
  if (params.fileToolsEnabled) {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_file_content_file_state ON file_content(path, mtime, bytes)",
    )
  }
}

export const readStoredFiles = (
  db: Database.Database,
  params: { fileToolsEnabled: boolean },
): StoredFiles => {
  const readTimesAndSizes = (table: "notes" | "file_content"): Map<string, StoredTimeAndSize> => {
    const rows = db
      .prepare<[], { path: string; mtime: number; bytes: number }>(
        `SELECT path, mtime, bytes FROM ${table}`,
      )
      .all()
    return new Map(rows.map(({ path, mtime, bytes }) => [path, { mtime, bytes }]))
  }
  const assetRows = db
    .prepare<[], { path: string; bytes: number | null }>("SELECT path, bytes FROM non_md_files")
    .all()

  return {
    notes: readTimesAndSizes("notes"),
    assetSizes: new Map(assetRows.map(({ path, bytes }) => [path, bytes])),
    fileContent: params.fileToolsEnabled ? readTimesAndSizes("file_content") : new Map(),
  }
}

/** Sorts the vault's files into those the index can keep and those a start reads first.
 *  - A file changed while keeping its size and modified time counts as kept, so its rows are right
 *    again only once the re-read pass reaches it.
 *  - `needsReading` names the files that are always read, whatever the index holds for them. */
export const compareVaultWithIndex = (params: {
  vaultFiles: readonly VaultFile[]
  stored: StoredFiles
  hasSearchRow: (relativePath: string) => boolean
  needsReading: (relativePath: string) => boolean
}): VaultComparison => {
  const { vaultFiles, stored, hasSearchRow, needsReading } = params

  const matchesStoredNote = (file: VaultFile): boolean => {
    const storedNote = stored.notes.get(file.relativePath)
    return storedNote?.mtime === file.modifiedAtMs && storedNote.bytes === file.sizeBytes
  }

  const matchesStoredAsset = (file: VaultFile): boolean => {
    if (stored.assetSizes.get(file.relativePath) !== file.sizeBytes) return false
    if (!hasSearchRow(file.relativePath)) return true

    // file_content stores the time rounded to a whole millisecond
    const storedContent = stored.fileContent.get(file.relativePath)
    return (
      storedContent?.mtime === Math.round(file.modifiedAtMs) &&
      storedContent.bytes === file.sizeBytes
    )
  }

  const isKept = (file: VaultFile): boolean => {
    if (needsReading(file.relativePath)) return false
    return file.relativePath.endsWith(".md") ? matchesStoredNote(file) : matchesStoredAsset(file)
  }

  const { keptFiles = [], filesToRead = [] } = Object.groupBy(vaultFiles, (file) => {
    return isKept(file) ? "keptFiles" : "filesToRead"
  })
  const vaultPaths = new Set(vaultFiles.map((file) => file.relativePath))
  // Links resolve against these two lists. A file can have a search row and be in neither.
  const linkablePaths = new Set([...stored.notes.keys(), ...stored.assetSizes.keys()])
  const storedPaths = new Set([...linkablePaths, ...stored.fileContent.keys()])

  return {
    keptFiles,
    filesToRead,
    addedPaths: [...vaultPaths].filter((path) => !linkablePaths.has(path)),
    removedPaths: [...storedPaths].filter((path) => !vaultPaths.has(path)),
  }
}

/** Splits files into groups that are read and written one after the other, so a start never holds
 *  more text than one group's. A file larger than the limit makes a group of its own. */
export const groupFilesBySize = <GroupedFile>(params: {
  files: readonly GroupedFile[]
  bytesToRead: (file: GroupedFile) => number
  maxGroupBytes: number
  maxGroupFiles: number
}): GroupedFile[][] => {
  const { files, bytesToRead, maxGroupBytes, maxGroupFiles } = params
  const groups: GroupedFile[][] = []
  // The bytes of the group being filled, the last one; each file goes in after the ones before it
  let groupBytes = 0

  for (const file of files) {
    const fileBytes = bytesToRead(file)
    const currentGroup = groups.at(-1)
    const fitsCurrentGroup =
      currentGroup !== undefined &&
      currentGroup.length < maxGroupFiles &&
      groupBytes + fileBytes <= maxGroupBytes

    if (fitsCurrentGroup) {
      currentGroup.push(file)
      groupBytes += fileBytes
      continue
    }
    groups.push([file])
    groupBytes = fileBytes
  }
  return groups
}
