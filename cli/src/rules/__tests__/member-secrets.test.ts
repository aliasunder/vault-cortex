import { describe, expect, it } from "vitest"

import { parseMemberSecrets as parseMemberSecretsOnServer } from "../../../../src/vault-mcp/config.js"
import { parseEnvValues } from "../env-values.js"
import {
  describeInvalidMemberName,
  findRepeatedName,
  formatMemberSecrets,
  imagePredatesMemberSecrets,
  parseMemberSecrets,
  readMemberSecretInputs,
  toShownMemberName,
  splitMemberSecretEntries,
  type MemberSecretsRead,
} from "../member-secrets.js"

// Made-up 64-character secrets, the shape `member add` generates.
const SECRET_A = "a".repeat(64)
const SECRET_B = "b".repeat(64)
const AUTH_TOKEN = "f".repeat(64)

const SERVER_PREFIX = 'env-var: "MEMBER_SECRETS"'

/** The server's verdict in the CLI's shape: its refusal message with the CLI's prefix. */
const readOnServer = (params: {
  memberSecretsSetting: string | undefined
  authToken: string
}): MemberSecretsRead => {
  try {
    return { kind: "ok", memberSecrets: parseMemberSecretsOnServer(params) }
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return { kind: "invalid", message: error.message.replace(SERVER_PREFIX, "MEMBER_SECRETS") }
  }
}

describe("parseMemberSecrets matches the server's parser", () => {
  const parityCases = [
    { label: "an unset value", memberSecretsSetting: undefined, authToken: AUTH_TOKEN },
    { label: "an empty value", memberSecretsSetting: "", authToken: AUTH_TOKEN },
    { label: "a value of spaces and commas", memberSecretsSetting: " , ,", authToken: AUTH_TOKEN },
    { label: "one entry", memberSecretsSetting: `alex:${SECRET_A}`, authToken: AUTH_TOKEN },
    {
      label: "two entries with spaces around each part",
      memberSecretsSetting: ` alex : ${SECRET_A} ,  sam:${SECRET_B} `,
      authToken: AUTH_TOKEN,
    },
    {
      label: "blank entries at the start, middle and end",
      memberSecretsSetting: `,alex:${SECRET_A},,sam:${SECRET_B},`,
      authToken: AUTH_TOKEN,
    },
    {
      label: "a colon inside a secret",
      memberSecretsSetting: `alex:${SECRET_A}:extra`,
      authToken: AUTH_TOKEN,
    },
    {
      label: "a space inside a name",
      memberSecretsSetting: `Sam Lee:${SECRET_A}`,
      authToken: AUTH_TOKEN,
    },
    {
      label: "a non-ASCII name",
      memberSecretsSetting: `María García:${SECRET_A}`,
      authToken: AUTH_TOKEN,
    },
    { label: "an entry with no colon", memberSecretsSetting: SECRET_A, authToken: AUTH_TOKEN },
    { label: "an empty name", memberSecretsSetting: `:${SECRET_A}`, authToken: AUTH_TOKEN },
    {
      label: "a zero-width space in a name",
      memberSecretsSetting: `al${String.fromCodePoint(0x200b)}ex:${SECRET_A}`,
      authToken: AUTH_TOKEN,
    },
    { label: "an empty secret", memberSecretsSetting: "alex:", authToken: AUTH_TOKEN },
    {
      label: "whitespace inside a secret",
      memberSecretsSetting: `alex:${"a".repeat(32)} ${"a".repeat(32)}`,
      authToken: AUTH_TOKEN,
    },
    {
      label: "a 31-character secret",
      memberSecretsSetting: `alex:${"a".repeat(31)}`,
      authToken: AUTH_TOKEN,
    },
    {
      label: "a 32-character secret",
      memberSecretsSetting: `alex:${"a".repeat(32)}`,
      authToken: AUTH_TOKEN,
    },
    {
      label: "a 31-character MCP_AUTH_TOKEN",
      memberSecretsSetting: `alex:${SECRET_A}`,
      authToken: "f".repeat(31),
    },
    { label: "an empty MCP_AUTH_TOKEN", memberSecretsSetting: `alex:${SECRET_A}`, authToken: "" },
    {
      label: "a short MCP_AUTH_TOKEN with no entries",
      memberSecretsSetting: "",
      authToken: "short",
    },
    {
      label: "a secret equal to MCP_AUTH_TOKEN",
      memberSecretsSetting: `alex:${AUTH_TOKEN}`,
      authToken: AUTH_TOKEN,
    },
    {
      label: "a secret equal to MCP_AUTH_TOKEN once its whitespace is removed",
      memberSecretsSetting: `alex:${AUTH_TOKEN}`,
      authToken: `${"f".repeat(32)} ${"f".repeat(32)}`,
    },
    {
      label: "a repeated name",
      memberSecretsSetting: `alex:${SECRET_A},alex:${SECRET_B}`,
      authToken: AUTH_TOKEN,
    },
    {
      label: "a repeated secret",
      memberSecretsSetting: `alex:${SECRET_A},sam:${SECRET_A}`,
      authToken: AUTH_TOKEN,
    },
    {
      label: "an invisible character in a name and an empty secret",
      memberSecretsSetting: `al${String.fromCodePoint(0x200b)}ex:`,
      authToken: AUTH_TOKEN,
    },
    {
      label: "whitespace inside a short secret",
      memberSecretsSetting: "alex:short secret",
      authToken: AUTH_TOKEN,
    },
    {
      label: "an empty name in entry 1 and no colon in entry 2",
      memberSecretsSetting: `:${SECRET_A},${SECRET_B}`,
      authToken: AUTH_TOKEN,
    },
    {
      label: "a short secret and a short MCP_AUTH_TOKEN",
      memberSecretsSetting: `alex:${"a".repeat(31)}`,
      authToken: "short",
    },
    {
      label: "a short MCP_AUTH_TOKEN and a repeated name",
      memberSecretsSetting: `alex:${SECRET_A},alex:${SECRET_B}`,
      authToken: "short",
    },
    {
      label: "a repeated name and a repeated secret on the same entry",
      memberSecretsSetting: `alex:${SECRET_A},alex:${SECRET_A}`,
      authToken: AUTH_TOKEN,
    },
    {
      label: "a secret equal to MCP_AUTH_TOKEN on a repeated name",
      memberSecretsSetting: `alex:${SECRET_A},alex:${AUTH_TOKEN}`,
      authToken: AUTH_TOKEN,
    },
  ]

  it.each(parityCases)("gives the server's result for $label", (parityCase) => {
    const { memberSecretsSetting, authToken } = parityCase
    const cliRead = parseMemberSecrets({ memberSecretsSetting, authToken })
    const serverRead = readOnServer({ memberSecretsSetting, authToken })

    expect(cliRead).toEqual(serverRead)
  })

  // Every Unicode scalar value as a one-character name, so the server's
  // invisible-character pattern, which it does not export, cannot drift from
  // the copy unseen. Surrogate code points can't arrive as UTF-8 text. The
  // sweep takes about 1.6 s on a Linux development machine; the time limit
  // leaves room for a loaded one.
  it("gives the server's verdict for every one-character name", { timeout: 30_000 }, () => {
    const disagreements: string[] = []

    for (let codePoint = 0; codePoint <= 0x10ffff; codePoint += 1) {
      const isSurrogate = codePoint >= 0xd800 && codePoint <= 0xdfff

      if (isSurrogate) continue
      const memberSecretsSetting = `${String.fromCodePoint(codePoint)}:${SECRET_A}`
      const cliKind = parseMemberSecrets({ memberSecretsSetting, authToken: AUTH_TOKEN }).kind
      const serverKind = readOnServer({ memberSecretsSetting, authToken: AUTH_TOKEN }).kind

      if (cliKind !== serverKind) disagreements.push(codePoint.toString(16))
    }

    expect(disagreements).toEqual([])
  })
})

describe("parseMemberSecrets", () => {
  it("returns the entries of a valid value", () => {
    expect(
      parseMemberSecrets({
        memberSecretsSetting: `alex:${SECRET_A},sam:${SECRET_B}`,
        authToken: AUTH_TOKEN,
      }),
    ).toEqual({
      kind: "ok",
      memberSecrets: [
        { name: "alex", secret: SECRET_A },
        { name: "sam", secret: SECRET_B },
      ],
    })
  })

  it("names the entry with a short secret without quoting it", () => {
    expect(
      parseMemberSecrets({
        memberSecretsSetting: `alex:${SECRET_A},sam:short`,
        authToken: AUTH_TOKEN,
      }),
    ).toEqual({
      kind: "invalid",
      message: "MEMBER_SECRETS entry 2 has a secret shorter than 32 characters",
    })
  })

  it("refuses any entry while MCP_AUTH_TOKEN is short", () => {
    expect(
      parseMemberSecrets({ memberSecretsSetting: `alex:${SECRET_A}`, authToken: "short" }),
    ).toEqual({
      kind: "invalid",
      message: "MEMBER_SECRETS needs an MCP_AUTH_TOKEN of at least 32 characters",
    })
  })
})

describe("readMemberSecretInputs", () => {
  it("reads a plain MEMBER_SECRETS and MCP_AUTH_TOKEN", () => {
    const envValues = parseEnvValues(
      `MCP_AUTH_TOKEN=${AUTH_TOKEN}\nMEMBER_SECRETS=alex:${SECRET_A}\n`,
    )

    expect(readMemberSecretInputs(envValues)).toEqual({
      memberSecretsSetting: `alex:${SECRET_A}`,
      authToken: AUTH_TOKEN,
    })
  })

  it("removes one pair of quotes from each, as the CLI does before docker run", () => {
    const envValues = parseEnvValues(
      `MCP_AUTH_TOKEN="${AUTH_TOKEN}"\nMEMBER_SECRETS='alex:${SECRET_A}'\n`,
    )

    expect(readMemberSecretInputs(envValues)).toEqual({
      memberSecretsSetting: `alex:${SECRET_A}`,
      authToken: AUTH_TOKEN,
    })
  })

  it("trims spaces inside the quotes around MCP_AUTH_TOKEN, as the server does", () => {
    const envValues = parseEnvValues(`MCP_AUTH_TOKEN=" ${AUTH_TOKEN} "\n`)

    expect(readMemberSecretInputs(envValues)).toEqual({
      memberSecretsSetting: undefined,
      authToken: AUTH_TOKEN,
    })
  })

  it("reads a missing MCP_AUTH_TOKEN as empty, which refuses any member", () => {
    const inputs = readMemberSecretInputs(parseEnvValues(`MEMBER_SECRETS=alex:${SECRET_A}\n`))

    expect({ inputs, read: parseMemberSecrets(inputs) }).toEqual({
      inputs: { memberSecretsSetting: `alex:${SECRET_A}`, authToken: "" },
      read: {
        kind: "invalid",
        message: "MEMBER_SECRETS needs an MCP_AUTH_TOKEN of at least 32 characters",
      },
    })
  })

  it("gives the server's result for the values it reads", () => {
    const inputs = readMemberSecretInputs(
      parseEnvValues(`MCP_AUTH_TOKEN=" ${AUTH_TOKEN} "\nMEMBER_SECRETS=" alex:${SECRET_A} "\n`),
    )

    expect(parseMemberSecrets(inputs)).toEqual(readOnServer(inputs))
  })
})

describe("splitMemberSecretEntries", () => {
  it("splits entries the server would refuse as a list", () => {
    expect(splitMemberSecretEntries(`alex:short,alex:${SECRET_B}`)).toEqual({
      kind: "ok",
      memberSecrets: [
        { name: "alex", secret: "short" },
        { name: "alex", secret: SECRET_B },
      ],
    })
  })

  it("refuses an entry with no colon", () => {
    expect(splitMemberSecretEntries(`alex:${SECRET_A},${SECRET_B}`)).toEqual({
      kind: "invalid",
      message: "MEMBER_SECRETS entry 2 must be in the form name:secret",
    })
  })

  it("reads an unset value as no entries", () => {
    expect(splitMemberSecretEntries(undefined)).toEqual({ kind: "ok", memberSecrets: [] })
  })
})

describe("describeInvalidMemberName", () => {
  it.each([
    { label: "a plain name", name: "alex" },
    { label: "a name with a space", name: "Sam Lee" },
    { label: "a non-ASCII name", name: "María García" },
  ])("accepts $label", ({ name }) => {
    expect(describeInvalidMemberName(name)).toBeUndefined()
  })

  it.each([
    { label: "an empty name", name: "", message: "A member's name can't be empty." },
    {
      label: "a comma",
      name: "alex,sam",
      message: "A member's name can't contain a comma, which separates members in MEMBER_SECRETS.",
    },
    {
      label: "a colon",
      name: "alex:sam",
      message:
        "A member's name can't contain a colon, which separates a name from its secret in MEMBER_SECRETS.",
    },
    {
      label: "a zero-width space",
      name: `al${String.fromCodePoint(0x200b)}ex`,
      message:
        "A member's name can't contain an invisible character, such as a control character or a zero-width space.",
    },
    {
      label: "a line break",
      name: "alex\nsam",
      message:
        "A member's name can't contain an invisible character, such as a control character or a zero-width space.",
    },
  ])("refuses $label", ({ name, message }) => {
    expect(describeInvalidMemberName(name)).toBe(message)
  })
})

describe("findRepeatedName", () => {
  const composedName = "Jos\u{E9}"
  const decomposedName = "Jose\u{301}"

  it.each([
    { label: "other capitals", listedName: "Sam", memberName: "sam" },
    {
      label: "a capital with a combining accent whose small letter is one character",
      listedName: "J\u{30C}an",
      memberName: "\u{1F0}an",
    },
    {
      label: "a combining accent for a listed single character",
      listedName: composedName,
      memberName: decomposedName,
    },
    {
      label: "a single character for a listed combining accent",
      listedName: decomposedName,
      memberName: composedName,
    },
  ])("finds the listed name, as it is listed, for $label", ({ listedName, memberName }) => {
    expect(findRepeatedName(["alex", listedName], memberName)).toBe(listedName)
  })

  it("finds nothing for a name that differs by an accent", () => {
    expect(findRepeatedName(["alex", "Jose"], composedName)).toBeUndefined()
  })
})

describe("formatMemberSecrets", () => {
  it("joins entries as name:secret with commas", () => {
    expect(
      formatMemberSecrets([
        { name: "María García", secret: SECRET_A },
        { name: "sam", secret: SECRET_B },
      ]),
    ).toBe(`María García:${SECRET_A},sam:${SECRET_B}`)
  })

  it("gives an empty value for no entries", () => {
    expect(formatMemberSecrets([])).toBe("")
  })
})

describe("imagePredatesMemberSecrets", () => {
  it.each([
    { label: "an image built the day before", createdAt: "2026-12-10T20:30:00Z", predates: true },
    { label: "an image built a second before", createdAt: "2026-12-11T19:57:56Z", predates: true },
    { label: "an image built at that time", createdAt: "2026-12-11T19:57:57Z", predates: false },
    { label: "1.5.0's build time", createdAt: "2026-12-11T20:04:31.123456789Z", predates: false },
    {
      label: "a time with an offset, before",
      createdAt: "2026-12-11T14:57:56-05:00",
      predates: true,
    },
    { label: "a time that does not parse", createdAt: "yesterday", predates: false },
  ])("reads $label as predates: $predates", ({ createdAt, predates }) => {
    expect(imagePredatesMemberSecrets(createdAt)).toBe(predates)
  })
})

describe("toShownMemberName", () => {
  it("shows each invisible character as its code point", () => {
    expect(
      toShownMemberName(`al${String.fromCodePoint(0x200b)}ex${String.fromCodePoint(0x1b)}`),
    ).toBe("al\\u{200B}ex\\u{1B}")
  })

  it("leaves a visible name as it is", () => {
    expect(toShownMemberName("María García")).toBe("María García")
  })
})
