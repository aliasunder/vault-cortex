/** Calls `run` now, and again each time `intervalMs` have passed since the last
 *  run ended, until a run returns `needsNextRun: false`.
 *  - `run` must catch its own failures. Nothing waits for a run, so a rejection
 *    would go unhandled, and Node then ends the process.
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

    // setInterval would start the next run while a slow one is still going.
    if (needsNextRun) setTimeout(() => void runAndReschedule(), intervalMs).unref()
  }

  void runAndReschedule()
}
