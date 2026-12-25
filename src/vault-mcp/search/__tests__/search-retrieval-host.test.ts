import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate as setImmediateAsync } from "node:timers/promises"
import { Worker } from "node:worker_threads"
import Database from "better-sqlite3"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { z } from "zod"
import { latestWorker } from "../../../__tests__/helpers/latest-worker.js"
import { logger } from "../../../logger.js"
import { describeError } from "../../../utils/describe-error.js"
import { isErrnoException } from "../../../utils/is-errno-exception.js"
import { IndexIntegrityError } from "../search-helpers.js"
import { createSearchIndex } from "../search-index.js"
import type { SearchFilters } from "../search-index.js"
import { createSearchRetrievalHost } from "../search-retrieval-host.js"
import type { SearchRetrievalHost } from "../search-retrieval-host.js"
import { retrieveSearchCandidates } from "../search-retrieval.js"
import type { SearchRetrieval, SearchRetrievalParams } from "../search-retrieval.js"
import { prepareSearchStatements, registerSearchExtensions } from "../search-statements.js"
import type { SearchRetrievalSettings } from "../search-statements.js"
import { withBodyTags } from "./body-tag-test-helpers.js"
import {
  createFileBackedIndex,
  FILE_BACKED_INDEX_SETTINGS,
  indexFile,
  indexNote,
} from "./helpers/file-backed-index.js"
import { SLOW_NOTE, SLOW_SEARCH, SLOW_SEARCH_LAST_TAG } from "./helpers/slow-search.js"
import { WORD_EMBEDDER } from "./helpers/word-embedder.js"

// Real workers throughout. The spy lets a test reach the worker the host started
vi.mock("node:worker_threads", { spy: true })

// No test here is about how long a worker takes to start or answer, so a busy machine gets the time
// it needs
vi.setConfig({ testTimeout: 30_000 })

const createTestHost = (
  indexDbPath: string,
  settings: SearchRetrievalSettings = FILE_BACKED_INDEX_SETTINGS,
): SearchRetrievalHost => {
  const host = createSearchRetrievalHost({ indexDbPath, settings })
  onTestFinished(() => host.close())
  return host
}

const createErrorLogger = () => ({ ...logger, error: vi.fn() })

const toRetrievalParams = async (search: {
  query: string
  filters?: SearchFilters
}): Promise<SearchRetrievalParams> => {
  const queryVector = await WORD_EMBEDDER.embedQuery(search.query)
  return {
    query: search.query,
    filters: search.filters,
    rankingLimit: 20,
    snippetTokens: 30,
    includeLeadingCallout: false,
    queryEmbedding: Buffer.from(queryVector.buffer),
    needsRerankTexts: true,
  }
}

/** Everything a retrieval found, without how long it took. */
const withoutDurations = (retrieval: SearchRetrieval): Omit<SearchRetrieval, "timings"> => {
  const { candidates, searchMode, rerankTexts, warnings, counts } = retrieval
  return { candidates, searchMode, rerankTexts, warnings, counts }
}

const openIndexDatabase = (indexDbPath: string): Database.Database => {
  const database = new Database(indexDbPath)
  onTestFinished(() => {
    database.close()
  })
  return database
}

const BREAD_NOTE = { path: "bread.md", content: "Knead the dough, then rest the dough." }
const SOIL_NOTE = { path: "soil.md", content: "Rest the soil before sowing." }

describe("createSearchRetrievalHost", () => {
  it("finds what the same retrieval finds on this thread, by keyword and by meaning", async () => {
    const { index, indexDbPath } = await createFileBackedIndex()
    await indexNote(index, BREAD_NOTE)
    await indexNote(index, SOIL_NOTE)
    await indexFile(index, { path: "oven.csv", content: "dough,oven" })
    const host = createTestHost(indexDbPath)
    const params = await toRetrievalParams({ query: "dough" })
    const database = openIndexDatabase(indexDbPath)
    registerSearchExtensions(database)

    const fromWorker = await host.retrieve(params, logger)
    const onThisThread = retrieveSearchCandidates(
      { db: database, statements: prepareSearchStatements(database, FILE_BACKED_INDEX_SETTINGS) },
      params,
    )

    expect(fromWorker.candidates.map((candidate) => candidate.path)).toEqual([
      "bread.md",
      "oven.csv",
      "soil.md",
    ])
    expect(fromWorker.searchMode).toBe("hybrid")
    expect(withoutDurations(fromWorker)).toEqual(withoutDurations(onThisThread))
  })

  it("reads with the settings it was given", async () => {
    const { index, indexDbPath } = await createFileBackedIndex()
    await indexNote(index, BREAD_NOTE)
    await indexFile(index, { path: "oven.csv", content: "dough,oven" })
    const params = await toRetrievalParams({ query: "dough" })
    const withoutFiles = createTestHost(indexDbPath, {
      fileToolsEnabled: false,
      embeddingEnabled: true,
    })
    const withoutFileLegs = createTestHost(indexDbPath, {
      ...FILE_BACKED_INDEX_SETTINGS,
      ranking: { fileLegWeight: 0 },
    })
    const withDefaults = createTestHost(indexDbPath)

    const retrievals = await Promise.all(
      [withoutFiles, withoutFileLegs, withDefaults].map((host) => host.retrieve(params, logger)),
    )

    expect(
      retrievals.map(({ candidates }) => candidates.map((candidate) => candidate.path)),
    ).toEqual([["bread.md"], ["bread.md"], ["bread.md", "oven.csv"]])
  })

  it("answers two searches made at once, giving the worker the second after the first", async () => {
    const { index, indexDbPath } = await createFileBackedIndex()
    await indexNote(index, BREAD_NOTE)
    await indexNote(index, SOIL_NOTE)
    const host = createTestHost(indexDbPath)
    const doughParams = await toRetrievalParams({ query: "dough" })
    const soilParams = await toRetrievalParams({ query: "soil" })
    await host.retrieve(doughParams, logger)
    const { postMessage } = latestWorker()

    const doughSearch = host.retrieve(doughParams, logger)
    const soilSearch = host.retrieve(soilParams, logger)
    const doughRetrieval = await doughSearch
    // The warm-up was request 0
    expect(postMessage).toHaveBeenCalledTimes(2)
    expect(postMessage).toHaveBeenLastCalledWith({ requestId: 1, params: doughParams })
    const soilRetrieval = await soilSearch

    expect(postMessage).toHaveBeenCalledTimes(3)
    expect(postMessage).toHaveBeenLastCalledWith({ requestId: 2, params: soilParams })
    expect(
      [doughRetrieval, soilRetrieval].map(({ candidates }) => candidates.map(({ path }) => path)),
    ).toEqual([
      ["bread.md", "soil.md"],
      ["soil.md", "bread.md"],
    ])
  })

  it("reports how long a search waited for the one before it", async () => {
    const { index, indexDbPath } = await createFileBackedIndex()
    await indexNote(index, SLOW_NOTE)
    const host = createTestHost(indexDbPath)
    const slowParams = await toRetrievalParams(SLOW_SEARCH)
    const quickParams = await toRetrievalParams({ query: "slowword" })

    const slowSearch = host.retrieve(slowParams, logger)
    const queuedSearch = host.retrieve(quickParams, logger)
    const [slowRetrieval, queuedRetrieval] = await Promise.all([slowSearch, queuedSearch])

    // The slow search also scans vectors, so the wait is longer than its keyword query alone
    expect(slowRetrieval.timings.noteKeywordMs).toBeGreaterThan(0)
    expect(queuedRetrieval.queueMs).toBeGreaterThan(slowRetrieval.timings.noteKeywordMs)
  })

  it("ignores a reply for another request and waits for the search's own", async () => {
    const { index, indexDbPath } = await createFileBackedIndex()
    await indexNote(index, SLOW_NOTE)
    const host = createTestHost(indexDbPath)
    await host.retrieve(await toRetrievalParams({ query: "slowword" }), logger)

    // The warm-up was request 0, so the slow search is request 1
    const slowSearch = host.retrieve(await toRetrievalParams(SLOW_SEARCH), logger)
    // One turn lets the host post the search to its ready worker
    await setImmediateAsync()
    latestWorker().emit("message", {
      kind: "failed",
      requestId: 99,
      error: { name: "Error", message: "another request's failure" },
    })
    const retrieval = await slowSearch

    expect(retrieval.candidates.map((candidate) => candidate.path)).toEqual(["slow.md"])
  })

  it("finds a note that was indexed after the search before", async () => {
    const { index, indexDbPath } = await createFileBackedIndex()
    await indexNote(index, BREAD_NOTE)
    const host = createTestHost(indexDbPath)
    const params = await toRetrievalParams({ query: "soil" })

    const before = await host.retrieve(params, logger)
    await indexNote(index, SOIL_NOTE)
    const after = await host.retrieve(params, logger)

    expect([before, after].map(({ counts }) => counts.ftsResults)).toEqual([0, 1])
    expect(after.candidates[0]?.path).toBe("soil.md")
  })

  it("reads one state of the index while a write commits, and then lets the log be checkpointed", async () => {
    const { index, indexDbPath } = await createFileBackedIndex()
    await indexNote(index, SLOW_NOTE)
    // Only its vectors find this note, so its title is read after the slow keyword query
    const toQuietNote = (title: string) => ({
      path: "quiet.md",
      content: `---\ntitle: ${title}\ntags: [${SLOW_SEARCH_LAST_TAG}]\n---\nNothing to match.`,
    })
    await indexNote(index, toQuietNote("Before the write"))
    const host = createTestHost(indexDbPath)
    const params = await toRetrievalParams(SLOW_SEARCH)
    const quickFilters = { tags: [SLOW_SEARCH_LAST_TAG] }
    const writer = openIndexDatabase(indexDbPath)
    writer.pragma("busy_timeout = 0")
    const readQuietTitle = ({ candidates }: SearchRetrieval): string | undefined => {
      return candidates.find((candidate) => candidate.path === "quiet.md")?.title
    }
    /** Writes one page to the log, then copies the log into the database file, which SQLite cannot
     *  finish while another connection reads. */
    const isReadInProgress = (): boolean => {
      writer.exec("UPDATE notes SET mtime = mtime + 1 WHERE path = 'slow.md'")
      const [checkpoint] = z
        .array(z.object({ busy: z.number() }))
        .parse(writer.pragma("wal_checkpoint(TRUNCATE)"))
      return checkpoint?.busy === 1
    }

    // Starts the worker first, because it also reads the index file while it prepares its statements
    await host.retrieve({ ...params, filters: quickFilters }, logger)
    const slowSearch = host.retrieve(params, logger)
    await vi.waitFor(() => expect(isReadInProgress()).toBe(true), { timeout: 10_000, interval: 5 })
    index.upsertNote(
      withBodyTags({
        filePath: "quiet.md",
        rawContent: toQuietNote("After the write").content,
        fileStat: { mtimeMs: 2_000, size: 100 },
      }),
      logger,
    )
    const duringWrite = await slowSearch

    expect(isReadInProgress()).toBe(false)
    const afterWrite = await host.retrieve({ ...params, filters: quickFilters }, logger)
    expect([duringWrite, afterWrite].map(readQuietTitle)).toEqual([
      "Before the write",
      "After the write",
    ])
  })

  it.each([
    {
      label: "a damaged tag as an IndexIntegrityError",
      storedTags: "[42]",
      expected: {
        isIndexIntegrityError: true,
        description: "[IndexIntegrityError]: expected a string tag, got: 42",
        code: undefined,
      },
    },
    {
      label: "a SQLite failure with its name and code",
      storedTags: "{",
      expected: {
        isIndexIntegrityError: false,
        description: "[SqliteError]: malformed JSON",
        code: "SQLITE_ERROR",
      },
    },
  ])("rejects with $label, and answers the next search", async ({ storedTags, expected }) => {
    const { index, indexDbPath } = await createFileBackedIndex()
    await indexNote(index, BREAD_NOTE)
    openIndexDatabase(indexDbPath).prepare("UPDATE notes SET tags = ?").run(storedTags)
    const host = createTestHost(indexDbPath)
    const requestLogger = createErrorLogger()
    const damagedSearch = await toRetrievalParams({ query: "dough", filters: { tags: ["any"] } })

    const error: unknown = await host
      .retrieve(damagedSearch, requestLogger)
      .catch((reason: unknown) => reason)
    openIndexDatabase(indexDbPath).prepare("UPDATE notes SET tags = ?").run('["any"]')
    const nextRetrieval = await host.retrieve(damagedSearch, requestLogger)

    expect({
      isIndexIntegrityError: error instanceof IndexIntegrityError,
      description: describeError(error),
      code: isErrnoException(error) ? error.code : undefined,
    }).toEqual(expected)
    expect(nextRetrieval.candidates.map((candidate) => candidate.path)).toEqual(["bread.md"])
    // The worker is still healthy after an error it caught
    expect(vi.mocked(Worker)).toHaveBeenCalledTimes(1)
    expect(requestLogger.error).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: "exits",
      stopWorker: async (worker: Worker) => {
        await worker.terminate()
      },
      loggedCause: "worker exited with code 1",
    },
    {
      label: "crashes",
      stopWorker: async (worker: Worker) => {
        // Emitting "error" with no listener throws here, as Node would on the main thread for a
        // worker that ran out of memory
        worker.emit("error", new RangeError("out of memory"))
        await worker.terminate()
      },
      loggedCause: "[RangeError]: out of memory",
    },
  ])(
    "fails the running search when its worker $label, and answers the next one in a fresh worker",
    async ({ stopWorker, loggedCause }) => {
      const { index, indexDbPath } = await createFileBackedIndex()
      await indexNote(index, SLOW_NOTE)
      const host = createTestHost(indexDbPath)
      const requestLogger = createErrorLogger()
      const quickParams = await toRetrievalParams({ query: "slowword" })
      await host.retrieve(quickParams, logger)
      const stoppedWorker = latestWorker()

      const slowSearch = host.retrieve(await toRetrievalParams(SLOW_SEARCH), requestLogger)
      await vi.waitFor(() => expect(stoppedWorker.postMessage).toHaveBeenCalledTimes(2))
      const queuedSearch = host.retrieve(quickParams, requestLogger)
      const stopping = stopWorker(stoppedWorker)

      await expect(slowSearch).rejects.toThrow(new Error("search worker stopped during a search"))
      const queuedRetrieval = await queuedSearch
      await stopping
      expect(queuedRetrieval.candidates.map((candidate) => candidate.path)).toEqual(["slow.md"])
      expect(latestWorker()).not.toBe(stoppedWorker)
      expect(requestLogger.error).toHaveBeenCalledExactlyOnceWith(
        "search worker stopped during a search",
        { error: loggedCause },
      )
    },
  )

  it("gives a search whose worker cannot open the index SQLite's own error, and starts one for the next search", async () => {
    const folder = await mkdtemp(join(tmpdir(), "vc-search-host-"))
    onTestFinished(() => rm(folder, { recursive: true, force: true }))
    const indexDbPath = join(folder, "search.db")
    const host = createTestHost(indexDbPath)
    const params = await toRetrievalParams({ query: "dough" })

    // The index has no database file yet
    const startError: unknown = await host.retrieve(params, logger).catch((error: unknown) => error)
    const index = createSearchIndex(indexDbPath, WORD_EMBEDDER, undefined, {
      fileToolsEnabled: true,
    })
    await indexNote(index, BREAD_NOTE)
    const nextRetrieval = await host.retrieve(params, logger)

    expect(startError).toMatchObject({
      name: "SqliteError",
      message: "unable to open database file",
      code: "SQLITE_CANTOPEN",
    })
    expect(nextRetrieval.candidates.map((candidate) => candidate.path)).toEqual(["bread.md"])
  })

  it("fails a search whose worker cannot start for another reason, and logs that reason", async () => {
    // better-sqlite3 refuses a read-only in-memory database with an error of its own, not SQLite's
    const host = createTestHost(":memory:")
    const requestLogger = createErrorLogger()

    await expect(
      host.retrieve(await toRetrievalParams({ query: "dough" }), requestLogger),
    ).rejects.toThrow(new Error("search worker failed to start"))
    expect(requestLogger.error).toHaveBeenCalledExactlyOnceWith("search worker failed to start", {
      error: "[TypeError]: In-memory/temporary databases cannot be readonly",
    })
  })

  it("refuses the running search, the queued ones and later ones once it closes, without logging", async () => {
    const { index, indexDbPath } = await createFileBackedIndex()
    await indexNote(index, SLOW_NOTE)
    const host = createTestHost(indexDbPath)
    const requestLogger = createErrorLogger()
    const quickParams = await toRetrievalParams({ query: "slowword" })
    await host.retrieve(quickParams, logger)
    const runningWorker = latestWorker()

    const runningSearch = host.retrieve(await toRetrievalParams(SLOW_SEARCH), requestLogger)
    await vi.waitFor(() => expect(runningWorker.postMessage).toHaveBeenCalledTimes(2))
    const queuedSearch = host.retrieve(quickParams, requestLogger)
    const refusals = Promise.allSettled([runningSearch, queuedSearch])
    await host.close()
    const lateSearch = host.retrieve(quickParams, requestLogger)

    const closedError = new Error("search is shutting down")
    await expect(lateSearch).rejects.toThrow(closedError)
    expect(await refusals).toEqual([
      { status: "rejected", reason: closedError },
      { status: "rejected", reason: closedError },
    ])
    expect(vi.mocked(Worker)).toHaveBeenCalledTimes(1)
    expect(requestLogger.error).not.toHaveBeenCalled()
  })

  it("refuses a search without logging when it closes while the worker starts", async () => {
    const { indexDbPath } = await createFileBackedIndex()
    const host = createTestHost(indexDbPath)
    const requestLogger = createErrorLogger()

    const startingSearch = host.retrieve(await toRetrievalParams({ query: "dough" }), requestLogger)
    // One turn lets the host create its worker, which takes far longer to report ready
    await setImmediateAsync()
    const startingWorker = latestWorker()
    const refusal = expect(startingSearch).rejects.toThrow(new Error("search is shutting down"))
    await host.close()

    await refusal
    expect(startingWorker.postMessage).not.toHaveBeenCalled()
    expect(requestLogger.error).not.toHaveBeenCalled()
  })

  it("posts nothing to a worker that reports ready after the host has closed", async () => {
    const { indexDbPath } = await createFileBackedIndex()
    const host = createTestHost(indexDbPath)
    const requestLogger = createErrorLogger()

    const startingSearch = host.retrieve(await toRetrievalParams({ query: "dough" }), requestLogger)
    // One turn lets the host create its worker, which takes far longer to report ready
    await setImmediateAsync()
    const startingWorker = latestWorker()
    const refusal = expect(startingSearch).rejects.toThrow(new Error("search is shutting down"))
    const closing = host.close()
    // The ready message arrives after terminate() starts but before "exit"
    startingWorker.emit("message", { kind: "ready" })
    await closing

    await refusal
    expect(startingWorker.postMessage).not.toHaveBeenCalled()
    expect(requestLogger.error).not.toHaveBeenCalled()
  })
})
