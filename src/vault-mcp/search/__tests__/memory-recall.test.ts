import { describe, it, expect, vi, onTestFinished } from "vitest"
import { DateTime } from "luxon"
vi.mock("sqlite-vec", { spy: true })
import { createSearchIndex } from "../search-index.js"
import { sigmoid, type Reranker } from "../reranker.js"
import { logger } from "../../../logger.js"
import { withBodyTags } from "./body-tag-test-helpers.js"
import { DEFAULT_MODEL_STUB } from "./helpers/default-model-stub.js"

const DIMENSIONS = 384

/** One-hot embedding — entries/queries sharing a seed have cosine distance
 *  0 to each other and 1 to every other seed. */
const seededEmbedding = (seed: number): Float32Array => {
  const embedding = new Float32Array(DIMENSIONS).fill(0)
  embedding[seed % DIMENSIONS] = 1.0
  return embedding
}

/** Topic seed by content: the pacing/recovery topic shares one dimension
 *  (so drifted phrasings are semantic neighbors), testing gets another, and
 *  everything else lands orthogonal to both. "testing" is checked FIRST so a
 *  testing entry that mentions pacing words stays on the testing dimension —
 *  the lexical-hit-with-distant-vector case needs that separation. */
const topicSeedFor = (text: string): number => {
  const lowered = text.toLowerCase()

  if (lowered.includes("testing")) return 2
  if (
    lowered.includes("pacing") ||
    lowered.includes("recovery") ||
    lowered.includes("sustainable")
  ) {
    return 1
  }
  return 3
}

/** Content-aware mock embedder — same topic → identical vector. */
const createTopicMockEmbedder = () => ({
  ...DEFAULT_MODEL_STUB,
  embedQuery: vi
    .fn()
    .mockImplementation((text: string) => Promise.resolve(seededEmbedding(topicSeedFor(text)))),
  embedPassage: vi
    .fn()
    .mockImplementation((text: string) => Promise.resolve(seededEmbedding(topicSeedFor(text)))),
  embedPassages: vi
    .fn()
    .mockImplementation((texts: string[]) =>
      Promise.resolve(texts.map((text) => seededEmbedding(topicSeedFor(text)))),
    ),
})

/** Mock cross-encoder: for an on-topic query, on-topic documents get a
 *  strongly positive logit and the "walk" entry sits above the adaptive
 *  floor; everything else — including every document under an off-topic
 *  query — is confidently irrelevant. */
const createTopicMockReranker = (): Reranker => ({
  rerankPairs: vi.fn().mockImplementation((query: string, documents: string[]) => {
    const loweredQuery = query.toLowerCase()
    const queryIsOnTopic = loweredQuery.includes("pacing") || loweredQuery.includes("recovery")
    return Promise.resolve(
      documents.map((document) => {
        if (!queryIsOnTopic) return -8
        const lowered = document.toLowerCase()

        if (lowered.includes("walk")) return -1 // sigmoid ≈ 0.27 — kept, least relevant
        const documentIsOnTopic =
          lowered.includes("pacing") ||
          lowered.includes("recovery") ||
          lowered.includes("rest blocks")
        return documentIsOnTopic ? 6 : -8 // -8: sigmoid ≈ 0.0003 — dropped
      }),
    )
  }),
})

/** Fresh index with the given memory files upserted and embedded. */
const createRecallIndex = async (options?: {
  reranker?: Reranker | undefined
  withEmbedder?: boolean
  files?: Record<string, string>
}) => {
  const embedder = (options?.withEmbedder ?? true) ? createTopicMockEmbedder() : undefined
  const index = createSearchIndex(":memory:", embedder, options?.reranker, {
    memoryDir: "About Me",
  })
  const files = options?.files ?? DEFAULT_FILES
  for (const [fileName, content] of Object.entries(files)) {
    const filePath = `About Me/${fileName}.md`
    const sourceVersion = index.upsertNote(
      withBodyTags({ filePath, rawContent: content, fileStat: { mtimeMs: 1000, size: 100 } }),
      logger,
    )
    await index.embedNote({ sourceVersion, notePath: filePath, rawContent: content }, logger)
  }
  return index
}

const OPINIONS_FIXTURE = `# Opinions

## Working style (newest first)

- **2026-07-02**: Pacing beats crunch; protect the recovery window.
- **2026-06-20**: Sustainable rhythm means rest blocks between sprints.

## Code patterns (newest first)

- **2026-05-07**: Table-driven testing keeps specs readable.
`

const ROUTINES_FIXTURE = `# Routines

## Daily rhythm (newest first)

- **2026-07-10**: Recovery walk every afternoon keeps pacing sane.
`

const DEFAULT_FILES = {
  Opinions: OPINIONS_FIXTURE,
  Routines: ROUTINES_FIXTURE,
}

const REST_BLOCKS_ENTRY = {
  file: "Opinions",
  section: "Working style (newest first)",
  date: "2026-06-20",
  text: "- **2026-06-20**: Sustainable rhythm means rest blocks between sprints.",
}

const CRUNCH_ENTRY = {
  file: "Opinions",
  section: "Working style (newest first)",
  date: "2026-07-02",
  text: "- **2026-07-02**: Pacing beats crunch; protect the recovery window.",
}

const TESTING_ENTRY = {
  file: "Opinions",
  section: "Code patterns (newest first)",
  date: "2026-05-07",
  text: "- **2026-05-07**: Table-driven testing keeps specs readable.",
}

const WALK_ENTRY = {
  file: "Routines",
  section: "Daily rhythm (newest first)",
  date: "2026-07-10",
  text: "- **2026-07-10**: Recovery walk every afternoon keeps pacing sane.",
}

const PACKAGING_FILES = {
  Opinions: `# Opinions

## Working style (newest first)

- **2026-07-02**: Pacing beats crunch; protect the recovery window.

## Logistics (newest first)

- **2026-03-01**: Sustainable packaging chosen for the move.
`,
}

describe("memoryRecall", () => {
  it("returns a semantic-only match that shares no query keywords", async () => {
    const index = await createRecallIndex()
    // "rest blocks between sprints" phrases the topic with no stem overlap
    // with the query — FTS cannot match it, only the vector leg can.
    const result = await index.memoryRecall({ query: "pacing recovery" }, logger)
    expect(result).toEqual({
      entries: [REST_BLOCKS_ENTRY, CRUNCH_ENTRY, WALK_ENTRY],
      total: 3,
      truncated: false,
      search_mode: "hybrid",
      reranked: false,
    })
  })

  it("keeps a lexical hit whose vector is distant from the query", async () => {
    const index = await createRecallIndex({
      files: {
        Opinions: `# Opinions

## Working style (newest first)

- **2026-07-02**: Pacing beats crunch; protect the recovery window.

## Code patterns (newest first)

- **2026-05-07**: Mutation testing proves pacing of recovery in test suites.
`,
      },
    })
    // The testing entry embeds on the testing topic (distance 1 from the
    // query, far outside best + 0.15) but matches both query words lexically
    // — the FTS-unconditional rule must keep it.
    const { entries } = await index.memoryRecall({ query: "pacing recovery" }, logger)
    expect(entries.map((entry) => entry.date)).toEqual(["2026-05-07", "2026-07-02"])
  })

  it("returns the evidence set ascending by date across files", async () => {
    const index = await createRecallIndex()
    const { entries } = await index.memoryRecall({ query: "pacing recovery" }, logger)
    // Files store newest-first; output must read oldest-first, cross-file.
    expect(entries.map((entry) => [entry.date, entry.file])).toEqual([
      ["2026-06-20", "Opinions"],
      ["2026-07-02", "Opinions"],
      ["2026-07-10", "Routines"],
    ])
  })

  it("orders same-date entries by file then document position", async () => {
    const index = await createRecallIndex({
      files: {
        Zeta: `# Zeta

## Topic (newest first)

- **2026-06-01**: Recovery pacing note in Zeta.
`,
        Alpha: `# Alpha

## Topic (newest first)

- **2026-06-01**: Recovery pacing note two in Alpha.
- **2026-06-01**: Recovery pacing note one in Alpha.
`,
      },
    })
    const { entries } = await index.memoryRecall({ query: "pacing recovery" }, logger)
    expect(entries.map((entry) => [entry.file, entry.text.includes("note one")])).toEqual([
      ["Alpha", false],
      ["Alpha", true],
      ["Zeta", false],
    ])
  })

  it("drops candidates below the cross-encoder probability floor", async () => {
    const index = await createRecallIndex({
      reranker: createTopicMockReranker(),
      files: PACKAGING_FILES,
    })
    // "Sustainable packaging" is a semantic neighbor (same topic seed via
    // "sustainable") and no lexical hit — exactly the plausible-but-wrong
    // candidate only cross-attention can reject (mock logit -8).
    const result = await index.memoryRecall({ query: "pacing recovery" }, logger)
    expect(result).toEqual({
      entries: [CRUNCH_ENTRY],
      total: 1,
      truncated: false,
      search_mode: "hybrid",
      reranked: true,
    })
  })

  it("falls back to the distance-margin cut when the reranker throws", async () => {
    const throwingReranker: Reranker = {
      rerankPairs: vi.fn().mockRejectedValue(new Error("model load failed")),
    }
    const index = await createRecallIndex({
      reranker: throwingReranker,
      files: PACKAGING_FILES,
    })
    const result = await index.memoryRecall({ query: "pacing recovery" }, logger)
    // The margin cut keeps the semantic neighbor the reranker would have
    // dropped — proof the fallback path ran, not a silently-empty rerank.
    expect(result).toEqual({
      entries: [
        {
          file: "Opinions",
          section: "Logistics (newest first)",
          date: "2026-03-01",
          text: "- **2026-03-01**: Sustainable packaging chosen for the move.",
        },
        CRUNCH_ENTRY,
      ],
      total: 2,
      truncated: false,
      search_mode: "hybrid",
      reranked: false,
    })
  })

  it("cuts a long entry to 32,768 code points before the embedder and the reranker read it", async () => {
    const embedder = createTopicMockEmbedder()
    const reranker = createTopicMockReranker()
    const index = createSearchIndex(":memory:", embedder, reranker, { memoryDir: "About Me" })
    // ASCII text, so each UTF-16 unit is one code point and slice cuts by code points
    const rawContent = `# Opinions\n\n## Working style (newest first)\n\n- **2026-07-02**: Pacing ${"recovery ".repeat(5_000)}\n`
    const sourceVersion = index.upsertNote(
      withBodyTags({
        filePath: "About Me/Opinions.md",
        rawContent,
        fileStat: { mtimeMs: 1000, size: rawContent.length },
      }),
      logger,
    )
    await index.embedNote({ sourceVersion, notePath: "About Me/Opinions.md", rawContent }, logger)

    const { entries } = await index.memoryRecall({ query: "pacing recovery" }, logger)

    // The recalled entry keeps its full text; only the models' copy is cut
    const entryText = `- **2026-07-02**: Pacing ${"recovery ".repeat(5_000)}`
    expect(entries).toEqual([
      {
        file: "Opinions",
        section: "Working style (newest first)",
        date: "2026-07-02",
        text: entryText,
      },
    ])
    const fullModelText = `Opinions > Working style (newest first)\n${entryText}`
    expect(embedder.embedPassages).toHaveBeenCalledTimes(1)
    expect(embedder.embedPassages).toHaveBeenCalledWith([fullModelText.slice(0, 32_768)])
    expect(reranker.rerankPairs).toHaveBeenCalledTimes(1)
    expect(reranker.rerankPairs).toHaveBeenCalledWith("pacing recovery", [
      fullModelText.slice(0, 32_768),
    ])
  })

  it("truncates the least-relevant entries first and reports the full total", async () => {
    const index = await createRecallIndex({
      reranker: createTopicMockReranker(),
    })
    // Mock logits: crunch/blocks entries score 6; the walk entry scores -1 —
    // kept by the cut (sigmoid ≈ 0.27) but least relevant, so limit: 2
    // drops it even though it is the NEWEST entry — truncation follows
    // relevance, never a date end.
    const result = await index.memoryRecall({ query: "pacing recovery", limit: 2 }, logger)
    expect(result).toEqual({
      entries: [REST_BLOCKS_ENTRY, CRUNCH_ENTRY],
      total: 3,
      truncated: true,
      search_mode: "hybrid",
      reranked: true,
    })
  })

  it("restricts recall to one file when file is given", async () => {
    const index = await createRecallIndex()
    // Both files contain matches — the filter must exclude, not just include.
    const { entries } = await index.memoryRecall(
      { query: "pacing recovery", file: "Routines" },
      logger,
    )
    expect(entries.map((entry) => [entry.file, entry.date])).toEqual([["Routines", "2026-07-10"]])
  })

  it("finds a file's semantic-only entry beyond 201 closer entries in another file", async () => {
    const selectedEmbedding = new Float32Array(DIMENSIONS)
    selectedEmbedding[1] = Math.sqrt(0.99)
    selectedEmbedding[2] = 0.1
    const embeddingForText = (text: string): Float32Array => {
      return text.includes("Rest blocks") ? selectedEmbedding : seededEmbedding(1)
    }
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedQuery: async (text: string): Promise<Float32Array> => embeddingForText(text),
      embedPassage: async (text: string): Promise<Float32Array> => embeddingForText(text),
      embedPassages: async (texts: readonly string[]): Promise<Float32Array[]> => {
        return texts.map(embeddingForText)
      },
    }
    // All 201 decoys are closer than the selected entry, more than the 200 rows a vault-wide
    // search fetches.
    const decoyEntries = Array.from(
      { length: 201 },
      (_, entryNumber) => `- **2026-07-02**: Sustainable rhythm number ${entryNumber}.`,
    ).join("\n")
    const selectedEntry = "- **2026-06-20**: Rest blocks between sprints."
    const files = {
      Selected: `## Working style\n\n${selectedEntry}\n`,
      Other: `## Working style\n\n${decoyEntries}\n`,
    }
    const index = createSearchIndex(":memory:", embedder, undefined, { memoryDir: "About Me" })
    for (const [fileName, content] of Object.entries(files)) {
      const filePath = `About Me/${fileName}.md`
      const sourceVersion = index.upsertNote(
        withBodyTags({ filePath, rawContent: content, fileStat: { mtimeMs: 1000, size: 100 } }),
        logger,
      )
      await index.embedNote({ sourceVersion, notePath: filePath, rawContent: content }, logger)
    }

    const lexicalOnlyIndex = await createRecallIndex({ withEmbedder: false, files })
    const query = { query: "pacing recovery", file: "Selected", limit: 1 }
    expect(await lexicalOnlyIndex.memoryRecall(query, logger)).toEqual({
      entries: [],
      total: 0,
      truncated: false,
      search_mode: "fts",
      reranked: false,
    })
    expect(await index.memoryRecall(query, logger)).toEqual({
      entries: [
        { file: "Selected", section: "Working style", date: "2026-06-20", text: selectedEntry },
      ],
      total: 1,
      truncated: false,
      search_mode: "hybrid",
      reranked: false,
    })
  })

  it("keeps the complete unfiltered result when file is omitted", async () => {
    const index = await createRecallIndex()

    expect(await index.memoryRecall({ query: "pacing recovery" }, logger)).toEqual({
      entries: [
        {
          file: "Opinions",
          section: "Working style (newest first)",
          date: "2026-06-20",
          text: "- **2026-06-20**: Sustainable rhythm means rest blocks between sprints.",
        },
        {
          file: "Opinions",
          section: "Working style (newest first)",
          date: "2026-07-02",
          text: "- **2026-07-02**: Pacing beats crunch; protect the recovery window.",
        },
        {
          file: "Routines",
          section: "Daily rhythm (newest first)",
          date: "2026-07-10",
          text: "- **2026-07-10**: Recovery walk every afternoon keeps pacing sane.",
        },
      ],
      total: 3,
      truncated: false,
      search_mode: "hybrid",
      reranked: false,
    })
  })

  it("returns the empty lexical result for an unknown memory file", async () => {
    const index = await createRecallIndex()
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())

    expect(await index.memoryRecall({ query: "pacing recovery", file: "Unknown" }, logger)).toEqual(
      {
        entries: [],
        total: 0,
        truncated: false,
        search_mode: "fts",
        reranked: false,
      },
    )
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("returns the empty lexical result for a memory file with no entries", async () => {
    const index = await createRecallIndex({
      files: { ...DEFAULT_FILES, Empty: "## Working style\n" },
    })
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())

    expect(await index.memoryRecall({ query: "pacing recovery", file: "Empty" }, logger)).toEqual({
      entries: [],
      total: 0,
      truncated: false,
      search_mode: "fts",
      reranked: false,
    })
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("keeps file-scoped recall lexical-only when embeddings are disabled", async () => {
    const index = await createRecallIndex({ withEmbedder: false })

    expect(
      await index.memoryRecall({ query: "pacing recovery", file: "Routines" }, logger),
    ).toEqual({
      entries: [
        {
          file: "Routines",
          section: "Daily rhythm (newest first)",
          date: "2026-07-10",
          text: "- **2026-07-10**: Recovery walk every afternoon keeps pacing sane.",
        },
      ],
      total: 1,
      truncated: false,
      search_mode: "fts",
      reranked: false,
    })
  })

  it("applies the file filter before limit", async () => {
    const index = await createRecallIndex({
      reranker: createTopicMockReranker(),
    })
    // The Routines walk entry is the least relevant match vault-wide (logit
    // -1 against the Opinions entries' 6), so a limit applied before the file
    // filter would keep an Opinions entry and then filter it out.
    const result = await index.memoryRecall(
      { query: "pacing recovery", file: "Routines", limit: 1 },
      logger,
    )
    expect(result).toEqual({
      entries: [WALK_ENTRY],
      total: 1,
      truncated: false,
      search_mode: "hybrid",
      reranked: true,
    })
  })

  it("returns an empty result rather than an error when nothing matches", async () => {
    const index = await createRecallIndex({
      reranker: createTopicMockReranker(),
    })
    const infoSpy = vi.spyOn(logger, "info")
    onTestFinished(() => infoSpy.mockRestore())
    const result = await index.memoryRecall(
      { query: "quantum chromodynamics of the vacuum" },
      logger,
    )
    // No content word appears anywhere and the stopwords ("of", "the" — both
    // present in fixture entries) are dropped from the rescue, so the
    // any-term rescue also finds nothing — a genuine no-match keeps the
    // pre-rescue wire shape and never logs the rescue fingerprint.
    expect(result).toEqual({
      entries: [],
      total: 0,
      truncated: false,
      search_mode: "hybrid",
      reranked: true,
    })
    const rescueLogCalls = infoSpy.mock.calls.filter(
      ([, data]) => data !== undefined && Object.hasOwn(data, "anyTermRescue"),
    )
    expect(rescueLogCalls).toEqual([])
  })

  it("does not throw on FTS metacharacters in the query", async () => {
    const index = await createRecallIndex()
    const result = await index.memoryRecall({ query: 'pacing") AND (recovery OR NEAR' }, logger)
    expect(result.search_mode).toBe("hybrid")
  })

  it("serves lexical-only recall with search_mode fts when no embedder exists", async () => {
    const index = await createRecallIndex({ withEmbedder: false })
    const result = await index.memoryRecall({ query: "pacing recovery" }, logger)
    // Lexical matches only — the drifted-vocabulary entry (2026-06-20,
    // "rest blocks") is invisible without vectors, the documented cost of
    // embeddings-off mode.
    expect(result).toEqual({
      entries: [CRUNCH_ENTRY, WALK_ENTRY],
      total: 2,
      truncated: false,
      search_mode: "fts",
      reranked: false,
    })
  })

  it("degrades to fts mode when the embedder fails during the query", async () => {
    const failingEmbedder = createTopicMockEmbedder()
    const index = createSearchIndex(":memory:", failingEmbedder, undefined, {
      memoryDir: "About Me",
    })
    // Seed both files so we have vector-only AND lexical entries
    for (const [fileName, content] of Object.entries(DEFAULT_FILES)) {
      const filePath = `About Me/${fileName}.md`
      const sourceVersion = index.upsertNote(
        withBodyTags({
          filePath,
          rawContent: content,
          fileStat: { mtimeMs: 1000, size: 100 },
        }),
        logger,
      )
      await index.embedNote({ sourceVersion, notePath: filePath, rawContent: content }, logger)
    }

    // Break the embedder for the recall query — embedQueryForKnn catches the
    // error and returns null, so recall takes the lexical-only early return.
    failingEmbedder.embedQuery.mockRejectedValue(new Error("ONNX runtime error"))
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())

    const result = await index.memoryRecall({ query: "pacing recovery" }, logger)

    expect(failingEmbedder.embedQuery).toHaveBeenCalledWith("pacing recovery")
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("query embedding failed", {
      error: "[Error]: ONNX runtime error",
    })
    // Only keyword hits survive — the semantic-only entry (2026-06-20,
    // "rest blocks") is invisible without vectors, same as embeddings-off.
    expect(result).toEqual({
      entries: [CRUNCH_ENTRY, WALK_ENTRY],
      total: 2,
      truncated: false,
      search_mode: "fts",
      reranked: false,
    })
  })

  it("degrades to fts mode when the vector read fails after the query embeds", async () => {
    const embedder = createTopicMockEmbedder()
    const index = createSearchIndex(":memory:", embedder, undefined, { memoryDir: "About Me" })
    for (const [fileName, content] of Object.entries(DEFAULT_FILES)) {
      const filePath = `About Me/${fileName}.md`
      const sourceVersion = index.upsertNote(
        withBodyTags({ filePath, rawContent: content, fileStat: { mtimeMs: 1000, size: 100 } }),
        logger,
      )
      await index.embedNote({ sourceVersion, notePath: filePath, rawContent: content }, logger)
    }
    // The query embeds, but with 8 dimensions against the index's 384, so sqlite-vec rejects
    // the KNN read.
    embedder.embedQuery.mockResolvedValue(new Float32Array(8).fill(1))
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())

    const result = await index.memoryRecall({ query: "pacing recovery" }, logger)

    expect(embedder.embedQuery).toHaveBeenCalledWith("pacing recovery")
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith(
      "memory vector search failed, falling back to lexical-only",
      {
        error:
          '[SqliteError]: Dimension mismatch for query vector for the "embedding" column. Expected 384 dimensions but received 8.',
      },
    )
    expect(result).toEqual({
      entries: [
        {
          file: "Opinions",
          section: "Working style (newest first)",
          date: "2026-07-02",
          text: "- **2026-07-02**: Pacing beats crunch; protect the recovery window.",
        },
        {
          file: "Routines",
          section: "Daily rhythm (newest first)",
          date: "2026-07-10",
          text: "- **2026-07-10**: Recovery walk every afternoon keeps pacing sane.",
        },
      ],
      total: 2,
      truncated: false,
      search_mode: "fts",
      reranked: false,
    })
  })

  it("floors limit to 1 so the result is never artificially empty", async () => {
    const index = await createRecallIndex()
    const result = await index.memoryRecall({ query: "pacing recovery", limit: 0 }, logger)
    // Three entries match but limit: 0 floors to 1 — exactly 1 survives.
    expect(result).toEqual({
      entries: [CRUNCH_ENTRY],
      total: 3,
      truncated: true,
      search_mode: "hybrid",
      reranked: false,
    })
  })

  it("ranks tied FTS matches by file and entry position, not insertion order", async () => {
    const identicalEntry = "- **2026-07-02**: Pacing beats crunch every time."
    // Zzz is upserted before Aaa — without the tie-break, equal-bm25 entries
    // return in insertion order and Zzz's copy would win the limit cut.
    const index = await createRecallIndex({
      withEmbedder: false,
      files: {
        Zzz: `# Zzz\n\n## Working style (newest first)\n\n${identicalEntry}\n`,
        Aaa: `# Aaa\n\n## Working style (newest first)\n\n${identicalEntry}\n`,
      },
    })

    const result = await index.memoryRecall({ query: "pacing crunch", limit: 1 }, logger)
    expect(result.entries.map((entry) => entry.file)).toEqual(["Aaa"])
  })

  it("keeps the lower entry_index entry when identical same-file entries tie", async () => {
    // Two identical entries in one file tie on rank and file, so entry_index
    // decides the limit cut. Within one file, entry ids ascend with
    // entry_index by construction, so this pins the first-entry-wins
    // contract and a wrong sort direction — a dropped entry_index key alone
    // is not observable here.
    const identicalEntry = "- **2026-07-02**: Pacing beats crunch every time."
    const index = await createRecallIndex({
      withEmbedder: false,
      files: {
        Solo: `# Solo\n\n## First section (newest first)\n\n${identicalEntry}\n\n## Second section (newest first)\n\n${identicalEntry}\n`,
      },
    })

    const result = await index.memoryRecall({ query: "pacing crunch", limit: 1 }, logger)
    expect(result.entries.map((entry) => entry.section)).toEqual(["First section (newest first)"])
  })

  it("ranks tied-distance vector hits by file, not insertion order", async () => {
    const identicalEntry = "- **2026-07-02**: Pacing beats crunch every time."
    // All three entries embed to the same topic vector, so the KNN leg ties
    // on distance; "recovery rhythm" shares no stems with the entry text, so
    // the FTS leg is empty and the tie-break decides the limit cut. Aaa is
    // upserted in the middle so neither insertion order nor its reverse puts
    // it first — only the (file, entry_index) sort keys can, whichever way a
    // vec0 build returns tied distances.
    const index = await createRecallIndex({
      files: {
        Zzz: `# Zzz\n\n## Working style (newest first)\n\n${identicalEntry}\n`,
        Aaa: `# Aaa\n\n## Working style (newest first)\n\n${identicalEntry}\n`,
        Mmm: `# Mmm\n\n## Working style (newest first)\n\n${identicalEntry}\n`,
      },
    })

    const result = await index.memoryRecall({ query: "recovery rhythm", limit: 1 }, logger)
    expect(result.entries.map((entry) => entry.file)).toEqual(["Aaa"])
  })

  it("fills a boundary-straddling vector tie window in entry order", async () => {
    // 101 identically-embedded entries against the 100-entry KNN window: the
    // window still holds 100, but over-fetch orders the tie by
    // (file, entry_index) before truncating, so entry 0 survives and the
    // LAST entry drops. Without over-fetch, vec0's tie order chooses — under
    // reverse-insertion emission the first-inserted entry 0 is the one that
    // drops, and the chronological output then starts at a later entry.
    const numberedEntries = Array.from(
      { length: 101 },
      (_, entryNumber) => `- **2026-07-02**: Pacing beats crunch entry ${String(entryNumber)}.`,
    ).join("\n")
    const index = await createRecallIndex({
      files: {
        Ledger: `# Ledger\n\n## Working style (newest first)\n\n${numberedEntries}\n`,
      },
    })

    // limit 101 lifts the output cap past the KNN window, so the returned
    // entries expose which side of the 100-entry window the tie drop took.
    const result = await index.memoryRecall({ query: "recovery rhythm", limit: 101 }, logger)
    const survivingEntries = Array.from({ length: 100 }, (_, entryNumber) => ({
      file: "Ledger",
      section: "Working style (newest first)",
      date: "2026-07-02",
      text: `- **2026-07-02**: Pacing beats crunch entry ${String(entryNumber)}.`,
    }))
    expect(result).toEqual({
      entries: survivingEntries,
      total: 100,
      truncated: false,
      search_mode: "hybrid",
      reranked: false,
    })
  })

  it("keeps the first 100 of 101 equally distant entries in entry order when file is set", async () => {
    // All 101 entries are equally distant and only 100 are kept, so the file-scoped
    // statement's ORDER BY decides which entry is dropped.
    const numberedEntries = Array.from(
      { length: 101 },
      (_, entryNumber) => `- **2026-07-02**: Pacing beats crunch entry ${String(entryNumber)}.`,
    ).join("\n")
    const index = await createRecallIndex({
      files: {
        Ledger: `# Ledger\n\n## Working style (newest first)\n\n${numberedEntries}\n`,
      },
    })

    // Neither query word occurs in the entries, so no lexical match can replace an entry the
    // vector leg dropped.
    const result = await index.memoryRecall(
      { query: "recovery rhythm", file: "Ledger", limit: 101 },
      logger,
    )
    const survivingEntries = Array.from({ length: 100 }, (_, entryNumber) => ({
      file: "Ledger",
      section: "Working style (newest first)",
      date: "2026-07-02",
      text: `- **2026-07-02**: Pacing beats crunch entry ${String(entryNumber)}.`,
    }))
    expect(result).toEqual({
      entries: survivingEntries,
      total: 100,
      truncated: false,
      search_mode: "hybrid",
      reranked: false,
    })
  })

  it("orders same-date evidence entries by code units, not locale collation", async () => {
    const identicalEntry = "- **2026-07-02**: Pacing beats crunch every time."
    // "Zeta" and "alpha" disagree between code-unit order (Z 0x5A before
    // a 0x61) and en-US locale collation (alpha before Zeta) — the
    // chronological sort's file tie-break must not follow the runtime's
    // locale.
    const index = await createRecallIndex({
      withEmbedder: false,
      files: {
        alpha: `# alpha\n\n## Working style (newest first)\n\n${identicalEntry}\n`,
        Zeta: `# Zeta\n\n## Working style (newest first)\n\n${identicalEntry}\n`,
      },
    })

    const result = await index.memoryRecall({ query: "pacing crunch" }, logger)
    expect(result.entries.map((entry) => entry.file)).toEqual(["Zeta", "alpha"])
  })

  it("resolves fused-score ties by content key, not index rowids", async () => {
    // Aaa and Zzz swap ranks between the legs — identical BM25 stats put
    // Aaa first in the FTS leg, while the embedder puts Zzz's vector on the
    // query's dimension and Aaa's orthogonal — so their RRF sums tie
    // exactly and the fusion identifier decides the limit cut. Zzz is
    // upserted first to take the lower rowid; a rowid-keyed fusion would
    // return Zzz's entry.
    const embedderFavoringZzz = {
      ...DEFAULT_MODEL_STUB,
      embedQuery: vi.fn().mockResolvedValue(seededEmbedding(5)),
      embedPassage: vi
        .fn()
        .mockImplementation((text: string) =>
          Promise.resolve(seededEmbedding(text.includes("alpha-topic") ? 6 : 5)),
        ),
      embedPassages: vi
        .fn()
        .mockImplementation((texts: string[]) =>
          Promise.resolve(
            texts.map((text) => seededEmbedding(text.includes("alpha-topic") ? 6 : 5)),
          ),
        ),
    }
    const index = createSearchIndex(":memory:", embedderFavoringZzz, undefined, {
      memoryDir: "About Me",
    })
    const seededFiles = [
      ["Zzz", "beta-topic"],
      ["Aaa", "alpha-topic"],
    ] as const
    for (const [fileName, topicMarker] of seededFiles) {
      const filePath = `About Me/${fileName}.md`
      const content = `# ${fileName}\n\n## Working style (newest first)\n\n- **2026-07-02**: Pacing beats crunch on ${topicMarker}.\n`
      const sourceVersion = index.upsertNote(
        withBodyTags({
          filePath,
          rawContent: content,
          fileStat: { mtimeMs: 1000, size: 100 },
        }),
        logger,
      )
      await index.embedNote({ sourceVersion, notePath: filePath, rawContent: content }, logger)
    }

    const result = await index.memoryRecall({ query: "pacing crunch", limit: 1 }, logger)
    expect(result.entries.map((entry) => entry.file)).toEqual(["Aaa"])
  })

  it("breaks a same-file fused-score tie by numeric entry order past nine entries", async () => {
    // Entries 9 (alpha) and 10 (beta) swap ranks between the legs: FTS ties
    // them on BM25 and orders by entry_index (9 first), while the embedder
    // puts beta on the query's vector and alpha slightly off it (10 first).
    // Their RRF sums tie exactly and the fusion identifier decides the limit
    // cut — an unpadded index serializes "10" before "9" in byte order and
    // returns the wrong entry.
    const queryAlignedEmbedding = (): Float32Array => seededEmbedding(5)
    const nearQueryEmbedding = (): Float32Array => {
      const embedding = new Float32Array(DIMENSIONS).fill(0)
      embedding[5] = 0.8
      embedding[6] = 0.6
      return embedding
    }
    const embeddingFor = (text: string): Float32Array => {
      if (text.includes("beta-topic")) return queryAlignedEmbedding()
      if (text.includes("alpha-topic")) return nearQueryEmbedding()
      if (text.toLowerCase().includes("pacing")) return queryAlignedEmbedding()
      return seededEmbedding(7)
    }
    const tieEmbedder = {
      ...DEFAULT_MODEL_STUB,
      embedQuery: vi.fn().mockImplementation((text: string) => Promise.resolve(embeddingFor(text))),
      embedPassage: vi
        .fn()
        .mockImplementation((text: string) => Promise.resolve(embeddingFor(text))),
      embedPassages: vi
        .fn()
        .mockImplementation((texts: string[]) => Promise.resolve(texts.map(embeddingFor))),
    }
    const index = createSearchIndex(":memory:", tieEmbedder, undefined, {
      memoryDir: "About Me",
    })
    const fillerEntries = Array.from(
      { length: 9 },
      (_, fillerIndex) => `- **2026-07-02**: Background logistics note ${String(fillerIndex)}.`,
    ).join("\n")
    const content = `# Ledger\n\n## Working style (newest first)\n\n${fillerEntries}\n- **2026-07-02**: Pacing beats crunch on alpha-topic.\n- **2026-07-02**: Pacing beats crunch on beta-topic.\n`
    const ledgerNoteSourceVersion = index.upsertNote(
      withBodyTags({
        filePath: "About Me/Ledger.md",
        rawContent: content,
        fileStat: { mtimeMs: 1000, size: 500 },
      }),
      logger,
    )
    await index.embedNote(
      {
        sourceVersion: ledgerNoteSourceVersion,
        notePath: "About Me/Ledger.md",
        rawContent: content,
      },
      logger,
    )

    const result = await index.memoryRecall({ query: "pacing crunch", limit: 1 }, logger)
    expect(result.entries.map((entry) => entry.text)).toEqual([
      "- **2026-07-02**: Pacing beats crunch on alpha-topic.",
    ])
  })

  it("rejects with a remediation message when no memory dir is configured", async () => {
    const index = createSearchIndex(":memory:")
    await expect(index.memoryRecall({ query: "anything" }, logger)).rejects.toThrow(
      new Error(
        "memory recall is not available: the memory layer is disabled (MEMORY_ENABLED=false)",
      ),
    )
  })

  it("rescues a meta-phrased query with any-term matching when the rerank cut rejects every candidate", async () => {
    const reranker = createTopicMockReranker()
    const index = await createRecallIndex({ reranker })
    const infoSpy = vi.spyOn(logger, "info")
    onTestFinished(() => infoSpy.mockRestore())
    // "opinions on testing" has no all-terms lexical match (no entry contains
    // all three stems) and the off-topic mock reranker rejects every vector
    // candidate — exactly the live zero-result defect. The any-term rescue
    // must surface the entry matching "testing".
    const result = await index.memoryRecall({ query: "opinions on testing" }, logger)
    // rerankPairs ran once: proof the hybrid rerank path rejected the
    // candidates — not the vector-empty early return producing "fts" mode.
    expect(vi.mocked(reranker.rerankPairs)).toHaveBeenCalledTimes(1)
    expect(result).toEqual({
      entries: [TESTING_ENTRY],
      total: 1,
      truncated: false,
      search_mode: "fts",
      reranked: false,
    })
    // The ops fingerprint: exactly one log line carries anyTermRescue, with
    // the full rescue shape — monitoring keys on this flag.
    const rescueLogCalls = infoSpy.mock.calls.filter(
      ([, data]) => data !== undefined && Object.hasOwn(data, "anyTermRescue"),
    )
    expect(rescueLogCalls).toEqual([
      [
        "memory recall",
        {
          query: "opinions on testing",
          searchMode: "fts",
          reranked: false,
          ftsHits: 0,
          vectorHits: 4,
          matched: 1,
          returned: 1,
          anyTermRescue: true,
        },
      ],
    ])
  })

  it("keeps a borderline entry that the absolute floor would cut when the best probability is moderate", async () => {
    // Custom reranker: moderate best logit (-1 → sigmoid ≈ 0.27), a
    // borderline logit (-3 → sigmoid ≈ 0.047, below the old absolute
    // 0.05), and an irrelevant logit (-8). The adaptive floor lowers to
    // ~0.027 (10% of 0.27), rescuing the borderline entry.
    const moderateReranker: Reranker = {
      rerankPairs: vi.fn().mockImplementation((_query: string, documents: string[]) =>
        Promise.resolve(
          documents.map((document) => {
            const lowered = document.toLowerCase()

            if (lowered.includes("direct")) return -1
            if (lowered.includes("structured")) return -3
            return -8
          }),
        ),
      ),
    }
    const index = await createRecallIndex({
      reranker: moderateReranker,
      files: {
        Communication: `# Communication

## Style (newest first)

- **2026-07-01**: Direct feedback preferred over diplomatic hedging.
- **2026-06-15**: Structured status updates help me track progress.

## Unrelated (newest first)

- **2026-03-01**: Office supplies were restocked on schedule.
`,
      },
    })
    const infoSpy = vi.spyOn(logger, "info")
    onTestFinished(() => infoSpy.mockRestore())
    const result = await index.memoryRecall(
      { query: "how I like agents to communicate with me" },
      logger,
    )
    // Verify the adaptive floor computed correctly — not just that entries
    // survived. Without this, the test would also pass if the computation
    // degenerated to the sanity floor (0.001).
    const rerankLogCalls = infoSpy.mock.calls.filter(
      ([message]) => message === "memory recall rerank",
    )
    expect(rerankLogCalls).toEqual([
      [
        "memory recall rerank",
        {
          bestProbability: sigmoid(-1),
          effectiveFloor: sigmoid(-1) * 0.1,
        },
      ],
    ])
    // Both communication entries survive: "structured" at sigmoid(-3) ≈ 0.047
    // would be cut by the old absolute floor (0.05) but the adaptive floor
    // lowers to ~0.027 when the best probability is only ~0.27.
    expect(result).toEqual({
      entries: [
        {
          file: "Communication",
          section: "Style (newest first)",
          date: "2026-06-15",
          text: "- **2026-06-15**: Structured status updates help me track progress.",
        },
        {
          file: "Communication",
          section: "Style (newest first)",
          date: "2026-07-01",
          text: "- **2026-07-01**: Direct feedback preferred over diplomatic hedging.",
        },
      ],
      total: 2,
      truncated: false,
      search_mode: "hybrid",
      reranked: true,
    })
    // The reranker must receive file-prefixed documents matching the
    // embedding format — a regression that drops the file name from
    // the reranker input silently degrades relevance scoring.
    expect(moderateReranker.rerankPairs).toHaveBeenCalledTimes(1)
    expect(moderateReranker.rerankPairs).toHaveBeenCalledWith(
      "how I like agents to communicate with me",
      [
        "Communication > Style (newest first)\n- **2026-07-01**: Direct feedback preferred over diplomatic hedging.",
        "Communication > Style (newest first)\n- **2026-06-15**: Structured status updates help me track progress.",
        "Communication > Unrelated (newest first)\n- **2026-03-01**: Office supplies were restocked on schedule.",
      ],
    )
  })

  it("boosts entries from a file whose name matches the query topic", async () => {
    // Two files with identically-worded entries about the same topic —
    // the ONLY distinguishing signal is the file name. The reranker
    // scores "Agents > ..." higher than "Opinions > ..." when the
    // query mentions "agents", proving the file name prefix is the
    // relevance differentiator, not the entry text.
    const fileNameAwareReranker: Reranker = {
      rerankPairs: vi.fn().mockImplementation((_query: string, documents: string[]) =>
        Promise.resolve(
          documents.map((document) => {
            if (document.startsWith("Agents > ")) return 2
            return -4
          }),
        ),
      ),
    }
    const index = await createRecallIndex({
      reranker: fileNameAwareReranker,
      files: {
        Agents: `# Agents

## Communication (newest first)

- **2026-07-01**: Prefer terse responses over verbose explanations.
`,
        Opinions: `# Opinions

## Communication preferences (newest first)

- **2026-06-15**: Prefer terse responses over verbose explanations.
`,
      },
    })
    const result = await index.memoryRecall({ query: "how agents should communicate" }, logger)
    // Only the Agents entry survives — the Opinions entry has identical
    // text but scores below the floor because its file name doesn't
    // match the query topic. Without the file name prefix, both entries
    // would receive the same logit and both would survive or both be cut.
    expect(result).toEqual({
      entries: [
        {
          file: "Agents",
          section: "Communication (newest first)",
          date: "2026-07-01",
          text: "- **2026-07-01**: Prefer terse responses over verbose explanations.",
        },
      ],
      total: 1,
      truncated: false,
      search_mode: "hybrid",
      reranked: true,
    })
  })

  it("clips the adaptive floor to the max floor for high-confidence queries", async () => {
    // When the best probability is high (sigmoid(3) ≈ 0.95), the relative
    // threshold (0.095) exceeds MAX_FLOOR (0.05) — the ceiling must bind
    // so good queries behave identically to the old absolute cutoff.
    const confidentReranker: Reranker = {
      rerankPairs: vi.fn().mockImplementation((_query: string, documents: string[]) =>
        Promise.resolve(
          documents.map((document) => {
            const lowered = document.toLowerCase()

            if (lowered.includes("focused")) return 3
            if (lowered.includes("borderline")) return -3
            return -8
          }),
        ),
      ),
    }
    const index = await createRecallIndex({
      reranker: confidentReranker,
      files: {
        Principles: `# Principles

## Working style (newest first)

- **2026-07-02**: Focused deep work in the morning is non-negotiable.
- **2026-06-15**: Borderline distractions get cut after the first hour.

## Unrelated (newest first)

- **2026-03-01**: Office supplies were restocked on schedule.
`,
      },
    })
    const infoSpy = vi.spyOn(logger, "info")
    onTestFinished(() => infoSpy.mockRestore())
    const result = await index.memoryRecall({ query: "deep work and focus habits" }, logger)
    // "borderline" at sigmoid(-3) ≈ 0.047 is below MAX_FLOOR (0.05) — the
    // ceiling binds, so the entry is cut just as it would be under the old
    // absolute floor. Only the strong "focused" entry survives.
    expect(result).toEqual({
      entries: [
        {
          file: "Principles",
          section: "Working style (newest first)",
          date: "2026-07-02",
          text: "- **2026-07-02**: Focused deep work in the morning is non-negotiable.",
        },
      ],
      total: 1,
      truncated: false,
      search_mode: "hybrid",
      reranked: true,
    })
    const rerankLogCalls = infoSpy.mock.calls.filter(
      ([message]) => message === "memory recall rerank",
    )
    expect(rerankLogCalls).toEqual([
      [
        "memory recall rerank",
        {
          bestProbability: sigmoid(3),
          effectiveFloor: 0.05,
        },
      ],
    ])
  })

  it("does not degrade to any-term matching when the rerank cut keeps a candidate", async () => {
    // Inline reranker: only documents mentioning "recovery" are relevant —
    // the decoy entry stays a vector candidate (it embeds on the pacing
    // topic) but gets cut.
    const recoveryOnlyReranker: Reranker = {
      rerankPairs: vi
        .fn()
        .mockImplementation((_query: string, documents: string[]) =>
          Promise.resolve(
            documents.map((document) => (document.toLowerCase().includes("recovery") ? 6 : -8)),
          ),
        ),
    }
    const index = await createRecallIndex({
      reranker: recoveryOnlyReranker,
      files: {
        Opinions: `# Opinions

## Working style (newest first)

- **2026-07-02**: Pacing beats crunch; protect the recovery window.
- **2026-06-15**: Meeting pacing notes for the retro.
`,
      },
    })
    // "recuperation" appears in no entry, so the all-terms leg is empty —
    // but the rerank cut keeps the recovery entry, so the rescue must NOT
    // fire: the decoy is an any-term hit on "pacing" and would appear if it
    // did.
    const result = await index.memoryRecall({ query: "pacing recuperation" }, logger)
    expect(result).toEqual({
      entries: [CRUNCH_ENTRY],
      total: 1,
      truncated: false,
      search_mode: "hybrid",
      reranked: true,
    })
  })

  it("restricts the any-term rescue to one file when file is given", async () => {
    const index = await createRecallIndex({
      reranker: createTopicMockReranker(),
      files: {
        Alpha: `# Alpha

## Code patterns (newest first)

- **2026-05-01**: Unit testing keeps specs readable in Alpha.
`,
        Beta: `# Beta

## Code patterns (newest first)

- **2026-05-02**: Integration testing habits differ in Beta.
`,
      },
    })
    // Both files hold an any-term hit on "testing" — the filter must
    // exclude Beta, not just include Alpha.
    const result = await index.memoryRecall({ query: "opinions on testing", file: "Alpha" }, logger)
    expect(result).toEqual({
      entries: [
        {
          file: "Alpha",
          section: "Code patterns (newest first)",
          date: "2026-05-01",
          text: "- **2026-05-01**: Unit testing keeps specs readable in Alpha.",
        },
      ],
      total: 1,
      truncated: false,
      search_mode: "fts",
      reranked: false,
    })
  })

  it("stays empty without the rescue fingerprint when any-term hits exist only in excluded files", async () => {
    const index = await createRecallIndex({
      reranker: createTopicMockReranker(),
      files: {
        // Alpha shares no stem with the query — its entry can never be an
        // any-term hit.
        Alpha: `# Alpha

## Code patterns (newest first)

- **2026-05-01**: Tooling choices differ here.
`,
        // Beta holds the only any-term hit ("testing") — excluded by file.
        Beta: `# Beta

## Code patterns (newest first)

- **2026-05-02**: Integration testing habits differ in Beta.
`,
      },
    })
    const infoSpy = vi.spyOn(logger, "info")
    onTestFinished(() => infoSpy.mockRestore())
    const result = await index.memoryRecall({ query: "opinions on testing", file: "Alpha" }, logger)
    // The filter empties the rescue set — a filtered-to-empty result keeps
    // the genuine no-match shape and never logs the rescue fingerprint.
    expect(result).toEqual({
      entries: [],
      total: 0,
      truncated: false,
      search_mode: "hybrid",
      reranked: true,
    })
    const rescueLogCalls = infoSpy.mock.calls.filter(
      ([, data]) => data !== undefined && Object.hasOwn(data, "anyTermRescue"),
    )
    expect(rescueLogCalls).toEqual([])
  })

  it("rescues a meta-phrased query in lexical-only mode when no embedder exists", async () => {
    const index = await createRecallIndex({ withEmbedder: false })
    const infoSpy = vi.spyOn(logger, "info")
    onTestFinished(() => infoSpy.mockRestore())
    // Without vectors the all-terms leg is the only leg — an empty result
    // there must degrade to any-term matching too.
    const result = await index.memoryRecall({ query: "opinions on testing" }, logger)
    expect(result).toEqual({
      entries: [TESTING_ENTRY],
      total: 1,
      truncated: false,
      search_mode: "fts",
      reranked: false,
    })
    // The lexical-only path emits the same ops fingerprint as the hybrid one.
    const rescueLogCalls = infoSpy.mock.calls.filter(
      ([, data]) => data !== undefined && Object.hasOwn(data, "anyTermRescue"),
    )
    expect(rescueLogCalls).toEqual([
      [
        "memory recall",
        {
          query: "opinions on testing",
          searchMode: "fts",
          reranked: false,
          ftsHits: 0,
          vectorHits: 0,
          matched: 1,
          returned: 1,
          anyTermRescue: true,
        },
      ],
    ])
  })
})

describe("memoryRecall rerank window", () => {
  const SECTION = "Notes (newest first)"

  /** Entry `itemNumber` is dated that many days before 2026-12-31, so a file's entries run
   *  newest first and the evidence set's date order is the reverse of entry order. */
  const entryDate = (itemNumber: number): string => {
    const date = DateTime.fromISO("2026-12-31").minus({ days: itemNumber }).toISODate()

    if (!date) throw new Error("2026-12-31 minus whole days is always a valid date")
    return date
  }

  /** Every entry has the same length and the same words but its item number, so the keyword
   *  leg ranks them in entry order and equally distant vectors tie in entry order too. */
  const entryText = (params: { words: string; itemNumber: number }): string => {
    const paddedItemNumber = String(params.itemNumber).padStart(5, "0")
    return `- **${entryDate(params.itemNumber)}**: ${params.words} item${paddedItemNumber}`
  }

  const buildMemoryFile = (params: { title: string; words: string; count: number }): string => {
    const entryLines = Array.from({ length: params.count }, (_, itemNumber) => {
      return entryText({ words: params.words, itemNumber })
    })
    return `# ${params.title}\n\n## ${SECTION}\n\n${entryLines.join("\n")}\n`
  }

  const recallEntry = (params: { file: string; words: string; itemNumber: number }) => ({
    file: params.file,
    section: SECTION,
    date: entryDate(params.itemNumber),
    text: entryText(params),
  })

  /** The text the reranker reads for an entry: its file and section, then the entry. */
  const modelText = (params: { file: string; words: string; itemNumber: number }): string => {
    return `${params.file} > ${SECTION}\n${entryText(params)}`
  }

  /** The digits after "item" in an entry's text or model text: its item number. */
  const ITEM_NUMBER_PATTERN = /item(?<itemNumber>\d+)/

  const itemNumberOf = (document: string): number => {
    return Number(ITEM_NUMBER_PATTERN.exec(document)?.groups?.itemNumber)
  }

  const createScoringReranker = (logitFor: (document: string) => number): Reranker => ({
    rerankPairs: vi.fn().mockImplementation((_query: string, documents: string[]) => {
      return Promise.resolve(documents.map(logitFor))
    }),
  })

  const itemNumbers = (params: { from: number; count: number }): number[] => {
    return Array.from({ length: params.count }, (_, offset) => params.from + offset)
  }

  /** Keyword entries on another embedding topic than the query ("testing"), and 100 entries
   *  on the query's topic that hold no query word. The vector leg then returns only the
   *  Vectors entries, and the two legs interleave in fused order: Keywords 0, Vectors 0,
   *  Keywords 1, Vectors 1, and so on. */
  const keywordAndVectorFiles = (params: { keywordEntryCount: number }) => ({
    Keywords: buildMemoryFile({
      title: "Keywords",
      words: "zephyr testing",
      count: params.keywordEntryCount,
    }),
    Vectors: buildMemoryFile({ title: "Vectors", words: "breeze", count: 100 }),
  })

  /** What the reranker reads for a "zephyr" recall over keywordAndVectorFiles with at least
   *  140 keyword entries: 60 interleaved pairs fill the 120 admission slots, then only keyword
   *  entries are admitted, and the window ends 80 entries later. */
  const firstTwoHundredInFusedOrder = (): string[] => [
    ...itemNumbers({ from: 0, count: 60 }).flatMap((itemNumber) => [
      modelText({ file: "Keywords", words: "zephyr testing", itemNumber }),
      modelText({ file: "Vectors", words: "breeze", itemNumber }),
    ]),
    ...itemNumbers({ from: 60, count: 80 }).map((itemNumber) => {
      return modelText({ file: "Keywords", words: "zephyr testing", itemNumber })
    }),
  ]

  it(
    "sends at most 200 documents to the reranker when 20,000 entries match",
    { timeout: 30_000 },
    async () => {
      const reranker = createScoringReranker((document) => (document.startsWith("Vectors") ? 6 : 0))
      const index = await createRecallIndex({
        reranker,
        files: keywordAndVectorFiles({ keywordEntryCount: 20_000 }),
      })

      const result = await index.memoryRecall({ query: "zephyr" }, logger)

      expect(reranker.rerankPairs).toHaveBeenCalledTimes(1)
      expect(reranker.rerankPairs).toHaveBeenCalledWith("zephyr", firstTwoHundredInFusedOrder())
      // Every keyword hit and the 60 scored vector-only entries are kept. The vector-only
      // entries score highest, so the first 50 of them are selected, then dated oldest first.
      expect(result).toEqual({
        entries: itemNumbers({ from: 0, count: 50 })
          .toReversed()
          .map((itemNumber) => recallEntry({ file: "Vectors", words: "breeze", itemNumber })),
        total: 20_060,
        truncated: true,
        search_mode: "hybrid",
        reranked: true,
      })
    },
  )

  it("selects every scored entry before the unscored keyword hits past position 200", async () => {
    // Entries 0–199 are scored, 150–199 above 0–149, and every probability is below 0.01. The
    // 50 entries past the window would outscore both if they were scored.
    const reranker = createScoringReranker((document) => {
      const itemNumber = itemNumberOf(document)

      if (itemNumber >= 200) return 8
      return itemNumber >= 150 ? -5 : -9
    })
    const index = await createRecallIndex({
      reranker,
      files: { Ledger: buildMemoryFile({ title: "Ledger", words: "zephyr", count: 250 }) },
    })

    const result = await index.memoryRecall({ query: "zephyr", limit: 230 }, logger)

    // All 200 scored entries, then the first 30 unscored ones in fused order, dated oldest first.
    expect(result).toEqual({
      entries: itemNumbers({ from: 0, count: 230 })
        .toReversed()
        .map((itemNumber) => recallEntry({ file: "Ledger", words: "zephyr", itemNumber })),
      total: 250,
      truncated: true,
      search_mode: "hybrid",
      reranked: true,
    })
  })

  it("admits no vector-only entry once 120 candidates are admitted, and scores every one before", async () => {
    const reranker = createScoringReranker((document) => (document.startsWith("Vectors") ? 6 : 0))
    const index = await createRecallIndex({
      reranker,
      files: keywordAndVectorFiles({ keywordEntryCount: 150 }),
    })

    const result = await index.memoryRecall({ query: "zephyr", limit: 500 }, logger)

    expect(reranker.rerankPairs).toHaveBeenCalledTimes(1)
    expect(reranker.rerankPairs).toHaveBeenCalledWith("zephyr", firstTwoHundredInFusedOrder())
    // 150 keyword hits, 10 of them unscored, and the 60 admitted vector-only entries, dated
    // oldest first. Same-date entries sort by file, Keywords before Vectors.
    expect(result).toEqual({
      entries: itemNumbers({ from: 0, count: 150 })
        .toReversed()
        .flatMap((itemNumber) => {
          const keywordEntry = recallEntry({
            file: "Keywords",
            words: "zephyr testing",
            itemNumber,
          })

          if (itemNumber >= 60) return [keywordEntry]
          return [keywordEntry, recallEntry({ file: "Vectors", words: "breeze", itemNumber })]
        }),
      total: 210,
      truncated: false,
      search_mode: "hybrid",
      reranked: true,
    })
  })

  it("logs the unscored keyword hit count and no best probability when only keyword hits are scored", async () => {
    const reranker = createScoringReranker(() => 0)
    const index = await createRecallIndex({
      reranker,
      files: { Ledger: buildMemoryFile({ title: "Ledger", words: "zephyr", count: 250 }) },
    })
    const infoSpy = vi.spyOn(logger, "info")
    onTestFinished(() => infoSpy.mockRestore())

    await index.memoryRecall({ query: "zephyr" }, logger)

    const rerankLogCalls = infoSpy.mock.calls.filter(
      ([message]) => message === "memory recall rerank",
    )
    // Without a vector-only candidate, the floor is a tenth of the 0.05 maximum floor.
    expect(rerankLogCalls).toEqual([
      ["memory recall rerank", { effectiveFloor: 0.05 * 0.1, unscoredKeywordHits: 50 }],
    ])
  })

  it("keeps every keyword hit past position 200 when the reranker fails", async () => {
    const reranker: Reranker = {
      rerankPairs: vi.fn().mockRejectedValue(new Error("model load failed")),
    }
    const index = await createRecallIndex({
      reranker,
      files: { Ledger: buildMemoryFile({ title: "Ledger", words: "zephyr", count: 250 }) },
    })

    const result = await index.memoryRecall({ query: "zephyr", limit: 500 }, logger)

    expect(reranker.rerankPairs).toHaveBeenCalledTimes(1)
    expect(result).toEqual({
      entries: itemNumbers({ from: 0, count: 250 })
        .toReversed()
        .map((itemNumber) => recallEntry({ file: "Ledger", words: "zephyr", itemNumber })),
      total: 250,
      truncated: false,
      search_mode: "hybrid",
      reranked: false,
    })
  })
})
