import { basename } from "node:path"
import { createSearchIndex } from "../../search-index.js"
import { logger } from "../../../../logger.js"

type SearchIndex = ReturnType<typeof createSearchIndex>

/** Eight times the input, so linear work grows about 8x and a quadratic Map
 *  about 64x. */
const LINK_COUNTS = [250, 2_000]

const RUNS = 3

/** The folder of the linked note, all control characters. The link text stays
 *  within the link-target limit, while JSON quoting would write each character
 *  as six. */
const CONTROL_FOLDER = "\u0001".repeat(4_000)

const REAL_NOTE_PATH = `${CONTROL_FOLDER}/real.md`

/** Steps that end at the vault root and differ for each number under 2,048, all
 *  of one length: each binary digit writes one of two orders of the same steps. */
const writeStepsToRoot = (linkNumber: number): string => {
  const binaryDigits = linkNumber.toString(2).padStart(11, "0")
  return [...binaryDigits].map((digit) => (digit === "0" ? "./../" : ".././")).join("")
}

const indexNote = (index: SearchIndex, filePath: string, rawContent: string): void => {
  index.upsertNote(
    { filePath, rawContent, fileStat: { mtimeMs: 1, size: rawContent.length }, bodyTags: [] },
    logger,
  )
}

/** An index whose source note holds `count` distinct links named "real". Every
 *  one of them resolves to the real note once it exists. */
const createIndexWithStoredLinks = (count: number): SearchIndex => {
  const index = createSearchIndex(":memory:")
  const linkLines = Array.from({ length: count }, (_, linkNumber) => {
    return `[[${writeStepsToRoot(linkNumber)}${CONTROL_FOLDER}/real]]`
  })
  indexNote(index, "source.md", linkLines.join("\n"))
  return index
}

/** Counts the source's unresolved links and lists the names of the notes its
 *  other links resolved to. Counts and names keep the output small enough for
 *  the parent's output buffer. */
const summarizeSourceTargets = (index: SearchIndex): { unresolved: number; resolved: string[] } => {
  const outgoingLinks = index.getOutgoingLinks(
    { path: "source.md", dailyNotesFormat: "YYYY-MM-DD" },
    logger,
  )
  const resolved = outgoingLinks
    .filter((outgoingLink) => outgoingLink.exists)
    .map((outgoingLink) => basename(outgoingLink.path))
  return { unresolved: outgoingLinks.length - resolved.length, resolved }
}

/** Times adding the real note, which re-resolves every stored link named "real". */
const timeAddingRealNote = (index: SearchIndex): number => {
  const start = performance.now()
  indexNote(index, REAL_NOTE_PATH, "# Real")
  return performance.now() - start
}

const measurements = LINK_COUNTS.map((count) => {
  const checkedIndex = createIndexWithStoredLinks(count)
  const before = summarizeSourceTargets(checkedIndex)
  timeAddingRealNote(checkedIndex)
  const after = summarizeSourceTargets(checkedIndex)

  const elapsedRuns = Array.from({ length: RUNS }, () => {
    return timeAddingRealNote(createIndexWithStoredLinks(count))
  })
  return { count, before, after, leastMs: Math.min(...elapsedRuns) }
})

process.stdout.write(JSON.stringify({ measurements }))
