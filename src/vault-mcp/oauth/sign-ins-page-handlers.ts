/** /oauth/sign-ins: the page where the owner sees which apps are signed in, signs
 *  them out and makes a secret for a new person or device. owner-page-gate.ts opens
 *  it. */

import type { Logger } from "../../logger.js"
import { isLoopbackHostname } from "../../utils/is-loopback-hostname.js"
import type { InstallMethod } from "../config.js"
import type { OAuthProvider } from "./oauth-provider.js"
import { createMemberSecret } from "./owner-page/new-member-secret.js"
import type { OwnerPage } from "./owner-page/owner-page-gate.js"
import {
  renderNewSecretPage,
  renderSignInsPage,
  SIGN_INS_PAGE,
  type LastAction,
} from "./pages/sign-ins-page.js"

const MCP_PATH = "/mcp"

/** The values of a form field that a checkbox list can send once, several times or
 *  not at all. */
const formFieldToTexts = (field: unknown): string[] => {
  return [field].flat().filter((value) => typeof value === "string")
}

export const createSignInsPage = ({
  serverUrl,
  installMethod,
  oauthProvider,
}: {
  serverUrl: URL
  installMethod: InstallMethod | undefined
  oauthProvider: OAuthProvider
}): OwnerPage => {
  const showLocalAddressNote = isLoopbackHostname(serverUrl.hostname)

  /** The open page with the sign-ins as they are now. */
  const renderList = (pageId: string, lastAction?: LastAction): string => {
    return renderSignInsPage({
      pageId,
      signIns: oauthProvider.listSignIns(),
      memberNames: oauthProvider.memberNames,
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
      installMethod,
    })
  }

  const answerForm: OwnerPage["answerForm"] = ({ pageId, formFields }, requestLogger) => {
    const { action, sign_in_id: tickedIds, name } = formFields
    const sentName = typeof name === "string" ? name : ""

    switch (action) {
      case undefined:
        return renderList(pageId)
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

  return { ...SIGN_INS_PAGE, logPrefix: "sign_ins_page", answerForm }
}
