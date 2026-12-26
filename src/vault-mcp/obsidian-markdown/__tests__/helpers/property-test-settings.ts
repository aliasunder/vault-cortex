/** The run settings the property tests share. */

/** The fixed seed gives each run the same inputs, so a pull request fails only
 *  when it changes what they lead to. To search for new failures, change the seed
 *  or raise a test's run count locally. */
export const fixedRuns = (numRuns: number): { seed: number; numRuns: number } => {
  return { seed: 12_252_026, numRuns }
}

/** Generous, because the time is not what a property test checks. A property that
 *  writes files takes about a second, and longer on a busy machine. */
export const DISK_PROPERTY_TIMEOUT_MS = 30_000
