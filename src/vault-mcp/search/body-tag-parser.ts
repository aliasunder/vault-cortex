import { setImmediate as setImmediateAsync } from "node:timers/promises"
import { Worker } from "node:worker_threads"
import type { Logger } from "../../logger.js"
import { hasTagCandidate } from "../obsidian-markdown/body-tags.js"
import { describeError } from "../../utils/describe-error.js"
import { siblingModuleUrl } from "../../utils/sibling-module-url.js"

/** How one note's body-tag parse ended.
 *  - "parsed" carries the tags; "no-candidate", "over-limit" and "failed"
 *    index the note with none.
 *  - "unavailable" (the worker could not start) and "closed" (the server is
 *    shutting down) say nothing about the note, so the index keeps its stored tags.
 *  - "dropped" comes only with a newer event for the note, whose own read or
 *    removal replaces it. */
export type BodyTagParseResult =
  | { outcome: "parsed"; tags: string[] }
  | { outcome: "no-candidate" }
  | { outcome: "over-limit" }
  | { outcome: "failed" }
  | { outcome: "unavailable" }
  | { outcome: "dropped" }
  | { outcome: "closed" }

export type BodyTagParser = {
  parse: (
    params: { notePath: string; body: string; signal?: AbortSignal | undefined },
    logger: Logger,
  ) => Promise<BodyTagParseResult>
  close: () => Promise<void>
}

/** The server's limit on one note's body-tag parse, before the note is indexed
 *  without body tags. Normal notes parse in about a millisecond, so only a
 *  pathological note reaches it, and each such note delays the notes queued
 *  behind it by at most this. */
export const BODY_TAG_PARSE_TIMEOUT_MS = 2_000

/** A parse result's tags, which are none unless it parsed. Callers handle
 *  "unavailable" and "closed" before this, because those keep the stored tags. */
export const bodyTagsFromParseResult = (
  result: Exclude<BodyTagParseResult, { outcome: "unavailable" | "closed" }>,
): string[] => {
  return result.outcome === "parsed" ? result.tags : []
}

type ParseJob = {
  notePath: string
  body: string
  signal: AbortSignal | undefined
  logger: Logger
  settle: (result: BodyTagParseResult) => void
}

type ParseReply =
  | { kind: "parsed"; requestId: number; tags: string[] }
  | { kind: "failed"; requestId: number; reason: string }

type WorkerReply = { kind: "ready" } | ParseReply

/** How a job posted to the worker ended: the worker's reply, or whichever of
 *  the others came before one. */
type JobEnd =
  | ParseReply
  | { kind: "crashed"; error: Error }
  | { kind: "exited"; exitCode: number }
  | { kind: "over-limit" }

const isWorkerReply = (message: unknown): message is WorkerReply => {
  if (typeof message !== "object" || message === null || !("kind" in message)) return false
  if (message.kind === "ready") return true
  if (!("requestId" in message) || typeof message.requestId !== "number") return false
  if (message.kind === "failed") return "reason" in message && typeof message.reason === "string"
  if (message.kind !== "parsed") return false
  if (!("tags" in message) || !Array.isArray(message.tags)) return false
  return message.tags.every((tag: unknown) => typeof tag === "string")
}

const WORKER_ENTRY = siblingModuleUrl({ name: "body-tag-worker", besideModule: import.meta.url })

/**
 * Runs `parseBodyTags` in one worker thread, one note at a time, so a note
 * that parses slowly never blocks the main thread. remark-parse 8, like
 * Obsidian's own parser, slows quadratically on long paragraphs full of `_`,
 * `[` or `=`, so a limit on a body's size would not bound its time, and
 * `timeoutMs` does.
 * - A body with no tag candidate resolves "no-candidate" without the worker.
 * - A note's limit starts when it is posted to a worker that reported ready, so
 *   queue wait and worker start-up never count against it. An answer already
 *   waiting to be read when the limit fires still counts.
 * - Past the limit, the worker is terminated and the note resolves
 *   "over-limit"; a parser throw, a worker crash or a worker exit resolves
 *   "failed". Each logs an error naming the note. After an over-limit note, a
 *   crash or an exit, the next note gets a fresh worker; after a parser throw,
 *   the worker is still healthy and stays in place.
 * - A worker that fails to start resolves the note "unavailable" and logs an
 *   error; the next note tries a fresh worker.
 * - A queued note whose signal aborted resolves "dropped" without parsing.
 * - `close()` resolves every pending note "closed" and starts no new worker. A
 *   later parse resolves "closed" too, even for a body with no tag candidate.
 */
export const createBodyTagParser = (params: { timeoutMs: number }): BodyTagParser => {
  const { timeoutMs } = params

  // Mutable because the queue drains one job at a time across async events:
  // the worker is replaced after a timeout or exit, the active job changes as
  // each job finishes, and close() turns the parser off for good.
  const queue: ParseJob[] = []
  let worker: Worker | null = null
  // Resolves once the worker reports ready. `worker` is set before that, so
  // close() can stop one that is still starting
  let workerReady: Promise<Worker> | null = null
  let draining = false
  let nextRequestId = 0
  let closed = false

  /** Starts a worker and resolves once it reports ready, or rejects when it
   *  fails to load. The worker is unref'd, so while starting or idle it never
   *  keeps a process alive; a posted job still does, through its limit timer. */
  const startWorker = (): Promise<Worker> => {
    const startingWorker = new Worker(WORKER_ENTRY)
    startingWorker.unref()
    worker = startingWorker

    // Attached for the worker's whole life, so that no note is posted to a
    // worker that has stopped, and the note after a failed start gets a fresh
    // worker. A worker that dies on an uncaught error, such as running out of
    // memory, also needs a listener for "error": with none, Node rethrows it on
    // the main thread and the server exits.
    const forgetStoppedWorker = (): void => {
      if (worker !== startingWorker) return

      worker = null
      workerReady = null
    }
    startingWorker.on("error", forgetStoppedWorker)
    startingWorker.on("exit", forgetStoppedWorker)

    return new Promise((resolveReady, rejectReady) => {
      const handleReadyMessage = (message: unknown): void => {
        if (!isWorkerReply(message) || message.kind !== "ready") return

        startingWorker.off("message", handleReadyMessage)
        startingWorker.off("error", rejectReady)
        startingWorker.off("exit", handleEarlyExit)
        resolveReady(startingWorker)
      }
      const handleEarlyExit = (exitCode: number): void => {
        rejectReady(new Error(`worker exited with code ${exitCode} before it was ready`))
      }

      startingWorker.on("message", handleReadyMessage)
      startingWorker.once("error", rejectReady)
      startingWorker.once("exit", handleEarlyExit)
    })
  }

  /** Drops the current worker so the next job starts a fresh one. */
  const discardWorker = async (): Promise<void> => {
    const discardedWorker = worker
    worker = null
    workerReady = null

    if (discardedWorker) await discardedWorker.terminate()
  }

  /** The ready worker, starting one when there is none; null when it fails to
   *  start, which is a fault in the build or the host, not in the note. `job`
   *  names the note the failure is logged against. */
  const getReadyWorker = async (job: ParseJob): Promise<Worker | null> => {
    // Inside the try, because the Worker constructor itself throws when Node
    // cannot create the thread
    try {
      workerReady ??= startWorker()
      return await workerReady
    } catch (error) {
      // close() terminates a starting worker, which is not a failure to log
      if (closed) return null
      job.logger.error("body-tag worker failed to start; note keeps its stored body tags", {
        path: job.notePath,
        error: describeError(error),
      })
      return null
    }
  }

  /** Posts one job to the worker and resolves with how it ended. */
  const parseInWorker = async (job: ParseJob, readyWorker: Worker): Promise<JobEnd> => {
    const requestId = nextRequestId++
    const { promise: ended, resolve: endJob } = Promise.withResolvers<JobEnd>()

    const handleReply = (message: unknown): void => {
      if (!isWorkerReply(message) || message.kind === "ready") return
      if (message.requestId === requestId) endJob(message)
    }
    const handleError = (error: Error): void => endJob({ kind: "crashed", error })
    const handleExit = (exitCode: number): void => endJob({ kind: "exited", exitCode })
    const passLimit = async (): Promise<void> => {
      // A synchronous search query or model run can block the main thread past
      // the limit. This timer then fires before the worker's finished reply is
      // read, so one turn of the event loop lets that reply end the job first.
      await setImmediateAsync()

      endJob({ kind: "over-limit" })
    }

    readyWorker.on("message", handleReply)
    readyWorker.once("error", handleError)
    readyWorker.once("exit", handleExit)
    const limitTimer = setTimeout(() => void passLimit(), timeoutMs)
    readyWorker.postMessage({ requestId, body: job.body })

    const jobEnd = await ended
    clearTimeout(limitTimer)
    readyWorker.off("message", handleReply)
    readyWorker.off("error", handleError)
    readyWorker.off("exit", handleExit)
    return jobEnd
  }

  /** The result a finished job gives its note. Logs each end that leaves the
   *  note without body tags. */
  const toParseResult = (job: ParseJob, jobEnd: JobEnd): BodyTagParseResult => {
    const { notePath: path, logger } = job

    if (jobEnd.kind === "parsed") return { outcome: "parsed", tags: jobEnd.tags }
    // close() stops the worker mid-job, which is not a failure to log
    if (closed) return { outcome: "closed" }

    switch (jobEnd.kind) {
      case "failed":
        logger.error("body-tag parser failed on a note; indexed without body tags", {
          path,
          error: jobEnd.reason,
        })
        return { outcome: "failed" }
      case "crashed":
        logger.error("body-tag worker failed while parsing a note; indexed without body tags", {
          path,
          error: describeError(jobEnd.error),
        })
        return { outcome: "failed" }
      case "exited":
        logger.error("body-tag worker exited while parsing a note; indexed without body tags", {
          path,
          exitCode: jobEnd.exitCode,
        })
        return { outcome: "failed" }
      case "over-limit":
        logger.error("body-tag parsing passed its time limit; indexed without body tags", {
          path,
          timeoutMs,
        })
        return { outcome: "over-limit" }
    }
  }

  /** Runs queued jobs one at a time until the queue is empty or the parser
   *  closes. It never rejects: every failure settles its job as an outcome. */
  const drainQueue = async (): Promise<void> => {
    if (draining) return

    draining = true

    while (!closed) {
      // shift() takes from the array parse() and close() also use, in place
      const job = queue.shift()

      if (!job) break
      if (job.signal?.aborted) {
        job.settle({ outcome: "dropped" })
        continue
      }

      const readyWorker = await getReadyWorker(job)

      // close() during start-up already terminated the worker, ready or not
      if (closed) {
        job.settle({ outcome: "closed" })
        break
      }
      if (!readyWorker) {
        job.settle({ outcome: "unavailable" })
        continue
      }

      const jobEnd = await parseInWorker(job, readyWorker)
      job.settle(toParseResult(job, jobEnd))

      // The worker is still parsing the note that passed its limit. The next
      // job waits until it has stopped, so the two never run at once.
      if (jobEnd.kind === "over-limit") await discardWorker()
    }
    draining = false
  }

  const parse: BodyTagParser["parse"] = (params, logger) => {
    const { notePath, body, signal } = params

    if (closed) return Promise.resolve({ outcome: "closed" })
    if (!hasTagCandidate(body)) return Promise.resolve({ outcome: "no-candidate" })

    return new Promise((settle) => {
      queue.push({ notePath, body, signal, logger, settle })
      // Detached on purpose: parse() resolves through the job's settle, and
      // drainQueue never rejects
      void drainQueue()
    })
  }

  const close: BodyTagParser["close"] = async () => {
    closed = true

    // Empties the shared queue in place, so a running drainQueue sees no more jobs
    const pendingJobs = queue.splice(0)
    for (const job of pendingJobs) job.settle({ outcome: "closed" })
    await discardWorker()
  }

  return { parse, close }
}
