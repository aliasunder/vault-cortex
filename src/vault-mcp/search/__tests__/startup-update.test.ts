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
  utimes,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import Database from "better-sqlite3"
import * as fc from "fast-check"
import * as sqliteVec from "sqlite-vec"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { unusedPdfExtractor } from "../../../__tests__/helpers/pdf-extractor.js"
import { runsAsRoot } from "../../../__tests__/runs-as-root.js"
import { logger } from "../../../logger.js"
import type { PdfExtractor } from "../../vault-operations/pdf-extractor.js"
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
    embedder?: Embedder
    features?: Features
    pdfExtractor?: PdfExtractor
  } = {},
) => {
  const index = createSearchIndex(
    params.dbPath,
    options.embedder ?? createCountingEmbedder().embedder,
    undefined,
    options.features ?? ALL_FEATURES,
  )
  const update = await index.updateFromVault(
    {
      vaultPath: params.vaultPath,
      bodyTagParser: inProcessBodyTagParser,
      pdfExtractor: options.pdfExtractor ?? unusedPdfExtractor,
      maxFileBytes: 1_000_000,
    },
    logger,
  )
  const finishPasses = async (): Promise<void> => {
    await Promise.all([update.embedding, update.bodyTags, update.deepPartPass, update.pdfPass])
    await update.rereadKeptFiles()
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

const openDatabase = (dbPath: string): Database.Database => {
  const database = new Database(dbPath)
  sqliteVec.load(database)
  onTestFinished(() => {
    database.close()
  })
  return database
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
    const storedRows = readAllRows(vault.dbPath)

    await expect(
      startServer({ vaultPath: join(vault.directory, "missing"), dbPath: vault.dbPath }),
    ).rejects.toThrow(new Error(`vault folder not found: ${join(vault.directory, "missing")}`))

    expect(readAllRows(vault.dbPath)).toEqual(storedRows)
  })

  it("leaves no row for a changed note it cannot read, and points links at the next file of that name", async () => {
    const vault = await createVault({
      "B.md": "rootopal",
      "Other/B.md": "otheropal",
      "linker.md": "[[B]]",
    })
    await startAndFinish(vault)
    await vault.write("B.md", "rootjade")
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(readFile).mockImplementation(async (path, options) => {
      if (path === join(vault.vaultPath, "B.md")) throw new Error("controlled read failure")
      return actualFs.readFile(path, options)
    })
    onTestFinished(() => {
      vi.mocked(readFile).mockRestore()
    })
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    const { index } = await startServer(vault)

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped unreadable note", {
      path: "B.md",
      error: "[Error]: controlled read failure",
    })
    expect(searchPaths(index, "rootopal OR rootjade")).toEqual([])
    expect(index.getBacklinks({ path: "Other/B.md" }, logger).map(({ path }) => path)).toEqual([
      "linker.md",
    ])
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
    const oldDatabase = new Database(vault.dbPath)
    // As that release leaves its tables after b.txt was saved: b.txt has row 3 in file_content and
    // row 2 in file_content_fts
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
    await vault.write("b.txt", "newjade")

    await startServer(vault)

    const freshDbPath = join(vault.directory, "fresh.db")
    await startServer({ vaultPath: vault.vaultPath, dbPath: freshDbPath })
    expect(readForegroundRows(vault.dbPath)).toEqual(readForegroundRows(freshDbPath))
  })

  it("reads what a stopped start had not reached, and leaves nothing half-written", async () => {
    const vault = await createVault({ "a.md": "[[b]] firstamber", "b.md": "secondamber" })
    const stoppedIndex = createSearchIndex(vault.dbPath, undefined, undefined, ALL_FEATURES)
    // As a start leaves it that stops after the group holding a.md, with its link resolved already
    const { mtimeMs, size } = await stat(join(vault.vaultPath, "a.md"))
    stoppedIndex.upsertNote(
      withBodyTags({
        filePath: "a.md",
        rawContent: "[[b]] firstamber",
        fileStat: { mtimeMs, size },
      }),
      logger,
    )
    openDatabase(vault.dbPath).exec("UPDATE links SET target = 'b.md'")

    await startServer(vault)

    const freshDbPath = join(vault.directory, "fresh.db")
    await startServer({ vaultPath: vault.vaultPath, dbPath: freshDbPath })
    expect(readForegroundRows(vault.dbPath)).toEqual(readForegroundRows(freshDbPath))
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

  it("embeds nothing again when nothing changed", async () => {
    const vault = await createVault({ "note.md": "keptamber", "data.txt": "keptopal" })
    await startAndFinish(vault)
    const { embedder, embeddedTexts } = createCountingEmbedder()

    await startAndFinish(vault, { embedder })

    expect(embeddedTexts).toEqual([])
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

      const pass = update.rereadKeptFiles()
      await vi.waitFor(() => {
        expect(infoSpy).toHaveBeenCalledWith("vault re-read pass complete", expect.anything())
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

    await finishPasses()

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
    void update.rereadKeptFiles()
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

    const pass = update.rereadKeptFiles()
    await vi.waitFor(() => {
      expect(vi.mocked(readFile)).toHaveBeenCalledTimes(1)
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(readPathsSinceLastCall(vault.vaultPath)).toHaveLength(1)

    toolCall.resolve(undefined)
    await trackedCall
    await pass
    expect(readPathsSinceLastCall(vault.vaultPath).toSorted()).toContain("b.md")
  })

  it("lets a running tool call finish before it reads a large text file", async () => {
    const vault = await createVault({ "log.txt": "filler ".repeat(20_000) })
    await startAndFinish(vault)
    const { index, update } = await startServer(vault)
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())
    const toolCall = Promise.withResolvers<undefined>()
    const trackedCall = index.trackForegroundWork(() => toolCall.promise)

    const pass = update.rereadKeptFiles()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(infoSpy).not.toHaveBeenCalledWith("vault re-read pass complete", expect.anything())

    toolCall.resolve(undefined)
    await trackedCall
    await pass
    expect(infoSpy).toHaveBeenCalledWith("vault re-read pass complete", {
      files: 1,
      leftToWatcher: 0,
      failed: 0,
      durationMs: expect.any(Number),
    })
  })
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
      await index.embedNote({ notePath: path, rawContent: content, sourceVersion }, logger)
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
