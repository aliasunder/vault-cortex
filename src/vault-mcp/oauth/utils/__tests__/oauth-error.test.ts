import { describe, expect, it } from "vitest"
import { z } from "zod"
import { OAuthError, parseParameters } from "../oauth-error.js"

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
