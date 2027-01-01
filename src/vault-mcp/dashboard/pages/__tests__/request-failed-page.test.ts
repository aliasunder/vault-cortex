import { expect, it } from "vitest"
import { renderRequestFailedPage } from "../request-failed-page.js"

it("says what may not be done, where the cause stands, and where to go on", () => {
  const html = renderRequestFailedPage({ basePath: "/dashboard" })

  expect(html).toBe(`<h1>That didn't work</h1>
<p>The server had an error, so what you asked for may not be done. One possible cause is a full disk. The server's log names the error.</p>
<a href="/dashboard" class="big-link">Go to the dashboard</a>`)
})
