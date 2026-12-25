import { describe, it, expect } from "vitest"
import type { NoteMetadata } from "../../../search/search-index.js"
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
})
