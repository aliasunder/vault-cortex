/** Tests a start on an index an earlier start filled: what it reads before the server listens, what
 *  it keeps, and what the re-read pass makes of the kept files. */

import { createHash } from "node:crypto"
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { setImmediate as setImmediateAsync } from "node:timers/promises"
import Database from "better-sqlite3"
import * as fc from "fast-check"
import * as sqliteVec from "sqlite-vec"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import {
  createTestPdfExtractor,
  unusedPdfExtractor,
} from "../../../__tests__/helpers/pdf-extractor.js"
import { runsAsRoot } from "../../../__tests__/runs-as-root.js"
import { logger } from "../../../logger.js"
import { links } from "../../obsidian-markdown/links.js"
import type { PdfExtractor } from "../../vault-operations/pdf-extractor.js"
import { leadsToServerFolder } from "../../vault-operations/server-folders.js"
import type { BodyTagParser } from "../body-tag-parser.js"
import type { Embedder } from "../embedder.js"
import { createSearchIndex, type SearchIndex } from "../search-index.js"
import { inProcessBodyTagParser, withBodyTags } from "./body-tag-test-helpers.js"
import { DEFAULT_MODEL_STUB } from "./helpers/default-model-stub.js"
import { readAllRows, readForegroundRows } from "./helpers/stored-index-rows.js"

vi.mock("node:fs/promises", { spy: true })

const DIMENSIONS = 384

/** A vector that depends on the text alone, so two indexes of the same text hold the same bytes. */
const embedText = (text: string): Float32Array => {
  const digest = createHash("sha256").update(text).digest()
  return Float32Array.from({ length: DIMENSIONS }, (_unused, position) => {
    return (digest[position % digest.length] ?? 0) / 255
  })
}

const createCountingEmbedder = (vectorSettings = DEFAULT_MODEL_STUB.vectorSettings) => {
  const embeddedTexts: string[] = []
  const embedPassage = async (text: string): Promise<Float32Array> => {
    embeddedTexts.push(text)
    return embedText(text)
  }
  const embedder: Embedder = {
    vectorSettings,
    embedQuery: async (text) => embedText(text),
    embedPassage,
    embedPassages: (texts) => Promise.all(texts.map(embedPassage)),
  }
  return { embedder, embeddedTexts }
}

type Features = { memoryDir: string | undefined; fileToolsEnabled: boolean }

const ALL_FEATURES: Features = { memoryDir: "About Me", fileToolsEnabled: true }

const createVault = async (files: Record<string, string>) => {
  const directory = await mkdtemp(join(tmpdir(), "startup-update-"))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const vaultPath = join(directory, "vault")
  await mkdir(vaultPath)
  const write = async (path: string, content: string): Promise<void> => {
    await mkdir(dirname(join(vaultPath, path)), { recursive: true })
    await writeFile(join(vaultPath, path), content)
  }
  for (const [path, content] of Object.entries(files)) await write(path, content)
  return { directory, vaultPath, dbPath: join(directory, "index.db"), write }
}

/** Opens the index and brings it up to date, as a server start does before it listens. */
const startServer = async (
  params: { vaultPath: string; dbPath: string },
  options: {
    embedder?: Embedder | "off"
    features?: Features
    bodyTagParser?: BodyTagParser
    pdfExtractor?: PdfExtractor
    leadsToServerFolder?: (path: string) => boolean
  } = {},
) => {
  const { embedder = createCountingEmbedder().embedder } = options
  const index = createSearchIndex(
    params.dbPath,
    embedder === "off" ? undefined : embedder,
    undefined,
    options.features ?? ALL_FEATURES,
  )
  const update = await index.updateFromVault(
    {
      vaultPath: params.vaultPath,
      bodyTagParser: options.bodyTagParser ?? inProcessBodyTagParser,
      pdfExtractor: options.pdfExtractor ?? unusedPdfExtractor,
      maxFileBytes: 1_000_000,
      leadsToServerFolder: options.leadsToServerFolder ?? (() => false),
    },
    logger,
  )
  const finishPasses = async (): Promise<void> => {
    await Promise.all([update.embedding, update.bodyTags, update.pdfPass])
    await update.rereadStoredFiles()
  }
  return { index, update, finishPasses }
}

/** Runs a start and the background passes that follow it to their end. */
const startAndFinish = async (
  params: { vaultPath: string; dbPath: string },
  options: Parameters<typeof startServer>[1] = {},
) => {
  const started = await startServer(params, options)
  await started.finishPasses()
  return started
}

const canvasLinkingTo = (noteName: string): string => {
  return JSON.stringify({
    nodes: [{ id: "card", type: "text", text: `[[${noteName}]]`, x: 0, y: 0, width: 1, height: 1 }],
    edges: [],
  })
}

const openDatabase = (dbPath: string): Database.Database => {
  const database = new Database(dbPath)
  sqliteVec.load(database)
  onTestFinished(() => {
    database.close()
  })
  return database
}

/** Moves each vector of a table into a block of its own that is empty otherwise, as deletions can
 *  leave it. */
const spreadVectorsOverBlocks = (
  dbPath: string,
  tableName: "note_vectors" | "file_content_vectors",
) => {
  const database = openDatabase(dbPath)
  const storedVectors = database.prepare<[], { chunk_id: number; embedding: Buffer }>(
    `SELECT chunk_id, embedding FROM ${tableName} ORDER BY chunk_id`,
  )
  const insertVector = database.prepare(
    `INSERT INTO ${tableName} (chunk_id, embedding) VALUES (?, ?)`,
  )
  const deleteVector = database.prepare(`DELETE FROM ${tableName} WHERE chunk_id = ?`)
  const firstOtherKey = 1_000_000
  database.transaction(() => {
    for (const [blockIndex, { chunk_id, embedding }] of storedVectors.all().entries()) {
      deleteVector.run(BigInt(chunk_id))
      insertVector.run(BigInt(chunk_id), embedding)
      for (let slot = 1; slot < 1_024; slot++) {
        insertVector.run(BigInt(firstOtherKey + blockIndex * 1_024 + slot), embedding)
      }
    }
    database.prepare(`DELETE FROM ${tableName} WHERE chunk_id >= ?`).run(BigInt(firstOtherKey))
  })()
  return {
    readStoredVectors: () => storedVectors.all(),
    countBlocks: (): unknown => {
      return database.prepare(`SELECT COUNT(*) FROM ${tableName}_chunks`).pluck().get()
    },
  }
}

const searchPaths = (index: SearchIndex, query: string): string[] => {
  return index.fullTextSearch({ query }, logger).map((result) => result.path)
}

/** The vault paths whose text was read since the last call. */
const readPathsSinceLastCall = (vaultPath: string): string[] => {
  const paths = vi
    .mocked(readFile)
    .mock.calls.map(([path]) => String(path))
    .filter((path) => path.startsWith(`${vaultPath}/`))
    .map((path) => path.slice(vaultPath.length + 1))
  vi.mocked(readFile).mockClear()
  return paths
}

/** Gives the tables of a vault with a.txt ("keptamber") and b.txt ("oldopal") the shape of a release
 *  before the names column, after b.txt was saved: b.txt has row 3 in file_content and row 2 in
 *  file_content_fts. */
const restoreUnpairedFileRows = (dbPath: string): void => {
  const oldDatabase = new Database(dbPath)
  oldDatabase.exec(`
    DROP TABLE notes_fts;
    CREATE VIRTUAL TABLE notes_fts USING fts5(path UNINDEXED, title, content, metadata);
    DELETE FROM file_content_fts;
    UPDATE file_content SET rowid = 3 WHERE path = 'b.txt';
    UPDATE file_content SET rowid = 1 WHERE path = 'a.txt';
    INSERT INTO file_content_fts (rowid, path, title, content)
      VALUES (1, 'a.txt', 'a', 'keptamber'), (2, 'b.txt', 'b', 'oldopal');
  `)
  oldDatabase.close()
}

/** Gives the links table the shape of a release before the link_kind column. */
const restoreOldLinksTable = (dbPath: string): void => {
  const oldDatabase = new Database(dbPath)
  oldDatabase.exec(`
    DROP TABLE links;
    CREATE TABLE links (
      source TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY (source, target)
    );
  `)
  oldDatabase.close()
}

describe("a start on a stored index", () => {
  it("reads only the memory folder's notes when nothing changed, and answers from the stored rows", async () => {
    const vault = await createVault({
      "note.md": "keptamber",
      "board.canvas": JSON.stringify({ nodes: [], edges: [] }),
      "About Me/Me.md": "## Facts\n\n- **2026-01-05**: Prefers tea.\n",
    })
    await startAndFinish(vault)
    readPathsSinceLastCall(vault.vaultPath)

    const { index, update } = await startServer(vault)

    expect(readPathsSinceLastCall(vault.vaultPath)).toEqual(["About Me/Me.md"])
    expect(update.count).toBe(1)
    expect(searchPaths(index, "keptamber")).toEqual(["note.md"])
  })

  it("handles an edited, a new, a deleted and a renamed file before it returns", async () => {
    const vault = await createVault({
      "edited.md": "oldquartz",
      "deleted.md": "goneamber",
      "deleted.txt": "goneamber",
      "old-name.md": "renamedopal",
      "linker.md": "[[old-name]] [[new]] [[deleted]]",
    })
    await startAndFinish(vault)
    await vault.write("edited.md", "newquartz")
    await vault.write("new.md", "newjade")
    await rm(join(vault.vaultPath, "deleted.md"))
    await rm(join(vault.vaultPath, "deleted.txt"))
    await rename(join(vault.vaultPath, "old-name.md"), join(vault.vaultPath, "new-name.md"))

    const { index } = await startServer(vault)

    expect(searchPaths(index, "oldquartz")).toEqual([])
    expect(searchPaths(index, "newquartz")).toEqual(["edited.md"])
    expect(searchPaths(index, "newjade")).toEqual(["new.md"])
    expect(searchPaths(index, "goneamber")).toEqual([])
    expect(searchPaths(index, "renamedopal")).toEqual(["new-name.md"])
    // linker.md did not change, so these are its stored links, resolved again
    expect(
      openDatabase(vault.dbPath)
        .prepare(
          "SELECT link_text, target FROM links WHERE source = 'linker.md' ORDER BY link_text",
        )
        .all(),
    ).toEqual([
      { link_text: "deleted", target: "deleted" },
      { link_text: "new", target: "new.md" },
      { link_text: "old-name", target: "old-name" },
    ])
  })

  it("keeps the stored rows when the vault cannot be listed", async () => {
    const vault = await createVault({ "note.md": "keptamber" })
    await startAndFinish(vault)
    const healthyRows = readAllRows(vault.dbPath)
    const database = openDatabase(vault.dbPath)
    const orphanVector = Buffer.from(embedText("orphan").buffer)
    database
      .prepare("INSERT INTO note_vectors(chunk_id, embedding) VALUES (9999, ?)")
      .run(orphanVector)
    database
      .prepare("INSERT INTO file_content_vectors(chunk_id, embedding) VALUES (9999, ?)")
      .run(orphanVector)
    database
      .prepare("INSERT INTO memory_entry_vectors(entry_id, embedding) VALUES (9999, ?)")
      .run(orphanVector)
    const storedRows = readAllRows(vault.dbPath)
    expect(storedRows.vectorCounts).toEqual([{ notes: 2, files: 1, entries: 1 }])

    await expect(
      startServer({ vaultPath: join(vault.directory, "missing"), dbPath: vault.dbPath }),
    ).rejects.toThrow(new Error(`vault folder not found: ${join(vault.directory, "missing")}`))

    expect(readAllRows(vault.dbPath)).toEqual(storedRows)

    await startAndFinish(vault)

    expect(readAllRows(vault.dbPath)).toEqual(healthyRows)
  })

  const failReadsOf = async (failingPath: string): Promise<void> => {
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(readFile).mockImplementation(async (path, options) => {
      if (path === failingPath) throw new Error("controlled read failure")
      return actualFs.readFile(path, options)
    })
    onTestFinished(() => {
      vi.mocked(readFile).mockRestore()
    })
  }

  it("leaves no row for a changed note it cannot read, and points links at the next file of that name", async () => {
    const vault = await createVault({
      "B.md": "rootopal",
      "Other/B.md": "otheropal",
      "linker.md": "[[B]]",
    })
    await startAndFinish(vault)
    await vault.write("B.md", "rootjade")
    await failReadsOf(join(vault.vaultPath, "B.md"))
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    const { index } = await startServer(vault)

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped unreadable note", {
      path: "B.md",
      error: "[Error]: controlled read failure",
    })
    expect(searchPaths(index, "rootopal")).toEqual([])
    expect(searchPaths(index, "rootjade")).toEqual([])
    expect(
      openDatabase(vault.dbPath)
        .prepare("SELECT DISTINCT note_path FROM note_chunks ORDER BY note_path")
        .pluck()
        .all(),
    ).toEqual(["Other/B.md", "linker.md"])
    expect(index.getBacklinks({ path: "Other/B.md" }, logger).map(({ path }) => path)).toEqual([
      "linker.md",
    ])
  })

  it("leaves no text or link of a changed canvas it cannot read", async () => {
    const vault = await createVault({
      "note.md": "keptamber",
      "board.canvas": canvasLinkingTo("note"),
    })
    await startAndFinish(vault)
    await vault.write("board.canvas", canvasLinkingTo("another note"))
    await failReadsOf(join(vault.vaultPath, "board.canvas"))
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    await startServer(vault)

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped unreadable file", {
      path: "board.canvas",
      error: "[Error]: controlled read failure",
    })
    const database = openDatabase(vault.dbPath)
    expect(database.prepare("SELECT path FROM file_content").all()).toEqual([])
    expect(database.prepare("SELECT source FROM links").all()).toEqual([])
    expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([
      { path: "board.canvas" },
    ])
  })

  it.each([
    { label: "drops", code: "EACCES", recalledTexts: [] },
    { label: "keeps", code: "EIO", recalledTexts: ["- **2026-01-05**: Likes keptamber."] },
  ])(
    "$label the entries of a memory file whose read fails with $code",
    async ({ code, recalledTexts }) => {
      const vault = await createVault({
        "About Me/Me.md": "## Facts\n\n- **2026-01-05**: Likes keptamber.\n",
      })
      await startAndFinish(vault)
      const failure = Object.assign(new Error("controlled failure"), { code })
      vi.mocked(readFile).mockRejectedValue(failure)
      onTestFinished(() => {
        vi.mocked(readFile).mockRestore()
      })

      const { index } = await startServer(vault)

      const { entries } = await index.memoryRecall({ query: "keptamber" }, logger)
      expect(entries.map(({ text }) => text)).toEqual(recalledTexts)
    },
  )

  it("removes a memory file's derived entries after a failed stat and restores them at the next start", async () => {
    const content = "## Facts\n\n- **2026-01-05**: Likes keptamber.\n"
    const vault = await createVault({ "About Me/Me.md": content })
    await startAndFinish(vault)
    const before = readAllRows(vault.dbPath)
    expect(before.vectorCounts).toEqual([{ notes: 1, files: 0, entries: 1 }])
    const memoryPath = join(vault.vaultPath, "About Me/Me.md")
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    const failure = Object.assign(new Error("controlled stat failure"), { code: "EIO" })
    vi.mocked(stat).mockImplementation(async (path, options) => {
      if (path === memoryPath) throw failure
      return actualFs.stat(path, options)
    })
    onTestFinished(() => vi.mocked(stat).mockRestore())
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    const { index } = await startAndFinish(vault)

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped a file that could not be statted", {
      path: "About Me/Me.md",
      error: "[Error]: controlled stat failure",
    })
    expect((await index.memoryRecall({ query: "keptamber" }, logger)).entries).toEqual([])
    const failed = readAllRows(vault.dbPath)
    expect(failed.memoryEntries).toEqual([])
    expect(failed.memoryVectors).toEqual([])
    expect(failed.vectorCounts).toEqual([{ notes: 0, files: 0, entries: 0 }])
    expect(await readFile(memoryPath, "utf8")).toBe(content)
    vi.mocked(stat).mockRestore()

    const restored = await startAndFinish(vault)

    expect(
      (await restored.index.memoryRecall({ query: "keptamber" }, logger)).entries.map(
        ({ text }) => text,
      ),
    ).toEqual(["- **2026-01-05**: Likes keptamber."])
    const after = readAllRows(vault.dbPath)
    expect(after.memoryEntries).toEqual(before.memoryEntries)
    expect(after.memoryVectors).toEqual(before.memoryVectors)
    expect(after.vectorCounts).toEqual(before.vectorCounts)
  })

  it("leaves out a file whose link check fails, and indexes the others", async () => {
    const vault = await createVault({
      "healthy.md": "healthyamber",
      "unchecked.md": "uncheckedopal",
    })
    const uncheckedPath = join(vault.vaultPath, "unchecked.md")
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    const { index } = await startServer(vault, {
      leadsToServerFolder: (path) => {
        if (path === uncheckedPath) throw new Error("controlled link check failure")
        return false
      },
    })

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped a file that could not be statted", {
      path: "unchecked.md",
      error: "[Error]: controlled link check failure",
    })
    expect(searchPaths(index, "healthyamber")).toEqual(["healthy.md"])
    expect(searchPaths(index, "uncheckedopal")).toEqual([])
  })

  it("counts a note it cannot read as skipped in its log line", async () => {
    const vault = await createVault({ "kept.md": "keptamber", "broken.md": "brokenopal" })
    await failReadsOf(join(vault.vaultPath, "broken.md"))
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())

    await startServer(vault)

    expect(infoSpy).toHaveBeenCalledWith("updated index", {
      notesRead: 1,
      filesRead: 2,
      filesKept: 0,
      pathsRemoved: 0,
      orphanNoteVectorsRemoved: 0,
      orphanFileVectorsRemoved: 0,
      orphanMemoryVectorsRemoved: 0,
      skipped: 1,
    })
  })

  it("gives complete rows before it returns when file tools or the memory folder is switched on", async () => {
    const vault = await createVault({
      "data.txt": "fileamber",
      "About Me/Me.md": "## Facts\n\n- **2026-01-05**: Prefers tea.\n",
    })
    await startAndFinish(vault, { features: { memoryDir: undefined, fileToolsEnabled: false } })

    await startServer(vault)

    const freshDbPath = join(vault.directory, "fresh.db")
    await startServer({ vaultPath: vault.vaultPath, dbPath: freshDbPath })
    expect(readForegroundRows(vault.dbPath)).toEqual(readForegroundRows(freshDbPath))
  })

  it("recalls no entry of the earlier memory folder when the new one holds a file of the same name", async () => {
    const vault = await createVault({
      "A/Me.md": "## Facts\n\n- **2026-01-05**: From folder A.\n",
      "B/Me.md": "## Facts\n\n- **2026-01-06**: From folder B.\n",
    })
    await startAndFinish(vault, { features: { ...ALL_FEATURES, memoryDir: "A" } })

    await startServer(vault, { features: { ...ALL_FEATURES, memoryDir: "B" } })

    expect(
      openDatabase(vault.dbPath).prepare("SELECT file, entry_text FROM memory_entries").all(),
    ).toEqual([{ file: "Me", entry_text: "- **2026-01-06**: From folder B." }])
  })

  it("reads every file again after an upgrade from a release without the names column, and finds no deleted file", async () => {
    const vault = await createVault({ "kept.md": "keptamber", "gone.md": "goneopal" })
    await startAndFinish(vault)
    const oldDatabase = new Database(vault.dbPath)
    oldDatabase.exec(`
      DROP TABLE notes_fts;
      CREATE VIRTUAL TABLE notes_fts USING fts5(path UNINDEXED, title, content, metadata);
    `)
    oldDatabase.close()
    await rm(join(vault.vaultPath, "gone.md"))

    const { index, update } = await startServer(vault)

    expect(update.count).toBe(1)
    expect(searchPaths(index, "keptamber")).toEqual(["kept.md"])
    expect(searchPaths(index, "goneopal")).toEqual([])
  })

  it("finds a file once, by its current text, after an upgrade from a release that paired no file rows", async () => {
    const vault = await createVault({ "a.txt": "keptamber", "b.txt": "oldopal" })
    await startAndFinish(vault)
    restoreUnpairedFileRows(vault.dbPath)
    await vault.write("b.txt", "newjade")

    await startServer(vault)

    const freshDbPath = join(vault.directory, "fresh.db")
    await startServer({ vaultPath: vault.vaultPath, dbPath: freshDbPath })
    expect(readForegroundRows(vault.dbPath)).toEqual(readForegroundRows(freshDbPath))
  })

  it.each([
    {
      label: "the file keyword table",
      restoreOldTables: restoreUnpairedFileRows,
      lastStatement: "DROP TABLE IF EXISTS file_content_fts",
    },
    {
      label: "the note keyword table",
      restoreOldTables: restoreUnpairedFileRows,
      lastStatement: "DROP TABLE notes_fts",
    },
    {
      label: "the links table",
      restoreOldTables: restoreOldLinksTable,
      lastStatement: "DROP TABLE links",
    },
  ])(
    "gives complete rows after an upgrade that stopped once it had dropped $label",
    async ({ restoreOldTables, lastStatement }) => {
      const vault = await createVault({
        "a.txt": "keptamber",
        "b.txt": "oldopal",
        "linker.md": "[[target]]",
        "target.md": "keptjade",
      })
      await startAndFinish(vault)
      restoreOldTables(vault.dbPath)
      const realExec = Database.prototype.exec
      const execSpy = vi.spyOn(Database.prototype, "exec").mockImplementation(function (
        this: Database.Database,
        source: string,
      ) {
        const database = realExec.call(this, source)

        if (source === lastStatement) throw new Error("controlled stop")
        return database
      })
      onTestFinished(() => execSpy.mockRestore())
      expect(() => createSearchIndex(vault.dbPath, undefined, undefined, ALL_FEATURES)).toThrow(
        new Error("controlled stop"),
      )
      execSpy.mockRestore()

      await startServer(vault)

      const freshDbPath = join(vault.directory, "fresh.db")
      await startServer({ vaultPath: vault.vaultPath, dbPath: freshDbPath })
      expect(readForegroundRows(vault.dbPath)).toEqual(readForegroundRows(freshDbPath))
    },
  )

  it("resolves a link once, however many added files have the name it writes", async () => {
    const vault = await createVault({ "linker.md": "See [[Plan]]." })
    await startAndFinish(vault)
    for (const path of ["a/Plan.md", "b/Plan.md", "b/Plan.canvas", "c/Plan.txt"]) {
      await vault.write(path, "{}")
    }
    const resolveSpy = vi.spyOn(links, "resolveNoteOrAsset")
    onTestFinished(() => resolveSpy.mockRestore())

    const { index } = await startServer(vault)

    expect(resolveSpy.mock.calls.filter(([params]) => params.target === "Plan")).toHaveLength(1)
    expect(index.getBacklinks({ path: "a/Plan.md" }, logger).map(({ path }) => path)).toEqual([
      "linker.md",
    ])
  })

  it("points a link at an added canvas when another added file has the canvas's whole name", async () => {
    const vault = await createVault({ "linker.md": "See [[Trip]]." })
    await startAndFinish(vault)
    await vault.write("Trip.canvas", canvasLinkingTo("linker"))
    // An ".md" in any letter case is no part of the name a link is matched by, so both files match
    // [[Trip.canvas]] and only the canvas matches [[Trip]]
    await vault.write("Trip.canvas.MD", "text")

    const { index } = await startServer(vault)

    expect(index.getBacklinks({ path: "Trip.canvas" }, logger).map(({ path }) => path)).toEqual([
      "linker.md",
    ])
  })

  it("links a canvas again before it returns after an upgrade that dropped the links, with file tools off", async () => {
    const features: Features = { memoryDir: undefined, fileToolsEnabled: false }
    const vault = await createVault({
      "note.md": "keptamber",
      "board.canvas": canvasLinkingTo("note"),
    })
    await startAndFinish(vault, { features })
    restoreOldLinksTable(vault.dbPath)

    const { index } = await startServer(vault, { features })

    expect(index.getBacklinks({ path: "note.md" }, logger).map(({ path }) => path)).toEqual([
      "board.canvas",
    ])
  })

  it("links a canvas again after an upgrade from a release that stored no file sizes, with file tools off", async () => {
    const features: Features = { memoryDir: undefined, fileToolsEnabled: false }
    const vault = await createVault({
      "note.md": "keptamber",
      "board.canvas": canvasLinkingTo("note"),
    })
    await startAndFinish(vault, { features })
    restoreOldLinksTable(vault.dbPath)
    const oldDatabase = new Database(vault.dbPath)
    oldDatabase.exec(`
      DROP TABLE non_md_files;
      CREATE TABLE non_md_files (
        path TEXT PRIMARY KEY, base_path TEXT NOT NULL, basename TEXT NOT NULL
      );
      INSERT INTO non_md_files VALUES ('board.canvas', 'board', 'board');
    `)
    oldDatabase.close()

    const { index } = await startServer(vault, { features })

    expect(index.getBacklinks({ path: "note.md" }, logger).map(({ path }) => path)).toEqual([
      "board.canvas",
    ])
  })

  it("removes what embeddings and the memory folder stored for files deleted while they were off", async () => {
    const vault = await createVault({
      "kept.md": "keptamber",
      "gone.md": "goneamber",
      "kept.txt": "keptopal",
      "gone.txt": "goneopal",
      "About Me/Me.md": "## Facts\n\n- **2026-01-05**: Prefers tea.\n",
      "About Me/Gone.md": "## Facts\n\n- **2026-01-05**: Prefers rain.\n",
    })
    await startAndFinish(vault)
    for (const path of ["gone.md", "gone.txt", "About Me/Gone.md"]) {
      await rm(join(vault.vaultPath, path))
    }
    await startAndFinish(vault, {
      embedder: "off",
      features: { ...ALL_FEATURES, memoryDir: undefined },
    })
    const storedSources = () => {
      return openDatabase(vault.dbPath)
        .prepare(
          `SELECT note_path FROM note_chunks UNION SELECT file_path FROM file_content_chunks
           UNION SELECT file FROM memory_entries ORDER BY 1`,
        )
        .pluck()
        .all()
    }
    expect(storedSources()).toEqual([
      "About Me/Gone.md",
      "About Me/Me.md",
      "Gone",
      "Me",
      "gone.md",
      "gone.txt",
      "kept.md",
      "kept.txt",
    ])

    await startServer(vault)

    expect(storedSources()).toEqual(["About Me/Me.md", "Me", "kept.md", "kept.txt"])
  })

  it("removes the links of a canvas whose removal a stopped server left unfinished", async () => {
    const features: Features = { memoryDir: undefined, fileToolsEnabled: false }
    const vault = await createVault({
      "note.md": "keptamber",
      "board.canvas": canvasLinkingTo("note"),
    })
    const { index: stoppedIndex } = await startAndFinish(vault, { features })
    await rm(join(vault.vaultPath, "board.canvas"))
    // The first of the two writes the watcher makes for a deleted file
    stoppedIndex.removeNonMdFile("board.canvas")
    const linkSources = () => {
      return openDatabase(vault.dbPath).prepare("SELECT source FROM links").pluck().all()
    }
    expect(linkSources()).toEqual(["board.canvas"])

    await startServer(vault, { features })

    expect(linkSources()).toEqual([])
  })

  it.each([
    { extension: "canvas", grownBytes: 5 * 1024 * 1024 + 1 },
    { extension: "html", grownBytes: 16 * 1024 * 1024 + 1 },
    { extension: "py", grownBytes: 16 * 1024 * 1024 + 1 },
  ])(
    "skips the whole read of a .$extension file that grew past its limit after listing",
    async ({ extension, grownBytes }) => {
      const growingPath = `growing.${extension}`
      const keptContent = "<p>keptamber</p>"
      const vault = await createVault({ [growingPath]: "{}", "kept.html": keptContent })
      const growingFullPath = join(vault.vaultPath, growingPath)
      const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
      const grownPaths = new Set<string>()
      vi.mocked(stat).mockImplementation(async (path, options) => {
        const fileStat = await actualFs.stat(path, options)
        const shouldGrow = path === growingFullPath && !grownPaths.has(growingFullPath)

        if (shouldGrow) {
          grownPaths.add(growingFullPath)
          // The listing keeps this old stat; the read must observe the replacement's size.
          await writeFile(growingFullPath, Buffer.alloc(grownBytes, 32))
        }
        return fileStat
      })
      onTestFinished(() => vi.mocked(stat).mockRestore())
      vi.mocked(readFile).mockClear()

      await startAndFinish(vault, { embedder: "off" })

      expect(vi.mocked(readFile)).toHaveBeenCalledExactlyOnceWith(
        join(vault.vaultPath, "kept.html"),
      )
      expect(
        openDatabase(vault.dbPath)
          .prepare("SELECT path, content, bytes FROM file_content ORDER BY path")
          .all(),
      ).toEqual([
        { path: growingPath, content: "", bytes: 2 },
        { path: "kept.html", content: "keptamber", bytes: Buffer.byteLength(keptContent) },
      ])
    },
  )

  it("contains a failed read-time stat without reading the file", async () => {
    const vault = await createVault({ "page.html": "<p>keptamber</p>" })
    const pagePath = join(vault.vaultPath, "page.html")
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    const listedPaths = new Set<string>()
    const failure = Object.assign(new Error("controlled read-time stat failure"), { code: "EIO" })
    vi.mocked(stat).mockImplementation(async (path, options) => {
      if (path === pagePath) {
        if (listedPaths.has(pagePath)) throw failure
        listedPaths.add(pagePath)
      }
      return actualFs.stat(path, options)
    })
    onTestFinished(() => vi.mocked(stat).mockRestore())
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())
    vi.mocked(readFile).mockClear()

    await startAndFinish(vault, { embedder: "off" })

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped unreadable file", {
      path: "page.html",
      error: "[Error]: controlled read-time stat failure",
    })
    expect(vi.mocked(readFile)).not.toHaveBeenCalled()
    const database = openDatabase(vault.dbPath)
    expect(database.prepare("SELECT path FROM file_content").all()).toEqual([])
    expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([{ path: "page.html" }])
  })

  it("writes one group of files before it reads the next", async () => {
    // A group holds at most 256 files
    const notes = Array.from({ length: 257 }, (_unused, noteIndex) => [`${noteIndex}.md`, "text"])
    const vault = await createVault(Object.fromEntries(notes))
    const index = createSearchIndex(vault.dbPath, undefined, undefined, ALL_FEATURES)
    const countStoredNotes = openDatabase(vault.dbPath)
      .prepare("SELECT COUNT(*) FROM notes")
      .pluck()
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    const storedNotesAtRead: unknown[] = []
    vi.mocked(readFile).mockImplementation(async (path, options) => {
      storedNotesAtRead.push(countStoredNotes.get())
      return actualFs.readFile(path, options)
    })
    onTestFinished(() => {
      vi.mocked(readFile).mockRestore()
    })

    const { count } = await index.updateFromVault(
      {
        vaultPath: vault.vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: unusedPdfExtractor,
        maxFileBytes: 1_000_000,
        leadsToServerFolder: () => false,
      },
      logger,
    )

    expect(count).toBe(257)
    expect(storedNotesAtRead).toEqual([...Array<number>(256).fill(0), 256])
  })

  it("writes a byte-limited group before it reads the next HTML page", async () => {
    // Three 12 MiB pages exceed the 32 MiB group limit while each stays below the page limit.
    const page = `<p>amber</p>${" ".repeat(12 * 1024 * 1024)}`
    const vault = await createVault({ "first.html": page, "second.html": page, "third.html": page })
    const index = createSearchIndex(vault.dbPath, undefined, undefined, ALL_FEATURES)
    const database = openDatabase(vault.dbPath)
    const countStoredFiles = database.prepare("SELECT COUNT(*) FROM file_content").pluck()
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    const storedFilesAtRead: unknown[] = []
    vi.mocked(readFile).mockImplementation(async (path, options) => {
      storedFilesAtRead.push(countStoredFiles.get())
      return actualFs.readFile(path, options)
    })
    onTestFinished(() => vi.mocked(readFile).mockRestore())

    await index.updateFromVault(
      {
        vaultPath: vault.vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: unusedPdfExtractor,
        maxFileBytes: 1_000_000,
        leadsToServerFolder: () => false,
      },
      logger,
    )

    expect(storedFilesAtRead).toEqual([0, 0, 2])
    expect(database.prepare("SELECT path, content FROM file_content ORDER BY path").all()).toEqual([
      { path: "first.html", content: "amber" },
      { path: "second.html", content: "amber" },
      { path: "third.html", content: "amber" },
    ])
  })

  it.each([
    {
      label: "reads the target not reached by a stopped start",
      linkText: "b",
      removeTarget: false,
      fallback: false,
      expectedTarget: "b.md",
    },
    {
      label: "repairs an interrupted start's target removed while stopped",
      linkText: "b",
      removeTarget: true,
      fallback: false,
      expectedTarget: "b",
    },
    {
      label: "repairs an interrupted start's equal-text target to a kept fallback",
      linkText: "b.md",
      removeTarget: true,
      fallback: true,
      expectedTarget: "sub/b.md",
    },
  ])("$label", async ({ linkText, removeTarget, fallback, expectedTarget }) => {
    const sourceContent = `[[${linkText}]] firstamber`
    const vault = await createVault({
      "a.md": sourceContent,
      "b.md": "secondamber",
      ...(fallback ? { "sub/b.md": "fallbackjade" } : {}),
    })
    const stoppedIndex = createSearchIndex(vault.dbPath, undefined, undefined, ALL_FEATURES)

    if (fallback) {
      const { mtimeMs, size } = await stat(join(vault.vaultPath, "sub/b.md"))
      stoppedIndex.upsertNote(
        withBodyTags({
          filePath: "sub/b.md",
          rawContent: "fallbackjade",
          fileStat: { mtimeMs, size },
        }),
        logger,
      )
    }

    // The first group resolved against the full listing before the target's row was committed.
    const { mtimeMs, size } = await stat(join(vault.vaultPath, "a.md"))
    stoppedIndex.upsertNote(
      withBodyTags({ filePath: "a.md", rawContent: sourceContent, fileStat: { mtimeMs, size } }),
      logger,
    )
    const database = openDatabase(vault.dbPath)
    database.exec("UPDATE links SET target = 'b.md' WHERE source = 'a.md'")
    if (removeTarget) await rm(join(vault.vaultPath, "b.md"))

    await startServer(vault)

    expect(database.prepare("SELECT target FROM links WHERE source = 'a.md'").all()).toEqual([
      { target: expectedTarget },
    ])
    const freshDbPath = join(vault.directory, "fresh.db")
    await startServer({ vaultPath: vault.vaultPath, dbPath: freshDbPath })
    expect(readForegroundRows(vault.dbPath)).toEqual(readForegroundRows(freshDbPath))
  })

  it("keeps exact Canvas targets and unknown legacy link spellings during missing-target repair", async () => {
    const board = JSON.stringify({
      nodes: [{ id: "card", type: "file", file: "b.md", x: 0, y: 0, width: 1, height: 1 }],
      edges: [],
    })
    const vault = await createVault({
      "a.md": "[[b.md]]",
      "sub/b.md": "fallbackjade",
      "board.canvas": board,
    })
    await startAndFinish(vault)
    const database = openDatabase(vault.dbPath)
    database.exec(
      "UPDATE links SET target = 'b.md', link_text = '', link_name = '' WHERE source = 'a.md'",
    )

    await startServer(vault)

    expect(
      database
        .prepare("SELECT source, target, link_text, link_kind FROM links ORDER BY source")
        .all(),
    ).toEqual([
      { source: "a.md", target: "b.md", link_text: "", link_kind: "link" },
      { source: "board.canvas", target: "b.md", link_text: "b.md", link_kind: "exact-path" },
    ])
  })
})

describe("the re-read pass", () => {
  it("repairs a kept note's rows, and reads an edit that kept its size and time", async () => {
    const vault = await createVault({ "damaged.md": "rightamber #tagged", "edited.md": "oldjade" })
    await startAndFinish(vault)
    openDatabase(vault.dbPath).exec(
      "UPDATE notes SET title = 'Wrong', body_tags = '[]' WHERE path = 'damaged.md'",
    )
    const editedPath = join(vault.vaultPath, "edited.md")
    const { atime, mtime } = await stat(editedPath)
    await utimes(editedPath, atime, mtime)
    await startAndFinish(vault)
    await writeFile(editedPath, "newjade")
    await utimes(editedPath, atime, mtime)
    openDatabase(vault.dbPath).exec("UPDATE notes SET title = 'Wrong' WHERE path = 'damaged.md'")

    const { index, finishPasses } = await startServer(vault)
    expect(searchPaths(index, "newjade")).toEqual([])
    await finishPasses()

    expect(searchPaths(index, "newjade")).toEqual(["edited.md"])
    const freshDbPath = join(vault.directory, "fresh.db")
    await startAndFinish({ vaultPath: vault.vaultPath, dbPath: freshDbPath })
    expect(readAllRows(vault.dbPath)).toEqual(readAllRows(freshDbPath))
  })

  it("repairs the rows of kept files and of the links in them", async () => {
    const vault = await createVault({
      "target.md": "keptamber",
      "data.txt": "keptopal",
      "photo.png": "image data",
      "board.canvas": canvasLinkingTo("target"),
    })
    await startAndFinish(vault)
    openDatabase(vault.dbPath).exec(`
      UPDATE file_content SET title = 'Wrong', content = 'wrong';
      UPDATE file_content_fts SET title = 'Wrong', content = 'wrong';
      UPDATE links SET target = 'wrong.md';
    `)

    await startAndFinish(vault)

    const freshDbPath = join(vault.directory, "fresh.db")
    await startAndFinish({ vaultPath: vault.vaultPath, dbPath: freshDbPath })
    expect(readAllRows(vault.dbPath)).toEqual(readAllRows(freshDbPath))
  })

  it("finds a canvas edit that kept its size, with file tools off", async () => {
    const features: Features = { memoryDir: undefined, fileToolsEnabled: false }
    const vault = await createVault({
      "a.md": "keptamber",
      "b.md": "keptopal",
      "board.canvas": canvasLinkingTo("a"),
    })
    await startAndFinish(vault, { features })
    await vault.write("board.canvas", canvasLinkingTo("b"))
    const { index, finishPasses } = await startServer(vault, { features })
    const backlinkPaths = (path: string): string[] => {
      return index.getBacklinks({ path }, logger).map((backlink) => backlink.path)
    }
    // No row holds the canvas's time, so the start keeps its stored links
    expect(backlinkPaths("a.md")).toEqual(["board.canvas"])

    await finishPasses()

    expect(backlinkPaths("a.md")).toEqual([])
    expect(backlinkPaths("b.md")).toEqual(["board.canvas"])
  })

  it("reads the rest of a large text file the start indexed before any kept file", async () => {
    const vault = await createVault({ "kept.md": "keptamber" })
    await startAndFinish(vault)
    // Larger than the 100 KiB the start reads of it
    await vault.write("log.txt", "filler ".repeat(20_000))
    const { update } = await startServer(vault)
    vi.mocked(stat).mockClear()

    await update.rereadStoredFiles()

    // The pass checks a file's size and time just before it reads it
    expect(vi.mocked(stat)).toHaveBeenCalledTimes(2)
    expect(vi.mocked(stat)).toHaveBeenNthCalledWith(1, join(vault.vaultPath, "log.txt"))
    expect(vi.mocked(stat)).toHaveBeenNthCalledWith(2, join(vault.vaultPath, "kept.md"))
  })

  it("rereads kept notes before kept non-markdown files", async () => {
    const vault = await createVault({ "z-kept.md": "keptamber", "a-kept.txt": "keptopal" })
    await startAndFinish(vault)
    const { update } = await startServer(vault)
    vi.mocked(stat).mockClear()

    await update.rereadStoredFiles()

    expect(vi.mocked(stat)).toHaveBeenCalledTimes(2)
    expect(vi.mocked(stat)).toHaveBeenNthCalledWith(1, join(vault.vaultPath, "z-kept.md"))
    expect(vi.mocked(stat)).toHaveBeenNthCalledWith(2, join(vault.vaultPath, "a-kept.txt"))
  })

  it.each([
    { label: "on", fileToolsEnabled: true },
    { label: "off", fileToolsEnabled: false },
  ])(
    "gives a kept file the asset row of the current code, with file tools $label",
    async ({ fileToolsEnabled }) => {
      const vault = await createVault({ "photo.png": "image data", "data.txt": "keptopal" })
      const features = { memoryDir: "About Me", fileToolsEnabled }
      await startAndFinish(vault, { features })
      openDatabase(vault.dbPath).exec("UPDATE non_md_files SET base_path = 'x', basename = 'x'")

      await startAndFinish(vault, { features })

      const assetRows = openDatabase(vault.dbPath)
        .prepare("SELECT * FROM non_md_files ORDER BY path")
        .all()
      expect(assetRows).toEqual([
        { path: "data.txt", base_path: "data", basename: "data", bytes: 8 },
        { path: "photo.png", base_path: "photo", basename: "photo", bytes: 10 },
      ])
    },
  )

  it("embeds nothing again when nothing changed", async () => {
    const vault = await createVault({ "note.md": "keptamber", "data.txt": "keptopal" })
    await startAndFinish(vault)
    const { embedder, embeddedTexts } = createCountingEmbedder()

    await startAndFinish(vault, { embedder })

    expect(embeddedTexts).toEqual([])
  })

  /** A vault of four notes after its first start, with each note's vector in a block of its own that
   *  is empty otherwise. */
  const createVaultWithSparseVectors = async () => {
    const vault = await createVault({
      "one.md": "firstamber",
      "two.md": "secondjade",
      "three.md": "thirdopal",
      "four.md": "fourthquartz",
    })
    await startAndFinish(vault)
    return { vault, ...spreadVectorsOverBlocks(vault.dbPath, "note_vectors") }
  }

  it("compacts a vector table that deletions left almost empty, with no note edited", async () => {
    const { vault, readStoredVectors, countBlocks } = await createVaultWithSparseVectors()
    const vectorsBefore = readStoredVectors()
    expect(countBlocks()).toBe(4)

    await startAndFinish(vault)

    // Four vectors need one block, so at most two may stay
    await vi.waitFor(() => {
      expect(countBlocks()).toBe(2)
    })
    expect(readStoredVectors()).toEqual(vectorsBefore)
  })

  it("compacts nothing before the server listens when there is no PDF to read", async () => {
    const { vault, countBlocks } = await createVaultWithSparseVectors()

    const { update } = await startServer(vault)
    await update.pdfPass
    // A compaction would move its two blocks within a few turns of the event loop
    for (let turn = 0; turn < 50; turn++) await setImmediateAsync()

    expect(countBlocks()).toBe(4)
  })

  it("compacts the memory entry vectors after most entries are deleted", async () => {
    const factsWith = (entries: readonly string[]): string => {
      return `## Facts (newest first)\n\n${entries.join("\n")}\n`
    }
    const entries = Array.from({ length: 4 * 1_024 }, (_unused, index) => {
      return `- **2026-01-01**: entry ${String(index)}`
    })
    const vault = await createVault({ "About Me/Facts.md": factsWith(entries) })
    await startAndFinish(vault)
    const database = openDatabase(vault.dbPath)
    const countBlocks = (): unknown => {
      return database.prepare("SELECT COUNT(*) FROM memory_entry_vectors_chunks").pluck().get()
    }
    expect(countBlocks()).toBe(4)
    // Leaves one vector in each block
    const keptEntries = entries.filter((_entry, index) => index % 1_024 === 0)
    await vault.write("About Me/Facts.md", factsWith(keptEntries))

    await startAndFinish(vault)

    // Four vectors need one block, so at most two may stay
    await vi.waitFor(() => {
      expect(countBlocks()).toBe(2)
    })
  })

  it.each([
    {
      label: "file vectors with file tools off",
      tableName: "file_content_vectors",
      keyColumn: "chunk_id",
      features: { ...ALL_FEATURES, fileToolsEnabled: false },
    },
    {
      label: "memory entry vectors with no memory folder",
      tableName: "memory_entry_vectors",
      keyColumn: "entry_id",
      features: { ...ALL_FEATURES, memoryDir: undefined },
    },
  ])("leaves the $label as they are", async ({ tableName, keyColumn, features }) => {
    const vault = await createVault({ "one.md": "firstamber" })
    await startAndFinish(vault)
    const database = openDatabase(vault.dbPath)
    const countBlocks = (): unknown => {
      return database.prepare(`SELECT COUNT(*) FROM ${tableName}_chunks`).pluck().get()
    }
    const insertVector = database.prepare(
      `INSERT INTO ${tableName} (${keyColumn}, embedding) VALUES (?, ?)`,
    )
    const vector = Buffer.from(new Float32Array(DIMENSIONS).buffer)
    database.transaction(() => {
      for (let key = 1; key <= 4 * 1_024; key++) insertVector.run(BigInt(key), vector)
      // Leaves one vector in each block
      database.exec(`DELETE FROM ${tableName} WHERE ${keyColumn} % 1024 <> 0`)
    })()

    await startAndFinish(vault, { features })
    // A compaction would move its two blocks within a few turns of the event loop
    for (let turn = 0; turn < 50; turn++) await setImmediateAsync()

    expect(countBlocks()).toBe(4)
  })

  it("leaves the vector tables as they are with embeddings off", async () => {
    const { vault, countBlocks } = await createVaultWithSparseVectors()

    const { index } = await startAndFinish(vault, { embedder: "off" })
    const sourceVersion = index.upsertFileContent(
      { filePath: "new.txt", rawContent: "newtext", fileStat: { mtimeMs: 1_000, size: 7 } },
      logger,
    )
    await index.embedFileContent({ filePath: "new.txt", sourceVersion }, logger)
    // A compaction would move its two blocks within a few turns of the event loop
    for (let turn = 0; turn < 50; turn++) await setImmediateAsync()

    expect(countBlocks()).toBe(4)
  })

  it("embeds every kept note after a commit is added to the model's name", async () => {
    const vault = await createVault({ "note.md": "keptamber", "data.txt": "keptopal" })
    await startAndFinish(vault)
    const { embedder, embeddedTexts } = createCountingEmbedder({
      ...DEFAULT_MODEL_STUB.vectorSettings,
      model: `${DEFAULT_MODEL_STUB.vectorSettings.model}@${"a".repeat(40)}`,
    })

    await startAndFinish(vault, { embedder })

    expect(embeddedTexts.toSorted()).toEqual(["data\n\nkeptopal", "note\n\nkeptamber"])
  })

  it.each([
    {
      label: "a first start",
      earlierFiles: undefined,
      totals: { notes: 1, chunksEmbedded: 1 },
    },
    {
      label: "a restart with one new note",
      earlierFiles: { "kept.md": "keptopal", "data.txt": "keptjade" },
      totals: { notes: 2, chunksEmbedded: 1 },
    },
  ])(
    "logs that embedding is complete only once the files read before listening are embedded, on $label",
    async ({ earlierFiles, totals }) => {
      const vault = await createVault(earlierFiles ?? {})

      if (earlierFiles) await startAndFinish(vault)
      await vault.write("new.md", "newamber")
      const { embedder } = createCountingEmbedder()
      const model = Promise.withResolvers<undefined>()
      const heldEmbedder: Embedder = {
        ...embedder,
        embedPassage: async (text) => {
          await model.promise
          return embedder.embedPassage(text)
        },
      }
      const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
      onTestFinished(() => infoSpy.mockRestore())
      const embeddingSummaries = () => {
        return infoSpy.mock.calls.filter(([message]) => message === "embedding pass complete")
      }
      const { update } = await startServer(vault, { embedder: heldEmbedder })

      const pass = update.rereadStoredFiles()
      await vi.waitFor(() => {
        expect(infoSpy).toHaveBeenCalledWith("vault re-read pass complete", {
          files: earlierFiles ? 2 : 0,
          leftToWatcher: 0,
          failed: 0,
          durationMs: expect.any(Number),
        })
      })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(embeddingSummaries()).toEqual([])

      model.resolve(undefined)
      await pass
      expect(embeddingSummaries()).toEqual([["embedding pass complete", totals]])
    },
  )

  /** Holds the pass's read of one note until released. */
  const holdReadOf = async (heldPath: string) => {
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    const readStarted = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    vi.mocked(readFile).mockImplementation(async (path, options) => {
      const content = await actualFs.readFile(path, options)

      if (path === heldPath) {
        readStarted.resolve(undefined)
        await release.promise
      }
      return content
    })
    onTestFinished(() => {
      release.resolve(undefined)
      vi.mocked(readFile).mockRestore()
    })
    return { readStarted: readStarted.promise, release: () => release.resolve(undefined) }
  }

  it("does not replace a note written while the pass was reading it", async () => {
    const vault = await createVault({ "note.md": "oldamber" })
    await startAndFinish(vault)
    const { index, finishPasses } = await startServer(vault)
    const heldRead = await holdReadOf(join(vault.vaultPath, "note.md"))
    const passes = finishPasses()
    await heldRead.readStarted

    index.upsertNote(
      withBodyTags({
        filePath: "note.md",
        rawContent: "newamber",
        fileStat: { mtimeMs: 5000, size: 8 },
      }),
      logger,
    )
    heldRead.release()
    await passes

    expect(searchPaths(index, "oldamber")).toEqual([])
    expect(searchPaths(index, "newamber")).toEqual(["note.md"])
  })

  it("does not bring back a note removed while the pass was reading it", async () => {
    const vault = await createVault({ "note.md": "oldamber" })
    await startAndFinish(vault)
    const { index, finishPasses } = await startServer(vault)
    const heldRead = await holdReadOf(join(vault.vaultPath, "note.md"))
    const passes = finishPasses()
    await heldRead.readStarted

    index.removeNote("note.md")
    heldRead.release()
    await passes

    expect(searchPaths(index, "oldamber")).toEqual([])
  })

  it("leaves a file that changed after the start to the watcher", async () => {
    const vault = await createVault({ "note.md": "oldamber" })
    await startAndFinish(vault)
    const { index, finishPasses } = await startServer(vault)
    await vault.write("note.md", "newer amber text")
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())

    await finishPasses()

    expect(infoSpy).toHaveBeenCalledWith("vault re-read pass complete", {
      files: 1,
      leftToWatcher: 1,
      failed: 0,
      durationMs: expect.any(Number),
    })
    expect(searchPaths(index, "oldamber")).toEqual(["note.md"])
    expect(searchPaths(index, "newer")).toEqual([])
  })

  it("keeps the rows of a note it cannot read", async () => {
    const vault = await createVault({ "note.md": "keptamber" })
    await startAndFinish(vault)
    const { index, finishPasses } = await startServer(vault)
    vi.mocked(readFile).mockRejectedValue(new Error("controlled read failure"))
    onTestFinished(() => {
      vi.mocked(readFile).mockRestore()
    })
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    await finishPasses()

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped unreadable note", {
      path: "note.md",
      error: "[Error]: controlled read failure",
    })
    expect(searchPaths(index, "keptamber")).toEqual(["note.md"])
  })

  it("logs a failure, and still embeds the task texts it stored", async () => {
    const vault = await createVault({ "note.md": "- [ ] Water plants" })
    await startAndFinish(vault, { embedder: "off" })
    // As an index holds them that a release without task texts filled
    openDatabase(vault.dbPath).exec("DELETE FROM task_tag_texts; DELETE FROM task_tag_texts_fts;")
    const { embedder, embeddedTexts } = createCountingEmbedder()
    const { update } = await startServer(vault, {
      embedder,
      bodyTagParser: {
        parse: async () => {
          throw new Error("controlled parser failure")
        },
        close: async () => undefined,
      },
    })
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    onTestFinished(() => errorSpy.mockRestore())

    await expect(update.rereadStoredFiles()).rejects.toThrow(new Error("controlled parser failure"))

    expect(errorSpy).toHaveBeenCalledExactlyOnceWith("vault re-read pass failed", {
      error: "[Error]: controlled parser failure",
    })
    await vi.waitFor(() => {
      expect(embeddedTexts).toContain("Water plants")
    })
  })

  it("raises no unhandled rejection when it fails and its caller does not await it", async () => {
    const vault = await createVault({ "note.md": "keptamber" })
    await startAndFinish(vault)
    const { update } = await startServer(vault, {
      bodyTagParser: {
        parse: async () => {
          throw new Error("controlled parser failure")
        },
        close: async () => undefined,
      },
    })
    const failureLogged = Promise.withResolvers<undefined>()
    const errorSpy = vi.spyOn(logger, "error").mockImplementation((message) => {
      if (message === "vault re-read pass failed") failureLogged.resolve(undefined)
    })
    const onUnhandledRejection = vi.fn()
    process.on("unhandledRejection", onUnhandledRejection)
    onTestFinished(() => {
      process.off("unhandledRejection", onUnhandledRejection)
      errorSpy.mockRestore()
    })

    // As server.ts calls it; an unhandled rejection would stop the server
    void update.rereadStoredFiles()
    await failureLogged.promise
    // Node reports an unhandled rejection once the current turn's promise callbacks have run
    await new Promise((resolve) => setImmediate(resolve))

    expect(onUnhandledRejection).not.toHaveBeenCalled()
  })

  it.each([{ code: "EACCES" }, { code: "EPERM" }])(
    "drops the text of a kept note whose read is refused with $code",
    async ({ code }) => {
      const vault = await createVault({ "note.md": "keptamber" })
      await startAndFinish(vault)
      const { index, finishPasses } = await startServer(vault)
      expect(searchPaths(index, "keptamber")).toEqual(["note.md"])
      const refusal = Object.assign(new Error("controlled refusal"), { code })
      vi.mocked(readFile).mockRejectedValue(refusal)
      onTestFinished(() => {
        vi.mocked(readFile).mockRestore()
      })

      await finishPasses()

      expect(searchPaths(index, "keptamber")).toEqual([])
    },
  )

  it.skipIf(runsAsRoot)(
    "drops the text of a kept note and file it may no longer read",
    async () => {
      const vault = await createVault({ "note.md": "keptamber", "data.txt": "keptamber" })
      await startAndFinish(vault)
      const { index, finishPasses } = await startServer(vault)
      const storedFilePaths = () => {
        return openDatabase(vault.dbPath).prepare("SELECT path FROM file_content").pluck().all()
      }
      expect(searchPaths(index, "keptamber")).toEqual(["note.md"])
      expect(storedFilePaths()).toEqual(["data.txt"])
      await chmod(join(vault.vaultPath, "note.md"), 0o000)
      await chmod(join(vault.vaultPath, "data.txt"), 0o000)

      await finishPasses()
      expect(searchPaths(index, "keptamber")).toEqual([])
      expect(storedFilePaths()).toEqual([])

      const { index: nextIndex } = await startServer(vault)
      expect(searchPaths(nextIndex, "keptamber")).toEqual([])
      expect(storedFilePaths()).toEqual([])
    },
  )

  it("does not read a kept file that a link to the data folder replaced, and keeps its rows", async () => {
    const vault = await createVault({ "note.md": "keptamber", "data.txt": "keptamber" })
    const dataFolder = join(vault.directory, "data")
    await mkdir(dataFolder)
    vi.stubEnv("VAULT_PATH", vault.vaultPath)
    vi.stubEnv("INDEX_DB_PATH", join(dataFolder, "index.db"))
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    // The same size and time as the kept files, so only the link check tells them apart
    const serverFile = join(dataFolder, "state")
    await writeFile(serverFile, "serveropl")
    const keptPaths = ["note.md", "data.txt"].map((path) => join(vault.vaultPath, path))
    for (const path of [serverFile, ...keptPaths]) await utimes(path, 1_000, 1_000)
    await startAndFinish(vault, { leadsToServerFolder })
    const { index, finishPasses } = await startServer(vault, { leadsToServerFolder })
    for (const path of keptPaths) {
      await rm(path)
      await symlink(serverFile, path)
    }
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => {
      infoSpy.mockRestore()
      warnSpy.mockRestore()
    })

    await finishPasses()

    expect(infoSpy).toHaveBeenCalledWith("vault re-read pass complete", {
      files: 2,
      leftToWatcher: 2,
      failed: 0,
      durationMs: expect.any(Number),
    })
    expect(warnSpy).toHaveBeenCalledTimes(2)
    for (const path of ["note.md", "data.txt"]) {
      expect(warnSpy).toHaveBeenCalledWith("skipped a link to the server's own files", { path })
    }
    expect(searchPaths(index, "keptamber")).toEqual(["note.md"])
    expect(searchPaths(index, "serveropl")).toEqual([])
    expect(
      openDatabase(vault.dbPath).prepare("SELECT path, content FROM file_content").all(),
    ).toEqual([{ path: "data.txt", content: "keptamber" }])
  })

  it.each([{ fileName: "note.md" }, { fileName: "page.html" }])(
    "drops the text of a kept $fileName that becomes a refused link between its stat and its read",
    async ({ fileName }) => {
      const vault = await createVault({ [fileName]: "keptamber" })
      const filePath = join(vault.vaultPath, fileName)
      await startAndFinish(vault)
      // The start and the pass each stat the file once, and the pass then reads it
      const refusesThirdCheck = vi
        .fn<(path: string) => boolean>()
        .mockReturnValueOnce(false)
        .mockReturnValueOnce(false)
        .mockReturnValue(true)
      const { finishPasses } = await startServer(vault, { leadsToServerFolder: refusesThirdCheck })
      const storedContents = () => {
        const query = "SELECT content FROM notes UNION ALL SELECT content FROM file_content"
        return openDatabase(vault.dbPath).prepare(query).pluck().all()
      }
      expect(storedContents()).toEqual(["keptamber"])
      vi.mocked(readFile).mockClear()
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
      onTestFinished(() => warnSpy.mockRestore())

      await finishPasses()

      expect(refusesThirdCheck.mock.calls).toEqual([[filePath], [filePath], [filePath]])
      expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped a link to the server's own files", {
        path: fileName,
      })
      expect(readFile).not.toHaveBeenCalled()
      expect(storedContents()).toEqual([])
    },
  )

  it.each([
    { fileName: "note.md", code: "EIO", keptContents: ["keptamber"] },
    { fileName: "page.html", code: "EIO", keptContents: ["keptamber"] },
    { fileName: "note.md", code: "EACCES", keptContents: [] },
    { fileName: "page.html", code: "EACCES", keptContents: [] },
  ])(
    "treats a failed link check ($code) of a kept $fileName like a failed read",
    async ({ fileName, code, keptContents }) => {
      const vault = await createVault({ [fileName]: "keptamber" })
      await startAndFinish(vault)
      // The start and the pass each stat the file once, and the pass then reads it
      const failsThirdCheck = vi
        .fn<(path: string) => boolean>()
        .mockReturnValueOnce(false)
        .mockReturnValueOnce(false)
        .mockImplementation(() => {
          throw Object.assign(new Error("controlled link check failure"), { code })
        })
      const { finishPasses } = await startServer(vault, { leadsToServerFolder: failsThirdCheck })
      const storedContents = () => {
        const query = "SELECT content FROM notes UNION ALL SELECT content FROM file_content"
        return openDatabase(vault.dbPath).prepare(query).pluck().all()
      }
      vi.mocked(readFile).mockClear()
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
      onTestFinished(() => warnSpy.mockRestore())

      await finishPasses()

      expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped unreadable file", {
        path: fileName,
        error: "[Error]: controlled link check failure",
      })
      expect(readFile).not.toHaveBeenCalled()
      expect(storedContents()).toEqual(keptContents)
    },
  )

  it("keeps a large text file's text past its search row", async () => {
    // The search row holds the first 100 KiB
    const vault = await createVault({ "log.txt": `${"filler ".repeat(20_000)}lateopal` })
    await startAndFinish(vault)
    const storedRows = readAllRows(vault.dbPath)

    await startAndFinish(vault)

    expect(readAllRows(vault.dbPath)).toEqual(storedRows)
    expect(
      openDatabase(vault.dbPath)
        .prepare("SELECT path FROM file_content_deep_fts WHERE file_content_deep_fts MATCH ?")
        .all("lateopal"),
    ).toEqual([{ path: "log.txt" }])
  })

  it("does not hold back a changed note's new body tag", async () => {
    const vault = await createVault({ "kept.md": "Kept", "changed.md": "Old #stale" })
    await startAndFinish(vault)
    await vault.write("changed.md", "New text #fresh")
    const { index, update } = await startServer(vault)
    const heldRead = await holdReadOf(join(vault.vaultPath, "kept.md"))
    void update.rereadStoredFiles()
    await heldRead.readStarted

    await update.bodyTags

    const pathsTagged = (tag: string): string[] => {
      return index.searchByTag({ tag }, logger).map(({ path }) => path)
    }
    expect(pathsTagged("fresh")).toEqual(["changed.md"])
    expect(pathsTagged("stale")).toEqual([])
  })

  it("gives way to a running tool call", async () => {
    const vault = await createVault({ "a.md": "one", "b.md": "two" })
    await startAndFinish(vault)
    const { index, update } = await startServer(vault)
    // Each read takes two seconds on this clock, so the pass is due to wait after every file
    const clockSpy = vi
      .spyOn(performance, "now")
      .mockImplementation(() => vi.mocked(readFile).mock.calls.length * 2000)
    onTestFinished(() => clockSpy.mockRestore())
    const toolCall = Promise.withResolvers<undefined>()
    const trackedCall = index.trackForegroundWork(() => toolCall.promise)
    readPathsSinceLastCall(vault.vaultPath)

    const pass = update.rereadStoredFiles()
    await vi.waitFor(() => {
      expect(vi.mocked(readFile)).toHaveBeenCalledTimes(1)
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const readsDuringCall = readPathsSinceLastCall(vault.vaultPath)
    expect(readsDuringCall).toHaveLength(1)

    toolCall.resolve(undefined)
    await trackedCall
    await pass
    const readsAfterCall = readPathsSinceLastCall(vault.vaultPath)
    expect([...readsDuringCall, ...readsAfterCall].toSorted()).toEqual(["a.md", "b.md"])
  })

  // Whole-file reads check size again after the pass checks source freshness.
  it.each([
    { label: "text file", path: "log.txt", statCalls: 1 },
    { label: "script", path: "tool.py", statCalls: 2 },
    { label: "HTML page", path: "page.html", statCalls: 2 },
  ])(
    "lets a running tool call finish before it reads a large $label",
    async ({ path, statCalls }) => {
      const vault = await createVault({ [path]: "filler ".repeat(20_000) })
      await startAndFinish(vault)
      const { index, update } = await startServer(vault)
      const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
      onTestFinished(() => infoSpy.mockRestore())
      const toolCall = Promise.withResolvers<undefined>()
      const trackedCall = index.trackForegroundWork(() => toolCall.promise)
      vi.mocked(stat).mockClear()

      const pass = update.rereadStoredFiles()
      await new Promise((resolve) => setTimeout(resolve, 100))
      // The pass checks a file's size and time just before it reads it
      expect(vi.mocked(stat)).not.toHaveBeenCalled()

      toolCall.resolve(undefined)
      await trackedCall
      await pass
      expect(vi.mocked(stat)).toHaveBeenCalledTimes(statCalls)
      expect(vi.mocked(stat)).toHaveBeenNthCalledWith(1, join(vault.vaultPath, path))
      expect(vi.mocked(stat)).toHaveBeenNthCalledWith(statCalls, join(vault.vaultPath, path))
      expect(infoSpy).toHaveBeenCalledWith("vault re-read pass complete", {
        files: 1,
        leftToWatcher: 0,
        failed: 0,
        durationMs: expect.any(Number),
      })
    },
  )
})

describe("a kept PDF", () => {
  const createPdfVault = () => createVault({ "paper.pdf": "%PDF-1.4 stand-in" })

  const pdfExtractorReturning = (
    extractForIndex: PdfExtractor["extractForIndex"],
  ): PdfExtractor => ({ ...unusedPdfExtractor, extractForIndex })

  const extractAmber = pdfExtractorReturning(async (request) => ({
    status: "extracted",
    result:
      request.firstPage === 1
        ? { text: "pdfamber", totalPages: 2, nextPage: 2 }
        : { text: "lateopal", totalPages: 2, nextPage: undefined },
  }))

  it("is found by its text before the pass reads it again, and its late pages after", async () => {
    const vault = await createPdfVault()
    await startAndFinish(vault, { pdfExtractor: extractAmber })
    const extraction = Promise.withResolvers<undefined>()
    const { embedder, embeddedTexts } = createCountingEmbedder()
    const { index, finishPasses } = await startServer(vault, {
      embedder,
      pdfExtractor: pdfExtractorReturning(async (request, requestLogger) => {
        await extraction.promise
        return extractAmber.extractForIndex(request, requestLogger)
      }),
    })

    const beforeRead = await index.hybridSearch({ query: "pdfamber" }, logger)
    expect(beforeRead.results.map(({ path }) => path)).toEqual(["paper.pdf"])
    extraction.resolve(undefined)
    await finishPasses()

    const lateText = openDatabase(vault.dbPath)
      .prepare("SELECT content FROM file_content_deep_fts")
      .all()
    expect(lateText).toEqual([{ content: "lateopal" }])
    expect(embeddedTexts).toEqual([])
  })

  it("is read again after a new PDF, which search finds by its name only until then", async () => {
    const vault = await createPdfVault()
    await startAndFinish(vault, { pdfExtractor: extractAmber })
    await vault.write("new.pdf", "%PDF-1.4 a new stand-in")
    const firstPageReads: string[] = []

    await startAndFinish(vault, {
      pdfExtractor: pdfExtractorReturning(async (request, requestLogger) => {
        if (request.firstPage === 1) firstPageReads.push(request.path)
        return extractAmber.extractForIndex(request, requestLogger)
      }),
    })

    expect(firstPageReads).toEqual(["new.pdf", "paper.pdf"])
  })

  it("has its vector table compacted after the PDF pass, before any file is read again", async () => {
    const vault = await createVault({
      "one.pdf": "%PDF-1.4 stand-in",
      "two.pdf": "%PDF-1.4 stand-in",
      "three.pdf": "%PDF-1.4 stand-in",
      "four.pdf": "%PDF-1.4 stand-in",
    })
    await startAndFinish(vault, { pdfExtractor: extractAmber })
    const { readStoredVectors, countBlocks } = spreadVectorsOverBlocks(
      vault.dbPath,
      "file_content_vectors",
    )
    const vectorsBefore = readStoredVectors()
    expect(countBlocks()).toBe(4)

    const { update } = await startServer(vault, { pdfExtractor: extractAmber })
    await update.pdfPass

    // Four vectors need one block, so at most two may stay
    await vi.waitFor(() => {
      expect(countBlocks()).toBe(2)
    })
    expect(readStoredVectors()).toEqual(vectorsBefore)
  })

  it.skipIf(runsAsRoot)(
    "is found by its name only once the server may no longer read it",
    async () => {
      const vault = await createPdfVault()
      await startAndFinish(vault, { pdfExtractor: extractAmber })
      await chmod(join(vault.vaultPath, "paper.pdf"), 0o000)

      // The real extractor, whose child process reports why a read failed
      const { index } = await startAndFinish(vault, {
        pdfExtractor: createTestPdfExtractor(vault.vaultPath),
      })

      const { files, fileChunks, deepParts } = readAllRows(vault.dbPath)
      expect({ files, fileChunks, deepParts }).toEqual({
        files: [expect.objectContaining({ path: "paper.pdf", content: "" })],
        fileChunks: [],
        deepParts: [],
      })
      const byName = await index.hybridSearch({ query: "paper" }, logger)
      expect(byName.results.map(({ path }) => path)).toEqual(["paper.pdf"])
    },
  )

  it("keeps its text, chunks and vectors when it cannot be read again", async () => {
    const vault = await createPdfVault()
    await startAndFinish(vault, { pdfExtractor: extractAmber })
    const storedRows = readAllRows(vault.dbPath)
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    await startAndFinish(vault, {
      pdfExtractor: pdfExtractorReturning(async () => {
        throw new Error("controlled extraction failure")
      }),
    })

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("PDF content pass could not index file", {
      path: "paper.pdf",
      error: "[Error]: controlled extraction failure",
    })
    expect(readAllRows(vault.dbPath)).toEqual(storedRows)
  })

  it("loses its older version's chunks when a stopped start left it without text and it cannot be read", async () => {
    const vault = await createPdfVault()
    await startAndFinish(vault, { pdfExtractor: extractAmber })
    await vault.write("paper.pdf", "%PDF-1.4 a changed stand-in")
    // This start stops before the PDF pass reads the changed file
    await startServer(vault, {
      pdfExtractor: pdfExtractorReturning(async () => ({ status: "cancelled" })),
    })
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    const failingExtractor = pdfExtractorReturning(async () => {
      throw new Error("controlled extraction failure")
    })

    await startAndFinish(vault, { pdfExtractor: failingExtractor })

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("PDF content pass could not index file", {
      path: "paper.pdf",
      error: "[Error]: controlled extraction failure",
    })
    const freshDbPath = join(vault.directory, "fresh.db")
    await startAndFinish(
      { vaultPath: vault.vaultPath, dbPath: freshDbPath },
      { pdfExtractor: failingExtractor },
    )
    expect(readAllRows(vault.dbPath)).toEqual(readAllRows(freshDbPath))
  })
})

describe("random changes across restarts", () => {
  const PATHS = [
    "Note.md",
    "a/Note.md",
    "a/b/Note.md",
    "Plan.md",
    "a/Plan.md",
    "About Me/Me.md",
    "Note.png",
    "a/Plan.txt",
    "Plan.canvas",
    "page.html",
  ]
  const LINK_TEXTS = ["Note", "a/Note", "Plan", "Plan.txt", "Note.png", "Me", "../Plan", "nowhere"]

  const changeArbitrary = fc.record({
    path: fc.constantFrom(...PATHS),
    action: fc.constantFrom("write", "write", "write", "remove"),
    word: fc.constantFrom("amber", "opal", "jade"),
    linkTexts: fc.uniqueArray(fc.constantFrom(...LINK_TEXTS), { maxLength: 3 }),
    tag: fc.constantFrom("garden", "work"),
  })
  type VaultChange = {
    path: string
    action: string
    word: string
    linkTexts: string[]
    tag: string
  }

  const buildContent = ({ path, word, linkTexts, tag }: VaultChange): string => {
    const wikilinks = linkTexts.map((linkText) => `[[${linkText}]]`).join(" ")

    if (path.endsWith(".canvas")) {
      const cards = [
        { id: "text", type: "text", text: `${word} ${wikilinks}`, x: 0, y: 0, width: 1, height: 1 },
        { id: "file", type: "file", file: "a/Plan.txt", x: 0, y: 0, width: 1, height: 1 },
      ]
      return JSON.stringify({ nodes: cards, edges: [] })
    }
    if (path.endsWith(".html")) return `<html><body><p>${word}</p></body></html>`
    if (!path.endsWith(".md")) return word
    return [
      `---\ntags: [${tag}]\naliases: [${word} alias]\n---`,
      `# ${word}\n\n${word} ${wikilinks} #${word}/${tag}`,
      `- [ ] Buy ${word} 📅 2026-01-05`,
      `## Facts\n\n- **2026-01-05**: Likes ${word}.\n`,
    ].join("\n\n")
  }

  // Counts the files written, so each write gets a time of its own
  let writtenFiles = 0

  /** Applies a change to the vault's files, and returns the content of a written file. Two writes
   *  in one tick of the disk's clock would share a time, and a start cannot tell such a pair of
   *  equal size apart, so each write's time is set a second after the last one's. */
  const applyToVault = async (vaultPath: string, change: VaultChange): Promise<string | null> => {
    const fullPath = join(vaultPath, change.path)

    if (change.action === "remove") {
      await rm(fullPath, { force: true })
      return null
    }
    await mkdir(dirname(fullPath), { recursive: true })
    const content = buildContent(change)
    await writeFile(fullPath, content)
    writtenFiles++
    const writtenAt = new Date(Date.UTC(2026, 0, 1) + writtenFiles * 1000)
    await utimes(fullPath, writtenAt, writtenAt)
    return content
  }

  /** Applies a change's index writes, as the watcher does for an event while the server runs. */
  const applyToIndex = async (params: {
    index: SearchIndex
    vaultPath: string
    path: string
    content: string | null
  }): Promise<void> => {
    const { index, vaultPath, path, content } = params
    const isNote = path.endsWith(".md")

    if (content === null) {
      if (isNote) {
        index.removeNote(path)
        return
      }
      index.removeNonMdFile(path)
      index.removeFileContent({ filePath: path }, logger)
      return
    }
    const { mtimeMs, size } = await stat(join(vaultPath, path))
    const fileStat = { mtimeMs, size }

    if (isNote) {
      const sourceVersion = index.upsertNote(
        withBodyTags({ filePath: path, rawContent: content, fileStat }),
        logger,
      )
      await index.embedNote({ notePath: path, sourceVersion }, logger)
      return
    }
    index.upsertNonMdFile(path, size)
    if (path.endsWith(".png")) {
      index.upsertFileNameOnly({ filePath: path, fileStat }, logger)
      return
    }
    const sourceVersion = index.upsertFileContent(
      { filePath: path, rawContent: content, fileStat },
      logger,
    )
    await index.embedFileContent({ filePath: path, sourceVersion }, logger)
  }

  it("end with the rows of a fresh index, before and after the background passes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(changeArbitrary, { minLength: 1, maxLength: 10 }),
        fc.array(changeArbitrary, { maxLength: 6 }),
        fc.array(changeArbitrary, { maxLength: 6 }),
        async (initialFiles, changesWhileRunning, changesWhileDown) => {
          const directory = await mkdtemp(join(tmpdir(), "startup-random-"))
          const vault = { vaultPath: join(directory, "vault"), dbPath: join(directory, "kept.db") }
          const freshStart = { ...vault, dbPath: join(directory, "fresh.db") }
          try {
            await mkdir(vault.vaultPath)
            for (const change of initialFiles) await applyToVault(vault.vaultPath, change)
            const { index } = await startAndFinish(vault)

            for (const change of changesWhileRunning) {
              const content = await applyToVault(vault.vaultPath, change)
              await applyToIndex({
                index,
                vaultPath: vault.vaultPath,
                path: change.path,
                content,
              })
            }
            for (const change of changesWhileDown) await applyToVault(vault.vaultPath, change)

            const restarted = await startServer(vault)
            const fresh = await startServer(freshStart)
            expect(readForegroundRows(vault.dbPath)).toEqual(readForegroundRows(freshStart.dbPath))

            await restarted.finishPasses()
            await fresh.finishPasses()
            expect(readAllRows(vault.dbPath)).toEqual(readAllRows(freshStart.dbPath))
          } finally {
            await rm(directory, { recursive: true, force: true })
          }
        },
      ),
      { numRuns: 40 },
    )
  }, 60_000)
})
