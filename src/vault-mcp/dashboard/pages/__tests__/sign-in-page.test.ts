import { describe, expect, it } from "vitest"
import { renderSignInPage, type SignInReason } from "../sign-in-page.js"

const SERVER_ORIGIN = "https://vault.example"

const renderPage = (reason?: SignInReason, noticesHtml = ""): string => {
  return renderSignInPage({ serverOrigin: SERVER_ORIGIN, noticesHtml, reason })
}

/** The words of some HTML, without its tags. */
const toWords = (html: string): string => {
  const words = html.replace(/<\/?code>/g, "").replace(/<[^>]*>/g, " ")
  return words.trim().split(/\s+/).join(" ")
}

describe("the sign-in page", () => {
  it("has one password, a box to stay signed in, and says which password", () => {
    expect(toWords(renderPage())).toBe(
      "Vault Cortex dashboard Password Show Your DASHBOARD_PASSWORD if you set one, otherwise your MCP_AUTH_TOKEN. Stay signed in on this browser Ticked, you stay signed in until 30 days pass without a visit. Otherwise it is 30 minutes. Don't tick it on a shared computer. Sign in",
    )
  })

  // With no address of its own, the form goes to the one that was asked for.
  it("sends the password and the box to the address it stands at, without scripts", () => {
    const html = renderPage()

    expect(html).toContain(`<form method="POST" data-server-origin="${SERVER_ORIGIN}">`)
    const fields = [...html.matchAll(/<input type="([^"]+)"[^>]* name="([^"]+)"/g)]
    expect(fields.map(([, type, name]) => ({ type, name }))).toEqual([
      { type: "password", name: "password" },
      { type: "checkbox", name: "stay_signed_in" },
    ])
    expect(html).toContain('<input type="checkbox" name="stay_signed_in" value="yes">')
  })

  it.each<{ reason: SignInReason; message: string }>([
    {
      reason: "wrong_password",
      message:
        "The password was wrong. Try again. If you set a DASHBOARD_PASSWORD, only that one opens the dashboard. A person's own secret never does.",
    },
    {
      reason: "too_many_wrong_passwords",
      message: "Too many wrong passwords. Wait a minute, then try again.",
    },
    {
      reason: "session_ended",
      message: "Your sign-in on this browser has ended. Sign in again.",
    },
    {
      reason: "form_not_carried_out",
      message: "Nothing was done, because you are not signed in. Sign in, then try again.",
    },
  ])("says what happened and what to do next after $reason", ({ reason, message }) => {
    const [, shownMessage] =
      /<div class="error" role="status">([^<]*)</.exec(renderPage(reason)) ?? []

    expect(shownMessage).toBe(message)
  })

  it("has the notices for a browser that can keep no session above the form", () => {
    const noticesHtml = "<noscript>Turn JavaScript on.</noscript>"

    const [aboveForm] = renderPage(undefined, noticesHtml).split("<form")

    expect(aboveForm).toContain(noticesHtml)
  })
})
