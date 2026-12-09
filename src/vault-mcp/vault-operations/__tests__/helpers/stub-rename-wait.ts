/** Stands in for the seconds a letter-case rename waits. A test file using it
 *  must mock node:timers/promises with `{ spy: true }`, so the stubbed timer is
 *  the one letter-case-renamer.ts imports. */
import { setTimeout as sleep } from "node:timers/promises"
import { onTestFinished, vi } from "vitest"

/** Makes every wait return at once, until the test ends. `duringWait` runs in
 *  place of each one, while the entry is parked in .vault-cortex-tmp/, so a
 *  test can read the vault at that moment or write to it as another program
 *  would. */
export const stubRenameWait = (duringWait: () => Promise<void> = async () => {}): void => {
  vi.mocked(sleep).mockImplementation(async (_delayMs, value) => {
    await duringWait()
    return value
  })
  onTestFinished(() => vi.mocked(sleep).mockRestore())
}
