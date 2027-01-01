/** Renders each page of one dashboard as a whole document. A visitor's pages have no
 *  header, and the signed-in owner's have one. */

import { SIGN_OUT_SUB_PATH, type DashboardAddress } from "./dashboard-addresses.js"
import type { DashboardSection } from "./dashboard-section.js"
import { renderNotFoundPage } from "./pages/not-found-page.js"
import { renderRequestFailedPage } from "./pages/request-failed-page.js"
import { renderSignInPage, type SignInReason } from "./pages/sign-in-page.js"
import { renderSignOutPage } from "./pages/sign-out-page.js"
import { renderSignedOutPage } from "./pages/signed-out-page.js"
import { renderWrongAddressPage } from "./pages/wrong-address-page.js"
import type { SessionTransport } from "./session-transport.js"
import { collectPageCode, renderDashboardShell } from "./utils/dashboard-html.js"

/** What the tab is called on a page that belongs to no section. */
const DASHBOARD_TITLE = "Dashboard"

export type DashboardPages = {
  renderSignIn: (reason?: SignInReason) => string
  renderWrongAddress: (address: DashboardAddress) => string
  renderRequestFailed: (address: DashboardAddress) => string
  renderSignedOut: (address: DashboardAddress, params: { endedEverySession: boolean }) => string
  renderSignOut: (address: DashboardAddress) => string
  renderNotFound: (address: DashboardAddress) => string
  renderSection: (
    address: DashboardAddress,
    page: { section: DashboardSection; bodyHtml: string },
  ) => string
}

export const createDashboardPages = ({
  sections,
  serverUrl,
  transport,
}: {
  sections: ReadonlyArray<DashboardSection>
  serverUrl: URL
  transport: Pick<SessionTransport, "pageScripts" | "signInNoticesHtml">
}): DashboardPages => {
  const pageCode = collectPageCode({ sections, sessionScripts: transport.pageScripts })

  const renderForVisitor = (bodyHtml: string): string => {
    return renderDashboardShell({ title: DASHBOARD_TITLE, bodyHtml, pageCode })
  }

  const renderForOwner = (
    { basePath, linkedSections, movedTo }: DashboardAddress,
    { openSection, bodyHtml }: { openSection?: DashboardSection; bodyHtml: string },
  ): string => {
    return renderDashboardShell({
      title: openSection?.title ?? DASHBOARD_TITLE,
      header: {
        signOutPath: basePath + SIGN_OUT_SUB_PATH,
        links: linkedSections.map(({ section, path }) => {
          return { name: section.name, path, isOpen: section === openSection }
        }),
        movedTo,
      },
      bodyHtml,
      pageCode,
    })
  }

  return {
    renderSignIn: (reason) => {
      const { signInNoticesHtml: noticesHtml } = transport
      const bodyHtml = renderSignInPage({ serverOrigin: serverUrl.origin, noticesHtml, reason })
      return renderForVisitor(bodyHtml)
    },
    renderWrongAddress: ({ basePath }) => {
      const ownAddress = new URL(basePath, serverUrl).href
      return renderForVisitor(renderWrongAddressPage({ ownAddress }))
    },
    renderRequestFailed: (address) => renderForVisitor(renderRequestFailedPage(address)),
    renderSignedOut: ({ basePath }, { endedEverySession }) => {
      return renderForVisitor(renderSignedOutPage({ endedEverySession, basePath }))
    },
    renderSignOut: (address) => {
      const { basePath } = address
      const signOutPath = basePath + SIGN_OUT_SUB_PATH
      return renderForOwner(address, { bodyHtml: renderSignOutPage({ signOutPath, basePath }) })
    },
    renderNotFound: (address) => {
      return renderForOwner(address, { bodyHtml: renderNotFoundPage(address) })
    },
    renderSection: (address, { section, bodyHtml }) => {
      return renderForOwner(address, { openSection: section, bodyHtml })
    },
  }
}
