/** Hands over a secret that the CLI saves nowhere, so it is lost unless the user gets it now. */

import type { Prompts } from "../adapters/prompts.js"
import {
  describeSecretCopied,
  describeSecretNotCopied,
  describeShownSecret,
} from "../rules/messages.js"
import type { SecretCopyDeps } from "./secret-copy.js"

type UnsavedSecretDeps = SecretCopyDeps & { prompts: Prompts }

type UnsavedSecretLabels = {
  /** What the question and the messages call the secret, such as "your Sync token". */
  secretLabel: string
  /** The command to run again at a terminal, with --show added. */
  copyCommand: string
}

/** Whether the user agrees to see the secret. Output that is not a terminal has nobody to ask. */
const askToShow = async (
  labels: UnsavedSecretLabels,
  deps: UnsavedSecretDeps,
): Promise<boolean> => {
  const { secretLabel, copyCommand } = labels
  const { prompts, outputIsTerminal } = deps

  if (!outputIsTerminal) {
    prompts.error(describeSecretNotCopied({ outcome: "no-clipboard", secretLabel, copyCommand }))
    return false
  }
  const showIt = await prompts.confirm(
    `No clipboard here. Show ${secretLabel} on this screen?`,
    false,
  )

  if (!showIt) prompts.error("Nothing copied or shown.")
  return showIt
}

/**
 * Makes the secret, then copies or shows it. False after saying why the user
 * didn't get it.
 */
const handOver = async (
  params: UnsavedSecretLabels & {
    show: boolean
    /** Returns undefined after reporting why there is no secret. */
    makeSecret: () => Promise<string | undefined>
  },
  deps: UnsavedSecretDeps,
): Promise<boolean> => {
  const { secretLabel, show, makeSecret } = params
  const { prompts, clipboard } = deps
  const triesClipboard = !show && clipboard.hasProgram()

  // Asked before the secret is made, so a "no" wastes no sign-in.
  if (!show && !triesClipboard && !(await askToShow(params, deps))) return false
  const secret = await makeSecret()

  if (!secret) return false
  if (triesClipboard && clipboard.write(secret)) {
    prompts.success(
      `${describeSecretCopied(secretLabel)} It isn't saved anywhere.\nPaste it before you copy anything else.`,
    )
    return true
  }
  // A clipboard program was found and then took nothing.
  if (triesClipboard && !(await askToShow(params, deps))) return false
  prompts.print(describeShownSecret({ secretLabel, secret }))
  return true
}

export const unsavedSecret = { handOver }
