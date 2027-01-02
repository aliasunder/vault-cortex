import { describe, expect, it, vi } from "vitest"
import { openFakeTab, SESSION_KEY } from "./helpers/fake-tab.js"

const SCROLL_KEY = "vault-cortex-dashboard-scroll /dashboard/sign-ins"

describe("opening an address at http://localhost", () => {
  it("fetches it with the stored ID and shows the whole answer", async () => {
    const tab = openFakeTab({
      sharedStorage: { [SESSION_KEY]: "abc" },
      address: "/dashboard/sign-ins?find=plan",
      answer: () => ({ html: "<!DOCTYPE html>the view" }),
    })
    expect(tab.pageDocument.body.hidden).toBe(true)

    await vi.waitFor(() => expect(tab.shown).toEqual(["<!DOCTYPE html>the view"]))

    expect(tab.requests).toEqual([
      {
        method: "GET",
        address: "/dashboard/sign-ins?find=plan",
        headers: { "X-Dashboard-Session": "abc" },
      },
    ])
    expect(tab.navigations).toEqual([])
  })

  it("sends nothing while no ID is stored, and leaves the sign-in page in view", () => {
    const tab = openFakeTab({ answer: () => ({ html: "the view" }) })

    expect(tab.requests).toEqual([])
    expect(tab.pageDocument.body.hidden).toBe(false)
    expect(tab.shownNotices).toEqual([])
  })

  it("says so at once when the browser blocks site data", () => {
    const tab = openFakeTab({ blocksSiteData: true })

    expect(tab.shownNotices).toEqual(["sign-in-not-kept is not hidden"])
    expect(tab.requests).toEqual([])
  })

  // The answer carries this script too, and could be the sign-in page again.
  it("does not fetch an answer again that it has just shown", async () => {
    const tab = openFakeTab({
      sharedStorage: { [SESSION_KEY]: "abc" },
      answer: () => ({ html: "the view" }),
    })
    await vi.waitFor(() => expect(tab.shown).toHaveLength(1))

    tab.runScripts()

    expect(tab.requests).toHaveLength(1)
  })

  it("forgets an ID the server refuses, and shows the sign-in page once", async () => {
    const tab = openFakeTab({
      sharedStorage: { [SESSION_KEY]: "abc" },
      answer: () => ({ html: "the sign-in page", session: "" }),
    })

    await vi.waitFor(() => expect(tab.shown).toEqual(["the sign-in page"]))
    tab.runScripts()

    expect(tab.readStoredId()).toBeNull()
    expect(tab.requests).toHaveLength(1)
  })

  it("keeps an ID that another tab stored while the old one was refused", async () => {
    const tab = openFakeTab({
      sharedStorage: { [SESSION_KEY]: "old" },
      answer: () => ({ session: "" }),
    })
    // The request with the old ID is on its way.
    tab.storeIdInAnotherTab("new")

    await vi.waitFor(() => expect(tab.shown).toHaveLength(1))

    expect(tab.requests.map(({ headers }) => headers)).toEqual([{ "X-Dashboard-Session": "old" }])
    expect(tab.readStoredId()).toBe("new")
  })

  it("goes to the address an answer names, in place of the one it opened", async () => {
    const tab = openFakeTab({
      address: "/dashboard",
      sharedStorage: { [SESSION_KEY]: "abc" },
      answer: () => ({ html: "the view", redirectedTo: "/dashboard/sign-ins" }),
    })

    await vi.waitFor(() => expect(tab.navigations).toHaveLength(1))

    expect(tab.navigations).toEqual(["replace http://localhost:8000/dashboard/sign-ins"])
    expect(tab.shown).toEqual([])
  })

  it("leaves the sign-in page in view when the server can't be reached", async () => {
    const tab = openFakeTab({ sharedStorage: { [SESSION_KEY]: "abc" } })

    await vi.waitFor(() => expect(tab.pageDocument.body.hidden).toBe(false))

    expect(tab.requests).toHaveLength(1)
    expect(tab.shown).toEqual([])
  })

  it.each([
    { visit: "back_forward", position: 1200 },
    { visit: "reload", position: 1200 },
    { visit: "navigate", position: 0 },
  ] as const)("scrolls to $position after $visit", async ({ visit, position }) => {
    const tab = openFakeTab({
      visit,
      sharedStorage: { [SESSION_KEY]: "abc" },
      tabStorage: { [SCROLL_KEY]: "1200" },
      answer: () => ({ html: "the view" }),
    })

    await vi.waitFor(() => expect(tab.broughtIntoView).toEqual([position]))
  })

  // With "manual", Back after a link to a part of the page would leave the view at that part.
  it("leaves it to the browser to scroll between the parts of one page", async () => {
    const tab = openFakeTab({
      sharedStorage: { [SESSION_KEY]: "abc" },
      answer: () => ({ html: "the view" }),
    })
    await vi.waitFor(() => expect(tab.shown).toHaveLength(1))

    tab.runScripts()

    expect(tab.history.scrollRestoration).toBe("auto")
  })

  it("keeps the scroll position when the tab leaves, and not before the view is shown", async () => {
    const tab = openFakeTab({
      sharedStorage: { [SESSION_KEY]: "abc" },
      tabStorage: { [SCROLL_KEY]: "1200" },
      answer: () => ({ html: "the view" }),
    })

    tab.pageWindow.dispatchEvent(new Event("pagehide"))
    const keptWhileLoading = tab.readTabStorage()[SCROLL_KEY]
    await vi.waitFor(() => expect(tab.broughtIntoView).toHaveLength(1))
    tab.pageWindow.scrollY = 300
    tab.pageWindow.dispatchEvent(new Event("pagehide"))

    expect([keptWhileLoading, tab.readTabStorage()[SCROLL_KEY]]).toEqual(["1200", "300"])
  })
})

describe("sending a form at http://localhost", () => {
  it("sends the fields, the pressed button and the ID, and shows the answer at its top", async () => {
    const tab = openFakeTab({
      sharedStorage: { [SESSION_KEY]: "abc" },
      answer: ({ address }) => ({ html: `answer of ${address}` }),
    })
    await vi.waitFor(() => expect(tab.shown).toHaveLength(1))
    const press = tab.pressButton({
      action: "/dashboard/sign-ins",
      fields: [
        ["sign_in_id", "laptop"],
        ["sign_in_id", "phone"],
      ],
    })

    expect(press()).toBe(false)
    await vi.waitFor(() => expect(tab.shown).toHaveLength(2))

    expect(tab.requests.at(-1)).toEqual({
      method: "POST",
      address: "/dashboard/sign-ins",
      headers: { "X-Dashboard-Session": "abc" },
      fields: [
        ["sign_in_id", "laptop"],
        ["sign_in_id", "phone"],
        ["action", "sign_out"],
      ],
    })
    expect(tab.broughtIntoView).toEqual([0, 0])
    expect(tab.navigations).toEqual([])
  })

  it("sends a form once, however often its button is pressed", async () => {
    const tab = openFakeTab({ answer: () => ({ html: "the answer" }) })
    const press = tab.pressButton({ action: "/dashboard/sign-ins" })

    expect([press(), press()]).toEqual([false, false])
    await vi.waitFor(() => expect(tab.shown).toHaveLength(1))

    expect(tab.requests).toHaveLength(1)
  })

  it.each([
    { label: "with an empty box", fields: [["password", "typed"]] },
    {
      label: "with a ticked box",
      fields: [
        ["password", "typed"],
        ["stay_signed_in", "yes"],
      ],
    },
  ])("keeps a new session's ID for every tab $label, and opens the address", async ({ fields }) => {
    const tab = openFakeTab({
      address: "/dashboard/sign-ins?find=plan",
      sharedStorage: { [SESSION_KEY]: "old" },
      answer: ({ method, sessionId }) => {
        return method === "POST" ? { session: "new" } : { html: `opened with ${sessionId}` }
      },
    })
    await vi.waitFor(() => expect(tab.shown).toEqual(["opened with old"]))

    tab.pressButton({ fields })()
    await vi.waitFor(() => expect(tab.shown).toEqual(["opened with old", "opened with new"]))

    expect(tab.readStoredId()).toBe("new")
    // The form names no address, so it goes to the one that was asked for.
    const requestedAddresses = tab.requests.map(({ method, address }) => `${method} ${address}`)
    expect(requestedAddresses).toEqual([
      "GET /dashboard/sign-ins?find=plan",
      "POST /dashboard/sign-ins?find=plan",
      "GET /dashboard/sign-ins?find=plan",
    ])
  })

  it("goes to the address the answer names", async () => {
    const tab = openFakeTab({ answer: () => ({ redirectedTo: "/dashboard/changes/7" }) })

    tab.pressButton({ action: "/dashboard/changes" })()
    await vi.waitFor(() => expect(tab.navigations).toHaveLength(1))

    expect(tab.navigations).toEqual(["assign http://localhost:8000/dashboard/changes/7"])
    expect(tab.shown).toEqual([])
  })

  it("takes the form's address when that is another one than the tab's", async () => {
    const tab = openFakeTab({ address: "/dashboard", answer: () => ({ html: "the answer" }) })

    tab.pressButton({ action: "/dashboard/sign-ins" })()
    await vi.waitFor(() => expect(tab.shown).toEqual(["the answer"]))

    expect(tab.navigations).toEqual(["address becomes http://localhost:8000/dashboard/sign-ins"])
  })

  it("puts the cursor in the field the answer asks for, without scrolling away from it", async () => {
    const tab = openFakeTab({ hasAutofocus: true, answer: () => ({ html: "the answer" }) })

    tab.pressButton({ action: "/dashboard/sign-ins" })()
    await vi.waitFor(() => expect(tab.broughtIntoView).toEqual(["field"]))
  })

  it("loads the page anew when the server can't be reached, so the browser says so", async () => {
    const tab = openFakeTab({})

    tab.pressButton({ action: "/dashboard/sign-ins" })()
    await vi.waitFor(() => expect(tab.navigations).toEqual(["reload"]))

    expect(tab.requests).toHaveLength(1)
  })

  it("leaves a search form to the browser", () => {
    const tab = openFakeTab({ answer: () => ({ html: "the answer" }) })

    expect(tab.pressButton({ method: "get" })()).toBe(true)
    expect(tab.requests).toEqual([])
  })
})
