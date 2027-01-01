import { describe, expect, it } from "vitest"
import { renderSignOutPage } from "../sign-out-page.js"

/** Matches a button that sends a form, capturing the name and the value it sends and its
 *  own text. */
const SUBMIT_BUTTON_PATTERN = /<button type="submit" name="([^"]+)" value="([^"]+)"[^>]*>([^<]*)</g

describe("the sign-out page", () => {
  const html = renderSignOutPage({ signOutPath: "/dashboard/sign-out", basePath: "/dashboard" })

  // The server knows these two values and answers any other with a 400.
  it("sends what each button says to the sign-out address, without scripts", () => {
    const buttons = [...html.matchAll(SUBMIT_BUTTON_PATTERN)].map(([, name, value, text]) => {
      return { text, sends: `${name}=${value}` }
    })

    expect(html).toContain('<form method="POST" action="/dashboard/sign-out">')
    expect(buttons).toEqual([
      { text: "Sign out on this browser", sends: "action=sign_out_here" },
      { text: "Sign out on every browser", sends: "action=sign_out_everywhere" },
    ])
  })

  it("has a way back that signs nothing out", () => {
    expect(html).toContain('<a href="/dashboard" class="big-link">Back, and stay signed in</a>')
  })
})
