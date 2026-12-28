/** Hands over a secret that the CLI saves nowhere, so it is lost unless the user gets it now. */

import {
  describeSecretCopied,
  describeSecretNotCopied,
  describeShownSecret,
  NOTHING_COPIED_OR_SHOWN,
} from "../rules/messages.js"
import { secretCopy, type SecretCopyDeps } from "./secret-copy.js"

type UnsavedSecretLabels = {
  /** What the question and the messages call the secret, such as "your Sync token". */
  secretLabel: string
  /** The command to run again at a terminal, with --show added. */
  copyCommand: string
}

/** Whether the user agrees to see the secret. False after saying that they didn't get it. */
const askToShow = async (labels: UnsavedSecretLabels, deps: SecretCopyDeps): Promise<boolean> => {
  const { prompts } = deps
  const outcome = await secretCopy.offerToShow(labels, deps)

  switch (outcome) {
    case "to-show":
      return true
    case "declined":
      prompts.error(NOTHING_COPIED_OR_SHOWN)
      return false
    case "no-clipboard":
      prompts.error(describeSecretNotCopied({ outcome, ...labels }))
      return false
  }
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
  deps: SecretCopyDeps,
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
