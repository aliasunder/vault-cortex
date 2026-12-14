/** The sign-ins in the `clients` table. A sign-in is one person's approval of one
 *  app, and its row ID is the `sub` of every access token that follows from it.
 *
 *  Every copy of an app can send the same app ID, so a row per sign-in is what
 *  lets one sign-in end without ending anyone else's. */

import type Database from "better-sqlite3"
import { randomUUID } from "node:crypto"
import { DateTime } from "luxon"

/** The member who approved a sign-in: their name, and a keyed fingerprint of
 *  their secret, so a secret replaced under the same name no longer matches. */
export type MemberApproval = { name: string; secretFingerprint: string }

type SignIn = {
  /** The ID the app registered with, or its metadata document's address. */
  appId: string
  /** True for a registration that tokens from earlier versions name as their
   *  owner. Those versions kept all of an app's sign-ins under its
   *  registration, so ending this one could end several. */
  mayHoldSeveral: boolean
}

/** The fields of a row's JSON that tell a sign-in from a registration. */
type RowData = { app_id?: unknown; client_secret?: unknown }

export class SignInsStore {
  private readonly insertSignInStmt: Database.Statement<
    [
      {
        signInId: string
        data: string
        signedInAt: number
        approvedBy: string | null
        approvedKey: string | null
      },
    ]
  >
  private readonly selectRowStmt: Database.Statement<[string], { data: string }>
  private readonly markSignedInStmt: Database.Statement<[number, string]>
  private readonly selectApprovedByStmt: Database.Statement<
    [string],
    { approved_by: string | null }
  >
  private readonly selectMemberApprovalsStmt: Database.Statement<
    [],
    { client_id: string; approved_by: string; approved_key: string }
  >
  private readonly clearApprovalStmt: Database.Statement<[string]>

  constructor(db: Database.Database) {
    this.insertSignInStmt = db.prepare(`
      INSERT INTO clients (client_id, data, signed_in_at, approved_by, approved_key)
      VALUES (@signInId, @data, @signedInAt, @approvedBy, @approvedKey)
    `)
    this.selectRowStmt = db.prepare("SELECT data FROM clients WHERE client_id = ?")
    this.markSignedInStmt = db.prepare("UPDATE clients SET signed_in_at = ? WHERE client_id = ?")
    this.selectApprovedByStmt = db.prepare("SELECT approved_by FROM clients WHERE client_id = ?")
    this.selectMemberApprovalsStmt = db.prepare(
      "SELECT client_id, approved_by, approved_key FROM clients WHERE approved_by IS NOT NULL AND approved_key IS NOT NULL",
    )
    this.clearApprovalStmt = db.prepare(
      "UPDATE clients SET approved_by = NULL, approved_key = NULL WHERE client_id = ?",
    )
  }

  /** Adds a sign-in and returns its ID. `approval` is null for MCP_AUTH_TOKEN.
   *  Call it in the transaction that saves the sign-in's refresh token. Nothing
   *  deletes sign-in rows, so one left without a token would stay forever. */
  addSignIn({
    app,
    approval,
  }: {
    app: { id: string; name: string | undefined }
    approval: MemberApproval | null
  }): string {
    const signInId = randomUUID()
    const signedInAt = DateTime.now().toUnixInteger()
    this.insertSignInStmt.run({
      signInId,
      // It holds no secret, so RegistrationsStore and earlier versions of the
      // server read the row as no client.
      data: JSON.stringify({ app_id: app.id, app_name: app.name }),
      signedInAt,
      approvedBy: approval?.name ?? null,
      approvedKey: approval?.secretFingerprint ?? null,
    })

    // Keeps the app's registration out of the sweep of those that never signed
    // in. A metadata document's address matches no row.
    this.markSignedInStmt.run(signedInAt, app.id)
    return signInId
  }

  /** The sign-in a token names as its owner, or undefined when no row describes
   *  one. A row that fits neither shape below owns nothing, so a damaged one
   *  never counts as another app's. */
  findSignIn(signInId: string): SignIn | undefined {
    const row = this.selectRowStmt.get(signInId)

    if (!row) return undefined
    const { app_id: appId, client_secret: clientSecret }: RowData = JSON.parse(row.data)
    const isRegistration = Boolean(clientSecret) && appId === undefined

    if (isRegistration) return { appId: signInId, mayHoldSeveral: true }
    if (clientSecret || typeof appId !== "string") return undefined
    return { appId, mayHoldSeveral: false }
  }

  /** Stamps the time of the sign-in's latest refresh token, and says whether its
   *  row still exists. */
  markSignedInIfStored(signInId: string): boolean {
    return this.markSignedInStmt.run(DateTime.now().toUnixInteger(), signInId).changes > 0
  }

  /** The name of the member who approved the sign-in, or undefined when
   *  MCP_AUTH_TOKEN approved it or no such sign-in is stored. It skips
   *  approved_key because createOAuthProvider, before it returns, clears every
   *  row whose member secret MEMBER_SECRETS no longer lists. */
  getApprovedBy(signInId: string): string | undefined {
    return this.selectApprovedByStmt.get(signInId)?.approved_by ?? undefined
  }

  listMemberApprovals(): ReadonlyArray<{ signInId: string } & MemberApproval> {
    return this.selectMemberApprovalsStmt.all().map((approvedRow) => {
      return {
        signInId: approvedRow.client_id,
        name: approvedRow.approved_by,
        secretFingerprint: approvedRow.approved_key,
      }
    })
  }

  clearApproval(signInId: string): void {
    this.clearApprovalStmt.run(signInId)
  }
}
