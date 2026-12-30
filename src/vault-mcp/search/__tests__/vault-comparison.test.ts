import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Database from "better-sqlite3"
import { describe, expect, it, onTestFinished } from "vitest"
import { logger } from "../../../logger.js"
import { createSearchIndex } from "../search-index.js"
import {
  compareVaultWithIndex,
  readStoredTimesAndSizes,
  type VaultFile,
} from "../vault-comparison.js"

const vaultFile = (relativePath: string, modifiedAtMs = 1000, sizeBytes = 10): VaultFile => ({
  relativePath,
  absolutePath: `/vault/${relativePath}`,
  modifiedAtMs,
  sizeBytes,
})

/** Compares with every file expected to have a search row, and none that is always read. */
const compare = (
  params: Pick<Parameters<typeof compareVaultWithIndex>[0], "vaultFiles" | "stored"> &
    Partial<Parameters<typeof compareVaultWithIndex>[0]>,
) => {
  const { keptFiles, filesToRead, addedPaths, removedPaths } = compareVaultWithIndex({
    fileToolsEnabled: true,
    isAlwaysRead: () => false,
    ...params,
  })
  return {
    kept: keptFiles.map((file) => file.relativePath),
    read: filesToRead.map((file) => file.relativePath),
    addedPaths,
    removedPaths,
  }
}

const NOTHING_STORED = { notes: new Map(), assetSizes: new Map(), fileContent: new Map() }

describe("compareVaultWithIndex", () => {
  it("keeps a note with the stored time and size, and reads one that is new or differs in either", () => {
    const comparison = compare({
      vaultFiles: [
        vaultFile("same.md"),
        vaultFile("touched.md", 1000.5),
        vaultFile("grown.md", 1000, 11),
        vaultFile("new.md"),
      ],
      stored: {
        ...NOTHING_STORED,
        notes: new Map([
          ["same.md", { mtime: 1000, bytes: 10 }],
          ["touched.md", { mtime: 1000, bytes: 10 }],
          ["grown.md", { mtime: 1000, bytes: 10 }],
        ]),
      },
    })

    expect(comparison).toEqual({
      kept: ["same.md"],
      read: ["touched.md", "grown.md", "new.md"],
      addedPaths: ["new.md"],
      removedPaths: [],
    })
  })

  it("keeps a file whose search row holds its time rounded to a millisecond", () => {
    const comparison = compare({
      vaultFiles: [vaultFile("photo.png", 1000.4), vaultFile("later.png", 1001.6)],
      stored: {
        ...NOTHING_STORED,
        assetSizes: new Map([
          ["photo.png", 10],
          ["later.png", 10],
        ]),
        fileContent: new Map([
          ["photo.png", { mtime: 1000, bytes: 10 }],
          ["later.png", { mtime: 1001, bytes: 10 }],
        ]),
      },
    })

    expect(comparison).toEqual({
      kept: ["photo.png"],
      read: ["later.png"],
      addedPaths: [],
      removedPaths: [],
    })
  })

  it("reads a file whose search row was written for another size", () => {
    const comparison = compare({
      vaultFiles: [vaultFile("data.txt")],
      stored: {
        ...NOTHING_STORED,
        assetSizes: new Map([["data.txt", 10]]),
        fileContent: new Map([["data.txt", { mtime: 1000, bytes: 9 }]]),
      },
    })

    expect(comparison).toEqual({
      kept: [],
      read: ["data.txt"],
      addedPaths: [],
      removedPaths: [],
    })
  })

  it("reads a file that has an asset row but no search row, unless its kind gets none", () => {
    const vaultFiles = [vaultFile("photo.png")]
    const stored = { ...NOTHING_STORED, assetSizes: new Map([["photo.png", 10]]) }

    expect(compare({ vaultFiles, stored }).read).toEqual(["photo.png"])
    expect(compare({ vaultFiles, stored, fileToolsEnabled: false }).kept).toEqual(["photo.png"])
  })

  it("counts a file with only a search row as added, since links resolve without it", () => {
    const comparison = compare({
      vaultFiles: [vaultFile("photo.png")],
      stored: {
        ...NOTHING_STORED,
        fileContent: new Map([["photo.png", { mtime: 1000, bytes: 10 }]]),
      },
    })

    expect(comparison).toEqual({
      kept: [],
      read: ["photo.png"],
      addedPaths: ["photo.png"],
      removedPaths: [],
    })
  })

  it("reads a file that is always read, whatever is stored for it", () => {
    const comparison = compare({
      vaultFiles: [vaultFile("About Me/Me.md"), vaultFile("note.md")],
      stored: {
        ...NOTHING_STORED,
        notes: new Map([
          ["About Me/Me.md", { mtime: 1000, bytes: 10 }],
          ["note.md", { mtime: 1000, bytes: 10 }],
        ]),
      },
      isAlwaysRead: (path) => path.startsWith("About Me/"),
    })

    expect(comparison).toEqual({
      kept: ["note.md"],
      read: ["About Me/Me.md"],
      addedPaths: [],
      removedPaths: [],
    })
  })

  it("names each path that only one table still holds as removed, once", () => {
    const comparison = compare({
      vaultFiles: [],
      stored: {
        notes: new Map([["gone.md", { mtime: 1, bytes: 1 }]]),
        assetSizes: new Map([["gone.png", 1]]),
        fileContent: new Map([
          ["gone.png", { mtime: 1, bytes: 1 }],
          ["row-only.txt", { mtime: 1, bytes: 1 }],
        ]),
      },
    })

    expect(comparison.removedPaths).toEqual(["gone.md", "gone.png", "row-only.txt"])
  })
})

describe("readStoredTimesAndSizes", () => {
  it("reads the notes' and files' times and sizes from an index, never from the rows that hold their text", async () => {
    const directory = await mkdtemp(join(tmpdir(), "stored-files-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const dbPath = join(directory, "index.db")
    const index = createSearchIndex(dbPath, undefined, undefined, { fileToolsEnabled: true })
    index.upsertNote(
      {
        filePath: "state-note.md",
        rawContent: "note!",
        fileStat: { mtimeMs: 1100, size: 5 },
        bodyTags: [],
      },
      logger,
    )
    index.upsertNonMdFile("state-image.png", 42)
    index.upsertNonMdFile("state-data.txt", 7)
    index.upsertNonMdFile("legacy.bin", 1)
    index.upsertFileContent(
      { filePath: "state-data.txt", rawContent: "file123", fileStat: { mtimeMs: 2200, size: 7 } },
      logger,
    )
    const executedSql: string[] = []
    const database = new Database(dbPath, { verbose: (sql) => executedSql.push(String(sql)) })
    onTestFinished(() => {
      database.close()
    })

    database.prepare("UPDATE non_md_files SET bytes = NULL WHERE path = ?").run("legacy.bin")
    const storedFiles = readStoredTimesAndSizes(database, { fileToolsEnabled: true })
    expect(storedFiles).toEqual({
      notes: new Map([["state-note.md", { mtime: 1100, bytes: 5 }]]),
      assetSizes: new Map<string, number | null>([
        ["state-image.png", 42],
        ["state-data.txt", 7],
        ["legacy.bin", null],
      ]),
      fileContent: new Map([["state-data.txt", { mtime: 2200, bytes: 7 }]]),
    })

    const readPlan = (table: string): string[] => {
      const tableQueries = executedSql.filter((sql) => sql.includes(`FROM ${table}`))
      return tableQueries.flatMap((sql) => {
        return database
          .prepare<[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
          .all()
          .map((step) => step.detail)
      })
    }
    expect(readPlan("notes")).toEqual(["SCAN notes USING COVERING INDEX idx_notes_file_state"])
    expect(readPlan("file_content")).toEqual([
      "SCAN file_content USING COVERING INDEX idx_file_content_file_state",
    ])
  })
})
