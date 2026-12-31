/** /oauth/sign-ins: the page where the owner sees which apps are signed in, signs
 *  them out and makes a secret for a new person or device. MCP_AUTH_TOKEN opens
 *  it. Every form on it posts to that same address, which also answers a GET, so a
 *  tab the browser restores never lands on a 404. */

import type { Request, RequestHandler, Response } from "express"
import { removeTypedTokenWhitespace } from "../../auth.js"
import type { Logger } from "../../logger.js"
import { isLoopbackHostname } from "../../utils/is-loopback-hostname.js"
import type { InstallMethod, MemberAccessByName } from "../config.js"
import type { ClientIpResolver } from "../http/client-ip.js"
import { reachedLocalServerByAnotherName } from "../http/utils/is-other-site-request.js"
import type { OAuthProvider } from "./oauth-provider.js"
import { createMemberSecret } from "./owner-page/new-member-secret.js"
import { createOpenPages, OPEN_PAGE_MINUTES } from "./owner-page/open-pages.js"
import {
  renderNewSecretPage,
  renderSignInsPage,
  renderSignInsTokenPage,
  renderWrongAddressPage,
  SIGN_INS_PAGE_PATH,
  type LastAction,
} from "./pages/sign-ins-page.js"

const MCP_PATH = "/mcp"

/** The values of a form field that a checkbox list can send once, several times or
 *  not at all. */
const formFieldToTexts = (field: unknown): string[] => {
  return [field].flat().filter((value) => typeof value === "string")
}

type SignInsPageHandlers = {
  showTokenForm: RequestHandler
  answerForm: RequestHandler
  isExemptFromWrongTokenLimit: (req: Request) => boolean
  tooManyWrongTokensPage: string
}

export const createSignInsPageHandlers = ({
  serverUrl,
  installMethod,
  memberAccessByName,
  serverIsReadOnly,
  oauthProvider,
  resolveClientIp,
  logger,
}: {
  serverUrl: URL
  installMethod: InstallMethod | undefined
  memberAccessByName: MemberAccessByName
  serverIsReadOnly: boolean
  oauthProvider: OAuthProvider
  resolveClientIp: ClientIpResolver
  logger: Logger
}): SignInsPageHandlers => {
  const openPages = createOpenPages()
  const pageAddress = new URL(SIGN_INS_PAGE_PATH, serverUrl).href
  const showLocalAddressNote = isLoopbackHostname(serverUrl.hostname)

  const isRightToken = (typedToken: unknown): boolean => {
    if (typeof typedToken !== "string") return false
    return oauthProvider.isServerToken(removeTypedTokenWhitespace(typedToken))
  }

  /** Answers a wrong token or the ID of a page that is not open. wrongTokenLimiter
   *  (oauth-routes.ts) counts the answers with an error status. */
  const refuseToOpen = (res: Response, error: string): void => {
    res.status(403).type("html").send(renderSignInsTokenPage({ pageAddress, error }))
  }

  /** The open page with the sign-ins as they are now. */
  const renderList = (pageId: string, lastAction?: LastAction): string => {
    return renderSignInsPage({
      pageId,
      signIns: oauthProvider.listSignIns(),
      memberNames: oauthProvider.memberNames,
      memberAccessByName,
      serverIsReadOnly,
      // The server refuses to start when MEMBER_SECRETS has entries and
      // MCP_AUTH_TOKEN is short enough to guess (parseMemberSecrets in config.ts).
      canAddMembers: !oauthProvider.serverTokenIsGuessable,
      showLocalAddressNote,
      installMethod,
      lastAction,
    })
  }

  const signOutAndRenderList = (
    { pageId, signInIds }: { pageId: string; signInIds: ReadonlyArray<string> },
    requestLogger: Logger,
  ): string => {
    if (signInIds.length === 0) {
      return renderList(pageId, { kind: "nothing_ticked" })
    }
    const signedOut = oauthProvider.signOut(signInIds, requestLogger)
    return renderList(pageId, { kind: "signed_out", signedOut })
  }

  const createSecretAndRenderPage = (
    { pageId, typedName }: { pageId: string; typedName: string },
    requestLogger: Logger,
  ): string => {
    const { memberNames } = oauthProvider
    const outcome = createMemberSecret({ typedName, memberNames })

    if (outcome.status !== "created") {
      return renderList(pageId, { kind: "name_refused", typedName, refusal: outcome })
    }
    const { name, secret } = outcome
    requestLogger.info("member_secret_created", { memberName: name })
    return renderNewSecretPage({
      pageId,
      name,
      secret,
      mcpUrl: new URL(MCP_PATH, serverUrl),
      showLocalAddressNote,
      memberNames,
      memberAccessByName,
      serverIsReadOnly,
      installMethod,
    })
  }

  /** Carries out what an open page's form asks for and returns the page to answer
   *  with, or undefined when the form asks for nothing the page offers. */
  const carryOutAction = (
    { pageId, formFields }: { pageId: string; formFields: Record<string, unknown> },
    requestLogger: Logger,
  ): string | undefined => {
    const { action, sign_in_id: tickedIds, name } = formFields
    const sentName = typeof name === "string" ? name : ""

    switch (action) {
      case "sign_out":
        return signOutAndRenderList(
          { pageId, signInIds: formFieldToTexts(tickedIds) },
          requestLogger,
        )
      case "create_secret":
        return createSecretAndRenderPage({ pageId, typedName: sentName }, requestLogger)
      // The form on the page with a new secret sends the name the secret is for.
      case "show_list":
        return renderList(pageId, { kind: "secret_shown", name: sentName })
      default:
        return undefined
    }
  }

  const showTokenForm: RequestHandler = (req, res) => {
    // refuseOtherSitePages (oauth-routes.ts) would refuse the form's post under another
    // name, after the token had crossed the network. Only the name is checked here,
    // because isOtherSiteRequest also flags a click on a link in Safari.
    if (reachedLocalServerByAnotherName(req.headers.host, serverUrl)) {
      res.status(403).type("html").send(renderWrongAddressPage(pageAddress))
      return
    }
    res.type("html").send(renderSignInsTokenPage({ pageAddress }))
  }

  const answerForm: RequestHandler = (req, res) => {
    const formFields: Record<string, unknown> = req.body ?? {}
    const { page_id: pageId, token } = formFields
    const requestLogger = logger.child({ clientIp: resolveClientIp(req) })

    // Only the token field's form comes without a page ID.
    if (typeof pageId !== "string") {
      if (!isRightToken(token)) {
        requestLogger.warn("sign_ins_page_bad_token")
        refuseToOpen(
          res,
          "That isn't this server's MCP_AUTH_TOKEN. A person's own secret doesn't open this page.",
        )
        return
      }
      requestLogger.info("sign_ins_page_opened")
      res.type("html").send(renderList(openPages.openPage()))
      return
    }

    if (!openPages.isOpen(pageId)) {
      refuseToOpen(
        res,
        `This page closes ${OPEN_PAGE_MINUTES} minutes after you open it, and when the server restarts. Enter the token again.`,
      )
      return
    }
    const page = carryOutAction({ pageId, formFields }, requestLogger)

    if (!page) {
      res.status(400).send("Invalid form submission.")
      return
    }
    res.type("html").send(page)
  }

  /** Decides only what the limit applies to. answerForm checks every request itself.
   *  - An open page's request and a right token too long to guess are exempt. A
   *    limit that refused them would let anyone at the owner's address keep the
   *    owner from signing a stolen device out.
   *  - A right token short enough to guess is not exempt, because the limit is what
   *    keeps it from being guessed. */
  const isExemptFromWrongTokenLimit = (req: Request): boolean => {
    const formFields: Record<string, unknown> = req.body ?? {}
    const { page_id: pageId, token } = formFields

    if (typeof pageId === "string") return openPages.isOpen(pageId)
    // Compared first, so the time an answer takes doesn't show whether the server's
    // token is short.
    return isRightToken(token) && !oauthProvider.serverTokenIsGuessable
  }

  const tooManyWrongTokensPage = renderSignInsTokenPage({
    pageAddress,
    error: "Too many wrong tokens. Wait a minute, then try again.",
  })

  return { showTokenForm, answerForm, isExemptFromWrongTokenLimit, tooManyWrongTokensPage }
}
