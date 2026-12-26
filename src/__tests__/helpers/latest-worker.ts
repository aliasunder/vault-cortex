import { Worker } from "node:worker_threads"
import { vi } from "vitest"

/** The worker started most recently in this test. The test file must mock the module with
 *  `vi.mock("node:worker_threads", { spy: true })`, which records each real worker. */
export const latestWorker = (): Worker => {
  const startedWorker = vi.mocked(Worker).mock.instances.at(-1)

  if (!startedWorker) throw new Error("no worker was started")
  return startedWorker
}
