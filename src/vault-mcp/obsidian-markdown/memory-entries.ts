/** Defines the dated-bullet entry grammar of About Me/ memory files, and the
 * rule that keeps a file whose name ends in .md twice, such as
 * "Opinions.md.md", out of the memory listings and recall.
 *
 * Memory files record facts as dated bullets (`- **YYYY-MM-DD**: text…`) under
 * H2 topic sections. This module parses a file's body into individual entries so
 * consumers can work at entry granularity — the search index embeds each entry
 * for `vault_memory_recall` — where the heading parser stops at section
 * granularity and the chunker (chunker.ts) deliberately merges whole sections.
 *
 * Like the task-line grammar in tasks.ts, the entry grammar is a vault convention
 * rather than Obsidian-native syntax, but it lives here because its parser is a
 * pure lines→data transform composing the shared heading and fence/comment
 * machinery.
 */

import { parseHeadings } from "./headings.js"
import { findLineKinds } from "./lines.js"

// ── Types ───────────────────────────────────────────────────────

export type MemoryEntry = Readonly<{
  /** H2 heading text the entry sits under, verbatim (including any
   *  "(newest first)" suffix as written). */
  section: string
  /** The bullet's date in YYYY-MM-DD shape, exactly as written. Shape-only:
   *  a calendar-invalid date like "2026-13-45" is kept verbatim — entries
   *  exist only via hand edits or the validated write path, and dropping one
   *  would silently lose memory content. */
  date: string
  /** Raw entry markdown: the dated bullet line plus every continuation line
   *  (wrapped prose, sub-bullets, fenced code examples) up to the next entry,
   *  a deeper heading or the section's end, with trailing blank lines trimmed. */
  text: string
  /** 0-based document order across the whole file, spanning sections. */
  entryIndex: number
  /** 0-based index of the entry's H2 heading line in the lines parsed. Two
   *  H2s with the same text have different values, so a caller holding one
   *  resolved heading picks out exactly that section's entries. */
  sectionStartLine: number
  /** 0-based index of the dated bullet line. */
  startLine: number
  /** Exclusive end index: `text` is `lines.slice(startLine, endLine).join("\n")`. */
  endLine: number
}>

// ── Entry grammar ───────────────────────────────────────────────

/** Matches the first line of a dated memory entry (`- **YYYY-MM-DD**: …`) and
 *  captures the date. The bold date is the reliable anchor — entry text after
 *  the colon may contain its own `**bold**`. */
const ENTRY_START_PATTERN = /^- \*\*(\d{4}-\d{2}-\d{2})\*\*:/

/** The date of the memory entry the line opens, as written, or undefined
 *  when the line opens no entry. The date is checked for shape only. */
export const memoryEntryLineDate = (line: string): string | undefined => {
  return ENTRY_START_PATTERN.exec(line)?.[1]
}

/** True for a file name that ends in .md twice, in any letter case, such as
 *  "Opinions.md.md".
 *  - The memory tools add .md to a bare name and refuse a name that already
 *    ends in .md, so no memory tool can reach such a file, and the memory
 *    listings and recall leave it out instead of offering its name.
 *  - The memory store and the search index both apply this rule, so it lives
 *    here with the rest of the memory-file convention. */
export const isDoubledMarkdownFileName = (fileName: string): boolean => {
  return fileName.toLowerCase().endsWith(".md.md")
}

/** Matches any ATX heading line (H1–H6) per CommonMark §4.2: 0-3 leading
 *  spaces, hashes, then a space/tab separator or end of line (empty headings
 *  are valid). Inside an H2 section's body this can only be a deeper heading
 *  (H3+) — parseHeadings ends the body at the next H1/H2 — and a sub-heading
 *  starts new content, so it closes the open entry rather than being absorbed
 *  as continuation text. */
const HEADING_LINE_PATTERN = /^ {0,3}#{1,6}(?:[ \t]|$)/

// ── Parser ──────────────────────────────────────────────────────

/** The entry whose end a walk over a section's body has not reached yet. */
type OpenEntry = Pick<MemoryEntry, "date" | "startLine">

/** Closes an open entry into a MemoryEntry. `nextContentLine` is the line of
 *  the next entry, deeper heading or section end. The blank lines above it are
 *  trimmed (the gap before the next entry belongs to neither). The first line
 *  is the dated bullet, so at least that line is kept. */
const closeEntry = (params: {
  lines: readonly string[]
  openEntry: OpenEntry
  nextContentLine: number
  section: Readonly<{ text: string; startLine: number }>
  entryIndex: number
}): MemoryEntry => {
  const { lines, openEntry, nextContentLine, section, entryIndex } = params
  const { date, startLine } = openEntry
  const linesToNextContent = lines.slice(startLine, nextContentLine)
  const lastContentIndex = linesToNextContent.findLastIndex((line) => line.trim() !== "")
  const endLine = startLine + lastContentIndex + 1

  return {
    section: section.text,
    date,
    text: lines.slice(startLine, endLine).join("\n"),
    entryIndex,
    sectionStartLine: section.startLine,
    startLine,
    endLine,
  }
}

/**
 * Parses a memory file's body lines into dated entries, in document order.
 *
 * Takes body lines (frontmatter already stripped — same contract as
 * parseHeadings; use splitIntoLines on parsed note content). Only H2 sections
 * hold entries, per the memory-file grammar; an H3 nested inside an H2 stays
 * within the H2's body, so its entries are still captured and attributed to
 * the H2. Prose before a section's first entry (intro text, scope callouts)
 * belongs to no entry and is ignored; every line after an entry's bullet —
 * wrapped prose, sub-bullets, fenced code — is that entry's continuation
 * until the next entry starts, a deeper heading opens, or the section ends.
 *
 * Fence/comment awareness works one way by design: a line that *looks* like a
 * dated bullet inside a fenced code block or `%% %%` comment never starts an
 * entry, but code and comment lines inside an entry are absorbed verbatim —
 * entries legitimately contain code examples, and text is raw markdown.
 */
export const parseMemoryEntries = (lines: readonly string[]): MemoryEntry[] => {
  const h2Sections = parseHeadings(lines).filter((heading) => heading.level === 2)
  const lineKinds = findLineKinds(lines)

  const entries: MemoryEntry[] = []
  for (const section of h2Sections) {
    // The walk carries the entry being read from line to line.
    let openEntry: OpenEntry | null = null

    const bodyLines = lines.slice(section.bodyStartLine, section.bodyEndLine)

    for (const [bodyOffset, line] of bodyLines.entries()) {
      const lineIndex = section.bodyStartLine + bodyOffset

      // Inside code or a comment this line cannot START an entry, but it is
      // legitimate continuation content for one already open.
      if (lineKinds[lineIndex] !== "text") continue

      const entryDate = memoryEntryLineDate(line)
      const startsNewContent = Boolean(entryDate) || HEADING_LINE_PATTERN.test(line)

      // Continuation of the open entry, or pre-entry prose (ignored).
      if (!startsNewContent) continue

      if (openEntry) {
        entries.push(
          closeEntry({
            lines,
            openEntry,
            nextContentLine: lineIndex,
            section,
            entryIndex: entries.length,
          }),
        )
      }

      // A deeper heading (H3+) belongs to no entry.
      openEntry = entryDate ? { date: entryDate, startLine: lineIndex } : null
    }

    if (openEntry) {
      entries.push(
        closeEntry({
          lines,
          openEntry,
          nextContentLine: section.bodyEndLine,
          section,
          entryIndex: entries.length,
        }),
      )
    }
  }

  return entries
}
