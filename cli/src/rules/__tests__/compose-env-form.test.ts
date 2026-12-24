import { describe, expect, it } from "vitest"

import {
  entryHoldsComposeSpecialText,
  findComposeFormProblem,
  pastedEntryHoldsComposeSpecialText,
} from "../compose-env-form.js"

describe("pastedEntryHoldsComposeSpecialText", () => {
  it("counts a leading quote when the list is empty, where the entry starts the value", () => {
    expect(
      pastedEntryHoldsComposeSpecialText({ entryText: "'bo", listValue: "", listedCount: 0 }),
    ).toBe(true)
  })

  it("ignores a leading quote after listed entries, where Compose reads it as written", () => {
    expect(
      pastedEntryHoldsComposeSpecialText({
        entryText: "'bo",
        listValue: "alex:a1,sam:s2",
        listedCount: 2,
      }),
    ).toBe(false)
  })

  it("counts a leading quote when the list itself is quoted, where it would close the list's quote", () => {
    expect(
      pastedEntryHoldsComposeSpecialText({
        entryText: "'bo",
        listValue: '"alex:a1,sam:s2"',
        listedCount: 2,
      }),
    ).toBe(true)
  })

  it("counts a $ in any position", () => {
    expect(
      pastedEntryHoldsComposeSpecialText({
        entryText: "b$o",
        listValue: "alex:a1",
        listedCount: 1,
      }),
    ).toBe(true)
  })
})

// Made-up 64-character secrets.
const SECRET_A = "a".repeat(64)
const SECRET_B = "b".repeat(64)

describe("entryHoldsComposeSpecialText for the first entry", () => {
  it.each([
    { label: "a leading double quote", text: '"Sam"' },
    { label: "a leading single quote", text: "'Bo'" },
    { label: "a dollar sign", text: "Al$ex" },
    { label: "a # after a space", text: "Team #2" },
  ])("is true for $label", ({ text }) => {
    expect(entryHoldsComposeSpecialText(text, 0)).toBe(true)
  })

  // Compose 2.40.3 reads each of these as written in an unquoted value.
  it.each([
    { label: "a plain name", text: "alex" },
    { label: "accents and a space", text: "María García" },
    { label: "a quote inside the name", text: "O'Brien" },
    { label: "a backslash", text: "Sam\\Lee" },
    { label: "a # after a tab", text: "Team\t#2" },
    { label: "a # with no space before it", text: "Team#2" },
  ])("is false for $label", ({ text }) => {
    expect(entryHoldsComposeSpecialText(text, 0)).toBe(false)
  })
})

describe("entryHoldsComposeSpecialText for a later entry", () => {
  it("is false for a leading quote, which Compose reads as written after a comma", () => {
    expect(entryHoldsComposeSpecialText("'Bo'", 1)).toBe(false)
  })

  it.each([
    { label: "a dollar sign", text: "Al$ex" },
    { label: "a # after a space", text: "Team #2" },
  ])("is true for $label", ({ text }) => {
    expect(entryHoldsComposeSpecialText(text, 1)).toBe(true)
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
    {
      label: "a line after a byte order mark",
      line: `${String.fromCodePoint(0xfeff)}MEMBER_SECRETS=alex:${SECRET_A}`,
    },
    {
      label: "a line indented with a no-break space",
      line: `${String.fromCodePoint(0xa0)}MEMBER_SECRETS=alex:${SECRET_A}`,
    },
    {
      label: "a line indented with an em space",
      line: `${String.fromCodePoint(0x2003)}MEMBER_SECRETS=alex:${SECRET_A}`,
    },
    {
      label: "a carriage return before the equals sign",
      line: `MEMBER_SECRETS\r=alex:${SECRET_A}`,
    },
    {
      label: "a mention inside another variable's value",
      line: `NOTE=see MEMBER_SECRETS=alex:${SECRET_A}`,
    },
  ])("finds another form in $label", ({ line }) => {
    expect(findComposeFormProblem(`MEMBER_SECRETS=sam:${SECRET_B}\n${line}\n`)).toEqual({
      kind: "other-form",
    })
  })

  it.each([
    { label: "a line indented with spaces", line: `  MEMBER_SECRETS=alex:${SECRET_A}` },
    { label: "a line indented with a tab", line: `\tMEMBER_SECRETS=alex:${SECRET_A}` },
    { label: "a longer name that ends in it", line: `OLD_MEMBER_SECRETS=alex:${SECRET_A}` },
    { label: "a longer name that starts with it", line: `MEMBER_SECRETS_OLD=alex:${SECRET_A}` },
    {
      label: "a comment indented with a no-break space",
      line: `${String.fromCodePoint(0xa0)}# MEMBER_SECRETS=alex:<secret>`,
    },
    { label: "a bare mention with no equals sign", line: "NOTE=see MEMBER_SECRETS" },
    {
      label: "a comment whose quote comes after the name",
      line: `# MEMBER_SECRETS="alex:<secret>"`,
    },
    {
      label: "a comment indented with a next-line character",
      line: `${String.fromCodePoint(0x85)}# MEMBER_SECRETS=alex:<secret>`,
    },
  ])("finds none for $label", ({ line }) => {
    expect(findComposeFormProblem(`MEMBER_SECRETS=sam:${SECRET_B}\n${line}\n`)).toBe(undefined)
  })

  it.each([
    { label: "a line separator", lineBreak: String.fromCodePoint(0x2028) },
    { label: "a paragraph separator", lineBreak: String.fromCodePoint(0x2029) },
    { label: "a lone carriage return", lineBreak: "\r" },
  ])(
    "finds another form in a value holding $label, where the CLI ends the line and Compose reads on",
    ({ lineBreak }) => {
      expect(
        findComposeFormProblem(`MEMBER_SECRETS=sam:${SECRET_B}${lineBreak},bo:${SECRET_A}\n`),
      ).toEqual({ kind: "other-form" })
    },
  )

  it.each([
    { label: "double quote", quote: '"' },
    { label: "single quote", quote: "'" },
  ])(
    "finds another form in a comment line whose $label can close an earlier value",
    ({ quote }) => {
      expect(
        findComposeFormProblem(
          `MEMBER_SECRETS=sam:${SECRET_B}\nNOTE=${quote}abc\n#${quote}MEMBER_SECRETS=bo:${SECRET_A}\n`,
        ),
      ).toEqual({ kind: "other-form" })
    },
  )

  it("finds another form in a comment line whose quote stands between two mentions of the name", () => {
    expect(
      findComposeFormProblem(
        `MEMBER_SECRETS=sam:${SECRET_B}\nNOTE="abc\n# MEMBER_SECRETS note " MEMBER_SECRETS=bo:${SECRET_A}\n`,
      ),
    ).toEqual({ kind: "other-form" })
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

  it("finds none in a quote that starts a later entry, which Compose reads as written", () => {
    expect(findComposeFormProblem(`MEMBER_SECRETS=alex:${SECRET_A},'Bo':${SECRET_B}\n`)).toBe(
      undefined,
    )
  })

  it("names the later entry that holds a $, not an earlier one that starts with a quote", () => {
    expect(
      findComposeFormProblem(
        `MEMBER_SECRETS=alex:${SECRET_A},'Bo':${SECRET_B},sam:${SECRET_A}$x\n`,
      ),
    ).toEqual({ kind: "special-character", entryName: "sam" })
  })

  it("finds a quoted value, naming its first entry with the quote", () => {
    expect(findComposeFormProblem(`MEMBER_SECRETS="alex:${SECRET_A}"\n`)).toEqual({
      kind: "special-character",
      entryName: '"alex',
    })
  })

  it("finds a quoted value on a line with spaces before it, naming its first entry", () => {
    expect(findComposeFormProblem(`  MEMBER_SECRETS="alex:${SECRET_A}"\n`)).toEqual({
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
