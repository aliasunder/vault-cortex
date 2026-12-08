/**
 * Asks Obsidian's own metadata worker which body tags, links, headings and tasks
 * a note holds, so the body-tag parser, the link scanner and the comment rule can
 * be checked against Obsidian rather than against themselves.
 *
 * Obsidian computes each note's tags, links and headings in `worker.js`, a
 * bundle inside the app. This script loads a copy of that bundle as a black
 * box: it feeds a note's text in through the worker's message handler and reads
 * back the tags it reports, in the order and spelling Obsidian reports them
 * (`#tag`, a trailing `/` kept), the links it stores, and the headings and tasks
 * it finds. Nothing from the bundle is copied into this repo; the caller supplies
 * the path to a `worker.js` extracted from an installed Obsidian app
 * (CONTRIBUTING.md → "Upgrading remark-parse").
 *
 * Run directly as `tsx scripts/obsidian-tag-oracle.ts <worker.js> <inputs.json>`,
 * it prints, for each input in the file (an array of strings or of
 * `{ label, input }` records), Obsidian's raw tags, the names its Tags view
 * lists for them, the links it stores, and the headings and task lines it finds.
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isRecord } from "../src/utils/is-record.js"

type WorkerTagEntry = { tag: string }

type WorkerLinkEntry = { link: string }

type WorkerHeadingEntry = { heading: string; level: number }

/** A list item. `task` is its checkbox character, absent on a plain bullet. */
type WorkerListItemEntry = { task?: string; position: { start: { line: number } } }

/** The parts of the worker's reply for one note that this script reads. */
type WorkerReply = {
  tags?: ReadonlyArray<WorkerTagEntry> | null
  links?: ReadonlyArray<WorkerLinkEntry> | null
  embeds?: ReadonlyArray<WorkerLinkEntry> | null
  headings?: ReadonlyArray<WorkerHeadingEntry> | null
  listItems?: ReadonlyArray<WorkerListItemEntry> | null
} | null

/** The global the bundle installs its message handler on, as a web worker would. */
type WorkerScope = {
  postMessage: (message: unknown) => void
  onmessage?: (event: { data: unknown }) => void
}

const isWorkerTagEntry = (value: unknown): value is WorkerTagEntry => {
  return (
    typeof value === "object" && value !== null && "tag" in value && typeof value.tag === "string"
  )
}

const isWorkerLinkEntry = (value: unknown): value is WorkerLinkEntry => {
  return (
    typeof value === "object" && value !== null && "link" in value && typeof value.link === "string"
  )
}

const isWorkerHeadingEntry = (value: unknown): value is WorkerHeadingEntry => {
  if (!isRecord(value)) return false
  return typeof value.heading === "string" && typeof value.level === "number"
}

const isWorkerListItemEntry = (value: unknown): value is WorkerListItemEntry => {
  if (!isRecord(value) || !isRecord(value.position) || !isRecord(value.position.start)) return false
  const hasValidTask = value.task === undefined || typeof value.task === "string"
  return hasValidTask && typeof value.position.start.line === "number"
}

/**
 * True for a missing or null list, which means none, or for a list whose
 * entries all pass `isEntry`. A falsy value such as 0 is malformed.
 */
const isEntryListOrNone = (entries: unknown, isEntry: (entry: unknown) => boolean): boolean => {
  if (entries === undefined || entries === null) return true
  return Array.isArray(entries) && entries.every(isEntry)
}

const isWorkerReply = (value: unknown): value is WorkerReply => {
  if (value === null) return true
  if (typeof value !== "object") return false

  const tags = "tags" in value ? value.tags : undefined
  const links = "links" in value ? value.links : undefined
  const embeds = "embeds" in value ? value.embeds : undefined
  const headings = "headings" in value ? value.headings : undefined
  const listItems = "listItems" in value ? value.listItems : undefined
  return (
    isEntryListOrNone(tags, isWorkerTagEntry) &&
    isEntryListOrNone(links, isWorkerLinkEntry) &&
    isEntryListOrNone(embeds, isWorkerLinkEntry) &&
    isEntryListOrNone(headings, isWorkerHeadingEntry) &&
    isEntryListOrNone(listItems, isWorkerListItemEntry)
  )
}

/**
 * Loads a `worker.js` and returns a function giving the worker's reply for a
 * note's full text (properties block included, as Obsidian reads it).
 */
const loadObsidianMetadataWorker = (workerPath: string): ((noteText: string) => WorkerReply) => {
  const workerSource = readFileSync(workerPath, "utf8")

  // The handler replies synchronously through postMessage, so a mutable slot
  // that postMessage fills holds the reply to the message just sent.
  let lastReply: unknown = undefined
  const workerScope: WorkerScope = {
    postMessage: (message) => {
      lastReply = message
    },
  }

  // The bundle is a classic worker script that reads `self`. The source is a
  // file the caller extracted from their own Obsidian install, never user input.
  const compileBundle = new Function("self", workerSource)
  compileBundle(workerScope)

  const handleMessage = workerScope.onmessage

  if (typeof handleMessage !== "function") {
    throw new Error(`${workerPath} did not install a message handler`)
  }

  return (noteText) => {
    lastReply = undefined
    const noteBytes = new TextEncoder().encode(noteText).buffer

    // The worker's own message format, not a documented API, so a new
    // Obsidian release can change it
    handleMessage({ data: { metadataCache: noteBytes } })

    if (!isWorkerReply(lastReply)) {
      throw new Error(`unexpected reply from ${workerPath}: ${JSON.stringify(lastReply)}`)
    }
    return lastReply
  }
}

const rawTagsIn = (reply: WorkerReply): string[] => {
  return (reply?.tags ?? []).map((entry) => entry.tag)
}

/**
 * The links a reply stores, links first, then embeds, each as `a.md#heading`:
 * the `obsidian` field of the rows in links.test.ts and mover.test.ts.
 */
export const storedLinksIn = (reply: WorkerReply): string[] => {
  const entries = [...(reply?.links ?? []), ...(reply?.embeds ?? [])]
  return entries.map((entry) => entry.link)
}

/**
 * The headings a reply holds, each written as `## Plan`: the `headings` field of
 * the rows in obsidian-comment-vectors.json.
 */
export const headingsIn = (reply: WorkerReply): string[] => {
  return (reply?.headings ?? []).map(({ heading, level }) => `${"#".repeat(level)} ${heading}`)
}

/**
 * The 1-based lines of the tasks a reply holds: the `taskLines` field of the rows
 * in obsidian-comment-vectors.json.
 */
export const taskLinesIn = (reply: WorkerReply): number[] => {
  const taskItems = (reply?.listItems ?? []).filter((item) => item.task !== undefined)
  return taskItems.map((item) => item.position.start.line + 1)
}

/**
 * Loads a `worker.js` and returns a function giving Obsidian's raw body tags
 * for a note's full text.
 */
export const loadObsidianTagOracle = (workerPath: string): ((noteText: string) => string[]) => {
  const readReply = loadObsidianMetadataWorker(workerPath)
  return (noteText) => rawTagsIn(readReply(noteText))
}

/** Matches a name made of ASCII digits only. */
const DIGITS_ONLY_RE = /^\d+$/

/**
 * The name Obsidian's Tags view lists for a raw body tag such as `#a/`, or
 * null when it lists none, as measured on Obsidian 1.14.4 with a probe note
 * read through `app.metadataCache.getTags()`:
 * - the `#` and one trailing `/` are removed (`#a/` → `a`, `#b//` → `b/`);
 * - a name left empty or made of digits only is dropped (`#/`, `#123/`).
 * It does not import the production name test, so the scripts never take
 * their expected values from the code under test.
 */
const listedTagName = (rawTag: string): string | null => {
  const withoutHash = rawTag.startsWith("#") ? rawTag.slice(1) : rawTag
  const name = withoutHash.endsWith("/") ? withoutHash.slice(0, -1) : withoutHash

  if (!name || DIGITS_ONLY_RE.test(name)) return null
  return name
}

/** The names Obsidian's Tags view lists for raw body tags, in their order. */
export const listedTagNames = (rawTags: ReadonlyArray<string>): string[] => {
  const listedNames = rawTags.map(listedTagName)
  return listedNames.filter((name) => name !== null)
}

export type LabelledInput = { label: string; input: string }

export const isLabelledInput = (value: unknown): value is LabelledInput => {
  if (typeof value !== "object" || value === null) return false
  if (!("label" in value) || typeof value.label !== "string") return false
  return "input" in value && typeof value.input === "string"
}

/** Reads an inputs file holding an array of strings or of `{ label, input }` records. */
export const readOracleInputs = (inputsPath: string): LabelledInput[] => {
  const parsed: unknown = JSON.parse(readFileSync(inputsPath, "utf8"))

  if (!Array.isArray(parsed)) throw new Error(`${inputsPath} must hold a JSON array`)

  return parsed.map((entry, index) => {
    if (typeof entry === "string") return { label: `input ${index + 1}`, input: entry }
    if (isLabelledInput(entry)) return entry
    throw new Error(`${inputsPath}[${index}] is neither a string nor { label, input }`)
  })
}

// Importing this module must not run the command, so it runs only when this
// file is the entry script.
const entryPath = process.argv[1]
const isMainModule = entryPath ? pathToFileURL(resolve(entryPath)).href === import.meta.url : false

if (isMainModule) {
  const [workerPath, inputsPath] = process.argv.slice(2)

  if (!workerPath || !inputsPath) {
    console.error("usage: tsx scripts/obsidian-tag-oracle.ts <worker.js> <inputs.json>")
    process.exit(2)
  }

  const readReply = loadObsidianMetadataWorker(workerPath)
  const results = readOracleInputs(inputsPath).map(({ label, input }) => {
    const reply = readReply(input)
    const rawTags = rawTagsIn(reply)
    return {
      label,
      input,
      rawTags,
      listedNames: listedTagNames(rawTags),
      storedLinks: storedLinksIn(reply),
      headings: headingsIn(reply),
      taskLines: taskLinesIn(reply),
    }
  })
  console.log(JSON.stringify(results, null, 2))
}
