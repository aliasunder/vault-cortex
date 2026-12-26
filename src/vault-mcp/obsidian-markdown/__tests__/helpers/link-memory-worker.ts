/** A worker thread that builds one 10,000,000-character line, reports
 *  "ready", and runs one links operation on it when its parent says "go", so
 *  the parent can sample the worker's heap while the operation runs:
 *  - the shapes in DECODED_SHAPES are decoded with decodeLinkSpellings;
 *  - the shapes in EXTRACTED_SHAPES are extracted with extractFromBody;
 *  - the shapes in FOLDED_SHAPES are lowercased with foldLinkText;
 *  - every other shape is scanned with matchLinksInLine, after settleScanHeap
 *    has prepared the heap for the scan tests' tighter limits. */
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { parentPort, workerData } from "node:worker_threads"
import { links } from "../../links.js"

const LINE_LENGTH = 10_000_000

/** The warm-up scans as many characters as the measured scan, in lines short
 *  enough that what one leaves behind is small. */
const WARM_UP_LINE_LENGTH = 100_000
const WARM_UP_SCANS = LINE_LENGTH / WARM_UP_LINE_LENGTH

const countParentheses = (text: string): number => {
  // A plain count, so the worker allocates nothing per character.
  let parenthesisCount = 0

  for (let index = 0; index < text.length; index++) {
    if (text[index] === "(" || text[index] === ")") parenthesisCount++
  }
  return parenthesisCount
}

/** The shapes decoded with decodeLinkSpellings rather than scanned. */
const DECODED_SHAPES: ReadonlySet<unknown> = new Set([
  "ampersands",
  "ampersand-tail",
  "digit-run",
  "long-number",
  "escaped-punctuation",
  "no-break-spaces",
  "percent-runs",
])

/** The shapes whose targets are extracted with extractFromBody. */
const EXTRACTED_SHAPES: ReadonlySet<unknown> = new Set(["dense-links", "code-spans", "templater"])

/** The shapes lowercased with foldLinkText. Their Greek letters and
 *  combining marks need two bytes each, so the line is flattened through
 *  UTF-16 instead of Latin-1. */
const FOLDED_SHAPES: ReadonlySet<unknown> = new Set([
  "final-sigmas",
  "capital-greek-words",
  "combining-marks",
])

const NO_BREAK_SPACE = String.fromCharCode(0xa0)

/** The line of `lineLength` characters each shape names:
 *  - sparse: one parenthesis;
 *  - dense: a parenthesis in every character after the first four;
 *  - ampersands: only `&`;
 *  - ampersand-tail: one `&amp;` reference before plain text;
 *  - digit-run: one `&#` reference whose digits are leading zeros before 65;
 *  - long-number: one `&#` reference whose digits name no code point;
 *  - escaped-punctuation: only `\&`;
 *  - no-break-spaces: only no-break spaces;
 *  - percent-runs: `%41 ` repeated;
 *  - dense-links: `[](a)` repeated, one markdown link every five characters;
 *  - code-spans: `` `a` `` repeated;
 *  - templater: `<%a%>` repeated;
 *  - final-sigmas: only `ς`;
 *  - capital-greek-words: `ΟΔΟΣ ` repeated, each word lowercasing to end in `ς`;
 *  - combining-marks: `x` with 31 combining marks, repeated, so toComposedUnicode
 *    copies the line in as many pieces as it can. */
const buildLine = (shape: unknown, lineLength: number): string => {
  if (shape === "sparse") {
    const filler = `ab c"d'e<f `
    return `[x](${filler.repeat(Math.ceil(lineLength / filler.length))}`.slice(0, lineLength)
  }
  if (shape === "dense") return `[x](${"()".repeat(lineLength / 2 - 2)}`
  if (shape === "ampersands") return "&".repeat(lineLength)
  if (shape === "ampersand-tail") {
    return `&amp;${"a b-".repeat(Math.ceil(lineLength / 4))}`.slice(0, lineLength)
  }
  if (shape === "digit-run") return `&#${"0".repeat(lineLength - 5)}65;`
  if (shape === "long-number") return `&#${"1".repeat(lineLength - 3)};`
  if (shape === "escaped-punctuation") return "\\&".repeat(lineLength / 2)
  if (shape === "no-break-spaces") return NO_BREAK_SPACE.repeat(lineLength)
  if (shape === "percent-runs") return "%41 ".repeat(lineLength / 4)
  if (shape === "dense-links") return "[](a)".repeat(lineLength / 5)
  if (shape === "code-spans") return "`a`".repeat(Math.floor(lineLength / 3))
  if (shape === "templater") return "<%a%>".repeat(lineLength / 5)
  if (shape === "final-sigmas") return "ς".repeat(lineLength)
  if (shape === "capital-greek-words") return "ΟΔΟΣ ".repeat(lineLength / 5)
  if (shape === "combining-marks") return `x${"\u0301".repeat(31)}`.repeat(lineLength / 32)
  throw new Error(`unknown line shape: ${String(shape)}`)
}

/** Returns how many matches a scan found, how many characters a decode or a
 *  fold returned, or how many targets an extraction found. */
const runOperation = (line: string): number => {
  if (DECODED_SHAPES.has(workerData)) return links.decodeLinkSpellings(line).length
  if (EXTRACTED_SHAPES.has(workerData)) return links.extractFromBody(line).length
  if (FOLDED_SHAPES.has(workerData)) return links.foldLinkText(line).length
  return links.matchLinksInLine(line).length
}

/** String.repeat builds a rope, which V8 flattens on the first scan; copying
 *  through a buffer flattens it before the baseline is sampled. */
const buildFlatLine = (lineLength: number): string => {
  const encoding = FOLDED_SHAPES.has(workerData) ? "utf16le" : "latin1"
  return Buffer.from(buildLine(workerData, lineLength), encoding).toString(encoding)
}

/** Runs V8's collector. A worker cannot be started with --expose-gc, so the
 *  flag is set here, and only a context created after that has `gc`. */
const collectGarbage = (): void => {
  setFlagsFromString("--expose-gc")
  const gc: unknown = runInNewContext("gc")

  if (typeof gc !== "function") throw new Error("V8 did not expose gc")
  gc()
  // The first call frees dead buffers on another thread, and the second waits
  // for that to finish.
  gc()
}

/** Removes two sources of heap change that are not the scan's own, because the
 *  scan tests allow only 1 MB beside the parenthesis records. */
const settleScanHeap = (): void => {
  // V8 compiles hot code on other threads, and each compilation can add
  // hundreds of kilobytes to the heap for about a millisecond. Several at once
  // could pass the limit, so short lines get the scanner compiled first.
  const warmUpLine = buildFlatLine(WARM_UP_LINE_LENGTH)

  for (let scan = 0; scan < WARM_UP_SCANS; scan++) runOperation(warmUpLine)
  // Building the line leaves a dead 10 MB buffer. Freed during the scan, it
  // would hide that much growth.
  collectGarbage()
}

if (!parentPort) throw new Error("the memory worker must run in a worker thread")

const port = parentPort
const line = buildFlatLine(LINE_LENGTH)
const parenthesisCount = countParentheses(line)
const isScanned = ![DECODED_SHAPES, EXTRACTED_SHAPES, FOLDED_SHAPES].some((shapes) => {
  return shapes.has(workerData)
})

if (isScanned) settleScanHeap()

port.on("message", () => {
  port.postMessage({ status: "done", resultLength: runOperation(line) })
})
port.postMessage({ status: "ready", parenthesisCount })
