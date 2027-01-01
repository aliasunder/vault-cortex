/**
 * The rule for MEMBER_SECRETS, the comma-separated `name:secret` entries of the
 * people who share a vault. The server applies it at boot and refuses to start
 * on a value it rejects.
 * - This is a copy of parseMemberSecrets in src/vault-mcp/config.ts. The parity
 *   tests in __tests__/member-secrets.test.ts run both over the same inputs, so
 *   a change to the server's rule fails them until this copy follows.
 * - The messages are the server's, with "MEMBER_SECRETS" where the server
 *   writes `env-var: "MEMBER_SECRETS"`.
 */

import { applyEnvValues } from "./env-edits.js"
import {
  parseEnvValues,
  readEnvAuthToken,
  readEnvValue,
  splitCommaSeparatedValues,
  type EnvValues,
} from "./env-values.js"
import {
  describeMemberAccessProblem,
  describeUnreadLimitLine,
  findUnreadLimitLine,
  formatMemberAccess,
  isAboutOnePerson,
  splitMemberAccessEntries,
  type MemberAccessEntry,
} from "./member-access.js"

/** A member's name, which their sign-ins are recorded under, and their secret. */
export type MemberSecret = Readonly<{ name: string; secret: string }>

export type MemberSecretsRead =
  { kind: "ok"; memberSecrets: ReadonlyArray<MemberSecret> } | { kind: "invalid"; message: string }

const MEMBER_SECRETS_SETTING = "MEMBER_SECRETS"
const MEMBER_ACCESS_SETTING = "MEMBER_ACCESS"

// The server's MIN_UNGUESSABLE_TOKEN_LENGTH. 32 hex characters carry 128 bits.
const MIN_SECRET_LENGTH = 32

/**
 * Matches a control or format character (zero-width, bidi) or a line or
 * paragraph separator, as the server's INVISIBLE_CHARACTER_RE does. The server
 * refuses a name holding one, because two names that render the same would
 * read as one person in its logs.
 */
const INVISIBLE_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

/** INVISIBLE_CHARACTER with the global flag, for replacing every match. */
const INVISIBLE_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

/** Matches whitespace, which the consent page removes from a typed token. */
const WHITESPACE = /\s/

type EntrySplit = { kind: "ok"; entry: MemberSecret } | { kind: "invalid"; message: string }

/** Splits one entry at its first colon, so a secret may hold colons. `position` counts from 1. */
const splitEntryAtColon = (entryText: string, position: number): EntrySplit => {
  const separatorIndex = entryText.indexOf(":")

  if (separatorIndex === -1) {
    return {
      kind: "invalid",
      message: `${MEMBER_SECRETS_SETTING} entry ${position} must be in the form name:secret`,
    }
  }
  return {
    kind: "ok",
    entry: {
      name: entryText.slice(0, separatorIndex).trim(),
      secret: entryText.slice(separatorIndex + 1).trim(),
    },
  }
}

/** Why the server refuses one entry on its own, in the server's order, or undefined. Never quotes the secret. */
const describeEntryProblem = (entry: MemberSecret, position: number): string | undefined => {
  const { name, secret } = entry
  const entryLabel = `${MEMBER_SECRETS_SETTING} entry ${position}`

  if (!name) return `${entryLabel} has an empty name`
  if (INVISIBLE_CHARACTER.test(name)) return `${entryLabel} has an invisible character in its name`
  if (!secret) return `${entryLabel} has an empty secret`
  if (WHITESPACE.test(secret)) {
    return `${entryLabel} has whitespace in its secret, which the consent page removes from a typed token`
  }
  if (secret.length < MIN_SECRET_LENGTH) {
    return `${entryLabel} has a secret shorter than ${MIN_SECRET_LENGTH} characters`
  }
  return undefined
}

/**
 * Why the server refuses the list as a whole, or undefined. The checks run in
 * the server's order:
 * 1. any entry while MCP_AUTH_TOKEN is shorter than MIN_SECRET_LENGTH;
 * 2. for each entry in turn, a secret equal to MCP_AUTH_TOKEN with its
 *    whitespace removed (as the consent page removes it), then a repeated
 *    name, then a repeated secret.
 */
const describeListProblem = (
  memberSecrets: ReadonlyArray<MemberSecret>,
  authToken: string,
): string | undefined => {
  if (memberSecrets.length > 0 && authToken.length < MIN_SECRET_LENGTH) {
    return `${MEMBER_SECRETS_SETTING} needs an MCP_AUTH_TOKEN of at least ${MIN_SECRET_LENGTH} characters`
  }
  const authTokenWithoutWhitespace = authToken.replace(/\s+/g, "")

  for (const [index, { name, secret }] of memberSecrets.entries()) {
    const earlierMemberSecrets = memberSecrets.slice(0, index)

    if (secret === authTokenWithoutWhitespace) {
      return `${MEMBER_SECRETS_SETTING} entry "${name}" has the same secret as MCP_AUTH_TOKEN`
    }
    if (earlierMemberSecrets.some((earlier) => earlier.name === name)) {
      return `${MEMBER_SECRETS_SETTING} lists the name "${name}" twice`
    }
    const earlierWithSameSecret = earlierMemberSecrets.find((earlier) => earlier.secret === secret)

    if (earlierWithSameSecret) {
      return `${MEMBER_SECRETS_SETTING} entries "${earlierWithSameSecret.name}" and "${name}" have the same secret`
    }
  }
  return undefined
}

/**
 * Splits MEMBER_SECRETS into entries without judging them, so `member remove`
 * can delete a bad hand-typed entry. Refuses only an entry with no colon,
 * which has no name to match.
 */
export const splitMemberSecretEntries = (setting: string | undefined): MemberSecretsRead => {
  if (!setting) return { kind: "ok", memberSecrets: [] }
  const memberSecrets: MemberSecret[] = []

  // The first entry with no colon ends the split, so this is a plain loop.
  for (const [index, entryText] of splitCommaSeparatedValues(setting).entries()) {
    const entrySplit = splitEntryAtColon(entryText, index + 1)

    if (entrySplit.kind === "invalid") return entrySplit
    memberSecrets.push(entrySplit.entry)
  }
  return { kind: "ok", memberSecrets }
}

/**
 * MEMBER_SECRETS and MCP_AUTH_TOKEN as the server receives them from this
 * .env: one pair of surrounding quotes removed by readEnvValue, as the CLI
 * removes them before `docker run`, and MCP_AUTH_TOKEN trimmed, as server.ts
 * trims it. A missing MCP_AUTH_TOKEN reads as empty and so fails the length
 * check, as the server refuses to start without one.
 */
export const readMemberSecretInputs = (
  envValues: EnvValues,
): { memberSecretsSetting: string | undefined; authToken: string } => {
  return {
    memberSecretsSetting: readEnvValue(envValues, MEMBER_SECRETS_SETTING),
    authToken: readEnvAuthToken(envValues) ?? "",
  }
}

/**
 * Applies the server's whole rule to a MEMBER_SECRETS value as the server
 * receives it. An unset or blank value is an empty list. `authToken` is
 * MCP_AUTH_TOKEN after the server's trim.
 */
export const parseMemberSecrets = (params: {
  memberSecretsSetting: string | undefined
  authToken: string
}): MemberSecretsRead => {
  const { memberSecretsSetting, authToken } = params

  if (!memberSecretsSetting) return { kind: "ok", memberSecrets: [] }
  const memberSecrets: MemberSecret[] = []

  // The server checks each entry in full before the next one, so this is a plain loop.
  for (const [index, entryText] of splitCommaSeparatedValues(memberSecretsSetting).entries()) {
    const entrySplit = splitEntryAtColon(entryText, index + 1)

    if (entrySplit.kind === "invalid") return entrySplit
    const entryProblem = describeEntryProblem(entrySplit.entry, index + 1)

    if (entryProblem) return { kind: "invalid", message: entryProblem }
    memberSecrets.push(entrySplit.entry)
  }
  const listProblem = describeListProblem(memberSecrets, authToken)

  if (listProblem) return { kind: "invalid", message: listProblem }
  return { kind: "ok", memberSecrets }
}

/** The refusal of an empty name, which `member remove` also gives. */
export const EMPTY_MEMBER_NAME_MESSAGE = "A member's name can't be empty."

/**
 * Why a typed name can't be a member's name, or undefined. The name is
 * already trimmed, as the server trims it. A comma would split the entry and
 * a colon would end the name early, so neither can be written.
 */
export const describeInvalidMemberName = (name: string): string | undefined => {
  if (!name) return EMPTY_MEMBER_NAME_MESSAGE
  if (name.includes(",")) {
    return "A member's name can't contain a comma, which separates members in MEMBER_SECRETS."
  }
  if (name.includes(":")) {
    return "A member's name can't contain a colon, which separates a name from its secret in MEMBER_SECRETS."
  }
  if (INVISIBLE_CHARACTER.test(name)) {
    return "A member's name can't contain an invisible character, such as a control character or a zero-width space."
  }
  return undefined
}

/** The MEMBER_SECRETS value for a list of entries. */
export const formatMemberSecrets = (memberSecrets: ReadonlyArray<MemberSecret>): string => {
  return memberSecrets.map(({ name, secret }) => `${name}:${secret}`).join(",")
}

export type MemberAddition =
  | { kind: "ok"; envContent: string }
  | { kind: "listed"; listedName: string }
  | { kind: "invalid"; message: string }

/**
 * The listed name that a new member's name repeats, ignoring capitals and how
 * an accent is encoded ("é" is one character or an "e" with a combining accent).
 * If "Sam" could be added beside "sam", an owner might think the secret of "sam"
 * was replaced, while that secret still works.
 */
export const findRepeatedName = (
  listedNames: ReadonlyArray<string>,
  memberName: string,
): string | undefined => {
  const toComparableName = (name: string): string => name.toLowerCase().normalize("NFC")
  const comparableMemberName = toComparableName(memberName)
  return listedNames.find((name) => toComparableName(name) === comparableMemberName)
}

/**
 * The .env text with a member added, or why not: a line holds limits the server
 * would not get, the name is already listed, the current or the new MEMBER_SECRETS
 * is one the server would refuse, or MEMBER_ACCESS is one it would refuse beside the
 * new list. An entry of MEMBER_ACCESS that already has the new name stays, and
 * limits them.
 * `memberName` is already trimmed and checked with describeInvalidMemberName.
 */
export const addMemberToEnv = (params: {
  envContent: string
  memberName: string
  secret: string
}): MemberAddition => {
  const { envContent, memberName, secret } = params
  const unreadLimitLineNumber = findUnreadLimitLine(envContent)

  if (unreadLimitLineNumber) {
    return { kind: "invalid", message: describeUnreadLimitLine(unreadLimitLineNumber) }
  }
  const envValues = parseEnvValues(envContent)
  const inputs = readMemberSecretInputs(envValues)
  const currentRead = parseMemberSecrets(inputs)

  if (currentRead.kind === "invalid") return currentRead
  const listedName = findRepeatedName(
    currentRead.memberSecrets.map(({ name }) => name),
    memberName,
  )

  if (listedName) return { kind: "listed", listedName }
  const newSetting = formatMemberSecrets([
    ...currentRead.memberSecrets,
    { name: memberName, secret },
  ])
  // An empty list passes the check above with any MCP_AUTH_TOKEN, so the first
  // member can be the one that makes a short token invalid.
  const newRead = parseMemberSecrets({
    memberSecretsSetting: newSetting,
    authToken: inputs.authToken,
  })

  if (newRead.kind === "invalid") return newRead

  const accessProblem = describeMemberAccessProblem({
    entries: splitMemberAccessEntries(readEnvValue(envValues, MEMBER_ACCESS_SETTING)),
    memberNames: newRead.memberSecrets.map(({ name }) => name),
  })

  if (accessProblem) return { kind: "invalid", message: accessProblem }
  return {
    kind: "ok",
    envContent: applyEnvValues(envContent, { [MEMBER_SECRETS_SETTING]: newSetting }),
  }
}

export type MemberRemoval =
  /** `removedAccessEntry` is the member's entry in MEMBER_ACCESS, or undefined when
   *  they had none. Its access is undefined when the entry sets no valid limit. */
  | {
      kind: "ok"
      envContent: string
      removedAccessEntry: MemberAccessEntry | undefined
    }
  | { kind: "not-listed"; listedNames: ReadonlyArray<string> }
  | { kind: "invalid"; message: string }

/** A code point as `\u{…}` in uppercase hex. */
const toCodePointEscape = (character: string): string => {
  const codePoint = character.codePointAt(0)

  if (codePoint === undefined) throw new Error("toCodePointEscape needs one character")
  return `\\u{${codePoint.toString(16).toUpperCase()}}`
}

/**
 * A name read from .env, safe to print: each invisible character shown as
 * `\u{…}`. A hand-typed entry may hold one, which a terminal would act on or
 * hide.
 */
export const toShownMemberName = (name: string): string => {
  return name.replace(INVISIBLE_CHARACTERS, toCodePointEscape)
}

/**
 * An entry's name as `member remove` lists it. When the server refuses an entry
 * and its name is as long as a secret, the owner may have typed the secret first,
 * so the entry is listed by its number and the name isn't printed.
 */
const describeListedName = (entry: MemberSecret, index: number): string => {
  const position = index + 1
  const entryRefused = Boolean(describeEntryProblem(entry, position))
  const nameMayBeSecret = entryRefused && entry.name.length >= MIN_SECRET_LENGTH
  return nameMayBeSecret ? `entry ${position} (its name and secret may be swapped)` : entry.name
}

/**
 * The .env text with every entry under `memberName` removed from MEMBER_SECRETS
 * and MEMBER_ACCESS, or why not: a line holds limits the server would not get, no
 * entry has the name, an entry of MEMBER_SECRETS has no colon, or what is left
 * would still be refused by the server.
 * - The current values are only split, not judged, so this can delete the bad
 *   entry that keeps a hand-edited server down.
 * - A name also matches as toShownMemberName prints it, the only form a user can
 *   type for a name holding an invisible character.
 */
export const removeMemberFromEnv = (params: {
  envContent: string
  memberName: string
}): MemberRemoval => {
  const { envContent, memberName } = params
  const unreadLimitLineNumber = findUnreadLimitLine(envContent)

  if (unreadLimitLineNumber) {
    return { kind: "invalid", message: describeUnreadLimitLine(unreadLimitLineNumber) }
  }
  const envValues = parseEnvValues(envContent)
  const inputs = readMemberSecretInputs(envValues)
  const currentSplit = splitMemberSecretEntries(inputs.memberSecretsSetting)

  if (currentSplit.kind === "invalid") return currentSplit
  const isNamedMember = (name: string): boolean => {
    return name === memberName || toShownMemberName(name) === memberName
  }
  const keptEntries = currentSplit.memberSecrets
    .map((entry, index) => ({ entry, position: index + 1 }))
    .filter(({ entry }) => !isNamedMember(entry.name))

  const accessEntries = splitMemberAccessEntries(readEnvValue(envValues, MEMBER_ACCESS_SETTING))
  // An entry that may also hold somebody else's limit stays, and the check below
  // then refuses it.
  const limitsOnlyNamedMember = (entry: MemberAccessEntry): boolean => {
    return isNamedMember(entry.name) && isAboutOnePerson(entry)
  }
  const removedAccessEntries = accessEntries.filter(limitsOnlyNamedMember)
  const keptAccessEntries = accessEntries.filter((entry) => !limitsOnlyNamedMember(entry))
  const hasSecretEntry = keptEntries.length < currentSplit.memberSecrets.length
  const hasAccessEntry = removedAccessEntries.length > 0

  const isNamedInAccess = accessEntries.some(({ name }) => isNamedMember(name))

  if (!hasSecretEntry && !isNamedInAccess) {
    return { kind: "not-listed", listedNames: currentSplit.memberSecrets.map(describeListedName) }
  }
  // Each kept entry is checked under its position in .env, the file the refusal
  // says to fix. The shortened list would give an entry after a removed one a lower number.
  for (const { entry, position } of keptEntries) {
    const entryProblem = describeEntryProblem(entry, position)

    if (entryProblem) return { kind: "invalid", message: entryProblem }
  }
  const newSetting = formatMemberSecrets(keptEntries.map(({ entry }) => entry))
  const newRead = parseMemberSecrets({
    memberSecretsSetting: newSetting,
    authToken: inputs.authToken,
  })

  if (newRead.kind === "invalid") return newRead

  const accessProblem = describeMemberAccessProblem({
    entries: keptAccessEntries,
    memberNames: newRead.memberSecrets.map(({ name }) => name),
  })

  if (accessProblem) return { kind: "invalid", message: accessProblem }
  return {
    kind: "ok",
    envContent: applyEnvValues(envContent, {
      // Each setting only when it had an entry to remove, because applyEnvValues
      // would add an empty line for it to a .env without one.
      ...(hasSecretEntry ? { [MEMBER_SECRETS_SETTING]: newSetting } : {}),
      ...(hasAccessEntry ? { [MEMBER_ACCESS_SETTING]: formatMemberAccess(keptAccessEntries) } : {}),
    }),
    removedAccessEntry:
      removedAccessEntries.find(({ access }) => access) ?? removedAccessEntries.at(0),
  }
}

// Member secrets landed on the main branch at this time, so every server
// image built after it has them; server 1.5.0 is the first release with them.
// 1.4.1, the release before, was built the day before.
const MEMBER_SECRETS_LANDED_AT_MS = Date.parse("2026-12-11T19:57:57Z")

/**
 * Whether a server image built at `createdAt` (RFC 3339, as the runtime
 * prints it) predates member secrets, so its server ignores MEMBER_SECRETS.
 * A time that does not parse is false: only an image known to be older is
 * refused.
 */
export const imagePredatesMemberSecrets = (createdAt: string): boolean => {
  const createdAtMs = Date.parse(createdAt)
  return Number.isFinite(createdAtMs) && createdAtMs < MEMBER_SECRETS_LANDED_AT_MS
}
