import { describe, expect, it } from "vitest"
import {
  colonNameMessage,
  controlCharacterNameMessage,
  deviceAdvisory,
  linkAdvisory,
  windowsShortNameMessage,
} from "../../../__tests__/helpers/new-name-messages.js"
import {
  assertNewNameCharactersAllowed,
  assertNoWindowsShortName,
  describeNewNameLimits,
} from "../name-characters.js"

/** Names that are allowed and get no advisory. */
const PLAIN_NAMES = [
  { label: "a plain name", name: "Meeting notes.md" },
  { label: "accents and other scripts", name: "Résumé 会議 Ωμέγα.md" },
  { label: "an emoji joined with U+200D", name: "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}.md" },
  { label: "punctuation outside the lists", name: "-50% Q&A it's (final), v2.0_a+b=c!.md" },
  { label: "a no-break space", name: "a\u00A0b.md" },
  { label: "U+007E, just below the refused U+007F", name: "a~b.md" },
  { label: "U+0080, just above the refused U+007F", name: "a\u0080b.md" },
  { label: "a doubled percent sign", name: "a%%b.md" },
]

describe("assertNewNameCharactersAllowed", () => {
  it.each([
    { label: "U+0000", character: "\u0000" },
    { label: "U+0009", character: "\t" },
    { label: "U+000A", character: "\n" },
    { label: "U+001B", character: "\u001B" },
    { label: "U+001F", character: "\u001F" },
    { label: "U+007F", character: "\u007F" },
  ])("refuses a name holding $label", ({ label, character }) => {
    expect(() => assertNewNameCharactersAllowed({ addedPath: `a${character}b.md` })).toThrow(
      new Error(controlCharacterNameMessage(label)),
    )
  })

  it("refuses a name holding a colon and quotes it", () => {
    expect(() => assertNewNameCharactersAllowed({ addedPath: "Standup 10:30.md" })).toThrow(
      new Error(colonNameMessage("Standup 10:30.md")),
    )
  })

  it("refuses a new folder's name and quotes the whole added path", () => {
    expect(() => {
      assertNewNameCharactersAllowed({ addedPath: "Meeting 10:30/notes.md" })
    }).toThrow(new Error(colonNameMessage("Meeting 10:30/notes.md")))
  })

  it("reports the control character first when a name holds a colon too", () => {
    expect(() => {
      assertNewNameCharactersAllowed({ addedPath: "Standup 10:30\nAgenda.md" })
    }).toThrow(new Error(controlCharacterNameMessage("U+000A")))
  })

  it.each(PLAIN_NAMES)("allows $label", ({ name }) => {
    expect(() => assertNewNameCharactersAllowed({ addedPath: name })).not.toThrow()
  })

  it.each([
    { character: "*" },
    { character: "?" },
    { character: '"' },
    { character: "<" },
    { character: ">" },
    { character: "|" },
    { character: "#" },
    { character: "^" },
    { character: "[" },
    { character: "]" },
  ])("allows $character, which only some devices or links can't use", ({ character }) => {
    expect(() => {
      assertNewNameCharactersAllowed({ addedPath: `a${character}b.md` })
    }).not.toThrow()
  })

  it("allows a path that adds no name", () => {
    expect(() => assertNewNameCharactersAllowed({ addedPath: "" })).not.toThrow()
  })

  it.each([
    { label: "in its file name", sourcePath: "Inbox/Q: A.md" },
    { label: "in one of its folders", sourcePath: "Meeting 10:30/a.md" },
  ])("allows a colon the source path holds $label", ({ sourcePath }) => {
    expect(() => {
      assertNewNameCharactersAllowed({ addedPath: "Q: A (old).md", sourcePath })
    }).not.toThrow()
  })

  it("allows a control character the source path holds", () => {
    expect(() => {
      assertNewNameCharactersAllowed({ addedPath: "a\nc.md", sourcePath: "a\nb.md" })
    }).not.toThrow()
  })

  it("refuses a control character other than the one the source path holds", () => {
    expect(() => {
      assertNewNameCharactersAllowed({ addedPath: "a\n\tb.md", sourcePath: "a\nb.md" })
    }).toThrow(new Error(controlCharacterNameMessage("U+0009")))
  })

  it("refuses a colon when the source path holds only a control character", () => {
    expect(() => {
      assertNewNameCharactersAllowed({ addedPath: "a:b.md", sourcePath: "a\nb.md" })
    }).toThrow(new Error(colonNameMessage("a:b.md")))
  })
})

describe("assertNoWindowsShortName", () => {
  it.each([
    { label: "a short name with an extension", name: "MEETIN~1.md" },
    { label: "a short name with a hash", name: "MEEAE9~1.MD" },
    { label: "a short name in lowercase", name: "meetin~1.md" },
    { label: "a short name without an extension", name: "DAILYN~1" },
    { label: "one character before the tilde", name: "A~1.md" },
    { label: "an extension of three characters", name: "BOARD~1.CAN" },
    { label: "a number of two digits, eight characters in all", name: "NOTES~10.md" },
    { label: "a dot at the end", name: "DAILYN~1." },
    { label: "a space at the end", name: "DAILYN~1 " },
    { label: "a no-break space at the end", name: "DAILYN~1\u00A0" },
    { label: "a narrow no-break space after its extension", name: "BOARD~1.CAN\u202F" },
    { label: "letters outside ASCII", name: "会議録~1.md" },
    // Ten code points, and eight once Sync has composed the accents
    { label: "decomposed accents", name: "Re\u0301sume\u0301~1.md" },
  ])("refuses $label", ({ name }) => {
    expect(() => assertNoWindowsShortName(name)).toThrow(new Error(windowsShortNameMessage(name)))
  })

  it.each([
    { label: "nothing before the tilde", name: "~1.md" },
    { label: "nine characters before the extension", name: "NOTES~100.md" },
    { label: "an extension of four characters", name: "PHOTO~1.jpeg" },
    { label: "a longer extension", name: "NOTES~1.canvas" },
    { label: "two extensions", name: "NOTES~1.tar.gz" },
    { label: "a space before the tilde", name: "Week 1~4.md" },
    { label: "a no-break space before the tilde", name: "Week\u00A01~4.md" },
    { label: "a dot before the tilde", name: "v1.2~3.md" },
    { label: "a number that starts with 0", name: "NOTES~0.md" },
    { label: "a letter after the number", name: "NOTES~1a.md" },
    { label: "a tilde without a number", name: "NOTES~.md" },
    { label: "a tilde between letters", name: "a~b.md" },
  ])("allows $label", ({ name }) => {
    expect(() => assertNoWindowsShortName(name)).not.toThrow()
  })

  it("names the new folder that has the form, not the whole path", () => {
    expect(() => assertNoWindowsShortName("Work/MEETIN~1/plan.md")).toThrow(
      new Error(windowsShortNameMessage("MEETIN~1")),
    )
  })

  it("allows a path that adds no name", () => {
    expect(() => assertNoWindowsShortName("")).not.toThrow()
  })
})

describe("describeNewNameLimits", () => {
  it.each([
    { character: "*", quotedCharacter: '"*"' },
    { character: "?", quotedCharacter: '"?"' },
    { character: '"', quotedCharacter: `'"'` },
    { character: "<", quotedCharacter: '"<"' },
    { character: ">", quotedCharacter: '">"' },
  ])("names Windows and Android for $character", ({ character, quotedCharacter }) => {
    const name = `a${character}b.md`

    expect(describeNewNameLimits({ addedPath: name })).toEqual([
      deviceAdvisory({ quotedCharacter, addedPath: name }),
    ])
  })

  it.each([{ character: "#" }, { character: "^" }, { character: "[" }, { character: "]" }])(
    "says links may not work for $character",
    ({ character }) => {
      const name = `a${character}b.md`

      expect(describeNewNameLimits({ addedPath: name })).toEqual([
        linkAdvisory({ quotedCharacter: `"${character}"`, addedPath: name }),
      ])
    },
  )

  it("gives both advisories for a pipe", () => {
    expect(describeNewNameLimits({ addedPath: "Docs | Temporal.md" })).toEqual([
      deviceAdvisory({ quotedCharacter: '"|"', addedPath: "Docs | Temporal.md" }),
      linkAdvisory({ quotedCharacter: '"|"', addedPath: "Docs | Temporal.md" }),
    ])
  })

  it("lists every character of a kind in one sentence", () => {
    expect(describeNewNameLimits({ addedPath: 'Q? [a]/say "hi".md' })).toEqual([
      `Windows and Android can't store "?" and '"' in a name, so "Q? [a]/say "hi".md" can't be kept on a device that runs either; a name without them can.`,
      `Links to "Q? [a]/say "hi".md" may not work, because Obsidian uses "[" and "]" in link syntax; a name without them avoids that.`,
    ])
  })

  it.each(PLAIN_NAMES)("says nothing about $label", ({ name }) => {
    expect(describeNewNameLimits({ addedPath: name })).toEqual([])
  })

  it("says nothing when the path adds no name", () => {
    expect(describeNewNameLimits({ addedPath: "" })).toEqual([])
  })

  it.each([
    { label: "in its file name", sourcePath: "Inbox/What?.md" },
    { label: "in one of its folders", sourcePath: "Questions?/what.md" },
  ])("leaves out a device character the source path holds $label", ({ sourcePath }) => {
    expect(describeNewNameLimits({ addedPath: "What next?.md", sourcePath })).toEqual([])
  })

  it("names only the device character the source path lacks", () => {
    expect(
      describeNewNameLimits({ addedPath: "What* next?.md", sourcePath: "Inbox/What?.md" }),
    ).toEqual([deviceAdvisory({ quotedCharacter: '"*"', addedPath: "What* next?.md" })])
  })

  it("leaves out a link character the source's file name holds", () => {
    expect(describeNewNameLimits({ addedPath: "C# notes.md", sourcePath: "Inbox/C#.md" })).toEqual(
      [],
    )
  })

  it("keeps a link character that only the source's folder holds", () => {
    expect(describeNewNameLimits({ addedPath: "C# notes.md", sourcePath: "C#/notes.md" })).toEqual([
      linkAdvisory({ quotedCharacter: '"#"', addedPath: "C# notes.md" }),
    ])
  })
})
