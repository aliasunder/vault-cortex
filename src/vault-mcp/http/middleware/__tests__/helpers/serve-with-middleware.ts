import { onTestFinished } from "vitest"
import type { Server } from "node:http"
import express from "express"
import type { RequestHandler } from "express"

/** Serves `GET /page` ("page body") behind the middleware, in the order given, on a
 *  free local port until the test finishes, and returns the base URL. */
export const serveWithMiddleware = async (
  ...middleware: ReadonlyArray<RequestHandler>
): Promise<string> => {
  const app = express()
  app.use(...middleware)
  app.get("/page", (_req, res) => {
    res.send("page body")
  })
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening))
  })
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const serverAddress = server.address()

  if (!serverAddress || typeof serverAddress === "string") {
    throw new Error("expected a TCP address from a listening server")
  }
  return `http://127.0.0.1:${serverAddress.port}`
}
