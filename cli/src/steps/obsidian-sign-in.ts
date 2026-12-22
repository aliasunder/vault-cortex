/** Asks the user to sign in to Obsidian and returns the Sync token. */

import {
  describeApiFailure,
  isMfaCodeError,
  isMfaRequiredError,
  obsidianApi,
} from "../adapters/obsidian-api.js"
import type { Prompts } from "../adapters/prompts.js"

/**
 * Warns the user about a signin failure with a message tailored to the
 * error type. Called by both the initial signin and MFA retry paths.
 */
const warnSigninError = (
  params: { error: unknown; isMfaRetry: boolean },
  prompts: Prompts,
): void => {
  const { error, isMfaRetry } = params
  const mfaHint =
    isMfaRetry && isMfaCodeError(error) ? "\n  Check your 2FA code and try again." : ""

  prompts.warn(`Could not sign in: ${describeApiFailure(error)}${mfaHint}`)
}

/**
 * Signs in to the user's Obsidian account via the Sync API and returns
 * the Sync token. Prompts for email, password, and MFA code (when 2FA
 * is enabled). Returns the token on success, undefined on any failure.
 */
export const captureObsidianToken = async (deps: {
  prompts: Prompts
  fetchFn: typeof fetch
}): Promise<string | undefined> => {
  const { prompts, fetchFn } = deps

  // A pasted email or 2FA code can carry spaces that Obsidian rejects, so both are trimmed.
  // The password goes as typed, because a space can be part of it.
  const email = (
    await prompts.text("Obsidian account email:", {
      placeholder: "you@example.com",
    })
  ).trim()
  const password = await prompts.password("Password:")

  const spinner = prompts.spinner()
  spinner.start("Signing in to Obsidian...")

  try {
    const token = await obsidianApi.signIn({ email, password, mfa: "" }, fetchFn)
    spinner.stop(`Signed in as ${email}.`)
    return token
  } catch (error) {
    if (!isMfaRequiredError(error)) {
      spinner.stop("Sign-in failed.")
      warnSigninError({ error, isMfaRetry: false }, prompts)
      return undefined
    }

    spinner.stop("Two-factor authentication required.")
    const mfaCode = (await prompts.text("2FA code:")).trim()

    spinner.start("Verifying...")
    try {
      const token = await obsidianApi.signIn({ email, password, mfa: mfaCode }, fetchFn)
      spinner.stop(`Signed in as ${email}.`)
      return token
    } catch (retryError) {
      spinner.stop("Sign-in failed.")
      warnSigninError({ error: retryError, isMfaRetry: true }, prompts)
      return undefined
    }
  }
}
