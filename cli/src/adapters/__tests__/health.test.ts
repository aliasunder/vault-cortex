import { describe, expect, it } from "vitest"

import { pollHealth, probeHealth } from "../health.js"

const okResponse = new Response(null, { status: 200 })
const failResponse = new Response(null, { status: 500 })

describe("pollHealth", () => {
  it("returns true as soon as the endpoint responds ok", async () => {
    const fetchStub = async (): Promise<Response> => okResponse

    const healthy = await pollHealth(
      { url: "http://127.0.0.1:8000/healthz", timeoutMs: 100, intervalMs: 1 },
      fetchStub,
    )

    expect(healthy).toBe(true)
  })

  it("keeps polling through connection errors until the endpoint comes up", async () => {
    const responses: Array<() => Promise<Response>> = [
      () => Promise.reject(new Error("ECONNREFUSED")),
      () => Promise.resolve(failResponse),
      () => Promise.resolve(okResponse),
    ]
    const fetchStub: typeof fetch = () => {
      const nextResponse = responses.shift()

      if (nextResponse === undefined) throw new Error("fetch called after success")
      return nextResponse()
    }

    const healthy = await pollHealth(
      {
        url: "http://127.0.0.1:8000/healthz",
        timeoutMs: 1_000,
        intervalMs: 1,
      },
      fetchStub,
    )

    expect(healthy).toBe(true)
    expect(responses).toHaveLength(0)
  })

  it("returns false when the endpoint never responds within the timeout", async () => {
    const fetchStub = async (): Promise<Response> => {
      throw new Error("ECONNREFUSED")
    }

    const healthy = await pollHealth(
      { url: "http://127.0.0.1:8000/healthz", timeoutMs: 20, intervalMs: 1 },
      fetchStub,
    )

    expect(healthy).toBe(false)
  })
})

describe("probeHealth", () => {
  it("returns true when the endpoint responds ok", async () => {
    const probeResult = await probeHealth(
      { url: "http://example.test/healthz" },
      async () => okResponse,
    )

    expect(probeResult).toBe(true)
  })

  it("returns false on a non-2xx response", async () => {
    const probeResult = await probeHealth(
      { url: "http://example.test/healthz" },
      async () => failResponse,
    )

    expect(probeResult).toBe(false)
  })

  it("returns false when the fetch throws", async () => {
    const failingFetch: typeof fetch = async () => {
      throw new Error("ECONNREFUSED")
    }

    const probeResult = await probeHealth({ url: "http://example.test/healthz" }, failingFetch)

    expect(probeResult).toBe(false)
  })

  it("passes an abort signal so a black-holed request cannot hang", async () => {
    const seenSignals: (AbortSignal | null | undefined)[] = []
    const recordingFetch: typeof fetch = async (_input, init) => {
      seenSignals.push(init?.signal)
      return okResponse
    }

    await probeHealth({ url: "http://example.test/healthz" }, recordingFetch)

    expect(seenSignals).toHaveLength(1)
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal)
  })
})

describe("pollHealth deadline accuracy", () => {
  it("never sleeps past the deadline after a failed attempt", async () => {
    // timeoutMs 30 with intervalMs 1000: an uncapped pause would resolve
    // after ~1s; the deadline-capped pause resolves in well under 500ms.
    // Real timers with a generous margin — no scheduling internals mocked.
    const startedAt = Date.now()
    const healthy = await pollHealth(
      { url: "http://example.test/healthz", timeoutMs: 30, intervalMs: 1000 },
      async () => failResponse,
    )
    const elapsedMs = Date.now() - startedAt

    expect(healthy).toBe(false)
    expect(elapsedMs).toBeLessThan(500)
  })
})
