import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { startRepeatingRun } from "../start-repeating-run.js"

const INTERVAL_MS = 1_000

describe("startRepeatingRun", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
  })

  it("starts the first run before it returns", () => {
    const run = vi.fn(async () => ({ needsNextRun: false }))

    startRepeatingRun({ run, intervalMs: INTERVAL_MS })

    expect(run).toHaveBeenCalledTimes(1)
  })

  it("counts the interval from the end of a run, so a slow run never overlaps the next", async () => {
    const slowRun = Promise.withResolvers<{ needsNextRun: boolean }>()
    const run = vi.fn(() => slowRun.promise)
    startRepeatingRun({ run, intervalMs: INTERVAL_MS })

    await vi.advanceTimersByTimeAsync(5 * INTERVAL_MS)
    expect(run).toHaveBeenCalledTimes(1)

    slowRun.resolve({ needsNextRun: true })
    await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1)
    expect(run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(2)
  })

  it("stops after the run that needs no next one", async () => {
    const run = vi
      .fn<() => Promise<{ needsNextRun: boolean }>>()
      .mockResolvedValueOnce({ needsNextRun: true })
      .mockResolvedValueOnce({ needsNextRun: false })
    startRepeatingRun({ run, intervalMs: INTERVAL_MS })

    await vi.advanceTimersByTimeAsync(5 * INTERVAL_MS)

    expect(run).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("waits on a timer that does not keep the process alive", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout")
    onTestFinished(() => setTimeoutSpy.mockRestore())
    startRepeatingRun({ run: async () => ({ needsNextRun: true }), intervalMs: INTERVAL_MS })

    await vi.advanceTimersByTimeAsync(0)

    const timers = setTimeoutSpy.mock.results.map(({ value }) => value)
    expect(timers.map((timer) => timer.hasRef())).toEqual([false])
  })
})
