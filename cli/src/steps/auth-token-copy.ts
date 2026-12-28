import { join } from "node:path"

import type { Clipboard } from "../adapters/clipboard.js"
import { envFile } from "../adapters/env-file.js"
import { parseEnvValues, readEnvAuthToken } from "../rules/env-values.js"

/** The flag of the commands that copy the auth token by themselves. */
export type AutoCopyFlags = {
  /** False with --no-clipboard, which leaves the clipboard as it is. */
  clipboard?: boolean
}

export type AutoCopyDeps = {
  clipboard: Clipboard
  /** Whether standard output is a terminal, where the user sees that their clipboard changed. */
  outputIsTerminal: boolean
}

/**
 * Copies the auth token once init or start has the server up, and returns whether
 * the clipboard took it. It reads the token from the .env on disk, because a
 * .env that init kept holds another token than the one init generated.
 */
const copyAfterStart = (
  params: { targetDir: string; flags: AutoCopyFlags },
  deps: AutoCopyDeps,
): boolean => {
  const { targetDir, flags } = params
  const { clipboard, outputIsTerminal } = deps

  if (flags.clipboard === false || !outputIsTerminal) return false
  const envContent = envFile.read(join(targetDir, ".env"))
  const authToken = envContent && readEnvAuthToken(parseEnvValues(envContent))

  if (!authToken) return false
  return clipboard.write(authToken)
}

export const authTokenCopy = { copyAfterStart }
