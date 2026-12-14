import { describe, it, expect, vi, onTestFinished } from "vitest"
import { createHmac } from "node:crypto"
import { setTimeout } from "node:timers/promises"
import { DateTime } from "luxon"
import type { APIGatewayRequestAuthorizerEventV2 } from "aws-lambda"
import { signJwt } from "../../jwt.js"
import { logger } from "../../logger.js"
import { readSstConfigLines } from "../../../scripts/__tests__/helpers/sst-config-lines.js"

const SECRET = "test-lambda-secret"
const PUBLIC_URL = "https://mcp.example.com"

const PARAMETER_NAME = "VaultCortexServerToken-abc1234:3"

vi.stubEnv("MCP_AUTH_TOKEN_PARAMETER", PARAMETER_NAME)
vi.stubEnv("PUBLIC_URL", PUBLIC_URL)

const { readServerToken } = vi.hoisted(() => ({
  readServerToken: vi.fn<(parameterName: string) => Promise<string>>(),
}))
vi.mock("../utils/server-token-reader.js", () => ({
  createServerTokenReader: () => readServerToken,
}))
readServerToken.mockResolvedValue(SECRET)

// Records log data so tests can distinguish the branch that produced an
// otherwise-identical authorization result.
type RecordedLog = {
  level: "info" | "warn" | "error"
  message: string
  data?: Record<string, unknown>
}
const recordedLogs: RecordedLog[] = []
vi.mock("../../logger.js", () => {
  const recordingLogger = {
    debug: () => {},
    info: (message: string, data?: Record<string, unknown>) => {
      recordedLogs.push({ level: "info", message, ...(!data ? {} : { data }) })
    },
    warn: (message: string, data?: Record<string, unknown>) => {
      recordedLogs.push({ level: "warn", message, ...(!data ? {} : { data }) })
    },
    error: (message: string, data?: Record<string, unknown>) => {
      recordedLogs.push({ level: "error", message, ...(!data ? {} : { data }) })
    },
    child: () => recordingLogger,
  }
  return { logger: recordingLogger }
})

const { handler } = await import("../authorizer.js")
const parametersReadAtStart = readServerToken.mock.calls.map(([parameterName]) => parameterName)

const requestTo = (path: string, authorization: string): APIGatewayRequestAuthorizerEventV2 => {
  return {
    rawPath: path,
    headers: { authorization },
    requestContext: {
      requestId: "req-1",
      http: { sourceIp: "203.0.113.7" },
    },
  } as unknown as APIGatewayRequestAuthorizerEventV2
}

const protectedRequest = (authorization: string): APIGatewayRequestAuthorizerEventV2 => {
  return requestTo("/mcp", authorization)
}

const accessToken = ({
  iss,
  aud,
  exp = DateTime.now().plus({ hours: 1 }).toUnixInteger(),
  secret = SECRET,
}: {
  iss: string
  aud: string
  exp?: number
  secret?: string
}): string => {
  return signJwt(
    {
      sub: "client-1",
      scope: "vault",
      exp,
      iss,
      aud,
    },
    secret,
  )
}

describe("authorizer handler", () => {
  it("caps request-derived authorizer context without changing authorization", async () => {
    const actual = await vi.importActual<typeof import("../../logger.js")>("../../logger.js")
    const child = vi.spyOn(logger, "child").mockImplementation(actual.logger.child)
    const records: Record<string, unknown>[] = []
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      records.push(JSON.parse(String(chunk)))
      return true
    })
    onTestFinished(() => {
      child.mockRestore()
      stdoutSpy.mockRestore()
    })
    const result = await handler(requestTo("/" + "x".repeat(1_000), `Bearer ${SECRET}`))

    expect(result).toEqual({ isAuthorized: true })
    expect(records).toEqual([
      {
        timestamp: expect.any(String),
        level: "info",
        name: "vault-cortex",
        message: "auth_success",
        source: expect.stringMatching(/^authorizer\.ts:\d+$/),
        requestId: "req-1",
        sourceIp: "203.0.113.7",
        path: "/" + "x".repeat(254) + "…",
        method: "static",
      },
    ])
  })
  it("authorizes the static token", async () => {
    recordedLogs.length = 0
    const result = await handler(protectedRequest(`Bearer ${SECRET}`))
    expect(result).toEqual({ isAuthorized: true })
    expect(recordedLogs.at(-1)).toEqual({
      level: "info",
      message: "auth_success",
      data: { method: "static" },
    })
  })

  it("authorizes the static token while PUBLIC_URL is empty", async () => {
    // The static token carries no deployment binding, so a misconfigured
    // PUBLIC_URL must not lock out the one credential that still works.
    vi.stubEnv("PUBLIC_URL", "")
    recordedLogs.length = 0
    onTestFinished(() => {
      vi.stubEnv("PUBLIC_URL", PUBLIC_URL)
    })
    const result = await handler(protectedRequest(`Bearer ${SECRET}`))
    expect(result).toEqual({ isAuthorized: true })
    expect(recordedLogs.at(-1)).toEqual({
      level: "info",
      message: "auth_success",
      data: { method: "static" },
    })
  })

  it("authorizes a JWT minted for this deployment", async () => {
    recordedLogs.length = 0
    const token = accessToken({
      iss: "https://mcp.example.com/",
      aud: "https://mcp.example.com/mcp",
    })
    const result = await handler(protectedRequest(`Bearer ${token}`))
    expect(result).toEqual({ isAuthorized: true })
    // Pins the valid branch: the expired branch also authorizes.
    expect(recordedLogs.at(-1)).toEqual({
      level: "info",
      message: "auth_success",
      data: { method: "jwt" },
    })
  })

  it("forwards an expired JWT minted for this deployment so Express can challenge it", async () => {
    recordedLogs.length = 0
    const token = accessToken({
      iss: "https://mcp.example.com/",
      aud: "https://mcp.example.com/mcp",
      exp: DateTime.now().minus({ minutes: 1 }).toUnixInteger(),
    })

    const result = await handler(protectedRequest(`Bearer ${token}`))

    expect(result).toEqual({ isAuthorized: true })
    expect(recordedLogs.at(-1)).toEqual({
      level: "info",
      message: "auth_success",
      data: { method: "jwt-expired" },
    })
  })

  it("derives issuer from full URL and audience from origin when URL has a path", async () => {
    vi.stubEnv("PUBLIC_URL", "https://mcp.example.com/vault/")
    recordedLogs.length = 0
    onTestFinished(() => {
      vi.stubEnv("PUBLIC_URL", PUBLIC_URL)
    })
    // Path-prefix PUBLIC_URL is not a supported configuration, but the
    // test pins the function's behavior so a refactor can't silently change it.
    const token = accessToken({
      iss: "https://mcp.example.com/vault/",
      aud: "https://mcp.example.com/mcp",
    })
    const result = await handler(protectedRequest(`Bearer ${token}`))
    expect(result).toEqual({ isAuthorized: true })
    expect(recordedLogs.at(-1)).toEqual({
      level: "info",
      message: "auth_success",
      data: { method: "jwt" },
    })
  })

  it("denies a same-secret JWT minted for another deployment", async () => {
    recordedLogs.length = 0
    const token = accessToken({
      iss: "https://mcp.example.com/",
      aud: "https://other.example/mcp",
    })
    const result = await handler(protectedRequest(`Bearer ${token}`))
    expect(result).toEqual({ isAuthorized: false })
    expect(recordedLogs.at(-1)).toEqual({
      level: "warn",
      message: "auth_failed: token invalid",
    })
  })

  it("denies an expired same-secret JWT minted for another deployment", async () => {
    recordedLogs.length = 0
    const token = accessToken({
      iss: "https://mcp.example.com/",
      aud: "https://other.example/mcp",
      exp: DateTime.now().minus({ minutes: 1 }).toUnixInteger(),
    })
    const result = await handler(protectedRequest(`Bearer ${token}`))
    expect(result).toEqual({ isAuthorized: false })
    expect(recordedLogs.at(-1)).toEqual({
      level: "warn",
      message: "auth_failed: token invalid",
    })
  })

  it("denies an expired JWT signed with another secret", async () => {
    recordedLogs.length = 0
    const token = accessToken({
      iss: "https://mcp.example.com/",
      aud: "https://mcp.example.com/mcp",
      exp: DateTime.now().minus({ minutes: 1 }).toUnixInteger(),
      secret: "not-the-lambda-secret",
    })
    const result = await handler(protectedRequest(`Bearer ${token}`))
    expect(result).toEqual({ isAuthorized: false })
    expect(recordedLogs.at(-1)).toEqual({
      level: "warn",
      message: "auth_failed: token invalid",
    })
  })

  it("denies an unexpired same-secret JWT without an audience", async () => {
    recordedLogs.length = 0
    // This deployment's issuer and no `aud`, so the missing audience is the
    // only thing wrong with the token. Signed by hand because `signJwt`
    // only accepts the bound shape.
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
    const body = Buffer.from(
      JSON.stringify({
        sub: "client-1",
        scope: "vault",
        exp: DateTime.now().plus({ hours: 1 }).toUnixInteger(),
        iss: "https://mcp.example.com/",
      }),
    ).toString("base64url")
    const sig = createHmac("sha256", SECRET)
      .update(`${header}.${body}`)
      .digest()
      .toString("base64url")

    const result = await handler(protectedRequest(`Bearer ${header}.${body}.${sig}`))

    expect(result).toEqual({ isAuthorized: false })
    // Pins the deny to the token check, not one of the earlier guards.
    expect(recordedLogs.at(-1)).toEqual({
      level: "warn",
      message: "auth_failed: token invalid",
    })
  })

  it("denies a same-secret JWT from another issuer", async () => {
    recordedLogs.length = 0
    const token = accessToken({
      iss: "https://other.example/",
      aud: "https://mcp.example.com/mcp",
    })
    const result = await handler(protectedRequest(`Bearer ${token}`))
    expect(result).toEqual({ isAuthorized: false })
    expect(recordedLogs.at(-1)).toEqual({
      level: "warn",
      message: "auth_failed: token invalid",
    })
  })

  it("denies an expired same-secret JWT from another issuer", async () => {
    recordedLogs.length = 0
    const token = accessToken({
      iss: "https://other.example/",
      aud: "https://mcp.example.com/mcp",
      exp: DateTime.now().minus({ minutes: 1 }).toUnixInteger(),
    })
    const result = await handler(protectedRequest(`Bearer ${token}`))
    expect(result).toEqual({ isAuthorized: false })
    expect(recordedLogs.at(-1)).toEqual({
      level: "warn",
      message: "auth_failed: token invalid",
    })
  })

  it.each([
    { label: "an OAuth endpoint", path: "/token" },
    { label: "a path under /oauth/", path: "/oauth/decide" },
    { label: "a path that only starts with an OAuth endpoint's name", path: "/tokens" },
  ])("checks the token on $label", async ({ path }) => {
    recordedLogs.length = 0

    const result = await handler(requestTo(path, "Bearer not-a-token"))

    expect(result).toEqual({ isAuthorized: false })
    expect(recordedLogs.at(-1)).toEqual({
      level: "warn",
      message: "auth_failed: token invalid",
    })
  })

  it("denies a malformed Authorization header", async () => {
    recordedLogs.length = 0
    const result = await handler(protectedRequest("Basic abc"))
    expect(result).toEqual({ isAuthorized: false })
    expect(recordedLogs.at(-1)).toEqual({
      level: "warn",
      message: "auth_failed: missing or malformed Authorization header",
    })
  })

  it("reads the token from the parameter its settings name", async () => {
    readServerToken.mockClear()

    await handler(protectedRequest(`Bearer ${SECRET}`))

    expect(readServerToken).toHaveBeenCalledTimes(1)
    expect(readServerToken).toHaveBeenCalledWith(PARAMETER_NAME)
  })

  it("reads the token while the function starts", () => {
    expect(parametersReadAtStart).toEqual([PARAMETER_NAME])
  })

  // Lambda can freeze an environment once it has started, with a read that
  // nothing waits for cut off halfway.
  it("finishes reading the token before it takes a request", async () => {
    const finishedReads: string[] = []
    readServerToken.mockImplementationOnce(async (parameterName) => {
      await setTimeout(50)
      finishedReads.push(parameterName)
      return SECRET
    })
    vi.resetModules()

    await import("../authorizer.js")

    expect(finishedReads).toEqual([PARAMETER_NAME])
  })

  it("still answers requests after a read that failed at the start", async () => {
    readServerToken.mockRejectedValueOnce(new Error("not allowed"))
    recordedLogs.length = 0
    vi.resetModules()
    const restarted = await import("../authorizer.js")

    const result = await restarted.handler(protectedRequest(`Bearer ${SECRET}`))

    expect(result).toEqual({ isAuthorized: true })
    expect(recordedLogs).toEqual([
      {
        level: "error",
        message: "auth_failed: cannot read the server token",
        data: { error: "[Error]: not allowed" },
      },
      { level: "info", message: "auth_success", data: { method: "static" } },
    ])
  })

  it("does not read the token for a request with no bearer token", async () => {
    readServerToken.mockClear()

    const result = await handler(protectedRequest("Basic abc"))

    expect(result).toEqual({ isAuthorized: false })
    expect(readServerToken).not.toHaveBeenCalled()
  })

  // An empty HMAC key is valid, so a token signed with one would verify if a
  // missing server token reached the JWT check.
  it.each([
    { label: "unset", value: undefined },
    { label: "empty", value: "" },
  ])(
    "denies a JWT signed with an empty key when MCP_AUTH_TOKEN_PARAMETER is $label",
    async ({ value }) => {
      vi.stubEnv("MCP_AUTH_TOKEN_PARAMETER", value)
      recordedLogs.length = 0
      onTestFinished(() => {
        vi.stubEnv("MCP_AUTH_TOKEN_PARAMETER", PARAMETER_NAME)
      })
      const token = accessToken({
        iss: "https://mcp.example.com/",
        aud: "https://mcp.example.com/mcp",
        secret: "",
      })

      const result = await handler(protectedRequest(`Bearer ${token}`))

      expect(result).toEqual({ isAuthorized: false })
      expect(recordedLogs).toEqual([
        { level: "error", message: "auth_failed: MCP_AUTH_TOKEN_PARAMETER is empty" },
      ])
    },
  )

  it("denies a JWT signed with an empty key when the token cannot be read", async () => {
    readServerToken.mockRejectedValueOnce(new Error("not allowed"))
    recordedLogs.length = 0
    const token = accessToken({
      iss: "https://mcp.example.com/",
      aud: "https://mcp.example.com/mcp",
      secret: "",
    })

    const result = await handler(protectedRequest(`Bearer ${token}`))

    expect(result).toEqual({ isAuthorized: false })
    expect(recordedLogs).toEqual([
      {
        level: "error",
        message: "auth_failed: cannot read the server token",
        data: { error: "[Error]: not allowed" },
      },
    ])
  })

  it("denies when PUBLIC_URL is not a URL", async () => {
    vi.stubEnv("PUBLIC_URL", "mcp.example.com")
    recordedLogs.length = 0
    onTestFinished(() => {
      vi.stubEnv("PUBLIC_URL", PUBLIC_URL)
    })
    const token = accessToken({
      iss: "https://mcp.example.com/",
      aud: "https://mcp.example.com/mcp",
    })
    const result = await handler(protectedRequest(`Bearer ${token}`))
    expect(result).toEqual({ isAuthorized: false })
    // Pins the deny to the URL.parse guard, not the empty-string guard.
    expect(recordedLogs.at(-1)).toEqual({
      level: "error",
      message: "auth_failed: PUBLIC_URL is not a URL",
    })
  })

  it("denies when PUBLIC_URL contains credentials", async () => {
    vi.stubEnv("PUBLIC_URL", "https://user:fake-secret@mcp.example.com")
    recordedLogs.length = 0
    onTestFinished(() => {
      vi.stubEnv("PUBLIC_URL", PUBLIC_URL)
    })
    // A token bound to the credentialed URL would verify without the
    // guard — the deny must come from the credentials check.
    const token = accessToken({
      iss: "https://user:fake-secret@mcp.example.com/",
      aud: "https://mcp.example.com/mcp",
    })
    const result = await handler(protectedRequest(`Bearer ${token}`))
    expect(result).toEqual({ isAuthorized: false })
    expect(recordedLogs.at(-1)).toEqual({
      level: "error",
      message: "auth_failed: PUBLIC_URL contains credentials",
    })
  })

  it("denies when PUBLIC_URL is empty", async () => {
    vi.stubEnv("PUBLIC_URL", "")
    recordedLogs.length = 0
    onTestFinished(() => {
      vi.stubEnv("PUBLIC_URL", PUBLIC_URL)
    })
    // A valid JWT that would pass under normal conditions — the denial
    // must come from the empty-URL guard, not from token verification.
    const token = accessToken({
      iss: "https://mcp.example.com/",
      aud: "https://mcp.example.com/mcp",
    })
    const result = await handler(protectedRequest(`Bearer ${token}`))
    expect(result).toEqual({ isAuthorized: false })
    // Pins the deny to the empty-string guard, not the URL.parse guard
    // (URL.parse("") would also deny, with a different message).
    expect(recordedLogs.at(-1)).toEqual({
      level: "error",
      message: "auth_failed: PUBLIC_URL is empty",
    })
  })
})

// sst.config.ts cannot be imported into a test (its globals come from SST), so
// this compares source lines: a variable missing there denies every request.
describe("authorizer settings in sst.config.ts", () => {
  it.each([
    {
      label: "the parameter's name and version",
      line: "MCP_AUTH_TOKEN_PARAMETER: $interpolate`${serverTokenParameter.name}:${serverTokenParameter.version}`,",
    },
    { label: "the token as an encrypted parameter", line: 'type: "SecureString",' },
    { label: "the public URL", line: "PUBLIC_URL: resolvePublicUrl()," },
    { label: "more time than the token read's 3-second deadline", line: 'timeout: "5 seconds",' },
    {
      label: "permission to read that one parameter",
      line: 'permissions: [{ actions: ["ssm:GetParameter"], resources: [serverTokenParameter.arn] }],',
    },
  ])("pass $label", ({ line }) => {
    expect(readSstConfigLines()).toContain(line)
  })

  it("keep the token itself out of the function's environment", () => {
    const linesWithTheToken = readSstConfigLines().filter((line) => {
      return line.includes("mcpAuthToken") || line.includes("serverTokenParameter.value")
    })

    // Its declaration, and its one use as the encrypted parameter's value.
    expect(linesWithTheToken).toEqual([
      'const mcpAuthToken = new sst.Secret("McpAuthToken")',
      "value: mcpAuthToken.value,",
    ])
  })
})
