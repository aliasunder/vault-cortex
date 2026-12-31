import { basename } from "node:path"
import { EarlierTextNotKeptError } from "../../change-recorder.js"
import type { ChangeRecorder, VaultChange } from "../../change-recorder.js"

/** A recorder on a full data disk: it refuses the changes `isRefused` picks, all
 *  by default, and makes the others. */
export const createRefusingRecorder = (
  isRefused: (change: VaultChange) => boolean = () => true,
): ChangeRecorder => ({
  recordChange: async ({ change, applyChange }) => {
    if (!isRefused(change)) return applyChange()
    throw new EarlierTextNotKeptError({
      path: basename(change.fullPath),
      isDiskFull: true,
      cause: undefined,
    })
  },
  getOperationId: () => null,
})

/** The refusal's text for a file at the vault's root. */
export const textNotKeptMessage = (path: string): string => {
  return `ENOSPC: "${path}" was not changed, because its earlier text could not be kept: the server's data disk is full; ask the server's operator to free space`
}
