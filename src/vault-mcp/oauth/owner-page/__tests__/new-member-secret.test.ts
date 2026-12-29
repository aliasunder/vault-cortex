import { describe, expect, it } from "vitest"
import { parseMemberSecrets } from "../../../config.js"
import { createMemberSecret } from "../new-member-secret.js"

/** 32 characters, the fewest the server accepts beside member secrets. */
const AUTH_TOKEN = "local-dev-token".padEnd(32, "-")
const ALEX = { name: "alex", secret: "alex".repeat(10) }

/** Matches 256 random bits in hex. */
const SECRET_PATTERN = /^[0-9a-f]{64}$/

const createSecretFor = (typedName: string) => {
  return createMemberSecret({ typedName, memberNames: [ALEX.name] })
}

describe("a secret for a new member", () => {
  it.each([
    { label: "a word", typedName: "maya", name: "maya" },
    { label: "a device", typedName: "maya-laptop_2.home", name: "maya-laptop_2.home" },
    { label: "two words", typedName: "Ana Maria", name: "Ana Maria" },
    { label: "an accent and a digit", typedName: "José 2", name: "José 2" },
    {
      label: "an accent typed as its own character",
      typedName: `Jose${String.fromCodePoint(0x301)}`,
      name: `Jose${String.fromCodePoint(0x301)}`,
    },
    { label: "Hindi, whose vowels are marks", typedName: "प्रिया", name: "प्रिया" },
    { label: "a leading hyphen", typedName: "-x", name: "-x" },
    { label: "spaces around it", typedName: "  maya ", name: "maya" },
  ])("gives $label an entry the server reads back unchanged", ({ typedName, name }) => {
    const created = createSecretFor(typedName)

    if (created.status !== "created") throw new Error(`refused: ${created.status}`)
    expect(created).toEqual({
      status: "created",
      name,
      secret: expect.stringMatching(SECRET_PATTERN),
    })
    const memberSecretsSetting = [ALEX, created]
      .map((entry) => `${entry.name}:${entry.secret}`)
      .join(",")
    expect(parseMemberSecrets({ memberSecretsSetting, authToken: AUTH_TOKEN })).toEqual([
      ALEX,
      { name, secret: created.secret },
    ])
  })

  it("is a new one each time", () => {
    const [first, second] = [createSecretFor("maya"), createSecretFor("maya")]

    if (first?.status !== "created" || second?.status !== "created") throw new Error("refused")
    expect(first.secret).not.toBe(second.secret)
  })

  it.each([
    { label: "an empty name", typedName: "" },
    { label: "only spaces", typedName: "   " },
  ])("refuses $label", ({ typedName }) => {
    expect(createSecretFor(typedName)).toEqual({ status: "name_missing" })
  })

  it.each([
    { label: "a comma, which ends the entry", typedName: "maya,sam" },
    { label: "a colon, which ends the name", typedName: "maya:sam" },
    { label: "a $, which Compose expands", typedName: "maya$HOME" },
    { label: "a #, which starts a comment", typedName: "maya #2" },
    { label: "a double quote", typedName: 'maya "m"' },
    { label: "a single quote", typedName: "maya's" },
    { label: "a line break", typedName: "maya\nsam" },
    { label: "a zero-width space", typedName: `maya${String.fromCodePoint(0x200b)}` },
    {
      label: "a character that reverses the text",
      typedName: `maya${String.fromCodePoint(0x202e)}`,
    },
  ])("refuses a name with $label", ({ typedName }) => {
    expect(createSecretFor(typedName)).toEqual({ status: "name_not_allowed" })
  })

  // The sign-ins page puts a name into a command to paste in a terminal.
  it.each(
    [..."`\\!;&|<>()*?[{~%^"].map((character) => {
      return { character }
    }),
  )("refuses a name with $character, which a terminal can read its own way", ({ character }) => {
    expect(createSecretFor(`maya${character}sam`)).toEqual({ status: "name_not_allowed" })
  })

  it.each([
    { typedName: "alex" },
    { typedName: "alex " },
    { typedName: " alex" },
    { typedName: "Alex" },
    { typedName: "ALEX" },
  ])("refuses $typedName, which MEMBER_SECRETS already lists", ({ typedName }) => {
    expect(createSecretFor(typedName)).toEqual({ status: "name_listed", name: "alex" })
  })

  // Both look the same on the page. Some keyboards type the accent as its own character.
  it("refuses a listed name whose accent is typed as its own character", () => {
    const listedName = `Jos${String.fromCodePoint(0xe9)}`
    const typedName = `Jose${String.fromCodePoint(0x301)}`

    const outcome = createMemberSecret({ typedName, memberNames: [listedName] })

    expect(outcome).toEqual({ status: "name_listed", name: listedName })
  })

  // Unicode has "ẖ" as one character, but its capital only as a letter and a mark.
  it("refuses a listed name in small letters whose capital has no character of its own", () => {
    const listedName = `H${String.fromCodePoint(0x331)}ana`
    const typedName = `${String.fromCodePoint(0x1e96)}ana`

    const outcome = createMemberSecret({ typedName, memberNames: [listedName] })

    expect(outcome).toEqual({ status: "name_listed", name: listedName })
  })

  it("makes a secret for a name that differs from a listed one by its accent", () => {
    const outcome = createMemberSecret({ typedName: "José", memberNames: ["Jose"] })

    expect(outcome).toEqual({
      status: "created",
      name: "José",
      secret: expect.stringMatching(SECRET_PATTERN),
    })
  })

  it("refuses a name that is listed with a capital, and gives it as listed", () => {
    const outcome = createMemberSecret({ typedName: "sam", memberNames: ["alex", "Sam"] })

    expect(outcome).toEqual({ status: "name_listed", name: "Sam" })
  })
})
