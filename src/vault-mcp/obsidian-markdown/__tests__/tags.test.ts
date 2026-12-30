import { describe, it, expect } from "vitest"
import {
  findTagsKey,
  foldTag,
  hasRefusedTagEntry,
  isObsidianTagName,
  parseFrontmatterTags,
} from "../tags.js"

describe("findTagsKey", () => {
  it.each(["tags", "Tags", "TAGS"])("finds %s", (key) => {
    expect(findTagsKey({ title: "A", [key]: ["x"] })).toBe(key)
  })

  it.each(["tag", "tags ", "#tags", "related"])("does not find %j", (key) => {
    expect(findTagsKey({ [key]: ["x"] })).toBeUndefined()
  })

  it("finds the first of two spellings, even when its value is empty", () => {
    expect(findTagsKey({ Tags: null, tags: ["x"] })).toBe("Tags")
  })
})

describe("foldTag", () => {
  it("lowercases ASCII and accented letters", () => {
    expect(foldTag("Project")).toBe("project")
    expect(foldTag("Ärger")).toBe("ärger")
  })

  it("folds a capital sharp s to the small one, so the pair compares equal", () => {
    expect(foldTag("ẞ")).toBe("ß")
    expect(foldTag("ß")).toBe("ß")
  })

  it("keeps sharp s apart from double s, which Obsidian lists apart", () => {
    expect(foldTag("Straße")).toBe("straße")
    expect(foldTag("STRASSE")).toBe("strasse")
  })
})

describe("isObsidianTagName", () => {
  it.each([
    { label: "letters", name: "project" },
    { label: "letters with digits", name: "y1984" },
    { label: "a nested path", name: "project/vault-cortex" },
    { label: "underscore and hyphen", name: "my_tag-2" },
    { label: "accented letters and an emoji", name: "émoji✨" },
    { label: "a name ending in a slash", name: "foo/" },
  ])("accepts $label", ({ name }) => {
    expect(isObsidianTagName(name)).toBe(true)
  })

  it.each([
    { label: "an empty name", name: "" },
    { label: "a space", name: "a b" },
    { label: "a comma", name: "alpha,beta" },
    { label: "a plus sign", name: "c++" },
    { label: "a colon", name: "a:b" },
    { label: "a hash sign", name: "#x" },
    { label: "a square bracket", name: "a]b" },
    { label: "digits only", name: "1984" },
    // Labels stay within 40 characters, past which vitest cuts the title
    { label: "a General Punctuation zero-width joiner", name: "a‍b" },
    { label: "a Supplemental Punctuation character", name: "a⸮b" },
  ])("rejects $label", ({ name }) => {
    expect(isObsidianTagName(name)).toBe(false)
  })
})

describe("parseFrontmatterTags", () => {
  it("reads a text value as one tag", () => {
    expect(parseFrontmatterTags({ tags: "my-tag" })).toEqual(["my-tag"])
  })

  it("trims a text value and removes its leading #", () => {
    expect(parseFrontmatterTags({ tags: " #my-tag " })).toEqual(["my-tag"])
  })

  it("reads no tag from a comma-joined text value", () => {
    expect(parseFrontmatterTags({ tags: "alpha, beta" })).toEqual([])
  })

  it("keeps the list entries Obsidian's Tags view keeps, trimmed, without a leading # or a trailing /", () => {
    const tags = [
      "Project",
      "#Alpha",
      " padded ",
      2024,
      true,
      3.5,
      "a b",
      "c++",
      "a:b",
      "##x",
      "y1984",
      "émoji✨",
      "nested/child/",
      "1984",
    ]

    expect(parseFrontmatterTags({ tags })).toEqual([
      "Project",
      "Alpha",
      "padded",
      "y1984",
      "émoji✨",
      "nested/child",
    ])
  })

  it("removes one trailing slash only, so a double slash leaves a slash", () => {
    expect(parseFrontmatterTags({ tags: ["foo//"] })).toEqual(["foo/"])
  })

  it("keeps a repeated tag once per occurrence", () => {
    expect(parseFrontmatterTags({ tags: ["project", "Project", "project"] })).toEqual([
      "project",
      "Project",
      "project",
    ])
  })

  it.each([
    { label: "a mapping", tags: { project: true } },
    { label: "a number", tags: 2024 },
    { label: "a boolean", tags: true },
    { label: "null", tags: null },
  ])("reads no tag from $label", ({ tags }) => {
    expect(parseFrontmatterTags({ tags })).toEqual([])
  })

  it("reads the tags key in any letter case", () => {
    expect(parseFrontmatterTags({ Tags: ["x"] })).toEqual(["x"])
    expect(parseFrontmatterTags({ TAGS: "y" })).toEqual(["y"])
  })

  it("reads only the first key spelled tags, even when its value is empty", () => {
    expect(parseFrontmatterTags({ Tags: null, tags: ["x"] })).toEqual([])
  })

  it("reads no tag when the note has no tags key", () => {
    expect(parseFrontmatterTags({ title: "No tags" })).toEqual([])
  })
})

describe("hasRefusedTagEntry", () => {
  it.each([
    { label: "a text value with a refused character", value: "g&g" },
    { label: "a comma-joined text value", value: "alpha, beta" },
    { label: "a digits-only text value", value: "2024" },
    { label: "a number", value: 2024 },
    { label: "a mapping", value: { project: true } },
    { label: "a refused name after accepted ones", value: ["rules", "#combat", "g&g"] },
    { label: "digits before a trailing slash", value: ["2024/"] },
    { label: "a zero in a list", value: [0] },
    { label: "true in a list", value: [true] },
    { label: "false in a list", value: [false] },
    // How YAML reads an unquoted `tags: [[wiki]]`
    { label: "a nested list", value: [["wiki"]] },
  ])("is true for $label", ({ value }) => {
    expect(hasRefusedTagEntry(value)).toBe(true)
  })

  it.each([
    { label: "an accepted text value", value: "rules" },
    {
      label: "entries losing only spaces, a # or a /",
      value: ["#rules", "nested/", " padded "],
    },
    { label: "null", value: null },
    { label: "an empty list", value: [] },
    { label: "an empty bullet", value: ["rules", null] },
    { label: "empty text", value: "" },
    { label: "only spaces", value: [" "] },
    { label: "a lone #", value: ["#"] },
    { label: "a lone /", value: ["/"] },
  ])("is false for $label", ({ value }) => {
    expect(hasRefusedTagEntry(value)).toBe(false)
  })
})
