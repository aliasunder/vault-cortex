import type { Clipboard } from "../adapters/clipboard.js"
import type { Prompts } from "../adapters/prompts.js"
import { askToShowSecret, type SecretCopyOutcome } from "../rules/messages.js"

/** The flag of the commands that copy a secret without having been asked for it by name. */
export type AutoCopyFlags = {
  /** False with --no-clipboard, which leaves the clipboard as it is. */
  clipboard?: boolean
}

export type SecretCopyDeps = {
  prompts: Prompts
  clipboard: Clipboard
  /** Whether standard output is a terminal, where the user sees what happened to the secret. */
  outputIsTerminal: boolean
}

type SecretQuestion = {
  /** What the question calls the secret, such as "your auth token". */
  secretLabel: string
  /** What the command has already done, for a user who presses ctrl-C at the question. */
  questionLead?: string
}

/** The outcome when a command chose not to copy: how the user gets the secret depends on a clipboard. */
const chooseUncopiedOutcome = (clipboard: Clipboard): "not-copied" | "no-clipboard" => {
  return clipboard.hasProgram() ? "not-copied" : "no-clipboard"
}

/**
 * Asks whether to show a secret that no clipboard took. "to-show" leaves the
 * printing to the caller, who knows what goes with the secret. Without a
 * terminal on both sides there is nobody to ask.
 */
const offerToShow = async (
  { secretLabel, questionLead }: SecretQuestion,
  deps: SecretCopyDeps,
): Promise<"to-show" | "declined" | "no-clipboard"> => {
  const { prompts, outputIsTerminal } = deps

  if (!outputIsTerminal || !prompts.inputIsTerminal()) return "no-clipboard"
  const question = askToShowSecret(secretLabel)
  const message = questionLead ? `${questionLead} ${question}` : question
  const showIt = await prompts.confirm(message, false)
  return showIt ? "to-show" : "declined"
}

/** Copies a secret, or asks whether to show it when no clipboard takes it. */
const copyOrOffer = async (
  params: SecretQuestion & { secret: string },
  deps: SecretCopyDeps,
): Promise<"copied" | "to-show" | "declined" | "no-clipboard"> => {
  if (deps.clipboard.write(params.secret)) return "copied"
  return offerToShow(params, deps)
}

/** Copies a secret at the end of a command that does something else too, and says how that ended. */
const copyAtEnd = async (
  params: SecretQuestion & { secret: string; flags: AutoCopyFlags },
  deps: SecretCopyDeps,
): Promise<SecretCopyOutcome | "to-show"> => {
  const { clipboard, outputIsTerminal } = deps

  if (params.flags.clipboard === false) return chooseUncopiedOutcome(clipboard)
  if (!outputIsTerminal) return clipboard.hasProgram() ? "not-a-terminal" : "no-clipboard"
  return copyOrOffer(params, deps)
}

export const secretCopy = { copyOrOffer, copyAtEnd, offerToShow, chooseUncopiedOutcome }
