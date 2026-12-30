import { describe, it, expect, vi, onTestFinished } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Database from "better-sqlite3"
import { DateTime } from "luxon"
import { createSearchIndex } from "../search-index.js"
import { IndexIntegrityError } from "../search-helpers.js"
import type { SearchFilters, SearchIndex } from "../search-index.js"
import { logger } from "../../../logger.js"
import { unusedPdfExtractor } from "../../../__tests__/helpers/pdf-extractor.js"
import { inProcessBodyTagParser, withBodyTags } from "./body-tag-test-helpers.js"
import { DEFAULT_MODEL_STUB } from "./helpers/default-model-stub.js"
import { SMALLEST_LEG_POOL } from "./helpers/smallest-leg-pool.js"

const testStat = (mtimeMs: number, size = 100): { mtimeMs: number; size: number } => ({
  mtimeMs,
  size,
})

/** One more decoy than a vector leg reads at limit 1, so a filter applied after the read would
 *  see only decoys. */
const DECOYS_PAST_EVERY_LEG = SMALLEST_LEG_POOL * 2 + 1

/** Query-side sibling of installStatementPoison (search-index.test.ts):
 *  patches the matching statement's .all and .get (read queries) to throw while
 *  armed, after beforeThrow has run on the statement's own connection.
 *  Must likewise be installed BEFORE createSearchIndex — query statements are
 *  prepared at factory scope. */
const installQueryPoison = (
  sqlFragment: string,
  beforeThrow: (db: Database.Database) => void = () => {},
) => {
  const message = `injected failure on: ${sqlFragment}`
  const realPrepare: (this: Database.Database, source: string) => Database.Statement =
    Database.prototype.prepare
  // Mutable arming flag: the patched .all closes over this object so tests
  // can trigger the failure long after the statement was prepared.
  const poisonState = { armed: false }
  const prepareSpy = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
    this: Database.Database,
    source: string,
  ) {
    const statement = realPrepare.call(this, source)

    if (source.includes(sqlFragment)) {
      const throwWhileArmed = (): void => {
        if (!poisonState.armed) return

        beforeThrow(this)
        throw new Error(message)
      }
      const realAll = statement.all.bind(statement)
      const realGet = statement.get.bind(statement)
      statement.all = (...queryParams: unknown[]) => {
        throwWhileArmed()
        return realAll(...queryParams)
      }
      statement.get = (...queryParams: unknown[]) => {
        throwWhileArmed()
        return realGet(...queryParams)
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
  }
}

describe("hybridSearch", () => {
  const EMBEDDING_DIMENSIONS = 384

  /** Creates a mock embedder where all texts get the same embedding (distance 0
   *  between any two notes). For tests that need differentiated distances, override
   *  embedPassage or embedQuery after creation. */
  const createHybridMockEmbedder = () => ({
    ...DEFAULT_MODEL_STUB,
    embedQuery: vi.fn().mockResolvedValue(new Float32Array(EMBEDDING_DIMENSIONS).fill(0.1)),
    embedPassage: vi.fn().mockResolvedValue(new Float32Array(EMBEDDING_DIMENSIONS).fill(0.1)),
    embedPassages: vi
      .fn()
      .mockImplementation((texts: string[]) =>
        Promise.resolve(texts.map(() => new Float32Array(EMBEDDING_DIMENSIONS).fill(0.1))),
      ),
  })

  /** Generates a unique embedding by setting one dimension to 1.0 based on seed. */
  const seededEmbedding = (seed: number): Float32Array => {
    const embedding = new Float32Array(EMBEDDING_DIMENSIONS).fill(0)
    embedding[seed % EMBEDDING_DIMENSIONS] = 1.0
    return embedding
  }

  const NOTE_A = `---
title: Career Goals
tags: [personal, career]
type: reflection
---

I aspire to build meaningful products and grow as a technical leader.
My targets include shipping a major open source project.
`

  const NOTE_B = `---
title: Project Ideas
tags: [ideas]
type: brainstorm
---

Some project ideas for the next quarter. Build a CLI tool for vault management.
`

  const NOTE_C = `---
title: Meeting Notes
tags: [work, meetings]
type: meeting
related: ["[[Projects/alpha.md]]"]
---

Discussed the deployment timeline and infrastructure costs. Need to follow up on
the Lightsail budget estimates for next quarter.
`

  describe("fallback to FTS-only", () => {
    it("returns FTS results when no embedder is provided", async () => {
      const ftsIndex = createSearchIndex(":memory:")
      ftsIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )

      const { results, search_mode } = await ftsIndex.hybridSearch(
        { query: "career goals" },
        logger,
      )

      expect(results.map((result) => result.path)).toEqual(["a.md"])
      expect(search_mode).toBe("fts")
    })

    it("returns FTS results when embedder exists but no vectors indexed", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)
      hybridIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      // upsertNote doesn't embed — vectors are empty

      const { results, search_mode } = await hybridIndex.hybridSearch(
        { query: "career goals" },
        logger,
      )

      expect(results.map((result) => result.path)).toEqual(["a.md"])
      expect(search_mode).toBe("fts")
      expect(mockEmbedder.embedQuery).toHaveBeenCalledExactlyOnceWith("career goals")
      expect(mockEmbedder.embedPassage).not.toHaveBeenCalled()
    })

    it("returns FTS results when embedder fails", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      mockEmbedder.embedQuery.mockRejectedValue(new Error("model unavailable"))
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)
      hybridIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())

      const { results, search_mode } = await hybridIndex.hybridSearch(
        { query: "career goals" },
        logger,
      )

      expect(results.map((result) => result.path)).toEqual(["a.md"])
      expect(search_mode).toBe("fts")
      expect(warnSpy).toHaveBeenCalledExactlyOnceWith("query embedding failed", {
        error: "[Error]: model unavailable",
      })
    })
  })

  it("returns a keyword search's own scores when only notes' keywords match", async () => {
    const keywordIndex = createSearchIndex(":memory:")
    keywordIndex.upsertNote(
      withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
      logger,
    )
    keywordIndex.upsertNote(
      withBodyTags({ filePath: "b.md", rawContent: NOTE_B, fileStat: testStat(1000) }),
      logger,
    )

    const keywordResults = keywordIndex.fullTextSearch({ query: "project" }, logger)
    const searchResult = await keywordIndex.hybridSearch({ query: "project" }, logger)

    expect(keywordResults.map((result) => result.path)).toEqual(["b.md", "a.md"])
    expect(searchResult).toEqual({ results: keywordResults, search_mode: "fts", reranked: false })
  })

  // Sanitizing drops every term of a query made only of operators, so only
  // the vector leg, which embeds the raw query, can match it
  describe("a query of operators only", () => {
    const createEmbeddedIndex = async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)
      const sourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      await hybridIndex.embedNote({ sourceVersion, notePath: "a.md", rawContent: NOTE_A }, logger)
      return { mockEmbedder, hybridIndex }
    }

    it("is matched by meaning when the query embeds", async () => {
      const { hybridIndex } = await createEmbeddedIndex()

      const { results, search_mode } = await hybridIndex.hybridSearch(
        { query: "AND OR NOT" },
        logger,
      )

      expect({ paths: results.map((result) => result.path), search_mode }).toEqual({
        paths: ["a.md"],
        search_mode: "hybrid",
      })
    })

    it("finds nothing when the query embedding fails", async () => {
      const { mockEmbedder, hybridIndex } = await createEmbeddedIndex()
      mockEmbedder.embedQuery.mockRejectedValue(new Error("model unavailable"))
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())

      const searchResult = await hybridIndex.hybridSearch({ query: "AND OR NOT" }, logger)

      expect(searchResult).toEqual({ results: [], search_mode: "fts", reranked: false })
      expect(warnSpy).toHaveBeenCalledWith("query embedding failed", {
        error: "[Error]: model unavailable",
      })
    })
  })

  describe("hybrid ranking", () => {
    it("boosts results that appear in both FTS and vector search", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      const noteASourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      const noteBSourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "b.md", rawContent: NOTE_B, fileStat: testStat(1000) }),
        logger,
      )

      // Embed both notes (same embedding = both match any query equally)
      await hybridIndex.embedNote(
        { sourceVersion: noteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )
      await hybridIndex.embedNote(
        { sourceVersion: noteBSourceVersion, notePath: "b.md", rawContent: NOTE_B },
        logger,
      )

      // Query that matches NOTE_A via FTS ("career goals") and both via vector
      const { results, search_mode } = await hybridIndex.hybridSearch(
        { query: "career goals" },
        logger,
      )

      expect(search_mode).toBe("hybrid")
      // a.md appears in both FTS and vector → higher RRF score → ranked first
      expect(results.map((result) => result.path)).toEqual(["a.md", "b.md"])
      expect(results[0]?.score).toBeGreaterThan(results[1]?.score ?? 0)
    })

    it("includes vector-only results with full metadata", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      const noteASourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      const noteBSourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "b.md", rawContent: NOTE_B, fileStat: testStat(1000) }),
        logger,
      )

      await hybridIndex.embedNote(
        { sourceVersion: noteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )
      await hybridIndex.embedNote(
        { sourceVersion: noteBSourceVersion, notePath: "b.md", rawContent: NOTE_B },
        logger,
      )

      // Query that matches b.md via FTS ("project ideas CLI") and both via vector
      const { results } = await hybridIndex.hybridSearch({ query: "project ideas CLI" }, logger)

      // b.md matches both FTS + vector → ranked first; a.md is vector-only
      expect(results.map((result) => result.path)).toEqual(["b.md", "a.md"])

      // Vector-only result (a.md — no FTS match for "project ideas CLI")
      // should carry full metadata from the notes table
      const vectorOnlyResult = results.find((result) => result.path === "a.md")

      if (!vectorOnlyResult) throw new Error("expected a.md in results")
      expect(vectorOnlyResult).toEqual({
        path: "a.md",
        title: "Career Goals",
        snippet:
          "Career Goals I aspire to build meaningful products and grow as a technical leader. My targets include shipping a major open source project.",
        score: 0.06639,
        tags: ["personal", "career"],
        folder: "",
        type: "reflection",
        kind: "note",
        bytes: 100,
        modified: DateTime.fromMillis(1000).toISO(),
      })
    })

    it("generates snippets from chunk text for vector-only results", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      // a.md's chunk embeds first and takes the query's vector (distance 0); c.md's takes another
      mockEmbedder.embedPassage
        .mockResolvedValueOnce(seededEmbedding(0))
        .mockResolvedValueOnce(seededEmbedding(1))
      mockEmbedder.embedQuery.mockResolvedValue(seededEmbedding(0))

      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      const noteASourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      const noteCSourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "c.md", rawContent: NOTE_C, fileStat: testStat(1000) }),
        logger,
      )

      await hybridIndex.embedNote(
        { sourceVersion: noteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )
      await hybridIndex.embedNote(
        { sourceVersion: noteCSourceVersion, notePath: "c.md", rawContent: NOTE_C },
        logger,
      )

      // Query that doesn't match any note via FTS — results are vector-only
      const { results } = await hybridIndex.hybridSearch({ query: "zzz_no_fts_match" }, logger)

      // a.md ranks first as the closest vector match. Default snippet_tokens is
      // 30 — each chunk text is title-prefixed body, under 30 words, so no truncation
      expect(results.map(({ path, snippet }) => ({ path, snippet }))).toEqual([
        {
          path: "a.md",
          snippet:
            "Career Goals I aspire to build meaningful products and grow as a technical leader. My targets include shipping a major open source project.",
        },
        {
          path: "c.md",
          snippet:
            "Meeting Notes Discussed the deployment timeline and infrastructure costs. Need to follow up on the Lightsail budget estimates for next quarter.",
        },
      ])
    })
  })

  describe("filters", () => {
    it("applies folder filter to vector-only results", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      const noteInFolder = `---
title: Inside Folder
tags: [test]
---
Content about deployment costs and infrastructure.
`
      const noteOutsideFolder = `---
title: Outside Folder
tags: [test]
---
Content about deployment costs and infrastructure.
`

      const insideNoteSourceVersion = hybridIndex.upsertNote(
        withBodyTags({
          filePath: "Work/inside.md",
          rawContent: noteInFolder,
          fileStat: testStat(1000),
        }),
        logger,
      )
      const outsideNoteSourceVersion = hybridIndex.upsertNote(
        withBodyTags({
          filePath: "Personal/outside.md",
          rawContent: noteOutsideFolder,
          fileStat: testStat(1000),
        }),
        logger,
      )

      await hybridIndex.embedNote(
        {
          sourceVersion: insideNoteSourceVersion,
          notePath: "Work/inside.md",
          rawContent: noteInFolder,
        },
        logger,
      )
      await hybridIndex.embedNote(
        {
          sourceVersion: outsideNoteSourceVersion,
          notePath: "Personal/outside.md",
          rawContent: noteOutsideFolder,
        },
        logger,
      )

      const { results } = await hybridIndex.hybridSearch(
        { query: "zzqq", filters: { folder: "Work" } },
        logger,
      )

      // Only the note inside Work/ should appear
      const paths = results.map((result) => result.path)
      expect(paths).toEqual(["Work/inside.md"])
    })

    it("matches the folder filter case-insensitively for vector-only results, like the FTS leg", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      const noteInFolder = `---
title: Inside Folder
---
Content about deployment costs and infrastructure.
`
      const insideNoteSourceVersion = hybridIndex.upsertNote(
        withBodyTags({
          filePath: "Work/inside.md",
          rawContent: noteInFolder,
          fileStat: testStat(1000),
        }),
        logger,
      )
      await hybridIndex.embedNote(
        {
          sourceVersion: insideNoteSourceVersion,
          notePath: "Work/inside.md",
          rawContent: noteInFolder,
        },
        logger,
      )
      // An equally close note outside the folder proves the filter is
      // applied at all, not merely that the inside note survives
      const outsideNoteSourceVersion = hybridIndex.upsertNote(
        withBodyTags({
          filePath: "Personal/outside.md",
          rawContent: noteInFolder,
          fileStat: testStat(1000),
        }),
        logger,
      )
      await hybridIndex.embedNote(
        {
          sourceVersion: outsideNoteSourceVersion,
          notePath: "Personal/outside.md",
          rawContent: noteInFolder,
        },
        logger,
      )

      // No lexical overlap — the notes can only surface through the vector
      // leg, so the folder-scoped KNN window is the check under test
      const { results, search_mode } = await hybridIndex.hybridSearch(
        { query: "quarterly budget forecast", filters: { folder: "work" } },
        logger,
      )

      expect(search_mode).toBe("hybrid")
      expect(results.map((result) => result.path)).toEqual(["Work/inside.md"])
    })

    it("applies tag filter to vector-only results", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      const noteASourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      const noteCSourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "c.md", rawContent: NOTE_C, fileStat: testStat(1000) }),
        logger,
      )

      await hybridIndex.embedNote(
        { sourceVersion: noteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )
      await hybridIndex.embedNote(
        { sourceVersion: noteCSourceVersion, notePath: "c.md", rawContent: NOTE_C },
        logger,
      )

      const { results } = await hybridIndex.hybridSearch(
        { query: "zzqq", filters: { tags: ["work"] } },
        logger,
      )

      // Only c.md has the "work" tag — a.md (tags: personal, career) excluded
      const paths = results.map((result) => result.path)
      expect(paths).toEqual(["c.md"])
    })

    it("throws the index damage error when the vector leg's tag filter reads a stored tag that is a number", async () => {
      const databaseDir = await mkdtemp(join(tmpdir(), "hybrid-damaged-tags-"))
      onTestFinished(() => rm(databaseDir, { recursive: true }))
      const databasePath = join(databaseDir, "index.db")
      const hybridIndex = createSearchIndex(databasePath, createHybridMockEmbedder())

      const noteASourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      await hybridIndex.embedNote(
        { sourceVersion: noteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )

      const damagingConnection = new Database(databasePath)
      onTestFinished(() => {
        damagingConnection.close()
      })
      const damageResult = damagingConnection
        .prepare("UPDATE notes SET tags = ? WHERE path = ?")
        .run("[42]", "a.md")
      expect(damageResult.changes).toBe(1)

      // No lexical match, so only the vector leg's tag filter reads a.md's tags
      await expect(
        hybridIndex.hybridSearch({ query: "zzqq", filters: { tags: ["work"] } }, logger),
      ).rejects.toThrow(new IndexIntegrityError("expected a string tag, got: 42"))
    })

    it("applies the tag filter to vector-only results ignoring letter case and nesting", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)
      const taggedNote = "---\ntags: [Work/standups]\n---\n\nStandup notes.\n"

      const noteASourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      const taggedSourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "tagged.md", rawContent: taggedNote, fileStat: testStat(1000) }),
        logger,
      )
      await hybridIndex.embedNote(
        { sourceVersion: noteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )
      await hybridIndex.embedNote(
        { sourceVersion: taggedSourceVersion, notePath: "tagged.md", rawContent: taggedNote },
        logger,
      )

      // No lexical match can rescue a note excluded from vector retrieval.
      const query = "zzqxv"
      expect(hybridIndex.fullTextSearch({ query, filters: { tags: ["WORK"] } }, logger)).toEqual([])

      const { results } = await hybridIndex.hybridSearch(
        { query, filters: { tags: ["WORK"] } },
        logger,
      )
      expect(results.map((result) => result.path)).toEqual(["tagged.md"])
    })

    it("applies a two-tag filter to vector-only results across the tags property and the body", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)
      const notes = [
        { path: "both.md", content: "---\ntags: [prop]\n---\n\nStandup notes #body\n" },
        { path: "property-only.md", content: "---\ntags: [prop]\n---\n\nStandup notes\n" },
        { path: "body-only.md", content: "Standup notes #body\n" },
      ]
      for (const note of notes) {
        const sourceVersion = hybridIndex.upsertNote(
          withBodyTags({ filePath: note.path, rawContent: note.content, fileStat: testStat(1000) }),
          logger,
        )
        await hybridIndex.embedNote(
          { sourceVersion, notePath: note.path, rawContent: note.content },
          logger,
        )
      }

      // With no lexical match, the vector leg must enforce both requested tags.
      const query = "zzqxv"
      const filters = { tags: ["prop", "body"] }
      expect(hybridIndex.fullTextSearch({ query, filters }, logger)).toEqual([])

      const { results } = await hybridIndex.hybridSearch({ query, filters }, logger)
      expect(results.map((result) => result.path)).toEqual(["both.md"])
    })

    it("applies type filter to vector-only results", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      const noteASourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      const noteCSourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "c.md", rawContent: NOTE_C, fileStat: testStat(1000) }),
        logger,
      )

      await hybridIndex.embedNote(
        { sourceVersion: noteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )
      await hybridIndex.embedNote(
        { sourceVersion: noteCSourceVersion, notePath: "c.md", rawContent: NOTE_C },
        logger,
      )

      const { results } = await hybridIndex.hybridSearch(
        { query: "zzqq", filters: { type: "meeting" } },
        logger,
      )

      // Only c.md is type "meeting" — a.md (type: reflection) excluded
      const paths = results.map((result) => result.path)
      expect(paths).toEqual(["c.md"])
    })

    it("applies created filter to vector-only results", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      const noteCreatedOn = (createdDate: string): string => `---
title: Dated
created: ${createdDate}
---
Content about quarterly planning and roadmaps.
`

      const onDayNoteSourceVersion = hybridIndex.upsertNote(
        withBodyTags({
          filePath: "on-day.md",
          rawContent: noteCreatedOn("2026-03-10"),
          fileStat: testStat(1000),
        }),
        logger,
      )
      const otherDayNoteSourceVersion = hybridIndex.upsertNote(
        withBodyTags({
          filePath: "other-day.md",
          rawContent: noteCreatedOn("2026-03-11"),
          fileStat: testStat(1000),
        }),
        logger,
      )

      await hybridIndex.embedNote(
        {
          sourceVersion: onDayNoteSourceVersion,
          notePath: "on-day.md",
          rawContent: noteCreatedOn("2026-03-10"),
        },
        logger,
      )
      await hybridIndex.embedNote(
        {
          sourceVersion: otherDayNoteSourceVersion,
          notePath: "other-day.md",
          rawContent: noteCreatedOn("2026-03-11"),
        },
        logger,
      )

      // With no lexical match, the vector leg must enforce the created-date filter.
      const { results } = await hybridIndex.hybridSearch(
        {
          query: "zzz_no_fts_match",
          filters: { created: { on: "2026-03-10" } },
        },
        logger,
      )

      expect(results.map((result) => result.path)).toEqual(["on-day.md"])
    })

    it("applies modified filter to vector-only results", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      const noteBody = `---
title: Timestamped
---
Content about quarterly planning and roadmaps.
`

      const duringNoteSourceVersion = hybridIndex.upsertNote(
        withBodyTags({
          filePath: "during.md",
          rawContent: noteBody,
          fileStat: testStat(DateTime.fromISO("2026-06-15T12:00:00").toMillis()),
        }),
        logger,
      )
      const dayAfterNoteSourceVersion = hybridIndex.upsertNote(
        withBodyTags({
          filePath: "day-after.md",
          rawContent: noteBody,
          fileStat: testStat(DateTime.fromISO("2026-06-16T00:30:00").toMillis()),
        }),
        logger,
      )

      await hybridIndex.embedNote(
        { sourceVersion: duringNoteSourceVersion, notePath: "during.md", rawContent: noteBody },
        logger,
      )
      await hybridIndex.embedNote(
        {
          sourceVersion: dayAfterNoteSourceVersion,
          notePath: "day-after.md",
          rawContent: noteBody,
        },
        logger,
      )

      const { results } = await hybridIndex.hybridSearch(
        {
          query: "zzz_no_fts_match",
          filters: { modified: { on: "2026-06-15" } },
        },
        logger,
      )

      expect(results.map((result) => result.path)).toEqual(["during.md"])
    })

    it("rejects a malformed date filter through hybridSearch", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      // The validation throw must escape hybridSearch — not be swallowed by
      // fullTextSearch's DB-error fallback or the FTS-only fallback path
      await expect(
        hybridIndex.hybridSearch(
          { query: "anything", filters: { modified: { on: "bad" } } },
          logger,
        ),
      ).rejects.toThrow(
        new Error('invalid modified.on date: "bad". Use YYYY-MM-DD (e.g. 2026-07-03).'),
      )
    })
  })

  describe("metadata filters inside the note KNN query", () => {
    const query = "zzqq"
    const eligiblePath = "Reference/eligible.md"

    type VectorFilterNote = {
      path: string
      metadata: string
      embedding: Float32Array
      body?: string | undefined
      mtimeMs?: number | undefined
    }

    const closerNotes = (params: {
      metadata: string
      folder?: string | undefined
      body?: string | undefined
      mtimeMs?: number | undefined
    }): VectorFilterNote[] => {
      return Array.from({ length: DECOYS_PAST_EVERY_LEG }, (_, noteNumber) => {
        const embedding = seededEmbedding(0)
        const angle = (noteNumber + 1) / 100
        embedding[0] = Math.cos(angle)
        embedding[1] = Math.sin(angle)

        return {
          path: `${params.folder ?? "Rejected"}/near-${noteNumber}.md`,
          metadata: params.metadata,
          body: params.body,
          mtimeMs: params.mtimeMs,
          embedding,
        }
      })
    }

    const createVectorFilterIndex = async (
      notes: ReadonlyArray<VectorFilterNote>,
    ): Promise<SearchIndex> => {
      const mockEmbedder = createHybridMockEmbedder()
      mockEmbedder.embedQuery.mockResolvedValue(seededEmbedding(0))
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      // Seeding is sequential so each note's chunk gets its own controlled vector. The other texts
      // embedded are the notes' tags, which note search does not read.
      for (const note of notes) {
        const rawContent = `---\ntitle: Candidate\n${note.metadata}\n---\n\n${note.body ?? "Planning notes."}\n`
        const isNoteChunk = (text: string): boolean => text.startsWith("Candidate")
        const sourceVersion = hybridIndex.upsertNote(
          withBodyTags({
            filePath: note.path,
            rawContent,
            fileStat: testStat(note.mtimeMs ?? 1000),
          }),
          logger,
        )
        const embeddedChunks: string[] = []
        mockEmbedder.embedPassage.mockImplementation((text: string) => {
          if (!isNoteChunk(text)) return Promise.resolve(seededEmbedding(0))

          embeddedChunks.push(text)
          return Promise.resolve(note.embedding)
        })

        await hybridIndex.embedNote({ sourceVersion, notePath: note.path, rawContent }, logger)
        expect(embeddedChunks).toEqual([expect.stringMatching(/^Candidate\n/)])
      }

      return hybridIndex
    }

    it.each([
      {
        label: "tags",
        filters: { tags: ["ELIGIBLE"] },
        eligibleMetadata: "tags: [eligible/nested]",
        rejectedMetadata: "tags: [rejected]",
      },
      {
        label: "type",
        filters: { type: "reference" },
        eligibleMetadata: "type: reference",
        rejectedMetadata: "type: archived",
      },
      {
        label: "related links",
        filters: { related: ["[[Projects/target.md]]"] },
        eligibleMetadata: 'related: ["[[Projects/target.md]]"]',
        rejectedMetadata: 'related: ["[[Projects/other.md]]"]',
      },
      {
        label: "properties",
        filters: { properties: { "literal.key": 4.5, enabled: false } },
        eligibleMetadata: "literal.key: [4.5]\nenabled: false",
        rejectedMetadata: 'literal.key: ["4.5"]\nenabled: false',
      },
      {
        label: "created dates",
        filters: { created: { on: "2026-03-10" } },
        eligibleMetadata: "created: 2026-03-10",
        rejectedMetadata: "created: 2026-03-11",
      },
      {
        label: "modified dates",
        filters: { modified: { on: "2026-06-15" } },
        eligibleMetadata: "",
        rejectedMetadata: "",
        eligibleMtimeMs: DateTime.fromISO("2026-06-15T12:00:00").toMillis(),
        rejectedMtimeMs: DateTime.fromISO("2026-06-16T12:00:00").toMillis(),
      },
      {
        label: "body-only tags",
        filters: { tags: ["ELIGIBLE"] },
        eligibleMetadata: "",
        eligibleBody: "Planning notes #eligible/nested",
        rejectedMetadata: "",
        rejectedBody: "Planning notes #rejected",
      },
      {
        label: "tags split across frontmatter and body",
        filters: { tags: ["property", "body"] },
        eligibleMetadata: "tags: [property]",
        eligibleBody: "Planning notes #body",
        rejectedMetadata: "tags: [property]",
        rejectedBody: "Planning notes #other",
      },
    ] satisfies ReadonlyArray<{
      label: string
      filters: SearchFilters
      eligibleMetadata: string
      rejectedMetadata: string
      eligibleBody?: string | undefined
      rejectedBody?: string | undefined
      eligibleMtimeMs?: number | undefined
      rejectedMtimeMs?: number | undefined
    }>)(
      "retrieves a farther note matching $label when closer notes fail the filter",
      async (scenario) => {
        const rejectedNotes = closerNotes({
          metadata: scenario.rejectedMetadata,
          body: scenario.rejectedBody,
          mtimeMs: scenario.rejectedMtimeMs,
        })
        const hybridIndex = await createVectorFilterIndex([
          ...rejectedNotes,
          {
            path: eligiblePath,
            metadata: scenario.eligibleMetadata,
            body: scenario.eligibleBody,
            mtimeMs: scenario.eligibleMtimeMs,
            embedding: seededEmbedding(1),
          },
        ])
        expect(hybridIndex.fullTextSearch({ query }, logger)).toEqual([])
        expect(hybridIndex.fullTextSearch({ query, filters: scenario.filters }, logger)).toEqual([])

        const unfiltered = await hybridIndex.hybridSearch({ query, limit: 1 }, logger)
        expect(unfiltered.results.map((result) => result.path)).toEqual(["Rejected/near-0.md"])

        const filtered = await hybridIndex.hybridSearch(
          { query, filters: scenario.filters, limit: 1 },
          logger,
        )
        expect({
          paths: filtered.results.map((result) => result.path),
          mode: filtered.search_mode,
        }).toEqual({
          paths: [eligiblePath],
          mode: "hybrid",
        })
      },
    )

    it("combines folder and metadata filters before selecting the nearest chunks", async () => {
      const hybridIndex = await createVectorFilterIndex([
        ...closerNotes({ metadata: "tags: [rejected]", folder: "Reference" }),
        ...closerNotes({ metadata: "tags: [eligible]", folder: "Archive" }),
        { path: eligiblePath, metadata: "tags: [eligible]", embedding: seededEmbedding(1) },
      ])
      const filters = { folder: "Reference", tags: ["eligible"] }
      expect(hybridIndex.fullTextSearch({ query }, logger)).toEqual([])
      expect(hybridIndex.fullTextSearch({ query, filters }, logger)).toEqual([])

      const filtered = await hybridIndex.hybridSearch({ query, filters, limit: 1 }, logger)
      expect({
        paths: filtered.results.map((result) => result.path),
        mode: filtered.search_mode,
      }).toEqual({
        paths: [eligiblePath],
        mode: "hybrid",
      })
    })

    it("matches an explicitly stored __proto__ property without matching an absent property", async () => {
      const key = "__proto__"
      const hybridIndex = await createVectorFilterIndex([
        { path: "absent.md", metadata: "", embedding: seededEmbedding(0) },
        { path: "stored.md", metadata: `${key}: {}`, embedding: seededEmbedding(1) },
      ])
      const storedProperties = hybridIndex
        .searchByProperty({ key, value: "{}" }, logger)
        .map((note) => ({
          path: note.path,
          ownsProperty: Object.hasOwn(note.properties, key),
          value: note.properties[key],
        }))
      expect(storedProperties).toEqual([{ path: "stored.md", ownsProperty: true, value: {} }])

      const filters = { properties: { [key]: "{}" } }
      expect(Object.hasOwn(filters.properties, key)).toBe(true)
      expect(hybridIndex.fullTextSearch({ query }, logger)).toEqual([])

      const filtered = await hybridIndex.hybridSearch({ query, filters, limit: 1 }, logger)
      expect(filtered.results.map((result) => result.path)).toEqual(["stored.md"])
    })

    it.each([
      { folder: "équipe", expectedPath: "équipe/plan.md" },
      { folder: "Équipe", expectedPath: "Équipe/plan.md" },
    ])(
      "keeps non-ASCII folder case distinct when filtering $folder",
      async ({ folder, expectedPath }) => {
        const hybridIndex = await createVectorFilterIndex([
          { path: "Équipe/plan.md", metadata: "tags: [eligible]", embedding: seededEmbedding(0) },
          { path: "équipe/plan.md", metadata: "tags: [eligible]", embedding: seededEmbedding(1) },
        ])
        const filters = { folder, tags: ["eligible"] }
        expect(hybridIndex.fullTextSearch({ query }, logger)).toEqual([])

        const filtered = await hybridIndex.hybridSearch({ query, filters, limit: 1 }, logger)
        expect(filtered.results.map((result) => result.path)).toEqual([expectedPath])
      },
    )

    it("returns no results when no indexed note satisfies the metadata filter", async () => {
      const hybridIndex = await createVectorFilterIndex(
        closerNotes({ metadata: "tags: [rejected]" }),
      )
      const filters = { tags: ["missing"] }
      expect(hybridIndex.fullTextSearch({ query }, logger)).toEqual([])
      expect(hybridIndex.fullTextSearch({ query, filters }, logger)).toEqual([])

      const unfiltered = await hybridIndex.hybridSearch({ query, limit: 1 }, logger)
      expect(unfiltered.results.map((result) => result.path)).toEqual(["Rejected/near-0.md"])

      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())

      const filtered = await hybridIndex.hybridSearch({ query, filters, limit: 1 }, logger)
      expect(filtered.results).toEqual([])
      expect(warnSpy).not.toHaveBeenCalled()
    })
  })

  describe("limit and deduplication", () => {
    it("respects the user limit after fusion", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      const noteASourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      const noteBSourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "b.md", rawContent: NOTE_B, fileStat: testStat(1000) }),
        logger,
      )
      const noteCSourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "c.md", rawContent: NOTE_C, fileStat: testStat(1000) }),
        logger,
      )

      await hybridIndex.embedNote(
        { sourceVersion: noteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )
      await hybridIndex.embedNote(
        { sourceVersion: noteBSourceVersion, notePath: "b.md", rawContent: NOTE_B },
        logger,
      )
      await hybridIndex.embedNote(
        { sourceVersion: noteCSourceVersion, notePath: "c.md", rawContent: NOTE_C },
        logger,
      )

      const { results } = await hybridIndex.hybridSearch({ query: "project", limit: 1 }, logger)

      expect(results.map((result) => result.path)).toEqual(["a.md"])
    })

    it("deduplicates to one result per note", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      // A long note produces multiple chunks — each could match in KNN
      const longNote = `---
title: Long Document
tags: [test]
---

## Section One

This section discusses project management and team coordination.
We need to ensure all stakeholders are aligned on the timeline.

## Section Two

This section covers deployment strategies and infrastructure.
The deployment pipeline should be automated for efficiency.

## Section Three

This section is about monitoring and observability patterns.
We should track latency and error rates across all services.

${"Deployment coordination requires project planning and monitoring. ".repeat(120)}
`

      const longNoteSourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "long.md", rawContent: longNote, fileStat: testStat(1000) }),
        logger,
      )
      await hybridIndex.embedNote(
        { sourceVersion: longNoteSourceVersion, notePath: "long.md", rawContent: longNote },
        logger,
      )
      expect(mockEmbedder.embedPassage.mock.calls.length).toBeGreaterThan(1)

      const { results } = await hybridIndex.hybridSearch({ query: "zzqq" }, logger)

      expect(results.map((result) => result.path)).toEqual(["long.md"])
    })
  })

  // vault_search's description promises these bounds, so a change to the per-leg cap must
  // fail here as well as in the "vault_search result cap" test in tool-definitions.test.ts.
  describe("per-leg candidate cap", () => {
    const CAP_QUERY = "zzcap"
    // Above the cap, so each leg has more matches than it can keep.
    const MATCHES_PER_LEG = 101
    const matchNumbers = Array.from({ length: MATCHES_PER_LEG }, (_, matchNumber) => matchNumber)
    // Far above every count here, so the user limit never decides how many come back.
    const UNBOUNDED_LIMIT = 1000

    /** How many results each seeded group contributed, plus the total, which catches any
     *  result from outside the groups. */
    const countResultsByGroup = (
      results: ReadonlyArray<{ path: string }>,
    ): Record<
      "keywordNotes" | "semanticNotes" | "keywordFiles" | "semanticFiles" | "total",
      number
    > => {
      const countWithPrefix = (pathPrefix: string): number => {
        return results.filter((result) => result.path.startsWith(pathPrefix)).length
      }

      return {
        keywordNotes: countWithPrefix("notes/keyword-"),
        semanticNotes: countWithPrefix("notes/semantic-"),
        keywordFiles: countWithPrefix("files/keyword-"),
        semanticFiles: countWithPrefix("files/semantic-"),
        total: results.length,
      }
    }

    const keywordNoteContent = `---\ntitle: Keyword\n---\n\n${CAP_QUERY} planning.\n`
    const keywordFileContent = `${CAP_QUERY} planning.`
    const semanticNoteContent = "---\ntitle: Semantic\n---\n\nUnrelated planning.\n"
    const semanticFileContent = "Unrelated planning."

    it("keeps at most 100 notes and 100 files when only keyword matching runs", async () => {
      const ftsIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })

      for (const matchNumber of matchNumbers) {
        ftsIndex.upsertNote(
          withBodyTags({
            filePath: `notes/keyword-${matchNumber}.md`,
            rawContent: keywordNoteContent,
            fileStat: testStat(1000),
          }),
          logger,
        )
        ftsIndex.upsertNonMdFile(`files/keyword-${matchNumber}.txt`, 100)
        ftsIndex.upsertFileContent(
          {
            filePath: `files/keyword-${matchNumber}.txt`,
            rawContent: keywordFileContent,
            fileStat: testStat(1000),
          },
          logger,
        )
      }

      const { results, search_mode } = await ftsIndex.hybridSearch(
        { query: CAP_QUERY, limit: UNBOUNDED_LIMIT },
        logger,
      )

      expect({ search_mode, counts: countResultsByGroup(results) }).toEqual({
        search_mode: "fts",
        counts: {
          keywordNotes: 100,
          semanticNotes: 0,
          keywordFiles: 100,
          semanticFiles: 0,
          total: 200,
        },
      })
    })

    it("keeps at most 200 notes and 200 files in hybrid mode", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const queryEmbedding = seededEmbedding(0)
      // Orthogonal to the query, so keyword matches rank below every semantic match.
      const distantEmbedding = seededEmbedding(1)
      mockEmbedder.embedQuery.mockResolvedValue(queryEmbedding)
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder, undefined, {
        fileToolsEnabled: true,
      })

      // Keyword matches sit far from the query and semantic matches share no word with it,
      // so the keyword and semantic legs each keep a different 100 of each kind.
      const seededLegs = [
        {
          name: "keyword",
          noteContent: keywordNoteContent,
          fileContent: keywordFileContent,
          embedding: distantEmbedding,
        },
        {
          name: "semantic",
          noteContent: semanticNoteContent,
          fileContent: semanticFileContent,
          embedding: queryEmbedding,
        },
      ]
      for (const leg of seededLegs) {
        for (const matchNumber of matchNumbers) {
          const notePath = `notes/${leg.name}-${matchNumber}.md`
          const noteSourceVersion = hybridIndex.upsertNote(
            withBodyTags({
              filePath: notePath,
              rawContent: leg.noteContent,
              fileStat: testStat(1000),
            }),
            logger,
          )
          mockEmbedder.embedPassage.mockResolvedValueOnce(leg.embedding)
          await hybridIndex.embedNote(
            { sourceVersion: noteSourceVersion, notePath, rawContent: leg.noteContent },
            logger,
          )

          const filePath = `files/${leg.name}-${matchNumber}.txt`
          hybridIndex.upsertNonMdFile(filePath, 100)
          const fileSourceVersion = hybridIndex.upsertFileContent(
            {
              filePath,
              rawContent: leg.fileContent,
              fileStat: testStat(1000),
            },
            logger,
          )
          mockEmbedder.embedPassage.mockResolvedValueOnce(leg.embedding)
          await hybridIndex.embedFileContent({ sourceVersion: fileSourceVersion, filePath }, logger)
        }
      }
      // Each note and file embeds as one chunk, so each one took its group's vector.
      expect(mockEmbedder.embedPassage).toHaveBeenCalledTimes(MATCHES_PER_LEG * 4)

      const { results, search_mode } = await hybridIndex.hybridSearch(
        { query: CAP_QUERY, limit: UNBOUNDED_LIMIT },
        logger,
      )

      expect({ search_mode, counts: countResultsByGroup(results) }).toEqual({
        search_mode: "hybrid",
        counts: {
          keywordNotes: 100,
          semanticNotes: 100,
          keywordFiles: 100,
          semanticFiles: 100,
          total: 400,
        },
      })
    })
  })

  describe("include_leading_callout", () => {
    it("includes leading callout for vector-only results when requested", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      const noteWithCallout = `---
title: Reference Doc
tags: [reference]
---

> [!info] Quick reference
> This is a reference document about API design patterns.

The main content discusses RESTful API design and GraphQL alternatives.
`
      const refNoteSourceVersion = hybridIndex.upsertNote(
        withBodyTags({
          filePath: "ref.md",
          rawContent: noteWithCallout,
          fileStat: testStat(1000),
        }),
        logger,
      )
      await hybridIndex.embedNote(
        { sourceVersion: refNoteSourceVersion, notePath: "ref.md", rawContent: noteWithCallout },
        logger,
      )

      const { results } = await hybridIndex.hybridSearch(
        { query: "zzqq", include_leading_callout: true },
        logger,
      )

      const refResult = results.find((result) => result.path === "ref.md")

      if (!refResult) throw new Error("expected ref.md in results")
      expect(refResult.leading_callout).toEqual({
        type: "info",
        title: "Quick reference",
        body: "This is a reference document about API design patterns.",
      })
    })

    it("includes leading callout for keyword results when requested", async () => {
      const keywordIndex = createSearchIndex(":memory:")
      keywordIndex.upsertNote(
        withBodyTags({
          filePath: "ref.md",
          rawContent:
            "> [!info] Quick reference\n> How the API is versioned.\n\nThe main content.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )

      const { results } = await keywordIndex.hybridSearch(
        { query: "versioned", include_leading_callout: true },
        logger,
      )

      expect(results.map(({ path, leading_callout }) => ({ path, leading_callout }))).toEqual([
        {
          path: "ref.md",
          leading_callout: {
            type: "info",
            title: "Quick reference",
            body: "How the API is versioned.",
          },
        },
      ])
    })
  })

  describe("filters — related and properties", () => {
    it("applies related filter to vector-only results", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      const noteASourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      const noteCSourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: "c.md", rawContent: NOTE_C, fileStat: testStat(1000) }),
        logger,
      )

      await hybridIndex.embedNote(
        { sourceVersion: noteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )
      await hybridIndex.embedNote(
        { sourceVersion: noteCSourceVersion, notePath: "c.md", rawContent: NOTE_C },
        logger,
      )

      const { results } = await hybridIndex.hybridSearch(
        {
          query: "zzqq",
          filters: { related: ["[[Projects/alpha.md]]"] },
        },
        logger,
      )

      // Only c.md has the related link — a.md has no related field
      const paths = results.map((result) => result.path)
      expect(paths).toEqual(["c.md"])
    })

    it("applies properties filter to vector-only results", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      const noteWithProperty = `---
title: Active Project
tags: [project]
status: active
---

This project is currently in development with active deployment work.
`
      const noteWithoutProperty = `---
title: Archived Project
tags: [project]
status: archived
---

This project is no longer maintained but had deployment infrastructure.
`

      const activeNoteSourceVersion = hybridIndex.upsertNote(
        withBodyTags({
          filePath: "active.md",
          rawContent: noteWithProperty,
          fileStat: testStat(1000),
        }),
        logger,
      )
      const archivedNoteSourceVersion = hybridIndex.upsertNote(
        withBodyTags({
          filePath: "archived.md",
          rawContent: noteWithoutProperty,
          fileStat: testStat(1000),
        }),
        logger,
      )

      await hybridIndex.embedNote(
        {
          sourceVersion: activeNoteSourceVersion,
          notePath: "active.md",
          rawContent: noteWithProperty,
        },
        logger,
      )
      await hybridIndex.embedNote(
        {
          sourceVersion: archivedNoteSourceVersion,
          notePath: "archived.md",
          rawContent: noteWithoutProperty,
        },
        logger,
      )

      const { results } = await hybridIndex.hybridSearch(
        {
          query: "zzqq",
          filters: { properties: { status: "active" } },
        },
        logger,
      )

      // Only active.md has status: active
      const paths = results.map((result) => result.path)
      expect(paths).toEqual(["active.md"])
    })
  })

  describe("snippet_tokens", () => {
    it("truncates vector-only snippets to the specified token count", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      const verboseNote = `---
title: Verbose Note
tags: [test]
---

This is a note with many words that should be truncated when using a small snippet token limit for vector-only results.
`

      const verboseNoteSourceVersion = hybridIndex.upsertNote(
        withBodyTags({
          filePath: "verbose.md",
          rawContent: verboseNote,
          fileStat: testStat(1000),
        }),
        logger,
      )
      await hybridIndex.embedNote(
        {
          sourceVersion: verboseNoteSourceVersion,
          notePath: "verbose.md",
          rawContent: verboseNote,
        },
        logger,
      )

      // Query that won't match via FTS — forces vector-only result path
      const { results } = await hybridIndex.hybridSearch(
        { query: "zzz_no_fts_match", snippet_tokens: 5 },
        logger,
      )

      const verboseResult = results.find((result) => result.path === "verbose.md")

      if (!verboseResult) throw new Error("expected verbose.md in results")
      // buildSnippetFromChunkText takes first 5 words of the chunk text
      // (title-prefixed body) and appends "..."
      expect(verboseResult.snippet).toBe("Verbose Note This is a...")
    })

    it("truncates keyword snippets to the specified token count", async () => {
      const keywordIndex = createSearchIndex(":memory:")
      keywordIndex.upsertNote(
        withBodyTags({
          filePath: "verbose.md",
          rawContent: "Findmeword opens a line of many more words than the limit allows.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )

      const { results } = await keywordIndex.hybridSearch(
        { query: "findmeword", snippet_tokens: 5 },
        logger,
      )

      expect(results.map(({ path, snippet }) => ({ path, snippet }))).toEqual([
        { path: "verbose.md", snippet: "Findmeword opens a line of..." },
      ])
    })

    it("truncates a vector-only file's snippet to the specified token count", async () => {
      const fileIndex = createSearchIndex(":memory:", createHybridMockEmbedder(), undefined, {
        fileToolsEnabled: true,
      })
      fileIndex.upsertNonMdFile("verbose.txt", 100)
      const sourceVersion = fileIndex.upsertFileContent(
        {
          filePath: "verbose.txt",
          rawContent: "This is a file with many more words than the limit allows.",
          fileStat: testStat(1000),
        },
        logger,
      )
      await fileIndex.embedFileContent({ sourceVersion, filePath: "verbose.txt" }, logger)

      const { results } = await fileIndex.hybridSearch(
        { query: "zzz_no_fts_match", snippet_tokens: 5 },
        logger,
      )

      expect(results.map(({ path, snippet }) => ({ path, snippet }))).toEqual([
        { path: "verbose.txt", snippet: "verbose This is a file..." },
      ])
    })
  })

  describe("reranking", () => {
    const createMockReranker = (scores: number[]) => ({
      rerankPairs: vi.fn().mockResolvedValue(scores),
    })

    it("sets reranked to true when reranker is present and vectors exist", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const mockReranker = createMockReranker([0.9, 0.1])
      const rerankedIndex = createSearchIndex(":memory:", mockEmbedder, mockReranker)
      const noteASourceVersion = rerankedIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      const noteBSourceVersion = rerankedIndex.upsertNote(
        withBodyTags({ filePath: "b.md", rawContent: NOTE_B, fileStat: testStat(2000) }),
        logger,
      )
      await rerankedIndex.embedNote(
        { sourceVersion: noteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )
      await rerankedIndex.embedNote(
        { sourceVersion: noteBSourceVersion, notePath: "b.md", rawContent: NOTE_B },
        logger,
      )

      const { reranked } = await rerankedIndex.hybridSearch({ query: "career goals" }, logger)
      expect(reranked).toBe(true)
    })

    it("cuts a long snippet to 32,768 code points before the reranker reads it", async () => {
      const recordingReranker = {
        rerankPairs: vi.fn((_query: string, documents: readonly string[]) => {
          return Promise.resolve(documents.map(() => 0))
        }),
      }
      const rerankIndex = createSearchIndex(
        ":memory:",
        createHybridMockEmbedder(),
        recordingReranker,
      )
      const noteASourceVersion = rerankIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      await rerankIndex.embedNote(
        { sourceVersion: noteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )
      // Not embedded yet, so the reranker reads its keyword snippet, which keeps
      // the one 50,000-character word whole
      rerankIndex.upsertNote(
        withBodyTags({
          filePath: "long.md",
          rawContent: `findmeword ${"z".repeat(50_000)}`,
          fileStat: testStat(2000),
        }),
        logger,
      )

      const { results, reranked } = await rerankIndex.hybridSearch({ query: "findmeword" }, logger)

      expect(reranked).toBe(true)
      expect(results.map((result) => result.path)).toEqual(["a.md", "long.md"])
      // The snippet's first 32,768 code points stay, so its query match does too
      expect(recordingReranker.rerankPairs).toHaveBeenCalledExactlyOnceWith("findmeword", [
        // The chunk keeps the body's leading newline after the title prefix
        "Career Goals\n\n\nI aspire to build meaningful products and grow as a technical leader.\nMy targets include shipping a major open source project.",
        `findmeword ${"z".repeat(50_000)}`.slice(0, 32_768),
      ])
    })

    it("sets reranked to false on FTS-only fallback", async () => {
      const noEmbedIndex = createSearchIndex(":memory:")
      noEmbedIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )

      const { results, reranked, search_mode } = await noEmbedIndex.hybridSearch(
        { query: "career" },
        logger,
      )
      expect({ paths: results.map((result) => result.path), search_mode, reranked }).toEqual({
        paths: ["a.md"],
        search_mode: "fts",
        reranked: false,
      })
    })

    it("sets reranked to false when embedder exists but no reranker", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const noRerankerIndex = createSearchIndex(":memory:", mockEmbedder)
      const noteASourceVersion = noRerankerIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      await noRerankerIndex.embedNote(
        { sourceVersion: noteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )
      const noteBSourceVersion = noRerankerIndex.upsertNote(
        withBodyTags({ filePath: "b.md", rawContent: NOTE_B, fileStat: testStat(2000) }),
        logger,
      )
      await noRerankerIndex.embedNote(
        { sourceVersion: noteBSourceVersion, notePath: "b.md", rawContent: NOTE_B },
        logger,
      )
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())

      const { results, reranked, search_mode } = await noRerankerIndex.hybridSearch(
        { query: "career goals" },
        logger,
      )
      expect({ paths: results.map((result) => result.path), search_mode, reranked }).toEqual({
        paths: ["a.md", "b.md"],
        search_mode: "hybrid",
        reranked: false,
      })
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it("falls back gracefully when reranker throws", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const failingReranker = {
        rerankPairs: vi.fn().mockRejectedValue(new Error("model failed to load")),
      }
      const failIndex = createSearchIndex(":memory:", mockEmbedder, failingReranker)
      const noteASourceVersion = failIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      const noteBSourceVersion = failIndex.upsertNote(
        withBodyTags({ filePath: "b.md", rawContent: NOTE_B, fileStat: testStat(2000) }),
        logger,
      )
      await failIndex.embedNote(
        { sourceVersion: noteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )
      await failIndex.embedNote(
        { sourceVersion: noteBSourceVersion, notePath: "b.md", rawContent: NOTE_B },
        logger,
      )

      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())
      const { results, reranked } = await failIndex.hybridSearch({ query: "career goals" }, logger)

      expect(reranked).toBe(false)
      expect(results.map((result) => result.path)).toEqual(["a.md", "b.md"])
      expect(warnSpy).toHaveBeenCalledExactlyOnceWith("reranker failed, using RRF-only ordering", {
        error: "[Error]: model failed to load",
      })
    })

    it("calls rerankPairs with query and document texts", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const mockReranker = createMockReranker([0.9, 0.1])
      const rerankIndex = createSearchIndex(":memory:", mockEmbedder, mockReranker)
      const noteASourceVersion = rerankIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      const noteBSourceVersion = rerankIndex.upsertNote(
        withBodyTags({ filePath: "b.md", rawContent: NOTE_B, fileStat: testStat(2000) }),
        logger,
      )
      await rerankIndex.embedNote(
        { sourceVersion: noteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )
      await rerankIndex.embedNote(
        { sourceVersion: noteBSourceVersion, notePath: "b.md", rawContent: NOTE_B },
        logger,
      )

      await rerankIndex.hybridSearch({ query: "career goals" }, logger)

      expect(mockReranker.rerankPairs).toHaveBeenCalledExactlyOnceWith("career goals", [
        "Career Goals\n\n\nI aspire to build meaningful products and grow as a technical leader.\nMy targets include shipping a major open source project.",
        "Project Ideas\n\n\nSome project ideas for the next quarter. Build a CLI tool for vault management.",
      ])
    })

    it("modifies result scores compared to RRF-only ordering", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      // Reranker strongly favors b.md (index 1) over a.md (index 0)
      const mockReranker = createMockReranker([0.1, 0.9])
      const rerankIndex = createSearchIndex(":memory:", mockEmbedder, mockReranker)
      const noteASourceVersion = rerankIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      const noteBSourceVersion = rerankIndex.upsertNote(
        withBodyTags({ filePath: "b.md", rawContent: NOTE_B, fileStat: testStat(2000) }),
        logger,
      )
      await rerankIndex.embedNote(
        { sourceVersion: noteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )
      await rerankIndex.embedNote(
        { sourceVersion: noteBSourceVersion, notePath: "b.md", rawContent: NOTE_B },
        logger,
      )

      // Get RRF-only scores (no reranker)
      const rrfOnlyIndex = createSearchIndex(":memory:", mockEmbedder)
      const rrfOnlyNoteASourceVersion = rrfOnlyIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      const rrfOnlyNoteBSourceVersion = rrfOnlyIndex.upsertNote(
        withBodyTags({ filePath: "b.md", rawContent: NOTE_B, fileStat: testStat(2000) }),
        logger,
      )
      await rrfOnlyIndex.embedNote(
        { sourceVersion: rrfOnlyNoteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )
      await rrfOnlyIndex.embedNote(
        { sourceVersion: rrfOnlyNoteBSourceVersion, notePath: "b.md", rawContent: NOTE_B },
        logger,
      )

      const { results: rrfResults } = await rrfOnlyIndex.hybridSearch(
        { query: "career goals" },
        logger,
      )
      const { results: rerankedResults, reranked } = await rerankIndex.hybridSearch(
        { query: "career goals" },
        logger,
      )

      expect(rrfResults.map(({ path, score }) => ({ path, score }))).toEqual([
        { path: "a.md", score: 0.1328 },
        { path: "b.md", score: 0.03613 },
      ])
      expect({
        reranked,
        results: rerankedResults.map(({ path, score }) => ({ path, score })),
      }).toEqual({
        reranked: true,
        results: [
          { path: "a.md", score: 0.75 },
          { path: "b.md", score: 0.25 },
        ],
      })
    })

    it("orders results whose blended scores tie by path, not by their place before reranking", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      mockEmbedder.embedQuery.mockResolvedValue(seededEmbedding(0))
      // Fused rank 2 has the lowest rerank score, and rank 4 the one that lifts its blend to
      // rank 2's: 0.75 × 0.4039 = 0.5 × 0.6058, to four digits
      const mockReranker = createMockReranker([1, 0, 0, 0.6058])
      const tieIndex = createSearchIndex(":memory:", mockEmbedder, mockReranker)
      const notePathsNearestFirst = ["first.md", "second.md", "third.md", "fourth.md"]
      // A tag would be embedded too, and take a vector meant for a note
      const rawContent = "---\ntitle: Career Goals\n---\n\nPlanning notes.\n"
      for (const [index, notePath] of notePathsNearestFirst.entries()) {
        const sourceVersion = tieIndex.upsertNote(
          withBodyTags({ filePath: notePath, rawContent, fileStat: testStat(1000) }),
          logger,
        )
        const embedding = seededEmbedding(0)
        embedding[1] = index / 10
        mockEmbedder.embedPassage.mockResolvedValueOnce(embedding)
        await tieIndex.embedNote({ sourceVersion, notePath, rawContent }, logger)
      }

      const { results } = await tieIndex.hybridSearch({ query: "zzqq" }, logger)

      expect(results.map(({ path, score }) => ({ path, score }))).toEqual([
        { path: "first.md", score: 1 },
        { path: "fourth.md", score: 0.3029 },
        { path: "second.md", score: 0.3029 },
        { path: "third.md", score: 0.2991 },
      ])
    })

    it("skips reranking when only one result in merged set", async () => {
      const mockEmbedder = createHybridMockEmbedder()
      const mockReranker = createMockReranker([0.9])
      const singleResultIndex = createSearchIndex(":memory:", mockEmbedder, mockReranker)

      // Only index one note so only one result can appear
      const noteASourceVersion = singleResultIndex.upsertNote(
        withBodyTags({ filePath: "a.md", rawContent: NOTE_A, fileStat: testStat(1000) }),
        logger,
      )
      await singleResultIndex.embedNote(
        { sourceVersion: noteASourceVersion, notePath: "a.md", rawContent: NOTE_A },
        logger,
      )

      const { reranked, results } = await singleResultIndex.hybridSearch(
        { query: "career goals" },
        logger,
      )

      expect({ paths: results.map((result) => result.path), reranked }).toEqual({
        paths: ["a.md"],
        reranked: false,
      })
      // One candidate has no order to change, so the reranker is not called
      expect(mockReranker.rerankPairs).not.toHaveBeenCalled()
    })
  })
})

// ── hybridSearch — file content vector search integration ─────

describe("hybridSearch — file content vector search", () => {
  const EMBEDDING_DIMENSIONS = 384

  const createHybridMockEmbedder = () => ({
    ...DEFAULT_MODEL_STUB,
    embedQuery: vi.fn().mockResolvedValue(new Float32Array(EMBEDDING_DIMENSIONS).fill(0.1)),
    embedPassage: vi.fn().mockResolvedValue(new Float32Array(EMBEDDING_DIMENSIONS).fill(0.1)),
    embedPassages: vi
      .fn()
      .mockImplementation((texts: string[]) =>
        Promise.resolve(texts.map(() => new Float32Array(EMBEDDING_DIMENSIONS).fill(0.1))),
      ),
  })

  it("includes file content vector hits in hybrid results", async () => {
    const mockEmbedder = createHybridMockEmbedder()
    const fileIndex = createSearchIndex(":memory:", mockEmbedder, undefined, {
      fileToolsEnabled: true,
    })

    // Seed a note (FTS + vector) and a text file (FTS + vector)
    const careerNoteSourceVersion = fileIndex.upsertNote(
      withBodyTags({
        filePath: "notes/career.md",
        rawContent: "---\ntitle: Career\ntags: [personal]\n---\n\nCareer goals and aspirations.\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    await fileIndex.embedNote(
      {
        sourceVersion: careerNoteSourceVersion,
        notePath: "notes/career.md",
        rawContent: "---\ntitle: Career\ntags: [personal]\n---\n\nCareer goals and aspirations.\n",
      },
      logger,
    )

    fileIndex.upsertNonMdFile("docs/guide.txt", 200)
    const guideFileSourceVersion = fileIndex.upsertFileContent(
      {
        filePath: "docs/guide.txt",
        rawContent: "Comprehensive deployment guide covering infrastructure and monitoring setup.",
        fileStat: testStat(2000, 200),
      },
      logger,
    )
    await fileIndex.embedFileContent(
      { sourceVersion: guideFileSourceVersion, filePath: "docs/guide.txt" },
      logger,
    )

    // Query that matches the text file via FTS ("deployment guide") and both
    // items via vector (all embeddings are identical)
    const { results, search_mode } = await fileIndex.hybridSearch(
      { query: "deployment guide" },
      logger,
    )

    expect(search_mode).toBe("hybrid")
    // Both should appear — guide.txt via FTS+file vector, career.md via note vector
    expect(results.map(({ path, kind, extension }) => ({ path, kind, extension }))).toEqual([
      { path: "docs/guide.txt", kind: "file", extension: ".txt" },
      { path: "notes/career.md", kind: "note", extension: undefined },
    ])
  })

  it("keeps the keyword snippet of a note and a file their vectors found too", async () => {
    const fileIndex = createSearchIndex(":memory:", createHybridMockEmbedder(), undefined, {
      fileToolsEnabled: true,
    })
    const noteVersion = fileIndex.upsertNote(
      withBodyTags({
        filePath: "plan.md",
        rawContent: "Deployment plan.",
        fileStat: testStat(1000),
      }),
      logger,
    )
    await fileIndex.embedNote(
      { sourceVersion: noteVersion, notePath: "plan.md", rawContent: "Deployment plan." },
      logger,
    )
    fileIndex.upsertNonMdFile("guide.txt", 100)
    const fileVersion = fileIndex.upsertFileContent(
      { filePath: "guide.txt", rawContent: "Deployment guide.", fileStat: testStat(1000) },
      logger,
    )
    await fileIndex.embedFileContent({ sourceVersion: fileVersion, filePath: "guide.txt" }, logger)

    const { results } = await fileIndex.hybridSearch({ query: "deployment" }, logger)

    // A snippet cut from a vector chunk would open with the title: "plan Deployment plan."
    expect(results.map(({ path, snippet }) => ({ path, snippet }))).toEqual([
      { path: "plan.md", snippet: "Deployment plan." },
      { path: "guide.txt", snippet: "Deployment guide." },
    ])
  })

  it("file-only vector hit appears with metadata when no FTS match exists", async () => {
    const mockEmbedder = createHybridMockEmbedder()
    const fileIndex = createSearchIndex(":memory:", mockEmbedder, undefined, {
      fileToolsEnabled: true,
    })

    // Seed ONLY a text file with no lexical overlap with the query
    fileIndex.upsertNonMdFile("specs/api-spec.yaml", 300)
    const apiSpecFileSourceVersion = fileIndex.upsertFileContent(
      {
        filePath: "specs/api-spec.yaml",
        rawContent:
          "openapi: 3.0.0\npaths:\n  /accounts:\n    get:\n      summary: List ledger entries",
        fileStat: testStat(3000, 300),
      },
      logger,
    )
    await fileIndex.embedFileContent(
      { sourceVersion: apiSpecFileSourceVersion, filePath: "specs/api-spec.yaml" },
      logger,
    )

    // Query shares no stems with the file content — FTS returns nothing,
    // but the mock embedder returns identical embeddings so KNN matches
    const { results, search_mode } = await fileIndex.hybridSearch(
      { query: "quarterly budget forecast" },
      logger,
    )

    // Exactly one result — the file via vector-only (no FTS match)
    expect(search_mode).toBe("hybrid")
    expect(
      results.map(({ path, kind, extension, folder }) => ({ path, kind, extension, folder })),
    ).toEqual([{ path: "specs/api-spec.yaml", kind: "file", extension: ".yaml", folder: "specs" }])
  })

  it("returns note results when the file content KNN query throws", async () => {
    const knnPoison = installQueryPoison("FROM file_content_vectors")
    const mockEmbedder = createHybridMockEmbedder()
    const fileIndex = createSearchIndex(":memory:", mockEmbedder, undefined, {
      fileToolsEnabled: true,
    })

    const careerNoteSourceVersion = fileIndex.upsertNote(
      withBodyTags({
        filePath: "notes/career.md",
        rawContent: "---\ntitle: Career\n---\n\nCareer goals and aspirations.\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    await fileIndex.embedNote(
      {
        sourceVersion: careerNoteSourceVersion,
        notePath: "notes/career.md",
        rawContent: "---\ntitle: Career\n---\n\nCareer goals and aspirations.\n",
      },
      logger,
    )
    fileIndex.upsertNonMdFile("docs/guide.txt", 200)
    const guideFileSourceVersion = fileIndex.upsertFileContent(
      {
        filePath: "docs/guide.txt",
        rawContent: "Deployment guide covering infrastructure setup.",
        fileStat: testStat(2000, 200),
      },
      logger,
    )
    await fileIndex.embedFileContent(
      { sourceVersion: guideFileSourceVersion, filePath: "docs/guide.txt" },
      logger,
    )

    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    knnPoison.arm()

    const { results } = await fileIndex.hybridSearch({ query: "career goals" }, logger)

    // The file KNN throw is caught (warn logged), the file leg contributes
    // nothing, and note results still come back instead of an error
    expect(warnSpy).toHaveBeenCalledWith("file content vector search failed", {
      error: `[Error]: ${knnPoison.message}`,
    })
    expect(results.map((result) => result.path)).toEqual(["notes/career.md"])
  })

  it.each([
    { label: "global", filters: undefined, sqlFragment: "FROM note_vectors" },
    {
      label: "metadata-scoped",
      filters: { properties: { title: "Career" } },
      sqlFragment: "FROM note_chunks matching_chunk",
    },
  ])(
    "falls back to FTS ordering when the $label note KNN query throws",
    async ({ filters, sqlFragment }) => {
      const knnPoison = installQueryPoison(sqlFragment)
      const mockEmbedder = createHybridMockEmbedder()
      const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

      const careerNoteSourceVersion = hybridIndex.upsertNote(
        withBodyTags({
          filePath: "notes/career.md",
          rawContent: "---\ntitle: Career\n---\n\nCareer goals and aspirations.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      await hybridIndex.embedNote(
        {
          sourceVersion: careerNoteSourceVersion,
          notePath: "notes/career.md",
          rawContent: "---\ntitle: Career\n---\n\nCareer goals and aspirations.\n",
        },
        logger,
      )

      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())
      knnPoison.arm()

      const { results, search_mode } = await hybridIndex.hybridSearch(
        { query: "career goals", filters },
        logger,
      )

      // The note KNN throw is caught (warn logged) and the search degrades to
      // FTS-only ordering instead of propagating the error
      expect(warnSpy).toHaveBeenCalledWith("note vector search failed", {
        error: `[Error]: ${knnPoison.message}`,
      })
      expect(search_mode).toBe("fts")
      expect(results.map((result) => result.path)).toEqual(["notes/career.md"])
    },
  )

  it("applies the folder filter to file-content vector-only hits at segment boundaries", async () => {
    const mockEmbedder = createHybridMockEmbedder()
    const fileIndex = createSearchIndex(":memory:", mockEmbedder, undefined, {
      fileToolsEnabled: true,
    })

    fileIndex.upsertNonMdFile("Docs/inside.txt", 100)
    const insideFileSourceVersion = fileIndex.upsertFileContent(
      {
        filePath: "Docs/inside.txt",
        rawContent: "Weekly operations checklist for the deployment crew.",
        fileStat: testStat(1000, 100),
      },
      logger,
    )
    await fileIndex.embedFileContent(
      { sourceVersion: insideFileSourceVersion, filePath: "Docs/inside.txt" },
      logger,
    )

    // "Docs2" starts with "Docs" as a bare string — only a segment-boundary
    // check (folder + "/") keeps it out of a "Docs" filter
    fileIndex.upsertNonMdFile("Docs2/outside.txt", 100)
    const outsideFileSourceVersion = fileIndex.upsertFileContent(
      {
        filePath: "Docs2/outside.txt",
        rawContent: "Weekly operations checklist for the deployment crew.",
        fileStat: testStat(1000, 100),
      },
      logger,
    )
    await fileIndex.embedFileContent(
      { sourceVersion: outsideFileSourceVersion, filePath: "Docs2/outside.txt" },
      logger,
    )

    // No lexical overlap with the seeded content — both files can only
    // surface through the vector leg (identical mock embeddings), so the
    // folder filter on vector-only hits is the behavior under test
    const { results } = await fileIndex.hybridSearch(
      { query: "quarterly budget forecast", filters: { folder: "Docs" } },
      logger,
    )

    expect(results.map((result) => result.path)).toEqual(["Docs/inside.txt"])
  })

  it("matches the folder filter case-insensitively for file-content vector-only hits", async () => {
    const mockEmbedder = createHybridMockEmbedder()
    const fileIndex = createSearchIndex(":memory:", mockEmbedder, undefined, {
      fileToolsEnabled: true,
    })

    fileIndex.upsertNonMdFile("Docs/inside.txt", 100)
    const insideFileSourceVersion = fileIndex.upsertFileContent(
      {
        filePath: "Docs/inside.txt",
        rawContent: "Weekly operations checklist for the deployment crew.",
        fileStat: testStat(1000, 100),
      },
      logger,
    )
    await fileIndex.embedFileContent(
      { sourceVersion: insideFileSourceVersion, filePath: "Docs/inside.txt" },
      logger,
    )

    // An equally close file outside the folder proves the filter is applied
    // at all — without it, "folder ignored" and "folder matched" look alike
    fileIndex.upsertNonMdFile("Archive/outside.txt", 100)
    const outsideFileSourceVersion = fileIndex.upsertFileContent(
      {
        filePath: "Archive/outside.txt",
        rawContent: "Weekly operations checklist for the deployment crew.",
        fileStat: testStat(1000, 100),
      },
      logger,
    )
    await fileIndex.embedFileContent(
      { sourceVersion: outsideFileSourceVersion, filePath: "Archive/outside.txt" },
      logger,
    )

    // Vector-only hit (no lexical overlap) + a folder filter that differs
    // only by case — must pass, as it would on the SQL LIKE leg
    const { results } = await fileIndex.hybridSearch(
      { query: "quarterly budget forecast", filters: { folder: "docs" } },
      logger,
    )

    expect(results.map((result) => result.path)).toEqual(["Docs/inside.txt"])
  })

  it.each([
    { label: "keyword and vector", query: "tagged content" },
    { label: "vector-only", query: "zzqq" },
  ])("excludes $label file hits when note-specific filters are active", async ({ query }) => {
    const mockEmbedder = createHybridMockEmbedder()
    const fileIndex = createSearchIndex(":memory:", mockEmbedder, undefined, {
      fileToolsEnabled: true,
    })

    const taggedNoteSourceVersion = fileIndex.upsertNote(
      withBodyTags({
        filePath: "notes/tagged.md",
        rawContent: "---\ntitle: Tagged\ntags: [important]\n---\n\nTagged content here.\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    await fileIndex.embedNote(
      {
        sourceVersion: taggedNoteSourceVersion,
        notePath: "notes/tagged.md",
        rawContent: "---\ntitle: Tagged\ntags: [important]\n---\n\nTagged content here.\n",
      },
      logger,
    )

    fileIndex.upsertNonMdFile("data/report.csv", 100)
    const reportFileSourceVersion = fileIndex.upsertFileContent(
      {
        filePath: "data/report.csv",
        rawContent: "tagged content in a file",
        fileStat: testStat(2000, 100),
      },
      logger,
    )
    await fileIndex.embedFileContent(
      { sourceVersion: reportFileSourceVersion, filePath: "data/report.csv" },
      logger,
    )

    // Tag filter is note-specific — file content (FTS and vector) should be excluded
    const { results } = await fileIndex.hybridSearch(
      { query, filters: { tags: ["important"] } },
      logger,
    )

    // Exactly the tagged note — the file is excluded from both the FTS and
    // vector legs, and nothing else was seeded
    expect(results.map((result) => result.path)).toEqual(["notes/tagged.md"])
  })

  it.each([
    { label: "keyword and vector", query: "tagged content" },
    { label: "vector-only", query: "zzqq" },
  ])("keeps $label file results when every note-specific filter is empty", async ({ query }) => {
    const mockEmbedder = createHybridMockEmbedder()
    const fileIndex = createSearchIndex(":memory:", mockEmbedder, undefined, {
      fileToolsEnabled: true,
    })

    const taggedNoteSourceVersion = fileIndex.upsertNote(
      withBodyTags({
        filePath: "notes/tagged.md",
        rawContent: "---\ntitle: Tagged\ntags: [important]\n---\n\nTagged content here.\n",
        fileStat: testStat(1000),
      }),
      logger,
    )
    await fileIndex.embedNote(
      {
        sourceVersion: taggedNoteSourceVersion,
        notePath: "notes/tagged.md",
        rawContent: "---\ntitle: Tagged\ntags: [important]\n---\n\nTagged content here.\n",
      },
      logger,
    )

    fileIndex.upsertNonMdFile("data/report.csv", 100)
    const reportFileSourceVersion = fileIndex.upsertFileContent(
      {
        filePath: "data/report.csv",
        rawContent: "tagged content in a file",
        fileStat: testStat(2000, 100),
      },
      logger,
    )
    await fileIndex.embedFileContent(
      { sourceVersion: reportFileSourceVersion, filePath: "data/report.csv" },
      logger,
    )

    // Empty collections constrain nothing in the note leg, so the file
    // must stay in the merged results exactly as with no filters at all.
    const { results } = await fileIndex.hybridSearch(
      {
        query,
        filters: { tags: [], related: [], properties: {}, created: {}, modified: {} },
      },
      logger,
    )

    expect(results.map((result) => result.path).toSorted()).toEqual([
      "data/report.csv",
      "notes/tagged.md",
    ])
  })
})

// ── hybridSearch — file content FTS folder filter ─────────────

describe("hybridSearch — file content FTS folder filter", () => {
  /** Seeds one indexed text file with the given content. */
  const seedTextFile = (
    fileIndex: ReturnType<typeof createSearchIndex>,
    filePath: string,
    rawContent: string,
  ): void => {
    fileIndex.upsertNonMdFile(filePath, rawContent.length)
    fileIndex.upsertFileContent(
      { filePath, rawContent, fileStat: testStat(1000, rawContent.length) },
      logger,
    )
  }

  it("returns in-folder files that rank below the vault-wide candidate window", async () => {
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })

    // The short out-of-folder matches outrank the one in-folder match (bm25
    // favors short documents), so a folder filter applied after the SQL LIMIT
    // would never see the in-folder file.
    for (let fileNumber = 1; fileNumber <= DECOYS_PAST_EVERY_LEG; fileNumber++) {
      seedTextFile(fileIndex, `Archive/outside-${fileNumber}.txt`, "deployment notes")
    }
    seedTextFile(
      fileIndex,
      "Docs/inside.txt",
      "A much longer runbook that mentions the deployment exactly once among many other unrelated operational words about logging, backups, rotation, and alerts.",
    )

    const { results, search_mode } = await fileIndex.hybridSearch(
      { query: "deployment", filters: { folder: "Docs" }, limit: 1 },
      logger,
    )

    expect(search_mode).toBe("fts")
    expect(results.map((result) => result.path)).toEqual(["Docs/inside.txt"])
  })

  it("applies the folder filter to file-content FTS hits at segment boundaries", async () => {
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })

    seedTextFile(fileIndex, "Docs/inside.txt", "deployment notes")
    // "Docs2" starts with "Docs" as a bare string — only a segment-boundary
    // pattern ("Docs/%") keeps it out of a "Docs" filter
    seedTextFile(fileIndex, "Docs2/outside.txt", "deployment notes")

    const { results } = await fileIndex.hybridSearch(
      { query: "deployment", filters: { folder: "Docs" } },
      logger,
    )

    expect(results.map((result) => result.path)).toEqual(["Docs/inside.txt"])
  })

  it("treats LIKE wildcards in the folder name as literal characters", async () => {
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })

    seedTextFile(fileIndex, "Pro_ects/inside.txt", "deployment notes")
    // Without escaping, LIKE 'Pro_ects/%' would also match this file — the
    // "_" wildcard matches the "j" in "Projects".
    seedTextFile(fileIndex, "Projects/outside.txt", "deployment notes")

    const { results } = await fileIndex.hybridSearch(
      { query: "deployment", filters: { folder: "Pro_ects" } },
      logger,
    )

    expect(results.map((result) => result.path)).toEqual(["Pro_ects/inside.txt"])
  })
})

// ── hybridSearch — folder-scoped vector candidate window ──────

describe("hybridSearch — folder-scoped vector candidate window", () => {
  const EMBEDDING_DIMENSIONS = 384

  /** Content-keyed embeddings: text mentioning "inside" lands on one axis,
   *  everything else (including the query) on another — so every out-of-
   *  folder item sits at distance 0 from the query and the in-folder item
   *  is the furthest candidate. */
  const createContentKeyedEmbedder = () => {
    const axisFor = (text: string): Float32Array => {
      const embedding = new Float32Array(EMBEDDING_DIMENSIONS).fill(0)
      embedding[text.includes("inside") ? 1 : 0] = 1.0
      return embedding
    }
    return {
      ...DEFAULT_MODEL_STUB,
      embedQuery: vi.fn().mockImplementation((text: string) => Promise.resolve(axisFor(text))),
      embedPassage: vi.fn().mockImplementation((text: string) => Promise.resolve(axisFor(text))),
      embedPassages: vi
        .fn()
        .mockImplementation((texts: string[]) => Promise.resolve(texts.map(axisFor))),
    }
  }

  it("returns an in-folder note that ranks below the vault-wide KNN window", async () => {
    const mockEmbedder = createContentKeyedEmbedder()
    const hybridIndex = createSearchIndex(":memory:", mockEmbedder)

    // The out-of-folder notes at distance 0 fill every row a vault-wide KNN
    // returns; the only Work/ note is the furthest.
    for (let noteNumber = 1; noteNumber <= DECOYS_PAST_EVERY_LEG; noteNumber++) {
      const notePath = `Archive/outside-${noteNumber}.md`
      const rawContent = `# Outside ${noteNumber}\n\nUnrelated archive material.\n`
      const sourceVersion = hybridIndex.upsertNote(
        withBodyTags({ filePath: notePath, rawContent, fileStat: testStat(1000) }),
        logger,
      )
      await hybridIndex.embedNote({ sourceVersion, notePath, rawContent }, logger)
    }
    const insideContent = "# Inside\n\nThe one note that lives inside Work.\n"
    const insideNoteSourceVersion = hybridIndex.upsertNote(
      withBodyTags({
        filePath: "Work/inside.md",
        rawContent: insideContent,
        fileStat: testStat(1000),
      }),
      logger,
    )
    await hybridIndex.embedNote(
      {
        sourceVersion: insideNoteSourceVersion,
        notePath: "Work/inside.md",
        rawContent: insideContent,
      },
      logger,
    )

    // No lexical overlap with anything seeded — vector legs only
    const { results, search_mode } = await hybridIndex.hybridSearch(
      { query: "zzqq", filters: { folder: "Work" }, limit: 1 },
      logger,
    )

    expect(search_mode).toBe("hybrid")
    expect(results.map((result) => result.path)).toEqual(["Work/inside.md"])
  })

  it("returns an in-folder file that ranks below the vault-wide KNN window", async () => {
    const mockEmbedder = createContentKeyedEmbedder()
    const fileIndex = createSearchIndex(":memory:", mockEmbedder, undefined, {
      fileToolsEnabled: true,
    })

    for (let fileNumber = 1; fileNumber <= DECOYS_PAST_EVERY_LEG; fileNumber++) {
      const filePath = `Archive/outside-${fileNumber}.txt`
      fileIndex.upsertNonMdFile(filePath, 100)
      const sourceVersion = fileIndex.upsertFileContent(
        {
          filePath,
          rawContent: "Unrelated archive material.",
          fileStat: testStat(1000, 100),
        },
        logger,
      )
      await fileIndex.embedFileContent({ sourceVersion, filePath }, logger)
    }
    fileIndex.upsertNonMdFile("Docs/inside.txt", 100)
    const insideFileSourceVersion = fileIndex.upsertFileContent(
      {
        filePath: "Docs/inside.txt",
        rawContent: "The one file that lives inside Docs.",
        fileStat: testStat(1000, 100),
      },
      logger,
    )
    await fileIndex.embedFileContent(
      { sourceVersion: insideFileSourceVersion, filePath: "Docs/inside.txt" },
      logger,
    )

    const { results, search_mode } = await fileIndex.hybridSearch(
      { query: "zzqq", filters: { folder: "Docs" }, limit: 1 },
      logger,
    )

    expect(search_mode).toBe("hybrid")
    expect(results.map((result) => result.path)).toEqual(["Docs/inside.txt"])
  })
})

describe("hybridSearch — ranking tuning", () => {
  const EMBEDDING_DIMENSIONS = 384

  /** Uniform-embedding mock — every text embeds identically, so vector
   *  legs contribute rank without favoring any one item. */
  const createHybridMockEmbedder = () => ({
    ...DEFAULT_MODEL_STUB,
    embedQuery: vi.fn().mockResolvedValue(new Float32Array(EMBEDDING_DIMENSIONS).fill(0.1)),
    embedPassage: vi.fn().mockResolvedValue(new Float32Array(EMBEDDING_DIMENSIONS).fill(0.1)),
    embedPassages: vi.fn().mockImplementation((texts: string[]) => {
      return Promise.resolve(texts.map(() => new Float32Array(EMBEDDING_DIMENSIONS).fill(0.1)))
    }),
  })

  const NOTE_CONTENT =
    "---\ntitle: Career\ntags: [personal]\n---\n\nCareer goals and aspirations.\n"
  const FILE_CONTENT =
    "Comprehensive deployment guide covering infrastructure and monitoring setup."

  /** Seeds one embedded note (no lexical overlap with "deployment guide")
   *  and one embedded text file (lexical + vector match) — the pollution
   *  shape, where the file earns two leg ranks and the note only its
   *  vector leg. */
  const seedNoteAndFile = async (index: ReturnType<typeof createSearchIndex>): Promise<void> => {
    const careerNoteSourceVersion = index.upsertNote(
      withBodyTags({
        filePath: "notes/career.md",
        rawContent: NOTE_CONTENT,
        fileStat: testStat(1000),
      }),
      logger,
    )
    await index.embedNote(
      {
        sourceVersion: careerNoteSourceVersion,
        notePath: "notes/career.md",
        rawContent: NOTE_CONTENT,
      },
      logger,
    )
    index.upsertNonMdFile("docs/guide.txt", 200)
    const guideFileSourceVersion = index.upsertFileContent(
      {
        filePath: "docs/guide.txt",
        rawContent: FILE_CONTENT,
        fileStat: testStat(2000, 200),
      },
      logger,
    )
    await index.embedFileContent(
      { sourceVersion: guideFileSourceVersion, filePath: "docs/guide.txt" },
      logger,
    )
  }

  it("file-leg weight demotes a two-leg file hit below a note-vector hit", async () => {
    // Full weight pinned explicitly — the shipped default is below 1.
    const unweightedIndex = createSearchIndex(":memory:", createHybridMockEmbedder(), undefined, {
      fileToolsEnabled: true,
      ranking: { fileLegWeight: 1 },
    })
    await seedNoteAndFile(unweightedIndex)
    const weightedIndex = createSearchIndex(":memory:", createHybridMockEmbedder(), undefined, {
      fileToolsEnabled: true,
      ranking: { fileLegWeight: 0.2 },
    })
    await seedNoteAndFile(weightedIndex)

    // The control run shows the file's two leg ranks beating the note's
    // one at full weight.
    const unweighted = await unweightedIndex.hybridSearch({ query: "deployment guide" }, logger)
    expect(unweighted.results.map((result) => result.path)).toEqual([
      "docs/guide.txt",
      "notes/career.md",
    ])

    // At 0.2 the file's contribution (2 × 0.0664 × 0.2) drops below the
    // note's single full-weight leg (0.0664) — the order flips.
    const weighted = await weightedIndex.hybridSearch({ query: "deployment guide" }, logger)
    expect(weighted.results.map((result) => result.path)).toEqual([
      "notes/career.md",
      "docs/guide.txt",
    ])
  })

  it("fallback fusion without vectors applies the file-leg weight", async () => {
    const seedFallbackCorpus = (index: ReturnType<typeof createSearchIndex>): void => {
      index.upsertNote(
        withBodyTags({
          filePath: "decoy.md",
          rawContent: "---\ntitle: Decoy\n---\n\nDeployment deployment deployment runbook.\n",
          fileStat: testStat(1000),
        }),
        logger,
      )
      index.upsertNote(
        withBodyTags({
          filePath: "target.md",
          rawContent: "---\ntitle: Target\n---\n\nDeployment checklist.\n",
          fileStat: testStat(1100),
        }),
        logger,
      )
      index.upsertNonMdFile("docs/guide.txt", 200)
      index.upsertFileContent(
        {
          filePath: "docs/guide.txt",
          rawContent: FILE_CONTENT,
          fileStat: testStat(2000, 200),
        },
        logger,
      )
    }

    // No embedder — hybridSearch takes the FTS-only fallback fusion path.
    // Full weight pinned explicitly — the shipped default is below 1.
    const unweightedIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
      ranking: { fileLegWeight: 1 },
    })
    seedFallbackCorpus(unweightedIndex)
    const weightedIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
      ranking: { fileLegWeight: 0.4 },
    })
    seedFallbackCorpus(weightedIndex)

    // In the control run the file's rank-1 leg score ties the decoy's and
    // beats target.md's rank-2 score, so it sits second (path tie-breaker).
    const unweighted = await unweightedIndex.hybridSearch({ query: "deployment" }, logger)
    expect(unweighted.search_mode).toBe("fts")
    expect(unweighted.results.map((result) => result.path)).toEqual([
      "decoy.md",
      "docs/guide.txt",
      "target.md",
    ])

    // Weighted, the same file hit (0.0664 × 0.4) drops below target.md's
    // rank-2 note score (0.0361) — the fallback path must apply the
    // weight; the eval harness never exercises this path.
    const weighted = await weightedIndex.hybridSearch({ query: "deployment" }, logger)
    expect(weighted.search_mode).toBe("fts")
    expect(weighted.results.map((result) => result.path)).toEqual([
      "decoy.md",
      "target.md",
      "docs/guide.txt",
    ])
  })

  it("file-leg weight 0 excludes file results instead of surfacing them at score 0", async () => {
    const zeroWeightIndex = createSearchIndex(":memory:", createHybridMockEmbedder(), undefined, {
      fileToolsEnabled: true,
      ranking: { fileLegWeight: 0 },
    })
    await seedNoteAndFile(zeroWeightIndex)

    // The file matches "deployment guide" on both file legs, but at weight 0
    // the legs are skipped entirely — RRF would otherwise emit the file at
    // score 0 and it would fill the candidate window.
    const zeroWeighted = await zeroWeightIndex.hybridSearch({ query: "deployment guide" }, logger)
    expect(zeroWeighted.results.map((result) => result.path)).toEqual(["notes/career.md"])
  })

  it("fallback fusion at file-leg weight 0 returns notes only", async () => {
    // No embedder — hybridSearch takes the FTS-only fallback path.
    const zeroWeightIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
      ranking: { fileLegWeight: 0 },
    })
    zeroWeightIndex.upsertNote(
      withBodyTags({
        filePath: "target.md",
        rawContent: "---\ntitle: Target\n---\n\nDeployment checklist.\n",
        fileStat: testStat(1100),
      }),
      logger,
    )
    zeroWeightIndex.upsertNonMdFile("docs/guide.txt", 200)
    zeroWeightIndex.upsertFileContent(
      {
        filePath: "docs/guide.txt",
        rawContent: FILE_CONTENT,
        fileStat: testStat(2000, 200),
      },
      logger,
    )

    const zeroWeighted = await zeroWeightIndex.hybridSearch({ query: "deployment" }, logger)
    expect(zeroWeighted.search_mode).toBe("fts")
    expect(zeroWeighted.results.map((result) => result.path)).toEqual(["target.md"])
  })

  it("prefixes reranker document text for file results when rerankKindPrefix is set", async () => {
    const capturingReranker = {
      rerankPairs: vi.fn().mockImplementation((_query: string, documents: string[]) => {
        return Promise.resolve(documents.map(() => 0))
      }),
    }
    const prefixIndex = createSearchIndex(
      ":memory:",
      createHybridMockEmbedder(),
      capturingReranker,
      {
        fileToolsEnabled: true,
        ranking: { rerankKindPrefix: true },
      },
    )
    await seedNoteAndFile(prefixIndex)

    await prefixIndex.hybridSearch({ query: "deployment guide" }, logger)

    expect(capturingReranker.rerankPairs).toHaveBeenCalledTimes(1)
    expect(capturingReranker.rerankPairs).toHaveBeenCalledWith("deployment guide", [
      `File: guide\n\n${FILE_CONTENT}`,
      // The chunk keeps the body's leading newline after the title prefix.
      "Career\n\n\nCareer goals and aspirations.",
    ])
  })

  it("gives the reranker a name-only file's title, since its snippet is empty", async () => {
    const capturingReranker = {
      rerankPairs: vi.fn((_query: string, documents: readonly string[]) => {
        return Promise.resolve(documents.map(() => 0))
      }),
    }
    const nameIndex = createSearchIndex(":memory:", createHybridMockEmbedder(), capturingReranker, {
      fileToolsEnabled: true,
    })
    await seedNoteAndFile(nameIndex)
    nameIndex.upsertNonMdFile("docs/deployment-guide.png", 300)
    nameIndex.upsertFileNameOnly(
      { filePath: "docs/deployment-guide.png", fileStat: testStat(3000, 300) },
      logger,
    )

    const { results } = await nameIndex.hybridSearch({ query: "deployment guide" }, logger)

    const resultPaths = results.map((result) => result.path)
    expect(resultPaths.toSorted()).toEqual([
      "docs/deployment-guide.png",
      "docs/guide.txt",
      "notes/career.md",
    ])
    const documentByPath: Readonly<Record<string, string>> = {
      "docs/deployment-guide.png": "deployment-guide",
      "docs/guide.txt": `guide\n\n${FILE_CONTENT}`,
      // The chunk keeps the body's leading newline after the title prefix.
      "notes/career.md": "Career\n\n\nCareer goals and aspirations.",
    }
    expect(capturingReranker.rerankPairs).toHaveBeenCalledExactlyOnceWith(
      "deployment guide",
      resultPaths.map((path) => documentByPath[path]),
    )
  })

  it("cuts a file result's prefixed document to 32,768 code points before the reranker reads it", async () => {
    const capturingReranker = {
      rerankPairs: vi.fn((_query: string, documents: readonly string[]) => {
        return Promise.resolve(documents.map(() => 0))
      }),
    }
    const prefixIndex = createSearchIndex(
      ":memory:",
      createHybridMockEmbedder(),
      capturingReranker,
      {
        fileToolsEnabled: true,
        ranking: { rerankKindPrefix: true },
      },
    )
    const careerNoteSourceVersion = prefixIndex.upsertNote(
      withBodyTags({
        filePath: "notes/career.md",
        rawContent: NOTE_CONTENT,
        fileStat: testStat(1000),
      }),
      logger,
    )
    await prefixIndex.embedNote(
      {
        sourceVersion: careerNoteSourceVersion,
        notePath: "notes/career.md",
        rawContent: NOTE_CONTENT,
      },
      logger,
    )
    // The file is not embedded, so the reranker reads its keyword snippet,
    // which keeps the one 50,000-character word whole
    const longFileContent = `findmeword ${"z".repeat(50_000)}`
    prefixIndex.upsertNonMdFile("docs/long.txt", longFileContent.length)
    prefixIndex.upsertFileContent(
      {
        filePath: "docs/long.txt",
        rawContent: longFileContent,
        fileStat: testStat(2000, longFileContent.length),
      },
      logger,
    )

    await prefixIndex.hybridSearch({ query: "findmeword" }, logger)

    // The text is ASCII, so slice cuts it by code points. The label counts
    // toward the limit, so the text is cut after the label is added
    expect(capturingReranker.rerankPairs).toHaveBeenCalledExactlyOnceWith("findmeword", [
      "Career\n\n\nCareer goals and aspirations.",
      `File: ${longFileContent}`.slice(0, 32_768),
    ])
  })

  it.each([
    { label: ".pdf", filePath: "docs/report.pdf", title: "report" },
    { label: "uppercase .PDF", filePath: "docs/Report.PDF", title: "Report" },
  ])("uses 'PDF file' kind label for $label file results", async ({ filePath, title }) => {
    const pdfContent = "quarterly earnings report for fiscal year"
    const capturingReranker = {
      rerankPairs: vi.fn().mockImplementation((_query: string, documents: string[]) => {
        return Promise.resolve(documents.map(() => 0))
      }),
    }
    const index = createSearchIndex(":memory:", createHybridMockEmbedder(), capturingReranker, {
      fileToolsEnabled: true,
      ranking: { rerankKindPrefix: true },
    })
    // Seed a note so the reranker fires (needs >= 2 candidates)
    const careerNoteSourceVersion = index.upsertNote(
      withBodyTags({
        filePath: "notes/career.md",
        rawContent: NOTE_CONTENT,
        fileStat: testStat(500),
      }),
      logger,
    )
    await index.embedNote(
      {
        sourceVersion: careerNoteSourceVersion,
        notePath: "notes/career.md",
        rawContent: NOTE_CONTENT,
      },
      logger,
    )
    index.upsertNonMdFile(filePath, 100)
    const reportFileSourceVersion = index.upsertFileContent(
      {
        filePath,
        rawContent: pdfContent,
        fileStat: testStat(1000, 100),
      },
      logger,
    )
    await index.embedFileContent({ sourceVersion: reportFileSourceVersion, filePath }, logger)

    await index.hybridSearch({ query: "quarterly earnings" }, logger)

    expect(capturingReranker.rerankPairs).toHaveBeenCalledTimes(1)
    expect(capturingReranker.rerankPairs).toHaveBeenCalledWith("quarterly earnings", [
      `PDF file: ${title}\n\n${pdfContent}`,
      "Career\n\n\nCareer goals and aspirations.",
    ])
  })

  it("uses 'Canvas file' kind label for .canvas file results", async () => {
    const canvasJson = JSON.stringify({
      nodes: [
        {
          id: "t1",
          type: "text",
          x: 0,
          y: 0,
          width: 200,
          height: 100,
          text: "Infrastructure overview with deployment topology",
        },
      ],
      edges: [],
    })
    const capturingReranker = {
      rerankPairs: vi.fn().mockImplementation((_query: string, documents: string[]) => {
        return Promise.resolve(documents.map(() => 0))
      }),
    }
    const index = createSearchIndex(":memory:", createHybridMockEmbedder(), capturingReranker, {
      fileToolsEnabled: true,
      ranking: { rerankKindPrefix: true },
    })
    // Seed a note so the reranker fires (needs >= 2 candidates)
    const careerNoteSourceVersion = index.upsertNote(
      withBodyTags({
        filePath: "notes/career.md",
        rawContent: NOTE_CONTENT,
        fileStat: testStat(500),
      }),
      logger,
    )
    await index.embedNote(
      {
        sourceVersion: careerNoteSourceVersion,
        notePath: "notes/career.md",
        rawContent: NOTE_CONTENT,
      },
      logger,
    )
    index.upsertNonMdFile("Diagrams/infra.canvas", 300)
    const infraFileSourceVersion = index.upsertFileContent(
      {
        filePath: "Diagrams/infra.canvas",
        rawContent: canvasJson,
        fileStat: testStat(2000, 300),
      },
      logger,
    )
    await index.embedFileContent(
      { sourceVersion: infraFileSourceVersion, filePath: "Diagrams/infra.canvas" },
      logger,
    )

    await index.hybridSearch({ query: "infrastructure deployment topology" }, logger)

    expect(capturingReranker.rerankPairs).toHaveBeenCalledTimes(1)
    expect(capturingReranker.rerankPairs).toHaveBeenCalledWith(
      "infrastructure deployment topology",
      [
        "Canvas file: infra\n\nCanvas: 1 node, 0 edges\n\n[text]\nInfrastructure overview with deployment topology",
        "Career\n\n\nCareer goals and aspirations.",
      ],
    )
  })

  it("leaves reranker document text unprefixed by default", async () => {
    const capturingReranker = {
      rerankPairs: vi.fn().mockImplementation((_query: string, documents: string[]) => {
        return Promise.resolve(documents.map(() => 0))
      }),
    }
    const defaultIndex = createSearchIndex(
      ":memory:",
      createHybridMockEmbedder(),
      capturingReranker,
      {
        fileToolsEnabled: true,
      },
    )
    await seedNoteAndFile(defaultIndex)

    await defaultIndex.hybridSearch({ query: "deployment guide" }, logger)

    expect(capturingReranker.rerankPairs).toHaveBeenCalledTimes(1)
    expect(capturingReranker.rerankPairs).toHaveBeenCalledWith("deployment guide", [
      `guide\n\n${FILE_CONTENT}`,
      "Career\n\n\nCareer goals and aspirations.",
    ])
  })
})

describe("hybridSearch — files found only in their deep parts", () => {
  const EMBEDDING_DIMENSIONS = 384

  /** ASCII filler of exactly the given number of bytes, with no word a test searches for. */
  const filler = (bytes: number): string => "x ".repeat(bytes / 2)

  /** A deep-only file: its search row holds filler only, and its first deep part one line. */
  const DEEP_FILE_TEXT = `${filler(102_400)}\nzqticket thresholdword line\n`

  /** Records each call of the prepared statement whose SQL contains the fragment, keeping the
   *  real statement's results. Installed before createSearchIndex, which prepares its
   *  statements at factory scope. */
  const recordStatementCalls = (sqlFragment: string, method: "all" | "get") => {
    const calls: unknown[][] = []
    const realPrepare: (this: Database.Database, source: string) => Database.Statement =
      Database.prototype.prepare
    const prepareSpy = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
      this: Database.Database,
      source: string,
    ) {
      const statement = realPrepare.call(this, source)

      if (!source.includes(sqlFragment)) return statement

      const recordCalls = <Result>(realMethod: (...queryParams: unknown[]) => Result) => {
        return (...queryParams: unknown[]): Result => {
          calls.push(queryParams)
          return realMethod(...queryParams)
        }
      }

      if (method === "all") statement.all = recordCalls(statement.all.bind(statement))
      if (method === "get") statement.get = recordCalls(statement.get.bind(statement))
      return statement
    })
    onTestFinished(() => prepareSpy.mockRestore())
    return calls
  }

  /** An embedder giving every text the same vector, so every embedded file is a vector hit.
   *  beforeQueryEmbedding runs while the search waits for the query's vector. */
  const createSameVectorEmbedder = (beforeQueryEmbedding: () => void = () => {}) => ({
    ...DEFAULT_MODEL_STUB,
    embedQuery: vi.fn(() => {
      beforeQueryEmbedding()
      return Promise.resolve(new Float32Array(EMBEDDING_DIMENSIONS).fill(0.1))
    }),
    embedPassage: vi.fn().mockResolvedValue(new Float32Array(EMBEDDING_DIMENSIONS).fill(0.1)),
    embedPassages: vi
      .fn()
      .mockImplementation((texts: string[]) =>
        Promise.resolve(texts.map(() => new Float32Array(EMBEDDING_DIMENSIONS).fill(0.1))),
      ),
  })

  const createRecordingReranker = () => ({
    rerankPairs: vi.fn((_query: string, documents: readonly string[]) => {
      return Promise.resolve(documents.map(() => 0))
    }),
  })

  const upsertAndEmbedFile = async (
    fileIndex: SearchIndex,
    filePath: string,
    text: string,
  ): Promise<void> => {
    fileIndex.upsertNonMdFile(filePath, text.length)
    const sourceVersion = fileIndex.upsertFileContent(
      { filePath, rawContent: text, fileStat: testStat(1000, text.length) },
      logger,
    )
    await fileIndex.embedFileContent({ sourceVersion, filePath }, logger)
  }

  it("skips the deep search when any file's search row matches", async () => {
    const deepSearchCalls = recordStatementCalls("WITH matched_parts", "all")
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })
    fileIndex.upsertNonMdFile("row.csv", 100)
    fileIndex.upsertFileContent(
      { filePath: "row.csv", rawContent: "fillword row", fileStat: testStat(1000) },
      logger,
    )
    fileIndex.upsertNonMdFile("deep.csv", 200_000)
    fileIndex.upsertFileContent(
      {
        filePath: "deep.csv",
        rawContent: `${filler(102_400)}\nfillword\n`,
        fileStat: testStat(1000),
      },
      logger,
    )

    const { results } = await fileIndex.hybridSearch({ query: "fillword" }, logger)

    expect(results.map((result) => result.path)).toEqual(["row.csv"])
    expect(deepSearchCalls).toEqual([])
  })

  it("runs the deep search once when no file's search row matches", async () => {
    const deepSearchCalls = recordStatementCalls("WITH matched_parts", "all")
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })
    fileIndex.upsertNonMdFile("deep.csv", 200_000)
    fileIndex.upsertFileContent(
      {
        filePath: "deep.csv",
        rawContent: `${filler(102_400)}\nfillword\n`,
        fileStat: testStat(1000),
      },
      logger,
    )

    const { results } = await fileIndex.hybridSearch({ query: "fillword" }, logger)

    expect(results.map((result) => result.path)).toEqual(["deep.csv"])
    expect(deepSearchCalls).toHaveLength(1)
  })

  it("runs the deep search when only a note matches, and returns the note and the deep file", async () => {
    const deepSearchCalls = recordStatementCalls("WITH matched_parts", "all")
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })
    fileIndex.upsertNote(
      withBodyTags({ filePath: "note.md", rawContent: "fillword note", fileStat: testStat(1000) }),
      logger,
    )
    fileIndex.upsertNonMdFile("deep.csv", 200_000)
    fileIndex.upsertFileContent(
      {
        filePath: "deep.csv",
        rawContent: `${filler(102_400)}\nfillword\n`,
        fileStat: testStat(1000),
      },
      logger,
    )

    const { results } = await fileIndex.hybridSearch({ query: "fillword" }, logger)

    expect(results.map((result) => result.path)).toEqual(["note.md", "deep.csv"])
    expect(deepSearchCalls).toHaveLength(1)
  })

  it("searches deep parts inside the folder filter when only a file outside it matches in its search row", async () => {
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })
    fileIndex.upsertNonMdFile("b/row.csv", 100)
    fileIndex.upsertFileContent(
      { filePath: "b/row.csv", rawContent: "fillword row", fileStat: testStat(1000) },
      logger,
    )
    fileIndex.upsertNonMdFile("a/deep.csv", 200_000)
    fileIndex.upsertFileContent(
      {
        filePath: "a/deep.csv",
        rawContent: `${filler(102_400)}\nfillword\n`,
        fileStat: testStat(1000),
      },
      logger,
    )

    const unfiltered = await fileIndex.hybridSearch({ query: "fillword" }, logger)
    const inFolder = await fileIndex.hybridSearch(
      { query: "fillword", filters: { folder: "a" } },
      logger,
    )

    // Unfiltered, b/row.csv's search row answers the query, so the deep search does not run
    expect(unfiltered.results.map((result) => result.path)).toEqual(["b/row.csv"])
    expect(inFolder.results.map((result) => result.path)).toEqual(["a/deep.csv"])
  })

  it("gives the reranker a deep-only file's title and a 64-word snippet of its matched part, even with a vector hit", async () => {
    const reranker = createRecordingReranker()
    const fileIndex = createSearchIndex(":memory:", createSameVectorEmbedder(), reranker, {
      fileToolsEnabled: true,
    })
    await upsertAndEmbedFile(fileIndex, "alpha.csv", "unrelated text with a vector hit")
    await upsertAndEmbedFile(fileIndex, "deep.csv", DEEP_FILE_TEXT)

    const { results, reranked } = await fileIndex.hybridSearch({ query: "zqticket" }, logger)

    expect(reranked).toBe(true)
    expect(results.map((result) => result.path)).toEqual(["deep.csv", "alpha.csv"])
    // alpha.csv is found by its vectors only, so it keeps its vector chunk. Its path sorts
    // first, so it holds a place in the file-vector window, where every chunk ties
    expect(reranker.rerankPairs).toHaveBeenCalledExactlyOnceWith("zqticket", [
      // FTS5 returns a short part whole, line breaks included
      "deep\n\nzqticket thresholdword line\n",
      "alpha\n\nunrelated text with a vector hit",
    ])
  })

  it("gives the reranker the same deep-part text whatever snippet length the caller asks for", async () => {
    const reranker = createRecordingReranker()
    const fileIndex = createSearchIndex(":memory:", createSameVectorEmbedder(), reranker, {
      fileToolsEnabled: true,
    })
    await upsertAndEmbedFile(fileIndex, "alpha.csv", "unrelated text with a vector hit")
    await upsertAndEmbedFile(fileIndex, "deep.csv", DEEP_FILE_TEXT)

    await fileIndex.hybridSearch({ query: "zqticket", snippet_tokens: 1 }, logger)

    expect(reranker.rerankPairs).toHaveBeenCalledExactlyOnceWith("zqticket", [
      // FTS5 returns a short part whole, line breaks included
      "deep\n\nzqticket thresholdword line\n",
      "alpha\n\nunrelated text with a vector hit",
    ])
  })

  it("reads the 64-word snippet only for deep-only files among the rerank candidates", async () => {
    const rerankSnippetCalls = recordStatementCalls("64) AS snippet", "get")
    const fileIndex = createSearchIndex(
      ":memory:",
      createSameVectorEmbedder(),
      createRecordingReranker(),
      { fileToolsEnabled: true },
    )
    await upsertAndEmbedFile(fileIndex, "alpha.csv", "unrelated text with a vector hit")
    await upsertAndEmbedFile(fileIndex, "deep.csv", DEEP_FILE_TEXT)

    await fileIndex.hybridSearch({ query: "zqticket" }, logger)

    expect(rerankSnippetCalls).toHaveLength(1)
  })

  it("sees all of a write that lands while the query is embedded", async () => {
    const reranker = createRecordingReranker()
    const replaceDeepFile = { run: () => {} }
    const fileIndex = createSearchIndex(
      ":memory:",
      createSameVectorEmbedder(() => replaceDeepFile.run()),
      reranker,
      { fileToolsEnabled: true },
    )
    await upsertAndEmbedFile(fileIndex, "alpha.csv", "unrelated text with a vector hit")
    // Without vectors, so the reranker's text comes from the part or the row the write replaces
    fileIndex.upsertFileContent(
      { filePath: "deep.csv", rawContent: DEEP_FILE_TEXT, fileStat: testStat(1000) },
      logger,
    )
    replaceDeepFile.run = () => {
      fileIndex.upsertFileContent(
        { filePath: "deep.csv", rawContent: "zqticket replaced", fileStat: testStat(2000) },
        logger,
      )
    }

    const { results } = await fileIndex.hybridSearch({ query: "zqticket" }, logger)

    // Each file is found by one leg, so their scores tie and sort by path
    expect(results.map(({ path, snippet }) => ({ path, snippet }))).toEqual([
      { path: "alpha.csv", snippet: "alpha unrelated text with a vector hit" },
      { path: "deep.csv", snippet: "zqticket replaced" },
    ])
    expect(reranker.rerankPairs).toHaveBeenCalledExactlyOnceWith("zqticket", [
      "alpha\n\nunrelated text with a vector hit",
      "zqticket replaced",
    ])
  })

  it("sees none of a write that lands after the index was read", async () => {
    const replaceDeepFile = { run: () => {} }
    const reranker = {
      rerankPairs: vi.fn((_query: string, documents: readonly string[]) => {
        replaceDeepFile.run()
        return Promise.resolve(documents.map(() => 0))
      }),
    }
    const fileIndex = createSearchIndex(":memory:", createSameVectorEmbedder(), reranker, {
      fileToolsEnabled: true,
    })
    await upsertAndEmbedFile(fileIndex, "alpha.csv", "unrelated text with a vector hit")
    fileIndex.upsertFileContent(
      { filePath: "deep.csv", rawContent: DEEP_FILE_TEXT, fileStat: testStat(1000) },
      logger,
    )
    replaceDeepFile.run = () => {
      fileIndex.upsertFileContent(
        { filePath: "deep.csv", rawContent: "zqticket replaced", fileStat: testStat(2000) },
        logger,
      )
    }

    const duringWrite = await fileIndex.hybridSearch({ query: "zqticket" }, logger)
    const afterWrite = await fileIndex.hybridSearch({ query: "zqticket" }, logger)

    const deepFileSnippets = [duringWrite, afterWrite].map(({ results }) => {
      return results.find((result) => result.path === "deep.csv")?.snippet
    })
    expect(deepFileSnippets).toEqual(["\nzqticket thresholdword line\n", "zqticket replaced"])
  })

  it("returns the fused order without reranking when reading the reranker's texts fails", async () => {
    const poison = installQueryPoison("64) AS snippet")
    const reranker = createRecordingReranker()
    const fileIndex = createSearchIndex(":memory:", createSameVectorEmbedder(), reranker, {
      fileToolsEnabled: true,
    })
    await upsertAndEmbedFile(fileIndex, "alpha.csv", "unrelated text with a vector hit")
    await upsertAndEmbedFile(fileIndex, "deep.csv", DEEP_FILE_TEXT)
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    const reranked = await fileIndex.hybridSearch({ query: "zqticket" }, logger)
    expect(reranked.reranked).toBe(true)
    reranker.rerankPairs.mockClear()
    poison.arm()
    const fused = await fileIndex.hybridSearch({ query: "zqticket" }, logger)

    expect({ ...fused, results: fused.results.map((result) => result.path) }).toEqual({
      results: ["deep.csv", "alpha.csv"],
      search_mode: "hybrid",
      reranked: false,
    })
    expect(reranker.rerankPairs).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      "reading reranker texts failed, using RRF-only ordering",
      { error: `[Error]: ${poison.message}` },
    )
  })

  it("returns the keyword results when a vector scan fails in a way that ends the read transaction", async () => {
    // SQLite rolls a transaction back by itself on a disk error or when memory runs out
    const poison = installQueryPoison("FROM file_content_vectors fv", (db) => db.exec("ROLLBACK"))
    const fileIndex = createSearchIndex(":memory:", createSameVectorEmbedder(), undefined, {
      fileToolsEnabled: true,
    })
    await upsertAndEmbedFile(fileIndex, "deep.csv", DEEP_FILE_TEXT)
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())
    poison.arm()

    const failedScan = await fileIndex.hybridSearch({ query: "zqticket" }, logger)

    expect({ ...failedScan, results: failedScan.results.map((result) => result.path) }).toEqual({
      results: ["deep.csv"],
      search_mode: "fts",
      reranked: false,
    })
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("file content vector search failed", {
      error: `[Error]: ${poison.message}`,
    })
  })

  it("logs one line with what each leg found and how long each stage took", async () => {
    const fileIndex = createSearchIndex(
      ":memory:",
      createSameVectorEmbedder(),
      createRecordingReranker(),
      { fileToolsEnabled: true },
    )
    const noteText = "zqticket note"
    const sourceVersion = fileIndex.upsertNote(
      withBodyTags({ filePath: "note.md", rawContent: noteText, fileStat: testStat(1000) }),
      logger,
    )
    await fileIndex.embedNote({ sourceVersion, notePath: "note.md", rawContent: noteText }, logger)
    await upsertAndEmbedFile(fileIndex, "alpha.csv", "unrelated text with a vector hit")
    fileIndex.upsertFileContent(
      { filePath: "deep.csv", rawContent: DEEP_FILE_TEXT, fileStat: testStat(1000) },
      logger,
    )
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())

    await fileIndex.hybridSearch({ query: "zqticket", limit: 2 }, logger)

    const anyDuration = expect.any(Number)
    expect(infoSpy).toHaveBeenCalledExactlyOnceWith("hybrid search", {
      query: "zqticket",
      searchMode: "hybrid",
      reranked: true,
      ftsResults: 1,
      vectorChunks: 1,
      vectorHits: 1,
      fileContentResults: 1,
      fileContentVectorChunks: 1,
      fileContentVectorHits: 1,
      mergedResults: 3,
      returnedResults: 2,
      embedMs: anyDuration,
      queueMs: 0,
      noteKeywordMs: anyDuration,
      fileKeywordMs: anyDuration,
      noteVectorMs: anyDuration,
      fileVectorMs: anyDuration,
      fusionMs: anyDuration,
      rerankTextMs: anyDuration,
      rerankMs: anyDuration,
    })
  })
})

describe("hybridSearch — limits below the ranking minimum", () => {
  const QUERY = "zzledger"

  /** The query's vector turned by the given angle, so a wider angle is a farther note. */
  const embeddingAtAngle = (radians: number): Float32Array => {
    const embedding = new Float32Array(384).fill(0)
    embedding[0] = Math.cos(radians)
    embedding[1] = Math.sin(radians)
    return embedding
  }

  type RerankPairs = (query: string, documents: readonly string[]) => Promise<number[]>

  /** Scores the ledger file far above every note. */
  const preferLedger: RerankPairs = async (_query, documents) => {
    return documents.map((document) => (document.includes(QUERY) ? 10 : 0))
  }

  /** Seven notes found only by their vectors, nearest first, and one file found only by its
   *  keyword. Fusion puts the file fourth, because a file's keyword match counts at half weight. */
  const createLedgerIndex = async (rerankPairs?: RerankPairs): Promise<SearchIndex> => {
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedQuery: vi.fn().mockResolvedValue(embeddingAtAngle(0)),
      embedPassage: vi.fn(),
      embedPassages: vi.fn(),
    }
    const index = createSearchIndex(
      ":memory:",
      embedder,
      rerankPairs ? { rerankPairs } : undefined,
      { fileToolsEnabled: true },
    )
    for (let noteNumber = 1; noteNumber <= 7; noteNumber++) {
      const notePath = `near-${noteNumber}.md`
      const rawContent = `Planning note ${noteNumber}.\n`
      const sourceVersion = index.upsertNote(
        withBodyTags({ filePath: notePath, rawContent, fileStat: testStat(1000) }),
        logger,
      )
      embedder.embedPassage.mockResolvedValueOnce(embeddingAtAngle(noteNumber / 10))
      await index.embedNote({ sourceVersion, notePath, rawContent }, logger)
    }
    index.upsertNonMdFile("ledger.csv", 20)
    index.upsertFileContent(
      { filePath: "ledger.csv", rawContent: `${QUERY} total`, fileStat: testStat(1000, 20) },
      logger,
    )
    return index
  }

  it.each([{ limit: 1 }, { limit: 2 }, { limit: 3 }, { limit: 4 }])(
    "returns the first results of a limit-5 search at limit $limit",
    async ({ limit }) => {
      const index = await createLedgerIndex(preferLedger)

      const atFive = await index.hybridSearch({ query: QUERY, limit: 5 }, logger)
      const atSmallLimit = await index.hybridSearch({ query: QUERY, limit }, logger)

      expect(atFive.results.map((result) => result.path)).toEqual([
        "near-1.md",
        "ledger.csv",
        "near-2.md",
        "near-3.md",
        "near-4.md",
      ])
      expect(atSmallLimit).toEqual({
        results: atFive.results.slice(0, limit),
        search_mode: "hybrid",
        reranked: true,
      })
    },
  )

  it("returns the first results of a limit-5 search at limit 4 when only keywords can match", async () => {
    const index = createSearchIndex(":memory:", undefined, undefined, { fileToolsEnabled: true })
    for (const notePath of ["note-a.md", "note-b.md", "note-c.md"]) {
      index.upsertNote(
        withBodyTags({
          filePath: notePath,
          rawContent: `${QUERY} entry\n`,
          fileStat: testStat(1000),
        }),
        logger,
      )
    }
    for (const filePath of ["file-a.txt", "file-b.txt"]) {
      index.upsertNonMdFile(filePath, 20)
      index.upsertFileContent(
        { filePath, rawContent: `${QUERY} total`, fileStat: testStat(1000, 20) },
        logger,
      )
    }

    const atFive = await index.hybridSearch({ query: QUERY, limit: 5 }, logger)
    const atFour = await index.hybridSearch({ query: QUERY, limit: 4 }, logger)

    expect(atFive.results.map((result) => result.path)).toEqual([
      "note-a.md",
      "note-b.md",
      "note-c.md",
      "file-a.txt",
      "file-b.txt",
    ])
    expect(atFour).toEqual({
      results: atFive.results.slice(0, 4),
      search_mode: "fts",
      reranked: false,
    })
  })

  it("counts a note's fifteenth place by meaning beside its keyword match at limit 1", async () => {
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedQuery: vi.fn().mockResolvedValue(embeddingAtAngle(0)),
      embedPassage: vi.fn(),
      embedPassages: vi.fn(),
    }
    const index = createSearchIndex(":memory:", embedder)
    const nearerNotes = Array.from({ length: 14 }, (_, noteNumber) => ({
      notePath: `near-${noteNumber}.md`,
      rawContent: "Planning note.\n",
    }))
    const notesNearestFirst = [
      ...nearerNotes,
      { notePath: "wanted.md", rawContent: `${QUERY} entry\n` },
    ]
    for (const [place, { notePath, rawContent }] of notesNearestFirst.entries()) {
      const sourceVersion = index.upsertNote(
        withBodyTags({ filePath: notePath, rawContent, fileStat: testStat(1000) }),
        logger,
      )
      embedder.embedPassage.mockResolvedValueOnce(embeddingAtAngle((place + 1) / 100))
      await index.embedNote({ sourceVersion, notePath, rawContent }, logger)
    }

    const { results } = await index.hybridSearch({ query: QUERY, limit: 1 }, logger)

    // First by keyword alone scores 0.06639, a tie with near-0.md that the path order gives to
    // near-0.md. Fifteenth by meaning adds 1 / 75.
    expect(results.map(({ path, score }) => ({ path, score }))).toEqual([
      { path: "wanted.md", score: 0.07973 },
    ])
  })

  it("gives the reranker five candidates at limit 1", async () => {
    const rerankPairs = vi.fn(preferLedger)
    const index = await createLedgerIndex(rerankPairs)

    await index.hybridSearch({ query: QUERY, limit: 1 }, logger)

    expect(rerankPairs).toHaveBeenCalledExactlyOnceWith(QUERY, [
      "near-1\n\nPlanning note 1.",
      "near-2\n\nPlanning note 2.",
      "near-3\n\nPlanning note 3.",
      "zzledger total",
      "near-4\n\nPlanning note 4.",
    ])
  })

  it("gives the reranker as many candidates as a limit above five asks for", async () => {
    const rerankPairs = vi.fn(preferLedger)
    const index = await createLedgerIndex(rerankPairs)

    await index.hybridSearch({ query: QUERY, limit: 6 }, logger)

    expect(rerankPairs).toHaveBeenCalledExactlyOnceWith(QUERY, [
      "near-1\n\nPlanning note 1.",
      "near-2\n\nPlanning note 2.",
      "near-3\n\nPlanning note 3.",
      "zzledger total",
      "near-4\n\nPlanning note 4.",
      "near-5\n\nPlanning note 5.",
    ])
  })

  it.each([
    { label: "is off", rerankPairs: undefined, failuresPerSearch: 0 },
    {
      label: "fails",
      rerankPairs: () => Promise.reject(new Error("model not loaded")),
      failuresPerSearch: 1,
    },
  ])(
    "returns the first two of the fused results at limit 2 when the reranker $label",
    async ({ rerankPairs, failuresPerSearch }) => {
      const index = await createLedgerIndex(rerankPairs)
      const atFive = await index.hybridSearch({ query: QUERY, limit: 5 }, logger)
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())

      const atTwo = await index.hybridSearch({ query: QUERY, limit: 2 }, logger)

      // A failed reranker logs one warning, so the failing case proves the search called it
      expect(warnSpy).toHaveBeenCalledTimes(failuresPerSearch)
      expect(atFive.results.map((result) => result.path)).toEqual([
        "near-1.md",
        "near-2.md",
        "near-3.md",
        "ledger.csv",
        "near-4.md",
      ])
      expect(atTwo).toEqual({
        results: atFive.results.slice(0, 2),
        search_mode: "hybrid",
        reranked: false,
      })
    },
  )
})

describe("hybridSearch — vectors of a path the index has no row for", () => {
  /** An index over a vault folder on disk where every text gets the same vector, so vector hits
   *  tie and sort by path. */
  const createVaultIndex = async () => {
    const directory = await mkdtemp(join(tmpdir(), "hybrid-rowless-vectors-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const vaultPath = join(directory, "vault")
    await mkdir(vaultPath)
    const databasePath = join(directory, "index.db")
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedQuery: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.1)),
      embedPassage: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.1)),
      embedPassages: vi.fn(),
    }
    const index = createSearchIndex(databasePath, embedder, undefined, { fileToolsEnabled: true })
    const rebuild = () => {
      return index.rebuildFromVault(
        {
          leadsToServerFolder: () => false,
          vaultPath,
          bodyTagParser: inProcessBodyTagParser,
          pdfExtractor: unusedPdfExtractor,
          maxFileBytes: 1000,
        },
        logger,
      )
    }
    return { vaultPath, databasePath, embedder, index, rebuild }
  }

  it("leaves out a deleted file whose vectors the embedding pass has not removed yet", async () => {
    const { vaultPath, embedder, index, rebuild } = await createVaultIndex()
    await mkdir(join(vaultPath, "docs"))
    await writeFile(join(vaultPath, "docs/gone.txt"), "Planning text.")
    await writeFile(join(vaultPath, "docs/kept.txt"), "Planning text.")
    await writeFile(join(vaultPath, "note.md"), "First version.")
    const firstRebuild = await rebuild()
    await firstRebuild.embedding
    await rm(join(vaultPath, "docs/gone.txt"))
    await writeFile(join(vaultPath, "note.md"), "Second version.")

    // The pass removes deleted files' vectors after it embeds the notes, so holding the changed
    // note's vector keeps gone.txt's
    const heldVector = Promise.withResolvers<Float32Array>()
    embedder.embedPassage.mockReturnValueOnce(heldVector.promise)
    const secondRebuild = await rebuild()
    onTestFinished(async () => {
      heldVector.resolve(new Float32Array(384).fill(0.1))
      await secondRebuild.embedding
    })

    const { results } = await index.hybridSearch(
      { query: "zzqq", filters: { folder: "docs" } },
      logger,
    )

    // kept.txt scores as the second file, so gone.txt's vector still matched, in first place
    expect(results.map(({ path, score }) => ({ path, score }))).toEqual([
      { path: "docs/kept.txt", score: 0.01806 },
    ])
  })

  it("leaves out a note that a rebuild failed to index, though its vectors stay", async () => {
    const { vaultPath, databasePath, index, rebuild } = await createVaultIndex()
    await writeFile(join(vaultPath, "failed.md"), "Planning note.")
    await writeFile(join(vaultPath, "kept.md"), "Planning note.")
    const firstRebuild = await rebuild()
    await firstRebuild.embedding
    const database = new Database(databasePath)
    onTestFinished(() => {
      database.close()
    })
    database.exec(`
      CREATE TRIGGER reject_note BEFORE INSERT ON notes
      WHEN NEW.path = 'failed.md'
      BEGIN
        SELECT RAISE(ABORT, 'controlled note write failure');
      END;
    `)
    const secondRebuild = await rebuild()
    await secondRebuild.embedding

    const { results } = await index.hybridSearch({ query: "zzqq" }, logger)

    // kept.md scores as the second note, so failed.md's vector still matched, in first place
    expect(results.map(({ path, score }) => ({ path, score }))).toEqual([
      { path: "kept.md", score: 0.03613 },
    ])
  })
})

describe("createSearchIndex's createRetrieve", () => {
  it.each([
    {
      label: "every feature on",
      embedder: { ...DEFAULT_MODEL_STUB, embedPassage: vi.fn(), embedPassages: vi.fn() },
      options: { fileToolsEnabled: true, ranking: { fileLegWeight: 0.25 } },
      expectedSettings: {
        fileToolsEnabled: true,
        embeddingEnabled: true,
        ranking: { fileLegWeight: 0.25 },
      },
    },
    {
      label: "every feature off",
      embedder: undefined,
      options: { fileToolsEnabled: false },
      expectedSettings: { fileToolsEnabled: false, embeddingEnabled: false, ranking: undefined },
    },
  ])("gets the index's own settings, with $label", ({ embedder, options, expectedSettings }) => {
    const createRetrieve = vi.fn(() => vi.fn())

    createSearchIndex(":memory:", embedder, undefined, { ...options, createRetrieve })

    expect(createRetrieve).toHaveBeenCalledExactlyOnceWith(expectedSettings)
  })
})
