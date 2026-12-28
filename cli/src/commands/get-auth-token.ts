import type { Clipboard } from "../adapters/clipboard.js"
import type { Prompts } from "../adapters/prompts.js"
import { readEnvAuthToken } from "../rules/env-values.js"
import {
  AUTH_TOKEN_LABEL,
  describeAuthTokenHandOver,
  describeEnvFix,
  describeSecretCopied,
  describeShownSecret,
  SHOW_NEEDS_TERMINAL,
} from "../rules/messages.js"
import { requireInitializedDir } from "../steps/deployment.js"

export type GetAuthTokenFlags = {
  dir?: string
  /** Prints the token in place of copying it. */
  show?: boolean
}

export type GetAuthTokenDeps = {
  prompts: Prompts
  clipboard: Clipboard
  outputIsTerminal: boolean
}

/**
 * Copies MCP_AUTH_TOKEN from an install's .env to the clipboard, or prints it
 * with --show. Without the flag it never prints the token, so an AI agent can
 * run it for the user. It needs no Docker and changes no file.
 */
export const runGetAuthToken = async (
  flags: GetAuthTokenFlags,
  deps: GetAuthTokenDeps,
): Promise<number> => {
  const { prompts, clipboard, outputIsTerminal } = deps

  prompts.intro("vault-cortex get-auth-token")
  if (flags.show && !outputIsTerminal) {
    prompts.error(SHOW_NEEDS_TERMINAL)
    return 1
  }
  const initialized = requireInitializedDir(flags.dir, prompts)

  if (!initialized) return 1
  const { targetDir, envValues } = initialized
  const authToken = readEnvAuthToken(envValues)

  if (!authToken) {
    const problem = "MCP_AUTH_TOKEN is empty or missing — the server requires it."
    prompts.error(describeEnvFix({ problem, targetDir }))
    return 1
  }
  if (flags.show) {
    prompts.print(describeShownSecret({ secretLabel: AUTH_TOKEN_LABEL, secret: authToken }))
    prompts.outro("Done.")
    return 0
  }
  const copied = clipboard.write(authToken)

  if (!copied) {
    prompts.error(describeAuthTokenHandOver({ handOver: "no-clipboard", targetDir }))
    return 1
  }
  prompts.success(describeSecretCopied(AUTH_TOKEN_LABEL))
  prompts.outro("Done.")
  return 0
}
