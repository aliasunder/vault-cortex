/**
 * Worker-thread entry that runs `retrieveSearchCandidates` off the main thread, on a read-only
 * connection of its own. `search-retrieval-host.ts` starts it with `{ indexDbPath, settings }` as
 * `workerData`. The worker posts `{ kind: "ready" }`, which `restartable-worker.ts` waits for, once
 * its statements are prepared, then answers each `{ requestId, params }` with the retrieval or the
 * error that ended it.
 */
import { parentPort, workerData } from "node:worker_threads"
import Database from "better-sqlite3"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { isRecord } from "../../utils/is-record.js"
import type { RetrievalError, RetrievalReply, RetrievalRequest } from "./search-retrieval-host.js"
import { retrieveSearchCandidates } from "./search-retrieval.js"
import { prepareSearchStatements, registerSearchExtensions } from "./search-statements.js"
import type { SearchRetrievalSettings } from "./search-statements.js"

type SearchWorkerData = { indexDbPath: string; settings: SearchRetrievalSettings }

/** Checks the required fields and trusts `ranking`, which the host's own types already checked. */
const isSearchWorkerData = (data: unknown): data is SearchWorkerData => {
  if (!isRecord(data) || typeof data.indexDbPath !== "string") return false
  if (!isRecord(data.settings)) return false
  return (
    typeof data.settings.fileToolsEnabled === "boolean" &&
    typeof data.settings.embeddingEnabled === "boolean"
  )
}

/** Checks the fields that tell a request apart and trusts `params`, which only the host sends and
 *  which the host's own types already checked. */
const isRetrievalRequest = (message: unknown): message is RetrievalRequest => {
  return isRecord(message) && typeof message.requestId === "number" && isRecord(message.params)
}

/** The parts of an error the host rebuilds it from, because an error posted as a message loses its
 *  class, its `code` and a custom `name`. */
const toRetrievalError = (error: unknown): RetrievalError => {
  if (!(error instanceof Error)) return { name: "Error", message: String(error) }
  return {
    name: error.name,
    message: error.message,
    ...(isErrnoException(error) ? { code: error.code } : {}),
  }
}

const port = parentPort

if (!port) throw new Error("search-retrieval-worker.ts must run as a worker thread")
if (!isSearchWorkerData(workerData)) {
  throw new Error("search-retrieval-worker.ts needs { indexDbPath, settings }")
}

const { indexDbPath, settings } = workerData
// Waits up to 5 s for a lock, better-sqlite3's default and the busy_timeout search-index.ts sets
const db = new Database(indexDbPath, { readonly: true })
registerSearchExtensions(db)
const retrievalContext = {
  db,
  statements: prepareSearchStatements(db, settings),
  ranking: settings.ranking,
}

const answerRequest = ({ requestId, params }: RetrievalRequest): RetrievalReply => {
  const { queryEmbedding } = params

  try {
    const retrieval = retrieveSearchCandidates(retrievalContext, {
      ...params,
      // A Buffer arrives as a plain Uint8Array, and better-sqlite3 documents only a Buffer as a
      // value to bind (https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md)
      queryEmbedding:
        queryEmbedding &&
        Buffer.from(queryEmbedding.buffer, queryEmbedding.byteOffset, queryEmbedding.byteLength),
    })
    return { kind: "retrieved", requestId, retrieval }
  } catch (error) {
    return { kind: "failed", requestId, error: toRetrievalError(error) }
  }
}

port.on("message", (message: unknown) => {
  if (isRetrievalRequest(message)) port.postMessage(answerRequest(message))
})

port.postMessage({ kind: "ready" })
