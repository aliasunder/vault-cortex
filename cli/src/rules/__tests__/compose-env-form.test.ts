import { describe, expect, it } from "vitest"

import { findComposeFormProblem, holdsComposeSpecialCharacter } from "../compose-env-form.js"

// Made-up 64-character secrets.
const SECRET_A = "a".repeat(64)
const SECRET_B = "b".repeat(64)

describe("holdsComposeSpecialCharacter", () => {
  it.each([
    { label: "a double quote", text: 'Sam "S"' },
    { label: "a single quote", text: "O'Brien" },
    { label: "a dollar sign", text: "Al$ex" },
    { label: "a backslash", text: "Sam\\Lee" },
    { label: "a # after a space", text: "Team #2" },
    { label: "a # after a tab", text: "Team\t#2" },
  ])("is true for $label", ({ text }) => {
    expect(holdsComposeSpecialCharacter(text)).toBe(true)
  })

  it.each([
    { label: "a plain name", text: "alex" },
    { label: "accents and a space", text: "María García" },
    { label: "a # with no space before it", text: "Team#2" },
  ])("is false for $label", ({ text }) => {
    expect(holdsComposeSpecialCharacter(text)).toBe(false)
  })
})

describe("findComposeFormProblem", () => {
  it("finds none in a .env whose only MEMBER_SECRETS line is plain", () => {
    expect(
      findComposeFormProblem(`PORT=8000\nMEMBER_SECRETS=alex:${SECRET_A},sam:${SECRET_B}\n`),
    ).toBe(undefined)
  })

  it("finds none in a .env with only the template's commented line", () => {
    expect(findComposeFormProblem("PORT=8000\n# MEMBER_SECRETS=alex:<secret>\n")).toBe(undefined)
  })

  it("finds none in two plain lines, which the CLI writes the same value into", () => {
    expect(
      findComposeFormProblem(`MEMBER_SECRETS=alex:${SECRET_A}\nMEMBER_SECRETS=alex:${SECRET_A}\n`),
    ).toBe(undefined)
  })

  it.each([
    { label: "an export line", line: `export MEMBER_SECRETS=alex:${SECRET_A}` },
    { label: "a colon line", line: `MEMBER_SECRETS: alex:${SECRET_A}` },
    { label: "a space before the equals sign", line: `MEMBER_SECRETS =alex:${SECRET_A}` },
    { label: "an indented line", line: `  MEMBER_SECRETS=alex:${SECRET_A}` },
  ])("finds another form in $label", ({ line }) => {
    expect(findComposeFormProblem(`MEMBER_SECRETS=sam:${SECRET_B}\n${line}\n`)).toEqual({
      kind: "other-form",
    })
  })

  it("names the entry whose secret holds a special character", () => {
    expect(findComposeFormProblem(`MEMBER_SECRETS=alex:${SECRET_A},sam:${SECRET_B}$x\n`)).toEqual({
      kind: "special-character",
      entryName: "sam",
    })
  })

  it("names the entry cut by a # after a space, as Compose would cut it", () => {
    expect(findComposeFormProblem(`MEMBER_SECRETS=Team #2:${SECRET_A}\n`)).toEqual({
      kind: "special-character",
      entryName: "Team #2",
    })
  })

  it("finds a quoted value, naming its first entry with the quote", () => {
    expect(findComposeFormProblem(`MEMBER_SECRETS="alex:${SECRET_A}"\n`)).toEqual({
      kind: "special-character",
      entryName: '"alex',
    })
  })

  it("names no entry when the one holding the character has no colon", () => {
    expect(findComposeFormProblem("MEMBER_SECRETS=a$b\n")).toEqual({
      kind: "special-character",
      entryName: undefined,
    })
  })

  it("finds none in a value ending in spaces and a Windows line ending", () => {
    expect(findComposeFormProblem(`MEMBER_SECRETS=alex:${SECRET_A}  \r\n`)).toBe(undefined)
  })

  it("ignores a space before a value that starts with #, which both parsers trim", () => {
    expect(findComposeFormProblem(`MEMBER_SECRETS= #team:${SECRET_A}\n`)).toBe(undefined)
  })

  it("names an entry up to its first colon when its secret holds another", () => {
    expect(findComposeFormProblem(`MEMBER_SECRETS=sam:${SECRET_B}:x$y\n`)).toEqual({
      kind: "special-character",
      entryName: "sam",
    })
  })

  it("finds none in an empty value, as member remove leaves the last entry's line", () => {
    expect(findComposeFormProblem("PORT=8000\nMEMBER_SECRETS=\n")).toBe(undefined)
  })
})
