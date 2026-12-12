import express from "express"
import type { Server } from "node:http"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { z } from "zod"
import { createClientIpResolver } from "../../../client-ip.js"
import { logger } from "../../../logger.js"
import { createOAuthErrorHandler, OAuthError, parseParameters } from "../oauth-error.js"

describe("parseParameters", () => {
  const schema = z.object({
    client_id: z.string(),
    redirect_uris: z.array(z.string()).optional(),
    scope: z.string().optional(),
  })

  it("returns the parameters the schema names and drops the others", () => {
    expect(parseParameters(schema, { client_id: "abc", extra: "x" })).toEqual({ client_id: "abc" })
  })

  it("names each refused parameter and repeats no value the client sent", () => {
    const parse = (): unknown => {
      return parseParameters(schema, {
        client_id: ["sent-first", "sent-second"],
        redirect_uris: ["https://a.example", 1],
        scope: 2,
      })
    }

    expect(parse).toThrow(
      new OAuthError(
        "invalid_request",
        "Invalid or missing parameter: client_id, redirect_uris.1, scope",
      ),
    )
  })

  it("names a parameter that fails two checks once", () => {
    const twoChecks = z.object({ state: z.string().min(5).startsWith("state-") })

    expect(() => parseParameters(twoChecks, { state: "abc" })).toThrow(
      new OAuthError("invalid_request", "Invalid or missing parameter: state"),
    )
  })

  it.each([{ body: undefined }, { body: null }])(
    "names the parameters a $body body lacks",
    ({ body }) => {
      expect(() => parseParameters(schema, body)).toThrow(
        new OAuthError("invalid_request", "Invalid or missing parameter: client_id"),
      )
    },
  )
})

describe("createOAuthErrorHandler", () => {
  type LogCall = Record<string, unknown>

  /** Serves one route that throws `error`, with a last handler standing in
   *  for the server's own. */
  const answerTo = async (
    error: unknown,
  ): Promise<{ status: number; body: unknown; logs: LogCall[] }> => {
    const logs: LogCall[] = []
    const captureLine = (chunk: string | Uint8Array): boolean => {
      const { level, message, error, errorDescription, clientIp, path, stack } = JSON.parse(
        String(chunk),
      )
      logs.push({ level, message, error, errorDescription, clientIp, path, stack })
      return true
    }
    const spies = [process.stdout, process.stderr].map((stream) => {
      return vi.spyOn(stream, "write").mockImplementation(captureLine)
    })
    onTestFinished(() => spies.forEach((spy) => spy.mockRestore()))

    const endpoint = express.Router()
    endpoint.use(() => {
      throw error
    })
    endpoint.use(
      createOAuthErrorHandler({
        resolveClientIp: createClientIpResolver({
          trustForwardedHops: 1,
          trustCdnClientIpHeader: false,
        }),
        logger,
      }),
    )
    const app = express()
    app.use("/token", endpoint)
    app.use(
      (
        _error: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        res.status(418).json({ answeredBy: "the server's own handler" })
      },
    )
    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, () => resolve(listening))
    })
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const address = server.address()

    if (!address || typeof address === "string") throw new Error("expected a TCP address")
    const response = await fetch(`http://localhost:${address.port}/token`, {
      method: "POST",
      headers: { forwarded: "for=203.0.113.7" },
    })
    return { status: response.status, body: await response.json(), logs }
  }

  it("answers an OAuthError with its code and message, and logs what it answered", async () => {
    const answer = await answerTo(new OAuthError("invalid_client", "Invalid client_secret"))

    expect(answer).toEqual({
      status: 400,
      body: { error: "invalid_client", error_description: "Invalid client_secret" },
      logs: [
        {
          level: "warn",
          message: "oauth_request_refused",
          error: "invalid_client",
          errorDescription: "Invalid client_secret",
          clientIp: "203.0.113.7",
          path: "/token",
          stack: undefined,
        },
      ],
    })
  })

  it("hides an unexpected failure from the client and logs its cause and stack", async () => {
    const failure = new Error("disk I/O error")
    failure.stack = "Error: disk I/O error\n    at readClient"

    const answer = await answerTo(failure)

    expect(answer).toEqual({
      status: 500,
      body: { error: "server_error", error_description: "Internal Server Error" },
      logs: [
        {
          level: "error",
          message: "oauth_request_failed",
          error: "[Error]: disk I/O error",
          errorDescription: undefined,
          clientIp: "203.0.113.7",
          path: "/token",
          stack: "Error: disk I/O error\n    at readClient",
        },
      ],
    })
  })

  it("leaves a body parser's refusal to the server's own error handler", async () => {
    const parserRefusal = Object.assign(new Error("request entity too large"), {
      status: 413,
      expose: true,
    })

    const answer = await answerTo(parserRefusal)

    expect(answer).toEqual({
      status: 418,
      body: { answeredBy: "the server's own handler" },
      logs: [],
    })
  })
})
