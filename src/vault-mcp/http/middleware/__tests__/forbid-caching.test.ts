import { describe, it, expect, onTestFinished } from "vitest"
import type { Server } from "node:http"
import express from "express"
import { forbidCaching } from "../forbid-caching.js"

const startApp = async (): Promise<string> => {
  const app = express()
  app.use(forbidCaching)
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

describe("forbidCaching", () => {
  it("marks the answer no-store, then hands the request on", async () => {
    const baseUrl = await startApp()

    const response = await fetch(`${baseUrl}/page`)

    expect({
      status: response.status,
      cacheControl: response.headers.get("cache-control"),
      body: await response.text(),
    }).toEqual({ status: 200, cacheControl: "no-store", body: "page body" })
  })
})
