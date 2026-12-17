/**
 * OAuth 2.1 provider for vault-cortex: the life of a sign-in, from the request a
 * person approves to the last token issued for it.
 *
 * Two words are used throughout:
 * - An app is what a person connects. The request handlers check how it
 *   introduced itself, and pass on its ID, name and publisher. OAuth calls it a
 *   client, so log lines give its ID as `clientId`.
 * - A sign-in is one person's approval of one app. Its ID owns the refresh tokens
 *   and is the `sub` of the access tokens. A token from an earlier version names
 *   the app's registration instead (findTokenOwner in db/sign-ins-store.ts).
 *
 * What it covers:
 * - App registrations, which it passes through to db/registrations-store.ts
 * - Pending consent requests and the codes an approval issues, in memory
 * - Authorization code flow with PKCE
 * - JWT access tokens (HS256, verifiable by Lambda + Express)
 * - Refresh tokens in SQLite (survive restarts), stored keyed by an HMAC under
 *   MCP_AUTH_TOKEN, so rotating the token ends every sign-in and the DB holds no
 *   usable token
 * - Sign-ins approved with a member secret, which end at boot once
 *   MEMBER_SECRETS no longer lists that secret
 * - Backward-compatible static token verification (MCP_AUTH_TOKEN)
 */

import type { OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/server"
import { openOAuthDatabase } from "./db/oauth-database.js"
import { createRefreshTokensStore } from "./db/refresh-tokens-store.js"
import { createRegistrationsStore, type RegisteredClient } from "./db/registrations-store.js"
import { createRevocationsStore } from "./db/revocations-store.js"
import { createSignInsStore } from "./db/sign-ins-store.js"
import { createAccessTokens, type AccessTokens } from "./sign-ins/access-tokens.js"
import { createActiveSignIns, type ActiveSignIns } from "./sign-ins/active-sign-ins.js"
import { createMemberApprovals } from "./sign-ins/member-approvals.js"
import {
  createPendingSignIns,
  type CodeExchangeRequest,
  type PendingSignIns,
} from "./sign-ins/pending-sign-ins.js"
import type { Logger } from "../../logger.js"
import type { MemberSecret } from "../config.js"

type OAuthProviderOptions = {
  authToken: string
  memberSecrets: ReadonlyArray<MemberSecret>
  dbPath: string
  /** The deployment's public URL. Its issuer and MCP resource URI are
   *  stamped on every access token as `iss` and `aud`, and a client's
   *  `resource` param is compared against the latter. */
  serverUrl: URL
  logger: Logger
}

export type OAuthProvider = {
  getClient: (clientId: string) => RegisteredClient | undefined
  registerClient: (metadata: OAuthClientMetadata) => RegisteredClient
  /** Holds a sign-in request until its consent page is answered, and returns
   *  the ID the page submits. */
  startAuthorization: PendingSignIns["startAuthorization"]
  getPendingRequest: PendingSignIns["getPendingRequest"]
  approveRequest: PendingSignIns["approveRequest"]
  denyRequest: PendingSignIns["denyRequest"]
  exchangeAuthorizationCode: (request: CodeExchangeRequest) => OAuthTokens
  exchangeRefreshToken: ActiveSignIns["exchangeRefreshToken"]
  revokeToken: ActiveSignIns["revokeToken"]
  /** Reads the bearer token of an MCP request. Its `clientId` is the sign-in's
   *  ID, or "static" for MCP_AUTH_TOKEN. */
  verifyAccessToken: AccessTokens["verifyAccessToken"]
  /** The name of the member who approved a sign-in, or undefined when
   *  MCP_AUTH_TOKEN approved it or is itself the bearer token. */
  resolveApprovedBy: (signInId: string) => string | undefined
}

export const createOAuthProvider = ({
  authToken,
  memberSecrets,
  dbPath,
  serverUrl,
  logger,
}: OAuthProviderOptions): OAuthProvider => {
  const oauthLogger = logger.child({ component: "oauth" })
  const db = openOAuthDatabase(dbPath, oauthLogger)
  const registrations = createRegistrationsStore(db, oauthLogger)
  const signIns = createSignInsStore(db)
  const refreshTokens = createRefreshTokensStore(db)
  const revocations = createRevocationsStore(db)
  const accessTokens = createAccessTokens({ authToken, serverUrl, revocations, oauthLogger })
  const activeSignIns = createActiveSignIns({
    authToken,
    db,
    signIns,
    refreshTokens,
    revocations,
    accessTokens,
    oauthLogger,
  })
  const memberApprovals = createMemberApprovals({
    authToken,
    memberSecrets,
    signIns,
    activeSignIns,
    oauthLogger,
  })
  const pendingSignIns = createPendingSignIns({ accessTokens, memberApprovals, oauthLogger })

  // This cleanup runs once per boot. registerClient repeats the sweep before each
  // registration.
  registrations.sweepNeverSignedInClients()
  accessTokens.purgeExpiredRevocations()
  memberApprovals.endSignInsOfUnlistedMemberSecrets()

  return {
    getClient: (clientId) => registrations.getClient(clientId),
    registerClient: (metadata) => registrations.registerClient(metadata),
    startAuthorization: pendingSignIns.startAuthorization,
    getPendingRequest: pendingSignIns.getPendingRequest,
    approveRequest: pendingSignIns.approveRequest,
    denyRequest: pendingSignIns.denyRequest,
    exchangeAuthorizationCode: (request) => {
      return activeSignIns.startSignInFromCode(pendingSignIns.redeemCode(request))
    },
    exchangeRefreshToken: activeSignIns.exchangeRefreshToken,
    revokeToken: activeSignIns.revokeToken,
    verifyAccessToken: accessTokens.verifyAccessToken,
    resolveApprovedBy: (signInId) => signIns.getApprovedBy(signInId),
  }
}
