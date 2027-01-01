import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { mkdtemp, rm, writeFile, readFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"

// Pass-through spies, so a test can stub the identity reads the path walk
// makes (helpers/stub-entry-identity.ts) and see which files were read
vi.mock("node:fs/promises", { spy: true })
import { SectionEndLostError, vaultPatcher as recordedVaultPatcher } from "../vault-patcher.js"
import { createTestHistory } from "../version-history/__tests__/helpers/create-test-history.js"
import { vaultPatcher } from "./helpers/writes-with-test-defaults.js"
import { captureRejection } from "./helpers/capture-rejection.js"
import { stubLstatAliases } from "./helpers/stub-entry-identity.js"
import { UnkeepableOpeningBlockError } from "../../obsidian-markdown/frontmatter.js"
import { logger } from "../../../logger.js"

const { patchNote, replaceInNote, deleteSpan, replaceSpan, insertAtAnchor } = vaultPatcher

let vault: string

beforeEach(async () => {
  vault = await mkdtemp(join(tmpdir(), "vault-patcher-test-"))
})

afterEach(async () => {
  await rm(vault, { recursive: true })
})

// ── Helpers ─────────────────────────────────────────────────────

const writeTestNote = async (name: string, content: string): Promise<void> => {
  const dir = join(vault, ...name.split("/").slice(0, -1))

  if (dir !== vault) await mkdir(dir, { recursive: true })
  await writeFile(join(vault, name), content, "utf8")
}

const readTestNote = async (name: string): Promise<string> => readFile(join(vault, name), "utf8")

const NOTE_WITH_SECTIONS = `---
title: Test Note
tags: [test]
---

# Main Title

Intro paragraph.

## Active
- [ ] Task A
- [ ] Task B

### Subtasks
- [ ] Sub-task 1

## Up Next
- [ ] Task C

## Done
- [x] Task D
`

const NOTE_NO_FRONTMATTER = `# Title

## Section One
Content one.

## Section Two
Content two.
`

const NOTE_WITH_CODE_BLOCK = `---
title: Code Example
---

## Real Heading

Some text.

\`\`\`markdown
## Fake Heading Inside Code
This should be ignored.
\`\`\`

## Another Real Heading

More text.
`

const NOTE_KANBAN = `---
kanban-plugin: board
---

## Active

- [ ] Task A

## Done

- [x] Task D

%% kanban:settings
\`\`\`
{"kanban-plugin":"board"}
\`\`\`
%%
`

const NOTE_TRAILING_SINGLE_LINE_COMMENT = `---
title: Inline
---

## Notes

- [x] Done item

%% private board note %%
`

// The inline comment is mid-body of the LAST section, with content after it —
// so a false-positive "trailing block" detection would wrongly preserve it.
const NOTE_MIDBODY_COMMENT = `---
title: Midbody
---

## Active

- [ ] Task A

## Done

- [x] Task D
%% reminder: refile these %%
- [x] Task E
`

// The `%%` line sits inside a fenced code block at EOF. A non-fence-aware scan
// would mistake it for a trailing comment opener and stop the section short.
const NOTE_PERCENT_LINE_IN_CODE_BLOCK = `---
title: Config example
---

## Config example

\`\`\`
%% example: edit this
key = value
\`\`\`
`

const NOTE_NESTED_HEADING_KANBAN = `---
kanban-plugin: board
---

## Done

- [x] Task D

### Sub

- [x] Sub item

%% kanban:settings
\`\`\`
{"kanban-plugin":"board"}
\`\`\`
%%
`

describe("markdown path requirement", () => {
  it("patchNote rejects a path without the .md extension", async () => {
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "Projects/Plan",
          operation: "append",
          content: "x",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('path must end in ".md" (received "Projects/Plan")'))
  })

  it("replaceInNote rejects a path without the .md extension", async () => {
    await expect(
      replaceInNote(
        { vaultPath: vault, path: "Projects/Plan", oldText: "a", newText: "b" },
        logger,
      ),
    ).rejects.toThrow(new Error('path must end in ".md" (received "Projects/Plan")'))
  })

  it("deleteSpan rejects a path without the .md extension", async () => {
    await expect(
      deleteSpan({ vaultPath: vault, path: "Projects/Plan", startAnchor: "x" }, logger),
    ).rejects.toThrow(new Error('path must end in ".md" (received "Projects/Plan")'))
  })
})

describe("a backslash in the path", () => {
  it("patchNote patches the note the separator spelling names", async () => {
    await writeTestNote("Projects/Plan.md", "Body.\n")
    // A root-level file whose name holds the backslash, which a literal read would patch
    await writeTestNote("Projects\\Plan.md", "Decoy.\n")

    await patchNote(
      { vaultPath: vault, path: "Projects\\Plan.md", operation: "append", content: "Added." },
      logger,
    )

    expect(await readTestNote("Projects/Plan.md")).toBe("Body.\nAdded.\n")
    expect(await readTestNote("Projects\\Plan.md")).toBe("Decoy.\n")
  })
})

// ── parseHeadings (tested indirectly via patchNote) ─────────────

describe("heading parsing", () => {
  it.each([
    { level: 1, heading: "H1" },
    { level: 2, heading: "H2" },
    { level: 3, heading: "H3" },
    { level: 4, heading: "H4" },
    { level: 5, heading: "H5" },
    { level: 6, heading: "H6" },
  ] as const)("appends to H$level heading", async ({ level, heading }) => {
    const content = `---
title: Levels
---

# H1
Content under H1.
## H2
Content under H2.
### H3
Content under H3.
#### H4
Content under H4.
##### H5
Content under H5.
###### H6
Content under H6.
`
    await writeTestNote(`level-${level}.md`, content)
    await patchNote(
      {
        vaultPath: vault,
        path: `level-${level}.md`,
        operation: "append",
        content: `Appended to ${heading}.`,
        heading,
        headingLevel: level,
      },
      logger,
    )
    // Each deeper heading is a child of the one above, so every section runs to
    // the end of the note and the content lands below the last line.
    expect(await readTestNote(`level-${level}.md`)).toBe(`${content}Appended to ${heading}.\n`)
  })

  it("ignores headings inside fenced code blocks", async () => {
    await writeTestNote("code.md", NOTE_WITH_CODE_BLOCK)
    // "Fake Heading Inside Code" should not be found
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "code.md",
          operation: "append",
          content: "new content",
          heading: "Fake Heading Inside Code",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'heading not found: "Fake Heading Inside Code". Available headings: ## Real Heading, ## Another Real Heading',
      ),
    )
  })

  it("targets real headings around code blocks", async () => {
    await writeTestNote("code.md", NOTE_WITH_CODE_BLOCK)
    await patchNote(
      {
        vaultPath: vault,
        path: "code.md",
        operation: "append",
        content: "appended text",
        heading: "Real Heading",
      },
      logger,
    )
    expect(await readTestNote("code.md")).toBe(
      NOTE_WITH_CODE_BLOCK.replace(
        "```\n\n## Another Real Heading",
        "```\n\nappended text\n## Another Real Heading",
      ),
    )
  })

  it("strips trailing hashes from headings", async () => {
    const content = `---
title: Hashes
---

## Title With Hashes ##

Content here.
`
    await writeTestNote("hashes.md", content)
    await patchNote(
      {
        vaultPath: vault,
        path: "hashes.md",
        operation: "append",
        content: "new line",
        heading: "Title With Hashes",
      },
      logger,
    )
    expect(await readTestNote("hashes.md")).toBe(`${content}new line\n`)
  })

  it("ignores headings inside nested fenced code blocks", async () => {
    const content = `---
title: Nested Fences
---

## Real Heading
Real content.

\`\`\`\`markdown
\`\`\`
## Fake Heading In Nested Block
\`\`\`
\`\`\`\`

## Another Real Heading
More content.
`
    await writeTestNote("nested-fence.md", content)
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "nested-fence.md",
          operation: "append",
          content: "text",
          heading: "Fake Heading In Nested Block",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'heading not found: "Fake Heading In Nested Block". Available headings: ## Real Heading, ## Another Real Heading',
      ),
    )
    // Real headings are still reachable
    await patchNote(
      {
        vaultPath: vault,
        path: "nested-fence.md",
        operation: "append",
        content: "appended to real",
        heading: "Another Real Heading",
      },
      logger,
    )
    expect(await readTestNote("nested-fence.md")).toBe(`${content}appended to real\n`)
  })

  it("ignores headings inside tilde-fenced code blocks", async () => {
    const content = `---
title: Tilde Fence
---

## Before
Content before.

~~~
## Fake Heading In Tilde Block
~~~

## After
Content after.
`
    await writeTestNote("tilde.md", content)
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "tilde.md",
          operation: "append",
          content: "text",
          heading: "Fake Heading In Tilde Block",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'heading not found: "Fake Heading In Tilde Block". Available headings: ## Before, ## After',
      ),
    )
  })

  it("lists no available headings when the note has none", async () => {
    await writeTestNote("flat.md", "---\ntitle: Flat\n---\n\nJust text.\n")
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "flat.md",
          operation: "append",
          content: "more text",
          heading: "Nonexistent",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('heading not found: "Nonexistent". Available headings: (none)'))
  })
})

// ── findHeading (tested indirectly via error messages) ──────────

describe("heading lookup", () => {
  it("matches case-sensitively", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "note.md",
          operation: "append",
          content: "text",
          heading: "active",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'heading not found: "active". Available headings: # Main Title, ## Active, ### Subtasks, ## Up Next, ## Done',
      ),
    )
  })

  it("errors on heading not found with available list", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "note.md",
          operation: "append",
          content: "text",
          heading: "Missing",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'heading not found: "Missing". Available headings: # Main Title, ## Active, ### Subtasks, ## Up Next, ## Done',
      ),
    )
  })

  it("errors on ambiguous heading", async () => {
    const content = `---
title: Ambiguous
---

## Section
First content.

## Section
Second content.
`
    await writeTestNote("ambig.md", content)
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "ambig.md",
          operation: "append",
          content: "text",
          heading: "Section",
        },
        logger,
      ),
    ).rejects.toThrow(
      // The lines count from the top of the file, past the three-line properties block
      new Error(
        'ambiguous heading: "Section" matches 2 sections: ## Section (line 5), ## Section (line 8)',
      ),
    )
  })

  it("names each matching heading's level on cross-level ambiguity", async () => {
    const content = `---
title: CrossLevel
---

# Overview
Top-level.

## Overview
Sub-level.
`
    await writeTestNote("cross-level.md", content)
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "cross-level.md",
          operation: "append",
          content: "text",
          heading: "Overview",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'ambiguous heading: "Overview" matches 2 sections: # Overview (line 5), ## Overview (line 8)',
      ),
    )
  })

  it("disambiguates with heading_level", async () => {
    // The H2 comes first so its section ends at the H1: an append to the H1
    // would land at the end of the note instead.
    const content = `---
title: Levels
---

## Overview
Sub-level content.

# Overview
Top-level content.
`
    await writeTestNote("levels.md", content)
    await patchNote(
      {
        vaultPath: vault,
        path: "levels.md",
        operation: "append",
        content: "added to H2",
        heading: "Overview",
        headingLevel: 2,
      },
      logger,
    )
    expect(await readTestNote("levels.md")).toBe(
      content.replace("Sub-level content.\n\n", "Sub-level content.\n\nadded to H2\n"),
    )
  })

  it("errors on empty heading", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "note.md",
          operation: "append",
          content: "text",
          heading: "   ",
        },
        logger,
      ),
    ).rejects.toThrow(new Error("heading cannot be empty"))
  })
})

// ── patchNote operations ────────────────────────────────────────

describe("patchNote — file-level operations", () => {
  it("throws when content is empty and leaves the note unchanged", async () => {
    await writeTestNote("note.md", "## A\nbody\n")
    await expect(
      patchNote({ vaultPath: vault, path: "note.md", operation: "append", content: "" }, logger),
    ).rejects.toThrow(new Error("content cannot be empty"))
    expect(await readTestNote("note.md")).toBe("## A\nbody\n")
  })

  it("appends to end of file", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "append",
        content: "## New Section\nNew content.",
      },
      logger,
    )
    expect(await readTestNote("note.md")).toBe(
      `${NOTE_WITH_SECTIONS}## New Section\nNew content.\n`,
    )
  })

  it("appends directly below the last line when the note ends with a line break", async () => {
    await writeTestNote("body.md", "body\n")
    await patchNote(
      { vaultPath: vault, path: "body.md", operation: "append", content: "added" },
      logger,
    )
    expect(await readTestNote("body.md")).toBe("body\nadded\n")
  })

  it("appends to an empty note without an empty line above the content", async () => {
    await writeTestNote("empty.md", "")
    await patchNote(
      { vaultPath: vault, path: "empty.md", operation: "append", content: "added" },
      logger,
    )
    expect(await readTestNote("empty.md")).toBe("added\n")
  })

  it("appends on a new line below the last line when the note does not end with a line break", async () => {
    await writeTestNote("unterminated.md", "body")
    await patchNote(
      { vaultPath: vault, path: "unterminated.md", operation: "append", content: "added" },
      logger,
    )
    expect(await readTestNote("unterminated.md")).toBe("body\nadded\n")
  })

  it("prepends after frontmatter", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "prepend",
        content: "> [!note] Important\n> Read this first.",
      },
      logger,
    )
    expect(await readTestNote("note.md")).toBe(
      NOTE_WITH_SECTIONS.replace(
        "---\n\n# Main Title",
        "---\n> [!note] Important\n> Read this first.\n\n# Main Title",
      ),
    )
  })

  it("file-level append lands after a trailing comment block", async () => {
    await writeTestNote("board.md", NOTE_KANBAN)
    await patchNote(
      {
        vaultPath: vault,
        path: "board.md",
        operation: "append",
        content: "Appended at EOF.",
      },
      logger,
    )
    // File-level append bypasses heading parsing, so content lands after
    // the trailing block — not before it. This is expected; section-level
    // append (with a heading target) should be used for Kanban boards.
    expect(await readTestNote("board.md")).toBe(`${NOTE_KANBAN}Appended at EOF.\n`)
  })

  it("errors on replace without heading", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "note.md",
          operation: "replace",
          content: "text",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('operation "replace" requires a heading target'))
  })

  it("errors on insert_before without heading", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "note.md",
          operation: "insert_before",
          content: "text",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('operation "insert_before" requires a heading target'))
  })
})

describe("patchNote — leading-content advisory", () => {
  // A note whose intro sits above its first heading — the shape a file-level
  // prepend can restructure.
  const NOTE_WITH_INTRO = "Intro prose.\n\n## Section\n\nbody\n"

  it("reports the displaced region and still writes when a heading is prepended above it", async () => {
    await writeTestNote("intro.md", NOTE_WITH_INTRO)

    const result = await patchNote(
      {
        vaultPath: vault,
        path: "intro.md",
        operation: "prepend",
        content: "## New Section\n- entry",
      },
      logger,
    )

    expect(result).toEqual({
      message: "Applied prepend to intro.md → file body",
      displacedLeadingContent: {
        bytes: Buffer.byteLength("Intro prose.", "utf8"),
        firstHeading: { text: "Section", level: 2 },
      },
      appendReadAsCode: false,
    })
    // The write is what was asked for — assert it happened, and that the intro
    // really did end up inside the new section.
    expect(await readTestNote("intro.md")).toBe(
      "## New Section\n- entry\nIntro prose.\n\n## Section\n\nbody\n",
    )
  })

  it("names the note's first heading rather than a later one", async () => {
    await writeTestNote("two.md", "Intro.\n\n## First\n\n## Second\n")

    const result = await patchNote(
      {
        vaultPath: vault,
        path: "two.md",
        operation: "prepend",
        content: "## New",
      },
      logger,
    )

    expect(result).toEqual({
      message: "Applied prepend to two.md → file body",
      displacedLeadingContent: {
        bytes: Buffer.byteLength("Intro.", "utf8"),
        firstHeading: { text: "First", level: 2 },
      },
      appendReadAsCode: false,
    })
  })

  it("reports a null first heading when the note has none of its own", async () => {
    await writeTestNote("flat.md", "Just prose.\n")

    const result = await patchNote(
      {
        vaultPath: vault,
        path: "flat.md",
        operation: "prepend",
        content: "## New Section",
      },
      logger,
    )

    expect(result).toEqual({
      message: "Applied prepend to flat.md → file body",
      displacedLeadingContent: {
        bytes: Buffer.byteLength("Just prose.", "utf8"),
        firstHeading: null,
      },
      appendReadAsCode: false,
    })
    expect(await readTestNote("flat.md")).toBe("## New Section\nJust prose.\n")
  })

  it("reports the region when blank lines precede the content's heading", async () => {
    await writeTestNote("intro.md", NOTE_WITH_INTRO)

    const result = await patchNote(
      {
        vaultPath: vault,
        path: "intro.md",
        operation: "prepend",
        content: "\n\n## New Section",
      },
      logger,
    )

    expect(result).toEqual({
      message: "Applied prepend to intro.md → file body",
      displacedLeadingContent: {
        bytes: Buffer.byteLength("Intro prose.", "utf8"),
        firstHeading: { text: "Section", level: 2 },
      },
      appendReadAsCode: false,
    })
  })

  it("reports nothing when a callout is prepended above the intro", async () => {
    // The documented leading-callout workflow — it adds a block, it doesn't
    // restructure sections, so it must stay advisory-free.
    await writeTestNote("intro.md", NOTE_WITH_INTRO)

    const result = await patchNote(
      {
        vaultPath: vault,
        path: "intro.md",
        operation: "prepend",
        content: "> [!note] Important\n> Read this first.",
      },
      logger,
    )

    expect(result).toEqual({
      message: "Applied prepend to intro.md → file body",
      displacedLeadingContent: null,
      appendReadAsCode: false,
    })
    expect(await readTestNote("intro.md")).toBe(
      "> [!note] Important\n> Read this first.\nIntro prose.\n\n## Section\n\nbody\n",
    )
  })

  it("reports nothing when the note opens with a heading", async () => {
    // The new H2 terminates at the existing H1, so nothing is captured.
    await writeTestNote("titled.md", "# Title\n\nIntro.\n\n## Section\n")

    const result = await patchNote(
      {
        vaultPath: vault,
        path: "titled.md",
        operation: "prepend",
        content: "## New Section",
      },
      logger,
    )

    expect(result).toEqual({
      message: "Applied prepend to titled.md → file body",
      displacedLeadingContent: null,
      appendReadAsCode: false,
    })
    expect(await readTestNote("titled.md")).toBe(
      "## New Section\n# Title\n\nIntro.\n\n## Section\n",
    )
  })

  it("reports nothing when the region above the first heading is blank", async () => {
    await writeTestNote("blank.md", "\n\n## Section\n\nbody\n")

    const result = await patchNote(
      {
        vaultPath: vault,
        path: "blank.md",
        operation: "prepend",
        content: "## New Section",
      },
      logger,
    )

    expect(result).toEqual({
      message: "Applied prepend to blank.md → file body",
      displacedLeadingContent: null,
      appendReadAsCode: false,
    })
    expect(await readTestNote("blank.md")).toBe("## New Section\n\n\n## Section\n\nbody\n")
  })

  it("reports nothing when the only content above the first lane is a settings block", async () => {
    await writeTestNote("board.md", "\n%% kanban:settings\n```json\n{}\n```\n%%\n")

    const result = await patchNote(
      {
        vaultPath: vault,
        path: "board.md",
        operation: "prepend",
        content: "## Backlog",
      },
      logger,
    )

    expect(result).toEqual({
      message: "Applied prepend to board.md → file body",
      displacedLeadingContent: null,
      appendReadAsCode: false,
    })
    expect(await readTestNote("board.md")).toBe(
      "## Backlog\n\n%% kanban:settings\n```json\n{}\n```\n%%\n",
    )
  })

  it("reports nothing for an append operation", async () => {
    await writeTestNote("intro.md", NOTE_WITH_INTRO)

    const result = await patchNote(
      {
        vaultPath: vault,
        path: "intro.md",
        operation: "append",
        content: "## New Section",
      },
      logger,
    )

    expect(result).toEqual({
      message: "Applied append to intro.md → file body",
      displacedLeadingContent: null,
      appendReadAsCode: false,
    })
    expect(await readTestNote("intro.md")).toBe(
      "Intro prose.\n\n## Section\n\nbody\n## New Section\n",
    )
  })

  it("reports nothing when a heading target is given", async () => {
    await writeTestNote("intro.md", NOTE_WITH_INTRO)

    const result = await patchNote(
      {
        vaultPath: vault,
        path: "intro.md",
        operation: "prepend",
        heading: "Section",
        content: "## New Sub",
      },
      logger,
    )

    expect(result).toEqual({
      message: "Applied prepend to intro.md → ## Section",
      displacedLeadingContent: null,
      appendReadAsCode: false,
    })
    expect(await readTestNote("intro.md")).toBe("Intro prose.\n\n## Section\n## New Sub\n\nbody\n")
  })

  it("detects a CRLF-authored heading in the prepended content", async () => {
    // HEADING_REGEX uses `(.*)` where `.` excludes CR, so without
    // normalization a CRLF-authored heading would read as ordinary text.
    await writeTestNote("intro.md", NOTE_WITH_INTRO)

    const result = await patchNote(
      {
        vaultPath: vault,
        path: "intro.md",
        operation: "prepend",
        content: "## New Section\r\n- entry",
      },
      logger,
    )

    expect(result).toEqual({
      message: "Applied prepend to intro.md → file body",
      displacedLeadingContent: {
        bytes: Buffer.byteLength("Intro prose.", "utf8"),
        firstHeading: { text: "Section", level: 2 },
      },
      appendReadAsCode: false,
    })
  })

  it("reports displacement when an empty heading is prepended above leading content", async () => {
    await writeTestNote("intro.md", NOTE_WITH_INTRO)

    const result = await patchNote(
      {
        vaultPath: vault,
        path: "intro.md",
        operation: "prepend",
        content: "#####",
      },
      logger,
    )

    expect(result).toEqual({
      message: "Applied prepend to intro.md → file body",
      displacedLeadingContent: {
        bytes: Buffer.byteLength("Intro prose.", "utf8"),
        firstHeading: { text: "Section", level: 2 },
      },
      appendReadAsCode: false,
    })
    expect(await readTestNote("intro.md")).toBe("#####\nIntro prose.\n\n## Section\n\nbody\n")
  })

  it.each([
    { label: "a tag line", content: "#project note" },
    { label: "a bare tag", content: "#project" },
    { label: "seven hashes", content: "####### Seven" },
    { label: "a fenced heading", content: "```md\n## Example\n```" },
    { label: "a callout", content: "> [!note] Hi" },
    { label: "plain prose", content: "Just a line." },
  ])("reports nothing when the content starts with $label", async ({ content }) => {
    await writeTestNote("intro.md", NOTE_WITH_INTRO)

    const result = await patchNote(
      { vaultPath: vault, path: "intro.md", operation: "prepend", content },
      logger,
    )

    expect(result).toEqual({
      message: "Applied prepend to intro.md → file body",
      displacedLeadingContent: null,
      appendReadAsCode: false,
    })
    expect(await readTestNote("intro.md")).toBe(`${content}\nIntro prose.\n\n## Section\n\nbody\n`)
  })
})

describe("patchNote — append below a code block that is not closed", () => {
  const OPEN_BLOCK = "```\ncode\n"

  it.each([
    {
      label: "a new section",
      note: `## Log\n${OPEN_BLOCK}`,
      content: "## Next\ntext",
      written: `## Log\n${OPEN_BLOCK}## Next\ntext\n`,
    },
    {
      label: "a section that holds a code block of its own",
      note: `## Log\n${OPEN_BLOCK}`,
      content: "## Next\n```js\nconst a = 1\n```",
      written: `## Log\n${OPEN_BLOCK}## Next\n\`\`\`js\nconst a = 1\n\`\`\`\n`,
    },
    {
      label: "a code block whose first fence closes the note's block, then a section",
      note: `## Log\n${OPEN_BLOCK}`,
      content: "```\nnpm ci\n```\n## Next",
      written: `## Log\n${OPEN_BLOCK}\`\`\`\nnpm ci\n\`\`\`\n## Next\n`,
    },
    {
      label: "the rest of the code, its closing fence and a section",
      note: `## Log\n${OPEN_BLOCK}`,
      content: "more code\n```\n## Next",
      written: `## Log\n${OPEN_BLOCK}more code\n\`\`\`\n## Next\n`,
    },
  ])("reports $label as partly read as code, and writes it", async ({ note, content, written }) => {
    await writeTestNote("log.md", note)

    const result = await patchNote(
      { vaultPath: vault, path: "log.md", operation: "append", content },
      logger,
    )

    expect(result).toEqual({
      message: "Applied append to log.md → file body",
      displacedLeadingContent: null,
      appendReadAsCode: true,
    })
    expect(await readTestNote("log.md")).toBe(written)
  })

  it("reports an append to the section that holds the block", async () => {
    await writeTestNote("log.md", `## Log\n${OPEN_BLOCK}`)

    const result = await patchNote(
      {
        vaultPath: vault,
        path: "log.md",
        operation: "append",
        heading: "Log",
        content: "- [ ] Task",
      },
      logger,
    )

    expect(result).toEqual({
      message: "Applied append to log.md → ## Log",
      displacedLeadingContent: null,
      appendReadAsCode: true,
    })
    expect(await readTestNote("log.md")).toBe(`## Log\n${OPEN_BLOCK}- [ ] Task\n`)
  })

  it("reads a line that ends in two returns as the next read of the note does", async () => {
    // The next read finds a bullet in the first line, so the comment's line and
    // the first fence are in its list item and the second fence opens a block.
    await writeTestNote("log.md", "-\r\r\n  %%\n")

    const result = await patchNote(
      { vaultPath: vault, path: "log.md", operation: "append", content: "  ```\n```\ntext" },
      logger,
    )

    expect(result).toEqual({
      message: "Applied append to log.md → file body",
      displacedLeadingContent: null,
      appendReadAsCode: true,
    })
    expect(await readTestNote("log.md")).toBe("-\r\n  %%\n  ```\n```\ntext\n")
  })

  it.each([
    {
      label: "the note's block is closed",
      note: `## Log\n${OPEN_BLOCK}\`\`\`\n`,
      content: "## Next\n```js\nconst a = 1\n```",
      written: `## Log\n${OPEN_BLOCK}\`\`\`\n## Next\n\`\`\`js\nconst a = 1\n\`\`\`\n`,
    },
    {
      label: "the content only closes the block",
      note: `## Log\n${OPEN_BLOCK}`,
      content: "```",
      written: `## Log\n${OPEN_BLOCK}\`\`\`\n`,
    },
    {
      label: "the content closes the block and goes on",
      note: `## Log\n${OPEN_BLOCK}`,
      content: "```\n## Next\ntext",
      written: `## Log\n${OPEN_BLOCK}\`\`\`\n## Next\ntext\n`,
    },
    {
      label: "a blank line ends the quote that holds the block",
      note: "## Log\n> ```\n> code\n",
      content: "\n> - [ ] Task",
      written: "## Log\n> ```\n> code\n\n> - [ ] Task\n",
    },
    {
      label: "an empty line comes before the fence that closes the block",
      note: `## Log\n${OPEN_BLOCK}`,
      content: "\n```",
      written: `## Log\n${OPEN_BLOCK}\n\`\`\`\n`,
    },
    {
      label: "the content closes a quoted block and goes on below the quote",
      note: "## Log\n> ```\n> code\n",
      content: "> ```\n\n## Next",
      written: "## Log\n> ```\n> code\n> ```\n\n## Next\n",
    },
    {
      label: "the content closes properties, goes on",
      note: "---\na: 1\n",
      content: "---\ntext\n```sh\nnpm ci",
      written: "---\na: 1\n---\ntext\n```sh\nnpm ci\n",
    },
    {
      label: "the content closes properties with a fence",
      note: "---\nnote: |\n  ```\n",
      content: "---\ntext",
      written: "---\nnote: |\n  ```\n---\ntext\n",
    },
    {
      label: "the fence is in the content's properties",
      note: "",
      content: "---\nnote: |\n  ```\n---\n```\nnpm ci\n```",
      written: "---\nnote: |\n  ```\n---\n```\nnpm ci\n```\n",
    },
  ])("reports nothing when $label", async ({ note, content, written }) => {
    await writeTestNote("log.md", note)

    const result = await patchNote(
      { vaultPath: vault, path: "log.md", operation: "append", content },
      logger,
    )

    expect(result).toEqual({
      message: "Applied append to log.md → file body",
      displacedLeadingContent: null,
      appendReadAsCode: false,
    })
    expect(await readTestNote("log.md")).toBe(written)
  })

  it.each([
    {
      label: "an append to a section above the one that holds the block",
      note: `## Tasks\n- [ ] Kept\n## Log\n${OPEN_BLOCK}`,
      request: { operation: "append", heading: "Tasks" } as const,
      target: "## Tasks",
      written: `## Tasks\n- [ ] Kept\n- [ ] Task\n## Log\n${OPEN_BLOCK}`,
    },
    {
      label: "a prepend to the note's body",
      note: `## Log\n${OPEN_BLOCK}`,
      request: { operation: "prepend" } as const,
      target: "file body",
      written: `- [ ] Task\n## Log\n${OPEN_BLOCK}`,
    },
    {
      label: "a prepend to the section that holds the block",
      note: `## Log\n${OPEN_BLOCK}`,
      request: { operation: "prepend", heading: "Log" } as const,
      target: "## Log",
      written: `## Log\n- [ ] Task\n${OPEN_BLOCK}`,
    },
    {
      label: "an insert before the section that holds the block",
      note: `## Log\n${OPEN_BLOCK}`,
      request: { operation: "insert_before", heading: "Log" } as const,
      target: "## Log",
      written: `- [ ] Task\n## Log\n${OPEN_BLOCK}`,
    },
    {
      label: "a replace of the section that holds the block",
      note: `## Log\n${OPEN_BLOCK}`,
      request: { operation: "replace", heading: "Log" } as const,
      target: "## Log",
      written: "## Log\n- [ ] Task\n",
    },
  ])("reports nothing for $label", async ({ note, request, target, written }) => {
    await writeTestNote("log.md", note)

    const result = await patchNote(
      { vaultPath: vault, path: "log.md", content: "- [ ] Task", ...request },
      logger,
    )

    expect(result).toEqual({
      message: `Applied ${request.operation} to log.md → ${target}`,
      displacedLeadingContent: null,
      appendReadAsCode: false,
    })
    expect(await readTestNote("log.md")).toBe(written)
  })
})

describe("patchNote — section-level append", () => {
  it("appends to end of section body", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "append",
        content: "- [ ] Task E",
        heading: "Up Next",
      },
      logger,
    )
    // The empty line that ends Up Next stays above the appended task
    expect(await readTestNote("note.md")).toBe(
      NOTE_WITH_SECTIONS.replace("- [ ] Task C\n\n", "- [ ] Task C\n\n- [ ] Task E\n"),
    )
  })

  it("appends to section with children (end of full section)", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "append",
        content: "- [ ] New task after subtasks",
        heading: "Active",
      },
      logger,
    )
    expect(await readTestNote("note.md")).toBe(
      NOTE_WITH_SECTIONS.replace(
        "- [ ] Sub-task 1\n\n",
        "- [ ] Sub-task 1\n\n- [ ] New task after subtasks\n",
      ),
    )
  })

  it("appends to last section in file", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "append",
        content: "- [x] Task E",
        heading: "Done",
      },
      logger,
    )
    expect(await readTestNote("note.md")).toBe(`${NOTE_WITH_SECTIONS}- [x] Task E\n`)
  })

  it("appends directly below the last line when the note ends with a line break", async () => {
    await writeTestNote("table.md", "## A\n| 1 |\n")
    await patchNote(
      { vaultPath: vault, path: "table.md", operation: "append", content: "| 2 |", heading: "A" },
      logger,
    )
    expect(await readTestNote("table.md")).toBe("## A\n| 1 |\n| 2 |\n")
  })

  it("appends below the empty line that ends a section in the middle of the note", async () => {
    await writeTestNote("middle.md", "## A\n| 1 |\n\n## B\nb\n")
    await patchNote(
      { vaultPath: vault, path: "middle.md", operation: "append", content: "| 2 |", heading: "A" },
      logger,
    )
    expect(await readTestNote("middle.md")).toBe("## A\n| 1 |\n\n| 2 |\n## B\nb\n")
  })

  it("keeps the one empty line that ends the final section above the appended content", async () => {
    await writeTestNote("gap.md", "## A\n| 1 |\n\n")
    await patchNote(
      { vaultPath: vault, path: "gap.md", operation: "append", content: "| 2 |", heading: "A" },
      logger,
    )
    expect(await readTestNote("gap.md")).toBe("## A\n| 1 |\n\n| 2 |\n")
  })

  it("appends directly below the heading of an empty final section", async () => {
    await writeTestNote("empty.md", "## A\n")
    await patchNote(
      { vaultPath: vault, path: "empty.md", operation: "append", content: "| 2 |", heading: "A" },
      logger,
    )
    expect(await readTestNote("empty.md")).toBe("## A\n| 2 |\n")
  })

  it("appends on a new line below the last line when the note does not end with a line break", async () => {
    await writeTestNote("unterminated.md", "## A\n| 1 |")
    await patchNote(
      {
        vaultPath: vault,
        path: "unterminated.md",
        operation: "append",
        content: "| 2 |",
        heading: "A",
      },
      logger,
    )
    expect(await readTestNote("unterminated.md")).toBe("## A\n| 1 |\n| 2 |\n")
  })

  it("leaves an empty line after content that ends with a line break at the end of the note", async () => {
    await writeTestNote("trailing.md", "## A\n| 1 |\n")
    await patchNote(
      {
        vaultPath: vault,
        path: "trailing.md",
        operation: "append",
        content: "| 2 |\n",
        heading: "A",
      },
      logger,
    )
    expect(await readTestNote("trailing.md")).toBe("## A\n| 1 |\n| 2 |\n\n")
  })
})

describe("patchNote — section-level prepend", () => {
  it("prepends right after heading line", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "prepend",
        content: "- [ ] Urgent task",
        heading: "Active",
      },
      logger,
    )
    expect(await readTestNote("note.md")).toBe(
      NOTE_WITH_SECTIONS.replace("## Active\n", "## Active\n- [ ] Urgent task\n"),
    )
  })
})

describe("patchNote — section-level replace", () => {
  it("replaces section body, preserving heading", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "replace",
        content: "Completely new content.\n",
        heading: "Up Next",
      },
      logger,
    )
    expect(await readTestNote("note.md")).toBe(
      NOTE_WITH_SECTIONS.replace(
        "## Up Next\n- [ ] Task C\n\n",
        "## Up Next\nCompletely new content.\n\n",
      ),
    )
  })

  it("replaces section with children when include_children is set", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "replace",
        content: "Replaced all active content.\n",
        heading: "Active",
        includeChildren: true,
      },
      logger,
    )
    expect(await readTestNote("note.md")).toBe(
      NOTE_WITH_SECTIONS.replace(
        "## Active\n- [ ] Task A\n- [ ] Task B\n\n### Subtasks\n- [ ] Sub-task 1\n\n",
        "## Active\nReplaced all active content.\n\n",
      ),
    )
  })
})

describe("patchNote — text that only looks like a setext heading", () => {
  // The line above an empty bullet belongs to the Meeting section.
  const MEETING_BODY = "\n**Attendees**: \n- \n\nNotes here.\n\n"

  it("appends below a bold line that stands above an empty bullet", async () => {
    await writeTestNote("meeting.md", `## Meeting\n${MEETING_BODY}## Next\nOther.\n`)
    await patchNote(
      {
        vaultPath: vault,
        path: "meeting.md",
        operation: "append",
        content: "Added.",
        heading: "Meeting",
      },
      logger,
    )
    expect(await readTestNote("meeting.md")).toBe(
      `## Meeting\n${MEETING_BODY}Added.\n## Next\nOther.\n`,
    )
  })

  it("replaces a bold line that stands above an empty bullet with the rest of its section", async () => {
    await writeTestNote("meeting.md", `## Meeting\n${MEETING_BODY}## Next\nOther.\n`)
    await patchNote(
      {
        vaultPath: vault,
        path: "meeting.md",
        operation: "replace",
        content: "Moved to Friday.\n",
        heading: "Meeting",
      },
      logger,
    )
    expect(await readTestNote("meeting.md")).toBe(
      "## Meeting\nMoved to Friday.\n\n## Next\nOther.\n",
    )
  })

  it("appends below a formula that holds an equals sign on its own line", async () => {
    const energyBody = "Intro.\n\n$$\nE\n=\nmc^2\n$$\n\n"
    await writeTestNote("energy.md", `## Energy\n${energyBody}## Next\nOther.\n`)
    await patchNote(
      {
        vaultPath: vault,
        path: "energy.md",
        operation: "append",
        content: "Added.",
        heading: "Energy",
      },
      logger,
    )
    expect(await readTestNote("energy.md")).toBe(
      `## Energy\n${energyBody}Added.\n## Next\nOther.\n`,
    )
  })

  it("appends below a formula that has a rule right under it", async () => {
    const energyBody = "$$\nE = mc^2\n$$\n---\nNotes.\n"
    await writeTestNote("energy.md", `## Energy\n${energyBody}## Next\nOther.\n`)
    await patchNote(
      {
        vaultPath: vault,
        path: "energy.md",
        operation: "append",
        content: "Added.",
        heading: "Energy",
      },
      logger,
    )
    expect(await readTestNote("energy.md")).toBe(
      `## Energy\n${energyBody}Added.\n## Next\nOther.\n`,
    )
  })

  it("replaces a whole formula that holds an equals sign on its own line", async () => {
    await writeTestNote("energy.md", "## Energy\nIntro.\n\n$$\nE\n=\nmc^2\n$$\n\n## Next\nOther.\n")
    await patchNote(
      {
        vaultPath: vault,
        path: "energy.md",
        operation: "replace",
        content: "Rewritten.\n",
        heading: "Energy",
      },
      logger,
    )
    expect(await readTestNote("energy.md")).toBe("## Energy\nRewritten.\n\n## Next\nOther.\n")
  })

  it("keeps the setext section below a stray $$ when the section that holds it is replaced", async () => {
    await writeTestNote("stray.md", "## A\nold\n$$\n\nB\n---\nkeep me\n\n$$\nx\n$$\n")
    await patchNote(
      { vaultPath: vault, path: "stray.md", operation: "replace", content: "new\n", heading: "A" },
      logger,
    )
    expect(await readTestNote("stray.md")).toBe("## A\nnew\n\nB\n---\nkeep me\n\n$$\nx\n$$\n")
  })

  it("keeps the setext section below whose title starts with a space and a tab", async () => {
    await writeTestNote("plan.md", "## Meeting\nold\n\n \tBudget\n---\nkeep me\n")
    await patchNote(
      {
        vaultPath: vault,
        path: "plan.md",
        operation: "replace",
        content: "new\n",
        heading: "Meeting",
      },
      logger,
    )
    expect(await readTestNote("plan.md")).toBe("## Meeting\nnew\n\n \tBudget\n---\nkeep me\n")
  })

  it("keeps the setext section below when the one above it is replaced twice", async () => {
    await writeTestNote("plan.md", "Status\n------\nold\n\nBudget\n------\nkeep me\n")
    for (const content of ["Done.", "Done again."]) {
      await patchNote(
        { vaultPath: vault, path: "plan.md", operation: "replace", content, heading: "Status" },
        logger,
      )
    }
    expect(await readTestNote("plan.md")).toBe(
      "Status\n------\nDone again.\nBudget\n------\nkeep me\n",
    )
  })
})

describe("patchNote — child-section guard", () => {
  it("blocks replace when the target has a child heading", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    const content = await readTestNote("note.md")
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "note.md",
          operation: "replace",
          content: "New content.\n",
          heading: "Active",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('section "## Active" has 1 child heading: Subtasks'))
    expect(await readTestNote("note.md")).toBe(content)
  })

  it("blocks replace when H1 has multiple child headings", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    const content = await readTestNote("note.md")
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "note.md",
          operation: "replace",
          content: "New content.\n",
          heading: "Main Title",
          headingLevel: 1,
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error('section "# Main Title" has 4 child headings: Active, Subtasks, Up Next, Done'),
    )
    expect(await readTestNote("note.md")).toBe(content)
  })

  it("lists the first 30 child headings and the total when a section has 31", async () => {
    const childNames = Array.from({ length: 31 }, (_, index) => `Child ${index + 1}`)
    const noteContent = `# Main\n\n${childNames.map((childName) => `## ${childName}\n`).join("\n")}`
    await writeTestNote("note.md", noteContent)

    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "note.md",
          operation: "replace",
          content: "New content.\n",
          heading: "Main",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        `section "# Main" has 31 child headings (first 30 of 31): ${childNames.slice(0, 30).join(", ")}`,
      ),
    )
    expect(await readTestNote("note.md")).toBe(noteContent)
  })

  it("allows replace with include_children: true", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "replace",
        content: "Replaced everything.\n",
        heading: "Active",
        includeChildren: true,
      },
      logger,
    )
    expect(await readTestNote("note.md")).toBe(
      NOTE_WITH_SECTIONS.replace(
        "## Active\n- [ ] Task A\n- [ ] Task B\n\n### Subtasks\n- [ ] Sub-task 1\n\n",
        "## Active\nReplaced everything.\n\n",
      ),
    )
  })

  it("does not guard replace on a childless section", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "replace",
        content: "New up-next content.\n",
        heading: "Up Next",
      },
      logger,
    )
    expect(await readTestNote("note.md")).toBe(
      NOTE_WITH_SECTIONS.replace(
        "## Up Next\n- [ ] Task C\n\n",
        "## Up Next\nNew up-next content.\n\n",
      ),
    )
  })

  it("does not guard replace on an empty section (back-to-back headings)", async () => {
    const noteWithEmptySection = `---
title: Test
---

## First
Content here.

## Empty

## Third
More content.
`
    await writeTestNote("empty.md", noteWithEmptySection)
    await patchNote(
      {
        vaultPath: vault,
        path: "empty.md",
        operation: "replace",
        content: "Now has content.\n",
        heading: "Empty",
      },
      logger,
    )
    expect(await readTestNote("empty.md")).toBe(
      noteWithEmptySection.replace("## Empty\n\n", "## Empty\nNow has content.\n\n"),
    )
  })

  it("does not guard append on sections with children", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "append",
        content: "- [ ] Appended task\n",
        heading: "Active",
      },
      logger,
    )
    expect(await readTestNote("note.md")).toBe(
      NOTE_WITH_SECTIONS.replace(
        "- [ ] Sub-task 1\n\n",
        "- [ ] Sub-task 1\n\n- [ ] Appended task\n\n",
      ),
    )
  })

  it("does not guard prepend on sections with children", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "prepend",
        content: "Prepended line.\n",
        heading: "Active",
      },
      logger,
    )
    expect(await readTestNote("note.md")).toBe(
      NOTE_WITH_SECTIONS.replace("## Active\n", "## Active\nPrepended line.\n\n"),
    )
  })
})

describe("patchNote — trailing comment block preservation", () => {
  it("replace on the final heading preserves a trailing kanban:settings block", async () => {
    await writeTestNote("board.md", NOTE_KANBAN)
    await patchNote(
      {
        vaultPath: vault,
        path: "board.md",
        operation: "replace",
        content: "Board archived.\n",
        heading: "Done",
      },
      logger,
    )
    // The empty line above the block is not part of Done's body, so it stays
    // below the empty line that ends the content.
    expect(await readTestNote("board.md")).toBe(
      NOTE_KANBAN.replace("## Done\n\n- [x] Task D\n", "## Done\nBoard archived.\n\n"),
    )
  })

  it("append to the final heading inserts content before the trailing block", async () => {
    await writeTestNote("board.md", NOTE_KANBAN)
    await patchNote(
      {
        vaultPath: vault,
        path: "board.md",
        operation: "append",
        content: "- [x] Task E",
        heading: "Done",
      },
      logger,
    )
    // The empty line above the block stays between the new task and the block
    expect(await readTestNote("board.md")).toBe(
      NOTE_KANBAN.replace("- [x] Task D\n", "- [x] Task D\n- [x] Task E\n"),
    )
  })

  it("prepend to the final heading preserves the trailing block", async () => {
    await writeTestNote("board.md", NOTE_KANBAN)
    await patchNote(
      {
        vaultPath: vault,
        path: "board.md",
        operation: "prepend",
        content: "- [x] Task E",
        heading: "Done",
      },
      logger,
    )
    expect(await readTestNote("board.md")).toBe(
      NOTE_KANBAN.replace("## Done\n", "## Done\n- [x] Task E\n"),
    )
  })

  it("insert_before on the final heading preserves the trailing block", async () => {
    await writeTestNote("board.md", NOTE_KANBAN)
    await patchNote(
      {
        vaultPath: vault,
        path: "board.md",
        operation: "insert_before",
        content: "## Archived\n- [x] Old task\n",
        heading: "Done",
      },
      logger,
    )
    expect(await readTestNote("board.md")).toBe(
      NOTE_KANBAN.replace("## Done\n", "## Archived\n- [x] Old task\n\n## Done\n"),
    )
  })

  it("replace on the final heading preserves a single-line trailing comment", async () => {
    await writeTestNote("notes.md", NOTE_TRAILING_SINGLE_LINE_COMMENT)
    await patchNote(
      {
        vaultPath: vault,
        path: "notes.md",
        operation: "replace",
        content: "Cleared.\n",
        heading: "Notes",
      },
      logger,
    )
    expect(await readTestNote("notes.md")).toBe(
      NOTE_TRAILING_SINGLE_LINE_COMMENT.replace(
        "## Notes\n\n- [x] Done item\n",
        "## Notes\nCleared.\n\n",
      ),
    )
  })

  it("does not treat a mid-body inline comment as a trailing block", async () => {
    await writeTestNote("tasks.md", NOTE_MIDBODY_COMMENT)
    await patchNote(
      {
        vaultPath: vault,
        path: "tasks.md",
        operation: "replace",
        content: "Done section cleared.\n",
        heading: "Done",
      },
      logger,
    )
    // The inline comment is mid-body of Done (Task E follows it), not trailing —
    // so the whole Done body is replaced, comment and Task E included.
    expect(await readTestNote("tasks.md")).toBe(
      NOTE_MIDBODY_COMMENT.replace(
        "## Done\n\n- [x] Task D\n%% reminder: refile these %%\n- [x] Task E\n",
        "## Done\nDone section cleared.\n",
      ),
    )
  })

  it("does not treat %% inside a fenced code block as a trailing block", async () => {
    await writeTestNote("docs.md", NOTE_PERCENT_LINE_IN_CODE_BLOCK)
    await patchNote(
      {
        vaultPath: vault,
        path: "docs.md",
        operation: "replace",
        content: "Rewritten.\n",
        heading: "Config example",
      },
      logger,
    )
    // The `%%` line is inside a fenced code block — section body, not a trailing
    // comment block — so the whole code block is replaced.
    expect(await readTestNote("docs.md")).toBe(
      "---\ntitle: Config example\n---\n\n## Config example\nRewritten.\n",
    )
  })

  it("replace on a heading above a nested EOF section preserves the trailing block", async () => {
    await writeTestNote("board.md", NOTE_NESTED_HEADING_KANBAN)
    await patchNote(
      {
        vaultPath: vault,
        path: "board.md",
        operation: "replace",
        content: "Archived.\n",
        heading: "Done",
        includeChildren: true,
      },
      logger,
    )
    expect(await readTestNote("board.md")).toBe(
      NOTE_NESTED_HEADING_KANBAN.replace(
        "## Done\n\n- [x] Task D\n\n### Sub\n\n- [x] Sub item\n",
        "## Done\nArchived.\n\n",
      ),
    )
  })

  it("replace on a non-final heading leaves the trailing block untouched", async () => {
    await writeTestNote("board.md", NOTE_KANBAN)
    await patchNote(
      {
        vaultPath: vault,
        path: "board.md",
        operation: "replace",
        content: "- [ ] Replaced active\n",
        heading: "Active",
      },
      logger,
    )
    expect(await readTestNote("board.md")).toBe(
      NOTE_KANBAN.replace("## Active\n\n- [ ] Task A\n\n", "## Active\n- [ ] Replaced active\n\n"),
    )
  })

  it("append to a large Done section with assorted Kanban patterns inserts before trailing block", async () => {
    // Exercises common TASKS.md patterns: escaped pipes in wikilinks, block IDs,
    // backtick-wrapped code, very long lines, indented sub-items, and many items.
    // All task text is fictional — the fixture only exists to vary the
    // structural shape of cards inside a single board.
    const doneItems = [
      "- [x] Initial project scaffold ➕ 2026-04-20 ✅ 2026-04-20 ^scaffold",
      "- [x] Set up CI/CD pipeline ➕ 2026-04-21 ✅ 2026-04-22",
      "- [x] [[Notes/projects/sample-task-a\\|Sample: refactor configuration loader]] ➕ 2026-04-23 ✅ 2026-04-25 ^sample-a",
      "- [x] Add full-text search backend ➕ 2026-04-24 ✅ 2026-04-26",
      "- [x] [[Notes/projects/sample-task-b\\|Sample: section-aware document operations]] ➕ 2026-04-25 ✅ 2026-04-27 ^sample-b",
      "\t- [x] Add section filtering",
      "\t- [x] Add append-with-dates support",
      "\t- [x] Handle auto-create of missing files",
      "- [x] Wire up handler module with 20+ endpoints ➕ 2026-04-26 ✅ 2026-04-28",
      "- [x] Quickstart: local development setup ➕ 2026-05-01 ✅ 2026-05-02",
      "- [x] Quickstart: production deployment ➕ 2026-05-01 ✅ 2026-05-03",
      "- [x] Community files: LICENSE, CONTRIBUTING, CODE_OF_CONDUCT ➕ 2026-05-04 ✅ 2026-05-04",
      "- [x] Upgrade runtime and core dependencies (pinned versions) ➕ 2026-05-04 ✅ 2026-05-05",
      "- [x] [[Notes/projects/sample-task-c\\|Sample: improved API documentation pass]] ➕ 2026-05-05 ✅ 2026-05-06 ^sample-c",
      "- [x] README rewrite (progressive disclosure, 494→200 lines) ➕ 2026-05-06 ✅ 2026-05-07",
      "- [x] Add deployment walkthrough doc ➕ 2026-05-06 ✅ 2026-05-07",
      "- [x] Add registry manifest file ➕ 2026-05-06 ✅ 2026-05-07",
      "- [x] Fix architecture doc accuracy + release automation ➕ 2026-05-08 ✅ 2026-05-08",
      "- [x] Dead code cleanup pass ➕ 2026-05-09 ✅ 2026-05-09",
      "- [x] Readability pass: explicit names, doc comments, early returns ➕ 2026-05-09 ✅ 2026-05-10",
      "- [x] Add token verification test coverage ➕ 2026-05-10 ✅ 2026-05-10",
      "- [x] Add `update_properties` + `properties_only` flag ➕ 2026-05-10 ✅ 2026-05-11 ^props",
      "- [x] Add static analysis to CI pipeline ➕ 2026-05-11 ✅ 2026-05-12",
      "- [x] Restrict ingress to a single proxied endpoint ➕ 2026-05-12 ✅ 2026-05-13 ^ingress",
      "\t- [x] Add `ORIGIN_URL` + `PORT_CIDRS` env vars",
      "\t- [x] Add `parseCidrs` helper with named constants",
      "\t- [x] Set up reverse proxy as a systemd service",
      "\t- [x] Configure tunnel route `tunnel.example.com` → `localhost:8000`",
      "\t- [x] Migrate DNS to the new provider",
      "- [x] Restrict admin access to private overlay network ➕ 2026-05-13 ✅ 2026-05-14 ^admin-net",
      "- [x] Fix IaC `ForceNew` race on port resource — always-two-entries + `deleteBeforeReplace` ➕ 2026-05-13 ✅ 2026-05-14",
      "- [x] Organize source tree into domain subdirectories (`operations/`, `search/`, `auth/`) ➕ 2026-05-14 ✅ 2026-05-14",
      "- [x] Add Markdown syntax guidance to 4 write tool descriptions ➕ 2026-05-14 ✅ 2026-05-14",
      "- [x] Audit + fix `replace_in_note` scope: positively scoped + cross-section move recipe ➕ 2026-05-15 ✅ 2026-05-15",
      "- [x] Add sort-order docs + `date` frontmatter convention to tool descriptions ➕ 2026-05-15 ✅ 2026-05-15",
      "- [x] Externalize config (`config.ts`, factory pattern, config threading) ➕ 2026-05-15 ✅ 2026-05-16 ^config-ext",
      "- [x] Bootstrap templates for new installs (`templates/`) ➕ 2026-05-16 ✅ 2026-05-16",
      "- [x] `update_memory` auto-create + graceful `get_memory` + newest-first suffix ➕ 2026-05-16 ✅ 2026-05-16",
      "- [x] First public release v1.0.0 ➕ 2026-05-18 ✅ 2026-05-18",
      "- [x] CI hardened: secrets pulled from secret store, sensitive logs masked ➕ 2026-05-18 ✅ 2026-05-18",
      "- [x] A very long task description that exceeds two hundred characters to test line-length handling in the parser — this kind of verbose description sometimes appears when tasks are auto-generated from detailed session logs or copied from PR descriptions with full context ➕ 2026-05-18 ✅ 2026-05-18",
      "- [x] Fix `#` rendering in card with code: `heading.match(/^#{1,6} /)` ➕ 2026-05-18 ✅ 2026-05-18",
      '- [x] Handle edge case where `config["key"]` has escaped quotes ➕ 2026-05-18 ✅ 2026-05-18',
    ]
    const content = `---
kanban-plugin: board
---

## Active

- [ ] Phase 2: LightRAG integration ➕ 2026-05-19 ^lightrag

## Up Next

- [ ] Rate limiting middleware ➕ 2026-05-18
- [ ] Caddy TLS termination ➕ 2026-05-18

## Waiting On

## Someday

- [ ] Mobile-friendly OAuth consent page ➕ 2026-05-10

## Done

${doneItems.join("\n")}

%% kanban:settings
\`\`\`
{"kanban-plugin":"board","hide-tags-in-title":true}
\`\`\`
%%
`
    await writeTestNote("big-board.md", content)
    await patchNote(
      {
        vaultPath: vault,
        path: "big-board.md",
        operation: "append",
        content: "- [x] Newly completed task ➕ 2026-05-19 ✅ 2026-05-19",
        heading: "Done",
      },
      logger,
    )
    expect(await readTestNote("big-board.md")).toBe(
      content.replace(
        "\n\n%% kanban:settings",
        "\n- [x] Newly completed task ➕ 2026-05-19 ✅ 2026-05-19\n\n%% kanban:settings",
      ),
    )
  })

  it("append to Done survives a stray %% in card text that toggles comment state", async () => {
    // A stray `%%` in a card's text (e.g. `100%%`) must not toggle the
    // parser's comment state. If it did, the `%% kanban:settings` opener would
    // read as a closer, the settings block would go undetected, and the append
    // would land below it.
    const content = `---
kanban-plugin: board
---

## Active

- [ ] Current work

## Done

- [x] Normal task one ➕ 2026-05-01 ✅ 2026-05-01
- [x] Fixed the 100%% rendering bug ➕ 2026-05-02 ✅ 2026-05-02
- [x] Normal task two ➕ 2026-05-03 ✅ 2026-05-03

%% kanban:settings
\`\`\`
{"kanban-plugin":"board"}
\`\`\`
%%
`
    await writeTestNote("stray-pct.md", content)
    await patchNote(
      {
        vaultPath: vault,
        path: "stray-pct.md",
        operation: "append",
        content: "- [x] Appended after stray %% card",
        heading: "Done",
      },
      logger,
    )
    expect(await readTestNote("stray-pct.md")).toBe(
      content.replace(
        "\n\n%% kanban:settings",
        "\n- [x] Appended after stray %% card\n\n%% kanban:settings",
      ),
    )
  })

  it("append to Done when a card has an inline Obsidian comment with %%", async () => {
    // An inline comment like `%% note to self %%` has TWO `%%` on one line,
    // toggling open then closed — comment state returns to "off". This should
    // NOT break trailing block detection.
    const content = `---
kanban-plugin: board
---

## Done

- [x] Task with %% inline comment %% in it ➕ 2026-05-01 ✅ 2026-05-01
- [x] Another task ➕ 2026-05-02 ✅ 2026-05-02

%% kanban:settings
\`\`\`
{"kanban-plugin":"board"}
\`\`\`
%%
`
    await writeTestNote("inline-comment.md", content)
    await patchNote(
      {
        vaultPath: vault,
        path: "inline-comment.md",
        operation: "append",
        content: "- [x] New task after inline comment card",
        heading: "Done",
      },
      logger,
    )
    expect(await readTestNote("inline-comment.md")).toBe(
      content.replace(
        "\n\n%% kanban:settings",
        "\n- [x] New task after inline comment card\n\n%% kanban:settings",
      ),
    )
  })

  it("append to Done when an odd number of stray %% lines appear in cards", async () => {
    // Three separate lines each containing a single mid-line `%%` — under the
    // old per-substring count, the odd total left the parser "open" before
    // reaching the trailing block, so the block opener was misinterpreted as
    // a closer to the stray comment.
    const content = `---
kanban-plugin: board
---

## Done

- [x] Card with 50%% off deal ➕ 2026-05-01 ✅ 2026-05-01
- [x] Another 75%% discount card ➕ 2026-05-02 ✅ 2026-05-02
- [x] And 33%% savings here ➕ 2026-05-03 ✅ 2026-05-03

%% kanban:settings
\`\`\`
{"kanban-plugin":"board"}
\`\`\`
%%
`
    await writeTestNote("odd-pct.md", content)
    await patchNote(
      {
        vaultPath: vault,
        path: "odd-pct.md",
        operation: "append",
        content: "- [x] Task appended after triple stray %%",
        heading: "Done",
      },
      logger,
    )
    expect(await readTestNote("odd-pct.md")).toBe(
      content.replace(
        "\n\n%% kanban:settings",
        "\n- [x] Task appended after triple stray %%\n\n%% kanban:settings",
      ),
    )
  })

  it("replace on a heading with only blank lines before the trailing block", async () => {
    const content = `---
kanban-plugin: board
---

## Done

%% kanban:settings
\`\`\`
{"kanban-plugin":"board"}
\`\`\`
%%
`
    await writeTestNote("board.md", content)
    await patchNote(
      {
        vaultPath: vault,
        path: "board.md",
        operation: "replace",
        content: "- [x] New task\n",
        heading: "Done",
      },
      logger,
    )
    // Done's body is empty: the empty line under its heading sits above the
    // block, so it stays below the empty line that ends the content.
    expect(await readTestNote("board.md")).toBe(
      content.replace("## Done\n", "## Done\n- [x] New task\n\n"),
    )
  })

  it("append to a heading with only blank lines before the trailing block", async () => {
    const content = `---
kanban-plugin: board
---

## Done

%% kanban:settings
\`\`\`
{"kanban-plugin":"board"}
\`\`\`
%%
`
    await writeTestNote("board.md", content)
    await patchNote(
      {
        vaultPath: vault,
        path: "board.md",
        operation: "append",
        content: "- [x] Appended task",
        heading: "Done",
      },
      logger,
    )
    expect(await readTestNote("board.md")).toBe(
      content.replace("## Done\n", "## Done\n- [x] Appended task\n"),
    )
  })

  it("replace on the last section is unaffected when there is no trailing block", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "replace",
        content: "Nothing left.\n",
        heading: "Done",
      },
      logger,
    )
    expect(await readTestNote("note.md")).toBe(
      NOTE_WITH_SECTIONS.replace("## Done\n- [x] Task D\n", "## Done\nNothing left.\n"),
    )
  })
})

describe("patchNote — insert_before", () => {
  it("inserts content above the heading line", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "insert_before",
        content: "## Context\nSome context here.\n",
        heading: "Done",
      },
      logger,
    )
    expect(await readTestNote("note.md")).toBe(
      NOTE_WITH_SECTIONS.replace("## Done\n", "## Context\nSome context here.\n\n## Done\n"),
    )
  })

  it("inserts before the first heading", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "insert_before",
        content: "# Preface\nBefore everything.\n",
        heading: "Main Title",
      },
      logger,
    )
    expect(await readTestNote("note.md")).toBe(
      NOTE_WITH_SECTIONS.replace(
        "# Main Title\n",
        "# Preface\nBefore everything.\n\n# Main Title\n",
      ),
    )
  })
})

describe("patchNote — what ends a section below the content", () => {
  const THREE_SECTIONS = "# Note\n\n## Log\nold\n\n## Next\nkeep\n\n## Last\nkeep too\n"
  const KANBAN_SETTINGS = '%% kanban:settings\n```\n{"kanban-plugin":"board"}\n```\n%%\n'

  it.each([
    {
      label: "a replace whose code block is cut off",
      note: THREE_SECTIONS,
      request: { operation: "replace", heading: "Log" } as const,
      content: "Steps:\n```sh\nnpm ci\n",
      lostEnd: 'the heading "## Next"',
      corrected: "Steps:\n```sh\nnpm ci\n```\n",
      written:
        "# Note\n\n## Log\nSteps:\n```sh\nnpm ci\n```\n\n## Next\nkeep\n\n## Last\nkeep too\n",
    },
    {
      label: "a replace with same-length nested fences",
      note: THREE_SECTIONS,
      request: { operation: "replace", heading: "Log" } as const,
      content: "```md\nRun:\n```sh\nnpm ci\n```\nDone.\n```\n",
      lostEnd: 'the heading "## Next"',
      corrected: "````md\nRun:\n```sh\nnpm ci\n```\nDone.\n````\n",
      written:
        "# Note\n\n## Log\n````md\nRun:\n```sh\nnpm ci\n```\nDone.\n````\n\n## Next\nkeep\n\n## Last\nkeep too\n",
    },
    {
      label: "a replace with an open comment",
      note: "## Log\nold\n\n## Next\nkeep\n\n%%\nprivate\n%%\n\n## Last\nkeep too\n",
      request: { operation: "replace", heading: "Log" } as const,
      content: "%% todo\n",
      lostEnd: 'the heading "## Next"',
      corrected: "%% todo %%\n",
      written: "## Log\n%% todo %%\n\n## Next\nkeep\n\n%%\nprivate\n%%\n\n## Last\nkeep too\n",
    },
    {
      label: "an append with an open code block",
      note: THREE_SECTIONS,
      request: { operation: "append", heading: "Log" } as const,
      content: "```sh\nnpm ci\n",
      lostEnd: 'the heading "## Next"',
      corrected: "```sh\nnpm ci\n```\n",
      written:
        "# Note\n\n## Log\nold\n\n```sh\nnpm ci\n```\n\n## Next\nkeep\n\n## Last\nkeep too\n",
    },
    {
      label: "a prepend with an open code block",
      note: THREE_SECTIONS,
      request: { operation: "prepend", heading: "Log" } as const,
      content: "```sh\nnpm ci\n",
      lostEnd: 'the heading "## Next"',
      corrected: "```sh\nnpm ci\n```\n",
      written:
        "# Note\n\n## Log\n```sh\nnpm ci\n```\n\nold\n\n## Next\nkeep\n\n## Last\nkeep too\n",
    },
    {
      label: "an insert_before with an open code block",
      note: THREE_SECTIONS,
      request: { operation: "insert_before", heading: "Last" } as const,
      content: "```sh\nnpm ci\n",
      lostEnd: 'the heading "## Last"',
      corrected: "```sh\nnpm ci\n```\n",
      written:
        "# Note\n\n## Log\nold\n\n## Next\nkeep\n\n```sh\nnpm ci\n```\n\n## Last\nkeep too\n",
    },
    {
      label: "a body prepend with an open code block",
      note: THREE_SECTIONS,
      request: { operation: "prepend" } as const,
      content: "```sh\nnpm ci\n",
      lostEnd: 'the heading "# Note"',
      corrected: "```sh\nnpm ci\n```\n",
      written:
        "```sh\nnpm ci\n```\n\n# Note\n\n## Log\nold\n\n## Next\nkeep\n\n## Last\nkeep too\n",
    },
    {
      label: "an append that reuses a later heading",
      note: THREE_SECTIONS,
      request: { operation: "append", heading: "Log" } as const,
      content: "## Next\n```sh\nnpm ci\n",
      lostEnd: 'the heading "## Next"',
      corrected: "## Next\n```sh\nnpm ci\n```\n",
      written:
        "# Note\n\n## Log\nold\n\n## Next\n```sh\nnpm ci\n```\n\n## Next\nkeep\n\n## Last\nkeep too\n",
    },
    {
      // The `---` under Title closes the block, so Title is inside it and Next is not.
      label: "a body prepend with open properties",
      note: "# Title\n---\n## Next\nkeep\n",
      request: { operation: "prepend" } as const,
      content: "---\ntags: [a]\n",
      lostEnd: 'the heading "# Title"',
      corrected: "---\ntags: [a]\n---\n",
      written: "---\ntags: [a]\n---\n\n# Title\n---\n## Next\nkeep\n",
    },
    {
      // The note's own `---` opens the block that the content's `---` closes.
      label: "a rule that closes properties above it",
      note: "---\n# Title\nstatus: draft\n\n## Log\n\n## Next\nkeep\n",
      request: { operation: "append", heading: "Log" } as const,
      content: "---",
      lostEnd: 'the heading "# Title"',
      corrected: "***",
      written: "---\n# Title\nstatus: draft\n\n## Log\n\n***\n## Next\nkeep\n",
    },
    {
      label: "a replace that closes properties above it",
      note: "---\n\n## Log\nold\n",
      request: { operation: "replace", heading: "Log" } as const,
      content: "---\nnew\n",
      lostEnd: 'the heading "## Log"',
      corrected: "new\n",
      written: "---\n\n## Log\nnew\n",
    },
    {
      // The first fence is part of the property, so the fence below the block opens code.
      label: "code left open below a fenced property",
      note: "## Next\nkeep\n",
      request: { operation: "prepend" } as const,
      content: "---\nnote: |\n  ```\n---\n```\n",
      lostEnd: 'the heading "## Next"',
      corrected: "---\nnote: |\n  ```\n---\n```\n```\n",
      written: "---\nnote: |\n  ```\n---\n```\n```\n\n## Next\nkeep\n",
    },
    {
      // The child's own closing fence ends the open block, so Next stays readable.
      label: "a prepend that hides only a child",
      note: "## Log\ntext\n\n### Child\n```\nx\n```\n\n## Next\nkeep\n",
      request: { operation: "prepend", heading: "Log" } as const,
      content: "```sh\nnpm ci\n",
      lostEnd: 'the heading "### Child"',
      corrected: "```sh\nnpm ci\n```\n",
      written: "## Log\n```sh\nnpm ci\n```\n\ntext\n\n### Child\n```\nx\n```\n\n## Next\nkeep\n",
    },
    {
      // Below a bullet the indented %% is part of the list item, and an
      // underlined heading does not end the list. Without the bullet, the
      // comment runs on over Child.
      label: "a replace that hides a later heading",
      note: "## Log\n- item\nNext\n=\n  %%\n## Child\nkeep\n",
      request: { operation: "replace", heading: "Log" } as const,
      content: "plain",
      lostEnd: 'the heading "## Child"',
      corrected: "- plain",
      written: "## Log\n- plain\nNext\n=\n  %%\n## Child\nkeep\n",
    },
    {
      label: "code left open above the last comment",
      note: "## Log\ntext\n\n%%\nprivate one\nprivate two\n%%\n",
      request: { operation: "append", heading: "Log" } as const,
      content: "```sh\nnpm ci\n",
      lostEnd: "the comment that ends the note",
      corrected: "```sh\nnpm ci\n```",
      written: "## Log\ntext\n```sh\nnpm ci\n```\n\n%%\nprivate one\nprivate two\n%%\n",
    },
    {
      label: "a comment left open above the last one",
      note: "## Log\ntext\n\n%%\nprivate one\nprivate two\n%%\n",
      request: { operation: "append", heading: "Log" } as const,
      content: "%% todo",
      lostEnd: "the comment that ends the note",
      corrected: "%% todo %%",
      written: "## Log\ntext\n%% todo %%\n\n%%\nprivate one\nprivate two\n%%\n",
    },
    {
      label: "a comment left open above a one-liner",
      note: "## Log\ntext\n\n%% private %%\n",
      request: { operation: "replace", heading: "Log" } as const,
      content: "%% todo",
      lostEnd: "the comment that ends the note",
      corrected: "%% todo %%",
      written: "## Log\n%% todo %%\n\n%% private %%\n",
    },
    {
      label: "code left open above Kanban settings",
      note: `## Done\n\n- [x] Task\n\n${KANBAN_SETTINGS}`,
      request: { operation: "append", heading: "Done" } as const,
      content: "```sh\nnpm ci",
      lostEnd: "the comment that ends the note",
      corrected: "```sh\nnpm ci\n```",
      written: `## Done\n\n- [x] Task\n\`\`\`sh\nnpm ci\n\`\`\`\n\n${KANBAN_SETTINGS}`,
    },
    {
      label: "code left open above an empty board",
      note: KANBAN_SETTINGS,
      request: { operation: "prepend" } as const,
      content: "```sh\nnpm ci\n",
      lostEnd: "the comment that ends the note",
      corrected: "```sh\nnpm ci\n```\n",
      written: `\`\`\`sh\nnpm ci\n\`\`\`\n\n${KANBAN_SETTINGS}`,
    },
    {
      // The bullet takes the indented comment into its list item.
      label: "a bullet above an indented last comment",
      note: "## Log\nold\n  %%\n  private\n  %%\n",
      request: { operation: "replace", heading: "Log" } as const,
      content: "- item",
      lostEnd: "the comment that ends the note",
      corrected: "plain",
      written: "## Log\nplain\n  %%\n  private\n  %%\n",
    },
    {
      // A lone hyphen is a bullet only once the extra \r is gone, as it is when
      // the saved note is read.
      label: "a bullet that ends in two returns",
      note: "## Log\nold\n  %%\n  private\n  %%\n",
      request: { operation: "replace", heading: "Log" } as const,
      content: "-\r\r",
      lostEnd: "the comment that ends the note",
      corrected: "plain",
      written: "## Log\nplain\n  %%\n  private\n  %%\n",
    },
    {
      label: "the same bullet below properties",
      note: "---\na: 1\n---\n## Log\nold\n  %%\n  private\n  %%\n",
      request: { operation: "replace", heading: "Log" } as const,
      content: "-\r\r",
      lostEnd: "the comment that ends the note",
      corrected: "plain",
      written: "---\na: 1\n---\n## Log\nplain\n  %%\n  private\n  %%\n",
    },
  ])(
    "refuses $label, and writes the corrected content",
    async ({ note, request, content, lostEnd, corrected, written }) => {
      await writeTestNote("log.md", note)
      const refusal = new SectionEndLostError(
        `nothing was written: with this content, ${lostEnd} would no longer be read as one`,
      )
      const patchLog = (patchContent: string) => {
        return patchNote(
          { vaultPath: vault, path: "log.md", content: patchContent, ...request },
          logger,
        )
      }

      await expect(patchLog(content)).rejects.toThrow(refusal)
      expect(await readTestNote("log.md")).toBe(note)
      await expect(patchLog(content)).rejects.toThrow(refusal)
      expect(await readTestNote("log.md")).toBe(note)

      await patchLog(corrected)
      expect(await readTestNote("log.md")).toBe(written)
    },
  )

  it.each([
    {
      label: "a closed shell sample with a # comment",
      note: THREE_SECTIONS,
      request: { operation: "append", heading: "Log", content: "```sh\n# install\nnpm ci\n```\n" },
      written:
        "# Note\n\n## Log\nold\n\n```sh\n# install\nnpm ci\n```\n\n## Next\nkeep\n\n## Last\nkeep too\n",
    },
    {
      label: "a replace that swaps child headings",
      note: "## Log\nold\n\n### Dropped\nx\n\n## Next\nkeep\n",
      request: {
        operation: "replace",
        heading: "Log",
        content: "new\n\n### Added\ny\n",
        includeChildren: true,
      },
      written: "## Log\nnew\n\n### Added\ny\n\n## Next\nkeep\n",
    },
    {
      label: "an open code block in the last section",
      note: THREE_SECTIONS,
      request: { operation: "append", heading: "Last", content: "```sh\nnpm ci" },
      written: `${THREE_SECTIONS}\`\`\`sh\nnpm ci\n`,
    },
    {
      label: "code left open above the last text",
      note: THREE_SECTIONS,
      request: { operation: "prepend", heading: "Last", content: "```" },
      written: "# Note\n\n## Log\nold\n\n## Next\nkeep\n\n## Last\n```\nkeep too\n",
    },
    {
      label: "code left open inside a quote",
      note: THREE_SECTIONS,
      request: { operation: "append", heading: "Log", content: "> ```sh\n> npm ci\n" },
      written: "# Note\n\n## Log\nold\n\n> ```sh\n> npm ci\n\n## Next\nkeep\n\n## Last\nkeep too\n",
    },
    {
      label: "a properties block that holds a fence",
      note: "## Next\nkeep\n",
      request: { operation: "prepend", content: "---\nnote: |\n  ```\n---\n" },
      written: "---\nnote: |\n  ```\n---\n\n## Next\nkeep\n",
    },
    {
      label: "a top rule below a properties block",
      note: "---\na: 1\n---\n## Log\nold\n\n---\n## Next\nkeep\n",
      request: { operation: "prepend", content: "---" },
      written: "---\na: 1\n---\n---\n## Log\nold\n\n---\n## Next\nkeep\n",
    },
    {
      label: "a formula left open above a heading",
      note: THREE_SECTIONS,
      request: { operation: "append", heading: "Log", content: "$$\nx = 1\n" },
      written: "# Note\n\n## Log\nold\n\n$$\nx = 1\n\n## Next\nkeep\n\n## Last\nkeep too\n",
    },
    {
      label: "text right above an underlined heading",
      note: "## Log\nold\nBudget\n---\nkeep\n",
      request: { operation: "append", heading: "Log", content: "tail" },
      written: "## Log\nold\ntail\nBudget\n---\nkeep\n",
    },
    {
      label: "a bullet above a one-line last comment",
      note: "## Log\nold\n%% private %%\n",
      request: { operation: "append", heading: "Log", content: "- item" },
      written: "## Log\nold\n- item\n%% private %%\n",
    },
    {
      label: "a body append below the last comment",
      note: "## Log\nold\n\n%% private %%\n",
      request: { operation: "append", content: "## Next" },
      written: "## Log\nold\n\n%% private %%\n## Next\n",
    },
    {
      label: "a replace that restores hidden headings",
      note: "## Log\n```sh\nnpm ci\n\n## Next\nkeep\n",
      request: {
        operation: "replace",
        heading: "Log",
        content: "```sh\nnpm ci\n```\n\n## Next\nkeep\n",
      },
      written: "## Log\n```sh\nnpm ci\n```\n\n## Next\nkeep\n",
    },
  ] as const)("writes $label", async ({ note, request, written }) => {
    await writeTestNote("log.md", note)

    await patchNote({ vaultPath: vault, path: "log.md", ...request }, logger)

    expect(await readTestNote("log.md")).toBe(written)
  })

  it("throws the refusal as a SectionEndLostError", async () => {
    await writeTestNote("log.md", THREE_SECTIONS)

    // The tool layer picks the remedy by the class, and toThrow would accept a
    // plain Error with the same message.
    const refusal = await captureRejection(
      patchNote(
        { vaultPath: vault, path: "log.md", operation: "append", heading: "Log", content: "```" },
        logger,
      ),
    )

    expect(refusal).toBeInstanceOf(SectionEndLostError)
    expect(refusal).toHaveProperty(
      "message",
      'nothing was written: with this content, the heading "## Next" would no longer be read as one',
    )
  })

  it("refuses a code block that starts on a list marker's line, and writes one that starts below it", async () => {
    await writeTestNote("log.md", THREE_SECTIONS)
    const appendToLog = (content: string) => {
      return patchNote(
        { vaultPath: vault, path: "log.md", operation: "append", heading: "Log", content },
        logger,
      )
    }

    // The block is complete Markdown. The line reader does not see a fence behind
    // a list marker, so it takes the closing fence for an opening one.
    await expect(appendToLog("- ```sh\n  npm ci\n  ```\n")).rejects.toThrow(
      new SectionEndLostError(
        'nothing was written: with this content, the heading "## Next" would no longer be read as one',
      ),
    )
    expect(await readTestNote("log.md")).toBe(THREE_SECTIONS)

    await appendToLog("-\n  ```sh\n  npm ci\n  ```\n")
    expect(await readTestNote("log.md")).toBe(
      "# Note\n\n## Log\nold\n\n-\n  ```sh\n  npm ci\n  ```\n\n## Next\nkeep\n\n## Last\nkeep too\n",
    )
  })

  it("leaves a repair that takes back a false heading to insertAtAnchor", async () => {
    // Run's code block never closes, so the fences below it pair up wrongly: the
    // comment in the shell sample reads as a heading, and Next and Last do not.
    const note = "### Run\n```sh\nnpm ci\n\n## Next\n```\n# install\nnpm i\n```\n\n## Last\nkeep\n"
    await writeTestNote("log.md", note)

    await expect(
      patchNote(
        { vaultPath: vault, path: "log.md", operation: "append", heading: "Run", content: "```" },
        logger,
      ),
    ).rejects.toThrow(
      new SectionEndLostError(
        'nothing was written: with this content, the heading "# install" would no longer be read as one',
      ),
    )
    expect(await readTestNote("log.md")).toBe(note)

    await insertAtAnchor(
      { vaultPath: vault, path: "log.md", anchor: "npm ci", position: "after", content: "```" },
      logger,
    )
    const repairedNote =
      "### Run\n```sh\nnpm ci\n```\n\n## Next\n```\n# install\nnpm i\n```\n\n## Last\nkeep\n"
    expect(await readTestNote("log.md")).toBe(repairedNote)

    // Last can be named again only when its heading is read as one.
    await patchNote(
      { vaultPath: vault, path: "log.md", operation: "append", heading: "Last", content: "more" },
      logger,
    )
    expect(await readTestNote("log.md")).toBe(`${repairedNote}more\n`)
  })

  it("leaves a repair that moves the comment ending the note to replaceInNote", async () => {
    // Log's comment never closes, so the last %% of the private block opens a
    // comment that runs to the end of the note, over Last.
    const note = "## Log\n%% todo\n\n## Next\nkeep\n\n%%\nprivate\n%%\n\n## Last\nkeep\n"
    await writeTestNote("log.md", note)

    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "log.md",
          operation: "replace",
          heading: "Log",
          content: "%% todo %%\n\n## Next\nkeep\n\n%%\nprivate",
        },
        logger,
      ),
    ).rejects.toThrow(
      new SectionEndLostError(
        "nothing was written: with this content, the comment that ends the note would no longer be read as one",
      ),
    )
    expect(await readTestNote("log.md")).toBe(note)

    await replaceInNote(
      { vaultPath: vault, path: "log.md", oldText: "%% todo", newText: "%% todo %%" },
      logger,
    )
    const repairedNote = "## Log\n%% todo %%\n\n## Next\nkeep\n\n%%\nprivate\n%%\n\n## Last\nkeep\n"
    expect(await readTestNote("log.md")).toBe(repairedNote)

    // Last can be named again only when its heading is read as one.
    await patchNote(
      { vaultPath: vault, path: "log.md", operation: "append", heading: "Last", content: "more" },
      logger,
    )
    expect(await readTestNote("log.md")).toBe(`${repairedNote}more\n`)
  })
})

// ── Frontmatter preservation ────────────────────────────────────

describe("frontmatter preservation", () => {
  // NOTE_WITH_SECTIONS writes `tags: [test]` in flow style, so a whole-note
  // check also catches a properties block rewritten in another YAML style.
  it.each([
    {
      label: "append",
      operation: "append",
      heading: undefined,
      includeChildren: undefined,
      expectedNote: `${NOTE_WITH_SECTIONS}marker\n`,
    },
    {
      label: "prepend",
      operation: "prepend",
      heading: undefined,
      includeChildren: undefined,
      expectedNote: NOTE_WITH_SECTIONS.replace(
        "---\n\n# Main Title",
        "---\nmarker\n\n# Main Title",
      ),
    },
    {
      label: "replace",
      operation: "replace",
      heading: "Active",
      includeChildren: true,
      expectedNote: NOTE_WITH_SECTIONS.replace(
        "## Active\n- [ ] Task A\n- [ ] Task B\n\n### Subtasks\n- [ ] Sub-task 1\n\n",
        "## Active\nmarker\n",
      ),
    },
    {
      label: "insert_before",
      operation: "insert_before",
      heading: "Active",
      includeChildren: undefined,
      expectedNote: NOTE_WITH_SECTIONS.replace("## Active\n", "marker\n## Active\n"),
    },
  ] as const)(
    "$label keeps the properties block as written and edits the body",
    async ({ operation, heading, includeChildren, expectedNote }) => {
      await writeTestNote("note.md", NOTE_WITH_SECTIONS)
      await patchNote(
        {
          vaultPath: vault,
          path: "note.md",
          operation,
          content: "marker",
          heading,
          includeChildren,
        },
        logger,
      )

      expect(await readTestNote("note.md")).toBe(expectedNote)
    },
  )

  it("handles file with no frontmatter", async () => {
    await writeTestNote("no-fm.md", NOTE_NO_FRONTMATTER)
    await patchNote(
      {
        vaultPath: vault,
        path: "no-fm.md",
        operation: "append",
        content: "Appended text.",
        heading: "Section One",
      },
      logger,
    )
    expect(await readTestNote("no-fm.md")).toBe(
      NOTE_NO_FRONTMATTER.replace("Content one.\n\n", "Content one.\n\nAppended text.\n"),
    )
  })

  it("keeps a local-offset created datetime byte-identical through patchNote", async () => {
    const stamped = `---
title: Stamped
date: 2026-05-13
created: 2026-05-13T20:00:00-04:00
---

## Section
Body text.
`
    await writeTestNote("stamped.md", stamped)
    await patchNote(
      {
        vaultPath: vault,
        path: "stamped.md",
        operation: "append",
        content: "Appended.",
        heading: "Section",
      },
      logger,
    )
    expect(await readTestNote("stamped.md")).toBe(`${stamped}Appended.\n`)
  })

  it("keeps a local-offset created datetime byte-identical through replaceInNote", async () => {
    await writeTestNote(
      "stamped-replace.md",
      `---
created: 2026-05-13T20:00:00-04:00
---

old text
`,
    )
    await replaceInNote(
      {
        vaultPath: vault,
        path: "stamped-replace.md",
        oldText: "old text",
        newText: "new text",
      },
      logger,
    )
    const updated = await readTestNote("stamped-replace.md")
    expect(updated).toBe("---\ncreated: 2026-05-13T20:00:00-04:00\n---\n\nnew text\n")
  })

  it("preserves complex frontmatter (nested objects, arrays)", async () => {
    const content = `---
title: Complex
tags: [a, b, c]
nested:
  key: value
  list:
    - one
    - two
number: 42
---

## Section
Body text.
`
    await writeTestNote("complex.md", content)
    await patchNote(
      {
        vaultPath: vault,
        path: "complex.md",
        operation: "replace",
        content: "New body.",
        heading: "Section",
      },
      logger,
    )
    expect(await readTestNote("complex.md")).toBe(content.replace("Body text.", "New body."))
  })
})

// ── Error cases ─────────────────────────────────────────────────

describe("patchNote errors", () => {
  it("errors on file not found", async () => {
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "missing.md",
          operation: "append",
          content: "text",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('note not found: "missing.md"'))
  })

  it("reports a path through a file as not found, never the server's path", async () => {
    await writeFile(join(vault, "plan.md"), "# Plan\n", "utf8")
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "plan.md/child.md",
          operation: "append",
          content: "text",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('note not found: "plan.md/child.md"'))
  })

  it("errors on path traversal", async () => {
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "../escape.md",
          operation: "append",
          content: "text",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('path traversal blocked: "../escape.md" escapes vault root'))
  })

  it("rejects content containing a control character", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: "note.md",
          operation: "append",
          content: "new\x00content",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        "content contains a control character (U+0000 at position 3) — control characters other than tab, LF, and CR are not allowed",
      ),
    )
  })
})

describe("body edits keep the properties block as written", () => {
  const BLOCKS = [
    { label: "a commented block", block: "---\n# keep me\ntitle: 'Quoted'   # inline\n---\n" },
    { label: "a flow-style block", block: "---\ntags: [a, b]\n---\n" },
    { label: "a block that is not valid YAML", block: "---\ntitle: [unclosed\n---\n" },
    { label: "a list block", block: "---\n- a\n- b\n---\n" },
    { label: "a single-value block", block: "---\nJust a paragraph.\n---\n" },
    { label: "an explicitly tagged block", block: "---\nstatus: !done\n---\n" },
  ]

  // Each edit runs on a body of "old line\nkeep line\n" and leaves the body shown
  const EDITS = [
    {
      tool: "patchNote",
      edit: (path: string) => {
        return patchNote({ vaultPath: vault, path, operation: "prepend", content: "added" }, logger)
      },
      editedBody: "added\nold line\nkeep line\n",
    },
    {
      tool: "replaceInNote",
      edit: (path: string) => {
        return replaceInNote(
          { vaultPath: vault, path, oldText: "old line", newText: "new line" },
          logger,
        )
      },
      editedBody: "new line\nkeep line\n",
    },
    {
      tool: "deleteSpan",
      edit: (path: string) => {
        return deleteSpan({ vaultPath: vault, path, startAnchor: "old line" }, logger)
      },
      editedBody: "keep line\n",
    },
    {
      tool: "replaceSpan",
      edit: (path: string) => {
        return replaceSpan(
          { vaultPath: vault, path, startAnchor: "old line", content: "new line" },
          logger,
        )
      },
      editedBody: "new line\nkeep line\n",
    },
    {
      tool: "insertAtAnchor",
      edit: (path: string) => {
        return insertAtAnchor(
          { vaultPath: vault, path, anchor: "old line", position: "after", content: "added" },
          logger,
        )
      },
      editedBody: "old line\nadded\nkeep line\n",
    },
  ]

  const CASES = EDITS.flatMap((edit) => {
    return BLOCKS.map((block) => ({
      label: `${edit.tool} on ${block.label}`,
      edit: edit.edit,
      editedBody: edit.editedBody,
      block: block.block,
    }))
  })

  it.each(CASES)("$label edits the body and writes the block back unchanged", async (testCase) => {
    await writeTestNote("kept.md", `${testCase.block}old line\nkeep line\n`)

    await testCase.edit("kept.md")

    expect(await readTestNote("kept.md")).toBe(`${testCase.block}${testCase.editedBody}`)
  })

  it("refuses a prepend that would open a note with no properties with --- lines it cannot keep", async () => {
    const original = "Intro\n"
    await writeTestNote("plain.md", original)
    expect(await readTestNote("plain.md")).toBe(original)

    const refusal = await captureRejection(
      patchNote(
        {
          vaultPath: vault,
          path: "plain.md",
          operation: "prepend",
          content: "---\nJust a paragraph.\n---\n",
        },
        logger,
      ),
    )

    expect(refusal).toBeInstanceOf(UnkeepableOpeningBlockError)
    expect(refusal).toHaveProperty(
      "message",
      "the note would open with a properties block the server cannot keep: properties block holds a single value, not key-value pairs (a --- line at the top and a later --- line make a properties block), so rewriting the note would delete it",
    )
    expect(await readTestNote("plain.md")).toBe(original)
  })
})

describe("patchNote — duplicate-heading guard", () => {
  it.each(["replace", "prepend", "append", "insert_before"] as const)(
    "rejects %s when content begins with the target heading, leaving the note untouched",
    async (operation) => {
      await writeTestNote("note.md", NOTE_WITH_SECTIONS)
      await expect(
        patchNote(
          {
            vaultPath: vault,
            path: "note.md",
            operation,
            content: "## Up Next\n- [ ] New task\n",
            heading: "Up Next",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          'content begins with the heading "## Up Next", which would duplicate it — heading-targeted ops keep the matched heading, so omit the heading line from content.',
        ),
      )
      // Rejected before any write — the file is byte-for-byte unchanged.
      expect(await readTestNote("note.md")).toBe(NOTE_WITH_SECTIONS)
    },
  )

  it("allows content whose leading heading differs from the target", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "replace",
        content: "## Other Heading\nbody\n",
        heading: "Up Next",
      },
      logger,
    )
    // Exact whole-file result — the properties block is written back as it was.
    expect(await readTestNote("note.md")).toBe(`---
title: Test Note
tags: [test]
---

# Main Title

Intro paragraph.

## Active
- [ ] Task A
- [ ] Task B

### Subtasks
- [ ] Sub-task 1

## Up Next
## Other Heading
body

## Done
- [x] Task D
`)
  })

  it("allows a same-text heading at a different level (not a duplicate)", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await patchNote(
      {
        vaultPath: vault,
        path: "note.md",
        operation: "replace",
        content: "### Up Next\nsub\n",
        heading: "Up Next",
      },
      logger,
    )
    // Exact whole-file result — the properties block is written back as it was.
    expect(await readTestNote("note.md")).toBe(`---
title: Test Note
tags: [test]
---

# Main Title

Intro paragraph.

## Active
- [ ] Task A
- [ ] Task B

### Subtasks
- [ ] Sub-task 1

## Up Next
### Up Next
sub

## Done
- [x] Task D
`)
  })
})

// ── Edge cases ──────────────────────────────────────────────────

describe("patchNote edge cases", () => {
  it("handles empty section body", async () => {
    const content = `---
title: Empty
---

## Empty Section

## Next Section
Content.
`
    await writeTestNote("empty.md", content)
    await patchNote(
      {
        vaultPath: vault,
        path: "empty.md",
        operation: "append",
        content: "Now has content.",
        heading: "Empty Section",
      },
      logger,
    )
    expect(await readTestNote("empty.md")).toBe(
      content.replace("## Empty Section\n\n", "## Empty Section\n\nNow has content.\n"),
    )
  })

  it("handles note with only frontmatter", async () => {
    await writeTestNote("only-fm.md", "---\ntitle: Empty\n---\n")
    await patchNote(
      {
        vaultPath: vault,
        path: "only-fm.md",
        operation: "append",
        content: "## First Section\nContent.",
      },
      logger,
    )
    expect(await readTestNote("only-fm.md")).toBe(
      "---\ntitle: Empty\n---\n## First Section\nContent.\n",
    )
  })

  it("handles heading at very end of file with no body", async () => {
    const content = `---
title: Trailing
---

## Has Content
Some text.

## Trailing Heading
`
    await writeTestNote("trailing.md", content)
    await patchNote(
      {
        vaultPath: vault,
        path: "trailing.md",
        operation: "append",
        content: "Added to trailing.",
        heading: "Trailing Heading",
      },
      logger,
    )
    expect(await readTestNote("trailing.md")).toBe(`${content}Added to trailing.\n`)
  })

  it("handles file in subdirectory", async () => {
    const content = `---
title: Nested
---

## Section
Body.
`
    await writeTestNote("sub/dir/nested.md", content)
    await patchNote(
      {
        vaultPath: vault,
        path: "sub/dir/nested.md",
        operation: "append",
        content: "More body.",
        heading: "Section",
      },
      logger,
    )
    expect(await readTestNote("sub/dir/nested.md")).toBe(`${content}More body.\n`)
  })

  // Each operation puts the content in a different place, so a call routed to
  // the wrong operation also fails
  it.each([
    { operation: "append", expectedNote: "## A\nx\n- item\n- item\n## B\ny\n" },
    { operation: "prepend", expectedNote: "## A\n- item\n- item\nx\n## B\ny\n" },
    { operation: "insert_before", expectedNote: "- item\n- item\n## A\nx\n## B\ny\n" },
  ] as const)(
    "writes the content again when the same $operation runs twice",
    async ({ operation, expectedNote }) => {
      await writeTestNote("repeat.md", "## A\nx\n## B\ny\n")
      const repeatedPatch = {
        vaultPath: vault,
        path: "repeat.md",
        operation,
        heading: "A",
        content: "- item",
      }
      await patchNote(repeatedPatch, logger)
      await patchNote(repeatedPatch, logger)

      expect(await readTestNote("repeat.md")).toBe(expectedNote)
    },
  )
})

// ── replaceInNote ───────────────────────────────────────────────

describe("replaceInNote", () => {
  it("replaces first occurrence by default", async () => {
    const content = `---
title: Replace Test
---

The word apple appears here.
And apple appears here too.
`
    await writeTestNote("replace.md", content)
    const result = await replaceInNote(
      {
        vaultPath: vault,
        path: "replace.md",
        oldText: "apple",
        newText: "orange",
      },
      logger,
    )
    expect(result).toEqual({
      message: "Replaced 1 occurrence in replace.md",
      count: 1,
    })
    expect(await readTestNote("replace.md")).toBe(
      content.replace("The word apple", "The word orange"),
    )
  })

  it("replaces all occurrences when flag is set", async () => {
    const content = `---
title: Replace All
---

apple and apple and apple.
`
    await writeTestNote("replace-all.md", content)
    const result = await replaceInNote(
      {
        vaultPath: vault,
        path: "replace-all.md",
        oldText: "apple",
        newText: "orange",
        replaceAllOccurrences: true,
      },
      logger,
    )
    expect(result).toEqual({
      message: "Replaced 3 occurrences in replace-all.md",
      count: 3,
    })
    expect(await readTestNote("replace-all.md")).toBe(
      content.replace("apple and apple and apple.", "orange and orange and orange."),
    )
  })

  it("replaces the copy of old_text inside the first call's new_text when the call repeats", async () => {
    await writeTestNote("repeat.md", "- [ ] task\n")
    const repeatedReplace = {
      vaultPath: vault,
      path: "repeat.md",
      oldText: "task",
      newText: "task (done)",
    }
    await replaceInNote(repeatedReplace, logger)
    const repeatResult = await replaceInNote(repeatedReplace, logger)

    expect(repeatResult).toEqual({ message: "Replaced 1 occurrence in repeat.md", count: 1 })
    expect(await readTestNote("repeat.md")).toBe("- [ ] task (done) (done)\n")
  })

  it("rejects a repeated call once old_text is gone, leaving the first call's edit", async () => {
    await writeTestNote("repeat.md", "Status: draft\n")
    const repeatedReplace = {
      vaultPath: vault,
      path: "repeat.md",
      oldText: "draft",
      newText: "final",
    }
    await replaceInNote(repeatedReplace, logger)

    await expect(replaceInNote(repeatedReplace, logger)).rejects.toThrow(
      new Error('text not found in "repeat.md": "draft"'),
    )
    expect(await readTestNote("repeat.md")).toBe("Status: final\n")
  })

  it("errors on empty old_text", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await expect(
      replaceInNote(
        {
          vaultPath: vault,
          path: "note.md",
          oldText: "",
          newText: "anything",
        },
        logger,
      ),
    ).rejects.toThrow(new Error("oldText cannot be empty"))
  })

  it("rejects new_text containing a control character", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await expect(
      replaceInNote(
        {
          vaultPath: vault,
          path: "note.md",
          oldText: "Task A",
          newText: "Task\x00A",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        "new_text contains a control character (U+0000 at position 4) — control characters other than tab, LF, and CR are not allowed",
      ),
    )
  })

  it("errors when old_text not found", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await expect(
      replaceInNote(
        {
          vaultPath: vault,
          path: "note.md",
          oldText: "nonexistent text",
          newText: "replacement",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('text not found in "note.md": "nonexistent text"'))
  })

  it("handles multi-line old_text", async () => {
    const content = `---
title: Multiline
---

Line one.
Line two.
Line three.
`
    await writeTestNote("multi.md", content)
    await replaceInNote(
      {
        vaultPath: vault,
        path: "multi.md",
        oldText: "Line one.\nLine two.",
        newText: "Replaced block.",
      },
      logger,
    )
    expect(await readTestNote("multi.md")).toBe(
      content.replace("Line one.\nLine two.", "Replaced block."),
    )
  })

  it("replaces with empty string (deletion)", async () => {
    const content = `---
title: Delete
---

Keep this. Remove this. Keep this too.
`
    await writeTestNote("delete.md", content)
    await replaceInNote(
      {
        vaultPath: vault,
        path: "delete.md",
        oldText: "Remove this. ",
        newText: "",
      },
      logger,
    )
    expect(await readTestNote("delete.md")).toBe(
      "---\ntitle: Delete\n---\n\nKeep this. Keep this too.\n",
    )
  })

  it("preserves frontmatter during replacement", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await replaceInNote(
      {
        vaultPath: vault,
        path: "note.md",
        oldText: "Task A",
        newText: "Task Alpha",
      },
      logger,
    )
    expect(await readTestNote("note.md")).toBe(NOTE_WITH_SECTIONS.replace("Task A", "Task Alpha"))
  })

  it("is case-sensitive", async () => {
    const content = `---
title: Case
---

Hello World.
`
    await writeTestNote("case.md", content)
    await expect(
      replaceInNote(
        {
          vaultPath: vault,
          path: "case.md",
          oldText: "hello world",
          newText: "replaced",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('text not found in "case.md": "hello world"'))
  })

  it("errors on file not found", async () => {
    await expect(
      replaceInNote(
        {
          vaultPath: vault,
          path: "missing.md",
          oldText: "text",
          newText: "new",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('note not found: "missing.md"'))
  })

  it("errors on path traversal", async () => {
    await expect(
      replaceInNote(
        {
          vaultPath: vault,
          path: "../escape.md",
          oldText: "text",
          newText: "new",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('path traversal blocked: "../escape.md" escapes vault root'))
  })

  it("truncates long old_text in error message", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    const longText = "x".repeat(100)
    await expect(
      replaceInNote(
        {
          vaultPath: vault,
          path: "note.md",
          oldText: longText,
          newText: "new",
        },
        logger,
      ),
    ).rejects.toThrow(new Error(`text not found in "note.md": "${"x".repeat(80)}…"`))
  })

  it("collapses the blank-line run a deletion with empty new_text leaves behind", async () => {
    const content = `---
title: Board
---

## Active

- [ ] Task A

- [ ] Task B
`
    await writeTestNote("board.md", content)
    await replaceInNote(
      {
        vaultPath: vault,
        path: "board.md",
        oldText: "- [ ] Task A\n",
        newText: "",
      },
      logger,
    )
    const updated = await readTestNote("board.md")
    expect(updated).toBe(`---
title: Board
---

## Active

- [ ] Task B
`)
  })

  it("leaves a blank-line run elsewhere in the body when deleting with empty new_text", async () => {
    const content = `---
title: Distant
---

top


middle
TEXT TO DELETE
after
`
    await writeTestNote("distant.md", content)
    await replaceInNote(
      {
        vaultPath: vault,
        path: "distant.md",
        oldText: "TEXT TO DELETE\n",
        newText: "",
      },
      logger,
    )
    const updated = await readTestNote("distant.md")
    expect(updated).toBe(`---
title: Distant
---

top


middle
after
`)
  })

  it("does not collapse blank lines when new_text is non-empty", async () => {
    const content = `---
title: Spaced
---

Line one


Line two
`
    await writeTestNote("spaced.md", content)
    await replaceInNote(
      {
        vaultPath: vault,
        path: "spaced.md",
        oldText: "Line one",
        newText: "Line replaced",
      },
      logger,
    )
    expect(await readTestNote("spaced.md")).toBe(content.replace("Line one", "Line replaced"))
  })
})

describe("deleteSpan", () => {
  // A long, URL- and wikilink-bearing middle row — the kind of payload that a
  // full-text old_text would have to echo back. Anchored deletion avoids that.
  const SESSIONS_TABLE = `---
title: Sessions
---

## History

| 2026-05-01 | [[sessions/a|First]] short row |
| 2026-05-02 | ${"[[sessions/b|Second]] ".repeat(40)}see https://example.com/x?y=1&z=2 |
| 2026-05-03 | [[sessions/c|Third]] short row |
`

  it("deletes a single long row by a short start anchor with no end anchor", async () => {
    await writeTestNote("sessions.md", SESSIONS_TABLE)
    const result = await deleteSpan(
      { vaultPath: vault, path: "sessions.md", startAnchor: "| 2026-05-02 |" },
      logger,
    )
    const updated = await readTestNote("sessions.md")
    const expectedPreview =
      (
        "| 2026-05-02 | " +
        "[[sessions/b|Second]] ".repeat(40) +
        "see https://example.com/x?y=1&z=2 |"
      ).slice(0, 80) + "…"
    expect(result).toBe(`Deleted 1 line from sessions.md: "${expectedPreview}"`)
    // Whole-file assertion: the long middle row is gone and both neighbours
    // survive verbatim, with no stray blank line or duplication left behind.
    expect(updated).toBe(`---
title: Sessions
---

## History

| 2026-05-01 | [[sessions/a|First]] short row |
| 2026-05-03 | [[sessions/c|Third]] short row |
`)
  })

  it("deletes a multi-line block from the start line through the end line, inclusive", async () => {
    const content = `---
title: Plan
---

Before paragraph.

> [!warning] Stale
> line two
> line three
> remove after launch

After paragraph.
`
    await writeTestNote("plan.md", content)
    const result = await deleteSpan(
      {
        vaultPath: vault,
        path: "plan.md",
        startAnchor: "> [!warning] Stale",
        endAnchor: "remove after launch",
      },
      logger,
    )
    const updated = await readTestNote("plan.md")
    expect(result).toBe(
      `Deleted 4 lines from plan.md: "> [!warning] Stale
> line two
> line three
> remove after launch"`,
    )
    // All four callout lines gone (including the last — guards an exclusive-end
    // bug), surrounding paragraphs intact, blank run collapsed.
    expect(updated).toBe(`---
title: Plan
---

Before paragraph.

After paragraph.
`)
  })

  it("treats start and end anchors on the same line as a single-line span", async () => {
    const content = `---
title: Single
---

keep before
alpha middle omega
keep after
`
    await writeTestNote("single.md", content)
    const result = await deleteSpan(
      {
        vaultPath: vault,
        path: "single.md",
        startAnchor: "alpha",
        endAnchor: "omega",
      },
      logger,
    )
    const updated = await readTestNote("single.md")
    expect(result).toBe('Deleted 1 line from single.md: "alpha middle omega"')
    expect(updated).toBe(`---
title: Single
---

keep before
keep after
`)
  })

  it("searches the end anchor only at or after the start line", async () => {
    const content = `---
title: Order
---

MARK appears before.
START of block
middle line
MARK appears again.
tail line
`
    await writeTestNote("order.md", content)
    await deleteSpan(
      {
        vaultPath: vault,
        path: "order.md",
        startAnchor: "START of block",
        endAnchor: "MARK",
      },
      logger,
    )
    const updated = await readTestNote("order.md")
    // The earlier MARK line is left alone; the span runs from the start line to
    // the later MARK line (inclusive). Whole-file assertion guards a from-zero
    // end search that would have cut the wrong span.
    expect(updated).toBe(`---
title: Order
---

MARK appears before.
tail line
`)
  })

  it("collapses blank-line runs left behind by the deletion", async () => {
    const content = `---
title: Spaced
---

A

LINE TO DELETE

B
`
    await writeTestNote("spaced.md", content)
    await deleteSpan({ vaultPath: vault, path: "spaced.md", startAnchor: "LINE TO DELETE" }, logger)
    const updated = await readTestNote("spaced.md")
    expect(updated).toBe(`---
title: Spaced
---

A

B
`)
  })

  it("leaves a blank-line run elsewhere in the body, away from the deleted lines", async () => {
    const content = `---
title: Distant
---

top


middle
LINE TO DELETE
after
`
    await writeTestNote("distant.md", content)
    await deleteSpan(
      { vaultPath: vault, path: "distant.md", startAnchor: "LINE TO DELETE" },
      logger,
    )
    const updated = await readTestNote("distant.md")
    expect(updated).toBe(`---
title: Distant
---

top


middle
after
`)
  })

  it("collapses blank-line runs in a CRLF-authored note and writes LF-only output", async () => {
    // CRLF body: split("\n") leaves a trailing "\r" on each line, which would
    // defeat the LF-only blank-run collapse unless the reader strips it.
    const content = "---\ntitle: Crlf\n---\n\r\nA\r\n\r\nLINE TO DELETE\r\n\r\nB\r\n"
    await writeTestNote("crlf.md", content)
    await deleteSpan({ vaultPath: vault, path: "crlf.md", startAnchor: "LINE TO DELETE" }, logger)
    const updated = await readTestNote("crlf.md")
    expect(updated).toBe(`---
title: Crlf
---

A

B
`)
  })

  it("preserves frontmatter when deleting a body line", async () => {
    const content = `---
title: Kept
type: note
---

- [ ] Task A
- [ ] Task B
`
    await writeTestNote("note.md", content)
    await deleteSpan({ vaultPath: vault, path: "note.md", startAnchor: "- [ ] Task A" }, logger)
    const updated = await readTestNote("note.md")
    // Whole-file assertion: both frontmatter keys survive untouched and only
    // the targeted body line is removed.
    expect(updated).toBe(`---
title: Kept
type: note
---

- [ ] Task B
`)
  })

  it("does not match an anchor that appears only in frontmatter", async () => {
    const content = `---
title: "- [ ] Task A"
---

- [ ] Task B
`
    await writeTestNote("note.md", content)
    await expect(
      deleteSpan({ vaultPath: vault, path: "note.md", startAnchor: "- [ ] Task A" }, logger),
    ).rejects.toThrow(new Error('start anchor not found in "note.md": "- [ ] Task A"'))
  })

  it("does not disturb a trailing kanban:settings block", async () => {
    await writeTestNote("board.md", NOTE_KANBAN)
    await deleteSpan({ vaultPath: vault, path: "board.md", startAnchor: "- [ ] Task A" }, logger)
    const updated = await readTestNote("board.md")
    // Whole-file assertion: the Active card is gone, but the fenced
    // kanban:settings block at EOF survives byte-for-byte.
    expect(updated).toBe(`---
kanban-plugin: board
---

## Active

## Done

- [x] Task D

%% kanban:settings
\`\`\`
{"kanban-plugin":"board"}
\`\`\`
%%
`)
  })

  it("deletes the last line of a file with no trailing newline without stranding a blank", async () => {
    const content = `---
title: Tail
---

first line
last line`
    await writeTestNote("tail.md", content)
    await deleteSpan({ vaultPath: vault, path: "tail.md", startAnchor: "last line" }, logger)
    const updated = await readTestNote("tail.md")
    expect(updated).toBe(`---
title: Tail
---

first line
`)
  })

  it("matches an anchor containing wikilink/pipe characters literally, not as regex", async () => {
    const content = `---
title: Links
---

| 1 | [[Notes/Page|Alias]] keep |
| 2 | [[Notes/Other|Alias]] drop |
`
    await writeTestNote("links.md", content)
    await deleteSpan(
      {
        vaultPath: vault,
        path: "links.md",
        startAnchor: "[[Notes/Other|Alias]]",
      },
      logger,
    )
    const updated = await readTestNote("links.md")
    // The "drop" row is matched literally (the [[ and | are not regex) and
    // removed; the sibling row with the same alias survives.
    expect(updated).toBe(`---
title: Links
---

| 1 | [[Notes/Page|Alias]] keep |
`)
  })

  it("reports the line count and a preview of the removed text", async () => {
    const content = `---
title: Preview
---

unique line to remove
other line
`
    await writeTestNote("preview.md", content)
    const result = await deleteSpan(
      {
        vaultPath: vault,
        path: "preview.md",
        startAnchor: "unique line to remove",
      },
      logger,
    )
    expect(result).toBe('Deleted 1 line from preview.md: "unique line to remove"')
  })

  it("truncates a long removed line in the confirmation preview", async () => {
    const longLine = "z".repeat(100)
    const content = `---
title: Long
---

${longLine}
keep me
`
    await writeTestNote("long.md", content)
    const result = await deleteSpan(
      { vaultPath: vault, path: "long.md", startAnchor: longLine },
      logger,
    )
    // Deterministic message: 80-char truncation + ellipsis of the removed line.
    expect(result).toBe(`Deleted 1 line from long.md: "${"z".repeat(80)}…"`)
  })

  it("keeps an emoji whole when the preview cut falls on it", async () => {
    // The emoji is the 80th character but spans UTF-16 units 80 and 81.
    const emojiLine = "z".repeat(79) + "🎉 tail"
    await writeTestNote("emoji.md", `---\ntitle: Emoji\n---\n\n${emojiLine}\nkeep me\n`)
    const result = await deleteSpan(
      { vaultPath: vault, path: "emoji.md", startAnchor: "🎉 tail" },
      logger,
    )

    expect(result).toBe(`Deleted 1 line from emoji.md: "${"z".repeat(79)}🎉…"`)
  })

  it("ends the preview before a flag the cut would split", async () => {
    // The flag is two code points, the 80th and 81st.
    const flagLine = "z".repeat(79) + "🇨🇦 tail"
    await writeTestNote("flag.md", `---\ntitle: Flag\n---\n\n${flagLine}\nkeep me\n`)
    const result = await deleteSpan(
      { vaultPath: vault, path: "flag.md", startAnchor: "🇨🇦 tail" },
      logger,
    )

    expect(result).toBe(`Deleted 1 line from flag.md: "${"z".repeat(79)}…"`)
  })

  it("previews a line of 80 emoji in full", async () => {
    // 80 characters, but 160 UTF-16 units.
    const emojiLine = "🎉".repeat(80)
    await writeTestNote("emoji.md", `---\ntitle: Emoji\n---\n\n${emojiLine}\nkeep me\n`)
    const result = await deleteSpan(
      { vaultPath: vault, path: "emoji.md", startAnchor: "🎉🎉" },
      logger,
    )

    expect(result).toBe(`Deleted 1 line from emoji.md: "${emojiLine}"`)
  })

  it("deletes the first matching line when first_match is set on the start anchor", async () => {
    const content = `---
title: Dups
---

top line
- [ ] dup
middle line
- [ ] dup
bottom line
`
    await writeTestNote("dups.md", content)
    await deleteSpan(
      {
        vaultPath: vault,
        path: "dups.md",
        startAnchor: "- [ ] dup",
        firstMatch: true,
      },
      logger,
    )
    const updated = await readTestNote("dups.md")
    // Only the first duplicate is removed (top now sits above middle); the
    // second identical line survives.
    expect(updated).toBe(`---
title: Dups
---

top line
middle line
- [ ] dup
bottom line
`)
  })

  it("resolves an ambiguous end anchor to its first match when first_match is set", async () => {
    const content = `---
title: EndFirst
---

START unique
inside one
- end candidate
inside two
- end candidate
tail line
`
    await writeTestNote("endfirst.md", content)
    await deleteSpan(
      {
        vaultPath: vault,
        path: "endfirst.md",
        startAnchor: "START unique",
        endAnchor: "- end candidate",
        firstMatch: true,
      },
      logger,
    )
    const updated = await readTestNote("endfirst.md")
    // Span ends at the FIRST end-candidate line; everything after it survives.
    expect(updated).toBe(`---
title: EndFirst
---

inside two
- end candidate
tail line
`)
  })

  it("empties the body when the span covers every body line", async () => {
    const content = `---
title: WholeBody
---

only line one
only line two
`
    await writeTestNote("whole.md", content)
    const result = await deleteSpan(
      {
        vaultPath: vault,
        path: "whole.md",
        startAnchor: "only line one",
        endAnchor: "only line two",
      },
      logger,
    )
    const updated = await readTestNote("whole.md")
    expect(result).toBe(
      `Deleted 2 lines from whole.md: "only line one
only line two"`,
    )
    // Frontmatter survives; the entire body collapses to a single blank line.
    expect(updated).toBe(`---
title: WholeBody
---

`)
  })

  it("errors on empty start_anchor", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await expect(
      deleteSpan({ vaultPath: vault, path: "note.md", startAnchor: "" }, logger),
    ).rejects.toThrow(new Error("startAnchor cannot be empty"))
  })

  it("errors on empty end_anchor", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await expect(
      deleteSpan(
        {
          vaultPath: vault,
          path: "note.md",
          startAnchor: "- [ ] Task A",
          endAnchor: "",
        },
        logger,
      ),
    ).rejects.toThrow(new Error("endAnchor cannot be empty"))
  })

  it("errors when the start anchor is not found, leaving the file unchanged", async () => {
    await writeTestNote("note.md", NOTE_WITH_SECTIONS)
    await expect(
      deleteSpan({ vaultPath: vault, path: "note.md", startAnchor: "no such line" }, logger),
    ).rejects.toThrow(new Error('start anchor not found in "note.md": "no such line"'))
    expect(await readTestNote("note.md")).toBe(NOTE_WITH_SECTIONS)
  })

  it("errors when the end anchor exists only before the start line", async () => {
    const content = `---
title: EndBefore
---

EARLY marker
START here
later content
`
    await writeTestNote("endbefore.md", content)
    await expect(
      deleteSpan(
        {
          vaultPath: vault,
          path: "endbefore.md",
          startAnchor: "START here",
          endAnchor: "EARLY marker",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'end anchor not found in "endbefore.md" at or after the start anchor: "EARLY marker"',
      ),
    )
    expect(await readTestNote("endbefore.md")).toBe(content)
  })

  it("errors on an ambiguous start anchor by default, leaving the file unchanged", async () => {
    const content = `---
title: Ambig
---

- [ ] dup
- [ ] dup
`
    await writeTestNote("ambig.md", content)
    await expect(
      deleteSpan({ vaultPath: vault, path: "ambig.md", startAnchor: "- [ ] dup" }, logger),
    ).rejects.toThrow(
      new Error('ambiguous start anchor in "ambig.md": "- [ ] dup" matches 2 lines'),
    )
    expect(await readTestNote("ambig.md")).toBe(content)
  })

  it("errors on an ambiguous end anchor by default, leaving the file unchanged", async () => {
    const content = `---
title: AmbigEnd
---

START unique
- end candidate
- end candidate
`
    await writeTestNote("ambigend.md", content)
    await expect(
      deleteSpan(
        {
          vaultPath: vault,
          path: "ambigend.md",
          startAnchor: "START unique",
          endAnchor: "- end candidate",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'ambiguous end anchor in "ambigend.md": "- end candidate" matches 2 lines at or after the start anchor',
      ),
    )
    expect(await readTestNote("ambigend.md")).toBe(content)
  })

  it("errors on file not found", async () => {
    await expect(
      deleteSpan({ vaultPath: vault, path: "missing.md", startAnchor: "x" }, logger),
    ).rejects.toThrow(new Error('note not found: "missing.md"'))
  })

  it("errors on path traversal", async () => {
    await expect(
      deleteSpan({ vaultPath: vault, path: "../escape.md", startAnchor: "x" }, logger),
    ).rejects.toThrow(new Error('path traversal blocked: "../escape.md" escapes vault root'))
  })
})

// ── Concurrent writes ─────────────────────────────────────────

describe("concurrent writes (exclusive lock)", () => {
  it("rejects the second write when two patchNote calls target the same note", async () => {
    await writeTestNote("board.md", "---\ntitle: Board\n---\n\n## Active\n\n- [ ] Existing task\n")

    // Promise.allSettled preserves input order; withExclusiveFileLock throws
    // synchronously, so the first call acquires the lock and the second rejects.
    const [first, second] = await Promise.allSettled([
      patchNote(
        {
          vaultPath: vault,
          path: "board.md",
          operation: "append",
          heading: "Active",
          content: "- [ ] Task A",
        },
        logger,
      ),
      patchNote(
        {
          vaultPath: vault,
          path: "board.md",
          operation: "append",
          heading: "Active",
          content: "- [ ] Task B",
        },
        logger,
      ),
    ])

    expect(first.status).toBe("fulfilled")
    expect(second).toEqual({
      status: "rejected",
      reason: new Error("concurrent write in progress"),
    })
  })

  it("rejects the second write when replaceInNote and patchNote target the same note", async () => {
    await writeTestNote(
      "note.md",
      "---\ntitle: Note\n---\n\n## Section\n\nOriginal text.\n\n- Item one\n",
    )

    const [first, second] = await Promise.allSettled([
      replaceInNote(
        {
          vaultPath: vault,
          path: "note.md",
          oldText: "Original text.",
          newText: "Updated text.",
        },
        logger,
      ),
      patchNote(
        {
          vaultPath: vault,
          path: "note.md",
          operation: "append",
          heading: "Section",
          content: "- Item two",
        },
        logger,
      ),
    ])

    expect(first.status).toBe("fulfilled")
    expect(second).toEqual({
      status: "rejected",
      reason: new Error("concurrent write in progress"),
    })
  })

  it("rejects the second write when deleteSpan and patchNote target the same note", async () => {
    await writeTestNote(
      "mixed.md",
      "---\ntitle: Mixed\n---\n\n## Tasks\n\n- [ ] Keep this\n- [ ] Remove this\n- [ ] Also keep\n",
    )

    const [first, second] = await Promise.allSettled([
      deleteSpan(
        {
          vaultPath: vault,
          path: "mixed.md",
          startAnchor: "Remove this",
        },
        logger,
      ),
      patchNote(
        {
          vaultPath: vault,
          path: "mixed.md",
          operation: "append",
          heading: "Tasks",
          content: "- [ ] New task",
        },
        logger,
      ),
    ])

    expect(first.status).toBe("fulfilled")
    expect(second).toEqual({
      status: "rejected",
      reason: new Error("concurrent write in progress"),
    })
  })
})

describe("replaceSpan", () => {
  const TABLE_NOTE = `---
title: Tracker
---

## History

| Date | Company | Status |
| --- | --- | --- |
| 2026-05-01 | Acme Corp | Applied |
| 2026-05-02 | Beta Inc | Interviewing |
| 2026-05-03 | Gamma LLC | Rejected |
`

  it("replaces a single line identified by start_anchor", async () => {
    await writeTestNote("tracker.md", TABLE_NOTE)
    const replaceMessage = await replaceSpan(
      {
        vaultPath: vault,
        path: "tracker.md",
        startAnchor: "| 2026-05-02 |",
        content: "| 2026-05-02 | Beta Inc | Offer received |",
      },
      logger,
    )
    const updatedNote = await readTestNote("tracker.md")
    expect(replaceMessage).toBe("Replaced 1 line with 1 line in tracker.md")
    expect(updatedNote).toBe(`---
title: Tracker
---

## History

| Date | Company | Status |
| --- | --- | --- |
| 2026-05-01 | Acme Corp | Applied |
| 2026-05-02 | Beta Inc | Offer received |
| 2026-05-03 | Gamma LLC | Rejected |
`)
  })

  it("replaces a multi-line block from start through end anchor", async () => {
    const noteContent = `---
title: Plan
---

Before paragraph.

> [!warning] Stale
> Old content line one
> Old content line two
> remove after launch

After paragraph.
`
    await writeTestNote("plan.md", noteContent)
    const replaceMessage = await replaceSpan(
      {
        vaultPath: vault,
        path: "plan.md",
        startAnchor: "> [!warning] Stale",
        endAnchor: "remove after launch",
        content: "> [!info] Current\n> Updated for v2.",
      },
      logger,
    )
    const updatedNote = await readTestNote("plan.md")
    expect(replaceMessage).toBe("Replaced 4 lines with 2 lines in plan.md")
    expect(updatedNote).toBe(`---
title: Plan
---

Before paragraph.

> [!info] Current
> Updated for v2.

After paragraph.
`)
  })

  it("replaces with more lines than removed (expansion)", async () => {
    const noteContent = `---
title: Test
---

line before
single target line
line after
`
    await writeTestNote("expand.md", noteContent)
    await replaceSpan(
      {
        vaultPath: vault,
        path: "expand.md",
        startAnchor: "single target",
        content: "expanded line 1\nexpanded line 2\nexpanded line 3",
      },
      logger,
    )
    const updatedNote = await readTestNote("expand.md")
    expect(updatedNote).toBe(`---
title: Test
---

line before
expanded line 1
expanded line 2
expanded line 3
line after
`)
  })

  it("treats start and end anchors on the same line as a single-line replace", async () => {
    const noteContent = `---
title: Single
---

keep before
alpha middle omega
keep after
`
    await writeTestNote("single.md", noteContent)
    const replaceMessage = await replaceSpan(
      {
        vaultPath: vault,
        path: "single.md",
        startAnchor: "alpha",
        endAnchor: "omega",
        content: "replaced line",
      },
      logger,
    )
    const updatedNote = await readTestNote("single.md")
    expect(replaceMessage).toBe("Replaced 1 line with 1 line in single.md")
    expect(updatedNote).toBe(`---
title: Single
---

keep before
replaced line
keep after
`)
  })

  it("keeps one blank line where the content's edge blank lines meet the old block's", async () => {
    const noteContent = `---
title: Seam
---

before

old block line 1
old block line 2

after
`
    await writeTestNote("seam.md", noteContent)
    await replaceSpan(
      {
        vaultPath: vault,
        path: "seam.md",
        startAnchor: "old block line 1",
        endAnchor: "old block line 2",
        content: "\nnew content\n",
      },
      logger,
    )
    const updatedNote = await readTestNote("seam.md")
    // The content's edge blank lines meet the blank lines around the old block,
    // and each joined gap keeps only the wider side's one blank line.
    expect(updatedNote).toBe(`---
title: Seam
---

before

new content

after
`)
  })

  it("writes a blank-line run inside the replacement content as given", async () => {
    const noteContent = `---
title: Inner
---

before
old line
after
`
    await writeTestNote("inner.md", noteContent)
    await replaceSpan(
      {
        vaultPath: vault,
        path: "inner.md",
        startAnchor: "old line",
        content: "first paragraph\n\n\n\nsecond paragraph",
      },
      logger,
    )
    const updatedNote = await readTestNote("inner.md")
    expect(updatedNote).toBe(`---
title: Inner
---

before
first paragraph



second paragraph
after
`)
  })

  it("leaves a blank-line run elsewhere in the body, away from the replaced lines", async () => {
    const noteContent = `---
title: Distant
---

top


middle
old line
after
`
    await writeTestNote("distant.md", noteContent)
    await replaceSpan(
      { vaultPath: vault, path: "distant.md", startAnchor: "old line", content: "new line" },
      logger,
    )
    const updatedNote = await readTestNote("distant.md")
    expect(updatedNote).toBe(`---
title: Distant
---

top


middle
new line
after
`)
  })

  it("preserves frontmatter during replacement", async () => {
    await writeTestNote("tracker.md", TABLE_NOTE)
    await replaceSpan(
      {
        vaultPath: vault,
        path: "tracker.md",
        startAnchor: "| 2026-05-01 |",
        content: "| 2026-05-01 | Acme Corp | Updated |",
      },
      logger,
    )
    const updatedNote = await readTestNote("tracker.md")
    expect(updatedNote).toBe(`---
title: Tracker
---

## History

| Date | Company | Status |
| --- | --- | --- |
| 2026-05-01 | Acme Corp | Updated |
| 2026-05-02 | Beta Inc | Interviewing |
| 2026-05-03 | Gamma LLC | Rejected |
`)
  })

  it("does not match an anchor that appears only in frontmatter", async () => {
    const content = `---
title: "| 2026-05-01 |"
---

body line
`
    await writeTestNote("fm.md", content)
    await expect(
      replaceSpan(
        {
          vaultPath: vault,
          path: "fm.md",
          startAnchor: "| 2026-05-01 |",
          content: "x",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('start anchor not found in "fm.md": "| 2026-05-01 |"'))
  })

  it("rejects content containing a control character", async () => {
    await writeTestNote("tracker.md", TABLE_NOTE)
    await expect(
      replaceSpan(
        {
          vaultPath: vault,
          path: "tracker.md",
          startAnchor: "| 2026-05-01 |",
          content: "new\x00content",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        "content contains a control character (U+0000 at position 3) — control characters other than tab, LF, and CR are not allowed",
      ),
    )
  })

  it("throws when start anchor is not found", async () => {
    await writeTestNote("tracker.md", TABLE_NOTE)
    await expect(
      replaceSpan(
        {
          vaultPath: vault,
          path: "tracker.md",
          startAnchor: "nonexistent anchor",
          content: "replacement",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('start anchor not found in "tracker.md": "nonexistent anchor"'))
  })

  it("throws when end anchor is not found at or after start", async () => {
    await writeTestNote("tracker.md", TABLE_NOTE)
    await expect(
      replaceSpan(
        {
          vaultPath: vault,
          path: "tracker.md",
          startAnchor: "| 2026-05-03 |",
          endAnchor: "| 2026-05-01 |",
          content: "replacement",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'end anchor not found in "tracker.md" at or after the start anchor: "| 2026-05-01 |"',
      ),
    )
  })

  it("throws on ambiguous start anchor", async () => {
    const noteContent = `---
title: Ambiguous
---

duplicate line
other content
duplicate line
`
    await writeTestNote("ambiguous.md", noteContent)
    await expect(
      replaceSpan(
        {
          vaultPath: vault,
          path: "ambiguous.md",
          startAnchor: "duplicate line",
          content: "replacement",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error('ambiguous start anchor in "ambiguous.md": "duplicate line" matches 2 lines'),
    )
  })

  it("uses first match when first_match is set on ambiguous anchor", async () => {
    const noteContent = `---
title: First
---

duplicate line alpha
unique middle
duplicate line beta
`
    await writeTestNote("first.md", noteContent)
    await replaceSpan(
      {
        vaultPath: vault,
        path: "first.md",
        startAnchor: "duplicate line",
        content: "replaced first",
        firstMatch: true,
      },
      logger,
    )
    const updatedNote = await readTestNote("first.md")
    expect(updatedNote).toBe(`---
title: First
---

replaced first
unique middle
duplicate line beta
`)
  })

  it("throws on ambiguous end anchor", async () => {
    const noteContent = `---
title: EndAmbig
---

unique start
repeated end
other content
repeated end
`
    await writeTestNote("endambig.md", noteContent)
    await expect(
      replaceSpan(
        {
          vaultPath: vault,
          path: "endambig.md",
          startAnchor: "unique start",
          endAnchor: "repeated end",
          content: "replacement",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'ambiguous end anchor in "endambig.md": "repeated end" matches 2 lines at or after the start anchor',
      ),
    )
  })

  it("uses first match when first_match is set on ambiguous end anchor", async () => {
    const noteContent = `---
title: EndFirst
---

unique start
repeated end alpha
middle line
repeated end beta
trailing
`
    await writeTestNote("endfirst.md", noteContent)
    await replaceSpan(
      {
        vaultPath: vault,
        path: "endfirst.md",
        startAnchor: "unique start",
        endAnchor: "repeated end",
        content: "replaced block",
        firstMatch: true,
      },
      logger,
    )
    const updatedNote = await readTestNote("endfirst.md")
    expect(updatedNote).toBe(`---
title: EndFirst
---

replaced block
middle line
repeated end beta
trailing
`)
  })

  it("replaces the next match when a first_match call repeats", async () => {
    await writeTestNote("repeat.md", "- TODO a\n- TODO b\n")
    const repeatedReplace = {
      vaultPath: vault,
      path: "repeat.md",
      startAnchor: "TODO",
      content: "- DONE a",
      firstMatch: true,
    }
    await replaceSpan(repeatedReplace, logger)
    await replaceSpan(repeatedReplace, logger)

    expect(await readTestNote("repeat.md")).toBe("- DONE a\n- DONE a\n")
  })

  it("deletes the next match when a first_match call repeats", async () => {
    await writeTestNote("repeat.md", "- TODO a\n- TODO b\n- keep\n")
    const repeatedDelete = {
      vaultPath: vault,
      path: "repeat.md",
      startAnchor: "TODO",
      firstMatch: true,
    }
    await deleteSpan(repeatedDelete, logger)
    await deleteSpan(repeatedDelete, logger)

    expect(await readTestNote("repeat.md")).toBe("- keep\n")
  })

  it("writes the content again when a repeated call's content still holds the start anchor", async () => {
    await writeTestNote("repeat.md", "| 2024-03-02 | Acme |\n| 2024-03-05 | Beta |\n")
    const repeatedReplace = {
      vaultPath: vault,
      path: "repeat.md",
      startAnchor: "| 2024-03-02 | Acme",
      content: "| 2024-03-02 | Acme Corp |\n| 2024-03-03 | Gamma |",
    }
    await replaceSpan(repeatedReplace, logger)
    await replaceSpan(repeatedReplace, logger)

    expect(await readTestNote("repeat.md")).toBe(
      "| 2024-03-02 | Acme Corp |\n| 2024-03-03 | Gamma |\n| 2024-03-03 | Gamma |\n| 2024-03-05 | Beta |\n",
    )
  })

  it("throws when the note does not exist", async () => {
    await expect(
      replaceSpan(
        {
          vaultPath: vault,
          path: "missing.md",
          startAnchor: "anything",
          content: "replacement",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('note not found: "missing.md"'))
  })

  it("throws when content is empty", async () => {
    await writeTestNote("tracker.md", TABLE_NOTE)
    await expect(
      replaceSpan(
        {
          vaultPath: vault,
          path: "tracker.md",
          startAnchor: "| 2026-05-01 |",
          content: "",
        },
        logger,
      ),
    ).rejects.toThrow(new Error("content cannot be empty"))
  })

  it("throws when startAnchor is empty", async () => {
    await writeTestNote("tracker.md", TABLE_NOTE)
    await expect(
      replaceSpan(
        {
          vaultPath: vault,
          path: "tracker.md",
          startAnchor: "",
          content: "replacement",
        },
        logger,
      ),
    ).rejects.toThrow(new Error("startAnchor cannot be empty"))
  })

  it("throws when endAnchor is empty string", async () => {
    await writeTestNote("tracker.md", TABLE_NOTE)
    await expect(
      replaceSpan(
        {
          vaultPath: vault,
          path: "tracker.md",
          startAnchor: "| 2026-05-01 |",
          endAnchor: "",
          content: "replacement",
        },
        logger,
      ),
    ).rejects.toThrow(new Error("endAnchor cannot be empty"))
  })

  it("throws on path without .md extension", async () => {
    await expect(
      replaceSpan(
        {
          vaultPath: vault,
          path: "tracker",
          startAnchor: "anything",
          content: "replacement",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('path must end in ".md" (received "tracker")'))
  })

  it("rejects concurrent writes on the same file", async () => {
    const noteContent = `---
title: Concurrent
---

line one
line two
`
    await writeTestNote("concurrent.md", noteContent)
    const [first, second] = await Promise.allSettled([
      replaceSpan(
        {
          vaultPath: vault,
          path: "concurrent.md",
          startAnchor: "line one",
          content: "replaced one",
        },
        logger,
      ),
      replaceSpan(
        {
          vaultPath: vault,
          path: "concurrent.md",
          startAnchor: "line two",
          content: "replaced two",
        },
        logger,
      ),
    ])
    expect(first.status).toBe("fulfilled")
    expect(second).toEqual({
      status: "rejected",
      reason: new Error("concurrent write in progress"),
    })
  })
})

describe("blank lines around an edit", () => {
  const PROPERTIES = "---\ntitle: Gaps\n---\n"

  // A table above a fenced block whose functions sit two blank lines apart, so
  // an edit to the table must leave the code's blank lines exactly as written.
  const TABLE_AND_CODE_BODY = `
| Day | Task |
| --- | --- |
| Mon | one |
| Tue | two |
| Wed | three |

\`\`\`python
def first():
    return 1


def second():
    return 2
\`\`\`
`

  const writeGapNote = async (body: string): Promise<void> => {
    await writeTestNote("gaps.md", PROPERTIES + body)
  }

  const readGapNote = async (): Promise<string> => readTestNote("gaps.md")

  describe("an untouched code block keeps its blank lines", () => {
    const BODY_WITHOUT_TUESDAY = TABLE_AND_CODE_BODY.replace("| Tue | two |\n", "")

    it("after deleteSpan removes a table row", async () => {
      await writeGapNote(TABLE_AND_CODE_BODY)
      await deleteSpan({ vaultPath: vault, path: "gaps.md", startAnchor: "| Tue | two |" }, logger)

      expect(await readGapNote()).toBe(PROPERTIES + BODY_WITHOUT_TUESDAY)
    })

    it("after replaceSpan replaces a table row", async () => {
      await writeGapNote(TABLE_AND_CODE_BODY)
      await replaceSpan(
        { vaultPath: vault, path: "gaps.md", startAnchor: "| Tue | two |", content: "| Tue | 2 |" },
        logger,
      )

      expect(await readGapNote()).toBe(
        PROPERTIES + TABLE_AND_CODE_BODY.replace("| Tue | two |", "| Tue | 2 |"),
      )
    })

    it("after replaceInNote deletes a table row", async () => {
      await writeGapNote(TABLE_AND_CODE_BODY)
      await replaceInNote(
        { vaultPath: vault, path: "gaps.md", oldText: "| Tue | two |\n", newText: "" },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + BODY_WITHOUT_TUESDAY)
    })
  })

  describe("deleteSpan", () => {
    it("keeps two blank lines when deleting a function between two double gaps in a code block", async () => {
      await writeGapNote(
        "\n```python\ndef a():\n    return 1\n\n\ndef b():\n    return 2\n\n\ndef c():\n    return 3\n```\n",
      )
      await deleteSpan(
        { vaultPath: vault, path: "gaps.md", startAnchor: "def b():", endAnchor: "return 2" },
        logger,
      )

      expect(await readGapNote()).toBe(
        PROPERTIES + "\n```python\ndef a():\n    return 1\n\n\ndef c():\n    return 3\n```\n",
      )
    })

    it("keeps the wider gap when it sat below the deleted line", async () => {
      await writeGapNote("\nA\n\nX\n\n\nB\n")
      await deleteSpan({ vaultPath: vault, path: "gaps.md", startAnchor: "X" }, logger)

      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n\n\nB\n")
    })

    it("keeps the wider gap when it sat above the deleted line", async () => {
      await writeGapNote("\nA\n\n\nX\n\nB\n")
      await deleteSpan({ vaultPath: vault, path: "gaps.md", startAnchor: "X" }, logger)

      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n\n\nB\n")
    })

    it("leaves a double gap that only touched the deleted line from below", async () => {
      await writeGapNote("\nA\nX\n\n\nB\n")
      await deleteSpan({ vaultPath: vault, path: "gaps.md", startAnchor: "X" }, logger)

      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n\n\nB\n")
    })

    it("closes the gap left by deleting the body's first line", async () => {
      await writeGapNote("\nX\n\nB\n")
      await deleteSpan({ vaultPath: vault, path: "gaps.md", startAnchor: "X" }, logger)

      expect(await readGapNote()).toBe(PROPERTIES + "\nB\n")
    })

    it("leaves no blank line at the end of the note after deleting its last block", async () => {
      await writeGapNote("\nPara1\n\nPara2\n")
      await deleteSpan({ vaultPath: vault, path: "gaps.md", startAnchor: "Para2" }, logger)

      expect(await readGapNote()).toBe(PROPERTIES + "\nPara1\n")
    })

    it("keeps one blank line fewer than the double gap above the note's deleted last block", async () => {
      await writeGapNote("\nPara1\n\n\nPara2\n")
      await deleteSpan({ vaultPath: vault, path: "gaps.md", startAnchor: "Para2" }, logger)

      expect(await readGapNote()).toBe(PROPERTIES + "\nPara1\n\n")
    })

    it("keeps the blank lines that end the note when they outnumber the gap above the deleted line", async () => {
      await writeGapNote("\nA\nX\n\n\n")
      await deleteSpan({ vaultPath: vault, path: "gaps.md", startAnchor: "X" }, logger)

      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n\n\n")
    })

    it("leaves a blank-line run that starts one line below the deleted line", async () => {
      await writeGapNote("\nbefore\nX\nafter\n\n\nend\n")
      await deleteSpan({ vaultPath: vault, path: "gaps.md", startAnchor: "X" }, logger)

      expect(await readGapNote()).toBe(PROPERTIES + "\nbefore\nafter\n\n\nend\n")
    })

    it("keeps the lines of spaces on both sides of the deleted line as text", async () => {
      await writeGapNote("\nA\n \nX\n \nB\n")
      await deleteSpan({ vaultPath: vault, path: "gaps.md", startAnchor: "X" }, logger)

      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n \n \nB\n")
    })
  })

  describe("replaceSpan", () => {
    it("keeps the content's two edge blank lines where the old block had one", async () => {
      await writeGapNote("\nbefore\n\nold\n\nafter\n")
      await replaceSpan(
        { vaultPath: vault, path: "gaps.md", startAnchor: "old", content: "\n\nnew\n\n" },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + "\nbefore\n\n\nnew\n\n\nafter\n")
    })

    it("keeps the blank lines of content made only of blank lines when they are the widest gap", async () => {
      await writeGapNote("\nbefore\n\nold\n\nafter\n")
      await replaceSpan(
        { vaultPath: vault, path: "gaps.md", startAnchor: "old", content: "\n" },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + "\nbefore\n\n\nafter\n")
    })

    it("keeps the note's wider gap on each side of the replaced line", async () => {
      await writeGapNote("\nbefore\n\n\nold\n\n\nafter\n")
      await replaceSpan(
        { vaultPath: vault, path: "gaps.md", startAnchor: "old", content: "\nnew\n" },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + "\nbefore\n\n\nnew\n\n\nafter\n")
    })

    it("leaves a blank-line run that starts one line below the replaced line", async () => {
      await writeGapNote("\nbefore\nold\nafter\n\n\nend\n")
      await replaceSpan(
        { vaultPath: vault, path: "gaps.md", startAnchor: "old", content: "new" },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + "\nbefore\nnew\nafter\n\n\nend\n")
    })

    it("leaves no blank line at the end of the note when content ending in a line break replaces its last block", async () => {
      await writeGapNote("\nPara1\n\nPara2\n")
      await replaceSpan(
        { vaultPath: vault, path: "gaps.md", startAnchor: "Para2", content: "New\n" },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + "\nPara1\n\nNew\n")
    })

    it("keeps the blank lines that end the note below the replaced line", async () => {
      await writeGapNote("\nA\nold\n\n\n")
      await replaceSpan(
        { vaultPath: vault, path: "gaps.md", startAnchor: "old", content: "new" },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + "\nA\nnew\n\n\n")
    })

    it("writes a line of spaces at the start of content as text beside the note's empty line", async () => {
      await writeGapNote("\nA\n\nold\nB\n")
      await replaceSpan(
        { vaultPath: vault, path: "gaps.md", startAnchor: "old", content: " \nnew" },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n\n \nnew\nB\n")
    })
  })

  describe("replaceInNote replacement", () => {
    it("writes the blank lines of a non-empty new_text as given, beside the note's own", async () => {
      await writeGapNote("\nA\n\nX\n\nB\n")
      await replaceInNote(
        { vaultPath: vault, path: "gaps.md", oldText: "X", newText: "\nY\n" },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n\n\nY\n\n\nB\n")
    })
  })

  describe("replaceInNote deletion", () => {
    // The ways to remove a line's text "X", with or without one of its line breaks.
    const LINE_TEXT_REMOVALS = [
      { label: "without a line break", oldText: "X" },
      { label: "with the line break after it", oldText: "X\n" },
      { label: "with the line break before it", oldText: "\nX" },
    ]

    it("removes only the first match and its gap when replacing one occurrence", async () => {
      await writeGapNote("\nA\n\nX\n\nB\n\nX\n\nC\n")
      const result = await replaceInNote(
        { vaultPath: vault, path: "gaps.md", oldText: "X", newText: "" },
        logger,
      )

      expect(result).toEqual({ message: "Replaced 1 occurrence in gaps.md", count: 1 })
      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n\nB\n\nX\n\nC\n")
    })

    it("keeps the emptied line between two lines of spaces, which count as text", async () => {
      await writeGapNote("\nA\n \nX\n \nB\n")
      await replaceInNote({ vaultPath: vault, path: "gaps.md", oldText: "X", newText: "" }, logger)

      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n \n\n \nB\n")
    })

    it("closes the gap at every removed match when replacing all occurrences", async () => {
      await writeGapNote("\nA\n\nX\n\nB\n\nX\n\nC\n")
      const result = await replaceInNote(
        {
          vaultPath: vault,
          path: "gaps.md",
          oldText: "X",
          newText: "",
          replaceAllOccurrences: true,
        },
        logger,
      )

      expect(result).toEqual({ message: "Replaced 2 occurrences in gaps.md", count: 2 })
      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n\nB\n\nC\n")
    })

    it("keeps each removed match's own gap when replacing all occurrences", async () => {
      await writeGapNote("\nA\n\nX\n\nB\n\n\nX\n\n\nC\n")
      await replaceInNote(
        {
          vaultPath: vault,
          path: "gaps.md",
          oldText: "X",
          newText: "",
          replaceAllOccurrences: true,
        },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n\nB\n\n\nC\n")
    })

    it.each(LINE_TEXT_REMOVALS)(
      "keeps the wider gap below when removing a line's text $label",
      async ({ oldText }) => {
        await writeGapNote("\nA\n\nX\n\n\nB\n")
        await replaceInNote({ vaultPath: vault, path: "gaps.md", oldText, newText: "" }, logger)

        expect(await readGapNote()).toBe(PROPERTIES + "\nA\n\n\nB\n")
      },
    )

    it.each(LINE_TEXT_REMOVALS)(
      "keeps the wider gap above when removing a line's text $label",
      async ({ oldText }) => {
        await writeGapNote("\nA\n\n\nX\n\nB\n")
        await replaceInNote({ vaultPath: vault, path: "gaps.md", oldText, newText: "" }, logger)

        expect(await readGapNote()).toBe(PROPERTIES + "\nA\n\n\nB\n")
      },
    )

    it("closes the gap left by removing the text of the body's first line", async () => {
      await writeGapNote("X\n\nB\n")
      await replaceInNote({ vaultPath: vault, path: "gaps.md", oldText: "X", newText: "" }, logger)

      expect(await readGapNote()).toBe(PROPERTIES + "\nB\n")
    })

    it("keeps the blank lines that start the body when they outnumber the gap below the removed text", async () => {
      await writeGapNote("\n\nX\n\nB\n")
      await replaceInNote({ vaultPath: vault, path: "gaps.md", oldText: "X", newText: "" }, logger)

      expect(await readGapNote()).toBe(PROPERTIES + "\n\nB\n")
    })

    it("leaves no blank line at the end of the note after removing its last line", async () => {
      await writeGapNote("\nA\n\nX\n")
      await replaceInNote(
        { vaultPath: vault, path: "gaps.md", oldText: "X\n", newText: "" },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n")
    })

    it("leaves no blank line at the end of the note after removing its last line's text alone", async () => {
      await writeGapNote("\nA\nX\n")
      await replaceInNote({ vaultPath: vault, path: "gaps.md", oldText: "X", newText: "" }, logger)

      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n")
    })

    it("keeps the blank lines that end the note when they outnumber the gap above the removed line", async () => {
      await writeGapNote("\nA\nX\n\n\n")
      await replaceInNote(
        { vaultPath: vault, path: "gaps.md", oldText: "X\n", newText: "" },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n\n\n")
    })

    it("closes one gap for two adjacent matches", async () => {
      await writeGapNote("\nA\n\nXX\n\nB\n")
      const result = await replaceInNote(
        {
          vaultPath: vault,
          path: "gaps.md",
          oldText: "X",
          newText: "",
          replaceAllOccurrences: true,
        },
        logger,
      )

      expect(result).toEqual({ message: "Replaced 2 occurrences in gaps.md", count: 2 })
      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n\nB\n")
    })

    it("leaves the empty line where a line's text was removed between two lines of text", async () => {
      await writeGapNote("\nA\nX\nB\n")
      await replaceInNote({ vaultPath: vault, path: "gaps.md", oldText: "X", newText: "" }, logger)

      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n\nB\n")
    })

    it("leaves one empty line where consecutive lines' text was removed between two lines of text", async () => {
      await writeGapNote("\nA\nX\nX\nB\n")
      await replaceInNote(
        {
          vaultPath: vault,
          path: "gaps.md",
          oldText: "X",
          newText: "",
          replaceAllOccurrences: true,
        },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n\nB\n")
    })

    it("leaves a code block's double gap when removing a trailing comment from the line below it", async () => {
      const codeBody =
        "\n```python\ndef a():\n    return 1\n\n\ndef b():  # TODO\n    return 2\n```\n"
      await writeGapNote(codeBody)
      await replaceInNote(
        { vaultPath: vault, path: "gaps.md", oldText: "  # TODO", newText: "" },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + codeBody.replace("  # TODO", ""))
    })

    it("leaves a double gap when removing text from the middle of the line below it", async () => {
      await writeGapNote("\nP\n\n\na #x b\n")
      await replaceInNote(
        { vaultPath: vault, path: "gaps.md", oldText: " #x", newText: "" },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + "\nP\n\n\na b\n")
    })

    it("leaves a double gap when a removed match spans two lines and ends mid-line", async () => {
      await writeGapNote("\nP\n\n\nfirst X\nY last\n")
      await replaceInNote(
        { vaultPath: vault, path: "gaps.md", oldText: "X\nY", newText: "" },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + "\nP\n\n\nfirst  last\n")
    })

    it("joins two lines exactly as asked when the removed match is the line break that ends a line", async () => {
      await writeGapNote("Title\n\nIntro\n")
      await replaceInNote({ vaultPath: vault, path: "gaps.md", oldText: "\n", newText: "" }, logger)

      expect(await readGapNote()).toBe(PROPERTIES + "Title\nIntro\n")
    })

    it("removes line breaks exactly as asked when old_text is only line breaks", async () => {
      await writeGapNote("\nA\n\n\n\nB\n")
      const result = await replaceInNote(
        { vaultPath: vault, path: "gaps.md", oldText: "\n\n", newText: "" },
        logger,
      )

      expect(result).toEqual({ message: "Replaced 1 occurrence in gaps.md", count: 1 })
      expect(await readGapNote()).toBe(PROPERTIES + "\nA\n\nB\n")
    })

    it("keeps every blank line left after removing line breaks from the start of the body", async () => {
      await writeGapNote("\n\n\n\n\nB\n")
      await replaceInNote(
        { vaultPath: vault, path: "gaps.md", oldText: "\n\n", newText: "" },
        logger,
      )

      expect(await readGapNote()).toBe(PROPERTIES + "\n\n\nB\n")
    })

    // Each side has two or more blank lines: with only one on either side,
    // removing the match already leaves the wider gap, and the test could not fail.
    it.each([
      { label: "above", body: "\nA\n\n\n\nX\n\n\nB\n", expectedBody: "\nA\n\n\n\nB\n" },
      { label: "below", body: "\nA\n\n\nX\n\n\n\nB\n", expectedBody: "\nA\n\n\n\nB\n" },
    ])(
      "keeps the wider gap $label a removed match that carries a line break on each side",
      async ({ body, expectedBody }) => {
        await writeGapNote(body)
        await replaceInNote(
          { vaultPath: vault, path: "gaps.md", oldText: "\nX\n", newText: "" },
          logger,
        )

        expect(await readGapNote()).toBe(PROPERTIES + expectedBody)
      },
    )
  })
})

describe("insertAtAnchor", () => {
  const LIST_NOTE = `---
title: Shopping
---

## Items

- Apples
- Bananas
- Cherries
`

  it("inserts a line after the anchor line", async () => {
    await writeTestNote("shopping.md", LIST_NOTE)
    const insertMessage = await insertAtAnchor(
      {
        vaultPath: vault,
        path: "shopping.md",
        anchor: "- Bananas",
        position: "after",
        content: "- Blueberries",
      },
      logger,
    )
    const updatedNote = await readTestNote("shopping.md")
    expect(insertMessage).toBe("Inserted 1 line after anchor in shopping.md")
    expect(updatedNote).toBe(`---
title: Shopping
---

## Items

- Apples
- Bananas
- Blueberries
- Cherries
`)
  })

  it("rejects a repeated call as ambiguous when the inserted content holds the anchor", async () => {
    await writeTestNote("shopping.md", LIST_NOTE)
    const repeatedInsert = {
      vaultPath: vault,
      path: "shopping.md",
      anchor: "- Bananas",
      position: "after",
      content: "- Bananas, frozen",
    } as const
    await insertAtAnchor(repeatedInsert, logger)

    await expect(insertAtAnchor(repeatedInsert, logger)).rejects.toThrow(
      new Error('ambiguous anchor in "shopping.md": "- Bananas" matches 2 lines'),
    )
    expect(await readTestNote("shopping.md")).toBe(
      LIST_NOTE.replace("- Bananas\n", "- Bananas\n- Bananas, frozen\n"),
    )
  })

  it("inserts the content again when the same call repeats", async () => {
    await writeTestNote("shopping.md", LIST_NOTE)
    const repeatedInsert = {
      vaultPath: vault,
      path: "shopping.md",
      anchor: "- Bananas",
      position: "after",
      content: "- Blueberries",
    } as const
    await insertAtAnchor(repeatedInsert, logger)
    const repeatMessage = await insertAtAnchor(repeatedInsert, logger)

    expect(repeatMessage).toBe("Inserted 1 line after anchor in shopping.md")
    expect(await readTestNote("shopping.md")).toBe(
      LIST_NOTE.replace("- Bananas\n", "- Bananas\n- Blueberries\n- Blueberries\n"),
    )
  })

  it("inserts a line before the anchor line", async () => {
    await writeTestNote("shopping.md", LIST_NOTE)
    const insertMessage = await insertAtAnchor(
      {
        vaultPath: vault,
        path: "shopping.md",
        anchor: "- Bananas",
        position: "before",
        content: "- Avocados",
      },
      logger,
    )
    const updatedNote = await readTestNote("shopping.md")
    expect(insertMessage).toBe("Inserted 1 line before anchor in shopping.md")
    expect(updatedNote).toBe(`---
title: Shopping
---

## Items

- Apples
- Avocados
- Bananas
- Cherries
`)
  })

  it("inserts multiple lines after the anchor", async () => {
    await writeTestNote("shopping.md", LIST_NOTE)
    await insertAtAnchor(
      {
        vaultPath: vault,
        path: "shopping.md",
        anchor: "- Cherries",
        position: "after",
        content: "- Dates\n- Elderberries\n- Figs",
      },
      logger,
    )
    const updatedNote = await readTestNote("shopping.md")
    expect(updatedNote).toBe(`---
title: Shopping
---

## Items

- Apples
- Bananas
- Cherries
- Dates
- Elderberries
- Figs
`)
  })

  it("inserts multiple lines before the anchor", async () => {
    await writeTestNote("shopping.md", LIST_NOTE)
    await insertAtAnchor(
      {
        vaultPath: vault,
        path: "shopping.md",
        anchor: "- Apples",
        position: "before",
        content: "**Priority items:**\n",
      },
      logger,
    )
    const updatedNote = await readTestNote("shopping.md")
    expect(updatedNote).toBe(`---
title: Shopping
---

## Items

**Priority items:**

- Apples
- Bananas
- Cherries
`)
  })

  it("inserts after the last line in the body", async () => {
    const noteContent = `---
title: Short
---

only line
`
    await writeTestNote("short.md", noteContent)
    await insertAtAnchor(
      {
        vaultPath: vault,
        path: "short.md",
        anchor: "only line",
        position: "after",
        content: "new last line",
      },
      logger,
    )
    const updatedNote = await readTestNote("short.md")
    expect(updatedNote).toBe(`---
title: Short
---

only line
new last line
`)
  })

  it("inserts before the first line of the body", async () => {
    const noteContent = `---
title: Short
---

first line
second line
`
    await writeTestNote("short.md", noteContent)
    await insertAtAnchor(
      {
        vaultPath: vault,
        path: "short.md",
        anchor: "first line",
        position: "before",
        content: "new first line",
      },
      logger,
    )
    const updatedNote = await readTestNote("short.md")
    expect(updatedNote).toBe(`---
title: Short
---

new first line
first line
second line
`)
  })

  it("preserves frontmatter during insertion", async () => {
    await writeTestNote("shopping.md", LIST_NOTE)
    await insertAtAnchor(
      {
        vaultPath: vault,
        path: "shopping.md",
        anchor: "- Apples",
        position: "after",
        content: "- Added item",
      },
      logger,
    )
    const updatedNote = await readTestNote("shopping.md")
    expect(updatedNote).toBe(`---
title: Shopping
---

## Items

- Apples
- Added item
- Bananas
- Cherries
`)
  })

  it("does not match an anchor that appears only in frontmatter", async () => {
    const content = `---
title: "- Apples"
---

body line
`
    await writeTestNote("fm.md", content)
    await expect(
      insertAtAnchor(
        {
          vaultPath: vault,
          path: "fm.md",
          anchor: "- Apples",
          position: "after",
          content: "x",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('anchor not found in "fm.md": "- Apples"'))
  })

  it("rejects content containing a control character", async () => {
    await writeTestNote("shopping.md", LIST_NOTE)
    await expect(
      insertAtAnchor(
        {
          vaultPath: vault,
          path: "shopping.md",
          anchor: "- Apples",
          position: "after",
          content: "new\x00content",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        "content contains a control character (U+0000 at position 3) — control characters other than tab, LF, and CR are not allowed",
      ),
    )
  })

  it("does not collapse blank lines (insertion never creates gaps)", async () => {
    const noteContent = `---
title: Blanks
---

before

anchor line

after
`
    await writeTestNote("blanks.md", noteContent)
    await insertAtAnchor(
      {
        vaultPath: vault,
        path: "blanks.md",
        anchor: "anchor line",
        position: "after",
        content: "\nnew content\n",
      },
      logger,
    )
    const updatedNote = await readTestNote("blanks.md")
    // Content "\nnew content\n" splits to ["", "new content", ""].
    // The trailing empty line stacks with the existing blank line before "after",
    // creating a 3-newline run — insert deliberately does NOT collapse it.
    expect(updatedNote).toBe(`---
title: Blanks
---

before

anchor line

new content


after
`)
  })

  it("preserves 3+ consecutive blank lines inside content (no collapse on insert)", async () => {
    const noteContent = `---
title: Internal
---

anchor line
trailing
`
    await writeTestNote("internal.md", noteContent)
    await insertAtAnchor(
      {
        vaultPath: vault,
        path: "internal.md",
        anchor: "anchor line",
        position: "after",
        content: "para one\n\n\n\npara two",
      },
      logger,
    )
    const updatedNote = await readTestNote("internal.md")
    expect(updatedNote).toBe(`---
title: Internal
---

anchor line
para one



para two
trailing
`)
  })

  it("throws when anchor is not found", async () => {
    await writeTestNote("shopping.md", LIST_NOTE)
    await expect(
      insertAtAnchor(
        {
          vaultPath: vault,
          path: "shopping.md",
          anchor: "nonexistent",
          position: "after",
          content: "new line",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('anchor not found in "shopping.md": "nonexistent"'))
  })

  it("throws on ambiguous anchor", async () => {
    const noteContent = `---
title: Dupes
---

duplicate
other
duplicate
`
    await writeTestNote("dupes.md", noteContent)
    await expect(
      insertAtAnchor(
        {
          vaultPath: vault,
          path: "dupes.md",
          anchor: "duplicate",
          position: "after",
          content: "new line",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('ambiguous anchor in "dupes.md": "duplicate" matches 2 lines'))
  })

  it("uses first match when first_match is set", async () => {
    const noteContent = `---
title: Dupes
---

duplicate alpha
middle
duplicate beta
`
    await writeTestNote("dupes.md", noteContent)
    await insertAtAnchor(
      {
        vaultPath: vault,
        path: "dupes.md",
        anchor: "duplicate",
        position: "after",
        content: "inserted after first",
        firstMatch: true,
      },
      logger,
    )
    const updatedNote = await readTestNote("dupes.md")
    expect(updatedNote).toBe(`---
title: Dupes
---

duplicate alpha
inserted after first
middle
duplicate beta
`)
  })

  it("throws when the note does not exist", async () => {
    await expect(
      insertAtAnchor(
        {
          vaultPath: vault,
          path: "missing.md",
          anchor: "anything",
          position: "after",
          content: "new line",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('note not found: "missing.md"'))
  })

  it("throws when content is empty", async () => {
    await writeTestNote("shopping.md", LIST_NOTE)
    await expect(
      insertAtAnchor(
        {
          vaultPath: vault,
          path: "shopping.md",
          anchor: "- Apples",
          position: "after",
          content: "",
        },
        logger,
      ),
    ).rejects.toThrow(new Error("content cannot be empty"))
  })

  it("throws when anchor is empty", async () => {
    await writeTestNote("shopping.md", LIST_NOTE)
    await expect(
      insertAtAnchor(
        {
          vaultPath: vault,
          path: "shopping.md",
          anchor: "",
          position: "after",
          content: "new line",
        },
        logger,
      ),
    ).rejects.toThrow(new Error("anchor cannot be empty"))
  })

  it("throws on path without .md extension", async () => {
    await expect(
      insertAtAnchor(
        {
          vaultPath: vault,
          path: "shopping",
          anchor: "anything",
          position: "after",
          content: "new line",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('path must end in ".md" (received "shopping")'))
  })

  it("rejects concurrent writes on the same file", async () => {
    await writeTestNote("shopping.md", LIST_NOTE)
    const [first, second] = await Promise.allSettled([
      insertAtAnchor(
        {
          vaultPath: vault,
          path: "shopping.md",
          anchor: "- Apples",
          position: "after",
          content: "first insert",
        },
        logger,
      ),
      insertAtAnchor(
        {
          vaultPath: vault,
          path: "shopping.md",
          anchor: "- Bananas",
          position: "after",
          content: "second insert",
        },
        logger,
      ),
    ])
    expect(first.status).toBe("fulfilled")
    expect(second).toEqual({
      status: "rejected",
      reason: new Error("concurrent write in progress"),
    })
  })
})

describe("Windows line breaks (CRLF)", () => {
  const CRLF_NOTE = "---\r\ntitle: C\r\n---\r\n# H\r\nA\r\n- [ ] task\r\nB\r\n"
  const LF_NOTE = "---\ntitle: C\n---\n# H\nA\n- [ ] task\nB\n"
  const NOTES = [
    { label: "an LF note", note: LF_NOTE },
    { label: "a CRLF note", note: CRLF_NOTE },
  ]
  const CRLF_CONTENT = "X1\r\nX2"

  describe("replaceInNote", () => {
    it("matches old_text copied with CRLF line breaks", async () => {
      await writeTestNote("crlf.md", CRLF_NOTE)
      const result = await replaceInNote(
        {
          vaultPath: vault,
          path: "crlf.md",
          oldText: "- [ ] task\r\n",
          newText: "- [x] task\n",
        },
        logger,
      )

      expect(result).toEqual({ message: "Replaced 1 occurrence in crlf.md", count: 1 })
      expect(await readTestNote("crlf.md")).toBe("---\ntitle: C\n---\n# H\nA\n- [x] task\nB\n")
    })

    it("converts new_text's CRLF line breaks to LF", async () => {
      await writeTestNote("lf.md", LF_NOTE)
      await replaceInNote(
        { vaultPath: vault, path: "lf.md", oldText: "task", newText: "one\r\ntwo" },
        logger,
      )

      expect(await readTestNote("lf.md")).toBe("---\ntitle: C\n---\n# H\nA\n- [ ] one\ntwo\nB\n")
    })

    it("removes every CRLF match as the LF old_text would, keeping each match's wider gap", async () => {
      // The wider gap sits below the first match, so measuring the gaps with
      // the unconverted old_text, which is longer, would change the output.
      await writeTestNote(
        "gaps.md",
        "---\r\ntitle: Gaps\r\n---\r\nA\r\n\r\nX\r\nY\r\n\r\n\r\n\r\nB\r\n\r\nX\r\nY\r\n\r\nC\r\n",
      )
      const result = await replaceInNote(
        {
          vaultPath: vault,
          path: "gaps.md",
          oldText: "X\r\nY\r\n",
          newText: "",
          replaceAllOccurrences: true,
        },
        logger,
      )

      expect(result).toEqual({ message: "Replaced 2 occurrences in gaps.md", count: 2 })
      expect(await readTestNote("gaps.md")).toBe("---\ntitle: Gaps\n---\nA\n\n\n\nB\n\nC\n")
    })

    it("quotes old_text as sent, CRLF line breaks included, when it matches nothing", async () => {
      await writeTestNote("crlf.md", CRLF_NOTE)

      await expect(
        replaceInNote(
          { vaultPath: vault, path: "crlf.md", oldText: "missing\r\n", newText: "" },
          logger,
        ),
      ).rejects.toThrow(new Error('text not found in "crlf.md": "missing\r\n"'))
      expect(await readTestNote("crlf.md")).toBe(CRLF_NOTE)
    })

    it("still finds no match for a lone carriage return", async () => {
      await writeTestNote("crlf.md", CRLF_NOTE)

      await expect(
        replaceInNote({ vaultPath: vault, path: "crlf.md", oldText: "\r", newText: "" }, logger),
      ).rejects.toThrow(new Error('text not found in "crlf.md": "\r"'))
      expect(await readTestNote("crlf.md")).toBe(CRLF_NOTE)
    })
  })

  describe("content with CRLF line breaks", () => {
    it.each(NOTES)("appends it to $label with LF line breaks", async ({ note }) => {
      await writeTestNote("note.md", note)
      await patchNote(
        { vaultPath: vault, path: "note.md", operation: "append", content: CRLF_CONTENT },
        logger,
      )

      expect(await readTestNote("note.md")).toBe(
        "---\ntitle: C\n---\n# H\nA\n- [ ] task\nB\nX1\nX2\n",
      )
    })

    it.each(NOTES)(
      "prepends it under a heading of $label with LF line breaks",
      async ({ note }) => {
        await writeTestNote("note.md", note)
        await patchNote(
          {
            vaultPath: vault,
            path: "note.md",
            operation: "prepend",
            heading: "H",
            content: CRLF_CONTENT,
          },
          logger,
        )

        expect(await readTestNote("note.md")).toBe(
          "---\ntitle: C\n---\n# H\nX1\nX2\nA\n- [ ] task\nB\n",
        )
      },
    )

    it.each(NOTES)("replaces a span of $label with it, using LF line breaks", async ({ note }) => {
      await writeTestNote("note.md", note)
      await replaceSpan(
        { vaultPath: vault, path: "note.md", startAnchor: "task", content: CRLF_CONTENT },
        logger,
      )

      expect(await readTestNote("note.md")).toBe("---\ntitle: C\n---\n# H\nA\nX1\nX2\nB\n")
    })

    it.each(NOTES)("inserts it into $label with LF line breaks", async ({ note }) => {
      await writeTestNote("note.md", note)
      await insertAtAnchor(
        {
          vaultPath: vault,
          path: "note.md",
          anchor: "task",
          position: "after",
          content: CRLF_CONTENT,
        },
        logger,
      )

      expect(await readTestNote("note.md")).toBe(
        "---\ntitle: C\n---\n# H\nA\n- [ ] task\nX1\nX2\nB\n",
      )
    })

    it("counts the blank CRLF lines at the edges of replacement content as empty lines", async () => {
      await writeTestNote("gaps.md", "---\ntitle: Gaps\n---\n\nA\n\nX\n\nB\n")
      await replaceSpan(
        { vaultPath: vault, path: "gaps.md", startAnchor: "X", content: "\r\n\r\nY\r\n\r\n" },
        logger,
      )

      expect(await readTestNote("gaps.md")).toBe("---\ntitle: Gaps\n---\n\nA\n\n\nY\n\n\nB\n")
    })

    it("still refuses content that repeats the target heading with a CRLF line break", async () => {
      await writeTestNote("note.md", "---\r\ntitle: C\r\n---\r\n## H\r\nA\r\n")

      await expect(
        patchNote(
          {
            vaultPath: vault,
            path: "note.md",
            operation: "append",
            heading: "H",
            content: "## H\r\nX",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          'content begins with the heading "## H", which would duplicate it — heading-targeted ops keep the matched heading, so omit the heading line from content.',
        ),
      )
    })
  })

  // A CR followed by LF, or one that ends the note, is a line break; a CR inside a line is text
  describe("lone carriage returns", () => {
    const LONE_CR_CONTENT = "X1\rX2"

    it("patchNote keeps a lone carriage return inside content", async () => {
      await writeTestNote("note.md", LF_NOTE)
      await patchNote(
        { vaultPath: vault, path: "note.md", operation: "append", content: LONE_CR_CONTENT },
        logger,
      )

      expect(await readTestNote("note.md")).toBe(
        "---\ntitle: C\n---\n# H\nA\n- [ ] task\nB\nX1\rX2\n",
      )
    })

    // A CR that closes the note ends its last line, as in Obsidian's editor, so
    // every edit keeps that line, written as an empty line
    it("patchNote appends below a last line that holds only a carriage return", async () => {
      await writeTestNote("note.md", "body\n\r")
      await patchNote(
        { vaultPath: vault, path: "note.md", operation: "append", content: "| 2 |" },
        logger,
      )

      expect(await readTestNote("note.md")).toBe("body\n\n| 2 |\n")
    })

    it("patchNote appends below a section's last line that holds only a carriage return", async () => {
      await writeTestNote("note.md", "## A\nx\n\r")
      await patchNote(
        {
          vaultPath: vault,
          path: "note.md",
          operation: "append",
          heading: "A",
          content: "| 2 |",
        },
        logger,
      )

      expect(await readTestNote("note.md")).toBe("## A\nx\n\n| 2 |\n")
    })

    it("patchNote prepend keeps a last line that holds only a carriage return", async () => {
      await writeTestNote("note.md", "a\nb\n\r")
      await patchNote(
        { vaultPath: vault, path: "note.md", operation: "prepend", content: "x" },
        logger,
      )

      expect(await readTestNote("note.md")).toBe("x\na\nb\n\n")
    })

    it("replaceInNote keeps a last line that holds only a carriage return", async () => {
      await writeTestNote("note.md", "a\nb\n\r")
      await replaceInNote({ vaultPath: vault, path: "note.md", oldText: "a", newText: "z" }, logger)

      expect(await readTestNote("note.md")).toBe("z\nb\n\n")
    })

    it("insertAtAnchor keeps a last line that holds only a carriage return", async () => {
      await writeTestNote("note.md", "a\nb\n\r")
      await insertAtAnchor(
        { vaultPath: vault, path: "note.md", anchor: "a", position: "after", content: "x" },
        logger,
      )

      expect(await readTestNote("note.md")).toBe("a\nx\nb\n\n")
    })

    it("replaceSpan keeps a last line that holds only a carriage return", async () => {
      await writeTestNote("note.md", "a\nb\n\r")
      await replaceSpan(
        { vaultPath: vault, path: "note.md", startAnchor: "a", content: "z" },
        logger,
      )

      expect(await readTestNote("note.md")).toBe("z\nb\n\n")
    })

    it("deleteSpan keeps a last line that holds only a carriage return", async () => {
      await writeTestNote("note.md", "a\nb\n\r")
      await deleteSpan({ vaultPath: vault, path: "note.md", startAnchor: "a" }, logger)

      expect(await readTestNote("note.md")).toBe("b\n\n")
    })

    it("replaceInNote keeps a lone carriage return inside new_text", async () => {
      await writeTestNote("note.md", LF_NOTE)
      await replaceInNote(
        { vaultPath: vault, path: "note.md", oldText: "task", newText: LONE_CR_CONTENT },
        logger,
      )

      expect(await readTestNote("note.md")).toBe("---\ntitle: C\n---\n# H\nA\n- [ ] X1\rX2\nB\n")
    })

    // insertAtAnchor and replaceSpan split their content the same way, so a
    // trailing CR before the note's line break never becomes a CRLF
    it("replaceInNote drops a carriage return that new_text ends with before the note's line break", async () => {
      await writeTestNote("note.md", LF_NOTE)
      await replaceInNote(
        { vaultPath: vault, path: "note.md", oldText: "task", newText: "done\r" },
        logger,
      )

      expect(await readTestNote("note.md")).toBe("---\ntitle: C\n---\n# H\nA\n- [ ] done\nB\n")
    })

    it("replaceInNote drops the carriage return new_text ends with at every match when replacing all", async () => {
      await writeTestNote("note.md", "---\ntitle: C\n---\n- [ ] task\n- [ ] task\n")
      const result = await replaceInNote(
        {
          vaultPath: vault,
          path: "note.md",
          oldText: "task",
          newText: "done\r",
          replaceAllOccurrences: true,
        },
        logger,
      )

      expect(result).toEqual({ message: "Replaced 2 occurrences in note.md", count: 2 })
      expect(await readTestNote("note.md")).toBe("---\ntitle: C\n---\n- [ ] done\n- [ ] done\n")
    })

    // A deletion would shrink the two empty lines around X into one
    it("replaceInNote keeps the empty lines around a match whose new_text is only a carriage return", async () => {
      await writeTestNote("note.md", "---\ntitle: C\n---\nA\n\nX\n\nB\n")
      await replaceInNote(
        { vaultPath: vault, path: "note.md", oldText: "X\n", newText: "\r" },
        logger,
      )

      expect(await readTestNote("note.md")).toBe("---\ntitle: C\n---\nA\n\n\nB\n")
    })

    it("replaceInNote keeps a carriage return that new_text ends with when text follows it on the line", async () => {
      await writeTestNote("note.md", LF_NOTE)
      await replaceInNote(
        { vaultPath: vault, path: "note.md", oldText: "[ ]", newText: "[x]\r" },
        logger,
      )

      expect(await readTestNote("note.md")).toBe("---\ntitle: C\n---\n# H\nA\n- [x]\r task\nB\n")
    })

    it("replaceInNote drops the note's own carriage return that a deletion leaves before a line break", async () => {
      await writeTestNote("note.md", "---\ntitle: C\n---\n# H\nA1\rX\nB\n")
      await replaceInNote({ vaultPath: vault, path: "note.md", oldText: "X", newText: "" }, logger)

      expect(await readTestNote("note.md")).toBe("---\ntitle: C\n---\n# H\nA1\nB\n")
    })

    it("replaceSpan keeps a lone carriage return inside content", async () => {
      await writeTestNote("note.md", LF_NOTE)
      await replaceSpan(
        { vaultPath: vault, path: "note.md", startAnchor: "task", content: LONE_CR_CONTENT },
        logger,
      )

      expect(await readTestNote("note.md")).toBe("---\ntitle: C\n---\n# H\nA\nX1\rX2\nB\n")
    })

    it("insertAtAnchor keeps a lone carriage return inside content", async () => {
      await writeTestNote("note.md", LF_NOTE)
      await insertAtAnchor(
        {
          vaultPath: vault,
          path: "note.md",
          anchor: "task",
          position: "after",
          content: LONE_CR_CONTENT,
        },
        logger,
      )

      expect(await readTestNote("note.md")).toBe(
        "---\ntitle: C\n---\n# H\nA\n- [ ] task\nX1\rX2\nB\n",
      )
    })

    // The YAML parser reads `# scope\rnote: kept` as one comment line, so the
    // block holds only `a`; an LF there would add a `note` property
    it("keeps a carriage return inside a properties line as written, so the properties do not change", async () => {
      const blockWithCr = "---\n# scope\rnote: kept\na: 1\n---\n"
      await writeTestNote("note.md", `${blockWithCr}old\n`)
      await replaceInNote(
        { vaultPath: vault, path: "note.md", oldText: "old", newText: "new" },
        logger,
      )

      expect(await readTestNote("note.md")).toBe(`${blockWithCr}new\n`)
    })

    // The YAML parser reads `a: x\r\r\n` as the value `x\r`. Writing that CRLF as
    // LF would pair the CR with the LF as a new CRLF, so the value would lose its CR
    it("keeps a carriage return before a CRLF inside a properties line, so the properties do not change", async () => {
      await writeTestNote("note.md", "---\r\na: x\r\r\nb: 2\r\n---\r\nold\r\n")
      await replaceInNote(
        { vaultPath: vault, path: "note.md", oldText: "old", newText: "new" },
        logger,
      )

      expect(await readTestNote("note.md")).toBe("---\na: x\r\r\nb: 2\n---\nnew\n")
    })

    it("deleteSpan keeps a lone carriage return in the note's own text while converting its CRLF line breaks", async () => {
      await writeTestNote(
        "note.md",
        "---\r\ntitle: C\r\n---\r\n# H\r\nA1\rA2\r\n- [ ] task\r\nB\r\n",
      )
      await deleteSpan({ vaultPath: vault, path: "note.md", startAnchor: "task" }, logger)

      expect(await readTestNote("note.md")).toBe("---\ntitle: C\n---\n# H\nA1\rA2\nB\n")
    })
  })

  it("edits a CRLF note whose last property is a list of quoted links, keeping its properties as written with LF line breaks", async () => {
    await writeTestNote(
      "related.md",
      '---\r\ntitle: "C"\r\nrelated:\r\n  - "[[Note]]"\r\n---\r\nA\r\n',
    )
    await patchNote(
      { vaultPath: vault, path: "related.md", operation: "append", content: "Z" },
      logger,
    )

    expect(await readTestNote("related.md")).toBe(
      '---\ntitle: "C"\nrelated:\n  - "[[Note]]"\n---\nA\nZ\n',
    )
  })
})

describe("hidden paths", () => {
  // The note exists on disk so a removed guard would make the operations
  // succeed — the tests then fail because the edit went through, never via
  // a coincidental "note not found".
  const HIDDEN_NOTE = ".trash/secret.md"
  const HIDDEN_CONTENT = "# Secret\n\nBody line.\n"

  it("patchNote rejects a note inside a hidden folder and leaves it unchanged", async () => {
    await writeTestNote(HIDDEN_NOTE, HIDDEN_CONTENT)
    await expect(
      patchNote(
        {
          vaultPath: vault,
          path: HIDDEN_NOTE,
          operation: "append",
          content: "injected",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error('hidden path blocked: ".trash/secret.md" targets a hidden file or folder'),
    )
    expect(await readTestNote(HIDDEN_NOTE)).toBe(HIDDEN_CONTENT)
  })

  it("replaceInNote rejects a note inside a hidden folder and leaves it unchanged", async () => {
    await writeTestNote(HIDDEN_NOTE, HIDDEN_CONTENT)
    await expect(
      replaceInNote(
        {
          vaultPath: vault,
          path: HIDDEN_NOTE,
          oldText: "Body line.",
          newText: "changed",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error('hidden path blocked: ".trash/secret.md" targets a hidden file or folder'),
    )
    expect(await readTestNote(HIDDEN_NOTE)).toBe(HIDDEN_CONTENT)
  })

  it("deleteSpan rejects a note inside a hidden folder and leaves it unchanged", async () => {
    await writeTestNote(HIDDEN_NOTE, HIDDEN_CONTENT)
    await expect(
      deleteSpan({ vaultPath: vault, path: HIDDEN_NOTE, startAnchor: "Body line." }, logger),
    ).rejects.toThrow(
      new Error('hidden path blocked: ".trash/secret.md" targets a hidden file or folder'),
    )
    expect(await readTestNote(HIDDEN_NOTE)).toBe(HIDDEN_CONTENT)
  })

  it("replaceSpan rejects a note inside a hidden folder and leaves it unchanged", async () => {
    await writeTestNote(HIDDEN_NOTE, HIDDEN_CONTENT)
    await expect(
      replaceSpan(
        {
          vaultPath: vault,
          path: HIDDEN_NOTE,
          startAnchor: "Body line.",
          content: "replaced",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error('hidden path blocked: ".trash/secret.md" targets a hidden file or folder'),
    )
    expect(await readTestNote(HIDDEN_NOTE)).toBe(HIDDEN_CONTENT)
  })

  it("insertAtAnchor rejects a note inside a hidden folder and leaves it unchanged", async () => {
    await writeTestNote(HIDDEN_NOTE, HIDDEN_CONTENT)
    await expect(
      insertAtAnchor(
        {
          vaultPath: vault,
          path: HIDDEN_NOTE,
          anchor: "Body line.",
          position: "after",
          content: "injected",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error('hidden path blocked: ".trash/secret.md" targets a hidden file or folder'),
    )
    expect(await readTestNote(HIDDEN_NOTE)).toBe(HIDDEN_CONTENT)
  })

  // "alias-of-trash" is a spelling no folder lists, whose lstat the stub
  // answers with .trash/'s identity, as a mount that opens one folder under
  // two spellings would. Nothing exists at it for any other call.
  it.each([
    {
      label: "patchNote",
      edit: (path: string) => {
        return patchNote({ vaultPath: vault, path, operation: "append", content: "x" }, logger)
      },
    },
    {
      label: "replaceInNote",
      edit: (path: string) => {
        return replaceInNote({ vaultPath: vault, path, oldText: "Body", newText: "x" }, logger)
      },
    },
    {
      label: "deleteSpan",
      edit: (path: string) => {
        return deleteSpan({ vaultPath: vault, path, startAnchor: "Body line." }, logger)
      },
    },
    {
      label: "replaceSpan",
      edit: (path: string) => {
        return replaceSpan(
          { vaultPath: vault, path, startAnchor: "Body line.", content: "x" },
          logger,
        )
      },
    },
    {
      label: "insertAtAnchor",
      edit: (path: string) => {
        return insertAtAnchor(
          { vaultPath: vault, path, anchor: "Body line.", position: "after", content: "x" },
          logger,
        )
      },
    },
  ])("$label refuses an alias of a hidden folder before reading", async ({ edit }) => {
    await writeTestNote(HIDDEN_NOTE, HIDDEN_CONTENT)
    stubLstatAliases(new Map([[join(vault, "alias-of-trash"), join(vault, ".trash")]]))

    await expect(edit("alias-of-trash/secret.md")).rejects.toThrow(
      new Error('hidden path blocked: "alias-of-trash/secret.md" targets a hidden file or folder'),
    )
    expect(readFile).not.toHaveBeenCalledWith(join(vault, "alias-of-trash/secret.md"), "utf8")
  })
})

describe("version history", () => {
  const NOTE = "# Plan\n\nBody line.\n"

  /** What every edit takes besides its own parameters. */
  type PatchCall = Pick<
    Parameters<typeof recordedVaultPatcher.replaceInNote>[0],
    "vaultPath" | "path" | "changeRecorder"
  >

  it.each([
    {
      label: "patchNote",
      edit: (params: PatchCall) => {
        return recordedVaultPatcher.patchNote(
          { ...params, operation: "append", heading: "Plan", content: "x" },
          logger,
        )
      },
    },
    {
      label: "replaceInNote",
      edit: (params: PatchCall) => {
        return recordedVaultPatcher.replaceInNote(
          { ...params, oldText: "Body", newText: "x" },
          logger,
        )
      },
    },
    {
      label: "deleteSpan",
      edit: (params: PatchCall) => {
        return recordedVaultPatcher.deleteSpan({ ...params, startAnchor: "Body line." }, logger)
      },
    },
    {
      label: "replaceSpan",
      edit: (params: PatchCall) => {
        return recordedVaultPatcher.replaceSpan(
          { ...params, startAnchor: "Body line.", content: "x" },
          logger,
        )
      },
    },
    {
      label: "insertAtAnchor",
      edit: (params: PatchCall) => {
        return recordedVaultPatcher.insertAtAnchor(
          { ...params, anchor: "Body line.", position: "after", content: "x" },
          logger,
        )
      },
    },
  ])("$label keeps the note's earlier text", async ({ edit }) => {
    const {
      describeHistory,
      isUnchangedSinceLastRecord,
      startCall,
      vaultPath,
      writeOutsideServer,
    } = await createTestHistory()
    await writeOutsideServer("Plan.md", NOTE)

    await edit({ vaultPath, path: "Plan.md", changeRecorder: startCall("the_edit_tool") })

    expect(await readFile(join(vaultPath, "Plan.md"), "utf8")).not.toBe(NOTE)
    expect(describeHistory("Plan.md")).toEqual([
      { changeKind: "edited", path: "Plan.md", tool: "the_edit_tool", earlierText: NOTE },
    ])
    expect(await isUnchangedSinceLastRecord("Plan.md")).toBe(true)
  })
})
