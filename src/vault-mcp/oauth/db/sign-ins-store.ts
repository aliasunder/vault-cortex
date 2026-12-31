/** The sign-ins in the `clients` table, which also holds the apps' registrations
 *  (clients-table.ts says how the two kinds of row differ). A sign-in is one
 *  person's approval of one app, and its row ID is the `sub` of every access
 *  token that follows from it.
 *
 *  Every copy of an app can send the same app ID, so a row per sign-in is what
 *  lets one sign-in end without ending anyone else's. */

import type Database from "better-sqlite3"
import { randomUUID } from "node:crypto"
import { DateTime } from "luxon"

/** The member who approved a sign-in, by name and an HMAC of their secret under
 *  MCP_AUTH_TOKEN, so a secret replaced under the same name no longer matches. */
export type MemberApproval = { name: string; secretFingerprint: string }

/** Who approved a sign-in, the server's own token (MCP_AUTH_TOKEN) or a member
 *  with one of the MEMBER_SECRETS entries. */
export type SignInApproval =
  { approver: "server_token" } | ({ approver: "member" } & MemberApproval)

const approvalToColumns = (
  approval: SignInApproval,
): { approvedBy: string | null; approvedKey: string | null } => {
  switch (approval.approver) {
    case "server_token":
      return { approvedBy: null, approvedKey: null }
    case "member":
      return { approvedBy: approval.name, approvedKey: approval.secretFingerprint }
    default: {
      const unhandledApproval: never = approval
      throw new Error(`unhandled sign-in approver: ${JSON.stringify(unhandledApproval)}`)
    }
  }
}

/** The row a token names as its owner: a sign-in, or the registration that
 *  earlier versions kept all of an app's sign-ins under. */
type TokenOwner = {
  /** The ID the app registered with, or its metadata document's address. */
  appId: string
  /** True for a registration. Ending it could end several sign-ins. */
  mayHoldSeveralSignIns: boolean
}

/** The one date known of a sign-in: when it was made or, when an earlier version
 *  made it, when its app registered. An app can sign in again under one
 *  registration, so the second is not the day of the sign-in. */
export type SignInDate = { event: "signed_in" | "app_registered"; unixSeconds: number }

/** An owner with at least one refresh token its app can still use. */
type RenewableSignIn = {
  ownerId: string
  appId: string
  appName: string | undefined
  date: SignInDate | undefined
  approvedBy: string | undefined
  /** More than one only for a registration (mayHoldSeveralSignIns). */
  refreshTokenCount: number
  newestExpiresAt: number
}

type RowFields = Record<string, unknown>

/** The fields of a row's `data`. Throws when it can't be parsed. SQLite's JSON
 *  functions never read it, because they refuse some registrations that
 *  JavaScript reads. */
const parseRowFields = (data: string): RowFields => JSON.parse(data)

/** The owner a row stands for, or undefined when its fields fit neither kind of
 *  row (clients-table.ts), so a damaged row never counts as another app's. */
const rowFieldsToTokenOwner = (
  ownerId: string,
  { app_id: appId, client_secret: clientSecret }: RowFields,
): TokenOwner | undefined => {
  const isRegistration = Boolean(clientSecret) && appId === undefined
  const isSignIn = !clientSecret && typeof appId === "string"

  if (isRegistration) return { appId: ownerId, mayHoldSeveralSignIns: true }
  if (!isSignIn) return undefined
  return { appId, mayHoldSeveralSignIns: false }
}

const textOrUndefined = (value: unknown): string | undefined => {
  return typeof value === "string" ? value : undefined
}

const rowFieldsToDate = ({
  ownerFields,
  registrationFields,
}: {
  ownerFields: RowFields
  registrationFields: RowFields
}): SignInDate | undefined => {
  const { started_at: startedAt } = ownerFields
  const { client_id_issued_at: registeredAt } = registrationFields

  if (typeof startedAt === "number") return { event: "signed_in", unixSeconds: startedAt }
  if (typeof registeredAt === "number") {
    return { event: "app_registered", unixSeconds: registeredAt }
  }
  return undefined
}

export type SignInsStore = {
  addSignIn: (signIn: {
    appId: string
    appName: string | undefined
    approval: SignInApproval
  }) => string
  findTokenOwner: (ownerId: string) => TokenOwner | undefined
  listRenewableSignIns: (params: {
    nowSeconds: number
    serverTokenFingerprint: string | undefined
  }) => ReadonlyArray<RenewableSignIn>
  stampSignedInIfStored: (ownerId: string) => boolean
  getLastSignedInAt: (ownerId: string) => number | undefined
  isStored: (ownerId: string) => boolean
  getApprovedBy: (ownerId: string) => string | undefined
  listMemberApprovals: () => ReadonlyArray<{ ownerId: string } & MemberApproval>
  clearApproval: (ownerId: string) => void
}

export const createSignInsStore = (db: Database.Database): SignInsStore => {
  const insertSignInStmt = db.prepare<
    [
      {
        signInId: string
        data: string
        signedInAt: number
        approvedBy: string | null
        approvedKey: string | null
      },
    ]
  >(`
    INSERT INTO clients (client_id, data, signed_in_at, approved_by, approved_key)
    VALUES (@signInId, @data, @signedInAt, @approvedBy, @approvedKey)
  `)
  const selectRowStmt = db.prepare<[string], { data: string }>(
    "SELECT data FROM clients WHERE client_id = ?",
  )
  // One row per owner of a refresh token that can still renew.
  // - A token saved under another MCP_AUTH_TOKEN never can, although its row
  //   stays until it expires, so its fingerprint leaves it out.
  // - A token with no fingerprint counts, because it may work: an earlier version
  //   saved it, or MCP_AUTH_TOKEN was too short for one.
  // - With no fingerprint to compare (NULL), only tokens without one match.
  const selectRenewableStmt = db.prepare<
    [{ nowSeconds: number; serverTokenFingerprint: string | null }],
    {
      ownerId: string
      data: string
      approvedBy: string | null
      refreshTokenCount: number
      newestExpiresAt: number
    }
  >(`
    SELECT
      clients.client_id AS ownerId,
      clients.data AS data,
      clients.approved_by AS approvedBy,
      COUNT(*) AS refreshTokenCount,
      MAX(refresh_tokens.expires_at) AS newestExpiresAt
    FROM refresh_tokens
    JOIN clients ON clients.client_id = refresh_tokens.client_id
    WHERE refresh_tokens.expires_at >= @nowSeconds
      AND (
        refresh_tokens.server_token_fingerprint IS NULL
        OR refresh_tokens.server_token_fingerprint = @serverTokenFingerprint
      )
    GROUP BY clients.client_id
    ORDER BY newestExpiresAt DESC, ownerId
  `)
  // A stamp never moves back when the server's clock does, because ending a sign-in
  // needs the newest time one of its access tokens can carry.
  const stampSignedInStmt = db.prepare<[number, string]>(
    "UPDATE clients SET signed_in_at = MAX(COALESCE(signed_in_at, 0), ?) WHERE client_id = ?",
  )
  const selectSignedInAtStmt = db.prepare<[string], { signed_in_at: number | null }>(
    "SELECT signed_in_at FROM clients WHERE client_id = ?",
  )
  const selectApprovedByStmt = db.prepare<[string], { approved_by: string | null }>(
    "SELECT approved_by FROM clients WHERE client_id = ?",
  )
  // Every writer sets both approval columns or neither. Testing both keeps the
  // declared row type true for any row.
  const selectMemberApprovalsStmt = db.prepare<
    [],
    { client_id: string; approved_by: string; approved_key: string }
  >(
    "SELECT client_id, approved_by, approved_key FROM clients WHERE approved_by IS NOT NULL AND approved_key IS NOT NULL",
  )
  const clearApprovalStmt = db.prepare<[string]>(
    "UPDATE clients SET approved_by = NULL, approved_key = NULL WHERE client_id = ?",
  )

  /** The fields of the app's registration, or none for an app known by its
   *  metadata document's address, which has no registration. */
  const readRegistrationFields = (appId: string): RowFields => {
    const row = selectRowStmt.get(appId)
    return row ? parseRowFields(row.data) : {}
  }

  return {
    /** Adds a sign-in and returns its ID. Call it in the transaction that saves
     *  the sign-in's refresh token. Nothing deletes sign-in rows, so one left
     *  without a token would stay forever. */
    addSignIn: ({ appId, appName, approval }) => {
      const signInId = randomUUID()
      const signedInAt = DateTime.now().toUnixInteger()
      insertSignInStmt.run({
        signInId,
        // started_at stays, while each renewal moves the signed_in_at column forward.
        data: JSON.stringify({ app_id: appId, app_name: appName, started_at: signedInAt }),
        signedInAt,
        ...approvalToColumns(approval),
      })

      // Keeps the app's registration out of the sweep of registrations that never
      // signed in (registrations-store.ts). An app known by its metadata
      // document's address has no registration, so this changes no row for it.
      stampSignedInStmt.run(signedInAt, appId)
      return signInId
    },

    /** The owner a token names, or undefined when its row is gone or damaged.
     *  Throws when the row's JSON can't be parsed. */
    findTokenOwner: (ownerId) => {
      const row = selectRowStmt.get(ownerId)
      return row ? rowFieldsToTokenOwner(ownerId, parseRowFields(row.data)) : undefined
    },

    /** The sign-ins whose app can still renew, the last renewed first. A row that is
     *  neither a registration nor a sign-in is left out, because its app can't renew
     *  either. Throws when a row's JSON can't be parsed. */
    listRenewableSignIns: ({ nowSeconds, serverTokenFingerprint }) => {
      const rows = selectRenewableStmt.all({
        nowSeconds,
        serverTokenFingerprint: serverTokenFingerprint ?? null,
      })
      return rows.flatMap(({ data, approvedBy, ...row }) => {
        const ownerFields = parseRowFields(data)
        const owner = rowFieldsToTokenOwner(row.ownerId, ownerFields)

        if (!owner) return []
        // For a registration that owns tokens this reads the same row again, which
        // has its name and date.
        const registrationFields = readRegistrationFields(owner.appId)
        return [
          {
            ...row,
            appId: owner.appId,
            appName:
              textOrUndefined(ownerFields["app_name"]) ??
              textOrUndefined(registrationFields["client_name"]),
            date: rowFieldsToDate({ ownerFields, registrationFields }),
            approvedBy: approvedBy ?? undefined,
          },
        ]
      })
    },

    /** Stamps the row as signed in and says whether it is still stored. Only a
     *  registration can lack the stamp here: one that signed in on a version
     *  without the column, which the sweep would otherwise delete. */
    stampSignedInIfStored: (ownerId) => {
      return stampSignedInStmt.run(DateTime.now().toUnixInteger(), ownerId).changes > 0
    },

    /** The newest time the app signed in or renewed at, in Unix seconds, or undefined
     *  when the row is gone or has no stamp. */
    getLastSignedInAt: (ownerId) => selectSignedInAtStmt.get(ownerId)?.signed_in_at ?? undefined,

    /** Whether the row a token names is there. A row without a member counts:
     *  - MCP_AUTH_TOKEN approved it; or
     *  - the sign-in has ended, and the cutoff refuses its tokens. */
    isStored: (ownerId) => Boolean(selectRowStmt.get(ownerId)),

    /** The name of the member who approved the sign-in, or undefined when
     *  MCP_AUTH_TOKEN approved it, the sign-in has ended, or no such sign-in is
     *  stored. It skips approved_key because createOAuthProvider, before it returns, clears every
     *  row whose member secret MEMBER_SECRETS no longer lists. */
    getApprovedBy: (ownerId) => selectApprovedByStmt.get(ownerId)?.approved_by ?? undefined,

    listMemberApprovals: () => {
      return selectMemberApprovalsStmt.all().map((approvedRow) => {
        return {
          ownerId: approvedRow.client_id,
          name: approvedRow.approved_by,
          secretFingerprint: approvedRow.approved_key,
        }
      })
    },

    clearApproval: (ownerId) => {
      clearApprovalStmt.run(ownerId)
    },
  }
}
