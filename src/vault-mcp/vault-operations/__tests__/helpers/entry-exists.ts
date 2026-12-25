import { stat } from "node:fs/promises"

/** Whether a file or folder can be opened at `fullPath`; a link whose target
 *  is missing counts as absent. */
export const entryExists = async (fullPath: string): Promise<boolean> => {
  try {
    await stat(fullPath)
    return true
  } catch {
    return false
  }
}
