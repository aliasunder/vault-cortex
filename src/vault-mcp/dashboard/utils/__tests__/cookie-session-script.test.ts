import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"
import { COOKIE_SESSION_SCRIPT } from "../cookie-session-script.js"
import { renderNotKeptNotice } from "../not-kept-notice.js"

/** Runs the script on a page at the given address, in a stand-in for the browser. */
const openPage = ({ hash, pageHtml }: { hash: string; pageHtml: string }) => {
  const shownNotices: string[] = []
  const addresses: string[] = []
  runInNewContext(COOKIE_SESSION_SCRIPT, {
    location: { hash, pathname: "/dashboard/sign-ins", search: "?find=plan" },
    history: {
      replaceState: (_state: unknown, _title: string, address: string) => addresses.push(address),
    },
    document: {
      getElementById: (id: string) => {
        if (!pageHtml.includes(`id="${id}"`)) return null
        return { removeAttribute: (name: string) => shownNotices.push(`${id} is not ${name}`) }
      },
    },
  })
  return { addresses, shownNotices }
}

describe("the address that a right password leads to on https", () => {
  it("says that the browser kept no sign-in when the sign-in page is there", () => {
    const opened = openPage({ hash: "#signed-in", pageHtml: renderNotKeptNotice("Not kept.") })

    expect(opened).toEqual({
      addresses: ["/dashboard/sign-ins?find=plan"],
      shownNotices: ["sign-in-not-kept is not hidden"],
    })
  })

  it("only loses its mark when the owner is signed in", () => {
    const opened = openPage({ hash: "#signed-in", pageHtml: "<h1>Signed-in apps</h1>" })

    expect(opened).toEqual({ addresses: ["/dashboard/sign-ins?find=plan"], shownNotices: [] })
  })

  it("is left alone with no mark, or with a link to a part of the page", () => {
    const pageHtml = renderNotKeptNotice("Not kept.")

    const opened = ["", "#lost-device"].map((hash) => openPage({ hash, pageHtml }))

    const nothing = { addresses: [], shownNotices: [] }
    expect(opened).toEqual([nothing, nothing])
  })
})
