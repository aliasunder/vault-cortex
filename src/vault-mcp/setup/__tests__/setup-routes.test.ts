import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import type { Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import express from "express"
import { DateTime } from "luxon"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { recordingLogger, type LogCall } from "../../../__tests__/helpers/recording-logger.js"
import { UUID_PATTERN } from "../../../__tests__/helpers/uuid-pattern.js"
import { createClientIpResolver } from "../../http/client-ip.js"
import { createSetupRoutes } from "../setup-routes.js"
import { renderSetupPage } from "../pages/setup-page.js"
import type { HostingPlatform } from "../pages/setup-page.js"
import type { PreflightProblem } from "../vault-preflight.js"
import { syncTokenStore } from "../sync-token-store.js"
import { startFakeObsidianApi } from "./fake-obsidian-api.js"
import type { FakeApiRequest, FakeApiResponse } from "./fake-obsidian-api.js"

// The documented local-dev placeholder (.gitleaks.toml allowlist) — never a
// real key.
const AUTH_TOKEN = "local-dev-token"

const SIGNED_IN = {
  token: "sync-tok",
  name: "Sample User",
  email: "user@example.com",
}

/** Script the fake API per path; unhandled paths answer 404. */
type ApiScript = {
  signIn?: (request: FakeApiRequest) => FakeApiResponse
  listVaults?: (request: FakeApiRequest) => FakeApiResponse
  validateVaultKey?: (request: FakeApiRequest) => FakeApiResponse
}

// The vault password the harness sets and the salt its encrypted-vault
// fixture carries — made-up values, not a real account's.
const VAULT_PASSWORD = "correct horse battery"
const WRONG_VAULT_PASSWORD = "wrong horse battery"
const VAULT_SALT = "vault-salt-1"
// Not a secret: the key hash the Sync client derives from VAULT_PASSWORD and
// VAULT_SALT at encryption version 3 (scrypt + HKDF), produced by the pinned
// CLI's own functions. The fake `/vault/access` accepts exactly this hash, so
// the "correct password" test passes only when the derivation is right.
const VAULT_KEY_HASH = "60aa76a8ebdc3bd3fff0670081c08bc8056407f765a1c7b0918cc7077639a398" // gitleaks:allow

const plainVault = (name: string) => ({ id: name, name, password: "srv" })
const encryptedVault = (name: string) => ({
  id: `${name}-id`,
  name,
  password: "",
  salt: VAULT_SALT,
  host: "sync-1.example.com",
  encryption_version: 3,
})

/** Obsidian's answer to `/vault/access`: accepts the fixture's hash only. */
const vaultAccessCheck = (request: FakeApiRequest): FakeApiResponse => {
  if (request.body.keyhash === VAULT_KEY_HASH) return { body: {} }
  return { body: { error: "Wrong vault key, please try again." } }
}

type Harness = {
  baseUrl: string
  tokenFilePath: string
  apiRequests: FakeApiRequest[]
  onSetupComplete: ReturnType<typeof vi.fn>
  logs: LogCall[]
  postForm: (fields: Record<string, string>, signal?: AbortSignal) => Promise<Response>
  openConnections: () => Promise<number>
}

const startHarness = async ({
  api = {},
  vaultPasswordSet = false,
  vaultPasswordWrong = false,
  savedLoginFailed = false,
  // Flags rather than optional values: an explicit `undefined` would take
  // the destructuring default and silently test the wrong thing.
  vaultNameUnset = false,
  publicUrlUnset = false,
  forwardedHeaderTrusted = false,
  hostingPlatform,
}: {
  api?: ApiScript
  vaultPasswordSet?: boolean
  vaultPasswordWrong?: boolean
  savedLoginFailed?: boolean
  vaultNameUnset?: boolean
  publicUrlUnset?: boolean
  forwardedHeaderTrusted?: boolean
  hostingPlatform?: HostingPlatform
} = {}): Promise<Harness> => {
  const vaultName = vaultNameUnset ? undefined : "Notes"
  const configuredVaultPassword = vaultPasswordWrong ? WRONG_VAULT_PASSWORD : VAULT_PASSWORD
  const vaultPassword = vaultPasswordSet ? configuredVaultPassword : undefined
  const publicUrl = publicUrlUnset ? undefined : new URL("https://vault.example.com")
  const fakeApi = await startFakeObsidianApi((request) => {
    if (request.path === "/user/signin" && api.signIn) return api.signIn(request)
    if (request.path === "/vault/list" && api.listVaults) {
      return api.listVaults(request)
    }
    if (request.path === "/vault/access" && api.validateVaultKey) {
      return api.validateVaultKey(request)
    }
    return { status: 404, body: {} }
  })
  onTestFinished(fakeApi.close)

  const dir = mkdtempSync(join(tmpdir(), "setup-routes-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const tokenFilePath = join(dir, "obsidian-headless", "auth_token")

  const logs: LogCall[] = []
  const onSetupComplete = vi.fn()
  const app = express()
  app.use(
    createSetupRoutes({
      authToken: AUTH_TOKEN,
      publicUrl,
      vaultName,
      vaultPassword,
      tokenFilePath,
      obsidianApiBaseUrl: fakeApi.baseUrl,
      savedLoginFailed,
      hostingPlatform,
      resolveClientIp: createClientIpResolver({
        trustForwardedHops: forwardedHeaderTrusted ? 1 : 0,
        trustCdnClientIpHeader: false,
      }),
      onSetupComplete,
      logger: recordingLogger(logs),
    }),
  )
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening))
  })
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const address = server.address()

  if (!address || typeof address === "string") {
    throw new Error("expected a TCP address from a listening server")
  }
  const baseUrl = `http://127.0.0.1:${address.port}`

  return {
    baseUrl,
    tokenFilePath,
    apiRequests: fakeApi.requests,
    onSetupComplete,
    logs,
    postForm: (fields, signal) => {
      return fetch(`${baseUrl}/setup`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields),
        signal: signal ?? null,
      })
    },
    openConnections: () => {
      return new Promise((resolve, reject) => {
        server.getConnections((error, count) => {
          if (error) reject(error)
          else resolve(count)
        })
      })
    },
  }
}

const CREDENTIALS = {
  token: AUTH_TOKEN,
  email: "user@example.com",
  password: "pw",
}

const REQUEST_ID_PATTERN = /name="request_id" value="([^"]+)"/

// The page's own test reads its words. The tests here compare what a request gets with
// the page for one set of values.
const SIGN_IN = {
  kind: "sign-in" as const,
  savedLoginFailed: false,
  insecureTransport: false,
}

const LAST_PAGE = renderSetupPage({
  kind: "restarting",
  accountEmail: CREDENTIALS.email,
  publicUrl: new URL("https://vault.example.com"),
})

const renderBlockedPage = (
  problem: PreflightProblem,
  hostingPlatform?: HostingPlatform,
): string => {
  return renderSetupPage({
    kind: "blocked",
    accountEmail: CREDENTIALS.email,
    problem,
    hostingPlatform,
  })
}

/** The two-factor code of each sign-in that reached Obsidian, in order. */
const readSentCodes = (apiRequests: ReadonlyArray<FakeApiRequest>): unknown[] => {
  return apiRequests
    .filter((request) => request.path === "/user/signin")
    .map((request) => request.body.mfa)
}

describe("GET /setup", () => {
  it("serves the sign-in form", async () => {
    const harness = await startHarness()

    const response = await fetch(`${harness.baseUrl}/setup`)
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(html).toBe(renderSetupPage(SIGN_IN))
  })

  it("mentions the failed saved login when the boot chain reported one", async () => {
    const harness = await startHarness({ savedLoginFailed: true })

    const html = await (await fetch(`${harness.baseUrl}/setup`)).text()

    expect(html).toBe(renderSetupPage({ ...SIGN_IN, savedLoginFailed: true }))
  })

  it("names the platform's settings tab in the token hint when the platform is known", async () => {
    const harness = await startHarness({ hostingPlatform: "railway" })

    const html = await (await fetch(`${harness.baseUrl}/setup`)).text()

    expect(html).toBe(renderSetupPage({ ...SIGN_IN, hostingPlatform: "railway" }))
  })

  it("warns about plain HTTP for a non-local host but not for any loopback form", async () => {
    const harness = await startHarness()
    // fetch() drops a caller-set Host header; node:http sends it as given.
    const pageForHost = (host: string): Promise<string> => {
      return new Promise((resolve, reject) => {
        const request = httpRequest(
          `${harness.baseUrl}/setup`,
          { headers: { host } },
          (response) => {
            const chunks: Buffer[] = []
            response.on("data", (chunk: Buffer) => chunks.push(chunk))
            response.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
          },
        )
        request.on("error", reject)
        request.end()
      })
    }

    const remote = await pageForHost("vault.example.com")
    const ipv4 = await pageForHost("127.0.0.1:8000")
    const ipv6 = await pageForHost("[::1]:8000")
    const named = await pageForHost("localhost:8000")

    const pageWithoutWarning = renderSetupPage(SIGN_IN)
    expect({ remote, ipv4, ipv6, named }).toEqual({
      remote: renderSetupPage({ ...SIGN_IN, insecureTransport: true }),
      ipv4: pageWithoutWarning,
      ipv6: pageWithoutWarning,
      named: pageWithoutWarning,
    })
  })
})

describe("POST /setup — MCP token gate", () => {
  it("answers 401 with the form and never calls Obsidian when the token is wrong", async () => {
    const harness = await startHarness({
      api: { signIn: () => ({ body: SIGNED_IN }) },
    })

    const response = await harness.postForm({
      ...CREDENTIALS,
      token: "not-the-token",
    })
    const html = await response.text()

    expect(response.status).toBe(401)
    expect(html).toBe(
      renderSetupPage({
        ...SIGN_IN,
        error:
          "That MCP token does not match this server. Check the MCP_AUTH_TOKEN value in your deployment's settings.",
      }),
    )
    expect(harness.apiRequests).toEqual([])
    expect(existsSync(harness.tokenFilePath)).toBe(false)
    expect(harness.logs).toEqual([
      {
        level: "warn",
        message: "setup_bad_token",
        data: {
          component: "setup-routes",
          requestId: expect.stringMatching(UUID_PATTERN),
          clientIp: "127.0.0.1",
        },
      },
    ])
  })

  it("names the platform's settings tab in the wrong-token error when the platform is known", async () => {
    const harness = await startHarness({ hostingPlatform: "render" })

    const html = await (await harness.postForm({ ...CREDENTIALS, token: "not-the-token" })).text()

    expect(html).toBe(
      renderSetupPage({
        ...SIGN_IN,
        hostingPlatform: "render",
        error:
          "That MCP token does not match this server. Check the MCP_AUTH_TOKEN value in the service's Environment tab on Render.",
      }),
    )
  })

  it("accepts a token copied with wrapped whitespace", async () => {
    const harness = await startHarness({
      api: {
        signIn: () => ({ body: SIGNED_IN }),
        listVaults: () => ({ body: { vaults: [plainVault("Notes")] } }),
      },
    })

    const response = await harness.postForm({
      ...CREDENTIALS,
      token: ` local-\ndev-token `,
    })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe(LAST_PAGE)
  })

  it("answers a JSON body with the missing-fields page before checking the token", async () => {
    const harness = await startHarness()
    const response = await fetch(`${harness.baseUrl}/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    })
    const html = await response.text()

    expect(response.status).toBe(400)
    expect(html).toBe(
      renderSetupPage({ ...SIGN_IN, error: "Enter your Obsidian account email and password." }),
    )
    expect(harness.apiRequests).toEqual([])
    expect(harness.logs).toEqual([])
  })

  it("answers 400 when the email or password is missing", async () => {
    const harness = await startHarness()

    const response = await harness.postForm({ token: AUTH_TOKEN, email: "" })

    expect(response.status).toBe(400)
    expect(await response.text()).toBe(
      renderSetupPage({ ...SIGN_IN, error: "Enter your Obsidian account email and password." }),
    )
    expect(harness.apiRequests).toEqual([])
  })

  it("answers the sixth attempt within a minute with a 429 page that names the next step", async () => {
    const harness = await startHarness()

    const statuses: number[] = []
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await harness.postForm({ ...CREDENTIALS, token: "wrong" })
      await response.text()
      statuses.push(response.status)
    }
    const sixth = await harness.postForm({ ...CREDENTIALS, token: "wrong" })

    expect([...statuses, sixth.status]).toEqual([401, 401, 401, 401, 401, 429])
    expect(sixth.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(await sixth.text()).toBe(renderSetupPage({ kind: "rate-limited" }))
    expect(harness.logs.at(-1)).toEqual({
      level: "warn",
      message: "setup_rate_limited",
      data: { component: "setup-routes", clientIp: "127.0.0.1", path: "/setup", limit: 5 },
    })
  })

  it("logs the forwarded client IP in sign-in and rate-limit logs", async () => {
    const harness = await startHarness({ forwardedHeaderTrusted: true })
    const statuses: number[] = []

    for (let attempt = 0; attempt < 6; attempt++) {
      const response = await fetch(`${harness.baseUrl}/setup`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          forwarded: "for=203.0.113.77",
        },
        body: new URLSearchParams({ ...CREDENTIALS, token: "wrong" }),
      })
      await response.text()
      statuses.push(response.status)
    }

    expect(statuses).toEqual([401, 401, 401, 401, 401, 429])
    expect(
      harness.logs.map((log) => ({ message: log.message, clientIp: log.data.clientIp })),
    ).toEqual([
      ...Array.from({ length: 5 }, () => ({
        message: "setup_bad_token",
        clientIp: "203.0.113.77",
      })),
      { message: "setup_rate_limited", clientIp: "203.0.113.77" },
    ])
  })

  it("sends the OAuth endpoints' rate-limit headers on the sixth attempt, without legacy X-RateLimit headers", async () => {
    const harness = await startHarness()

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await harness.postForm({ ...CREDENTIALS, token: "wrong" })
      await response.text()
    }
    const sixth = await harness.postForm({ ...CREDENTIALS, token: "wrong" })
    await sixth.text()

    expect(sixth.status).toBe(429)
    const retryAfter = sixth.headers.get("retry-after")

    expect(retryAfter).toMatch(/^(?:[1-9]|[1-5][0-9]|60)$/)
    const isRateLimitHeader = ([name]: [string, string]) => {
      return (
        name === "retry-after" || name.startsWith("ratelimit") || name.startsWith("x-ratelimit")
      )
    }
    expect(Object.fromEntries([...sixth.headers].filter(isRateLimitHeader))).toEqual({
      "retry-after": retryAfter,
      "ratelimit-limit": "5",
      "ratelimit-remaining": "0",
      "ratelimit-reset": retryAfter,
      "ratelimit-policy": "5;w=60",
    })
  })

  // A /56 spans the first three groups and the top byte of the fourth, so
  // 2001:db8:0:ff::6 shares the budget of 2001:db8::1 and 2001:db8:0:100::1
  // does not.
  it("keys IPv6 clients by their /56, so rotating addresses inside it shares one budget", async () => {
    const harness = await startHarness({ forwardedHeaderTrusted: true })
    const addresses = [
      "2001:db8::1",
      "2001:db8::2",
      "2001:db8::3",
      "2001:db8::4",
      "2001:db8::5",
      "2001:db8:0:ff::6",
      "2001:db8:0:100::1",
    ]

    const statuses: number[] = []
    for (const address of addresses) {
      const response = await fetch(`${harness.baseUrl}/setup`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          forwarded: `for="[${address}]"`,
        },
        body: new URLSearchParams({ ...CREDENTIALS, token: "wrong" }),
      })
      await response.text()
      statuses.push(response.status)
    }

    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 401])
  })
})

describe("POST /setup — sign-in outcomes", () => {
  it("writes the token 0600, shows the last page, then signals completion", async () => {
    const harness = await startHarness({
      api: {
        signIn: () => ({ body: SIGNED_IN }),
        listVaults: () => ({ body: { vaults: [plainVault("Notes")] } }),
      },
    })

    const response = await harness.postForm(CREDENTIALS)
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(html).toBe(LAST_PAGE)
    expect(await readFile(harness.tokenFilePath, "utf8")).toBe("sync-tok")
    expect((await stat(harness.tokenFilePath)).mode & 0o777).toBe(0o600)
    await vi.waitFor(() => expect(harness.onSetupComplete).toHaveBeenCalledTimes(1))
    expect(harness.apiRequests.map(({ path, body }) => ({ path, body }))).toEqual([
      { path: "/user/signin", body: { email: "user@example.com", password: "pw", mfa: "" } },
      { path: "/vault/list", body: { token: "sync-tok", supported_encryption_version: 3 } },
    ])
  })

  it("signals completion even when the browser disconnects while the token is written", async () => {
    const harness = await startHarness({
      api: {
        signIn: () => ({ body: SIGNED_IN }),
        listVaults: () => ({ body: { vaults: [plainVault("Notes")] } }),
      },
    })
    const writeSyncToken = syncTokenStore.writeSyncToken
    // A node:http request, because the test can destroy its socket. Aborting
    // a fetch does not promise to close the connection.
    let clientRequest: ReturnType<typeof httpRequest> | undefined
    // Hold the token write until the browser's connection is gone, so the
    // last page can only ever be sent to a closed connection.
    const writeSpy = vi
      .spyOn(syncTokenStore, "writeSyncToken")
      .mockImplementation(async (params, logger) => {
        clientRequest?.destroy()
        // Socket teardown and the completion chain take milliseconds locally
        // but can exceed vi.waitFor's default 1s budget on slow containers.
        await vi.waitFor(async () => expect(await harness.openConnections()).toBe(0), {
          timeout: 10_000,
        })
        return writeSyncToken(params, logger)
      })
    onTestFinished(() => writeSpy.mockRestore())

    const body = new URLSearchParams(CREDENTIALS).toString()
    await expect(
      new Promise<void>((resolve, reject) => {
        clientRequest = httpRequest(
          `${harness.baseUrl}/setup`,
          {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              "content-length": Buffer.byteLength(body).toString(),
            },
          },
          () => resolve(),
        )
        clientRequest.on("error", reject)
        clientRequest.end(body)
      }),
    ).rejects.toThrow("socket hang up")

    await vi.waitFor(() => expect(harness.onSetupComplete).toHaveBeenCalledTimes(1), {
      timeout: 10_000,
    })
    expect(await readFile(harness.tokenFilePath, "utf8")).toBe("sync-tok")
  })

  it("shows the API's error and writes nothing when the password is rejected", async () => {
    const harness = await startHarness({
      api: { signIn: () => ({ body: { error: "Invalid email or password" } }) },
    })

    const response = await harness.postForm(CREDENTIALS)
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(html).toBe(renderSetupPage({ ...SIGN_IN, error: "Invalid email or password" }))
    expect(existsSync(harness.tokenFilePath)).toBe(false)
    expect(harness.onSetupComplete).not.toHaveBeenCalled()
    expect(harness.logs.at(-1)).toEqual({
      level: "warn",
      message: "setup_signin_failed",
      data: {
        component: "setup-routes",
        requestId: expect.stringMatching(UUID_PATTERN),
        clientIp: "127.0.0.1",
        error: "Invalid email or password",
      },
    })
  })

  it("never logs the email or password", async () => {
    const harness = await startHarness({
      api: { signIn: () => ({ body: { error: "Invalid email or password" } }) },
    })

    await (await harness.postForm(CREDENTIALS)).text()

    expect(harness.logs).toEqual([
      {
        level: "warn",
        message: "setup_signin_failed",
        data: {
          component: "setup-routes",
          requestId: expect.stringMatching(UUID_PATTERN),
          clientIp: "127.0.0.1",
          error: "Invalid email or password",
        },
      },
    ])
  })

  it("reports an unreachable API as a reachability problem, not a stack trace", async () => {
    const harness = await startHarness({
      api: { signIn: () => ({ status: 502, body: {} }) },
    })

    const html = await (await harness.postForm(CREDENTIALS)).text()

    expect(html).toBe(
      renderSetupPage({
        ...SIGN_IN,
        error: "Could not reach Obsidian's servers (Obsidian API answered HTTP 502).",
      }),
    )
  })
})

describe("POST /setup — two-factor round trip", () => {
  const mfaApi = (): ApiScript => ({
    signIn: (request) => {
      if (request.body.mfa === "") return { body: { error: "2FA code required" } }
      if (request.body.mfa !== "123456") {
        return { body: { error: "2FA code is incorrect" } }
      }
      return { body: SIGNED_IN }
    },
    listVaults: () => ({ body: { vaults: [plainVault("Notes")] } }),
  })

  it("asks for the code, then completes with it — the password is never echoed", async () => {
    const harness = await startHarness({ api: mfaApi() })

    const firstResponse = await harness.postForm(CREDENTIALS)
    const mfaHtml = await firstResponse.text()
    const requestId = REQUEST_ID_PATTERN.exec(mfaHtml)?.[1]

    if (!requestId) throw new Error("no request_id in the MFA page")
    expect(mfaHtml).not.toContain("pw")
    expect(mfaHtml).not.toContain("user@example.com")

    const secondResponse = await harness.postForm({
      request_id: requestId,
      mfa: "123456",
    })
    const completeHtml = await secondResponse.text()

    expect(secondResponse.status).toBe(200)
    expect(completeHtml).toBe(LAST_PAGE)
    expect(await readFile(harness.tokenFilePath, "utf8")).toBe("sync-tok")
    expect(readSentCodes(harness.apiRequests)).toEqual(["", "123456"])
  })

  it("sends a code typed with a space, as an authenticator app shows it, without the space", async () => {
    const harness = await startHarness({ api: mfaApi() })
    const mfaHtml = await (await harness.postForm(CREDENTIALS)).text()
    const requestId = REQUEST_ID_PATTERN.exec(mfaHtml)?.[1]

    if (!requestId) throw new Error("no request_id in the MFA page")

    const html = await (await harness.postForm({ request_id: requestId, mfa: " 123 456 " })).text()

    expect(html).toBe(LAST_PAGE)
    expect(readSentCodes(harness.apiRequests)).toEqual(["", "123456"])
  })

  it("asks for the code again when only spaces were typed, and the next code completes", async () => {
    const harness = await startHarness({ api: mfaApi() })
    const firstId = REQUEST_ID_PATTERN.exec(await (await harness.postForm(CREDENTIALS)).text())?.[1]

    if (!firstId) throw new Error("no request_id in the MFA page")

    const retryHtml = await (await harness.postForm({ request_id: firstId, mfa: "  " })).text()
    const secondId = REQUEST_ID_PATTERN.exec(retryHtml)?.[1]

    if (!secondId) throw new Error("no request_id in the retry page")
    expect(retryHtml).toBe(
      renderSetupPage({ kind: "mfa", pendingSignInId: secondId, error: "2FA code required" }),
    )
    await (await harness.postForm({ request_id: secondId, mfa: "123456" })).text()
    expect(await readFile(harness.tokenFilePath, "utf8")).toBe("sync-tok")
  })

  it("re-asks for the code with a fresh id when it is wrong, retiring the old id", async () => {
    const harness = await startHarness({ api: mfaApi() })
    const firstId = REQUEST_ID_PATTERN.exec(await (await harness.postForm(CREDENTIALS)).text())?.[1]

    if (!firstId) throw new Error("no request_id in the MFA page")

    const retryHtml = await (await harness.postForm({ request_id: firstId, mfa: "000000" })).text()
    const secondId = REQUEST_ID_PATTERN.exec(retryHtml)?.[1]

    if (!secondId) throw new Error("no request_id in the retry page")
    expect(retryHtml).toBe(
      renderSetupPage({ kind: "mfa", pendingSignInId: secondId, error: "2FA code is incorrect" }),
    )
    expect(secondId).not.toBe(firstId)
    // The retired id no longer holds a sign-in.
    const reusedHtml = await (await harness.postForm({ request_id: firstId, mfa: "123456" })).text()
    expect(reusedHtml).toBe(
      renderSetupPage({ ...SIGN_IN, error: "That sign-in expired — start again." }),
    )
    expect(existsSync(harness.tokenFilePath)).toBe(false)
  })

  it("does not refresh the TTL on wrong-code retries", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const harness = await startHarness({ api: mfaApi() })
    const firstId = REQUEST_ID_PATTERN.exec(await (await harness.postForm(CREDENTIALS)).text())?.[1]

    if (!firstId) throw new Error("no request_id in the MFA page")

    // Advance 4 minutes, then submit a wrong code — within the original TTL.
    vi.setSystemTime(DateTime.now().plus({ minutes: 4 }).toJSDate())
    const retryHtml = await (await harness.postForm({ request_id: firstId, mfa: "000000" })).text()
    const secondId = REQUEST_ID_PATTERN.exec(retryHtml)?.[1]

    if (!secondId) throw new Error("no request_id in the retry page")

    // Advance another 2 minutes (6 total) — past the original 5-min TTL,
    // but within 5 minutes of the retry. Without the fix, the retry would
    // have refreshed the expiry and the code would still work.
    vi.setSystemTime(DateTime.now().plus({ minutes: 2 }).toJSDate())
    const expiredHtml = await (
      await harness.postForm({ request_id: secondId, mfa: "123456" })
    ).text()

    expect(expiredHtml).toBe(
      renderSetupPage({ ...SIGN_IN, error: "That sign-in expired — start again." }),
    )
    expect(readSentCodes(harness.apiRequests)).toEqual(["", "000000"])
  })

  it("expires a pending sign-in after five minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const harness = await startHarness({ api: mfaApi() })
    const requestId = REQUEST_ID_PATTERN.exec(
      await (await harness.postForm(CREDENTIALS)).text(),
    )?.[1]

    if (!requestId) throw new Error("no request_id in the MFA page")

    vi.setSystemTime(DateTime.now().plus({ minutes: 5, seconds: 1 }).toJSDate())
    const html = await (await harness.postForm({ request_id: requestId, mfa: "123456" })).text()

    expect(html).toBe(renderSetupPage({ ...SIGN_IN, error: "That sign-in expired — start again." }))
    expect(readSentCodes(harness.apiRequests)).toEqual([""])
  })
})

describe("POST /setup — vault pre-flight", () => {
  it("blocks with the account's vault names when VAULT_NAME matches none", async () => {
    const harness = await startHarness({
      api: {
        signIn: () => ({ body: SIGNED_IN }),
        listVaults: () => ({
          body: { vaults: [plainVault("Work")], shared: [plainVault("Team")] },
        }),
      },
    })

    const html = await (await harness.postForm(CREDENTIALS)).text()

    expect(html).toBe(
      renderBlockedPage({
        kind: "vault-not-found",
        vaultName: "Notes",
        vaultNames: ["Work", "Team"],
      }),
    )
    expect(existsSync(harness.tokenFilePath)).toBe(false)
    expect(harness.onSetupComplete).not.toHaveBeenCalled()
    expect(harness.logs.at(-1)).toEqual({
      level: "warn",
      message: "setup_blocked",
      data: {
        component: "setup-routes",
        requestId: expect.stringMatching(UUID_PATTERN),
        clientIp: "127.0.0.1",
        problem: "vault-not-found",
      },
    })
  })

  it("blocks for an encrypted vault when VAULT_PASSWORD is unset", async () => {
    const harness = await startHarness({
      vaultPasswordSet: false,
      api: {
        signIn: () => ({ body: SIGNED_IN }),
        listVaults: () => ({ body: { vaults: [encryptedVault("Notes")] } }),
      },
    })

    const html = await (await harness.postForm(CREDENTIALS)).text()

    expect(html).toBe(renderBlockedPage({ kind: "password-missing", vaultName: "Notes" }))
    expect(existsSync(harness.tokenFilePath)).toBe(false)
  })

  it("completes for an encrypted vault when Obsidian accepts the key derived from VAULT_PASSWORD", async () => {
    const harness = await startHarness({
      vaultPasswordSet: true,
      api: {
        signIn: () => ({ body: SIGNED_IN }),
        listVaults: () => ({ body: { vaults: [encryptedVault("Notes")] } }),
        validateVaultKey: vaultAccessCheck,
      },
    })

    const html = await (await harness.postForm(CREDENTIALS)).text()

    expect(html).toBe(LAST_PAGE)
    expect(await readFile(harness.tokenFilePath, "utf8")).toBe("sync-tok")
    expect(harness.apiRequests.map(({ path, body }) => ({ path, body }))).toEqual([
      { path: "/user/signin", body: { email: "user@example.com", password: "pw", mfa: "" } },
      { path: "/vault/list", body: { token: "sync-tok", supported_encryption_version: 3 } },
      {
        path: "/vault/access",
        body: {
          token: "sync-tok",
          vault_uid: "Notes-id",
          keyhash: VAULT_KEY_HASH,
          host: "sync-1.example.com",
          encryption_version: 3,
        },
      },
    ])
  })

  it("blocks with Obsidian's own text when the vault rejects the key derived from VAULT_PASSWORD", async () => {
    const harness = await startHarness({
      vaultPasswordSet: true,
      vaultPasswordWrong: true,
      api: {
        signIn: () => ({ body: SIGNED_IN }),
        listVaults: () => ({ body: { vaults: [encryptedVault("Notes")] } }),
        validateVaultKey: vaultAccessCheck,
      },
    })

    const html = await (await harness.postForm(CREDENTIALS)).text()

    expect(html).toBe(
      renderBlockedPage({
        kind: "vault-access-rejected",
        vaultName: "Notes",
        apiMessage: "Wrong vault key, please try again.",
      }),
    )
    expect(existsSync(harness.tokenFilePath)).toBe(false)
    expect(harness.onSetupComplete).not.toHaveBeenCalled()
    expect(harness.logs.at(-1)).toEqual({
      level: "warn",
      message: "setup_blocked",
      data: {
        component: "setup-routes",
        requestId: expect.stringMatching(UUID_PATTERN),
        clientIp: "127.0.0.1",
        problem: "vault-access-rejected",
      },
    })
    const logged = JSON.stringify(harness.logs)
    expect(logged).not.toContain(WRONG_VAULT_PASSWORD)
    expect(logged).not.toContain(VAULT_SALT)
    expect(logged).not.toContain("keyhash")
    expect(html).not.toContain(WRONG_VAULT_PASSWORD)
  })

  it("completes anyway when the key check cannot reach Obsidian", async () => {
    const harness = await startHarness({
      vaultPasswordSet: true,
      api: {
        signIn: () => ({ body: SIGNED_IN }),
        listVaults: () => ({ body: { vaults: [encryptedVault("Notes")] } }),
        validateVaultKey: () => ({ status: 503, body: {} }),
      },
    })

    const html = await (await harness.postForm(CREDENTIALS)).text()

    expect(html).toBe(LAST_PAGE)
    expect(await readFile(harness.tokenFilePath, "utf8")).toBe("sync-tok")
    expect(harness.logs.filter((call) => call.message === "setup_vault_key_check_skipped")).toEqual(
      [
        {
          level: "warn",
          message: "setup_vault_key_check_skipped",
          data: {
            component: "setup-routes",
            requestId: expect.stringMatching(UUID_PATTERN),
            clientIp: "127.0.0.1",
            reason: "Could not reach Obsidian's servers (Obsidian API answered HTTP 503).",
          },
        },
      ],
    )
  })

  it("blocks an encrypted vault whose encryption version is newer than the Sync client supports", async () => {
    const harness = await startHarness({
      vaultPasswordSet: true,
      api: {
        signIn: () => ({ body: SIGNED_IN }),
        listVaults: () => ({
          body: {
            vaults: [{ ...encryptedVault("Notes"), encryption_version: 4 }],
          },
        }),
        validateVaultKey: vaultAccessCheck,
      },
    })

    const html = await (await harness.postForm(CREDENTIALS)).text()

    expect(html).toBe(
      renderBlockedPage({
        kind: "vault-key-underivable",
        vaultName: "Notes",
        encryptionVersion: 4,
      }),
    )
    expect(existsSync(harness.tokenFilePath)).toBe(false)
    expect(harness.apiRequests.map((request) => request.path)).toEqual([
      "/user/signin",
      "/vault/list",
    ])
    expect(harness.logs.at(-1)).toEqual({
      level: "warn",
      message: "setup_blocked",
      data: {
        component: "setup-routes",
        requestId: expect.stringMatching(UUID_PATTERN),
        clientIp: "127.0.0.1",
        problem: "vault-key-underivable",
      },
    })
  })

  it("blocks an encrypted vault whose listing entry lacks the key material", async () => {
    const { host: _host, ...vaultWithoutHost } = encryptedVault("Notes")
    const harness = await startHarness({
      vaultPasswordSet: true,
      api: {
        signIn: () => ({ body: SIGNED_IN }),
        listVaults: () => ({ body: { vaults: [vaultWithoutHost] } }),
        validateVaultKey: vaultAccessCheck,
      },
    })

    const html = await (await harness.postForm(CREDENTIALS)).text()

    expect(html).toBe(
      renderBlockedPage({
        kind: "vault-key-underivable",
        vaultName: "Notes",
        encryptionVersion: undefined,
      }),
    )
    expect(existsSync(harness.tokenFilePath)).toBe(false)
    expect(harness.apiRequests.map((request) => request.path)).toEqual([
      "/user/signin",
      "/vault/list",
    ])
  })

  it("blocks when two vaults share VAULT_NAME", async () => {
    const harness = await startHarness({
      api: {
        signIn: () => ({ body: SIGNED_IN }),
        listVaults: () => ({
          body: { vaults: [plainVault("Notes"), plainVault("Notes")] },
        }),
      },
    })

    const html = await (await harness.postForm(CREDENTIALS)).text()

    expect(html).toBe(renderBlockedPage({ kind: "vault-name-ambiguous", vaultName: "Notes" }))
    expect(existsSync(harness.tokenFilePath)).toBe(false)
  })

  it("blocks without calling the listing when VAULT_NAME is unset", async () => {
    const harness = await startHarness({
      vaultNameUnset: true,
      api: { signIn: () => ({ body: SIGNED_IN }) },
    })

    const html = await (await harness.postForm(CREDENTIALS)).text()

    expect(html).toBe(renderBlockedPage({ kind: "vault-name-unset" }))
    expect(harness.apiRequests.map((request) => request.path)).toEqual(["/user/signin"])
    expect(existsSync(harness.tokenFilePath)).toBe(false)
  })

  it("names the platform's settings tab in the remedy when the platform is known", async () => {
    const harness = await startHarness({
      vaultNameUnset: true,
      hostingPlatform: "railway",
      api: { signIn: () => ({ body: SIGNED_IN }) },
    })

    const html = await (await harness.postForm(CREDENTIALS)).text()

    expect(html).toBe(renderBlockedPage({ kind: "vault-name-unset" }, "railway"))
  })

  it("completes anyway when the vault listing cannot be fetched", async () => {
    const harness = await startHarness({
      api: {
        signIn: () => ({ body: SIGNED_IN }),
        listVaults: () => ({ status: 500, body: {} }),
      },
    })

    const html = await (await harness.postForm(CREDENTIALS)).text()

    expect(html).toBe(LAST_PAGE)
    expect(await readFile(harness.tokenFilePath, "utf8")).toBe("sync-tok")
    expect(harness.logs.filter((call) => call.message === "setup_vault_check_skipped")).toEqual([
      {
        level: "warn",
        message: "setup_vault_check_skipped",
        data: {
          component: "setup-routes",
          requestId: expect.stringMatching(UUID_PATTERN),
          clientIp: "127.0.0.1",
          error: "Could not reach Obsidian's servers (Obsidian API answered HTTP 500).",
        },
      },
    ])
  })

  it("sends a last page that fits a server on Railway without PUBLIC_URL", async () => {
    const harness = await startHarness({
      publicUrlUnset: true,
      hostingPlatform: "railway",
      api: {
        signIn: () => ({ body: SIGNED_IN }),
        listVaults: () => ({ body: { vaults: [plainVault("Notes")] } }),
      },
    })

    const html = await (await harness.postForm(CREDENTIALS)).text()

    expect(html).toBe(
      renderSetupPage({
        kind: "restarting",
        accountEmail: CREDENTIALS.email,
        publicUrl: undefined,
        hostingPlatform: "railway",
      }),
    )
  })
})
