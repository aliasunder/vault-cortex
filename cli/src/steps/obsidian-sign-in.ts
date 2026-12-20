import { describeApiFailure, obsidianApi, ObsidianApiError } from "../adapters/obsidian-api.js"
import type { Prompts } from "../adapters/prompts.js"

/**
 * The API's errors about the 2FA code contain "2FA code": a missing code or a
 * wrong one. Mirrors the obsidian-headless v0.0.14 logic.
 */
const isMfaCodeError = (error: unknown): error is ObsidianApiError => {
  return error instanceof ObsidianApiError && error.message.includes("2FA code")
}

/** "2FA code is incorrect" is a wrong-code rejection, not a prompt-for-code signal. */
const isMfaRequiredError = (error: unknown): boolean => {
  return isMfaCodeError(error) && !error.message.includes("2FA code is incorrect")
}

/**
 * Warns the user about a signin failure with a message tailored to the
 * error type. Called by both the initial signin and MFA retry paths.
 */
const warnSigninError = (
  params: { error: unknown; isMfaRetry: boolean },
  prompts: Prompts,
): void => {
  const { error, isMfaRetry } = params

  if (error instanceof Error && error.name === "TimeoutError") {
    prompts.warn("Request timed out — check your internet connection and try again.")
    return
  }

  const mfaHint =
    isMfaRetry && isMfaCodeError(error) ? "\n  Check your 2FA code and try again." : ""

  prompts.warn(`Could not sign in: ${describeApiFailure(error)}${mfaHint}`)
}

/**
 * Signs in to the user's Obsidian account via the Sync API and returns
 * the auth token. Prompts for email, password, and MFA code (when 2FA
 * is enabled). Returns the token on success, undefined on any failure.
 */
export const captureObsidianToken = async (deps: {
  prompts: Prompts
  fetchFn: typeof fetch
}): Promise<string | undefined> => {
  const { prompts, fetchFn } = deps

  const email = await prompts.text("Obsidian account email:", {
    placeholder: "you@example.com",
  })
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
    const mfaCode = await prompts.text("2FA code:")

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
