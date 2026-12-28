import type { Clipboard } from "../adapters/clipboard.js"
import type { SecretCopyOutcome } from "../rules/messages.js"

/** The flag of the commands that copy a secret without having been asked for it by name. */
export type AutoCopyFlags = {
  /** False with --no-clipboard, which leaves the clipboard as it is. */
  clipboard?: boolean
}

export type SecretCopyDeps = {
  clipboard: Clipboard
  /** Whether standard output is a terminal, where the user sees what happened to the secret. */
  outputIsTerminal: boolean
}

/** The outcome when a command chose not to copy: how the user gets the secret depends on a clipboard. */
const chooseUncopiedOutcome = (clipboard: Clipboard): SecretCopyOutcome => {
  return clipboard.hasProgram() ? "not-copied" : "no-clipboard"
}

/** Copies a secret at the end of a command that does something else too, and says how that ended. */
const copyAtEnd = (
  params: { secret: string; flags: AutoCopyFlags },
  deps: SecretCopyDeps,
): SecretCopyOutcome => {
  const { secret, flags } = params
  const { clipboard, outputIsTerminal } = deps

  if (flags.clipboard === false) return chooseUncopiedOutcome(clipboard)
  if (!outputIsTerminal) return clipboard.hasProgram() ? "not-a-terminal" : "no-clipboard"
  return clipboard.write(secret) ? "copied" : "no-clipboard"
}

export const secretCopy = { copyAtEnd, chooseUncopiedOutcome }
