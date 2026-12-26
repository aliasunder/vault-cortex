import { Worker } from "node:worker_threads"
import { isRecord } from "./is-record.js"

export type RestartableWorker = {
  /** The ready worker, started first when none runs. Rejects when it fails to start, and the next
   *  call then starts another. */
  getReadyWorker: () => Promise<Worker>
  /** Stops the current worker, ready or still starting, and resolves once it has exited. */
  stop: () => Promise<void>
}

const isReadyMessage = (message: unknown): boolean => {
  return isRecord(message) && message.kind === "ready"
}

/** Resolves with a starting worker once it reports ready. Rejects when it fails or exits first. */
const waitUntilReady = (startingWorker: Worker): Promise<Worker> => {
  return new Promise((resolveReady, rejectReady) => {
    const handleReadyMessage = (message: unknown): void => {
      if (!isReadyMessage(message)) return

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

/** How a request ended when the worker stopped before it replied. */
export type WorkerStop = { kind: "crashed"; error: Error } | { kind: "exited"; exitCode: number }

/** Posts one request to a ready worker and resolves with the message `isReply` accepts, or with how
 *  the worker stopped before one came. When requests to one worker can overlap, `isReply` must accept
 *  only the reply to its own request. */
export const requestFromWorker = async <Reply>(params: {
  readyWorker: Worker
  request: unknown
  isReply: (message: unknown) => message is Reply
}): Promise<Reply | WorkerStop> => {
  const { readyWorker, request, isReply } = params
  const { promise: ended, resolve: endRequest } = Promise.withResolvers<Reply | WorkerStop>()

  const handleMessage = (message: unknown): void => {
    if (isReply(message)) endRequest(message)
  }
  const handleError = (error: Error): void => endRequest({ kind: "crashed", error })
  const handleExit = (exitCode: number): void => endRequest({ kind: "exited", exitCode })

  readyWorker.on("message", handleMessage)
  readyWorker.once("error", handleError)
  readyWorker.once("exit", handleExit)

  // postMessage throws when it cannot clone the request. The worker keeps running after that, so a
  // listener left on it would stay for the worker's whole life.
  try {
    readyWorker.postMessage(request)
    return await ended
  } finally {
    readyWorker.off("message", handleMessage)
    readyWorker.off("error", handleError)
    readyWorker.off("exit", handleExit)
  }
}

/**
 * One worker thread, started on first use and again after it stops, whatever stopped it.
 * - The worker's entry module posts `{ kind: "ready" }` once it can take messages.
 * - The worker is unref'd, so on its own it never keeps the process alive, starting, idle or busy.
 */
export const createRestartableWorker = (params: {
  entry: URL
  workerData?: unknown
}): RestartableWorker => {
  const { entry, workerData } = params

  // Mutable because a worker that stops is replaced by the next call
  let worker: Worker | null = null
  // Resolves once the worker reports ready. `worker` is set before that, so
  // stop() can stop one that is still starting
  let workerReady: Promise<Worker> | null = null

  const startWorker = (): Promise<Worker> => {
    const startingWorker = new Worker(entry, { workerData })
    startingWorker.unref()
    worker = startingWorker

    // Attached for the worker's whole life, so that no caller gets a worker
    // that has stopped, and the call after a failed start gets a fresh worker.
    // A worker that dies on an uncaught error, such as running out of memory,
    // also needs a listener for "error": with none, Node rethrows it on the
    // main thread and the process exits.
    const forgetStoppedWorker = (): void => {
      // A crash emits "error" and then "exit", and a caller can start the
      // replacement in between, which the late "exit" must not forget
      if (worker !== startingWorker) return

      worker = null
      workerReady = null
    }
    startingWorker.on("error", forgetStoppedWorker)
    startingWorker.on("exit", forgetStoppedWorker)

    return waitUntilReady(startingWorker)
  }

  // Async, so the Worker constructor's own throw, when Node cannot create the
  // thread, rejects like any other failed start
  const getReadyWorker: RestartableWorker["getReadyWorker"] = async () => {
    workerReady ??= startWorker()
    const readyWorker = await workerReady

    // After the main thread was busy, Node can emit "ready" and "exit" in one turn, so the worker
    // is gone before this line runs. A caller given that worker would wait for events that have
    // already fired.
    if (worker !== readyWorker) throw new Error("worker stopped as soon as it was ready")
    return readyWorker
  }

  const stop: RestartableWorker["stop"] = async () => {
    // Its "exit" listener forgets the worker, so the next call starts a fresh one
    await worker?.terminate()
  }

  return { getReadyWorker, stop }
}
