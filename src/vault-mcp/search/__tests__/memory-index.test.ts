import { unusedPdfExtractor } from "../../../__tests__/helpers/pdf-extractor.js"
import { describe, it, expect, vi, onTestFinished } from "vitest"
import { mkdtemp, rm, writeFile, mkdir, unlink } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import Database from "better-sqlite3"
import * as sqliteVec from "sqlite-vec"
vi.mock("sqlite-vec", { spy: true })
import { createSearchIndex } from "../search-index.js"
import { logger } from "../../../logger.js"
import { inProcessBodyTagParser, withBodyTags } from "./body-tag-test-helpers.js"
import { DEFAULT_MODEL_STUB } from "./helpers/default-model-stub.js"

/** Read-only inspection connection — needs the vec extension loaded so the
 *  memory_entry_vectors virtual table is queryable from outside the factory. */
const openInspectConnection = (dbPath: string): Database.Database => {
  const inspect = new Database(dbPath, { readonly: true })
  sqliteVec.load(inspect)
  return inspect
}

const DIMENSIONS = 384

/** Creates a mock embedder that returns deterministic embeddings. */
const createMockEmbedder = () => ({
  ...DEFAULT_MODEL_STUB,
  embedPassage: vi.fn().mockResolvedValue(new Float32Array(DIMENSIONS).fill(0.1)),
  embedPassages: vi.fn(async (texts: readonly string[]): Promise<Float32Array[]> => {
    return texts.map(() => new Float32Array(DIMENSIONS).fill(0.1))
  }),
})

/** Builds a fileStat object for upsertNote. Defaults to size 100. */
const testStat = (mtimeMs: number, size = 100): { mtimeMs: number; size: number } => ({
  mtimeMs,
  size,
})

/** Total entry texts sent to the embedder across all embedPassages calls —
 *  the observable that proves how many entries were actually (re-)embedded. */
const totalTextsEmbedded = (embedder: ReturnType<typeof createMockEmbedder>): number =>
  embedder.embedPassages.mock.calls.reduce((sum, [texts]) => sum + texts.length, 0)

/** File-backed index plus a second read-only connection for asserting raw
 *  table state — :memory: databases can't be inspected from outside the
 *  factory closure (same approach as the warm-DB migration tests). */
const createInspectableMemoryIndex = async (options?: { withEmbedder?: boolean }) => {
  const dir = await mkdtemp(join(tmpdir(), "memory-index-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const dbPath = join(dir, "index.db")
  const embedder = (options?.withEmbedder ?? true) ? createMockEmbedder() : undefined
  const index = createSearchIndex(dbPath, embedder, undefined, {
    memoryDir: "About Me",
  })
  const inspect = openInspectConnection(dbPath)
  onTestFinished(() => {
    inspect.close()
  })
  return { index, embedder, inspect, dir }
}

type EntryRow = {
  file: string
  section: string
  entry_date: string
  entry_text: string
  entry_index: number
}

const selectEntryRows = (inspect: Database.Database): EntryRow[] =>
  inspect
    .prepare<[], EntryRow>(
      `SELECT file, section, entry_date, entry_text, entry_index
       FROM memory_entries ORDER BY file, entry_index`,
    )
    .all()

const countVectors = (inspect: Database.Database): number => {
  const row = inspect
    .prepare<[], { n: number }>(`SELECT COUNT(*) AS n FROM memory_entry_vectors`)
    .get()

  if (row === undefined) throw new Error("count query returned no row")
  return row.n
}

const OPINIONS_V1 = `---
title: Opinions
---

# Opinions

## Code patterns (newest first)

- **2026-07-02**: Wrap function bodies in braces.
- **2026-05-07**: Immutable over mutable.

## Process (newest first)

- **2026-06-25**: Sequential over parallel review.
`

const OPINION_ROWS: EntryRow[] = [
  {
    file: "Opinions",
    section: "Code patterns (newest first)",
    entry_date: "2026-07-02",
    entry_text: "- **2026-07-02**: Wrap function bodies in braces.",
    entry_index: 0,
  },
  {
    file: "Opinions",
    section: "Code patterns (newest first)",
    entry_date: "2026-05-07",
    entry_text: "- **2026-05-07**: Immutable over mutable.",
    entry_index: 1,
  },
  {
    file: "Opinions",
    section: "Process (newest first)",
    entry_date: "2026-06-25",
    entry_text: "- **2026-06-25**: Sequential over parallel review.",
    entry_index: 2,
  },
]

describe("memory entry indexing", () => {
  it("indexes a memory file's dated entries as exact rows", async () => {
    const { index, inspect } = await createInspectableMemoryIndex()
    index.upsertNote(
      withBodyTags({
        filePath: "About Me/Opinions.md",
        rawContent: OPINIONS_V1,
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(selectEntryRows(inspect)).toEqual(OPINION_ROWS)
  })

  it("does not index entries for a note outside the memory dir", async () => {
    const { index, inspect } = await createInspectableMemoryIndex()
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/journal.md",
        rawContent: OPINIONS_V1,
        fileStat: testStat(1000),
      }),
      logger,
    )
    // The note itself was indexed (the trigger ran) — only the entry
    // extraction is memory-dir-scoped.
    const noteResults = index.fullTextSearch({ query: "immutable", filters: {} }, logger)
    expect(noteResults.map((result) => result.path)).toEqual(["Projects/journal.md"])
    expect(selectEntryRows(inspect)).toEqual([])
  })

  // No memory tool takes the name "Opinions.md", so recall must not offer it
  it("does not index entries for a memory file whose name ends in .md twice", async () => {
    const { index, inspect } = await createInspectableMemoryIndex()
    index.upsertNote(
      withBodyTags({
        filePath: "About Me/Opinions.md.md",
        rawContent: OPINIONS_V1,
        fileStat: testStat(1000),
      }),
      logger,
    )
    // The note itself was indexed (the trigger ran) — only the entry
    // extraction leaves it out.
    const noteResults = index.fullTextSearch({ query: "immutable", filters: {} }, logger)
    expect(noteResults.map((result) => result.path)).toEqual(["About Me/Opinions.md.md"])
    expect(selectEntryRows(inspect)).toEqual([])
  })

  it("does not index entries for a note nested below the memory dir", async () => {
    const { index, inspect } = await createInspectableMemoryIndex()
    index.upsertNote(
      withBodyTags({
        filePath: "About Me/archive/Old.md",
        rawContent: OPINIONS_V1,
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(selectEntryRows(inspect)).toEqual([])
  })

  it("embeds each entry once with the file-and-section-prefixed text", async () => {
    const { index, embedder } = await createInspectableMemoryIndex()

    if (embedder === undefined) throw new Error("embedder required")
    const sourceVersion = index.upsertNote(
      withBodyTags({
        filePath: "About Me/Opinions.md",
        rawContent: OPINIONS_V1,
        fileStat: testStat(1000),
      }),
      logger,
    )
    await index.embedNote(
      { sourceVersion: sourceVersion, notePath: "About Me/Opinions.md", rawContent: OPINIONS_V1 },
      logger,
    )
    expect(embedder.embedPassages).toHaveBeenCalledExactlyOnceWith([
      "Opinions > Code patterns (newest first)\n- **2026-07-02**: Wrap function bodies in braces.",
      "Opinions > Code patterns (newest first)\n- **2026-05-07**: Immutable over mutable.",
      "Opinions > Process (newest first)\n- **2026-06-25**: Sequential over parallel review.",
    ])
  })

  it("re-embeds exactly one entry when a new entry is appended at the top of a section", async () => {
    const { index, embedder, inspect } = await createInspectableMemoryIndex()

    if (embedder === undefined) throw new Error("embedder required")
    const originalSourceVersion = index.upsertNote(
      withBodyTags({
        filePath: "About Me/Opinions.md",
        rawContent: OPINIONS_V1,
        fileStat: testStat(1000),
      }),
      logger,
    )
    await index.embedNote(
      {
        sourceVersion: originalSourceVersion,
        notePath: "About Me/Opinions.md",
        rawContent: OPINIONS_V1,
      },
      logger,
    )
    embedder.embedPassages.mockClear()

    // Top-insert (the memory append default) shifts every later entry's
    // index — hash-identity reconciliation must still see them as unchanged.
    const withTopAppend = OPINIONS_V1.replace(
      "- **2026-07-02**: Wrap function bodies in braces.",
      "- **2026-07-11**: Newest opinion lands on top.\n- **2026-07-02**: Wrap function bodies in braces.",
    )
    const updatedSourceVersion = index.upsertNote(
      withBodyTags({
        filePath: "About Me/Opinions.md",
        rawContent: withTopAppend,
        fileStat: testStat(2000),
      }),
      logger,
    )
    await index.embedNote(
      {
        sourceVersion: updatedSourceVersion,
        notePath: "About Me/Opinions.md",
        rawContent: withTopAppend,
      },
      logger,
    )

    expect(embedder.embedPassages).toHaveBeenCalledExactlyOnceWith([
      "Opinions > Code patterns (newest first)\n- **2026-07-11**: Newest opinion lands on top.",
    ])
    // The shifted entries kept their rows; indices were refreshed in place.
    expect(selectEntryRows(inspect).map((row) => row.entry_index)).toEqual([0, 1, 2, 3])
    expect(countVectors(inspect)).toBe(4)
  })

  it("re-embeds only an edited entry and replaces its vector", async () => {
    const { index, embedder, inspect } = await createInspectableMemoryIndex()

    if (embedder === undefined) throw new Error("embedder required")
    const originalSourceVersion = index.upsertNote(
      withBodyTags({
        filePath: "About Me/Opinions.md",
        rawContent: OPINIONS_V1,
        fileStat: testStat(1000),
      }),
      logger,
    )
    await index.embedNote(
      {
        sourceVersion: originalSourceVersion,
        notePath: "About Me/Opinions.md",
        rawContent: OPINIONS_V1,
      },
      logger,
    )
    embedder.embedPassages.mockClear()

    const withEdit = OPINIONS_V1.replace(
      "- **2026-05-07**: Immutable over mutable.",
      "- **2026-05-07**: Immutable over mutable, always.",
    )
    const updatedSourceVersion = index.upsertNote(
      withBodyTags({
        filePath: "About Me/Opinions.md",
        rawContent: withEdit,
        fileStat: testStat(2000),
      }),
      logger,
    )
    await index.embedNote(
      {
        sourceVersion: updatedSourceVersion,
        notePath: "About Me/Opinions.md",
        rawContent: withEdit,
      },
      logger,
    )

    expect(embedder.embedPassages).toHaveBeenCalledExactlyOnceWith([
      "Opinions > Code patterns (newest first)\n- **2026-05-07**: Immutable over mutable, always.",
    ])
    expect(selectEntryRows(inspect)).toEqual(
      OPINION_ROWS.with(1, {
        file: "Opinions",
        section: "Code patterns (newest first)",
        entry_date: "2026-05-07",
        entry_text: "- **2026-05-07**: Immutable over mutable, always.",
        entry_index: 1,
      }),
    )
    expect(countVectors(inspect)).toBe(3)
  })

  it("deletes the row and vector of a pruned entry so recall storage no longer holds it", async () => {
    // The living-file case from the entry-policy convention: an entry pruned
    // from a current-state memory file must vanish from the entry index.
    const { index, embedder, inspect } = await createInspectableMemoryIndex()

    if (embedder === undefined) throw new Error("embedder required")
    const sourceVersion = index.upsertNote(
      withBodyTags({
        filePath: "About Me/Routines.md",
        rawContent: OPINIONS_V1,
        fileStat: testStat(1000),
      }),
      logger,
    )
    await index.embedNote(
      { sourceVersion: sourceVersion, notePath: "About Me/Routines.md", rawContent: OPINIONS_V1 },
      logger,
    )
    expect(selectEntryRows(inspect)).toEqual(
      OPINION_ROWS.map((row) => ({ ...row, file: "Routines" })),
    )
    expect(countVectors(inspect)).toBe(3)

    const withPrune = OPINIONS_V1.replace("- **2026-05-07**: Immutable over mutable.\n", "")
    index.upsertNote(
      withBodyTags({
        filePath: "About Me/Routines.md",
        rawContent: withPrune,
        fileStat: testStat(2000),
      }),
      logger,
    )
    expect(selectEntryRows(inspect)).toEqual([
      {
        file: "Routines",
        section: "Code patterns (newest first)",
        entry_date: "2026-07-02",
        entry_text: "- **2026-07-02**: Wrap function bodies in braces.",
        entry_index: 0,
      },
      {
        file: "Routines",
        section: "Process (newest first)",
        entry_date: "2026-06-25",
        entry_text: "- **2026-06-25**: Sequential over parallel review.",
        entry_index: 1,
      },
    ])
    expect(countVectors(inspect)).toBe(2)
  })

  it("removeNote clears the file's entry rows, FTS rows, and vectors", async () => {
    const { index, inspect } = await createInspectableMemoryIndex()
    const sourceVersion = index.upsertNote(
      withBodyTags({
        filePath: "About Me/Opinions.md",
        rawContent: OPINIONS_V1,
        fileStat: testStat(1000),
      }),
      logger,
    )
    await index.embedNote(
      { sourceVersion: sourceVersion, notePath: "About Me/Opinions.md", rawContent: OPINIONS_V1 },
      logger,
    )
    expect(selectEntryRows(inspect)).toEqual(OPINION_ROWS)

    index.removeNote("About Me/Opinions.md")
    expect(selectEntryRows(inspect)).toEqual([])
    expect(countVectors(inspect)).toBe(0)
    const ftsCount = inspect
      .prepare<[], { n: number }>(`SELECT COUNT(*) AS n FROM memory_entries_fts`)
      .get()
    expect(ftsCount?.n).toBe(0)
  })

  it("treats a rename as delete plus create, re-embedding under the new file name", async () => {
    const { index, embedder, inspect } = await createInspectableMemoryIndex()

    if (embedder === undefined) throw new Error("embedder required")
    const originalSourceVersion = index.upsertNote(
      withBodyTags({
        filePath: "About Me/Opinions.md",
        rawContent: OPINIONS_V1,
        fileStat: testStat(1000),
      }),
      logger,
    )
    await index.embedNote(
      {
        sourceVersion: originalSourceVersion,
        notePath: "About Me/Opinions.md",
        rawContent: OPINIONS_V1,
      },
      logger,
    )
    embedder.embedPassages.mockClear()

    // The watcher delivers a rename as unlink + add.
    index.removeNote("About Me/Opinions.md")
    const updatedSourceVersion = index.upsertNote(
      withBodyTags({
        filePath: "About Me/Beliefs.md",
        rawContent: OPINIONS_V1,
        fileStat: testStat(2000),
      }),
      logger,
    )
    await index.embedNote(
      {
        sourceVersion: updatedSourceVersion,
        notePath: "About Me/Beliefs.md",
        rawContent: OPINIONS_V1,
      },
      logger,
    )

    const rows = selectEntryRows(inspect)
    expect(rows.map((row) => row.file)).toEqual(["Beliefs", "Beliefs", "Beliefs"])
    // One-time full re-embed under the new name — the documented rename cost.
    expect(totalTextsEmbedded(embedder)).toBe(3)
  })

  it("maintains entry rows and FTS without an embedder, creating no vector table", async () => {
    const { index, inspect } = await createInspectableMemoryIndex({
      withEmbedder: false,
    })
    index.upsertNote(
      withBodyTags({
        filePath: "About Me/Opinions.md",
        rawContent: OPINIONS_V1,
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(selectEntryRows(inspect)).toEqual(OPINION_ROWS)
    const vectorTable = inspect
      .prepare<[], { name: string }>(
        `SELECT name FROM sqlite_master WHERE name = 'memory_entry_vectors'`,
      )
      .get()
    expect(vectorTable).toBeUndefined()
  })

  it("creates no memory tables when no memoryDir is configured", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memory-index-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const dbPath = join(dir, "index.db")
    const index = createSearchIndex(dbPath)
    index.upsertNote(
      withBodyTags({
        filePath: "About Me/Opinions.md",
        rawContent: OPINIONS_V1,
        fileStat: testStat(1000),
      }),
      logger,
    )
    const inspect = new Database(dbPath, { readonly: true })
    onTestFinished(() => {
      inspect.close()
    })
    const memoryTables = inspect
      .prepare<[], { name: string }>(
        `SELECT name FROM sqlite_master WHERE name LIKE 'memory_entries%' AND type IN ('table', 'view')`,
      )
      .all()
    expect(memoryTables).toEqual([])
  })
})

describe("memory embedding source versions", () => {
  it("keeps a committed first batch while rejecting a superseded second batch and recovers", async () => {
    const { index, embedder, inspect } = await createInspectableMemoryIndex()

    if (!embedder) throw new Error("embedder required")
    const entryTexts = Array.from({ length: 17 }, (_, entryIndex) => {
      return `- **2026-07-01**: Practice ${String(entryIndex)} improves reliability.`
    })
    const content = `## Practices\n\n${entryTexts.join("\n")}`
    const secondBatchStarted = Promise.withResolvers<undefined>()
    const secondBatchModel = Promise.withResolvers<Float32Array[]>()
    embedder.embedPassages.mockImplementationOnce(async (texts) => {
      return texts.map(() => new Float32Array(DIMENSIONS).fill(0.1))
    })
    embedder.embedPassages.mockImplementationOnce(() => {
      secondBatchStarted.resolve(undefined)
      return secondBatchModel.promise
    })
    const originalVersion = index.upsertNote(
      withBodyTags({
        filePath: "About Me/Opinions.md",
        rawContent: content,
        fileStat: testStat(1000),
      }),
      logger,
    )
    const staleJob = index.embedNote(
      { notePath: "About Me/Opinions.md", rawContent: content, sourceVersion: originalVersion },
      logger,
    )
    await secondBatchStarted.promise
    const firstBatchVectors = inspect
      .prepare(
        "SELECT entry_id, hex(embedding) AS embedding FROM memory_entry_vectors ORDER BY entry_id",
      )
      .all()
    const firstBatchEmbedding = Buffer.from(new Float32Array(DIMENSIONS).fill(0.1).buffer)
      .toString("hex")
      .toUpperCase()
    expect(firstBatchVectors).toEqual(
      Array.from({ length: 16 }, (_, entryIndex) => ({
        entry_id: entryIndex + 1,
        embedding: firstBatchEmbedding,
      })),
    )
    const replacementText = "- **2026-07-01**: Replacement practice improves recovery."
    const replacementContent = `## Practices\n\n${[...entryTexts.slice(0, 16), replacementText].join("\n")}`
    const replacementVersion = index.upsertNote(
      withBodyTags({
        filePath: "About Me/Opinions.md",
        rawContent: replacementContent,
        fileStat: testStat(1000),
      }),
      logger,
    )
    secondBatchModel.resolve([new Float32Array(DIMENSIONS).fill(0.9)])
    await staleJob

    expect(embedder.embedPassages).toHaveBeenCalledTimes(2)
    expect(
      inspect
        .prepare(
          "SELECT entry_id, hex(embedding) AS embedding FROM memory_entry_vectors ORDER BY entry_id",
        )
        .all(),
    ).toEqual(firstBatchVectors)
    expect(selectEntryRows(inspect).map((row) => row.entry_text)).toEqual([
      ...entryTexts.slice(0, 16),
      replacementText,
    ])
    embedder.embedPassages.mockClear()
    await index.embedNote(
      {
        notePath: "About Me/Opinions.md",
        rawContent: replacementContent,
        sourceVersion: replacementVersion,
      },
      logger,
    )
    expect(embedder.embedPassages).toHaveBeenCalledExactlyOnceWith([
      `Opinions > Practices\n${replacementText}`,
    ])
    expect(countVectors(inspect)).toBe(17)
    expect(
      inspect
        .prepare(
          "SELECT entry_id, hex(embedding) AS embedding FROM memory_entry_vectors ORDER BY entry_id LIMIT 16",
        )
        .all(),
    ).toEqual(firstBatchVectors)
  })

  it.each(["delete", "recreate", "prune"] as const)(
    "stops an obsolete 17-entry batch after a source %s",
    async (mutation) => {
      const { index, embedder, inspect } = await createInspectableMemoryIndex()

      if (!embedder) throw new Error("embedder required")
      const entryTexts = Array.from({ length: 17 }, (_, entryIndex) => {
        return `- **2026-07-01**: Practice ${String(entryIndex)} improves reliability.`
      })
      const content = `# Opinions\n\n## Practices\n\n${entryTexts.join("\n")}`
      const firstBatchStarted = Promise.withResolvers<undefined>()
      const batchModel = Promise.withResolvers<Float32Array[]>()
      embedder.embedPassages.mockImplementationOnce(() => {
        firstBatchStarted.resolve(undefined)
        return batchModel.promise
      })
      const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {})
      onTestFinished(() => debugSpy.mockRestore())
      const originalVersion = index.upsertNote(
        withBodyTags({
          filePath: "About Me/Opinions.md",
          rawContent: content,
          fileStat: testStat(1000),
        }),
        logger,
      )
      const originalIds = inspect
        .prepare<[], { id: number }>("SELECT id FROM memory_entries ORDER BY id")
        .all()
        .map((row) => row.id)
      expect(originalIds).toEqual(Array.from({ length: 17 }, (_, entryIndex) => entryIndex + 1))
      const staleJob = index.embedNote(
        { notePath: "About Me/Opinions.md", rawContent: content, sourceVersion: originalVersion },
        logger,
      )
      await firstBatchStarted.promise

      const replacementContent =
        mutation === "prune"
          ? "# Opinions\n\n## Practices\n\n- **2026-07-01**: Current replacement practice."
          : content

      if (mutation !== "prune") index.removeNote("About Me/Opinions.md")
      const replacementVersion =
        mutation === "delete"
          ? null
          : index.upsertNote(
              withBodyTags({
                filePath: "About Me/Opinions.md",
                rawContent: replacementContent,
                fileStat: testStat(1000),
              }),
              logger,
            )
      batchModel.resolve(Array.from({ length: 16 }, () => new Float32Array(384).fill(0.1)))
      await staleJob

      // Check the stale batch before replacement work can repair its state.
      expect(embedder.embedPassages).toHaveBeenCalledTimes(1)
      expect(countVectors(inspect)).toBe(0)
      const expectedEntryTexts = {
        delete: [],
        prune: ["- **2026-07-01**: Current replacement practice."],
        recreate: entryTexts,
      }
      expect(selectEntryRows(inspect).map((row) => row.entry_text)).toEqual(
        expectedEntryTexts[mutation],
      )
      expect(debugSpy).toHaveBeenCalledWith("skipped obsolete embedding", {
        path: "About Me/Opinions.md",
      })
      const replacementIds = inspect
        .prepare<[], { id: number }>("SELECT id FROM memory_entries ORDER BY id")
        .all()
        .map((row) => row.id)
      expect(replacementIds.filter((entryId) => originalIds.includes(entryId))).toEqual([])

      if (replacementVersion === null) return
      embedder.embedPassages.mockClear()
      await index.embedNote(
        {
          notePath: "About Me/Opinions.md",
          rawContent: replacementContent,
          sourceVersion: replacementVersion,
        },
        logger,
      )
      expect(embedder.embedPassages).toHaveBeenCalledTimes(mutation === "prune" ? 1 : 2)
      expect(countVectors(inspect)).toBe(replacementIds.length)
      expect(
        inspect
          .prepare<[], { entry_id: number }>(
            "SELECT entry_id FROM memory_entry_vectors ORDER BY entry_id",
          )
          .all()
          .map((row) => row.entry_id),
      ).toEqual(replacementIds)
    },
  )
})

describe("memory entry rebuild reconciliation", () => {
  const AGENTS_MD = `---
title: Agents
---

# Agents

## Communication (newest first)

- **2026-07-09**: Answer every question explicitly.
`

  const REBUILT_MEMORY_ROWS: EntryRow[] = [
    {
      file: "Agents",
      section: "Communication (newest first)",
      entry_date: "2026-07-09",
      entry_text: "- **2026-07-09**: Answer every question explicitly.",
      entry_index: 0,
    },
    ...OPINION_ROWS,
  ]

  /** A vault on disk with two memory files, indexed via rebuildFromVault. */
  const createRebuiltVault = async () => {
    const dir = await mkdtemp(join(tmpdir(), "memory-rebuild-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const memoryDirPath = join(dir, "About Me")
    await mkdir(memoryDirPath, { recursive: true })
    await writeFile(join(memoryDirPath, "Opinions.md"), OPINIONS_V1)
    await writeFile(join(memoryDirPath, "Agents.md"), AGENTS_MD)
    const dbPath = join(dir, "index.db")
    const embedder = createMockEmbedder()
    const index = createSearchIndex(dbPath, embedder, undefined, {
      memoryDir: "About Me",
    })
    const inspect = openInspectConnection(dbPath)
    onTestFinished(() => {
      inspect.close()
    })
    return { dir, memoryDirPath, index, embedder, inspect }
  }

  it("indexes and embeds entries from every memory file during rebuild", async () => {
    const { dir, index, inspect } = await createRebuiltVault()
    const { embedding } = await index.rebuildFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: dir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: unusedPdfExtractor,
        maxFileBytes: 50 * 1024 * 1024,
      },
      logger,
    )
    await embedding
    const rows = selectEntryRows(inspect)
    expect(rows.map((row) => [row.file, row.entry_date])).toEqual([
      ["Agents", "2026-07-09"],
      ["Opinions", "2026-07-02"],
      ["Opinions", "2026-05-07"],
      ["Opinions", "2026-06-25"],
    ])
    expect(countVectors(inspect)).toBe(4)
  })

  it("removes entries for a memory file deleted while the server was down", async () => {
    const { dir, memoryDirPath, index, inspect } = await createRebuiltVault()
    const firstBuild = await index.rebuildFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: dir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: unusedPdfExtractor,
        maxFileBytes: 50 * 1024 * 1024,
      },
      logger,
    )
    await firstBuild.embedding
    expect(selectEntryRows(inspect)).toEqual(REBUILT_MEMORY_ROWS)

    await unlink(join(memoryDirPath, "Agents.md"))
    const secondBuild = await index.rebuildFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: dir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: unusedPdfExtractor,
        maxFileBytes: 50 * 1024 * 1024,
      },
      logger,
    )
    await secondBuild.embedding

    expect(selectEntryRows(inspect)).toEqual(OPINION_ROWS)
    expect(countVectors(inspect)).toBe(3)
  })

  // An index built before such names were left out holds their entries under
  // file "Opinions.md"; the rebuild is what stops recall offering that name
  it("removes entries an earlier index held for a memory file whose name ends in .md twice", async () => {
    const { dir, memoryDirPath, index, inspect } = await createRebuiltVault()
    await writeFile(join(memoryDirPath, "Opinions.md.md"), OPINIONS_V1)
    const firstBuild = await index.rebuildFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: dir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: unusedPdfExtractor,
        maxFileBytes: 50 * 1024 * 1024,
      },
      logger,
    )
    await firstBuild.embedding
    const writer = new Database(join(dir, "index.db"))
    onTestFinished(() => {
      writer.close()
    })
    writer
      .prepare(
        `INSERT INTO memory_entries (file, section, entry_date, entry_text, entry_index, content_hash)
         VALUES ('Opinions.md', 'Process (newest first)', '2026-06-25',
                 '- **2026-06-25**: Sequential over parallel review.', 0, 'stale')`,
      )
      .run()
    // The stale row is in place, so the rebuild below has something to remove
    expect(selectEntryRows(inspect).map((row) => row.file)).toEqual([
      "Agents",
      "Opinions",
      "Opinions",
      "Opinions",
      "Opinions.md",
    ])

    const secondBuild = await index.rebuildFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: dir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: unusedPdfExtractor,
        maxFileBytes: 50 * 1024 * 1024,
      },
      logger,
    )
    await secondBuild.embedding

    expect(selectEntryRows(inspect).map((row) => row.file)).toEqual([
      "Agents",
      "Opinions",
      "Opinions",
      "Opinions",
    ])
  })

  it("re-indexes a memory note's entries from its body when its block is not valid YAML", async () => {
    const { dir, memoryDirPath, index, inspect } = await createRebuiltVault()
    const firstBuild = await index.rebuildFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: dir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: unusedPdfExtractor,
        maxFileBytes: 50 * 1024 * 1024,
      },
      logger,
    )
    await firstBuild.embedding
    expect(selectEntryRows(inspect)).toEqual(REBUILT_MEMORY_ROWS)

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())
    await writeFile(
      join(memoryDirPath, "Opinions.md"),
      "---\ntitle: [unclosed\n---\n# Opinions\n\n## Code patterns (newest first)\n\n- **2026-08-01**: Named over positional.\n",
    )
    const secondBuild = await index.rebuildFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: dir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: unusedPdfExtractor,
        maxFileBytes: 50 * 1024 * 1024,
      },
      logger,
    )
    await secondBuild.embedding

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      "indexed note without its unreadable properties block",
      {
        path: "About Me/Opinions.md",
        error:
          "[Error]: properties block is not valid YAML at line 2, column 17: Flow sequence in block collection must be sufficiently indented and end with a ]",
      },
    )
    // The index follows the file: the old entries are gone, the body's entry is in
    expect(index.fullTextSearch({ query: "Immutable" }, logger)).toEqual([])
    expect(selectEntryRows(inspect).map((row) => [row.file, row.section, row.entry_text])).toEqual([
      [
        "Agents",
        "Communication (newest first)",
        "- **2026-07-09**: Answer every question explicitly.",
      ],
      ["Opinions", "Code patterns (newest first)", "- **2026-08-01**: Named over positional."],
    ])
    expect(countVectors(inspect)).toBe(2)
    // The note's chunks follow the file too: one chunk per note, built from the
    // new body as plain text under the file-name title
    const chunkRows = inspect
      .prepare<[], { note_path: string; chunk_text: string }>(
        "SELECT note_path, chunk_text FROM note_chunks ORDER BY note_path, chunk_index",
      )
      .all()
    expect(chunkRows).toEqual([
      {
        note_path: "About Me/Agents.md",
        chunk_text:
          "Agents\n\n\nAgents\n\nCommunication (newest first)\n\n- 2026-07-09: Answer every question explicitly.",
      },
      {
        note_path: "About Me/Opinions.md",
        chunk_text:
          "Opinions\n\nOpinions\n\nCode patterns (newest first)\n\n- 2026-08-01: Named over positional.",
      },
    ])
  })

  it("embeds zero entries on a second rebuild with unchanged files", async () => {
    const { dir, index, embedder } = await createRebuiltVault()
    const firstBuild = await index.rebuildFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: dir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: unusedPdfExtractor,
        maxFileBytes: 50 * 1024 * 1024,
      },
      logger,
    )
    await firstBuild.embedding
    embedder.embedPassages.mockClear()

    const secondBuild = await index.rebuildFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: dir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: unusedPdfExtractor,
        maxFileBytes: 50 * 1024 * 1024,
      },
      logger,
    )
    await secondBuild.embedding
    expect(totalTextsEmbedded(embedder)).toBe(0)
  })
})
