/** The dashboard's section Signed-in apps, where the owner sees which apps are signed in,
 *  signs them out and makes a secret for a new person or device. */

import type { Logger } from "../../logger.js"
import { isLoopbackHostname } from "../../utils/is-loopback-hostname.js"
import type { InstallMethod } from "../config.js"
import type {
  DashboardSection,
  SectionAnswer,
  SectionRequest,
} from "../dashboard/dashboard-section.js"
import type { OAuthProvider } from "./oauth-provider.js"
import { createMemberSecret } from "./owner-page/new-member-secret.js"
import {
  renderNewSecretPage,
  renderSignInsPage,
  SIGN_INS_SCRIPTS,
  SIGN_INS_STYLE,
  SIGN_INS_TITLE,
  type LastAction,
} from "./pages/sign-ins-page.js"

const MCP_PATH = "/mcp"

/** The values of a form field that a checkbox list can send once, several times or
 *  not at all. */
const formFieldToTexts = (field: unknown): string[] => {
  return [field].flat().filter((value) => typeof value === "string")
}

export const createSignInsSection = ({
  isOn,
  serverUrl,
  installMethod,
  oauthProvider,
}: {
  isOn: boolean
  serverUrl: URL
  installMethod: InstallMethod | undefined
  oauthProvider: OAuthProvider
}): DashboardSection => {
  const showLocalAddressNote = isLoopbackHostname(serverUrl.hostname)

  /** The page with the sign-ins as they are now. */
  const showList = (
    { sectionPath, signOutPath }: SectionRequest,
    lastAction?: LastAction,
  ): SectionAnswer => {
    const bodyHtml = renderSignInsPage({
      sectionPath,
      signOutPath,
      signIns: oauthProvider.listSignIns(),
      memberNames: oauthProvider.memberNames,
      // The server refuses to start when MEMBER_SECRETS has entries and
      // MCP_AUTH_TOKEN is short enough to guess (parseMemberSecrets in config.ts).
      canAddMembers: !oauthProvider.serverTokenIsGuessable,
      showLocalAddressNote,
      installMethod,
      lastAction,
    })
    return { kind: "page", bodyHtml }
  }

  const signOutAndShowList = (
    { request, signInIds }: { request: SectionRequest; signInIds: ReadonlyArray<string> },
    requestLogger: Logger,
  ): SectionAnswer => {
    if (signInIds.length === 0) return showList(request, { kind: "nothing_ticked" })
    const signedOut = oauthProvider.signOut(signInIds, requestLogger)
    return showList(request, { kind: "signed_out", signedOut })
  }

  const createAndShowSecret = (
    { request, typedName }: { request: SectionRequest; typedName: string },
    requestLogger: Logger,
  ): SectionAnswer => {
    const { memberNames } = oauthProvider
    const outcome = createMemberSecret({ typedName, memberNames })

    if (outcome.status !== "created") {
      return showList(request, { kind: "name_refused", typedName, refusal: outcome })
    }
    const { name, secret } = outcome
    requestLogger.info("member_secret_created", { memberName: name })
    const bodyHtml = renderNewSecretPage({
      sectionPath: request.sectionPath,
      name,
      secret,
      mcpUrl: new URL(MCP_PATH, serverUrl),
      showLocalAddressNote,
      memberNames,
      installMethod,
    })
    return { kind: "page", bodyHtml }
  }

  const answer: DashboardSection["answer"] = (request, requestLogger) => {
    // Every form posts to the section's one address, which also answers when it is opened,
    // so a tab the browser restores never lands on a 404.
    if (request.subPath !== "/") return { kind: "not_found" }
    if (!request.formFields) return showList(request)
    const { action, sign_in_id: tickedIds, name } = request.formFields
    const sentName = typeof name === "string" ? name : ""

    switch (action) {
      case "sign_out":
        return signOutAndShowList(
          { request, signInIds: formFieldToTexts(tickedIds) },
          requestLogger,
        )
      case "create_secret":
        return createAndShowSecret({ request, typedName: sentName }, requestLogger)
      // The form on the page with a new secret sends the name the secret is for.
      case "show_list":
        return showList(request, { kind: "secret_shown", name: sentName })
      default:
        return { kind: "invalid_form" }
    }
  }

  return {
    slug: "sign-ins",
    formerPath: "/oauth/sign-ins",
    isOn,
    name: "Signed-in apps",
    title: SIGN_INS_TITLE,
    style: SIGN_INS_STYLE,
    scripts: SIGN_INS_SCRIPTS,
    answer,
  }
}
