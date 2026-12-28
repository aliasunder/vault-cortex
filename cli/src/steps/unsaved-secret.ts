/** Hands over a secret that the CLI saves nowhere, so it is lost unless the user gets it now. */

import type { Clipboard } from "../adapters/clipboard.js"
import type { Prompts } from "../adapters/prompts.js"
import { describeSecretNotCopied } from "../rules/messages.js"

type UnsavedSecretDeps = {
  prompts: Prompts
  clipboard: Clipboard
  outputIsTerminal: boolean
}

type UnsavedSecretLabels = {
  /** What the question and the messages call the secret, such as "your Sync token". */
  secretLabel: string
  /** The command that shows the secret, for output that is not a terminal. */
  showCommand: string
}

/** How the secret will reach the user, or "none" after telling them why it won't. */
type Delivery = "copy" | "show" | "none"

/** Without a clipboard, asks before it shows the secret. Output that is not a terminal has nobody to ask. */
const askToShow = async (
  labels: UnsavedSecretLabels,
  deps: UnsavedSecretDeps,
): Promise<"show" | "none"> => {
  const { secretLabel, showCommand } = labels
  const { prompts, outputIsTerminal } = deps

  if (!outputIsTerminal) {
    prompts.error(describeSecretNotCopied({ outcome: "no-clipboard", secretLabel, showCommand }))
    return "none"
  }
  const showIt = await prompts.confirm(
    `No clipboard here. Show ${secretLabel} on this screen?`,
    false,
  )

  if (showIt) return "show"
  prompts.error("Nothing copied or shown.")
  return "none"
}

/**
 * Settles how the secret reaches the user before it is made, so a "no" wastes
 * no sign-in and leaves no secret behind.
 */
const chooseDelivery = async (
  params: UnsavedSecretLabels & { show: boolean },
  deps: UnsavedSecretDeps,
): Promise<Delivery> => {
  if (params.show) return "show"
  if (deps.clipboard.hasProgram()) return "copy"
  return askToShow(params, deps)
}

/**
 * Copies the secret when that was the choice, and asks to show it when the
 * clipboard then takes nothing. The caller prints what the answer calls for.
 */
const deliver = async (
  params: UnsavedSecretLabels & { delivery: "copy" | "show"; secret: string },
  deps: UnsavedSecretDeps,
): Promise<"copied" | "show" | "none"> => {
  if (params.delivery === "show") return "show"
  if (deps.clipboard.write(params.secret)) return "copied"
  return askToShow(params, deps)
}

export const unsavedSecret = { chooseDelivery, deliver }
