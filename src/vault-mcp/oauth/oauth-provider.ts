/**
 * OAuth 2.1 provider for vault-cortex: opens the database, builds the parts of a
 * sign-in and returns the one object the routes call.
 *
 * Two words are used throughout this folder:
 * - An app is what a person connects. The request handlers check how it
 *   introduced itself (apps/), and pass on its ID, name and publisher. OAuth
 *   calls it a client, so log lines give its ID as `clientId`.
 * - A sign-in is one person's approval of one app. Its ID owns the refresh tokens
 *   and is the `sub` of the access tokens. A token from an earlier version names
 *   the app's registration instead (findTokenOwner in db/sign-ins-store.ts).
 *
 * A sign-in reaches the files in sign-ins/ in this order:
 * 1. pending-sign-ins.ts holds the request until a person approves it, and then
 *    the code the app redeems.
 * 2. member-approvals.ts tells whose token approved it.
 * 3. active-sign-ins.ts starts it, renews it and ends it.
 * 4. access-tokens.ts issues the tokens the app sends to /mcp, and checks them.
 */

import type { OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/server"
import {
  createDashboardSessionsStore,
  type DashboardSessionsStore,
} from "./db/dashboard-sessions-store.js"
import { createOAuthDatabase } from "./db/oauth-database.js"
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
import { safeEqual } from "../../auth.js"
import type { Logger } from "../../logger.js"
import { isGuessableToken, type MemberSecret } from "../config.js"

type OAuthProviderOptions = {
  authToken: string
  memberSecrets: ReadonlyArray<MemberSecret>
  dbPath: string
  /** The deployment's public URL. Its issuer and MCP resource URI are
   *  stamped on every access token as `iss` and `aud`, and a client's
   *  `resource` param has to name one of the two. */
  serverUrl: URL
  logger: Logger
}

export type OAuthProvider = {
  registerClient: (metadata: OAuthClientMetadata) => RegisteredClient
  getClient: (clientId: string) => RegisteredClient | undefined
  /** Holds a sign-in request until its consent page is answered, and returns
   *  the ID the page submits. */
  startAuthorization: PendingSignIns["startAuthorization"]
  getPendingRequest: PendingSignIns["getPendingRequest"]
  approveRequest: PendingSignIns["approveRequest"]
  denyRequest: PendingSignIns["denyRequest"]
  exchangeAuthorizationCode: (request: CodeExchangeRequest) => OAuthTokens
  /** Reads the bearer token of an MCP request. Its `clientId` is the sign-in's
   *  ID, or "static" for MCP_AUTH_TOKEN. */
  verifyAccessToken: AccessTokens["verifyAccessToken"]
  /** The name of the member who approved a sign-in, or undefined when
   *  MCP_AUTH_TOKEN approved it or is itself the bearer token. */
  resolveApprovedBy: (signInId: string) => string | undefined
  exchangeRefreshToken: ActiveSignIns["exchangeRefreshToken"]
  revokeToken: ActiveSignIns["revokeToken"]
  /** Whether a typed token is MCP_AUTH_TOKEN. A member secret is not. */
  isServerToken: (submittedToken: string) => boolean
  serverTokenIsGuessable: boolean
  /** The names MEMBER_SECRETS lists. */
  memberNames: ReadonlyArray<string>
  listSignIns: ActiveSignIns["listSignIns"]
  signOut: ActiveSignIns["signOut"]
  /** For the owner's dashboard, whose sessions are in the same database. No app's sign-in
   *  reads them. */
  dashboardSessionsStore: DashboardSessionsStore
}

export const createOAuthProvider = ({
  authToken,
  memberSecrets,
  dbPath,
  serverUrl,
  logger,
}: OAuthProviderOptions): OAuthProvider => {
  const oauthLogger = logger.child({ component: "oauth" })
  const db = createOAuthDatabase(dbPath, oauthLogger)
  const registrations = createRegistrationsStore(db, oauthLogger)
  const signIns = createSignInsStore(db)
  const refreshTokens = createRefreshTokensStore(db)
  const revocations = createRevocationsStore(db)

  // Each part is passed the parts it calls, so they are built in the reverse of
  // the order a sign-in reaches them.
  const accessTokens = createAccessTokens({ authToken, serverUrl, revocations, oauthLogger })
  const activeSignIns = createActiveSignIns({
    authToken,
    db,
    signIns,
    refreshTokens,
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
    registerClient: registrations.registerClient,
    getClient: registrations.getClient,
    startAuthorization: pendingSignIns.startAuthorization,
    getPendingRequest: pendingSignIns.getPendingRequest,
    approveRequest: pendingSignIns.approveRequest,
    denyRequest: pendingSignIns.denyRequest,
    exchangeAuthorizationCode: (request) => {
      const approvedSignIn = pendingSignIns.redeemCode(request)
      return activeSignIns.startSignIn(approvedSignIn)
    },
    verifyAccessToken: accessTokens.verifyAccessToken,
    resolveApprovedBy: signIns.getApprovedBy,
    exchangeRefreshToken: activeSignIns.exchangeRefreshToken,
    revokeToken: activeSignIns.revokeToken,
    isServerToken: (submittedToken) => safeEqual(submittedToken, authToken),
    serverTokenIsGuessable: isGuessableToken(authToken),
    memberNames: memberSecrets.map(({ name }) => name),
    listSignIns: activeSignIns.listSignIns,
    signOut: activeSignIns.signOut,
    dashboardSessionsStore: createDashboardSessionsStore(db),
  }
}
