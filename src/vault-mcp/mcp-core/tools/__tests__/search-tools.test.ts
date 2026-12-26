import { describe, it, expect } from "vitest"
import { DateTime } from "luxon"
import { createSearchIndex } from "../../../search/search-index.js"
import type { NoteMetadata } from "../../../search/search-index.js"
import { logger } from "../../../../logger.js"
import { formatNoteMetadata } from "../search-tools.js"

/** The metadata of a note with no properties, overridden by the fields a test is about. */
const noteMetadata = (overrides: Partial<NoteMetadata>): NoteMetadata => ({
  path: "a.md",
  title: "a",
  tags: [],
  related: [],
  folder: "",
  type: null,
  created: null,
  modified: "2026-01-02T00:00:00.000Z",
  bytes: 100,
  properties: {},
  leading_callout: null,
  ...overrides,
})

/** The fields every formatted note carries, for a note with no properties. */
const FORMATTED_FIELDS = {
  path: "a.md",
  title: "a",
  tags: [],
  related: [],
  folder: "",
  type: null,
  created: null,
  modified: "2026-01-02T00:00:00.000Z",
  bytes: 100,
}

describe("formatNoteMetadata", () => {
  it("keeps only unpromoted keys under additional_properties", () => {
    const createdDate = "2026-01-01T00:00:00.000Z"
    const formatted = formatNoteMetadata(
      noteMetadata({
        title: "A",
        tags: ["x"],
        type: "note",
        created: createdDate,
        properties: {
          title: "A",
          tags: ["x"],
          type: "note",
          created: "2026-01-01",
          related: [],
          topic: "tags",
        },
      }),
    )

    expect(formatted).toEqual({
      ...FORMATTED_FIELDS,
      title: "A",
      tags: ["x"],
      type: "note",
      created: createdDate,
      additional_properties: { topic: "tags" },
    })
  })

  it("drops the tags key the index read, in any letter case, and keeps a later one", () => {
    const formatted = formatNoteMetadata(
      noteMetadata({ tags: ["x"], properties: { Tags: ["x"], tags: ["y"] } }),
    )

    expect(formatted).toEqual({
      ...FORMATTED_FIELDS,
      tags: ["x"],
      additional_properties: { tags: ["y"] },
    })
  })

  it.each([
    { label: "a title that is not text", properties: { title: 2024 } },
    { label: "a type that is a list", properties: { type: ["meeting", "1:1"] } },
    { label: "a created value that is not a date", properties: { created: "next week" } },
    { label: "a created epoch number", properties: { created: 1710000000000 } },
    { label: "an empty created text", properties: { created: "" } },
  ])("shows $label, which its own field could not use", ({ properties }) => {
    const formatted = formatNoteMetadata(noteMetadata({ properties }))

    expect(formatted).toEqual({ ...FORMATTED_FIELDS, additional_properties: properties })
  })

  it("leaves out an empty title, type or created, and keeps any other empty property", () => {
    const formatted = formatNoteMetadata(
      noteMetadata({ properties: { title: null, type: null, created: null, topic: null } }),
    )

    expect(formatted).toEqual({ ...FORMATTED_FIELDS, additional_properties: { topic: null } })
  })

  it.each([
    {
      label: "a text value Obsidian reads no tag from",
      tagsProperty: 'tags: "alpha, beta"',
      expected: { tags: [], additional_properties: { tags: "alpha, beta" } },
    },
    {
      label: "a list with a refused entry, whole",
      tagsProperty: 'tags: ["#rules", "g&g"]',
      expected: { tags: ["rules"], additional_properties: { tags: ["#rules", "g&g"] } },
    },
    {
      label: "a refused entry under the key as the note spells it",
      tagsProperty: 'Tags: ["g&g"]',
      expected: { tags: [], additional_properties: { Tags: ["g&g"] } },
    },
    {
      label: "nothing extra when entries lose a # or a /",
      tagsProperty: 'tags: ["#rules", "nested/"]',
      expected: { tags: ["rules", "nested"] },
    },
  ])("shows $label", ({ tagsProperty, expected }) => {
    const index = createSearchIndex(":memory:")
    index.upsertNote(
      {
        filePath: "a.md",
        rawContent: `---\n${tagsProperty}\n---\nbody\n`,
        fileStat: { mtimeMs: 1000, size: 100 },
        bodyTags: [],
      },
      logger,
    )

    const [note] = index.recentNotes({}, logger)

    if (!note) throw new Error("the index returned no note")

    expect(formatNoteMetadata(note)).toEqual({
      ...FORMATTED_FIELDS,
      modified: DateTime.fromMillis(1000).toISO(),
      ...expected,
    })
  })

  it("keeps a leading callout the note has", () => {
    const leadingCallout = { type: "info", title: "Scope", body: "Work notes only." }
    const formatted = formatNoteMetadata(noteMetadata({ leading_callout: leadingCallout }))

    expect(formatted).toEqual({ ...FORMATTED_FIELDS, leading_callout: leadingCallout })
  })

  it("repeats no value the index used, and shows the one it could not", () => {
    const index = createSearchIndex(":memory:")
    // The spaces around the title show that the index stores it as written: a
    // trimmed title would differ from the property and be repeated
    index.upsertNote(
      {
        filePath: "plan.md",
        rawContent:
          '---\ntitle: " Plan "\ntype: [meeting, 1:1]\ncreated: 2024-03-02 10:00\n---\nbody\n',
        fileStat: { mtimeMs: 1000, size: 100 },
        bodyTags: [],
      },
      logger,
    )

    const [note] = index.recentNotes({}, logger)

    if (!note) throw new Error("the index returned no note")

    expect(formatNoteMetadata(note)).toEqual({
      ...FORMATTED_FIELDS,
      path: "plan.md",
      title: " Plan ",
      created: DateTime.fromISO("2024-03-02T10:00").toISO(),
      modified: DateTime.fromMillis(1000).toISO(),
      additional_properties: { type: ["meeting", "1:1"] },
    })
  })
})
