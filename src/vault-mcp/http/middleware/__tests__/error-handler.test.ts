import { describe, it, expect, vi, onTestFinished } from "vitest"
import { IncomingMessage, ServerResponse } from "node:http"
import { Socket } from "node:net"
import express from "express"
import type { RequestHandler } from "express"
import { createClientIpResolver } from "../../client-ip.js"
import { createErrorHandler } from "../error-handler.js"
import { logger } from "../../../../logger.js"
import { ISO_TIMESTAMP_PATTERN } from "../../../../__tests__/helpers/iso-timestamp-pattern.js"

const IGNORE_FORWARDED_HEADER = 0

// The default settings, under which every request resolves to req.ip.
const resolveToReqIp = createClientIpResolver({
  trustForwardedHops: IGNORE_FORWARDED_HEADER,
  trustCdnClientIpHeader: false,
})

/** The request and response Express hands a middleware, with no server listening. */
const createExpressReqRes = () => {
  const message = new IncomingMessage(new Socket())
  // Express matches no route, and so calls no middleware, without a URL.
  message.url = "/"
  const middleware = vi.fn<RequestHandler>()
  const app = express()
  app.use(middleware)
  app(message, new ServerResponse(message))
  const middlewareCall = middleware.mock.calls[0]

  if (!middlewareCall) throw new Error("Express did not call the middleware")
  const [req, res] = middlewareCall
  return { req, res }
}

const createMockReqRes = (
  reqOverrides: Partial<{
    headers: Record<string, string | undefined>
    ip: string
    method: string
    path: string
  }> = {},
  headersSent = false,
) => {
  const { req, res } = createExpressReqRes()
  req.headers = reqOverrides.headers ?? {}
  req.method = reqOverrides.method ?? "POST"
  vi.spyOn(req, "ip", "get").mockReturnValue(reqOverrides.ip ?? "10.0.0.1")
  vi.spyOn(req, "path", "get").mockReturnValue(reqOverrides.path ?? "/mcp")

  const resJson = vi.spyOn(res, "json").mockReturnValue(res)
  const resStatus = vi.spyOn(res, "status").mockReturnValue(res)
  vi.spyOn(res, "headersSent", "get").mockReturnValue(headersSent)

  const next = vi.fn<(error?: unknown) => void>()

  return { req, res, resStatus, resJson, next }
}

describe("createErrorHandler", () => {
  it("logs a client error without writing a second response when headers are already sent", () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    const middleware = createErrorHandler({ resolveClientIp: resolveToReqIp })
    const { req, res, resStatus, resJson, next } = createMockReqRes({}, true)
    const error = Object.assign(new Error("private body"), { status: 400, expose: true })

    middleware(error, req, res, next)

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("request_body_rejected", {
      sessionId: undefined,
      clientIp: "10.0.0.1",
      method: "POST",
      path: "/mcp",
      type: "Error",
      status: 400,
    })
    expect(errorSpy).not.toHaveBeenCalled()
    expect(resStatus).not.toHaveBeenCalled()
    expect(resJson).not.toHaveBeenCalled()
    expect(next).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: "malformed JSON",
      status: 400,
      type: "entity.parse.failed",
      message: "invalid request body",
    },
    {
      label: "other exposed 4xx",
      status: 422,
      type: "other.client.error",
      message: "invalid request body",
    },
    {
      label: "oversized body",
      status: 413,
      type: "entity.too.large",
      message: "request body too large",
    },
  ])("answers $label with its status and one short warning", ({ status, type, message }) => {
    const records: Record<string, unknown>[] = []
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      records.push(JSON.parse(String(chunk)))
      return true
    })
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    const middleware = createErrorHandler({ resolveClientIp: resolveToReqIp })
    const { req, res, resStatus, resJson, next } = createMockReqRes({
      path: "p".repeat(300),
      ip: "i".repeat(300),
      headers: { "mcp-session-id": "🎉".repeat(300) },
    })
    const error = Object.assign(new Error("private body contents"), { status, expose: true, type })

    middleware(error, req, res, next)

    expect(resStatus).toHaveBeenCalledTimes(1)
    expect(resStatus).toHaveBeenCalledWith(status)
    expect(resJson).toHaveBeenCalledTimes(1)
    expect(resJson).toHaveBeenCalledWith({ error: message })
    expect(records).toEqual([
      {
        timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
        level: "warn",
        name: "vault-cortex",
        message: "request_body_rejected",
        source: expect.stringMatching(/^error-handler\.ts:\d+$/),
        path: "p".repeat(255) + "…",
        clientIp: "i".repeat(255) + "…",
        sessionId: "🎉".repeat(255) + "…",
        method: "POST",
        type,
        status,
      },
    ])
    expect(errorSpy).not.toHaveBeenCalled()
    expect(next).not.toHaveBeenCalled()
  })

  it("caps request fields on server errors while keeping the full stack", () => {
    const records: Record<string, unknown>[] = []
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      records.push(JSON.parse(String(chunk)))
      return true
    })
    onTestFinished(() => stderrSpy.mockRestore())
    const middleware = createErrorHandler({ resolveClientIp: resolveToReqIp })
    const { req, res, next } = createMockReqRes({
      path: "p".repeat(300),
      ip: "i".repeat(300),
      headers: { "mcp-session-id": "s".repeat(300) },
    })
    const error = new Error("boom")
    Object.defineProperty(error, "stack", { value: "Error: boom\n    at test" })

    middleware(error, req, res, next)

    expect(records).toEqual([
      {
        timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
        level: "error",
        name: "vault-cortex",
        message: "unhandled_error",
        source: expect.stringMatching(/^error-handler\.ts:\d+$/),
        method: "POST",
        path: "p".repeat(255) + "…",
        clientIp: "i".repeat(255) + "…",
        sessionId: "s".repeat(255) + "…",
        error: "[Error]: boom",
        stack: "Error: boom\n    at test",
      },
    ])
  })

  it("returns 500 with json error when headers have not been sent", () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    onTestFinished(() => errorSpy.mockRestore())
    const middleware = createErrorHandler({ resolveClientIp: resolveToReqIp })
    const { req, res, resStatus, resJson, next } = createMockReqRes()
    const err = new Error("boom")

    middleware(err, req, res, next)

    expect(resStatus).toHaveBeenCalledExactlyOnceWith(500)
    expect(resJson).toHaveBeenCalledExactlyOnceWith({ error: "internal server error" })
  })

  it("does not call res.status or res.json when headers have already been sent", () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    onTestFinished(() => errorSpy.mockRestore())
    const middleware = createErrorHandler({ resolveClientIp: resolveToReqIp })
    const { req, res, resStatus, resJson, next } = createMockReqRes({}, true)
    const err = new Error("boom")

    middleware(err, req, res, next)

    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(resStatus).not.toHaveBeenCalled()
    expect(resJson).not.toHaveBeenCalled()
  })

  it("logs unhandled_error with session, ip, method, path, error, and stack", () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    onTestFinished(() => errorSpy.mockRestore())
    const middleware = createErrorHandler({ resolveClientIp: resolveToReqIp })
    const { req, res, next } = createMockReqRes({
      headers: { "mcp-session-id": "session-123" },
      ip: "192.0.2.5",
      method: "POST",
      path: "/mcp",
    })
    const err = new Error("kaboom")
    // Replace V8's generated stack with a predictable value so the assertion
    // below is an exact match — otherwise `stack: err.stack` in the assertion
    // passes trivially even if the middleware never sets the field.
    Object.defineProperty(err, "stack", {
      value: "Error: kaboom\n    at test",
    })

    middleware(err, req, res, next)

    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(errorSpy).toHaveBeenCalledWith("unhandled_error", {
      sessionId: "session-123",
      clientIp: "192.0.2.5",
      method: "POST",
      path: "/mcp",
      error: "[Error]: kaboom",
      stack: "Error: kaboom\n    at test",
    })
  })

  it("logs the cause a wrapped failure carries", () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    onTestFinished(() => errorSpy.mockRestore())
    const middleware = createErrorHandler({ resolveClientIp: resolveToReqIp })
    const { req, res, next } = createMockReqRes({ ip: "192.0.2.5", path: "/token" })
    const failure = new Error("could not save the token", { cause: new Error("disk I/O error") })
    failure.stack = "Error: could not save the token\n    at test"

    middleware(failure, req, res, next)

    expect(errorSpy).toHaveBeenCalledExactlyOnceWith("unhandled_error", {
      sessionId: undefined,
      clientIp: "192.0.2.5",
      method: "POST",
      path: "/token",
      error: "[Error]: could not save the token",
      cause: "[Error]: disk I/O error",
      stack: "Error: could not save the token\n    at test",
    })
  })

  // Every other test here resolves to req.ip, so a middleware that read
  // req.ip itself would pass them all.
  it("logs the client IP the deployment's resolver returns, not req.ip", () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    onTestFinished(() => errorSpy.mockRestore())
    const middleware = createErrorHandler({
      resolveClientIp: createClientIpResolver({
        trustForwardedHops: IGNORE_FORWARDED_HEADER,
        trustCdnClientIpHeader: true,
      }),
    })
    const { req, res, next } = createMockReqRes({
      headers: { "cdn-client-ip": "198.51.100.9" },
      ip: "10.0.0.1",
      method: "POST",
      path: "/mcp",
    })
    const err = new Error("kaboom")
    Object.defineProperty(err, "stack", {
      value: "Error: kaboom\n    at test",
    })

    middleware(err, req, res, next)

    expect(errorSpy).toHaveBeenCalledExactlyOnceWith("unhandled_error", {
      sessionId: undefined,
      clientIp: "198.51.100.9",
      method: "POST",
      path: "/mcp",
      error: "[Error]: kaboom",
      stack: "Error: kaboom\n    at test",
    })
  })

  it("logs sessionId as undefined, error, and stack when mcp-session-id header is absent", () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    onTestFinished(() => errorSpy.mockRestore())
    const middleware = createErrorHandler({ resolveClientIp: resolveToReqIp })
    const { req, res, next } = createMockReqRes({
      headers: {},
      ip: "192.0.2.6",
      method: "GET",
      path: "/healthz",
    })
    const err = new Error("nope")
    // Replace V8's generated stack with a predictable value so the assertion
    // below is an exact match — otherwise `stack: err.stack` in the assertion
    // passes trivially even if the middleware never sets the field.
    Object.defineProperty(err, "stack", {
      value: "Error: nope\n    at test",
    })

    middleware(err, req, res, next)

    expect(errorSpy).toHaveBeenCalledExactlyOnceWith("unhandled_error", {
      sessionId: undefined,
      clientIp: "192.0.2.6",
      method: "GET",
      path: "/healthz",
      error: "[Error]: nope",
      stack: "Error: nope\n    at test",
    })
  })

  it("logs stack as undefined when the error has no stack property", () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    onTestFinished(() => errorSpy.mockRestore())
    const middleware = createErrorHandler({ resolveClientIp: resolveToReqIp })
    const { req, res, next } = createMockReqRes({
      headers: { "mcp-session-id": "session-456" },
      ip: "10.0.0.2",
      method: "PUT",
      path: "/api",
    })
    const err = new Error("no stack")
    Reflect.deleteProperty(err, "stack")

    middleware(err, req, res, next)

    expect(errorSpy).toHaveBeenCalledExactlyOnceWith("unhandled_error", {
      sessionId: "session-456",
      clientIp: "10.0.0.2",
      method: "PUT",
      path: "/api",
      error: "[Error]: no stack",
      stack: undefined,
    })
  })

  it("does not call next() (terminal error handler)", () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    onTestFinished(() => errorSpy.mockRestore())
    const middleware = createErrorHandler({ resolveClientIp: resolveToReqIp })
    const { req, res, resStatus, next } = createMockReqRes()

    middleware(new Error("x"), req, res, next)

    expect(resStatus).toHaveBeenCalledExactlyOnceWith(500)
    expect(next).not.toHaveBeenCalled()
  })

  it.each([
    { label: "bad request", status: 400 },
    { label: "too large", status: 413 },
    { label: "last client-error status", status: 499 },
  ])("answers a $label http-error with its own status", ({ status }) => {
    vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    const middleware = createErrorHandler({ resolveClientIp: resolveToReqIp })
    const { req, res, resStatus, resJson, next } = createMockReqRes()
    const error = Object.assign(new Error("invalid body"), { status, expose: true })

    middleware(error, req, res, next)

    expect(resStatus).toHaveBeenCalledExactlyOnceWith(status)
    expect(resJson).toHaveBeenCalledExactlyOnceWith({ error: "invalid request body" })
  })

  // Only a public 4xx from http-errors gets the short answer; any other value
  // that reaches the handler is a server failure, whatever its status says.
  it.each([
    { label: "plain error", error: new Error("boom") },
    {
      label: "server http-error",
      error: Object.assign(new Error("boom"), { status: 500, expose: true }),
    },
    { label: "private error", error: { status: 400, expose: false } },
    { label: "string status", error: { status: "400", expose: true } },
    { label: "fractional status", error: { status: 400.5, expose: true } },
    { label: "redirect", error: { status: 300, expose: true } },
    { label: "status below the client-error boundary", error: { status: 399, expose: true } },
    { label: "missing exposure flag", error: { status: 400 } },
    { label: "missing status", error: { expose: true } },
    { label: "truthy exposure flag", error: { status: 400, expose: "true" } },
    { label: "string", error: "invalid body" },
  ])("answers a $label with a 500", ({ error }) => {
    vi.spyOn(logger, "error").mockImplementation(() => {})
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    const middleware = createErrorHandler({ resolveClientIp: resolveToReqIp })
    const { req, res, resStatus, resJson, next } = createMockReqRes()

    middleware(error, req, res, next)

    expect(resStatus).toHaveBeenCalledExactlyOnceWith(500)
    expect(resJson).toHaveBeenCalledExactlyOnceWith({ error: "internal server error" })
  })
})
