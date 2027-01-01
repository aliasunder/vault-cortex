import { describe, expect, it } from "vitest"

import { parseMemberAccess as parseMemberAccessOnServer } from "../../../../src/vault-mcp/config.js"
import {
  describeMemberAccessProblem,
  findUnreadLimitLine,
  formatMemberAccess,
  splitMemberAccessEntries,
} from "../member-access.js"

// Made-up 64-character secrets, the shape `member add` generates.
const SECRET_A = "a".repeat(64)
const SECRET_B = "b".repeat(64)

const MEMBER_SECRETS = [
  { name: "alex", secret: SECRET_A },
  { name: "Sam Lee", secret: SECRET_B },
]
const MEMBER_NAMES = MEMBER_SECRETS.map(({ name }) => name)

type AccessRead =
  { kind: "ok"; accessByName: Record<string, string> } | { kind: "invalid"; message: string }

const readOnServer = (memberAccessSetting: string | undefined): AccessRead => {
  try {
    const accessByName = parseMemberAccessOnServer({
      memberAccessSetting,
      memberSecrets: MEMBER_SECRETS,
    })
    return { kind: "ok", accessByName: Object.fromEntries(accessByName) }
  } catch (error) {
    if (!(error instanceof Error)) throw error
    // The server's refusal with the CLI's prefix
    const message = error.message.replace('env-var: "MEMBER_ACCESS"', "MEMBER_ACCESS")
    return { kind: "invalid", message }
  }
}

const readInCli = (memberAccessSetting: string | undefined): AccessRead => {
  const entries = splitMemberAccessEntries(memberAccessSetting)
  const message = describeMemberAccessProblem({ entries, memberNames: MEMBER_NAMES })

  if (message) return { kind: "invalid", message }
  return {
    kind: "ok",
    accessByName: Object.fromEntries(entries.map(({ name, access }) => [name, String(access)])),
  }
}

describe("the MEMBER_ACCESS rule matches the server's parser", () => {
  it.each([
    { label: "an unset value", setting: undefined, isAccepted: true },
    { label: "an empty value", setting: "", isAccepted: true },
    { label: "a value of spaces", setting: "  ", isAccepted: true },
    { label: "a value of spaces and commas", setting: " , ,", isAccepted: false },
    { label: "a read-only entry", setting: "alex:read-only", isAccepted: true },
    {
      label: "two entries with spaces around each part",
      setting: " alex : read-only , Sam Lee:create-only ",
      isAccepted: true,
    },
    { label: "a comma after the last entry", setting: "alex:read-only,", isAccepted: false },
    { label: "an entry with no colon", setting: "alex", isAccepted: false },
    { label: "an empty name", setting: ":read-only", isAccepted: false },
    { label: "an empty access", setting: "alex:", isAccepted: false },
    { label: "an access that does not exist", setting: "alex:full", isAccepted: false },
    { label: "an access in other letters", setting: "alex:Read-Only", isAccepted: false },
    { label: "a third part", setting: "alex:read-only:Inbox", isAccepted: false },
    { label: "a pasted MEMBER_SECRETS entry", setting: `alex:${SECRET_A}`, isAccepted: false },
    { label: "a name that is not listed", setting: "maya:read-only", isAccepted: false },
    { label: "a listed name in other letters", setting: "Alex:read-only", isAccepted: false },
    {
      label: "a repeated name",
      setting: "alex:read-only,Sam Lee:read-only,alex:create-only",
      isAccepted: false,
    },
    {
      label: "a blank entry before a name that is not listed",
      setting: "alex:read-only,,maya:read-only",
      isAccepted: false,
    },
    {
      label: "a name that is not listed before an entry with no colon",
      setting: "maya:read-only,alex",
      isAccepted: false,
    },
    {
      label: "an entry with no colon before a name that is not listed",
      setting: "alex,maya:read-only",
      isAccepted: false,
    },
  ])("gives the server's result for $label", ({ setting, isAccepted }) => {
    const serverRead = readOnServer(setting)

    // Two rules that both accept everything would match too
    expect(serverRead.kind).toBe(isAccepted ? "ok" : "invalid")
    expect(readInCli(setting)).toEqual(serverRead)
  })
})

describe("findUnreadLimitLine", () => {
  it.each([
    {
      label: "the rest of a list broken after its comma",
      lines: ["alex:read-only,", "sam:create-only"],
    },
    {
      label: "the rest of a list broken before its comma",
      lines: ["alex:read-only", "  sam:create-only,"],
    },
    {
      label: "several entries on the second line",
      lines: ["alex:read-only,", "sam:create-only,kim:read-only"],
    },
  ])("finds $label", ({ lines: [firstLine, secondLine] }) => {
    const envContent = `# Settings\nMEMBER_ACCESS=${firstLine}\n${secondLine}\nTZ=UTC\n`

    expect(findUnreadLimitLine(envContent)).toBe(3)
    expect(findUnreadLimitLine(envContent.replaceAll("\n", "\r\n"))).toBe(3)
  })

  it.each([
    "sam:readonly",
    "sam:Read-Only",
    "sam:create_only",
    '"sam:create-only"',
    "sam:create-only;",
    "sam:create-only#tablet",
  ])("finds the second line %j, which the server would refuse on the first", (secondLine) => {
    expect(findUnreadLimitLine(`MEMBER_ACCESS=alex:read-only\n${secondLine}\n`)).toBe(2)
  })

  it("finds a setting written with a colon", () => {
    expect(findUnreadLimitLine("TZ=UTC\nMEMBER_ACCESS:alex:read-only\n")).toBe(2)
  })

  it.each([
    { label: "another list", laterLine: "MEMBER_ACCESS=sam:create-only" },
    { label: "an empty value", laterLine: "MEMBER_ACCESS=" },
    { label: "an indented list", laterLine: "  MEMBER_ACCESS=sam:create-only" },
  ])("finds a list that a later line replaces with $label", ({ laterLine }) => {
    expect(findUnreadLimitLine(`MEMBER_ACCESS=alex:read-only\nTZ=UTC\n${laterLine}\n`)).toBe(1)
  })

  it.each([
    {
      label: "one line with every entry",
      envContent: "MEMBER_ACCESS=alex:read-only,sam:create-only\n",
    },
    {
      label: "an empty line above the list",
      envContent: "MEMBER_ACCESS=\nMEMBER_ACCESS=alex:read-only\n",
    },
    {
      label: "a commented example",
      envContent:
        "# MEMBER_ACCESS=alex:read-only\n# sam:create-only\nMEMBER_ACCESS=alex:read-only\n",
    },
    {
      label: "an older list commented out below the list",
      envContent: "MEMBER_ACCESS=alex:read-only\n# MEMBER_ACCESS=sam:create-only\n",
    },
    { label: "no limits", envContent: "MEMBER_SECRETS=alex:secret\nTZ=UTC\n" },
  ])("finds nothing in a file with $label", ({ envContent }) => {
    expect(findUnreadLimitLine(envContent)).toBeUndefined()
  })
})

describe("formatMemberAccess", () => {
  it("joins the entries as they were written, without the spaces around them", () => {
    const entries = splitMemberAccessEntries(" alex : read-only , maya:nonsense ")

    expect(formatMemberAccess(entries)).toBe("alex : read-only,maya:nonsense")
  })
})
