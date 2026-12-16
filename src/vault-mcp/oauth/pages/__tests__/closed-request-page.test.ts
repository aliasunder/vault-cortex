import { describe, expect, it } from "vitest"
import { renderClosedRequestPage } from "../closed-request-page.js"

/** The browser title's text. */
const TITLE_PATTERN = /<title>([^<]*)<\/title>/
/** The page's heading text. */
const HEADING_PATTERN = /<h1>([^<]*)<\/h1>/
/** Each paragraph's HTML, in page order. */
const PARAGRAPH_PATTERN = /<p>(.*?)<\/p>/g

describe("the page for a request that is no longer open", () => {
  it("sends the person to their app first, and names no cause", () => {
    const html = renderClosedRequestPage()

    expect({
      title: TITLE_PATTERN.exec(html)?.[1],
      heading: HEADING_PATTERN.exec(html)?.[1],
      paragraphs: [...html.matchAll(PARAGRAPH_PATTERN)].map((match) => match[1]),
    }).toEqual({
      title: "This sign-in request is no longer open — Vault Cortex",
      heading: "This sign-in request is no longer open",
      paragraphs: [
        "If you've just approved it, go back to your app, which may be connected already. If it isn't, start the sign-in again from the app.",
      ],
    })
  })
})
