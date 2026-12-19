import { describe, expect, it } from "vitest"

import { probeHealth } from "../health.js"

const HEALTH_URL = "http://example.test/healthz"

/** A fetch that answers every request with this JSON body and status. */
const answeringJson = (body: unknown, status = 200): typeof fetch => {
  return async () => Response.json(body, { status })
}

describe("probeHealth", () => {
  it("reports the full server's { ok: true } answer as serving", async () => {
    const healthAnswer = await probeHealth({ url: HEALTH_URL }, answeringJson({ ok: true }))

    expect(healthAnswer).toBe("serving")
  })

  it("reports setup mode's { ok: true, mode: 'setup' } answer as setup", async () => {
    const healthAnswer = await probeHealth(
      { url: HEALTH_URL },
      answeringJson({ ok: true, mode: "setup" }),
    )

    expect(healthAnswer).toBe("setup")
  })

  it("reports a 2xx answer whose body is not JSON as serving", async () => {
    const healthAnswer = await probeHealth(
      { url: HEALTH_URL },
      async () => new Response("<html>proxy page</html>", { status: 200 }),
    )

    expect(healthAnswer).toBe("serving")
  })

  it("reports a 2xx answer with an empty body as serving", async () => {
    const healthAnswer = await probeHealth(
      { url: HEALTH_URL },
      async () => new Response(null, { status: 200 }),
    )

    expect(healthAnswer).toBe("serving")
  })

  it("reports a non-2xx answer as down, even one that names setup mode", async () => {
    const healthAnswer = await probeHealth(
      { url: HEALTH_URL },
      answeringJson({ mode: "setup" }, 503),
    )

    expect(healthAnswer).toBe("down")
  })

  it("reports a request that throws as down", async () => {
    const failingFetch: typeof fetch = async () => {
      throw new Error("ECONNREFUSED")
    }

    const healthAnswer = await probeHealth({ url: HEALTH_URL }, failingFetch)

    expect(healthAnswer).toBe("down")
  })

  it("passes an abort signal so a black-holed request cannot hang", async () => {
    const seenSignals: (AbortSignal | null | undefined)[] = []
    const recordingFetch: typeof fetch = async (_input, init) => {
      seenSignals.push(init?.signal)
      return Response.json({ ok: true })
    }

    await probeHealth({ url: HEALTH_URL }, recordingFetch)

    expect(seenSignals).toHaveLength(1)
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal)
  })
})
