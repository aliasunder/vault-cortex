/**
 * Reads host paths the user gives the CLI: tilde expansion, a vault path's
 * absolute folder, the folder checks init and start share, and init's
 * reading of a pasted or dragged path.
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
 * The absolute folder a vault path names: `~` expanded, and a relative path
 * resolved against the folder the command runs in, as Docker resolves a `./`
 * bind source.
 */
export const toAbsoluteVaultPath = (input: string): string => {
  return resolve(expandTilde(input))
}

/**
 * Validates that an absolute vault path names a folder. A missing path or a
 * file is an error; a folder without a `.obsidian/` folder is only a
 * warning — vault-cortex works on any folder of Markdown files.
 */
export const validateVaultFolder = (absolutePath: string): VaultPathValidation => {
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

/** Matches a path wrapped in one matching pair of double or single quotes. */
const QUOTED_PATH = /^(?<quote>["'])(?<path>.*)\k<quote>$/

/** Matches a backslash and the one character it escapes. */
const BACKSLASH_ESCAPE = /\\(?<escaped>.)/g

/**
 * Matches trailing whitespace that no backslash escapes. Each pair of
 * backslashes is one escaped backslash, so only an odd run escapes what follows.
 */
const UNESCAPED_TRAILING_WHITESPACE = /(?<!(?:^|[^\\])\\(?:\\\\)*)\s+$/

/**
 * The path a terminal paste or drag meant, or the input unchanged:
 * - a quoted path (a Windows "Copy as path", a GNOME or KDE drag) loses its
 *   quotes and keeps any backslash inside them;
 * - off Windows, an unquoted absolute path (a macOS Terminal or iTerm2 drag)
 *   loses its backslash escapes.
 */
const unwrapPastedPath = (input: string, platform: NodeJS.Platform): string => {
  const trimmedInput = input.trim()
  const quotedPathParts = QUOTED_PATH.exec(trimmedInput)?.groups
  // An empty pair ("") is a quoted path too, so the check is for undefined.
  const quotedPath = quotedPathParts?.path

  // GNOME and KDE drags write a ' inside single quotes as '\''.
  if (quotedPath !== undefined && quotedPathParts?.quote === "'") {
    return quotedPath.replaceAll("'\\''", "'")
  }
  if (quotedPath !== undefined) return quotedPath
  // On Windows a backslash is a folder separator, never an escape.
  if (platform === "win32") return trimmedInput
  // A relative path keeps its escapes, so a typed `\~` never becomes the home folder.
  if (!trimmedInput.startsWith("/")) return trimmedInput
  // A dragged folder name can end in an escaped space, which trimming would
  // cut down to a lone backslash.
  const draggedPath = input.trimStart().replace(UNESCAPED_TRAILING_WHITESPACE, "")
  return draggedPath.replace(BACKSLASH_ESCAPE, "$<escaped>")
}

/**
 * Validates one form of a typed vault path. Beyond validateVaultFolder, it
 * refuses:
 * - an empty answer;
 * - a line break, because the path is written into .env as one line;
 * - glob characters, which the setup guides say VAULT_PATH must not hold.
 */
const validateVaultPathCandidate = (candidatePath: string): VaultPathValidation => {
  if (candidatePath === "") return { kind: "error", message: "Vault path is required." }
  // - The line-break and folder checks read the resolved path, which is what
  //   .env and the messages hold.
  // - The glob check reads the candidate path, because the home or working
  //   folder that resolution adds may hold a glob character.
  const absolutePath = toAbsoluteVaultPath(candidatePath)

  if (LINE_BREAK.test(absolutePath)) {
    return { kind: "error", message: "Vault path must not contain a line break." }
  }
  if (GLOB_CHARACTER.test(candidatePath)) {
    return {
      kind: "error",
      message: "Vault path must not contain glob characters (*, ?, [).",
    }
  }
  return validateVaultFolder(absolutePath)
}

/**
 * Validates a vault path typed or pasted at init, or given to --vault-path.
 * The path as typed is tried first, so a folder whose real name holds a
 * backslash or a quote keeps working. Only when it fails is its pasted form
 * tried, and that result, whose error names the path the user meant, is
 * returned.
 */
export const validateVaultPath = (
  input: string,
  platform: NodeJS.Platform,
): VaultPathValidation => {
  const typedPath = input.trim()
  const typedValidation = validateVaultPathCandidate(typedPath)

  if (typedValidation.kind !== "error") return typedValidation
  const pastedPath = unwrapPastedPath(input, platform)

  if (pastedPath === typedPath) return typedValidation
  return validateVaultPathCandidate(pastedPath)
}
