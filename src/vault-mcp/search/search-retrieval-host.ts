import type { Worker } from "node:worker_threads"
import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { isRecord } from "../../utils/is-record.js"
import { createRestartableWorker, requestFromWorker } from "../../utils/restartable-worker.js"
import type { WorkerStop } from "../../utils/restartable-worker.js"
import { siblingModuleUrl } from "../../utils/sibling-module-url.js"
import { IndexIntegrityError } from "./search-helpers.js"
import type {
  RetrieveSearchCandidates,
  SearchRetrieval,
  SearchRetrievalParams,
} from "./search-retrieval.js"
import type { SearchRetrievalSettings } from "./search-statements.js"

export type SearchRetrievalHost = { retrieve: RetrieveSearchCandidates }

/** One search's reads, as the worker receives them. A Buffer posted to a thread arrives there as a
 *  plain Uint8Array. */
export type RetrievalRequest = {
  params: Omit<SearchRetrievalParams, "queryEmbedding"> & { queryEmbedding: Uint8Array | null }
}

/** An error the worker caught, in the parts that survive the trip between threads. */
export type RetrievalError = { name: string; message: string; code?: string }

export type RetrievalReply =
  { kind: "retrieved"; retrieval: SearchRetrieval } | { kind: "failed"; error: RetrievalError }

/** Checks the fields that tell the replies apart and trusts the rest, which only the worker sends
 *  and which the worker's own types already checked. */
const isRetrievalReply = (message: unknown): message is RetrievalReply => {
  if (!isRecord(message)) return false
  if (message.kind === "retrieved") return isRecord(message.retrieval)
  return message.kind === "failed" && isRecord(message.error)
}

/** Rebuilds an error the worker caught, so its callers can tell index damage and a SQLite failure
 *  apart from other errors, as they do for one thrown on this thread. */
const fromRetrievalError = ({ name, message, code }: RetrievalError): Error => {
  if (name === "IndexIntegrityError") return new IndexIntegrityError(message)

  const errorFields = code ? { name, code } : { name }
  return Object.assign(new Error(message), errorFields)
}

/** How long a search may have waited and still run when its turn comes. Its caller has most likely
 *  given up by then, because the MCP SDK's client stops waiting after 60 s by default. */
const MAX_QUEUE_WAIT_MS = 60_000

const WORKER_ENTRY = siblingModuleUrl({
  name: "search-retrieval-worker",
  besideModule: import.meta.url,
})

/**
 * Runs `retrieveSearchCandidates` in one worker thread, one search at a time, so a search that
 * reads a slow disk or a large index never blocks the main thread. The other searches wait their
 * turn, because a second worker would fill a page cache of its own and read from the same disk.
 * - The worker starts at the first search, by which time the index database must exist.
 * - A search that has waited more than MAX_QUEUE_WAIT_MS when its turn comes is rejected without
 *   reading, so that searches nobody waits for do not hold up the ones after them.
 * - An error the retrieval throws, and a SQLite error that keeps the worker from opening the index,
 *   reject that search with the same name, message and `code`.
 * - When the worker otherwise fails to start, crashes or exits, the search it was serving rejects
 *   with an error that names no path on the server, and the cause is logged. The next search gets a
 *   fresh worker. A search never reads on the main thread instead.
 * - The host never stops the worker. The worker does not keep the process from exiting, but the
 *   exit waits for a running SQLite query.
 */
export const createSearchRetrievalHost = (params: {
  indexDbPath: string
  settings: SearchRetrievalSettings
}): SearchRetrievalHost => {
  const { indexDbPath, settings } = params
  const { getReadyWorker } = createRestartableWorker({
    entry: WORKER_ENTRY,
    workerData: { indexDbPath, settings },
  })
  // Mutable because each search joins the queue behind the last one
  let lastRetrieval: Promise<unknown> = Promise.resolve()

  /** The error for a search whose worker is gone. The caller's client sees its message, so the
   *  cause goes to the log. */
  const createWorkerFailureError = (
    failure: { message: string; cause: string },
    logger: Logger,
  ): Error => {
    logger.error(failure.message, { error: failure.cause })
    return new Error(failure.message)
  }

  const getWorkerForSearch = async (logger: Logger): Promise<Worker> => {
    try {
      return await getReadyWorker()
    } catch (error) {
      // The tool layer picks its advice about the index by this code (coded-error-remedy.ts). Node
      // keeps the code of an error the worker throws.
      if (isErrnoException(error) && error.code.startsWith("SQLITE_")) throw error

      throw createWorkerFailureError(
        { message: "search worker failed to start", cause: describeError(error) },
        logger,
      )
    }
  }

  /** The retrieval a finished request gives its search. Throws for every other end. */
  const toRetrieval = (
    requestEnd: RetrievalReply | WorkerStop,
    logger: Logger,
  ): SearchRetrieval => {
    if (requestEnd.kind === "retrieved") return requestEnd.retrieval

    const stoppedMessage = "search worker stopped during a search"
    switch (requestEnd.kind) {
      case "failed":
        throw fromRetrievalError(requestEnd.error)
      case "crashed":
        throw createWorkerFailureError(
          { message: stoppedMessage, cause: describeError(requestEnd.error) },
          logger,
        )
      case "exited":
        throw createWorkerFailureError(
          { message: stoppedMessage, cause: `worker exited with code ${requestEnd.exitCode}` },
          logger,
        )
    }
  }

  const retrieve: RetrieveSearchCandidates = (searchParams, logger) => {
    const queuedAtMs = performance.now()

    const runInTurn = async (): Promise<SearchRetrieval & { queueMs: number }> => {
      const waitForTurnMs = Math.round(performance.now() - queuedAtMs)

      if (waitForTurnMs > MAX_QUEUE_WAIT_MS) {
        logger.warn("search not run after a long wait", { queueMs: waitForTurnMs })
        throw new Error(
          `the search was not run, because it waited more than ${MAX_QUEUE_WAIT_MS / 1000} s behind other searches`,
        )
      }

      const readyWorker = await getWorkerForSearch(logger)
      const queueMs = Math.round(performance.now() - queuedAtMs)

      const request: RetrievalRequest = { params: searchParams }

      // The request has no time limit, because stopping the worker would wait for the running SQLite
      // query anyway
      const requestEnd = await requestFromWorker({
        readyWorker,
        request,
        // Requests to this worker never overlap, so any retrieval reply answers this one
        isReply: isRetrievalReply,
      })
      return { ...toRetrieval(requestEnd, logger), queueMs }
    }

    // A promise chain is the queue: each search starts from the one before it. allSettled lets a
    // failed search release the next one, while the failure still reaches its own caller.
    const retrieval = Promise.allSettled([lastRetrieval]).then(runInTurn)
    lastRetrieval = retrieval
    return retrieval
  }

  return { retrieve }
}
