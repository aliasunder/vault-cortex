import type { Clipboard } from "../adapters/clipboard.js"
import type { Prompts } from "../adapters/prompts.js"
import { readEnvAuthToken } from "../rules/env-values.js"
import {
  describeAuthTokenCopied,
  describeAuthTokenNotCopied,
  describeEnvFix,
} from "../rules/messages.js"
import { requireInitializedDir } from "../steps/deployment.js"

export type CopyAuthTokenFlags = {
  dir?: string
}

export type CopyAuthTokenDeps = {
  prompts: Prompts
  clipboard: Clipboard
  /** The platform the command runs on. Defaults to this process's platform. */
  platform?: NodeJS.Platform
}

/**
 * Copies MCP_AUTH_TOKEN from an install's .env to the clipboard. It never
 * prints the token, so an AI agent can run it for the user. It needs no
 * Docker and changes no file.
 */
export const runCopyAuthToken = async (
  flags: CopyAuthTokenFlags,
  deps: CopyAuthTokenDeps,
): Promise<number> => {
  const { prompts, clipboard, platform } = deps

  prompts.intro("vault-cortex copy-auth-token")
  const initialized = requireInitializedDir(flags.dir, prompts)

  if (!initialized) return 1
  const { targetDir, envValues } = initialized
  const authToken = readEnvAuthToken(envValues)

  if (!authToken) {
    const problem = "MCP_AUTH_TOKEN is empty or missing — the server requires it."
    prompts.error(describeEnvFix({ problem, targetDir }))
    return 1
  }
  const copied = clipboard.write(authToken)

  if (!copied) {
    prompts.error(describeAuthTokenNotCopied({ targetDir, platform }))
    return 1
  }
  prompts.log(describeAuthTokenCopied(targetDir))
  prompts.outro("Done.")
  return 0
}
