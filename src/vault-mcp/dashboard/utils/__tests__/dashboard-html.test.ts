import { runInNewContext } from "node:vm"
import { describe, expect, it, vi } from "vitest"
import { DASHBOARD_PAGES } from "../../../http/utils/__tests__/helpers/every-page.js"
import { collectPageCode, renderDashboardShell } from "../dashboard-html.js"

/** Matches the page's content policy, capturing its text. */
const POLICY_PATTERN = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/

const PAGE_CODE = collectPageCode({ sections: [], sessionScripts: [] })

const renderPage = (bodyHtml: string): string => {
  return renderDashboardShell({ title: "A page", bodyHtml, pageCode: PAGE_CODE })
}

/** The text of the page's one script. */
const readScript = (html: string): string => {
  const start = html.indexOf("<script>") + "<script>".length
  return html.slice(start, html.lastIndexOf("</script>"))
}

/** Runs the scripts that every page carries, in a stand-in for the browser. */
const runPageScripts = (browserGlobals: object): void => {
  const pageDocument = Object.assign(new EventTarget(), { querySelector: () => null })
  runInNewContext(readScript(renderPage("")), {
    document: pageDocument,
    window: new EventTarget(),
    history: { replaceState: () => undefined },
    location: {},
    ...browserGlobals,
  })
}

describe("the pages of one dashboard", () => {
  // On http://localhost a page that is written into the tab also falls under the policy of
  // the page before it. A page with other code than that one would run none of it.
  it.each([
    { label: "on https", pages: DASHBOARD_PAGES.https },
    { label: "on http://localhost", pages: DASHBOARD_PAGES.localhost },
  ])("all have the same scripts, the same style and the same policy $label", ({ pages }) => {
    const policies = pages.map(({ html }) => POLICY_PATTERN.exec(html)?.[1])

    expect(policies[0]).toMatch(/^default-src 'none'; script-src 'sha256-[^']+'; style-src/)
    expect(new Set(policies).size).toBe(1)
  })

  it("carry the code of each section, whether it is on or off", () => {
    const createSection = (slug: string, isOn: boolean) => ({
      slug,
      isOn,
      name: slug,
      title: slug,
      style: `.${slug}{margin:0}`,
      scripts: [`run('${slug}');`],
      answer: () => ({ kind: "not_found" as const }),
    })

    const { style, scripts } = collectPageCode({
      sections: [createSection("one", true), createSection("two", false)],
      sessionScripts: ["send();"],
    })

    expect(style.endsWith(".one{margin:0}.two{margin:0}")).toBe(true)
    // Each is in a block, and the one that sends the session hears of a press last.
    expect(scripts.slice(-4).map((script) => script.slice(0, 12))).toEqual([
      "{run('one');",
      "{run('two');",
      "{\n  document",
      "{send();}",
    ])
  })
})

describe("a reload", () => {
  it("sends the form that opened the page no second time", () => {
    const replaceState = vi.fn()
    const href = "https://vault.example/dashboard/sign-ins?find=plan"

    runPageScripts({ history: { replaceState }, location: { href } })

    // A browser forgets the form of an entry that is replaced, address unchanged.
    expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, "", href)
  })
})

describe("a page the browser brings back from its memory", () => {
  it.each([
    { label: "is asked for again", persisted: true, reloads: 1 },
    { label: "is left alone when it was just loaded", persisted: false, reloads: 0 },
  ])("$label", ({ persisted, reloads }) => {
    const reload = vi.fn()
    const pageWindow = new EventTarget()
    runPageScripts({ window: pageWindow, location: { reload } })

    pageWindow.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }))

    expect(reload).toHaveBeenCalledTimes(reloads)
  })
})

describe("a visitor who comes to another address than the server's", () => {
  const OWN_ORIGIN = "https://vault.example"

  it.each([
    {
      label: "is moved to the same page there from plain http",
      visited: { isSecureContext: false, origin: "http://203.0.113.5:8000" },
      movedTo: [[`${OWN_ORIGIN}/dashboard/sign-ins?find=plan`]],
    },
    {
      label: "stays on https",
      visited: { isSecureContext: true, origin: "https://other.example" },
      movedTo: [],
    },
    {
      label: "stays when the address is the server's own",
      visited: { isSecureContext: false, origin: OWN_ORIGIN },
      movedTo: [],
    },
  ])("$label", ({ visited: { isSecureContext, origin }, movedTo }) => {
    const replace = vi.fn()

    runPageScripts({
      document: Object.assign(new EventTarget(), {
        querySelector: (selector: string) => {
          return selector === "form[data-server-origin]"
            ? { dataset: { serverOrigin: OWN_ORIGIN } }
            : null
        },
      }),
      isSecureContext,
      location: { origin, pathname: "/dashboard/sign-ins", search: "?find=plan", replace },
    })

    expect(replace.mock.calls).toEqual(movedTo)
  })
})
