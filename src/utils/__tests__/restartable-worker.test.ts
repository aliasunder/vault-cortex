import { once } from "node:events"
import type { Worker } from "node:worker_threads"
import { describe, expect, it, onTestFinished } from "vitest"
import { createRestartableWorker } from "../restartable-worker.js"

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
      source: `throw new Error("cannot load")`,
      message: "cannot load",
    },
    {
      label: "exits before it is ready",
      source: `process.exit(3)`,
      message: "worker exited with code 3 before it was ready",
    },
  ])("rejects when the worker $label", async ({ source, message }) => {
    const { getReadyWorker } = createTestWorker({ entry: workerEntry(source) })

    await expect(getReadyWorker()).rejects.toThrow(new Error(message))
    // A second start fails the same way, rather than handing out the first one's result
    await expect(getReadyWorker()).rejects.toThrow(new Error(message))
  })
})
