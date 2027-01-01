/** Every page the server sends, rendered once for each branch that adds markup. The tests
 *  of what must hold for every page run over these lists. A new page, or a new branch of
 *  one, goes in here. */

import { DateTime } from "luxon"
import type { InstallMethod } from "../../../../config.js"
import { createDashboardPages } from "../../../../dashboard/dashboard-pages.js"
import { listDashboardAddresses } from "../../../../dashboard/dashboard-addresses.js"
import type { DashboardSection } from "../../../../dashboard/dashboard-section.js"
import type { SignInReason } from "../../../../dashboard/pages/sign-in-page.js"
import { createSessionTransport } from "../../../../dashboard/session-transport.js"
import { renderInDashboard } from "../../../../dashboard/__tests__/helpers/render-in-dashboard.js"
import { renderClosedRequestPage } from "../../../../oauth/pages/closed-request-page.js"
import { renderAccessDeniedPage, renderConsentPage } from "../../../../oauth/pages/consent-page.js"
import { renderRefusedRequestPage } from "../../../../oauth/pages/refused-request-page.js"
import {
  renderNewSecretPage as renderNewSecretBody,
  renderSignInsPage as renderSignInsBody,
} from "../../../../oauth/pages/sign-ins-page.js"
import { renderUnknownClientPage } from "../../../../oauth/pages/unknown-client-page.js"
import {
  renderDocumentNotLoadedPage,
  renderDocumentNotValidPage,
} from "../../../../oauth/pages/unusable-document-page.js"
import { renderSetupPage } from "../../../../setup/pages/setup-page.js"
import type { PreflightProblem } from "../../../../setup/vault-preflight.js"

type PageWithValues = {
  label: string
  /** Renders the page with `text` in every value that is a text or an address. */
  render: (text: string) => string
}

const renderSignInsPage = (params: Parameters<typeof renderSignInsBody>[0]): string => {
  return renderInDashboard(renderSignInsBody(params))
}
const renderNewSecretPage = (params: Parameters<typeof renderNewSecretBody>[0]): string => {
  return renderInDashboard(renderNewSecretBody(params))
}

const createSignInsList = (text: string): Parameters<typeof renderSignInsPage>[0] => {
  const signIn = {
    id: text,
    appId: text,
    appName: text,
    date: { event: "signed_in" as const, unixSeconds: 1_772_355_600 },
    approvedBy: text,
    lastRenewedAt: DateTime.fromSeconds(1_772_355_600),
    signInCount: 1,
  }
  return {
    sectionPath: "/dashboard/sign-ins",
    signOutPath: "/dashboard/sign-out",
    signIns: [
      signIn,
      {
        ...signIn,
        date: { event: "app_registered", unixSeconds: 1_772_355_600 },
        approvedBy: undefined,
        signInCount: 3,
      },
    ],
    lastAction: undefined,
    memberNames: [],
    canAddMembers: true,
    showLocalAddressNote: false,
    installMethod: undefined,
  }
}

const INSTALL_METHODS: ReadonlyArray<InstallMethod | undefined> = [
  "render",
  "railway",
  "aws",
  "cli",
  "compose",
  undefined,
]

const SETUP_PROBLEMS: ReadonlyArray<{
  label: string
  createProblem: (text: string) => PreflightProblem
}> = [
  { label: "no vault name set", createProblem: () => ({ kind: "vault-name-unset" }) },
  {
    label: "a vault name in an account with no vaults",
    createProblem: (text) => ({ kind: "vault-not-found", vaultName: text, vaultNames: [] }),
  },
  {
    label: "a vault name that no vault has",
    createProblem: (text) => ({ kind: "vault-not-found", vaultName: text, vaultNames: [text] }),
  },
  {
    label: "a vault name that two vaults share",
    createProblem: (text) => ({ kind: "vault-name-ambiguous", vaultName: text }),
  },
  {
    label: "a missing vault password",
    createProblem: (text) => ({ kind: "password-missing", vaultName: text }),
  },
  {
    label: "a vault password that Obsidian refuses",
    createProblem: (text) => ({ kind: "vault-access-rejected", vaultName: text, apiMessage: text }),
  },
  ...[
    { label: "a vault with no encryption version", encryptionVersion: undefined },
    { label: "an encryption version that is too old", encryptionVersion: 1 },
    { label: "an encryption version that is too new", encryptionVersion: 1_000 },
  ].map(({ label, encryptionVersion }) => ({
    label,
    createProblem: (text: string): PreflightProblem => {
      return { kind: "vault-key-underivable", vaultName: text, encryptionVersion }
    },
  })),
]

const CONSENT_PAGES: ReadonlyArray<PageWithValues> = [
  {
    label: "approval of an app that registered",
    render: (text) => {
      return renderConsentPage({
        clientName: text,
        clientId: text,
        publishedBy: undefined,
        // An app link has no host, so the page shows the whole address, the part after the
        // scheme included.
        redirectUri: `com.example.app:${text}`,
        requestId: text,
      })
    },
  },
  {
    label: "approval with an error, for an app with a document on the person's own computer",
    render: (text) => {
      return renderConsentPage({
        clientName: text,
        clientId: text,
        publishedBy: text,
        redirectUri: `http://localhost:4100/callback?state=${text}`,
        requestId: text,
        error: text,
      })
    },
  },
]

const SIGN_INS_PAGES: ReadonlyArray<PageWithValues> = [
  {
    label: "signed-in apps, the empty list with an added person",
    render: (text) => {
      return renderSignInsPage({ ...createSignInsList(text), signIns: [], memberNames: [text] })
    },
  },
  {
    label: "signed-in apps with nothing ticked, no way to add people",
    render: (text) => {
      return renderSignInsPage({
        ...createSignInsList(text),
        lastAction: { kind: "nothing_ticked" },
        canAddMembers: false,
      })
    },
  },
  {
    label: "signed-in apps after a new secret",
    render: (text) => {
      return renderSignInsPage({
        ...createSignInsList(text),
        lastAction: { kind: "secret_shown", name: text },
      })
    },
  },
  {
    label: "signed-in apps after a sign-out",
    render: (text) => {
      const list = createSignInsList(text)
      return renderSignInsPage({
        ...list,
        lastAction: { kind: "signed_out", signedOut: list.signIns },
        memberNames: [text],
      })
    },
  },
  ...INSTALL_METHODS.flatMap((installMethod) => [
    {
      label: `signed-in apps after a refused name, installed with ${installMethod ?? "something unknown"}`,
      render: (text: string) => {
        return renderSignInsPage({
          ...createSignInsList(text),
          lastAction: {
            kind: "name_refused",
            typedName: text,
            refusal: { status: "name_listed", name: text },
          },
          memberNames: [text],
          showLocalAddressNote: true,
          installMethod,
        })
      },
    },
    {
      label: `a new secret, installed with ${installMethod ?? "something unknown"}`,
      render: (text: string) => {
        return renderNewSecretPage({
          sectionPath: "/dashboard/sign-ins",
          name: text,
          secret: text,
          mcpUrl: new URL(text, "https://vault.example"),
          showLocalAddressNote: true,
          memberNames: [text],
          installMethod,
        })
      },
    },
  ]),
  {
    label: "the first new secret",
    render: (text) => {
      return renderNewSecretPage({
        sectionPath: "/dashboard/sign-ins",
        name: text,
        secret: text,
        mcpUrl: new URL(text, "https://vault.example"),
        showLocalAddressNote: false,
        memberNames: [],
        installMethod: undefined,
      })
    },
  },
]

const createDashboardSection = (slug: string): DashboardSection => ({
  slug,
  formerPath: `/former/${slug}`,
  isOn: true,
  name: "A section",
  title: "A section",
  style: `.${slug}{margin:0}`,
  scripts: [`document.querySelectorAll('.${slug}');`],
  answer: () => ({ kind: "not_found" }),
})

const SIGN_IN_REASONS: ReadonlyArray<SignInReason | undefined> = [
  undefined,
  "wrong_password",
  "too_many_wrong_passwords",
  "session_ended",
  "form_not_carried_out",
]

/** Each page of the dashboard itself, for one way of keeping the session. */
const renderDashboardPages = (serverUrl: string) => {
  const sections = [createDashboardSection("first"), createDashboardSection("second")]
  const transport = createSessionTransport({ serverUrl: new URL(serverUrl), cookiePaths: [] })
  const pages = createDashboardPages({ sections, serverUrl: new URL(serverUrl), transport })
  const sectionPages = listDashboardAddresses(sections).flatMap((address) => [
    { label: `signing out at ${address.basePath}`, html: pages.renderSignOut(address) },
    {
      label: `this browser signed out at ${address.basePath}`,
      html: pages.renderSignedOut(address, { endedEverySession: false }),
    },
    {
      label: `every browser signed out at ${address.basePath}`,
      html: pages.renderSignedOut(address, { endedEverySession: true }),
    },
    { label: `nothing at ${address.basePath}`, html: pages.renderNotFound(address) },
    { label: `${address.basePath} elsewhere`, html: pages.renderWrongAddress(address) },
    { label: `a failure at ${address.basePath}`, html: pages.renderRequestFailed(address) },
    ...sections.map((section) => ({
      label: `section ${section.slug} at ${address.basePath}`,
      html: pages.renderSection(address, { section, bodyHtml: "<h1>A section</h1>" }),
    })),
  ])
  const signInPages = SIGN_IN_REASONS.map((reason) => ({
    label: `signing in, ${reason ?? "for the first time"}`,
    html: pages.renderSignIn(reason),
  }))
  return [...signInPages, ...sectionPages].map(({ label, html }) => ({
    label: `dashboard on ${serverUrl}, ${label}`,
    html,
  }))
}

export const DASHBOARD_PAGES = {
  https: renderDashboardPages("https://vault.example"),
  localhost: renderDashboardPages("http://localhost:8000"),
}

const HOSTING_PLATFORMS = ["render", "railway", undefined] as const

const SETUP_PAGES: ReadonlyArray<PageWithValues> = [
  ...HOSTING_PLATFORMS.flatMap((hostingPlatform) => {
    const place = hostingPlatform ?? "an unknown host"
    return [
      {
        label: `setup sign-in with an error and both notices, on ${place}`,
        render: (text: string) => {
          return renderSetupPage({
            kind: "sign-in",
            error: text,
            savedLoginFailed: true,
            insecureTransport: true,
            hostingPlatform,
          })
        },
      },
      {
        label: `setup restarting, on ${place}`,
        render: (text: string) => {
          return renderSetupPage({
            kind: "restarting",
            accountEmail: text,
            publicUrl: new URL(text, "https://vault.example"),
            hostingPlatform,
          })
        },
      },
    ]
  }),
  {
    label: "setup restarting, with no address of its own",
    render: (text) => {
      return renderSetupPage({ kind: "restarting", accountEmail: text, publicUrl: undefined })
    },
  },
  {
    label: "the first two-factor code",
    render: (text) => renderSetupPage({ kind: "mfa", pendingSignInId: text }),
  },
  {
    label: "a two-factor code after a wrong one",
    render: (text) => renderSetupPage({ kind: "mfa", pendingSignInId: text, error: text }),
  },
  ...SETUP_PROBLEMS.map(({ label, createProblem }) => ({
    label: `setup stopped by ${label}`,
    render: (text: string) => {
      return renderSetupPage({ kind: "blocked", accountEmail: text, problem: createProblem(text) })
    },
  })),
]

const PROBLEM_PAGES: ReadonlyArray<PageWithValues> = [
  { label: "a refused request", render: (text) => renderRefusedRequestPage(text) },
  {
    label: "an app document that didn't load",
    render: (text) => renderDocumentNotLoadedPage(text),
  },
  { label: "an app document with a mistake", render: (text) => renderDocumentNotValidPage(text) },
]

export const PAGES_WITH_VALUES: ReadonlyArray<PageWithValues> = [
  ...CONSENT_PAGES,
  ...SIGN_INS_PAGES,
  ...SETUP_PAGES,
  ...PROBLEM_PAGES,
]

const PAGES_OF_FIXED_TEXT = [
  {
    label: "signed-in apps, the empty list",
    html: renderSignInsPage({ ...createSignInsList(""), signIns: [] }),
  },
  { label: "a denied sign-in", html: renderAccessDeniedPage() },
  { label: "a request that is no longer open", html: renderClosedRequestPage() },
  { label: "an app the server doesn't know", html: renderUnknownClientPage() },
  {
    label: "setup sign-in with no error or notice",
    html: renderSetupPage({
      kind: "sign-in",
      savedLoginFailed: false,
      insecureTransport: false,
    }),
  },
  { label: "too many setup tries", html: renderSetupPage({ kind: "rate-limited" }) },
  { label: "setup on a running server", html: renderSetupPage({ kind: "configured" }) },
]

export const EVERY_PAGE: ReadonlyArray<{ label: string; html: string }> = [
  ...PAGES_WITH_VALUES.map(({ label, render }) => ({ label, html: render("a value") })),
  ...PAGES_OF_FIXED_TEXT,
  ...DASHBOARD_PAGES.https,
  ...DASHBOARD_PAGES.localhost,
]
