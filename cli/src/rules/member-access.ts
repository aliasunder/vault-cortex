/**
 * The rule for MEMBER_ACCESS, the comma-separated `name:access` entries that
 * limit some of the people in MEMBER_SECRETS. The server applies it at boot and
 * refuses to start on a value it rejects.
 * - This is a copy of parseMemberAccess in src/vault-mcp/config.ts. The parity
 *   tests in __tests__/member-access.test.ts run both over the same inputs, so
 *   a change to the server's rule fails them until this copy follows.
 * - describeMemberAccessProblem's messages are the server's, with "MEMBER_ACCESS"
 *   where the server writes `env-var: "MEMBER_ACCESS"`.
 * - findUnreadLimitLine and isAboutOnePerson are the CLI's own. They protect limits
 *   that the server would never get, or that a removal would delete with somebody
 *   else's entry.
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

/** Matches an entry with at most one word after its name, right or wrong. */
const ONE_PERSON_ENTRY = /^[^:]*(?::\s*[\w-]*)?$/

/** Whether an entry is about one person only. Anything more after the first colon
 *  can be somebody else's limit, as in "alex:read-only sam:create-only", where the
 *  comma is missing. */
export const isAboutOnePerson = ({ text }: MemberAccessEntry): boolean => {
  return ONE_PERSON_ENTRY.test(text)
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

/** Matches a .env line that sets MEMBER_ACCESS, blank or not. */
const MEMBER_ACCESS_LINE = /^[ \t]*MEMBER_ACCESS=/

/** Matches a MEMBER_ACCESS line that holds text. */
const FILLED_MEMBER_ACCESS_LINE = /^[ \t]*MEMBER_ACCESS=[ \t]*\S/

/** Matches a line that holds a limit, right or misspelled, and sets nothing, because it has no "=". */
const LIMITS_WITHOUT_SETTING = /^[^#=]*:[^=]*(?:read|create)[-_ \t]*only[^=]*$/i

/**
 * The number of the first .env line whose limits the server would never get, or
 * undefined. Whoever such a line names could have full access:
 * - `docker run --env-file` reads a line without "=" as a variable's name, so it
 *   drops the rest of a list that was broken over two lines;
 * - it lets the last of two MEMBER_ACCESS lines win, even an empty one.
 */
export const findUnreadLimitLine = (envContent: string): number | undefined => {
  const lines = envContent.split(/\r?\n/)
  const unreadIndex = lines.findIndex((line, index) => {
    const laterLines = lines.slice(index + 1)
    const isOverridden =
      FILLED_MEMBER_ACCESS_LINE.test(line) &&
      laterLines.some((laterLine) => MEMBER_ACCESS_LINE.test(laterLine))
    return isOverridden || LIMITS_WITHOUT_SETTING.test(line)
  })
  return unreadIndex === -1 ? undefined : unreadIndex + 1
}

/** How to correct a line that findUnreadLimitLine finds, with no period at the end. */
export const UNREAD_LIMIT_REMEDY =
  "Put every entry on one line that starts with MEMBER_ACCESS=, with commas between entries, and delete any other line that sets MEMBER_ACCESS"

/** Why `member add` and `member remove` write nothing while .env holds a line that
 *  findUnreadLimitLine finds. */
export const describeUnreadLimitLine = (lineNumber: number): string => {
  return `The server would not get the limits on line ${lineNumber}. ${UNREAD_LIMIT_REMEDY}`
}

/** The MEMBER_ACCESS value for a list of entries, each as it was written. */
export const formatMemberAccess = (entries: ReadonlyArray<MemberAccessEntry>): string => {
  return entries.map(({ text }) => text).join(",")
}
