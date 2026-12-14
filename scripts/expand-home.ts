import { homedir } from "node:os"

/** Replaces a leading `~/` with the user's home directory, as a shell does. */
export const expandHome = (path: string): string => {
  return path.startsWith("~/") ? `${homedir()}${path.slice(1)}` : path
}
