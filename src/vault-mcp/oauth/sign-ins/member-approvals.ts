/** Tells whose token approved a sign-in, the server's own or a member's secret, and
 *  ends the sign-ins of a member who was removed. */

import { createHmac } from "node:crypto"
import { safeEqual } from "../../../auth.js"
import type { Logger } from "../../../logger.js"
import type { MemberSecret } from "../../config.js"
import type { MemberApproval, SignInApproval, SignInsStore } from "../db/sign-ins-store.js"
import type { ActiveSignIns } from "./active-sign-ins.js"

// Prepended to a member secret before hashing. Refresh-token storage keys and JWT
// signatures are made with HMAC-SHA256 under the same key, MCP_AUTH_TOKEN, and
// the label keeps a fingerprint from ever equaling one of them.
const MEMBER_SECRET_FINGERPRINT_LABEL = "member-secret:"

type SubmittedTokenMatch =
  { status: "matched"; approval: SignInApproval } | { status: "wrong_token" }

export type MemberApprovals = {
  matchSubmittedToken: (submittedToken: string) => SubmittedTokenMatch
  endSignInsOfUnlistedMemberSecrets: () => void
}

const isSameApproval = (
  listedApproval: MemberApproval,
  storedApproval: MemberApproval,
): boolean => {
  return (
    listedApproval.name === storedApproval.name &&
    listedApproval.secretFingerprint === storedApproval.secretFingerprint
  )
}

export const createMemberApprovals = ({
  authToken,
  memberSecrets,
  signIns,
  activeSignIns,
  oauthLogger,
}: {
  authToken: string
  memberSecrets: ReadonlyArray<MemberSecret>
  signIns: SignInsStore
  activeSignIns: ActiveSignIns
  oauthLogger: Logger
}): MemberApprovals => {
  /** What a sign-in's row stores for an approval with a member secret. The secret
   *  is kept as an HMAC under the auth token, so the database never holds it,
   *  and rotating MCP_AUTH_TOKEN changes every fingerprint, so the next start
   *  ends every sign-in a member approved. */
  const memberSecretToMemberApproval = ({ name, secret }: MemberSecret): MemberApproval => {
    const digest = createHmac("sha256", authToken)
      .update(MEMBER_SECRET_FINGERPRINT_LABEL + secret)
      .digest("hex")
    return { name, secretFingerprint: digest }
  }

  /** Whose token a person submitted. MCP_AUTH_TOKEN is checked before
   *  the MEMBER_SECRETS entries, and an empty submission matches neither, even
   *  if a configured value were empty. */
  const matchSubmittedToken = (submittedToken: string): SubmittedTokenMatch => {
    if (!submittedToken) return { status: "wrong_token" }
    if (safeEqual(submittedToken, authToken)) {
      return { status: "matched", approval: { approver: "server_token" } }
    }

    const memberSecret = memberSecrets.find(({ secret }) => safeEqual(submittedToken, secret))

    if (!memberSecret) return { status: "wrong_token" }
    return {
      status: "matched",
      approval: { approver: "member", ...memberSecretToMemberApproval(memberSecret) },
    }
  }

  /** Ends every sign-in approved with a member secret MEMBER_SECRETS no longer
   *  lists: a removed name, or a name whose secret changed. createOAuthProvider
   *  calls it once, before it returns, so it runs before any route is mounted. */
  const endSignInsOfUnlistedMemberSecrets = (): void => {
    const currentApprovals = memberSecrets.map(memberSecretToMemberApproval)
    const isStillListed = (approval: MemberApproval): boolean => {
      return currentApprovals.some((currentApproval) => isSameApproval(currentApproval, approval))
    }
    const unlistedApprovals = signIns
      .listMemberApprovals()
      .filter((approval) => !isStillListed(approval))

    if (unlistedApprovals.length === 0) return

    for (const { ownerId } of unlistedApprovals) {
      activeSignIns.endSignIn(ownerId)
    }

    const unlistedNames = new Set(unlistedApprovals.map(({ name }) => name))
    oauthLogger.info("oauth_member_grants_revoked", {
      names: [...unlistedNames],
      endedSignInCount: unlistedApprovals.length,
    })
  }

  return { matchSubmittedToken, endSignInsOfUnlistedMemberSecrets }
}
