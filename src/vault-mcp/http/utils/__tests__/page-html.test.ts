import { compileFunction } from "node:vm"
import { describe, expect, it } from "vitest"
import { renderPageShell, renderTokenInput } from "../page-html.js"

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

describe("token field", () => {
  /** Matches the field's whole tag. */
  const FIELD_PATTERN = /<input[^>]*>/

  /** Matches the whole button beside the field. */
  const BUTTON_PATTERN = /<button[^>]*>[^<]*<\/button>/

  /** Matches the Show button, capturing the code a press runs. */
  const SHOW_BUTTON_PATTERN = /class="reveal"[^>]*onclick="([^"]+)"/

  it("is masked, and has either a name a screen reader reads or an id for the page's label", () => {
    const fields = [
      renderTokenInput({ placeholder: "Paste it here", ariaLabel: "Your token" }),
      renderTokenInput({ placeholder: "Your token", id: "token" }),
    ].map((html) => FIELD_PATTERN.exec(html)?.[0])

    expect(fields).toEqual([
      '<input type="password" aria-label="Your token" name="token" placeholder="Paste it here" required autocomplete="off">',
      '<input type="password" id="token" name="token" placeholder="Your token" required autocomplete="off">',
    ])
  })

  it("has a button beside it that reads Show and does not submit the form", () => {
    const html = renderTokenInput({ placeholder: "Your token", id: "token" })

    const button = BUTTON_PATTERN.exec(html)?.[0].replace(/ onclick="[^"]*"/, "")

    // A button with no type submits its form.
    expect(button).toBe(
      '<button type="button" class="reveal" aria-label="Show or hide token">Show</button>',
    )
  })

  it("shows and hides the typed token at each press of the button beside it", () => {
    const onclick = SHOW_BUTTON_PATTERN.exec(
      renderTokenInput({ placeholder: "Your token", id: "token" }),
    )?.[1]

    if (!onclick) throw new Error("the field has no button to show the token")
    const tokenInput = { type: "password" }
    // Holds only what a browser finds by the field's form name.
    const button = { textContent: "Show", form: { elements: { token: tokenInput } } }
    const pressShowButton = () => {
      compileFunction(onclick).call(button)
      return { type: tokenInput.type, buttonText: button.textContent }
    }

    expect([pressShowButton(), pressShowButton()]).toEqual([
      { type: "text", buttonText: "Hide" },
      { type: "password", buttonText: "Show" },
    ])
  })
})
