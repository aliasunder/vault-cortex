import { describe, expect, it } from "vitest"

import { healthPollTimeoutMs, healthTimeoutMessage } from "../health-wait.js"

describe("healthPollTimeoutMs", () => {
  it("gives remote mode a 4-minute budget for the first-sync gate", () => {
    expect(healthPollTimeoutMs("remote")).toBe(240_000)
  })

  it("keeps the local-mode budget at 2 minutes", () => {
    expect(healthPollTimeoutMs("local")).toBe(120_000)
  })
})

describe("healthTimeoutMessage", () => {
  it("renders the local budget as 2 minutes", () => {
    expect(
      healthTimeoutMessage({ mode: "local", timeoutMs: 120_000, instanceName: "vault-cortex" }),
    ).toBe("Server did not respond within 2 minutes — check: docker logs vault-cortex")
  })

  it("adds the first-sync hint to the remote 4-minute message", () => {
    expect(
      healthTimeoutMessage({ mode: "remote", timeoutMs: 240_000, instanceName: "vault-cortex" }),
    ).toBe(
      "Server did not respond within 4 minutes — check: docker logs vault-cortex (a long first sync may still be running — the container keeps starting in the background)",
    )
  })
})

describe("healthTimeoutMessage with a custom instance", () => {
  it("points the logs command at the instance's container", () => {
    expect(healthTimeoutMessage({ mode: "local", timeoutMs: 120_000, instanceName: "work" })).toBe(
      "Server did not respond within 2 minutes — check: docker logs work",
    )
  })
})
