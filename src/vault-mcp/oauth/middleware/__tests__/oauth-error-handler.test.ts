import express from "express"
import type { Server } from "node:http"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { createClientIpResolver } from "../../../http/client-ip.js"
import { logger } from "../../../../logger.js"
import { OAuthError } from "../../utils/oauth-error.js"
import { createOAuthErrorHandler } from "../oauth-error-handler.js"

describe("createOAuthErrorHandler", () => {
  type LogCall = Record<string, unknown>

  /** Serves one route that throws `error`, with a last handler standing in
   *  for the server's own. */
  const answerTo = async (
    error: unknown,
  ): Promise<{ status: number; body: unknown; logs: LogCall[] }> => {
    const logs: LogCall[] = []
    const captureLine = (chunk: string | Uint8Array): boolean => {
      const { level, message, error, errorDescription, clientIp, path } = JSON.parse(String(chunk))
      logs.push({ level, message, error, errorDescription, clientIp, path })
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
        },
      ],
    })
  })

  it.each([
    {
      label: "a body the parser refused",
      error: Object.assign(new Error("request entity too large"), { status: 413, expose: true }),
    },
    { label: "an unexpected failure", error: new Error("disk I/O error") },
  ])("leaves $label to the server's own error handler", async ({ error }) => {
    const answer = await answerTo(error)

    expect(answer).toEqual({
      status: 418,
      body: { answeredBy: "the server's own handler" },
      logs: [],
    })
  })
})
