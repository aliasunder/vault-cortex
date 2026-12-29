import type { Clipboard } from "../adapters/clipboard.js"
import type { Prompts } from "../adapters/prompts.js"
import { readEnvAuthToken, readEnvPublicUrl, validatePublicUrl } from "../rules/env-values.js"
import { describeEnvFix, describeValue, mcpUrlFor, vaultCortexCommand } from "../rules/messages.js"
import {
  describeCopyFailed,
  describeHiddenSecret,
  type HiddenSecretReason,
} from "../rules/secret-visibility.js"
import { requireInitializedDir } from "../steps/deployment.js"

export type GetAuthTokenFlags = {
  dir?: string
  /** Puts the token on the clipboard in place of showing it. */
  copy?: boolean
}

export type GetAuthTokenDeps = {
  prompts: Prompts
  clipboard: Clipboard
  /** Why this run may not show a secret, or undefined when it may. */
  hiddenSecretReason: HiddenSecretReason | undefined
}

/**
 * Shows the server's address and its MCP_AUTH_TOKEN, or copies the token with
 * --copy, which an AI agent can run for the user. It needs no Docker and
 * changes no file.
 */
export const runGetAuthToken = async (
  flags: GetAuthTokenFlags,
  deps: GetAuthTokenDeps,
): Promise<number> => {
  const { prompts, clipboard, hiddenSecretReason } = deps

  prompts.intro("vault-cortex get-auth-token")
  const initialized = requireInitializedDir(flags.dir, prompts)

  if (!initialized) return 1
  const { targetDir, envValues, mode } = initialized
  const authToken = readEnvAuthToken(envValues)

  if (!authToken) {
    const problem = "MCP_AUTH_TOKEN is empty or missing — the server requires it."
    prompts.error(describeEnvFix({ problem, targetDir }))
    return 1
  }
  const showCommand = vaultCortexCommand("get-auth-token", targetDir)

  if (flags.copy) {
    if (!clipboard.write(authToken)) {
      prompts.error(describeCopyFailed({ secretName: "The auth token", showCommand }))
      return 1
    }
    prompts.log("Auth token copied. Paste it on the page that asks for it.")
    prompts.outro("Done.")
    return 0
  }
  if (hiddenSecretReason) {
    prompts.error(
      describeHiddenSecret({
        secretName: "The auth token",
        targetDir,
        reason: hiddenSecretReason,
        showCommand,
      }),
    )
    return 1
  }
  const publicUrl = readEnvPublicUrl(envValues)
  const mcpUrl =
    publicUrl && validatePublicUrl(publicUrl).kind !== "error"
      ? mcpUrlFor({ mode, publicUrl })
      : undefined
  const addressLines = mcpUrl ? `${describeValue("Address", mcpUrl)}\n` : ""
  // print, not log: log puts clack's "│" border before each line, which a copied token would carry.
  prompts.print(`${addressLines}${describeValue("Auth token", authToken)}`)
  prompts.outro("Done.")
  return 0
}
