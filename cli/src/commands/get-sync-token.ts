import { dirname, join } from "node:path"

import { folderHoldsComposeFile } from "../adapters/compose-file.js"
import { envFile } from "../adapters/env-file.js"
import type { Prompts } from "../adapters/prompts.js"
import { applyEnvValues } from "../rules/env-edits.js"
import { detectMode, parseEnvValues } from "../rules/env-values.js"
import {
  buildNoEnvFoundMessage,
  describeValue,
  startServerLine,
  vaultCortexCommand,
} from "../rules/messages.js"
import { describeHiddenSecretReason, type HiddenSecretReason } from "../rules/secret-visibility.js"
import { describeInstallFolderProblem, resolveTargetDir } from "../steps/deployment.js"
import { captureObsidianToken } from "../steps/obsidian-sign-in.js"

export type GetSyncTokenFlags = {
  dir?: string
}

export type GetSyncTokenDeps = {
  prompts: Prompts
  fetchFn: typeof fetch
  /** Why this run may not show a secret, or undefined when it may. */
  hiddenSecretReason: HiddenSecretReason | undefined
}

const TOKEN_CAPTURE_FAILED = "Could not capture the Sync token."

/** How to start the server with the new token. This command doesn't ask Docker, so only a Compose file in the folder tells a Compose install apart. */
const describeStartWithToken = (targetDir: string): string => {
  if (!folderHoldsComposeFile(targetDir)) return startServerLine(targetDir)
  return (
    "When .env has all its values, start the server:\n" +
    "  Compose install: docker compose up -d, with your Compose files and options\n" +
    `  CLI install:     ${vaultCortexCommand("start", targetDir)}`
  )
}

/** True for the text of a remote install's .env, the only one the token belongs in. */
const isRemoteEnv = (envContent: string | undefined): envContent is string => {
  return envContent !== undefined && detectMode(parseEnvValues(envContent)) === "remote"
}

/**
 * Why --dir's .env cannot take the token: it is missing, or it belongs to a
 * local install, which has no OBSIDIAN_AUTH_TOKEN line and never needs one.
 */
const describeTokenWriteProblem = (params: {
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

/**
 * Signs in and shows the token. It is saved nowhere, so where it may not be
 * shown the command stops before the sign-in.
 */
const showSyncToken = async (deps: GetSyncTokenDeps): Promise<number> => {
  const { prompts, hiddenSecretReason } = deps

  if (hiddenSecretReason) {
    prompts.error(
      `The Sync token isn't shown here, ${describeHiddenSecretReason(hiddenSecretReason)}.\n` +
        `A person can run this in a terminal window:\n  ${vaultCortexCommand("get-sync-token")}\n` +
        "To save the token in a .env without showing it, add --dir with that file's folder.",
    )
    return 1
  }
  const token = await captureObsidianToken(deps)

  if (!token) {
    prompts.error(TOKEN_CAPTURE_FAILED)
    return 1
  }
  prompts.print(describeValue("Your Sync token (OBSIDIAN_AUTH_TOKEN)", token))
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
    : describeTokenWriteProblem({ envFilePath, envContent: envContentBeforeSignIn })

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
    prompts.error(describeTokenWriteProblem({ envFilePath, envContent }))
    return 1
  }
  envFile.replace(envFilePath, applyEnvValues(envContent, { OBSIDIAN_AUTH_TOKEN: token }))
  prompts.log(`Sync token written to ${envFilePath}\n\n${describeStartWithToken(targetDir)}`)
  prompts.outro("Done.")
  return 0
}

/**
 * Generates an Obsidian Sync token through the Obsidian API. Without --dir it
 * shows the token; with --dir it writes the token to `<dir>/.env`.
 */
export const runGetSyncToken = async (
  flags: GetSyncTokenFlags,
  deps: GetSyncTokenDeps,
): Promise<number> => {
  deps.prompts.intro("vault-cortex get-sync-token")

  if (!flags.dir) return showSyncToken(deps)
  return writeSyncToken(resolveTargetDir(flags.dir), deps)
}
