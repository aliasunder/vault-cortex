import { describe, expect, it } from "vitest"
import {
  joinNoteKeepingBlock,
  mergeFrontmatter,
  parseNote,
  splitNoteKeepingBlock,
  UnsupportedPropertiesBlockError,
} from "../frontmatter.js"
import { mergePropertiesIntoBlock, rewritePropertyTexts } from "../properties-block-edits.js"
import {
  createRandomSource,
  GENERATED_LINK,
  generatePropertiesBlock,
} from "./helpers/random-properties-blocks.js"

/** Written as a code point so no invisible literal hides in the source. */
const BOM = String.fromCharCode(0xfeff)

/** The seeded tests parse about 5,000 blocks, about 3 s on a busy machine. The
 *  time is not what they check, so the limit only stops a hang. */
const SEEDED_TEST_TIMEOUT_MS = 30_000

/** Merges into a block given as the lines between its `---` lines. */
const mergeIntoLines = (blockLines: string, updates: Record<string, unknown>): string => {
  return mergePropertiesIntoBlock({ textBeforeBody: `---\n${blockLines}---\n`, updates })
}

const catchThrown = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error("expected the call to throw, but it returned")
}

/** The parts of a properties-block refusal callers rely on, or null when the throw is anything else. */
const describeRefusal = (thrown: unknown): { kind: string; message: string } | null => {
  if (!(thrown instanceof UnsupportedPropertiesBlockError)) return null
  return { kind: thrown.kind, message: thrown.message }
}

/** Every ordered choice of any of `items`, the empty one included. */
const listOrderedSubsets = (items: readonly string[]): string[][] => {
  const longerSubsets = items.flatMap((item) => {
    const otherItems = items.filter((otherItem) => otherItem !== item)
    return listOrderedSubsets(otherItems).map((subset) => [item, ...subset])
  })
  return [[], ...longerSubsets]
}

/** Every update that gives each of `names` one of `values`. */
const listUpdates = (
  names: readonly string[],
  values: readonly unknown[],
): Record<string, unknown>[] => {
  const [firstName, ...otherNames] = names

  if (firstName === undefined) return [{}]
  return values.flatMap((value) => {
    return listUpdates(otherNames, values).map((update) => ({ [firstName]: value, ...update }))
  })
}

/** A merge's text, or "refused" when the note spells the property in two ways. */
const mergeOrRefuse = (params: Parameters<typeof mergePropertiesIntoBlock>[0]): string => {
  try {
    return mergePropertiesIntoBlock(params)
  } catch (error) {
    if (describeRefusal(error)?.kind === "two-spellings") return "refused"
    throw error
  }
}

// ── mergePropertiesIntoBlock ────────────────────────────────────

describe("mergePropertiesIntoBlock", () => {
  /** Everything a block dumped from its parsed values would change. */
  const HAND_WRITTEN_LINES = [
    "# review states",
    "status: draft  # draft | review | done",
    "",
    "id: 12345678901234567890",
    "lead: 007",
    "ver: 1.0",
    "hex: 0x1F",
    "tags: [a, b]   # topics",
    "title: 'Quoted'",
    "base: &b [x]",
    "copy: *b",
    "folded: >",
    "  one",
    "  two",
    "# end",
    "",
  ].join("\n")

  it("replaces one property and keeps every other line and the comment beside its value", () => {
    expect(mergeIntoLines(HAND_WRITTEN_LINES, { status: "review" })).toBe(
      `---\n${HAND_WRITTEN_LINES.replace("status: draft ", "status: review ")}---\n`,
    )
  })

  it("removes one property and keeps the comment above it", () => {
    expect(mergeIntoLines(HAND_WRITTEN_LINES, { status: null })).toBe(
      `---\n${HAND_WRITTEN_LINES.replace("status: draft  # draft | review | done\n", "")}---\n`,
    )
  })

  it("adds new properties at the end of the block, in the order given", () => {
    expect(mergeIntoLines(HAND_WRITTEN_LINES, { zeta: 1, alpha: ["p", "q"] })).toBe(
      `---\n${HAND_WRITTEN_LINES}zeta: 1\nalpha:\n  - p\n  - q\n---\n`,
    )
  })

  it.each([
    {
      label: "a value becomes a list, and its comment moves to the key's line",
      blockLines: "tags: a  # topics\nlead: 007\n",
      updates: { tags: ["a", "b"] },
      mergedLines: "tags:  # topics\n  - a\n  - b\nlead: 007\n",
    },
    {
      label: "a list becomes a value, and the comment on its key's line stays",
      blockLines: "tags: # topics\n  - a # first\n  - b\nlead: 007\n",
      updates: { tags: "c" },
      mergedLines: "tags: c # topics\nlead: 007\n",
    },
    {
      label: "a list whose brackets span lines is replaced, and the comment after them stays",
      blockLines: "tags: [\n  a,\n  b\n]  # topics\nlead: 007\n",
      updates: { tags: "c" },
      mergedLines: "tags: c  # topics\nlead: 007\n",
    },
    {
      label: "a comment between the key and its list stays on its own line",
      blockLines: "tags:\n# topics\n- a\nlead: 007\n",
      updates: { tags: ["b"] },
      mergedLines: "tags:\n# topics\n  - b\nlead: 007\n",
    },
    {
      label: "a text of several lines gets a new one, and the comment after its | stays",
      blockLines: "text: |  # summary\n  old\n  text\nlead: 007\n",
      updates: { text: "new\ntext" },
      mergedLines: "text: |-  # summary\n  new\n  text\nlead: 007\n",
    },
    {
      label: "a value longer than 80 characters stays on one line with its comment",
      blockLines: "summary: x # short\nlead: 007\n",
      updates: { summary: `${"word ".repeat(20)}end` },
      mergedLines: `summary: ${"word ".repeat(20)}end # short\nlead: 007\n`,
    },
    {
      label: "an empty property is filled, and the comment for the next one stays above it",
      blockLines: "due:\n# draft | review | done\nstage: draft\n",
      updates: { due: "2026-01-01" },
      mergedLines: "due: 2026-01-01\n# draft | review | done\nstage: draft\n",
    },
    {
      label: "an empty property is removed, and the comment for the next one stays",
      blockLines: "due:\n# draft | review | done\nstage: draft\n",
      updates: { due: null },
      mergedLines: "# draft | review | done\nstage: draft\n",
    },
    {
      label: "a list is replaced above two comments",
      blockLines: "tags:\n  - a\n  # - b disabled\n# dates\ndue: 2026\n",
      updates: { tags: ["x"] },
      mergedLines: "tags:\n  - x\n  # - b disabled\n# dates\ndue: 2026\n",
    },
    {
      label: "a nested list is removed above a comment at the block's own indentation",
      blockLines: "meta:\n  list:\n  - a\n  # - b disabled\n# dates\ndue: 2026\n",
      updates: { meta: null },
      mergedLines: "# - b disabled\n# dates\ndue: 2026\n",
    },
    {
      label: "a list is removed between a text and a comment that would join the text",
      blockLines:
        "summary: |-\n  one\n  two\ntags:\n  - a\n\n  # - b disabled\nid: 12345678901234567890 # tracker\n",
      updates: { tags: null },
      mergedLines:
        "summary: |-\n  one\n  two\n\n# - b disabled\nid: 12345678901234567890 # tracker\n",
    },
    {
      label: "a comment that would join a text moves to an indented block's own indentation",
      blockLines: "  summary: |-\n    one\n  gone: 1\n    # about lead\n  lead: 007\n",
      updates: { gone: null },
      mergedLines: "  summary: |-\n    one\n  # about lead\n  lead: 007\n",
    },
    {
      label: "a property is removed between a text and a blank line that would join the text",
      blockLines: "summary: |-\n  one\ngone: 1\n    \nid: 12345678901234567890 # tracker\n",
      updates: { gone: null },
      mergedLines: "summary: |-\n  one\n\nid: 12345678901234567890 # tracker\n",
    },
    {
      label: "a quoted key is replaced under its own spelling",
      blockLines: "'quoted key': a\nlead: 007\n",
      updates: { "quoted key": "b" },
      mergedLines: "'quoted key': b\nlead: 007\n",
    },
    {
      label: "a numeric key is replaced by its text name",
      blockLines: "7: a\nlead: 007\n",
      updates: { "7": "b" },
      mergedLines: "7: b\nlead: 007\n",
    },
    {
      label: "a property with an empty name is replaced",
      blockLines: ": a\nlead: 007\n",
      updates: { "": "b" },
      mergedLines: ": b\nlead: 007\n",
    },
    {
      label: "a key with an anchor keeps it",
      blockLines: "&key name: a\nlead: 007\n",
      updates: { name: "b" },
      mergedLines: "&key name: b\nlead: 007\n",
    },
    {
      label: "a key written with ? keeps its form",
      blockLines: "? name\n: a\nlead: 007\n",
      updates: { name: "b" },
      mergedLines: "? name\n: b\nlead: 007\n",
    },
    {
      label: "a comment between a ? key and its colon stays where it is",
      blockLines: "? name\n# about name\n: a\nlead: 007\n",
      updates: { name: "b" },
      mergedLines: "? name\n# about name\n: b\nlead: 007\n",
    },
    {
      label: "a block indented as a whole keeps its indentation",
      blockLines: "  lead: 007\n  tags: a # topics\n",
      updates: { tags: ["a"], text: "one\ntwo" },
      mergedLines: "  lead: 007\n  tags: # topics\n    - a\n  text: |-\n    one\n    two\n",
    },
    {
      label: "a tag on another property stays",
      blockLines: "when: !!timestamp 2024-01-01\nstatus: draft\n",
      updates: { status: "done" },
      mergedLines: "when: !!timestamp 2024-01-01\nstatus: done\n",
    },
    {
      label: "a tagged property is removed",
      blockLines: "when: !!timestamp 2024-01-01\nlead: 007\n",
      updates: { when: null },
      mergedLines: "lead: 007\n",
    },
    {
      label: "a property is added to a comment-only block",
      blockLines: "# kept for later\n",
      updates: { status: "draft" },
      mergedLines: "# kept for later\nstatus: draft\n",
    },
    {
      label: "a property is added to an empty block",
      blockLines: "",
      updates: { status: "draft" },
      mergedLines: "status: draft\n",
    },
    {
      label: "a property is added below a text that keeps its trailing blank lines",
      blockLines: "lead: 007\ntext: |+\n  A\n\n\n",
      updates: { status: "draft" },
      mergedLines: "lead: 007\ntext: |+\n  A\n\n\nstatus: draft\n",
    },
    {
      label: "the last property is removed and a comment is left",
      blockLines: "# kept for later\nstatus: draft\n",
      updates: { status: null },
      mergedLines: "# kept for later\n",
    },
  ])("$label", ({ blockLines, updates, mergedLines }) => {
    expect(mergeIntoLines(blockLines, updates)).toBe(`---\n${mergedLines}---\n`)
  })

  describe("a property the server reads in any letter case", () => {
    it.each([
      {
        label: "tags replaces the value under Tags and keeps the comment beside it",
        blockLines: "id: 007\nTags: [a]  # topics\nlead: 1.0\n",
        updates: { tags: ["a", "b"] },
        mergedLines: "id: 007\nTags:  # topics\n  - a\n  - b\nlead: 1.0\n",
      },
      {
        label: "Tags replaces the value under tags",
        blockLines: "tags: [a]\nlead: 007\n",
        updates: { Tags: ["b"] },
        mergedLines: "tags:\n  - b\nlead: 007\n",
      },
      {
        label: "null for tags removes Tags",
        blockLines: "Tags: [a]\nlead: 007\n",
        updates: { tags: null },
        mergedLines: "lead: 007\n",
      },
      {
        label: "tags fills an empty Tags",
        blockLines: "Tags:\nlead: 007\n",
        updates: { tags: ["a"] },
        mergedLines: "Tags:\n  - a\nlead: 007\n",
      },
      {
        label: "tags equal to the value under Tags changes nothing",
        blockLines: "Tags: [a, b]\nlead: 007\n",
        updates: { tags: ["a", "b"] },
        mergedLines: "Tags: [a, b]\nlead: 007\n",
      },
      {
        label: "aliases replaces the value under Aliases",
        blockLines: "Aliases: [Mom]\nlead: 007\n",
        updates: { aliases: ["Mom", "Ma"] },
        mergedLines: "Aliases:\n  - Mom\n  - Ma\nlead: 007\n",
      },
      {
        label: "null for aliases removes Aliases",
        blockLines: "Aliases: [Mom]\nlead: 007\n",
        updates: { aliases: null },
        mergedLines: "lead: 007\n",
      },
      {
        label: "tags, aliases and a new property are written in one merge",
        blockLines: "Aliases: [Mom]\nTAGS: [a]\n",
        updates: { tags: ["b"], status: "draft", aliases: ["Ma"] },
        mergedLines: "Aliases:\n  - Ma\nTAGS:\n  - b\nstatus: draft\n",
      },
      {
        label: "Tags is added as given to a note with no spelling of it",
        blockLines: "lead: 007\n",
        updates: { Tags: ["b"] },
        mergedLines: "lead: 007\nTags:\n  - b\n",
      },
      {
        label: "tags in a JSON block replaces the value under Tags",
        blockLines: '{"Tags": ["a"], "ver": 1.0}\n',
        updates: { tags: ["b"] },
        mergedLines: '"Tags":\n  - b\n"ver": 1.0\n',
      },
      {
        label: "tags in a block written again from its values replaces the value under Tags",
        blockLines: "{Tags: [a], lead: 007}\n",
        updates: { tags: ["b"] },
        mergedLines: "Tags:\n  - b\nlead: 7\n",
      },
    ])("$label", ({ blockLines, updates, mergedLines }) => {
      expect(mergeIntoLines(blockLines, updates)).toBe(`---\n${mergedLines}---\n`)
    })

    it.each([
      {
        label: "Tags is renamed to tags",
        blockLines: "Tags: [a]\nlead: 007\n",
        updates: { Tags: null, tags: ["b"] },
        mergedLines: "lead: 007\ntags:\n  - b\n",
      },
      {
        label: "Tags is renamed to tags when the new name comes first",
        blockLines: "Tags: [a]\nlead: 007\n",
        updates: { tags: ["b"], Tags: null },
        mergedLines: "lead: 007\ntags:\n  - b\n",
      },
      {
        label: "each spelling gets its own value",
        blockLines: "Tags: [a]\n",
        updates: { tags: ["c"], Tags: ["b"] },
        mergedLines: "Tags:\n  - b\ntags:\n  - c\n",
      },
      {
        label: "null for the spelling the note lacks leaves the other's new value",
        blockLines: "Tags: [a]\n",
        updates: { tags: null, Tags: ["b"] },
        mergedLines: "Tags:\n  - b\n",
      },
      {
        label: "both are added to a note with neither",
        blockLines: "lead: 007\n",
        updates: { Tags: ["b"], tags: ["c"] },
        mergedLines: "lead: 007\nTags:\n  - b\ntags:\n  - c\n",
      },
    ])("is written as given when the updates name the note's own key too: $label", (mergeCase) => {
      const { blockLines, updates, mergedLines } = mergeCase

      expect(mergeIntoLines(blockLines, updates)).toBe(`---\n${mergedLines}---\n`)
    })

    it("goes to the note's key under a third spelling when the updates name two others", () => {
      expect(mergeIntoLines("TAGS: [a]\n", { Tags: null, tags: ["b"] })).toBe(
        "---\ntags:\n  - b\n---\n",
      )
    })

    describe("on a note that spells it in two ways", () => {
      it.each([
        {
          label: "a value for the first key changes only that key",
          blockLines: "Tags: [a]\ntags: [x]\n",
          updates: { Tags: ["b"] },
          mergedLines: "Tags:\n  - b\ntags: [x]\n",
        },
        {
          label: "the first key's own value and null for the other remove the other",
          blockLines: "Tags: [a]  # topics\ntags: [x]\n",
          updates: { Tags: ["a"], tags: null },
          mergedLines: "Tags: [a]  # topics\n",
        },
        {
          label: "null for the first key and the other's own value keep the other",
          blockLines: "Tags: [a]\ntags: [x]\n",
          updates: { Tags: null, tags: ["x"] },
          mergedLines: "tags: [x]\n",
        },
        {
          label: "null for both removes both",
          blockLines: "Tags: [a]\ntags: [x]\nlead: 007\n",
          updates: { Tags: null, tags: null },
          mergedLines: "lead: 007\n",
        },
        {
          label: "another property is written",
          blockLines: "Tags: [a]\ntags: [x]\n",
          updates: { status: "done" },
          mergedLines: "Tags: [a]\ntags: [x]\nstatus: done\n",
        },
        {
          label: "tags are written beside two spellings of aliases",
          blockLines: "Aliases: [Mom]\naliases: [Ma]\nTags: [a]\n",
          updates: { tags: ["b"] },
          mergedLines: "Aliases: [Mom]\naliases: [Ma]\nTags:\n  - b\n",
        },
      ])("writes the update as given: $label", ({ blockLines, updates, mergedLines }) => {
        expect(mergeIntoLines(blockLines, updates)).toBe(`---\n${mergedLines}---\n`)
      })

      it.each([
        {
          label: "a value for the second key",
          blockLines: "Tags: [a]\ntags: [x]\n",
          updates: { tags: ["b"] },
          message:
            'note spells one property in more than one way ("Tags", "tags"), and only "Tags" is read',
        },
        {
          label: "null for the second key",
          blockLines: "Tags: [a]\ntags: [x]\n",
          updates: { tags: null },
          message:
            'note spells one property in more than one way ("Tags", "tags"), and only "Tags" is read',
        },
        {
          label: "null for the first key",
          blockLines: "Tags: [a]\ntags: [x]\n",
          updates: { Tags: null },
          message:
            'note spells one property in more than one way ("Tags", "tags"), and only "Tags" is read',
        },
        {
          label: "a value for a spelling the note lacks",
          blockLines: "Tags: [a]\ntags: [x]\n",
          updates: { TAGS: ["b"] },
          message:
            'note spells one property in more than one way ("Tags", "tags"), and only "Tags" is read',
        },
        {
          label: "nulls for two of three keys",
          blockLines: "Tags: [a]\ntags: [x]\nTAGS: [y]\n",
          updates: { Tags: null, tags: null },
          message:
            'note spells one property in more than one way ("Tags", "tags", "TAGS"), and only "Tags" is read',
        },
        {
          label: "null for the second spelling of aliases",
          blockLines: "aliases: [Mom]\nAliases: [Ma]\n",
          updates: { Aliases: null },
          message:
            'note spells one property in more than one way ("aliases", "Aliases"), and only "aliases" is read',
        },
      ])("refuses $label", ({ blockLines, updates, message }) => {
        const thrown = catchThrown(() => mergeIntoLines(blockLines, updates))

        expect(describeRefusal(thrown)).toEqual({ kind: "two-spellings", message })
      })
    })

    it.each([
      { property: "tags", spellings: ["tags", "Tags", "TAGS"] },
      { property: "aliases", spellings: ["aliases", "Aliases", "ALIASES"] },
    ])("never changes the note when an update of $property is sent again", ({ spellings }) => {
      const updateValues = [["new"], null]
      const notes = listOrderedSubsets(spellings).map((noteSpellings) => {
        return noteSpellings.map((name) => `${name}: [${name}]\n`).join("")
      })
      const updatesList = listOrderedSubsets(spellings)
        .filter((names) => names.length > 0)
        .flatMap((names) => listUpdates(names, updateValues))

      const refusedFirstSends: string[] = []
      const changedByRepeat: string[] = []
      for (const blockLines of notes) {
        for (const updates of updatesList) {
          const label = `${blockLines} ${JSON.stringify(updates)}`
          const textBeforeBody = `---\n${blockLines}lead: 007\n---\n`
          const firstSend = mergeOrRefuse({ textBeforeBody, updates })

          if (firstSend === "refused") {
            refusedFirstSends.push(label)
            continue
          }
          const secondSend = mergeOrRefuse({ textBeforeBody: firstSend, updates })
          const isUnchanged = secondSend === firstSend || secondSend === "refused"

          if (!isUnchanged) changedByRepeat.push(label)
        }
      }

      expect(changedByRepeat).toEqual([])
      // 16 notes by 78 updates, so an enumeration that refused or skipped more
      // than the rule says could not pass
      expect(notes.length * updatesList.length).toBe(1248)
      expect(refusedFirstSends).toHaveLength(228)
    })

    it("refuses to replace a Tags value that has a YAML tag", () => {
      const thrown = catchThrown(() => mergeIntoLines("Tags: !done [a]\n", { tags: ["b"] }))

      expect(describeRefusal(thrown)).toEqual({
        kind: "explicit-tag",
        message: "properties block uses the YAML tag !done, which rewriting the note would drop",
      })
    })
  })

  it("adds a property whose name differs from an existing one only in letter case", () => {
    expect(mergeIntoLines("Status: draft\nID: 007\n", { status: "done", id: "x" })).toBe(
      "---\nStatus: draft\nID: 007\nstatus: done\nid: x\n---\n",
    )
  })

  it("leaves no block when the last property goes and only blank lines are left", () => {
    expect(mergeIntoLines("\nstatus: draft\n\n", { status: null })).toBe("")
  })

  it("writes a new block from the updates when the note has none", () => {
    expect(
      mergePropertiesIntoBlock({
        textBeforeBody: "",
        updates: { status: "draft", tags: ["a"], ghost: null },
      }),
    ).toBe("---\nstatus: draft\ntags:\n  - a\n---\n")
  })

  it.each([
    { label: "no updates", updates: {} },
    { label: "null for a property that does not exist", updates: { ghost: null } },
    { label: "a value equal to the current one", updates: { status: "draft", tags: ["a", "b"] } },
    // A 20-digit ID reads as a rounded number, which is what a caller sends back
    {
      label: "numbers sent back as they were read",
      updates: { id: Number("12345678901234567890"), lead: 7, ver: 1, hex: 31 },
    },
  ])("returns the text unchanged for $label", ({ updates }) => {
    expect(mergeIntoLines(HAND_WRITTEN_LINES, updates)).toBe(`---\n${HAND_WRITTEN_LINES}---\n`)
  })

  it("returns the text unchanged when a last text with trailing blank lines is sent back as it was read", () => {
    const textBeforeBody = "---\nlead: 007\ntext: |+\n  A\n\n---\n"
    const { text } = parseNote(textBeforeBody).data

    // Every read leaves out the line break before the closer
    expect(text).toBe("A\n")
    expect(mergePropertiesIntoBlock({ textBeforeBody, updates: { text } })).toBe(textBeforeBody)
  })

  it("writes a text of several lines in double quotes when a comment below would join it", () => {
    const blockLines = "meta:\n    old: x\n  # about lead\nlead: 007\n"

    expect(mergeIntoLines(blockLines, { meta: "one\ntwo" })).toBe(
      '---\nmeta: "one\\ntwo"\n  # about lead\nlead: 007\n---\n',
    )
  })

  it("keeps the comment outside the quotes when that text holds a double quote", () => {
    const blockLines = "say: x # words\n  # hint\nlead: 007\n"

    expect(mergeIntoLines(blockLines, { say: 'say "hi"\nline two' })).toBe(
      '---\nsay: "say \\"hi\\"\\nline two" # words\n  # hint\nlead: 007\n---\n',
    )
  })

  it("keeps the comment outside the quotes when that text is long", () => {
    const longLine = "a line longer than the forty characters a dumper wraps at"
    const blockLines = "say: x # words\n  # hint\nlead: 007\n"

    expect(mergeIntoLines(blockLines, { say: `${longLine}\nline two` })).toBe(
      `---\nsay: "${longLine}\\nline two" # words\n  # hint\nlead: 007\n---\n`,
    )
  })

  describe("a JSON block", () => {
    it("puts each property on its own line and keeps the source of the values it does not change", () => {
      const jsonLines =
        '{\n  "status": "draft",\n  "id": 12345678901234567890,\n  "meta": {\n    "ver": 1.0\n  }\n}\n'

      expect(mergeIntoLines(jsonLines, { status: "review", lead: 7 })).toBe(
        [
          "---",
          '"status": review',
          '"id": 12345678901234567890',
          '"meta": {',
          '      "ver": 1.0',
          "    }",
          "lead: 7",
          "---",
          "",
        ].join("\n"),
      )
    })

    it("starts every property at the line's start when the mapping is indented", () => {
      const jsonLines = '  {"id": 12345678901234567890, "status": "draft"}\n'

      expect(mergeIntoLines(jsonLines, { status: "review" })).toBe(
        '---\n"id": 12345678901234567890\n"status": review\n---\n',
      )
    })

    it("keeps a name that starts with --- in its quotes", () => {
      expect(mergeIntoLines('{"---rule": 1.0, "status": "draft"}\n', { status: "review" })).toBe(
        '---\n"---rule": 1.0\n"status": review\n---\n',
      )
    })

    it("adds the first property to empty braces", () => {
      expect(mergeIntoLines("{}\n", { status: "draft" })).toBe("---\nstatus: draft\n---\n")
    })

    it("returns the text unchanged when the merge changes nothing", () => {
      expect(mergeIntoLines('{"id": 12345678901234567890}\n', { ghost: null })).toBe(
        '---\n{"id": 12345678901234567890}\n---\n',
      )
    })

    it("leaves no block when its last property is removed", () => {
      expect(mergeIntoLines('{"status": "draft"}\n', { status: null })).toBe("")
    })
  })

  describe("a block that cannot be edited in its text is written from its merged values", () => {
    it.each([
      {
        label: "the anchor of a removed property is used by another",
        blockLines: "base: &b [x]\ncopy: *b\n",
        updates: { base: null },
        mergedLines: "copy:\n  - x\n",
      },
      {
        label: "a property is removed below a text that keeps its trailing blank lines",
        blockLines: "text: |+\n  A\n\ngone: 1\n\nlast: 2\n",
        updates: { gone: null },
        mergedLines: "text: |+\n  A\n\nlast: 2\n",
      },
      {
        label: "the block holds only ~",
        blockLines: "~\n",
        updates: { status: "draft" },
        mergedLines: "status: draft\n",
      },
      {
        label: "a property is added below a ... line",
        blockLines: "lead: 1\n...\n",
        updates: { status: "draft" },
        mergedLines: "lead: 1\nstatus: draft\n",
      },
      {
        label: "a last line that holds only a tab would make the edited note unreadable",
        blockLines: "lead: 007\ntags: a\n  # topics\n\t\n",
        updates: { tags: ["b"] },
        mergedLines: "lead: 7\ntags:\n  - b\n",
      },
      {
        label: "a key written with ? has no value yet",
        blockLines: "? due\nlead: 1\n",
        updates: { due: "2026" },
        mergedLines: 'due: "2026"\nlead: 1\n',
      },
      {
        label: "the changed property's name is an alias",
        blockLines: "field: &f status\n*f : draft\n",
        updates: { status: "done" },
        mergedLines: "field: status\nstatus: done\n",
      },
      {
        label: "the changed property's name is a list",
        blockLines: "? [a, b]\n: c\nlead: 007\n",
        updates: { "[ a, b ]": "y" },
        mergedLines: '"[ a, b ]": y\nlead: 7\n',
      },
      {
        label: "the properties are in braces and are not JSON",
        blockLines: "{lead: 007, ---rule: 1, status: draft}\n",
        updates: { status: "done" },
        mergedLines: 'lead: 7\n"---rule": 1\nstatus: done\n',
      },
      {
        label: "and keeps every digit of its whole numbers",
        blockLines:
          "{id: 12345678901234567890, ids: [-98765432109876543210, 1.5, 0x1F, -0, 1e30], status: draft}\n",
        updates: { status: "done" },
        mergedLines:
          "id: 12345678901234567890\nids:\n  - -98765432109876543210\n  - 1.5\n  - 31\n  - -0\n  - 1e+30\nstatus: done\n",
      },
      {
        label: "and removes a property by the name a read gives its long number",
        blockLines: "{12345678901234567890: a, status: draft}\n",
        updates: { "12345678901234567000": null },
        mergedLines: "status: draft\n",
      },
      {
        label: "and removes a property whose name is an alias of a long number",
        blockLines: "id: &a 12345678901234567890\n*a : x\nstatus: draft\n",
        updates: { "12345678901234567000": null },
        mergedLines: "id: 12345678901234567000\nstatus: draft\n",
      },
    ])("$label", ({ blockLines, updates, mergedLines }) => {
      expect(mergeIntoLines(blockLines, updates)).toBe(`---\n${mergedLines}---\n`)
    })

    it("is not needed for a change beside names that are an alias or a list", () => {
      expect(
        mergeIntoLines("field: &f status\n*f : draft # state\n? [a, b]\n: c\nlead: 007\nx: 1\n", {
          x: 2,
        }),
      ).toBe("---\nfield: &f status\n*f : draft # state\n? [a, b]\n: c\nlead: 007\nx: 2\n---\n")
    })

    it("removes a property that has a tag itself", () => {
      expect(mergeIntoLines("a: !!str &x 1\nb: *x\nlead: 007\n", { a: null })).toBe(
        '---\nb: "1"\nlead: 7\n---\n',
      )
    })

    it("refuses a tag the rebuild would drop", () => {
      const thrown = catchThrown(() => {
        return mergeIntoLines("base: &b [x]\ncopy: *b\nstatus: !done\n", { base: null })
      })

      expect(describeRefusal(thrown)).toEqual({
        kind: "explicit-tag",
        message: "properties block uses the YAML tag !done, which rewriting the note would drop",
      })
    })
  })

  it.each([
    { label: "a custom tag", blockLines: "a: !done\n", tag: "!done" },
    { label: "the bare ! tag", blockLines: "a: ! 12\n", tag: "!" },
    { label: "a !!str tag", blockLines: "a: !!str 123\n", tag: "!!str" },
    { label: "a !!timestamp tag", blockLines: "a: !!timestamp 2024-01-01\n", tag: "!!timestamp" },
    { label: "a !!map tag on a list", blockLines: "a: !!map [one, two]\n", tag: "!!map" },
    { label: "a tag inside a list", blockLines: "a:\n  - x\n  - !one y\n", tag: "!one" },
    { label: "a tag in a {…} block", blockLines: "{a: !done x}\n", tag: "!done" },
    {
      label: "two tags, naming the first in the value",
      blockLines: "a: [!one x, !two y]\n",
      tag: "!one",
    },
  ])("refuses to replace a value that has $label", ({ blockLines, tag }) => {
    const thrown = catchThrown(() => mergeIntoLines(blockLines, { a: "new" }))

    expect(describeRefusal(thrown)).toEqual({
      kind: "explicit-tag",
      message: `properties block uses the YAML tag ${tag}, which rewriting the note would drop`,
    })
  })

  it.each([
    {
      label: "invalid YAML, at the line and column a read reports",
      blockLines: "title: [unclosed\n",
      kind: "invalid-yaml",
      message:
        "properties block is not valid YAML at line 2, column 17: Flow sequence in block collection must be sufficiently indented and end with a ]",
    },
    {
      label: "a list",
      blockLines: "- a\n- b\n",
      kind: "not-key-value",
      message:
        "properties block holds a list, not key-value pairs, so rewriting the note would delete it",
    },
    {
      label: "a tagged list as a list, not a tag",
      blockLines: "!!seq\n- a\n- b\n",
      kind: "not-key-value",
      message:
        "properties block holds a list, not key-value pairs, so rewriting the note would delete it",
    },
    {
      label: "a single value",
      blockLines: "Just a paragraph.\n",
      kind: "not-key-value",
      message:
        "properties block holds a single value, not key-value pairs (a --- line at the top and a later --- line make a properties block), so rewriting the note would delete it",
    },
  ])("refuses $label", ({ blockLines, kind, message }) => {
    const thrown = catchThrown(() => mergeIntoLines(blockLines, { status: "draft" }))

    expect(describeRefusal(thrown)).toEqual({ kind, message })
  })

  it.each([
    {
      label: "a CRLF note",
      note: "---\r\nlead: 007\r\nstatus: draft # state\r\n---\r\nbody\r\n",
      merged: "---\nlead: 007\nstatus: done # state\n---\nbody\r\n",
    },
    {
      label: "a note with a BOM",
      note: `${BOM}---\nlead: 007\nstatus: draft # state\n---\nbody\n`,
      merged: "---\nlead: 007\nstatus: done # state\n---\nbody\n",
    },
    {
      label: "a ---- closer",
      note: "---\nlead: 007\nstatus: draft # state\n----\nbody\n",
      merged: "---\nlead: 007\nstatus: done # state\n---\n-\nbody\n",
    },
    {
      label: "a closer at the end of the note",
      note: "---\nlead: 007\nstatus: draft # state\n---",
      merged: "---\nlead: 007\nstatus: done # state\n---\n\n",
    },
  ])("merges into the block of $label", ({ note, merged }) => {
    const { textBeforeBody, body } = splitNoteKeepingBlock(note)
    const mergedTextBeforeBody = mergePropertiesIntoBlock({
      textBeforeBody,
      updates: { status: "done" },
    })

    expect(joinNoteKeepingBlock({ textBeforeBody: mergedTextBeforeBody, body })).toBe(merged)
  })

  it(
    "keeps every untouched property and every comment on its own line in 1,000 fixed-seed blocks",
    { timeout: SEEDED_TEST_TIMEOUT_MS },
    () => {
      const random = createRandomSource(0x2f6e2b1)
      const newValues = [null, "x", ["p", "q"], 5, "one\ntwo", { n: null }, "", [], "a: b # c"]
      const updatedNames = ["status", "tags", "7", "quoted key", "anchored", "due", "new"]

      for (let blockCount = 0; blockCount < 1000; blockCount += 1) {
        const { textBeforeBody, properties, ownLineComments } = generatePropertiesBlock(random)
        const updates = Object.fromEntries(
          updatedNames
            .filter(() => random.chance(0.35))
            .map((name): [string, unknown] => [name, random.pick(newValues)]),
        )
        const merged = mergePropertiesIntoBlock({ textBeforeBody, updates })
        const expectedData = mergeFrontmatter(parseNote(textBeforeBody).data, updates)
        const untouchedTexts = properties
          .filter(({ name }) => !Object.hasOwn(updates, name))
          .map(({ ownText }) => ownText)

        // The failing block and its updates are part of the comparison, so a
        // failure shows how to reproduce it
        expect({
          textBeforeBody,
          updates,
          data: parseNote(merged).data,
          lostTexts: untouchedTexts.filter((ownText) => !merged.includes(ownText)),
          lostComments: ownLineComments.filter((comment) => !merged.includes(`${comment}\n`)),
        }).toEqual({
          textBeforeBody,
          updates,
          data: expectedData,
          lostTexts: [],
          lostComments: [],
        })
      }
    },
  )
})

// ── rewritePropertyTexts ────────────────────────────────────────

describe("rewritePropertyTexts", () => {
  const moveLink = (text: string): string => text.replaceAll("[[Old", "[[New")

  const rewriteLines = (blockLines: string): string => {
    return rewritePropertyTexts(`---\n${blockLines}---\n`, moveLink)
  }

  it("changes only the values that hold the link and keeps every other line", () => {
    const blockLines = [
      "# links",
      'up: "[[Old]]"  # parent',
      "id: 12345678901234567890",
      "lead: 007",
      "ver: 1.0",
      "hex: 0x1F",
      "when: !!timestamp 2024-01-01",
      "base: &b [x]",
      "copy: *b",
      "folded: >",
      "  one",
      "  two",
      "related:",
      "- '[[Old|it''s]]' # first",
      '- "[[Other]]"',
      "text: |",
      "  see [[Old]]",
      "",
    ].join("\n")

    expect(rewriteLines(blockLines)).toBe(`---\n${blockLines.replaceAll("[[Old", "[[New")}---\n`)
  })

  it.each([
    { label: "a plain value", blockLines: "a: see [[Old]] now # c\n" },
    { label: "a list in one line", blockLines: "a: [\"[[Old]]\", '[[Old|b]]'] # c\n" },
    { label: "a nested mapping", blockLines: 'a:\n    b:\n      c: "[[Old]]"\n' },
    {
      label: "a block text in a list",
      blockLines: "a:\n  - |-\n    [[Old]]\n    second\nb: 007\n",
    },
    {
      label: "a block text in a list, above a comment indented less than the text",
      blockLines: "a:\n  - |-\n    [[Old]]\n  # about b\nb: 007\n",
    },
    { label: "a value with a tag", blockLines: 'a: !!str "[[Old]]"\n' },
    { label: "a {…} block", blockLines: '{"a": "[[Old]]", "id": 12345678901234567890}\n' },
    { label: "a block whose first key has an anchor", blockLines: '&k b: 007\na: "[[Old]]"\n' },
    { label: "a block indented as a whole", blockLines: '  a: "[[Old]]"\n  b: 007\n' },
    { label: "a last text that ends in one line break", blockLines: "a: |\n  [[Old]]\n" },
    { label: "a last text that keeps its blank lines", blockLines: "a: |+\n  [[Old]]\n\n" },
    { label: "an anchor and its alias", blockLines: 'a: &x "[[Old]]"\nb: *x\n' },
    {
      label: "a double-quoted text with escaped line breaks around one space",
      blockLines: 'a: "see [[Old]]\\n \\nmore" # c\nb: 007\n',
    },
  ])("rewrites the link in place in $label", ({ blockLines }) => {
    expect(rewriteLines(blockLines)).toBe(`---\n${blockLines.replaceAll("[[Old", "[[New")}---\n`)
  })

  it.each([
    {
      label: "quotes a plain value whose new text needs it",
      blockLines: "a: see [[Old]]\n",
      rewrittenLines: 'a: "see [[New: 1]]"\n',
      newLink: "[[New: 1",
    },
    {
      label: "escapes an apostrophe in a single-quoted value",
      blockLines: "a: '[[Old]]'\n",
      rewrittenLines: "a: '[[Don''t]]'\n",
      newLink: "[[Don't",
    },
    {
      label: "escapes a quote and a backslash in a double-quoted value",
      blockLines: 'a: "[[Old]]"\n',
      rewrittenLines: 'a: "[[a \\"b\\" \\\\c]]"\n',
      newLink: '[[a "b" \\c',
    },
  ])("$label", ({ blockLines, rewrittenLines, newLink }) => {
    const rewritten = rewritePropertyTexts(`---\n${blockLines}---\n`, (text) => {
      return text.replaceAll("[[Old", () => newLink)
    })

    expect(rewritten).toBe(`---\n${rewrittenLines}---\n`)
  })

  it("writes a folded value that holds the link on one line per paragraph", () => {
    expect(rewriteLines("a: >-\n  see\n  [[Old]]\n\n  more\nb: 007\n")).toBe(
      "---\na: >-\n  see [[New]]\n\n  more\nb: 007\n---\n",
    )
  })

  it.each([
    {
      label: "the comment below would join it",
      blockLines: "a: |-\n    [[Old]]\n\n  # about b\nb: 007\n",
      rewrittenLines: 'a: "[[New]]"\n\n  # about b\nb: 007\n',
    },
    {
      label: "the blank line below would join it",
      blockLines: "a: |\n    [[Old]]\n   \nb: 007\n",
      rewrittenLines: 'a: "[[New]]\\n"\n   \nb: 007\n',
    },
    {
      label: "it ends in a line of spaces above a blank line",
      blockLines: "a: |\n  [[Old]]\n    \n\nb: 007\n",
      rewrittenLines: 'a: "[[New]]\\n  \\n"\n\nb: 007\n',
    },
    {
      label: "it is folded and holds a line of spaces after a line that starts with a tab",
      blockLines: "a: >\n  \tone\n    \n  [[Old]]\nb: 007\n",
      rewrittenLines: 'a: "\\tone\\n  \\n[[New]]\\n"\nb: 007\n',
    },
  ])("writes a block text in double quotes when $label", ({ blockLines, rewrittenLines }) => {
    expect(rewriteLines(blockLines)).toBe(`---\n${rewrittenLines}---\n`)
  })

  it("does not pass property names", () => {
    const passedTexts: string[] = []
    const blockLines = '"[[Old]]": a\n? [b, c]\n: d\n'
    rewritePropertyTexts(`---\n${blockLines}---\n`, (text) => {
      passedTexts.push(text)
      return text
    })

    expect(passedTexts).toEqual(["a", "d"])
  })

  it.each([
    { label: "no block", textBeforeBody: "" },
    {
      label: "a block that is not valid YAML",
      textBeforeBody: '---\na: "[[Old]]"\nb: [unclosed\n---\n',
    },
    { label: "a list block", textBeforeBody: '---\n- "[[Old]]"\n---\n' },
  ])("returns the text unchanged for $label", ({ textBeforeBody }) => {
    expect(rewritePropertyTexts(textBeforeBody, moveLink)).toBe(textBeforeBody)
  })

  it(
    "reads back as the rewritten values in 1,000 fixed-seed blocks",
    { timeout: SEEDED_TEST_TIMEOUT_MS },
    () => {
      const random = createRandomSource(0x51a3c07)
      const newLinks = [
        "[[New]]",
        "[[Folder/New name]]",
        "[[Don't]]",
        '[[a "b"]]',
        "[[a: b]]",
        "[[x #y]]",
      ]

      for (let blockCount = 0; blockCount < 1000; blockCount += 1) {
        const { textBeforeBody, ownLineComments } = generatePropertiesBlock(random)
        const newLink = random.pick(newLinks)
        const rewritten = rewritePropertyTexts(textBeforeBody, (text) => {
          return text.replaceAll(GENERATED_LINK, () => newLink)
        })

        // The links are replaced in the parsed values' JSON, so the expected
        // values never pass through the code under test
        const expectedJson = JSON.stringify(parseNote(textBeforeBody).data).replaceAll(
          GENERATED_LINK,
          () => JSON.stringify(newLink).slice(1, -1),
        )
        expect({
          textBeforeBody,
          newLink,
          data: JSON.parse(JSON.stringify(parseNote(rewritten).data)),
          lostComments: ownLineComments.filter((comment) => !rewritten.includes(`${comment}\n`)),
        }).toEqual({
          textBeforeBody,
          newLink,
          data: JSON.parse(expectedJson),
          lostComments: [],
        })
      }
    },
  )
})
