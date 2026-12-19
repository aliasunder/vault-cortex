/** The /setup routes: sign the server in to Obsidian Sync from the browser
 *  and write the token where the Sync client reads it. Served only while
 *  the container has no working token (setup mode). */

import express, { Router } from "express"
import type { NextFunction, Request, Response } from "express"
import { ipKeyGenerator, rateLimit } from "express-rate-limit"
import { randomUUID } from "node:crypto"
import { DateTime } from "luxon"
import { removeTypedTokenWhitespace, safeEqual } from "../../auth.js"
import type { ClientIpResolver } from "../http/client-ip.js"
import type { Logger } from "../../logger.js"
import { isLoopbackHostname } from "../../utils/is-loopback-hostname.js"
import {
  ObsidianApiError,
  describeApiFailure,
  isMfaCodeError,
  isMfaRequiredError,
  obsidianApi,
} from "./clients/obsidian-api.js"
import type { RemoteVault, SignInResult, VaultKeyStatus } from "./clients/obsidian-api.js"
import { deriveVaultKeyHash } from "./utils/vault-key.js"
import { renderSetupPage, settingsLocation } from "./pages/setup-page.js"
import type { HostingPlatform, PreflightProblem } from "./pages/setup-page.js"
import { syncTokenStore } from "./sync-token-store.js"

type SetupRoutesOptions = {
  authToken: string
  /** Where MCP clients connect once the server is up; undefined when
   *  PUBLIC_URL is not set (a plain `docker run` without it). */
  publicUrl: URL | undefined
  vaultName: string | undefined
  /** The vault's end-to-end encryption password; undefined when unset. */
  vaultPassword: string | undefined
  /** The Sync client's credential file, `<config home>/obsidian-headless/auth_token`. */
  tokenFilePath: string
  obsidianApiBaseUrl: string
  /** Set when a token already on the volume kept failing to log in at boot. */
  savedLoginFailed: boolean
  /** Lets the page name the platform's settings tab; undefined keeps the
   *  generic wording. */
  hostingPlatform: HostingPlatform | undefined
  resolveClientIp: ClientIpResolver
  /** Runs once the completion page has been delivered — the wiring exits
   *  the process so the container can restart into a normal boot. */
  onSetupComplete: () => void
  logger: Logger
}

/** How long a sign-in that is waiting for its 2FA code stays valid. */
const PENDING_SIGN_IN_TTL_MINUTES = 5

type DerivableVaultKey = Extract<VaultKeyStatus, { kind: "derivable" }>

type PendingSignIn = {
  email: string
  password: string
  expiresAt: DateTime
}

/** A body field, or "" when absent or not a string. */
const formField = (body: Record<string, unknown>, name: string): string => {
  const value = body[name]
  return typeof value === "string" ? value : ""
}

export const createSetupRoutes = ({
  authToken,
  publicUrl,
  vaultName,
  vaultPassword,
  tokenFilePath,
  obsidianApiBaseUrl,
  savedLoginFailed,
  hostingPlatform,
  resolveClientIp,
  onSetupComplete,
  logger,
}: SetupRoutesOptions): Router => {
  const routeLogger = logger.child({ component: "setup-routes" })
  const router = Router()

  // Email + password of a sign-in that still needs its 2FA code, keyed by
  // the id the code form posts back. Kept in memory only, single use, and
  // dropped after the TTL — never rendered into the page.
  const pendingSignIns = new Map<string, PendingSignIn>()

  const storePendingSignIn = ({
    email,
    password,
    inheritedExpiresAt,
  }: {
    email: string
    password: string
    inheritedExpiresAt?: DateTime
  }): string => {
    const pendingSignInId = randomUUID()
    const expiresAt =
      inheritedExpiresAt ?? DateTime.now().plus({ minutes: PENDING_SIGN_IN_TTL_MINUTES })
    const remainingMs = expiresAt.diff(DateTime.now()).toMillis()

    // The inherited expiry already passed — don't store credentials at all.
    // The returned ID then maps to no sign-in, so the code form's next
    // submission shows the expired-sign-in page.
    if (remainingMs <= 0) return pendingSignInId
    pendingSignIns.set(pendingSignInId, { email, password, expiresAt })
    // Drop the credentials at the expiry even when no further request arrives;
    // `expiresAt` stays the check for a code that comes in late. unref so an
    // abandoned sign-in cannot hold the process open.
    setTimeout(() => pendingSignIns.delete(pendingSignInId), remainingMs).unref()
    return pendingSignInId
  }

  /** Consumes the pending sign-in for this request — single use, returns undefined when expired or absent. */
  const consumePendingSignIn = (pendingSignInId: string): PendingSignIn | undefined => {
    const pending = pendingSignIns.get(pendingSignInId)
    pendingSignIns.delete(pendingSignInId)
    if (!pending) return undefined

    const signInExpired = pending.expiresAt <= DateTime.now()

    if (signInExpired) return undefined
    return pending
  }

  // 5/min per client IP, the same budget as the OAuth endpoints. Sign-in and
  // two-factor submissions call Obsidian's API, so an unlimited endpoint
  // would relay password guesses from this server's address. ipKeyGenerator
  // keys an IPv6 address by its /56, because one host often holds a /64.
  const limiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 5,
    // The same rate-limit headers as the OAuth endpoints' limiters.
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: Request) => ipKeyGenerator(resolveClientIp(req)),
    handler: (
      req: Request,
      res: Response,
      _next: NextFunction,
      options: { statusCode: number; message: unknown },
    ) => {
      routeLogger.warn("setup_rate_limited", {
        clientIp: resolveClientIp(req),
      })
      res.status(options.statusCode).send(options.message)
    },
  })

  const isInsecureTransport = (req: Request): boolean => {
    if (req.secure) return false
    return !isLoopbackHostname(req.hostname)
  }

  const sendSignInPage = (
    req: Request,
    res: Response,
    { status = 200, error }: { status?: number; error?: string } = {},
  ): void => {
    res
      .status(status)
      .type("html")
      .send(
        renderSetupPage({
          kind: "sign-in",
          error,
          savedLoginFailed,
          insecureTransport: isInsecureTransport(req),
          hostingPlatform,
        }),
      )
  }

  // The listing is advisory: if it cannot be fetched the token is still
  // valid, so sign-in proceeds and the boot chain reports any problem.
  const listAccountVaults = async (
    token: string,
    requestLogger: Logger,
  ): Promise<RemoteVault[] | undefined> => {
    try {
      return await obsidianApi.listVaults({
        apiBaseUrl: obsidianApiBaseUrl,
        token,
      })
    } catch (error) {
      requestLogger.warn("setup_vault_check_skipped", {
        error: describeApiFailure(error),
      })
      return undefined
    }
  }

  /** Derives the key hash from VAULT_PASSWORD and has Obsidian validate it. */
  const checkDerivableVaultKey = async (
    {
      token,
      password,
      key,
      encryptedVaultName,
    }: {
      token: string
      password: string
      key: DerivableVaultKey
      encryptedVaultName: string
    },
    requestLogger: Logger,
  ): Promise<PreflightProblem | undefined> => {
    const keyMaterial = key.material
    const keyHash = await deriveVaultKeyHash({
      password,
      salt: keyMaterial.salt,
      encryptionVersion: keyMaterial.encryptionVersion,
    })
    try {
      await obsidianApi.validateVaultKey({
        apiBaseUrl: obsidianApiBaseUrl,
        token,
        keyMaterial,
        keyHash,
      })
      return undefined
    } catch (error) {
      if (error instanceof ObsidianApiError) {
        return {
          kind: "vault-access-rejected",
          vaultName: encryptedVaultName,
          apiMessage: error.message,
        }
      }
      requestLogger.warn("setup_vault_key_check_skipped", {
        reason: describeApiFailure(error),
      })
      return undefined
    }
  }

  /** Runs the vault-key check that `ob sync-setup` fails on at the next boot
   *  when VAULT_PASSWORD is wrong. A key this server cannot derive blocks too — the next
   *  boot cannot derive it either. Only a check that cannot reach Obsidian
   *  is advisory, like the listing. */
  const checkVaultKey = async (
    {
      token,
      password,
      key,
      encryptedVaultName,
    }: {
      token: string
      password: string
      key: VaultKeyStatus
      encryptedVaultName: string
    },
    requestLogger: Logger,
  ): Promise<PreflightProblem | undefined> => {
    switch (key.kind) {
      case "unsupported-version":
        return {
          kind: "vault-key-underivable",
          vaultName: encryptedVaultName,
          encryptionVersion: key.encryptionVersion,
        }
      case "incomplete-listing":
        return {
          kind: "vault-key-underivable",
          vaultName: encryptedVaultName,
          encryptionVersion: undefined,
        }
      case "derivable":
        return checkDerivableVaultKey({ token, password, key, encryptedVaultName }, requestLogger)
    }
  }

  /** The deployment settings the next boot would fail on — checked before
   *  the token is written, so the user fixes them from this page instead
   *  of from a crash-looping container's logs. */
  const runVaultPreflight = async (
    token: string,
    requestLogger: Logger,
  ): Promise<PreflightProblem | undefined> => {
    if (!vaultName) return { kind: "vault-name-unset" }
    const vaults = await listAccountVaults(token, requestLogger)

    if (!vaults) return undefined
    const [vault, secondMatch] = vaults.filter((listedVault) => listedVault.name === vaultName)

    if (!vault) {
      return {
        kind: "vault-not-found",
        vaultName,
        vaultNames: vaults.map((listedVault) => listedVault.name),
      }
    }
    if (secondMatch) return { kind: "vault-name-ambiguous", vaultName }
    if (!vault.encrypted) return undefined
    if (!vaultPassword) return { kind: "password-missing", vaultName }
    return checkVaultKey(
      {
        token,
        password: vaultPassword,
        key: vault.key,
        encryptedVaultName: vaultName,
      },
      requestLogger,
    )
  }

  const completeSetup = async (
    { token, accountEmail }: SignInResult,
    res: Response,
    requestLogger: Logger,
  ): Promise<void> => {
    const problem = await runVaultPreflight(token, requestLogger)

    if (problem) {
      requestLogger.warn("setup_blocked", { problem: problem.kind })
      res.type("html").send(
        renderSetupPage({
          kind: "blocked",
          accountEmail,
          problem,
          hostingPlatform,
        }),
      )
      return
    }
    await syncTokenStore.writeSyncToken({ tokenFilePath, token }, requestLogger)
    requestLogger.info("setup_complete")
    // Wait for the response to reach the browser before exiting, so the
    // completion page, whose script polls /healthz until the full server is
    // back, arrives before the server dies. If the browser
    // disconnected during the token write, `close` already fired and a
    // listener would never trigger — `res.destroyed` catches that case.
    if (res.destroyed) {
      onSetupComplete()
      return
    }
    res.once("close", onSetupComplete)
    res.type("html").send(
      renderSetupPage({
        kind: "complete",
        accountEmail,
        mcpUrl: publicUrl ? new URL("/mcp", publicUrl).href : undefined,
      }),
    )
  }

  const handleSignInForm = async ({
    req,
    res,
    body,
    requestLogger,
  }: {
    req: Request
    res: Response
    body: Record<string, unknown>
    requestLogger: Logger
  }): Promise<void> => {
    // Whitespace-tolerant like the consent page: a token copied from a
    // dashboard or terminal can pick up a wrapped newline.
    const submittedToken = removeTypedTokenWhitespace(formField(body, "token"))

    if (!submittedToken || !safeEqual(submittedToken, authToken)) {
      requestLogger.warn("setup_bad_token")
      sendSignInPage(req, res, {
        status: 401,
        error: `That MCP token does not match this server. Check the MCP_AUTH_TOKEN value in ${settingsLocation(hostingPlatform)}.`,
      })
      return
    }
    const email = formField(body, "email").trim()
    const password = formField(body, "password")

    if (!email || !password) {
      sendSignInPage(req, res, {
        status: 400,
        error: "Enter your Obsidian account email and password.",
      })
      return
    }
    // The try/catch covers the API call only — a filesystem error from
    // completeSetup must not be formatted as an API failure.
    let result: SignInResult
    try {
      result = await obsidianApi.signIn({
        apiBaseUrl: obsidianApiBaseUrl,
        email,
        password,
        mfa: "",
      })
    } catch (error) {
      if (isMfaRequiredError(error)) {
        const pendingSignInId = storePendingSignIn({ email, password })
        res.type("html").send(renderSetupPage({ kind: "mfa", pendingSignInId }))
        return
      }
      requestLogger.warn("setup_signin_failed", {
        error: describeApiFailure(error),
      })
      sendSignInPage(req, res, { error: describeApiFailure(error) })
      return
    }
    await completeSetup(result, res, requestLogger)
  }

  /** Skips the MCP token check, because only a token-checked sign-in
   *  receives a request_id, and each one is single use. */
  const handleMfaForm = async ({
    req,
    res,
    body,
    requestLogger,
  }: {
    req: Request
    res: Response
    body: Record<string, unknown>
    requestLogger: Logger
  }): Promise<void> => {
    const pending = consumePendingSignIn(formField(body, "request_id"))

    if (!pending) {
      sendSignInPage(req, res, {
        error: "That sign-in expired — start again.",
      })
      return
    }
    const mfa = formField(body, "mfa").trim()
    // Scoped to the API call — same reason as handleSignInForm.
    let result: SignInResult
    try {
      result = await obsidianApi.signIn({
        apiBaseUrl: obsidianApiBaseUrl,
        email: pending.email,
        password: pending.password,
        mfa,
      })
    } catch (error) {
      requestLogger.warn("setup_signin_failed", {
        error: describeApiFailure(error),
        mfaAttempt: true,
      })
      // A wrong or missing code keeps the sign-in alive for another try;
      // anything else (a timeout, a rejected password) starts over.
      if (isMfaCodeError(error)) {
        const pendingSignInId = storePendingSignIn({
          email: pending.email,
          password: pending.password,
          inheritedExpiresAt: pending.expiresAt,
        })
        res.type("html").send(
          renderSetupPage({
            kind: "mfa",
            pendingSignInId,
            error: describeApiFailure(error),
          }),
        )
        return
      }
      sendSignInPage(req, res, { error: describeApiFailure(error) })
      return
    }
    await completeSetup(result, res, requestLogger)
  }

  router.get("/setup", (req: Request, res: Response) => {
    sendSignInPage(req, res)
  })

  router.post(
    "/setup",
    limiter,
    express.urlencoded({ extended: false }),
    async (req: Request, res: Response) => {
      // Express 5's urlencoded parser leaves req.body undefined when the request is not a form.
      if (!req.body) {
        sendSignInPage(req, res, {
          status: 400,
          error: "Enter your Obsidian account email and password.",
        })
        return
      }
      const body: Record<string, unknown> = req.body
      const requestLogger = routeLogger.child({
        requestId: randomUUID(),
        clientIp: resolveClientIp(req),
      })

      const isMfaCodeForm = Boolean(formField(body, "request_id"))

      if (isMfaCodeForm) {
        await handleMfaForm({ req, res, body, requestLogger })
        return
      }
      await handleSignInForm({ req, res, body, requestLogger })
    },
  )

  return router
}
