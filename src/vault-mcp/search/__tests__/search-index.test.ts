import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from "vitest"
import type { Mock } from "vitest"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { createRequire } from "node:module"
import { Worker } from "node:worker_threads"
import { Stats } from "node:fs"
import { mkdtemp, rm, writeFile, mkdir, symlink, readFile, stat } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { setImmediate as setImmediateAsync } from "node:timers/promises"
import Database from "better-sqlite3"
import { DateTime } from "luxon"
import * as sqliteVec from "sqlite-vec"
vi.mock("sqlite-vec", { spy: true })
import { createSearchIndex } from "../search-index.js"
import { leadsToServerFolder } from "../../vault-operations/server-folders.js"
import type { NoteMetadata, OutgoingLinkEntry, SearchIndex, TaskEntry } from "../search-index.js"
import { IndexIntegrityError } from "../search-helpers.js"
import type { StatusClassification } from "../../obsidian-markdown/tasks.js"
import { links } from "../../obsidian-markdown/links.js"
import { logger } from "../../../logger.js"
import { readDescendantEntriesOrNull, readFileTextPrefix, statOrNull } from "../../../utils/fs.js"
import { decodeTextBuffer } from "../../../utils/decode-text-buffer.js"
import { extractPdfText, type PdfTextResult } from "../../obsidian-markdown/pdf.js"
import { buildLongTextPdf, buildPdf } from "../../obsidian-markdown/__tests__/pdf-fixture.js"
import type { BodyTagParser, BodyTagParseResult } from "../body-tag-parser.js"
import type { VectorSettings } from "../embedder.js"
import type { PdfExtractor } from "../../vault-operations/pdf-extractor.js"
import {
  createHeldPdfExtractor,
  createInProcessPdfExtractor,
  createTestPdfExtractor,
  unusedPdfExtractor,
} from "../../../__tests__/helpers/pdf-extractor.js"
import { inProcessBodyTagParser, withBodyTags } from "./body-tag-test-helpers.js"
import { DEFAULT_MODEL_STUB } from "./helpers/default-model-stub.js"
import { fileKeywordPaths, hybridSearchPaths } from "./helpers/search-result-paths.js"
import { SMALLEST_LEG_POOL } from "./helpers/smallest-leg-pool.js"
import { svgPathData } from "./helpers/svg-path-data.js"
import {
  CHILD_DEADLINE_MS,
  runScriptInChild,
} from "../../../__tests__/helpers/run-script-in-child.js"
import {
  assertLinearGrowth,
  CHILD_DEADLINE_MS as LINEAR_TIMING_CHILD_DEADLINE_MS,
  CHILD_TEST_TIMEOUT_MS,
  LINEAR_GROWTH_ALLOWANCE,
  measureCpuMedians,
  TIMING_FLOOR_MS,
} from "../../obsidian-markdown/__tests__/helpers/linear-timing.js"

vi.mock("node:fs/promises", { spy: true })
vi.mock("../../../utils/fs.js", { spy: true })
vi.mock("../../../utils/decode-text-buffer.js", { spy: true })
vi.mock("../../obsidian-markdown/pdf.js", { spy: true })

const realSqliteVec = await vi.importActual<typeof sqliteVec>("sqlite-vec")

let index: SearchIndex

beforeEach(() => {
  index = createSearchIndex(":memory:")
})

/** Obsidian's default daily-note format. The bare-date forward-reference
 *  tests link to dates written in it on purpose. */
const DEFAULT_DAILY_NOTES_FORMAT = "YYYY-MM-DD"

const NOTE_WITH_FRONTMATTER = `---
title: Principles
type: about-me
tags: [principles, self]
related: [Routines, Career]
created: 2025-08-12T09:00:00-07:00
---

# Principles

## Decision heuristics

- Prefer reversible decisions when context is thin
- Avoid burnout by setting boundaries early
`

const PRINCIPLES_SNIPPET =
  "\n# Principles\n\n## Decision heuristics\n\n- Prefer reversible decisions when context is thin\n- Avoid burnout by setting boundaries early\n"

const NOTE_MINIMAL = `# Just a note

Some content without frontmatter.
`

const NOTE_WITH_CALLOUT = `---
title: Me
---

# Me

> [!info] Scope of this file
> **Contains:** identity facts.
> **Convention:** append newest first.

## Identity

- a fact about burnout boundaries
`

/** Narrows a row from a `SELECT COUNT(*) as count` query without a type assertion. */
const countRow = (row: unknown): { count: number } => {
  if (typeof row === "object" && row !== null && "count" in row && typeof row.count === "number") {
    return { count: row.count }
  }
  throw new Error("expected a count row")
}

const seedEmbeddingSource = (
  searchIndex: SearchIndex,
  params: { notePath: string; rawContent: string },
): symbol => {
  return searchIndex.upsertNote(
    withBodyTags({
      filePath: params.notePath,
      rawContent: params.rawContent,
      fileStat: { mtimeMs: 1000, size: Buffer.byteLength(params.rawContent) },
    }),
    logger,
  )
}

/** Lets every already-queued callback run. A background model call starts
 *  after the job's wait for foreground work, so a test that holds a model
 *  call lets the job reach it first. */
const letQueuedWorkRun = async (): Promise<void> => {
  await setImmediateAsync()
  await setImmediateAsync()
}

/** A fake embedder whose calls the test can read back */
type RecordingEmbedder = typeof DEFAULT_MODEL_STUB & {
  embedPassage: Mock<(text: string) => Promise<Float32Array>>
  embedPassages: Mock<(texts: readonly string[]) => Promise<Float32Array[]>>
}

/** Every text gets the same vector, for tests that count model calls only */
const createSameVectorEmbedder = (): RecordingEmbedder => ({
  ...DEFAULT_MODEL_STUB,
  embedPassage: vi.fn((_text: string) => Promise.resolve(new Float32Array(384).fill(0.1))),
  embedPassages: vi.fn((texts: readonly string[]) => {
    return Promise.resolve(texts.map(() => new Float32Array(384).fill(0.1)))
  }),
})

const createEmbeddingRaceIndex = async (
  sourceKind: "note" | "file",
  embedder: RecordingEmbedder = createSameVectorEmbedder(),
) => {
  const dir = await mkdtemp(join(tmpdir(), "embedding-race-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const dbPath = join(dir, "index.db")
  const searchIndex = createSearchIndex(dbPath, embedder, undefined, { fileToolsEnabled: true })
  const inspect = new Database(dbPath)
  sqliteVec.load(inspect)
  onTestFinished(() => {
    inspect.close()
  })
  const path = sourceKind === "note" ? "reuse.md" : "reuse.txt"
  const chunkTable = sourceKind === "note" ? "note_chunks" : "file_content_chunks"
  const vectorTable = sourceKind === "note" ? "note_vectors" : "file_content_vectors"
  const sourceTable = sourceKind === "note" ? "notes" : "file_content"
  const upsert = (content: string): symbol => {
    const params = { filePath: path, rawContent: content, fileStat: testStat(1000) }

    return sourceKind === "note"
      ? searchIndex.upsertNote(withBodyTags(params), logger)
      : searchIndex.upsertFileContent(params, logger)
  }
  const embed = (sourceVersion: symbol): Promise<void> => {
    return sourceKind === "note"
      ? searchIndex.embedNote({ notePath: path, sourceVersion }, logger)
      : searchIndex.embedFileContent({ filePath: path, sourceVersion }, logger)
  }
  const remove = (): void => {
    if (sourceKind === "note") {
      searchIndex.removeNote(path)
      return
    }
    searchIndex.removeFileContent({ filePath: path }, logger)
  }
  const chunks = (): Array<{ chunk_index: number; chunk_text: string }> => {
    return inspect
      .prepare<[], { chunk_index: number; chunk_text: string }>(
        `SELECT chunk_index, chunk_text FROM ${chunkTable} ORDER BY chunk_index`,
      )
      .all()
  }
  const vectorCount = (): number => {
    return countRow(inspect.prepare(`SELECT COUNT(*) AS count FROM ${vectorTable}`).get()).count
  }
  return {
    searchIndex,
    embedder,
    inspect,
    dir,
    path,
    sourceTable,
    upsert,
    embed,
    remove,
    chunks,
    vectorCount,
  }
}

/** Builds a fileStat object for upsertNote. Defaults to size 100. */
const testStat = (mtimeMs: number, size = 100): { mtimeMs: number; size: number } => ({
  mtimeMs,
  size,
})

/** The factory keeps its connection private; capture it only during construction for test cleanup. */
const createPropertyTestIndex = (): SearchIndex => {
  const loadSpy = vi.spyOn(sqliteVec, "load").mockImplementation((database) => {
    if (!(database instanceof Database)) throw new Error("expected a SQLite database")

    onTestFinished(() => {
      database.close()
    })
    realSqliteVec.load(database)
  })

  try {
    return createSearchIndex(":memory:")
  } finally {
    loadSpy.mockRestore()
  }
}

const seedPropertyNotes = (
  propertyIndex: SearchIndex,
  notes: ReadonlyArray<{ filePath: string; frontmatter: string }>,
): void => {
  for (const note of notes) {
    propertyIndex.upsertNote(
      withBodyTags({
        filePath: note.filePath,
        rawContent: `---\n${note.frontmatter}\n---\nsearchable body\n`,
        fileStat: testStat(1000),
      }),
      logger,
    )
  }
}

/** Expected NoteMetadata.modified for a testStat mtime — same epoch-ms → ISO
 *  conversion the index performs, computed independently in the test's zone. */
const isoFromMillis = (mtimeMs: number): string => {
  const iso = DateTime.fromMillis(mtimeMs).toISO()

  if (iso === null) throw new Error(`invalid test mtime: ${mtimeMs}`)
  return iso
}

/** Poisons one factory-prepared statement, identified by an SQL fragment: a
 *  prototype-level prepare spy patches the matching statement's .run and .get
 *  (a write with RETURNING runs through .get) to throw while armed. Must be
 *  installed BEFORE createSearchIndex — every write
 *  statement is prepared at factory scope — and stays disarmed so factory
 *  setup and seeding writes succeed until a test arms it. */
const installStatementPoison = (sqlFragment: string) => {
  const message = `injected failure on: ${sqlFragment}`
  // prepare's generic conditional return type doesn't resolve through .call,
  // so a concrete function type pins the default instantiation explicitly.
  const realPrepare: (this: Database.Database, source: string) => Database.Statement =
    Database.prototype.prepare
  // The patched methods close over this mutable flag so tests can trigger the
  // failure long after the statement was prepared.
  const poisonState = { armed: false }
  const prepareSpy = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
    this: Database.Database,
    source: string,
  ) {
    const statement = realPrepare.call(this, source)

    if (source.includes(sqlFragment)) {
      const realRun = statement.run.bind(statement)
      const realGet = statement.get.bind(statement)
      statement.run = (...runParams: unknown[]) => {
        if (poisonState.armed) throw new Error(message)
        return realRun(...runParams)
      }
      statement.get = (...getParams: unknown[]) => {
        if (poisonState.armed) throw new Error(message)
        return realGet(...getParams)
      }
    }
    return statement
  })
  onTestFinished(() => prepareSpy.mockRestore())
  return {
    message,
    arm: () => {
      poisonState.armed = true
    },
    disarm: () => {
      poisonState.armed = false
    },
  }
}

/** Version A of the atomicity-test note: distinct title, tag, body term,
 *  one task (so the poisoned tasks statement provably fires), one link. */
const ATOMIC_NOTE_VERSION_A = `---
title: Version A
tags: [atomic-a]
---

Alpha body about penguins.

- [ ] alpha task

[[Alpha Target]]
`

/** Version B — differs from A in every asserted dimension. */
const ATOMIC_NOTE_VERSION_B = `---
title: Version B
tags: [atomic-b]
---

Beta body about walruses.

- [ ] beta task

[[Beta Target]]
`

/** The full NoteMetadata row version A produces with testStat(1000). */
const versionAMetadata = (): NoteMetadata => ({
  path: "atomic/target.md",
  title: "Version A",
  tags: ["atomic-a"],
  related: [],
  folder: "atomic",
  type: null,
  created: null,
  modified: isoFromMillis(1000),
  bytes: 100,
  properties: { title: "Version A", tags: ["atomic-a"] },
  leading_callout: null,
})

/** The full TaskEntry version A's `- [ ] alpha task` (line 8) produces. */
const versionATask = (): TaskEntry => ({
  path: "atomic/target.md",
  line: 8,
  status: "todo",
  status_char: " ",
  description: "alpha task",
  folder: "atomic",
  depends_on: [],
  tags: [],
  depth: 0,
  is_kanban_task: false,
})

/** The full OutgoingLinkEntry for version A's unresolved [[Alpha Target]]. */
const versionALink = (): OutgoingLinkEntry => ({
  path: "Alpha Target",
  title: null,
  exists: false,
  kind: "note",
  bytes: null,
  daily_note_forward_ref: false,
})

describe("schema creation", () => {
  it("creates a searchable index with notes and FTS tables", () => {
    const isolatedIndex = createSearchIndex(":memory:")
    isolatedIndex.upsertNote(
      withBodyTags({ filePath: "test.md", rawContent: "# Test\n", fileStat: testStat(1000) }),
      logger,
    )
    const results = isolatedIndex.fullTextSearch({ query: "Test" }, logger)
    expect(results.map((result) => result.path)).toEqual(["test.md"])
  })

  it("loads the sqlite-vec extension during construction", () => {
    createSearchIndex(":memory:")
    expect(sqliteVec.load).toHaveBeenCalled()
  })

  it("sqlite-vec native binary loads on this platform", () => {
    const db = new Database(":memory:")
    sqliteVec.load(db)
    const row = db.prepare("SELECT vec_version() AS version").get()
    expect(row).toHaveProperty("version")
  })
})

describe("equal-score tie-breaking in retrieval legs", () => {
  const IDENTICAL_NOTE = "# Shared\n\nwalrus habitat survey notes\n"

  // Two more names than a leg keeps, so a vector leg that reads only what it keeps leaves the
  // first two out. A leg reads twice what it keeps, so it still reads every one of these.
  const TIES_PAST_THE_POOL = Array.from({ length: SMALLEST_LEG_POOL + 2 }, (_, tieNumber) => {
    return `tie-${String(tieNumber).padStart(2, "0")}`
  })

  it("orders equal-bm25 notes by path regardless of insertion order", () => {
    const tieIndex = createSearchIndex(":memory:")
    // Reverse-alphabetical insertion — without the path tie-break, equal
    // bm25 scores return in insertion order and zzz.md would rank first.
    tieIndex.upsertNote(
      withBodyTags({
        filePath: "zzz.md",
        rawContent: IDENTICAL_NOTE,
        fileStat: testStat(1000),
      }),
      logger,
    )
    tieIndex.upsertNote(
      withBodyTags({
        filePath: "aaa.md",
        rawContent: IDENTICAL_NOTE,
        fileStat: testStat(1000),
      }),
      logger,
    )

    const results = tieIndex.fullTextSearch({ query: "walrus" }, logger)
    expect(results.map((result) => result.path)).toEqual(["aaa.md", "zzz.md"])
  })

  it("orders equal-mtime folder listings by path regardless of insertion order", () => {
    const tieIndex = createSearchIndex(":memory:")
    tieIndex.upsertNote(
      withBodyTags({
        filePath: "docs/zzz.md",
        rawContent: IDENTICAL_NOTE,
        fileStat: testStat(1000),
      }),
      logger,
    )
    tieIndex.upsertNote(
      withBodyTags({
        filePath: "docs/aaa.md",
        rawContent: IDENTICAL_NOTE,
        fileStat: testStat(1000),
      }),
      logger,
    )

    const results = tieIndex.searchByFolder({ folder: "docs" }, logger)
    expect(results.map((result) => result.path)).toEqual(["docs/aaa.md", "docs/zzz.md"])
  })

  const TAGGED_NOTE = "---\ntags: [project]\n---\n\n# Tagged\n"

  /** Two same-mtime notes sharing content, zzz.md inserted first. */
  const createReverseInsertedPair = (rawContent: string): SearchIndex => {
    const tieIndex = createSearchIndex(":memory:")
    tieIndex.upsertNote(
      withBodyTags({ filePath: "zzz.md", rawContent, fileStat: testStat(1000) }),
      logger,
    )
    tieIndex.upsertNote(
      withBodyTags({ filePath: "aaa.md", rawContent, fileStat: testStat(1000) }),
      logger,
    )
    return tieIndex
  }

  it("orders equal-mtime tag search results by path", () => {
    const tieIndex = createReverseInsertedPair(TAGGED_NOTE)
    const results = tieIndex.searchByTag({ tag: "project" }, logger)
    expect(results.map((result) => result.path)).toEqual(["aaa.md", "zzz.md"])
  })

  it("orders equal-count tags alphabetically in the tag listing", () => {
    const tieIndex = createReverseInsertedPair("---\ntags: [zzz-tag, aaa-tag]\n---\n\n# Tags\n")
    const results = tieIndex.listAllTags({}, logger)
    expect(results.map((tagCount) => tagCount.tag)).toEqual(["aaa-tag", "zzz-tag"])
  })

  it("orders equal-mtime recent notes by path", () => {
    const tieIndex = createReverseInsertedPair(IDENTICAL_NOTE)
    const results = tieIndex.recentNotes({}, logger)
    expect(results.map((result) => result.path)).toEqual(["aaa.md", "zzz.md"])
  })

  it("orders equal-created recent notes by path in created sort", () => {
    const tieIndex = createReverseInsertedPair(
      "---\ncreated: 2026-01-01T00:00:00-05:00\n---\n\n# Created\n",
    )
    const results = tieIndex.recentNotes({ sort_by: "created" }, logger)
    expect(results.map((result) => result.path)).toEqual(["aaa.md", "zzz.md"])
  })

  it("orders equal-count property keys alphabetically", () => {
    const tieIndex = createReverseInsertedPair("---\nzz_last: 1\naa_first: 1\n---\n\n# Props\n")
    const results = tieIndex.listPropertyKeys({}, logger)
    expect(results.map((keyInfo) => keyInfo.key)).toEqual(["aa_first", "zz_last"])
  })

  it("orders equal-count sample values alphabetically within a property key", () => {
    // Each note contributes a different status value (one note each), so all
    // three sample values tie at count 1 — the alphabetical tie-break in the
    // sample-values sub-query decides their order.
    const tieIndex = createSearchIndex(":memory:")
    tieIndex.upsertNote(
      withBodyTags({
        filePath: "a.md",
        rawContent: "---\nstatus: zzz-status\n---\n\n# A\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    tieIndex.upsertNote(
      withBodyTags({
        filePath: "b.md",
        rawContent: "---\nstatus: aaa-status\n---\n\n# B\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    tieIndex.upsertNote(
      withBodyTags({
        filePath: "c.md",
        rawContent: "---\nstatus: mmm-status\n---\n\n# C\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    const results = tieIndex.listPropertyKeys({}, logger)
    const statusKey = results.find((keyInfo) => keyInfo.key === "status")
    expect(statusKey?.sample_values).toEqual(["aaa-status", "mmm-status", "zzz-status"])
  })

  it("orders equal-count property values alphabetically", () => {
    const tieIndex = createReverseInsertedPair(
      "---\nstatus: [zzz-value, aaa-value]\n---\n\n# Values\n",
    )
    const results = tieIndex.listPropertyValues({ key: "status" }, logger)
    expect(results.map((valueCount) => valueCount.value)).toEqual(["aaa-value", "zzz-value"])
  })

  it("orders equal-mtime property search results by path", () => {
    const tieIndex = createReverseInsertedPair("---\nstatus: active\n---\n\n# Status\n")
    const results = tieIndex.searchByProperty({ key: "status", value: "active" }, logger)
    expect(results.map((result) => result.path)).toEqual(["aaa.md", "zzz.md"])
  })

  it("orders same-title backlinks by source path", () => {
    const tieIndex = createSearchIndex(":memory:")
    tieIndex.upsertNote(
      withBodyTags({
        filePath: "Target.md",
        rawContent: "# Target\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    const linkingNote = "---\ntitle: Same Title\n---\n\n[[Target]]\n"
    tieIndex.upsertNote(
      withBodyTags({ filePath: "zzz.md", rawContent: linkingNote, fileStat: testStat(1000) }),
      logger,
    )
    tieIndex.upsertNote(
      withBodyTags({ filePath: "aaa.md", rawContent: linkingNote, fileStat: testStat(1000) }),
      logger,
    )

    const backlinks = tieIndex.getBacklinks({ path: "Target.md" }, logger)
    expect(backlinks.map((backlink) => backlink.path)).toEqual(["aaa.md", "zzz.md"])
  })

  it("orders equal-mtime orphans by path", () => {
    const tieIndex = createReverseInsertedPair(IDENTICAL_NOTE)
    const results = tieIndex.findOrphans({}, logger)
    expect(results.map((result) => result.path)).toEqual(["aaa.md", "zzz.md"])
  })

  it("orders equal-mtime notes by path in the modified-on-date listing", () => {
    const middayMtime = DateTime.fromISO("2026-06-15T12:00:00").toMillis()
    const tieIndex = createSearchIndex(":memory:")
    tieIndex.upsertNote(
      withBodyTags({
        filePath: "zzz.md",
        rawContent: IDENTICAL_NOTE,
        fileStat: testStat(middayMtime),
      }),
      logger,
    )
    tieIndex.upsertNote(
      withBodyTags({
        filePath: "aaa.md",
        rawContent: IDENTICAL_NOTE,
        fileStat: testStat(middayMtime),
      }),
      logger,
    )

    const results = tieIndex.modifiedOnDate({ date: "2026-06-15" }, logger)
    expect(results.map((result) => result.path)).toEqual(["aaa.md", "zzz.md"])
  })

  it("orders equal-bm25 file results by path in FTS-only hybrid search", async () => {
    const tieIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })
    const identicalFileContent = "walrus habitat survey notes"
    tieIndex.upsertNonMdFile("zzz.txt", 100)
    tieIndex.upsertFileContent(
      {
        filePath: "zzz.txt",
        rawContent: identicalFileContent,
        fileStat: testStat(1000, 100),
      },
      logger,
    )
    tieIndex.upsertNonMdFile("aaa.txt", 100)
    tieIndex.upsertFileContent(
      {
        filePath: "aaa.txt",
        rawContent: identicalFileContent,
        fileStat: testStat(1000, 100),
      },
      logger,
    )

    // With no embedder, fusion runs over the FTS legs alone — the file leg's
    // internal order decides which tied file takes RRF rank 1, so this
    // exercises the leg-level tie-break, not the fusion one.
    const { results } = await tieIndex.hybridSearch({ query: "walrus" }, logger)
    expect(results.map((result) => result.path)).toEqual(["aaa.txt", "zzz.txt"])
  })

  /** Every text embeds to the same vector, so all KNN distances tie. */
  const createUniformEmbedder = () => ({
    ...DEFAULT_MODEL_STUB,
    embedPassage: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.1)),
    embedPassages: vi.fn().mockImplementation((texts: string[]) => {
      return Promise.resolve(texts.map(() => new Float32Array(384).fill(0.1)))
    }),
  })

  it("orders tied-distance note vector hits by path regardless of insertion order", async () => {
    const tieIndex = createSearchIndex(":memory:", createUniformEmbedder())
    // Insertion order (mmm, zzz, aaa) differs from both path order and its
    // reverse, so the asserted order can come only from the secondary sort
    // keys — whichever way a vec0 build returns tied distances.
    for (const notePath of ["mmm.md", "zzz.md", "aaa.md"]) {
      const sourceVersion = tieIndex.upsertNote(
        withBodyTags({
          filePath: notePath,
          rawContent: IDENTICAL_NOTE,
          fileStat: testStat(1000),
        }),
        logger,
      )
      await tieIndex.embedNote({ sourceVersion: sourceVersion, notePath }, logger)
    }

    // "orca" shares no stems with the note content, so the FTS leg is empty
    // and the ranking comes from the vector leg's tied distances alone.
    const { results } = await tieIndex.hybridSearch({ query: "orca" }, logger)
    expect(results.map((result) => result.path)).toEqual(["aaa.md", "mmm.md", "zzz.md"])
  })

  it("orders tied-distance file vector hits by path regardless of insertion order", async () => {
    const tieIndex = createSearchIndex(":memory:", createUniformEmbedder(), undefined, {
      fileToolsEnabled: true,
    })
    const identicalFileContent = "walrus habitat survey notes"
    // Insertion order (mmm, zzz, aaa) differs from both path order and its
    // reverse, so the asserted order can come only from the secondary sort
    // keys — whichever way a vec0 build returns tied distances.
    for (const filePath of ["mmm.txt", "zzz.txt", "aaa.txt"]) {
      tieIndex.upsertNonMdFile(filePath, 100)
      const sourceVersion = tieIndex.upsertFileContent(
        {
          filePath,
          rawContent: identicalFileContent,
          fileStat: testStat(1000, 100),
        },
        logger,
      )
      await tieIndex.embedFileContent({ sourceVersion: sourceVersion, filePath }, logger)
    }

    // "orca" shares no stems with the file content, so the FTS legs are
    // empty and the ranking comes from the file vector leg's tied distances.
    const { results } = await tieIndex.hybridSearch({ query: "orca" }, logger)
    expect(results.map((result) => result.path)).toEqual(["aaa.txt", "mmm.txt", "zzz.txt"])
  })

  it("orders tied-distance note vector hits by path under a folder filter", async () => {
    const tieIndex = createSearchIndex(":memory:", createUniformEmbedder())
    // In-folder insertion order (mmm, zzz, aaa) differs from both path order
    // and its reverse, so the asserted order can come only from the secondary
    // sort keys — whichever way a vec0 build returns tied distances. Only the
    // in-folder statement leaves out the equally-tied note outside the folder,
    // so this also shows that statement ran.
    for (const notePath of ["docs/mmm.md", "docs/zzz.md", "other/out.md", "docs/aaa.md"]) {
      const sourceVersion = tieIndex.upsertNote(
        withBodyTags({
          filePath: notePath,
          rawContent: IDENTICAL_NOTE,
          fileStat: testStat(1000),
        }),
        logger,
      )
      await tieIndex.embedNote({ sourceVersion: sourceVersion, notePath }, logger)
    }

    const { results } = await tieIndex.hybridSearch(
      { query: "orca", filters: { folder: "docs" } },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual([
      "docs/aaa.md",
      "docs/mmm.md",
      "docs/zzz.md",
    ])
  })

  it("orders tied-distance file vector hits by path under a folder filter", async () => {
    const tieIndex = createSearchIndex(":memory:", createUniformEmbedder(), undefined, {
      fileToolsEnabled: true,
    })
    const identicalFileContent = "walrus habitat survey notes"
    // Same three-way seeding as the note test above — file legs scope to the
    // folder in SQL alone, so the outside seed here genuinely proves the
    // in-folder statement ran.
    for (const filePath of ["docs/mmm.txt", "docs/zzz.txt", "other/out.txt", "docs/aaa.txt"]) {
      tieIndex.upsertNonMdFile(filePath, 100)
      const sourceVersion = tieIndex.upsertFileContent(
        {
          filePath,
          rawContent: identicalFileContent,
          fileStat: testStat(1000, 100),
        },
        logger,
      )
      await tieIndex.embedFileContent({ sourceVersion: sourceVersion, filePath }, logger)
    }

    const { results } = await tieIndex.hybridSearch(
      { query: "orca", filters: { folder: "docs" } },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual([
      "docs/aaa.txt",
      "docs/mmm.txt",
      "docs/zzz.txt",
    ])
  })

  it("keeps path order for note ties straddling the KNN window boundary", async () => {
    const tieIndex = createSearchIndex(":memory:", createUniformEmbedder())
    // More tied notes than the leg keeps: without over-fetch, vec0's tie order
    // chooses which ones enter, and tie-00 is inserted first so
    // reverse-insertion emission drops it at the boundary. With over-fetch
    // every tie is path-ordered before the window truncates, so tie-00 and
    // tie-01 must top the results.
    for (const tieName of TIES_PAST_THE_POOL) {
      const notePath = `${tieName}.md`
      const sourceVersion = tieIndex.upsertNote(
        withBodyTags({
          filePath: notePath,
          rawContent: IDENTICAL_NOTE,
          fileStat: testStat(1000),
        }),
        logger,
      )
      await tieIndex.embedNote({ sourceVersion: sourceVersion, notePath }, logger)
    }

    const { results } = await tieIndex.hybridSearch({ query: "orca", limit: 2 }, logger)
    expect(results.map((result) => result.path)).toEqual(["tie-00.md", "tie-01.md"])
  })

  it("keeps path order for file ties straddling the KNN window boundary", async () => {
    const tieIndex = createSearchIndex(":memory:", createUniformEmbedder(), undefined, {
      fileToolsEnabled: true,
    })
    const identicalFileContent = "walrus habitat survey notes"
    // Same construction as the note test above.
    for (const tieName of TIES_PAST_THE_POOL) {
      const filePath = `${tieName}.txt`
      tieIndex.upsertNonMdFile(filePath, 100)
      const sourceVersion = tieIndex.upsertFileContent(
        {
          filePath,
          rawContent: identicalFileContent,
          fileStat: testStat(1000, 100),
        },
        logger,
      )
      await tieIndex.embedFileContent({ sourceVersion: sourceVersion, filePath }, logger)
    }

    const { results } = await tieIndex.hybridSearch({ query: "orca", limit: 2 }, logger)
    expect(results.map((result) => result.path)).toEqual(["tie-00.txt", "tie-01.txt"])
  })

  it("keeps path order for note ties straddling the folder-scoped KNN window boundary", async () => {
    const tieIndex = createSearchIndex(":memory:", createUniformEmbedder())
    // More tied in-folder notes than the leg keeps: docs/tie-00 and
    // docs/tie-01 are inserted first, so if the folder statement's over-fetch
    // reverts, reverse-insertion emission drops both at the boundary. The
    // equally-tied note outside the folder is excluded by the folder filter.
    const notePaths = TIES_PAST_THE_POOL.map((tieName) => `docs/${tieName}.md`)
    for (const notePath of notePaths.toSpliced(3, 0, "other/out.md")) {
      const sourceVersion = tieIndex.upsertNote(
        withBodyTags({
          filePath: notePath,
          rawContent: IDENTICAL_NOTE,
          fileStat: testStat(1000),
        }),
        logger,
      )
      await tieIndex.embedNote({ sourceVersion: sourceVersion, notePath }, logger)
    }

    const { results } = await tieIndex.hybridSearch(
      { query: "orca", filters: { folder: "docs" }, limit: 2 },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["docs/tie-00.md", "docs/tie-01.md"])
  })

  it("keeps path order for file ties straddling the folder-scoped KNN window boundary", async () => {
    const tieIndex = createSearchIndex(":memory:", createUniformEmbedder(), undefined, {
      fileToolsEnabled: true,
    })
    const identicalFileContent = "walrus habitat survey notes"
    // Same construction as the folder-scoped note test above. File legs scope
    // to the folder in SQL alone, and assets/out.txt sorts before every docs/
    // path — with folder scoping intact the window never contains it, while
    // the plain KNN statement would rank it first and fail the assertion.
    const filePaths = TIES_PAST_THE_POOL.map((tieName) => `docs/${tieName}.txt`)
    for (const filePath of filePaths.toSpliced(3, 0, "assets/out.txt")) {
      tieIndex.upsertNonMdFile(filePath, 100)
      const sourceVersion = tieIndex.upsertFileContent(
        {
          filePath,
          rawContent: identicalFileContent,
          fileStat: testStat(1000, 100),
        },
        logger,
      )
      await tieIndex.embedFileContent({ sourceVersion: sourceVersion, filePath }, logger)
    }

    const { results } = await tieIndex.hybridSearch(
      { query: "orca", filters: { folder: "docs" }, limit: 2 },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["docs/tie-00.txt", "docs/tie-01.txt"])
  })
})

describe("leading callout", () => {
  it("surfaces a note's leading callout in discovery results", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "About Me/Me.md",
        rawContent: NOTE_WITH_CALLOUT,
        fileStat: testStat(1000),
      }),
      logger,
    )
    const results = index.searchByFolder({ folder: "About Me" }, logger)
    expect(results.map(({ path, leading_callout }) => ({ path, leading_callout }))).toEqual([
      {
        path: "About Me/Me.md",
        leading_callout: {
          type: "info",
          title: "Scope of this file",
          body: "**Contains:** identity facts.\n**Convention:** append newest first.",
        },
      },
    ])
  })

  it("returns callout null for a note without a leading callout", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "notes/plain.md",
        rawContent: NOTE_MINIMAL,
        fileStat: testStat(1000),
      }),
      logger,
    )
    const results = index.searchByFolder({ folder: "notes" }, logger)
    expect(results.map(({ path, leading_callout }) => ({ path, leading_callout }))).toEqual([
      { path: "notes/plain.md", leading_callout: null },
    ])
  })

  it("omits the callout from fullTextSearch by default, includes it on request", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "About Me/Me.md",
        rawContent: NOTE_WITH_CALLOUT,
        fileStat: testStat(1000),
      }),
      logger,
    )

    const withoutFlag = index.fullTextSearch({ query: "burnout" }, logger)
    expect(
      withoutFlag.map((result) => ({
        path: result.path,
        hasCallout: Object.hasOwn(result, "leading_callout"),
      })),
    ).toEqual([{ path: "About Me/Me.md", hasCallout: false }])

    const withFlag = index.fullTextSearch(
      { query: "burnout", include_leading_callout: true },
      logger,
    )
    expect(withFlag.map(({ path, leading_callout }) => ({ path, leading_callout }))).toEqual([
      {
        path: "About Me/Me.md",
        leading_callout: {
          type: "info",
          title: "Scope of this file",
          body: "**Contains:** identity facts.\n**Convention:** append newest first.",
        },
      },
    ])
  })

  it("adds the leading_callout column to a pre-existing notes table (warm-DB migration)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "warm-db-"))
    onTestFinished(() => rm(dir, { recursive: true }))
    const dbPath = join(dir, "search.db")
    // Simulate a database file created before the leading_callout column existed.
    const legacyDb = new Database(dbPath)
    legacyDb.exec(`
      CREATE TABLE notes (
        path TEXT PRIMARY KEY, title TEXT, content TEXT, tags TEXT, related TEXT,
        folder TEXT, type TEXT, created TEXT, mtime INTEGER, properties TEXT
      );
      CREATE VIRTUAL TABLE notes_fts USING fts5(
        path UNINDEXED, title, content, tokenize='porter unicode61'
      );
      CREATE TABLE links (
        source TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY (source, target)
      );
    `)
    legacyDb.close()

    // Opening through the factory must add the missing column, not throw on upsert.
    const warmIndex = createSearchIndex(dbPath)
    expect(() => {
      warmIndex.upsertNote(
        withBodyTags({
          filePath: "About Me/Me.md",
          rawContent: NOTE_WITH_CALLOUT,
          fileStat: testStat(1000),
        }),
        logger,
      )
    }).not.toThrow()
    const results = warmIndex.searchByFolder({ folder: "About Me" }, logger)
    expect(
      results.map(({ path, leading_callout, bytes }) => ({ path, leading_callout, bytes })),
    ).toEqual([
      {
        path: "About Me/Me.md",
        leading_callout: {
          type: "info",
          title: "Scope of this file",
          body: "**Contains:** identity facts.\n**Convention:** append newest first.",
        },
        bytes: 100,
      },
    ])
  })

  it("adds the bytes column to a pre-existing non_md_files table (warm-DB migration)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "warm-db-"))
    onTestFinished(() => rm(dir, { recursive: true }))
    const dbPath = join(dir, "search.db")
    // Simulate a database file created before the non_md_files bytes column.
    const legacyDb = new Database(dbPath)
    legacyDb.exec(`
      CREATE TABLE non_md_files (
        path TEXT PRIMARY KEY, base_path TEXT NOT NULL, basename TEXT NOT NULL
      );
    `)
    legacyDb.close()

    // Opening through the factory must add the missing column — the 4-column
    // upsert would throw against the legacy 3-column table otherwise.
    const warmIndex = createSearchIndex(dbPath)
    expect(() => warmIndex.upsertNonMdFile("photo.png", 77)).not.toThrow()
    warmIndex.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "![[photo.png]]",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      warmIndex.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "photo.png",
        title: null,
        exists: true,
        kind: "file",
        bytes: 77,
        daily_note_forward_ref: false,
      },
    ])
  })
})

describe("bytes", () => {
  it("surfaces file size in bytes in discovery results", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "notes/sized.md",
        rawContent: NOTE_MINIMAL,
        fileStat: testStat(1000, 42),
      }),
      logger,
    )
    const results = index.searchByFolder({ folder: "notes" }, logger)
    expect(results.map(({ path, bytes }) => ({ path, bytes }))).toEqual([
      { path: "notes/sized.md", bytes: 42 },
    ])
  })

  it("includes bytes in full text search results", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "sized.md",
        rawContent: "searchable content\n",
        fileStat: testStat(1000, 256),
      }),
      logger,
    )
    const results = index.fullTextSearch({ query: "searchable" }, logger)
    expect(results.map(({ path, bytes }) => ({ path, bytes }))).toEqual([
      { path: "sized.md", bytes: 256 },
    ])
  })

  it("includes bytes in recent notes results", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "recent.md",
        rawContent: "---\ntitle: R\n---\nbody\n",
        fileStat: testStat(5000, 128),
      }),
      logger,
    )
    const results = index.recentNotes({}, logger)
    expect(results.map(({ path, bytes }) => ({ path, bytes }))).toEqual([
      { path: "recent.md", bytes: 128 },
    ])
  })

  it("stores and retrieves a bytes value of 0", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "notes/zero.md",
        rawContent: "body\n",
        fileStat: testStat(1000, 0),
      }),
      logger,
    )
    const results = index.searchByFolder({ folder: "notes" }, logger)
    expect(results.map(({ path, bytes }) => ({ path, bytes }))).toEqual([
      { path: "notes/zero.md", bytes: 0 },
    ])
  })
})

describe("upsertNote", () => {
  it("indexes a note with full frontmatter", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "About Me/Principles.md",
        rawContent: NOTE_WITH_FRONTMATTER,
        fileStat: testStat(1000),
      }),
      logger,
    )
    const results = index.fullTextSearch({ query: "burnout" }, logger)
    expect(results.map(({ path, title, tags }) => ({ path, title, tags }))).toEqual([
      { path: "About Me/Principles.md", title: "Principles", tags: ["principles", "self"] },
    ])
  })

  it("extracts title from frontmatter", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "About Me/Principles.md",
        rawContent: NOTE_WITH_FRONTMATTER,
        fileStat: testStat(1000),
      }),
      logger,
    )
    const results = index.searchByFolder({ folder: "About Me" }, logger)
    expect(results.map(({ path, title }) => ({ path, title }))).toEqual([
      { path: "About Me/Principles.md", title: "Principles" },
    ])
  })

  it("falls back to filename for title when no frontmatter title", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "notes/random.md",
        rawContent: NOTE_MINIMAL,
        fileStat: testStat(1000),
      }),
      logger,
    )
    const results = index.searchByFolder({ folder: "notes" }, logger)
    expect(results.map(({ path, title }) => ({ path, title }))).toEqual([
      { path: "notes/random.md", title: "random" },
    ])
  })

  it("indexes a note whose block is not valid YAML from its body, with no properties, and warns", () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())
    // The block carries a tag and a frontmatter link; neither may reach the
    // index, since Obsidian reads no properties from such a block. The body
    // links to a different note, so a body link can never cover the
    // frontmatter one.
    index.upsertNote(
      withBodyTags({
        filePath: "Meetings/Q3 plan.md",
        rawContent:
          '---\ntitle: Meeting: Q3 plan\ntags: [meeting]\nrelated: ["[[Roadmap]]"]\n---\nAgenda for the quokka launch.\n\n- [ ] Book the room\n\nSee [[Budget]].\n',
        fileStat: testStat(1000),
      }),
      logger,
    )

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      "indexed note without its unreadable properties block",
      {
        path: "Meetings/Q3 plan.md",
        error:
          "[Error]: properties block is not valid YAML at line 2, column 8: Nested mappings are not allowed in compact mappings",
      },
    )
    const bodyHits = index.fullTextSearch({ query: "quokka" }, logger)
    expect(bodyHits.map((result) => [result.path, result.title, result.tags])).toEqual([
      ["Meetings/Q3 plan.md", "Q3 plan", []],
    ])
    expect(index.searchByTag({ tag: "meeting" }, logger)).toEqual([])
    expect(
      index.listTasks({ status: "all" }, logger).tasks.map((task) => [task.path, task.description]),
    ).toEqual([["Meetings/Q3 plan.md", "Book the room"]])
    expect(
      index
        .getOutgoingLinks(
          { path: "Meetings/Q3 plan.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        )
        .map((link) => link.path),
    ).toEqual(["Budget"])
  })

  it("replaces every row of a note whose block became unreadable with the new body", () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())
    index.upsertNote(
      withBodyTags({
        filePath: "plan.md",
        rawContent: "---\ntitle: Plan\ntags: [plan]\n---\nolder amber text\n\n- [ ] Old task\n",
        fileStat: testStat(1000),
      }),
      logger,
    )

    index.upsertNote(
      withBodyTags({
        filePath: "plan.md",
        rawContent: "---\ntitle: Meeting: Q3 plan\n---\nnewer opal text\n",
        fileStat: testStat(2000),
      }),
      logger,
    )

    expect(index.fullTextSearch({ query: "amber" }, logger)).toEqual([])
    // The old block's title gives way to the file name
    const opalHits = index.fullTextSearch({ query: "opal" }, logger)
    expect(opalHits.map((result) => [result.path, result.title])).toEqual([["plan.md", "plan"]])
    expect(index.searchByTag({ tag: "plan" }, logger)).toEqual([])
    expect(index.listTasks({ status: "all" }, logger)).toEqual({ total: 0, tasks: [] })
  })

  it("stores folder as first path segment", () => {
    // Nested two levels deep, so the first segment differs from the parent folder.
    index.upsertNote(
      withBodyTags({
        filePath: "About Me/Archive/Principles.md",
        rawContent: NOTE_WITH_FRONTMATTER,
        fileStat: testStat(1000),
      }),
      logger,
    )
    const results = index.searchByFolder({ folder: "About Me" }, logger)
    expect(results.map((result) => result.folder)).toEqual(["About Me"])
  })

  it.each([
    {
      label: "hours and minutes",
      created: "2026-01-15 10:30",
      isoCreated: "2026-01-15T10:30",
    },
    {
      label: "seconds",
      created: "2026-01-15 10:30:45",
      isoCreated: "2026-01-15T10:30:45",
    },
    {
      label: "a UTC offset",
      created: "2026-01-15 10:30+05:00",
      isoCreated: "2026-01-15T10:30+05:00",
    },
  ])(
    "reads a created value with a space before a time with $label as that date and time",
    ({ created, isoCreated }) => {
      index.upsertNote(
        withBodyTags({
          filePath: "spaced.md",
          rawContent: `---\ncreated: ${created}\n---\nbody\n`,
          fileStat: testStat(1000),
        }),
        logger,
      )

      const notes = index.recentNotes({}, logger)
      expect(notes.map((note) => note.created)).toEqual([DateTime.fromISO(isoCreated).toISO()])
    },
  )

  it("reads a created value with a lowercase t before the time", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "lowercase.md",
        rawContent: "---\ncreated: 2026-01-15t10:30:45\n---\nbody\n",
        fileStat: testStat(1000),
      }),
      logger,
    )

    const notes = index.recentNotes({}, logger)
    expect(notes.map((note) => note.created)).toEqual([
      DateTime.fromISO("2026-01-15T10:30:45").toISO(),
    ])
  })

  it.each([
    { label: "a range of years", created: "1950-60" },
    { label: "a day the calendar lacks", created: "2026-02-30 10:00" },
    { label: "a space before the offset", created: "2026-01-15 10:30:00 -0500" },
    { label: "a comma before the time", created: "2026-01-15, 10:30" },
    { label: "a space before an hour with no minutes", created: "2026-01-15 10" },
    { label: "a month with no day before the time", created: "2026-01 10:30" },
    { label: "an epoch number", created: "1710000000000" },
    { label: "a time with no date", created: "10:30" },
    { label: "an hour and a zone with no date", created: "10Z" },
    { label: "a time written as four digits and a zone", created: "1030Z" },
    { label: "a year followed by a zone", created: "2024-05:00" },
  ])("stores created as null for $label", ({ created }) => {
    index.upsertNote(
      withBodyTags({
        filePath: "unread.md",
        rawContent: `---\ncreated: ${created}\n---\nbody\n`,
        fileStat: testStat(1000),
      }),
      logger,
    )

    const notes = index.recentNotes({}, logger)
    expect(notes.map((note) => ({ path: note.path, created: note.created }))).toEqual([
      { path: "unread.md", created: null },
    ])
  })

  it("stores created as null when the frontmatter value is not an ISO date", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "dated.md",
        rawContent: "---\ncreated: 2026-01-15\n---\nbody\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "undated.md",
        rawContent: "---\ncreated: next week\n---\nbody\n",
        fileStat: testStat(1000),
      }),
      logger,
    )

    // The ISO note keeps its date, so the null comes from the failed parse,
    // not from created never being stored.
    const createdByPath = index
      .recentNotes({}, logger)
      .map((note) => ({ path: note.path, created: note.created }))
    expect(createdByPath).toEqual([
      { path: "dated.md", created: DateTime.fromISO("2026-01-15").toISO() },
      { path: "undated.md", created: null },
    ])
  })

  it("stores the file name as title and null as type when those values are not text", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "text-values.md",
        rawContent: "---\ntitle: Plan\ntype: meeting\n---\nbody\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "non-text-values.md",
        rawContent: "---\ntitle: 2024\ntype: [meeting]\n---\nbody\n",
        fileStat: testStat(1000),
      }),
      logger,
    )

    // The text-valued note keeps both values, so the fallbacks come from the
    // values' types, not from title and type never being stored.
    const titleAndTypeByPath = index
      .recentNotes({}, logger)
      .map((note) => ({ path: note.path, title: note.title, type: note.type }))
    expect(titleAndTypeByPath).toEqual([
      { path: "text-values.md", title: "Plan", type: "meeting" },
      { path: "non-text-values.md", title: "non-text-values", type: null },
    ])
  })

  it("stores empty folder for root-level notes", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "root.md",
        rawContent: NOTE_MINIMAL,
        fileStat: testStat(1000),
      }),
      logger,
    )
    const recent = index.recentNotes({}, logger)
    expect(recent.map(({ path, folder }) => ({ path, folder }))).toEqual([
      { path: "root.md", folder: "" },
    ])
  })

  it("updates existing note on re-index", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "test.md",
        rawContent: "---\ntitle: V1\n---\nold\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "test.md",
        rawContent: "---\ntitle: V2\n---\nnew content\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    const results = index.fullTextSearch({ query: "new content" }, logger)
    expect(results.map((result) => ({ path: result.path, title: result.title }))).toEqual([
      { path: "test.md", title: "V2" },
    ])
  })

  it("handles notes with no frontmatter", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "bare.md",
        rawContent: "Just plain text\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    const results = index.fullTextSearch({ query: "plain text" }, logger)
    expect(results.map((result) => ({ path: result.path, tags: result.tags }))).toEqual([
      { path: "bare.md", tags: [] },
    ])
  })

  it("normalizes tags to array when given as string", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "t.md",
        rawContent: "---\ntags: single-tag\n---\nbody\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    const tags = index.listAllTags({}, logger)
    expect(tags).toEqual([{ tag: "single-tag", count: 1 }])
  })

  it.each([
    // Labels stay within 40 characters, past which vitest cuts the title
    { label: 'a quoted "#Alpha" as Alpha', frontmatter: 'tags: ["#Alpha"]', stored: ["Alpha"] },
    { label: "a comma-joined text value as no tag", frontmatter: "tags: alpha, beta", stored: [] },
    { label: "a bare number as no tag", frontmatter: "tags: 2024", stored: [] },
    { label: "the tags under a Tags key", frontmatter: "Tags: [x]", stored: ["x"] },
  ])("stores $label", ({ frontmatter, stored }) => {
    index.upsertNote(
      withBodyTags({
        filePath: "tagged.md",
        rawContent: `---\n${frontmatter}\n---\nbody\n`,
        fileStat: testStat(1000),
      }),
      logger,
    )

    expect(index.recentNotes({}, logger).map((note) => note.tags)).toEqual([stored])
  })

  it("exposes the status registry it was built with", () => {
    const statusRegistry: ReadonlyMap<string, StatusClassification> = new Map([
      [" ", "todo"],
      ["x", "done"],
      ["D", "done"],
    ])
    const registryIndex = createSearchIndex(":memory:", undefined, undefined, {
      statusRegistry,
    })

    expect(registryIndex.statusRegistry).toBe(statusRegistry)
  })

  it("exposes the built-in statuses when no registry is given", () => {
    expect(index.statusRegistry).toEqual(
      new Map<string, StatusClassification>([
        [" ", "todo"],
        ["x", "done"],
        ["X", "done"],
        ["/", "in_progress"],
        ["-", "cancelled"],
      ]),
    )
  })

  it("threads the status registry to classify custom task statuses", () => {
    const statusRegistry: ReadonlyMap<string, StatusClassification> = new Map([
      [" ", "todo"],
      ["x", "done"],
      ["D", "done"],
      [">", "non_task"],
    ])
    const registryIndex = createSearchIndex(":memory:", undefined, undefined, {
      statusRegistry,
    })
    registryIndex.upsertNote(
      withBodyTags({
        filePath: "tasks.md",
        rawContent:
          "---\ntitle: Tasks\n---\n\n- [D] Deployed task\n- [>] Forwarded ref\n- [ ] Normal task\n",
        fileStat: testStat(1000),
      }),
      logger,
    )

    const result = registryIndex.listTasks({ status: "all" }, logger)

    expect(result).toEqual({
      total: 2,
      tasks: [
        {
          path: "tasks.md",
          line: 5,
          status: "done",
          status_char: "D",
          description: "Deployed task",
          folder: "",
          depends_on: [],
          tags: [],
          depth: 0,
          is_kanban_task: false,
        },
        {
          path: "tasks.md",
          line: 7,
          status: "todo",
          status_char: " ",
          description: "Normal task",
          folder: "",
          depends_on: [],
          tags: [],
          depth: 0,
          is_kanban_task: false,
        },
      ],
    })
  })
})

describe("upsertNote atomicity", () => {
  it("rolls back to the prior version when a statement fails mid-upsert", () => {
    const taskInsertPoison = installStatementPoison("INSERT INTO tasks")
    const atomicIndex = createSearchIndex(":memory:")
    atomicIndex.upsertNote(
      withBodyTags({
        filePath: "atomic/target.md",
        rawContent: ATOMIC_NOTE_VERSION_A,
        fileStat: testStat(1000),
      }),
      logger,
    )

    // By the time the poisoned task INSERT fires, version B's FTS delete,
    // notes upsert, FTS insert, and tasks delete have already run inside the
    // transaction — intact version-A state below proves genuine rollback,
    // not a no-op.
    taskInsertPoison.arm()
    expect(() => {
      atomicIndex.upsertNote(
        withBodyTags({
          filePath: "atomic/target.md",
          rawContent: ATOMIC_NOTE_VERSION_B,
          fileStat: testStat(2000),
        }),
        logger,
      )
    }).toThrow(new Error(taskInsertPoison.message))
    taskInsertPoison.disarm()

    expect(atomicIndex.recentNotes({}, logger)).toEqual([versionAMetadata()])
    const versionAHits = atomicIndex.fullTextSearch({ query: "penguins" }, logger)
    expect(versionAHits.map((result) => result.path)).toEqual(["atomic/target.md"])
    expect(atomicIndex.fullTextSearch({ query: "walruses" }, logger)).toEqual([])
    expect(atomicIndex.listTasks({ status: "all" }, logger)).toEqual({
      total: 1,
      tasks: [versionATask()],
    })
    expect(
      atomicIndex.getOutgoingLinks(
        { path: "atomic/target.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([versionALink()])
  })

  it("rolls back the link phase when a link statement fails mid-upsert", () => {
    const linkInsertPoison = installStatementPoison("INSERT OR IGNORE INTO links")
    const atomicIndex = createSearchIndex(":memory:")
    atomicIndex.upsertNote(
      withBodyTags({
        filePath: "atomic/target.md",
        rawContent: ATOMIC_NOTE_VERSION_A,
        fileStat: testStat(1000),
      }),
      logger,
    )

    // By the time the poisoned link INSERT fires, `deleteLinksStmt` has
    // already cleared version A's links inside the transaction — the intact
    // version-A link below proves link-phase rollback specifically, which
    // the tasks-phase poison above never exercises (it throws before the
    // links table is touched).
    linkInsertPoison.arm()
    expect(() => {
      atomicIndex.upsertNote(
        withBodyTags({
          filePath: "atomic/target.md",
          rawContent: ATOMIC_NOTE_VERSION_B,
          fileStat: testStat(2000),
        }),
        logger,
      )
    }).toThrow(new Error(linkInsertPoison.message))
    linkInsertPoison.disarm()

    expect(atomicIndex.recentNotes({}, logger)).toEqual([versionAMetadata()])
    const versionAHits = atomicIndex.fullTextSearch({ query: "penguins" }, logger)
    expect(versionAHits.map((result) => result.path)).toEqual(["atomic/target.md"])
    expect(atomicIndex.fullTextSearch({ query: "walruses" }, logger)).toEqual([])
    expect(atomicIndex.listTasks({ status: "all" }, logger)).toEqual({
      total: 1,
      tasks: [versionATask()],
    })
    expect(
      atomicIndex.getOutgoingLinks(
        { path: "atomic/target.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([versionALink()])
  })

  it("leaves no trace when a statement fails on a first-ever upsert", () => {
    const taskInsertPoison = installStatementPoison("INSERT INTO tasks")
    const atomicIndex = createSearchIndex(":memory:")
    // The control note's positive assertions below prove the query path works,
    // so the target note's empty results show the rollback, not a query that
    // matches nothing.
    atomicIndex.upsertNote(
      withBodyTags({
        filePath: "atomic/control.md",
        rawContent: "Control body about flamingos.\n",
        fileStat: testStat(500),
      }),
      logger,
    )

    taskInsertPoison.arm()
    expect(() => {
      atomicIndex.upsertNote(
        withBodyTags({
          filePath: "atomic/target.md",
          rawContent: ATOMIC_NOTE_VERSION_A,
          fileStat: testStat(1000),
        }),
        logger,
      )
    }).toThrow(new Error(taskInsertPoison.message))
    taskInsertPoison.disarm()

    const controlMetadata: NoteMetadata = {
      path: "atomic/control.md",
      title: "control",
      tags: [],
      related: [],
      folder: "atomic",
      type: null,
      created: null,
      modified: isoFromMillis(500),
      bytes: 100,
      properties: {},
      leading_callout: null,
    }
    expect(atomicIndex.recentNotes({}, logger)).toEqual([controlMetadata])
    expect(atomicIndex.fullTextSearch({ query: "penguins" }, logger)).toEqual([])
    const controlHits = atomicIndex.fullTextSearch({ query: "flamingos" }, logger)
    expect(controlHits.map((result) => result.path)).toEqual(["atomic/control.md"])
    expect(atomicIndex.listTasks({ status: "all" }, logger)).toEqual({
      total: 0,
      tasks: [],
    })
    expect(
      atomicIndex.getOutgoingLinks(
        { path: "atomic/target.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([])
  })
})

describe("removeNote", () => {
  it("removes an indexed note", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "test.md",
        rawContent: "# Removable\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.removeNote("test.md")
    const results = index.fullTextSearch({ query: "Removable" }, logger)
    expect(results).toEqual([])
  })

  it("does not throw for non-existent path", () => {
    expect(() => index.removeNote("ghost.md")).not.toThrow()
  })

  it("leaves other notes' text searchable", () => {
    const upsertText = (filePath: string, body: string): void => {
      index.upsertNote(
        withBodyTags({ filePath, rawContent: `${body}\n`, fileStat: testStat(1000) }),
        logger,
      )
    }
    upsertText("a.md", "amberwick lantern")
    upsertText("b.md", "copperfen meadow")

    index.removeNote("a.md")

    const searchPaths = (query: string): string[] => {
      return index.fullTextSearch({ query }, logger).map((result) => result.path)
    }
    expect(searchPaths("amberwick")).toEqual([])
    expect(searchPaths("copperfen")).toEqual(["b.md"])
  })
})

describe("note text across repeated updates", () => {
  it("keeps only a note's latest text searchable", () => {
    const upsertText = (filePath: string, body: string): void => {
      index.upsertNote(
        withBodyTags({ filePath, rawContent: `${body}\n`, fileStat: testStat(1000) }),
        logger,
      )
    }
    const searchPaths = (query: string): string[] => {
      return index.fullTextSearch({ query }, logger).map((result) => result.path)
    }

    // The third version catches an FTS row left behind by the second, which
    // a single update cannot show.
    upsertText("a.md", "amberwick lantern")
    upsertText("b.md", "copperfen meadow")
    upsertText("a.md", "slatebrook harbor")
    upsertText("a.md", "thistledown quarry")

    expect(searchPaths("amberwick")).toEqual([])
    expect(searchPaths("slatebrook")).toEqual([])
    expect(searchPaths("thistledown")).toEqual(["a.md"])
    expect(searchPaths("copperfen")).toEqual(["b.md"])
  })
})

describe("removeNote atomicity", () => {
  it("keeps the note fully present when a delete fails mid-removal", () => {
    // The tasks delete is the last unconditional statement in removeNote (no
    // embedder or memoryDir here), so the FTS, notes, and links deletes have
    // all run inside the transaction when the poison fires — full presence
    // below proves they rolled back.
    const taskDeletePoison = installStatementPoison("DELETE FROM tasks")
    const atomicIndex = createSearchIndex(":memory:")
    atomicIndex.upsertNote(
      withBodyTags({
        filePath: "atomic/target.md",
        rawContent: ATOMIC_NOTE_VERSION_A,
        fileStat: testStat(1000),
      }),
      logger,
    )

    taskDeletePoison.arm()
    expect(() => atomicIndex.removeNote("atomic/target.md")).toThrow(
      new Error(taskDeletePoison.message),
    )
    taskDeletePoison.disarm()

    expect(atomicIndex.recentNotes({}, logger)).toEqual([versionAMetadata()])
    const versionAHits = atomicIndex.fullTextSearch({ query: "penguins" }, logger)
    expect(versionAHits.map((result) => result.path)).toEqual(["atomic/target.md"])
    expect(atomicIndex.listTasks({ status: "all" }, logger)).toEqual({
      total: 1,
      tasks: [versionATask()],
    })
    expect(
      atomicIndex.getOutgoingLinks(
        { path: "atomic/target.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([versionALink()])
  })
})

describe("fullTextSearch", () => {
  beforeEach(() => {
    index.upsertNote(
      withBodyTags({
        filePath: "About Me/Principles.md",
        rawContent: NOTE_WITH_FRONTMATTER,
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/notes.md",
        rawContent:
          "---\ntitle: Project Notes\ntype: project\ntags: [project]\n---\n\nMeeting notes about the vault project\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "notes/random.md",
        rawContent: NOTE_MINIMAL,
        fileStat: testStat(3000),
      }),
      logger,
    )
  })

  it("finds notes by content keyword", () => {
    const results = index.fullTextSearch({ query: "burnout" }, logger)
    expect(results.map((result) => result.path)).toEqual(["About Me/Principles.md"])
  })

  it("finds notes by title", () => {
    // The title comes from the file name, so the word appears in no other column
    index.upsertNote(
      withBodyTags({
        filePath: "Recipes/Albacore.md",
        rawContent: "Grill the fish for four minutes a side.\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    const results = index.fullTextSearch({ query: "Albacore" }, logger)
    expect(results.map((result) => result.path)).toEqual(["Recipes/Albacore.md"])
  })

  it("returns snippets without HTML markup", () => {
    const results = index.fullTextSearch({ query: "burnout" }, logger)
    expect(results.map(({ path, snippet }) => ({ path, snippet }))).toEqual([
      { path: "About Me/Principles.md", snippet: PRINCIPLES_SNIPPET },
    ])
  })

  it("includes type in search results", () => {
    const results = index.fullTextSearch({ query: "burnout" }, logger)
    expect(results.map(({ path, type }) => ({ path, type }))).toEqual([
      { path: "About Me/Principles.md", type: "about-me" },
    ])
  })

  it("rounds score to at most 4 significant figures", () => {
    const results = index.fullTextSearch({ query: "burnout" }, logger)
    expect(results.map((result) => result.path)).toEqual(["About Me/Principles.md"])
    for (const { score } of results) {
      expect(score).toBe(Number(score.toPrecision(4)))
    }
  })

  it("omits created when null", () => {
    const results = index.fullTextSearch({ query: "content without" }, logger)
    expect(
      results.map((result) => ({
        path: result.path,
        hasCreated: Object.hasOwn(result, "created"),
      })),
    ).toEqual([{ path: "notes/random.md", hasCreated: false }])
  })

  it("includes created when present", () => {
    const results = index.fullTextSearch({ query: "burnout" }, logger)
    expect(results.map((result) => result.created)).toEqual([
      DateTime.fromISO("2025-08-12T09:00:00-07:00").toISO(),
    ])
  })

  it("returns modified as ISO 8601 string", () => {
    const results = index.fullTextSearch({ query: "burnout" }, logger)
    expect(results.map(({ path, modified }) => ({ path, modified }))).toEqual([
      { path: "About Me/Principles.md", modified: DateTime.fromMillis(1000).toISO() },
    ])
  })

  it("builds snippets only for the notes it returns", () => {
    const matchingNoteCount = 30
    const pathsBestFirst = Array.from(
      { length: matchingNoteCount },
      (_, place) => `logs/tides-${matchingNoteCount - 1 - place}.md`,
    )
    const manyNotesIndex = createSearchIndex(":memory:")
    for (let i = 0; i < matchingNoteCount; i++) {
      manyNotesIndex.upsertNote(
        withBodyTags({
          filePath: `logs/tides-${i}.md`,
          // - A snippet's cost grows with the square of how often the word occurs, so it far exceeds
          //   the cost of the match.
          // - Each note is shorter than the one before and ranks above it, so each is the best
          //   match so far when the search reaches it.
          rawContent: `${"high tide ".repeat(1_000)}${"calm ".repeat(200 * (matchingNoteCount - i))}`,
          fileStat: testStat(1000),
        }),
        logger,
      )
    }

    const [oneNoteMs = 0, everyNoteMs = 0] = measureCpuMedians({
      sizes: [1, matchingNoteCount],
      prepareRun: (limit) => () => {
        const results = manyNotesIndex.fullTextSearch({ query: "tide", limit }, logger)
        expect(results.map((result) => result.path)).toEqual(pathsBestFirst.slice(0, limit))
      },
      rounds: 3,
    })

    expect(oneNoteMs).toBeLessThan(everyNoteMs / 4)
  }, 60_000)

  it.each([
    { label: "the whole text of a 32,768-byte note", bytes: 32_768, snippet: "harbor alpha..." },
    { label: "the best part of a 32,769-byte note", bytes: 32_769, snippet: "...harbor omega" },
  ])("takes the snippet from $label", ({ bytes, snippet }) => {
    // snippet() takes the first of two equal matches. The note's last part is the shortest, so the
    // keyword ranking puts its match first.
    const opening = "harbor alpha\n"
    const ending = "\nharbor omega"
    const filler = "x ".repeat(bytes).slice(0, bytes - opening.length - ending.length)
    index.upsertNote(
      withBodyTags({
        filePath: "logs/Harbor.md",
        rawContent: opening + filler + ending,
        fileStat: testStat(1000, bytes),
      }),
      logger,
    )

    const results = index.fullTextSearch({ query: "harbor", snippet_tokens: 2 }, logger)

    expect(results.map((result) => result.snippet)).toEqual([snippet])
  })

  it("respects custom snippet_tokens", () => {
    const short = index.fullTextSearch({ query: "burnout", snippet_tokens: 5 }, logger)
    const long = index.fullTextSearch({ query: "burnout", snippet_tokens: 60 }, logger)
    expect(short.map(({ path, snippet }) => ({ path, snippet }))).toEqual([
      { path: "About Me/Principles.md", snippet: "...thin\n- Avoid burnout by setting..." },
    ])
    expect(long.map(({ path, snippet }) => ({ path, snippet }))).toEqual([
      { path: "About Me/Principles.md", snippet: PRINCIPLES_SNIPPET },
    ])
  })

  it("respects folder filter", () => {
    const results = index.fullTextSearch(
      { query: "notes", filters: { folder: "Projects" } },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["Projects/notes.md"])
  })

  it("strips trailing slashes from folder filter before matching", () => {
    const results = index.fullTextSearch(
      { query: "notes", filters: { folder: "Projects/" } },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["Projects/notes.md"])
  })

  it("does not match a sibling folder whose name starts with the folder filter", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "ProjectsOld/old.md",
        rawContent: "---\ntitle: Old\n---\n\nOld meeting notes\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    const results = index.fullTextSearch(
      { query: "notes", filters: { folder: "Projects" } },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["Projects/notes.md"])
  })

  it("ignores ASCII letter case in the folder filter", () => {
    const results = index.fullTextSearch(
      { query: "notes", filters: { folder: "projects" } },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["Projects/notes.md"])
  })

  it("respects tags filter", () => {
    const results = index.fullTextSearch({ query: "notes", filters: { tags: ["project"] } }, logger)
    expect(results.map((result) => result.path)).toEqual(["Projects/notes.md"])
  })

  it("matches a tags filter by a parent tag in any letter case, not a longer tag", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/child.md",
        rawContent: "---\ntags: [Project/child]\n---\n\nMeeting notes about the child\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/decoy.md",
        rawContent: "---\ntags: [projects]\n---\n\nMeeting notes about the decoy\n",
        fileStat: testStat(5000),
      }),
      logger,
    )

    const results = index.fullTextSearch(
      { query: "notes", filters: { tags: ["#PROJECT"] } },
      logger,
    )
    expect(results.map((result) => result.path).toSorted()).toEqual([
      "Projects/child.md",
      "Projects/notes.md",
    ])
  })

  it("rejects a tags filter entry that is only a #", () => {
    const searchWithEmptyTag = () => {
      return index.fullTextSearch({ query: "notes", filters: { tags: ["#"] } }, logger)
    }

    expect(searchWithEmptyTag).toThrow(new Error('tag must not be empty after its leading "#"'))
  })

  it("respects type filter", () => {
    const results = index.fullTextSearch({ query: "notes", filters: { type: "project" } }, logger)
    expect(results.map((result) => result.path)).toEqual(["Projects/notes.md"])
  })

  it("respects limit", () => {
    const unlimitedPaths = index
      .fullTextSearch({ query: "notes" }, logger)
      .map((result) => result.path)
    const results = index.fullTextSearch({ query: "notes", limit: 1 }, logger)
    expect(unlimitedPaths).toEqual(["Projects/notes.md", "notes/random.md"])
    expect(results.map((result) => result.path)).toEqual(["Projects/notes.md"])
  })

  it("returns empty for no matches", () => {
    const results = index.fullTextSearch({ query: "xyznonexistent" }, logger)
    expect(results).toEqual([])
  })

  it("handles porter stemming", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "stem.md",
        rawContent: "The runners were running quickly\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    const results = index.fullTextSearch({ query: "run" }, logger)
    expect(results.map((result) => result.path)).toEqual(["stem.md"])
  })

  it("multi-word query matches notes containing both terms (implicit AND)", () => {
    const results = index.fullTextSearch({ query: "burnout boundaries" }, logger)
    expect(results.map((result) => result.path)).toEqual(["About Me/Principles.md"])
  })

  it("multi-word query does not require exact phrase adjacency", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "spread.md",
        rawContent: "The word alpha appears here. Much later, beta shows up.\n",
        fileStat: testStat(5000),
      }),
      logger,
    )
    const results = index.fullTextSearch({ query: "alpha beta" }, logger)
    expect(results.map((result) => result.path)).toEqual(["spread.md"])
  })

  it("exact phrase match with quotes", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "phrase.md",
        rawContent: "Learn machine learning today\n",
        fileStat: testStat(5000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "separate.md",
        rawContent: "The machine was broken. Learning was slow.\n",
        fileStat: testStat(5001),
      }),
      logger,
    )
    const phraseResults = index.fullTextSearch({ query: '"machine learning"' }, logger)
    expect(phraseResults.map((result) => result.path)).toEqual(["phrase.md"])
  })

  it("query with FTS5 operators does not throw", () => {
    expect(() => {
      index.fullTextSearch({ query: 'test "quoted" AND (grouped) OR NOT *wild*' }, logger)
    }).not.toThrow()
  })

  it("hyphenated query matches content containing the hyphenated term", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "project.md",
        rawContent: "The flux-capacitor enables time travel\n",
        fileStat: testStat(6000),
      }),
      logger,
    )
    const results = index.fullTextSearch({ query: "flux-capacitor" }, logger)
    expect(results.map((result) => result.path)).toEqual(["project.md"])
  })

  it("dotted query matches content containing the dotted term", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "directories.md",
        rawContent: "Submitted the listing to mcpservers.org yesterday\n",
        fileStat: testStat(6001),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "unrelated.md",
        rawContent: "The mcpservers registry has no org field\n",
        fileStat: testStat(6002),
      }),
      logger,
    )
    const results = index.fullTextSearch({ query: "mcpservers.org" }, logger)
    expect(results.map((result) => result.path)).toEqual(["directories.md"])
  })

  it("lowercase near in a query is matched as a search term, not dropped", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "incident.md",
        rawContent: "A near miss on the loading dock\n",
        fileStat: testStat(6003),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "commute.md",
        rawContent: "Tried to miss the rush hour bus\n",
        fileStat: testStat(6004),
      }),
      logger,
    )
    const results = index.fullTextSearch({ query: "near miss" }, logger)
    expect(results.map((result) => result.path)).toEqual(["incident.md"])
  })

  it("uppercase NEAR in a query is matched as a search term, not dropped", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "chain.md",
        rawContent: "Bridged tokens to the NEAR protocol\n",
        fileStat: testStat(6005),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "other-chain.md",
        rawContent: "The protocol upgrade shipped today\n",
        fileStat: testStat(6006),
      }),
      logger,
    )
    const results = index.fullTextSearch({ query: "NEAR protocol" }, logger)
    expect(results.map((result) => result.path)).toEqual(["chain.md"])
  })

  it("query with stray punctuation does not throw", () => {
    expect(() => {
      index.fullTextSearch({ query: "what's new in deploy/local, server.json & .env?" }, logger)
    }).not.toThrow()
  })
})

// ── Metadata search (frontmatter in FTS5) ──────────────────────
//
// Test notes use terms that appear ONLY in frontmatter — never in
// the title or body — so the tests genuinely prove FTS metadata
// indexing (and fail if the metadata column is empty).

const NOTE_WITH_TAXONOMY = `---
title: Garden Layout
type: blueprint
tags: [perennial, xeriscaping]
status: dormant
lifecycle: evergreen
---

# Garden Layout

Raised beds along the south fence with drip irrigation.
`

const NOTE_WITH_PRIORITY = `---
title: Fence Repair
type: maintenance
tags: [structural]
status: overdue
priority: critical
---

# Fence Repair

Replace the rotted posts on the north side.
`

describe("metadata search", () => {
  beforeEach(() => {
    index.upsertNote(
      withBodyTags({
        filePath: "garden/layout.md",
        rawContent: NOTE_WITH_TAXONOMY,
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "garden/fence.md",
        rawContent: NOTE_WITH_PRIORITY,
        fileStat: testStat(2000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "garden/notes.md",
        rawContent:
          "---\ntitle: Soil Notes\ntype: reference\ntags: [compost]\n---\n\nAmend with gypsum before planting season.\n",
        fileStat: testStat(3000),
      }),
      logger,
    )
  })

  it("finds a note by a type value that appears only in frontmatter", () => {
    const results = index.fullTextSearch({ query: "blueprint" }, logger)
    expect(results.map((result) => result.path)).toEqual(["garden/layout.md"])
  })

  it("finds a note by a status value that appears only in frontmatter", () => {
    const results = index.fullTextSearch({ query: "overdue" }, logger)
    expect(results.map((result) => result.path)).toEqual(["garden/fence.md"])
  })

  it("finds a note by a tag that appears only in frontmatter", () => {
    const results = index.fullTextSearch({ query: "xeriscaping" }, logger)
    expect(results.map((result) => result.path)).toEqual(["garden/layout.md"])
  })

  it("finds a note by a frontmatter key name", () => {
    const results = index.fullTextSearch({ query: "lifecycle" }, logger)
    expect(results.map((result) => result.path)).toEqual(["garden/layout.md"])
  })

  it("cross-field query matches a frontmatter term + body term together", () => {
    const results = index.fullTextSearch({ query: "compost gypsum" }, logger)
    expect(results.map((result) => result.path)).toEqual(["garden/notes.md"])
  })

  it("snippet contains body text, not metadata, for a frontmatter-only match", () => {
    const results = index.fullTextSearch({ query: "overdue" }, logger)
    expect(results.map(({ path, snippet }) => ({ path, snippet }))).toEqual([
      {
        path: "garden/fence.md",
        snippet: "\n# Fence Repair\n\nReplace the rotted posts on the north side.\n",
      },
    ])
  })

  it("does not match notes that lack the queried frontmatter term", () => {
    const results = index.fullTextSearch({ query: "dormant" }, logger)
    const paths = results.map((result) => result.path)
    expect(paths).toEqual(["garden/layout.md"])
  })

  it("warm-DB migration: FTS metadata column is added to a pre-existing database", async () => {
    const dir = await mkdtemp(join(tmpdir(), "warm-fts-"))
    onTestFinished(() => rm(dir, { recursive: true }))
    const dbPath = join(dir, "search.db")
    const legacyDb = new Database(dbPath)
    legacyDb.exec(`
      CREATE TABLE notes (
        path TEXT PRIMARY KEY, title TEXT, content TEXT, tags TEXT, related TEXT,
        folder TEXT, type TEXT, created TEXT, mtime INTEGER, properties TEXT,
        leading_callout TEXT, bytes INTEGER NOT NULL DEFAULT 0
      );
      CREATE VIRTUAL TABLE notes_fts USING fts5(
        path UNINDEXED, title, content, tokenize='porter unicode61'
      );
      CREATE TABLE links (
        source TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY (source, target)
      );
    `)
    legacyDb.close()

    const warmIndex = createSearchIndex(dbPath)
    warmIndex.upsertNote(
      withBodyTags({
        filePath: "garden/layout.md",
        rawContent: NOTE_WITH_TAXONOMY,
        fileStat: testStat(1000),
      }),
      logger,
    )

    const results = warmIndex.fullTextSearch({ query: "xeriscaping" }, logger)
    expect(results.map((result) => result.path)).toEqual(["garden/layout.md"])
  })

  it("warm-DB migration: FTS names column is added to a database that has metadata", async () => {
    const dir = await mkdtemp(join(tmpdir(), "warm-fts-names-"))
    onTestFinished(() => rm(dir, { recursive: true }))
    const dbPath = join(dir, "search.db")
    const legacyDb = new Database(dbPath)
    legacyDb.exec(`
      CREATE VIRTUAL TABLE notes_fts USING fts5(
        path UNINDEXED, title, content, metadata, tokenize='porter unicode61'
      );
    `)
    legacyDb.close()

    const warmIndex = createSearchIndex(dbPath)
    warmIndex.upsertNote(
      withBodyTags({
        filePath: "People/Avery Quinn.md",
        rawContent: "---\ntitle: Avery Quinn\naliases: [Mom]\n---\n\nLives near the coast.\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    warmIndex.upsertNote(
      withBodyTags({
        filePath: "Trips/Plan.md",
        rawContent:
          "---\ntitle: Plan\n---\n\nMom and the trip, mom and the trip, the trip with mom.\n",
        fileStat: testStat(1000),
      }),
      logger,
    )

    const results = warmIndex.fullTextSearch({ query: "Mom" }, logger)
    expect(results.map((result) => result.path)).toEqual(["People/Avery Quinn.md", "Trips/Plan.md"])
  })
})

describe("note names in keyword search", () => {
  /** An aliased person note whose body never says its alias, beside notes
   *  that repeat the alias in their titles and bodies. Before aliases joined
   *  the title column, the person note matched "mom" once, in its metadata
   *  column, and ranked last. */
  const createNamesIndex = (): SearchIndex => {
    const namesIndex = createSearchIndex(":memory:")
    const notes = [
      {
        filePath: "People/Avery Quinn.md",
        rawContent:
          "---\ntitle: Avery Quinn\naliases: [Avery, Mom]\nrelation: mother\n---\n\nLives near the coast.\n",
      },
      {
        filePath: "Trips/Mom and Daughter Trip.md",
        rawContent:
          "---\ntitle: Mom and Daughter Trip\n---\n\nMom picks the hotels; mom books the trains. A trip with mom.\n",
      },
      {
        filePath: "Trips/Session log.md",
        rawContent:
          "---\ntitle: Session log\n---\n\nMom said the session log helps on a trip. Mom agreed.\n",
      },
      {
        filePath: "Logs/Daily.md",
        rawContent:
          "---\ntitle: Daily\n---\n\nThe session log, the session log and the session log again.\n",
      },
    ]
    for (const note of notes) {
      namesIndex.upsertNote(withBodyTags({ ...note, fileStat: testStat(1000) }), logger)
    }
    return namesIndex
  }

  it("ranks a note whose alias equals the query above notes that repeat it", () => {
    const results = createNamesIndex().fullTextSearch({ query: "Mom" }, logger)

    expect(results.map((result) => result.path)).toEqual([
      "People/Avery Quinn.md",
      "Trips/Mom and Daughter Trip.md",
      "Trips/Session log.md",
    ])
  })

  it("gives the exact-name match the highest score, so scores still descend", () => {
    const results = createNamesIndex().fullTextSearch({ query: "Mom" }, logger)
    const scores = results.map((result) => result.score)
    const [exactNameScore, nextScore] = scores

    expect(results.map((result) => result.path)).toEqual([
      "People/Avery Quinn.md",
      "Trips/Mom and Daughter Trip.md",
      "Trips/Session log.md",
    ])
    expect(exactNameScore).toBeGreaterThan(nextScore ?? Number.POSITIVE_INFINITY)
    expect(scores).toEqual(scores.toSorted((left, right) => right - left))
  })

  it.each([
    { label: "another letter case", query: "MOM" },
    { label: "padding around the query", query: "  mom  " },
    { label: "the query in double quotes", query: '"Mom"' },
  ])("matches the alias written with $label", ({ query }) => {
    const results = createNamesIndex().fullTextSearch({ query }, logger)

    expect(results.map((result) => result.path)).toEqual([
      "People/Avery Quinn.md",
      "Trips/Mom and Daughter Trip.md",
      "Trips/Session log.md",
    ])
  })

  it("ranks a note whose title equals the query above a note that repeats it", () => {
    const results = createNamesIndex().fullTextSearch({ query: "session log" }, logger)

    expect(results.map((result) => result.path)).toEqual(["Trips/Session log.md", "Logs/Daily.md"])
  })

  it("keeps the relevance order for a query that equals no name", () => {
    // The least relevant match sorts first by path, so a path-only order fails
    const namesIndex = createNamesIndex()
    namesIndex.upsertNote(
      withBodyTags({
        filePath: "Archive/Someday.md",
        rawContent:
          "---\ntitle: Someday\n---\n\nSomeday a trip with mom, once the garden, the shed, the fence, the porch and the attic are done.\n",
        fileStat: testStat(1000),
      }),
      logger,
    )

    const results = namesIndex.fullTextSearch({ query: "mom trip" }, logger)

    expect(results.map((result) => result.path)).toEqual([
      "Trips/Mom and Daughter Trip.md",
      "Trips/Session log.md",
      "Archive/Someday.md",
    ])
  })

  it("gives no boost to a query that is only part of a name", () => {
    const results = createNamesIndex().fullTextSearch({ query: "log" }, logger)

    expect(results.map((result) => result.path)).toEqual(["Logs/Daily.md", "Trips/Session log.md"])
  })

  it("leaves out an exact-name match the filters exclude", () => {
    const results = createNamesIndex().fullTextSearch(
      { query: "Mom", filters: { folder: "Trips" } },
      logger,
    )

    expect(results.map((result) => result.path)).toEqual([
      "Trips/Mom and Daughter Trip.md",
      "Trips/Session log.md",
    ])
  })

  it("does not match a note through the name of its aliases key", () => {
    const namesIndex = createNamesIndex()

    // The person note's other key names stay searchable, so the empty result
    // below comes from leaving the aliases key out of the metadata column
    const relationResults = namesIndex.fullTextSearch({ query: "relation" }, logger)
    expect(relationResults.map((result) => result.path)).toEqual(["People/Avery Quinn.md"])

    expect(namesIndex.fullTextSearch({ query: "aliases" }, logger)).toEqual([])
  })

  it("ranks a note whose title is a YAML block scalar first for that title", () => {
    const blockTitleIndex = createSearchIndex(":memory:")
    const notes = [
      {
        // A folded block scalar ends the title with a line break
        filePath: "People/Avery.md",
        rawContent: "---\ntitle: >\n  Avery\n  Quinn\n---\n\nLives near the coast.\n",
      },
      {
        filePath: "Visits/Visit.md",
        rawContent:
          "---\ntitle: Visit\n---\n\nAvery Quinn came by. Avery Quinn stayed. Avery Quinn left.\n",
      },
    ]
    for (const note of notes) {
      blockTitleIndex.upsertNote(withBodyTags({ ...note, fileStat: testStat(1000) }), logger)
    }

    // Without an exact-name match, Visits/Visit.md ranks first because it repeats the name
    const results = blockTitleIndex.fullTextSearch({ query: "Avery Quinn" }, logger)

    expect(results.map((result) => result.path)).toEqual(["People/Avery.md", "Visits/Visit.md"])
  })

  it("finds a note by an aliases entry that is not text", () => {
    const numberAliasIndex = createSearchIndex(":memory:")
    numberAliasIndex.upsertNote(
      withBodyTags({
        filePath: "Reviews/Year in review.md",
        rawContent: "---\naliases: [Recap, 2024]\n---\n\nThe garden came first.\n",
        fileStat: testStat(1000),
      }),
      logger,
    )

    const results = numberAliasIndex.fullTextSearch({ query: "2024" }, logger)

    expect(results.map((result) => result.path)).toEqual(["Reviews/Year in review.md"])
  })

  it("matches a name in another letter case beyond ASCII", () => {
    const accentIndex = createSearchIndex(":memory:")
    const notes = [
      {
        filePath: "Pets/Biscuit.md",
        rawContent: "---\naliases: [Éclair]\n---\n\nNaps all afternoon.\n",
      },
      {
        filePath: "Bakery/Order.md",
        rawContent:
          "---\ntitle: Order\n---\n\nOne éclair, a second éclair and an éclair for later.\n",
      },
    ]
    for (const note of notes) {
      accentIndex.upsertNote(withBodyTags({ ...note, fileStat: testStat(1000) }), logger)
    }

    // Without an exact-name match, Bakery/Order.md ranks first because it repeats the word
    const results = accentIndex.fullTextSearch({ query: "éclair" }, logger)

    expect(results.map((result) => result.path)).toEqual(["Pets/Biscuit.md", "Bakery/Order.md"])
  })

  it("matches a query spanning lines against the name it spells on one line", () => {
    const results = createNamesIndex().fullTextSearch({ query: "session\nlog" }, logger)

    expect(results.map((result) => result.path)).toEqual(["Trips/Session log.md", "Logs/Daily.md"])
  })

  it("finds a title in Cherokee capitals by a keyword typed in the same capitals", () => {
    // The tokenizer folds case from an older Unicode version than toLowerCase,
    // so a lowercased copy of this title would not match the query
    const cherokeeIndex = createSearchIndex(":memory:")
    cherokeeIndex.upsertNote(
      withBodyTags({
        filePath: "Language/Cherokee.md",
        rawContent: "---\ntitle: ᏣᎳᎩ ᎦᏬᏂᎯᏍᏗ\n---\n\nThe syllabary has eighty-five letters.\n",
        fileStat: testStat(1000),
      }),
      logger,
    )

    const results = cherokeeIndex.fullTextSearch({ query: "ᏣᎳᎩ" }, logger)

    expect(results.map((result) => result.path)).toEqual(["Language/Cherokee.md"])
  })

  it("finds a note by an alias that differs from its title only in Cherokee letter case", () => {
    // toLowerCase folds the two spellings together, but the tokenizer reads them
    // as different words, so the alias needs its own place in the title column
    const cherokeeIndex = createSearchIndex(":memory:")
    cherokeeIndex.upsertNote(
      withBodyTags({
        filePath: "Language/Cherokee.md",
        rawContent:
          "---\ntitle: ᏣᎳᎩ\naliases: [ꮳꮃꭹ]\n---\n\nThe syllabary has eighty-five letters.\n",
        fileStat: testStat(1000),
      }),
      logger,
    )

    const results = cherokeeIndex.fullTextSearch({ query: "ꮳꮃꭹ" }, logger)

    expect(results.map((result) => result.path)).toEqual(["Language/Cherokee.md"])
  })

  // These queries have no name text, and an untitled note's only name is empty,
  // so the exact-name check would boost that note if the query matched any row
  it.each([
    { label: "empty quotes", query: '""' },
    { label: "quoted spaces", query: '"   "' },
    { label: "only spaces", query: "   " },
  ])("finds no note, untitled ones included, for a query of $label", ({ query }) => {
    const untitledIndex = createSearchIndex(":memory:")
    untitledIndex.upsertNote(
      withBodyTags({
        filePath: "Inbox/Untitled.md",
        rawContent: '---\ntitle: ""\n---\n\nA trip with mom.\n',
        fileStat: testStat(1000),
      }),
      logger,
    )
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())

    // The untitled note is searchable, so the empty result below comes from the query
    const momResults = untitledIndex.fullTextSearch({ query: "mom" }, logger)
    expect(momResults.map((result) => result.path)).toEqual(["Inbox/Untitled.md"])

    expect(untitledIndex.fullTextSearch({ query }, logger)).toEqual([])
    expect(warnSpy).not.toHaveBeenCalled()
  })
})

describe("searchByTag", () => {
  beforeEach(() => {
    index.upsertNote(
      withBodyTags({
        filePath: "a.md",
        rawContent: "---\ntags: [project/vault-mcp, self]\n---\nbody\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "b.md",
        rawContent: "---\ntags: [project/other]\n---\nbody\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "c.md",
        rawContent: "---\ntags: [unrelated]\n---\nbody\n",
        fileStat: testStat(3000),
      }),
      logger,
    )
  })

  it("prefix match: parent tag matches children", () => {
    const results = index.searchByTag({ tag: "project" }, logger)
    expect(results.map((result) => result.path)).toEqual(["b.md", "a.md"])
  })

  it("prefix match needs a / after the tag, so projects and my-project do not match", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "d.md",
        rawContent: "---\ntags: [projects]\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "e.md",
        rawContent: "---\ntags: [my-project]\n---\nbody\n",
        fileStat: testStat(5000),
      }),
      logger,
    )

    const results = index.searchByTag({ tag: "project" }, logger)
    expect(results.map((result) => result.path)).toEqual(["b.md", "a.md"])
  })

  it('matches notes tagged project when the tag has a leading "#", but not a trailing "/"', () => {
    index.upsertNote(
      withBodyTags({
        filePath: "d.md",
        rawContent: "---\ntags: [project]\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    // The bare tag finds d.md, so the empty "/" result below comes from the
    // "/" alone, not from a fixture without a matching note.
    const bareTagResults = index.searchByTag({ tag: "project" }, logger)
    expect(bareTagResults.map((result) => result.path)).toEqual(["d.md", "b.md", "a.md"])

    const hashResults = index.searchByTag({ tag: "#project" }, logger)
    expect(hashResults.map((result) => result.path)).toEqual(["d.md", "b.md", "a.md"])
    expect(index.searchByTag({ tag: "project/" }, logger)).toEqual([])
  })

  it("treats a stored tag that ends in a slash as itself and as nested under its parent", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "d.md",
        rawContent: "---\ntags: [foo//]\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )

    // `foo//` is stored as `foo/`: the query `foo/` is the tag itself, the
    // query `foo` is its parent, and exact mode with `foo` is neither
    expect(index.searchByTag({ tag: "foo/" }, logger).map((result) => result.path)).toEqual([
      "d.md",
    ])
    expect(index.searchByTag({ tag: "foo" }, logger).map((result) => result.path)).toEqual(["d.md"])
    expect(index.searchByTag({ tag: "foo", exact: true }, logger)).toEqual([])
  })

  it("ignores letter case in both modes, with Projects and my-project as decoys", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "d.md",
        rawContent: "---\ntags: [Project]\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "e.md",
        rawContent: "---\ntags: [project]\n---\nbody\n",
        fileStat: testStat(5000),
      }),
      logger,
    )
    // The decoys sit in a note of their own, so a match on either one would
    // add f.md to the results
    index.upsertNote(
      withBodyTags({
        filePath: "f.md",
        rawContent: "---\ntags: [Projects, my-project]\n---\nbody\n",
        fileStat: testStat(6000),
      }),
      logger,
    )

    expect(index.searchByTag({ tag: "PROJECT" }, logger).map((result) => result.path)).toEqual([
      "e.md",
      "d.md",
      "b.md",
      "a.md",
    ])
    expect(
      index.searchByTag({ tag: "PROJECT", exact: true }, logger).map((result) => result.path),
    ).toEqual(["e.md", "d.md"])
  })

  it("folds the query the way it folds stored tags, so a capital sharp s finds a small one", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "d.md",
        rawContent: "---\ntags: [ß, Straße]\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )

    expect(index.searchByTag({ tag: "ẞ" }, logger).map((result) => result.path)).toEqual(["d.md"])
    expect(index.searchByTag({ tag: "STRASSE" }, logger)).toEqual([])
  })

  it("folds a stored non-ASCII tag in prefix mode, where LIKE alone ignores only ASCII case", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "d.md",
        rawContent: "---\ntags: [Ärger/Alt]\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )

    expect(index.searchByTag({ tag: "ärger" }, logger).map((result) => result.path)).toEqual([
      "d.md",
    ])
  })

  it('removes a leading "#" in exact mode too', () => {
    const results = index.searchByTag({ tag: "#Project/Vault-MCP", exact: true }, logger)
    expect(results.map((result) => result.path)).toEqual(["a.md"])
  })

  it("rejects a tag that is only a #", () => {
    expect(() => index.searchByTag({ tag: "#" }, logger)).toThrow(
      new Error('tag must not be empty after its leading "#"'),
    )
  })

  it("exact match returns the tag itself, not tags nested under it", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "d.md",
        rawContent: "---\ntags: [project]\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )

    const results = index.searchByTag({ tag: "project", exact: true }, logger)
    expect(results.map((result) => result.path)).toEqual(["d.md"])
  })

  it("exact match finds specific tag", () => {
    const results = index.searchByTag({ tag: "project/vault-mcp", exact: true }, logger)
    expect(results.map((result) => result.path)).toEqual(["a.md"])
  })

  it("returns each match's full metadata, with tags other than the matched one", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/plan.md",
        rawContent:
          "---\ntags: [project/alpha, planning]\ntype: plan\ncreated: 2026-01-15\nrelated: [Roadmap]\nstatus: active\n---\n> [!info] Scope\n> Next quarter.\n\nBody.\n",
        fileStat: testStat(4000, 321),
      }),
      logger,
    )

    expect(index.searchByTag({ tag: "project/alpha" }, logger)).toEqual([
      {
        path: "Projects/plan.md",
        title: "plan",
        tags: ["project/alpha", "planning"],
        related: ["Roadmap"],
        folder: "Projects",
        type: "plan",
        created: DateTime.fromISO("2026-01-15").toISO(),
        modified: isoFromMillis(4000),
        bytes: 321,
        properties: {
          tags: ["project/alpha", "planning"],
          type: "plan",
          created: "2026-01-15",
          related: ["Roadmap"],
          status: "active",
        },
        leading_callout: { type: "info", title: "Scope", body: "Next quarter." },
      },
    ])
  })

  it("returns empty for non-existent tag", () => {
    const results = index.searchByTag({ tag: "nope" }, logger)
    expect(results).toEqual([])
  })

  it("prefix match treats LIKE wildcards in the tag as literal characters", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "d.md",
        rawContent: "---\ntags: [a_b/child]\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    // Without escaping, LIKE 'a_b/%' would also match this tag — the "_"
    // wildcard matches the "x" in "axb".
    index.upsertNote(
      withBodyTags({
        filePath: "e.md",
        rawContent: "---\ntags: [axb/child]\n---\nbody\n",
        fileStat: testStat(5000),
      }),
      logger,
    )

    const results = index.searchByTag({ tag: "a_b" }, logger)
    expect(results.map((result) => result.path)).toEqual(["d.md"])
  })
})

describe("searchByFolder", () => {
  beforeEach(() => {
    index.upsertNote(
      withBodyTags({
        filePath: "About Me/Principles.md",
        rawContent: NOTE_WITH_FRONTMATTER,
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "About Me/sub/deep.md",
        rawContent: "---\ntitle: Deep\n---\nbody\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/notes.md",
        rawContent: "---\ntitle: P\n---\nbody\n",
        fileStat: testStat(3000),
      }),
      logger,
    )
  })

  it("recursive mode includes nested files", () => {
    const results = index.searchByFolder({ folder: "About Me", recursive: true }, logger)
    expect(results.map((result) => result.path)).toEqual([
      "About Me/sub/deep.md",
      "About Me/Principles.md",
    ])
  })

  it("non-recursive mode excludes nested files", () => {
    const results = index.searchByFolder({ folder: "About Me", recursive: false }, logger)
    expect(results.map((result) => result.path)).toEqual(["About Me/Principles.md"])
  })

  it("sorts results by most recently modified", () => {
    const results = index.searchByFolder({ folder: "About Me" }, logger)
    expect(results.map((note) => note.path)).toEqual([
      "About Me/sub/deep.md",
      "About Me/Principles.md",
    ])
  })

  it("strips trailing slashes from folder before matching", () => {
    const results = index.searchByFolder({ folder: "About Me/" }, logger)
    expect(results.map((note) => note.path)).toEqual([
      "About Me/sub/deep.md",
      "About Me/Principles.md",
    ])
  })

  it("does not match a sibling folder whose name starts with the folder's name", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "ProjectsOld/old.md",
        rawContent: "---\ntitle: Old\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    const results = index.searchByFolder({ folder: "Projects" }, logger)
    expect(results.map((note) => note.path)).toEqual(["Projects/notes.md"])
  })

  it.each([
    { label: "recursive", recursive: true },
    { label: "non-recursive", recursive: false },
  ])("$label mode treats LIKE wildcards in the folder as literal characters", ({ recursive }) => {
    // An unescaped "_" would match the "x" in "axb".
    for (const filePath of ["a_b/literal.md", "axb/decoy.md"]) {
      index.upsertNote(
        withBodyTags({ filePath, rawContent: "body\n", fileStat: testStat(4000) }),
        logger,
      )
    }

    const results = index.searchByFolder({ folder: "a_b", recursive }, logger)

    expect(results.map((note) => note.path)).toEqual(["a_b/literal.md"])
  })

  it("ignores ASCII letter case in folder", () => {
    const results = index.searchByFolder({ folder: "about me" }, logger)
    expect(results.map((note) => note.path)).toEqual([
      "About Me/sub/deep.md",
      "About Me/Principles.md",
    ])
  })

  it("applies limit after sorting, keeping the most recently modified notes", () => {
    // Principles.md was indexed first but is older, so it is the one cut.
    const results = index.searchByFolder({ folder: "About Me", limit: 1 }, logger)
    expect(results.map((note) => note.path)).toEqual(["About Me/sub/deep.md"])
  })

  it("reports each note's top-level folder, not its parent folder", () => {
    const results = index.searchByFolder({ folder: "About Me" }, logger)
    expect(results.map(({ path, folder }) => ({ path, folder }))).toEqual([
      { path: "About Me/sub/deep.md", folder: "About Me" },
      { path: "About Me/Principles.md", folder: "About Me" },
    ])
  })
})

describe("listAllTags", () => {
  beforeEach(() => {
    index.upsertNote(
      withBodyTags({
        filePath: "About Me/Principles.md",
        rawContent: NOTE_WITH_FRONTMATTER,
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "a.md",
        rawContent: "---\ntags: [principles, work]\n---\nbody\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
  })

  it("returns tags with counts ordered by count desc", () => {
    expect(index.listAllTags({}, logger)).toEqual([
      { tag: "principles", count: 2 },
      { tag: "self", count: 1 },
      { tag: "work", count: 1 },
    ])
  })

  it("merges spellings that differ in letter case under the most-used spelling, counting notes", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "b.md",
        rawContent: "---\ntags: [work]\n---\nbody\n",
        fileStat: testStat(3000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "c.md",
        rawContent: "---\ntags: [Work, Work, Work]\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "d.md",
        rawContent: "---\ntags: [WORK]\n---\nbody\n",
        fileStat: testStat(5000),
      }),
      logger,
    )

    // `Work` wins with three occurrences in one note. Ranking by notes would
    // pick `work` (two notes), and the binary tie-break alone would pick `WORK`
    expect(index.listAllTags({}, logger)).toEqual([
      { tag: "Work", count: 4 },
      { tag: "principles", count: 2 },
      { tag: "self", count: 1 },
    ])
  })

  it("breaks a spelling tie by binary order and counts a note with both spellings once", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "b.md",
        rawContent: "---\ntags: [tie, Tie]\n---\nbody\n",
        fileStat: testStat(3000),
      }),
      logger,
    )

    // One occurrence each: `Tie` sorts before `tie` in binary order, though
    // `tie` comes first in the note, and the single note carrying both counts once
    expect(index.listAllTags({}, logger)).toEqual([
      { tag: "principles", count: 2 },
      { tag: "Tie", count: 1 },
      { tag: "self", count: 1 },
      { tag: "work", count: 1 },
    ])
  })

  it("adds no tag for a mapping-valued tags property", () => {
    const tagsBefore = index.listAllTags({}, logger)
    index.upsertNote(
      withBodyTags({
        filePath: "mapped.md",
        rawContent: "---\ntags:\n  project: true\n---\nmappedbody\n",
        fileStat: testStat(3000),
      }),
      logger,
    )

    expect(
      index.fullTextSearch({ query: "mappedbody" }, logger).map((result) => result.path),
    ).toEqual(["mapped.md"])
    expect(index.listAllTags({}, logger)).toEqual(tagsBefore)
    expect(index.searchByTag({ tag: "[object Object]" }, logger)).toEqual([])
  })

  it("handles notes with no tags", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "bare.md",
        rawContent: "no tags\n",
        fileStat: testStat(3000),
      }),
      logger,
    )
    const tags = index.listAllTags({}, logger)
    expect(tags).toEqual([
      { tag: "principles", count: 2 },
      { tag: "self", count: 1 },
      { tag: "work", count: 1 },
    ])
    const results = index.fullTextSearch({ query: "no tags" }, logger)
    expect(results.map((result) => result.path)).toEqual(["bare.md"])
  })
})

describe("damaged stored tag columns", () => {
  /** A file-backed index holding one note, whose stored row a second
   *  connection then damages, the way an outside process would. */
  const createIndexWithDamagedNote = async (damage: {
    column: "tags" | "body_tags"
    storedValue: string | null
  }): Promise<SearchIndex> => {
    const databaseDir = await mkdtemp(join(tmpdir(), "damaged-tags-"))
    onTestFinished(() => rm(databaseDir, { recursive: true }))
    const databasePath = join(databaseDir, "index.db")
    const damagedIndex = createSearchIndex(databasePath)
    damagedIndex.upsertNote(
      withBodyTags({
        filePath: "damaged.md",
        rawContent: "---\ntags: [work]\n---\nfindable #inline\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    const damagingConnection = new Database(databasePath)
    onTestFinished(() => {
      damagingConnection.close()
    })
    const damageResult = damagingConnection
      .prepare(`UPDATE notes SET ${damage.column} = ? WHERE path = ?`)
      .run(damage.storedValue, "damaged.md")
    expect(damageResult.changes).toBe(1)
    return damagedIndex
  }

  it("fullTextSearch throws the index damage error for a matching note whose tags column is not a string array", async () => {
    const damagedIndex = await createIndexWithDamagedNote({ column: "tags", storedValue: "{}" })

    expect(() => damagedIndex.fullTextSearch({ query: "findable" }, logger)).toThrow(
      new IndexIntegrityError("expected string[] from JSON column, got: {}"),
    )
  })

  it.each([
    {
      label: "a tags list holding a number",
      column: "tags" as const,
      storedValue: '["work",42]',
      expectedMessage: 'expected string[] from JSON column, got: ["work",42]',
    },
    {
      label: "a tags list holding null",
      column: "tags" as const,
      storedValue: "[null]",
      expectedMessage: "expected string[] from JSON column, got: [null]",
    },
    {
      label: "a tags column that is NULL",
      column: "tags" as const,
      storedValue: null,
      expectedMessage: "expected string[] from JSON column, got: null",
    },
    {
      label: "a body_tags column that is an object",
      column: "body_tags" as const,
      storedValue: '{"tag":"stored"}',
      expectedMessage: 'expected string[] from JSON column, got: {"tag":"stored"}',
    },
    {
      label: "a tags column that is not JSON",
      column: "tags" as const,
      storedValue: "{",
      expectedMessage: "JSON column is not JSON: {",
    },
    // SQLite's JSON functions read this JSON5 list as an array of strings,
    // while the row parsers reject it
    {
      label: "a tags column written as JSON5",
      column: "tags" as const,
      storedValue: "['work']",
      expectedMessage: "JSON column is not JSON: ['work']",
    },
  ])(
    "listAllTags throws the index damage error for $label",
    async ({ column, storedValue, expectedMessage }) => {
      const damagedIndex = await createIndexWithDamagedNote({ column, storedValue })

      expect(() => damagedIndex.listAllTags({}, logger)).toThrow(
        new IndexIntegrityError(expectedMessage),
      )
    },
  )

  // A tag filter folds each stored tag in SQL before any row parser reads the
  // note, so the fold itself rejects a tag stored as a number or null
  it.each([
    {
      label: "searchByTag",
      runQuery: (damagedIndex: SearchIndex) => damagedIndex.searchByTag({ tag: "work" }, logger),
    },
    {
      label: "searchByTag with exact",
      runQuery: (damagedIndex: SearchIndex) => {
        return damagedIndex.searchByTag({ tag: "work", exact: true }, logger)
      },
    },
    {
      label: "fullTextSearch with a tags filter",
      runQuery: (damagedIndex: SearchIndex) => {
        return damagedIndex.fullTextSearch(
          { query: "findable", filters: { tags: ["work"] } },
          logger,
        )
      },
    },
  ])(
    "$label throws the index damage error for a stored tag that is a number",
    async ({ runQuery }) => {
      const damagedIndex = await createIndexWithDamagedNote({ column: "tags", storedValue: "[42]" })

      expect(() => runQuery(damagedIndex)).toThrow(
        new IndexIntegrityError("expected a string tag, got: 42"),
      )
    },
  )

  it("listTasks with a tag filter throws the index damage error for a stored task tag that is a number", async () => {
    const databaseDir = await mkdtemp(join(tmpdir(), "damaged-task-tags-"))
    onTestFinished(() => rm(databaseDir, { recursive: true }))
    const databasePath = join(databaseDir, "index.db")
    const damagedIndex = createSearchIndex(databasePath)
    damagedIndex.upsertNote(
      withBodyTags({
        filePath: "tasks.md",
        rawContent: "- [ ] file the report #work\n",
        fileStat: testStat(1000),
      }),
      logger,
    )

    expect(damagedIndex.listTasks({ tag: "work" }, logger).total).toBe(1)

    const damagingConnection = new Database(databasePath)
    onTestFinished(() => {
      damagingConnection.close()
    })
    const damageResult = damagingConnection
      .prepare("UPDATE tasks SET tags = ? WHERE note_path = ?")
      .run("[42]", "tasks.md")
    expect(damageResult.changes).toBe(1)

    expect(() => damagedIndex.listTasks({ tag: "work" }, logger)).toThrow(
      new IndexIntegrityError("expected a string tag, got: 42"),
    )
  })
})

describe("recentNotes", () => {
  beforeEach(() => {
    index.upsertNote(
      withBodyTags({
        filePath: "old.md",
        rawContent: "---\ncreated: 2025-01-01\n---\nold\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "new.md",
        rawContent: "---\ncreated: 2026-05-01\n---\nnew\n",
        fileStat: testStat(5000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "no-created.md",
        rawContent: "no date\n",
        fileStat: testStat(3000),
      }),
      logger,
    )
  })

  it("sorts by modified by default", () => {
    const results = index.recentNotes({}, logger)
    expect(results.map((result) => result.path)).toEqual(["new.md", "no-created.md", "old.md"])
  })

  it("sorts by created date", () => {
    const results = index.recentNotes({ sort_by: "created" }, logger)
    expect(results.map((result) => result.path)).toEqual(["new.md", "old.md", "no-created.md"])
  })

  it("sorts a created value with a space before the time among the other dates", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "spaced.md",
        rawContent: "---\ncreated: 2025-06-01 10:00\n---\nspaced\n",
        fileStat: testStat(500),
      }),
      logger,
    )
    const results = index.recentNotes({ sort_by: "created" }, logger)
    expect(results.map((result) => result.path)).toEqual([
      "new.md",
      "spaced.md",
      "old.md",
      "no-created.md",
    ])
  })

  it("puts nulls last for created sort", () => {
    const results = index.recentNotes({ sort_by: "created" }, logger)
    expect(results.at(-1)?.path).toBe("no-created.md")
  })

  it("respects limit", () => {
    const results = index.recentNotes({ limit: 1 }, logger)
    expect(results.map((result) => result.path)).toEqual(["new.md"])
  })

  it("floors a fractional limit instead of failing with SQLite's datatype mismatch", () => {
    const results = index.recentNotes({ limit: 1.9 }, logger)
    expect(results.map((note) => note.path)).toEqual(["new.md"])
  })
})

// ── Property query fixtures ──────────────────────────────────────

const NOTE_WITH_STATUS = `---
title: Active Project
type: project
tags: [project, active]
status: in-progress
priority: high
---

# Active Project

Work in progress.
`

const NOTE_WITH_DIFFERENT_STATUS = `---
title: Done Project
type: project
tags: [project, done]
status: done
priority: low
---

# Done Project

Completed work.
`

const NOTE_WITH_NO_CUSTOM_PROPS = `---
title: Plain Note
tags: [note]
---

# Plain Note

No custom properties.
`

describe("listPropertyKeys", () => {
  beforeEach(() => {
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/active.md",
        rawContent: NOTE_WITH_STATUS,
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/done.md",
        rawContent: NOTE_WITH_DIFFERENT_STATUS,
        fileStat: testStat(2000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "notes/plain.md",
        rawContent: NOTE_WITH_NO_CUSTOM_PROPS,
        fileStat: testStat(3000),
      }),
      logger,
    )
  })

  it("returns all property keys with counts", () => {
    const keys = index.listPropertyKeys({}, logger)
    expect(keys).toEqual([
      { key: "tags", count: 3, sample_values: ["project", "active", "done"] },
      { key: "title", count: 3, sample_values: ["Active Project", "Done Project", "Plain Note"] },
      { key: "priority", count: 2, sample_values: ["high", "low"] },
      { key: "status", count: 2, sample_values: ["done", "in-progress"] },
      { key: "type", count: 2, sample_values: ["project"] },
    ])
  })

  it("includes sample_values for each key", () => {
    const keys = index.listPropertyKeys({}, logger)
    const statusKey = keys.find((entry) => entry.key === "status")
    expect(statusKey).toEqual({
      key: "status",
      count: 2,
      sample_values: ["done", "in-progress"],
    })
  })

  it("returns at most 3 sample values", () => {
    for (let noteNumber = 0; noteNumber < 5; noteNumber++) {
      index.upsertNote(
        withBodyTags({
          filePath: `extra/n${noteNumber}.md`,
          rawContent: `---\nvariety: value-${noteNumber}\n---\nbody\n`,
          fileStat: testStat(4000 + noteNumber),
        }),
        logger,
      )
    }
    const keys = index.listPropertyKeys({}, logger)
    const varietyKey = keys.find((entry) => entry.key === "variety")
    expect(varietyKey).toEqual({
      key: "variety",
      count: 5,
      sample_values: ["value-0", "value-1", "value-2"],
    })
  })

  it("sorts by count descending", () => {
    const keys = index.listPropertyKeys({}, logger)
    for (let keyIndex = 1; keyIndex < keys.length; keyIndex++) {
      const prev = keys[keyIndex - 1]
      const curr = keys[keyIndex]

      if (!prev || !curr) continue
      expect(prev.count).toBeGreaterThanOrEqual(curr.count)
    }
  })

  it("respects folder filter", () => {
    const keys = index.listPropertyKeys({ folder: "Projects" }, logger)
    const statusKey = keys.find((entry) => entry.key === "status")
    expect(statusKey).toBeDefined()
    expect(statusKey?.count).toBe(2)
  })

  it("folder filter excludes notes outside the folder", () => {
    const keys = index.listPropertyKeys({ folder: "notes" }, logger)
    const statusKey = keys.find((entry) => entry.key === "status")
    expect(statusKey).toBeUndefined()
  })

  it("sample_values are scoped to the folder filter", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "Other/other.md",
        rawContent: "---\nstatus: blocked\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    const keys = index.listPropertyKeys({ folder: "Projects" }, logger)
    const statusKey = keys.find((entry) => entry.key === "status")
    expect(statusKey?.sample_values).toEqual(["done", "in-progress"])
  })

  /** Keys of the two Projects/ notes from beforeEach: every key appears in
   *  both, so all counts tie at 2 and the keys sort alphabetically. */
  const PROJECTS_FOLDER_KEYS = [
    { key: "priority", count: 2, sample_values: ["high", "low"] },
    { key: "status", count: 2, sample_values: ["done", "in-progress"] },
    { key: "tags", count: 2, sample_values: ["project", "active", "done"] },
    { key: "title", count: 2, sample_values: ["Active Project", "Done Project"] },
    { key: "type", count: 2, sample_values: ["project"] },
  ]

  it("does not match a sibling folder whose name starts with the folder's name", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "ProjectsOld/old.md",
        rawContent: "---\nstatus: blocked\narchived_on: 2026-01-01\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    const keys = index.listPropertyKeys({ folder: "Projects" }, logger)
    expect(keys).toEqual(PROJECTS_FOLDER_KEYS)
  })

  it("ignores ASCII letter case in folder", () => {
    const keys = index.listPropertyKeys({ folder: "projects" }, logger)
    expect(keys).toEqual(PROJECTS_FOLDER_KEYS)
  })

  it("counts notes whose value is null but leaves null out of sample_values", () => {
    const propertyIndex = createSearchIndex(":memory:")
    const reviewedValues = ["true", "false", "", "true"]
    reviewedValues.forEach((reviewedValue, noteNumber) => {
      propertyIndex.upsertNote(
        withBodyTags({
          filePath: `note-${noteNumber}.md`,
          rawContent: `---\nreviewed: ${reviewedValue}\n---\nbody\n`,
          fileStat: testStat(1000),
        }),
        logger,
      )
    })

    // The empty value is YAML null. Checkbox values come back as "1" and "0".
    const keys = propertyIndex.listPropertyKeys({}, logger)
    expect(keys).toEqual([{ key: "reviewed", count: 4, sample_values: ["1", "0"] }])
  })

  it("ranks sample_values by counting each array element separately, keeping the top 3", () => {
    const propertyIndex = createSearchIndex(":memory:")
    const topicLists = ["[alpha, beta]", "[alpha]", "[gamma]", "[gamma]", "[delta]"]
    topicLists.forEach((topicList, noteNumber) => {
      propertyIndex.upsertNote(
        withBodyTags({
          filePath: `note-${noteNumber}.md`,
          rawContent: `---\ntopics: ${topicList}\n---\nbody\n`,
          fileStat: testStat(1000),
        }),
        logger,
      )
    })

    // alpha and gamma occur twice; beta and delta once each, tied, so the
    // alphabetical tie-break keeps beta and drops delta.
    const keys = propertyIndex.listPropertyKeys({}, logger)
    expect(keys).toEqual([{ key: "topics", count: 5, sample_values: ["alpha", "gamma", "beta"] }])
  })
})

describe("listPropertyValues", () => {
  beforeEach(() => {
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/active.md",
        rawContent: NOTE_WITH_STATUS,
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/done.md",
        rawContent: NOTE_WITH_DIFFERENT_STATUS,
        fileStat: testStat(2000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "notes/plain.md",
        rawContent: NOTE_WITH_NO_CUSTOM_PROPS,
        fileStat: testStat(3000),
      }),
      logger,
    )
  })

  it("returns distinct values with counts for a scalar property", () => {
    const values = index.listPropertyValues({ key: "status" }, logger)
    expect(values).toEqual([
      { value: "done", count: 1 },
      { value: "in-progress", count: 1 },
    ])
  })

  it("enumerates individual array elements for array properties", () => {
    const values = index.listPropertyValues({ key: "tags" }, logger)
    expect(values).toEqual([
      { value: "project", count: 2 },
      { value: "active", count: 1 },
      { value: "done", count: 1 },
      { value: "note", count: 1 },
    ])
  })

  it("sorts by count descending", () => {
    const values = index.listPropertyValues({ key: "tags" }, logger)
    for (let valueIndex = 1; valueIndex < values.length; valueIndex++) {
      const prev = values[valueIndex - 1]
      const curr = values[valueIndex]

      if (!prev || !curr) continue
      expect(prev.count).toBeGreaterThanOrEqual(curr.count)
    }
  })

  it("respects limit", () => {
    const values = index.listPropertyValues({ key: "tags", limit: 2 }, logger)
    expect(values).toEqual([
      { value: "project", count: 2 },
      { value: "active", count: 1 },
    ])
  })

  it("respects folder filter", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "Other/excluded.md",
        rawContent: "---\nstatus: blocked\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    const values = index.listPropertyValues({ key: "status", folder: "Projects" }, logger)
    expect(values).toEqual([
      { value: "done", count: 1 },
      { value: "in-progress", count: 1 },
    ])
  })

  it("returns empty for non-existent key", () => {
    const values = index.listPropertyValues({ key: "nonexistent" }, logger)
    expect(values).toEqual([])
  })

  it("does not match a sibling folder whose name starts with the folder's name", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "ProjectsOld/old.md",
        rawContent: "---\nstatus: blocked\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    const values = index.listPropertyValues({ key: "status", folder: "Projects" }, logger)
    expect(values).toEqual([
      { value: "done", count: 1 },
      { value: "in-progress", count: 1 },
    ])
  })

  it("ignores ASCII letter case in folder", () => {
    const values = index.listPropertyValues({ key: "status", folder: "projects" }, logger)
    expect(values).toEqual([
      { value: "done", count: 1 },
      { value: "in-progress", count: 1 },
    ])
  })

  it("combines scalar numbers and identical displayed text into one occurrence count", () => {
    const propertyIndex = createPropertyTestIndex()
    seedPropertyNotes(propertyIndex, [
      { filePath: "number-a.md", frontmatter: "rank: 4" },
      { filePath: "number-b.md", frontmatter: "rank: 4" },
      { filePath: "text.md", frontmatter: 'rank: "4"' },
    ])

    expect(propertyIndex.listPropertyValues({ key: "rank" }, logger)).toEqual([
      { value: "4", count: 3 },
    ])
  })

  it("counts checkbox values with the numbers 1 and 0 and skips null values", () => {
    const propertyIndex = createSearchIndex(":memory:")
    const reviewedValues = ["true", "1", "false", ""]
    reviewedValues.forEach((reviewedValue, noteNumber) => {
      propertyIndex.upsertNote(
        withBodyTags({
          filePath: `note-${noteNumber}.md`,
          rawContent: `---\nreviewed: ${reviewedValue}\n---\nbody\n`,
          fileStat: testStat(1000),
        }),
        logger,
      )
    })

    // true groups with the number 1; the empty value is YAML null.
    const values = propertyIndex.listPropertyValues({ key: "reviewed" }, logger)
    expect(values).toEqual([
      { value: "1", count: 2 },
      { value: "0", count: 1 },
    ])
  })
})

describe("searchByProperty", () => {
  beforeEach(() => {
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/active.md",
        rawContent: NOTE_WITH_STATUS,
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/done.md",
        rawContent: NOTE_WITH_DIFFERENT_STATUS,
        fileStat: testStat(2000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "notes/plain.md",
        rawContent: NOTE_WITH_NO_CUSTOM_PROPS,
        fileStat: testStat(3000),
      }),
      logger,
    )
  })

  it("finds notes by scalar property value", () => {
    const results = index.searchByProperty({ key: "status", value: "in-progress" }, logger)
    expect(results.map((result) => result.path)).toEqual(["Projects/active.md"])
  })

  it("finds notes by array property value", () => {
    const results = index.searchByProperty({ key: "tags", value: "active" }, logger)
    expect(results.map((result) => result.path)).toEqual(["Projects/active.md"])
  })

  it("returns NoteMetadata with all fields", () => {
    const results = index.searchByProperty({ key: "status", value: "done" }, logger)
    expect(results).toEqual([
      {
        path: "Projects/done.md",
        title: "Done Project",
        tags: ["project", "done"],
        related: [],
        folder: "Projects",
        type: "project",
        created: null,
        modified: isoFromMillis(2000),
        bytes: 100,
        properties: {
          title: "Done Project",
          type: "project",
          tags: ["project", "done"],
          status: "done",
          priority: "low",
        },
        leading_callout: null,
      },
    ])
  })

  it("returns empty for non-matching value", () => {
    const results = index.searchByProperty({ key: "status", value: "archived" }, logger)
    expect(results).toEqual([])
  })

  it("returns empty for non-existent key", () => {
    const results = index.searchByProperty({ key: "nonexistent", value: "any" }, logger)
    expect(results).toEqual([])
  })

  it("respects folder filter", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "Other/also-active.md",
        rawContent: "---\nstatus: in-progress\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    const results = index.searchByProperty(
      { key: "status", value: "in-progress", folder: "Projects" },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["Projects/active.md"])
  })

  it("does not match a sibling folder whose name starts with the folder filter", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "ProjectsOld/old.md",
        rawContent: "---\nstatus: in-progress\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    const results = index.searchByProperty(
      { key: "status", value: "in-progress", folder: "Projects" },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["Projects/active.md"])
  })

  it("ignores ASCII letter case in the folder filter", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "Other/also-active.md",
        rawContent: "---\nstatus: in-progress\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    const results = index.searchByProperty(
      { key: "status", value: "in-progress", folder: "projects" },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["Projects/active.md"])
  })

  it("respects limit", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/another.md",
        rawContent: "---\nstatus: in-progress\n---\nbody\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
    const results = index.searchByProperty(
      { key: "status", value: "in-progress", limit: 1 },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["Projects/another.md"])
  })

  it("finds notes by YAML date property (normalized from Date object)", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "dated.md",
        rawContent: "---\ndue: 2026-05-13\n---\nbody\n",
        fileStat: testStat(5000),
      }),
      logger,
    )
    const results = index.searchByProperty({ key: "due", value: "2026-05-13" }, logger)
    expect(results.map((result) => result.path)).toEqual(["dated.md"])
  })

  it("compares values as text, so '1' matches the number 1, the text '1', and a checked checkbox", () => {
    const propertyIndex = createSearchIndex(":memory:")
    const rankValues = ["1", '"1"', "true", "0", "false", '"2"']
    rankValues.forEach((rankValue, noteNumber) => {
      propertyIndex.upsertNote(
        withBodyTags({
          filePath: `note-${noteNumber}.md`,
          rawContent: `---\nrank: ${rankValue}\n---\nbody\n`,
          fileStat: testStat(1000),
        }),
        logger,
      )
    })

    const results = propertyIndex.searchByProperty({ key: "rank", value: "1" }, logger)
    expect(results.map((result) => result.path)).toEqual(["note-0.md", "note-1.md", "note-2.md"])

    const zeroResults = propertyIndex.searchByProperty({ key: "rank", value: "0" }, logger)
    expect(zeroResults.map((result) => result.path)).toEqual(["note-3.md", "note-4.md"])

    const trueResults = propertyIndex.searchByProperty({ key: "rank", value: "true" }, logger)
    expect(trueResults).toEqual([])
  })
})

// Obsidian accepts any property name, and YAML keeps "a.b" or "k[0]" as
// one flat key. Every property query must match such a key as data, never
// read it as JSON path syntax.
describe("property keys containing JSON path syntax", () => {
  const PATH_SYNTAX_KEYS = [
    { label: "a dotted key", key: "a.b", value: "dotted-value" },
    { label: "a bracketed key", key: "k[0]", value: "bracket-value" },
  ]

  const seedPathSyntaxNotes = (): void => {
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/path-syntax-keys.md",
        rawContent:
          '---\na.b: dotted-value\n"k[0]": bracket-value\nplain: shared\n---\nsearchable body\n',
        fileStat: testStat(1000),
      }),
      logger,
    )
    // Carries both requested values under other keys, so a query that
    // ignores the key would still match it.
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/decoy-other-keys.md",
        rawContent:
          "---\nother: dotted-value\nanother: bracket-value\nplain: shared\n---\nsearchable body\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "notes/decoy-no-keys.md",
        rawContent: "---\nplain: shared\n---\nsearchable body\n",
        fileStat: testStat(3000),
      }),
      logger,
    )
    // Matches the search text but carries none of the filtered keys, so a
    // filter that stops constraining results would let it through.
    index.upsertNote(
      withBodyTags({
        filePath: "notes/decoy-unfiltered.md",
        rawContent: "---\nunrelated: x\n---\nsearchable body\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
  }

  it.each(PATH_SYNTAX_KEYS)("listPropertyKeys samples the values of $label", ({ key, value }) => {
    seedPathSyntaxNotes()
    const keys = index.listPropertyKeys({}, logger)

    expect(keys.find((entry) => entry.key === key)).toEqual({
      key,
      count: 1,
      sample_values: [value],
    })
  })

  it.each(PATH_SYNTAX_KEYS)("listPropertyValues counts the values of $label", ({ key, value }) => {
    seedPathSyntaxNotes()

    expect(index.listPropertyValues({ key }, logger)).toEqual([{ value, count: 1 }])
  })

  it.each(PATH_SYNTAX_KEYS)("searchByProperty matches $label", ({ key, value }) => {
    seedPathSyntaxNotes()
    const results = index.searchByProperty({ key, value }, logger)

    expect(results.map((result) => result.path)).toEqual(["Projects/path-syntax-keys.md"])
  })

  it.each(PATH_SYNTAX_KEYS)(
    "fullTextSearch's properties filter matches $label",
    ({ key, value }) => {
      seedPathSyntaxNotes()
      const results = index.fullTextSearch(
        { query: "searchable", filters: { properties: { [key]: value } } },
        logger,
      )

      expect(results.map((result) => result.path)).toEqual(["Projects/path-syntax-keys.md"])
    },
  )

  it("fullTextSearch's properties filter keeps matching a plain key", () => {
    seedPathSyntaxNotes()
    const results = index.fullTextSearch(
      { query: "searchable", filters: { properties: { plain: "shared" } } },
      logger,
    )

    expect(results.map((result) => result.path).toSorted()).toEqual([
      "Projects/decoy-other-keys.md",
      "Projects/path-syntax-keys.md",
      "notes/decoy-no-keys.md",
    ])
  })

  it("array values under a dotted key are enumerated and matched", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/array-under-dotted-key.md",
        rawContent: "---\nc.d:\n  - one\n  - two\n---\nbody\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/decoy-scalar-dotted-key.md",
        rawContent: "---\nc.d: three\n---\nbody\n",
        fileStat: testStat(2000),
      }),
      logger,
    )

    expect(index.listPropertyValues({ key: "c.d" }, logger)).toEqual([
      { value: "one", count: 1 },
      { value: "three", count: 1 },
      { value: "two", count: 1 },
    ])
    const matches = index.searchByProperty({ key: "c.d", value: "one" }, logger)
    expect(matches.map((result) => result.path)).toEqual(["Projects/array-under-dotted-key.md"])
  })

  it("fullTextSearch's properties filter matches a list property by any element", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/co-authored.md",
        rawContent: "---\nauthors:\n  - Alice\n  - Bob\n---\nsearchable body\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/solo.md",
        rawContent: "---\nauthors:\n  - Carol\n---\nsearchable body\n",
        fileStat: testStat(2000),
      }),
      logger,
    )

    const results = index.fullTextSearch(
      { query: "searchable", filters: { properties: { authors: "Bob" } } },
      logger,
    )

    expect(results.map((result) => result.path)).toEqual(["Projects/co-authored.md"])
  })

  it("fullTextSearch's properties filter compares values by exact type", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/rated.md",
        rawContent: "---\nrating: 4\n---\nsearchable body\n",
        fileStat: testStat(1000),
      }),
      logger,
    )

    const asNumber = index.fullTextSearch(
      { query: "searchable", filters: { properties: { rating: 4 } } },
      logger,
    )
    const asString = index.fullTextSearch(
      { query: "searchable", filters: { properties: { rating: "4" } } },
      logger,
    )

    expect(asNumber.map((result) => result.path)).toEqual(["Projects/rated.md"])
    expect(asString.map((result) => result.path)).toEqual([])
  })

  it("fullTextSearch's properties filter matches a key and text value only in their exact letter case", () => {
    const propertyIndex = createPropertyTestIndex()
    seedPropertyNotes(propertyIndex, [
      { filePath: "exact.md", frontmatter: "status: active" },
      { filePath: "key-case.md", frontmatter: "Status: active" },
      { filePath: "value-case.md", frontmatter: "status: Active" },
    ])

    const results = propertyIndex.fullTextSearch(
      { query: "searchable", filters: { properties: { status: "active" } } },
      logger,
    )

    expect(results.map((result) => result.path)).toEqual(["exact.md"])
  })

  it.each([
    { label: "an object scalar", stored: "{a: 1}", other: "{a: 2}", wanted: '{"a":1}' },
    {
      label: "an object with a large nested number",
      stored: "{v: 1e21}",
      other: "{v: 2e21}",
      wanted: '{"v":1e+21}',
    },
    {
      label: "an object list member with a small nested number",
      stored: "[{v: 1e-7}]",
      other: "[{v: 2e-7}]",
      wanted: '{"v":1e-7}',
    },
    {
      label: "a nested list member with exponent numbers",
      stored: "[[1e21, 1e-7]]",
      other: "[[2e21, 2e-7]]",
      wanted: "[1e+21,1e-7]",
    },
  ])("fullTextSearch matches $label by stored JSON text", ({ stored, other, wanted }) => {
    const propertyIndex = createPropertyTestIndex()
    const propertyNotes = [
      { path: "Projects/matched.md", key: "meta", value: stored, body: "searchable" },
      { path: "Projects/wrong-key.md", key: "other", value: stored, body: "searchable" },
      { path: "Projects/wrong-value.md", key: "meta", value: other, body: "searchable" },
      { path: "Projects/unrelated.md", key: "meta", value: stored, body: "unrelated" },
    ]

    for (const note of propertyNotes) {
      propertyIndex.upsertNote(
        withBodyTags({
          filePath: note.path,
          rawContent: `---\n${note.key}: ${note.value}\n---\n${note.body}\n`,
          fileStat: testStat(1000),
        }),
        logger,
      )
    }

    const results = propertyIndex.fullTextSearch(
      { query: "searchable", filters: { properties: { meta: wanted } } },
      logger,
    )

    expect(results.map((result) => result.path)).toEqual(["Projects/matched.md"])
  })

  it("fullTextSearch's properties filter matches a boolean value", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/published.md",
        rawContent: "---\npublished: true\n---\nsearchable body\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/draft.md",
        rawContent: "---\npublished: false\n---\nsearchable body\n",
        fileStat: testStat(2000),
      }),
      logger,
    )

    const results = index.fullTextSearch(
      { query: "searchable", filters: { properties: { published: true } } },
      logger,
    )

    expect(results.map((result) => result.path)).toEqual(["Projects/published.md"])
  })

  it.each([
    { label: "positive", source: "1000000000000000128", differentNumber: "1000000000000000256" },
    { label: "negative", source: "-1000000000000000128", differentNumber: "-1000000000000000256" },
  ])(
    "fullTextSearch matches $label scalar and list numbers at stored JavaScript precision",
    ({ source, differentNumber }) => {
      const propertyIndex = createPropertyTestIndex()
      seedPropertyNotes(propertyIndex, [
        { filePath: "list.md", frontmatter: `rank: [${source}, ${source}]` },
        { filePath: "scalar.md", frontmatter: `rank: ${source}` },
        { filePath: "text.md", frontmatter: `rank: ${JSON.stringify(String(Number(source)))}` },
        { filePath: "different.md", frontmatter: `rank: ${differentNumber}` },
        { filePath: "wrong-key.md", frontmatter: `other: ${source}` },
      ])

      const results = propertyIndex.fullTextSearch(
        { query: "searchable", filters: { properties: { rank: Number(source) } } },
        logger,
      )

      expect(results.map((result) => result.path).toSorted()).toEqual(["list.md", "scalar.md"])
    },
  )
})

describe("displayed property value grouping", () => {
  it("combines scalar and repeated list members across numeric, text, and checkbox values", () => {
    const propertyIndex = createPropertyTestIndex()
    seedPropertyNotes(propertyIndex, [
      { filePath: "scalar.md", frontmatter: "rank: 4" },
      {
        filePath: "list.md",
        frontmatter: 'rank: [4, "4", 4.0, true, 1, "1", false, 0, "0", null, "", "4.0"]',
      },
      { filePath: "null.md", frontmatter: "rank: null" },
    ])

    expect(propertyIndex.listPropertyValues({ key: "rank" }, logger)).toEqual([
      { value: "4", count: 4 },
      { value: "0", count: 3 },
      { value: "1", count: 3 },
      { value: "", count: 1 },
      { value: "4.0", count: 1 },
    ])
    expect(propertyIndex.listPropertyKeys({}, logger)).toEqual([
      { key: "rank", count: 3, sample_values: ["4", "0", "1"] },
    ])
  })

  it("combines objects and nested arrays with their identical JSON text without deeper expansion", () => {
    const propertyIndex = createPropertyTestIndex()
    seedPropertyNotes(propertyIndex, [
      { filePath: "object.md", frontmatter: "rank: {a: 1}" },
      { filePath: "object-text.md", frontmatter: `rank: '{"a":1}'` },
      { filePath: "nested.md", frontmatter: `rank: [[2, 3], '[2,3]', null, ""]` },
    ])

    expect(propertyIndex.listPropertyValues({ key: "rank" }, logger)).toEqual([
      { value: "[2,3]", count: 2 },
      { value: '{"a":1}', count: 2 },
      { value: "", count: 1 },
    ])
  })

  it("combines occurrences before the value limit and scopes both counting queries by folder and key", () => {
    const propertyIndex = createPropertyTestIndex()
    seedPropertyNotes(propertyIndex, [
      { filePath: "Projects/numbers.md", frontmatter: "rank: [1, 1, 1]" },
      { filePath: "Projects/text.md", frontmatter: 'rank: ["1", "1", "1"]' },
      { filePath: "Projects/decoy.md", frontmatter: "rank: [2, 2, 2, 2]" },
      { filePath: "Projects/other-key.md", frontmatter: "other: [2, 2, 2, 2, 2, 2, 2]" },
      { filePath: "Other/outside.md", frontmatter: "rank: [2, 2, 2, 2, 2, 2, 2]" },
      { filePath: "ProjectsOld/sibling.md", frontmatter: "rank: [2, 2, 2, 2, 2, 2, 2]" },
    ])

    expect(
      propertyIndex.listPropertyValues({ key: "rank", folder: "projects", limit: 1 }, logger),
    ).toEqual([{ value: "1", count: 6 }])
    expect(propertyIndex.listPropertyKeys({ folder: "projects" }, logger)).toEqual([
      { key: "rank", count: 3, sample_values: ["1", "2"] },
      { key: "other", count: 1, sample_values: ["2"] },
    ])
  })

  it("fills top-three sample slots with distinct combined values before dropping lower-ranked decoys", () => {
    const propertyIndex = createPropertyTestIndex()
    seedPropertyNotes(propertyIndex, [
      { filePath: "numbers.md", frontmatter: "rank: [1, 1, 1]" },
      { filePath: "text.md", frontmatter: 'rank: ["1", "1", "1"]' },
      { filePath: "second.md", frontmatter: "rank: [2, 2, 2, 2]" },
      { filePath: "third.md", frontmatter: "rank: [3, 3]" },
      { filePath: "fourth.md", frontmatter: "rank: 4" },
    ])

    expect(propertyIndex.listPropertyKeys({}, logger)).toEqual([
      { key: "rank", count: 5, sample_values: ["1", "2", "3"] },
    ])
  })

  it("orders equal-count displayed strings by UTF-8 bytes rather than numeric or UTF-16 order", () => {
    const propertyIndex = createPropertyTestIndex()
    seedPropertyNotes(propertyIndex, [
      { filePath: "values.md", frontmatter: 'rank: [2, 10, "😀", "\uE000"]' },
    ])

    expect(propertyIndex.listPropertyValues({ key: "rank" }, logger)).toEqual([
      { value: "10", count: 1 },
      { value: "2", count: 1 },
      { value: "\uE000", count: 1 },
      { value: "😀", count: 1 },
    ])
    expect(propertyIndex.listPropertyKeys({}, logger)).toEqual([
      { key: "rank", count: 1, sample_values: ["10", "2", "\uE000"] },
    ])
  })

  it.each([
    { label: "a precise decimal", source: "43.65322512345678", displayed: "43.65322512345678" },
    { label: "a small exponent", source: "0.0000001", displayed: "1e-7" },
    { label: "a large exponent", source: "1e21", displayed: "1e+21" },
    {
      label: "a rounded large integer",
      source: "12345678901234567890",
      displayed: "12345678901234567000",
    },
  ])(
    "preserves the displayed number for $label and combines its scalar, list, and text occurrences",
    ({ source, displayed }) => {
      const propertyIndex = createPropertyTestIndex()
      seedPropertyNotes(propertyIndex, [
        { filePath: "scalar.md", frontmatter: `rank: ${source}` },
        { filePath: "list.md", frontmatter: `rank: [${source}]` },
        { filePath: "text.md", frontmatter: `rank: ${JSON.stringify(displayed)}` },
      ])

      expect(propertyIndex.listPropertyValues({ key: "rank" }, logger)).toEqual([
        { value: displayed, count: 3 },
      ])
      expect(propertyIndex.listPropertyKeys({}, logger)).toEqual([
        { key: "rank", count: 3, sample_values: [displayed] },
      ])
    },
  )
})

describe("numeric property search", () => {
  it.each([
    {
      label: "a precise decimal",
      source: "43.65322512345678",
      displayed: "43.65322512345678",
      exponent: "4.365322512345678e1",
    },
    { label: "a small exponent", source: "0.0000001", displayed: "1e-7", exponent: "1e-7" },
    { label: "a large exponent", source: "1e21", displayed: "1e+21", exponent: "1e21" },
    {
      label: "a rounded large integer",
      source: "12345678901234567890",
      displayed: "12345678901234567000",
      exponent: "1.2345678901234567e19",
    },
    {
      label: "a positive int64 binary64 mismatch",
      source: "1000000000000000128",
      displayed: "1000000000000000100",
      exponent: "1.000000000000000128e18",
    },
    {
      label: "a negative int64 binary64 mismatch",
      source: "-1000000000000000128",
      displayed: "-1000000000000000100",
      exponent: "-1.000000000000000128e18",
    },
  ])(
    "finds scalar and list numbers from source, listed, and exponent forms for $label",
    ({ source, displayed, exponent }) => {
      const propertyIndex = createPropertyTestIndex()
      const queryValues = [...new Set([source, displayed, exponent])]
      seedPropertyNotes(propertyIndex, [
        { filePath: "Projects/scalar.md", frontmatter: `rank: ${source}` },
        { filePath: "Projects/list.md", frontmatter: `rank: [${source}, ${source}]` },
        { filePath: "Projects/wrong-key.md", frontmatter: `other: ${source}` },
        { filePath: "ProjectsOld/sibling.md", frontmatter: `rank: ${source}` },
        { filePath: "Other/outside.md", frontmatter: `rank: ${source}` },
        ...queryValues.map((queryValue, queryNumber) => ({
          filePath: `Projects/text-${queryNumber}.md`,
          frontmatter: `rank: ${JSON.stringify(queryValue)}`,
        })),
      ])

      queryValues.forEach((queryValue, queryNumber) => {
        const results = propertyIndex.searchByProperty(
          { key: "rank", value: queryValue, folder: "projects" },
          logger,
        )
        expect(results.map((result) => result.path)).toEqual([
          "Projects/list.md",
          "Projects/scalar.md",
          `Projects/text-${queryNumber}.md`,
        ])
      })
    },
  )

  it.each([
    {
      label: "the exact integer below 2^53",
      source: "9007199254740991",
      alias: "9.007199254740991e15",
      differentNumber: "9007199254740992",
    },
    {
      label: "a rounded positive alias at 2^53",
      source: "9007199254740992",
      alias: "9007199254740993",
      differentNumber: "9007199254740994",
    },
    {
      label: "a rounded negative alias at 2^53",
      source: "-9007199254740992",
      alias: "-9007199254740993",
      differentNumber: "-9007199254740994",
    },
    { label: "underflow to zero", source: "0", alias: "1e-999", differentNumber: "1" },
  ])(
    "matches the stored JavaScript number for $label while keeping exact text and checkboxes distinct",
    ({ source, alias, differentNumber }) => {
      const propertyIndex = createPropertyTestIndex()
      seedPropertyNotes(propertyIndex, [
        { filePath: "a-source.md", frontmatter: `rank: ${source}` },
        { filePath: "b-alias.md", frontmatter: `rank: ${alias}` },
        { filePath: "c-list.md", frontmatter: `rank: [${source}, ${alias}]` },
        { filePath: "d-source-text.md", frontmatter: `rank: ${JSON.stringify(source)}` },
        { filePath: "e-alias-text.md", frontmatter: `rank: ${JSON.stringify(alias)}` },
        { filePath: "f-checkbox.md", frontmatter: "rank: false" },
        { filePath: "g-different-number.md", frontmatter: `rank: ${differentNumber}` },
      ])

      const results = propertyIndex.searchByProperty({ key: "rank", value: alias }, logger)
      expect(results.map((result) => result.path)).toEqual([
        "a-source.md",
        "b-alias.md",
        "c-list.md",
        "e-alias-text.md",
      ])

      const sourceResults = propertyIndex.searchByProperty({ key: "rank", value: source }, logger)
      const exactSourcePaths = ["a-source.md", "b-alias.md", "c-list.md", "d-source-text.md"]
      const sourcePaths = source === "0" ? [...exactSourcePaths, "f-checkbox.md"] : exactSourcePaths
      expect(sourceResults.map((result) => result.path)).toEqual(sourcePaths)
    },
  )

  it.each([
    { label: "canonical digits", queryValue: "4", numberValue: "4" },
    { label: "leading-zero decimal", queryValue: "04", numberValue: "4" },
    { label: "explicit positive sign", queryValue: "+4", numberValue: "4" },
    { label: "decimal fraction", queryValue: "4.0", numberValue: "4" },
    { label: "leading decimal point", queryValue: ".5", numberValue: "0.5" },
    { label: "signed leading decimal point", queryValue: "-.5", numberValue: "-0.5" },
    { label: "trailing decimal point", queryValue: "4.", numberValue: "4" },
    { label: "decimal exponent", queryValue: "4e0", numberValue: "4" },
    { label: "signed uppercase exponent", queryValue: "4E+0", numberValue: "4" },
    { label: "hexadecimal", queryValue: "0x10", numberValue: "16" },
    { label: "octal", queryValue: "0o10", numberValue: "8" },
    { label: "a checkbox-like numeric spelling", queryValue: "1.0", numberValue: "1" },
  ])(
    "accepts $label for stored numbers without normalizing literal text or checkboxes",
    ({ queryValue, numberValue }) => {
      const propertyIndex = createPropertyTestIndex()
      seedPropertyNotes(propertyIndex, [
        { filePath: "a-number.md", frontmatter: `rank: ${numberValue}` },
        { filePath: "b-list.md", frontmatter: `rank: [${numberValue}]` },
        { filePath: "c-exact-text.md", frontmatter: `rank: ${JSON.stringify(queryValue)}` },
        { filePath: "d-list-text.md", frontmatter: `rank: [${JSON.stringify(queryValue)}]` },
        { filePath: "e-decoy-text.md", frontmatter: 'rank: "4.00"' },
        { filePath: "f-checkbox.md", frontmatter: "rank: true" },
        { filePath: "g-list-checkbox.md", frontmatter: "rank: [true]" },
        ...(queryValue === numberValue
          ? []
          : [
              {
                filePath: "h-canonical-text.md",
                frontmatter: `rank: ${JSON.stringify(numberValue)}`,
              },
            ]),
      ])

      const results = propertyIndex.searchByProperty({ key: "rank", value: queryValue }, logger)
      expect(results.map((result) => result.path)).toEqual([
        "a-number.md",
        "b-list.md",
        "c-exact-text.md",
        "d-list-text.md",
      ])
    },
  )

  it.each([
    { label: "empty text", queryValue: "" },
    { label: "whitespace", queryValue: " " },
    { label: "leading whitespace", queryValue: " 4" },
    { label: "trailing whitespace", queryValue: "4 " },
    { label: "a final newline", queryValue: "4\n" },
    { label: "a final CRLF", queryValue: "4\r\n" },
    { label: "a numeric prefix", queryValue: "4cats" },
    { label: "a comment", queryValue: "4 # comment" },
    { label: "an expression", queryValue: "2+2" },
    { label: "binary notation", queryValue: "0b100" },
    { label: "a separator", queryValue: "1_000" },
    { label: "an uppercase hexadecimal prefix", queryValue: "0X10" },
    { label: "an uppercase octal prefix", queryValue: "0O10" },
    { label: "signed hexadecimal", queryValue: "+0x10" },
    { label: "Infinity", queryValue: "Infinity" },
    { label: "YAML infinity", queryValue: ".inf" },
    { label: "NaN", queryValue: "NaN" },
    { label: "YAML NaN", queryValue: ".nan" },
    { label: "overflow", queryValue: "1e999" },
  ])("keeps $label as an exact text query without a numeric match", ({ queryValue }) => {
    const propertyIndex = createPropertyTestIndex()
    seedPropertyNotes(propertyIndex, [
      { filePath: "a-text.md", frontmatter: `rank: ${JSON.stringify(queryValue)}` },
      { filePath: "b-list-text.md", frontmatter: `rank: [${JSON.stringify(queryValue)}]` },
      { filePath: "c-numbers.md", frontmatter: "rank: [0, 1, 4, 8, 16, 1000]" },
      { filePath: "d-checkbox.md", frontmatter: "rank: false" },
      { filePath: "e-other-text.md", frontmatter: 'rank: "4"' },
    ])

    const results = propertyIndex.searchByProperty({ key: "rank", value: queryValue }, logger)
    expect(results.map((result) => result.path)).toEqual(["a-text.md", "b-list-text.md"])
  })

  it.each([
    { label: "object JSON", structuredValue: "{a: 1}", queryValue: '{"a":1}' },
    { label: "nested-list JSON", structuredValue: "[[2, 3]]", queryValue: "[2,3]" },
  ])("preserves exact matching for $label", ({ structuredValue, queryValue }) => {
    const propertyIndex = createPropertyTestIndex()
    seedPropertyNotes(propertyIndex, [
      { filePath: "a-structured.md", frontmatter: `rank: ${structuredValue}` },
      { filePath: "b-text.md", frontmatter: `rank: ${JSON.stringify(queryValue)}` },
      { filePath: "c-number.md", frontmatter: "rank: 1" },
    ])

    const results = propertyIndex.searchByProperty({ key: "rank", value: queryValue }, logger)
    expect(results.map((result) => result.path)).toEqual(["a-structured.md", "b-text.md"])
  })

  it("preserves checkbox digit matching in scalar and list properties", () => {
    const propertyIndex = createPropertyTestIndex()
    seedPropertyNotes(propertyIndex, [
      { filePath: "a-checkbox-list.md", frontmatter: "rank: [true, false]" },
      { filePath: "b-number-list.md", frontmatter: "rank: [1, 0]" },
      { filePath: "c-text-list.md", frontmatter: 'rank: ["1", "0"]' },
      { filePath: "d-checked.md", frontmatter: "rank: true" },
      { filePath: "e-unchecked.md", frontmatter: "rank: false" },
    ])

    const checkedResults = propertyIndex.searchByProperty({ key: "rank", value: "1" }, logger)
    const uncheckedResults = propertyIndex.searchByProperty({ key: "rank", value: "0" }, logger)

    expect(checkedResults.map((result) => result.path)).toEqual([
      "a-checkbox-list.md",
      "b-number-list.md",
      "c-text-list.md",
      "d-checked.md",
    ])
    expect(uncheckedResults.map((result) => result.path)).toEqual([
      "a-checkbox-list.md",
      "b-number-list.md",
      "c-text-list.md",
      "e-unchecked.md",
    ])
  })

  it("preserves mtime/path ordering and applies the limit after numeric matching", () => {
    const propertyIndex = createPropertyTestIndex()
    seedPropertyNotes(propertyIndex, [
      { filePath: "z-list.md", frontmatter: "rank: [4]" },
      { filePath: "a-number.md", frontmatter: "rank: 4" },
      { filePath: "b-text.md", frontmatter: 'rank: "4.0"' },
    ])
    propertyIndex.upsertNote(
      withBodyTags({
        filePath: "newest.md",
        rawContent: "---\nrank: 4\n---\nbody\n",
        fileStat: testStat(2000),
      }),
      logger,
    )

    const results = propertyIndex.searchByProperty({ key: "rank", value: "4.0", limit: 2 }, logger)
    expect(results.map((result) => result.path)).toEqual(["newest.md", "a-number.md"])
  })

  it("leaves full-text property number/string distinction and boolean-to-number normalization unchanged", () => {
    const propertyIndex = createPropertyTestIndex()
    seedPropertyNotes(propertyIndex, [
      { filePath: "number.md", frontmatter: "rank: 4\nreviewed: 1" },
      { filePath: "text.md", frontmatter: 'rank: "4"\nreviewed: "1"' },
      { filePath: "checkbox.md", frontmatter: "rank: 5\nreviewed: true" },
      { filePath: "false.md", frontmatter: "rank: 5\nreviewed: false" },
      { filePath: "other-key.md", frontmatter: "other: 4" },
    ])

    const numberResults = propertyIndex.fullTextSearch(
      { query: "searchable", filters: { properties: { rank: 4 } } },
      logger,
    )
    const textResults = propertyIndex.fullTextSearch(
      { query: "searchable", filters: { properties: { rank: "4" } } },
      logger,
    )
    const checkboxResults = propertyIndex.fullTextSearch(
      { query: "searchable", filters: { properties: { reviewed: true } } },
      logger,
    )

    expect(numberResults.map((result) => result.path)).toEqual(["number.md"])
    expect(textResults.map((result) => result.path)).toEqual(["text.md"])
    expect(checkboxResults.map((result) => result.path).toSorted()).toEqual([
      "checkbox.md",
      "number.md",
    ])
  })
})

describe("updateFromVault deferred PDF content", () => {
  const createPdfUpdateFixture = async () => {
    const directory = await mkdtemp(join(tmpdir(), "pdf-update-state-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const vaultPath = join(directory, "vault")
    await mkdir(vaultPath)
    const path = "Report.PDF"
    await writeFile(join(vaultPath, path), "old disk bytes")
    await writeFile(join(vaultPath, "decoy.txt"), "Decoy controlsun")
    const vectorFor = (text: string): Float32Array => {
      const vector = new Float32Array(384)

      if (text.includes("newcobalt") || text === "futuremeaning") {
        vector[1] = 1
        return vector
      }
      if (text.includes("oldquartz")) {
        vector[0] = 1
        return vector
      }
      // The decoy is a little closer to either query than the report's other text is, so the
      // report ranks first only with the vector of the text the query is about.
      vector[0] = 0.1
      vector[1] = 0.1
      vector[2] = 1
      return vector
    }
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedQuery: async (query: string) => vectorFor(query),
      embedPassage: vi.fn(async (text: string) => vectorFor(text)),
      embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(vectorFor)),
    }
    const databasePath = join(directory, "index.db")
    const firstIndex = createSearchIndex(databasePath, embedder, undefined, {
      fileToolsEnabled: true,
    })
    for (const file of [
      { path, content: "Old oldquartz" },
      { path: "decoy.txt", content: "Decoy controlsun" },
    ]) {
      const sourceVersion = firstIndex.upsertFileContent(
        {
          filePath: file.path,
          rawContent: file.content,
          fileStat: testStat(1000, 14),
        },
        logger,
      )
      await firstIndex.embedFileContent({ filePath: file.path, sourceVersion }, logger)
    }
    const database = new Database(databasePath)
    sqliteVec.load(database)
    onTestFinished(() => {
      database.close()
    })
    expect(
      database
        .prepare("SELECT file_path, chunk_text FROM file_content_chunks ORDER BY file_path")
        .all(),
    ).toEqual([
      { file_path: path, chunk_text: "Report\n\nOld oldquartz" },
      { file_path: "decoy.txt", chunk_text: "decoy\n\nDecoy controlsun" },
    ])
    expect(database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()).toEqual({
      count: 2,
    })
    await writeFile(join(vaultPath, path), "changed disk bytes")
    const search = createSearchIndex(databasePath, embedder, undefined, { fileToolsEnabled: true })
    const extractForIndex = vi.fn<PdfExtractor["extractForIndex"]>()
    // Index requests wait for startIndexing, as they do in the real extractor.
    const indexingStarted = Promise.withResolvers<undefined>()
    const startIndexing = (): void => indexingStarted.resolve(undefined)
    const pdfExtractor: PdfExtractor = {
      extractForIndex: async (params, requestLogger) => {
        await indexingStarted.promise
        return extractForIndex(params, requestLogger)
      },
      readText: async () => {
        throw new Error("index test must not read a PDF asset")
      },
      renderPages: async () => {
        throw new Error("index test must not render a PDF asset")
      },
      fitImage: async () => {
        throw new Error("index test must not read an image asset")
      },
      close: async () => {},
      startIndexing,
    }
    const runUpdate = (maxFileBytes = 1000) => {
      return search.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor,
          maxFileBytes,
        },
        logger,
      )
    }
    const fileRows = () => {
      return database.prepare("SELECT path, content, bytes FROM file_content ORDER BY path").all()
    }
    const targetChunks = () => {
      return database
        .prepare("SELECT chunk_text FROM file_content_chunks WHERE file_path = ?")
        .all(path)
    }
    const keywordPaths = (query: string) => {
      return database
        .prepare("SELECT path FROM file_content_fts WHERE file_content_fts MATCH ? ORDER BY path")
        .all(query)
    }
    return {
      vaultPath,
      path,
      search,
      database,
      embedder,
      extractForIndex,
      startIndexing,
      runUpdate,
      fileRows,
      targetChunks,
      keywordPaths,
      vectorFor,
    }
  }

  it("publishes every PDF's text before embedding any of them", async () => {
    const fixture = await createPdfUpdateFixture()
    await writeFile(join(fixture.vaultPath, "Healthy.PDF"), "healthy disk bytes")
    fixture.extractForIndex.mockImplementation(async ({ path }) => ({
      status: "extracted",
      result: {
        text: path === fixture.path ? "New newcobalt" : "Second healthyamber",
        totalPages: 1,
      },
    }))
    const update = await fixture.runUpdate()
    await update.embedding
    fixture.embedder.embedPassage.mockClear()
    const heldEmbedding = Promise.withResolvers<Float32Array>()
    fixture.embedder.embedPassage.mockImplementationOnce(() => heldEmbedding.promise)
    fixture.startIndexing()
    const pass = update.pdfPass
    onTestFinished(async () => {
      heldEmbedding.resolve(fixture.vectorFor("healthyamber"))
      await Promise.allSettled([pass])
    })

    await vi.waitFor(() => {
      expect(fixture.keywordPaths("newcobalt OR healthyamber")).toEqual([
        { path: "Healthy.PDF" },
        { path: "Report.PDF" },
      ])
    })
    expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(1)

    heldEmbedding.resolve(fixture.vectorFor("healthyamber"))
    await pass
    expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(2)
  })

  it("embeds nothing for a startup PDF whose extracted text is unchanged", async () => {
    const fixture = await createPdfUpdateFixture()
    const targetChunkIds = () => {
      return fixture.database
        .prepare("SELECT id FROM file_content_chunks WHERE file_path = ?")
        .all(fixture.path)
    }
    const chunkIdsBeforeUpdate = targetChunkIds()
    fixture.extractForIndex.mockResolvedValue({
      status: "extracted",
      result: { text: "Old oldquartz", totalPages: 1 },
    })
    const update = await fixture.runUpdate()
    await update.embedding
    fixture.embedder.embedPassage.mockClear()
    fixture.embedder.embedPassages.mockClear()
    fixture.startIndexing()
    await update.pdfPass

    expect(fixture.extractForIndex).toHaveBeenCalledExactlyOnceWith(
      { path: fixture.path, firstPage: 1 },
      logger,
    )
    expect(fixture.fileRows()).toEqual([
      { path: fixture.path, content: "Old oldquartz", bytes: 18 },
      { path: "decoy.txt", content: "Decoy controlsun", bytes: 16 },
    ])
    expect(fixture.embedder.embedPassage).not.toHaveBeenCalled()
    expect(fixture.embedder.embedPassages).not.toHaveBeenCalled()
    expect(targetChunkIds()).toEqual(chunkIdsBeforeUpdate)
    expect(fixture.targetChunks()).toEqual([{ chunk_text: "Report\n\nOld oldquartz" }])
    expect(
      fixture.database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get(),
    ).toEqual({ count: 2 })
  })

  it("skips deferred extraction after a failed PDF placeholder write and continues other PDFs", async () => {
    const fixture = await createPdfUpdateFixture()
    await writeFile(join(fixture.vaultPath, "Healthy.PDF"), "healthy disk bytes")
    fixture.database.exec(`
      CREATE TRIGGER reject_pdf_placeholder BEFORE INSERT ON file_content
      WHEN NEW.path = 'Report.PDF' AND NEW.content = ''
      BEGIN
        SELECT RAISE(ABORT, 'controlled PDF placeholder failure');
      END;
    `)
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    fixture.extractForIndex.mockResolvedValue({
      status: "extracted",
      result: { text: "New newcobalt", totalPages: 1 },
    })

    const update = await fixture.runUpdate()
    await update.embedding
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      "skipped file that failed to index during startup indexing",
      {
        path: fixture.path,
        error: "[SqliteError]: controlled PDF placeholder failure",
      },
    )
    fixture.startIndexing()
    await update.pdfPass

    expect(fixture.extractForIndex).toHaveBeenCalledExactlyOnceWith(
      { path: "Healthy.PDF", firstPage: 1 },
      logger,
    )
    expect(fixture.fileRows()).toEqual([
      { path: "Healthy.PDF", content: "New newcobalt", bytes: 18 },
      { path: "decoy.txt", content: "Decoy controlsun", bytes: 16 },
    ])
    expect(fixture.keywordPaths("oldquartz")).toEqual([])
    expect(fixture.keywordPaths("newcobalt")).toEqual([{ path: "Healthy.PDF" }])
    expect(fixture.targetChunks()).toEqual([])
  })

  it("keeps a failed PDF publication filename-only without its vectors and indexes the remaining PDFs", async () => {
    const fixture = await createPdfUpdateFixture()
    await writeFile(join(fixture.vaultPath, "Survivor.PDF"), "healthy disk bytes")
    fixture.database.exec(`
      CREATE TRIGGER reject_pdf_publication BEFORE INSERT ON file_content
      WHEN NEW.path = 'Report.PDF' AND NEW.content != ''
      BEGIN
        SELECT RAISE(ABORT, 'controlled PDF publication failure');
      END;
    `)
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    fixture.extractForIndex.mockResolvedValue({
      status: "extracted",
      result: { text: "New newcobalt", totalPages: 1 },
    })
    const update = await fixture.runUpdate()
    await update.embedding
    expect(fixture.targetChunks()).toEqual([{ chunk_text: "Report\n\nOld oldquartz" }])

    fixture.startIndexing()
    await update.pdfPass

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("PDF content pass could not publish file", {
      path: fixture.path,
      error: "[SqliteError]: controlled PDF publication failure",
    })
    expect(fixture.extractForIndex).toHaveBeenCalledTimes(2)
    expect(fixture.extractForIndex).toHaveBeenNthCalledWith(
      1,
      { path: fixture.path, firstPage: 1 },
      logger,
    )
    expect(fixture.extractForIndex).toHaveBeenNthCalledWith(
      2,
      { path: "Survivor.PDF", firstPage: 1 },
      logger,
    )
    expect(fixture.fileRows()).toEqual([
      { path: fixture.path, content: "", bytes: 18 },
      { path: "Survivor.PDF", content: "New newcobalt", bytes: 18 },
      { path: "decoy.txt", content: "Decoy controlsun", bytes: 16 },
    ])
    expect(fixture.keywordPaths("Report")).toEqual([{ path: fixture.path }])
    expect(fixture.keywordPaths("oldquartz")).toEqual([])
    expect(fixture.keywordPaths("newcobalt")).toEqual([{ path: "Survivor.PDF" }])
    expect(fixture.targetChunks()).toEqual([])
    expect(
      fixture.database
        .prepare("SELECT file_path, chunk_text FROM file_content_chunks ORDER BY file_path")
        .all(),
    ).toEqual([
      { file_path: "Survivor.PDF", chunk_text: "Survivor\n\nNew newcobalt" },
      { file_path: "decoy.txt", chunk_text: "decoy\n\nDecoy controlsun" },
    ])
    expect(
      fixture.database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get(),
    ).toEqual({ count: 2 })
  })

  it("answers from a PDF's kept vectors while its text is pending, then re-embeds its changed chunk", async () => {
    const fixture = await createPdfUpdateFixture()
    const extraction = Promise.withResolvers<PdfTextResult>()
    const extractionStarted = Promise.withResolvers<undefined>()
    const embedding = Promise.withResolvers<Float32Array>()
    const embeddingStarted = Promise.withResolvers<undefined>()
    const pendingPasses: Promise<unknown>[] = []
    onTestFinished(async () => {
      extraction.resolve({ text: "New newcobalt", totalPages: 1 })
      embedding.resolve(fixture.vectorFor("newcobalt"))
      await Promise.allSettled(pendingPasses)
    })
    fixture.extractForIndex.mockImplementation(async () => {
      extractionStarted.resolve(undefined)
      return { status: "extracted", result: await extraction.promise }
    })
    const update = await fixture.runUpdate()
    await update.embedding
    expect(fixture.extractForIndex).not.toHaveBeenCalled()
    expect(fixture.fileRows()).toEqual([
      { path: "Report.PDF", content: "", bytes: 18 },
      { path: "decoy.txt", content: "Decoy controlsun", bytes: 16 },
    ])
    expect(fixture.keywordPaths("Report")).toEqual([{ path: "Report.PDF" }])
    expect(fixture.keywordPaths("oldquartz")).toEqual([])
    expect(fixture.targetChunks()).toEqual([{ chunk_text: "Report\n\nOld oldquartz" }])
    expect(
      fixture.database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get(),
    ).toEqual({ count: 2 })
    // Keyword search has no PDF text yet, so this hit comes from the kept vector alone.
    const pendingResult = await fixture.search.hybridSearch(
      { query: "oldquartz", limit: 1 },
      logger,
    )
    expect(pendingResult.results.map(({ path, snippet }) => ({ path, snippet }))).toEqual([
      { path: fixture.path, snippet: "Report Old oldquartz" },
    ])
    fixture.embedder.embedPassage.mockClear()
    const completed = vi.fn()
    fixture.startIndexing()
    const pass = update.pdfPass
    pendingPasses.push(pass)
    const observeCompletion = async (): Promise<void> => {
      await pass
      completed()
    }
    void observeCompletion()
    await extractionStarted.promise
    expect(fixture.extractForIndex).toHaveBeenCalledExactlyOnceWith(
      { path: fixture.path, firstPage: 1 },
      logger,
    )
    expect(fixture.keywordPaths("oldquartz")).toEqual([])
    fixture.embedder.embedPassage.mockImplementationOnce(async () => {
      embeddingStarted.resolve(undefined)
      return embedding.promise
    })
    extraction.resolve({ text: "New newcobalt", totalPages: 1 })
    await embeddingStarted.promise
    expect(completed).not.toHaveBeenCalled()
    expect(fixture.keywordPaths("newcobalt")).toEqual([{ path: fixture.path }])
    expect(fixture.targetChunks()).toEqual([{ chunk_text: "Report\n\nOld oldquartz" }])
    embedding.resolve(fixture.vectorFor("newcobalt"))
    await pass
    expect(fixture.embedder.embedPassage).toHaveBeenCalledExactlyOnceWith("Report\n\nNew newcobalt")
    expect(fixture.fileRows()).toEqual([
      { path: "Report.PDF", content: "New newcobalt", bytes: 18 },
      { path: "decoy.txt", content: "Decoy controlsun", bytes: 16 },
    ])
    expect(fixture.targetChunks()).toEqual([{ chunk_text: "Report\n\nNew newcobalt" }])
    expect(
      fixture.database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get(),
    ).toEqual({ count: 2 })
    const freshResult = await fixture.search.hybridSearch(
      { query: "futuremeaning", limit: 1 },
      logger,
    )
    expect(freshResult.results.map(({ path, snippet }) => ({ path, snippet }))).toEqual([
      { path: fixture.path, snippet: "Report New newcobalt" },
    ])
  })

  it.each([
    { label: "at", maxFileBytes: 18, extracted: true },
    { label: "above", maxFileBytes: 17, extracted: false },
  ])(
    "keeps current filename metadata for a PDF $label the input byte limit, with vectors only when extracted",
    async ({ maxFileBytes, extracted }) => {
      const fixture = await createPdfUpdateFixture()
      fixture.extractForIndex.mockResolvedValue({
        status: "extracted",
        result: { text: "New newcobalt", totalPages: 1 },
      })
      const update = await fixture.runUpdate(maxFileBytes)
      await update.embedding
      expect(fixture.extractForIndex).not.toHaveBeenCalled()
      // Over the cap, the PDF will never get text, so the start drops its vectors at once
      expect(fixture.targetChunks()).toEqual(
        extracted ? [{ chunk_text: "Report\n\nOld oldquartz" }] : [],
      )
      expect(fixture.keywordPaths("oldquartz")).toEqual([])
      fixture.startIndexing()
      await update.pdfPass
      expect(fixture.extractForIndex).toHaveBeenCalledTimes(extracted ? 1 : 0)
      expect(fixture.fileRows()).toEqual([
        { path: fixture.path, content: extracted ? "New newcobalt" : "", bytes: 18 },
        { path: "decoy.txt", content: "Decoy controlsun", bytes: 16 },
      ])
      expect(fixture.keywordPaths("Report")).toEqual([{ path: fixture.path }])
      expect(fixture.targetChunks()).toEqual(
        extracted ? [{ chunk_text: "Report\n\nNew newcobalt" }] : [],
      )
      expect(
        fixture.database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get(),
      ).toEqual({ count: extracted ? 2 : 1 })
    },
  )

  it("keeps a startup PDF whose extraction was cancelled filename-only with its vectors, without warning", async () => {
    const fixture = await createPdfUpdateFixture()
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    fixture.extractForIndex.mockResolvedValue({ status: "cancelled" })
    const update = await fixture.runUpdate()
    await update.embedding
    fixture.startIndexing()
    await update.pdfPass

    expect(fixture.extractForIndex).toHaveBeenCalledExactlyOnceWith(
      { path: fixture.path, firstPage: 1 },
      logger,
    )
    expect(warnSpy).not.toHaveBeenCalled()
    expect(fixture.fileRows()).toEqual([
      { path: fixture.path, content: "", bytes: 18 },
      { path: "decoy.txt", content: "Decoy controlsun", bytes: 16 },
    ])
    expect(fixture.targetChunks()).toEqual([{ chunk_text: "Report\n\nOld oldquartz" }])
    expect(
      fixture.database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get(),
    ).toEqual({ count: 2 })
  })

  it("keeps a PDF's vectors while extraction is pending and removes them when it fails its resource budget", async () => {
    const fixture = await createPdfUpdateFixture()
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    const failure = Object.assign(new Error("controlled extraction budget"), {
      pdfFailure: "pdf-resource",
    })
    const extraction = Promise.withResolvers<PdfTextResult>()
    const started = Promise.withResolvers<undefined>()
    const pendingPasses: Promise<unknown>[] = []
    onTestFinished(async () => {
      extraction.resolve({ text: "", totalPages: 1 })
      await Promise.allSettled(pendingPasses)
    })
    fixture.extractForIndex.mockImplementation(async () => {
      started.resolve(undefined)
      return { status: "extracted", result: await extraction.promise }
    })
    const update = await fixture.runUpdate()
    await update.embedding
    expect(fixture.keywordPaths("oldquartz")).toEqual([])
    expect(fixture.targetChunks()).toEqual([{ chunk_text: "Report\n\nOld oldquartz" }])
    fixture.startIndexing()
    const pass = update.pdfPass
    pendingPasses.push(pass)
    await started.promise
    expect(fixture.keywordPaths("Report")).toEqual([{ path: fixture.path }])
    expect(fixture.keywordPaths("oldquartz")).toEqual([])
    expect(fixture.targetChunks()).toEqual([{ chunk_text: "Report\n\nOld oldquartz" }])
    extraction.reject(failure)
    await pass
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("PDF content pass could not index file", {
      path: fixture.path,
      error: "[Error]: controlled extraction budget",
    })
    expect(fixture.extractForIndex).toHaveBeenCalledExactlyOnceWith(
      { path: fixture.path, firstPage: 1 },
      logger,
    )
    expect(fixture.fileRows()).toEqual([
      { path: fixture.path, content: "", bytes: 18 },
      { path: "decoy.txt", content: "Decoy controlsun", bytes: 16 },
    ])
    expect(fixture.keywordPaths("Report")).toEqual([{ path: fixture.path }])
    expect(fixture.targetChunks()).toEqual([])
    expect(
      fixture.database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get(),
    ).toEqual({ count: 1 })
  })

  it.each([{ outcome: "newer edit" }, { outcome: "unlink" }])(
    "discards a scheduled PDF extraction after a $outcome while it waited for the extractor",
    async ({ outcome }) => {
      const fixture = await createPdfUpdateFixture()
      fixture.extractForIndex.mockResolvedValue({
        status: "extracted",
        result: { text: "Stale delayedamber", totalPages: 1 },
      })
      const update = await fixture.runUpdate()
      await update.embedding
      fixture.search.removeFileContent({ filePath: fixture.path }, logger)
      if (outcome === "newer edit") {
        const sourceVersion = fixture.search.upsertFileContent(
          {
            filePath: fixture.path,
            rawContent: "Newer newcobalt",
            fileStat: testStat(2000, 16),
          },
          logger,
        )
        await fixture.search.embedFileContent({ filePath: fixture.path, sourceVersion }, logger)
      } else {
        await rm(join(fixture.vaultPath, fixture.path))
        fixture.search.removeNonMdFile(fixture.path)
      }
      fixture.startIndexing()
      await update.pdfPass

      // The request was queued at the start, so the extractor serves it; the pass then drops
      // its result because the name-only row it was scheduled for is gone.
      expect(fixture.extractForIndex).toHaveBeenCalledExactlyOnceWith(
        { path: fixture.path, firstPage: 1 },
        logger,
      )
      expect(fixture.fileRows()).toEqual([
        ...(outcome === "newer edit"
          ? [{ path: fixture.path, content: "Newer newcobalt", bytes: 16 }]
          : []),
        { path: "decoy.txt", content: "Decoy controlsun", bytes: 16 },
      ])
      expect(fixture.keywordPaths("delayedamber")).toEqual([])
      expect(fixture.keywordPaths("oldquartz")).toEqual([])
      expect(fixture.targetChunks()).toEqual(
        outcome === "newer edit" ? [{ chunk_text: "Report\n\nNewer newcobalt" }] : [],
      )
    },
  )

  it.each([{ outcome: "newer edit" }, { outcome: "unlink" }])(
    "rejects delayed PDF publication after a $outcome",
    async ({ outcome }) => {
      const fixture = await createPdfUpdateFixture()
      const extraction = Promise.withResolvers<PdfTextResult>()
      const started = Promise.withResolvers<undefined>()
      const pendingPasses: Promise<unknown>[] = []
      onTestFinished(async () => {
        extraction.resolve({ text: "Stale delayedamber", totalPages: 1 })
        await Promise.allSettled(pendingPasses)
      })
      fixture.extractForIndex.mockImplementation(async () => {
        started.resolve(undefined)
        return { status: "extracted", result: await extraction.promise }
      })
      const update = await fixture.runUpdate()
      await update.embedding
      fixture.startIndexing()
      const pass = update.pdfPass
      pendingPasses.push(pass)
      await started.promise
      fixture.search.removeFileContent({ filePath: fixture.path }, logger)
      if (outcome === "newer edit") {
        await writeFile(join(fixture.vaultPath, fixture.path), "newer disk bytes")
        const sourceVersion = fixture.search.upsertFileContent(
          {
            filePath: fixture.path,
            rawContent: "Newer newcobalt",
            fileStat: testStat(2000, 16),
          },
          logger,
        )
        await fixture.search.embedFileContent({ filePath: fixture.path, sourceVersion }, logger)
      } else {
        await rm(join(fixture.vaultPath, fixture.path))
        fixture.search.removeNonMdFile(fixture.path)
      }
      const beforeRelease = fixture.fileRows()
      const chunksBeforeRelease = fixture.targetChunks()
      fixture.embedder.embedPassage.mockClear()
      extraction.resolve({ text: "Stale delayedamber", totalPages: 1 })
      await pass
      expect(fixture.fileRows()).toEqual(beforeRelease)
      expect(fixture.targetChunks()).toEqual(chunksBeforeRelease)
      expect(fixture.keywordPaths("delayedamber")).toEqual([])
      expect(fixture.keywordPaths("oldquartz")).toEqual([])
      expect(fixture.embedder.embedPassage).not.toHaveBeenCalled()
      expect(fixture.targetChunks()).toEqual(
        outcome === "newer edit" ? [{ chunk_text: "Report\n\nNewer newcobalt" }] : [],
      )
    },
  )

  it("keeps a newer watcher write's vectors when extraction of the start's version fails", async () => {
    const fixture = await createPdfUpdateFixture()
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    const extraction = Promise.withResolvers<PdfTextResult>()
    const started = Promise.withResolvers<undefined>()
    const pendingPasses: Promise<unknown>[] = []
    onTestFinished(async () => {
      extraction.resolve({ text: "", totalPages: 1 })
      await Promise.allSettled(pendingPasses)
    })
    fixture.extractForIndex.mockImplementation(async () => {
      started.resolve(undefined)
      return { status: "extracted", result: await extraction.promise }
    })
    const update = await fixture.runUpdate()
    await update.embedding
    fixture.startIndexing()
    const pass = update.pdfPass
    pendingPasses.push(pass)
    await started.promise
    fixture.search.removeFileContent({ filePath: fixture.path }, logger)
    const sourceVersion = fixture.search.upsertFileContent(
      {
        filePath: fixture.path,
        rawContent: "Newer newcobalt",
        fileStat: testStat(2000, 16),
      },
      logger,
    )
    await fixture.search.embedFileContent({ filePath: fixture.path, sourceVersion }, logger)
    expect(fixture.targetChunks()).toEqual([{ chunk_text: "Report\n\nNewer newcobalt" }])

    extraction.reject(
      Object.assign(new Error("controlled extraction budget"), { pdfFailure: "pdf-resource" }),
    )
    await pass

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("PDF content pass could not index file", {
      path: fixture.path,
      error: "[Error]: controlled extraction budget",
    })
    expect(fixture.fileRows()).toEqual([
      { path: fixture.path, content: "Newer newcobalt", bytes: 16 },
      { path: "decoy.txt", content: "Decoy controlsun", bytes: 16 },
    ])
    expect(fixture.targetChunks()).toEqual([{ chunk_text: "Report\n\nNewer newcobalt" }])
    expect(
      fixture.database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get(),
    ).toEqual({ count: 2 })
  })

  it("logs a PDF whose old chunks and vectors cannot be removed and finishes the other PDFs", async () => {
    const fixture = await createPdfUpdateFixture()
    await writeFile(join(fixture.vaultPath, "Healthy.PDF"), "healthy disk bytes")
    fixture.database.exec(`
      CREATE TRIGGER reject_report_chunk_delete BEFORE DELETE ON file_content_chunks
      WHEN OLD.file_path = 'Report.PDF'
      BEGIN
        SELECT RAISE(ABORT, 'controlled chunk delete failure');
      END;
    `)
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    fixture.extractForIndex.mockImplementation(async ({ path }) => {
      if (path === fixture.path) throw new Error("controlled extraction failure")
      return { status: "extracted", result: { text: "Second healthyamber", totalPages: 1 } }
    })
    const update = await fixture.runUpdate()
    await update.embedding
    fixture.startIndexing()
    await update.pdfPass

    expect(warnSpy).toHaveBeenCalledTimes(2)
    expect(warnSpy).toHaveBeenCalledWith("PDF content pass could not index file", {
      path: fixture.path,
      error: "[Error]: controlled extraction failure",
    })
    expect(warnSpy).toHaveBeenCalledWith(
      "PDF content pass could not remove old chunks and vectors",
      {
        path: fixture.path,
        error: "[SqliteError]: controlled chunk delete failure",
      },
    )
    expect(fixture.keywordPaths("healthyamber")).toEqual([{ path: "Healthy.PDF" }])
    expect(
      fixture.database
        .prepare("SELECT chunk_text FROM file_content_chunks WHERE file_path = ?")
        .all("Healthy.PDF"),
    ).toEqual([{ chunk_text: "Healthy\n\nSecond healthyamber" }])
    // The failed delete rolled back, so the chunk still has its vector
    expect(fixture.targetChunks()).toEqual([{ chunk_text: "Report\n\nOld oldquartz" }])
    expect(
      fixture.database
        .prepare(
          `SELECT COUNT(*) AS count FROM file_content_vectors
           WHERE chunk_id IN (SELECT id FROM file_content_chunks WHERE file_path = ?)`,
        )
        .get(fixture.path),
    ).toEqual({ count: 1 })
  })

  it.each([{ outcome: "newer edit" }, { outcome: "unlink" }])(
    "rejects a delayed PDF embedding after a $outcome",
    async ({ outcome }) => {
      const fixture = await createPdfUpdateFixture()
      const model = Promise.withResolvers<Float32Array>()
      const started = Promise.withResolvers<undefined>()
      const pendingPasses: Promise<unknown>[] = []
      onTestFinished(async () => {
        model.resolve(fixture.vectorFor("newcobalt"))
        await Promise.allSettled(pendingPasses)
      })
      fixture.extractForIndex.mockResolvedValue({
        status: "extracted",
        result: { text: "Intermediate delayedamber", totalPages: 1 },
      })
      const update = await fixture.runUpdate()
      await update.embedding
      fixture.embedder.embedPassage.mockImplementationOnce(async () => {
        started.resolve(undefined)
        return model.promise
      })
      fixture.startIndexing()
      const pass = update.pdfPass
      pendingPasses.push(pass)
      await started.promise
      expect(fixture.keywordPaths("delayedamber")).toEqual([{ path: fixture.path }])
      fixture.search.removeFileContent({ filePath: fixture.path }, logger)
      if (outcome === "newer edit") {
        await writeFile(join(fixture.vaultPath, fixture.path), "newer disk bytes")
        const sourceVersion = fixture.search.upsertFileContent(
          {
            filePath: fixture.path,
            rawContent: "Newer newcobalt",
            fileStat: testStat(2000, 16),
          },
          logger,
        )
        // Embedding jobs take turns, so the newer job waits behind the held PDF
        // pass job and finishes after the release below
        pendingPasses.push(
          fixture.search.embedFileContent({ filePath: fixture.path, sourceVersion }, logger),
        )
      } else {
        await rm(join(fixture.vaultPath, fixture.path))
        fixture.search.removeNonMdFile(fixture.path)
      }
      model.resolve(fixture.vectorFor("newcobalt"))
      await Promise.all(pendingPasses)
      expect(fixture.keywordPaths("oldquartz")).toEqual([])
      expect(fixture.keywordPaths("delayedamber")).toEqual([])
      expect(fixture.targetChunks()).toEqual(
        outcome === "newer edit" ? [{ chunk_text: "Report\n\nNewer newcobalt" }] : [],
      )
      expect(
        fixture.database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get(),
      ).toEqual({ count: outcome === "newer edit" ? 2 : 1 })
    },
  )
})

describe("a long PDF's later pages", () => {
  const EMBEDDING_VECTOR = new Float32Array(384).fill(0.1)
  const createEmbedder = () => ({
    ...DEFAULT_MODEL_STUB,
    embedPassage: vi.fn(async (): Promise<Float32Array> => EMBEDDING_VECTOR),
    embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => EMBEDDING_VECTOR)),
  })

  const createLongPdfFixture = async (embedder?: Parameters<typeof createSearchIndex>[1]) => {
    const directory = await mkdtemp(join(tmpdir(), "pdf-later-pages-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const vaultPath = join(directory, "vault")
    await mkdir(vaultPath)
    const databasePath = join(directory, "index.db")
    const search = createSearchIndex(databasePath, embedder, undefined, { fileToolsEnabled: true })
    const database = new Database(databasePath, { readonly: true })
    sqliteVec.load(database)
    onTestFinished(() => {
      database.close()
    })
    const runUpdate = (pdfExtractor: PdfExtractor) => {
      return search.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor,
          maxFileBytes: 10_000_000,
        },
        logger,
      )
    }
    const searchRows = () => database.prepare("SELECT path, content FROM file_content").all()
    const deepTexts = () => {
      return database
        .prepare<[], { content: string }>(
          "SELECT content FROM file_content_deep_fts ORDER BY rowid",
        )
        .all()
        .map((deepPart) => deepPart.content)
    }
    return { vaultPath, databasePath, search, database, runUpdate, searchRows, deepTexts }
  }

  it(
    "are found by keyword after the PDF pass, and the search row and its vectors stay the first read's",
    { timeout: 20_000 },
    async () => {
      const fixture = await createLongPdfFixture(createEmbedder())
      // Pages 1 to 13 fill the 100 KiB search row; the marker is on page 33 of 40
      const lastLines = Array.from({ length: 40 }, (_, pageIndex) => {
        return pageIndex === 32 ? "lateamethyst marker" : `end of page ${pageIndex + 1}`
      })
      await writeFile(join(fixture.vaultPath, "Manual.pdf"), buildLongTextPdf(lastLines))

      const update = await fixture.runUpdate(createTestPdfExtractor(fixture.vaultPath))
      await update.pdfPass

      const [searchRow] = fixture.database
        .prepare<[], { content: string }>("SELECT content FROM file_content")
        .all()
      expect(Buffer.byteLength(searchRow?.content ?? "")).toBe(102_400)
      expect(searchRow?.content).not.toContain("lateamethyst")
      expect(await hybridSearchPaths(fixture.search, "lateamethyst marker")).toEqual(["Manual.pdf"])
      // The search row's cut falls inside page 13, so the deep parts start with that page's end
      const lastLinesFromPage13 = lastLines.slice(12)
      const isPageEnd = (line: string): boolean => /^(end of page|lateamethyst)/.test(line)
      expect(fixture.deepTexts().join("").split("\n").filter(isPageEnd)).toEqual(
        lastLinesFromPage13,
      )
      expect(
        fixture.database
          .prepare(
            `SELECT COUNT(*) > 0 AS firstReadHasChunks,
                    SUM(chunk_text LIKE '%lateamethyst%') AS laterPageChunks
             FROM file_content_chunks WHERE file_path = 'Manual.pdf'`,
          )
          .get(),
      ).toEqual({ firstReadHasChunks: 1, laterPageChunks: 0 })
    },
  )

  it("are stored again by the next start, which embeds nothing", async () => {
    const embedder = createEmbedder()
    const fixture = await createLongPdfFixture(embedder)
    await writeFile(join(fixture.vaultPath, "Manual.pdf"), "controlled PDF bytes")
    const extractForIndex = vi.fn<PdfExtractor["extractForIndex"]>(async ({ firstPage }) => {
      return {
        status: "extracted",
        result:
          firstPage === 1
            ? { text: "first pages", totalPages: 60, nextPage: 20 }
            : { text: "later pages", totalPages: 60 },
      }
    })
    const pdfExtractor = { ...unusedPdfExtractor, extractForIndex }

    const firstUpdate = await fixture.runUpdate(pdfExtractor)
    await firstUpdate.pdfPass
    expect(embedder.embedPassage).toHaveBeenCalledExactlyOnceWith("Manual\n\nfirst pages")
    embedder.embedPassage.mockClear()
    const secondUpdate = await fixture.runUpdate(pdfExtractor)
    await secondUpdate.pdfPass

    expect(extractForIndex.mock.calls.map(([{ firstPage }]) => firstPage)).toEqual([1, 20, 1, 20])
    expect(fixture.deepTexts()).toEqual(["later pages"])
    expect(embedder.embedPassage).not.toHaveBeenCalled()
    expect(embedder.embedPassages).not.toHaveBeenCalled()
  })

  it("are stored while the first reads are still being embedded", async () => {
    const embeddingFinished = Promise.withResolvers<Float32Array>()
    onTestFinished(() => embeddingFinished.resolve(EMBEDDING_VECTOR))
    const embedder = createEmbedder()
    embedder.embedPassage.mockImplementationOnce(() => embeddingFinished.promise)
    const fixture = await createLongPdfFixture(embedder)
    await writeFile(join(fixture.vaultPath, "Manual.pdf"), "controlled PDF bytes")
    const storedVectors = () => {
      return fixture.database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()
    }

    const update = await fixture.runUpdate({
      ...unusedPdfExtractor,
      extractForIndex: async ({ firstPage }) => ({
        status: "extracted",
        result:
          firstPage === 1
            ? { text: "first pages", totalPages: 60, nextPage: 20 }
            : { text: "later pages", totalPages: 60 },
      }),
    })
    await vi.waitFor(() => expect(fixture.deepTexts()).toEqual(["later pages"]))
    expect(storedVectors()).toEqual({ count: 0 })

    embeddingFinished.resolve(EMBEDDING_VECTOR)
    await update.pdfPass
    expect(storedVectors()).toEqual({ count: 1 })
  })

  it("are stored before the PDF pass logs that it is complete", async () => {
    const fixture = await createLongPdfFixture()
    await writeFile(join(fixture.vaultPath, "Manual.pdf"), "controlled PDF bytes")
    const deepTextsAtCompletion: string[][] = []
    const infoSpy = vi.spyOn(logger, "info").mockImplementation((message) => {
      if (message === "PDF content pass complete") deepTextsAtCompletion.push(fixture.deepTexts())
    })
    const laterRead = Promise.withResolvers<undefined>()
    const laterReadRequested = Promise.withResolvers<undefined>()
    onTestFinished(() => {
      infoSpy.mockRestore()
      laterRead.resolve(undefined)
    })

    const update = await fixture.runUpdate({
      ...unusedPdfExtractor,
      extractForIndex: async ({ firstPage }) => {
        if (firstPage === 1) {
          return {
            status: "extracted",
            result: { text: "first pages", totalPages: 60, nextPage: 20 },
          }
        }
        laterReadRequested.resolve(undefined)
        await laterRead.promise
        return { status: "extracted", result: { text: "later pages", totalPages: 60 } }
      },
    })
    await laterReadRequested.promise
    // Every promise callback queued so far runs before this turn of the event loop, so a log line
    // that did not wait for the later pages would be out by now
    await setImmediateAsync()
    expect(deepTextsAtCompletion).toEqual([])

    laterRead.resolve(undefined)
    await update.pdfPass
    expect(deepTextsAtCompletion).toEqual([["later pages"]])
  })

  it("are not requested when the first read's bytes alone fill the 4 MiB search keeps", async () => {
    const fixture = await createLongPdfFixture()
    await writeFile(join(fixture.vaultPath, "Huge page.pdf"), "controlled PDF bytes")
    // Exactly 4 MiB, the most one read returns: about a third of that counted in characters
    const firstRead = `${"•".repeat(1_398_101)}!`
    const extractForIndex = vi.fn<PdfExtractor["extractForIndex"]>(async () => {
      return { status: "extracted", result: { text: firstRead, totalPages: 60, nextPage: 2 } }
    })

    const update = await fixture.runUpdate({ ...unusedPdfExtractor, extractForIndex })
    await update.pdfPass

    expect(extractForIndex).toHaveBeenCalledExactlyOnceWith(
      { path: "Huge page.pdf", firstPage: 1 },
      logger,
    )
  })

  it("stay with their own PDF when another PDF, whose parts were stored first, is removed", async () => {
    const fixture = await createLongPdfFixture()
    const publishFirstRead = (path: string) => {
      return fixture.search.upsertFileContent(
        { filePath: path, rawContent: `${path} first pages`, fileStat: testStat(1000, 14) },
        logger,
      )
    }
    const storeLaterPages = async (path: string, sourceVersion: symbol): Promise<void> => {
      await fixture.search.readPdfLaterPages(
        {
          path,
          nextPage: 20,
          firstReadBytes: 20,
          sourceVersion,
          pdfExtractor: {
            extractForIndex: async () => ({
              status: "extracted",
              result: { text: `${path} later pages`, totalPages: 60 },
            }),
          },
        },
        logger,
      )
    }
    // The kept PDF has the lower rowid, so its parts belong before the ones already stored
    const keptVersion = publishFirstRead("Kept.pdf")
    const removedVersion = publishFirstRead("Removed.pdf")
    await storeLaterPages("Removed.pdf", removedVersion)
    await storeLaterPages("Kept.pdf", keptVersion)
    expect(fixture.deepTexts()).toEqual(["Kept.pdf later pages", "Removed.pdf later pages"])

    fixture.search.removeFileContent({ filePath: "Removed.pdf" }, logger)

    expect(fixture.deepTexts()).toEqual(["Kept.pdf later pages"])
  })

  it("are not stored, with a warning, when the PDF's search row is missing from the index", async () => {
    const fixture = await createLongPdfFixture()
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    const sourceVersion = fixture.search.upsertFileContent(
      { filePath: "Manual.pdf", rawContent: "first pages", fileStat: testStat(1000, 14) },
      logger,
    )
    const writableDatabase = new Database(fixture.databasePath)
    onTestFinished(() => {
      writableDatabase.close()
    })
    // Another connection removes the row, so the index still holds the version it published
    writableDatabase.prepare("DELETE FROM file_content WHERE path = 'Manual.pdf'").run()

    await fixture.search.readPdfLaterPages(
      {
        path: "Manual.pdf",
        nextPage: 20,
        firstReadBytes: 11,
        sourceVersion,
        pdfExtractor: {
          extractForIndex: async () => ({
            status: "extracted",
            result: { text: "later pages", totalPages: 60 },
          }),
        },
      },
      logger,
    )

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("PDF's later pages could not be stored", {
      path: "Manual.pdf",
      error: "[Error]: the file has no search row to append deep parts to",
    })
    expect(fixture.deepTexts()).toEqual([])
  })

  it("are requested only once every PDF's first read is published", async () => {
    const fixture = await createLongPdfFixture()
    for (const fileName of ["a.pdf", "b.pdf", "c.pdf"]) {
      await writeFile(join(fixture.vaultPath, fileName), "controlled PDF bytes")
    }
    const requests: string[] = []
    const update = await fixture.runUpdate({
      ...unusedPdfExtractor,
      extractForIndex: async ({ path, firstPage }) => {
        const publishedPaths = fixture.database
          .prepare<[], { path: string }>("SELECT path FROM file_content WHERE content != ''")
          .all()
        requests.push(`${path} from ${firstPage}, ${publishedPaths.length} published`)
        const result = { text: `${path} from ${firstPage}`, totalPages: 90 }
        return {
          status: "extracted",
          result: firstPage === 1 && path !== "b.pdf" ? { ...result, nextPage: 20 } : result,
        }
      },
    })
    await update.pdfPass

    expect(requests).toEqual([
      "a.pdf from 1, 0 published",
      "b.pdf from 1, 1 published",
      "c.pdf from 1, 2 published",
      "a.pdf from 20, 3 published",
      "c.pdf from 20, 3 published",
    ])
    expect(fixture.searchRows()).toEqual([
      { path: "a.pdf", content: "a.pdf from 1" },
      { path: "b.pdf", content: "b.pdf from 1" },
      { path: "c.pdf", content: "c.pdf from 1" },
    ])
    expect(fixture.deepTexts()).toEqual(["a.pdf from 20", "c.pdf from 20"])
  })

  it("are not requested for a PDF that changed after its first read, while the pass read another", async () => {
    const fixture = await createLongPdfFixture()
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    for (const fileName of ["a.pdf", "b.pdf"]) {
      await writeFile(join(fixture.vaultPath, fileName), "controlled PDF bytes")
    }
    const requests: string[] = []
    const update = await fixture.runUpdate({
      ...unusedPdfExtractor,
      extractForIndex: async ({ path, firstPage }) => {
        requests.push(`${path} from ${firstPage}`)
        if (firstPage > 1) {
          return { status: "extracted", result: { text: "later pages", totalPages: 60 } }
        }
        // The watcher publishes a.pdf's change while the pass reads b.pdf
        if (path === "b.pdf") {
          fixture.search.upsertFileContent(
            { filePath: "a.pdf", rawContent: "changed text", fileStat: testStat(1000, 12) },
            logger,
          )
        }
        return {
          status: "extracted",
          result: { text: `${path} first pages`, totalPages: 60, nextPage: 20 },
        }
      },
    })
    await update.pdfPass

    expect(requests).toEqual(["a.pdf from 1", "b.pdf from 1", "b.pdf from 20"])
    expect(fixture.searchRows()).toEqual([
      { path: "a.pdf", content: "changed text" },
      { path: "b.pdf", content: "b.pdf first pages" },
    ])
    expect(fixture.deepTexts()).toEqual(["later pages"])
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("are appended after the part of the first read that its search row left out", async () => {
    const fixture = await createLongPdfFixture()
    const firstRead = `${"first ".repeat(17_066)}\n${"tail of the last page ".repeat(1_000)}`
    const extractForIndex = vi
      .fn<PdfExtractor["extractForIndex"]>()
      .mockResolvedValueOnce({
        status: "extracted",
        result: { text: "second ".repeat(20_000), totalPages: 60, nextPage: 40 },
      })
      .mockResolvedValueOnce({
        status: "extracted",
        result: { text: "third", totalPages: 60 },
      })
    const sourceVersion = fixture.search.upsertFileContent(
      { filePath: "Manual.pdf", rawContent: firstRead, fileStat: testStat(1000, 14) },
      logger,
    )
    const partOfFirstRead = "tail of the last page ".repeat(1_000)
    expect(fixture.deepTexts()).toEqual([partOfFirstRead])
    const rowBefore = fixture.searchRows()

    await fixture.search.readPdfLaterPages(
      {
        path: "Manual.pdf",
        nextPage: 20,
        firstReadBytes: Buffer.byteLength(firstRead),
        sourceVersion,
        pdfExtractor: { ...unusedPdfExtractor, extractForIndex },
      },
      logger,
    )

    // The second read is cut after the last word that ends within 102,400 bytes
    expect(fixture.deepTexts()).toEqual([
      partOfFirstRead,
      "second ".repeat(14_628),
      "second ".repeat(5_372),
      "third",
    ])
    expect(fixture.searchRows()).toEqual(rowBefore)
  })
})

describe("updateFromVault PDF embedding completion", () => {
  it("indexes later PDFs after an embedding failure and rejects pass completion", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pdf-update-embedding-error-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    await writeFile(join(directory, "report.pdf"), "controlled bytes")
    await writeFile(join(directory, "survivor.pdf"), "other controlled bytes")
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn(async (text: string): Promise<Float32Array> => {
        if (text.includes("newcobalt")) throw new Error("controlled PDF embedding failure")

        const vector = new Float32Array(384)
        vector[0] = 1
        return vector
      }),
      embedPassages: vi.fn(async (): Promise<Float32Array[]> => {
        throw new Error("unexpected batch")
      }),
    }
    const search = createSearchIndex(":memory:", embedder, undefined, { fileToolsEnabled: true })
    const pdfExtractor: PdfExtractor = {
      extractForIndex: vi.fn<PdfExtractor["extractForIndex"]>(async ({ path }) => ({
        status: "extracted",
        result: {
          text: path === "report.pdf" ? "New newcobalt" : "Healthy healthycontinuation",
          totalPages: 1,
        },
      })),
      readText: async () => {
        throw new Error("index test must not read a PDF asset")
      },
      renderPages: async () => {
        throw new Error("index test must not render a PDF asset")
      },
      fitImage: async () => {
        throw new Error("index test must not read an image asset")
      },
      close: async () => {},
      startIndexing: () => {},
    }
    const update = await search.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: directory,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor,
        maxFileBytes: 1000,
      },
      logger,
    )
    await update.embedding

    await expect(update.pdfPass).rejects.toThrow(
      new AggregateError(
        [new Error("controlled PDF embedding failure")],
        "PDF embedding pass failed",
      ),
    )
    expect(pdfExtractor.extractForIndex).toHaveBeenCalledTimes(2)
    expect(pdfExtractor.extractForIndex).toHaveBeenCalledWith(
      { path: "report.pdf", firstPage: 1 },
      logger,
    )
    expect(pdfExtractor.extractForIndex).toHaveBeenCalledWith(
      { path: "survivor.pdf", firstPage: 1 },
      logger,
    )
    expect(embedder.embedPassage).toHaveBeenCalledTimes(2)
    expect(embedder.embedPassage).toHaveBeenCalledWith("report\n\nNew newcobalt")
    expect(embedder.embedPassage).toHaveBeenCalledWith("survivor\n\nHealthy healthycontinuation")
    const { results } = await search.hybridSearch({ query: "healthycontinuation" }, logger)
    expect(results.map((result) => result.path)).toEqual(["survivor.pdf"])
  })

  it("logs the pass's failure before any caller awaits it and still rejects its promise", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pdf-update-unawaited-error-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    await writeFile(join(directory, "report.pdf"), "controlled bytes")
    const embeddingError = new Error("controlled PDF embedding failure")
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn(async (): Promise<Float32Array> => {
        throw embeddingError
      }),
      embedPassages: vi.fn(async (): Promise<Float32Array[]> => {
        throw new Error("unexpected batch")
      }),
    }
    const search = createSearchIndex(":memory:", embedder, undefined, { fileToolsEnabled: true })
    const pdfExtractor: PdfExtractor = {
      extractForIndex: vi.fn<PdfExtractor["extractForIndex"]>(async () => ({
        status: "extracted",
        result: { text: "New newcobalt", totalPages: 1 },
      })),
      readText: async () => {
        throw new Error("index test must not read a PDF asset")
      },
      renderPages: async () => {
        throw new Error("index test must not render a PDF asset")
      },
      fitImage: async () => {
        throw new Error("index test must not read an image asset")
      },
      close: async () => {},
      startIndexing: () => {},
    }
    const updateLogger = { ...logger, error: vi.fn() }
    const update = await search.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: directory,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor,
        maxFileBytes: 1000,
      },
      updateLogger,
    )
    await update.embedding

    const pass = update.pdfPass
    await vi.waitFor(() => {
      expect(updateLogger.error).toHaveBeenCalledWith("PDF content pass failed", {
        error: "[AggregateError]: PDF embedding pass failed",
      })
    })

    expect(updateLogger.error).toHaveBeenCalledTimes(2)
    expect(updateLogger.error).toHaveBeenNthCalledWith(1, "PDF embedding failed", {
      path: "report.pdf",
      error: "[Error]: controlled PDF embedding failure",
    })
    await expect(pass).rejects.toThrow(
      new AggregateError([embeddingError], "PDF embedding pass failed"),
    )
  })
})

describe("updateFromVault bounded I/O", () => {
  it.each([
    { operation: "size", extension: ".png", table: "non_md_files", decoyName: "healthy.md" },
    { operation: "note", extension: ".md", table: "notes", decoyName: "healthy.txt" },
    { operation: "text", extension: ".txt", table: "file_content", decoyName: "healthy.md" },
    { operation: "canvas", extension: ".canvas", table: "file_content", decoyName: "healthy.md" },
  ] as const)(
    "bounds the $operation pass to 16 operations and indexes its seventeenth item",
    async ({ operation, extension, table, decoyName }) => {
      const directory = await mkdtemp(join(tmpdir(), "update-bound-"))
      const vaultPath = join(directory, "vault")
      const releaseGate = Promise.withResolvers<undefined>()
      const boundReached = Promise.withResolvers<undefined>()
      const pendingUpdates: Promise<unknown>[] = []
      const restoreOperations: Array<() => void> = []
      const openDatabases: Database.Database[] = []
      onTestFinished(async () => {
        releaseGate.resolve(undefined)
        await Promise.allSettled(pendingUpdates)
        restoreOperations.forEach((restore) => restore())
        openDatabases.forEach((database) => database.close())
        await rm(directory, { recursive: true, force: true })
      })
      await mkdir(vaultPath)
      const targetFiles = Array.from(
        { length: 17 },
        (_unused, index) => `source-${String(index).padStart(2, "0")}${extension}`,
      )
      for (const fileName of targetFiles) {
        const content =
          extension === ".canvas"
            ? JSON.stringify({
                nodes: [
                  {
                    id: "text",
                    type: "text",
                    x: 0,
                    y: 0,
                    width: 100,
                    height: 100,
                    text: "targetquartz",
                  },
                ],
                edges: [],
              })
            : "targetquartz"
        await writeFile(join(vaultPath, fileName), content)
      }
      await writeFile(join(vaultPath, decoyName), "decoyamber")
      // Notes come first, and each batch of 16 ends before the next one starts, so 15 more notes
      // beside the decoy fill the batch before the targets
      if (extension !== ".md") {
        for (const fillerIndex of Array(15).keys()) {
          await writeFile(join(vaultPath, `filler-${fillerIndex}.md`), "filler")
        }
      }
      const targetPaths = new Set(targetFiles.map((fileName) => join(vaultPath, fileName)))
      const activePaths = new Set<string>()
      const startedPaths = new Set<string>()
      const activeCounts: number[] = []
      const holdTargetOperation = async (requestedPath: string): Promise<void> => {
        startedPaths.add(requestedPath)
        activePaths.add(requestedPath)
        activeCounts.push(activePaths.size)
        if (activePaths.size === 16) boundReached.resolve(undefined)
        await releaseGate.promise
        activePaths.delete(requestedPath)
      }
      const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
      const actualFsUtils =
        await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")

      if (operation === "size") {
        const statSpy = vi.mocked(statOrNull).mockImplementation(async (requestedPath) => {
          if (targetPaths.has(requestedPath)) await holdTargetOperation(requestedPath)
          return actualFsUtils.statOrNull(requestedPath)
        })
        restoreOperations.push(() => statSpy.mockRestore())
      }
      // Text files go through the prefix reader; notes and canvases are read whole
      if (operation === "text") {
        const prefixReadSpy = vi.mocked(readFileTextPrefix).mockImplementation(async (params) => {
          if (targetPaths.has(params.path)) await holdTargetOperation(params.path)
          return actualFsUtils.readFileTextPrefix(params)
        })
        restoreOperations.push(() => prefixReadSpy.mockRestore())
      }
      if (operation === "note" || operation === "canvas") {
        const readSpy = vi.mocked(readFile).mockImplementation(async (requestedPath, options) => {
          if (typeof requestedPath === "string" && targetPaths.has(requestedPath)) {
            await holdTargetOperation(requestedPath)
          }
          return actualFs.readFile(requestedPath, options)
        })
        restoreOperations.push(() => readSpy.mockRestore())
      }
      const dbPath = join(directory, "search.db")
      const search = createSearchIndex(dbPath, undefined, undefined, { fileToolsEnabled: true })
      const database = new Database(dbPath, { readonly: true })
      openDatabases.push(database)
      const pendingUpdate = search.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor: createInProcessPdfExtractor(vaultPath),
          maxFileBytes: 10_000_000,
        },
        logger,
      )
      pendingUpdates.push(pendingUpdate)
      await boundReached.promise
      await setImmediateAsync()

      expect(activePaths.size).toBe(16)
      expect(startedPaths.size).toBe(16)
      expect(database.prepare(`SELECT path FROM ${table}`).all()).toEqual([])
      releaseGate.resolve(undefined)
      const update = await pendingUpdate
      await update.embedding
      await update.pdfPass

      expect(Math.max(...activeCounts)).toBe(16)
      expect(activePaths.size).toBe(0)
      expect(startedPaths.size).toBe(17)
      expect(database.prepare(`SELECT path FROM ${table} ORDER BY path`).all()).toEqual(
        targetFiles.map((path) => ({ path })),
      )
      expect(
        (await search.hybridSearch({ query: "targetquartz" }, logger)).results
          .map((entry) => entry.path)
          .toSorted(),
      ).toEqual(operation === "size" ? [] : targetFiles)
      expect(
        (await search.hybridSearch({ query: "decoyamber" }, logger)).results.map(
          (entry) => entry.path,
        ),
      ).toEqual([decoyName])
    },
  )

  it("defers PDF extraction until started, then indexes five PDFs one at a time", async () => {
    const directory = await mkdtemp(join(tmpdir(), "update-pdf-bound-"))
    const vaultPath = join(directory, "vault")
    const releaseGate = Promise.withResolvers<undefined>()
    const boundReached = Promise.withResolvers<undefined>()
    const pendingUpdates: Promise<unknown>[] = []
    const restoreOperations: Array<() => void> = []
    const openDatabases: Database.Database[] = []
    onTestFinished(async () => {
      releaseGate.resolve(undefined)
      await Promise.allSettled(pendingUpdates)
      restoreOperations.forEach((restore) => restore())
      openDatabases.forEach((database) => database.close())
      await rm(directory, { recursive: true, force: true })
    })
    await mkdir(vaultPath)
    const targetFiles = Array.from({ length: 5 }, (_unused, index) => `source-${index}.pdf`)
    const targetMarkers = new Set(targetFiles.map((fileName) => `marker-${fileName}`))
    for (const fileName of targetFiles)
      await writeFile(join(vaultPath, fileName), `marker-${fileName}`)
    await writeFile(join(vaultPath, "healthy.md"), "decoyamber")
    await writeFile(join(vaultPath, "healthy.txt"), "decoyberyl")
    const activeMarkers = new Set<string>()
    const startedMarkers = new Set<string>()
    const activeCounts: number[] = []
    const extractSpy = vi.mocked(extractPdfText).mockImplementation(async (pdfData) => {
      const marker = Buffer.from(pdfData).toString("utf8")

      if (!targetMarkers.has(marker)) throw new Error(`unexpected PDF input: ${marker}`)
      startedMarkers.add(marker)
      activeMarkers.add(marker)
      activeCounts.push(activeMarkers.size)
      if (activeMarkers.size === 1) boundReached.resolve(undefined)
      await releaseGate.promise
      activeMarkers.delete(marker)
      return { text: "pdfquartz", totalPages: 1 }
    })
    restoreOperations.push(() => extractSpy.mockRestore())
    const dbPath = join(directory, "search.db")
    const search = createSearchIndex(dbPath, undefined, undefined, { fileToolsEnabled: true })
    const database = new Database(dbPath, { readonly: true })
    openDatabases.push(database)
    const pdfExtractor = createHeldPdfExtractor(vaultPath)
    const pendingUpdate = search.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor,
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    pendingUpdates.push(pendingUpdate)
    const update = await pendingUpdate
    expect(extractSpy).not.toHaveBeenCalled()
    pdfExtractor.startIndexing()
    const { pdfPass } = update
    pendingUpdates.push(pdfPass)
    await boundReached.promise
    await setImmediateAsync()

    expect(activeMarkers.size).toBe(1)
    expect(startedMarkers.size).toBe(1)
    releaseGate.resolve(undefined)
    await pdfPass
    await update.embedding
    await update.pdfPass

    expect(Math.max(...activeCounts)).toBe(1)
    expect(activeMarkers.size).toBe(0)
    expect(startedMarkers.size).toBe(5)
    expect(database.prepare("SELECT path FROM file_content ORDER BY path").all()).toEqual(
      ["healthy.txt", ...targetFiles].map((path) => ({ path })),
    )
    expect(
      (await search.hybridSearch({ query: "pdfquartz" }, logger)).results
        .map((entry) => entry.path)
        .toSorted(),
    ).toEqual(targetFiles)
    expect(
      (await search.hybridSearch({ query: "decoyamber" }, logger)).results.map(
        (entry) => entry.path,
      ),
    ).toEqual(["healthy.md"])
    expect(
      (await search.hybridSearch({ query: "decoyberyl" }, logger)).results.map(
        (entry) => entry.path,
      ),
    ).toEqual(["healthy.txt"])
  })
})

describe("updateFromVault filesystem failures", () => {
  it("rejects a missing link policy before reading disk or changing existing index rows", async () => {
    const root = await mkdtemp(join(tmpdir(), "update-policy-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const databasePath = join(root, "index.db")
    const search = createSearchIndex(databasePath)
    search.upsertNote(
      withBodyTags({ filePath: "kept.md", rawContent: "keptamber", fileStat: testStat(1000) }),
      logger,
    )
    search.upsertNonMdFile("kept.png", 25)
    const inspect = new Database(databasePath)
    onTestFinished(() => {
      inspect.close()
    })
    const noteRows = inspect.prepare("SELECT * FROM notes ORDER BY path").all()
    const assetRows = inspect.prepare("SELECT * FROM non_md_files ORDER BY path").all()
    const prepareSpy = vi.spyOn(Database.prototype, "prepare")
    const execSpy = vi.spyOn(Database.prototype, "exec")
    const listingSpy = vi.mocked(readDescendantEntriesOrNull).mockClear()
    const statSpy = vi.mocked(statOrNull).mockClear()
    const directStatSpy = vi.mocked(stat).mockClear()
    const readSpy = vi.mocked(readFile).mockClear()
    const textReadSpy = vi.mocked(readFileTextPrefix).mockClear()
    onTestFinished(() => {
      prepareSpy.mockRestore()
      execSpy.mockRestore()
    })

    const updating = Reflect.apply(search.updateFromVault, undefined, [
      {
        vaultPath: root,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: unusedPdfExtractor,
        maxFileBytes: 10_000_000,
      },
      logger,
    ])

    await expect(updating).rejects.toThrow(new TypeError("leadsToServerFolder must be a function"))
    expect(prepareSpy).not.toHaveBeenCalled()
    expect(execSpy).not.toHaveBeenCalled()
    expect(listingSpy).not.toHaveBeenCalled()
    expect(statSpy).not.toHaveBeenCalled()
    expect(directStatSpy).not.toHaveBeenCalled()
    expect(readSpy).not.toHaveBeenCalled()
    expect(textReadSpy).not.toHaveBeenCalled()
    expect(inspect.prepare("SELECT * FROM notes ORDER BY path").all()).toEqual(noteRows)
    expect(inspect.prepare("SELECT * FROM non_md_files ORDER BY path").all()).toEqual(assetRows)
  })

  it("skips a name-only file replaced by a refused link after listing before reading metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "update-metadata-link-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const vaultPath = join(root, "vault")
    const dataPath = join(root, "data")
    await mkdir(vaultPath)
    await mkdir(dataPath)
    const filePath = join(vaultPath, "swapped.png")
    await writeFile(filePath, "ordinary image")
    await writeFile(join(dataPath, "state.png"), "synthetic server state")
    await writeFile(join(vaultPath, "healthy.md"), "healthyamber\n![[swapped.png]]")
    vi.stubEnv("VAULT_PATH", vaultPath)
    vi.stubEnv("INDEX_DB_PATH", join(dataPath, "index.db"))
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const databasePath = join(root, "index.db")
    const search = createSearchIndex(databasePath, undefined, undefined, { fileToolsEnabled: true })
    const actualFs =
      await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
    const listingSpy = vi
      .mocked(readDescendantEntriesOrNull)
      .mockImplementationOnce(async (path) => {
        const entries = await actualFs.readDescendantEntriesOrNull(path)
        await rm(filePath)
        await symlink(join(dataPath, "state.png"), filePath)
        return entries
      })
    const statSpy = vi.mocked(statOrNull).mockClear()
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => {
      listingSpy.mockRestore()
      warnSpy.mockRestore()
    })

    const update = await search.updateFromVault(
      {
        vaultPath,
        leadsToServerFolder,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: unusedPdfExtractor,
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await Promise.all([update.embedding, update.bodyTags, update.pdfPass])
    await update.rereadStoredFiles()

    expect(listingSpy).toHaveBeenCalledExactlyOnceWith(vaultPath)
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped a link to the server's own files", {
      path: "swapped.png",
    })
    expect(statSpy).not.toHaveBeenCalledWith(filePath)
    const inspect = new Database(databasePath)
    onTestFinished(() => {
      inspect.close()
    })
    expect(inspect.prepare("SELECT path FROM non_md_files ORDER BY path").all()).toEqual([])
    expect(inspect.prepare("SELECT path FROM file_content ORDER BY path").all()).toEqual([])
    expect(
      search
        .getOutgoingLinks(
          { path: "healthy.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        )
        .map((link) => ({ path: link.path, exists: link.exists })),
    ).toEqual([{ path: "swapped.png", exists: false }])
    expect(
      search.fullTextSearch({ query: "healthyamber" }, logger).map((note) => note.path),
    ).toEqual(["healthy.md"])
  })

  it("removes a refused link from a kept database and keeps allowed links indexed", async () => {
    const root = await mkdtemp(join(tmpdir(), "update-server-folders-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const vaultPath = join(root, "vault")
    const data = join(root, "data")
    await mkdir(vaultPath)
    await mkdir(data)
    await writeFile(join(data, "state.md"), "serverquartz")
    await writeFile(join(root, "external.md"), "ordinaryopal")
    await writeFile(join(vaultPath, "inside.md"), "ordinaryopal")
    await symlink(join(data, "state.md"), join(vaultPath, "state.md"))
    await symlink(join(root, "external.md"), join(vaultPath, "external.md"))
    await symlink("inside.md", join(vaultPath, "linked-inside.md"))
    vi.stubEnv("VAULT_PATH", vaultPath)
    vi.stubEnv("INDEX_DB_PATH", join(data, "index.db"))
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const databasePath = join(root, "kept.db")
    const firstIndex = createSearchIndex(databasePath)
    const updateParams = {
      leadsToServerFolder: () => false,
      vaultPath,
      bodyTagParser: inProcessBodyTagParser,
      pdfExtractor: unusedPdfExtractor,
      maxFileBytes: 10_000_000,
    }
    const firstPass = await firstIndex.updateFromVault(updateParams, logger)
    await Promise.all([firstPass.embedding, firstPass.bodyTags, firstPass.pdfPass])
    expect(
      firstIndex.fullTextSearch({ query: "serverquartz" }, logger).map((entry) => entry.path),
    ).toEqual(["state.md"])
    const search = createSearchIndex(databasePath)
    const warn = vi.spyOn(logger, "warn")
    onTestFinished(() => warn.mockRestore())
    const update = await search.updateFromVault({ ...updateParams, leadsToServerFolder }, logger)
    await Promise.all([update.embedding, update.bodyTags, update.pdfPass])
    await update.rereadStoredFiles()
    expect(search.fullTextSearch({ query: "serverquartz" }, logger)).toEqual([])
    expect(
      search
        .fullTextSearch({ query: "ordinaryopal" }, logger)
        .map((entry) => entry.path)
        .toSorted(),
    ).toEqual(["external.md", "inside.md", "linked-inside.md"])
    expect(warn).toHaveBeenCalledWith("symlink target refused, skipping", { path: "state.md" })
  })

  it.each([{ fileName: "swapped.md" }, { fileName: "swapped.txt" }])(
    "does not read $fileName when a link to the server's files replaced it after the listing",
    async ({ fileName }) => {
      const vaultPath = await mkdtemp(join(tmpdir(), "update-swapped-"))
      onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))
      await writeFile(join(vaultPath, "healthy.md"), "healthyamber")
      await writeFile(join(vaultPath, fileName), "swappedquartz")
      // The stat accepts the path, so only the check before the read can refuse it.
      let targetChecks = 0
      const filePolicy = (path: string): boolean => {
        if (path !== join(vaultPath, fileName)) return false
        targetChecks += 1
        return targetChecks > 1
      }
      const search = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())

      const update = await search.updateFromVault(
        {
          leadsToServerFolder: filePolicy,
          vaultPath,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor: unusedPdfExtractor,
          maxFileBytes: 10_000_000,
        },
        logger,
      )
      await Promise.all([update.embedding, update.bodyTags, update.pdfPass])

      expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped a link to the server's own files", {
        path: fileName,
      })
      expect((await search.hybridSearch({ query: "swappedquartz" }, logger)).results).toEqual([])
      expect(
        (await search.hybridSearch({ query: "healthyamber" }, logger)).results.map(
          (entry) => entry.path,
        ),
      ).toEqual(["healthy.md"])
    },
  )

  const createVaultToIndex = async () => {
    const vaultPath = await mkdtemp(join(tmpdir(), "update-error-"))
    onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))
    const search = createSearchIndex(":memory:", undefined, undefined, { fileToolsEnabled: true })
    await writeFile(join(vaultPath, "healthy.md"), "healthyamber")
    return { vaultPath, search }
  }

  it.each(["EACCES", "EIO"])("skips a non-markdown %s stat failure and recovers", async (code) => {
    const { vaultPath, search } = await createVaultToIndex()
    const filePath = join(vaultPath, "image.png")
    await writeFile(filePath, "image data")
    const actualFs =
      await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
    const statSpy = vi.mocked(statOrNull).mockImplementation(async (requestedPath) => {
      if (requestedPath === filePath) {
        throw Object.assign(new Error("controlled stat failure"), { code })
      }
      return actualFs.statOrNull(requestedPath)
    })
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => {
      statSpy.mockRestore()
      warnSpy.mockRestore()
    })
    const update = await search.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await update.embedding
    await update.pdfPass

    expect(update.count).toBe(1)
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped a file that could not be statted", {
      path: "image.png",
      error: "[Error]: controlled stat failure",
    })
    expect(
      search.fullTextSearch({ query: "healthyamber" }, logger).map((entry) => entry.path),
    ).toEqual(["healthy.md"])
    search.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "![[image.png]]",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      search
        .getOutgoingLinks(
          { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        )
        .map((link) => ({ path: link.path, exists: link.exists })),
    ).toEqual([{ path: "image.png", exists: false }])
    statSpy.mockRestore()
    const recovered = await search.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await recovered.embedding
    await recovered.pdfPass
    search.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "![[image.png]]",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      search
        .getOutgoingLinks(
          { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        )
        .map((link) => ({ path: link.path, exists: link.exists })),
    ).toEqual([{ path: "image.png", exists: true }])
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })

  it("rejects when the vault folder is missing, instead of finishing with an empty index", async () => {
    const { vaultPath, search } = await createVaultToIndex()
    const missingVaultPath = join(vaultPath, "missing-vault")

    await expect(
      search.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath: missingVaultPath,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor: createInProcessPdfExtractor(missingVaultPath),
          maxFileBytes: 10_000_000,
        },
        logger,
      ),
    ).rejects.toThrow(new Error(`vault folder not found: ${missingVaultPath}`))
  })

  it("warns and skips an unreadable text file while indexing healthy files", async () => {
    const { vaultPath, search } = await createVaultToIndex()
    const filePath = join(vaultPath, "broken.txt")
    await writeFile(filePath, "brokenquartz")
    const actualFsUtils =
      await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
    const prefixReadSpy = vi.mocked(readFileTextPrefix).mockImplementation(async (params) => {
      if (params.path === filePath) throw new Error("controlled read failure")
      return actualFsUtils.readFileTextPrefix(params)
    })
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => {
      prefixReadSpy.mockRestore()
      warnSpy.mockRestore()
    })
    const update = await search.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await update.embedding
    await update.pdfPass

    expect(update.count).toBe(1)
    expect(prefixReadSpy).toHaveBeenCalledWith({ path: filePath, maxBytes: 102_400 })
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped unreadable file", {
      path: "broken.txt",
      error: "[Error]: controlled read failure",
    })
    expect(
      (await search.hybridSearch({ query: "healthyamber" }, logger)).results.map(
        (entry) => entry.path,
      ),
    ).toEqual(["healthy.md"])
    expect((await search.hybridSearch({ query: "brokenquartz" }, logger)).results).toEqual([])
  })

  it.each([
    {
      fileName: "broken.md",
      sourceKind: "note",
      warning: "skipped unreadable note",
    },
    {
      fileName: "broken.canvas",
      sourceKind: "canvas file",
      warning: "skipped unreadable file",
    },
    { fileName: "broken.pdf", sourceKind: "PDF", warning: "PDF content pass could not index file" },
  ])(
    "warns and skips an unreadable $sourceKind while indexing healthy files",
    async ({ fileName, warning }) => {
      const { vaultPath, search } = await createVaultToIndex()
      const filePath = join(vaultPath, fileName)
      await writeFile(filePath, "brokenquartz")
      const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
      const readSpy = vi.mocked(readFile).mockImplementation(async (requestedPath, options) => {
        if (requestedPath === filePath) throw new Error("controlled read failure")
        return actualFs.readFile(requestedPath, options)
      })
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => {
        readSpy.mockRestore()
        warnSpy.mockRestore()
      })
      const update = await search.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor: createInProcessPdfExtractor(vaultPath),
          maxFileBytes: 10_000_000,
        },
        logger,
      )
      await update.embedding
      await update.pdfPass

      expect(update.count).toBe(1)
      // A note is read as UTF-8 text; a canvas and a PDF are read as bytes
      expect(readSpy).toHaveBeenCalledWith(filePath, ...(fileName.endsWith(".md") ? ["utf8"] : []))
      expect(warnSpy).toHaveBeenCalledExactlyOnceWith(warning, {
        path: fileName,
        error: "[Error]: controlled read failure",
      })
      expect(
        (await search.hybridSearch({ query: "healthyamber" }, logger)).results.map(
          (entry) => entry.path,
        ),
      ).toEqual(["healthy.md"])
      expect((await search.hybridSearch({ query: "brokenquartz" }, logger)).results).toEqual([])
    },
  )

  it.each([
    { label: "HTML page", fileName: "broken.html" },
    { label: "script", fileName: "broken.py" },
  ])("warns and skips an unreadable $label while indexing healthy files", async ({ fileName }) => {
    const { vaultPath, search } = await createVaultToIndex()
    const filePath = join(vaultPath, fileName)
    await writeFile(filePath, "brokenquartz")
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    const readSpy = vi.mocked(readFile).mockImplementation(async (requestedPath, options) => {
      if (requestedPath === filePath) throw new Error("controlled read failure")
      return actualFs.readFile(requestedPath, options)
    })
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => {
      readSpy.mockRestore()
      warnSpy.mockRestore()
    })
    const update = await search.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await update.embedding
    await update.pdfPass

    expect(update.count).toBe(1)
    // Read as bytes, so the strict UTF-8 check sees them
    expect(readSpy).toHaveBeenCalledWith(filePath)
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped unreadable file", {
      path: fileName,
      error: "[Error]: controlled read failure",
    })
    expect(
      (await search.hybridSearch({ query: "healthyamber" }, logger)).results.map(
        (entry) => entry.path,
      ),
    ).toEqual(["healthy.md"])
    expect((await search.hybridSearch({ query: "brokenquartz" }, logger)).results).toEqual([])
  })

  it("warns and skips a page whose text fails to decode, and indexes the other pages", async () => {
    const { vaultPath, search } = await createVaultToIndex()
    await writeFile(join(vaultPath, "huge.html"), "<p>brokenquartz</p>")
    await writeFile(join(vaultPath, "plain.html"), "<p>plainopal</p>")
    const actualDecoder = await vi.importActual<
      typeof import("../../../utils/decode-text-buffer.js")
    >("../../../utils/decode-text-buffer.js")
    // Stands in for the error V8 throws on text past its string length limit,
    // which a test cannot allocate
    const decodeSpy = vi.mocked(decodeTextBuffer).mockImplementation((buffer) => {
      if (Buffer.from(buffer).toString("utf8") === "<p>brokenquartz</p>") {
        throw new Error("controlled decode failure")
      }
      return actualDecoder.decodeTextBuffer(buffer)
    })
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => {
      decodeSpy.mockRestore()
      warnSpy.mockRestore()
    })
    const update = await search.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await update.embedding
    await update.pdfPass

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped unreadable file", {
      path: "huge.html",
      error: "[Error]: controlled decode failure",
    })
    expect(await hybridSearchPaths(search, "plainopal")).toEqual(["plain.html"])
    expect(await hybridSearchPaths(search, "brokenquartz")).toEqual([])
    expect(await hybridSearchPaths(search, "healthyamber")).toEqual(["healthy.md"])
  })

  it("contains a startup PDF extraction failure and indexes its next valid extraction", async () => {
    const { vaultPath, search } = await createVaultToIndex()
    await writeFile(join(vaultPath, "broken.pdf"), "controlled bytes")
    // A wrapped error, so the log must carry the cause as well as the wrapper
    const extractSpy = vi
      .mocked(extractPdfText)
      .mockRejectedValueOnce(
        new Error("PDF reader could not start", { cause: new Error("controlled PDF failure") }),
      )
      .mockResolvedValueOnce({ text: "recoveredopal", totalPages: 1 })
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => {
      extractSpy.mockRestore()
      warnSpy.mockRestore()
    })
    const update = await search.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await update.embedding
    await update.pdfPass
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("PDF content pass could not index file", {
      path: "broken.pdf",
      error: "[Error]: PDF reader could not start",
      cause: "[Error]: controlled PDF failure",
    })
    expect(
      (await search.hybridSearch({ query: "healthyamber" }, logger)).results.map(
        (entry) => entry.path,
      ),
    ).toEqual(["healthy.md"])
    expect((await search.hybridSearch({ query: "recoveredopal" }, logger)).results).toEqual([])
    const recovered = await search.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await recovered.embedding
    await recovered.pdfPass
    expect(
      (await search.hybridSearch({ query: "recoveredopal" }, logger)).results.map(
        (entry) => entry.path,
      ),
    ).toEqual(["broken.pdf"])
    expect(extractSpy).toHaveBeenCalledTimes(2)
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })
})

describe("updateFromVault", () => {
  let vaultDir: string

  beforeEach(async () => {
    vaultDir = await mkdtemp(join(tmpdir(), "vault-idx-test-"))
    await mkdir(join(vaultDir, "About Me"), { recursive: true })
    await mkdir(join(vaultDir, ".obsidian"), { recursive: true })
    await writeFile(join(vaultDir, "About Me/Principles.md"), NOTE_WITH_FRONTMATTER, "utf8")
    await writeFile(join(vaultDir, "root.md"), NOTE_MINIMAL, "utf8")
    await writeFile(join(vaultDir, ".obsidian/config.md"), "hidden\n", "utf8")
  })

  afterEach(async () => {
    await rm(vaultDir, { recursive: true })
  })

  it("indexes all visible .md files", async () => {
    const { count } = await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    expect(count).toBe(2)
  })

  it("skips hidden directories", async () => {
    const { count: indexedCount } = await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    expect(indexedCount).toBe(2)
    const hidden = index.fullTextSearch({ query: "hidden" }, logger)
    expect(hidden).toEqual([])
  })

  it("clears the rows of files the vault no longer holds", async () => {
    index.upsertNote(
      withBodyTags({
        filePath: "stale.md",
        rawContent: "stale content\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    const results = index.fullTextSearch({ query: "stale" }, logger)
    expect(results).toEqual([])
  })

  it("makes indexed notes searchable", async () => {
    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    const results = index.fullTextSearch({ query: "burnout" }, logger)
    expect(results.map((result) => result.path)).toEqual(["About Me/Principles.md"])
  })

  it("indexes a note whose block is not valid YAML from its body, counts it, and warns once", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())
    await writeFile(
      join(vaultDir, "broken.md"),
      "---\ntitle: [unclosed\n---\nbroken body text, see [[root]]\n",
      "utf8",
    )

    const { count } = await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    // Two fixture notes from beforeEach plus this one: a skipped note would leave 2
    expect(count).toBe(3)
    // Indexing the note's rows and links emits one warning for its unreadable block.
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      "indexed note without its unreadable properties block",
      {
        path: "broken.md",
        error:
          "[Error]: properties block is not valid YAML at line 2, column 17: Flow sequence in block collection must be sufficiently indented and end with a ]",
      },
    )
    const brokenHits = index.fullTextSearch({ query: "broken" }, logger)
    expect(brokenHits.map((result) => [result.path, result.title])).toEqual([
      ["broken.md", "broken"],
    ])
    expect(
      index.getBacklinks({ path: "root.md" }, logger).map((backlink) => backlink.path),
    ).toEqual(["broken.md"])
  })

  it("skips a note whose index write fails, warns, and indexes the rest", async () => {
    const taskInsertPoison = installStatementPoison("INSERT INTO tasks")
    const poisonedIndex = createSearchIndex(":memory:")
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())
    // The only fixture note with a task, so the poisoned statement fires for it alone
    await writeFile(join(vaultDir, "tasked.md"), "tasked body text\n\n- [ ] A task\n", "utf8")

    taskInsertPoison.arm()
    const { count } = await poisonedIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    taskInsertPoison.disarm()

    expect(count).toBe(2)
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      "skipped note that failed to index during startup indexing",
      { path: "tasked.md", error: `[Error]: ${taskInsertPoison.message}` },
    )
    expect(poisonedIndex.fullTextSearch({ query: "tasked" }, logger)).toEqual([])
    const healthyHits = poisonedIndex.fullTextSearch({ query: "burnout" }, logger)
    expect(healthyHits.map((result) => result.path)).toEqual(["About Me/Principles.md"])
  })

  it("does not report a note with an unreadable block as indexed when its index write fails", async () => {
    const taskInsertPoison = installStatementPoison("INSERT INTO tasks")
    const poisonedIndex = createSearchIndex(":memory:")
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())
    // The only fixture note with a task, so the poisoned statement fires for it alone
    await writeFile(
      join(vaultDir, "tasked.md"),
      "---\ntitle: [unclosed\n---\ntasked body text\n\n- [ ] A task\n",
      "utf8",
    )

    taskInsertPoison.arm()
    const { count } = await poisonedIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    taskInsertPoison.disarm()

    expect(count).toBe(2)
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      "skipped note that failed to index during startup indexing",
      { path: "tasked.md", error: `[Error]: ${taskInsertPoison.message}` },
    )
  })

  it("indexes nothing of a note whose links fail partway, and the other notes whole", async () => {
    const dbDir = await mkdtemp(join(tmpdir(), "update-partial-links-"))
    onTestFinished(() => rm(dbDir, { recursive: true, force: true }))
    const dbPath = join(dbDir, "index.db")
    const linkFailureIndex = createSearchIndex(dbPath)
    // The trigger fails the second link only, after the first one is inserted
    const database = new Database(dbPath)
    database.exec(
      "CREATE TRIGGER fail_beta_link BEFORE INSERT ON links WHEN NEW.target = 'beta' BEGIN SELECT RAISE(ABORT, 'injected link failure'); END",
    )
    onTestFinished(() => {
      database.close()
    })
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())
    await writeFile(join(vaultDir, "linker.md"), "See [[alpha]], then [[beta]].\n", "utf8")

    const { count } = await linkFailureIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    expect(count).toBe(2)
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      "skipped note that failed to index during startup indexing",
      { path: "linker.md", error: "[SqliteError]: injected link failure" },
    )
    expect(database.prepare("SELECT path FROM notes ORDER BY path").pluck().all()).toEqual([
      "About Me/Principles.md",
      "root.md",
    ])
    expect(linkFailureIndex.fullTextSearch({ query: "alpha" }, logger)).toEqual([])
    expect(
      linkFailureIndex.getOutgoingLinks(
        { path: "linker.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([])
  })

  it("keeps the memory entries and vectors of a note that fails to index but is still on disk", async () => {
    const taskInsertPoison = installStatementPoison("INSERT INTO tasks")
    const dbDir = await mkdtemp(join(tmpdir(), "update-keep-failed-"))
    onTestFinished(() => rm(dbDir, { recursive: true, force: true }))
    const dbPath = join(dbDir, "index.db")
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.1)),
      embedPassages: vi.fn().mockImplementation((texts: string[]) => {
        return Promise.resolve(texts.map(() => new Float32Array(384).fill(0.1)))
      }),
    }
    const memoryIndex = createSearchIndex(dbPath, embedder, undefined, { memoryDir: "About Me" })
    const inspect = new Database(dbPath, { readonly: true })
    sqliteVec.load(inspect)
    onTestFinished(() => {
      inspect.close()
    })
    const selectStoredRows = () => ({
      entries: inspect.prepare("SELECT file, entry_date, entry_text FROM memory_entries").all(),
      noteChunks: inspect
        .prepare<[], { note_path: string; chunk_index: number; chunk_text: string }>(
          "SELECT note_path, chunk_index, chunk_text FROM note_chunks ORDER BY note_path",
        )
        .all(),
      noteVectors: countRow(inspect.prepare("SELECT COUNT(*) AS count FROM note_vectors").get())
        .count,
      entryVectors: countRow(
        inspect.prepare("SELECT COUNT(*) AS count FROM memory_entry_vectors").get(),
      ).count,
    })
    // The only fixture note with a task, so the poisoned statement fires for it alone
    await writeFile(
      join(vaultDir, "About Me/Opinions.md"),
      "# Opinions\n\n## Code patterns (newest first)\n\n- **2026-08-01**: Named over positional.\n\n## Follow-ups\n\n- [ ] Revisit naming\n",
      "utf8",
    )
    const firstBuild = await memoryIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await firstBuild.embedding
    await firstBuild.pdfPass
    const rowsAfterFirstBuild = selectStoredRows()
    // The first build stored rows for the note, so keeping them below is not vacuous.
    // Chunks are checked by path only, because their text is the chunker's concern.
    expect(rowsAfterFirstBuild).toMatchObject({
      entries: [
        {
          file: "Opinions",
          entry_date: "2026-08-01",
          entry_text: "- **2026-08-01**: Named over positional.",
        },
      ],
      noteVectors: 3,
      entryVectors: 1,
    })
    expect(rowsAfterFirstBuild.noteChunks.map((chunk) => chunk.note_path)).toEqual([
      "About Me/Opinions.md",
      "About Me/Principles.md",
      "root.md",
    ])

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())
    taskInsertPoison.arm()
    const secondBuild = await memoryIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    taskInsertPoison.disarm()
    await secondBuild.embedding
    await secondBuild.pdfPass

    // The warning and the empty search prove the second build skipped the note
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      "skipped note that failed to index during startup indexing",
      { path: "About Me/Opinions.md", error: `[Error]: ${taskInsertPoison.message}` },
    )
    expect(memoryIndex.fullTextSearch({ query: "positional" }, logger)).toEqual([])
    // A note still on disk is not treated as deleted; its rows wait for the next good index
    expect(selectStoredRows()).toEqual(rowsAfterFirstBuild)
  })

  it.each([
    { label: "a list", content: "---\n- a\n- b\n---\nquokka body text\n" },
    { label: "a single value", content: "---\nJust a paragraph.\n---\nquokka body text\n" },
    { label: "an explicitly tagged value", content: "---\nstatus: !done\n---\nquokka body text\n" },
  ])("indexes a note whose properties block holds $label", async ({ content }) => {
    await writeFile(join(vaultDir, "kept.md"), content, "utf8")

    const { count } = await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    // Two fixture notes from beforeEach plus this one: a skipped note would leave 2
    expect(count).toBe(3)
    const bodyHits = index.fullTextSearch({ query: "quokka" }, logger).map((result) => result.path)
    expect(bodyHits).toEqual(["kept.md"])
  })

  it("indexes a note opening with Multi Column plugin syntax as plain content", async () => {
    await writeFile(
      join(vaultDir, "multi-column.md"),
      "--- start-multi-column: ExampleRegion1\ncolumn snippet text\n\n--- end-multi-column\n",
      "utf8",
    )
    const { count } = await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    expect(count).toBe(3)
    // The plugin line stays in the indexed content — it would vanish if
    // it were parsed as frontmatter
    const firstLineHits = index
      .fullTextSearch({ query: "ExampleRegion1" }, logger)
      .map((result) => result.path)
    expect(firstLineHits).toEqual(["multi-column.md"])
    const propertyHits = index.searchByProperty(
      { key: "start-multi-column", value: "ExampleRegion1" },
      logger,
    )
    expect(propertyHits).toEqual([])
  })

  it("resolves a link into a note whose block is not valid YAML", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())
    const brokenContent = "---\ntitle: [unclosed\n---\nbroken body text\n"
    await writeFile(join(vaultDir, "broken.md"), brokenContent, "utf8")
    await writeFile(join(vaultDir, "linker.md"), "# Linker\n\nSee [[broken]].\n", "utf8")
    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    // The note is in the notes table, so the link resolves to it; the title
    // is the file name because the block's title was not read
    expect(
      index.getOutgoingLinks(
        { path: "linker.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "broken.md",
        title: "broken",
        exists: true,
        kind: "note",
        bytes: Buffer.byteLength(brokenContent),
        daily_note_forward_ref: false,
      },
    ])
  })

  it("resolves a frontmatter wikilink whose target is indexed later (forward reference)", async () => {
    // related: points to a note that sorts after the source, so the source is
    // indexed first; the start must still resolve it. The body has
    // no link to z-target, so only frontmatter extraction can produce the edge.
    await writeFile(
      join(vaultDir, "a-source.md"),
      '---\ntitle: Source\nrelated: ["[[z-target]]"]\n---\n\n# Source\n\nProse only.\n',
      "utf8",
    )
    await writeFile(join(vaultDir, "z-target.md"), "# Z Target\n\nBody.\n", "utf8")
    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    const backlinks = index.getBacklinks({ path: "z-target.md" }, logger)
    expect(backlinks.map((backlink) => backlink.path)).toEqual(["a-source.md"])
  })

  it("does not count extensionless wikilinks to non-md files as broken", async () => {
    await writeFile(
      join(vaultDir, "source.md"),
      "# Source\n\nSee [[Trip Route]] and [[missing-note]].\n",
      "utf8",
    )
    await writeFile(join(vaultDir, "Trip Route.canvas"), "{}", "utf8")
    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "Trip Route.canvas",
        title: null,
        exists: true,
        kind: "file",
        bytes: 2,
        daily_note_forward_ref: false,
      },
      {
        path: "missing-note",
        title: null,
        exists: false,
        kind: "note",
        bytes: null,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })

  it("resolves markdown-style file embeds when a start reads the whole vault", async () => {
    await writeFile(
      join(vaultDir, "source.md"),
      "# Source\n\n![p](photo.png) and [[genuinely-missing]].\n",
      "utf8",
    )
    await writeFile(join(vaultDir, "photo.png"), "png-bytes", "utf8")
    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    // Results order by target, so "genuinely-missing" sorts first.
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "genuinely-missing",
        title: null,
        exists: false,
        kind: "note",
        bytes: null,
        daily_note_forward_ref: false,
      },
      {
        path: "photo.png",
        title: null,
        exists: true,
        kind: "file",
        bytes: 9,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })

  it("resolves extensionless wikilinks to non-md files by basename", async () => {
    await mkdir(join(vaultDir, "canvases"), { recursive: true })
    await writeFile(
      join(vaultDir, "source.md"),
      "# Source\n\nSee [[Dashboard]] and [[genuinely-missing]].\n",
      "utf8",
    )
    await writeFile(join(vaultDir, "canvases/Dashboard.canvas"), "{}", "utf8")
    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "canvases/Dashboard.canvas",
        title: null,
        exists: true,
        kind: "file",
        bytes: 2,
        daily_note_forward_ref: false,
      },
      {
        path: "genuinely-missing",
        title: null,
        exists: false,
        kind: "note",
        bytes: null,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })

  it("resolves extensionless wikilinks to non-md files by exact path", async () => {
    await mkdir(join(vaultDir, "views"), { recursive: true })
    await writeFile(
      join(vaultDir, "source.md"),
      "# Source\n\nSee [[views/Inventory]] and [[genuinely-missing]].\n",
      "utf8",
    )
    await writeFile(join(vaultDir, "views/Inventory.base"), "filters: []\n", "utf8")
    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "genuinely-missing",
        title: null,
        exists: false,
        kind: "note",
        bytes: null,
        daily_note_forward_ref: false,
      },
      {
        path: "views/Inventory.base",
        title: null,
        exists: true,
        kind: "file",
        bytes: 12,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })

  it("does not match a folder-qualified target against a same-named file in a different folder", async () => {
    await mkdir(join(vaultDir, "other"), { recursive: true })
    await writeFile(join(vaultDir, "source.md"), "# Source\n\nSee [[views/Inventory]].\n", "utf8")
    await writeFile(join(vaultDir, "other/Inventory.canvas"), "{}", "utf8")
    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    const outgoing = index.getOutgoingLinks(
      { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
      logger,
    )
    expect(outgoing.map((link) => link.path)).toEqual(["views/Inventory"])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })

  it("matches a _ in a link target only to a _ in a file path", async () => {
    await mkdir(join(vaultDir, "foo/aXb"), { recursive: true })
    await writeFile(join(vaultDir, "source.md"), "# Source\n\nSee [[a_b/c]].\n", "utf8")
    await writeFile(join(vaultDir, "foo/aXb/c.canvas"), "{}", "utf8")
    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })

  it("resolves extensionless wikilinks to non-md files by relative path", async () => {
    await mkdir(join(vaultDir, "sub"), { recursive: true })
    await writeFile(
      join(vaultDir, "sub/source.md"),
      "# Source\n\nSee [[../Route]] and [[genuinely-missing]].\n",
      "utf8",
    )
    await writeFile(join(vaultDir, "Route.canvas"), "{}", "utf8")
    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    expect(
      index.getOutgoingLinks(
        { path: "sub/source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "Route.canvas",
        title: null,
        exists: true,
        kind: "file",
        bytes: 2,
        daily_note_forward_ref: false,
      },
      {
        path: "genuinely-missing",
        title: null,
        exists: false,
        kind: "note",
        bytes: null,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })

  it("skips non-md files in hidden directories", async () => {
    await writeFile(join(vaultDir, "source.md"), "# Source\n\nSee [[config]].\n", "utf8")
    await writeFile(join(vaultDir, ".obsidian/config.json"), "{}", "utf8")
    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })

  it("resolves explicit-extension wikilinks against the non-md file index", async () => {
    await writeFile(
      join(vaultDir, "source.md"),
      "# Source\n\n![[photo.png]] and [[genuinely-missing]].\n",
      "utf8",
    )
    await writeFile(join(vaultDir, "photo.png"), "binary", "utf8")
    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "genuinely-missing",
        title: null,
        exists: false,
        kind: "note",
        bytes: null,
        daily_note_forward_ref: false,
      },
      {
        path: "photo.png",
        title: null,
        exists: true,
        kind: "file",
        bytes: 6,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })

  it("resolves an extensionless target to a note when both note and non-md file share the same base name", async () => {
    await writeFile(join(vaultDir, "Report.md"), "# Report\n\nNote content.\n", "utf8")
    await writeFile(join(vaultDir, "Report.pdf"), "binary", "utf8")
    await writeFile(join(vaultDir, "source.md"), "# Source\n\nSee [[Report]].\n", "utf8")
    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "Report.md",
        title: "Report",
        exists: true,
        kind: "note",
        bytes: 24,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(0)
  })

  it("resolves a file link whose name differs from the file only in letter case", async () => {
    await mkdir(join(vaultDir, "photos"), { recursive: true })
    await writeFile(join(vaultDir, "source.md"), "# Source\n\n![[sunset.png]]\n", "utf8")
    await writeFile(join(vaultDir, "photos", "Sunset.png"), "binary", "utf8")
    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "photos/Sunset.png",
        title: null,
        exists: true,
        kind: "file",
        bytes: 6,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(0)
  })

  it("indexes a symlinked .md file", async () => {
    await mkdir(join(vaultDir, "real"), { recursive: true })
    await writeFile(
      join(vaultDir, "real/original.md"),
      "# Original\n\nSymlink target content.\n",
      "utf8",
    )
    await symlink("real/original.md", join(vaultDir, "linked.md"))

    const { count } = await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    expect(count).toBe(4)

    const results = index.fullTextSearch({ query: "symlink target content" }, logger)
    const paths = results.map((result) => result.path).toSorted()
    expect(paths).toEqual(["linked.md", "real/original.md"])
  })

  it("indexes a symlinked non-.md file for link resolution", async () => {
    await mkdir(join(vaultDir, "boards"), { recursive: true })
    await writeFile(join(vaultDir, "boards/real-board.canvas"), "{}", "utf8")
    await symlink("boards/real-board.canvas", join(vaultDir, "Board.canvas"))
    await writeFile(join(vaultDir, "source.md"), "# Source\n\nSee [[Board]].\n", "utf8")

    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    const outgoing = index.getOutgoingLinks(
      { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
      logger,
    )
    expect(outgoing).toEqual([
      {
        path: "Board.canvas",
        title: null,
        exists: true,
        kind: "file",
        bytes: 2,
        daily_note_forward_ref: false,
      },
    ])
  })

  it("indexes a symlink whose target is outside the vault root", async () => {
    // Obsidian supports symlinks to files outside the vault (e.g. repo files
    // symlinked into the vault for browsing), so vault-cortex follows suit
    const outsideDir = await mkdtemp(join(tmpdir(), "vault-outside-"))
    onTestFinished(async () => rm(outsideDir, { recursive: true }))
    await writeFile(join(outsideDir, "external.md"), "# External\n\nExternal content.\n", "utf8")
    await symlink(join(outsideDir, "external.md"), join(vaultDir, "linked-external.md"))

    const { count } = await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    expect(count).toBe(3)

    const results = index.fullTextSearch({ query: "external content" }, logger)
    expect(results.map((result) => result.path)).toEqual(["linked-external.md"])
  })

  it("skips a broken symlink without crashing the start", async () => {
    // A valid internal symlink proves the system indexes symlinks —
    // without it, the test passes trivially even if all symlinks are ignored
    await symlink("root.md", join(vaultDir, "valid-link.md"))
    await symlink("nonexistent/target.md", join(vaultDir, "broken.md"))

    const { count } = await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    expect(count).toBe(3) // 2 baseline + valid-link.md (broken.md filtered)

    const results = index.fullTextSearch({ query: "burnout" }, logger)
    expect(results.map((result) => result.path)).toEqual(["About Me/Principles.md"])
  })

  it("skips a symlink whose target is a directory, not a file", async () => {
    // A valid internal symlink proves the system indexes symlinks —
    // without it, the test passes trivially even if all symlinks are ignored
    await symlink("root.md", join(vaultDir, "valid-link.md"))
    await mkdir(join(vaultDir, "realdir"), { recursive: true })
    await writeFile(join(vaultDir, "realdir/inner.md"), "inner\n", "utf8")
    await symlink(join(vaultDir, "realdir"), join(vaultDir, "dirlink.md"))

    const { count } = await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    expect(count).toBe(4) // 2 baseline + valid-link.md + inner.md (dirlink.md filtered)

    const results = index.fullTextSearch({ query: "inner" }, logger)
    expect(results.map((result) => result.path)).toEqual(["realdir/inner.md"])
  })

  it("indexes each note once when a symlink points back at the vault root", async () => {
    await mkdir(join(vaultDir, "projects"), { recursive: true })
    await writeFile(join(vaultDir, "projects/looped.md"), "looped note\n", "utf8")
    await symlink("..", join(vaultDir, "projects/loop"))

    const { count } = await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    expect(count).toBe(3) // 2 baseline + looped.md

    const results = index.fullTextSearch({ query: "looped" }, logger)
    expect(results.map((result) => result.path)).toEqual(["projects/looped.md"])
  })
})

// ── Link query methods ───────────────────────────────────────────

describe("getBacklinks", () => {
  beforeEach(() => {
    // hub links to spoke-a and spoke-b; spoke-a links back to hub.
    // upsertNote re-resolves stale targets, so ordering doesn't matter.
    index.upsertNote(
      withBodyTags({
        filePath: "hub.md",
        rawContent: "# Hub\n\nLinks to [[spoke-a]] and [[spoke-b]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "spoke-a.md",
        rawContent: "# Spoke A\n\nLinks back to [[hub]].\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "spoke-b.md",
        rawContent: "# Spoke B\n\nNo backlink.\n",
        fileStat: testStat(3000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "island.md",
        rawContent: "# Island\n\nNo links at all.\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
  })

  it("finds notes linking to the target", () => {
    const backlinks = index.getBacklinks({ path: "spoke-a.md" }, logger)
    expect(backlinks.map((backlink) => backlink.path)).toEqual(["hub.md"])
  })

  it("finds backlinks from notes that link to the target", () => {
    const backlinks = index.getBacklinks({ path: "hub.md" }, logger)
    expect(backlinks.map((backlink) => backlink.path)).toEqual(["spoke-a.md"])
  })

  it("returns empty for notes with no backlinks", () => {
    const backlinks = index.getBacklinks({ path: "island.md" }, logger)
    expect(backlinks).toEqual([])
  })

  it("includes title in results", () => {
    const backlinks = index.getBacklinks({ path: "spoke-a.md" }, logger)
    expect(backlinks).toEqual([{ path: "hub.md", title: "hub", bytes: 100 }])
  })

  it("includes bytes in results", () => {
    const backlinks = index.getBacklinks({ path: "spoke-a.md" }, logger)
    expect(backlinks).toEqual([{ path: "hub.md", title: "hub", bytes: 100 }])
  })
})

describe("getOutgoingLinks", () => {
  beforeEach(() => {
    // source links to target-exists (will be resolved) and NonExistent (unresolved)
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n[[target-exists]] and [[NonExistent]].\n",
        fileStat: testStat(1000, 11),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "target-exists.md",
        rawContent: "---\ntitle: Target\n---\n\n# Target\n\nBody.\n",
        fileStat: testStat(2000, 222),
      }),
      logger,
    )
  })

  it("returns a resolved link with its title and bytes, and an unresolved one as a broken note", () => {
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "NonExistent",
        title: null,
        exists: false,
        kind: "note",
        bytes: null,
        daily_note_forward_ref: false,
      },
      {
        path: "target-exists.md",
        title: "Target",
        exists: true,
        kind: "note",
        bytes: 222,
        daily_note_forward_ref: false,
      },
    ])
  })

  it.each(["Daily Notes", "Daily Notes/", "Daily Notes///"])(
    "flags daily note forward-refs with folder %s",
    (dailyNotesFolder) => {
      index.upsertNote(
        withBodyTags({
          filePath: "Daily Notes/2026-06-24.md",
          rawContent: "# 2026-06-24\n\n[[Daily Notes/2026-06-25|Tomorrow >>]] and [[missing]].\n",
          fileStat: testStat(1000),
        }),
        logger,
      )

      const links = index.getOutgoingLinks(
        {
          path: "Daily Notes/2026-06-24.md",
          dailyNotesFolder,
          dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT,
        },
        logger,
      )
      expect(links).toEqual([
        {
          path: "Daily Notes/2026-06-25",
          title: null,
          exists: false,
          kind: "note",
          bytes: null,
          daily_note_forward_ref: true,
        },
        {
          path: "missing",
          title: null,
          exists: false,
          kind: "note",
          bytes: null,
          daily_note_forward_ref: false,
        },
      ])
    },
  )

  /** A broken outgoing link, flagged or not as a daily-note forward ref. */
  const brokenLink = (path: string, dailyNoteForwardRef: boolean): OutgoingLinkEntry => ({
    path,
    title: null,
    exists: false,
    kind: "note",
    bytes: null,
    daily_note_forward_ref: dailyNoteForwardRef,
  })

  const upsertPlanLinkingTo = (rawContent: string): void => {
    index.upsertNote(
      withBodyTags({ filePath: "plan.md", rawContent, fileStat: testStat(1000) }),
      logger,
    )
  }

  it("flags a bare date link in the daily-note format beside a daily folder", () => {
    upsertPlanLinkingTo("[[2026-10-07]] and [[missing]]")

    expect(
      index.getOutgoingLinks(
        {
          path: "plan.md",
          dailyNotesFolder: "Daily Notes",
          dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT,
        },
        logger,
      ),
    ).toEqual([brokenLink("2026-10-07", true), brokenLink("missing", false)])
  })

  it("flags a markdown link to a bare date with its .md extension", () => {
    upsertPlanLinkingTo("[next](2026-10-07.md) and [[missing]]")

    expect(
      index.getOutgoingLinks(
        {
          path: "plan.md",
          dailyNotesFolder: "Daily Notes",
          dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT,
        },
        logger,
      ),
    ).toEqual([brokenLink("2026-10-07.md", true), brokenLink("missing", false)])
  })

  it("flags a link into the daily folder written in another letter case", () => {
    // Neither the setting's spelling nor its lowercase form, so both sides must fold
    upsertPlanLinkingTo("[[DAILY NOTES/2026-10-07]] and [[Dailies/2026-10-07]]")

    expect(
      index.getOutgoingLinks(
        {
          path: "plan.md",
          dailyNotesFolder: "Daily Notes",
          dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT,
        },
        logger,
      ),
    ).toEqual([brokenLink("DAILY NOTES/2026-10-07", true), brokenLink("Dailies/2026-10-07", false)])
  })

  it("does not flag a date link inside a folder other than the daily folder", () => {
    upsertPlanLinkingTo("[[Meetings/2026-10-07]] and [[2026-10-08]]")

    expect(
      index.getOutgoingLinks(
        {
          path: "plan.md",
          dailyNotesFolder: "Daily Notes",
          dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT,
        },
        logger,
      ),
    ).toEqual([brokenLink("2026-10-08", true), brokenLink("Meetings/2026-10-07", false)])
  })

  it("flags a bare date link when the daily folder setting is the vault root or blank", () => {
    upsertPlanLinkingTo("[[2026-10-07]] and [[missing]]")

    expect(
      index.getOutgoingLinks(
        { path: "plan.md", dailyNotesFolder: null, dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([brokenLink("2026-10-07", true), brokenLink("missing", false)])
  })

  it("flags only the bare dates written in the vault's daily-note format", () => {
    upsertPlanLinkingTo("[[07.10.2026]] and [[2026-10-07]]")

    expect(
      index.getOutgoingLinks(
        { path: "plan.md", dailyNotesFolder: "Daily Notes", dailyNotesFormat: "DD.MM.YYYY" },
        logger,
      ),
    ).toEqual([brokenLink("07.10.2026", true), brokenLink("2026-10-07", false)])
  })

  it("does not flag a bare date link whose daily note exists", () => {
    index.upsertNote(
      withBodyTags({ filePath: "2026-10-07.md", rawContent: "# Day\n", fileStat: testStat(1000) }),
      logger,
    )
    upsertPlanLinkingTo("[[2026-10-07]] and [[missing]]")

    expect(
      index.getOutgoingLinks(
        {
          path: "plan.md",
          dailyNotesFolder: "Daily Notes",
          dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT,
        },
        logger,
      ),
    ).toEqual([
      {
        path: "2026-10-07.md",
        title: "2026-10-07",
        exists: true,
        kind: "note",
        bytes: 100,
        daily_note_forward_ref: false,
      },
      brokenLink("missing", false),
    ])
  })

  it("flags no bare name, but still the daily folder, when the format's file name is not a whole date", () => {
    // The file name is only the day of the month, so "07" could be any month's note
    upsertPlanLinkingTo("[[07]] and [[Daily Notes/2026/10/08]]")

    expect(
      index.getOutgoingLinks(
        { path: "plan.md", dailyNotesFolder: "Daily Notes", dailyNotesFormat: "YYYY/MM/DD" },
        logger,
      ),
    ).toEqual([brokenLink("07", false), brokenLink("Daily Notes/2026/10/08", true)])
  })

  it("returns empty for notes with no outgoing links", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "lonely.md",
        rawContent: "# Lonely\n\nNo links.\n",
        fileStat: testStat(3000),
      }),
      logger,
    )
    const links = index.getOutgoingLinks(
      { path: "lonely.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
      logger,
    )
    expect(links).toEqual([])
  })
})

describe("findOrphans", () => {
  beforeEach(() => {
    index.upsertNote(
      withBodyTags({
        filePath: "hub.md",
        rawContent: "# Hub\n\n[[connected]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "connected.md",
        rawContent: "# Connected\n\nBody.\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/orphan.md",
        rawContent:
          "---\ntitle: Orphan\ntype: project\ntags: [project]\n---\n\n# Orphan\n\nNobody links here.\n",
        fileStat: testStat(3000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "Daily Notes/2026-05-13.md",
        rawContent: "---\ntitle: 2026-05-13\n---\n\n# Daily\n",
        fileStat: testStat(4000),
      }),
      logger,
    )
  })

  it("finds notes with no incoming links", () => {
    const orphans = index.findOrphans({}, logger)
    expect(orphans.map((orphan) => orphan.path)).toEqual([
      "Daily Notes/2026-05-13.md",
      "Projects/orphan.md",
      "hub.md",
    ])
  })

  it("translates oversized exclusions while retaining and logging the SQLite diagnostic", () => {
    const queryIndex = createSearchIndex(":memory:")
    const requestLogger = { ...logger, warn: vi.fn() }
    const excludeFolders = Array.from({ length: 1000 }, (_, folderIndex) => `Folder${folderIndex}`)
    const queryError = (() => {
      try {
        queryIndex.findOrphans({ excludeFolders }, requestLogger)
      } catch (error) {
        return error
      }
      throw new Error("expected the orphan query to fail")
    })()

    if (!(queryError instanceof Error) || !(queryError.cause instanceof Database.SqliteError)) {
      throw new Error("expected a domain error with the original SQLite cause")
    }
    expect({
      message: queryError.message,
      causeName: queryError.cause.name,
      causeCode: queryError.cause.code,
      causeMessage: queryError.cause.message,
    }).toEqual({
      message: "too many excluded folders",
      causeName: "SqliteError",
      causeCode: "SQLITE_ERROR",
      causeMessage: "Expression tree is too large (maximum depth 1000)",
    })
    expect(requestLogger.warn).toHaveBeenCalledTimes(1)
    expect(requestLogger.warn).toHaveBeenCalledWith("orphan exclusion query capacity exceeded", {
      excludedFolderCount: 1000,
      error: "[SqliteError]: Expression tree is too large (maximum depth 1000)",
    })
  })

  it("accepts up to 994 excluded folders and refuses 995", () => {
    const queryIndex = createSearchIndex(":memory:")
    const createExcludeFolders = (count: number): string[] => {
      return Array.from({ length: count }, (_, folderIndex) => `Folder${folderIndex}`)
    }
    const largestAccepted = createExcludeFolders(994)
    const oneTooMany = createExcludeFolders(995)

    expect(queryIndex.findOrphans({ excludeFolders: largestAccepted }, logger)).toEqual([])
    expect(() => {
      queryIndex.findOrphans({ excludeFolders: oneTooMany }, logger)
    }).toThrow(new Error("too many excluded folders"))
  })

  it("propagates unrelated SQLite query failures unchanged", () => {
    const queryIndex = createSearchIndex(":memory:")
    const requestLogger = { ...logger, warn: vi.fn() }
    const sqliteError = new Database.SqliteError("no such table: notes", "SQLITE_ERROR")
    const prepareSpy = vi.spyOn(Database.prototype, "prepare").mockImplementationOnce(() => {
      throw sqliteError
    })
    onTestFinished(() => prepareSpy.mockRestore())
    const queryError = (() => {
      try {
        queryIndex.findOrphans({}, requestLogger)
      } catch (error) {
        return error
      }
      throw new Error("expected the orphan query to fail")
    })()

    expect(queryError).toBe(sqliteError)
    expect(requestLogger.warn).not.toHaveBeenCalled()
  })

  it("excludes connected notes", () => {
    const orphans = index.findOrphans({}, logger)
    expect(orphans.map((orphan) => orphan.path)).toEqual([
      "Daily Notes/2026-05-13.md",
      "Projects/orphan.md",
      "hub.md",
    ])
  })

  it("includes all folders when no exclusions provided", () => {
    const orphans = index.findOrphans({}, logger)
    expect(orphans.map((orphan) => orphan.path)).toEqual([
      "Daily Notes/2026-05-13.md",
      "Projects/orphan.md",
      "hub.md",
    ])
  })

  it("excludes Daily Notes when passed in excludeFolders", () => {
    const orphans = index.findOrphans({ excludeFolders: ["Daily Notes"] }, logger)
    expect(orphans.map((orphan) => orphan.path)).toEqual(["Projects/orphan.md", "hub.md"])
  })

  it("strips trailing slashes from excludeFolders before matching", () => {
    const orphans = index.findOrphans({ excludeFolders: ["Daily Notes/"] }, logger)
    expect(orphans.map((orphan) => orphan.path)).toEqual(["Projects/orphan.md", "hub.md"])
  })

  it("does not exclude a sibling folder whose name starts with an excluded folder", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "ProjectsOld/old.md",
        rawContent: "# Old\n\nNobody links here either.\n",
        fileStat: testStat(5000),
      }),
      logger,
    )
    const orphans = index.findOrphans({ excludeFolders: ["Projects"] }, logger)
    expect(orphans.map((orphan) => orphan.path)).toEqual([
      "ProjectsOld/old.md",
      "Daily Notes/2026-05-13.md",
      "hub.md",
    ])
  })

  it("ignores ASCII letter case in excludeFolders", () => {
    const orphans = index.findOrphans({ excludeFolders: ["projects"] }, logger)
    expect(orphans.map((orphan) => orphan.path)).toEqual(["Daily Notes/2026-05-13.md", "hub.md"])
  })

  it("counts links from notes in an excluded folder as incoming links", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "Templates/project.md",
        rawContent: "# Template\n\nSee [[Projects/orphan]].\n",
        fileStat: testStat(5000),
      }),
      logger,
    )
    const orphans = index.findOrphans({ excludeFolders: ["Templates"] }, logger)
    // The template is left out as excluded, and its link still connects
    // Projects/orphan.md, so neither appears
    expect(orphans.map((orphan) => orphan.path)).toEqual(["Daily Notes/2026-05-13.md", "hub.md"])
  })

  it("respects limit", () => {
    const orphans = index.findOrphans({ limit: 1 }, logger)
    expect(orphans.map((orphan) => orphan.path)).toEqual(["Daily Notes/2026-05-13.md"])
  })

  it("returns NoteMetadata with all fields", () => {
    const orphans = index.findOrphans({}, logger)
    const projectOrphan = orphans.find((orphan) => orphan.path === "Projects/orphan.md")
    expect(projectOrphan).toBeDefined()
    expect(projectOrphan?.title).toBe("Orphan")
    expect(projectOrphan?.tags).toEqual(["project"])
    expect(projectOrphan?.folder).toBe("Projects")
    expect(projectOrphan?.bytes).toBe(100)
    expect(typeof projectOrphan?.modified).toBe("string")
  })

  it("treats self-linking notes as orphans", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "self-ref.md",
        rawContent: "# Self\n\nLinks to [[self-ref]].\n",
        fileStat: testStat(5000),
      }),
      logger,
    )
    const orphans = index.findOrphans({}, logger)
    expect(orphans.map((orphan) => orphan.path)).toEqual([
      "self-ref.md",
      "Daily Notes/2026-05-13.md",
      "Projects/orphan.md",
      "hub.md",
    ])
  })
})

describe("forward reference resolution", () => {
  it("resolves backlinks when target is indexed after source", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\nLinks to [[target]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "target.md",
        rawContent: "# Target\n\nBody.\n",
        fileStat: testStat(2000),
      }),
      logger,
    )

    const backlinks = index.getBacklinks({ path: "target.md" }, logger)
    expect(backlinks.map((backlink) => backlink.path)).toEqual(["source.md"])
  })

  it("re-resolves a full-path forward reference when the target is created later", () => {
    // A full-path link is stored without .md ("folder/target") while the target
    // doesn't exist yet. Frontmatter related: links are usually full-path, so
    // this is the common incremental case. Body has no link → only the
    // frontmatter edge is under test.
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent:
          '---\ntitle: Source\nrelated: ["[[folder/target]]"]\n---\n\n# Source\n\nProse only.\n',
        fileStat: testStat(1000),
      }),
      logger,
    )
    // Target absent → link stored unresolved → no backlink yet.
    expect(index.getBacklinks({ path: "folder/target.md" }, logger)).toEqual([])

    index.upsertNote(
      withBodyTags({
        filePath: "folder/target.md",
        rawContent: "# Target\n\nBody.\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    const backlinks = index.getBacklinks({ path: "folder/target.md" }, logger)
    expect(backlinks.map((backlink) => backlink.path)).toEqual(["source.md"])
  })

  it("re-resolves a relative ../ forward reference when the target is created later", () => {
    // A source-relative link is stored raw ("../Health/later") while the target
    // doesn't exist yet. Re-resolution must re-run with the link's own source so
    // the relative form upgrades, not just basename/full-path forms.
    index.upsertNote(
      withBodyTags({
        filePath: "Areas/Work/early.md",
        rawContent: "# Early\n\nLinks to [[../Health/later]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(index.getBacklinks({ path: "Areas/Health/later.md" }, logger)).toEqual([])

    index.upsertNote(
      withBodyTags({
        filePath: "Areas/Health/later.md",
        rawContent: "# Later\n\nBody.\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    const backlinks = index.getBacklinks({ path: "Areas/Health/later.md" }, logger)
    expect(backlinks).toEqual([{ path: "Areas/Work/early.md", title: "early", bytes: 100 }])
  })

  it("keeps a ../ forward reference unresolved past a same-basename note in another folder", () => {
    // A ../ target whose steps end in a folder names one path from there, so a
    // same-basename note elsewhere must neither capture the link nor evict it
    // from the unresolved set before the intended target exists.
    index.upsertNote(
      withBodyTags({
        filePath: "Areas/Work/early.md",
        rawContent: "# Early\n\nLinks to [[../Health/later]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "Health/later.md",
        rawContent: "# Decoy\n\nBody.\n",
        fileStat: testStat(1500),
      }),
      logger,
    )
    // The decoy's write swept the unresolved set; the link must not have
    // attached to it.
    expect(index.getBacklinks({ path: "Health/later.md" }, logger)).toEqual([])

    index.upsertNote(
      withBodyTags({
        filePath: "Areas/Health/later.md",
        rawContent: "# Later\n\nBody.\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    const backlinks = index.getBacklinks({ path: "Areas/Health/later.md" }, logger)
    expect(backlinks).toEqual([{ path: "Areas/Work/early.md", title: "early", bytes: 100 }])
    expect(index.getBacklinks({ path: "Health/later.md" }, logger)).toEqual([])
  })
})

describe("frontmatter links in the graph", () => {
  // Every fixture below gives the source a body with NO link to the target, so
  // the asserted edge can only come from the frontmatter wikilink — never from a
  // body link that happened to cover it.

  it("surfaces a frontmatter-only target in getOutgoingLinks", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "session.md",
        rawContent:
          '---\ntitle: Session\nrelated: ["[[task-board]]"]\n---\n\n# Session\n\nProse with no links.\n',
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "task-board.md",
        rawContent: "# Task Board\n\nBody.\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    const links = index.getOutgoingLinks(
      { path: "session.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
      logger,
    )
    expect(links).toEqual([
      {
        path: "task-board.md",
        title: "task-board",
        exists: true,
        kind: "note",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
  })

  it("surfaces a frontmatter-only source in getBacklinks", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "session.md",
        rawContent:
          '---\ntitle: Session\nrelated: ["[[task-board]]"]\n---\n\n# Session\n\nProse with no links.\n',
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "task-board.md",
        rawContent: "# Task Board\n\nBody.\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    const backlinks = index.getBacklinks({ path: "task-board.md" }, logger)
    expect(backlinks.map((backlink) => backlink.path)).toEqual(["session.md"])
  })

  it("does not flag a frontmatter-referenced note as an orphan, but still flags a truly unreferenced one", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "referencer.md",
        rawContent:
          '---\ntitle: Referencer\nrelated: ["[[referenced]]"]\n---\n\n# Referencer\n\nNo body links.\n',
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "referenced.md",
        rawContent: "# Referenced\n\nBody.\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "true-orphan.md",
        rawContent: "# True Orphan\n\nNobody links here.\n",
        fileStat: testStat(3000),
      }),
      logger,
    )
    const orphanPaths = index.findOrphans({}, logger).map((orphan) => orphan.path)
    // referenced.md is linked only from frontmatter, so it is connected and absent.
    // true-orphan.md is unreferenced, so it stays (the exclusion is selective).
    expect(orphanPaths).toEqual(["true-orphan.md", "referencer.md"])
  })

  it("counts a target linked from both body and frontmatter as a single edge", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "double.md",
        rawContent:
          '---\ntitle: Double\nrelated: ["[[shared]]"]\n---\n\n# Double\n\nAlso links [[shared]] in the body.\n',
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "shared.md",
        rawContent: "# Shared\n\nBody.\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    const backlinks = index.getBacklinks({ path: "shared.md" }, logger)
    expect(backlinks.map((backlink) => backlink.path)).toEqual(["double.md"])
  })
})

describe("relative links (path from current file)", () => {
  // Obsidian's "Path from current file" format writes links relative to the
  // linking note. note.md links up and across to a sibling folder via
  // "../Health/target"; the target is indexed first so it exists at link time.
  beforeEach(() => {
    index.upsertNote(
      withBodyTags({
        filePath: "Areas/Health/target.md",
        rawContent: "# Target\n\nBody.\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "Areas/Work/note.md",
        rawContent: "# Note\n\nLinks to [[../Health/target]].\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
  })

  it("resolves the ../ link so the target lists the source as a backlink", () => {
    const backlinks = index.getBacklinks({ path: "Areas/Health/target.md" }, logger)
    expect(backlinks).toEqual([{ path: "Areas/Work/note.md", title: "note", bytes: 100 }])
  })

  it("resolves the ../ link so the source lists the target as an outgoing link", () => {
    const outgoing = index.getOutgoingLinks(
      { path: "Areas/Work/note.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
      logger,
    )
    expect(outgoing).toEqual([
      {
        path: "Areas/Health/target.md",
        title: "target",
        exists: true,
        kind: "note",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
  })
})

describe("link-target limits", () => {
  it(
    "indexes a note holding a 1 MB link target with a '..' after a name within a child deadline, keeping only its real link",
    () => {
      const searchIndexUrl = new URL("../search-index.ts", import.meta.url).href
      const loggerUrl = new URL("../../../logger.ts", import.meta.url).href
      const output = runScriptInChild(`
        import { createSearchIndex } from ${JSON.stringify(searchIndexUrl)};
        import { logger } from ${JSON.stringify(loggerUrl)};
        const index = createSearchIndex(":memory:");
        const indexNote = (filePath, rawContent) => index.upsertNote(
          { filePath, rawContent, fileStat: { mtimeMs: 1, size: rawContent.length }, bodyTags: [] },
          logger,
        );
        const paddedTarget = "A".repeat(500000) + "/b/..".repeat(100000) + "/x";
        indexNote("real.md", "# Real");
        indexNote("source.md", "[[real]] [[" + paddedTarget + "]]");
        const outgoing = index.getOutgoingLinks(
          { path: "source.md", dailyNotesFormat: "YYYY-MM-DD" },
          logger,
        );
        process.stdout.write(JSON.stringify(outgoing.map((outgoingLink) => outgoingLink.path)));
      `)

      expect(output).toBe('["real.md"]')
    },
    CHILD_DEADLINE_MS + 5_000,
  )

  it(
    "re-resolves 2,000 stored links whose texts hold control characters to a new note in time linear in their count",
    () => {
      const helperPath = new URL("./helpers/link-memo-growth.ts", import.meta.url)
      const output = execFileSync(process.execPath, ["--import", "tsx", helperPath.pathname], {
        encoding: "utf8",
        timeout: LINEAR_TIMING_CHILD_DEADLINE_MS,
        killSignal: "SIGKILL",
        env: { ...process.env, LOG_LEVEL: "error" },
      })
      const { measurements } = JSON.parse(output)
      const [small, large] = measurements

      type SourceTargets = { unresolved: number; resolved: string[] }
      type Measurement = { count: number; before: SourceTargets; after: SourceTargets }

      expect(
        measurements.map(({ count, before, after }: Measurement) => ({ count, before, after })),
      ).toEqual([
        {
          count: 250,
          before: { unresolved: 250, resolved: [] },
          after: { unresolved: 0, resolved: ["real.md"] },
        },
        {
          count: 2_000,
          before: { unresolved: 2_000, resolved: [] },
          after: { unresolved: 0, resolved: ["real.md"] },
        },
      ])
      expect(large.leastMs).toBeLessThanOrEqual(
        Math.max(TIMING_FLOOR_MS, small.leastMs) * 8 * LINEAR_GROWTH_ALLOWANCE,
      )
    },
    CHILD_TEST_TIMEOUT_MS,
  )

  it(
    "indexes 125 long missing links beside files 1,000 folders deep in about the time it takes beside shallow files",
    () => {
      const helperPath = new URL("./helpers/deep-file-link-growth.ts", import.meta.url)
      const output = execFileSync(process.execPath, ["--import", "tsx", helperPath.pathname], {
        encoding: "utf8",
        timeout: LINEAR_TIMING_CHILD_DEADLINE_MS,
        killSignal: "SIGKILL",
        env: { ...process.env, LOG_LEVEL: "error" },
      })
      const { measurements } = JSON.parse(output)
      const [shallow, deep] = measurements

      type Measurement = { label: string; unresolved: number }

      expect(
        measurements.map(({ label, unresolved }: Measurement) => ({ label, unresolved })),
      ).toEqual([
        { label: "shallow", unresolved: 125 },
        { label: "deep", unresolved: 125 },
      ])
      // Each link's cost depends on its own segments, not on how deep the
      // files sit, so the deep run stays within a small multiple of the
      // shallow one.
      expect(deep.leastMs).toBeLessThanOrEqual(Math.max(TIMING_FLOOR_MS, shallow.leastMs) * 4)
    },
    CHILD_TEST_TIMEOUT_MS,
  )
})

// ── Link rows ───────────────────────────────────────────────────

type LinkRow = {
  source: string
  target: string
  link_text: string
  link_kind: string
  link_name: string
}

/** An on-disk index beside a second connection that reads its links table. */
const createLinkRowsIndex = async () => {
  const directory = await mkdtemp(join(tmpdir(), "link-rows-"))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const dbPath = join(directory, "index.db")
  const searchIndex = createSearchIndex(dbPath)
  const inspect = new Database(dbPath)
  onTestFinished(() => {
    inspect.close()
  })
  const readLinkRows = (): LinkRow[] => {
    return inspect
      .prepare<[], LinkRow>(
        `SELECT source, target, link_text, link_kind, link_name FROM links
         ORDER BY source, link_text, link_kind`,
      )
      .all()
  }
  return { searchIndex, dbPath, inspect, readLinkRows }
}

const saveLinkTestNote = (search: SearchIndex, filePath: string, rawContent = "# Note\n"): void => {
  search.upsertNote(withBodyTags({ filePath, rawContent, fileStat: testStat(1000) }), logger)
}

/** Canvas JSON with one card per entry, stacked top to bottom. */
const linkTestCanvasJson = (cards: ReadonlyArray<Record<string, unknown>>): string => {
  const nodes = cards.map((card, position) => ({
    id: `card-${position}`,
    x: 0,
    y: position * 100,
    width: 100,
    height: 100,
    ...card,
  }))
  return JSON.stringify({ nodes, edges: [] })
}

/** Saves a canvas as the file watcher does, registering the file before its content. */
const saveLinkTestCanvas = (
  search: SearchIndex,
  filePath: string,
  cards: ReadonlyArray<Record<string, unknown>>,
): void => {
  search.upsertNonMdFile(filePath, 200)
  search.upsertFileContent(
    { filePath, rawContent: linkTestCanvasJson(cards), fileStat: testStat(5000, 200) },
    logger,
  )
}

describe("links table schema", () => {
  /** Writes a links table in the shape an earlier release created, then opens it. */
  const openOverOldLinksTable = async (): Promise<Database.Database> => {
    const directory = await mkdtemp(join(tmpdir(), "old-links-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const dbPath = join(directory, "index.db")
    const oldDb = new Database(dbPath)
    oldDb.exec(`
      CREATE TABLE links (
        source TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY (source, target)
      );
      CREATE INDEX idx_links_target ON links(target);
    `)
    oldDb.close()

    createSearchIndex(dbPath)
    const inspect = new Database(dbPath)
    onTestFinished(() => {
      inspect.close()
    })
    return inspect
  }

  it("recreates an old links table with the text and kind columns in its key and the name column outside it", async () => {
    const inspect = await openOverOldLinksTable()

    const columns = inspect
      .prepare<[], { name: string; pk: number; dflt_value: string | null }>(
        "SELECT name, pk, dflt_value FROM pragma_table_info('links') ORDER BY cid",
      )
      .all()
    expect(columns).toEqual([
      { name: "source", pk: 1, dflt_value: null },
      { name: "target", pk: 2, dflt_value: null },
      { name: "link_text", pk: 3, dflt_value: "''" },
      { name: "link_kind", pk: 4, dflt_value: "'link'" },
      { name: "link_name", pk: 0, dflt_value: "''" },
    ])
  })

  it("recreates an old links table with its target and name indexes", async () => {
    const inspect = await openOverOldLinksTable()

    const indexes = inspect
      .prepare<[], { name: string }>("SELECT name FROM pragma_index_list('links') ORDER BY name")
      .all()
    expect(indexes.map((tableIndex) => tableIndex.name)).toEqual([
      "idx_links_name",
      "idx_links_target",
      "sqlite_autoindex_links_1",
    ])
  })

  it("keeps every row an earlier release's (source, target) insert writes", async () => {
    const { inspect, readLinkRows } = await createLinkRowsIndex()

    // After a downgrade, an earlier release inserts without the new columns,
    // and OR IGNORE would silently skip any row that failed a constraint.
    inspect.exec(`
      INSERT OR IGNORE INTO links (source, target) VALUES ('a.md', 'b.md');
      INSERT OR IGNORE INTO links (source, target) VALUES ('a.md', 'c.md');
    `)
    expect(readLinkRows()).toEqual([
      { source: "a.md", target: "b.md", link_text: "", link_kind: "link", link_name: "" },
      { source: "a.md", target: "c.md", link_text: "", link_kind: "link", link_name: "" },
    ])
  })

  it("keeps a current links table's rows when the index opens it again", async () => {
    const { searchIndex, dbPath, readLinkRows } = await createLinkRowsIndex()
    saveLinkTestNote(searchIndex, "B.md")
    saveLinkTestNote(searchIndex, "source.md", "# Source\n\n[[B]]\n")

    createSearchIndex(dbPath)

    expect(readLinkRows()).toEqual([
      { source: "source.md", target: "B.md", link_text: "B", link_kind: "link", link_name: "b" },
    ])
  })

  it("clears an earlier release's rows when the index opens again and a start updates it", async () => {
    const { dbPath, inspect, readLinkRows } = await createLinkRowsIndex()
    // A row an earlier release wrote after a downgrade, for a source the vault still holds.
    inspect.exec("INSERT INTO links (source, target) VALUES ('source.md', 'old/B.md')")
    const vaultPath = await mkdtemp(join(tmpdir(), "link-rows-vault-"))
    onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))
    await writeFile(join(vaultPath, "source.md"), "# Source\n\n[[B]]\n")
    await writeFile(join(vaultPath, "B.md"), "# B\n")

    const reopened = createSearchIndex(dbPath)
    const update = await reopened.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await update.embedding

    expect(readLinkRows()).toEqual([
      { source: "source.md", target: "B.md", link_text: "B", link_kind: "link", link_name: "b" },
    ])
  })
})

describe("non-markdown file table schema", () => {
  it("drops the file-path indexes an earlier release created on the table", async () => {
    const directory = await mkdtemp(join(tmpdir(), "old-non-md-files-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const dbPath = join(directory, "index.db")
    const oldDb = new Database(dbPath)
    oldDb.exec(`
      CREATE TABLE non_md_files (
        path TEXT PRIMARY KEY, base_path TEXT NOT NULL, basename TEXT NOT NULL, bytes INTEGER
      );
      CREATE INDEX idx_non_md_base_path ON non_md_files(base_path);
      CREATE INDEX idx_non_md_basename ON non_md_files(basename);
      CREATE INDEX idx_non_md_path_nocase ON non_md_files(path COLLATE NOCASE);
      CREATE INDEX idx_non_md_base_path_nocase ON non_md_files(base_path COLLATE NOCASE);
      CREATE INDEX idx_non_md_basename_nocase ON non_md_files(basename COLLATE NOCASE);
    `)
    oldDb.close()

    createSearchIndex(dbPath)

    const inspect = new Database(dbPath)
    onTestFinished(() => {
      inspect.close()
    })
    const indexes = inspect
      .prepare<[], { name: string }>(
        "SELECT name FROM pragma_index_list('non_md_files') ORDER BY name",
      )
      .all()
    expect(indexes.map((tableIndex) => tableIndex.name)).toEqual([
      "sqlite_autoindex_non_md_files_1",
    ])
  })
})

describe("link rows", () => {
  /** sub/source.md reaches the root B.md through two spellings. */
  const seedTwoSpellings = (search: SearchIndex): void => {
    saveLinkTestNote(search, "B.md")
    saveLinkTestNote(search, "sub/source.md", "# Source\n\n[[../B]] and [[B]]\n")
  }

  it("stores one row per link text when two texts reach one note", async () => {
    const { searchIndex, readLinkRows } = await createLinkRowsIndex()
    seedTwoSpellings(searchIndex)

    expect(readLinkRows()).toEqual([
      {
        source: "sub/source.md",
        target: "B.md",
        link_text: "../B",
        link_kind: "link",
        link_name: "b",
      },
      {
        source: "sub/source.md",
        target: "B.md",
        link_text: "B",
        link_kind: "link",
        link_name: "b",
      },
    ])
  })

  it("lists a source with two texts reaching the note once among its backlinks", () => {
    seedTwoSpellings(index)

    expect(index.getBacklinks({ path: "B.md" }, logger)).toEqual([
      { path: "sub/source.md", title: "source", bytes: 100 },
    ])
  })

  it("lists a note reached by two link texts once among the outgoing links", () => {
    seedTwoSpellings(index)

    expect(
      index.getOutgoingLinks(
        { path: "sub/source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "B.md",
        title: "B",
        exists: true,
        kind: "note",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
  })

  it("stores a canvas file card and a group background as exact-path rows and a text-card link as a link row", async () => {
    const { searchIndex, readLinkRows } = await createLinkRowsIndex()
    saveLinkTestNote(searchIndex, "Note.md")
    saveLinkTestCanvas(searchIndex, "board.canvas", [
      { type: "file", file: "Plan.pdf" },
      { type: "group", background: "photos/Kyoto.png" },
      { type: "text", text: "[[Note]]" },
    ])

    expect(readLinkRows()).toEqual([
      {
        source: "board.canvas",
        target: "Note.md",
        link_text: "Note",
        link_kind: "link",
        link_name: "note",
      },
      {
        source: "board.canvas",
        target: "Plan.pdf",
        link_text: "Plan.pdf",
        link_kind: "exact-path",
        link_name: "plan.pdf",
      },
      {
        source: "board.canvas",
        target: "photos/Kyoto.png",
        link_text: "photos/Kyoto.png",
        link_kind: "exact-path",
        link_name: "kyoto.png",
      },
    ])
  })

  it("drops a canvas's links when it grows past the index limit and is indexed by name only", async () => {
    const { searchIndex, readLinkRows } = await createLinkRowsIndex()
    saveLinkTestCanvas(searchIndex, "board.canvas", [{ type: "file", file: "Plan.pdf" }])
    // One byte over 5 MiB, a test-owned copy of the limit
    const overLimitBytes = 5 * 1024 * 1024 + 1

    expect(readLinkRows()).toEqual([
      {
        source: "board.canvas",
        target: "Plan.pdf",
        link_text: "Plan.pdf",
        link_kind: "exact-path",
        link_name: "plan.pdf",
      },
    ])

    searchIndex.upsertFileNameOnly(
      { filePath: "board.canvas", fileStat: testStat(6000, overLimitBytes) },
      logger,
    )

    expect(readLinkRows()).toEqual([])
  })
})

describe("links after a file is added or removed", () => {
  type VaultFile = { path: string; content: string }

  /** What the graph tools report: the source's outgoing links, each listed
   *  note's backlinks, and the orphans (sorted, since a start's file times differ). */
  type LinkView = {
    outgoing: Array<{ path: string; exists: boolean }>
    backlinks: Record<string, string[]>
    orphans: string[]
  }

  const readLinkView = (
    search: SearchIndex,
    params: { source: string; backlinksOf: readonly string[] },
  ): LinkView => ({
    outgoing: search
      .getOutgoingLinks(
        { path: params.source, dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      )
      .map((link) => ({ path: link.path, exists: link.exists })),
    backlinks: Object.fromEntries(
      params.backlinksOf.map((notePath) => [
        notePath,
        search.getBacklinks({ path: notePath }, logger).map((backlink) => backlink.path),
      ]),
    ),
    orphans: search
      .findOrphans({}, logger)
      .map((orphan) => orphan.path)
      .toSorted(),
  })

  /** Asserts the expected view on the incrementally updated index and on a
   *  fresh index built from a vault holding exactly `files`. */
  const expectViewOfFreshIndex = async (params: {
    search: SearchIndex
    files: readonly VaultFile[]
    source: string
    backlinksOf: readonly string[]
    expected: LinkView
  }): Promise<void> => {
    const directory = await mkdtemp(join(tmpdir(), "link-repair-update-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    for (const file of params.files) {
      await mkdir(dirname(join(directory, file.path)), { recursive: true })
      await writeFile(join(directory, file.path), file.content)
    }
    const freshIndex = createSearchIndex(":memory:")
    const update = await freshIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: directory,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(directory),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await update.embedding

    expect(readLinkView(params.search, params)).toEqual(params.expected)
    expect(readLinkView(freshIndex, params)).toEqual(params.expected)
  }

  const NOTE = "# Note\n"
  const SOURCE_LINKING_B = { path: "source.md", content: "# Source\n\n[[B]]\n" }

  const saveAttachment = (search: SearchIndex, filePath: string): void => {
    search.upsertNonMdFile(filePath, 10)
  }

  describe("a note renamed into another folder", () => {
    const EXPECTED_AFTER_RENAME: LinkView = {
      outgoing: [{ path: "folder/B.md", exists: true }],
      backlinks: { "folder/B.md": ["source.md"] },
      orphans: ["source.md"],
    }

    it("moves [[B]] to the renamed note when the add arrives first", async () => {
      const search = createSearchIndex(":memory:")
      saveLinkTestNote(search, SOURCE_LINKING_B.path, SOURCE_LINKING_B.content)
      saveLinkTestNote(search, "B.md")
      saveLinkTestNote(search, "folder/B.md")
      search.removeNote("B.md")

      await expectViewOfFreshIndex({
        search,
        files: [SOURCE_LINKING_B, { path: "folder/B.md", content: NOTE }],
        source: "source.md",
        backlinksOf: ["folder/B.md"],
        expected: EXPECTED_AFTER_RENAME,
      })
    })

    it("moves [[B]] to the renamed note when the removal arrives first", async () => {
      const search = createSearchIndex(":memory:")
      saveLinkTestNote(search, SOURCE_LINKING_B.path, SOURCE_LINKING_B.content)
      saveLinkTestNote(search, "B.md")
      search.removeNote("B.md")
      saveLinkTestNote(search, "folder/B.md")

      await expectViewOfFreshIndex({
        search,
        files: [SOURCE_LINKING_B, { path: "folder/B.md", content: NOTE }],
        source: "source.md",
        backlinksOf: ["folder/B.md"],
        expected: EXPECTED_AFTER_RENAME,
      })
    })
  })

  describe("a note whose name ends in a capital sigma, renamed into another folder", () => {
    // The resolver lowercases "ΟΔΟΣ.md" to "οδοσ.md", so [[οδοσ]] reaches the
    // note. The note's name key lowercases "ΟΔΟΣ" alone, which ends in "ς",
    // so the add finds the link only because the key folds "ς" to "σ".
    const SOURCE_LINKING_SIGMA = { path: "source.md", content: "# Source\n\n[[οδοσ]]\n" }
    const FILES_AFTER_RENAME = [SOURCE_LINKING_SIGMA, { path: "folder/ΟΔΟΣ.md", content: NOTE }]
    const EXPECTED_AFTER_RENAME: LinkView = {
      outgoing: [{ path: "folder/ΟΔΟΣ.md", exists: true }],
      backlinks: { "folder/ΟΔΟΣ.md": ["source.md"] },
      orphans: ["source.md"],
    }

    it("moves [[οδοσ]] to the renamed ΟΔΟΣ.md when the add arrives first", async () => {
      const search = createSearchIndex(":memory:")
      saveLinkTestNote(search, SOURCE_LINKING_SIGMA.path, SOURCE_LINKING_SIGMA.content)
      saveLinkTestNote(search, "ΟΔΟΣ.md")
      saveLinkTestNote(search, "folder/ΟΔΟΣ.md")
      search.removeNote("ΟΔΟΣ.md")

      await expectViewOfFreshIndex({
        search,
        files: FILES_AFTER_RENAME,
        source: "source.md",
        backlinksOf: ["folder/ΟΔΟΣ.md"],
        expected: EXPECTED_AFTER_RENAME,
      })
    })

    it("moves [[οδοσ]] to the renamed ΟΔΟΣ.md when the removal arrives first", async () => {
      const search = createSearchIndex(":memory:")
      saveLinkTestNote(search, SOURCE_LINKING_SIGMA.path, SOURCE_LINKING_SIGMA.content)
      saveLinkTestNote(search, "ΟΔΟΣ.md")
      search.removeNote("ΟΔΟΣ.md")
      saveLinkTestNote(search, "folder/ΟΔΟΣ.md")

      await expectViewOfFreshIndex({
        search,
        files: FILES_AFTER_RENAME,
        source: "source.md",
        backlinksOf: ["folder/ΟΔΟΣ.md"],
        expected: EXPECTED_AFTER_RENAME,
      })
    })
  })

  describe("a note renamed beside a longer path with the same name", () => {
    // Projects/B.md is shorter than Zzzzzzzz-long/B.md, so [[B]] prefers it.
    const FILES_AFTER_RENAME = [
      SOURCE_LINKING_B,
      { path: "Projects/B.md", content: NOTE },
      { path: "Zzzzzzzz-long/B.md", content: NOTE },
    ]
    const EXPECTED_AFTER_RENAME: LinkView = {
      outgoing: [{ path: "Projects/B.md", exists: true }],
      backlinks: { "Projects/B.md": ["source.md"], "Zzzzzzzz-long/B.md": [] },
      orphans: ["Zzzzzzzz-long/B.md", "source.md"],
    }

    const seedBeforeRename = (search: SearchIndex): void => {
      saveLinkTestNote(search, SOURCE_LINKING_B.path, SOURCE_LINKING_B.content)
      saveLinkTestNote(search, "B.md")
      saveLinkTestNote(search, "Zzzzzzzz-long/B.md")
    }

    it("settles [[B]] on the shorter renamed path when the add arrives first", async () => {
      const search = createSearchIndex(":memory:")
      seedBeforeRename(search)
      saveLinkTestNote(search, "Projects/B.md")
      search.removeNote("B.md")

      await expectViewOfFreshIndex({
        search,
        files: FILES_AFTER_RENAME,
        source: "source.md",
        backlinksOf: ["Projects/B.md", "Zzzzzzzz-long/B.md"],
        expected: EXPECTED_AFTER_RENAME,
      })
    })

    it("moves [[B]] off the longer path to the renamed note when the removal arrives first", async () => {
      const search = createSearchIndex(":memory:")
      seedBeforeRename(search)
      search.removeNote("B.md")
      const outgoingBetweenEvents = search
        .getOutgoingLinks(
          { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        )
        .map((link) => link.path)
      saveLinkTestNote(search, "Projects/B.md")

      expect(outgoingBetweenEvents).toEqual(["Zzzzzzzz-long/B.md"])
      await expectViewOfFreshIndex({
        search,
        files: FILES_AFTER_RENAME,
        source: "source.md",
        backlinksOf: ["Projects/B.md", "Zzzzzzzz-long/B.md"],
        expected: EXPECTED_AFTER_RENAME,
      })
    })
  })

  describe("an attachment renamed into another folder", () => {
    const SOURCE_EMBEDDING_B = { path: "source.md", content: "# Source\n\n![[B.png]]\n" }
    const EXPECTED_AFTER_RENAME: LinkView = {
      outgoing: [{ path: "new/B.png", exists: true }],
      backlinks: {},
      orphans: ["source.md"],
    }

    it("moves ![[B.png]] to the renamed attachment when the add arrives first", async () => {
      const search = createSearchIndex(":memory:")
      saveAttachment(search, "old/B.png")
      saveLinkTestNote(search, SOURCE_EMBEDDING_B.path, SOURCE_EMBEDDING_B.content)
      saveAttachment(search, "new/B.png")
      search.removeNonMdFile("old/B.png")

      await expectViewOfFreshIndex({
        search,
        files: [SOURCE_EMBEDDING_B, { path: "new/B.png", content: "png" }],
        source: "source.md",
        backlinksOf: [],
        expected: EXPECTED_AFTER_RENAME,
      })
    })

    it("moves ![[B.png]] to the renamed attachment when the removal arrives first", async () => {
      const search = createSearchIndex(":memory:")
      saveAttachment(search, "old/B.png")
      saveLinkTestNote(search, SOURCE_EMBEDDING_B.path, SOURCE_EMBEDDING_B.content)
      search.removeNonMdFile("old/B.png")
      saveAttachment(search, "new/B.png")

      await expectViewOfFreshIndex({
        search,
        files: [SOURCE_EMBEDDING_B, { path: "new/B.png", content: "png" }],
        source: "source.md",
        backlinksOf: [],
        expected: EXPECTED_AFTER_RENAME,
      })
    })
  })

  it("moves [x](photo.png) to a renamed photo.png.canvas, which it names by its stem", async () => {
    const search = createSearchIndex(":memory:")
    const source = { path: "source.md", content: "# Source\n\n[x](photo.png)\n" }
    saveLinkTestCanvas(search, "boards/photo.png.canvas", [])
    saveLinkTestNote(search, source.path, source.content)
    search.removeNonMdFile("boards/photo.png.canvas")
    search.removeFileContent({ filePath: "boards/photo.png.canvas" }, logger)
    saveLinkTestCanvas(search, "archive/photo.png.canvas", [])

    await expectViewOfFreshIndex({
      search,
      files: [source, { path: "archive/photo.png.canvas", content: linkTestCanvasJson([]) }],
      source: "source.md",
      backlinksOf: ["archive/photo.png.canvas"],
      expected: {
        outgoing: [{ path: "archive/photo.png.canvas", exists: true }],
        backlinks: { "archive/photo.png.canvas": ["source.md"] },
        orphans: ["source.md"],
      },
    })
  })

  it.each([
    { label: "[[x.md]] to x.MD.png", linkText: "x.md", attachment: "files/x.MD.png" },
    { label: "[[x.MD]] to x.md.png", linkText: "x.MD", attachment: "files/x.md.png" },
  ])(
    "resolves $label, whose .md ending differs in letter case, once the attachment is added",
    async ({ linkText, attachment }) => {
      const search = createSearchIndex(":memory:")
      const source = { path: "source.md", content: `# Source\n\n[[${linkText}]]\n` }
      saveLinkTestNote(search, source.path, source.content)
      saveAttachment(search, attachment)

      await expectViewOfFreshIndex({
        search,
        files: [source, { path: attachment, content: "png" }],
        source: "source.md",
        backlinksOf: [],
        expected: {
          outgoing: [{ path: attachment, exists: true }],
          backlinks: {},
          orphans: ["source.md"],
        },
      })
    },
  )

  describe("a link Obsidian matches in another accent form or letter case", () => {
    const LINK_SPELLING_CASES = [
      {
        label: "a decomposed link to a composed note name",
        link: "[[Cafe\u0301]]",
        target: "Food/Caf\u00e9.md",
      },
      {
        label: "a composed link to a decomposed note name",
        link: "[[Caf\u00e9]]",
        target: "Food/Cafe\u0301.md",
      },
      {
        label: "a composed embed of a decomposed file",
        link: "![[Caf\u00e9.png]]",
        target: "Food/Cafe\u0301.png",
      },
      {
        label: "a file link in another letter case",
        link: "![[\u00e9clair.png]]",
        target: "Food/\u00c9clair.png",
      },
      {
        label: "a stem link in another letter case",
        link: "[[\u00e9clair]]",
        target: "Food/\u00c9clair.canvas",
      },
      { label: "a link written with .MD", link: "[[Note.MD]]", target: "Food/Note.md" },
      {
        label: "a .MD link to a name ending in .MD.md",
        link: "[[Note.MD]]",
        target: "Food/Note.MD.md",
      },
    ]

    const saveTarget = (search: SearchIndex, target: string): void => {
      if (target.endsWith(".md")) saveLinkTestNote(search, target)
      else saveAttachment(search, target)
    }

    const expectLinkResolves = async (params: {
      search: SearchIndex
      source: VaultFile
      target: string
    }): Promise<void> => {
      const { search, source, target } = params
      const targetContent = target.endsWith(".canvas") ? linkTestCanvasJson([]) : "# Note\n"
      await expectViewOfFreshIndex({
        search,
        files: [source, { path: target, content: targetContent }],
        source: source.path,
        backlinksOf: [target],
        expected: {
          outgoing: [{ path: target, exists: true }],
          backlinks: { [target]: [source.path] },
          orphans: [source.path],
        },
      })
    }

    it.each(LINK_SPELLING_CASES)(
      "resolves $label when the link is saved last",
      async ({ link, target }) => {
        const search = createSearchIndex(":memory:")
        const source = { path: "source.md", content: `# Source\n\n${link}\n` }
        saveTarget(search, target)
        saveLinkTestNote(search, source.path, source.content)

        await expectLinkResolves({ search, source, target })
      },
    )

    it.each(LINK_SPELLING_CASES)(
      "resolves $label when its file is added last",
      async ({ link, target }) => {
        const search = createSearchIndex(":memory:")
        const source = { path: "source.md", content: `# Source\n\n${link}\n` }
        saveLinkTestNote(search, source.path, source.content)
        saveTarget(search, target)

        await expectLinkResolves({ search, source, target })
      },
    )
  })

  it("moves [[../B]] to folder/B.md once the root B.md moves there", async () => {
    const search = createSearchIndex(":memory:")
    const source = { path: "sub/source.md", content: "# Source\n\n[[../B]]\n" }
    saveLinkTestNote(search, "B.md")
    saveLinkTestNote(search, source.path, source.content)
    search.removeNote("B.md")
    saveLinkTestNote(search, "folder/B.md")

    await expectViewOfFreshIndex({
      search,
      files: [source, { path: "folder/B.md", content: NOTE }],
      source: "sub/source.md",
      backlinksOf: ["folder/B.md"],
      expected: {
        outgoing: [{ path: "folder/B.md", exists: true }],
        backlinks: { "folder/B.md": ["sub/source.md"] },
        orphans: ["sub/source.md"],
      },
    })
  })

  it("re-resolves [[../B]] and [[B]] in one note separately through two renames", async () => {
    const search = createSearchIndex(":memory:")
    const source = { path: "top/sub/source.md", content: "# Source\n\n[[../B]] and [[B]]\n" }
    saveLinkTestNote(search, "top/B.md")
    saveLinkTestNote(search, source.path, source.content)

    search.removeNote("top/B.md")
    saveLinkTestNote(search, "folder/B.md")
    await expectViewOfFreshIndex({
      search,
      files: [source, { path: "folder/B.md", content: NOTE }],
      source: "top/sub/source.md",
      backlinksOf: ["folder/B.md"],
      expected: {
        outgoing: [
          { path: "../B", exists: false },
          { path: "folder/B.md", exists: true },
        ],
        backlinks: { "folder/B.md": ["top/sub/source.md"] },
        orphans: ["top/sub/source.md"],
      },
    })

    search.removeNote("folder/B.md")
    saveLinkTestNote(search, "top/B.md")
    await expectViewOfFreshIndex({
      search,
      files: [source, { path: "top/B.md", content: NOTE }],
      source: "top/sub/source.md",
      backlinksOf: ["top/B.md"],
      expected: {
        outgoing: [{ path: "top/B.md", exists: true }],
        backlinks: { "top/B.md": ["top/sub/source.md"] },
        orphans: ["top/sub/source.md"],
      },
    })
  })

  it("keeps a Plan.pdf file card on the PDF through a Plan.pdf.md note and the PDF's arrival", async () => {
    const search = createSearchIndex(":memory:")
    const planCard = [{ type: "file", file: "Plan.pdf" }]
    saveLinkTestCanvas(search, "board.canvas", planCard)
    saveLinkTestNote(search, "Plan.pdf.md")
    saveAttachment(search, "Plan.pdf")

    await expectViewOfFreshIndex({
      search,
      files: [
        { path: "board.canvas", content: linkTestCanvasJson(planCard) },
        { path: "Plan.pdf.md", content: NOTE },
        { path: "Plan.pdf", content: "x".repeat(10) },
      ],
      source: "board.canvas",
      backlinksOf: ["Plan.pdf.md"],
      expected: {
        outgoing: [{ path: "Plan.pdf", exists: true }],
        backlinks: { "Plan.pdf.md": [] },
        orphans: ["Plan.pdf.md"],
      },
    })
  })

  it("resolves a stored [[real]] once Folder/Real.md, differing only in letter case, is added", async () => {
    const search = createSearchIndex(":memory:")
    const source = { path: "source.md", content: "# Source\n\n[[real]]\n" }
    saveLinkTestNote(search, source.path, source.content)
    const outgoingBeforeAdd = search
      .getOutgoingLinks({ path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger)
      .map((link) => ({ path: link.path, exists: link.exists }))
    saveLinkTestNote(search, "Folder/Real.md")

    expect(outgoingBeforeAdd).toEqual([{ path: "real", exists: false }])
    await expectViewOfFreshIndex({
      search,
      files: [source, { path: "Folder/Real.md", content: NOTE }],
      source: "source.md",
      backlinksOf: ["Folder/Real.md"],
      expected: {
        outgoing: [{ path: "Folder/Real.md", exists: true }],
        backlinks: { "Folder/Real.md": ["source.md"] },
        orphans: ["source.md"],
      },
    })
  })

  it("moves a text-card link but not a file card with the same text when its note is renamed", async () => {
    const search = createSearchIndex(":memory:")
    const cards = [
      { type: "file", file: "B.md" },
      { type: "text", text: "[[B.md]]" },
    ]
    saveLinkTestNote(search, "B.md")
    saveLinkTestCanvas(search, "board.canvas", cards)
    search.removeNote("B.md")
    saveLinkTestNote(search, "folder/B.md")

    await expectViewOfFreshIndex({
      search,
      files: [
        { path: "board.canvas", content: linkTestCanvasJson(cards) },
        { path: "folder/B.md", content: NOTE },
      ],
      source: "board.canvas",
      backlinksOf: ["folder/B.md"],
      expected: {
        outgoing: [
          { path: "B.md", exists: false },
          { path: "folder/B.md", exists: true },
        ],
        backlinks: { "folder/B.md": ["board.canvas"] },
        orphans: [],
      },
    })
  })

  it("re-resolves one relative link text from two folders to two notes", async () => {
    const search = createSearchIndex(":memory:")
    const upperSource = { path: "sub/upper.md", content: "# Upper\n\n[[../B]]\n" }
    const deepSource = { path: "sub/deep/lower.md", content: "# Lower\n\n[[../B]]\n" }
    saveLinkTestNote(search, "B.md")
    saveLinkTestNote(search, "sub/B.md")
    saveLinkTestNote(search, upperSource.path, upperSource.content)
    saveLinkTestNote(search, deepSource.path, deepSource.content)
    // A new B.md re-resolves both [[../B]] links in one pass.
    saveLinkTestNote(search, "x/B.md")

    const files = [
      upperSource,
      deepSource,
      { path: "B.md", content: NOTE },
      { path: "sub/B.md", content: NOTE },
      { path: "x/B.md", content: NOTE },
    ]
    const orphans = ["sub/deep/lower.md", "sub/upper.md", "x/B.md"]
    await expectViewOfFreshIndex({
      search,
      files,
      source: upperSource.path,
      backlinksOf: [],
      expected: { outgoing: [{ path: "B.md", exists: true }], backlinks: {}, orphans },
    })
    await expectViewOfFreshIndex({
      search,
      files,
      source: deepSource.path,
      backlinksOf: [],
      expected: { outgoing: [{ path: "sub/B.md", exists: true }], backlinks: {}, orphans },
    })
  })

  it("re-resolves [[b/C]] from a/ and [[C]] from a/b/ to two notes", async () => {
    // Joining each source's folder and link text gives both links "a/b/C",
    // yet [[b/C]] reaches a/b/C.md and [[C]] reaches the root C.md.
    const folderSource = { path: "a/one.md", content: "# One\n\n[[b/C]]\n" }
    const subfolderSource = { path: "a/b/two.md", content: "# Two\n\n[[C]]\n" }
    const search = createSearchIndex(":memory:")
    saveLinkTestNote(search, "C.md")
    saveLinkTestNote(search, "a/b/C.md")
    saveLinkTestNote(search, folderSource.path, folderSource.content)
    saveLinkTestNote(search, subfolderSource.path, subfolderSource.content)
    // A new C.md re-resolves both links in one pass.
    saveLinkTestNote(search, "z/C.md")

    await expectViewOfFreshIndex({
      search,
      files: [
        folderSource,
        subfolderSource,
        { path: "C.md", content: NOTE },
        { path: "a/b/C.md", content: NOTE },
        { path: "z/C.md", content: NOTE },
      ],
      source: folderSource.path,
      backlinksOf: ["C.md", "a/b/C.md"],
      expected: {
        outgoing: [{ path: "a/b/C.md", exists: true }],
        backlinks: { "C.md": ["a/b/two.md"], "a/b/C.md": ["a/one.md"] },
        orphans: ["a/b/two.md", "a/one.md", "z/C.md"],
      },
    })
  })

  it("keeps a Plan.md file card on its missing path when Projects/Plan.md is edited", async () => {
    const search = createSearchIndex(":memory:")
    const planCard = [{ type: "file", file: "Plan.md" }]
    saveLinkTestNote(search, "Projects/Plan.md")
    saveLinkTestCanvas(search, "board.canvas", planCard)
    saveLinkTestNote(search, "Projects/Plan.md", "# Plan edited\n")

    await expectViewOfFreshIndex({
      search,
      files: [
        { path: "board.canvas", content: linkTestCanvasJson(planCard) },
        { path: "Projects/Plan.md", content: "# Plan edited\n" },
      ],
      source: "board.canvas",
      backlinksOf: ["Projects/Plan.md"],
      expected: {
        outgoing: [{ path: "Plan.md", exists: false }],
        backlinks: { "Projects/Plan.md": [] },
        orphans: ["Projects/Plan.md"],
      },
    })
  })

  it("re-resolves no link when an existing note is edited", async () => {
    const { searchIndex, inspect, readLinkRows } = await createLinkRowsIndex()
    saveLinkTestNote(searchIndex, "source.md", "# Source\n\n[[B]]\n")
    saveLinkTestNote(searchIndex, "B.md")
    // A decoy target that re-resolving [[B]] would replace with B.md.
    inspect.exec("UPDATE links SET target = 'decoy/B.md' WHERE source = 'source.md'")

    saveLinkTestNote(searchIndex, "B.md", "# Note\n\nzebrawood\n")

    expect(
      searchIndex.fullTextSearch({ query: "zebrawood" }, logger).map((result) => result.path),
    ).toEqual(["B.md"])
    expect(readLinkRows()).toEqual([
      {
        source: "source.md",
        target: "decoy/B.md",
        link_text: "B",
        link_kind: "link",
        link_name: "b",
      },
    ])
  })

  it("re-resolves no link when an existing attachment changes", async () => {
    const { searchIndex, inspect, readLinkRows } = await createLinkRowsIndex()
    saveLinkTestNote(searchIndex, "source.md", "# Source\n\n![[B.png]]\n")
    saveAttachment(searchIndex, "B.png")
    // A decoy target that re-resolving ![[B.png]] would replace with B.png.
    inspect.exec("UPDATE links SET target = 'decoy/B.png' WHERE source = 'source.md'")

    searchIndex.upsertNonMdFile("B.png", 20)

    expect(
      inspect.prepare("SELECT path, base_path, basename, bytes FROM non_md_files").all(),
    ).toEqual([{ path: "B.png", base_path: "B", basename: "B", bytes: 20 }])
    expect(readLinkRows()).toEqual([
      {
        source: "source.md",
        target: "decoy/B.png",
        link_text: "B.png",
        link_kind: "link",
        link_name: "b.png",
      },
    ])
  })

  it("touches no link row when a note without incoming links is removed", async () => {
    const { searchIndex, inspect, readLinkRows } = await createLinkRowsIndex()
    saveLinkTestNote(searchIndex, "source.md", "# Source\n\n[[B]]\n")
    saveLinkTestNote(searchIndex, "B.md")
    saveLinkTestNote(searchIndex, "lonely.md")
    // A stale target that re-resolving [[B]] would replace with B.md.
    inspect.exec("UPDATE links SET target = 'stale/B.md' WHERE source = 'source.md'")

    searchIndex.removeNote("lonely.md")

    expect(
      inspect
        .prepare<[], { path: string }>("SELECT path FROM notes ORDER BY path")
        .all()
        .map((note) => note.path),
    ).toEqual(["B.md", "source.md"])
    expect(readLinkRows()).toEqual([
      {
        source: "source.md",
        target: "stale/B.md",
        link_text: "B",
        link_kind: "link",
        link_name: "b",
      },
    ])
  })

  it("keeps a file card on its removed file rather than a note with the same name", async () => {
    const search = createSearchIndex(":memory:")
    const planCard = [{ type: "file", file: "Plan.pdf" }]
    saveLinkTestNote(search, "Plan.pdf.md")
    saveAttachment(search, "Plan.pdf")
    saveLinkTestCanvas(search, "board.canvas", planCard)
    search.removeNonMdFile("Plan.pdf")

    await expectViewOfFreshIndex({
      search,
      files: [
        { path: "board.canvas", content: linkTestCanvasJson(planCard) },
        { path: "Plan.pdf.md", content: NOTE },
      ],
      source: "board.canvas",
      backlinksOf: ["Plan.pdf.md"],
      expected: {
        outgoing: [{ path: "Plan.pdf", exists: false }],
        backlinks: { "Plan.pdf.md": [] },
        orphans: ["Plan.pdf.md"],
      },
    })
  })
})

describe("getLinksNaming", () => {
  const readLinksNaming = (
    search: SearchIndex,
    path: string,
  ): Array<{ source: string; rawTarget: string }> => {
    // The query sets no order.
    return search.getLinksNaming({ path }, logger).toSorted((left, right) => {
      return `${left.source}\n${left.rawTarget}` < `${right.source}\n${right.rawTarget}` ? -1 : 1
    })
  }

  it("returns the note and text-card links that write a note's name, whichever file they reach", () => {
    const search = createSearchIndex(":memory:")
    saveLinkTestNote(search, "m/agenda.md")
    saveLinkTestNote(
      search,
      "note.md",
      "[[agenda]] [[gone/Agenda.md|shown]] [[plan]] [[agenda 2]]\n",
    )
    saveLinkTestCanvas(search, "board.canvas", [
      { type: "text", text: "[[m/agenda#Part]]" },
      { type: "file", file: "m/agenda.md" },
    ])

    expect(readLinksNaming(search, "trip/agenda.md")).toEqual([
      { source: "board.canvas", rawTarget: "m/agenda" },
      { source: "note.md", rawTarget: "agenda" },
      { source: "note.md", rawTarget: "gone/Agenda.md" },
    ])
  })

  it("returns the links that write a file's name with or without its extension", () => {
    const search = createSearchIndex(":memory:")
    saveLinkTestNote(search, "note.md", "![[pic.png]] [[pic]] [[pic.jpg]]\n")

    expect(readLinksNaming(search, "trip/pic.png")).toEqual([
      { source: "note.md", rawTarget: "pic" },
      { source: "note.md", rawTarget: "pic.png" },
    ])
  })
})

describe("links that differ from their file only in letter case", () => {
  const indexNote = (filePath: string, rawContent: string): void => {
    index.upsertNote(withBodyTags({ filePath, rawContent, fileStat: testStat(1000) }), logger)
  }

  const resolvedNoteLink = (path: string, title: string): OutgoingLinkEntry => {
    return { path, title, exists: true, kind: "note", bytes: 100, daily_note_forward_ref: false }
  }

  const resolvedFileLink = (path: string): OutgoingLinkEntry => {
    return {
      path,
      title: null,
      exists: true,
      kind: "file",
      bytes: 100,
      daily_note_forward_ref: false,
    }
  }

  const CASE_DIFFERENT_LINKS = "[[real]], [[folder/real]] and [[Folder/Real]].\n"

  it("resolves every spelling of a note link to the stored note path", () => {
    indexNote("Folder/Real.md", "# Real\n")
    indexNote("source.md", CASE_DIFFERENT_LINKS)

    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([resolvedNoteLink("Folder/Real.md", "Real")])
  })

  it("lists a note linked in another letter case among the target's backlinks", () => {
    indexNote("Folder/Real.md", "# Real\n")
    indexNote("source.md", "[[folder/real]].\n")

    expect(index.getBacklinks({ path: "Folder/Real.md" }, logger)).toEqual([
      { path: "source.md", title: "source", bytes: 100 },
    ])
  })

  it("does not report a note linked only in another letter case as an orphan", () => {
    indexNote("Folder/Real.md", "# Real\n")
    indexNote("source.md", "[[real]].\n")

    expect(index.findOrphans({}, logger).map((orphan) => orphan.path)).toEqual(["source.md"])
  })

  it("resolves every spelling of a note link after a start", async () => {
    const vaultDir = await mkdtemp(join(tmpdir(), "vault-letter-case-"))
    onTestFinished(() => rm(vaultDir, { recursive: true }))
    await mkdir(join(vaultDir, "Folder"))
    await writeFile(join(vaultDir, "Folder/Real.md"), "# Real\n", "utf8")
    await writeFile(join(vaultDir, "source.md"), CASE_DIFFERENT_LINKS, "utf8")

    await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      { ...resolvedNoteLink("Folder/Real.md", "Real"), bytes: Buffer.byteLength("# Real\n") },
    ])
  })

  it("re-resolves a forward reference in another letter case when the note is created later", () => {
    indexNote("source.md", "[[folder/real]].\n")
    indexNote("Folder/Real.md", "# Real\n")

    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([resolvedNoteLink("Folder/Real.md", "Real")])
  })

  it("prefers a note that matches only with case folded over a file that matches in exact case", () => {
    index.upsertNonMdFile("photo.png", 100)
    indexNote("Photo.md", "# Photo\n")
    indexNote("source.md", "[[photo]]\n")

    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([resolvedNoteLink("Photo.md", "Photo")])
  })

  it("moves incoming links to the new spelling when a case-only rename removes the old note first", () => {
    indexNote("note.md", "# Note\n")
    indexNote("source.md", "[[note]].\n")

    index.removeNote("note.md")
    indexNote("Note.md", "# Note\n")

    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([resolvedNoteLink("Note.md", "Note")])
  })

  it("moves incoming links to the new spelling when a case-only rename adds the new note first", () => {
    indexNote("note.md", "# Note\n")
    indexNote("source.md", "[[note]].\n")
    indexNote("Note.md", "# Note\n")
    index.removeNote("note.md")

    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([resolvedNoteLink("Note.md", "Note")])
  })

  it.each([
    {
      label: "an embed in another case to a file in a subfolder",
      assetPaths: ["attachments/photo.png"],
      target: "Photo.PNG",
      expected: "attachments/photo.png",
    },
    {
      label: "an embed in another case to a file at the vault root",
      assetPaths: ["photo.png", "other/photo.jpg"],
      target: "Photo.PNG",
      expected: "photo.png",
    },
    {
      label: "a full path in another case",
      assetPaths: ["photos/Sunset.png", "other/sunset.png"],
      target: "photos/sunset.png",
      expected: "photos/Sunset.png",
    },
    {
      label: "a relative path in another case",
      assetPaths: ["assets/photo.png", "Notes/assets/photo.png"],
      target: "../Assets/Photo.png",
      expected: "assets/photo.png",
    },
    {
      label: "an extensionless path in another case",
      assetPaths: ["boards/Trip Route.canvas", "boards/Trip Route Notes.canvas"],
      target: "Boards/trip route",
      expected: "boards/Trip Route.canvas",
    },
    {
      label: "an extensionless relative path in another case",
      assetPaths: ["boards/Trip Route.canvas", "Notes/boards/Trip Route.canvas"],
      target: "../Boards/trip route",
      expected: "boards/Trip Route.canvas",
    },
    {
      label: "a bare name in another case",
      assetPaths: ["boards/Trip Route.canvas", "boards/Trip.canvas"],
      target: "trip route",
      expected: "boards/Trip Route.canvas",
    },
    {
      label: "a non-ASCII name in another case and accent form",
      assetPaths: ["\u00c9clair.png", "Eclair.png"],
      target: "e\u0301clair.png",
      expected: "\u00c9clair.png",
    },
    {
      label: "a third spelling of two files that differ only in case",
      assetPaths: ["photo.png", "Photo.png"],
      target: "PHOTO.png",
      expected: "Photo.png",
    },
    {
      label: "a full path beside a longer path in the link's own case",
      assetPaths: ["Photos/Sunset.png", "more/photos/sunset.png"],
      target: "photos/sunset.png",
      expected: "Photos/Sunset.png",
    },
  ])(
    "resolves $label to the same file as the in-memory resolver",
    ({ assetPaths, target, expected }) => {
      const sourcePath = "Notes/N.md"
      for (const assetPath of assetPaths) index.upsertNonMdFile(assetPath, 100)
      indexNote(sourcePath, `[[${target}]]\n`)

      expect(
        index.getOutgoingLinks(
          { path: sourcePath, dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        ),
      ).toEqual([resolvedFileLink(expected)])
      expect(links.resolveAsset({ target, allAssetPaths: assetPaths, sourcePath })).toBe(expected)
    },
  )

  it("leaves a link whose target holds a NUL unresolved, as links.resolveAsset does", () => {
    index.upsertNonMdFile("dir/x", 100)
    indexNote("source.md", "[[x\u0000garbage]]\n")

    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "x\u0000garbage",
        title: null,
        exists: false,
        kind: "note",
        bytes: null,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      links.resolveAsset({
        target: "x\u0000garbage",
        allAssetPaths: ["dir/x"],
        sourcePath: "source.md",
      }),
    ).toBeNull()
  })

  // The source sits in a subfolder, so each link reaches the new file through
  // one comparison only. The link and the file name each carry a capital the
  // other lacks, so that comparison matches only with both sides folded.
  it.each([
    { label: "a full path", target: "photo.PNG", assetPath: "Photo.png" },
    { label: "a relative path", target: "../photo.PNG", assetPath: "Photo.png" },
    {
      label: "an extensionless path",
      target: "Boards/trip route",
      assetPath: "boards/Trip Route.canvas",
    },
    {
      label: "an extensionless relative path",
      target: "../Boards/trip route",
      assetPath: "boards/Trip Route.canvas",
    },
  ])(
    "lets a file added later claim $label stored in another letter case",
    ({ target, assetPath }) => {
      const sourcePath = "Notes/source.md"
      indexNote(sourcePath, `[[${target}]]\n`)

      index.upsertNonMdFile(assetPath, 100)

      expect(
        index.getOutgoingLinks(
          { path: sourcePath, dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        ),
      ).toEqual([resolvedFileLink(assetPath)])
    },
  )
})

// ── brokenLinkCount ─────────────────────────────────────────────

describe("brokenLinkCount", () => {
  it("returns 0 when all link targets exist", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n[[target]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "target.md",
        rawContent: "# Target\n\nBody.\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(0)
  })

  it("counts links to non-existent notes", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n[[missing-a]] and [[missing-b]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(2)
  })

  it("counts only broken links, not resolved ones", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n[[exists]] and [[missing]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "exists.md",
        rawContent: "# Exists\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })

  it("does not count escaped-pipe wikilinks as broken when the target note exists", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "dashboard.md",
        rawContent: "| Link |\n| --- |\n| [[sessions/log-a\\|log-a]] |\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "sessions/log-a.md",
        rawContent: "# Log A\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "dashboard.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "sessions/log-a.md",
        title: "log-a",
        exists: true,
        kind: "note",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(0)
  })

  it("does not count wikilinks to non-note files as broken when files are registered", () => {
    index.upsertNonMdFile("photo.png", 100)
    index.upsertNonMdFile("report.pdf", 100)
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n![[photo.png]] and [[report.pdf]] and [[real-note]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "photo.png",
        title: null,
        exists: true,
        kind: "file",
        bytes: 100,
        daily_note_forward_ref: false,
      },
      {
        path: "real-note",
        title: null,
        exists: false,
        kind: "note",
        bytes: null,
        daily_note_forward_ref: false,
      },
      {
        path: "report.pdf",
        title: null,
        exists: true,
        kind: "file",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })

  it("excludes extensionless targets after upsertNonMdFile registers the file", () => {
    index.upsertNonMdFile("Trip Route.canvas", 100)
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n[[Trip Route]] and [[missing]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "Trip Route.canvas",
        title: null,
        exists: true,
        kind: "file",
        bytes: 100,
        daily_note_forward_ref: false,
      },
      {
        path: "missing",
        title: null,
        exists: false,
        kind: "note",
        bytes: null,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })

  it("upsertNonMdFile re-resolves previously unresolved links to non-md paths", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n[[Route]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)

    index.upsertNonMdFile("Route.canvas", 100)
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(0)
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "Route.canvas",
        title: null,
        exists: true,
        kind: "file",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
  })

  it("removeNonMdFile makes previously resolved file links broken again", () => {
    index.upsertNonMdFile("Route.canvas", 100)
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n[[Route]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(0)

    index.removeNonMdFile("Route.canvas")
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
    const outgoing = index.getOutgoingLinks(
      { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
      logger,
    )
    expect(outgoing).toEqual([
      {
        path: "Route",
        title: null,
        exists: false,
        kind: "note",
        bytes: null,
        daily_note_forward_ref: false,
      },
    ])
  })

  it.each(["Daily Notes", "Daily Notes/", "Daily Notes///"])(
    "excludes daily forward references with folder %s and retains sibling-folder failures",
    (dailyNotesFolder) => {
      index.upsertNote(
        withBodyTags({
          filePath: "Daily Notes/2026-06-24.md",
          rawContent:
            "# 2026-06-24\n\n[[Daily Notes/2026-06-25|Tomorrow >>]] and [[missing-note]] and [[Daily Notes Extra/missing]].\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      expect(
        index.brokenLinkCount(
          { dailyNotesFolder, dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        ),
      ).toEqual({
        count: 2,
        excludedCount: 1,
      })
    },
  )

  it("excludes .md-suffixed forward-reference targets", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "Daily Notes/2026-06-24.md",
        rawContent: "# 2026-06-24\n\n[[Daily Notes/2026-06-25.md|Tomorrow >>]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.brokenLinkCount(
        { dailyNotesFolder: "Daily Notes", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual({ count: 0, excludedCount: 1 })
  })

  it("still counts broken links outside the daily note folder", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n[[missing-a]] and [[missing-b]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.brokenLinkCount(
        { dailyNotesFolder: "Daily Notes", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual({ count: 2, excludedCount: 0 })
  })

  it("excludes all broken links under the daily notes folder, not just dates", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n[[Daily Notes/random-text]] and [[missing]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.brokenLinkCount(
        { dailyNotesFolder: "Daily Notes", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual({ count: 1, excludedCount: 1 })
  })

  it("counts all broken links when no daily note exclusion is set", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "Daily Notes/2026-06-24.md",
        rawContent: "# 2026-06-24\n\n[[Daily Notes/2026-06-25|Tomorrow >>]] and [[missing]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger)).toEqual(
      { count: 2, excludedCount: 0 },
    )
  })

  // Bare dates as a wikilink and a markdown link, beside a date inside another
  // folder and an ordinary name that both stay broken.
  const BARE_DATE_LINKS =
    "# Plan\n\n[[2026-10-07]] and [next](2026-10-08.md) and [[Meetings/2026-10-09]] and [[missing]].\n"

  it("excludes bare date links in the daily-note format beside a daily folder", () => {
    index.upsertNote(
      withBodyTags({ filePath: "plan.md", rawContent: BARE_DATE_LINKS, fileStat: testStat(1000) }),
      logger,
    )

    expect(
      index.brokenLinkCount(
        { dailyNotesFolder: "Daily Notes", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual({ count: 2, excludedCount: 2 })
  })

  it("excludes bare date links when the daily folder setting is the vault root or blank", () => {
    index.upsertNote(
      withBodyTags({ filePath: "plan.md", rawContent: BARE_DATE_LINKS, fileStat: testStat(1000) }),
      logger,
    )

    expect(
      index.brokenLinkCount(
        { dailyNotesFolder: null, dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual({ count: 2, excludedCount: 2 })
  })
})

// ── modifiedOnDate ──────────────────────────────────────────────

describe("markdown-style links to non-md targets", () => {
  it("resolves a markdown image embed as a file", () => {
    index.upsertNonMdFile("pics/photo.png", 100)
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n![photo](pics/photo.png) and [[genuinely-missing]].\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    // The broken control link proves link indexing ran — without it, a broken
    // count of 0 could come from extraction silently producing nothing.
    // Results order by target, so "genuinely-missing" sorts first.
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "genuinely-missing",
        title: null,
        exists: false,
        kind: "note",
        bytes: null,
        daily_note_forward_ref: false,
      },
      {
        path: "pics/photo.png",
        title: null,
        exists: true,
        kind: "file",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })

  it("resolves a markdown link to a PDF as a file", () => {
    index.upsertNonMdFile("papers/report.pdf", 100)
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\nSee [the paper](papers/report.pdf).\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "papers/report.pdf",
        title: null,
        exists: true,
        kind: "file",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
  })

  it("percent-decodes a markdown file path with folders and spaces", () => {
    index.upsertNonMdFile("Trip Photos/pic 1.png", 100)
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n![shot](Trip%20Photos/pic%201.png)\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "Trip Photos/pic 1.png",
        title: null,
        exists: true,
        kind: "file",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
  })

  it("percent-decodes a markdown link to a note with spaces end-to-end", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "My Note.md",
        rawContent: "# My Note\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n[link](My%20Note.md)\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "My Note.md",
        title: "My Note",
        exists: true,
        kind: "note",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(0)
  })

  it("keeps markdown links to .md notes resolving with the target stored as written", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "Projects/target.md",
        rawContent: "# Target\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n[t](Projects/target.md)\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "Projects/target.md",
        title: "target",
        exists: true,
        kind: "note",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
  })

  it("resolves an extensionless markdown link like a wikilink", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "Some Note.md",
        rawContent: "# Some Note\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n[team notes](Some%20Note)\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "Some Note.md",
        title: "Some Note",
        exists: true,
        kind: "note",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
  })

  it("counts a markdown link to a missing file as broken with the target as written", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n![x](missing.png)\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "missing.png",
        title: null,
        exists: false,
        kind: "note",
        bytes: null,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })

  it("does not index scheme-prefixed markdown targets as links", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent:
          "# Source\n\n[o](obsidian://open?vault=v) [z](zotero://select/items/123) [f](ftp://host/file.pdf) [u](HTTPS://x.com/a.png) [[Control]]\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    // The Control wikilink proves link indexing ran — without it, both
    // assertions could pass from extraction silently producing nothing.
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "Control",
        title: null,
        exists: false,
        kind: "note",
        bytes: null,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })
})

describe("file targets written with extensions", () => {
  it("resolves a wikilink embed by basename when the file lives in a subfolder", () => {
    index.upsertNonMdFile("attachments/photo.png", 100)
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n![[photo.png]]\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "attachments/photo.png",
        title: null,
        exists: true,
        kind: "file",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(0)
  })

  it("resolves a markdown embed by basename when the file lives in a subfolder", () => {
    index.upsertNonMdFile("attachments/photo.png", 100)
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n![diagram](photo.png)\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "attachments/photo.png",
        title: null,
        exists: true,
        kind: "file",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(0)
  })

  it("resolves a relative file link against the source note's folder", () => {
    index.upsertNonMdFile("assets/photo.png", 100)
    index.upsertNote(
      withBodyTags({
        filePath: "A/note.md",
        rawContent: "# Note\n\n![x](../assets/photo.png)\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "A/note.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "assets/photo.png",
        title: null,
        exists: true,
        kind: "file",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(0)
  })

  it("resolves a folder-qualified target with extension by path suffix", () => {
    index.upsertNonMdFile("deep/sub/photo.png", 100)
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n[[sub/photo.png]]\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "deep/sub/photo.png",
        title: null,
        exists: true,
        kind: "file",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(0)
  })

  it("resolves a shared basename deterministically to the shortest path", () => {
    index.upsertNonMdFile("bb/photo.png", 100)
    index.upsertNonMdFile("a/photo.png", 100)
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n![[photo.png]]\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "a/photo.png",
        title: null,
        exists: true,
        kind: "file",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
  })

  it("prefers a full-filename match over a multi-dot stem match", () => {
    // "photo.png.canvas" strips to base_path "photo.png" — the same text as
    // the target — so the lookup without extensions would hit it. The full
    // file name must win: the target names an actual .png that exists elsewhere.
    index.upsertNonMdFile("photo.png.canvas", 100)
    index.upsertNonMdFile("a/photo.png", 100)
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n![[photo.png]]\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "a/photo.png",
        title: null,
        exists: true,
        kind: "file",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
  })

  it("falls back to a multi-dot stem match when no full-filename match exists", () => {
    // With only photo.png.canvas in the vault, [[photo.png]] still resolves
    // via its stem — the same matching that gives [[Trip Route]] →
    // Trip Route.canvas.
    index.upsertNonMdFile("photo.png.canvas", 100)
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n![[photo.png]]\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "photo.png.canvas",
        title: null,
        exists: true,
        kind: "file",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
  })

  it("does not resolve a basename whose extension differs from the file's", () => {
    index.upsertNonMdFile("attachments/photo.jpg", 100)
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n![[photo.png]]\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    // The suffix match is on the full filename, not the extension-stripped
    // stem — photo.jpg must not satisfy a photo.png link.
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "photo.png",
        title: null,
        exists: false,
        kind: "note",
        bytes: null,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })

  it("upsertNonMdFile re-resolves a previously unresolved with-extension target", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n![[photo.png]]\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)

    index.upsertNonMdFile("attachments/photo.png", 100)
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "attachments/photo.png",
        title: null,
        exists: true,
        kind: "file",
        bytes: 100,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(0)
  })

  it.each([
    { label: "full path", target: "assets/photo.png", filePath: "assets/photo.png" },
    { label: "relative path", target: "../assets/photo.png", filePath: "assets/photo.png" },
    { label: "filename suffix", target: "photo.png", filePath: "deep/assets/photo.png" },
    { label: "folded suffix", target: "PHOTO.png", filePath: "deep/assets/photo.png" },
    { label: "stem path", target: "assets/Route", filePath: "assets/Route.canvas" },
    { label: "relative stem", target: "../assets/Route", filePath: "assets/Route.canvas" },
    { label: "stem suffix", target: "assets/Route", filePath: "deep/assets/Route.canvas" },
    { label: "folded stem suffix", target: "assets/ROUTE", filePath: "deep/assets/Route.canvas" },
    { label: "bare stem", target: "Route", filePath: "assets/Route.canvas" },
    { label: "multi-dot stem", target: "photo.png", filePath: "assets/photo.png.canvas" },
    { label: "literal wildcards", target: "photo_%25.png", filePath: "assets/photo_%25.png" },
  ])(
    "re-resolves a $label forward asset link past unrelated candidates",
    ({ target, filePath }) => {
      const assetIndex = createSearchIndex(":memory:")
      assetIndex.upsertNote(
        withBodyTags({
          filePath: "Projects/source.md",
          rawContent: `![[${target}]]\n![[unrelated.png]]`,
          fileStat: testStat(1000),
        }),
        logger,
      )
      assetIndex.upsertNonMdFile("elsewhere/decoy.png", 42)
      expect(
        assetIndex
          .getOutgoingLinks(
            { path: "Projects/source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
            logger,
          )
          .map((link) => link.path),
      ).toEqual([target, "unrelated.png"].toSorted())

      assetIndex.upsertNonMdFile(filePath, 100)

      expect(
        assetIndex.getOutgoingLinks(
          { path: "Projects/source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        ),
      ).toEqual(
        [
          {
            path: filePath,
            title: null,
            exists: true,
            kind: "file",
            bytes: 100,
            daily_note_forward_ref: false,
          },
          {
            path: "unrelated.png",
            title: null,
            exists: false,
            kind: "note",
            bytes: null,
            daily_note_forward_ref: false,
          },
        ].toSorted((a, b) => a.path.localeCompare(b.path)),
      )
    },
  )

  it("matches a _ in a full-path suffix target only to a _ in a file path", () => {
    // Only photo1final.png exists, so a _ matching any character would give a
    // false resolution.
    index.upsertNonMdFile("img/photo1final.png", 100)
    index.upsertNote(
      withBodyTags({
        filePath: "source.md",
        rawContent: "# Source\n\n![[photo_final.png]]\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    expect(
      index.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      ),
    ).toEqual([
      {
        path: "photo_final.png",
        title: null,
        exists: false,
        kind: "note",
        bytes: null,
        daily_note_forward_ref: false,
      },
    ])
    expect(
      index.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger).count,
    ).toBe(1)
  })
})

describe("modifiedOnDate", () => {
  const midday = DateTime.fromISO("2026-06-15T12:00:00").toMillis()
  const lateEvening = DateTime.fromISO("2026-06-15T23:00:00").toMillis()
  const nextDayMorning = DateTime.fromISO("2026-06-16T08:00:00").toMillis()

  beforeEach(() => {
    index.upsertNote(
      withBodyTags({
        filePath: "today-note.md",
        rawContent: "---\ntitle: Today\n---\n# Today\n",
        fileStat: testStat(midday),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "today-late.md",
        rawContent: "---\ntitle: Today Late\n---\n# Late\n",
        fileStat: testStat(lateEvening),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "tomorrow-note.md",
        rawContent: "---\ntitle: Tomorrow\n---\n# Tomorrow\n",
        fileStat: testStat(nextDayMorning),
      }),
      logger,
    )
  })

  it("returns notes modified on the given date, ordered by mtime descending", () => {
    const results = index.modifiedOnDate({ date: "2026-06-15" }, logger)
    const paths = results.map((note) => note.path)
    expect(paths).toEqual(["today-late.md", "today-note.md"])
  })

  it("excludes notes modified on other dates", () => {
    const results = index.modifiedOnDate({ date: "2026-06-15" }, logger)
    const paths = results.map((note) => note.path)
    expect(paths).toEqual(["today-late.md", "today-note.md"])
  })

  it("respects the limit parameter", () => {
    const results = index.modifiedOnDate({ date: "2026-06-15", limit: 1 }, logger)
    const paths = results.map((note) => note.path)
    expect(paths).toEqual(["today-late.md"])
  })

  it("returns empty array for a date with no modifications", () => {
    const results = index.modifiedOnDate({ date: "2020-01-01" }, logger)
    expect(results).toEqual([])
  })
})

// ── vaultStats ──────────────────────────────────────────────────

describe("vaultStats", () => {
  it("returns correct total note count", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "a.md",
        rawContent: "---\ntags: [one]\nstatus: active\n---\n# A\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "b.md",
        rawContent: "---\ntags: [two]\n---\n# B\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    expect(index.vaultStats({}, logger)).toEqual({
      totalNotes: 2,
      untaggedNotes: 0,
      noPropertiesNotes: 0,
    })
  })

  it("counts untagged notes", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "tagged.md",
        rawContent: "---\ntags: [one]\n---\n# Tagged\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "untagged.md",
        rawContent: "# Untagged\n\nNo frontmatter.\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    expect(index.vaultStats({}, logger)).toEqual({
      totalNotes: 2,
      untaggedNotes: 1,
      noPropertiesNotes: 1,
    })
  })

  it("counts notes without frontmatter properties", () => {
    index.upsertNote(
      withBodyTags({
        filePath: "with-props.md",
        rawContent: "---\nstatus: active\n---\n# Props\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    index.upsertNote(
      withBodyTags({
        filePath: "no-props.md",
        rawContent: "# Bare\n\nNo frontmatter at all.\n",
        fileStat: testStat(2000),
      }),
      logger,
    )
    expect(index.vaultStats({}, logger)).toEqual({
      totalNotes: 2,
      untaggedNotes: 2,
      noPropertiesNotes: 1,
    })
  })

  it("returns all zeros on an empty index", () => {
    const stats = index.vaultStats({}, logger)
    expect(stats).toEqual({
      totalNotes: 0,
      untaggedNotes: 0,
      noPropertiesNotes: 0,
    })
  })
})

// ── Embedding pipeline ───────────────────────────────────────────

describe("embedding pipeline", () => {
  const DIMENSIONS = 384

  const createMockEmbedder = () => ({
    ...DEFAULT_MODEL_STUB,
    embedPassage: vi.fn().mockResolvedValue(new Float32Array(DIMENSIONS).fill(0.1)),
    embedPassages: vi.fn().mockImplementation((texts: string[]) => {
      return Promise.resolve(texts.map(() => new Float32Array(DIMENSIONS).fill(0.1)))
    }),
  })

  // No tags or tasks, whose texts are embedded too, so each test counts chunk embeddings only
  const NOTE_FOR_EMBEDDING = `---
title: Test Note
---

This is a test note with enough content to be indexed.
It has multiple sentences to verify chunking works correctly.
`

  describe("with embedder", () => {
    it("embedNote calls the embedder when provided", async () => {
      const mockEmbedder = createMockEmbedder()
      const embeddingIndex = createSearchIndex(":memory:", mockEmbedder)

      const sourceVersion = seedEmbeddingSource(embeddingIndex, {
        notePath: "test.md",
        rawContent: NOTE_FOR_EMBEDDING,
      })

      await embeddingIndex.embedNote({ sourceVersion: sourceVersion, notePath: "test.md" }, logger)

      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(1)
    })

    it("prefixes chunk text with type and tags when enrichChunkMetadata is set", async () => {
      const mockEmbedder = createMockEmbedder()
      const enrichedIndex = createSearchIndex(":memory:", mockEmbedder, undefined, {
        ranking: { enrichChunkMetadata: true },
      })

      const sourceVersion = seedEmbeddingSource(enrichedIndex, {
        notePath: "typed.md",
        rawContent:
          "---\ntitle: Typed Note\ntype: reference\ntags: [search, ranking]\n---\n\nBody content for enrichment.\n",
      })

      await enrichedIndex.embedNote(
        {
          sourceVersion: sourceVersion,
          notePath: "typed.md",
        },
        logger,
      )

      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(1)
      expect(mockEmbedder.embedPassage).toHaveBeenCalledWith(
        "Typed Note\nType: reference. Tags: search, ranking.\n\n\nBody content for enrichment.",
      )
    })

    it("prefixes the tags the index stores: a Tags key read, # removed, invalid names left out", async () => {
      const mockEmbedder = createMockEmbedder()
      const enrichedIndex = createSearchIndex(":memory:", mockEmbedder, undefined, {
        ranking: { enrichChunkMetadata: true },
      })
      const rawContent =
        '---\ntitle: Tagged Note\nTags: ["#Search", "a b", "1984"]\n---\n\nBody content.\n'

      const sourceVersion = seedEmbeddingSource(enrichedIndex, {
        notePath: "tagged.md",
        rawContent,
      })
      await enrichedIndex.embedNote({ sourceVersion, notePath: "tagged.md" }, logger)

      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(1)
      expect(mockEmbedder.embedPassage).toHaveBeenCalledWith(
        "Tagged Note\nTags: Search.\n\n\nBody content.",
      )
    })

    it("embeds unprefixed chunk text under enrichment when the note has no type or tags", async () => {
      const mockEmbedder = createMockEmbedder()
      const enrichedIndex = createSearchIndex(":memory:", mockEmbedder, undefined, {
        ranking: { enrichChunkMetadata: true },
      })

      const sourceVersion = seedEmbeddingSource(enrichedIndex, {
        notePath: "bare.md",
        rawContent: "---\ntitle: Bare Note\n---\n\nBody without metadata.\n",
      })

      await enrichedIndex.embedNote(
        {
          sourceVersion: sourceVersion,
          notePath: "bare.md",
        },
        logger,
      )

      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(1)
      expect(mockEmbedder.embedPassage).toHaveBeenCalledWith(
        "Bare Note\n\n\nBody without metadata.",
      )
    })

    it("leaves chunk text unprefixed by default even when frontmatter has type and tags", async () => {
      const mockEmbedder = createMockEmbedder()
      const defaultIndex = createSearchIndex(":memory:", mockEmbedder)

      const sourceVersion = seedEmbeddingSource(defaultIndex, {
        notePath: "typed.md",
        rawContent:
          "---\ntitle: Typed Note\ntype: reference\ntags: [search, ranking]\n---\n\nBody content for enrichment.\n",
      })

      await defaultIndex.embedNote(
        {
          sourceVersion: sourceVersion,
          notePath: "typed.md",
        },
        logger,
      )

      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(1)
      expect(mockEmbedder.embedPassage).toHaveBeenCalledWith(
        "Typed Note\n\n\nBody content for enrichment.",
      )
    })

    it("names a note's distinct aliases on its chunk title line", async () => {
      const mockEmbedder = createMockEmbedder()
      const aliasIndex = createSearchIndex(":memory:", mockEmbedder)
      const rawContent =
        "---\ntitle: Avery Quinn\naliases: [Avery, Mom, avery quinn]\n---\n\nLives near the coast.\n"

      const sourceVersion = seedEmbeddingSource(aliasIndex, {
        notePath: "People/Avery Quinn.md",
        rawContent,
      })
      await aliasIndex.embedNote({ sourceVersion, notePath: "People/Avery Quinn.md" }, logger)

      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(1)
      expect(mockEmbedder.embedPassage).toHaveBeenCalledWith(
        "Avery Quinn (also known as Avery, Mom)\n\n\nLives near the coast.",
      )
    })

    it("content-hash gating skips unchanged chunks on re-embed", async () => {
      const mockEmbedder = createMockEmbedder()
      const embeddingIndex = createSearchIndex(":memory:", mockEmbedder)

      // First embed
      const sourceVersion = seedEmbeddingSource(embeddingIndex, {
        notePath: "test.md",
        rawContent: NOTE_FOR_EMBEDDING,
      })

      await embeddingIndex.embedNote({ sourceVersion: sourceVersion, notePath: "test.md" }, logger)
      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(1)

      // Second embed with same content — should skip (hash match)
      await embeddingIndex.embedNote({ sourceVersion: sourceVersion, notePath: "test.md" }, logger)
      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(1)
    })

    it("re-embeds when content changes", async () => {
      const mockEmbedder = createMockEmbedder()
      const embeddingIndex = createSearchIndex(":memory:", mockEmbedder)

      const originalSourceVersion = seedEmbeddingSource(embeddingIndex, {
        notePath: "test.md",
        rawContent: NOTE_FOR_EMBEDDING,
      })

      await embeddingIndex.embedNote(
        {
          sourceVersion: originalSourceVersion,
          notePath: "test.md",
        },
        logger,
      )
      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(1)

      const updatedNote = NOTE_FOR_EMBEDDING.replace(
        "multiple sentences",
        "different content entirely",
      )
      const updatedSourceVersion = seedEmbeddingSource(embeddingIndex, {
        notePath: "test.md",
        rawContent: updatedNote,
      })

      await embeddingIndex.embedNote(
        { sourceVersion: updatedSourceVersion, notePath: "test.md" },
        logger,
      )
      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(2)
    })

    it("removeNote deletes associated chunks and vectors", async () => {
      const fixture = await createEmbeddingRaceIndex("note")
      const originalSourceVersion = fixture.upsert(NOTE_FOR_EMBEDDING)
      await fixture.embed(originalSourceVersion)
      expect(fixture.chunks().map((chunk) => chunk.chunk_index)).toEqual([0])
      expect(fixture.vectorCount()).toBe(1)

      fixture.remove()
      expect(fixture.inspect.prepare("SELECT path FROM notes").all()).toEqual([])
      expect(fixture.chunks()).toEqual([])
      expect(fixture.vectorCount()).toBe(0)

      fixture.embedder.embedPassage.mockClear()
      const updatedSourceVersion = fixture.upsert(NOTE_FOR_EMBEDDING)
      await fixture.embed(updatedSourceVersion)
      expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(1)
      expect(fixture.chunks().map((chunk) => chunk.chunk_index)).toEqual([0])
      expect(fixture.vectorCount()).toBe(1)
    })

    it("embedNote produces a chunk even for empty content", async () => {
      const mockEmbedder = createMockEmbedder()
      const embeddingIndex = createSearchIndex(":memory:", mockEmbedder)

      const sourceVersion = seedEmbeddingSource(embeddingIndex, {
        notePath: "empty.md",
        rawContent: "",
      })

      await embeddingIndex.embedNote({ sourceVersion: sourceVersion, notePath: "empty.md" }, logger)

      // chunker returns at least one chunk (the title-only fallback), so
      // embedPassage is called even for empty content
      expect(mockEmbedder.embedPassage).toHaveBeenCalledExactlyOnceWith("empty")
    })

    it("embedNote propagates embedder errors to the caller", async () => {
      const mockEmbedder = createMockEmbedder()
      mockEmbedder.embedPassage.mockRejectedValueOnce(new Error("embedding failed"))
      const embeddingIndex = createSearchIndex(":memory:", mockEmbedder)

      const sourceVersion = seedEmbeddingSource(embeddingIndex, {
        notePath: "test.md",
        rawContent: NOTE_FOR_EMBEDDING,
      })

      await expect(
        embeddingIndex.embedNote({ sourceVersion: sourceVersion, notePath: "test.md" }, logger),
      ).rejects.toThrow(new Error("embedding failed"))
    })
  })

  describe("without embedder", () => {
    it("embedNote is a no-op when no embedder is provided", async () => {
      const noEmbedIndex = createSearchIndex(":memory:")

      const sourceVersion = seedEmbeddingSource(noEmbedIndex, {
        notePath: "test.md",
        rawContent: NOTE_FOR_EMBEDDING,
      })

      await expect(
        noEmbedIndex.embedNote({ sourceVersion: sourceVersion, notePath: "test.md" }, logger),
      ).resolves.toBeUndefined()
    })

    it("removeNote works without vector tables", () => {
      const noEmbedIndex = createSearchIndex(":memory:")

      noEmbedIndex.upsertNote(
        withBodyTags({
          filePath: "test.md",
          rawContent: NOTE_FOR_EMBEDDING,
          fileStat: testStat(1000),
        }),
        logger,
      )

      noEmbedIndex.removeNote("test.md")

      // Verify the note was actually removed from the FTS index
      const results = noEmbedIndex.fullTextSearch({ query: "test note" }, logger)
      expect(results).toEqual([])
    })
  })

  describe("updateFromVault with embedding", () => {
    it("embeds the notes a start read, in the background", async () => {
      const mockEmbedder = createMockEmbedder()
      const embeddingIndex = createSearchIndex(":memory:", mockEmbedder)

      const vaultDir = await mkdtemp(join(tmpdir(), "embed-test-"))
      onTestFinished(async () => {
        await rm(vaultDir, { recursive: true })
      })

      await writeFile(
        join(vaultDir, "note1.md"),
        "---\ntitle: Note 1\n---\nFirst note content here.",
      )
      await writeFile(
        join(vaultDir, "note2.md"),
        "---\ntitle: Note 2\n---\nSecond note content here.",
      )

      const { count, embedding } = await embeddingIndex.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath: vaultDir,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor: createInProcessPdfExtractor(vaultDir),
          maxFileBytes: 10_000_000,
        },
        logger,
      )
      await embedding

      expect(count).toBe(2)
      // Both notes are short → 1 chunk each → exactly 2 embedPassage calls
      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(2)
    })

    it("continues embedding a start's remaining notes when one fails", async () => {
      const mockEmbedder = createMockEmbedder()
      // First embedPassage call rejects, subsequent calls use the default (resolve)
      mockEmbedder.embedPassage.mockRejectedValueOnce(new Error("embedding failed"))
      const embeddingIndex = createSearchIndex(":memory:", mockEmbedder)

      const vaultDir = await mkdtemp(join(tmpdir(), "embed-err-"))
      onTestFinished(async () => {
        await rm(vaultDir, { recursive: true })
      })

      await writeFile(join(vaultDir, "note1.md"), "---\ntitle: Note 1\n---\nFirst note content.")
      await writeFile(join(vaultDir, "note2.md"), "---\ntitle: Note 2\n---\nSecond note content.")

      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())
      const { count, embedding } = await embeddingIndex.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath: vaultDir,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor: createInProcessPdfExtractor(vaultDir),
          maxFileBytes: 10_000_000,
        },
        logger,
      )
      await embedding

      expect(count).toBe(2)
      // One note failed, warn logged with the specific error
      expect(warnSpy).toHaveBeenCalledWith("failed to embed note", {
        path: "note1.md",
        error: "[Error]: embedding failed",
      })
      // Both notes attempted embedding (first failed, second succeeded)
      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(2)
    })

    it("embeds the content of the files a start read, in the background", async () => {
      const mockEmbedder = createMockEmbedder()
      const vaultDir = await mkdtemp(join(tmpdir(), "embed-file-update-"))
      const dbDir = await mkdtemp(join(tmpdir(), "embed-file-update-db-"))
      onTestFinished(async () => {
        await rm(vaultDir, { recursive: true })
        await rm(dbDir, { recursive: true })
      })
      const dbPath = join(dbDir, "search.db")
      const embeddingIndex = createSearchIndex(dbPath, mockEmbedder, undefined, {
        fileToolsEnabled: true,
      })

      await writeFile(
        join(vaultDir, "note1.md"),
        "---\ntitle: Note 1\n---\nFirst note content here.",
      )
      await writeFile(
        join(vaultDir, "guide.txt"),
        "Comprehensive deployment guide covering infrastructure setup.",
      )

      const { embedding } = await embeddingIndex.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath: vaultDir,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor: createInProcessPdfExtractor(vaultDir),
          maxFileBytes: 10_000_000,
        },
        logger,
      )
      await embedding

      const inspectDb = new Database(dbPath, { readonly: true })
      sqliteVec.load(inspectDb)
      onTestFinished(() => {
        inspectDb.close()
      })
      const fileChunks = inspectDb
        .prepare<[string], { count: number }>(
          "SELECT COUNT(*) as count FROM file_content_chunks WHERE file_path = ?",
        )
        .get("guide.txt")
      expect(fileChunks?.count).toBe(1)
      const fileVectors = inspectDb
        .prepare<unknown[], { count: number }>("SELECT COUNT(*) as count FROM file_content_vectors")
        .get()
      expect(fileVectors?.count).toBe(1)
    })

    it("removes chunks and vectors for a file deleted while the server was down", async () => {
      const mockEmbedder = createMockEmbedder()
      const vaultDir = await mkdtemp(join(tmpdir(), "embed-file-deleted-"))
      const dbDir = await mkdtemp(join(tmpdir(), "embed-file-deleted-db-"))
      onTestFinished(async () => {
        await rm(vaultDir, { recursive: true })
        await rm(dbDir, { recursive: true })
      })
      const dbPath = join(dbDir, "search.db")
      const embeddingIndex = createSearchIndex(dbPath, mockEmbedder, undefined, {
        fileToolsEnabled: true,
      })

      await writeFile(join(vaultDir, "ephemeral.txt"), "Transient file body.")

      const firstUpdate = await embeddingIndex.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath: vaultDir,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor: createInProcessPdfExtractor(vaultDir),
          maxFileBytes: 10_000_000,
        },
        logger,
      )
      await firstUpdate.embedding
      await firstUpdate.pdfPass

      const inspectDb = new Database(dbPath, { readonly: true })
      sqliteVec.load(inspectDb)
      onTestFinished(() => {
        inspectDb.close()
      })
      const selectChunkCountStmt = inspectDb.prepare<[string], { count: number }>(
        "SELECT COUNT(*) as count FROM file_content_chunks WHERE file_path = ?",
      )
      // The first start actually embedded the file, so the cleanup assertion
      // below can't pass by the file never being indexed
      expect(selectChunkCountStmt.get("ephemeral.txt")?.count).toBe(1)

      await rm(join(vaultDir, "ephemeral.txt"))
      const secondUpdate = await embeddingIndex.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath: vaultDir,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor: createInProcessPdfExtractor(vaultDir),
          maxFileBytes: 10_000_000,
        },
        logger,
      )
      await secondUpdate.embedding
      await secondUpdate.pdfPass

      expect(selectChunkCountStmt.get("ephemeral.txt")?.count).toBe(0)
      const fileVectors = inspectDb
        .prepare<unknown[], { count: number }>("SELECT COUNT(*) as count FROM file_content_vectors")
        .get()
      expect(fileVectors?.count).toBe(0)
    })

    it("keeps all of a deleted note's rows when one delete fails the start, and removes them at the next one", async () => {
      const vaultDir = await mkdtemp(join(tmpdir(), "embed-note-deleted-"))
      const dbDir = await mkdtemp(join(tmpdir(), "embed-note-deleted-db-"))
      onTestFinished(async () => {
        await rm(vaultDir, { recursive: true })
        await rm(dbDir, { recursive: true })
      })
      const dbPath = join(dbDir, "search.db")
      const embeddingIndex = createSearchIndex(dbPath, createMockEmbedder())
      const runUpdate = () => {
        return embeddingIndex.updateFromVault(
          {
            leadsToServerFolder: () => false,
            vaultPath: vaultDir,
            bodyTagParser: inProcessBodyTagParser,
            pdfExtractor: createInProcessPdfExtractor(vaultDir),
            maxFileBytes: 10_000_000,
          },
          logger,
        )
      }
      await writeFile(join(vaultDir, "gone.md"), "A note deleted while the server was down.")
      const firstUpdate = await runUpdate()
      await firstUpdate.embedding

      const database = new Database(dbPath)
      sqliteVec.load(database)
      onTestFinished(() => {
        database.close()
      })
      const noteRowCounts = () => {
        return database
          .prepare(
            `SELECT
               (SELECT COUNT(*) FROM note_chunks WHERE note_path = 'gone.md') AS chunks,
               (SELECT COUNT(*) FROM note_vectors WHERE chunk_id IN
                 (SELECT id FROM note_chunks WHERE note_path = 'gone.md')) AS vectors`,
          )
          .get()
      }
      expect(noteRowCounts()).toEqual({ chunks: 1, vectors: 1 })
      database.exec(`
        CREATE TRIGGER reject_gone_chunk_delete BEFORE DELETE ON note_chunks
        WHEN OLD.note_path = 'gone.md'
        BEGIN
          SELECT RAISE(ABORT, 'controlled note chunk delete failure');
        END;
      `)
      await rm(join(vaultDir, "gone.md"))

      // A SqliteError also carries its stack, so only its code and message are matched
      await expect(runUpdate()).rejects.toMatchObject({
        code: "SQLITE_CONSTRAINT_TRIGGER",
        message: "controlled note chunk delete failure",
      })

      // The other deletes rolled back with the failed one
      expect(noteRowCounts()).toEqual({ chunks: 1, vectors: 1 })
      expect(database.prepare("SELECT path FROM notes").all()).toEqual([{ path: "gone.md" }])

      database.exec("DROP TRIGGER reject_gone_chunk_delete")
      const thirdUpdate = await runUpdate()
      await thirdUpdate.embedding

      expect(noteRowCounts()).toEqual({ chunks: 0, vectors: 0 })
      expect(database.prepare("SELECT path FROM notes").all()).toEqual([])
    })
  })
})

describe("fullTextSearch created filter", () => {
  const noteCreatedOn = (createdDate: string): string => `---
title: Dated note
created: ${createdDate}
---
Shared datefilter content for boundary tests.
`

  const NOTE_WITHOUT_CREATED = `# Undated note

Shared datefilter content for boundary tests.
`

  /** Seeds three dated notes (2026-03-09 / -10 / -11) plus one without a
   *  created property, all matching the "datefilter" query term. */
  const indexWithCreatedDates = (): SearchIndex => {
    const dateIndex = createSearchIndex(":memory:")
    dateIndex.upsertNote(
      withBodyTags({
        filePath: "early.md",
        rawContent: noteCreatedOn("2026-03-09"),
        fileStat: testStat(1000),
      }),
      logger,
    )
    dateIndex.upsertNote(
      withBodyTags({
        filePath: "middle.md",
        rawContent: noteCreatedOn("2026-03-10"),
        fileStat: testStat(1000),
      }),
      logger,
    )
    dateIndex.upsertNote(
      withBodyTags({
        filePath: "late.md",
        rawContent: noteCreatedOn("2026-03-11"),
        fileStat: testStat(1000),
      }),
      logger,
    )
    dateIndex.upsertNote(
      withBodyTags({
        filePath: "undated.md",
        rawContent: NOTE_WITHOUT_CREATED,
        fileStat: testStat(1000),
      }),
      logger,
    )
    return dateIndex
  }

  it("created.on matches only notes created on that calendar day", () => {
    const dateIndex = indexWithCreatedDates()
    const results = dateIndex.fullTextSearch(
      { query: "datefilter", filters: { created: { on: "2026-03-10" } } },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["middle.md"])
  })

  it("created.before is exclusive of the boundary day", () => {
    const dateIndex = indexWithCreatedDates()
    const results = dateIndex.fullTextSearch(
      { query: "datefilter", filters: { created: { before: "2026-03-10" } } },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["early.md"])
  })

  it("created.after is exclusive of the boundary day", () => {
    const dateIndex = indexWithCreatedDates()
    const results = dateIndex.fullTextSearch(
      { query: "datefilter", filters: { created: { after: "2026-03-10" } } },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["late.md"])
  })

  it("created before and after combine into a range", () => {
    const dateIndex = indexWithCreatedDates()
    const results = dateIndex.fullTextSearch(
      {
        query: "datefilter",
        filters: { created: { after: "2026-03-09", before: "2026-03-11" } },
      },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["middle.md"])
  })

  it("a created filter never matches notes without a created property", () => {
    const dateIndex = indexWithCreatedDates()
    // Bound satisfied by every dated note — only the undated note can be
    // excluded, proving NULL exclusion rather than an over-tight bound
    const results = dateIndex.fullTextSearch(
      { query: "datefilter", filters: { created: { before: "2099-01-01" } } },
      logger,
    )
    const resultPaths = results.map((result) => result.path)
    expect(resultPaths.toSorted()).toEqual(["early.md", "late.md", "middle.md"])
  })

  it("created.on matches on the calendar day of a created value with a time component", () => {
    const dateIndex = createSearchIndex(":memory:")
    dateIndex.upsertNote(
      withBodyTags({
        filePath: "timed.md",
        rawContent: noteCreatedOn("2026-03-10T23:45:00"),
        fileStat: testStat(1000),
      }),
      logger,
    )
    // A neighbor on the adjacent day proves the filter actually ran —
    // without it, an ignored filter would return the same single result
    dateIndex.upsertNote(
      withBodyTags({
        filePath: "next-day.md",
        rawContent: noteCreatedOn("2026-03-11T00:15:00"),
        fileStat: testStat(1000),
      }),
      logger,
    )
    const results = dateIndex.fullTextSearch(
      { query: "datefilter", filters: { created: { on: "2026-03-10" } } },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["timed.md"])
  })

  it("created.on matches a created value with a space before the time", () => {
    const dateIndex = createSearchIndex(":memory:")
    dateIndex.upsertNote(
      withBodyTags({
        filePath: "spaced.md",
        rawContent: noteCreatedOn("2026-03-10 23:45"),
        fileStat: testStat(1000),
      }),
      logger,
    )
    dateIndex.upsertNote(
      withBodyTags({
        filePath: "next-day.md",
        rawContent: noteCreatedOn("2026-03-11 00:15"),
        fileStat: testStat(1000),
      }),
      logger,
    )
    const results = dateIndex.fullTextSearch(
      { query: "datefilter", filters: { created: { on: "2026-03-10" } } },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["spaced.md"])
  })

  it("rejects a malformed created date with remediation text", () => {
    const dateIndex = indexWithCreatedDates()
    expect(() => {
      dateIndex.fullTextSearch(
        { query: "datefilter", filters: { created: { on: "March 10" } } },
        logger,
      )
    }).toThrow(new Error('invalid created.on date: "March 10". Use YYYY-MM-DD (e.g. 2026-07-03).'))
  })

  it("rejects a created date the calendar lacks, saying so rather than naming the format", () => {
    const dateIndex = indexWithCreatedDates()
    expect(() => {
      dateIndex.fullTextSearch(
        {
          query: "datefilter",
          filters: { created: { before: "2026-02-31" } },
        },
        logger,
      )
    }).toThrow(
      new Error(
        'created.before date "2026-02-31" is not a calendar date. Pass a real date in YYYY-MM-DD format.',
      ),
    )
  })

  it("rejects a created.after date the calendar lacks, naming that bound", () => {
    const dateIndex = indexWithCreatedDates()
    expect(() => {
      dateIndex.fullTextSearch(
        { query: "datefilter", filters: { created: { after: "2026-04-31" } } },
        logger,
      )
    }).toThrow(
      new Error(
        'created.after date "2026-04-31" is not a calendar date. Pass a real date in YYYY-MM-DD format.',
      ),
    )
  })
})

describe("fullTextSearch modified filter", () => {
  const noteModifiedAt = (title: string): string => `---
title: ${title}
tags: [datefilter-test]
---
Shared datefilter content for mtime boundary tests.
`

  /** Seeds three notes stat-stamped minutes around the 2026-06-15 day
   *  boundaries: 23:59 the day before, midday, and 00:30 the day after —
   *  so an off-by-one on either boundary flips a test. */
  const indexWithModifiedTimes = (): SearchIndex => {
    const dateIndex = createSearchIndex(":memory:")
    dateIndex.upsertNote(
      withBodyTags({
        filePath: "day-before.md",
        rawContent: noteModifiedAt("Day before"),
        fileStat: testStat(DateTime.fromISO("2026-06-14T23:59:00").toMillis()),
      }),
      logger,
    )
    dateIndex.upsertNote(
      withBodyTags({
        filePath: "during.md",
        rawContent: noteModifiedAt("During"),
        fileStat: testStat(DateTime.fromISO("2026-06-15T12:00:00").toMillis()),
      }),
      logger,
    )
    dateIndex.upsertNote(
      withBodyTags({
        filePath: "day-after.md",
        rawContent: noteModifiedAt("Day after"),
        fileStat: testStat(DateTime.fromISO("2026-06-16T00:30:00").toMillis()),
      }),
      logger,
    )
    return dateIndex
  }

  it("modified.on matches notes touched within that server-local day", () => {
    const dateIndex = indexWithModifiedTimes()
    const results = dateIndex.fullTextSearch(
      { query: "datefilter", filters: { modified: { on: "2026-06-15" } } },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["during.md"])
  })

  it("modified.before matches strictly earlier days", () => {
    const dateIndex = indexWithModifiedTimes()
    const results = dateIndex.fullTextSearch(
      { query: "datefilter", filters: { modified: { before: "2026-06-15" } } },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["day-before.md"])
  })

  it("modified.after matches strictly later days", () => {
    const dateIndex = indexWithModifiedTimes()
    const results = dateIndex.fullTextSearch(
      { query: "datefilter", filters: { modified: { after: "2026-06-15" } } },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["day-after.md"])
  })

  it("modified after and before combine into a range", () => {
    const dateIndex = indexWithModifiedTimes()
    const results = dateIndex.fullTextSearch(
      {
        query: "datefilter",
        filters: { modified: { after: "2026-06-14", before: "2026-06-16" } },
      },
      logger,
    )
    expect(results.map((result) => result.path)).toEqual(["during.md"])
  })

  it("rejects a malformed modified date with remediation text", () => {
    const dateIndex = indexWithModifiedTimes()
    expect(() => {
      dateIndex.fullTextSearch(
        { query: "datefilter", filters: { modified: { after: "yesterday" } } },
        logger,
      )
    }).toThrow(
      new Error('invalid modified.after date: "yesterday". Use YYYY-MM-DD (e.g. 2026-07-03).'),
    )
  })

  it("rejects a modified date the calendar lacks, saying so rather than naming the format", () => {
    const dateIndex = indexWithModifiedTimes()
    expect(() => {
      dateIndex.fullTextSearch(
        {
          query: "datefilter",
          filters: { modified: { before: "2026-02-31" } },
        },
        logger,
      )
    }).toThrow(
      new Error(
        'modified.before date "2026-02-31" is not a calendar date. Pass a real date in YYYY-MM-DD format.',
      ),
    )
  })

  it("date filters AND-combine with other filters and the text query", () => {
    const dateIndex = indexWithModifiedTimes()
    // All three notes carry the datefilter-test tag — with the tag filter
    // satisfied, only the date bound can narrow the results to during.md
    const tagMatchedResults = dateIndex.fullTextSearch(
      {
        query: "datefilter",
        filters: { modified: { on: "2026-06-15" }, tags: ["datefilter-test"] },
      },
      logger,
    )
    expect(tagMatchedResults.map((result) => result.path)).toEqual(["during.md"])
    // And in reverse, during.md matches the modified bound but lacks the
    // required tag, so the tag filter must exclude it despite the date match
    const tagExcludedResults = dateIndex.fullTextSearch(
      {
        query: "datefilter",
        filters: { modified: { on: "2026-06-15" }, tags: ["nonexistent-tag"] },
      },
      logger,
    )
    expect(tagExcludedResults).toEqual([])
  })
})

// ── Canvas file content + link graph ──────────────────────────

describe("canvas note catalog reuse", () => {
  const observeCatalogScans = () => {
    const scans = vi.fn()
    const realPrepare: (this: Database.Database, source: string) => Database.Statement =
      Database.prototype.prepare
    /** The native method needs its SQLite receiver; count executions rather than preparations. */
    const prepareSpy = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
      this: Database.Database,
      source: string,
    ) {
      const statement = realPrepare.call(this, source)

      if (source.trim() === "SELECT path FROM notes") {
        const realAll = statement.all.bind(statement)
        vi.spyOn(statement, "all").mockImplementation((...allParams: unknown[]) => {
          scans()
          return realAll(...allParams)
        })
      }
      return statement
    })
    onTestFinished(() => prepareSpy.mockRestore())
    return scans
  }
  // A text-card link resolves through the note catalog; a file card is stored
  // as written and never reads it.
  const canvasWithTarget = (target?: string): string => {
    const textCard = { id: "text", type: "text", x: 0, y: 0, width: 100, height: 100 }
    const nodes = target ? [{ ...textCard, text: `[[${target}]]` }] : []
    return JSON.stringify({ nodes, edges: [] })
  }
  const saveCanvas = (search: SearchIndex, target?: string): void => {
    search.upsertFileContent(
      { filePath: "board.canvas", rawContent: canvasWithTarget(target), fileStat: testStat(1000) },
      logger,
    )
  }
  const outgoingPaths = (search: SearchIndex): string[] => {
    return search
      .getOutgoingLinks(
        { path: "board.canvas", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      )
      .map((link) => link.path)
  }

  it("avoids empty-canvas scans and shares one catalog across repeated linked saves", () => {
    const scans = observeCatalogScans()
    const search = createSearchIndex(":memory:", undefined, undefined, { fileToolsEnabled: true })
    search.upsertNote(
      withBodyTags({ filePath: "Target.md", rawContent: "targetamber", fileStat: testStat(1000) }),
      logger,
    )
    search.upsertNote(
      withBodyTags({ filePath: "Decoy.md", rawContent: "decoyquartz", fileStat: testStat(1000) }),
      logger,
    )
    scans.mockClear()
    saveCanvas(search)
    expect(scans).not.toHaveBeenCalled()
    expect(outgoingPaths(search)).toEqual([])
    for (const _unused of Array.from({ length: 12 })) saveCanvas(search, "Target")
    expect(scans).toHaveBeenCalledTimes(1)
    expect(outgoingPaths(search)).toEqual(["Target.md"])
    saveCanvas(search)
    expect(outgoingPaths(search)).toEqual([])
    expect(scans).toHaveBeenCalledTimes(1)
  })

  it("stores a canvas holding only file cards without reading the note catalog", () => {
    const scans = observeCatalogScans()
    const search = createSearchIndex(":memory:", undefined, undefined, { fileToolsEnabled: true })
    search.upsertNote(
      withBodyTags({ filePath: "Target.md", rawContent: "targetamber", fileStat: testStat(1000) }),
      logger,
    )
    scans.mockClear()
    const fileCard = { id: "file", type: "file", x: 0, y: 0, width: 100, height: 100 }
    search.upsertFileContent(
      {
        filePath: "board.canvas",
        rawContent: JSON.stringify({ nodes: [{ ...fileCard, file: "Target.md" }], edges: [] }),
        fileStat: testStat(1000),
      },
      logger,
    )

    expect(scans).not.toHaveBeenCalled()
    expect(outgoingPaths(search)).toEqual(["Target.md"])
  })

  it("refreshes the catalog after note additions, deletions and recreation with asset fallback", () => {
    const scans = observeCatalogScans()
    const search = createSearchIndex(":memory:", undefined, undefined, { fileToolsEnabled: true })
    search.upsertNonMdFile("Target.canvas", 100)
    saveCanvas(search, "Target")
    expect(outgoingPaths(search)).toEqual(["Target.canvas"])
    // Each write that adds or removes a note reads the catalog once, when it
    // re-resolves the canvas link, and the save after it reuses that read.
    scans.mockClear()
    search.upsertNote(
      withBodyTags({ filePath: "Target.md", rawContent: "targetamber", fileStat: testStat(1000) }),
      logger,
    )
    saveCanvas(search, "Target")
    expect(scans).toHaveBeenCalledTimes(1)
    expect(outgoingPaths(search)).toEqual(["Target.md"])
    scans.mockClear()
    search.removeNote("Target.md")
    saveCanvas(search, "Target")
    expect(scans).toHaveBeenCalledTimes(1)
    expect(outgoingPaths(search)).toEqual(["Target.canvas"])
    scans.mockClear()
    search.upsertNote(
      withBodyTags({
        filePath: "Target.md",
        rawContent: "recreatedopal",
        fileStat: testStat(2000),
      }),
      logger,
    )
    saveCanvas(search, "Target")
    saveCanvas(search, "Target")
    expect(scans).toHaveBeenCalledTimes(1)
    expect(outgoingPaths(search)).toEqual(["Target.md"])
  })

  it("keeps committed membership after a failed note upsert rolls back", () => {
    const poison = installStatementPoison("INSERT INTO tasks")
    const search = createSearchIndex(":memory:", undefined, undefined, { fileToolsEnabled: true })
    search.upsertNonMdFile("Target.canvas", 100)
    saveCanvas(search, "Target")
    poison.arm()
    expect(() => {
      search.upsertNote(
        withBodyTags({
          filePath: "Target.md",
          rawContent: "- [ ] task that triggers poison",
          fileStat: testStat(1000),
        }),
        logger,
      )
    }).toThrow(new Error(poison.message))
    poison.disarm()
    saveCanvas(search, "Target")
    expect(outgoingPaths(search)).toEqual(["Target.canvas"])
  })

  it("reads the note list from the index only for the first save after a start", async () => {
    const scans = observeCatalogScans()
    const directory = await mkdtemp(join(tmpdir(), "canvas-catalog-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    await writeFile(join(directory, "Target.md"), "targetamber")
    await writeFile(join(directory, "Decoy.md"), "decoyquartz")
    const canvasNames = Array.from({ length: 9 }, (_unused, position) => `board-${position}.canvas`)
    for (const canvasName of canvasNames)
      await writeFile(join(directory, canvasName), canvasWithTarget("Target"))
    const search = createSearchIndex(":memory:", undefined, undefined, { fileToolsEnabled: true })
    const update = await search.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: directory,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(directory),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await update.embedding
    await update.pdfPass
    expect(update.count).toBe(2)
    // The start resolves every link against the vault's listing
    expect(scans).not.toHaveBeenCalled()
    expect(search.getBacklinks({ path: "Target.md" }, logger).map((link) => link.path)).toEqual(
      canvasNames,
    )
    saveCanvas(search, "Target")
    expect(scans).toHaveBeenCalledTimes(1)
    expect(outgoingPaths(search)).toEqual(["Target.md"])
  })

  it("drops an uncommitted startup catalog on a late outer rollback", async () => {
    const scans = observeCatalogScans()
    const directory = await mkdtemp(join(tmpdir(), "canvas-catalog-rollback-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    await writeFile(join(directory, "Target.md"), "targetamber")
    await writeFile(join(directory, "failed.canvas"), canvasWithTarget("Target"))
    const search = createSearchIndex(":memory:", undefined, undefined, { fileToolsEnabled: true })
    search.upsertNote(
      withBodyTags({
        filePath: "Existing.md",
        rawContent: "existingquartz",
        fileStat: testStat(1000),
      }),
      logger,
    )
    saveCanvas(search, "Existing")
    const failure = new Error("controlled late startup rollback")
    const updateLogger = logger.child({ operation: "controlled-update" })
    vi.spyOn(updateLogger, "debug").mockImplementation((message) => {
      if (message === "indexed file content") throw failure
    })
    vi.spyOn(updateLogger, "warn").mockImplementation(() => {
      throw failure
    })
    await expect(
      search.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath: directory,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor: createInProcessPdfExtractor(directory),
          maxFileBytes: 10_000_000,
        },
        updateLogger,
      ),
    ).rejects.toThrow(failure)
    search.upsertNonMdFile("Target.canvas", 100)
    scans.mockClear()
    saveCanvas(search, "Target")
    expect(scans).toHaveBeenCalledTimes(1)
    expect(outgoingPaths(search)).toEqual(["Target.canvas"])
    const recovered = await search.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: directory,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(directory),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await recovered.embedding
    await recovered.pdfPass
    saveCanvas(search, "Target")
    expect(outgoingPaths(search)).toEqual(["Target.md"])
  })
})

describe("path lists links resolve against", () => {
  const saveNote = (search: SearchIndex, filePath: string, rawContent: string): void => {
    search.upsertNote(withBodyTags({ filePath, rawContent, fileStat: testStat(1000) }), logger)
  }
  const outgoingPaths = (search: SearchIndex, notePath: string): string[] => {
    return search
      .getOutgoingLinks({ path: notePath, dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger)
      .map((link) => link.path)
  }
  const indexedNotePaths = (search: SearchIndex): string[] => {
    return search
      .recentNotes({}, logger)
      .map((note) => note.path)
      .toSorted()
  }
  const INJECTED_FAILURE = "injected failure"

  // Each test fills the path lists before the change under test, so a write
  // that kept a stale list would be caught:
  // - most fill them through an edit of an existing note;
  // - the startup tests fill them through a save before the start, or
  //   through the start's own link pass.

  it("a new note resolves a link to itself and claims a stored link that named it", () => {
    const search = createSearchIndex(":memory:")
    saveNote(search, "source.md", "[[New]]")
    saveNote(search, "source.md", "[[New]] edited")

    saveNote(search, "New.md", "[[New]]")

    expect(outgoingPaths(search, "New.md")).toEqual(["New.md"])
    expect(outgoingPaths(search, "source.md")).toEqual(["New.md"])
  })

  it("a removed note's incoming links fall back to their text", () => {
    const search = createSearchIndex(":memory:")
    saveNote(search, "Target.md", "# Target")
    saveNote(search, "source.md", "[[Target]]")
    saveNote(search, "source.md", "[[Target]] edited")
    expect(outgoingPaths(search, "source.md")).toEqual(["Target.md"])

    search.removeNote("Target.md")

    expect(outgoingPaths(search, "source.md")).toEqual(["Target"])
  })

  it("a new non-markdown file claims a stored link that named it", () => {
    const search = createSearchIndex(":memory:")
    saveNote(search, "source.md", "![[photo.png]]")
    saveNote(search, "source.md", "![[photo.png]] edited")
    expect(outgoingPaths(search, "source.md")).toEqual(["photo.png"])

    search.upsertNonMdFile("assets/photo.png", 100)

    expect(outgoingPaths(search, "source.md")).toEqual(["assets/photo.png"])
  })

  it("a removed non-markdown file's incoming links fall back to their text", () => {
    const search = createSearchIndex(":memory:")
    search.upsertNonMdFile("assets/photo.png", 100)
    saveNote(search, "source.md", "![[photo.png]]")
    saveNote(search, "source.md", "![[photo.png]] edited")
    expect(outgoingPaths(search, "source.md")).toEqual(["assets/photo.png"])

    search.removeNonMdFile("assets/photo.png")

    expect(outgoingPaths(search, "source.md")).toEqual(["photo.png"])
  })

  it("two edits of an existing note resolve against the same note path list", () => {
    const search = createSearchIndex(":memory:")
    saveNote(search, "Target.md", "# Target")
    saveNote(search, "source.md", "[[Target]]")
    const originalResolveNoteOrAsset = links.resolveNoteOrAsset
    const notePathLists = new Set<readonly string[]>()
    const resolveSpy = vi.spyOn(links, "resolveNoteOrAsset").mockImplementation((params) => {
      notePathLists.add(params.allPaths)
      return originalResolveNoteOrAsset(params)
    })
    onTestFinished(() => resolveSpy.mockRestore())

    saveNote(search, "source.md", "[[Target]] edited once")
    saveNote(search, "source.md", "[[Target]] edited twice")

    expect(resolveSpy).toHaveBeenCalledTimes(2)
    expect(notePathLists.size).toBe(1)
    expect(outgoingPaths(search, "source.md")).toEqual(["Target.md"])
  })

  it("an edit after a new note's upsert fails does not resolve to the rolled-back note", () => {
    const search = createSearchIndex(":memory:")
    saveNote(search, "source.md", "[[Ghost]]")
    saveNote(search, "other.md", "# Other")
    const originalPathToLinkName = links.pathToLinkName
    // insertLink keys every link through pathToLinkName, so the failure is
    // limited to the new note's own path, which only its re-resolution step
    // passes. That step runs after the link step refilled the note list.
    const pathToLinkNameSpy = vi.spyOn(links, "pathToLinkName").mockImplementation((path) => {
      if (path === "Ghost.md") throw new Error(INJECTED_FAILURE)
      return originalPathToLinkName(path)
    })
    onTestFinished(() => pathToLinkNameSpy.mockRestore())

    expect(() => saveNote(search, "Ghost.md", "[[other]]")).toThrow(new Error(INJECTED_FAILURE))
    pathToLinkNameSpy.mockRestore()
    expect(indexedNotePaths(search)).toEqual(["other.md", "source.md"])

    saveNote(search, "source.md", "[[Ghost]] edited")

    expect(outgoingPaths(search, "source.md")).toEqual(["Ghost"])
  })

  it("an edit after a note removal fails still resolves to the note the rollback kept", () => {
    const search = createSearchIndex(":memory:")
    saveNote(search, "Target.md", "# Target")
    saveNote(search, "source.md", "[[Target]]")
    saveNote(search, "other.md", "[[Target]]")
    // The removal's re-resolution reads the note list, without Target.md, and
    // then calls links.resolveNoteOrAsset, which fails.
    const resolveSpy = vi.spyOn(links, "resolveNoteOrAsset").mockImplementationOnce(() => {
      throw new Error(INJECTED_FAILURE)
    })
    onTestFinished(() => resolveSpy.mockRestore())

    expect(() => search.removeNote("Target.md")).toThrow(new Error(INJECTED_FAILURE))
    resolveSpy.mockRestore()
    expect(indexedNotePaths(search)).toEqual(["Target.md", "other.md", "source.md"])

    saveNote(search, "other.md", "[[Target]] edited")

    expect(outgoingPaths(search, "other.md")).toEqual(["Target.md"])
  })

  it("an edit after a new file's upsert fails does not resolve to the rolled-back file", () => {
    const search = createSearchIndex(":memory:")
    saveNote(search, "source.md", "![[photo.png]]")
    saveNote(search, "other.md", "# Other")
    // The new file's re-resolution reads the file list, with the new file, and
    // then calls links.resolveNoteOrAsset, which fails.
    const resolveSpy = vi.spyOn(links, "resolveNoteOrAsset").mockImplementationOnce(() => {
      throw new Error(INJECTED_FAILURE)
    })
    onTestFinished(() => resolveSpy.mockRestore())

    expect(() => search.upsertNonMdFile("assets/photo.png", 100)).toThrow(
      new Error(INJECTED_FAILURE),
    )
    resolveSpy.mockRestore()

    saveNote(search, "other.md", "![[photo.png]]")

    expect(outgoingPaths(search, "other.md")).toEqual(["photo.png"])
  })

  it("an edit after a file removal fails still resolves to the file the rollback kept", () => {
    const search = createSearchIndex(":memory:")
    search.upsertNonMdFile("assets/photo.png", 100)
    saveNote(search, "source.md", "![[photo.png]]")
    saveNote(search, "other.md", "# Other")
    // The removal's re-resolution reads the file list, without the file, and
    // then calls links.resolveNoteOrAsset, which fails.
    const resolveSpy = vi.spyOn(links, "resolveNoteOrAsset").mockImplementationOnce(() => {
      throw new Error(INJECTED_FAILURE)
    })
    onTestFinished(() => resolveSpy.mockRestore())

    expect(() => search.removeNonMdFile("assets/photo.png")).toThrow(new Error(INJECTED_FAILURE))
    resolveSpy.mockRestore()

    saveNote(search, "other.md", "![[photo.png]]")

    expect(outgoingPaths(search, "other.md")).toEqual(["assets/photo.png"])
  })

  /** A vault holding source.md, which links to photo.png, and assets/photo.png. */
  const createPhotoVault = async (): Promise<string> => {
    const directory = await mkdtemp(join(tmpdir(), "path-lists-update-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    await mkdir(join(directory, "assets"))
    await writeFile(join(directory, "source.md"), "![[photo.png]]")
    await writeFile(join(directory, "assets/photo.png"), "binary")
    return directory
  }
  const updateParams = (vaultPath: string) => {
    return {
      leadsToServerFolder: () => false,
      vaultPath,
      bodyTagParser: inProcessBodyTagParser,
      pdfExtractor: createInProcessPdfExtractor(vaultPath),
      maxFileBytes: 10_000_000,
    }
  }

  it("a start resolves file links against the files it indexes, not a list read before it", async () => {
    const vaultPath = await createPhotoVault()
    const search = createSearchIndex(":memory:")
    search.upsertNonMdFile("old/photo.png", 100)
    saveNote(search, "source.md", "![[photo.png]]")
    expect(outgoingPaths(search, "source.md")).toEqual(["old/photo.png"])

    const update = await search.updateFromVault(updateParams(vaultPath), logger)
    await update.embedding
    await update.pdfPass

    expect(outgoingPaths(search, "source.md")).toEqual(["assets/photo.png"])
  })

  it("a link saved after a start rolls back does not resolve to a file the rollback removed", async () => {
    const vaultPath = await createPhotoVault()
    // The canvas is indexed after the start's link pass has read the file
    // list, and its failure rolls the whole start back.
    await writeFile(join(vaultPath, "failed.canvas"), JSON.stringify({ nodes: [], edges: [] }))
    const search = createSearchIndex(":memory:", undefined, undefined, { fileToolsEnabled: true })
    const updateLogger = logger.child({ operation: "controlled-update" })
    vi.spyOn(updateLogger, "debug").mockImplementation((message) => {
      if (message === "indexed file content") throw new Error(INJECTED_FAILURE)
    })
    vi.spyOn(updateLogger, "warn").mockImplementation(() => {
      throw new Error(INJECTED_FAILURE)
    })

    await expect(search.updateFromVault(updateParams(vaultPath), updateLogger)).rejects.toThrow(
      new Error(INJECTED_FAILURE),
    )
    expect(indexedNotePaths(search)).toEqual([])

    saveNote(search, "other.md", "![[photo.png]]")

    expect(outgoingPaths(search, "other.md")).toEqual(["photo.png"])
  })
})

describe("vectors reused by chunk text", () => {
  /** A vector unique to each text, so a row holding another text's vector fails */
  const vectorForText = (text: string): Float32Array => {
    const digest = createHash("sha256").update(text).digest()
    return Float32Array.from({ length: 384 }, (_, position) => (digest[position % 32] ?? 0) / 255)
  }

  const createTextVectorEmbedder = (): RecordingEmbedder => ({
    ...DEFAULT_MODEL_STUB,
    embedPassage: vi.fn((text: string) => Promise.resolve(vectorForText(text))),
    embedPassages: vi.fn((texts: readonly string[]) => Promise.resolve(texts.map(vectorForText))),
  })

  /** A section of distinct words, long enough that a note of several sections
   *  is split into one chunk per section */
  const section = (name: string): string => {
    const words = Array.from({ length: 130 }, (_, wordIndex) => `${name}word${String(wordIndex)}`)
    return `## ${name}\n\n${words.join(" ")}\n`
  }

  const noteOf = (sectionNames: readonly string[]): string => {
    return sectionNames.map(section).join("\n")
  }

  type StoredChunkRow = { id: number; chunk_index: number; chunk_text: string; embedding: Buffer }

  const readStoredChunks = (
    fixture: Awaited<ReturnType<typeof createEmbeddingRaceIndex>>,
    sourceKind: "note" | "file",
  ): StoredChunkRow[] => {
    const chunkTable = sourceKind === "note" ? "note_chunks" : "file_content_chunks"
    const vectorTable = sourceKind === "note" ? "note_vectors" : "file_content_vectors"
    return fixture.inspect
      .prepare<[], StoredChunkRow>(
        `SELECT chunk.id, chunk.chunk_index, chunk.chunk_text, vector.embedding
         FROM ${chunkTable} AS chunk
         JOIN ${vectorTable} AS vector ON vector.chunk_id = chunk.id
         ORDER BY chunk.chunk_index`,
      )
      .all()
  }

  /** Each stored row paired with its own vector and with the vector its text should have */
  const vectorsAgainstText = (rows: readonly StoredChunkRow[]) => ({
    stored: rows.map((row) => ({ index: row.chunk_index, vector: row.embedding })),
    expected: rows.map((row) => ({
      index: row.chunk_index,
      vector: Buffer.from(vectorForText(row.chunk_text).buffer),
    })),
  })

  const saveAndEmbed = async (
    fixture: Awaited<ReturnType<typeof createEmbeddingRaceIndex>>,
    content: string,
  ): Promise<void> => {
    await fixture.embed(fixture.upsert(content))
  }

  const sourceKinds = [
    { label: "note", sourceKind: "note" },
    { label: "file", sourceKind: "file" },
  ] as const

  it.each(sourceKinds)(
    "$label: a top insertion calls the model only for new text, and every row keeps its own text's vector",
    async ({ sourceKind }) => {
      const embedder = createTextVectorEmbedder()
      const fixture = await createEmbeddingRaceIndex(sourceKind, embedder)
      await saveAndEmbed(fixture, noteOf(["alpha", "beta", "gamma", "delta", "epsilon"]))
      const textsBefore = new Set(
        readStoredChunks(fixture, sourceKind).map((row) => row.chunk_text),
      )
      embedder.embedPassage.mockClear()

      await saveAndEmbed(fixture, noteOf(["zeta", "alpha", "beta", "gamma", "delta", "epsilon"]))

      const rowsAfter = readStoredChunks(fixture, sourceKind)
      const newTexts = rowsAfter
        .map((row) => row.chunk_text)
        .filter((text) => !textsBefore.has(text))
      expect(newTexts.length).toBeLessThan(rowsAfter.length - 1)
      expect(embedder.embedPassage).toHaveBeenCalledTimes(newTexts.length)
      for (const text of newTexts) expect(embedder.embedPassage).toHaveBeenCalledWith(text)
      const { stored, expected } = vectorsAgainstText(rowsAfter)
      expect(stored).toEqual(expected)
    },
  )

  it.each(sourceKinds)(
    "$label: a long run of chunks that reuse a stored vector yields to the event loop",
    async ({ sourceKind }) => {
      const embedder = createTextVectorEmbedder()
      const fixture = await createEmbeddingRaceIndex(sourceKind, embedder)
      // 2,560 one-line sections with the same text: one model call for the
      // first section, 2,559 chunks that reuse its vector without awaiting
      // anything, and one more call for the table-of-contents chunk
      const content = Array.from({ length: 2_560 }, () => "## same\nword").join("\n")

      // Counts the turns of the event loop while the embed runs. The counter
      // stops when the test ends, so a failed embed cannot leave it running.
      let eventLoopTurns = 0
      let embedRunning = true
      onTestFinished(() => {
        embedRunning = false
      })
      const countTurn = (): void => {
        if (!embedRunning) return
        eventLoopTurns++
        setImmediate(countTurn)
      }
      setImmediate(countTurn)
      await saveAndEmbed(fixture, content)
      embedRunning = false

      expect(embedder.embedPassage).toHaveBeenCalledTimes(2)
      // Nothing else in the embed waits for the event loop, so each turn is
      // one yield: before chunks 256, 512 and so on up to 2,560, the
      // table-of-contents chunk
      expect(eventLoopTurns).toBe(10)
    },
  )

  it.each(sourceKinds)(
    "$label: two new chunks with identical text call the model once and both hold its vector",
    async ({ sourceKind }) => {
      const embedder = createTextVectorEmbedder()
      const fixture = await createEmbeddingRaceIndex(sourceKind, embedder)
      await saveAndEmbed(fixture, noteOf(["alpha", "beta", "gamma", "delta"]))
      const textsBefore = new Set(
        readStoredChunks(fixture, sourceKind).map((row) => row.chunk_text),
      )
      embedder.embedPassage.mockClear()

      await saveAndEmbed(fixture, noteOf(["twin", "twin", "alpha", "beta", "gamma", "delta"]))

      const rowsAfter = readStoredChunks(fixture, sourceKind)
      const twinRows = rowsAfter.filter((row) => row.chunk_text.includes("twinword0"))
      const distinctNewTexts = [
        ...new Set(rowsAfter.map((row) => row.chunk_text).filter((text) => !textsBefore.has(text))),
      ]
      expect(twinRows.map((row) => row.chunk_index)).toEqual([0, 1])
      expect(embedder.embedPassage).toHaveBeenCalledTimes(distinctNewTexts.length)
      for (const text of distinctNewTexts) expect(embedder.embedPassage).toHaveBeenCalledWith(text)
      const { stored, expected } = vectorsAgainstText(rowsAfter)
      expect(stored).toEqual(expected)
    },
  )

  it.each(sourceKinds)(
    "$label: an unchanged save calls no model and rewrites no rows",
    async ({ sourceKind }) => {
      const embedder = createTextVectorEmbedder()
      const fixture = await createEmbeddingRaceIndex(sourceKind, embedder)
      const content = noteOf(["alpha", "beta", "gamma", "delta"])
      await saveAndEmbed(fixture, content)
      const rowIdsBefore = readStoredChunks(fixture, sourceKind).map((row) => row.id)
      embedder.embedPassage.mockClear()

      await saveAndEmbed(fixture, content)

      expect(embedder.embedPassage).not.toHaveBeenCalled()
      expect(readStoredChunks(fixture, sourceKind).map((row) => row.id)).toEqual(rowIdsBefore)
    },
  )

  it.each(sourceKinds)(
    "$label: an edit overwrites a chunk's vector where it is, in an older block too",
    async ({ sourceKind }) => {
      const embedder = createTextVectorEmbedder()
      const fixture = await createEmbeddingRaceIndex(sourceKind, embedder)
      const vectorTable = sourceKind === "note" ? "note_vectors" : "file_content_vectors"
      // Vectors of no chunk that fill the first block, whose first slot the source's vector has,
      // and open a second one
      const insertVector = fixture.inspect.prepare(
        `INSERT INTO ${vectorTable} (chunk_id, embedding) VALUES (?, ?)`,
      )
      const insertOtherVectors = fixture.inspect.transaction(() => {
        const otherVector = Buffer.from(vectorForText("another text").buffer)
        for (let key = 1; key <= 1_024; key++)
          insertVector.run(BigInt(1_000_000 + key), otherVector)
      })
      const findVectorSlot = (chunkId: number | undefined): unknown => {
        return fixture.inspect
          .prepare(
            `SELECT chunk_id AS block, chunk_offset AS slot FROM ${vectorTable}_rowids WHERE rowid = ?`,
          )
          .get(chunkId)
      }
      await saveAndEmbed(fixture, "the first draft")
      const [rowBefore] = readStoredChunks(fixture, sourceKind)
      insertOtherVectors()

      await saveAndEmbed(fixture, "the second draft")

      const rowsAfter = readStoredChunks(fixture, sourceKind)
      expect(rowsAfter.map(({ id, chunk_text }) => ({ id, chunk_text }))).toEqual([
        { id: rowBefore?.id, chunk_text: "reuse\n\nthe second draft" },
      ])
      expect(findVectorSlot(rowBefore?.id)).toEqual({ block: 1, slot: 0 })
      const { stored, expected } = vectorsAgainstText(rowsAfter)
      expect(stored).toEqual(expected)
    },
  )

  /** An index whose vector table holds four blocks, each with one short source's vector. The long
   *  sources that filled the blocks are deleted. */
  const createIndexWithSparseVectors = async (
    sourceKind: "note" | "file",
    embedder: RecordingEmbedder,
  ) => {
    const fixture = await createEmbeddingRaceIndex(sourceKind, embedder)
    const vectorTable = sourceKind === "note" ? "note_vectors" : "file_content_vectors"
    const countBlocks = (): unknown => {
      return fixture.inspect.prepare(`SELECT COUNT(*) FROM ${vectorTable}_chunks`).pluck().get()
    }
    const embedSource = async (name: string, content: string): Promise<void> => {
      const source = { rawContent: content, fileStat: testStat(1000) }

      if (sourceKind === "note") {
        const notePath = `${name}.md`
        const sourceVersion = fixture.searchIndex.upsertNote(
          withBodyTags({ filePath: notePath, ...source }),
          logger,
        )
        await fixture.searchIndex.embedNote({ notePath, sourceVersion }, logger)
        return
      }
      const filePath = `${name}.txt`
      const sourceVersion = fixture.searchIndex.upsertFileContent({ filePath, ...source }, logger)
      await fixture.searchIndex.embedFileContent({ filePath, sourceVersion }, logger)
    }
    const removeSource = (name: string): void => {
      if (sourceKind === "note") {
        fixture.searchIndex.removeNote(`${name}.md`)
        return
      }
      fixture.searchIndex.removeFileContent({ filePath: `${name}.txt` }, logger)
    }
    // A short source before each long one, so every block of 1,024 vectors keeps one that stays.
    // The long ones repeat one section, so they call the model twice each.
    const longContent = Array.from({ length: 1_023 }, () => "## same\nword").join("\n")
    const names = ["one", "two", "three", "four"]
    for (const name of names) {
      await embedSource(`short ${name}`, `the ${name} short text`)
      await embedSource(`long ${name}`, longContent)
    }
    for (const name of names) removeSource(`long ${name}`)
    expect(countBlocks()).toBe(4)
    return { ...fixture, countBlocks, embedSource }
  }

  it.each(sourceKinds)(
    "$label: embedding a source compacts a vector table that deletions left almost empty",
    async ({ sourceKind }) => {
      const fixture = await createIndexWithSparseVectors(sourceKind, createTextVectorEmbedder())

      await fixture.embedSource("last", "the last short text")

      // Five vectors need one block, so at most two may stay
      await vi.waitFor(() => {
        expect(fixture.countBlocks()).toBe(2)
      })
      const rowsAfter = readStoredChunks(fixture, sourceKind)
      expect(rowsAfter.map((row) => row.chunk_text).toSorted()).toEqual([
        "last\n\nthe last short text",
        "short four\n\nthe four short text",
        "short one\n\nthe one short text",
        "short three\n\nthe three short text",
        "short two\n\nthe two short text",
      ])
      const { stored, expected } = vectorsAgainstText(rowsAfter)
      expect(stored).toEqual(expected)
    },
  )

  it("a compaction waits while a tool call runs", async () => {
    const fixture = await createIndexWithSparseVectors("note", createTextVectorEmbedder())
    const call = Promise.withResolvers<undefined>()
    const trackedCall = fixture.searchIndex.trackForegroundWork(() => call.promise)
    onTestFinished(() => {
      call.resolve(undefined)
    })

    // A save that changes nothing calls no model, so only the compaction waits for the tool call
    await fixture.embedSource("short one", "the one short text")
    await letQueuedWorkRun()

    expect(fixture.countBlocks()).toBe(4)

    call.resolve(undefined)
    await trackedCall

    await vi.waitFor(() => {
      expect(fixture.countBlocks()).toBe(2)
    })
  })

  it("an edit that waits for the model during a compaction keeps every vector with its own text", async () => {
    const embedder = createTextVectorEmbedder()
    const fixture = await createIndexWithSparseVectors("note", embedder)
    const call = Promise.withResolvers<undefined>()
    const modelCall = Promise.withResolvers<Float32Array>()
    const editedText = "short two\n\nthe edited text"
    onTestFinished(() => {
      call.resolve(undefined)
      modelCall.resolve(vectorForText(editedText))
    })
    embedder.embedPassage.mockClear()
    embedder.embedPassage.mockReturnValueOnce(modelCall.promise)
    // The tool call holds the compaction until the edit waits too, because an edit that came first
    // would keep any other save from starting one
    const trackedCall = fixture.searchIndex.trackForegroundWork(() => call.promise)
    await fixture.embedSource("short one", "the one short text")
    const edit = fixture.embedSource("short two", "the edited text")
    call.resolve(undefined)
    await trackedCall
    await vi.waitFor(() => {
      expect(embedder.embedPassage).toHaveBeenCalledTimes(1)
      expect(fixture.countBlocks()).toBe(2)
    })

    modelCall.resolve(vectorForText(editedText))
    await edit

    const rowsAfter = readStoredChunks(fixture, "note")
    expect(rowsAfter.map((row) => row.chunk_text).toSorted()).toEqual([
      "short four\n\nthe four short text",
      "short one\n\nthe one short text",
      "short three\n\nthe three short text",
      editedText,
    ])
    const { stored, expected } = vectorsAgainstText(rowsAfter)
    expect(stored).toEqual(expected)
  })

  // Shortening worked before reuse too, so this guards that reuse never keeps the old tail
  it.each(sourceKinds)(
    "$label: a shortened source loses its stale tail and keeps every other vector",
    async ({ sourceKind }) => {
      const embedder = createTextVectorEmbedder()
      const fixture = await createEmbeddingRaceIndex(sourceKind, embedder)
      await saveAndEmbed(fixture, noteOf(["alpha", "beta", "gamma", "delta", "epsilon"]))
      const chunkCountBefore = readStoredChunks(fixture, sourceKind).length

      await saveAndEmbed(fixture, noteOf(["beta", "gamma", "delta", "epsilon"]))

      const rowsAfter = readStoredChunks(fixture, sourceKind)
      expect(rowsAfter.map((row) => row.chunk_index)).toEqual(
        Array.from({ length: rowsAfter.length }, (_, position) => position),
      )
      expect(rowsAfter.length).toBe(chunkCountBefore - 1)
      expect(fixture.vectorCount()).toBe(rowsAfter.length)
      const { stored, expected } = vectorsAgainstText(rowsAfter)
      expect(stored).toEqual(expected)
    },
  )

  it.each(sourceKinds)(
    "$label: a failed stale-tail delete keeps every chunk row's vector",
    async ({ sourceKind }) => {
      const fixture = await createEmbeddingRaceIndex(sourceKind, createTextVectorEmbedder())
      await saveAndEmbed(fixture, noteOf(["alpha", "beta", "gamma", "delta", "epsilon"]))
      const chunkTable = sourceKind === "note" ? "note_chunks" : "file_content_chunks"
      const chunkRowCount = (): unknown => {
        return fixture.inspect.prepare(`SELECT COUNT(*) AS count FROM ${chunkTable}`).get()
      }
      const chunkRowsBefore = chunkRowCount()
      fixture.inspect.exec(`
        CREATE TRIGGER reject_stale_tail_delete BEFORE DELETE ON ${chunkTable}
        BEGIN
          SELECT RAISE(ABORT, 'controlled stale tail delete failure');
        END;
      `)

      await expect(
        saveAndEmbed(fixture, noteOf(["alpha", "beta", "gamma", "delta"])),
        // A SqliteError also carries its stack, so only its code and message are matched
      ).rejects.toMatchObject({
        code: "SQLITE_CONSTRAINT_TRIGGER",
        message: "controlled stale tail delete failure",
      })

      // The vector delete rolled back with the failed chunk delete
      expect(chunkRowCount()).toEqual(chunkRowsBefore)
      expect(chunkRowCount()).toEqual({ count: fixture.vectorCount() })
    },
  )
})

describe("background embedding waits for foreground work", () => {
  /** Holds a tracked call open until the returned release runs */
  const holdForegroundCall = (searchIndex: SearchIndex) => {
    const call = Promise.withResolvers<undefined>()
    const tracked = searchIndex.trackForegroundWork(() => call.promise)
    return async (): Promise<void> => {
      call.resolve(undefined)
      await tracked
    }
  }

  const MEMORY_FILE_CONTENT = "## Practices\n\n- **2026-07-01**: Keep current entries."

  it.each([
    { label: "note chunks", sourceKind: "note" },
    { label: "file chunks", sourceKind: "file" },
  ] as const)(
    "$label wait while a tool call runs and embed after it returns",
    async ({ sourceKind }) => {
      const fixture = await createEmbeddingRaceIndex(sourceKind)
      const content = "Body text that the background job embeds."
      const sourceVersion = fixture.upsert(content)
      const releaseCall = holdForegroundCall(fixture.searchIndex)

      const embedding = fixture.embed(sourceVersion)
      await letQueuedWorkRun()

      expect(fixture.embedder.embedPassage).not.toHaveBeenCalled()

      await releaseCall()
      await embedding

      expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(1)
      expect(fixture.vectorCount()).toBe(1)
    },
  )

  it("a chunk's model call runs after 5 seconds while a tool call is still running", async () => {
    const fixture = await createEmbeddingRaceIndex("note")
    const content = "Body text that the background job embeds."
    const sourceVersion = fixture.upsert(content)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const call = Promise.withResolvers<undefined>()
    const trackedCall = fixture.searchIndex.trackForegroundWork(() => call.promise)
    onTestFinished(async () => {
      call.resolve(undefined)
      await trackedCall
    })

    const embedding = fixture.embed(sourceVersion)
    await vi.advanceTimersByTimeAsync(4999)

    expect(fixture.embedder.embedPassage).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    await embedding

    expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(1)
    expect(fixture.vectorCount()).toBe(1)
  })

  it("a memory-entry batch runs after 5 seconds while a tool call is still running", async () => {
    const embedder = createSameVectorEmbedder()
    const searchIndex = createSearchIndex(":memory:", embedder, undefined, {
      memoryDir: "About Me",
    })
    const notePath = "About Me/Practices.md"
    const sourceVersion = seedEmbeddingSource(searchIndex, {
      notePath,
      rawContent: MEMORY_FILE_CONTENT,
    })
    // The first pass stores the note's chunks but no entry vectors, so the
    // second pass has work for the memory loop alone
    embedder.embedPassages.mockRejectedValueOnce(new Error("model unavailable"))
    await expect(searchIndex.embedNote({ notePath, sourceVersion }, logger)).rejects.toThrow(
      new Error("model unavailable"),
    )
    embedder.embedPassages.mockClear()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const call = Promise.withResolvers<undefined>()
    const trackedCall = searchIndex.trackForegroundWork(() => call.promise)
    onTestFinished(async () => {
      call.resolve(undefined)
      await trackedCall
    })

    const embedding = searchIndex.embedNote({ notePath, sourceVersion }, logger)
    await vi.advanceTimersByTimeAsync(4999)

    expect(embedder.embedPassages).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    await embedding

    expect(embedder.embedPassages).toHaveBeenCalledTimes(1)
  })

  it("memory-entry batches wait while a tool call runs and embed after it returns", async () => {
    const embedder = createSameVectorEmbedder()
    const searchIndex = createSearchIndex(":memory:", embedder, undefined, {
      memoryDir: "About Me",
    })
    const notePath = "About Me/Practices.md"
    const sourceVersion = seedEmbeddingSource(searchIndex, {
      notePath,
      rawContent: MEMORY_FILE_CONTENT,
    })
    // The first pass stores the note's chunks but no entry vectors, so the
    // second pass has work for the memory loop alone
    embedder.embedPassages.mockRejectedValueOnce(new Error("model unavailable"))
    await expect(searchIndex.embedNote({ notePath, sourceVersion }, logger)).rejects.toThrow(
      new Error("model unavailable"),
    )
    embedder.embedPassage.mockClear()
    embedder.embedPassages.mockClear()
    const releaseCall = holdForegroundCall(searchIndex)

    const embedding = searchIndex.embedNote({ notePath, sourceVersion }, logger)
    await letQueuedWorkRun()

    expect(embedder.embedPassage).not.toHaveBeenCalled()
    expect(embedder.embedPassages).not.toHaveBeenCalled()

    await releaseCall()
    await embedding

    expect(embedder.embedPassages).toHaveBeenCalledTimes(1)
  })

  it.each([
    { label: "note", sourceKind: "note" },
    { label: "file", sourceKind: "file" },
  ] as const)(
    "a $label job superseded during the wait makes no model call",
    async ({ sourceKind }) => {
      const fixture = await createEmbeddingRaceIndex(sourceKind)
      const firstVersion = fixture.upsert("First body text.")
      const releaseCall = holdForegroundCall(fixture.searchIndex)

      const firstEmbedding = fixture.embed(firstVersion)
      await letQueuedWorkRun()
      fixture.upsert("Second body text.")
      await releaseCall()
      await firstEmbedding

      expect(fixture.embedder.embedPassage).not.toHaveBeenCalled()
      expect(fixture.vectorCount()).toBe(0)
    },
  )
})

describe("canvas file content and links", () => {
  /** Saves Boards/source.canvas with one card per entry, stacked top to bottom. */
  const saveSourceCanvas = (
    canvasIndex: SearchIndex,
    cards: ReadonlyArray<Record<string, unknown>>,
  ): void => {
    const nodes = cards.map((card, position) => ({
      id: `card-${position}`,
      x: 0,
      y: position * 100,
      width: 100,
      height: 100,
      ...card,
    }))
    canvasIndex.upsertFileContent(
      {
        filePath: "Boards/source.canvas",
        rawContent: JSON.stringify({ nodes, edges: [] }),
        fileStat: testStat(1000, 100),
      },
      logger,
    )
  }

  /** Notes and files that the shorter link forms below must tell apart. */
  const seedLinkTargets = (canvasIndex: SearchIndex): void => {
    for (const notePath of ["Notes/Plan.md", "Notes/Route.md", "deep/Plan.md"]) {
      canvasIndex.upsertNote(
        withBodyTags({ filePath: notePath, rawContent: "targetamber", fileStat: testStat(1000) }),
        logger,
      )
    }
    for (const assetPath of [
      "photos/Sunset.png",
      "photo.png.canvas",
      "a/photo.png",
      "Route.canvas",
      "assets/map.canvas",
    ]) {
      canvasIndex.upsertNonMdFile(assetPath, 42)
    }
    canvasIndex.upsertNonMdFile("Boards/source.canvas", 100)
  }

  const outgoingExistence = (canvasIndex: SearchIndex): { path: string; exists: boolean }[] => {
    return canvasIndex
      .getOutgoingLinks(
        { path: "Boards/source.canvas", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      )
      .map((link) => ({ path: link.path, exists: link.exists }))
  }

  it.each([{ fileToolsEnabled: true }, { fileToolsEnabled: false }])(
    "resolves text-card links to existing notes and assets with file tools $fileToolsEnabled",
    ({ fileToolsEnabled }) => {
      const canvasIndex = createSearchIndex(":memory:", undefined, undefined, { fileToolsEnabled })
      seedLinkTargets(canvasIndex)
      const linkTexts = [
        "[[../Notes/Plan.md]]",
        "[[Sunset.png]]",
        "[[sunset.png]]",
        "[[photo.png]]",
        "[[Route]]",
        "[[../assets/map.canvas]]",
        "[[missing.png]]",
      ]
      saveSourceCanvas(
        canvasIndex,
        linkTexts.map((text) => ({ type: "text", text })),
      )

      expect(outgoingExistence(canvasIndex)).toEqual([
        { path: "Notes/Plan.md", exists: true },
        { path: "Notes/Route.md", exists: true },
        { path: "a/photo.png", exists: true },
        { path: "assets/map.canvas", exists: true },
        { path: "missing.png", exists: false },
        { path: "photos/Sunset.png", exists: true },
      ])
      expect(
        canvasIndex.getBacklinks({ path: "Notes/Plan.md" }, logger).map((link) => link.path),
      ).toEqual(["Boards/source.canvas"])
      expect(
        canvasIndex.getBacklinks({ path: "assets/map.canvas" }, logger).map((link) => link.path),
      ).toEqual(["Boards/source.canvas"])
      expect(
        canvasIndex.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger),
      ).toEqual({
        count: 1,
        excludedCount: 0,
      })
      canvasIndex.upsertNonMdFile("other/unchanged.txt", 12)
      expect(
        canvasIndex.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger),
      ).toEqual({
        count: 1,
        excludedCount: 0,
      })
    },
  )

  it.each([{ fileToolsEnabled: true }, { fileToolsEnabled: false }])(
    "stores each file card as the exact path it names with file tools $fileToolsEnabled",
    ({ fileToolsEnabled }) => {
      const canvasIndex = createSearchIndex(":memory:", undefined, undefined, { fileToolsEnabled })
      seedLinkTargets(canvasIndex)
      const cardFiles = [
        "Notes/Plan.md",
        "photos/Sunset.png",
        "assets/map.canvas",
        "../Notes/Route.md",
        "Sunset.png",
        "Route",
        "missing.png",
      ]
      saveSourceCanvas(
        canvasIndex,
        cardFiles.map((file) => ({ type: "file", file })),
      )

      expect(outgoingExistence(canvasIndex)).toEqual([
        { path: "../Notes/Route.md", exists: false },
        { path: "Notes/Plan.md", exists: true },
        { path: "Route", exists: false },
        { path: "Sunset.png", exists: false },
        { path: "assets/map.canvas", exists: true },
        { path: "missing.png", exists: false },
        { path: "photos/Sunset.png", exists: true },
      ])
      expect(
        canvasIndex.getBacklinks({ path: "Notes/Plan.md" }, logger).map((link) => link.path),
      ).toEqual(["Boards/source.canvas"])
      expect(canvasIndex.getBacklinks({ path: "Notes/Route.md" }, logger)).toEqual([])
    },
  )

  it.each([{ fileToolsEnabled: true }, { fileToolsEnabled: false }])(
    "links a canvas to the image its group shows as a background with file tools $fileToolsEnabled",
    ({ fileToolsEnabled }) => {
      const canvasIndex = createSearchIndex(":memory:", undefined, undefined, { fileToolsEnabled })
      seedLinkTargets(canvasIndex)
      saveSourceCanvas(canvasIndex, [
        { type: "group", background: "photos/Sunset.png" },
        { type: "group", background: "Sunset.png" },
        { type: "group", background: "https://example.com/map.png" },
      ])

      expect(outgoingExistence(canvasIndex)).toEqual([
        { path: "Sunset.png", exists: false },
        { path: "https://example.com/map.png", exists: false },
        { path: "photos/Sunset.png", exists: true },
      ])
      expect(
        canvasIndex.getBacklinks({ path: "photos/Sunset.png" }, logger).map((link) => link.path),
      ).toEqual(["Boards/source.canvas"])
    },
  )

  it("counts a note named only by a group's background as linked, not as an orphan", () => {
    const canvasIndex = createSearchIndex(":memory:")
    seedLinkTargets(canvasIndex)
    saveSourceCanvas(canvasIndex, [{ type: "group", background: "Notes/Plan.md" }])

    expect(canvasIndex.findOrphans({}, logger).map((orphan) => orphan.path)).toEqual([
      "Notes/Route.md",
      "deep/Plan.md",
    ])
    expect(canvasIndex.getBacklinks({ path: "Notes/Plan.md" }, logger)).toEqual([
      { path: "Boards/source.canvas", title: "source", bytes: 100 },
    ])
  })

  it("counts a group background with no file, or with a web address, as a broken link", () => {
    const canvasIndex = createSearchIndex(":memory:")
    seedLinkTargets(canvasIndex)
    saveSourceCanvas(canvasIndex, [
      { type: "group", background: "photos/Sunset.png" },
      { type: "group", background: "photos/gone.png" },
      { type: "group", background: "https://example.com/map.png" },
    ])

    expect(
      canvasIndex.brokenLinkCount({ dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT }, logger),
    ).toEqual({ count: 2, excludedCount: 0 })
  })

  const CANVAS_WITH_FILE_NODES = JSON.stringify({
    nodes: [
      {
        id: "t1",
        type: "text",
        x: 0,
        y: 0,
        width: 200,
        height: 100,
        text: "Architecture overview with deployment details",
      },
      {
        id: "f1",
        type: "file",
        x: 300,
        y: 0,
        width: 400,
        height: 200,
        file: "Projects/vault-cortex.md",
      },
      {
        id: "f2",
        type: "file",
        x: 300,
        y: 250,
        width: 400,
        height: 200,
        file: "Notes/design-doc.md",
      },
    ],
    edges: [],
  })

  describe("with fileToolsEnabled", () => {
    it("upsertFileContent indexes canvas content into file_content_fts", async () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      fileIndex.upsertNonMdFile("Diagrams/arch.canvas", 500)
      fileIndex.upsertFileContent(
        {
          filePath: "Diagrams/arch.canvas",
          rawContent: CANVAS_WITH_FILE_NODES,
          fileStat: testStat(5000, 500),
        },
        logger,
      )
      const { results } = await fileIndex.hybridSearch({ query: "architecture deployment" }, logger)
      const canvasResult = results.find((result) => result.path === "Diagrams/arch.canvas")
      expect(canvasResult).toEqual({
        path: "Diagrams/arch.canvas",
        title: "arch",
        snippet: expect.any(String),
        // Rank-1 RRF (1/61 + 0.05) scaled by the shipped file-leg weight 0.5
        score: 0.0332,
        tags: [],
        folder: "Diagrams",
        type: null,
        kind: "file",
        extension: ".canvas",
        modified: isoFromMillis(5000),
        bytes: 500,
      })
    })

    it("reports a file's full parent folder and a note's top-level folder", async () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      fileIndex.upsertNote(
        withBodyTags({
          filePath: "Diagrams/System/plan.md",
          rawContent: "# Plan\n\nThe architecture deployment plan.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      fileIndex.upsertNonMdFile("Diagrams/System/arch.canvas", 500)
      fileIndex.upsertFileContent(
        {
          filePath: "Diagrams/System/arch.canvas",
          rawContent: CANVAS_WITH_FILE_NODES,
          fileStat: testStat(5000, 500),
        },
        logger,
      )

      const { results } = await fileIndex.hybridSearch({ query: "architecture deployment" }, logger)
      const foldersByPath = results
        .map(({ path, folder }) => ({ path, folder }))
        .toSorted((left, right) => left.path.localeCompare(right.path))

      expect(foldersByPath).toEqual([
        { path: "Diagrams/System/arch.canvas", folder: "Diagrams/System" },
        { path: "Diagrams/System/plan.md", folder: "Diagrams" },
      ])
    })

    it("reports an empty folder for a file at the vault root, as for a root note", async () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      fileIndex.upsertNote(
        withBodyTags({
          filePath: "plan.md",
          rawContent: "# Plan\n\nThe architecture deployment plan.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      fileIndex.upsertNonMdFile("arch.canvas", 500)
      fileIndex.upsertFileContent(
        {
          filePath: "arch.canvas",
          rawContent: CANVAS_WITH_FILE_NODES,
          fileStat: testStat(5000, 500),
        },
        logger,
      )

      const { results } = await fileIndex.hybridSearch({ query: "architecture deployment" }, logger)
      const foldersByPath = results
        .map(({ path, folder }) => ({ path, folder }))
        .toSorted((left, right) => left.path.localeCompare(right.path))

      expect(foldersByPath).toEqual([
        { path: "arch.canvas", folder: "" },
        { path: "plan.md", folder: "" },
      ])
    })

    it("canvas file-node references appear as backlinks", () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      fileIndex.upsertNote(
        withBodyTags({
          filePath: "Projects/vault-cortex.md",
          rawContent: "# vault-cortex\n\nMain project note.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      fileIndex.upsertNonMdFile("Diagrams/arch.canvas", 500)
      fileIndex.upsertFileContent(
        {
          filePath: "Diagrams/arch.canvas",
          rawContent: CANVAS_WITH_FILE_NODES,
          fileStat: testStat(5000, 500),
        },
        logger,
      )
      const backlinks = fileIndex.getBacklinks({ path: "Projects/vault-cortex.md" }, logger)
      expect(backlinks).toEqual([{ path: "Diagrams/arch.canvas", title: "arch", bytes: 500 }])
    })

    // A database from before non_md_files.bytes existed holds NULL in it
    // until the startup update backfills the row.
    it("reports 0 bytes for a canvas backlink source whose size is not yet recorded", async () => {
      const databaseDir = await mkdtemp(join(tmpdir(), "backlink-null-bytes-"))
      onTestFinished(() => rm(databaseDir, { recursive: true }))
      const databasePath = join(databaseDir, "index.db")
      const fileIndex = createSearchIndex(databasePath, undefined, undefined, {
        fileToolsEnabled: true,
      })
      fileIndex.upsertNote(
        withBodyTags({
          filePath: "Projects/vault-cortex.md",
          rawContent: "# vault-cortex\n\nMain project note.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      fileIndex.upsertNonMdFile("Diagrams/arch.canvas", 500)
      fileIndex.upsertFileContent(
        {
          filePath: "Diagrams/arch.canvas",
          rawContent: CANVAS_WITH_FILE_NODES,
          fileStat: testStat(5000, 500),
        },
        logger,
      )
      const migratingConnection = new Database(databasePath)
      onTestFinished(() => {
        migratingConnection.close()
      })
      const clearResult = migratingConnection
        .prepare("UPDATE non_md_files SET bytes = NULL WHERE path = ?")
        .run("Diagrams/arch.canvas")
      expect(clearResult.changes).toBe(1)

      const backlinks = fileIndex.getBacklinks({ path: "Projects/vault-cortex.md" }, logger)
      expect(backlinks).toEqual([{ path: "Diagrams/arch.canvas", title: "arch", bytes: 0 }])
    })

    it("canvas outgoing links show file-node targets", () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      fileIndex.upsertNote(
        withBodyTags({
          filePath: "Projects/vault-cortex.md",
          rawContent: "# vault-cortex\n\nProject note.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      fileIndex.upsertNonMdFile("Diagrams/arch.canvas", 500)
      fileIndex.upsertFileContent(
        {
          filePath: "Diagrams/arch.canvas",
          rawContent: CANVAS_WITH_FILE_NODES,
          fileStat: testStat(5000, 500),
        },
        logger,
      )
      const outgoing = fileIndex.getOutgoingLinks(
        { path: "Diagrams/arch.canvas", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      )
      const targetPaths = outgoing.map((link) => link.path)
      expect(targetPaths).toEqual(["Notes/design-doc.md", "Projects/vault-cortex.md"])
    })

    it("canvas outgoing link to non-existent file shows exists: false", () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      fileIndex.upsertNonMdFile("Diagrams/arch.canvas", 500)
      fileIndex.upsertFileContent(
        {
          filePath: "Diagrams/arch.canvas",
          rawContent: CANVAS_WITH_FILE_NODES,
          fileStat: testStat(5000, 500),
        },
        logger,
      )
      const outgoing = fileIndex.getOutgoingLinks(
        { path: "Diagrams/arch.canvas", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      )
      const brokenLink = outgoing.find((link) => link.path === "Notes/design-doc.md")
      expect(brokenLink?.exists).toBe(false)
    })

    it("removeFileContent cleans up FTS and links", async () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      fileIndex.upsertNote(
        withBodyTags({
          filePath: "Projects/vault-cortex.md",
          rawContent: "# vault-cortex\n\nProject note.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      fileIndex.upsertNonMdFile("Diagrams/arch.canvas", 500)
      fileIndex.upsertFileContent(
        {
          filePath: "Diagrams/arch.canvas",
          rawContent: CANVAS_WITH_FILE_NODES,
          fileStat: testStat(5000, 500),
        },
        logger,
      )
      fileIndex.removeFileContent({ filePath: "Diagrams/arch.canvas" }, logger)
      const backlinks = fileIndex.getBacklinks({ path: "Projects/vault-cortex.md" }, logger)
      expect(backlinks).toEqual([])
      const { results } = await fileIndex.hybridSearch({ query: "architecture deployment" }, logger)
      const canvasResult = results.find((result) => result.path === "Diagrams/arch.canvas")
      expect(canvasResult).toBeUndefined()
    })
  })

  describe("without fileToolsEnabled", () => {
    it("canvas links are extracted even without fileToolsEnabled", () => {
      index.upsertNote(
        withBodyTags({
          filePath: "Projects/vault-cortex.md",
          rawContent: "# vault-cortex\n\nProject note.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      index.upsertNonMdFile("Diagrams/arch.canvas", 500)
      index.upsertFileContent(
        {
          filePath: "Diagrams/arch.canvas",
          rawContent: CANVAS_WITH_FILE_NODES,
          fileStat: testStat(5000, 500),
        },
        logger,
      )
      const backlinks = index.getBacklinks({ path: "Projects/vault-cortex.md" }, logger)
      expect(backlinks.map((backlink) => backlink.path)).toEqual(["Diagrams/arch.canvas"])
    })

    it("canvas content is NOT indexed into FTS without fileToolsEnabled", async () => {
      // The note matching the same query shows the search ran and returns hits.
      index.upsertNote(
        withBodyTags({
          filePath: "Notes/plan.md",
          rawContent: "# Plan\n\nThe architecture deployment plan.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      index.upsertNonMdFile("Diagrams/arch.canvas", 500)
      index.upsertFileContent(
        {
          filePath: "Diagrams/arch.canvas",
          rawContent: CANVAS_WITH_FILE_NODES,
          fileStat: testStat(5000, 500),
        },
        logger,
      )

      const { results } = await index.hybridSearch({ query: "architecture deployment" }, logger)

      expect(results.map((result) => result.path)).toEqual(["Notes/plan.md"])
    })

    it("does not log the FTS byte cap for an oversized canvas without fileToolsEnabled", () => {
      const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {})
      onTestFinished(() => debugSpy.mockRestore())
      // The text card alone is about 140KB, past the 100KB FTS cap.
      const oversizedCanvas = JSON.stringify({
        nodes: [
          {
            id: "t1",
            type: "text",
            x: 0,
            y: 0,
            width: 200,
            height: 100,
            text: "filler ".repeat(20_000),
          },
          {
            id: "f1",
            type: "file",
            x: 300,
            y: 0,
            width: 400,
            height: 200,
            file: "Projects/vault-cortex.md",
          },
        ],
        edges: [],
      })
      index.upsertNote(
        withBodyTags({
          filePath: "Projects/vault-cortex.md",
          rawContent: "# vault-cortex\n\nProject note.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      index.upsertNonMdFile("Diagrams/big.canvas", oversizedCanvas.length)
      index.upsertFileContent(
        {
          filePath: "Diagrams/big.canvas",
          rawContent: oversizedCanvas,
          fileStat: testStat(5000, oversizedCanvas.length),
        },
        logger,
      )

      // The canvas's file card became a backlink, so the upsert ran.
      expect(
        index
          .getBacklinks({ path: "Projects/vault-cortex.md" }, logger)
          .map((backlink) => backlink.path),
      ).toEqual(["Diagrams/big.canvas"])

      // The message alone shows the cap ran, so any payload counts.
      expect(debugSpy).not.toHaveBeenCalledWith(
        "split file content into its search row and deep parts",
        expect.anything(),
      )
    })
  })

  describe("links typed in text cards", () => {
    const textCardCanvas = (...cardTexts: string[]): string => {
      const nodes = cardTexts.map((text, position) => ({
        id: `text-${position}`,
        type: "text",
        x: 0,
        y: position * 100,
        width: 200,
        height: 100,
        text,
      }))
      return JSON.stringify({ nodes, edges: [] })
    }

    const saveNote = (search: SearchIndex, filePath: string): void => {
      search.upsertNote(
        withBodyTags({ filePath, rawContent: "# Note\n\nBody.\n", fileStat: testStat(1000) }),
        logger,
      )
    }

    const saveCanvas = (search: SearchIndex, filePath: string, rawContent: string): void => {
      search.upsertNonMdFile(filePath, 200)
      search.upsertFileContent({ filePath, rawContent, fileStat: testStat(5000, 200) }, logger)
    }

    it("lists a text-card link among the canvas's outgoing links", () => {
      const search = createSearchIndex(":memory:")
      saveNote(search, "Note.md")
      saveCanvas(search, "board.canvas", textCardCanvas("See [[Note]]"))

      expect(
        search.getOutgoingLinks(
          { path: "board.canvas", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        ),
      ).toEqual([
        {
          path: "Note.md",
          title: "Note",
          exists: true,
          kind: "note",
          bytes: 100,
          daily_note_forward_ref: false,
        },
      ])
    })

    it("lists a canvas with a text-card link among the note's backlinks", () => {
      const search = createSearchIndex(":memory:")
      saveNote(search, "Note.md")
      saveCanvas(search, "board.canvas", textCardCanvas("See [[Note]]"))

      expect(search.getBacklinks({ path: "Note.md" }, logger)).toEqual([
        { path: "board.canvas", title: "board", bytes: 200 },
      ])
    })

    it("leaves a note linked only from a text card out of the orphans", () => {
      const search = createSearchIndex(":memory:")
      saveNote(search, "Note.md")
      saveNote(search, "Lonely.md")
      saveCanvas(search, "board.canvas", textCardCanvas("See [[Note]]"))

      expect(search.findOrphans({}, logger).map((orphan) => orphan.path)).toEqual(["Lonely.md"])
    })

    it("lists a note once when a file card and a text-card link in one canvas both name it", () => {
      const search = createSearchIndex(":memory:")
      saveNote(search, "Note.md")
      const cardGeometry = { x: 0, width: 200, height: 100 }
      const nodes = [
        { id: "text", type: "text", y: 0, ...cardGeometry, text: "See [[Note]]" },
        { id: "file", type: "file", y: 200, ...cardGeometry, file: "Note.md" },
      ]
      saveCanvas(search, "board.canvas", JSON.stringify({ nodes, edges: [] }))

      expect(
        search
          .getOutgoingLinks(
            { path: "board.canvas", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
            logger,
          )
          .map((link) => link.path),
      ).toEqual(["Note.md"])
      expect(search.getBacklinks({ path: "Note.md" }, logger)).toEqual([
        { path: "board.canvas", title: "board", bytes: 200 },
      ])
    })

    it("resolves a relative text-card link from the canvas's own folder", () => {
      const search = createSearchIndex(":memory:")
      saveNote(search, "Note.md")
      saveNote(search, "Boards/Note.md")
      saveCanvas(search, "Boards/board.canvas", textCardCanvas("Up one folder: [[../Note]]"))

      expect(
        search
          .getOutgoingLinks(
            { path: "Boards/board.canvas", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
            logger,
          )
          .map((link) => link.path),
      ).toEqual(["Note.md"])
    })

    it("resolves a text-card link once its note is saved after the canvas", () => {
      const search = createSearchIndex(":memory:")
      saveCanvas(search, "board.canvas", textCardCanvas("Next: [[Later]]"))
      const outgoingBefore = search
        .getOutgoingLinks(
          { path: "board.canvas", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        )
        .map((link) => ({ path: link.path, exists: link.exists }))
      saveNote(search, "Later.md")

      expect(outgoingBefore).toEqual([{ path: "Later", exists: false }])
      expect(
        search
          .getOutgoingLinks(
            { path: "board.canvas", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
            logger,
          )
          .map((link) => ({ path: link.path, exists: link.exists })),
      ).toEqual([{ path: "Later.md", exists: true }])
    })
  })

  describe("file cards beside a note named after the file", () => {
    const PLAN_CANVAS = JSON.stringify({
      nodes: [
        { id: "f1", type: "file", x: 0, y: 0, width: 400, height: 300, file: "Plan.pdf" },
        { id: "t1", type: "text", x: 0, y: 400, width: 200, height: 100, text: "[[../Note]]" },
      ],
      edges: [],
    })

    const NOTE_CONTENT = "# Note\n"
    const NOTE_BYTES = Buffer.byteLength(NOTE_CONTENT)

    const EXPECTED_PLAN_OUTGOING = [
      {
        path: "Note.md",
        title: "Note",
        exists: true,
        kind: "note",
        bytes: NOTE_BYTES,
        daily_note_forward_ref: false,
      },
      {
        path: "Plan.pdf",
        title: null,
        exists: true,
        kind: "file",
        bytes: 300,
        daily_note_forward_ref: false,
      },
    ]

    it("lists a Plan.pdf file card as the PDF, not the Plan.pdf.md note", () => {
      const search = createSearchIndex(":memory:")
      for (const notePath of ["Note.md", "Plan.pdf.md"]) {
        search.upsertNote(
          withBodyTags({
            filePath: notePath,
            rawContent: NOTE_CONTENT,
            fileStat: testStat(1000, NOTE_BYTES),
          }),
          logger,
        )
      }
      search.upsertNonMdFile("Plan.pdf", 300)
      search.upsertNonMdFile("Boards/board.canvas", 200)
      search.upsertFileContent(
        { filePath: "Boards/board.canvas", rawContent: PLAN_CANVAS, fileStat: testStat(5000, 200) },
        logger,
      )

      expect(
        search.getOutgoingLinks(
          { path: "Boards/board.canvas", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        ),
      ).toEqual(EXPECTED_PLAN_OUTGOING)
      expect(search.getBacklinks({ path: "Plan.pdf.md" }, logger)).toEqual([])
    })

    it("indexes the same canvas links on a start", async () => {
      const directory = await mkdtemp(join(tmpdir(), "canvas-card-links-"))
      onTestFinished(() => rm(directory, { recursive: true, force: true }))
      await mkdir(join(directory, "Boards"))
      await writeFile(join(directory, "Note.md"), NOTE_CONTENT)
      await writeFile(join(directory, "Plan.pdf.md"), NOTE_CONTENT)
      await writeFile(join(directory, "Plan.pdf"), "x".repeat(300))
      await writeFile(join(directory, "Boards/board.canvas"), PLAN_CANVAS)
      const search = createSearchIndex(":memory:")
      const update = await search.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath: directory,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor: createInProcessPdfExtractor(directory),
          maxFileBytes: 10_000_000,
        },
        logger,
      )
      await update.embedding

      expect(
        search.getOutgoingLinks(
          { path: "Boards/board.canvas", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        ),
      ).toEqual(EXPECTED_PLAN_OUTGOING)
      expect(search.getBacklinks({ path: "Plan.pdf.md" }, logger)).toEqual([])
    })

    it("indexes a canvas that starts with a byte-order mark on a start", async () => {
      const directory = await mkdtemp(join(tmpdir(), "canvas-byte-order-mark-"))
      onTestFinished(() => rm(directory, { recursive: true, force: true }))
      await mkdir(join(directory, "Boards"))
      await writeFile(join(directory, "Note.md"), NOTE_CONTENT)
      await writeFile(join(directory, "Plan.pdf"), "x".repeat(300))
      // U+FEFF first, as a Windows editor can save it; the card text holds a
      // word no other file has, so a search hit can only come from this canvas.
      const canvasWithMark = `\uFEFF${JSON.stringify({
        nodes: [
          { id: "f1", type: "file", x: 0, y: 0, width: 400, height: 300, file: "Plan.pdf" },
          {
            id: "t1",
            type: "text",
            x: 0,
            y: 400,
            width: 200,
            height: 100,
            text: "[[../Note]] quartzite",
          },
        ],
        edges: [],
      })}`
      await writeFile(join(directory, "Boards/board.canvas"), canvasWithMark)
      const search = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      const update = await search.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath: directory,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor: createInProcessPdfExtractor(directory),
          maxFileBytes: 10_000_000,
        },
        logger,
      )
      await update.embedding
      await update.pdfPass

      expect(
        search.getOutgoingLinks(
          { path: "Boards/board.canvas", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        ),
      ).toEqual(EXPECTED_PLAN_OUTGOING)
      expect(
        search.getBacklinks({ path: "Note.md" }, logger).map((backlink) => backlink.path),
      ).toEqual(["Boards/board.canvas"])
      expect(
        (await search.hybridSearch({ query: "quartzite" }, logger)).results.map(
          (result) => result.path,
        ),
      ).toEqual(["Boards/board.canvas"])
    })
  })

  describe("canvas backlinks target acceptance", () => {
    it("getBacklinks accepts .canvas path as target", () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      fileIndex.upsertNote(
        withBodyTags({
          filePath: "Notes/overview.md",
          rawContent: "# Overview\n\nSee [[Diagrams/arch.canvas]] for the diagram.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      fileIndex.upsertNonMdFile("Diagrams/arch.canvas", 500)
      const backlinks = fileIndex.getBacklinks({ path: "Diagrams/arch.canvas" }, logger)
      expect(backlinks.map((backlink) => backlink.path)).toEqual(["Notes/overview.md"])
    })

    it("getBacklinks returns the sources of a file that is neither a note nor a canvas", () => {
      // The file move and vault_get_backlinks both read an image's backlinks
      // through this query.
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      fileIndex.upsertNote(
        withBodyTags({
          filePath: "Notes/trip.md",
          rawContent: "# Trip\n\n![[photo.png]]\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      fileIndex.upsertNote(
        withBodyTags({
          filePath: "Notes/other.md",
          rawContent: "# Other\n\n![[map.png]]\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      fileIndex.upsertNonMdFile("assets/photo.png", 500)
      fileIndex.upsertNonMdFile("assets/map.png", 500)

      const backlinks = fileIndex.getBacklinks({ path: "assets/photo.png" }, logger)

      expect(backlinks.map((backlink) => backlink.path)).toEqual(["Notes/trip.md"])
    })

    it("getBacklinks returns the sources of a file with no extension", () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      fileIndex.upsertNote(
        withBodyTags({
          filePath: "Notes/terms.md",
          rawContent: "# Terms\n\nSee [[LICENSE]].\n",
          fileStat: testStat(1000, 30),
        }),
        logger,
      )
      fileIndex.upsertNote(
        withBodyTags({
          filePath: "Notes/other.md",
          rawContent: "# Other\n\nSee [[NOTICE]].\n",
          fileStat: testStat(1000, 40),
        }),
        logger,
      )
      fileIndex.upsertNonMdFile("legal/LICENSE", 500)
      fileIndex.upsertNonMdFile("legal/NOTICE", 500)

      const backlinks = fileIndex.getBacklinks({ path: "legal/LICENSE" }, logger)

      expect(backlinks).toEqual([{ path: "Notes/terms.md", title: "terms", bytes: 30 }])
    })
  })

  describe("non-canvas files", () => {
    it("indexes non-canvas text file content into FTS without link extraction", async () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      // Canvas-shaped JSON as .json file content — verifies that
      // non-canvas files get FTS indexed but don't produce graph links
      // (even when the content contains file references).
      const canvasLikeContent = JSON.stringify({
        nodes: [
          {
            id: "t1",
            type: "text",
            x: 0,
            y: 0,
            width: 200,
            height: 100,
            text: "Searchable deployment content",
          },
          {
            id: "f1",
            type: "file",
            x: 300,
            y: 0,
            width: 400,
            height: 200,
            file: "Notes/architecture.md",
          },
        ],
        edges: [],
      })
      fileIndex.upsertNote(
        withBodyTags({
          filePath: "Notes/architecture.md",
          rawContent: "# Architecture\n\nOverview.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      fileIndex.upsertNonMdFile("data/export.json", 200)
      fileIndex.upsertFileContent(
        {
          filePath: "data/export.json",
          rawContent: canvasLikeContent,
          fileStat: testStat(5000, 200),
        },
        logger,
      )
      // JSON content IS indexed into FTS — searchable as raw text
      const { results } = await fileIndex.hybridSearch({ query: "searchable deployment" }, logger)
      expect(
        results.map((result) => ({
          path: result.path,
          kind: result.kind,
          extension: result.extension,
        })),
      ).toEqual([{ path: "data/export.json", kind: "file", extension: ".json" }])
      // No graph links created — link extraction is canvas-only
      const backlinks = fileIndex.getBacklinks({ path: "Notes/architecture.md" }, logger)
      expect(backlinks).toEqual([])
    })

    it("indexes plain text file content", async () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      fileIndex.upsertNonMdFile("logs/server.log", 500)
      fileIndex.upsertFileContent(
        {
          filePath: "logs/server.log",
          rawContent: "Connection established to database cluster alpha",
          fileStat: testStat(500),
        },
        logger,
      )
      const { results } = await fileIndex.hybridSearch({ query: "database cluster alpha" }, logger)
      expect(
        results.map((result) => ({
          path: result.path,
          kind: result.kind,
          extension: result.extension,
          title: result.title,
        })),
      ).toEqual([{ path: "logs/server.log", kind: "file", extension: ".log", title: "server" }])
    })

    it("removeFileContent clears non-canvas file content from FTS", async () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      fileIndex.upsertNonMdFile("logs/app.log", 300)
      fileIndex.upsertFileContent(
        {
          filePath: "logs/app.log",
          rawContent: "removable diagnostics content",
          fileStat: testStat(300),
        },
        logger,
      )
      // Verify it was indexed first — without this, the removal assertion
      // could pass by the content never being indexed (silent no-op).
      const { results: beforeResults } = await fileIndex.hybridSearch(
        { query: "removable diagnostics" },
        logger,
      )
      expect(beforeResults.map((result) => result.path)).toEqual(["logs/app.log"])
      // Remove and verify it's gone
      fileIndex.removeFileContent({ filePath: "logs/app.log" }, logger)
      const { results: afterResults } = await fileIndex.hybridSearch(
        { query: "removable diagnostics" },
        logger,
      )
      expect(afterResults).toEqual([])
    })

    it("keeps only a file's latest text searchable across repeated updates", async () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      const upsertText = (filePath: string, rawContent: string): void => {
        fileIndex.upsertNonMdFile(filePath, rawContent.length)
        fileIndex.upsertFileContent(
          { filePath, rawContent, fileStat: testStat(1000, rawContent.length) },
          logger,
        )
      }
      // The third version catches an FTS row left behind by the second, which
      // a single update cannot show.
      upsertText("logs/a.log", "amberwick lantern")
      upsertText("logs/b.log", "copperfen meadow")
      upsertText("logs/a.log", "slatebrook harbor")
      upsertText("logs/a.log", "thistledown quarry")

      expect(await hybridSearchPaths(fileIndex, "amberwick")).toEqual([])
      expect(await hybridSearchPaths(fileIndex, "slatebrook")).toEqual([])
      expect(await hybridSearchPaths(fileIndex, "thistledown")).toEqual(["logs/a.log"])
      expect(await hybridSearchPaths(fileIndex, "copperfen")).toEqual(["logs/b.log"])
    })

    it("removeFileContent leaves other files' text searchable", async () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      for (const [filePath, rawContent] of [
        ["logs/a.log", "amberwick lantern"],
        ["logs/b.log", "copperfen meadow"],
      ] as const) {
        fileIndex.upsertNonMdFile(filePath, rawContent.length)
        fileIndex.upsertFileContent(
          { filePath, rawContent, fileStat: testStat(1000, rawContent.length) },
          logger,
        )
      }

      fileIndex.removeFileContent({ filePath: "logs/a.log" }, logger)

      const { results: removedResults } = await fileIndex.hybridSearch(
        { query: "amberwick" },
        logger,
      )
      const { results: keptResults } = await fileIndex.hybridSearch({ query: "copperfen" }, logger)
      expect(removedResults.map((result) => result.path)).toEqual([])
      expect(keptResults.map((result) => result.path)).toEqual(["logs/b.log"])
    })

    it("removeFileContent leaves none of a file's text for a later file at its path to bring back", async () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      const upsertText = (filePath: string, rawContent: string): void => {
        fileIndex.upsertNonMdFile(filePath, rawContent.length)
        fileIndex.upsertFileContent(
          { filePath, rawContent, fileStat: testStat(1000, rawContent.length) },
          logger,
        )
      }
      // b.log holds a later row id, so the re-added a.log takes a new one
      // instead of reusing the removed row's id
      upsertText("logs/a.log", "amberwick lantern")
      upsertText("logs/b.log", "copperfen meadow")
      fileIndex.removeFileContent({ filePath: "logs/a.log" }, logger)
      upsertText("logs/a.log", "slatebrook harbor")

      expect(await hybridSearchPaths(fileIndex, "amberwick")).toEqual([])
      expect(await hybridSearchPaths(fileIndex, "slatebrook")).toEqual(["logs/a.log"])
      expect(await hybridSearchPaths(fileIndex, "copperfen")).toEqual(["logs/b.log"])
    })
  })

  describe("note-specific filter suppression", () => {
    it("hybridSearch excludes file content results when a tag filter is active", async () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      // Seed a note that matches the tag filter
      fileIndex.upsertNote(
        withBodyTags({
          filePath: "Projects/plan.md",
          rawContent: "---\ntags: [project]\n---\n# Plan\n\nArchitecture overview.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      // Seed a canvas with matching text content
      fileIndex.upsertNonMdFile("Diagrams/arch.canvas", 500)
      fileIndex.upsertFileContent(
        {
          filePath: "Diagrams/arch.canvas",
          rawContent: CANVAS_WITH_FILE_NODES,
          fileStat: testStat(5000, 500),
        },
        logger,
      )
      // Search with a tag filter — canvas has no tags, so it must be excluded
      const { results } = await fileIndex.hybridSearch(
        { query: "architecture", filters: { tags: ["project"] } },
        logger,
      )
      const paths = results.map((result) => result.path)
      expect(paths).toEqual(["Projects/plan.md"])
    })

    it("hybridSearch excludes file content results when a type filter is active", async () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      fileIndex.upsertNote(
        withBodyTags({
          filePath: "Projects/plan.md",
          rawContent: "---\ntype: reference\n---\n# Plan\n\nArchitecture overview.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      fileIndex.upsertNonMdFile("Diagrams/arch.canvas", 500)
      fileIndex.upsertFileContent(
        {
          filePath: "Diagrams/arch.canvas",
          rawContent: CANVAS_WITH_FILE_NODES,
          fileStat: testStat(5000, 500),
        },
        logger,
      )
      const { results } = await fileIndex.hybridSearch(
        { query: "architecture", filters: { type: "reference" } },
        logger,
      )
      const paths = results.map((result) => result.path)
      expect(paths).toEqual(["Projects/plan.md"])
    })
  })
})

// ── File content vector embeddings ────────────────────────────

// Each test indexes a vault holding two PDFs, whose text extraction can pass
// the default 5-second limit on a loaded machine
describe("files with an uppercase extension", { timeout: 15_000 }, () => {
  /** A canvas holding one text card and one file card naming `cardPath`. */
  const buildCanvasWithFileCard = (params: { cardPath: string; text: string }): string => {
    return JSON.stringify({
      nodes: [
        { id: "t1", type: "text", x: 0, y: 0, width: 200, height: 100, text: params.text },
        { id: "f1", type: "file", x: 300, y: 0, width: 200, height: 100, file: params.cardPath },
      ],
      edges: [],
    })
  }

  /** Each file holds one word no other file holds, so a search for that word
   *  finds only that file. Every uppercase file has a lowercase control. */
  const writeMixedCaseVault = async (): Promise<string> => {
    const vaultDir = await mkdtemp(join(tmpdir(), "uppercase-extensions-"))
    onTestFinished(() => rm(vaultDir, { recursive: true }))
    await mkdir(join(vaultDir, "Notes"))
    await mkdir(join(vaultDir, "files"))
    await writeFile(join(vaultDir, "Notes/Plan.md"), "# Plan\n", "utf8")
    await writeFile(join(vaultDir, "Notes/Route.md"), "# Route\n", "utf8")
    await writeFile(join(vaultDir, "Notes/Index.md"), "See [[files/Board.Canvas]].\n", "utf8")
    await writeFile(join(vaultDir, "files/upper.TXT"), "crimson memo\n", "utf8")
    await writeFile(join(vaultDir, "files/lower.txt"), "teal memo\n", "utf8")
    await writeFile(join(vaultDir, "files/Prices.CSV"), "id,item\n1,saffron\n", "utf8")
    await writeFile(join(vaultDir, "files/costs.csv"), "id,item\n1,umber\n", "utf8")
    await writeFile(
      join(vaultDir, "files/Report.PDF"),
      buildPdf([{ text: "amber ledger", x: 100, y: 700, fontSize: 12 }]),
    )
    await writeFile(
      join(vaultDir, "files/control.pdf"),
      buildPdf([{ text: "violet ledger", x: 100, y: 700, fontSize: 12 }]),
    )
    await writeFile(
      join(vaultDir, "files/Board.Canvas"),
      buildCanvasWithFileCard({ cardPath: "Notes/Plan.md", text: "indigo board" }),
      "utf8",
    )
    await writeFile(
      join(vaultDir, "files/control.canvas"),
      buildCanvasWithFileCard({ cardPath: "Notes/Route.md", text: "olive board" }),
      "utf8",
    )
    return vaultDir
  }

  const indexMixedCaseVault = async (): Promise<SearchIndex> => {
    const vaultDir = await writeMixedCaseVault()
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })
    const update = await fileIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await update.pdfPass
    return fileIndex
  }

  it("finds every file by its content after a start, reporting its extension lowercased", async () => {
    const fileIndex = await indexMixedCaseVault()
    const queries = ["crimson", "teal", "saffron", "umber", "amber", "violet", "indigo", "olive"]

    const searchFor = async (query: string) => {
      const { results } = await fileIndex.hybridSearch({ query }, logger)
      return results.map(({ path, extension }) => ({ path, extension }))
    }

    expect(await Promise.all(queries.map(searchFor))).toEqual([
      [{ path: "files/upper.TXT", extension: ".txt" }],
      [{ path: "files/lower.txt", extension: ".txt" }],
      [{ path: "files/Prices.CSV", extension: ".csv" }],
      [{ path: "files/costs.csv", extension: ".csv" }],
      [{ path: "files/Report.PDF", extension: ".pdf" }],
      [{ path: "files/control.pdf", extension: ".pdf" }],
      [{ path: "files/Board.Canvas", extension: ".canvas" }],
      [{ path: "files/control.canvas", extension: ".canvas" }],
    ])
  })

  it("lists the file cards of a canvas with an uppercase extension as its outgoing links", async () => {
    const fileIndex = await indexMixedCaseVault()

    const outgoingLinks = fileIndex.getOutgoingLinks(
      { path: "files/Board.Canvas", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
      logger,
    )

    expect(outgoingLinks).toEqual([
      {
        path: "Notes/Plan.md",
        title: "Plan",
        exists: true,
        kind: "note",
        bytes: Buffer.byteLength("# Plan\n"),
        daily_note_forward_ref: false,
      },
    ])
  })

  it("lists a canvas with an uppercase extension among a note's backlinks", async () => {
    const fileIndex = await indexMixedCaseVault()

    const backlinks = fileIndex.getBacklinks({ path: "Notes/Plan.md" }, logger)

    expect(backlinks).toEqual([
      {
        path: "files/Board.Canvas",
        title: "Board",
        bytes: Buffer.byteLength(
          buildCanvasWithFileCard({ cardPath: "Notes/Plan.md", text: "indigo board" }),
        ),
      },
    ])
  })

  it("lists the notes linking to a canvas with an uppercase extension", async () => {
    const fileIndex = await indexMixedCaseVault()

    const backlinks = fileIndex.getBacklinks({ path: "files/Board.Canvas" }, logger)

    expect(backlinks).toEqual([
      {
        path: "Notes/Index.md",
        title: "Index",
        bytes: Buffer.byteLength("See [[files/Board.Canvas]].\n"),
      },
    ])
  })
})

describe("HTML pages", () => {
  /** Builds an index over a vault holding the given files, waiting for the
   *  embedding pass when an embedder is given. */
  const indexVaultOf = async (
    files: ReadonlyArray<{ path: string; content: string | Buffer }>,
    embedder?: Parameters<typeof createSearchIndex>[1],
  ): Promise<{ fileIndex: SearchIndex; vaultDir: string }> => {
    const vaultDir = await mkdtemp(join(tmpdir(), "html-pages-"))
    onTestFinished(() => rm(vaultDir, { recursive: true }))
    for (const file of files) {
      await writeFile(join(vaultDir, file.path), file.content)
    }

    const fileIndex = createSearchIndex(":memory:", embedder, undefined, {
      fileToolsEnabled: true,
    })
    const update = await fileIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await update.embedding
    await update.pdfPass
    return { fileIndex, vaultDir }
  }

  /** The paths each query finds, in query order. */
  const searchEach = async (
    search: SearchIndex,
    queries: readonly string[],
  ): Promise<string[][]> => {
    return Promise.all(queries.map((query) => hybridSearchPaths(search, query)))
  }

  it("finds an .html or .htm page by its visible text, never by its script", async () => {
    const { fileIndex } = await indexVaultOf([
      { path: "runbook.html", content: "<p>visiblequartz</p><script>scriptquartz()</script>" },
      { path: "report.htm", content: "<p>visibleopal</p><script>scriptopal()</script>" },
    ])

    const queries = ["visiblequartz", "scriptquartz", "visibleopal", "scriptopal"]
    expect(await searchEach(fileIndex, queries)).toEqual([["runbook.html"], [], ["report.htm"], []])
  })

  it("embeds a page's visible text, not its source, for semantic search", async () => {
    const vector = new Float32Array(384).fill(0.1)
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn().mockResolvedValue(vector),
      embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => vector)),
    }

    await indexVaultOf(
      [{ path: "runbook.html", content: "<p>visiblequartz</p><script>scriptquartz()</script>" }],
      embedder,
    )

    expect(embedder.embedPassage).toHaveBeenCalledExactlyOnceWith("runbook\n\nvisiblequartz")
  })

  it("indexes a page's last paragraph when its markup passes the 100 KiB cap but its text does not", async () => {
    // About 140 KB of markup around about 2 KB of text
    const styledWords = '<span style="color: red; font-weight: bold; padding: 2px">a</span>'.repeat(
      2_000,
    )
    const { fileIndex } = await indexVaultOf([
      { path: "styled.html", content: `<p>${styledWords}</p><p>closingamber</p>` },
    ])

    expect(await searchEach(fileIndex, ["closingamber"])).toEqual([["styled.html"]])
  })

  it("finds a page over 16 MiB by its name without reading it", async () => {
    const filler = "<p>filler</p>".repeat(Math.ceil((16 * 1024 * 1024) / 13) + 1)
    const { fileIndex, vaultDir } = await indexVaultOf([
      { path: "giganticpage.html", content: `<p>buriedcobalt</p>${filler}` },
    ])
    const pagePath = join(vaultDir, "giganticpage.html")

    expect(await searchEach(fileIndex, ["giganticpage", "buriedcobalt"])).toEqual([
      ["giganticpage.html"],
      [],
    ])
    // These two cover a read as a buffer and a read given an encoding or options
    expect(vi.mocked(readFile)).not.toHaveBeenCalledWith(pagePath)
    expect(vi.mocked(readFile)).not.toHaveBeenCalledWith(pagePath, expect.anything())
  })

  it("leaves out a page that is not UTF-8 or holds a NUL byte, and keeps the rest", async () => {
    const { fileIndex } = await indexVaultOf([
      {
        path: "latin1.html",
        // 0xE9 is "é" in Latin-1 and never a complete UTF-8 sequence
        content: Buffer.concat([
          Buffer.from("<p>latinword caf"),
          Buffer.from([0xe9]),
          Buffer.from("</p>"),
        ]),
      },
      {
        path: "nul.html",
        content: Buffer.concat([Buffer.from("<p>nulword"), Buffer.from([0]), Buffer.from("</p>")]),
      },
      { path: "plain.html", content: "<p>plainword</p>" },
    ])

    expect(await searchEach(fileIndex, ["latinword", "nulword", "plainword"])).toEqual([
      [],
      [],
      ["plain.html"],
    ])
  })
})

describe("SVG files", () => {
  /** A new vault holding the files, and an index database path beside it. */
  const createVaultWithFiles = async (
    files: ReadonlyArray<{ path: string; content: string | Buffer }>,
  ): Promise<{ vaultPath: string; databasePath: string }> => {
    const dir = await mkdtemp(join(tmpdir(), "svg-index-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const vaultPath = join(dir, "vault")
    await mkdir(vaultPath)
    for (const file of files) {
      await writeFile(join(vaultPath, file.path), file.content)
    }
    return { vaultPath, databasePath: join(dir, "index.db") }
  }

  /** Updates the index at the database path over the vault, waits for its background passes,
   *  and opens the database read-only. */
  const updateSettledIndex = async (params: {
    vaultPath: string
    databasePath: string
    embedder?: Parameters<typeof createSearchIndex>[1]
  }) => {
    const fileIndex = createSearchIndex(params.databasePath, params.embedder, undefined, {
      fileToolsEnabled: true,
    })
    const update = await fileIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: params.vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(params.vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await update.embedding
    await update.pdfPass
    await update.rereadStoredFiles()

    const database = new Database(params.databasePath, { readonly: true })
    sqliteVec.load(database)
    onTestFinished(() => {
      database.close()
    })
    return { fileIndex, database }
  }

  it("indexes and embeds an SVG's label, not its markup, when the label follows 150 KiB of path data", async () => {
    const vault = await createVaultWithFiles([
      {
        path: "diagram.svg",
        content: `<svg>${svgPathData(150 * 1024)}<text x="1" y="2">fusionlabel</text></svg>`,
      },
    ])
    const { database } = await updateSettledIndex({
      ...vault,
      embedder: createSameVectorEmbedder(),
    })

    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
      { path: "diagram.svg", content: "fusionlabel" },
    ])
    expect(fileKeywordPaths(database, "fusionlabel")).toEqual(["diagram.svg"])
    expect(fileKeywordPaths(database, "f0f6fc")).toEqual([])
    expect(database.prepare("SELECT path FROM file_content_deep_fts").all()).toEqual([])
    expect(database.prepare("SELECT file_path, chunk_text FROM file_content_chunks").all()).toEqual(
      [{ file_path: "diagram.svg", chunk_text: "diagram\n\nfusionlabel" }],
    )
  })

  it("shows an SVG's label in its search snippet, with none of its markup", async () => {
    const vault = await createVaultWithFiles([
      {
        path: "pipeline.svg",
        content:
          '<svg><rect fill="url(#tileGrad)"/>' +
          '<text x="48" y="72" font-family="Menlo">One search, four ranked lists</text></svg>',
      },
    ])
    const { fileIndex } = await updateSettledIndex(vault)

    const { results } = await fileIndex.hybridSearch({ query: "four ranked lists" }, logger)

    expect(results.map((result) => ({ path: result.path, snippet: result.snippet }))).toEqual([
      { path: "pipeline.svg", snippet: "One search, four ranked lists" },
    ])
  })

  it("finds a label past the first 100 KiB of an SVG's text through a deep part, which holds no markup after the re-read pass", async () => {
    // About 126 KB of label text before the last label
    const fillerLabels = Array.from({ length: 7_000 }, (_, index) => {
      return `<text>filler label ${index}</text>`
    }).join("")
    const vault = await createVaultWithFiles([
      { path: "labels.svg", content: `<svg>${fillerLabels}<text>deepamber</text></svg>` },
    ])
    const { fileIndex, database } = await updateSettledIndex(vault)
    const deepPartPathsMatching = database.prepare<[string], { path: string }>(
      "SELECT DISTINCT path FROM file_content_deep_fts WHERE file_content_deep_fts MATCH ?",
    )

    expect(fileKeywordPaths(database, "deepamber")).toEqual([])
    expect(deepPartPathsMatching.all('"deepamber"')).toEqual([{ path: "labels.svg" }])
    // The source's <text> tags hold the word "text", and no label does
    expect(deepPartPathsMatching.all('"text"')).toEqual([])
    expect(await hybridSearchPaths(fileIndex, "deepamber")).toEqual(["labels.svg"])
  })

  it("replaces an older index's raw-markup chunks with label text, and an SVG with no text with its name", async () => {
    const labelledSource = '<svg><rect fill="#f0f6fc"/><text>upgradelabel</text></svg>'
    const textlessSource = '<svg><rect fill="#f0f6fc"/><circle r="4"/></svg>'
    const olderRows = [
      { filePath: "labelled.svg", source: labelledSource },
      { filePath: "textless.svg", source: textlessSource },
    ]
    const vault = await createVaultWithFiles(
      olderRows.map((row) => ({ path: row.filePath, content: row.source })),
    )
    const embedder = createSameVectorEmbedder()

    // An older version indexed each SVG's source as text, and embedded it
    const olderIndex = createSearchIndex(vault.databasePath, embedder, undefined, {
      fileToolsEnabled: true,
    })
    for (const { filePath, source } of olderRows) {
      const sourceVersion = olderIndex.upsertFileContent(
        { filePath, rawContent: source, fileStat: { mtimeMs: 0, size: source.length } },
        logger,
      )
      await olderIndex.embedFileContent({ filePath, sourceVersion }, logger)
    }
    const olderDatabase = new Database(vault.databasePath, { readonly: true })
    const olderChunks = olderDatabase
      .prepare<[], { file_path: string; chunk_text: string }>(
        "SELECT file_path, chunk_text FROM file_content_chunks ORDER BY file_path",
      )
      .all()
    olderDatabase.close()

    expect(olderChunks).toEqual([
      { file_path: "labelled.svg", chunk_text: `labelled\n\n${labelledSource}` },
      { file_path: "textless.svg", chunk_text: `textless\n\n${textlessSource}` },
    ])

    const { database } = await updateSettledIndex({ ...vault, embedder })

    expect(
      database
        .prepare("SELECT file_path, chunk_text FROM file_content_chunks ORDER BY file_path")
        .all(),
    ).toEqual([
      { file_path: "labelled.svg", chunk_text: "labelled\n\nupgradelabel" },
      { file_path: "textless.svg", chunk_text: "textless" },
    ])
    expect(database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()).toEqual({
      count: 2,
    })
  })

  it("finds an SVG holding a byte that is not UTF-8 by its labels", async () => {
    const vault = await createVaultWithFiles([
      {
        path: "latin1.svg",
        // 0xE9 is "é" in Latin-1 and never a complete UTF-8 sequence
        content: Buffer.concat([
          Buffer.from("<svg><text>caf"),
          Buffer.from([0xe9]),
          Buffer.from("</text><text>latinlabel</text></svg>"),
        ]),
      },
    ])
    const { database } = await updateSettledIndex(vault)

    expect(fileKeywordPaths(database, "latinlabel")).toEqual(["latin1.svg"])
  })
})

describe("scripts", () => {
  const SCRIPT_FILES = [
    { path: "report.py", content: "def get_user_name():\n    return 'jade'\n" },
    { path: "deploy.sh", content: "#!/bin/sh\n# restart_service_now\nsystemctl restart api\n" },
    { path: "Backup.ps1", content: "# copy_backup_files\nCopy-Item -Path $Source\n" },
  ]

  /** Writes the files into a new vault and builds an index over it. */
  const indexVaultOf = async (params: {
    files: ReadonlyArray<{ path: string; content: string | Buffer }>
    embedder?: Parameters<typeof createSearchIndex>[1]
  }) => {
    const dir = await mkdtemp(join(tmpdir(), "script-index-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const vaultPath = join(dir, "vault")
    await mkdir(vaultPath)
    for (const file of params.files) {
      await writeFile(join(vaultPath, file.path), file.content)
    }

    const databasePath = join(dir, "index.db")
    const fileIndex = createSearchIndex(databasePath, params.embedder, undefined, {
      fileToolsEnabled: true,
    })
    const update = await fileIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await update.embedding
    await update.pdfPass

    const database = new Database(databasePath, { readonly: true })
    sqliteVec.load(database)
    onTestFinished(() => {
      database.close()
    })
    return { fileIndex, database, vaultPath }
  }

  it("finds .py, .sh and .ps1 scripts by keyword after a start with embedding off", async () => {
    const { fileIndex } = await indexVaultOf({ files: SCRIPT_FILES })
    const queries = ["get_user_name", "restart_service_now", "copy_backup_files"]
    const queryPaths = await Promise.all(
      queries.map((query) => hybridSearchPaths(fileIndex, query)),
    )

    expect(queryPaths).toEqual([["report.py"], ["deploy.sh"], ["Backup.ps1"]])
  })

  it("embeds a text file but no script after a start with embedding on, while both stay found by keyword", async () => {
    const vector = new Float32Array(384).fill(0.1)
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn().mockResolvedValue(vector),
      embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => vector)),
    }
    const infoSpy = vi.spyOn(logger, "info")
    onTestFinished(() => {
      infoSpy.mockRestore()
    })
    const { database } = await indexVaultOf({
      files: [...SCRIPT_FILES, { path: "notes.txt", content: "plain text control\n" }],
      embedder,
    })

    const phrases = [
      "get user name",
      "restart service now",
      "copy backup files",
      "plain text control",
    ]
    const findByKeyword = (phrase: string) => fileKeywordPaths(database, phrase)

    expect(phrases.map(findByKeyword)).toEqual([
      ["report.py"],
      ["deploy.sh"],
      ["Backup.ps1"],
      ["notes.txt"],
    ])
    expect(database.prepare("SELECT file_path, chunk_text FROM file_content_chunks").all()).toEqual(
      [{ file_path: "notes.txt", chunk_text: "notes\n\nplain text control" }],
    )
    expect(database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()).toEqual({
      count: 1,
    })
    expect(embedder.embedPassage).toHaveBeenCalledExactlyOnceWith("notes\n\nplain text control")
    // The embedding pass never queues the scripts, so it counts the text file alone
    expect(infoSpy).toHaveBeenCalledWith("file content embedding pass complete", {
      files: 1,
      fileChunksEmbedded: 1,
    })
  })

  it("finds a script over 16 MiB by its name without reading it", async () => {
    const filler = "# filler\n".repeat(Math.ceil((16 * 1024 * 1024) / 9) + 1)
    const { fileIndex, vaultPath } = await indexVaultOf({
      files: [{ path: "giganticscript.py", content: `buriedjasper = 1\n${filler}` }],
    })
    const scriptPath = join(vaultPath, "giganticscript.py")

    expect(await hybridSearchPaths(fileIndex, "giganticscript")).toEqual(["giganticscript.py"])
    expect(await hybridSearchPaths(fileIndex, "buriedjasper")).toEqual([])
    // These two cover a read as a buffer and a read given an encoding or options
    expect(vi.mocked(readFile)).not.toHaveBeenCalledWith(scriptPath)
    expect(vi.mocked(readFile)).not.toHaveBeenCalledWith(scriptPath, expect.anything())
  })

  it("keeps a script's leading byte-order mark in its indexed text and finds the script by its first word", async () => {
    // The indexed text keeps the mark, so the word right after it is found
    // only while the tokenizer treats the mark as a separator.
    const { database } = await indexVaultOf({
      files: [
        {
          path: "marked.py",
          content: Buffer.concat([
            Buffer.from([0xef, 0xbb, 0xbf]),
            Buffer.from("markedopal = 1\n"),
          ]),
        },
      ],
    })

    expect(
      database.prepare("SELECT content FROM file_content WHERE path = ?").get("marked.py"),
    ).toEqual({ content: `${String.fromCodePoint(0xfeff)}markedopal = 1\n` })
    expect(fileKeywordPaths(database, "markedopal")).toEqual(["marked.py"])
  })

  it("indexes a script holding a NUL byte by its name only, leaving its text out of search", async () => {
    const { database } = await indexVaultOf({
      files: [
        {
          path: "binary.py",
          content: Buffer.concat([Buffer.from("nulscriptword = 1\n"), Buffer.from([0])]),
        },
        { path: "plain.py", content: "plainscriptword = 1\n" },
      ],
    })

    expect(
      database.prepare("SELECT path, title, content FROM file_content ORDER BY path").all(),
    ).toEqual([
      { path: "binary.py", title: "binary", content: "" },
      { path: "plain.py", title: "plain", content: "plainscriptword = 1\n" },
    ])
    expect(fileKeywordPaths(database, "nulscriptword")).toEqual([])
    expect(fileKeywordPaths(database, "binary")).toEqual(["binary.py"])
  })
})

describe("files indexed by name only", () => {
  const constantVector = new Float32Array(384).fill(0.1)
  const createConstantEmbedder = () => {
    return {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn().mockResolvedValue(constantVector),
      embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => constantVector)),
    }
  }

  /** An index over a temporary vault, with a read-only handle on its database
   *  and an update function that waits for the embedding and PDF passes. */
  const createVaultIndex = async (params: {
    files: ReadonlyArray<{ path: string; content: string | Buffer }>
    embedder?: Parameters<typeof createSearchIndex>[1]
    fileToolsEnabled?: boolean
  }) => {
    const dir = await mkdtemp(join(tmpdir(), "name-only-index-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const vaultPath = join(dir, "vault")
    await mkdir(vaultPath)

    const writeVaultFile = async (file: { path: string; content: string | Buffer }) => {
      await mkdir(dirname(join(vaultPath, file.path)), { recursive: true })
      await writeFile(join(vaultPath, file.path), file.content)
    }

    for (const file of params.files) {
      await writeVaultFile(file)
    }

    const databasePath = join(dir, "index.db")
    const fileIndex = createSearchIndex(databasePath, params.embedder, undefined, {
      fileToolsEnabled: params.fileToolsEnabled ?? true,
    })

    const runUpdate = async (): Promise<void> => {
      const update = await fileIndex.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor: createInProcessPdfExtractor(vaultPath),
          maxFileBytes: 10_000_000,
        },
        logger,
      )
      await update.embedding
      await update.pdfPass
    }

    await runUpdate()

    const database = new Database(databasePath, { readonly: true })
    sqliteVec.load(database)
    onTestFinished(() => {
      database.close()
    })

    const searchPaths = (query: string) => hybridSearchPaths(fileIndex, query)
    const storedChunkPaths = () => {
      return database.prepare("SELECT DISTINCT file_path FROM file_content_chunks").all()
    }

    return {
      fileIndex,
      database,
      databasePath,
      runUpdate,
      writeVaultFile,
      searchPaths,
      storedChunkPaths,
    }
  }

  /** Makes every write of the given path to file_content fail. SQLite allows no
   *  bound parameters in a trigger, so the path is written into its SQL. */
  const rejectFileContentWrites = (params: { databasePath: string; filePath: string }): void => {
    const writableDatabase = new Database(params.databasePath)
    onTestFinished(() => {
      writableDatabase.close()
    })
    writableDatabase.exec(`
      CREATE TRIGGER reject_file_content BEFORE INSERT ON file_content
      WHEN NEW.path = '${params.filePath}'
      BEGIN
        SELECT RAISE(ABORT, 'controlled name-only failure');
      END;
    `)
  }

  const NUL_PAGE = Buffer.concat([
    Buffer.from("<p>nulgarnet"),
    Buffer.from([0]),
    Buffer.from("</p>"),
  ])

  it("writes a name-only row that removes the file's chunks and vectors", async () => {
    const { fileIndex, database } = await createVaultIndex({
      files: [{ path: "page.html", content: "<p>firstgarnet</p>" }],
      embedder: createConstantEmbedder(),
    })
    const storedChunkCount = () => {
      return database.prepare("SELECT COUNT(*) AS count FROM file_content_chunks").get()
    }
    const storedVectorCount = () => {
      return database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()
    }

    expect(storedChunkCount()).toEqual({ count: 1 })
    expect(storedVectorCount()).toEqual({ count: 1 })

    fileIndex.upsertFileNameOnly(
      { filePath: "page.html", fileStat: { mtimeMs: 1_700_000_000_000, size: 42 } },
      logger,
    )

    expect(
      database.prepare("SELECT path, title, content, folder, mtime, bytes FROM file_content").all(),
    ).toEqual([
      {
        path: "page.html",
        title: "page",
        content: "",
        folder: "",
        mtime: 1_700_000_000_000,
        bytes: 42,
      },
    ])
    expect(storedChunkCount()).toEqual({ count: 0 })
    expect(storedVectorCount()).toEqual({ count: 0 })
  })

  it("keeps a file's content, chunks and vectors when its name-only write fails", async () => {
    const { fileIndex, database, databasePath } = await createVaultIndex({
      files: [{ path: "page.html", content: "<p>firstgarnet</p>" }],
      embedder: createConstantEmbedder(),
    })
    rejectFileContentWrites({ databasePath, filePath: "page.html" })

    expect(() => {
      fileIndex.upsertFileNameOnly(
        { filePath: "page.html", fileStat: { mtimeMs: 1_700_000_000_000, size: 42 } },
        logger,
      )
    }).toThrow(
      new Database.SqliteError("controlled name-only failure", "SQLITE_CONSTRAINT_TRIGGER"),
    )
    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
      { path: "page.html", content: "firstgarnet" },
    ])
    expect(database.prepare("SELECT file_path FROM file_content_chunks").all()).toEqual([
      { file_path: "page.html" },
    ])
    expect(database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()).toEqual({
      count: 1,
    })
  })

  it("gives every visible file a row after a start, finding each by a word in its name", async () => {
    const { database, searchPaths } = await createVaultIndex({
      files: [
        { path: "consent-page.png", content: "png" },
        { path: "Pasted image 20240101120000.png", content: "png" },
        { path: "report.docx", content: "docx" },
        { path: "build.ts", content: "export const builderword = 1\n" },
        { path: "LICENSE", content: "licenseword\n" },
        {
          path: "tool.py",
          content: Buffer.concat([Buffer.from("toolword = 1\n"), Buffer.from([0])]),
        },
        { path: "page.html", content: NUL_PAGE },
        { path: "notes.txt", content: "plain text control\n" },
        { path: ".obsidian/hiddenshot.png", content: "png" },
      ],
    })

    expect(
      database.prepare("SELECT path, title, content FROM file_content ORDER BY path").all(),
    ).toEqual([
      { path: "LICENSE", title: "LICENSE", content: "" },
      {
        path: "Pasted image 20240101120000.png",
        title: "Pasted image 20240101120000",
        content: "",
      },
      { path: "build.ts", title: "build", content: "" },
      { path: "consent-page.png", title: "consent-page", content: "" },
      { path: "notes.txt", title: "notes", content: "plain text control\n" },
      { path: "page.html", title: "page", content: "" },
      { path: "report.docx", title: "report", content: "" },
      { path: "tool.py", title: "tool", content: "" },
    ])
    const queries = ["consent page", "pasted image", "report", "build", "license", "tool", "page"]
    expect(await Promise.all(queries.map(searchPaths))).toEqual([
      ["consent-page.png"],
      ["Pasted image 20240101120000.png"],
      ["report.docx"],
      ["build.ts"],
      ["LICENSE"],
      ["tool.py"],
      // consent-page.png's name holds the word "page" too
      ["page.html", "consent-page.png"],
    ])
    // A name-only row holds no text, so its file's contents never match
    const contentQueries = ["builderword", "licenseword", "toolword", "nulgarnet"]
    expect(await Promise.all(contentQueries.map(searchPaths))).toEqual([[], [], [], []])
    // Every query term must be in the name: one more term, or a content word
    // beside a name word, finds nothing
    expect(
      await Promise.all(["consent page screenshot", "build builderword"].map(searchPaths)),
    ).toEqual([[], []])
    // A file inside a hidden folder gets no row, so its name never matches either
    expect(await searchPaths("hiddenshot")).toEqual([])
  })

  it("indexes a canvas over 5 MiB by its name only after a start, with no links", async () => {
    const planCard = {
      id: "plan",
      type: "file",
      file: "Plan.pdf",
      x: 0,
      y: 0,
      width: 100,
      height: 100,
    }
    const smallCanvas = JSON.stringify({ nodes: [planCard], edges: [] })
    // A text card of 6 MiB puts the file past the 5 MiB canvas limit, a test-owned copy of it
    const paddingCard = { id: "pad", type: "text", text: "x".repeat(6 * 1024 * 1024) }
    const bigCanvas = JSON.stringify({
      nodes: [planCard, { ...paddingCard, x: 0, y: 100, width: 100, height: 100 }],
      edges: [],
    })
    const { database } = await createVaultIndex({
      files: [
        { path: "big.canvas", content: bigCanvas },
        { path: "small.canvas", content: smallCanvas },
      ],
    })

    expect(
      database.prepare("SELECT path, title, content, bytes FROM file_content ORDER BY path").all(),
    ).toEqual([
      { path: "big.canvas", title: "big", content: "", bytes: Buffer.byteLength(bigCanvas) },
      {
        path: "small.canvas",
        title: "small",
        content: "# Canvas: 1 node, 0 edges\n\n[file] → Plan.pdf",
        bytes: Buffer.byteLength(smallCanvas),
      },
    ])
    expect(database.prepare("SELECT source, target FROM links ORDER BY source").all()).toEqual([
      { source: "small.canvas", target: "Plan.pdf" },
    ])
  })

  it("indexes a canvas that grew past 5 MiB after the start statted it by its name only", async () => {
    const planCard = {
      id: "plan",
      type: "file",
      file: "Plan.pdf",
      x: 0,
      y: 0,
      width: 100,
      height: 100,
    }
    // A text card of 6 MiB puts the file past the 5 MiB canvas limit, a test-owned copy of it
    const paddingCard = { id: "pad", type: "text", text: "x".repeat(6 * 1024 * 1024) }
    const grownCanvas = JSON.stringify({
      nodes: [planCard, { ...paddingCard, x: 0, y: 100, width: 100, height: 100 }],
      edges: [],
    })
    // The size the canvas had when the start statted it, before it grew
    const sizeAtStat = 1000
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(stat).mockImplementation(async (requestedPath, options) => {
      const fileStat = await actualFs.stat(requestedPath, options)
      const isGrownCanvas = String(requestedPath).endsWith("/grown.canvas")

      if (isGrownCanvas && fileStat instanceof Stats) fileStat.size = sizeAtStat
      return fileStat
    })
    onTestFinished(() => vi.mocked(stat).mockRestore())
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())

    const { database } = await createVaultIndex({
      files: [{ path: "grown.canvas", content: grownCanvas }],
    })

    expect(
      database.prepare("SELECT path, title, content, bytes FROM file_content ORDER BY path").all(),
    ).toEqual([{ path: "grown.canvas", title: "grown", content: "", bytes: sizeAtStat }])
    expect(database.prepare("SELECT source, target FROM links").all()).toEqual([])
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("embeds a content-bearing file but no name-only file after a start", async () => {
    const embedder = createConstantEmbedder()
    const { database } = await createVaultIndex({
      files: [
        { path: "consent-page.png", content: "png" },
        { path: "page.html", content: NUL_PAGE },
        { path: "big.html", content: `<p>buriedcobalt</p>${"<p>f</p>".repeat(2_100_000)}` },
        { path: "notes.txt", content: "plain text control\n" },
      ],
      embedder,
    })

    expect(database.prepare("SELECT DISTINCT file_path FROM file_content_chunks").all()).toEqual([
      { file_path: "notes.txt" },
    ])
    expect(embedder.embedPassage).toHaveBeenCalledExactlyOnceWith("notes\n\nplain text control")
  })

  it("removes a page's chunks when a later start finds it no longer UTF-8 text", async () => {
    const { database, runUpdate, writeVaultFile, searchPaths, storedChunkPaths } =
      await createVaultIndex({
        files: [{ path: "page.html", content: "<p>firstgarnet</p>" }],
        embedder: createConstantEmbedder(),
      })

    expect(storedChunkPaths()).toEqual([{ file_path: "page.html" }])

    await writeVaultFile({ path: "page.html", content: NUL_PAGE })
    await runUpdate()

    expect(storedChunkPaths()).toEqual([])
    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
      { path: "page.html", content: "" },
    ])
    expect(await searchPaths("firstgarnet")).toEqual([])
  })

  it("removes a page's chunks when a later start finds it over 16 MiB", async () => {
    const { database, runUpdate, writeVaultFile, searchPaths, storedChunkPaths } =
      await createVaultIndex({
        files: [{ path: "page.html", content: "<p>firstjade</p>" }],
        embedder: createConstantEmbedder(),
      })

    expect(storedChunkPaths()).toEqual([{ file_path: "page.html" }])

    const oversizedPage = "<p>firstjade</p>".repeat(Math.ceil((16 * 1024 * 1024) / 16) + 1)
    await writeVaultFile({ path: "page.html", content: oversizedPage })
    await runUpdate()

    expect(storedChunkPaths()).toEqual([])
    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
      { path: "page.html", content: "" },
    ])
    expect(await searchPaths("firstjade")).toEqual([])
  })

  it("logs a file whose name-only write fails during a start and indexes the others", async () => {
    const { database, databasePath, runUpdate, writeVaultFile } = await createVaultIndex({
      files: [],
    })
    rejectFileContentWrites({ databasePath, filePath: "broken-shot.png" })
    await writeVaultFile({ path: "broken-shot.png", content: "png" })
    await writeVaultFile({ path: "kept-shot.png", content: "png" })
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())

    await runUpdate()

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      "skipped file that failed to index during startup indexing",
      { path: "broken-shot.png", error: "[SqliteError]: controlled name-only failure" },
    )
    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
      { path: "kept-shot.png", content: "" },
    ])
  })

  it.each([
    {
      label: "schedules a PDF for text extraction with file tools on",
      fileToolsEnabled: true,
      scheduledFiles: 1,
    },
    {
      label: "schedules no PDF for text extraction with file tools off",
      fileToolsEnabled: false,
      scheduledFiles: 0,
    },
  ])("$label", async ({ fileToolsEnabled, scheduledFiles }) => {
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())

    // The bytes are not a PDF, so a scheduled extraction fails and nothing is published
    await createVaultIndex({
      files: [{ path: "report.pdf", content: "not a pdf" }],
      fileToolsEnabled,
    })

    expect(infoSpy).toHaveBeenCalledWith("PDF content pass complete", {
      scheduledFiles,
      publishedFiles: 0,
      durationMs: expect.any(Number),
    })
  })

  it("writes no name rows with file tools off, while canvas links stay", async () => {
    const canvas = JSON.stringify({
      nodes: [{ id: "a", type: "file", file: "notes.md", x: 0, y: 0, width: 1, height: 1 }],
      edges: [],
    })
    const { database } = await createVaultIndex({
      files: [
        { path: "consent-page.png", content: "png" },
        { path: "board.canvas", content: canvas },
        { path: "notes.md", content: "# Notes\n" },
      ],
      fileToolsEnabled: false,
    })

    expect(
      database.prepare("SELECT name FROM sqlite_master WHERE name = 'file_content'").all(),
    ).toEqual([])
    expect(database.prepare("SELECT source, target FROM links").all()).toEqual([
      { source: "board.canvas", target: "notes.md" },
    ])
  })
})

describe("saving a file beside large files", () => {
  it("takes no longer when other files hold more text past their search rows", () => {
    // Each large file adds about 1 MiB of deep parts, which a save of another file must not read
    const prepareSmallSaves = (largeFileCount: number): (() => void) => {
      const index = createSearchIndex(":memory:", undefined, undefined, { fileToolsEnabled: true })
      const largeText = "quartz amber opal jade ".repeat(50_000)
      for (const fileIndex of Array(largeFileCount).keys()) {
        index.upsertFileContent(
          {
            filePath: `large-${fileIndex}.txt`,
            rawContent: largeText,
            fileStat: testStat(1000, largeText.length),
          },
          logger,
        )
      }
      return () => {
        for (const saveIndex of Array(100).keys()) {
          index.upsertFileContent(
            {
              filePath: "small.txt",
              rawContent: `small text ${saveIndex}`,
              fileStat: testStat(1000 + saveIndex),
            },
            logger,
          )
        }
      }
    }

    const [besideOne = 0, besideTwenty = 0] = measureCpuMedians({
      sizes: [1, 20],
      prepareRun: prepareSmallSaves,
      rounds: 3,
    })

    expect(besideTwenty).toBeLessThan(3 * Math.max(besideOne, TIMING_FLOOR_MS))
  }, 60_000)
})

describe("text formats at a start", () => {
  /** A log whose opening word sits in its search row, its middle word 3 MiB in, and its closing
   *  word past 4 MiB. */
  const writeLargeLog = async (vaultDir: string, middleWord: string): Promise<string> => {
    const logPath = join(vaultDir, "prefixread.log")
    const filler = "x ".repeat(1_572_864)
    await writeFile(
      logPath,
      `openingtopaz\n${filler}\n${middleWord}\n${filler.slice(0, 1_048_576)}\nclosingtopaz\n`,
    )
    return logPath
  }

  const indexTextVault = async (fileIndex: SearchIndex, vaultDir: string) => {
    return await fileIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
  }

  it("reads a text file's search row at the start and its first 4 MiB in the re-read pass", async () => {
    const vaultDir = await mkdtemp(join(tmpdir(), "text-formats-"))
    onTestFinished(() => rm(vaultDir, { recursive: true }))
    const logPath = await writeLargeLog(vaultDir, "middletopaz")
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })

    const update = await indexTextVault(fileIndex, vaultDir)
    await update.rereadStoredFiles()

    expect(await hybridSearchPaths(fileIndex, "openingtopaz")).toEqual(["prefixread.log"])
    expect(await hybridSearchPaths(fileIndex, "middletopaz")).toEqual(["prefixread.log"])
    expect(await hybridSearchPaths(fileIndex, "closingtopaz")).toEqual([])
    expect(vi.mocked(readFileTextPrefix)).toHaveBeenCalledTimes(2)
    expect(vi.mocked(readFileTextPrefix)).toHaveBeenNthCalledWith(1, {
      path: logPath,
      maxBytes: 102_400,
    })
    expect(vi.mocked(readFileTextPrefix)).toHaveBeenNthCalledWith(2, {
      path: logPath,
      maxBytes: 4_194_304,
    })
    // These two cover a read as a buffer and a read given an encoding or options
    expect(vi.mocked(readFile)).not.toHaveBeenCalledWith(logPath)
    expect(vi.mocked(readFile)).not.toHaveBeenCalledWith(logPath, expect.anything())
  })

  it("leaves a file's deep parts to a watcher write that replaced its search row first", async () => {
    const vaultDir = await mkdtemp(join(tmpdir(), "text-formats-"))
    onTestFinished(() => rm(vaultDir, { recursive: true }))
    await writeLargeLog(vaultDir, "staletopaz")
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })

    const update = await indexTextVault(fileIndex, vaultDir)
    // The watcher's write lands before the pass reaches the file
    const newText = `${"x ".repeat(60_000)}\nfreshtopaz\n`
    fileIndex.upsertFileContent(
      { filePath: "prefixread.log", rawContent: newText, fileStat: testStat(2000, newText.length) },
      logger,
    )
    const infoSpy = vi.spyOn(logger, "info")
    onTestFinished(() => {
      infoSpy.mockRestore()
    })
    await update.rereadStoredFiles()

    expect(await hybridSearchPaths(fileIndex, "freshtopaz")).toEqual(["prefixread.log"])
    expect(await hybridSearchPaths(fileIndex, "staletopaz")).toEqual([])
    // The pass reached the file and wrote nothing
    expect(infoSpy).toHaveBeenCalledWith("vault re-read pass complete", {
      files: 1,
      leftToWatcher: 1,
      failed: 0,
      durationMs: expect.any(Number),
    })
  })

  it("does not read a file whose search row a watcher write replaced while the pass read an earlier file", async () => {
    const vaultDir = await mkdtemp(join(tmpdir(), "text-formats-"))
    onTestFinished(() => rm(vaultDir, { recursive: true }))
    // Each file is larger than its 100 KiB search row, so the pass schedules both
    const filler = "x ".repeat(60_000)
    const fileNames = ["first.log", "second.log"]
    for (const fileName of fileNames) {
      await writeFile(join(vaultDir, fileName), filler)
    }
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })
    const actualFs =
      await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
    // The pass reads each file's first 4 MiB; the first read waits until the test releases it
    const deepReadPaths: string[] = []
    const firstDeepRead = Promise.withResolvers<string>()
    const releaseFirstDeepRead = Promise.withResolvers<undefined>()
    const prefixReadSpy = vi.mocked(readFileTextPrefix).mockImplementation(async (params) => {
      if (params.maxBytes !== 4_194_304) return actualFs.readFileTextPrefix(params)

      deepReadPaths.push(params.path)
      if (deepReadPaths.length === 1) {
        firstDeepRead.resolve(params.path)
        await releaseFirstDeepRead.promise
      }
      return actualFs.readFileTextPrefix(params)
    })
    const infoSpy = vi.spyOn(logger, "info")
    onTestFinished(() => {
      releaseFirstDeepRead.resolve(undefined)
      prefixReadSpy.mockRestore()
      infoSpy.mockRestore()
    })

    const update = await indexTextVault(fileIndex, vaultDir)
    const rereadPass = update.rereadStoredFiles()
    const firstReadPath = await firstDeepRead.promise
    const [laterFileName = ""] = fileNames.filter(
      (fileName) => join(vaultDir, fileName) !== firstReadPath,
    )
    // The watcher's write of the later file lands while the pass reads the earlier one
    const newText = "rewritten freshtopaz\n"
    fileIndex.upsertFileContent(
      { filePath: laterFileName, rawContent: newText, fileStat: testStat(2000, newText.length) },
      logger,
    )
    releaseFirstDeepRead.resolve(undefined)
    await rereadPass

    expect(deepReadPaths).toEqual([firstReadPath])
    expect(await hybridSearchPaths(fileIndex, "freshtopaz")).toEqual([laterFileName])
    expect(infoSpy).toHaveBeenCalledWith("vault re-read pass complete", {
      files: 2,
      leftToWatcher: 1,
      failed: 0,
      durationMs: expect.any(Number),
    })
  })

  it("does not read a file that a link to the data folder replaced while the pass read an earlier file", async () => {
    const root = await mkdtemp(join(tmpdir(), "text-formats-"))
    onTestFinished(() => rm(root, { recursive: true }))
    const vaultDir = join(root, "vault")
    const dataDir = join(root, "data")
    await mkdir(vaultDir)
    await mkdir(dataDir)
    vi.stubEnv("VAULT_PATH", vaultDir)
    vi.stubEnv("INDEX_DB_PATH", join(dataDir, "index.db"))
    // Each file is larger than its 100 KiB search row, so the pass schedules both
    const filler = "x ".repeat(60_000)
    const fileNames = ["first.log", "second.log"]
    for (const fileName of fileNames) {
      await writeFile(join(vaultDir, fileName), filler)
    }
    await writeFile(join(dataDir, "state.log"), `${filler}servertopaz`)
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })
    const actualFs =
      await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
    // The pass reads each file's first 4 MiB; the first read waits until the test releases it
    const firstDeepRead = Promise.withResolvers<string>()
    const releaseFirstDeepRead = Promise.withResolvers<undefined>()
    const prefixReadSpy = vi.mocked(readFileTextPrefix).mockImplementation(async (params) => {
      if (params.maxBytes === 4_194_304) {
        firstDeepRead.resolve(params.path)
        await releaseFirstDeepRead.promise
      }
      return actualFs.readFileTextPrefix(params)
    })
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => {
      releaseFirstDeepRead.resolve(undefined)
      prefixReadSpy.mockRestore()
      warnSpy.mockRestore()
      vi.unstubAllEnvs()
    })

    const update = await fileIndex.updateFromVault(
      {
        vaultPath: vaultDir,
        leadsToServerFolder,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    const rereadPass = update.rereadStoredFiles()
    const firstReadPath = await firstDeepRead.promise
    const [laterFileName = ""] = fileNames.filter(
      (fileName) => join(vaultDir, fileName) !== firstReadPath,
    )
    await rm(join(vaultDir, laterFileName))
    await symlink(join(dataDir, "state.log"), join(vaultDir, laterFileName))
    releaseFirstDeepRead.resolve(undefined)
    await rereadPass

    expect(await hybridSearchPaths(fileIndex, "servertopaz")).toEqual([])
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped a link to the server's own files", {
      path: laterFileName,
    })
  })

  it("keeps a file's search row and logs a warning when the rest of it cannot be read", async () => {
    const vaultDir = await mkdtemp(join(tmpdir(), "text-formats-"))
    onTestFinished(() => rm(vaultDir, { recursive: true }))
    await writeLargeLog(vaultDir, "middletopaz")
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })
    const actualFs =
      await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
    const prefixReadSpy = vi.mocked(readFileTextPrefix).mockImplementation((params) => {
      if (params.maxBytes === 4_194_304) return Promise.reject(new Error("controlled read failure"))
      return actualFs.readFileTextPrefix(params)
    })
    const warnSpy = vi.spyOn(logger, "warn")
    const infoSpy = vi.spyOn(logger, "info")
    onTestFinished(() => {
      prefixReadSpy.mockRestore()
      warnSpy.mockRestore()
      infoSpy.mockRestore()
    })

    const update = await indexTextVault(fileIndex, vaultDir)
    await update.rereadStoredFiles()

    expect(await hybridSearchPaths(fileIndex, "openingtopaz")).toEqual(["prefixread.log"])
    expect(await hybridSearchPaths(fileIndex, "middletopaz")).toEqual([])
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped unreadable file", {
      path: "prefixread.log",
      error: "[Error]: controlled read failure",
    })
    expect(infoSpy).toHaveBeenCalledWith("vault re-read pass complete", {
      files: 1,
      leftToWatcher: 0,
      failed: 1,
      durationMs: expect.any(Number),
    })
  })

  it("embeds the new text of a changed large text file when the rest of it cannot be read", async () => {
    const vaultDir = await mkdtemp(join(tmpdir(), "text-formats-"))
    const indexDir = await mkdtemp(join(tmpdir(), "text-formats-index-"))
    onTestFinished(async () => {
      await rm(vaultDir, { recursive: true })
      await rm(indexDir, { recursive: true, force: true })
    })
    const dbPath = join(indexDir, "index.db")
    const vector = new Float32Array(384).fill(0.1)
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: async () => vector,
      embedPassages: async (texts: readonly string[]) => texts.map(() => vector),
    }
    const fileIndex = createSearchIndex(dbPath, embedder, undefined, {
      fileToolsEnabled: true,
    })
    const logPath = join(vaultDir, "large.log")
    // Both versions are larger than the 100 KiB search row
    await writeFile(logPath, "staletopaz ".repeat(12_000))
    const firstStart = await indexTextVault(fileIndex, vaultDir)
    await firstStart.rereadStoredFiles()
    await writeFile(logPath, "freshjade ".repeat(12_000))
    const actualFs =
      await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
    const prefixReadSpy = vi.mocked(readFileTextPrefix).mockImplementation((params) => {
      if (params.maxBytes === 4_194_304) return Promise.reject(new Error("controlled read failure"))
      return actualFs.readFileTextPrefix(params)
    })
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => {
      prefixReadSpy.mockRestore()
      warnSpy.mockRestore()
    })

    const secondStart = await indexTextVault(fileIndex, vaultDir)
    await secondStart.rereadStoredFiles()

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("skipped unreadable file", {
      path: "large.log",
      error: "[Error]: controlled read failure",
    })
    const inspect = new Database(dbPath)
    onTestFinished(() => {
      inspect.close()
    })
    const countChunksWith = (word: string): unknown => {
      return inspect
        .prepare("SELECT COUNT(*) FROM file_content_chunks WHERE chunk_text LIKE ?")
        .pluck()
        .get(`%${word}%`)
    }
    expect(countChunksWith("staletopaz")).toBe(0)
    expect(countChunksWith("freshjade")).toBeGreaterThan(0)
  })

  it("keeps a file's search row and logs a warning when its deep parts cannot be written", async () => {
    const vaultDir = await mkdtemp(join(tmpdir(), "text-formats-"))
    onTestFinished(() => rm(vaultDir, { recursive: true }))
    await writeLargeLog(vaultDir, "middletopaz")
    const partInsert = installStatementPoison("INSERT INTO file_content_deep_fts")
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => {
      warnSpy.mockRestore()
    })

    const update = await indexTextVault(fileIndex, vaultDir)
    partInsert.arm()
    await update.rereadStoredFiles()

    expect(await hybridSearchPaths(fileIndex, "openingtopaz")).toEqual(["prefixread.log"])
    expect(await hybridSearchPaths(fileIndex, "middletopaz")).toEqual([])
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("vault re-read pass could not index a file", {
      path: "prefixread.log",
      error: `[Error]: ${partInsert.message}`,
    })
  })

  it("drops the deep parts of a file deleted from the vault at the next start", async () => {
    const vaultDir = await mkdtemp(join(tmpdir(), "text-formats-"))
    onTestFinished(() => rm(vaultDir, { recursive: true }))
    const indexDir = await mkdtemp(join(tmpdir(), "text-formats-index-"))
    onTestFinished(() => rm(indexDir, { recursive: true, force: true }))
    const logPath = await writeLargeLog(vaultDir, "middletopaz")
    const dbPath = join(indexDir, "index.db")
    const fileIndex = createSearchIndex(dbPath, undefined, undefined, { fileToolsEnabled: true })
    const inspect = new Database(dbPath)
    onTestFinished(() => {
      inspect.close()
    })
    const deepPartPaths = (): string[] => {
      return inspect
        .prepare<[], { path: string }>("SELECT DISTINCT path FROM file_content_deep_fts")
        .all()
        .map((deepPart) => deepPart.path)
    }
    const firstUpdate = await indexTextVault(fileIndex, vaultDir)
    await firstUpdate.rereadStoredFiles()
    expect(deepPartPaths()).toEqual(["prefixread.log"])

    await rm(logPath)
    const secondUpdate = await indexTextVault(fileIndex, vaultDir)
    await secondUpdate.rereadStoredFiles()

    expect(deepPartPaths()).toEqual([])
  })
})

describe("getSearchRowReader", () => {
  it.each([
    { label: "a canvas with file tools off", filePath: "board.canvas", expected: "canvas" },
    { label: "a text file with file tools off", filePath: "notes.txt", expected: null },
    { label: "an SVG with file tools off", filePath: "diagram.svg", expected: null },
    { label: "a PDF with file tools off", filePath: "paper.pdf", expected: null },
    { label: "an image with file tools off", filePath: "photo.png", expected: null },
  ])("routes $label to $expected", ({ filePath, expected }) => {
    const search = createSearchIndex(":memory:", undefined, undefined, { fileToolsEnabled: false })

    expect(search.getSearchRowReader(filePath)).toBe(expected)
  })

  it.each([
    { label: "a canvas", filePath: "board.canvas", expected: "canvas" },
    { label: "a text file", filePath: "notes.txt", expected: "text" },
    { label: "an SVG", filePath: "diagram.svg", expected: "svg" },
    { label: "an HTML page", filePath: "page.html", expected: "htmlOrScript" },
    { label: "a script", filePath: "tool.py", expected: "htmlOrScript" },
    { label: "a PDF", filePath: "paper.pdf", expected: "pdf" },
    { label: "an image", filePath: "photo.png", expected: "nameOnly" },
    { label: "a file of an unmapped extension", filePath: "clip.mp4", expected: "nameOnly" },
  ])("routes $label to $expected with file tools on", ({ filePath, expected }) => {
    const search = createSearchIndex(":memory:", undefined, undefined, { fileToolsEnabled: true })

    expect(search.getSearchRowReader(filePath)).toBe(expected)
  })
})

describe("committed embedding source versions", () => {
  it.each(["note", "file"] as const)(
    "rejects a %s model result after source deletion",
    async (sourceKind) => {
      const fixture = await createEmbeddingRaceIndex(sourceKind)
      const model = Promise.withResolvers<Float32Array>()
      fixture.embedder.embedPassage.mockImplementationOnce(() => model.promise)
      const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {})
      onTestFinished(() => debugSpy.mockRestore())
      const sourceVersion = fixture.upsert("Old oldquartz")
      const job = fixture.embed(sourceVersion)
      await letQueuedWorkRun()
      expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(1)

      fixture.remove()
      expect(fixture.inspect.prepare(`SELECT path FROM ${fixture.sourceTable}`).all()).toEqual([])
      model.resolve(new Float32Array(384).fill(0.1))
      await job

      expect(fixture.chunks()).toEqual([])
      expect(fixture.vectorCount()).toBe(0)
      expect(debugSpy).toHaveBeenCalledWith("skipped obsolete embedding", { path: fixture.path })
    },
  )

  it.each(["note", "file"] as const)(
    "keeps a recreated %s free of stale chunks while its replacement model is held",
    async (sourceKind) => {
      const fixture = await createEmbeddingRaceIndex(sourceKind)
      const oldModel = Promise.withResolvers<Float32Array>()
      const replacementModel = Promise.withResolvers<Float32Array>()
      fixture.embedder.embedPassage.mockImplementationOnce(() => oldModel.promise)
      fixture.embedder.embedPassage.mockImplementationOnce(() => replacementModel.promise)
      const originalContent =
        sourceKind === "note" ? "---\ntitle: Old\n---\nOld oldquartz" : "Old oldquartz"
      const replacementContent =
        sourceKind === "note" ? "---\ntitle: New\n---\nNew newcobalt" : "New newcobalt"
      const replacementTitle = sourceKind === "note" ? "New" : "reuse"
      onTestFinished(() => {
        oldModel.resolve(new Float32Array(384).fill(0.1))
        replacementModel.resolve(new Float32Array(384).fill(0.1))
      })
      const originalVersion = fixture.upsert(originalContent)
      const oldJob = fixture.embed(originalVersion)
      await letQueuedWorkRun()
      fixture.remove()
      const replacementVersion = fixture.upsert(replacementContent)
      const replacementJob = fixture.embed(replacementVersion)
      await letQueuedWorkRun()
      // Embedding jobs take turns, so the replacement waits behind the held old job
      expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(1)

      oldModel.resolve(new Float32Array(384).fill(0.1))
      await oldJob
      await letQueuedWorkRun()
      expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(2)
      expect(
        fixture.inspect.prepare(`SELECT title, content FROM ${fixture.sourceTable}`).all(),
      ).toEqual([{ title: replacementTitle, content: "New newcobalt" }])
      expect(fixture.chunks()).toEqual([])
      expect(fixture.vectorCount()).toBe(0)

      replacementModel.resolve(new Float32Array(384).fill(0.1))
      await replacementJob
      expect(fixture.chunks()).toEqual([
        { chunk_index: 0, chunk_text: `${replacementTitle}\n\nNew newcobalt` },
      ])
      expect(fixture.vectorCount()).toBe(1)
      const { results } = await fixture.searchIndex.hybridSearch(
        { query: "unmatchedsemanticquery" },
        logger,
      )
      expect(
        results.map((result) => ({
          path: result.path,
          title: result.title,
          snippet: result.snippet,
        })),
      ).toEqual([
        {
          path: fixture.path,
          title: replacementTitle,
          snippet: `${replacementTitle} New newcobalt`,
        },
      ])
    },
  )

  it.each(["note", "file"] as const)(
    "does not let a stale short %s job prune a newer long source's tail",
    async (sourceKind) => {
      const fixture = await createEmbeddingRaceIndex(sourceKind)
      const staleModel = Promise.withResolvers<Float32Array>()
      onTestFinished(() => staleModel.resolve(new Float32Array(384).fill(0.1)))
      const longContent = Array.from({ length: 8 }, (_, paragraphIndex) => {
        return `## Section ${String(paragraphIndex)}\n\n${"Current content about cobalt systems. ".repeat(25)}`
      }).join("\n\n")
      await fixture.embed(fixture.upsert(longContent))
      const currentChunks = fixture.chunks()
      expect(currentChunks.length).toBeGreaterThan(1)
      expect(fixture.vectorCount()).toBe(currentChunks.length)

      // Embedding jobs take turns, so the stale job's model call is held while
      // the long content is committed again and its own job has not run: a
      // stale prune would remove the long source's stored tail
      const shortVersion = fixture.upsert("Short obsolete body.")
      fixture.embedder.embedPassage.mockImplementationOnce(() => staleModel.promise)
      const staleJob = fixture.embed(shortVersion)
      await letQueuedWorkRun()
      fixture.upsert(longContent)

      staleModel.resolve(new Float32Array(384).fill(0.1))
      await staleJob
      expect(fixture.chunks()).toEqual(currentChunks)
      expect(fixture.vectorCount()).toBe(currentChunks.length)
    },
  )

  it.each(["note", "file"] as const)(
    "preserves a %s source version when its upsert transaction fails",
    async (sourceKind) => {
      const sqlFragment =
        sourceKind === "note" ? "INSERT INTO tasks" : "INSERT INTO file_content_fts"
      const poison = installStatementPoison(sqlFragment)
      const fixture = await createEmbeddingRaceIndex(sourceKind)
      const originalContent = "Original committed content."
      const sourceVersion = fixture.upsert(originalContent)
      poison.arm()
      expect(() => fixture.upsert("Replacement body.\n\n- [ ] trigger task")).toThrow(
        new Error(poison.message),
      )
      poison.disarm()

      await fixture.embed(sourceVersion)
      expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(1)
      expect(fixture.chunks()).toEqual([
        { chunk_index: 0, chunk_text: "reuse\n\nOriginal committed content." },
      ])
      expect(fixture.inspect.prepare(`SELECT content FROM ${fixture.sourceTable}`).all()).toEqual([
        { content: originalContent },
      ])
    },
  )

  it.each(["note", "file"] as const)(
    "preserves a %s source version when its removal transaction fails",
    async (sourceKind) => {
      const sqlFragment =
        sourceKind === "note" ? "DELETE FROM tasks" : "DELETE FROM file_content WHERE"
      const poison = installStatementPoison(sqlFragment)
      const fixture = await createEmbeddingRaceIndex(sourceKind)
      const content = "Original retained source."
      const sourceVersion = fixture.upsert(content)
      poison.arm()
      expect(fixture.remove).toThrow(new Error(poison.message))
      poison.disarm()

      await fixture.embed(sourceVersion)
      expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(1)
      expect(fixture.chunks()).toEqual([
        { chunk_index: 0, chunk_text: "reuse\n\nOriginal retained source." },
      ])
      expect(fixture.inspect.prepare(`SELECT content FROM ${fixture.sourceTable}`).all()).toEqual([
        { content },
      ])
    },
  )

  it("embeds a replacement whose block cannot be read from its body, under the file name", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())
    const fixture = await createEmbeddingRaceIndex("note")
    const originalContent = "---\ntitle: Old\n---\nOriginal replaced source."
    const originalVersion = fixture.upsert(originalContent)
    const replacementContent = "---\ntitle: [unclosed\n---\nReplacement."
    const replacementVersion = fixture.upsert(replacementContent)

    // The original's job is obsolete: the replacement committed, block or no block
    await fixture.embed(originalVersion)
    expect(fixture.chunks()).toEqual([])
    await fixture.embed(replacementVersion)
    expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(1)
    expect(fixture.chunks()).toEqual([{ chunk_index: 0, chunk_text: "reuse\n\nReplacement." }])
    expect(fixture.inspect.prepare("SELECT title, content FROM notes").all()).toEqual([
      { title: "reuse", content: "Replacement." },
    ])
  })

  it("skips deleted and same-mtime superseded startup snapshots before later model work", async () => {
    const fixture = await createEmbeddingRaceIndex("note")
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())
    const vaultPath = join(fixture.dir, "vault")
    await mkdir(vaultPath)
    await writeFile(join(vaultPath, "a.md"), "Old blocking snapshot.")
    await writeFile(join(vaultPath, "b.md"), "Old queued snapshot.")
    await writeFile(join(vaultPath, "queued.txt"), "Old file snapshot.")
    const model = Promise.withResolvers<Float32Array>()
    fixture.embedder.embedPassage.mockImplementationOnce(() => model.promise)
    const { embedding, rereadStoredFiles } = await fixture.searchIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await letQueuedWorkRun()
    expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(1)
    const secondMtime = fixture.inspect
      .prepare<[], { mtime: number }>("SELECT mtime FROM notes WHERE path = 'b.md'")
      .get()?.mtime
    const fileMtime = fixture.inspect
      .prepare<[], { mtime: number }>("SELECT mtime FROM file_content WHERE path = 'queued.txt'")
      .get()?.mtime

    if (secondMtime === undefined || fileMtime === undefined) {
      throw new Error("startup sources missing")
    }
    fixture.searchIndex.removeNote("a.md")
    const noteVersion = fixture.searchIndex.upsertNote(
      withBodyTags({
        filePath: "b.md",
        rawContent: "New current note.",
        fileStat: testStat(secondMtime),
      }),
      logger,
    )
    const fileVersion = fixture.searchIndex.upsertFileContent(
      { filePath: "queued.txt", rawContent: "New current file.", fileStat: testStat(fileMtime) },
      logger,
    )
    // Embedding jobs take turns, so these two wait behind the start's held
    // job and finish after the release below
    const watcherJobs = Promise.all([
      fixture.searchIndex.embedNote({ notePath: "b.md", sourceVersion: noteVersion }, logger),
      fixture.searchIndex.embedFileContent(
        { filePath: "queued.txt", sourceVersion: fileVersion },
        logger,
      ),
    ])
    model.resolve(new Float32Array(384).fill(0.1))
    await embedding
    await watcherJobs
    await rereadStoredFiles()

    expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(3)
    expect(
      fixture.inspect
        .prepare("SELECT note_path, chunk_text FROM note_chunks ORDER BY note_path")
        .all(),
    ).toEqual([{ note_path: "b.md", chunk_text: "b\n\nNew current note." }])
    expect(
      fixture.inspect.prepare("SELECT file_path, chunk_text FROM file_content_chunks").all(),
    ).toEqual([{ file_path: "queued.txt", chunk_text: "queued\n\nNew current file." }])
    expect(fixture.vectorCount()).toBe(1)
    expect(infoSpy).toHaveBeenCalledWith("embedding pass complete", { notes: 2, chunksEmbedded: 0 })
    expect(infoSpy).toHaveBeenCalledWith("file content embedding pass complete", {
      files: 1,
      fileChunksEmbedded: 0,
    })
  })

  it("rejects a start whose group of writes rolls back after a nested upsert, launches no model, and recovers", async () => {
    const poison = installStatementPoison("INSERT OR REPLACE INTO non_md_files")
    const dir = await mkdtemp(join(tmpdir(), "embedding-update-rollback-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const vaultPath = join(dir, "vault")
    await mkdir(vaultPath)
    await writeFile(join(vaultPath, "new.md"), "New successfully parsed source.")
    // Written after the note in the same group, so its failure rolls the note back
    await writeFile(join(vaultPath, "photo.png"), "image data")
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.1)),
      embedPassages: vi.fn().mockResolvedValue([]),
    }
    const index = createSearchIndex(join(dir, "index.db"), embedder, undefined, {
      memoryDir: "About Me",
    })
    index.upsertNote(
      withBodyTags({
        filePath: "About Me/Old.md",
        rawContent: "## Practices\n\n- **2026-07-01**: Old memory entry.",
        fileStat: testStat(1000),
      }),
      logger,
    )
    const inspect = new Database(join(dir, "index.db"), { readonly: true })
    sqliteVec.load(inspect)
    onTestFinished(() => {
      inspect.close()
    })
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {})
    onTestFinished(() => debugSpy.mockRestore())
    poison.arm()

    await expect(
      index.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor: createInProcessPdfExtractor(vaultPath),
          maxFileBytes: 10_000_000,
        },
        logger,
      ),
    ).rejects.toThrow(new Error(poison.message))
    expect(debugSpy).toHaveBeenCalledWith("indexed note", {
      path: "new.md",
      bytes: 31,
      tasksIndexed: 0,
    })
    expect(inspect.prepare("SELECT path FROM notes").all()).toEqual([])
    expect(embedder.embedPassage).not.toHaveBeenCalled()
    expect(embedder.embedPassages).not.toHaveBeenCalled()

    poison.disarm()
    const recovered = await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await recovered.embedding
    await recovered.pdfPass
    expect(recovered.count).toBe(1)
    expect(embedder.embedPassage).toHaveBeenCalledTimes(1)
    expect(inspect.prepare("SELECT note_path, chunk_text FROM note_chunks").all()).toEqual([
      { note_path: "new.md", chunk_text: "new\n\nNew successfully parsed source." },
    ])
    expect(inspect.prepare("SELECT entry_text FROM memory_entries").all()).toEqual([])
  })

  it("removes only parentless vectors on startup and restores nearest-neighbor capacity idempotently", async () => {
    const dir = await mkdtemp(join(tmpdir(), "embedding-orphan-sweep-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const vaultPath = join(dir, "vault")
    await mkdir(join(vaultPath, "About Me"), { recursive: true })
    await writeFile(join(vaultPath, "note.md"), "Current note body.")
    await writeFile(join(vaultPath, "guide.txt"), "Current file body.")
    await writeFile(
      join(vaultPath, "About Me/Practices.md"),
      "## Practices\n\n- **2026-07-01**: Keep current entries.",
    )
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.1)),
      embedPassages: vi.fn().mockImplementation((texts: string[]) => {
        return Promise.resolve(texts.map(() => new Float32Array(384).fill(0.1)))
      }),
    }
    const dbPath = join(dir, "index.db")
    const index = createSearchIndex(dbPath, embedder, undefined, {
      fileToolsEnabled: true,
      memoryDir: "About Me",
    })
    const initial = await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await initial.embedding
    await initial.pdfPass
    const inspect = new Database(dbPath)
    sqliteVec.load(inspect)
    onTestFinished(() => {
      inspect.close()
    })
    const queryVector = new Float32Array(384)
    queryVector[0] = 1
    const queryBytes = Buffer.from(queryVector.buffer)
    const stores = [
      {
        vectorTable: "note_vectors",
        parentTable: "note_chunks",
        vectorKey: "chunk_id",
        expectedParents: [{ id: 1 }, { id: 2 }],
      },
      {
        vectorTable: "file_content_vectors",
        parentTable: "file_content_chunks",
        vectorKey: "chunk_id",
        expectedParents: [{ id: 1 }],
      },
      {
        vectorTable: "memory_entry_vectors",
        parentTable: "memory_entries",
        vectorKey: "entry_id",
        expectedParents: [{ id: 1 }],
      },
    ]
    const retainedStores = stores.map((store) => {
      const parents = inspect
        .prepare<[], { id: number }>(`SELECT * FROM ${store.parentTable} ORDER BY id`)
        .all()
      expect(parents.map(({ id }) => ({ id }))).toEqual(store.expectedParents)
      const vectors = inspect
        .prepare(
          `SELECT ${store.vectorKey}, hex(embedding) AS embedding FROM ${store.vectorTable} ORDER BY ${store.vectorKey}`,
        )
        .all()
      const nearestParents = inspect.prepare<[Buffer, number], { id: number }>(
        `SELECT parent.id FROM ${store.vectorTable} vector JOIN ${store.parentTable} parent ON parent.id = vector.${store.vectorKey}
         WHERE vector.embedding MATCH ? AND vector.k = ? ORDER BY vector.distance, parent.id`,
      )
      const expectedHits = nearestParents.all(queryBytes, 2)
      expect(expectedHits).toEqual(store.expectedParents)
      const insertOrphan = inspect.prepare(
        `INSERT INTO ${store.vectorTable} (${store.vectorKey}, embedding) VALUES (?, ?)`,
      )
      insertOrphan.run(10000n, queryBytes)
      insertOrphan.run(10001n, queryBytes)
      // Both nearest slots are occupied by vectors whose join has no parent.
      expect(nearestParents.all(queryBytes, 2)).toEqual([])
      return { ...store, parents, vectors, nearestParents, expectedHits }
    })
    embedder.embedPassage.mockClear()
    embedder.embedPassages.mockClear()
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())

    const update = await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await update.embedding
    await update.pdfPass
    await update.rereadStoredFiles()
    for (const store of retainedStores) {
      expect(inspect.prepare(`SELECT * FROM ${store.parentTable} ORDER BY id`).all()).toEqual(
        store.parents,
      )
      expect(
        inspect
          .prepare(
            `SELECT ${store.vectorKey}, hex(embedding) AS embedding FROM ${store.vectorTable} ORDER BY ${store.vectorKey}`,
          )
          .all(),
      ).toEqual(store.vectors)
      expect(store.nearestParents.all(queryBytes, 2)).toEqual(store.expectedHits)
    }
    expect(infoSpy).toHaveBeenCalledWith("updated index", {
      // The memory file, which every start reads
      notesRead: 1,
      filesRead: 1,
      filesKept: 2,
      pathsRemoved: 0,
      orphanNoteVectorsRemoved: 2,
      orphanFileVectorsRemoved: 2,
      orphanMemoryVectorsRemoved: 2,
    })
    expect(embedder.embedPassage).not.toHaveBeenCalled()
    expect(embedder.embedPassages).not.toHaveBeenCalled()

    infoSpy.mockClear()
    const repeated = await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await repeated.embedding
    await repeated.pdfPass
    expect(infoSpy).toHaveBeenCalledWith("updated index", {
      notesRead: 1,
      filesRead: 1,
      filesKept: 2,
      pathsRemoved: 0,
      orphanNoteVectorsRemoved: 0,
      orphanFileVectorsRemoved: 0,
      orphanMemoryVectorsRemoved: 0,
    })
    for (const store of retainedStores) {
      expect(
        inspect
          .prepare(
            `SELECT ${store.vectorKey}, hex(embedding) AS embedding FROM ${store.vectorTable} ORDER BY ${store.vectorKey}`,
          )
          .all(),
      ).toEqual(store.vectors)
    }
    expect(embedder.embedPassage).not.toHaveBeenCalled()
    expect(embedder.embedPassages).not.toHaveBeenCalled()
  })
})

describe("embedding job queue", () => {
  const modelVector = (): Float32Array => new Float32Array(384).fill(0.1)

  it("starts a second note's model call only after the first note's job has written its chunk", async () => {
    const fixture = await createEmbeddingRaceIndex("note")
    const firstModel = Promise.withResolvers<Float32Array>()
    onTestFinished(() => firstModel.resolve(modelVector()))
    const firstNoteChunksAtSecondCall: number[] = []
    fixture.embedder.embedPassage
      .mockImplementationOnce(() => firstModel.promise)
      .mockImplementationOnce(() => {
        const firstNoteChunks = fixture.inspect
          .prepare("SELECT COUNT(*) AS count FROM note_chunks WHERE note_path = 'first.md'")
          .get()
        firstNoteChunksAtSecondCall.push(countRow(firstNoteChunks).count)
        return Promise.resolve(modelVector())
      })
    const firstVersion = seedEmbeddingSource(fixture.searchIndex, {
      notePath: "first.md",
      rawContent: "First quartz note.",
    })
    const secondVersion = seedEmbeddingSource(fixture.searchIndex, {
      notePath: "second.md",
      rawContent: "Second cobalt note.",
    })

    const firstJob = fixture.searchIndex.embedNote(
      { notePath: "first.md", sourceVersion: firstVersion },
      logger,
    )
    const secondJob = fixture.searchIndex.embedNote(
      { notePath: "second.md", sourceVersion: secondVersion },
      logger,
    )
    await letQueuedWorkRun()
    expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(1)
    expect(fixture.embedder.embedPassage).toHaveBeenLastCalledWith("first\n\nFirst quartz note.")

    firstModel.resolve(modelVector())
    await Promise.all([firstJob, secondJob])
    expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(2)
    expect(fixture.embedder.embedPassage).toHaveBeenLastCalledWith("second\n\nSecond cobalt note.")
    expect(firstNoteChunksAtSecondCall).toEqual([1])
  })

  it("runs a watched note's job after the startup pass's held job", async () => {
    const fixture = await createEmbeddingRaceIndex("note")
    const vaultPath = join(fixture.dir, "vault")
    await mkdir(vaultPath)
    await writeFile(join(vaultPath, "rebuilt.md"), "Rebuilt quartz note.")
    const startModel = Promise.withResolvers<Float32Array>()
    onTestFinished(() => startModel.resolve(modelVector()))
    fixture.embedder.embedPassage.mockImplementationOnce(() => startModel.promise)
    const { embedding, pdfPass } = await fixture.searchIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await letQueuedWorkRun()
    expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(1)

    const watchedVersion = seedEmbeddingSource(fixture.searchIndex, {
      notePath: "watched.md",
      rawContent: "Watched cobalt note.",
    })
    const watchedJob = fixture.searchIndex.embedNote(
      { notePath: "watched.md", sourceVersion: watchedVersion },
      logger,
    )
    await letQueuedWorkRun()
    expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(1)

    startModel.resolve(modelVector())
    await Promise.all([embedding, pdfPass, watchedJob])
    expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(2)
    expect(fixture.embedder.embedPassage).toHaveBeenNthCalledWith(
      1,
      "rebuilt\n\nRebuilt quartz note.",
    )
    expect(fixture.embedder.embedPassage).toHaveBeenNthCalledWith(
      2,
      "watched\n\nWatched cobalt note.",
    )
  })

  it("runs a file's job after a held note job", async () => {
    const fixture = await createEmbeddingRaceIndex("note")
    const noteModel = Promise.withResolvers<Float32Array>()
    onTestFinished(() => noteModel.resolve(modelVector()))
    fixture.embedder.embedPassage.mockImplementationOnce(() => noteModel.promise)
    const noteVersion = seedEmbeddingSource(fixture.searchIndex, {
      notePath: "held.md",
      rawContent: "Held quartz note.",
    })
    const fileVersion = fixture.searchIndex.upsertFileContent(
      { filePath: "queued.txt", rawContent: "Queued cobalt file.", fileStat: testStat(1000) },
      logger,
    )

    const noteJob = fixture.searchIndex.embedNote(
      { notePath: "held.md", sourceVersion: noteVersion },
      logger,
    )
    const fileJob = fixture.searchIndex.embedFileContent(
      { filePath: "queued.txt", sourceVersion: fileVersion },
      logger,
    )
    await letQueuedWorkRun()
    expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(1)

    noteModel.resolve(modelVector())
    await Promise.all([noteJob, fileJob])
    expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(2)
    expect(fixture.embedder.embedPassage).toHaveBeenNthCalledWith(1, "held\n\nHeld quartz note.")
    expect(fixture.embedder.embedPassage).toHaveBeenNthCalledWith(
      2,
      "queued\n\nQueued cobalt file.",
    )
  })

  it("runs the next note's job after a job whose model call fails", async () => {
    const fixture = await createEmbeddingRaceIndex("note")
    fixture.embedder.embedPassage.mockImplementationOnce(() => {
      return Promise.reject(new Error("model crashed"))
    })
    const failedVersion = seedEmbeddingSource(fixture.searchIndex, {
      notePath: "failed.md",
      rawContent: "Failed quartz note.",
    })
    const nextVersion = seedEmbeddingSource(fixture.searchIndex, {
      notePath: "next.md",
      rawContent: "Next cobalt note.",
    })

    const failedJob = fixture.searchIndex.embedNote(
      { notePath: "failed.md", sourceVersion: failedVersion },
      logger,
    )
    const nextJob = fixture.searchIndex.embedNote(
      { notePath: "next.md", sourceVersion: nextVersion },
      logger,
    )
    await expect(failedJob).rejects.toThrow(new Error("model crashed"))
    await nextJob

    expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(2)
    expect(fixture.embedder.embedPassage).toHaveBeenLastCalledWith("next\n\nNext cobalt note.")
    expect(fixture.inspect.prepare("SELECT note_path, chunk_text FROM note_chunks").all()).toEqual([
      { note_path: "next.md", chunk_text: "next\n\nNext cobalt note." },
    ])
  })
})

describe("embedding a source stored past the chunk count cap", () => {
  /** Writes a chunk row and a vector for each text, as an index written before
   *  the count cap holds them. */
  const storeChunksWithVectors = (params: {
    inspect: Database.Database
    sourceKind: "note" | "file"
    sourcePath: string
    chunkTexts: readonly string[]
  }): void => {
    const chunkTable = params.sourceKind === "note" ? "note_chunks" : "file_content_chunks"
    const pathColumn = params.sourceKind === "note" ? "note_path" : "file_path"
    const vectorTable = params.sourceKind === "note" ? "note_vectors" : "file_content_vectors"
    const insertChunk = params.inspect.prepare(
      `INSERT INTO ${chunkTable} (${pathColumn}, chunk_index, chunk_text, content_hash) VALUES (?, ?, ?, ?)`,
    )
    const insertVector = params.inspect.prepare(
      `INSERT INTO ${vectorTable} (chunk_id, embedding) VALUES (?, ?)`,
    )
    const storedVectorBytes = Buffer.from(new Float32Array(384).fill(0.1).buffer)

    params.inspect.transaction(() => {
      for (const [chunkIndex, chunkText] of params.chunkTexts.entries()) {
        const chunkHash = createHash("sha256").update(chunkText).digest("hex")
        const { lastInsertRowid } = insertChunk.run(
          params.sourcePath,
          chunkIndex,
          chunkText,
          chunkHash,
        )
        insertVector.run(BigInt(lastInsertRowid), storedVectorBytes)
      }
    })()
  }

  it("trims a note stored with 20,000 chunks to 16,385 in one embedding", async () => {
    const fixture = await createEmbeddingRaceIndex("note")
    const sectionIndices = Array.from({ length: 20_000 }, (_, sectionIndex) => sectionIndex)
    const rawContent = `---\ntitle: Note\n---\n${sectionIndices.map((sectionIndex) => `## s${sectionIndex}\nw${sectionIndex}`).join("\n")}`
    const sectionChunkText = (sectionIndex: number): string => {
      return `Note\nSection: s${sectionIndex}\n\nw${sectionIndex}`
    }
    // The table-of-contents chunk holds the first 449 one-token section names
    const tableOfContentsText = `Note\n\n${sectionIndices
      .slice(0, 449)
      .map((sectionIndex) => `s${sectionIndex}`)
      .join("\n")}`
    const sourceVersion = seedEmbeddingSource(fixture.searchIndex, {
      notePath: "big.md",
      rawContent,
    })
    storeChunksWithVectors({
      inspect: fixture.inspect,
      sourceKind: "note",
      sourcePath: "big.md",
      chunkTexts: sectionIndices.map(sectionChunkText),
    })
    expect(fixture.chunks()).toEqual(
      sectionIndices.map((sectionIndex) => ({
        chunk_index: sectionIndex,
        chunk_text: sectionChunkText(sectionIndex),
      })),
    )

    await fixture.searchIndex.embedNote({ notePath: "big.md", sourceVersion }, logger)

    // Only index 16,384 changed, from a section to the table of contents
    expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(1)
    expect(fixture.embedder.embedPassage).toHaveBeenCalledWith(tableOfContentsText)
    expect(fixture.chunks()).toEqual([
      ...sectionIndices.slice(0, 16_384).map((sectionIndex) => ({
        chunk_index: sectionIndex,
        chunk_text: sectionChunkText(sectionIndex),
      })),
      { chunk_index: 16_384, chunk_text: tableOfContentsText },
    ])
    expect(fixture.vectorCount()).toBe(16_385)
  })

  it("trims a file stored with 17,000 chunks to 16,385 in one embedding", async () => {
    const fixture = await createEmbeddingRaceIndex("file")
    // 17,000 six-byte sections fit in the 102,400 bytes of a file's text that
    // search keeps, so every section reaches the chunker
    const rawContent = Array.from({ length: 17_000 }, () => "# a\nb").join("\n")
    const sectionChunkText = "reuse\nSection: a\n\nb"
    // A file's table-of-contents chunk opens with its path, then holds the
    // first 449 one-token section names
    const tableOfContentsText = `reuse.txt\n\n${Array.from({ length: 449 }, () => "a").join("\n")}`
    const sourceVersion = fixture.upsert(rawContent)
    storeChunksWithVectors({
      inspect: fixture.inspect,
      sourceKind: "file",
      sourcePath: fixture.path,
      chunkTexts: Array.from({ length: 17_000 }, () => sectionChunkText),
    })
    expect(fixture.chunks()).toEqual(
      Array.from({ length: 17_000 }, (_, chunkIndex) => ({
        chunk_index: chunkIndex,
        chunk_text: sectionChunkText,
      })),
    )

    await fixture.embed(sourceVersion)

    // Only index 16,384 changed, from a section to the table of contents
    expect(fixture.embedder.embedPassage).toHaveBeenCalledTimes(1)
    expect(fixture.embedder.embedPassage).toHaveBeenCalledWith(tableOfContentsText)
    expect(fixture.chunks()).toEqual([
      ...Array.from({ length: 16_384 }, (_, chunkIndex) => ({
        chunk_index: chunkIndex,
        chunk_text: sectionChunkText,
      })),
      { chunk_index: 16_384, chunk_text: tableOfContentsText },
    ])
    expect(fixture.vectorCount()).toBe(16_385)
  })
})

describe("file content vector embeddings", () => {
  const DIMENSIONS = 384
  const createMockEmbedder = () => ({
    ...DEFAULT_MODEL_STUB,
    embedPassage: vi.fn().mockResolvedValue(new Float32Array(DIMENSIONS).fill(0.1)),
    embedPassages: vi.fn().mockImplementation((texts: string[]) => {
      return Promise.resolve(texts.map(() => new Float32Array(DIMENSIONS).fill(0.1)))
    }),
  })

  const TEXT_FILE_CONTENT = "System design overview with diagrams and architecture notes."

  describe("embedFileContent", () => {
    it("calls the embedder when file content is in the FTS table", async () => {
      const mockEmbedder = createMockEmbedder()
      const index = createSearchIndex(":memory:", mockEmbedder, undefined, {
        fileToolsEnabled: true,
      })

      index.upsertNonMdFile("docs/overview.txt", 100)
      const sourceVersion = index.upsertFileContent(
        {
          filePath: "docs/overview.txt",
          rawContent: TEXT_FILE_CONTENT,
          fileStat: testStat(1000, 100),
        },
        logger,
      )
      await index.embedFileContent(
        { sourceVersion: sourceVersion, filePath: "docs/overview.txt" },
        logger,
      )

      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(1)
    })

    it("content-hash gating skips unchanged chunks on re-embed", async () => {
      const mockEmbedder = createMockEmbedder()
      const index = createSearchIndex(":memory:", mockEmbedder, undefined, {
        fileToolsEnabled: true,
      })

      index.upsertNonMdFile("docs/overview.txt", 100)
      const sourceVersion = index.upsertFileContent(
        {
          filePath: "docs/overview.txt",
          rawContent: TEXT_FILE_CONTENT,
          fileStat: testStat(1000, 100),
        },
        logger,
      )
      await index.embedFileContent(
        { sourceVersion: sourceVersion, filePath: "docs/overview.txt" },
        logger,
      )
      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(1)

      await index.embedFileContent(
        { sourceVersion: sourceVersion, filePath: "docs/overview.txt" },
        logger,
      )
      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(1)
    })

    it("re-embeds when content changes", async () => {
      const mockEmbedder = createMockEmbedder()
      const index = createSearchIndex(":memory:", mockEmbedder, undefined, {
        fileToolsEnabled: true,
      })

      index.upsertNonMdFile("docs/overview.txt", 100)
      const originalSourceVersion = index.upsertFileContent(
        {
          filePath: "docs/overview.txt",
          rawContent: TEXT_FILE_CONTENT,
          fileStat: testStat(1000, 100),
        },
        logger,
      )
      await index.embedFileContent(
        { sourceVersion: originalSourceVersion, filePath: "docs/overview.txt" },
        logger,
      )
      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(1)

      const updatedSourceVersion = index.upsertFileContent(
        {
          filePath: "docs/overview.txt",
          rawContent: "Completely different content about networking protocols.",
          fileStat: testStat(2000, 100),
        },
        logger,
      )
      await index.embedFileContent(
        { sourceVersion: updatedSourceVersion, filePath: "docs/overview.txt" },
        logger,
      )
      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(2)
    })

    it("is a no-op when the captured file source was removed", async () => {
      const fixture = await createEmbeddingRaceIndex("file")
      const sourceVersion = fixture.upsert(TEXT_FILE_CONTENT)
      fixture.remove()
      expect(fixture.inspect.prepare("SELECT path FROM file_content").all()).toEqual([])
      await fixture.embed(sourceVersion)
      expect(fixture.embedder.embedPassage).not.toHaveBeenCalled()
    })

    it("is a no-op when no embedder is provided", async () => {
      const index = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })

      index.upsertNonMdFile("docs/overview.txt", 100)
      const sourceVersion = index.upsertFileContent(
        {
          filePath: "docs/overview.txt",
          rawContent: TEXT_FILE_CONTENT,
          fileStat: testStat(1000, 100),
        },
        logger,
      )

      await expect(
        index.embedFileContent(
          { sourceVersion: sourceVersion, filePath: "docs/overview.txt" },
          logger,
        ),
      ).resolves.toBeUndefined()
    })
  })

  describe("removeFileContent cleans up vectors", () => {
    it("deletes chunk and vector rows from the database", async () => {
      const dir = await mkdtemp(join(tmpdir(), "file-chunk-remove-"))
      onTestFinished(() => rm(dir, { recursive: true }))
      const dbPath = join(dir, "search.db")

      const mockEmbedder = createMockEmbedder()
      const index = createSearchIndex(dbPath, mockEmbedder, undefined, {
        fileToolsEnabled: true,
      })

      index.upsertNonMdFile("docs/overview.txt", 100)
      const sourceVersion = index.upsertFileContent(
        {
          filePath: "docs/overview.txt",
          rawContent: TEXT_FILE_CONTENT,
          fileStat: testStat(1000, 100),
        },
        logger,
      )
      await index.embedFileContent(
        { sourceVersion: sourceVersion, filePath: "docs/overview.txt" },
        logger,
      )
      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(1)

      const inspectDb = new Database(dbPath, { readonly: true })
      sqliteVec.load(inspectDb)
      onTestFinished(() => {
        inspectDb.close()
      })

      const chunksBefore = countRow(
        inspectDb
          .prepare("SELECT COUNT(*) as count FROM file_content_chunks WHERE file_path = ?")
          .get("docs/overview.txt"),
      )
      expect(chunksBefore.count).toBe(1)

      index.removeFileContent({ filePath: "docs/overview.txt" }, logger)

      const chunksAfter = countRow(
        inspectDb
          .prepare("SELECT COUNT(*) as count FROM file_content_chunks WHERE file_path = ?")
          .get("docs/overview.txt"),
      )
      expect(chunksAfter.count).toBe(0)

      const vectorsAfter = countRow(
        inspectDb.prepare("SELECT COUNT(*) as count FROM file_content_vectors").get(),
      )
      expect(vectorsAfter.count).toBe(0)
    })
  })

  describe("content shrink produces fewer chunks", () => {
    it("deletes stale chunk and vector rows when content shrinks", async () => {
      const dir = await mkdtemp(join(tmpdir(), "file-chunk-stale-"))
      onTestFinished(() => rm(dir, { recursive: true }))
      const dbPath = join(dir, "search.db")

      const mockEmbedder = createMockEmbedder()
      const index = createSearchIndex(dbPath, mockEmbedder, undefined, {
        fileToolsEnabled: true,
      })

      const longContent = Array.from({ length: 15 }, (_, paragraphIndex) => {
        return (
          `Paragraph ${String(paragraphIndex)} discusses advanced architecture and system design patterns ` +
          `including microservices communication protocols and event-driven messaging architectures ` +
          `with distributed tracing observability and structured logging for production monitoring ` +
          `plus container orchestration deployment strategies and infrastructure provisioning automation.`
        )
      }).join("\n\n")

      index.upsertNonMdFile("docs/long.txt", 2000)
      const originalSourceVersion = index.upsertFileContent(
        {
          filePath: "docs/long.txt",
          rawContent: longContent,
          fileStat: testStat(1000, 2000),
        },
        logger,
      )
      await index.embedFileContent(
        { sourceVersion: originalSourceVersion, filePath: "docs/long.txt" },
        logger,
      )

      // Verify multiple chunks were created via a read-only inspection connection
      const inspectDb = new Database(dbPath, { readonly: true })
      sqliteVec.load(inspectDb)
      onTestFinished(() => {
        inspectDb.close()
      })

      const chunkCountBefore = countRow(
        inspectDb
          .prepare("SELECT COUNT(*) as count FROM file_content_chunks WHERE file_path = ?")
          .get("docs/long.txt"),
      )
      expect(chunkCountBefore.count).toBeGreaterThan(1)

      // Replace with short content — produces exactly 1 chunk
      const updatedSourceVersion = index.upsertFileContent(
        {
          filePath: "docs/long.txt",
          rawContent: "Short content.",
          fileStat: testStat(2000, 100),
        },
        logger,
      )
      await index.embedFileContent(
        { sourceVersion: updatedSourceVersion, filePath: "docs/long.txt" },
        logger,
      )

      const chunkCountAfter = countRow(
        inspectDb
          .prepare("SELECT COUNT(*) as count FROM file_content_chunks WHERE file_path = ?")
          .get("docs/long.txt"),
      )
      expect(chunkCountAfter.count).toBe(1)

      const vectorCount = countRow(
        inspectDb.prepare("SELECT COUNT(*) as count FROM file_content_vectors").get(),
      )
      expect(vectorCount.count).toBe(1)
    })
  })

  it("runs no file embedding pass after a start with file tools off, though canvases still index", async () => {
    const dir = await mkdtemp(join(tmpdir(), "file-tools-off-embedding-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const vaultPath = join(dir, "vault")
    await mkdir(vaultPath)
    await writeFile(join(vaultPath, "note.md"), "A note the canvas embeds.")
    await writeFile(
      join(vaultPath, "board.canvas"),
      JSON.stringify({
        nodes: [{ id: "a", type: "file", x: 0, y: 0, width: 100, height: 100, file: "note.md" }],
        edges: [],
      }),
    )
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())
    const index = createSearchIndex(":memory:", createMockEmbedder(), undefined, {
      fileToolsEnabled: false,
    })

    const update = await index.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await update.embedding
    await update.pdfPass
    await update.rereadStoredFiles()

    // The canvas still indexes for its links, so it reached the start's file list
    expect(
      index.getBacklinks({ path: "note.md" }, logger).map((backlink) => backlink.path),
    ).toEqual(["board.canvas"])
    expect(infoSpy).toHaveBeenCalledWith("embedding pass complete", {
      notes: 1,
      chunksEmbedded: 1,
    })
    expect(infoSpy).not.toHaveBeenCalledWith(
      "file content embedding pass complete",
      expect.anything(),
    )
  })
})

describe("trash entries (retention-sweep bookkeeping)", () => {
  /** A stand-in identity — the store keeps whatever string it is given. */
  const SAMPLE_FILE_IDENTITY = "4096:12:1791557833301645709"

  it("listAllTrashEntries returns every recorded entry", () => {
    const trashIndex = createSearchIndex(":memory:")
    trashIndex.recordTrashEntry({ trashPath: ".trash/a.md", fileIdentity: SAMPLE_FILE_IDENTITY })
    trashIndex.recordTrashEntry({
      trashPath: ".trash/sub/b.md",
      fileIdentity: SAMPLE_FILE_IDENTITY,
    })

    const allEntries = trashIndex.listAllTrashEntries()

    const trashPaths = allEntries.map((entry) => entry.trashPath).toSorted()
    expect(trashPaths).toEqual([".trash/a.md", ".trash/sub/b.md"])
  })

  it("listAllTrashEntries returns an empty array when no entries exist", () => {
    const trashIndex = createSearchIndex(":memory:")

    expect(trashIndex.listAllTrashEntries()).toEqual([])
  })

  it("round-trips a recorded entry, identity included, through get and both lists", () => {
    vi.useFakeTimers()
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const trashTime = DateTime.fromISO("2026-01-01T00:00:00Z")
    vi.setSystemTime(trashTime.toMillis())
    const trashIndex = createSearchIndex(":memory:")
    trashIndex.recordTrashEntry({
      trashPath: ".trash/Notes/gone.md",
      fileIdentity: SAMPLE_FILE_IDENTITY,
    })
    const expectedEntry = {
      trashPath: ".trash/Notes/gone.md",
      trashedAt: trashTime.toUnixInteger(),
      fileIdentity: SAMPLE_FILE_IDENTITY,
    }

    expect(trashIndex.getTrashEntry(".trash/Notes/gone.md")).toEqual(expectedEntry)
    expect(trashIndex.listAllTrashEntries()).toEqual([expectedEntry])
    // Every recorded entry is "expired" against a cutoff after its stamp.
    expect(trashIndex.listExpiredTrashEntries(trashTime.toUnixInteger() + 1)).toEqual([
      expectedEntry,
    ])
  })

  it("adds the file_identity column to a pre-existing trash_entries table, leaving old rows without one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "warm-db-"))
    onTestFinished(() => rm(dir, { recursive: true }))
    vi.useFakeTimers()
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const trashTime = DateTime.fromISO("2026-01-01T00:00:00Z")
    vi.setSystemTime(trashTime.toMillis())
    const dbPath = join(dir, "search.db")
    // Simulate a database file created before the file_identity column.
    const legacyDb = new Database(dbPath)
    legacyDb.exec(`
      CREATE TABLE trash_entries (
        trash_key TEXT PRIMARY KEY, trash_path TEXT NOT NULL, trashed_at INTEGER NOT NULL
      );
      INSERT INTO trash_entries VALUES ('.trash/old.md', '.trash/Old.md', 1700000000);
    `)
    legacyDb.close()

    const warmIndex = createSearchIndex(dbPath)
    warmIndex.recordTrashEntry({ trashPath: ".trash/new.md", fileIdentity: SAMPLE_FILE_IDENTITY })

    expect(warmIndex.getTrashEntry(".trash/Old.md")).toEqual({
      trashPath: ".trash/Old.md",
      trashedAt: 1700000000,
      fileIdentity: null,
    })
    expect(warmIndex.getTrashEntry(".trash/new.md")).toEqual({
      trashPath: ".trash/new.md",
      trashedAt: trashTime.toUnixInteger(),
      fileIdentity: SAMPLE_FILE_IDENTITY,
    })
  })

  it("treats the cutoff as exclusive — a row stamped exactly at the cutoff is not expired", () => {
    const trashIndex = createSearchIndex(":memory:")
    trashIndex.recordTrashEntry({
      trashPath: ".trash/boundary.md",
      fileIdentity: SAMPLE_FILE_IDENTITY,
    })
    const entry = trashIndex.getTrashEntry(".trash/boundary.md")

    if (!entry) throw new Error("entry missing after record")

    expect(trashIndex.listExpiredTrashEntries(entry.trashedAt)).toEqual([])
    expect(
      trashIndex
        .listExpiredTrashEntries(entry.trashedAt + 1)
        .map((listedEntry) => listedEntry.trashPath),
    ).toEqual([".trash/boundary.md"])
  })

  it("re-recording the same path restarts the retention clock and replaces the identity", () => {
    vi.useFakeTimers()
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const trashIndex = createSearchIndex(":memory:")
    const firstTrashTime = DateTime.fromISO("2026-01-01T00:00:00Z")
    const secondTrashTime = DateTime.fromISO("2026-03-01T00:00:00Z")

    vi.setSystemTime(firstTrashTime.toMillis())
    trashIndex.recordTrashEntry({ trashPath: ".trash/reused.md", fileIdentity: "100:5:1" })
    const firstEntry = trashIndex.getTrashEntry(".trash/reused.md")

    vi.setSystemTime(secondTrashTime.toMillis())
    trashIndex.recordTrashEntry({ trashPath: ".trash/reused.md", fileIdentity: "200:7:2" })
    const refreshedEntry = trashIndex.getTrashEntry(".trash/reused.md")

    expect(firstEntry).toEqual({
      trashPath: ".trash/reused.md",
      trashedAt: firstTrashTime.toUnixInteger(),
      fileIdentity: "100:5:1",
    })
    expect(refreshedEntry).toEqual({
      trashPath: ".trash/reused.md",
      trashedAt: secondTrashTime.toUnixInteger(),
      fileIdentity: "200:7:2",
    })
  })

  it("a case-alias record replaces the stale row instead of adding a second one", () => {
    // On a case-insensitive bind mount ".trash/Note.md" and ".trash/note.md"
    // are one file — two live rows for it would let a stale expired alias
    // purge the fresh copy. The folded primary key collapses them to one.
    const trashIndex = createSearchIndex(":memory:")
    trashIndex.recordTrashEntry({ trashPath: ".trash/Note.md", fileIdentity: SAMPLE_FILE_IDENTITY })
    trashIndex.recordTrashEntry({ trashPath: ".trash/note.md", fileIdentity: SAMPLE_FILE_IDENTITY })

    const farFutureCutoff = DateTime.now().plus({ days: 1 }).toUnixInteger()
    const listed = trashIndex.listExpiredTrashEntries(farFutureCutoff)
    expect(listed.map((listedEntry) => listedEntry.trashPath)).toEqual([".trash/note.md"])
    // Both spellings resolve to the surviving row.
    expect(trashIndex.getTrashEntry(".trash/Note.md")?.trashPath).toBe(".trash/note.md")
  })

  it("deleteTrashEntry removes the row under any case alias", () => {
    const trashIndex = createSearchIndex(":memory:")
    trashIndex.recordTrashEntry({
      trashPath: ".trash/ToDelete.md",
      fileIdentity: SAMPLE_FILE_IDENTITY,
    })

    trashIndex.deleteTrashEntry(".trash/todelete.md")

    expect(trashIndex.getTrashEntry(".trash/ToDelete.md")).toBeNull()
    const farFutureCutoff = DateTime.now().plus({ days: 1 }).toUnixInteger()
    expect(trashIndex.listExpiredTrashEntries(farFutureCutoff)).toEqual([])
  })

  it("trash entries survive a start with their timestamp and identity", async () => {
    // Only Date is faked, so the start's own timers and file reads run as usual.
    vi.useFakeTimers({ toFake: ["Date"] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const trashTime = DateTime.fromISO("2026-01-01T00:00:00Z")
    vi.setSystemTime(trashTime.toMillis())
    const trashIndex = createSearchIndex(":memory:")
    trashIndex.recordTrashEntry({
      trashPath: ".trash/survivor.md",
      fileIdentity: SAMPLE_FILE_IDENTITY,
    })
    const emptyVault = await mkdtemp(join(tmpdir(), "trash-update-"))
    onTestFinished(() => rm(emptyVault, { recursive: true, force: true }))
    // A day later, so a start that re-stamped the row from the clock would
    // change trashedAt.
    vi.setSystemTime(trashTime.plus({ days: 1 }).toMillis())

    await trashIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: emptyVault,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(emptyVault),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    expect(trashIndex.getTrashEntry(".trash/survivor.md")).toEqual({
      trashPath: ".trash/survivor.md",
      trashedAt: trashTime.toUnixInteger(),
      fileIdentity: SAMPLE_FILE_IDENTITY,
    })
  })
})

describe("note aliases in stored chunk text", () => {
  const uniformEmbedder = () => ({
    ...DEFAULT_MODEL_STUB,
    embedPassage: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.1)),
    embedPassages: vi.fn().mockImplementation((texts: string[]) => {
      return Promise.resolve(texts.map(() => new Float32Array(384).fill(0.1)))
    }),
  })

  /** Embeds one note into a file-backed index and returns its stored chunks. */
  const embedAndReadChunks = async (params: {
    notePath: string
    rawContent: string
  }): Promise<Array<{ chunk_text: string; content_hash: string }>> => {
    const dir = await mkdtemp(join(tmpdir(), "alias-chunks-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const dbPath = join(dir, "index.db")
    const chunkIndex = createSearchIndex(dbPath, uniformEmbedder())

    const sourceVersion = seedEmbeddingSource(chunkIndex, params)
    await chunkIndex.embedNote({ sourceVersion, ...params }, logger)

    const inspect = new Database(dbPath, { readonly: true })
    onTestFinished(() => {
      inspect.close()
    })
    return inspect
      .prepare<[string], { chunk_text: string; content_hash: string }>(
        "SELECT chunk_text, content_hash FROM note_chunks WHERE note_path = ? ORDER BY chunk_index",
      )
      .all(params.notePath)
  }

  it("opens every chunk of a split note, its table of contents included, with the aliases", async () => {
    const activeContent = Array.from({ length: 300 }, (_, wordIndex) => `active${wordIndex}`).join(
      " ",
    )
    const doneContent = Array.from({ length: 300 }, (_, wordIndex) => `done${wordIndex}`).join(" ")

    const chunks = await embedAndReadChunks({
      notePath: "People/Biscuit.md",
      rawContent: `---\naliases: [Pup]\n---\n\n## Active\n${activeContent}\n\n## Done\n${doneContent}`,
    })

    expect(chunks.map((chunk) => chunk.chunk_text)).toEqual([
      `Biscuit (also known as Pup)\nSection: Active\n\n${activeContent}`,
      `Biscuit (also known as Pup)\nSection: Done\n\n${doneContent}`,
      "People > Biscuit (also known as Pup)\n\nActive\nDone",
    ])
  })

  it("keeps the chunk text, and so the stored hash, of a note without aliases", async () => {
    const expectedChunkText = "Bare Note\n\n\nBody without aliases."

    const chunks = await embedAndReadChunks({
      notePath: "bare.md",
      rawContent: "---\ntitle: Bare Note\n---\n\nBody without aliases.\n",
    })

    expect(chunks).toEqual([
      {
        chunk_text: expectedChunkText,
        content_hash: createHash("sha256").update(expectedChunkText).digest("hex"),
      },
    ])
  })
})

describe("TOC source-path forwarding at the embed call sites", () => {
  /** The chunker unit tests pass sourcePath by hand, so they cannot see this
   *  wiring — deleting the sourcePath argument at either embed call site must
   *  fail here, or every split TOC chunk silently loses its folder line. */
  it("gives note and file TOC chunks their folder segments end-to-end", async () => {
    const dir = await mkdtemp(join(tmpdir(), "toc-forwarding-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const dbPath = join(dir, "index.db")

    const uniformEmbedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.1)),
      embedPassages: vi.fn().mockImplementation((texts: string[]) => {
        return Promise.resolve(texts.map(() => new Float32Array(384).fill(0.1)))
      }),
    }
    const forwardingIndex = createSearchIndex(dbPath, uniformEmbedder, undefined, {
      fileToolsEnabled: true,
    })

    const activeContent = Array.from({ length: 300 }, (_, wordIndex) => `active${wordIndex}`).join(
      " ",
    )
    const doneContent = Array.from({ length: 300 }, (_, wordIndex) => `done${wordIndex}`).join(" ")
    const noteContent = `## Active\n${activeContent}\n\n## Done\n${doneContent}`
    const originalSourceVersion = forwardingIndex.upsertNote(
      withBodyTags({
        filePath: "Folder Alpha/Sub/TASKS.md",
        rawContent: noteContent,
        fileStat: { mtimeMs: 1000, size: 100 },
      }),
      logger,
    )
    await forwardingIndex.embedNote(
      {
        sourceVersion: originalSourceVersion,
        notePath: "Folder Alpha/Sub/TASKS.md",
      },
      logger,
    )

    const metricsContent = Array.from(
      { length: 300 },
      (_, wordIndex) => `metrics${wordIndex}`,
    ).join(" ")
    const notesContent = Array.from({ length: 300 }, (_, wordIndex) => `notes${wordIndex}`).join(
      " ",
    )
    forwardingIndex.upsertNonMdFile("Folder Alpha/data.csv", 100)
    const updatedSourceVersion = forwardingIndex.upsertFileContent(
      {
        filePath: "Folder Alpha/data.csv",
        rawContent: `## Metrics\n${metricsContent}\n\n## Notes\n${notesContent}`,
        fileStat: { mtimeMs: 1000, size: 100 },
      },
      logger,
    )
    await forwardingIndex.embedFileContent(
      { sourceVersion: updatedSourceVersion, filePath: "Folder Alpha/data.csv" },
      logger,
    )

    const inspect = new Database(dbPath, { readonly: true })
    onTestFinished(() => {
      inspect.close()
    })
    const noteChunkTexts = inspect
      .prepare<[string], { chunk_text: string }>(
        `SELECT chunk_text FROM note_chunks WHERE note_path = ? ORDER BY chunk_index`,
      )
      .all("Folder Alpha/Sub/TASKS.md")
      .map((chunkRow) => chunkRow.chunk_text)
    const fileChunkTexts = inspect
      .prepare<[string], { chunk_text: string }>(
        `SELECT chunk_text FROM file_content_chunks WHERE file_path = ? ORDER BY chunk_index`,
      )
      .all("Folder Alpha/data.csv")
      .map((chunkRow) => chunkRow.chunk_text)

    expect(noteChunkTexts).toEqual([
      `TASKS\nSection: Active\n\n${activeContent}`,
      `TASKS\nSection: Done\n\n${doneContent}`,
      "Folder Alpha > Sub > TASKS\n\nActive\nDone",
    ])
    expect(fileChunkTexts).toEqual([
      `data\nSection: Metrics\n\n${metricsContent}`,
      `data\nSection: Notes\n\n${notesContent}`,
      "Folder Alpha > data.csv\n\nMetrics\nNotes",
    ])
  })
})

describe("body tags", () => {
  /** Indexes notes into a fresh in-memory index, with the body tags indexing
   *  would pass, and returns it. */
  const createIndexWithNotes = (notes: ReadonlyArray<{ path: string; content: string }>) => {
    const bodyTagIndex = createSearchIndex(":memory:")
    for (const [position, note] of notes.entries()) {
      bodyTagIndex.upsertNote(
        withBodyTags({
          filePath: note.path,
          rawContent: note.content,
          fileStat: testStat(1000 * (position + 1)),
        }),
        logger,
      )
    }
    return bodyTagIndex
  }

  it("finds a note whose tag is only in its body, for the name, any letter case, a leading # and its parent", () => {
    const bodyTagIndex = createIndexWithNotes([
      { path: "body-only.md", content: "Planning #area/x today\n" },
      { path: "decoy-longer.md", content: "Planning #area/xy today\n" },
    ])
    const pathsFor = (tag: string, exact?: boolean): string[] => {
      return bodyTagIndex.searchByTag({ tag, exact }, logger).map((note) => note.path)
    }

    expect(pathsFor("area/x")).toEqual(["body-only.md"])
    expect(pathsFor("AREA/X")).toEqual(["body-only.md"])
    expect(pathsFor("#area/x")).toEqual(["body-only.md"])
    expect(pathsFor("area")).toEqual(["decoy-longer.md", "body-only.md"])
    expect(pathsFor("area", true)).toEqual([])
  })

  it("does not find a tag written only inside code, a wikilink or a URL", () => {
    const bodyTagIndex = createIndexWithNotes([
      { path: "hidden.md", content: "Code ` #x` and [[note#x]] and https://site.test/#x\n" },
      { path: "visible.md", content: "A real #x\n" },
    ])

    const results = bodyTagIndex.searchByTag({ tag: "x" }, logger)

    expect(results.map((note) => note.path)).toEqual(["visible.md"])
  })

  it("filters full-text search by a body tag, and by one property tag and one body tag together", () => {
    const bodyTagIndex = createIndexWithNotes([
      { path: "both.md", content: "---\ntags: [prop]\n---\nstandup notes #body\n" },
      { path: "property-only.md", content: "---\ntags: [prop]\n---\nstandup notes\n" },
      { path: "body-only.md", content: "standup notes #body\n" },
      { path: "decoy.md", content: "standup notes #bodys\n" },
    ])
    const pathsFor = (tags: string[]): string[] => {
      const results = bodyTagIndex.fullTextSearch({ query: "standup", filters: { tags } }, logger)
      return results.map((result) => result.path).toSorted()
    }

    expect(pathsFor(["body"])).toEqual(["body-only.md", "both.md"])
    expect(pathsFor(["prop", "body"])).toEqual(["both.md"])
  })

  it("counts a note with a tag in both places once, and shows the spelling used most across both", () => {
    const bodyTagIndex = createIndexWithNotes([
      { path: "both.md", content: "---\ntags: [Topic]\n---\n#topic, #topic and #topic again\n" },
      { path: "property.md", content: "---\ntags: [Topic]\n---\nbody\n" },
    ])

    const tagCounts = bodyTagIndex.listAllTags({}, logger)

    expect(tagCounts).toEqual([{ tag: "topic", count: 2 }])
  })

  it("keeps the tags stored for a note's path when given keep-stored", () => {
    const bodyTagIndex = createIndexWithNotes([
      { path: "kept.md", content: "firstversion #kept\n" },
    ])

    bodyTagIndex.upsertNote(
      {
        filePath: "kept.md",
        rawContent: "secondversion\n",
        fileStat: testStat(2000),
        bodyTags: "keep-stored",
      },
      logger,
    )

    const editedNotes = bodyTagIndex.fullTextSearch({ query: "secondversion" }, logger)

    expect(editedNotes.map(({ path, body_tags }) => ({ path, body_tags }))).toEqual([
      { path: "kept.md", body_tags: ["kept"] },
    ])
  })

  it("stores no body tags for a new path given keep-stored, even when its text has one", () => {
    // Another path's stored tags, which the new path must not take
    const bodyTagIndex = createIndexWithNotes([
      { path: "other.md", content: "firstversion #other\n" },
    ])

    bodyTagIndex.upsertNote(
      {
        filePath: "new.md",
        rawContent: "secondversion #new\n",
        fileStat: testStat(2000),
        bodyTags: "keep-stored",
      },
      logger,
    )

    const newNotes = bodyTagIndex.fullTextSearch({ query: "secondversion" }, logger)

    expect(newNotes.map(({ path, body_tags }) => ({ path, body_tags }))).toEqual([
      { path: "new.md", body_tags: undefined },
    ])
  })

  it("stores no body tags given keep-stored when the stored value is damaged, with a warning", async () => {
    const databaseDir = await mkdtemp(join(tmpdir(), "body-tags-keep-stored-"))
    onTestFinished(() => rm(databaseDir, { recursive: true }))
    const databasePath = join(databaseDir, "index.db")
    const bodyTagIndex = createSearchIndex(databasePath)
    bodyTagIndex.upsertNote(
      withBodyTags({
        filePath: "kept.md",
        rawContent: "firstversion #kept\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    const damagingConnection = new Database(databasePath)
    onTestFinished(() => {
      damagingConnection.close()
    })
    const damageStatement = damagingConnection.prepare(
      "UPDATE notes SET body_tags = ? WHERE path = ?",
    )
    expect(damageStatement.run("[oops", "kept.md").changes).toBe(1)
    const upsertLogger = { ...logger, warn: vi.fn() }

    bodyTagIndex.upsertNote(
      {
        filePath: "kept.md",
        rawContent: "secondversion\n",
        fileStat: testStat(2000),
        bodyTags: "keep-stored",
      },
      upsertLogger,
    )

    expect(upsertLogger.warn).toHaveBeenCalledExactlyOnceWith("ignored damaged stored body tags", {
      path: "kept.md",
      error: "[IndexIntegrityError]: JSON column is not JSON: [oops",
    })
    expect(
      damagingConnection.prepare("SELECT body_tags FROM notes WHERE path = ?").get("kept.md"),
    ).toEqual({ body_tags: "[]" })
    expect(
      bodyTagIndex
        .fullTextSearch({ query: "secondversion" }, logger)
        .map(({ path, body_tags }) => ({ path, body_tags })),
    ).toEqual([{ path: "kept.md", body_tags: undefined }])
  })

  it("counts a note whose only tag is in its body as tagged", () => {
    const bodyTagIndex = createIndexWithNotes([
      { path: "body-only.md", content: "Note #tagged\n" },
      { path: "untagged.md", content: "Nothing here\n" },
    ])

    expect(bodyTagIndex.vaultStats({}, logger)).toEqual({
      totalNotes: 2,
      untaggedNotes: 1,
      noPropertiesNotes: 2,
    })
  })

  it("returns body_tags with each spelling once, keeps tags as the property, and leaves body_tags out when there are none", () => {
    const bodyTagIndex = createIndexWithNotes([
      { path: "both.md", content: "---\ntags: [prop]\n---\n#b #a #b #B\n" },
      { path: "property-only.md", content: "---\ntags: [prop]\n---\nbody\n" },
    ])

    const results = bodyTagIndex.searchByTag({ tag: "prop" }, logger)

    expect(results.map(({ path, tags, body_tags }) => ({ path, tags, body_tags }))).toEqual([
      { path: "property-only.md", tags: ["prop"], body_tags: undefined },
      { path: "both.md", tags: ["prop"], body_tags: ["b", "a", "B"] },
    ])
    expect(
      results.map((result) => ({
        path: result.path,
        hasBodyTags: Object.hasOwn(result, "body_tags"),
      })),
    ).toEqual([
      { path: "property-only.md", hasBodyTags: false },
      { path: "both.md", hasBodyTags: true },
    ])
  })

  /** A vault folder holding the given notes, removed when the test finishes. */
  const createVaultWithNotes = async (notes: Readonly<Record<string, string>>) => {
    const vaultDir = await mkdtemp(join(tmpdir(), "body-tags-update-"))
    onTestFinished(() => rm(vaultDir, { recursive: true }))
    for (const [fileName, content] of Object.entries(notes)) {
      await writeFile(join(vaultDir, fileName), content, "utf8")
    }
    return vaultDir
  }

  /** A body-tag parser whose answer for each note waits until the test calls
   *  `answer(path, result)`, so a test can act while a parse is pending.
   *  `requestedPaths` lists each note the pass asked for, in order. */
  const createHeldParser = () => {
    const pendingAnswers = new Map<string, (result: BodyTagParseResult) => void>()
    const requestedPaths: string[] = []
    const bodyTagParser: BodyTagParser = {
      parse: ({ notePath }) => {
        requestedPaths.push(notePath)
        const { promise, resolve } = Promise.withResolvers<BodyTagParseResult>()
        pendingAnswers.set(notePath, resolve)
        return promise
      },
      close: async () => undefined,
    }
    const answer = (notePath: string, result: BodyTagParseResult): void => {
      const resolveParse = pendingAnswers.get(notePath)

      if (!resolveParse) throw new Error(`no parse is pending for ${notePath}`)
      resolveParse(result)
    }
    return { bodyTagParser, requestedPaths, answer }
  }

  const pathsTaggedIn = (index: SearchIndex, tag: string): string[] => {
    return index.searchByTag({ tag }, logger).map((note) => note.path)
  }

  it("fills body tags in the background pass, writes only changed ones, and logs the counts per outcome", async () => {
    const vaultDir = await createVaultWithNotes({
      "parsed.md": "Kept #kept\n",
      "slow.md": "Slow #lost\n",
      "plain.md": "No candidate\n",
    })
    const stubParser: BodyTagParser = {
      parse: async ({ notePath }) => {
        if (notePath === "slow.md") return { outcome: "over-limit" }
        if (notePath === "plain.md") return { outcome: "no-candidate" }
        return { outcome: "parsed", tags: [{ name: "kept", nameStart: 6 }] }
      },
      close: async () => undefined,
    }
    const updateLogger = { ...logger, info: vi.fn() }
    const updatedIndex = createSearchIndex(":memory:")

    const { bodyTags } = await updatedIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: stubParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      updateLogger,
    )
    await bodyTags

    expect(pathsTaggedIn(updatedIndex, "kept")).toEqual(["parsed.md"])
    expect(pathsTaggedIn(updatedIndex, "lost")).toEqual([])
    expect(
      updatedIndex.fullTextSearch({ query: "slow" }, logger).map((result) => result.path),
    ).toEqual(["slow.md"])
    expect(updateLogger.info).toHaveBeenCalledWith("updated index", {
      notesRead: 3,
      filesRead: 3,
      filesKept: 0,
      pathsRemoved: 0,
      orphanNoteVectorsRemoved: 0,
      orphanFileVectorsRemoved: 0,
      orphanMemoryVectorsRemoved: 0,
    })
    // Only parsed.md's tags differ from the empty ones a first index starts with
    expect(updateLogger.info).toHaveBeenCalledWith("body-tag pass complete", {
      notes: 3,
      parsed: 1,
      withoutCandidate: 1,
      overLimit: 1,
      failed: 0,
      superseded: 0,
      updated: 1,
      // Elapsed time varies per run
      durationMs: expect.any(Number),
    })
  })

  it("returns before any note's body tags are parsed", async () => {
    const vaultDir = await createVaultWithNotes({ "waiting.md": "Waiting #held\n" })
    const { bodyTagParser, requestedPaths, answer } = createHeldParser()
    const updatedIndex = createSearchIndex(":memory:")

    const { count, bodyTags } = await updatedIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    expect(count).toBe(1)
    expect(requestedPaths).toEqual(["waiting.md"])
    expect(pathsTaggedIn(updatedIndex, "held")).toEqual([])
    answer("waiting.md", { outcome: "parsed", tags: [{ name: "held", nameStart: 9 }] })
    await bodyTags
    expect(pathsTaggedIn(updatedIndex, "held")).toEqual(["waiting.md"])
  })

  it("keeps each note's stored body tags through a later start until the note is parsed again", async () => {
    const vaultDir = await createVaultWithNotes({ "kept.md": "Old #stored\n" })
    const updatedIndex = createSearchIndex(":memory:")
    const firstUpdate = await updatedIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await firstUpdate.bodyTags
    await writeFile(join(vaultDir, "kept.md"), "New #fresh\n", "utf8")
    const { bodyTagParser, answer } = createHeldParser()

    const secondUpdate = await updatedIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )

    expect(pathsTaggedIn(updatedIndex, "stored")).toEqual(["kept.md"])
    answer("kept.md", { outcome: "parsed", tags: [{ name: "fresh", nameStart: 5 }] })
    await secondUpdate.bodyTags
    expect(pathsTaggedIn(updatedIndex, "stored")).toEqual([])
    expect(pathsTaggedIn(updatedIndex, "fresh")).toEqual(["kept.md"])
  })

  it("leaves a note alone when a later write replaced it while its body tags were parsing", async () => {
    const vaultDir = await createVaultWithNotes({ "edited.md": "Before #stale\n" })
    const { bodyTagParser, answer } = createHeldParser()
    const updateLogger = { ...logger, info: vi.fn() }
    const updatedIndex = createSearchIndex(":memory:")
    const { bodyTags } = await updatedIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      updateLogger,
    )

    updatedIndex.upsertNote(
      withBodyTags({
        filePath: "edited.md",
        rawContent: "After #fresh\n",
        fileStat: testStat(5000),
      }),
      logger,
    )
    answer("edited.md", { outcome: "parsed", tags: [{ name: "stale", nameStart: 8 }] })
    await bodyTags

    expect(pathsTaggedIn(updatedIndex, "fresh")).toEqual(["edited.md"])
    expect(pathsTaggedIn(updatedIndex, "stale")).toEqual([])
    expect(updateLogger.info).toHaveBeenCalledWith("body-tag pass complete", {
      notes: 1,
      parsed: 0,
      withoutCandidate: 0,
      overLimit: 0,
      failed: 0,
      superseded: 1,
      updated: 0,
      durationMs: expect.any(Number),
    })
  })

  it("stops the pass and keeps every note's stored tags when the worker cannot start", async () => {
    const vaultDir = await createVaultWithNotes({
      "first.md": "One #a\n",
      "second.md": "Two #b\n",
    })
    const updatedIndex = createSearchIndex(":memory:")
    const firstUpdate = await updatedIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await firstUpdate.bodyTags
    const unavailableParser: BodyTagParser = {
      parse: vi.fn(async () => ({ outcome: "unavailable" as const })),
      close: async () => undefined,
    }
    const updateLogger = { ...logger, warn: vi.fn() }

    const secondUpdate = await updatedIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: unavailableParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      updateLogger,
    )
    await secondUpdate.rereadStoredFiles()

    expect(unavailableParser.parse).toHaveBeenCalledTimes(1)
    expect(pathsTaggedIn(updatedIndex, "a")).toEqual(["first.md"])
    expect(pathsTaggedIn(updatedIndex, "b")).toEqual(["second.md"])
    expect(updateLogger.warn).toHaveBeenCalledTimes(1)
    expect(updateLogger.warn).toHaveBeenCalledWith(
      "body-tag pass stopped because the body-tag worker could not start",
      { notes: 2, notesReached: 0 },
    )
  })

  it("stops the pass when the parser closes", async () => {
    const vaultDir = await createVaultWithNotes({
      "first.md": "One #a\n",
      "second.md": "Two #b\n",
    })
    const closedParser: BodyTagParser = {
      parse: vi.fn(async () => ({ outcome: "closed" as const })),
      close: async () => undefined,
    }
    const updateLogger = { ...logger, info: vi.fn() }
    const updatedIndex = createSearchIndex(":memory:")

    const { bodyTags } = await updatedIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: closedParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      updateLogger,
    )
    await bodyTags

    expect(closedParser.parse).toHaveBeenCalledTimes(1)
    expect(pathsTaggedIn(updatedIndex, "a")).toEqual([])
    // The start's own line, the stop line and the PDF pass's summary, so no body-tag "complete"
    // line.
    expect(updateLogger.info).toHaveBeenCalledTimes(3)
    expect(updateLogger.info).toHaveBeenCalledWith("updated index", {
      notesRead: 2,
      filesRead: 2,
      filesKept: 0,
      pathsRemoved: 0,
      orphanNoteVectorsRemoved: 0,
      orphanFileVectorsRemoved: 0,
      orphanMemoryVectorsRemoved: 0,
    })
    expect(updateLogger.info).toHaveBeenCalledWith(
      "body-tag pass stopped because the parser closed",
      { notes: 2, notesReached: 0 },
    )
  })

  it("does not parse a note removed before the pass reached it", async () => {
    const vaultDir = await createVaultWithNotes({
      "first.md": "One #a\n",
      "second.md": "Two #b\n",
    })
    const firstParseGate = Promise.withResolvers<undefined>()
    const requestedPaths: string[] = []
    const gatedParser: BodyTagParser = {
      parse: async ({ notePath }) => {
        requestedPaths.push(notePath)
        if (notePath === "first.md") await firstParseGate.promise
        return {
          outcome: "parsed",
          tags: [{ name: notePath === "first.md" ? "a" : "b", nameStart: 5 }],
        }
      },
      close: async () => undefined,
    }
    const updateLogger = { ...logger, info: vi.fn() }
    const updatedIndex = createSearchIndex(":memory:")
    const { bodyTags } = await updatedIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: gatedParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      updateLogger,
    )

    updatedIndex.removeNote("second.md")
    firstParseGate.resolve(undefined)
    await bodyTags

    expect(requestedPaths).toEqual(["first.md"])
    expect(pathsTaggedIn(updatedIndex, "a")).toEqual(["first.md"])
    expect(updateLogger.info).toHaveBeenCalledWith("body-tag pass complete", {
      notes: 2,
      parsed: 1,
      withoutCandidate: 0,
      overLimit: 0,
      failed: 0,
      superseded: 1,
      updated: 1,
      durationMs: expect.any(Number),
    })
  })

  it("logs the pass's failure and rejects its promise when a parse throws", async () => {
    const vaultDir = await createVaultWithNotes({ "note.md": "Note #a\n" })
    const throwingParser: BodyTagParser = {
      parse: async () => {
        throw new Error("parser defect")
      },
      close: async () => undefined,
    }
    const updateLogger = { ...logger, error: vi.fn() }
    const updatedIndex = createSearchIndex(":memory:")

    const { count, bodyTags } = await updatedIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: vaultDir,
        bodyTagParser: throwingParser,
        pdfExtractor: createInProcessPdfExtractor(vaultDir),
        maxFileBytes: 10_000_000,
      },
      updateLogger,
    )

    expect(count).toBe(1)
    await expect(bodyTags).rejects.toThrow(new Error("parser defect"))
    expect(updateLogger.error).toHaveBeenCalledExactlyOnceWith("body-tag pass failed", {
      error: "[Error]: parser defect",
    })
  })

  it.each([
    {
      label: "not JSON",
      storedValue: "[oops",
      expectedWarning: [
        "ignored damaged stored body tags",
        { path: "kept.md", error: "[IndexIntegrityError]: JSON column is not JSON: [oops" },
      ],
    },
    {
      label: "JSON but not a list of names",
      storedValue: '{"tag":"stored"}',
      expectedWarning: [
        "ignored damaged stored body tags",
        {
          path: "kept.md",
          error: '[IndexIntegrityError]: expected string[] from JSON column, got: {"tag":"stored"}',
        },
      ],
    },
    {
      label: "a list holding a value that is not a name",
      storedValue: '["stored",1]',
      expectedWarning: [
        "ignored damaged stored body tags",
        {
          path: "kept.md",
          error: '[IndexIntegrityError]: expected string[] from JSON column, got: ["stored",1]',
        },
      ],
    },
  ])(
    "reads stored body tags that are $label as none, with a warning, and keeps the note readable",
    async ({ storedValue, expectedWarning }) => {
      const vaultDir = await createVaultWithNotes({ "kept.md": "Kept #stored\n" })
      const databaseDir = await mkdtemp(join(tmpdir(), "body-tags-stored-"))
      onTestFinished(() => rm(databaseDir, { recursive: true }))
      const databasePath = join(databaseDir, "index.db")
      const updatedIndex = createSearchIndex(databasePath)
      const firstUpdate = await updatedIndex.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath: vaultDir,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor: createInProcessPdfExtractor(vaultDir),
          maxFileBytes: 10_000_000,
        },
        logger,
      )
      await firstUpdate.bodyTags
      const damagingConnection = new Database(databasePath)
      damagingConnection
        .prepare("UPDATE notes SET body_tags = ? WHERE path = ?")
        .run(storedValue, "kept.md")
      damagingConnection.close()
      const updateLogger = { ...logger, warn: vi.fn() }
      // Held, so the reads below see the row the start wrote before the pass
      const { bodyTagParser, requestedPaths } = createHeldParser()

      const { rereadStoredFiles } = await updatedIndex.updateFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath: vaultDir,
          bodyTagParser,
          pdfExtractor: createInProcessPdfExtractor(vaultDir),
          maxFileBytes: 10_000_000,
        },
        updateLogger,
      )
      void rereadStoredFiles()

      await vi.waitFor(() => {
        expect(requestedPaths).toEqual(["kept.md"])
      })
      expect(updateLogger.warn).toHaveBeenCalledExactlyOnceWith(...expectedWarning)
      expect(
        updatedIndex
          .fullTextSearch({ query: "kept" }, logger)
          .map(({ path, body_tags }) => ({ path, body_tags })),
      ).toEqual([{ path: "kept.md", body_tags: undefined }])
    },
  )

  it("adds the body_tags column to an older database, reading its existing notes as having none", async () => {
    const databaseDir = await mkdtemp(join(tmpdir(), "body-tags-migration-"))
    onTestFinished(() => rm(databaseDir, { recursive: true }))
    const databasePath = join(databaseDir, "index.db")
    // A notes table from before body tags, holding one note
    const legacyDatabase = new Database(databasePath)
    legacyDatabase.exec(`
      CREATE TABLE notes (
        path TEXT PRIMARY KEY, title TEXT, content TEXT, tags TEXT, related TEXT,
        folder TEXT, type TEXT, created TEXT, mtime INTEGER, properties TEXT
      );
      INSERT INTO notes VALUES ('old.md', 'Old', 'old body', '[]', '[]', '', NULL, NULL, 1000, '{}');
    `)
    legacyDatabase.close()

    const migratedIndex = createSearchIndex(databasePath)

    expect(migratedIndex.vaultStats({}, logger)).toEqual({
      totalNotes: 1,
      untaggedNotes: 1,
      noPropertiesNotes: 1,
    })
    expect(
      migratedIndex
        .recentNotes({}, logger)
        .map(({ path, tags, body_tags }) => ({ path, tags, body_tags })),
    ).toEqual([{ path: "old.md", tags: [], body_tags: undefined }])
  })
})

describe("stored vectors when the embedding settings change", () => {
  const DEFAULT_VECTOR_SETTINGS = {
    model: "Xenova/bge-small-en-v1.5",
    dimensions: 384,
    passagePrefix: "",
  }
  const ALL_FEATURES = { memoryDir: "About Me", fileToolsEnabled: true }

  /** What the vault below embeds: a chunk per note and file, and the memory entry. */
  const ALL_PASSAGES = [
    "Me\n\nPreferences\n\n- 2026-01-05: Prefers early mornings.",
    "Me > Preferences\n- **2026-01-05**: Prefers early mornings.",
    "garden\n\nWater the tomatoes.",
    "shopping\n\nBuy a new lamp.",
  ]

  /** An embedder with the given settings that records the passages it embeds. Texts about the
   *  tomatoes share the query's vector and every other text is orthogonal to it. */
  const createSettingsEmbedder = (vectorSettings: VectorSettings) => {
    const embeddedPassages: string[] = []
    const unitVector = (axis: number): Float32Array => {
      const vector = new Float32Array(vectorSettings.dimensions).fill(0)
      vector[axis] = 1
      return vector
    }
    const embedPassage = vi.fn(async (passage: string): Promise<Float32Array> => {
      embeddedPassages.push(passage)
      return unitVector(passage.includes("tomatoes") ? 0 : 1)
    })
    return {
      embeddedPassages,
      embedder: {
        vectorSettings,
        embedQuery: async (): Promise<Float32Array> => unitVector(0),
        embedPassage,
        embedPassages: (passages: readonly string[]) => Promise.all(passages.map(embedPassage)),
      },
    }
  }

  const createVaultAndDatabase = async () => {
    const directory = await mkdtemp(join(tmpdir(), "embedding-settings-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const vaultPath = join(directory, "vault")
    await mkdir(join(vaultPath, "About Me"), { recursive: true })
    await writeFile(join(vaultPath, "garden.md"), "Water the tomatoes.\n")
    await writeFile(join(vaultPath, "shopping.txt"), "Buy a new lamp.\n")
    await writeFile(
      join(vaultPath, "About Me", "Me.md"),
      "## Preferences\n\n- **2026-01-05**: Prefers early mornings.\n",
    )
    return { vaultPath, dbPath: join(directory, "index.db") }
  }

  /** Opens the index and runs a whole start with its background passes, as the server does. */
  const startIndex = async (
    paths: { vaultPath: string; dbPath: string },
    vectorSettings: VectorSettings,
    features: { memoryDir?: string; fileToolsEnabled: boolean } = ALL_FEATURES,
  ) => {
    const { embedder, embeddedPassages } = createSettingsEmbedder(vectorSettings)
    const searchIndex = createSearchIndex(paths.dbPath, embedder, undefined, features)
    const update = await searchIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: paths.vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(paths.vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await update.embedding
    await update.rereadStoredFiles()
    return { searchIndex, embeddedPassages: embeddedPassages.toSorted() }
  }

  /** Leaves the database as a release that recorded no settings did. */
  const removeSettingsRecord = (dbPath: string): void => {
    const database = new Database(dbPath)
    database.exec("DROP TABLE search_settings")
    database.close()
  }

  it("embeds every note, file and memory entry once and nothing on a restart", async () => {
    const paths = await createVaultAndDatabase()

    const firstStart = await startIndex(paths, DEFAULT_VECTOR_SETTINGS)
    const restart = await startIndex(paths, DEFAULT_VECTOR_SETTINGS)

    expect(firstStart.embeddedPassages).toEqual(ALL_PASSAGES)
    expect(restart.embeddedPassages).toEqual([])
  })

  it("embeds nothing when an earlier release's database opens with the default model", async () => {
    const paths = await createVaultAndDatabase()
    await startIndex(paths, DEFAULT_VECTOR_SETTINGS)
    removeSettingsRecord(paths.dbPath)

    const upgraded = await startIndex(paths, DEFAULT_VECTOR_SETTINGS)

    expect(upgraded.embeddedPassages).toEqual([])
    expect(await hybridSearchPaths(upgraded.searchIndex, "zzqq")).toEqual([
      "garden.md",
      "About Me/Me.md",
      "shopping.txt",
    ])
  })

  it("embeds everything again when an earlier release's database opens with another model", async () => {
    const paths = await createVaultAndDatabase()
    await startIndex(paths, DEFAULT_VECTOR_SETTINGS)
    removeSettingsRecord(paths.dbPath)

    const upgraded = await startIndex(paths, {
      ...DEFAULT_VECTOR_SETTINGS,
      model: "example/other-model",
    })

    expect(upgraded.embeddedPassages).toEqual(ALL_PASSAGES)
  })

  it.each([
    { label: "model", change: { model: "example/other-model" } },
    { label: "width", change: { dimensions: 256 } },
    { label: "passage prefix", change: { passagePrefix: "passage:" } },
  ])(
    "embeds everything again after a changed $label, then nothing on the next start",
    async ({ change }) => {
      const paths = await createVaultAndDatabase()
      const changedSettings = { ...DEFAULT_VECTOR_SETTINGS, ...change }
      await startIndex(paths, DEFAULT_VECTOR_SETTINGS)

      const changed = await startIndex(paths, changedSettings)
      const restart = await startIndex(paths, changedSettings)

      expect(changed.embeddedPassages).toEqual(ALL_PASSAGES)
      expect(restart.embeddedPassages).toEqual([])
      expect(await hybridSearchPaths(restart.searchIndex, "zzqq")).toEqual([
        "garden.md",
        "About Me/Me.md",
        "shopping.txt",
      ])
    },
  )

  it("drops the old model's memory and file vectors even when the change happens with both features off", async () => {
    const paths = await createVaultAndDatabase()
    const changedSettings = { ...DEFAULT_VECTOR_SETTINGS, model: "example/other-model" }
    await startIndex(paths, DEFAULT_VECTOR_SETTINGS)

    const changedWithFeaturesOff = await startIndex(paths, changedSettings, {
      fileToolsEnabled: false,
    })
    const featuresBackOn = await startIndex(paths, changedSettings)

    expect(changedWithFeaturesOff.embeddedPassages).toEqual([
      "Me\n\nPreferences\n\n- 2026-01-05: Prefers early mornings.",
      "garden\n\nWater the tomatoes.",
    ])
    expect(featuresBackOn.embeddedPassages).toEqual([
      "Me > Preferences\n- **2026-01-05**: Prefers early mornings.",
      "shopping\n\nBuy a new lamp.",
    ])
  })

  it("keeps the vectors a stopped re-embed already stored", async () => {
    const paths = await createVaultAndDatabase()
    const changedSettings = { ...DEFAULT_VECTOR_SETTINGS, dimensions: 256 }
    await startIndex(paths, DEFAULT_VECTOR_SETTINGS)
    // The model fails on every text but the garden note's, as if the server stopped after it
    const { embedder } = createSettingsEmbedder(changedSettings)
    const interruptedEmbedder = {
      ...embedder,
      embedPassage: async (passage: string): Promise<Float32Array> => {
        if (!passage.includes("tomatoes")) throw new Error("server stopped")
        return embedder.embedPassage(passage)
      },
      embedPassages: async (): Promise<Float32Array[]> => {
        throw new Error("server stopped")
      },
    }
    const interruptedIndex = createSearchIndex(
      paths.dbPath,
      interruptedEmbedder,
      undefined,
      ALL_FEATURES,
    )
    const interrupted = await interruptedIndex.updateFromVault(
      {
        leadsToServerFolder: () => false,
        vaultPath: paths.vaultPath,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: createInProcessPdfExtractor(paths.vaultPath),
        maxFileBytes: 10_000_000,
      },
      logger,
    )
    await interrupted.embedding
    await interrupted.rereadStoredFiles()

    const resumed = await startIndex(paths, changedSettings)

    expect(resumed.embeddedPassages).toEqual(
      ALL_PASSAGES.filter((passage) => !passage.includes("tomatoes")),
    )
  })

  it("leaves the old vectors and their record in place when the new width is refused", async () => {
    const paths = await createVaultAndDatabase()
    await startIndex(paths, DEFAULT_VECTOR_SETTINGS)
    const { embedder } = createSettingsEmbedder({ ...DEFAULT_VECTOR_SETTINGS, dimensions: 8193 })

    expect(() => createSearchIndex(paths.dbPath, embedder, undefined, ALL_FEATURES)).toThrow(
      new Database.SqliteError(
        "vec0 constructor error: Dimension on vector column too large, provided 8193, maximum 8192",
        "SQLITE_ERROR",
      ),
    )

    const restored = await startIndex(paths, DEFAULT_VECTOR_SETTINGS)
    expect(restored.embeddedPassages).toEqual([])
  })

  it("waits for another server's write to finish instead of failing to open", async () => {
    const paths = await createVaultAndDatabase()
    await startIndex(paths, DEFAULT_VECTOR_SETTINGS)
    // Opening the index blocks this thread, so another one holds the write lock. It lets go after
    // 500 ms, well inside the 5 seconds the index waits for a lock.
    const lockHolder = new Worker(
      `
        const { parentPort, workerData } = require("node:worker_threads")
        const Database = require(workerData.databaseModule)
        const database = new Database(workerData.dbPath)
        database.exec("BEGIN IMMEDIATE")
        parentPort.postMessage("locked")
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
        database.exec("COMMIT")
        database.close()
      `,
      {
        eval: true,
        workerData: {
          databaseModule: createRequire(import.meta.url).resolve("better-sqlite3"),
          dbPath: paths.dbPath,
        },
      },
    )
    onTestFinished(async () => {
      await lockHolder.terminate()
    })
    await once(lockHolder, "message")

    const { embedder } = createSettingsEmbedder(DEFAULT_VECTOR_SETTINGS)
    const searchIndex = createSearchIndex(paths.dbPath, embedder, undefined, ALL_FEATURES)

    expect(await hybridSearchPaths(searchIndex, "zzqq")).toEqual([
      "garden.md",
      "About Me/Me.md",
      "shopping.txt",
    ])
  })
})

describe("deep parts: a file's text past its search row", () => {
  /** ASCII filler of exactly the given number of bytes, with no word a test searches for. */
  const filler = (bytes: number): string => "x ".repeat(bytes / 2)

  const createFileIndex = (): SearchIndex => {
    return createSearchIndex(":memory:", undefined, undefined, { fileToolsEnabled: true })
  }

  const upsertTextFile = (fileIndex: SearchIndex, filePath: string, text: string): void => {
    fileIndex.upsertNonMdFile(filePath, text.length)
    fileIndex.upsertFileContent(
      { filePath, rawContent: text, fileStat: testStat(1000, text.length) },
      logger,
    )
  }

  /** Median main-thread CPU milliseconds of five searches after one warm-up. */
  const medianSearchCpuMs = async (fileIndex: SearchIndex, query: string): Promise<number> => {
    const cpuSamples: number[] = []
    await fileIndex.hybridSearch({ query }, logger)
    for (let round = 0; round < 5; round += 1) {
      const start = process.threadCpuUsage()
      await fileIndex.hybridSearch({ query }, logger)
      const { user, system } = process.threadCpuUsage(start)
      cpuSamples.push((user + system) / 1000)
    }
    return cpuSamples.toSorted((first, second) => first - second)[2] ?? Number.NaN
  }

  it("finds a phrase past the search row as well as one inside it", async () => {
    const fileIndex = createFileIndex()
    upsertTextFile(
      fileIndex,
      "data/big.csv",
      `alphanumeric beginning marker\n${filler(110_000)}\nzyxwvut ending marker\n`,
    )

    expect(await hybridSearchPaths(fileIndex, "alphanumeric beginning marker")).toEqual([
      "data/big.csv",
    ])
    expect(await hybridSearchPaths(fileIndex, "zyxwvut ending marker")).toEqual(["data/big.csv"])
  })

  it("finds an HTML page's visible text past its search row", async () => {
    const fileIndex = createFileIndex()
    upsertTextFile(
      fileIndex,
      "page.html",
      `<html><body><p>${filler(150_000)}</p><p>htmldeepword</p></body></html>`,
    )

    expect(await hybridSearchPaths(fileIndex, "htmldeepword")).toEqual(["page.html"])
  })

  it("keeps the search row, the text embeddings come from, to the file's first 100 KiB", async () => {
    const dir = await mkdtemp(join(tmpdir(), "deep-parts-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const dbPath = join(dir, "index.db")
    const fileIndex = createSearchIndex(dbPath, undefined, undefined, { fileToolsEnabled: true })
    const text = `first line\n${filler(300_000)}\n`
    upsertTextFile(fileIndex, "data/big.csv", text)

    const inspect = new Database(dbPath)
    onTestFinished(() => {
      inspect.close()
    })
    const searchRow = inspect
      .prepare<[string], { content: string }>("SELECT content FROM file_content WHERE path = ?")
      .get("data/big.csv")

    expect(searchRow?.content).toBe(text.slice(0, 102_400))
  })

  it("searches deep parts only when no file's search row matches the query", async () => {
    const fileIndex = createFileIndex()
    upsertTextFile(fileIndex, "row.csv", `sharedtoken\n${filler(90_000)}\n`)
    upsertTextFile(fileIndex, "deep.csv", `${filler(110_000)}\nsharedtoken\ndeeponlytoken\n`)
    expect(await hybridSearchPaths(fileIndex, "deeponlytoken")).toEqual(["deep.csv"])

    expect(await hybridSearchPaths(fileIndex, "sharedtoken")).toEqual(["row.csv"])
  })

  it("returns a file once, with its search row's snippet, when its search row and a deep part both match", async () => {
    const fileIndex = createFileIndex()
    upsertTextFile(
      fileIndex,
      "dual.csv",
      `dualword opening line\n${filler(150_000)}\ndualword deep line\n`,
    )

    const { results } = await fileIndex.hybridSearch({ query: "dualword" }, logger)

    expect(results.map(({ path, snippet }) => ({ path, snippet }))).toEqual([
      { path: "dual.csv", snippet: `dualword opening line\n${"x ".repeat(26)}x...` },
    ])
  })

  it("counts files, not deep parts, toward the search's candidate window", async () => {
    const fileIndex = createFileIndex()
    // Each of multi.csv's parts holds the word 50 times, so they all outrank single.csv's one
    // part, and there are more of them than the leg keeps candidates
    const densePart = `${"multiword ".repeat(50)}\n${filler(80_000)}\n`
    upsertTextFile(
      fileIndex,
      "multi.csv",
      `${filler(102_400)}\n${densePart.repeat(SMALLEST_LEG_POOL + 1)}`,
    )
    upsertTextFile(fileIndex, "single.csv", `${filler(150_000)}\nmultiword\n${filler(50_000)}`)

    const { results } = await fileIndex.hybridSearch({ query: "multiword", limit: 2 }, logger)

    expect(results.map((result) => result.path)).toEqual(["multi.csv", "single.csv"])
  })

  it("returns the snippet of a file's best-ranked deep part, not its first matching part", async () => {
    const fileIndex = createFileIndex()
    // The first deep part mentions the word once; a later part holds it 50 times
    upsertTextFile(
      fileIndex,
      "best.csv",
      `${filler(102_400)}\nbestword lone mention\n${filler(150_000)}\n${"bestword ".repeat(50)}\n`,
    )

    const { results } = await fileIndex.hybridSearch({ query: "bestword" }, logger)

    expect(results.map(({ path, snippet }) => ({ path, snippet }))).toEqual([
      {
        path: "best.csv",
        snippet: `...${Array.from({ length: 30 }, () => "bestword").join(" ")}...`,
      },
    ])
  })

  it("returns the snippet of the passage that holds the query's words close together", async () => {
    const fileIndex = createFileIndex()
    // The first passage ranks better on its words, which lie more than 30 words apart
    const wordsFarApart = `${"harborword ".repeat(50)}${"garden ".repeat(40)}${"craneword ".repeat(50)}`
    upsertTextFile(
      fileIndex,
      "crane.csv",
      `${filler(102_400)}\n${wordsFarApart}\n${"garden row\n".repeat(2_000)}harborword and craneword\n`,
    )

    const { results } = await fileIndex.hybridSearch(
      { query: "harborword craneword", snippet_tokens: 3 },
      logger,
    )

    expect(results.map(({ path, snippet }) => ({ path, snippet }))).toEqual([
      { path: "crane.csv", snippet: "...harborword and craneword\n" },
    ])
  })

  it("returns deep matches best rank first", async () => {
    const fileIndex = createFileIndex()
    // The weaker match comes first by path
    upsertTextFile(fileIndex, "a-weak.csv", `${filler(150_000)}\nrankword\n`)
    upsertTextFile(fileIndex, "b-strong.csv", `${filler(150_000)}\n${"rankword ".repeat(50)}\n`)

    expect(await hybridSearchPaths(fileIndex, "rankword")).toEqual(["b-strong.csv", "a-weak.csv"])
  })

  it("finds a deep match only when the query's words fall within 30 words of each other", async () => {
    const fileIndex = createFileIndex()
    upsertTextFile(
      fileIndex,
      "near.csv",
      `${filler(150_000)}\nalphaword ${"word ".repeat(30)}betaword\ngammaword ${"word ".repeat(31)}deltaword\n`,
    )

    expect(await hybridSearchPaths(fileIndex, "alphaword betaword")).toEqual(["near.csv"])
    expect(await hybridSearchPaths(fileIndex, "gammaword deltaword")).toEqual([])
  })

  it("finds a phrase whose words are adjacent only in a deep part", async () => {
    const fileIndex = createFileIndex()
    upsertTextFile(fileIndex, "phrase.csv", `red zero blue\n${filler(150_000)}\nred blue\n`)

    expect(await hybridSearchPaths(fileIndex, '"red blue"')).toEqual(["phrase.csv"])
  })

  it("applies the folder filter to deep matches", async () => {
    const fileIndex = createFileIndex()
    upsertTextFile(fileIndex, "a/one.csv", `${filler(150_000)}\nfolderword\n`)
    upsertTextFile(fileIndex, "b/two.csv", `${filler(150_000)}\nfolderword\n`)

    const { results } = await fileIndex.hybridSearch(
      { query: "folderword", filters: { folder: "a" } },
      logger,
    )

    expect(results.map((result) => result.path)).toEqual(["a/one.csv"])
  })

  it("removes a file's deep parts with the file and keeps its neighbour's", async () => {
    const fileIndex = createFileIndex()
    upsertTextFile(fileIndex, "one.csv", `${filler(150_000)}\noneword\n`)
    upsertTextFile(fileIndex, "two.csv", `${filler(150_000)}\ntwoword\n`)
    expect(await hybridSearchPaths(fileIndex, "oneword")).toEqual(["one.csv"])

    fileIndex.removeFileContent({ filePath: "one.csv" }, logger)

    expect(await hybridSearchPaths(fileIndex, "oneword")).toEqual([])
    expect(await hybridSearchPaths(fileIndex, "twoword")).toEqual(["two.csv"])
  })

  it("drops the deep parts a file no longer has when it shrinks", async () => {
    const fileIndex = createFileIndex()
    upsertTextFile(fileIndex, "shrink.csv", `${filler(700_000)}\nshrinkword\n${filler(200_000)}`)
    expect(await hybridSearchPaths(fileIndex, "shrinkword")).toEqual(["shrink.csv"])

    upsertTextFile(fileIndex, "shrink.csv", `${filler(150_000)}\nnewword\n`)

    expect(await hybridSearchPaths(fileIndex, "shrinkword")).toEqual([])
    expect(await hybridSearchPaths(fileIndex, "newword")).toEqual(["shrink.csv"])
  })

  it("drops every deep part when a file shrinks to fit in its search row", async () => {
    const fileIndex = createFileIndex()
    upsertTextFile(fileIndex, "shrink.csv", `${filler(150_000)}\nshrinkword\n`)
    expect(await hybridSearchPaths(fileIndex, "shrinkword")).toEqual(["shrink.csv"])

    upsertTextFile(fileIndex, "shrink.csv", "newword\n")

    expect(await hybridSearchPaths(fileIndex, "shrinkword")).toEqual([])
    expect(await hybridSearchPaths(fileIndex, "newword")).toEqual(["shrink.csv"])
  })

  it("snips a deep part in time that grows with how often the query's words occur, not with its square", async () => {
    const buildIndexWithWords = (wordCount: number): SearchIndex => {
      const fileIndex = createFileIndex()
      // Every part has the same size, so only the number of matches differs
      const otherWords = filler(99_000 - wordCount * "flatword ".length)
      upsertTextFile(
        fileIndex,
        "flat.csv",
        `${filler(102_400)}\n${"flatword ".repeat(wordCount)}${otherWords}\n`,
      )
      return fileIndex
    }
    const wordCounts = [1_375, 11_000]

    const medians: number[] = []
    for (const wordCount of wordCounts) {
      medians.push(await medianSearchCpuMs(buildIndexWithWords(wordCount), "flatword flatword"))
    }

    assertLinearGrowth({
      label: "the snippet of a deep part",
      sizes: wordCounts,
      medians,
      floorMs: TIMING_FLOOR_MS,
    })
  })

  it("snips only the deep part it returns, so a file's search costs about the same at 2 parts and at 40", async () => {
    // A part full of the searched word makes snippet() on it cost several milliseconds
    const matchingPart = `${"flatword ".repeat(2_000)}\n${filler(82_000)}\n`
    const buildIndexWithParts = (partCount: number): SearchIndex => {
      const fileIndex = createFileIndex()
      upsertTextFile(fileIndex, "flat.csv", `${filler(102_400)}\n${matchingPart.repeat(partCount)}`)
      return fileIndex
    }

    const twoPartMs = await medianSearchCpuMs(buildIndexWithParts(2), "flatword")
    const fortyPartMs = await medianSearchCpuMs(buildIndexWithParts(40), "flatword")

    // Snipping every matched part costs about 20 times more at 40 parts than at 2; the bound
    // leaves room for a loaded machine
    expect(fortyPartMs).toBeLessThanOrEqual(Math.max(TIMING_FLOOR_MS, twoPartMs) * 8)
  })
})
