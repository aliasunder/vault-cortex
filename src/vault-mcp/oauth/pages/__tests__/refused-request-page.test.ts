import { describe, expect, it } from "vitest"
import { renderRefusedRequestPage } from "../refused-request-page.js"

/** Matches what the page shows, between its title and the end of its card. */
const PAGE_BODY_PATTERN = /<main class="card">\n(.*)\n<\/main>/s

describe("refused request page", () => {
  it("names the next step for a copied address and for one the app opened, and who can use the reason", () => {
    const html = renderRefusedRequestPage(
      "invalid_request: Invalid or missing parameter: code_challenge",
    )

    expect(PAGE_BODY_PATTERN.exec(html)?.[1]).toBe(`<h1>This sign-in can't continue</h1>
  <p>Part of the sign-in request is missing, or the server can't accept it.</p>
  <p><strong>If you copied the address, or clicked it in a terminal:</strong> a long address runs over several lines, and only part of it may have come through. Go back to your app, copy the address from its first line to its last, and open that.</p>
  <p><strong>If your app opened this page:</strong> start the sign-in again from the app.</p>
  <p>If this page comes back, send this message to the person who runs the server, or to the app's maker:</p>
  <code class="reason">invalid_request: Invalid or missing parameter: code_challenge</code>`)
  })

  it("escapes the reason", () => {
    const html = renderRefusedRequestPage("<b>reason</b>")

    expect(html).toContain('<code class="reason">&lt;b&gt;reason&lt;/b&gt;</code>')
  })
})
