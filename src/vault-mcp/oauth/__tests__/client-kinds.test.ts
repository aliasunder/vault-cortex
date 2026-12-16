import { describe, expect, it } from "vitest"
import { isDocumentUrl } from "../client-kinds.js"

describe("isDocumentUrl", () => {
  it.each([
    { clientId: "https://app.example/oauth/client.json", isUrl: true },
    { clientId: "https://", isUrl: true },
    { clientId: "http://app.example/client.json", isUrl: false },
    { clientId: "HTTPS://app.example/client.json", isUrl: false },
    { clientId: "0b9a3f5e-58b5-4b62-9d52-5d0a0a6c7a11", isUrl: false },
    { clientId: "", isUrl: false },
  ])("answers $isUrl for $clientId", ({ clientId, isUrl }) => {
    expect(isDocumentUrl(clientId)).toBe(isUrl)
  })
})
