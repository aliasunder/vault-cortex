/** Calls `run` now, and again each time `intervalMs` have passed since the last
 *  run settled, until one returns `needsNextRun: false`.
 *  - Nothing waits for a run, so `run` handles its own failures. A rejection
 *    would go unhandled.
 *  - It is a chain of timeouts and not setInterval, so a slow run never overlaps
 *    the next.
 *  - The timer never keeps the process alive. */
export const startRepeatingRun = ({
  run,
  intervalMs,
}: {
  run: () => Promise<{ needsNextRun: boolean }>
  intervalMs: number
}): void => {
  const runAndReschedule = async (): Promise<void> => {
    const { needsNextRun } = await run()

    if (needsNextRun) setTimeout(() => void runAndReschedule(), intervalMs).unref()
  }

  void runAndReschedule()
}
