/**
 * Reads host paths the user gives the CLI: tilde expansion, a vault path's
 * absolute folder, and the folder checks init and start share.
 */

import { existsSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

export type VaultPathValidation =
  | { kind: "ok"; path: string }
  | { kind: "warn"; path: string; message: string }
  | { kind: "error"; message: string }

/**
 * Expands a leading `~` or `~/` to the user's home directory. Everything
 * else (including Windows backslash paths) is left untouched.
 */
export const expandTilde = (input: string, home: string = homedir()): string => {
  if (input === "~") return home
  if (input.startsWith("~/")) return join(home, input.slice(2))
  return input
}

/**
 * Matches a line break, including the Unicode line and paragraph separators,
 * which CONTROL_CHARACTER does not match.
 */
const LINE_BREAK = /[\r\n\u2028\u2029]/

/** Matches a control character, such as an escape or a tab. */
const CONTROL_CHARACTER = /\p{Cc}/u

/** Matches a glob character: `*`, `?` or `[`. */
const GLOB_CHARACTER = /[*?[]/

/**
 * The absolute folder a vault path names: trimmed, `~` expanded, and a
 * relative path resolved against the folder the command runs in, as Docker
 * resolves a `./` bind source.
 */
export const toAbsoluteVaultPath = (input: string): string => {
  return resolve(expandTilde(input.trim()))
}

/**
 * Checks that an absolute vault path names a folder. A missing path or a
 * file is an error; a folder without a `.obsidian/` folder is only a
 * warning — vault-cortex works on any folder of Markdown files.
 */
export const checkVaultFolder = (absolutePath: string): VaultPathValidation => {
  // Each message below prints the path, and a terminal acts on a control
  // character instead of showing it.
  if (CONTROL_CHARACTER.test(absolutePath)) {
    return { kind: "error", message: "Vault path must not contain a control character." }
  }
  if (!existsSync(absolutePath)) {
    return { kind: "error", message: `Path does not exist: ${absolutePath}.` }
  }
  if (!statSync(absolutePath).isDirectory()) {
    return {
      kind: "error",
      message: `Path is not a directory: ${absolutePath}.`,
    }
  }
  if (!existsSync(join(absolutePath, ".obsidian"))) {
    return {
      kind: "warn",
      path: absolutePath,
      message: `${absolutePath} doesn't look like an Obsidian vault (no .obsidian folder).`,
    }
  }
  return { kind: "ok", path: absolutePath }
}

/**
 * Validates a vault path typed at init. Beyond checkVaultFolder, it refuses:
 * - an empty answer;
 * - a line break, because the path is written into .env as one line;
 * - glob characters, which the setup guides say VAULT_PATH must not hold.
 */
export const validateVaultPath = (input: string): VaultPathValidation => {
  const typedPath = input.trim()

  if (typedPath === "") return { kind: "error", message: "Vault path is required." }
  // - The line-break and folder checks read the resolved path, which is what
  //   .env and the messages hold.
  // - The glob check reads the typed path, because the home or working folder
  //   that resolution adds may hold a glob character.
  const absolutePath = toAbsoluteVaultPath(typedPath)

  if (LINE_BREAK.test(absolutePath)) {
    return { kind: "error", message: "Vault path must not contain a line break." }
  }
  if (GLOB_CHARACTER.test(typedPath)) {
    return {
      kind: "error",
      message: "Vault path must not contain glob characters (*, ?, [).",
    }
  }
  return checkVaultFolder(absolutePath)
}
