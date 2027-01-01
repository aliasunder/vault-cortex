/** Opens the pages that only MCP_AUTH_TOKEN opens: the token field, the check of the
 *  token and the open page's ID. What an open page shows and does is the page's own
 *  (OwnerPage). Every form on a page posts to the page's one address, which also answers
 *  a GET, so a tab the browser restores never lands on a 404. */

import type { Request, RequestHandler, Response } from "express"
import { removeTypedTokenWhitespace } from "../../../auth.js"
import type { Logger } from "../../../logger.js"
import type { ClientIpResolver } from "../../http/client-ip.js"
import { reachedLocalServerByAnotherName } from "../../http/utils/is-other-site-request.js"
import type { OAuthProvider } from "../oauth-provider.js"
import {
  renderOwnerTokenPage,
  renderWrongAddressPage,
  type OwnerPageIdentity,
} from "../pages/owner-token-page.js"
import { createOpenPages, OPEN_PAGE_MINUTES, type OpenPages } from "./open-pages.js"

/** What a form of an open page sent. */
type OpenPageForm = {
  pageId: string
  formFields: Readonly<Record<string, unknown>>
}

/** A page that only MCP_AUTH_TOKEN opens. */
export type OwnerPage = OwnerPageIdentity & {
  /** What the names of the page's log lines start with. */
  logPrefix: string
  /** Carries out what a form of the open page asks for and returns the page to answer
   *  with, or undefined when the form asks for nothing the page offers. A form with no
   *  fields asks for the page's first view. */
  answerForm: (
    form: OpenPageForm,
    requestLogger: Logger,
  ) => string | undefined | Promise<string | undefined>
}

/** What the routes of one owner page run. */
export type OwnerPageGate = {
  path: string
  showTokenForm: RequestHandler
  handleForm: RequestHandler
  isExemptFromWrongTokenLimit: (req: Request) => boolean
  tooManyWrongTokensPage: string
}

type GateOptions = {
  serverUrl: URL
  oauthProvider: Pick<OAuthProvider, "isServerToken" | "serverTokenIsGuessable">
  resolveClientIp: ClientIpResolver
  logger: Logger
}

const createOwnerPageGate = ({
  page,
  openPages,
  serverUrl,
  oauthProvider,
  resolveClientIp,
  logger,
}: GateOptions & { page: OwnerPage; openPages: OpenPages }): OwnerPageGate => {
  const { path, title, purpose, logPrefix } = page
  const pageAddress = new URL(path, serverUrl).href

  const isRightToken = (typedToken: unknown): boolean => {
    if (typeof typedToken !== "string") return false
    return oauthProvider.isServerToken(removeTypedTokenWhitespace(typedToken))
  }

  const renderTokenPage = (error?: string): string => {
    return renderOwnerTokenPage({ path, title, purpose, pageAddress, error })
  }

  /** Answers a wrong token or the ID of a page that is not open. wrongTokenLimiter
   *  (oauth-routes.ts) counts the answers with an error status. */
  const refuseToOpen = (res: Response, error: string): void => {
    res.status(403).type("html").send(renderTokenPage(error))
  }

  const sendAnswer = async (
    { res, form }: { res: Response; form: OpenPageForm },
    requestLogger: Logger,
  ): Promise<void> => {
    const html = await page.answerForm(form, requestLogger)

    if (!html) {
      res.status(400).send("Invalid form submission.")
      return
    }
    res.type("html").send(html)
  }

  const showTokenForm: RequestHandler = (req, res) => {
    // refuseOtherSitePages (oauth-routes.ts) would refuse the form's post under another
    // name, after the token had crossed the network. Only the name is checked here,
    // because isOtherSiteRequest also flags a click on a link in Safari.
    if (reachedLocalServerByAnotherName(req.headers.host, serverUrl)) {
      res.status(403).type("html").send(renderWrongAddressPage({ title, pageAddress }))
      return
    }
    res.type("html").send(renderTokenPage())
  }

  const handleForm: RequestHandler = async (req, res) => {
    const formFields: Record<string, unknown> = req.body ?? {}
    const { page_id: pageId, token } = formFields
    const requestLogger = logger.child({ clientIp: resolveClientIp(req) })

    // Only the token field's form comes without a page ID.
    if (typeof pageId !== "string") {
      if (!isRightToken(token)) {
        requestLogger.warn(`${logPrefix}_bad_token`)
        refuseToOpen(
          res,
          "That isn't this server's MCP_AUTH_TOKEN. A person's own secret doesn't open this page.",
        )
        return
      }
      requestLogger.info(`${logPrefix}_opened`)
      await sendAnswer(
        { res, form: { pageId: openPages.openPage(), formFields: {} } },
        requestLogger,
      )
      return
    }

    if (!openPages.isOpen(pageId)) {
      refuseToOpen(
        res,
        `This page closes ${OPEN_PAGE_MINUTES} minutes after you open it, and when the server restarts. Enter the token again.`,
      )
      return
    }
    await sendAnswer({ res, form: { pageId, formFields } }, requestLogger)
  }

  /** Decides only what the limit applies to. handleForm checks every request itself.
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

  const tooManyWrongTokensPage = renderTokenPage(
    "Too many wrong tokens. Wait a minute, then try again.",
  )

  return { path, showTokenForm, handleForm, isExemptFromWrongTokenLimit, tooManyWrongTokensPage }
}

export const createOwnerPageGates = ({
  ownerPages,
  ...gateOptions
}: GateOptions & { ownerPages: ReadonlyArray<OwnerPage> }): OwnerPageGate[] => {
  const openPages = createOpenPages()
  return ownerPages.map((page) => createOwnerPageGate({ ...gateOptions, page, openPages }))
}
