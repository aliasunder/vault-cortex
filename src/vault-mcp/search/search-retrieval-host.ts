import type { Worker } from "node:worker_threads"
import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { isRecord } from "../../utils/is-record.js"
import { createRestartableWorker } from "../../utils/restartable-worker.js"
import { siblingModuleUrl } from "../../utils/sibling-module-url.js"
import { IndexIntegrityError } from "./search-helpers.js"
import type {
  RetrieveSearchCandidates,
  SearchRetrieval,
  SearchRetrievalParams,
} from "./search-retrieval.js"
import type { SearchRetrievalSettings } from "./search-statements.js"

export type SearchRetrievalHost = {
  retrieve: RetrieveSearchCandidates
  close: () => Promise<void>
}

/** One search's reads, as the worker receives them. */
export type RetrievalRequest = {
  requestId: number
  params: Omit<SearchRetrievalParams, "queryEmbedding"> & { queryEmbedding: Uint8Array | null }
}

/** An error the worker caught, in the parts that survive the trip between threads. */
export type RetrievalError = { name: string; message: string; code?: string }

export type RetrievalReply =
  | { kind: "retrieved"; requestId: number; retrieval: SearchRetrieval }
  | { kind: "failed"; requestId: number; error: RetrievalError }

/** How a request posted to the worker ended: the worker's reply, or whichever of the others came
 *  before one. */
type RetrievalEnd =
  RetrievalReply | { kind: "crashed"; error: Error } | { kind: "exited"; exitCode: number }

/** Checks the fields that tell the replies apart and trusts the rest, which only the worker sends
 *  and which the worker's own types already checked. */
const isRetrievalReply = (message: unknown): message is RetrievalReply => {
  if (!isRecord(message) || typeof message.requestId !== "number") return false
  if (message.kind === "retrieved") return isRecord(message.retrieval)
  return message.kind === "failed" && isRecord(message.error)
}

/** Rebuilds an error the worker caught, so its callers can tell index damage and a SQLite failure
 *  apart from other errors, as they do for one thrown on this thread. */
const fromRetrievalError = ({ name, message, code }: RetrievalError): Error => {
  if (name === "IndexIntegrityError") return new IndexIntegrityError(message)
  return Object.assign(new Error(message), { name }, code ? { code } : {})
}

const WORKER_ENTRY = siblingModuleUrl({
  name: "search-retrieval-worker",
  besideModule: import.meta.url,
})

/**
 * Runs `retrieveSearchCandidates` in one worker thread, one search at a time, so a search that
 * reads a slow disk or a large index never blocks the main thread. The other searches wait their
 * turn, because a second worker would fill a page cache of its own and read from the same disk.
 * - The worker starts at the first search, by which time the index database must exist.
 * - An error the retrieval throws, and a SQLite error that keeps the worker from opening the index,
 *   reject that search with the same name, message and `code`.
 * - When the worker otherwise fails to start, crashes or exits, the search it was serving rejects
 *   with an error that names no path on the server, and the cause is logged. The next search gets a
 *   fresh worker. A search never reads on the main thread instead.
 * - `close()` stops the worker and rejects the running search, the queued ones and any later one.
 *   Stopping waits for a running SQLite query, which cannot be interrupted.
 */
export const createSearchRetrievalHost = (params: {
  indexDbPath: string
  settings: SearchRetrievalSettings
}): SearchRetrievalHost => {
  const { indexDbPath, settings } = params
  const { getReadyWorker, stop: stopWorker } = createRestartableWorker({
    entry: WORKER_ENTRY,
    workerData: { indexDbPath, settings },
  })
  // Mutable because close() turns the host off for good, each request takes the next id, and each
  // search joins the queue behind the last one
  let closed = false
  let nextRequestId = 0
  let lastRetrieval: Promise<unknown> = Promise.resolve()

  const throwIfClosed = (): void => {
    if (closed) throw new Error("search is shutting down")
  }

  /** The error for a search whose worker is gone. The caller's client sees its message, so the
   *  cause goes to the log. */
  const reportWorkerFailure = (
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
      // close() terminates a starting worker, which is not a failure to log
      throwIfClosed()
      // The tool layer picks its advice about the index by this code (coded-error-remedy.ts). Node
      // keeps the code of an error the worker throws, though not of one it posts.
      if (isErrnoException(error) && error.code.startsWith("SQLITE_")) throw error

      throw reportWorkerFailure(
        { message: "search worker failed to start", cause: describeError(error) },
        logger,
      )
    }
  }

  /** Posts one request to the worker and resolves with how it ended. It has no time limit, because
   *  stopping the worker would wait for the running SQLite query anyway. */
  const retrieveInWorker = async (
    readyWorker: Worker,
    request: RetrievalRequest,
  ): Promise<RetrievalEnd> => {
    const { promise: ended, resolve: endRequest } = Promise.withResolvers<RetrievalEnd>()

    const handleReply = (message: unknown): void => {
      if (isRetrievalReply(message) && message.requestId === request.requestId) endRequest(message)
    }
    const handleError = (error: Error): void => endRequest({ kind: "crashed", error })
    const handleExit = (exitCode: number): void => endRequest({ kind: "exited", exitCode })

    readyWorker.on("message", handleReply)
    readyWorker.once("error", handleError)
    readyWorker.once("exit", handleExit)
    readyWorker.postMessage(request)

    const requestEnd = await ended
    readyWorker.off("message", handleReply)
    readyWorker.off("error", handleError)
    readyWorker.off("exit", handleExit)
    return requestEnd
  }

  /** The retrieval a finished request gives its search. Throws for every other end. */
  const toRetrieval = (requestEnd: RetrievalEnd, logger: Logger): SearchRetrieval => {
    if (requestEnd.kind === "retrieved") return requestEnd.retrieval
    // close() stops the worker in the middle of a search, which is not a failure to log
    throwIfClosed()

    const stoppedMessage = "search worker stopped during a search"
    switch (requestEnd.kind) {
      case "failed":
        throw fromRetrievalError(requestEnd.error)
      case "crashed":
        throw reportWorkerFailure(
          { message: stoppedMessage, cause: describeError(requestEnd.error) },
          logger,
        )
      case "exited":
        throw reportWorkerFailure(
          { message: stoppedMessage, cause: `worker exited with code ${requestEnd.exitCode}` },
          logger,
        )
    }
  }

  const retrieve: RetrieveSearchCandidates = (searchParams, logger) => {
    const queuedAtMs = performance.now()

    const runInTurn = async (): Promise<SearchRetrieval & { queueMs: number }> => {
      throwIfClosed()
      const readyWorker = await getWorkerForSearch(logger)
      // close() during start-up already terminated the worker, ready or not
      throwIfClosed()

      const queueMs = Math.round(performance.now() - queuedAtMs)
      const requestId = nextRequestId++
      const requestEnd = await retrieveInWorker(readyWorker, { requestId, params: searchParams })
      return { ...toRetrieval(requestEnd, logger), queueMs }
    }

    // A promise chain is the queue: each search starts from the one before it. allSettled lets a
    // failed search release the next one, while the failure still reaches its own caller.
    const retrieval = Promise.allSettled([lastRetrieval]).then(runInTurn)
    lastRetrieval = retrieval
    return retrieval
  }

  const close: SearchRetrievalHost["close"] = async () => {
    closed = true
    await stopWorker()
  }

  return { retrieve, close }
}
