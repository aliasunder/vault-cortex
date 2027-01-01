import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { recordingLogger } from "../../../__tests__/helpers/recording-logger.js"
import {
  DISK_PROPERTY_TIMEOUT_MS,
  fixedRuns,
} from "../../obsidian-markdown/__tests__/helpers/property-test-settings.js"
import {
  inlineText,
  lineBreak,
  lineWithTopLevelComment,
  plainWords,
} from "../../obsidian-markdown/__tests__/helpers/random-markdown.js"
import { findLineKinds, splitIntoLines } from "../../obsidian-markdown/lines.js"
import type { MemoryEntry } from "../../obsidian-markdown/memory-entries.js"
import { createMemoryStore } from "../memory-store.js"
import { captureRejection } from "./helpers/capture-rejection.js"
import { createTempVault } from "./helpers/create-temp-vault.js"

const { getMemoryEntries, updateMemory } = createMemoryStore({
  memoryDir: "About Me",
  writableFolders: null,
})

/** Names no two of which are near misses of each other, which a write refuses. */
const SECTIONS = ["Tools", "Daily rhythm", "Principles"] as const

const NEW_ENTRY_DATE = "2026-03-04"

const memoryFileLine = fc.oneof(
  { weight: 3, arbitrary: lineWithTopLevelComment },
  {
    weight: 2,
    arbitrary: fc.constantFrom(...SECTIONS).map((section) => `## ${section} (newest first)`),
  },
  { weight: 2, arbitrary: plainWords.map((text) => `- **2026-01-02**: ${text}`) },
)

const memoryFile = fc
  .tuple(fc.array(memoryFileLine, { maxLength: 25 }), lineBreak)
  .map(([lines, fileLineBreak]) => lines.join(fileLineBreak))

const newEntry = fc.record({
  section: fc.constantFrom(...SECTIONS),
  entry: inlineText,
  position: fc.constantFrom("top", "bottom"),
})

/** What a write leaves alone in the other entries, whose lines it can shift. */
const describeEntry = ({ section, text }: MemoryEntry): string => `${section}: ${text}`

/** The one refusal these inputs can meet. */
const CODE_BLOCK_REFUSAL = new Error(
  'entry not added: in "About Me/Notes.md" it would be inside a code block that is not closed above it',
)

describe("updateMemory on random memory files", () => {
  it(
    "adds an entry that the reader returns once, or changes nothing and says why",
    { timeout: DISK_PROPERTY_TIMEOUT_MS },
    async () => {
      // Keeps the log lines of every run out of a failure's output
      const logger = recordingLogger([])
      const vaultPath = await createTempVault("memory-store-random-input-")
      const filePath = join(vaultPath, "About Me", "Notes.md")
      await mkdir(join(vaultPath, "About Me"))

      const readFileText = (): Promise<string> => readFile(filePath, "utf8")
      const listEntries = (): Promise<readonly MemoryEntry[]> => {
        return getMemoryEntries({ vaultPath, file: "Notes" }, logger)
      }
      const outcomes = new Set<string>()

      await fc.assert(
        fc.asyncProperty(memoryFile, newEntry, async (content, { section, entry, position }) => {
          await writeFile(filePath, content)
          const entriesBefore = await listEntries()
          const addEntry = (): Promise<string> => {
            return updateMemory(
              { vaultPath, file: "Notes", section, entry, position, date: NEW_ENTRY_DATE },
              logger,
            )
          }
          const firstWrite = addEntry()
          const [settled] = await Promise.allSettled([firstWrite])

          outcomes.add(settled.status === "fulfilled" ? settled.value : "refused")

          if (settled.status === "rejected") {
            expect(await captureRejection(firstWrite)).toEqual(CODE_BLOCK_REFUSAL)
            expect(findLineKinds(splitIntoLines(content))).toContain("code")
            expect(await readFileText()).toBe(content)
            return
          }

          const contentAfter = await readFileText()
          const entriesAfter = await listEntries()

          // The lines below the new bullet can belong to its entry
          const addedIndex = entriesAfter.findIndex(({ text }) => {
            return text.split("\n")[0] === `- **${NEW_ENTRY_DATE}**: ${entry}`
          })

          const addedEntry = entriesAfter[addedIndex]
          const sectionEntries = entriesAfter.filter(({ sectionStartLine }) => {
            return sectionStartLine === addedEntry?.sectionStartLine
          })

          expect(addedEntry?.section).toBe(`${section} (newest first)`)
          expect(sectionEntries.at(position === "top" ? 0 : -1)).toBe(addedEntry)
          expect(entriesAfter.toSpliced(addedIndex, 1).map(describeEntry)).toEqual(
            entriesBefore.map(describeEntry),
          )

          // A retry finds the entry and writes no second copy
          expect(await addEntry()).toBe("unchanged")
          expect(await readFileText()).toBe(contentAfter)
        }),
        fixedRuns(200),
      )

      // The files reached every side of the property
      expect(outcomes).toEqual(new Set(["appended", "created-section", "refused"]))
    },
  )
})
