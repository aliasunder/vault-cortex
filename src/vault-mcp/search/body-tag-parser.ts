import { setImmediate as setImmediateAsync } from "node:timers/promises"
import type { Worker } from "node:worker_threads"
import type { Logger } from "../../logger.js"
import { hasTagCandidate, type BodyTag } from "../obsidian-markdown/body-tags.js"
import { describeError } from "../../utils/describe-error.js"
import { isRecord } from "../../utils/is-record.js"
import { createRestartableWorker, requestFromWorker } from "../../utils/restartable-worker.js"
import type { WorkerStop } from "../../utils/restartable-worker.js"
import { siblingModuleUrl } from "../../utils/sibling-module-url.js"

/** How one note's body-tag parse ended.
 *  - "parsed" carries the tags and where each one is.
 *  - "no-candidate": the body cannot hold a tag.
 *  - "over-limit" and "failed": the body could not be parsed. The index stores
 *    the note with no body tags.
 *  - "unavailable" (the worker could not start) and "closed" (the server is
 *    shutting down) say nothing about the note, so the index keeps its stored tags.
 *  - "dropped": the caller's `signal` was aborted. Only the index passes one, for
 *    a newer event for the note, whose own read or removal replaces this one. */
export type BodyTagParseResult =
  | { outcome: "parsed"; tags: BodyTag[] }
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

/** The server's limit on one note's body-tag parse, which then ends as
 *  "over-limit". Normal notes parse in about a millisecond, so only a
 *  pathological note reaches it, and each such note delays the notes queued
 *  behind it by at most this. */
export const BODY_TAG_PARSE_TIMEOUT_MS = 2_000

/** The tag names the index stores for a parse result, which are none unless it
 *  parsed. Callers handle "unavailable" and "closed" before this, because those
 *  keep the stored tags. */
export const bodyTagNamesFromParseResult = (
  result: Exclude<BodyTagParseResult, { outcome: "unavailable" | "closed" }>,
): string[] => {
  return result.outcome === "parsed" ? result.tags.map(({ name }) => name) : []
}

type ParseJob = {
  notePath: string
  body: string
  signal: AbortSignal | undefined
  logger: Logger
  settle: (result: BodyTagParseResult) => void
}

type ParseReply =
  | { kind: "parsed"; requestId: number; tags: BodyTag[] }
  | { kind: "failed"; requestId: number; reason: string }

/** How a job posted to the worker ended: the worker's reply, or whichever of
 *  the others came before one. */
type JobEnd = ParseReply | WorkerStop | { kind: "over-limit" }

const isBodyTag = (value: unknown): value is BodyTag => {
  return isRecord(value) && typeof value.name === "string" && typeof value.nameStart === "number"
}

const isParseReply = (message: unknown): message is ParseReply => {
  if (!isRecord(message) || typeof message.requestId !== "number") return false
  if (message.kind === "failed") return typeof message.reason === "string"
  if (message.kind !== "parsed" || !Array.isArray(message.tags)) return false
  return message.tags.every(isBodyTag)
}

const WORKER_ENTRY = siblingModuleUrl({ name: "body-tag-worker", besideModule: import.meta.url })

/**
 * Runs `locateBodyTags` in one worker thread, one note at a time, so a note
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
 * - `close()` resolves every pending note "closed", stops the current worker
 *   and resolves once it has exited, and starts no new worker. A later parse
 *   resolves "closed" too, even for a body with no tag candidate.
 */
export const createBodyTagParser = (params: { timeoutMs: number }): BodyTagParser => {
  const { timeoutMs } = params

  const { getReadyWorker, stop: stopWorker } = createRestartableWorker({ entry: WORKER_ENTRY })
  // Mutable because the queue drains one job at a time across async events:
  // the active job changes as each job finishes, and close() turns the parser
  // off for good.
  const queue: ParseJob[] = []
  let draining = false
  let nextRequestId = 0
  let closed = false

  /** The ready worker, starting one when there is none; null when it fails to
   *  start, which is a fault in the build or the host, not in the note. `job`
   *  names the note the failure is logged against. */
  const getWorkerForJob = async (job: ParseJob): Promise<Worker | null> => {
    try {
      return await getReadyWorker()
    } catch (error) {
      // close() terminates a starting worker, which is not a failure to log
      if (closed) return null
      job.logger.error("body-tag worker failed to start; the note's body tags were not read", {
        path: job.notePath,
        error: describeError(error),
      })
      return null
    }
  }

  /** Posts one job to the worker and resolves with how it ended. */
  const parseInWorker = async (job: ParseJob, readyWorker: Worker): Promise<JobEnd> => {
    const requestId = nextRequestId++
    const isReplyToJob = (message: unknown): message is ParseReply => {
      return isParseReply(message) && message.requestId === requestId
    }
    const { promise: limitPassed, resolve: endAtLimit } = Promise.withResolvers<{
      kind: "over-limit"
    }>()
    const passLimit = async (): Promise<void> => {
      // A synchronous index query or model run can block the main thread past
      // the limit. This timer then fires before the worker's finished reply is
      // read, so one turn of the event loop lets that reply end the job first.
      await setImmediateAsync()

      endAtLimit({ kind: "over-limit" })
    }

    const limitTimer = setTimeout(() => void passLimit(), timeoutMs)
    const requestEnd = requestFromWorker({
      readyWorker,
      request: { requestId, body: job.body },
      isReply: isReplyToJob,
    })
    const jobEnd = await Promise.race([requestEnd, limitPassed])
    clearTimeout(limitTimer)
    return jobEnd
  }

  /** The result a finished job gives its note. Logs each end that leaves the
   *  note's body tags unread. */
  const toParseResult = (job: ParseJob, jobEnd: JobEnd): BodyTagParseResult => {
    const { notePath: path, logger } = job

    if (jobEnd.kind === "parsed") return { outcome: "parsed", tags: jobEnd.tags }
    // close() stops the worker mid-job, which is not a failure to log
    if (closed) return { outcome: "closed" }

    switch (jobEnd.kind) {
      case "failed":
        logger.error("body-tag parser failed on a note; the note's body tags were not read", {
          path,
          error: jobEnd.reason,
        })
        return { outcome: "failed" }
      case "crashed":
        logger.error(
          "body-tag worker failed while parsing a note; the note's body tags were not read",
          {
            path,
            error: describeError(jobEnd.error),
          },
        )
        return { outcome: "failed" }
      case "exited":
        logger.error(
          "body-tag worker exited while parsing a note; the note's body tags were not read",
          {
            path,
            exitCode: jobEnd.exitCode,
          },
        )
        return { outcome: "failed" }
      case "over-limit":
        logger.error("body-tag parsing passed its time limit; the note's body tags were not read", {
          path,
          timeoutMs,
        })
        return { outcome: "over-limit" }
    }
  }

  /** Runs one queued job and resolves with its note's result. */
  const runJob = async (job: ParseJob): Promise<BodyTagParseResult> => {
    if (job.signal?.aborted) return { outcome: "dropped" }

    const readyWorker = await getWorkerForJob(job)

    // close() during start-up already terminated the worker, ready or not
    if (closed) return { outcome: "closed" }
    if (!readyWorker) return { outcome: "unavailable" }

    return toParseResult(job, await parseInWorker(job, readyWorker))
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

      const parseResult = await runJob(job)
      job.settle(parseResult)

      // The worker is still parsing the note that passed its limit. The next
      // job waits until it has stopped, so the two never run at once.
      if (parseResult.outcome === "over-limit") await stopWorker()
    }
    draining = false
  }

  const parse: BodyTagParser["parse"] = ({ notePath, body, signal }, logger) => {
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
    await stopWorker()
  }

  return { parse, close }
}
