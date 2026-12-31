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

/** Whether a path goes through a link to the server's own files, which the index never reads. */
export type RefusesLink = (path: string) => boolean

/** Throws when a path is now a link to the server's own files. A file can be read long after the
 *  listing judged it, so each stat and read asks again. */
export const assertNoRefusedLink = (params: { path: string; refusesLink: RefusesLink }): void => {
  if (params.refusesLink(params.path)) throw new Error("a link to the server's own files")
}

/** Stats a file, or returns null for one that vanished, that is a refused link or that cannot be
 *  statted. The last two are logged. */
export const statVaultFile = async (
  params: { file: Pick<VaultFile, "relativePath" | "absolutePath">; refusesLink: RefusesLink },
  logger: Logger,
): Promise<VaultFile | null> => {
  const { file, refusesLink } = params

  try {
    assertNoRefusedLink({ path: file.absolutePath, refusesLink })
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

/** Lists the vault's visible files, notes first, so the re-read pass reaches every kept note
 *  before the other kept files. A refused link, the index's own database and a file that cannot be
 *  statted are left out, so the index treats them as gone. Throws when the vault folder is missing
 *  or cannot be listed. */
export const listVaultFiles = async (
  params: {
    vaultPath: string
    refusesLink: RefusesLink
    isDatabaseFile: (path: string) => boolean
  },
  logger: Logger,
): Promise<VaultFile[]> => {
  const { vaultPath, refusesLink, isDatabaseFile } = params
  const allEntries = await readDescendantEntriesOrNull(vaultPath)

  // Startup stops here instead of serving an empty index
  if (!allEntries) throw new Error(`vault folder not found: ${vaultPath}`)

  const normalizedVault = resolve(vaultPath)
  // Symlinks may point outside the vault (e.g. ARCHITECTURE.md →
  // ~/Code/repo/ARCHITECTURE.md) — Obsidian supports this natively, so we
  // follow suit while refusing links to the server's own files.
  const entries = await filterValidSymlinks({
    entries: allEntries,
    normalizedRoot: normalizedVault,
    refusesLink,
    logger,
  })

  const isIndexableFile = (file: { relativePath: string; absolutePath: string }): boolean => {
    try {
      return !hasHiddenPathSegment(file.relativePath) && !isDatabaseFile(file.absolutePath)
    } catch (error) {
      logger.warn("cannot check index database file, skipping", {
        path: file.relativePath,
        error: describeError(error),
      })
      return false
    }
  }

  const isFileEntry = (entry: Dirent): boolean => entry.isFile() || entry.isSymbolicLink()
  const visibleFiles = entries
    .filter(isFileEntry)
    .map((entry) => join(entry.parentPath, entry.name))
    .map((absolutePath) => ({
      relativePath: relative(normalizedVault, absolutePath),
      absolutePath,
    }))
    .filter(isIndexableFile)

  const isNote = (file: { relativePath: string }): boolean => file.relativePath.endsWith(".md")
  const statResults = await mapWithConcurrency({
    items: [...visibleFiles.filter(isNote), ...visibleFiles.filter((file) => !isNote(file))],
    concurrency: STAT_CONCURRENCY,
    mapper: (file) => statVaultFile({ file, refusesLink }, logger),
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
  /** Files whose stored rows match them; they are read again once the server listens. */
  keptFiles: readonly VaultFile[]
  /** New and changed files, and those `isAlwaysRead` names, read before the server listens. */
  filesToRead: readonly VaultFile[]
  /** Vault paths missing from both lists links resolve against, the notes and the non-markdown
   *  files. A stored link that names one may now reach it. */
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
export const markEveryFileUnread = (db: Database.Database): void => {
  const existingTables = db
    .prepare<[], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('notes', 'file_content')",
    )
    .all()

  for (const { name } of existingTables) {
    db.prepare(`UPDATE ${name} SET mtime = ?`).run(UNREAD_FILE_TIME)
  }

  // While file tools are off, a file is compared by its size alone, and no file has the size NULL. A
  // table from before the bytes column gets NULL in every row when the column is added.
  const storesAssetSizes = db
    .prepare("SELECT 1 FROM pragma_table_info('non_md_files') WHERE name = 'bytes'")
    .get()

  if (storesAssetSizes) db.exec("UPDATE non_md_files SET bytes = NULL")
}

/** Creates the covering indexes readStoredTimesAndSizes reads
 *  (https://www.sqlite.org/queryplanner.html#_covering_indexes). Each holds the path, time and size,
 *  so SQLite never reads the rows, where the text sits before the time and size. */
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

export const readStoredTimesAndSizes = (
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
 *    again only once the re-read pass reaches it. While file tools are off, so does a canvas changed
 *    while keeping its size, because no row holds its time.
 *  - `isAlwaysRead` names the files that are always read, whatever the index holds for them. */
export const compareVaultWithIndex = (params: {
  vaultFiles: readonly VaultFile[]
  stored: StoredFiles
  /** While file tools are on, a non-markdown file is kept only when its search row holds its time and
   *  size. */
  fileToolsEnabled: boolean
  isAlwaysRead: (relativePath: string) => boolean
}): VaultComparison => {
  const { vaultFiles, stored, fileToolsEnabled, isAlwaysRead } = params

  const matchesStoredNote = (file: VaultFile): boolean => {
    const storedNote = stored.notes.get(file.relativePath)
    return storedNote?.mtime === file.modifiedAtMs && storedNote.bytes === file.sizeBytes
  }

  const matchesStoredAsset = (file: VaultFile): boolean => {
    if (stored.assetSizes.get(file.relativePath) !== file.sizeBytes) return false
    if (!fileToolsEnabled) return true

    // file_content stores the time rounded to a whole millisecond; notes stores it unrounded
    const storedContent = stored.fileContent.get(file.relativePath)
    return (
      storedContent?.mtime === Math.round(file.modifiedAtMs) &&
      storedContent.bytes === file.sizeBytes
    )
  }

  const isKept = (file: VaultFile): boolean => {
    if (isAlwaysRead(file.relativePath)) return false
    return file.relativePath.endsWith(".md") ? matchesStoredNote(file) : matchesStoredAsset(file)
  }

  const { keptFiles = [], filesToRead = [] } = Object.groupBy(vaultFiles, (file) => {
    return isKept(file) ? "keptFiles" : "filesToRead"
  })
  const vaultPaths = new Set(vaultFiles.map((file) => file.relativePath))
  // Links resolve against these two lists. A file deleted while file tools are off leaves its search
  // row behind, so a path can have a search row and be in neither.
  const linkablePaths = new Set([...stored.notes.keys(), ...stored.assetSizes.keys()])
  const storedPaths = new Set([...linkablePaths, ...stored.fileContent.keys()])

  return {
    keptFiles,
    filesToRead,
    addedPaths: [...vaultPaths].filter((path) => !linkablePaths.has(path)),
    removedPaths: [...storedPaths].filter((path) => !vaultPaths.has(path)),
  }
}
