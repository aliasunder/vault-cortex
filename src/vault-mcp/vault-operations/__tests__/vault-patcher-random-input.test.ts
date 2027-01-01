import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { recordingLogger } from "../../../__tests__/helpers/recording-logger.js"
import {
  DISK_PROPERTY_TIMEOUT_MS,
  fixedRuns,
} from "../../obsidian-markdown/__tests__/helpers/property-test-settings.js"
import {
  lineBreak,
  markdownLine,
  plainWords,
} from "../../obsidian-markdown/__tests__/helpers/random-markdown.js"
import { splitNoteKeepingBlock } from "../../obsidian-markdown/frontmatter.js"
import {
  findTrailingCommentStart,
  parseHeadings,
  type HeadingInfo,
} from "../../obsidian-markdown/headings.js"
import { splitIntoLines } from "../../obsidian-markdown/lines.js"
import { SectionEndLostError } from "../vault-patcher.js"
import { vaultPatcher } from "./helpers/writes-with-test-defaults.js"
import { captureRejection } from "./helpers/capture-rejection.js"
import { createTempVault } from "./helpers/create-temp-vault.js"

// ── Random notes and content ────────────────────────────────────

/** Few names, so a note often holds two headings with the same one. */
const headingLines = fc.constantFrom(
  "# Log",
  "## Log",
  "## Next",
  "### Next",
  "Next\n---",
  "Next\n----",
  "Log\n===",
)

/** Lines that open or close a block, or that only look as if they do. */
const blockLine = fc.constantFrom(
  "```",
  "~~~",
  "- ```",
  "> ```",
  "%%",
  "  %%",
  "- %%",
  "$$",
  "---",
  "----",
  "key: value",
)

const noteLine = fc.oneof(
  { weight: 3, arbitrary: headingLines },
  { weight: 1, arbitrary: blockLine },
  { weight: 1, arbitrary: markdownLine },
  { weight: 2, arbitrary: plainWords },
  { weight: 1, arbitrary: fc.constant("") },
)

const note = fc
  .record({
    byteOrderMark: fc.constantFrom("", "", String.fromCodePoint(0xfeff)),
    propertiesBlock: fc.constantFrom("", "---\nkey: value\n---\n"),
    lines: fc.array(noteLine, { maxLength: 15, size: "max" }),
    lastLines: fc.constantFrom("", "\n", "\n\n%%\nprivate\n%%\n", "\n  %%\n  private\n  %%\n"),
    noteLineBreak: lineBreak,
  })
  .map(({ byteOrderMark, propertiesBlock, lines, lastLines, noteLineBreak }) => {
    const text = `${propertiesBlock}${lines.join("\n")}${lastLines}`
    return byteOrderMark + text.replaceAll("\n", noteLineBreak)
  })

const newContent = fc
  .tuple(fc.array(noteLine, { minLength: 1, maxLength: 5 }), lineBreak)
  .map(([lines, contentLineBreak]) => lines.join("\n").replaceAll("\n", contentLineBreak))
  .filter((content) => content !== "")

type EditOperation = "append" | "prepend" | "replace" | "insert_before"

/** Only an append or a prepend can go without a heading. `targetIndex` picks the
 *  heading of any other edit. */
const placement = fc.oneof(
  {
    weight: 1,
    arbitrary: fc.record({ operation: fc.constantFrom<EditOperation>("append", "prepend") }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      operation: fc.constantFrom<EditOperation>("append", "prepend", "replace", "insert_before"),
      targetIndex: fc.nat(),
    }),
  },
)

const anyEdit = fc.record({ noteText: note, content: newContent, place: placement })

/** Lines that are all valid YAML, where a `#` heading is a comment. */
const yamlLines = fc.array(fc.constantFrom("## Log", "## Next", "key: value", "---", ""), {
  minLength: 1,
  maxLength: 6,
  size: "max",
})

/** Content that starts with `---` above a note with no properties, where a later
 *  `---` turns the lines between them into a properties block. */
const blockOpeningEdit = fc.record({
  noteText: yamlLines.map((lines) => `## Log\n${lines.join("\n")}\n`),
  content: yamlLines.map((lines) => `---\n${lines.join("\n")}`),
  place: fc.constant<{ operation: EditOperation }>({ operation: "prepend" }),
})

const randomEdit = fc.oneof(
  { weight: 5, arbitrary: anyEdit },
  { weight: 1, arbitrary: blockOpeningEdit },
)

// ── Reading a note back ─────────────────────────────────────────

/** The body's lines as the server reads them, without the empty last element that
 *  only ends the line before it. */
const readBodyLines = (fileText: string): string[] => {
  const lines = splitIntoLines(splitNoteKeepingBlock(fileText).body)
  return lines.at(-1) === "" ? lines.slice(0, -1) : lines
}

/** Each heading, and the comment that ends the note, with its distance from the
 *  note's end. An edit moves the lines below it and leaves that distance alone. */
const listSectionEnds = (lines: readonly string[]): { line: number; label: string }[] => {
  const headings = parseHeadings(lines).map(({ startLine, level, text }) => {
    return { line: startLine, label: `${lines.length - startLine} from the end: h${level} ${text}` }
  })
  const commentLine = findTrailingCommentStart(lines)

  if (commentLine === null) return headings
  return [
    ...headings,
    { line: commentLine, label: `${lines.length - commentLine} from the end: last comment` },
  ]
}

/** The headings an edit can name. It refuses a heading with no text, and one that
 *  shares its text and level with another. */
const listTargetableHeadings = (lines: readonly string[]): HeadingInfo[] => {
  const headings = parseHeadings(lines)
  return headings.filter(({ text, level }) => {
    const sameHeadings = headings.filter((other) => other.text === text && other.level === level)
    return text !== "" && sameHeadings.length === 1
  })
}

/** The first line of the note that an edit keeps below its content. */
const findFirstLineBelow = (params: {
  lines: readonly string[]
  target: HeadingInfo | undefined
  operation: EditOperation
}): number => {
  const { lines, target, operation } = params

  if (!target) return operation === "append" ? lines.length : 0

  switch (operation) {
    case "insert_before":
      return target.startLine
    case "prepend":
      return target.bodyStartLine
    case "append":
    case "replace":
      return target.bodyEndLine
  }
}

/** The whole file an edit should save. */
const buildExpectedText = (params: {
  noteText: string
  content: string
  target: HeadingInfo | undefined
  operation: EditOperation
}): string => {
  const { noteText, content, target, operation } = params
  const lines = readBodyLines(noteText)
  const firstLineBelow = findFirstLineBelow({ lines, target, operation })
  const contentStartLine = operation === "replace" && target ? target.bodyStartLine : firstLineBelow
  const bodyLines = [
    ...lines.slice(0, contentStartLine),
    ...splitIntoLines(content),
    ...lines.slice(firstLineBelow),
  ]
  return `${splitNoteKeepingBlock(noteText).textBeforeBody}${bodyLines.join("\n")}\n`
}

/** Matches the refusals an edit can meet on these notes. */
const EDIT_REFUSAL =
  /^nothing was written: with this content, (?:the heading ".*"|the comment that ends the note) would no longer be read as one$|^content begins with the heading ".*", which would duplicate it|^the note would open with a properties block the server cannot keep: /

// ── patchNote ───────────────────────────────────────────────────

describe("patchNote on random notes", () => {
  it(
    "keeps every heading and the last comment below the edit readable, or changes nothing and says why",
    { timeout: DISK_PROPERTY_TIMEOUT_MS },
    async () => {
      // Keeps the log lines of every run out of a failure's output
      const logger = recordingLogger([])
      const vaultPath = await createTempVault("vault-patcher-random-input-")
      const filePath = join(vaultPath, "Note.md")
      const outcomes = new Set<string>()

      await fc.assert(
        fc.asyncProperty(randomEdit, async ({ noteText, content, place }) => {
          const { operation } = place
          const linesBefore = readBodyLines(noteText)
          const targets = listTargetableHeadings(linesBefore)
          const hasTarget = "targetIndex" in place
          const target = hasTarget ? targets[place.targetIndex % targets.length] : undefined

          fc.pre(!hasTarget || target !== undefined)

          await writeFile(filePath, noteText)
          const edit = vaultPatcher.patchNote(
            {
              vaultPath,
              path: "Note.md",
              operation,
              content,
              heading: target?.text,
              headingLevel: target?.level,
              includeChildren: true,
            },
            logger,
          )
          const [settled] = await Promise.allSettled([edit])
          const savedText = await readFile(filePath, "utf8")

          if (settled.status === "rejected") {
            const refusal = await captureRejection(edit)

            if (refusal instanceof SectionEndLostError) outcomes.add(`${operation} refused`)

            expect(refusal).toMatchObject({ message: expect.stringMatching(EDIT_REFUSAL) })
            expect(savedText).toBe(noteText)
            return
          }

          const firstLineBelow = findFirstLineBelow({ lines: linesBefore, target, operation })
          const expectedText = buildExpectedText({ noteText, content, target, operation })
          const labelsBelow = listSectionEnds(linesBefore)
            .filter(({ line }) => line >= firstLineBelow)
            .map(({ label }) => label)
          const labelsAfter = listSectionEnds(readBodyLines(savedText)).map(({ label }) => label)

          if (labelsBelow.length > 0) outcomes.add(`${operation} saved`)

          // The number of line breaks at the end depends on how the note ended
          expect(savedText.trimEnd()).toBe(expectedText.trimEnd())
          expect(labelsBelow.filter((label) => !labelsAfter.includes(label))).toEqual([])
        }),
        fixedRuns(500),
      )

      // Each operation was saved above a heading or comment, and refused for hiding one
      expect(outcomes).toEqual(
        new Set([
          "append saved",
          "append refused",
          "prepend saved",
          "prepend refused",
          "replace saved",
          "replace refused",
          "insert_before saved",
          "insert_before refused",
        ]),
      )
    },
  )
})
