import { execFile } from "node:child_process"
import { once } from "node:events"
import { promisify } from "node:util"
import type { Worker } from "node:worker_threads"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { latestWorker } from "../../__tests__/helpers/latest-worker.js"
import { createRestartableWorker, requestFromWorker } from "../restartable-worker.js"

// Real workers throughout. The spy lets a test reach a worker that has not reported ready yet
vi.mock("node:worker_threads", { spy: true })

// No test here is about how long a worker takes to start or answer, so a busy machine gets the time
// it needs
vi.setConfig({ testTimeout: 30_000 })

/** A worker entry that runs the given module source. */
const workerEntry = (source: string): URL => {
  return new URL(`data:text/javascript,${encodeURIComponent(source)}`)
}

/** Reports ready, then answers each message with the message and its workerData. */
const ECHO_ENTRY = workerEntry(`
  import { parentPort, workerData } from "node:worker_threads"
  parentPort.on("message", (message) => parentPort.postMessage({ message, workerData }))
  parentPort.postMessage({ kind: "ready" })
`)

const createTestWorker = (params: Parameters<typeof createRestartableWorker>[0]) => {
  const restartableWorker = createRestartableWorker(params)
  onTestFinished(() => restartableWorker.stop())
  return restartableWorker
}

const askWorker = async (worker: Worker, message: string): Promise<unknown> => {
  const answered = once(worker, "message")
  worker.postMessage(message)
  const [answer] = await answered
  return answer
}

describe("createRestartableWorker", () => {
  it("starts one worker with its workerData and gives it to every caller", async () => {
    const { getReadyWorker } = createTestWorker({ entry: ECHO_ENTRY, workerData: "setting" })

    const [firstWorker, secondWorker] = await Promise.all([getReadyWorker(), getReadyWorker()])

    expect(await askWorker(firstWorker, "hello")).toEqual({
      message: "hello",
      workerData: "setting",
    })
    expect(secondWorker).toBe(firstWorker)
    expect(await getReadyWorker()).toBe(firstWorker)
  })

  it("starts a fresh worker after stop() has ended the last one", async () => {
    const { getReadyWorker, stop } = createTestWorker({ entry: ECHO_ENTRY })
    const stoppedWorker = await getReadyWorker()
    const stoppedWorkerExited = once(stoppedWorker, "exit")

    await stop()
    await stoppedWorkerExited
    const freshWorker = await getReadyWorker()

    expect(freshWorker).not.toBe(stoppedWorker)
    expect(await askWorker(freshWorker, "again")).toEqual({
      message: "again",
      workerData: undefined,
    })
  })

  it.each([
    {
      label: "throws while it loads",
      failure: `throw new Error("cannot load")`,
      message: "cannot load",
    },
    {
      label: "exits before it is ready",
      failure: `process.exit(3)`,
      message: "worker exited with code 3 before it was ready",
    },
  ])(
    "rejects when the worker $label, and starts another for the next call",
    async ({ failure, message }) => {
      // - Every worker shares this counter, so only the first one fails.
      // - The message listener keeps the second worker running. Without it, the worker exits right
      //   after "ready" and can be gone before getReadyWorker returns it.
      const startCount = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
      const { getReadyWorker } = createTestWorker({
        entry: workerEntry(`
          import { parentPort, workerData } from "node:worker_threads"
          if (Atomics.add(workerData, 0, 1) === 0) ${failure}
          parentPort.on("message", () => {})
          parentPort.postMessage({ kind: "ready" })
        `),
        workerData: startCount,
      })

      await expect(getReadyWorker()).rejects.toThrow(new Error(message))
      await getReadyWorker()

      expect(startCount[0]).toBe(2)
    },
  )

  it("rejects when the worker stops in the same turn as it reports ready, and starts another for the next call", async () => {
    const { getReadyWorker } = createTestWorker({ entry: ECHO_ENTRY })
    const refusal = expect(getReadyWorker()).rejects.toThrow(
      new Error("worker stopped as soon as it was ready"),
    )
    const stoppedWorker = latestWorker()
    onTestFinished(async () => {
      await stoppedWorker.terminate()
    })

    // Node emits both in one turn when they happened while the main thread was busy
    stoppedWorker.emit("message", { kind: "ready" })
    stoppedWorker.emit("exit", 1)
    await refusal
    const freshWorker = await getReadyWorker()

    expect(freshWorker).not.toBe(stoppedWorker)
    expect(await askWorker(freshWorker, "again")).toEqual({
      message: "again",
      workerData: undefined,
    })
  })

  it("lets the process exit while its worker is idle", async () => {
    const moduleUrl = new URL("../restartable-worker.ts", import.meta.url).href
    // The interval keeps the process alive until the worker is ready
    const script = `
      import { createRestartableWorker } from ${JSON.stringify(moduleUrl)}
      const startUp = setInterval(() => {}, 1_000)
      const entry = new URL(${JSON.stringify(ECHO_ENTRY.href)})
      await createRestartableWorker({ entry }).getReadyWorker()
      console.log("worker is idle")
      clearInterval(startUp)
    `

    // Rejects when the process is still running at the timeout
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", script],
      { timeout: 20_000 },
    )

    expect(stdout).toBe("worker is idle\n")
  })
})

describe("requestFromWorker", () => {
  const countListeners = (worker: Worker): number[] => {
    return ["message", "error", "exit"].map((eventName) => worker.listenerCount(eventName))
  }
  const isAnyMessage = (message: unknown): message is unknown => Boolean(message)

  it("leaves no listener on the worker after it replies", async () => {
    const { getReadyWorker } = createTestWorker({ entry: ECHO_ENTRY })
    const readyWorker = await getReadyWorker()
    const listenersBefore = countListeners(readyWorker)

    const reply = await requestFromWorker({ readyWorker, request: "hello", isReply: isAnyMessage })

    expect(reply).toEqual({ message: "hello", workerData: undefined })
    expect(countListeners(readyWorker)).toEqual(listenersBefore)
  })

  it("leaves no listener on the worker after a request that cannot be cloned", async () => {
    const { getReadyWorker } = createTestWorker({ entry: ECHO_ENTRY })
    const readyWorker = await getReadyWorker()
    const listenersBefore = countListeners(readyWorker)

    const refusedRequest = requestFromWorker({
      readyWorker,
      request: () => "a function",
      isReply: isAnyMessage,
    })

    await expect(refusedRequest).rejects.toMatchObject({ name: "DataCloneError" })
    expect(countListeners(readyWorker)).toEqual(listenersBefore)
  })
})
