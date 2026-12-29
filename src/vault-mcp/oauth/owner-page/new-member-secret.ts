/** Makes a secret for a new person or device. The server stores nothing: the owner
 *  adds the entry to MEMBER_SECRETS, which is read when the server starts. */

import { randomBytes } from "node:crypto"

/** Matches a name of letters with their marks and digits of any script, spaces,
 *  dots, underscores and hyphens.
 *  - That leaves out what would change the setting: the comma between entries, the
 *    colon after a name, and the `$`, `#` and quotes Docker Compose reads its own
 *    way in a .env file.
 *  - It also leaves out the invisible characters the server refuses to start with
 *    (parseMemberSecretEntry in config.ts).
 *  - The sign-ins page puts an allowed name into a command to paste in a terminal, so a
 *    character that a shell reads its own way has to stay out too. */
const ALLOWED_NAME = /^[\p{L}\p{M}\p{N} ._-]+$/u

export const isAllowedMemberName = (name: string): boolean => ALLOWED_NAME.test(name)

// 256 random bits, as every documented way to make a secret gives.
const SECRET_BYTES = 32

export type MemberSecretOutcome =
  | { status: "created"; name: string; secret: string }
  | { status: "name_missing" }
  | { status: "name_not_allowed" }
  /** MEMBER_SECRETS already has the name in some letter case, given here as it is listed. */
  | { status: "name_listed"; name: string }

/** Why no secret was made. */
export type MemberNameRefusal = Exclude<MemberSecretOutcome, { status: "created" }>

export const createMemberSecret = ({
  typedName,
  memberNames,
}: {
  typedName: string
  memberNames: ReadonlyArray<string>
}): MemberSecretOutcome => {
  // Trimmed as the server trims it, so "alex " counts as the listed "alex".
  const name = typedName.trim()

  if (!name) return { status: "name_missing" }
  if (!isAllowedMemberName(name)) return { status: "name_not_allowed" }
  // The server refuses to start on an exact repeat. It would take "Sam" beside "sam", but
  // the owner could then believe that sam's old secret was replaced, while it still works.
  const listedName = memberNames.find((memberName) => {
    return memberName.toLowerCase() === name.toLowerCase()
  })

  if (listedName) return { status: "name_listed", name: listedName }
  return { status: "created", name, secret: randomBytes(SECRET_BYTES).toString("hex") }
}
