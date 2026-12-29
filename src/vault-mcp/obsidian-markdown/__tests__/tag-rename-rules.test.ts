import { describe, expect, it } from "vitest"
import { locateBodyTags } from "../body-tags.js"
import {
  parseNoteSkippingUnreadableBlock,
  splitPropertiesBlock,
  UnsupportedPropertiesBlockError,
} from "../frontmatter.js"
import {
  getNewTagNameIfChanged,
  isSameOrNestedTag,
  TagRenameError,
  parseTagRename,
  renameTagInNote,
  type TagRename,
} from "../tag-rename-rules.js"

/** Written as a code point so no invisible literal hides in the source. */
const BOM = String.fromCodePoint(0xfeff)

/** Renames in a note whose properties and body tags are read as the server reads
 *  them. */
const renameInNote = (content: string, rename: TagRename): ReturnType<typeof renameTagInNote> => {
  const { data: properties } = parseNoteSkippingUnreadableBlock(content)
  const bodyTags = locateBodyTags(splitPropertiesBlock(content).body)
  return renameTagInNote({ content, properties, bodyTags, rename })
}

/** The message of a TagRenameError, or null when the throw is anything else.
 *  `toThrow` with an error instance does not compare the class. */
const catchRefusalReason = (run: () => unknown): string | null => {
  try {
    run()
  } catch (error) {
    return error instanceof TagRenameError ? error.message : null
  }
  throw new Error("expected the rename to be refused, but it returned")
}

const renameProjectToWork = (content: string): ReturnType<typeof renameTagInNote> => {
  return renameInNote(content, { from: "project", to: "work" })
}

describe("parseTagRename", () => {
  it("removes one leading # from each name", () => {
    expect(parseTagRename({ from: "#project", to: "#area/work" })).toEqual({
      from: "project",
      to: "area/work",
    })
  })

  it.each(["bad name", "123", "a.b", "##a", "#", ""])("refuses %j as the old name", (from) => {
    expect(() => parseTagRename({ from, to: "work" })).toThrow(
      new Error(
        `invalid tag name "${from}": a tag name has no spaces, no punctuation but _ - and /, and at least one character that is not a digit`,
      ),
    )
  })

  it.each(["new/", "/lead", "a//b", "bad name", "123", "a.b", "#"])(
    "refuses %j as the new name",
    (to) => {
      expect(() => parseTagRename({ from: "project", to })).toThrow(
        new Error(
          `invalid new tag name "${to}": a tag name has no spaces, no punctuation but _ - and /, at least one character that is not a digit, and text on both sides of each /`,
        ),
      )
    },
  )

  it("accepts an old name with an empty level, which a note can hold", () => {
    expect(parseTagRename({ from: "a//b", to: "c" })).toEqual({ from: "a//b", to: "c" })
  })

  it("reads an old name with a / at the end as the tag before it", () => {
    expect(parseTagRename({ from: "#project/", to: "work" })).toEqual({
      from: "project",
      to: "work",
    })
  })

  it("leaves the spaces around a refused old name out of the message", () => {
    expect(() => parseTagRename({ from: `${" ".repeat(300)}a b`, to: "work" })).toThrow(
      new Error(
        'invalid tag name "a b": a tag name has no spaces, no punctuation but _ - and /, and at least one character that is not a digit',
      ),
    )
  })

  it("takes names of 200 characters, and refuses a longer one without repeating it", () => {
    const longestName = "a".repeat(200)
    const tooLongName = "a".repeat(201)

    expect(parseTagRename({ from: longestName, to: "b" }).from).toBe(longestName)
    expect(parseTagRename({ from: "b", to: longestName }).to).toBe(longestName)
    expect(() => parseTagRename({ from: tooLongName, to: "b" })).toThrow(
      new Error("invalid tag name: it is longer than 200 characters"),
    )
    expect(() => parseTagRename({ from: "b", to: tooLongName })).toThrow(
      new Error("invalid new tag name: it is longer than 200 characters"),
    )
  })

  it("refuses to move a tag inside itself, in any letter case", () => {
    expect(() => parseTagRename({ from: "project", to: "Project/child" })).toThrow(
      new Error('cannot move tag "project" inside itself: "Project/child"'),
    )
  })

  it.each([
    { label: "the old name in another letter case", to: "Project" },
    { label: "a name that only starts with the old one", to: "projects" },
  ])("accepts $label as the new name", ({ to }) => {
    expect(parseTagRename({ from: "project", to })).toEqual({ from: "project", to })
  })
})

describe("isSameOrNestedTag", () => {
  it.each([
    { tag: "project", expected: true },
    { tag: "PROJECT/x", expected: true },
    { tag: "projects", expected: false },
    { tag: "area/project", expected: false },
  ])("is $expected for $tag under Project", ({ tag, expected }) => {
    expect(isSameOrNestedTag({ tag, parentTag: "Project" })).toBe(expected)
  })
})

describe("getNewTagNameIfChanged", () => {
  it.each([
    { tag: "Project", newName: "area/work" },
    { tag: "project/Alpha/x", newName: "area/work/Alpha/x" },
    { tag: "project//a", newName: "area/work//a" },
    { tag: "projects", newName: undefined },
  ])("gives $newName for $tag", ({ tag, newName }) => {
    expect(getNewTagNameIfChanged(tag, { from: "project", to: "area/work" })).toBe(newName)
  })

  it("keeps the nested part when the old name is longer in lowercase", () => {
    expect("İ".toLowerCase()).toHaveLength(2)
    expect(getNewTagNameIfChanged("İ/Alpha", { from: "i\u0307", to: "work" })).toBe("work/Alpha")
  })

  it("renames one level of a nested tag", () => {
    expect(getNewTagNameIfChanged("a/B/c", { from: "a/b", to: "a/x" })).toBe("a/x/c")
  })
})

// The expected texts below are what Obsidian 1.16.2 wrote for the same notes,
// except where a comment says otherwise. Obsidian writes every property again;
// the server keeps the ones it does not change.
describe("renameTagInNote in the tags property", () => {
  it.each([
    {
      label: "a list with nested tags and other letter cases",
      before: "tags: [project, other, project/alpha, Project/Beta, projects]",
      after: "tags:\n  - work\n  - other\n  - work/alpha\n  - work/Beta\n  - projects",
      occurrences: 3,
    },
    { label: "a text value", before: "tags: project", after: "tags: work", occurrences: 1 },
    {
      label: "a text value with a #",
      before: 'tags: "#project"',
      after: 'tags: "#work"',
      occurrences: 1,
    },
    {
      label: "entries with a # or a trailing /",
      before: 'tags:\n  - "#project"\n  - project/\n  - "#project/alpha/"',
      after: 'tags:\n  - "#work"\n  - work/\n  - "#work/alpha/"',
      occurrences: 3,
    },
    {
      label: "a key spelled Tags",
      before: "Tags: [project]",
      after: "Tags:\n  - work",
      occurrences: 1,
    },
    {
      label: "two spellings of one tag, which become one entry",
      before: "tags: [project, Project, z]",
      after: "tags:\n  - work\n  - z",
      occurrences: 2,
    },
    {
      label: "a tag the list already has under the new name, and other duplicates",
      before: "tags: [project, work, z, z]",
      after: "tags:\n  - work\n  - z\n  - z",
      occurrences: 1,
    },
    {
      label: "a tag the list already has in another letter case, which stays",
      before: "tags: [project, Work]",
      after: "tags:\n  - Work",
      occurrences: 1,
    },
    {
      label: "a nested tag the list already has under the new name",
      before: "tags: [work, project, project/alpha, work/alpha]",
      after: "tags:\n  - work\n  - work/alpha",
      occurrences: 2,
    },
    {
      label: "an entry with a # beside the new name without one",
      before: 'tags: ["#project", work]',
      after: "tags:\n  - work",
      occurrences: 1,
    },
    {
      label: "entries that are not tags",
      before: 'tags: [project, 2024, null, "bad tag", [project], { a: project }]',
      after: "tags:\n  - work\n  - 2024\n  - \n  - bad tag\n  - - project\n  - a: project",
      occurrences: 1,
    },
    {
      label: "an entry with spaces around it",
      before: 'tags: [" #project "]',
      after: 'tags:\n  - "#work"',
      occurrences: 1,
    },
    {
      label: "a JSON block",
      before: '{"tags": ["project"], "a": 1}',
      after: '"tags":\n  - work\n"a": 1',
      occurrences: 1,
    },
  ])("renames $label", ({ before, after, occurrences }) => {
    expect(renameProjectToWork(`---\n${before}\n---\nbody\n`)).toEqual({
      content: `---\n${after}\n---\nbody\n`,
      occurrences,
    })
  })

  // Not recorded from Obsidian. The server reads " work " as the tag work
  it("adds no second entry for a tag the list already has with spaces around it", () => {
    expect(renameProjectToWork('---\ntags: [" work ", project, z]\n---\nbody\n')).toEqual({
      content: '---\ntags:\n  - " work "\n  - z\n---\nbody\n',
      occurrences: 1,
    })
  })

  it.each([
    { label: "a text of several tags", block: "tags: project, other" },
    { label: "words apart by a space", block: "tags: project other" },
    { label: "another property", block: 'tag: project\nnote: "#project"\naliases: ["#project"]' },
    { label: "a block that is not valid YAML", block: "tags: [project\ntitle: a: b" },
    { label: "a tag that only starts with the old name", block: "tags: [projects, project-x]" },
  ])("leaves $label", ({ block }) => {
    const content = `---\n${block}\n---\nbody\n`

    expect(renameProjectToWork(content)).toEqual({ content, occurrences: 0 })
  })

  // Obsidian rewrites these lines, and here changed the second key, which it
  // does not read tags from
  it("changes the first of two spellings of the key, and keeps every other line", () => {
    expect(
      renameProjectToWork(
        "---\nid: 007 # keep\nTags: [project] # mine\n# note\ntags: [project]\n---\nbody\n",
      ),
    ).toEqual({
      content: "---\nid: 007 # keep\nTags: # mine\n  - work\n# note\ntags: [project]\n---\nbody\n",
      occurrences: 1,
    })
  })

  it("leaves a list that has the new letter case everywhere as it is, with its duplicates", () => {
    const content = "---\ntags: [Work, Work]\n---\n#Work\n"

    expect(renameInNote(content, { from: "work", to: "Work" })).toEqual({
      content,
      occurrences: 0,
    })
  })

  it("leaves an entry with spaces around it as it is when it has the new letter case", () => {
    const content = '---\ntags: [" project "]\n---\nText\n'

    expect(renameInNote(content, { from: "Project", to: "project" })).toEqual({
      content,
      occurrences: 0,
    })
  })

  it("refuses a value with an explicit YAML tag", () => {
    expect(() => renameProjectToWork("---\ntags: !!seq [project]\n---\nbody\n")).toThrow(
      new UnsupportedPropertiesBlockError({
        kind: "explicit-tag",
        message: "properties block uses the YAML tag !!seq, which rewriting the note would drop",
      }),
    )
  })

  it("refuses a block that could only be written again whole", () => {
    const content = "---\nid: 007\ntags: &t [project]\nkeywords: *t\n---\n#project\n"

    expect(catchRefusalReason(() => renameProjectToWork(content))).toBe(
      "its properties block could only be written again whole, which can change its other properties",
    )
  })
})

describe("renameTagInNote in the body", () => {
  it("renames every tag Obsidian renames, and no other text", () => {
    const before = [
      "#project #project/alpha #Project #PROJECT/x #projects #project-x #project_x",
      "word#project **b**#project (#project) #project, #project. #project/ #project// #project//a",
      "`#project` \\#project &num;project <b>#project</b> <!-- #project -->",
      "%% #project %%",
      "[#project](x.md) [t](#project) [[a#project]] [[a|#project]] ![[#project]] https://x.y/#project",
      "$#project$ ==#project== ~~#project~~ *#project*",
      "",
      "# #project head",
      "",
      "- [ ] task #project 📅 2026-01-01",
      "    - #project nested",
      "",
      "> #project quote",
      "> > #project deep",
      "",
      "> [!note] #project title",
      "> #project body",
      "",
      "| a | b |",
      "|---|---|",
      "| #project | x #project/alpha |",
      "",
      "```",
      "#project",
      "```",
      "",
      "    #project",
      "",
      "$$",
      "#project",
      "$$",
      "",
      "text[^1] ^[inline #project]",
      "",
      "[^1]: #project foot",
      "",
      "<div>",
      "#project",
      "</div>",
      "",
      "%%",
      "#project",
      "%%",
      "",
    ].join("\n")
    const after = [
      "#work #work/alpha #work #work/x #projects #project-x #project_x",
      "word#project **b**#work (#project) #work, #work. #work/ #work// #work//a",
      "`#project` \\#project &num;project <b>#work</b> <!-- #project -->",
      "%% #work %%",
      "[#work](x.md) [t](#project) [[a#project]] [[a|#project]] ![[#project]] https://x.y/#project",
      "$#project$ ==#work== ~~#work~~ *#work*",
      "",
      "# #work head",
      "",
      "- [ ] task #work 📅 2026-01-01",
      "    - #work nested",
      "",
      "> #work quote",
      "> > #work deep",
      "",
      "> [!note] #work title",
      "> #work body",
      "",
      "| a | b |",
      "|---|---|",
      "| #work | x #work/alpha |",
      "",
      "```",
      "#project",
      "```",
      "",
      "    #project",
      "",
      "$$",
      "#project",
      "$$",
      "",
      "text[^1] ^[inline #work]",
      "",
      "[^1]: #work foot",
      "",
      "<div>",
      "#project",
      "</div>",
      "",
      "%%",
      "#work",
      "%%",
      "",
    ].join("\n")

    expect(renameProjectToWork(before)).toEqual({
      content: after,
      occurrences: 28,
    })
  })

  // Obsidian adds nothing and drops nothing here either
  it.each([
    { label: "a note with no final line break", before: "a #project", after: "a #work" },
    {
      label: "a CRLF note, properties included",
      before: "---\r\nid: 007\r\n---\r\na #project\r\nb\nc",
      after: "---\r\nid: 007\r\n---\r\na #work\r\nb\nc",
    },
    {
      label: "a note with a BOM",
      before: `${BOM}---\nid: 007\n---\n#project`,
      after: `${BOM}---\nid: 007\n---\n#work`,
    },
    {
      label: "a note with a BOM and no properties",
      before: `${BOM}#project`,
      after: `${BOM}#work`,
    },
    {
      label: "a note whose first lines would open a block",
      before: "---\n#project\n",
      after: "---\n#work\n",
    },
  ])("keeps every other character of $label", ({ before, after }) => {
    expect(renameProjectToWork(before)).toEqual({
      content: after,
      occurrences: 1,
    })
  })

  it("keeps the body's line breaks when the properties change too", () => {
    expect(renameProjectToWork("---\r\ntags: project\r\n---\r\na #project\r\nend")).toEqual({
      content: "---\ntags: work\n---\na #work\r\nend",
      occurrences: 2,
    })
  })

  it("refuses a note when a tag is not at its place", () => {
    const reason = catchRefusalReason(() => {
      return renameTagInNote({
        content: "a project #project\n",
        properties: {},
        bodyTags: [{ name: "project", nameStart: 2 }],
        rename: { from: "project", to: "work" },
      })
    })

    expect(reason).toBe("a tag was not found at its place in the text")
  })
})
