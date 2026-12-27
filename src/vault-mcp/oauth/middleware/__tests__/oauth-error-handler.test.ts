import express from "express"
import { request, type Server } from "node:http"
import { text } from "node:stream/consumers"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { createClientIpResolver } from "../../../http/client-ip.js"
import { logger } from "../../../../logger.js"
import { OAuthError } from "../../utils/oauth-error.js"
import { BROWSER_ACCEPT } from "../../__tests__/helpers/oauth-test-server.js"
import { createOAuthErrorHandler } from "../oauth-error-handler.js"

type Answer = {
  status: number | undefined
  contentType: string | undefined
  body: string
}

/** Posts to `/token` with exactly these headers. `fetch` would add an Accept header of
 *  its own. */
const postWithHeaders = async (port: number, headers: Record<string, string>): Promise<Answer> => {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      { host: "localhost", port, path: "/token", method: "POST", headers },
      (response) => {
        text(response).then((body) => {
          resolve({
            status: response.statusCode,
            contentType: response.headers["content-type"],
            body,
          })
        }, reject)
      },
    )
    outgoing.on("error", reject)
    outgoing.end()
  })
}

describe("createOAuthErrorHandler", () => {
  type LogCall = Record<string, unknown>

  /** Serves one route that throws `error`, with a last handler standing in
   *  for the server's own. */
  const answerTo = async (
    error: unknown,
    {
      accept,
      renderRefusalPage,
    }: { accept?: string | undefined; renderRefusalPage?: (reason: string) => string } = {},
  ): Promise<Answer & { logs: LogCall[] }> => {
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
        renderRefusalPage,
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
    const answer = await postWithHeaders(address.port, {
      forwarded: "for=203.0.113.7",
      ...(accept === undefined ? {} : { accept }),
    })
    return { ...answer, logs }
  }

  const REFUSAL = new OAuthError("invalid_client", "Invalid client_secret")
  const REFUSAL_JSON = {
    status: 400,
    contentType: "application/json; charset=utf-8",
    body: '{"error":"invalid_client","error_description":"Invalid client_secret"}',
  }
  const REFUSAL_LOG = {
    level: "warn",
    message: "oauth_request_refused",
    error: "invalid_client",
    errorDescription: "Invalid client_secret",
    clientIp: "203.0.113.7",
    path: "/token",
  }
  const renderRefusalPage = (reason: string): string => `<p>${reason}</p>`

  it("answers an OAuthError with its code and message, and logs what it answered", async () => {
    const answer = await answerTo(REFUSAL)

    expect(answer).toEqual({ ...REFUSAL_JSON, logs: [REFUSAL_LOG] })
  })

  it.each([
    {
      label: "Chrome",
      accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
    },
    {
      label: "Firefox and Safari",
      accept: BROWSER_ACCEPT,
    },
  ])("shows $label the endpoint's page with the code and message", async ({ accept }) => {
    const answer = await answerTo(REFUSAL, { accept, renderRefusalPage })

    expect(answer).toEqual({
      status: 400,
      contentType: "text/html; charset=utf-8",
      body: "<p>invalid_client: Invalid client_secret</p>",
      logs: [REFUSAL_LOG],
    })
  })

  it.each([
    { label: "any type", accept: "*/*" },
    { label: "JSON", accept: "application/json" },
    { label: "JSON before HTML", accept: "application/json,text/html;q=0.9" },
    { label: "only images", accept: "image/avif,image/webp" },
    { label: "nothing, with no Accept header", accept: undefined },
  ])("answers a request that asks for $label as JSON", async ({ accept }) => {
    const answer = await answerTo(REFUSAL, { accept, renderRefusalPage })

    expect(answer).toEqual({ ...REFUSAL_JSON, logs: [REFUSAL_LOG] })
  })

  it("answers a browser as JSON at an endpoint without a page", async () => {
    const answer = await answerTo(REFUSAL, { accept: "text/html,*/*;q=0.8" })

    expect(answer).toEqual({ ...REFUSAL_JSON, logs: [REFUSAL_LOG] })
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
      contentType: "application/json; charset=utf-8",
      body: '{"answeredBy":"the server\'s own handler"}',
      logs: [],
    })
  })
})
