import { readFileSync } from "node:fs"

/**
 * The trimmed lines of sst.config.ts, which cannot be imported into a test.
 * Comparing whole lines makes an expected line that is commented out fail.
 */
export const readSstConfigLines = (): string[] => {
  return readFileSync(new URL("../../../sst.config.ts", import.meta.url), "utf8")
    .split("\n")
    .map((line) => line.trim())
}

/** The index of the first line that declares a resource, or -1. */
export const findFirstResourceLine = (sstConfigLines: ReadonlyArray<string>): number => {
  return sstConfigLines.findIndex((line) => {
    return line.includes("new sst.") || line.includes("new aws.")
  })
}
