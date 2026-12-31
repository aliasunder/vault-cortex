/**
 * The rule for MEMBER_ACCESS, the comma-separated `name:access` entries that
 * limit some of the people in MEMBER_SECRETS. The server applies it at boot and
 * refuses to start on a value it rejects.
 * - This is a copy of parseMemberAccess in src/vault-mcp/config.ts. The parity
 *   tests in __tests__/member-access.test.ts run both over the same inputs, so
 *   a change to the server's rule fails them until this copy follows.
 * - The messages are the server's, with "MEMBER_ACCESS" where the server
 *   writes `env-var: "MEMBER_ACCESS"`.
 */

/** What a limited member's apps can do. */
export type MemberAccess = "read-only" | "create-only"

/** One entry as it was split. describeMemberAccessProblem says whether the
 *  server accepts it. */
export type MemberAccessEntry = Readonly<{
  /** Counted from 1, as the server's refusals count. */
  position: number
  /** The entry as it is written, less the spaces around it. */
  text: string
  /** Empty when the entry has none. */
  name: string
  /** Undefined unless the entry is a name and an access that exists. */
  access: MemberAccess | undefined
}>

const isMemberAccess = (text: string | undefined): text is MemberAccess => {
  return text === "read-only" || text === "create-only"
}

const parseMemberAccessEntry = (text: string, position: number): MemberAccessEntry => {
  const [name = "", access, ...extraParts] = text.split(":").map((part) => part.trim())
  const isWellFormed = Boolean(name) && extraParts.length === 0 && isMemberAccess(access)
  return { position, text, name, access: isWellFormed ? access : undefined }
}

/** Splits MEMBER_ACCESS at commas as the server does. A blank entry stays in the
 *  list, because the server refuses it. */
export const splitMemberAccessEntries = (setting: string | undefined): MemberAccessEntry[] => {
  if (!setting?.trim()) return []
  return setting.split(",").map((text, index) => parseMemberAccessEntry(text.trim(), index + 1))
}

/**
 * Why the server refuses these entries beside a MEMBER_SECRETS that lists these
 * names, or undefined when it accepts them. A refusal quotes nothing, because a
 * secret could have been pasted into an entry.
 */
export const describeMemberAccessProblem = (params: {
  entries: ReadonlyArray<MemberAccessEntry>
  memberNames: ReadonlyArray<string>
}): string | undefined => {
  const { entries, memberNames } = params

  // The server checks each entry in full before the next one, so this is a plain loop.
  for (const [index, { position, text, name, access }] of entries.entries()) {
    const entryLabel = `MEMBER_ACCESS entry ${position}`

    if (!text) {
      return `${entryLabel} is empty. Keep all entries on one line, with commas only between them`
    }
    if (!access) {
      return `${entryLabel} must be in the form name:read-only or name:create-only`
    }
    if (!memberNames.includes(name)) {
      return `${entryLabel} has a name that MEMBER_SECRETS does not list. If you removed that person or device, delete this entry too`
    }
    if (entries.slice(0, index).some((earlier) => earlier.name === name)) {
      return `${entryLabel} repeats the name of an earlier entry`
    }
  }
  return undefined
}

/** The MEMBER_ACCESS value for a list of entries, each as it was written. */
export const formatMemberAccess = (entries: ReadonlyArray<MemberAccessEntry>): string => {
  return entries.map(({ text }) => text).join(",")
}
