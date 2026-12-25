/** The H2 sections of an About Me/ memory file, each headed "<name> (newest first)":
 *  - parses them with their dated entries, alone or with the file's H1;
 *  - finds one by a caller's name, with or without the suffix;
 *  - says why a hand-written heading without the suffix matches no name;
 *  - finds an existing section that a new name nearly matches;
 *  - finds an entry or section that starts inside another entry's code or comment. */

import { parseHeadings } from "./headings.js"
import { findLineKinds, hasSignOfMissingFence } from "./lines.js"
import { memoryEntryLineDate, parseMemoryEntries, type MemoryEntry } from "./memory-entries.js"
import { isWithinEditDistance } from "../../utils/levenshtein-distance.js"

const hasNewestFirstSuffix = (sectionName: string): boolean => {
  return sectionName.trimEnd().toLowerCase().endsWith("(newest first)")
}

/** Appends "(newest first)" when absent (case-insensitive match). Trailing
 *  spaces are dropped, so "Notes " writes the heading a later "Notes" finds. */
export const headingWithNewestFirstSuffix = (sectionName: string): string => {
  const trimmedName = sectionName.trimEnd()

  return hasNewestFirstSuffix(sectionName) ? trimmedName : `${trimmedName} (newest first)`
}

/** The form a caller's section name and a heading are compared in: suffixed,
 *  trimmed and lowercased. */
const sectionLookupKey = (sectionName: string): string => {
  return headingWithNewestFirstSuffix(sectionName).trimStart().toLowerCase()
}

/** The file's H1, which holds no entries. */
type MemoryTitle = Readonly<{ level: 1; heading: string }>

/** An H2 section, the only kind a caller can name. */
export type ParsedSection = Readonly<{
  level: 2
  /** The heading text parseHeadings returns, trimmed and without its # marks. */
  heading: string
  bodyStartLine: number
  bodyEndLine: number
  /** The section's dated entries, from parseMemoryEntries. Every count,
   *  duplicate check, top insert point and delete span reads these, so the store
   *  and the memory reads agree on where each entry starts and ends. */
  entries: readonly MemoryEntry[]
}>

/**
 * Parses a memory file's H1 and H2 headings in file order, each H2 with its
 * dated entries.
 *
 * Section spans come from the shared heading parser (headings.ts), so memory
 * files resolve sections exactly the way vault_read_note and vault_patch_note
 * do. That parser skips code blocks and %% comments, so a "## ..."-looking line
 * inside either is not mistaken for a section. Memory headings are only ever H1
 * (title) or H2, so deeper headings are filtered out. Entries are matched to
 * their H2 by its line, so two H2s with the same text keep their own entries.
 */
export const parseMemoryHeadings = (
  lines: readonly string[],
): Array<MemoryTitle | ParsedSection> => {
  // One lookup per heading; filtering every entry for each heading would
  // take time proportional to headings times entries.
  const entriesBySectionLine = Map.groupBy(parseMemoryEntries(lines), (entry) => {
    return entry.sectionStartLine
  })
  const memoryHeadings: Array<MemoryTitle | ParsedSection> = []
  for (const heading of parseHeadings(lines)) {
    if (heading.level === 1) {
      memoryHeadings.push({ level: 1, heading: heading.text })
      continue
    }
    if (heading.level !== 2) continue
    memoryHeadings.push({
      level: 2,
      heading: heading.text,
      bodyStartLine: heading.bodyStartLine,
      bodyEndLine: heading.bodyEndLine,
      entries: entriesBySectionLine.get(heading.startLine) ?? [],
    })
  }
  return memoryHeadings
}

/** Parses the H2 sections alone, so a section name never matches the H1. */
export const parseSections = (lines: readonly string[]): ParsedSection[] => {
  return parseMemoryHeadings(lines).filter((heading) => heading.level === 2)
}

/** Finds the H2 section a caller's name refers to. The name may omit the
 *  "(newest first)" suffix and differ in letter case; a heading without the
 *  suffix never matches. */
export const findSection = (
  sections: readonly ParsedSection[],
  sectionName: string,
): ParsedSection | undefined => {
  // Without the suffix added, an update by a short name such as "Code
  // patterns" would miss its heading and add a second section.
  const requestedKey = sectionLookupKey(sectionName)
  return sections.find((section) => section.heading.toLowerCase() === requestedKey)
}

/** The sentence a refusal adds for an H2 heading that would match the name if
 *  it carried "(newest first)", such as "## Tax" for the name "Tax" or
 *  "Tax (newest first)", so the caller learns why a listed heading does not
 *  match. It returns undefined when no such heading exists. */
export const describeHeadingMissingSuffix = (
  sections: readonly ParsedSection[],
  sectionName: string,
): string | undefined => {
  const requestedKey = sectionLookupKey(sectionName)
  const headingMissingSuffix = sections.find((section) => {
    return (
      !hasNewestFirstSuffix(section.heading) && sectionLookupKey(section.heading) === requestedKey
    )
  })

  if (!headingMissingSuffix) return undefined
  return `The heading "${headingMissingSuffix.heading}" has no "(newest first)" suffix, which every memory section heading needs.`
}

/** Matches the HTML character entities the decoder understands — decimal
 *  ("&#38;"), hex ("&#x26;"), and the common named forms — capturing the
 *  entity body between "&" and ";". */
const HTML_ENTITY_PATTERN = /&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/gi

/** Replacement values for the named entities in HTML_ENTITY_PATTERN. */
const NAMED_ENTITY_VALUES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
}

/** Decodes the common HTML character entities (named, decimal, and hex) that
 *  agents occasionally introduce into section names (e.g. "&amp;" for "&").
 *  Used only to *detect* near-duplicate section names — stored headings are
 *  never rewritten. Decoding is a single pass over the input, so produced
 *  text is never re-scanned ("&amp;lt;" yields the literal "&lt;", not "<" —
 *  double-unescaping would misread deliberately double-encoded names). An
 *  out-of-range numeric entity is left as-is rather than thrown on: this
 *  feeds a similarity comparison, not a renderer. */
const decodeBasicHtmlEntities = (text: string): string => {
  return text.replace(HTML_ENTITY_PATTERN, (entity, entityBody: string) => {
    const loweredEntityBody = entityBody.toLowerCase()

    if (loweredEntityBody.startsWith("#x")) {
      const codePoint = Number.parseInt(loweredEntityBody.slice(2), 16)
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity
    }
    if (loweredEntityBody.startsWith("#")) {
      const codePoint = Number(loweredEntityBody.slice(1))
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity
    }
    return NAMED_ENTITY_VALUES[loweredEntityBody] ?? entity
  })
}

/** Matches the canonical "(newest first)" suffix, and any whitespace after
 *  it, at the end of a section name. Whitespace before the suffix is left to
 *  sectionComparisonForm's trim: matching it here would let a match start at
 *  every character of a long whitespace run, which takes time quadratic in
 *  the run's length. */
const NEWEST_FIRST_SUFFIX_PATTERN = /\(newest first\)\s*$/i

/** Canonical comparison form for near-duplicate detection: entity decoding,
 *  case folding, whitespace collapsing, and the "(newest first)" suffix
 *  stripped — so an entity-encoded or lightly mangled name lands next to the
 *  heading it was meant to be, and edit distances measure the meaningful part
 *  of the name rather than the shared suffix. It is looser than
 *  sectionLookupKey, which only trims, lowercases and adds the suffix.
 *  findSection keeps that strict form, and only findNearMissSection uses this
 *  one. */
const sectionComparisonForm = (sectionName: string): string => {
  return decodeBasicHtmlEntities(sectionName)
    .toLowerCase()
    .replace(NEWEST_FIRST_SUFFIX_PATTERN, "")
    .trim()
    .replace(/\s+/g, " ")
}

/** Matches every digit run so the near-miss guard can exempt sections that
 *  differ only in their numbers ("2025" vs "2026"). */
const DIGIT_RUN_PATTERN = /\d+/g

/** Edit-distance budget for fuzzy near-miss detection, scaled to the shorter
 *  of the two names (canonical suffix excluded).
 *  - Very short names get no fuzzy budget, because "A" and "B" are distinct
 *    sections, not typos of each other.
 *  - Long prose headings tolerate the common slips (dropped letter, stray
 *    plural, transposed pair).
 *  - One edit is allowed from 4 characters and two from 8, so the budget
 *    never exceeds a quarter of the name. */
const nearMissEditBudget = (shorterNameLength: number): number => {
  if (shorterNameLength <= 3) return 0
  if (shorterNameLength <= 7) return 1
  return 2
}

/** Finds an existing H2 section whose heading the requested name is likely a
 *  mangled form of — an HTML-entity slip, a case/whitespace/suffix variation,
 *  or a typo within the length-scaled edit budget. Names that differ only in
 *  digits are deliberately NOT near misses: numeric pairs ("2025" / "2026")
 *  are how distinct year- or version-named sections legitimately coexist. */
export const findNearMissSection = (
  sections: readonly ParsedSection[],
  sectionName: string,
): ParsedSection | undefined => {
  const requestedForm = sectionComparisonForm(sectionName)
  const requestedFormWithoutDigits = requestedForm.replace(DIGIT_RUN_PATTERN, "")
  const isNearMissOfRequested = (section: ParsedSection): boolean => {
    const existingForm = sectionComparisonForm(section.heading)

    // Catches what findSection's stricter normalization misses — e.g.
    // "&amp;" decoded to "&", or extra whitespace collapsed.
    if (existingForm === requestedForm) return true
    const differsOnlyInDigits =
      existingForm.replace(DIGIT_RUN_PATTERN, "") === requestedFormWithoutDigits

    if (differsOnlyInDigits) return false
    const shorterNameLength = Math.min(existingForm.length, requestedForm.length)
    const editBudget = nearMissEditBudget(shorterNameLength)

    if (editBudget === 0) return false
    return isWithinEditDistance({
      first: existingForm,
      second: requestedForm,
      maxDistance: editBudget,
    })
  }
  return sections.find(isNearMissOfRequested)
}

/** The line of the first dated bullet or H2 heading inside an entry's code or
 *  %% comment, as an index into `lines`, or undefined when the entry holds none.
 *  An H2 in a closed code block counts only with the "(newest first)" suffix,
 *  unless the file shows a sign of a missing closing fence. */
export const findHiddenStartLine = ({
  lines,
  entry,
}: {
  lines: readonly string[]
  entry: MemoryEntry
}): number | undefined => {
  const lineKinds = findLineKinds(lines)
  // With a closing fence missing anywhere in the file, a block that looks closed
  // can hold a real section.
  const canTrustClosedCode = !hasSignOfMissingFence(lines)

  const isHiddenSectionStart = (lineIndex: number): boolean => {
    // A line outside code and comments is read in its place by the heading
    // parser, and a heading there would have ended the entry above it.
    if (lineKinds[lineIndex] === "text") return false

    // The line is parsed without the lines above it, so the code or comment
    // around it hides nothing. The line below it comes along, because it can be
    // the underline that makes this one a heading.
    const [heading] = parseHeadings(lines.slice(lineIndex, lineIndex + 2))
    const startsSection = heading?.startLine === 0 && heading.level === 2

    if (!startsSection) return false

    // In closed code, "## " can be a shell comment or part of a Markdown sample,
    // so only the suffix every memory section has makes it a section. A dated
    // bullet needs no such test, because only memory files use its form.
    const isInTrustedCode = lineKinds[lineIndex] === "code" && canTrustClosedCode

    if (isInTrustedCode) return hasNewestFirstSuffix(heading.text)
    return true
  }

  // parseMemoryEntries ends an entry above the next one and above any heading it
  // can see, so a start found below the first line is in code or a comment.
  const continuationStartLine = entry.startLine + 1
  const continuationLines = lines.slice(continuationStartLine, entry.endLine)
  const hiddenStartOffset = continuationLines.findIndex((lineText, offset) => {
    const startsEntry = Boolean(memoryEntryLineDate(lineText))
    return startsEntry || isHiddenSectionStart(continuationStartLine + offset)
  })

  if (hiddenStartOffset === -1) return undefined
  return continuationStartLine + hiddenStartOffset
}

/** Comma-joined H2 headings for error messages, so a caller can self-correct
 *  without a second lookup call. Unlike `formatHeadingList` in headings.ts,
 *  it lists every section, since a memory file typically holds only a few H2
 *  sections. */
export const listSectionHeadings = (sections: readonly ParsedSection[]): string => {
  const sectionHeadings = sections.map((section) => section.heading).join(", ")
  return sectionHeadings || "(none)"
}
