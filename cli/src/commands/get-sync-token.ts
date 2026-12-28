import { dirname, join } from "node:path"

import type { Clipboard } from "../adapters/clipboard.js"
import { envFile } from "../adapters/env-file.js"
import type { Prompts } from "../adapters/prompts.js"
import { applyEnvValues } from "../rules/env-edits.js"
import { detectMode, parseEnvValues } from "../rules/env-values.js"
import {
  buildNoEnvFoundMessage,
  describeSecretCopied,
  describeShownSecret,
  SHOW_NEEDS_TERMINAL,
  startServerLine,
  vaultCortexCommand,
} from "../rules/messages.js"
import { describeInstallFolderProblem, resolveTargetDir } from "../steps/deployment.js"
import { captureObsidianToken } from "../steps/obsidian-sign-in.js"
import { unsavedSecret } from "../steps/unsaved-secret.js"

export type GetSyncTokenFlags = {
  dir?: string
  /** Prints the token in place of copying it. */
  show?: boolean
}

export type GetSyncTokenDeps = {
  prompts: Prompts
  fetchFn: typeof fetch
  clipboard: Clipboard
  outputIsTerminal: boolean
}

const TOKEN_CAPTURE_FAILED = "Could not capture the Sync token."

/** True for the text of a remote install's .env, the only one the token belongs in. */
const isRemoteEnv = (envContent: string | undefined): envContent is string => {
  return envContent !== undefined && detectMode(parseEnvValues(envContent)) === "remote"
}

/**
 * Why --dir's .env cannot take the token: it is missing, or it belongs to a
 * local install, which has no OBSIDIAN_AUTH_TOKEN line and never needs one.
 */
const describeMissingTokenLine = (params: {
  envFilePath: string
  envContent: string | undefined
}): string => {
  const { envFilePath, envContent } = params

  if (envContent === undefined) {
    return buildNoEnvFoundMessage(dirname(envFilePath))
  }
  return (
    `Could not patch ${envFilePath} — it holds a local install, which has no ` +
    "OBSIDIAN_AUTH_TOKEN line. --dir writes the token into a remote install's .env."
  )
}

const SYNC_TOKEN_LABELS = {
  secretLabel: "your Sync token",
  showCommand: vaultCortexCommand("get-sync-token --show"),
}

/** Signs in and copies the token, or shows it. How it reaches the user is settled before the sign-in. */
const handOverSyncToken = async (show: boolean, deps: GetSyncTokenDeps): Promise<number> => {
  const { prompts } = deps
  const delivery = await unsavedSecret.chooseDelivery({ ...SYNC_TOKEN_LABELS, show }, deps)

  if (delivery === "none") return 1
  const secret = await captureObsidianToken(deps)

  if (!secret) {
    prompts.error(TOKEN_CAPTURE_FAILED)
    return 1
  }
  const delivered = await unsavedSecret.deliver({ ...SYNC_TOKEN_LABELS, delivery, secret }, deps)

  switch (delivered) {
    case "none":
      return 1
    case "copied":
      prompts.success(
        `${describeSecretCopied(SYNC_TOKEN_LABELS.secretLabel)} It isn't saved anywhere.\nPaste it before you copy anything else.`,
      )
      break
    case "show":
      prompts.print(describeShownSecret({ secretLabel: SYNC_TOKEN_LABELS.secretLabel, secret }))
      break
  }
  prompts.outro("Done.")
  return 0
}

/**
 * Signs in and writes the token into targetDir's .env. The folder and its
 * .env are checked before the sign-in, so a refusal does not waste a captured
 * token, and the .env is read again afterwards in case it changed meanwhile.
 */
const writeSyncToken = async (targetDir: string, deps: GetSyncTokenDeps): Promise<number> => {
  const { prompts } = deps
  const envFilePath = join(targetDir, ".env")
  const installFolderProblem = describeInstallFolderProblem(targetDir)

  if (installFolderProblem) {
    prompts.error(installFolderProblem)
    return 1
  }
  const envContentBeforeSignIn = envFile.read(envFilePath)
  const targetDirProblem = isRemoteEnv(envContentBeforeSignIn)
    ? undefined
    : describeMissingTokenLine({ envFilePath, envContent: envContentBeforeSignIn })

  if (targetDirProblem) {
    prompts.error(targetDirProblem)
    return 1
  }
  const token = await captureObsidianToken(deps)

  if (!token) {
    prompts.error(TOKEN_CAPTURE_FAILED)
    return 1
  }
  const envContent = envFile.read(envFilePath)

  if (!isRemoteEnv(envContent)) {
    prompts.error(describeMissingTokenLine({ envFilePath, envContent }))
    return 1
  }
  envFile.replace(envFilePath, applyEnvValues(envContent, { OBSIDIAN_AUTH_TOKEN: token }))
  prompts.log(`Sync token written to ${envFilePath}\n\n${startServerLine(targetDir)}`)
  prompts.outro("Done.")
  return 0
}

/**
 * Generates an Obsidian Sync token through the Obsidian API. With --dir it
 * writes the token to `<dir>/.env`. Without it nothing is saved: the token is
 * copied, or printed with --show.
 */
export const runGetSyncToken = async (
  flags: GetSyncTokenFlags,
  deps: GetSyncTokenDeps,
): Promise<number> => {
  const { prompts, outputIsTerminal } = deps

  prompts.intro("vault-cortex get-sync-token")
  if (flags.show && flags.dir) {
    prompts.error("--dir saves the token without showing it, so it can't be used with --show.")
    return 1
  }
  if (flags.show && !outputIsTerminal) {
    prompts.error(SHOW_NEEDS_TERMINAL)
    return 1
  }
  if (!flags.dir) return handOverSyncToken(Boolean(flags.show), deps)
  return writeSyncToken(resolveTargetDir(flags.dir), deps)
}
