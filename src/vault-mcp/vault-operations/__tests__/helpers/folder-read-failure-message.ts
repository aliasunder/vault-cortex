import { readFile } from "node:fs/promises"

/** The message Node gives for reading the folder at `folderPath` as a file. Some
 *  Node versions add the path to it, so tests read it from Node. */
export const folderReadFailureMessage = async (folderPath: string): Promise<string> => {
  try {
    await readFile(folderPath, "utf8")
  } catch (error) {
    if (error instanceof Error) return error.message
  }
  throw new Error(`expected reading ${folderPath} to fail`)
}
