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

export type SignInsStore = {
  addSignIn: (signIn: { appId: string; approval: SignInApproval }) => string
  findTokenOwner: (ownerId: string) => TokenOwner | undefined
  stampSignedInIfStored: (ownerId: string) => boolean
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
  const stampSignedInStmt = db.prepare<[number, string]>(
    "UPDATE clients SET signed_in_at = ? WHERE client_id = ?",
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

  return {
    /** Adds a sign-in and returns its ID. Call it in the transaction that saves
     *  the sign-in's refresh token. Nothing deletes sign-in rows, so one left
     *  without a token would stay forever. */
    addSignIn: ({ appId, approval }) => {
      const signInId = randomUUID()
      const signedInAt = DateTime.now().toUnixInteger()
      insertSignInStmt.run({
        signInId,
        data: JSON.stringify({ app_id: appId }),
        signedInAt,
        ...approvalToColumns(approval),
      })

      // Keeps the app's registration out of the sweep of registrations that never
      // signed in (registrations-store.ts). An app known by its metadata
      // document's address has no registration, so this changes no row for it.
      stampSignedInStmt.run(signedInAt, appId)
      return signInId
    },

    /** The owner a token names, or undefined when its row is gone or its fields
     *  fit neither kind of row (clients-table.ts), so a damaged row never counts
     *  as another app's. Throws when the row's JSON can't be parsed. */
    findTokenOwner: (ownerId) => {
      const row = selectRowStmt.get(ownerId)

      if (!row) return undefined
      const { app_id: appId, client_secret: clientSecret }: Record<string, unknown> = JSON.parse(
        row.data,
      )
      const isRegistration = Boolean(clientSecret) && appId === undefined
      const isSignIn = !clientSecret && typeof appId === "string"

      if (isRegistration) return { appId: ownerId, mayHoldSeveralSignIns: true }
      if (!isSignIn) return undefined
      return { appId, mayHoldSeveralSignIns: false }
    },

    /** Stamps the row as signed in and says whether it is still stored. Only a
     *  registration can lack the stamp here: one that signed in on a version
     *  without the column, which the sweep would otherwise delete. */
    stampSignedInIfStored: (ownerId) => {
      return stampSignedInStmt.run(DateTime.now().toUnixInteger(), ownerId).changes > 0
    },

    /** The name of the member who approved the sign-in, or undefined when
     *  MCP_AUTH_TOKEN approved it or no such sign-in is stored. It skips
     *  approved_key because createOAuthProvider, before it returns, clears every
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
