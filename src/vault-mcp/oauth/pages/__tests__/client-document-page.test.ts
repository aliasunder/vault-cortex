import { describe, expect, it } from "vitest"
import { renderDocumentNotLoadedPage, renderDocumentNotValidPage } from "../client-document-page.js"

/** The browser title's text. */
const TITLE_PATTERN = /<title>([^<]*)<\/title>/
/** The page's heading text. */
const HEADING_PATTERN = /<h1>([^<]*)<\/h1>/
/** Each paragraph's HTML, in page order. */
const PARAGRAPH_PATTERN = /<p>(.*?)<\/p>/g

const readPage = (html: string) => ({
  title: TITLE_PATTERN.exec(html)?.[1],
  heading: HEADING_PATTERN.exec(html)?.[1],
  paragraphs: [...html.matchAll(PARAGRAPH_PATTERN)].map((match) => match[1]),
})

describe("the page for a document that did not load", () => {
  it("names the host, the two likely causes and the way back to registering", () => {
    expect(readPage(renderDocumentNotLoadedPage("app.example"))).toEqual({
      title: "This sign-in can't continue — Vault Cortex",
      heading: "This sign-in can't continue",
      paragraphs: [
        "The server couldn't load this app's details from <code>app.example</code>. Try again in a minute.",
        "If it keeps failing, the server may have no internet access, or that site may be refusing your hosting provider. Set <code>CIMD_ENABLED=false</code>, restart the server, then remove the server from your app and add it again.",
      ],
    })
  })
})

describe("the page for a document that breaks a rule", () => {
  it("names the host and says the app is at fault", () => {
    expect(readPage(renderDocumentNotValidPage("app.example"))).toEqual({
      title: "This sign-in can't continue — Vault Cortex",
      heading: "This sign-in can't continue",
      paragraphs: [
        "The details this app publishes at <code>app.example</code> aren't valid, so the server can't tell where to send access. This is a problem with the app, not with your server.",
      ],
    })
  })
})

describe("the host on both pages", () => {
  it.each([
    { page: "not loaded", render: renderDocumentNotLoadedPage },
    { page: "not valid", render: renderDocumentNotValidPage },
  ])("is escaped when the document is $page", ({ render }) => {
    const html = render("a&b.example")

    expect(html).toContain("<code>a&amp;b.example</code>")
    expect(html).not.toContain("a&b.example")
  })
})
