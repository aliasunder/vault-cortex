import { expect, it } from "vitest"
import { renderPageShell } from "../page-html.js"

it("puts a page's title, style and body in a document that fits a phone's screen", () => {
  const html = renderPageShell({
    title: "Page title",
    style: "p{margin:0}",
    bodyHtml: "<p>Page body</p>",
  })

  expect(html).toBe(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Page title — Vault Cortex</title>
<style>p{margin:0}</style>
</head>
<body>
<main class="card">
<p>Page body</p>
</main>
</body>
</html>`)
})
