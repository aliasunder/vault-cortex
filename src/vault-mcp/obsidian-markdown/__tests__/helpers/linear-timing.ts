import assert from "node:assert/strict"

/** How far a timing series may exceed linear growth before a test calls it superlinear, to allow for scheduling noise. */
export const LINEAR_GROWTH_ALLOWANCE = 2

/**
 * Stops a timing child that never finishes. The growth check is the speed
 * test, so this only has to outlast a slow CI runner: the slowest child, the
 * task-metadata grammar run, takes about 21 s on a development VM, and CI runners
 * have taken about twice as long as a fast machine.
 */
export const CHILD_DEADLINE_MS = 60_000

/** Sits above the child deadline, so vitest never reports a child that finished within it as a test timeout. */
export const CHILD_TEST_TIMEOUT_MS = CHILD_DEADLINE_MS + 10_000

/**
 * Below this many milliseconds a timing is mostly scheduling noise, so it sets
 * no tighter growth bound. Some fixtures' smallest medians sit between 10 and
 * 25 ms, so a 25 ms floor would set their bound from the floor instead of the
 * measured median, and a moderate quadratic slowdown could stay under it.
 */
export const TIMING_FLOOR_MS = 10

/** Five rounds give each size a median that one slow sample cannot move. */
const DEFAULT_ROUNDS = 5

/** Main-thread CPU milliseconds for one run. Wall time also counts the time
 *  other processes and test workers hold the CPU. */
const runCpuMs = (run: () => void): number => {
  // Collect earlier runs' garbage so this run is not charged for it. This is a
  // no-op unless the process runs with --expose-gc.
  globalThis.gc?.()
  const start = process.threadCpuUsage()
  run()
  const { user, system } = process.threadCpuUsage(start)
  return (user + system) / 1000
}

const sampleMedian = (samples: readonly number[]): number => {
  const median = samples.toSorted((first, second) => first - second)[Math.floor(samples.length / 2)]

  if (median === undefined) throw new Error("no timing samples to take a median of")
  return median
}

/**
 * Median main-thread CPU milliseconds of each size's run, in the order of `sizes`.
 * - `prepareRun` builds a size's input outside the timing and returns the run to time.
 * - Every run is called once untimed first, so warm-up stays out of the samples.
 * - Each round times every size once, so a busy spell slows every size alike.
 * - Thread CPU time can read 0 for a run of a few milliseconds, so the smallest
 *   size should take well over the growth check's floor.
 */
export const measureCpuMedians = (params: {
  sizes: readonly number[]
  prepareRun: (size: number) => () => void
  rounds?: number
}): number[] => {
  const sizeRuns = params.sizes.map((size) => {
    return { run: params.prepareRun(size), cpuSamples: new Array<number>() }
  })

  for (const { run } of sizeRuns) run()

  const rounds = params.rounds ?? DEFAULT_ROUNDS
  for (let round = 0; round < rounds; round += 1) {
    for (const sizeRun of sizeRuns) sizeRun.cpuSamples.push(runCpuMs(sizeRun.run))
  }
  return sizeRuns.map(({ cpuSamples }) => sampleMedian(cpuSamples))
}

/**
 * Fails when the last median exceeds linear growth from the first by more than
 * `allowance`, LINEAR_GROWTH_ALLOWANCE unless given. A first median under
 * `floorMs` is mostly noise, so the bound grows from the floor instead.
 */
export const assertLinearGrowth = (params: {
  label: string
  sizes: readonly number[]
  medians: readonly number[]
  floorMs: number
  allowance?: number
}): void => {
  const { label, sizes, medians, floorMs, allowance = LINEAR_GROWTH_ALLOWANCE } = params
  const firstSize = sizes[0]
  const firstMedian = medians[0]
  const lastSize = sizes.at(-1)
  const lastMedian = medians.at(-1)

  if (!firstSize || !lastSize || firstMedian === undefined || lastMedian === undefined) {
    throw new Error(`${label} has no timing series to check`)
  }
  const boundMs = Math.max(floorMs, firstMedian) * (lastSize / firstSize) * allowance
  assert.ok(
    lastMedian <= boundMs,
    `${label} scaled superlinearly ${medians.join(",")} (bound ${boundMs.toFixed(2)} ms)`,
  )
}
