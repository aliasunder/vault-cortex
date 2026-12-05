/** Moves/renames a note and rewrites every vault-wide link that resolves to it,
 *  mirroring Obsidian's built-in rename. Reuses the link grammar, parsing,
 *  destination encoding and resolution from ../obsidian-markdown/links.ts so
 *  the rewriter and indexer read links alike except around Templater
 *  expressions, which only the indexer blanks:
 *  - the indexer skips a link inside one;
 *  - the rewriter rewrites a link inside one only in the moved note and in a
 *    note that also links to the moved note outside one, because its backlink scan reads
 *    links as the indexer does.
 *
 *  How it comes together — building blocks first, orchestrator last:
 *    1. Target classification — decides IF a link needs rewriting and what form
 *       (basename, absolute, relative) the replacement should take.
 *    2. Body rewriting — walks each line, skipping code blocks and inline code,
 *       rewrites wikilinks and markdown links via the target classifier.
 *    3. Frontmatter rewriting — rewrites wikilinks inside frontmatter values
 *       (strings, arrays, nested objects). Markdown links are body-only.
 *    4. Whole-note rewriting — combines body + frontmatter into one call; returns
 *       null when nothing changed so the caller can skip the write. A Canvas
 *       source is rewritten as JSON instead: its text cards through the body
 *       rewriter, and file cards that open the moved note get its new path.
 *    5. Orchestration (moveNote) — verify backlinks via filesystem scan,
 *       preflight all rewrites, commit writes + delete original. Each
 *       attempt runs under a multi-file lock; the lock releases and
 *       reacquires when verification widens the source set. */

import type { Stats } from "node:fs"
import { readFile, mkdir, rename, unlink } from "node:fs/promises"
import { dirname, posix } from "node:path"
import {
  joinNoteKeepingBlock,
  parseNoteForRewrite,
  parseNoteSkippingUnreadableBlock,
  splitNoteKeepingBlock,
  stringifyNote,
  UnkeepableOpeningBlockError,
  UnsupportedPropertiesBlockError,
} from "../obsidian-markdown/frontmatter.js"
import {
  resolveStoredPath,
  resolveSafePath,
  resolveVaultRelativePath,
  isInsideProtectedFolderEntry,
  isProtectedPath,
  atomicWriteFile,
  atomicWriteFileExclusive,
  pruneEmptyParents,
} from "./vault-filesystem.js"
import { readVisibleStoredPath } from "./stored-path.js"
import { links } from "../obsidian-markdown/links.js"
import { replaceAllInBatches } from "../obsidian-markdown/batched-text.js"
import { classifyLines } from "../obsidian-markdown/lines.js"
import { extractCanvasLinks, rewriteCanvasLinks } from "../obsidian-markdown/canvas.js"
import { isCanvasPath } from "../obsidian-markdown/file-kinds.js"
import { withExclusiveMultiFileLock } from "../../utils/file-write-lock.js"
import { caseFoldPath } from "../../utils/case-fold-path.js"
import { mapWithConcurrency } from "../../utils/map-with-concurrency.js"
import { describeError } from "../../utils/describe-error.js"
import { fileExists, statOrNull } from "../../utils/fs.js"
import { assertPathHasExtension } from "../../utils/assert-path-has-extension.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import type { Logger } from "../../logger.js"

// ── Types ───────────────────────────────────────────────────────

/** Structured summary of a completed move. */
type MoveResult = {
  /** Vault-relative destination path the note now lives at. */
  moved_to: string
  /** Total number of individual link occurrences rewritten across all notes
   *  and Canvas files (backlink sources plus the moved note's own relative
   *  links). */
  links_updated: number
  /** Vault-relative paths of the other notes and Canvas files whose links were
   *  rewritten, sorted. Excludes the moved note itself (conveyed by moved_to). */
  updated_notes: string[]
  /** Number of now-empty source folders removed after the move. Always 0 unless
   *  pruneEmptyFolders was set. */
  pruned_empty_folders: number
}

/** Context for rewriting links in one note. Two notes are in play, named by
 *  link-graph direction: the "source" holds the link (its location is where
 *  relative links resolve from), the "target" is the note being moved. The
 *  source has an old/new path pair because when rewriting the moved note's own
 *  links, the source IS the moved note — its location changes, which shifts
 *  how its relative links resolve. For every other note, old === new. */
type RewriteContext = {
  oldSourcePath: string
  newSourcePath: string
  oldTargetPath: string
  newTargetPath: string
  allNotePaths: readonly string[]
  allNotePathsAfter: readonly string[]
  /** Every non-.md path in the vault. Assets never move (moveNote is
   *  .md-only), so unlike the note lists there is no "after" variant. */
  allAssetPaths: readonly string[]
}

/** Which of Obsidian's link forms a raw target used to resolve, so the
 *  replacement can be written back in the same style.
 *  The absolute form starts at the vault root without a leading slash. */
type LinkForm = "basename" | "absolute" | "relative"

/** Which link grammar a replacement is written back into. Markdown links
 *  carry their extension ([text](Note.md), ![alt](photo.png)); wikilinks to
 *  notes drop it ([[Note]]). */
type LinkGrammar = "wikilink" | "markdown"

// ── Target classification + construction ────────────────────────

/** Determines which link form (basename, absolute, relative) was used, so the
 *  replacement can be written back in the same style. */
const classifyLinkForm = (params: {
  rawTarget: string
  sourcePath: string
  resolvedTarget: string
}): LinkForm => {
  const { rawTarget, sourcePath, resolvedTarget } = params

  // Links resolve whatever their letter case, so the form is read with case
  // folded, final sigma included: [[folder/real]] for Folder/Real.md is a
  // path-form link, and its rewrite keeps the folder. All three folds share
  // lowercaseLinkName, because a capital Σ lowercases to ς before "/" and to σ
  // before ".md". For an asset link, the fold covers more letters than the
  // asset resolver does. That can only read a bare-name link as a path form,
  // which costs a longer rewrite, never a broken one.
  const foldedTarget = links.lowercaseLinkName(rawTarget)
  const foldedResolvedTarget = links.lowercaseLinkName(resolvedTarget)

  // The resolved path carries the file's real extension — ".md" for notes,
  // the asset's own otherwise — so one rule covers both kinds (a stem-form
  // asset link gets its extension appended, exactly like an extensionless
  // wikilink to a note). An extensionless file gives "", which every target
  // ends with, so nothing is appended.
  const extension = posix.extname(foldedResolvedTarget)
  const targetWithExtension = foldedTarget.endsWith(extension)
    ? foldedTarget
    : `${foldedTarget}${extension}`

  if (targetWithExtension === foldedResolvedTarget) return "absolute"

  const foldedSourceFolder = links.lowercaseLinkName(posix.dirname(sourcePath))

  if (posix.join(foldedSourceFolder, targetWithExtension) === foldedResolvedTarget) {
    return "relative"
  }
  return "basename"
}

/** Whether `[[target]]` stores exactly this target, as links.extractFromBody
 *  reads a body line. */
const wikilinkReadsBackAs = (target: string): boolean => {
  const storedTargets = links.extractFromBody(`[[${target}]]`)
  return storedTargets.length === 1 && storedTargets[0] === target
}

/** Builds a replacement target that resolves to desiredTarget from the new
 *  source location, or returns null when none of these spellings does. It
 *  returns the first that both reads back in the link's own text (readsBack)
 *  and resolves there:
 *  1. the original link form, basename or relative;
 *  2. the vault-absolute path, in the extension state keepExtension asks
 *     for: true keeps desiredTarget's extension (the original link carried
 *     it), false strips it back to the stem/extensionless form;
 *  3. for a wikilink, the vault-absolute path with desiredTarget's extension,
 *     since a note named like a file (`B.md` beside `B.png`) takes the
 *     extensionless spelling. A markdown link always keeps its extension
 *     state, so it gets no third spelling.
 *
 *  - A note named like the file with its extension (`B.png.md`) takes every
 *    spelling, so the link is left as written.
 *  - writesRelativeStart puts "./" before a relative replacement that does
 *    not climb with "../".
 *  - The replacement takes desiredTarget's letter case, not the link's. */
const buildReplacementTarget = (params: {
  form: LinkForm
  grammar: LinkGrammar
  desiredTarget: string
  newSourcePath: string
  keepExtension: boolean
  writesRelativeStart: boolean
  resolveFromNewSource: (candidate: string) => string | null
  readsBack: (candidate: string) => boolean
}): string | null => {
  const {
    form,
    grammar,
    desiredTarget,
    newSourcePath,
    keepExtension,
    writesRelativeStart,
    resolveFromNewSource,
    readsBack,
  } = params
  const absoluteForm = keepExtension ? desiredTarget : links.stripExtension(desiredTarget)

  const resolvesToDesired = (candidate: string): boolean => {
    return readsBack(candidate) && resolveFromNewSource(candidate) === desiredTarget
  }

  if (form === "basename") {
    const basename = posix.basename(absoluteForm)

    if (resolvesToDesired(basename)) return basename
  }

  if (form === "relative") {
    // The replacement climbs to the folder that holds the target and then
    // names it, so it always ends in the target's name: from `A/B/`,
    // `A/B.png`'s stem is `../B`, never the bare "" that names the folder.
    const folderFromSource = posix.relative(
      posix.dirname(newSourcePath),
      posix.dirname(absoluteForm),
    )
    const pathFromSource = posix.join(folderFromSource, posix.basename(absoluteForm))
    const addsRelativeStart = writesRelativeStart && !pathFromSource.startsWith("../")
    const relative = addsRelativeStart ? `./${pathFromSource}` : pathFromSource

    if (resolvesToDesired(relative)) return relative
  }

  const vaultAbsoluteSpellings =
    grammar === "wikilink" ? [absoluteForm, desiredTarget] : [absoluteForm]
  return vaultAbsoluteSpellings.find(resolvesToDesired) ?? null
}

/** Returns the replacement target for one link, or null to leave it unchanged.
 *  Null when unresolved, still pointing at the right file, not affected, or
 *  when no spelling reaches the target from the new location. A target
 *  matching both a note and an asset resolves to the note. An asset target
 *  never follows the move; its link breaks only when the source note moves or
 *  the moved note's new name takes the link's spelling. */
const rewriteTarget = (params: RewriteLinkParams, context: RewriteContext): string | null => {
  const { rawTarget, originalExtension, grammar, readsBack } = params

  const resolvedTargetBefore = links.resolveNoteOrAsset({
    target: rawTarget,
    allPaths: context.allNotePaths,
    allAssetPaths: context.allAssetPaths,
    sourcePath: context.oldSourcePath,
  })

  if (resolvedTargetBefore === null) return null

  const { kind: targetKind, path: resolvedBefore } = resolvedTargetBefore

  // Follow the moved note to its new location; every other target (an
  // unmoved note, or an asset — assets never move) keeps its resolved path,
  // and the rewrite below only re-expresses how the link reaches it.
  const linksToMovedNote = targetKind === "note" && resolvedBefore === context.oldTargetPath
  const desiredTarget = linksToMovedNote ? context.newTargetPath : resolvedBefore

  // Resolves against the post-move vault from the source's new location —
  // shared by the "already resolves" check and the candidate verifier.
  const resolveFromNewSource = (candidate: string): string | null => {
    if (targetKind === "note") {
      return links.resolve({
        target: candidate,
        allPaths: context.allNotePathsAfter,
        sourcePath: context.newSourcePath,
      })
    }
    // A note wins over a file here as in the index, so a candidate such as a
    // bare `B` that also names a note `Z/B.md` does not count as reaching the
    // file.
    const resolvedAfterMove = links.resolveNoteOrAsset({
      target: candidate,
      allPaths: context.allNotePathsAfter,
      allAssetPaths: context.allAssetPaths,
      sourcePath: context.newSourcePath,
    })
    return resolvedAfterMove?.path ?? null
  }

  // A link that already resolves correctly from the new location is left
  // alone. When the move changes the note's file name, even only in letter
  // case, a link to it qualifies only when it matches in its own letter case.
  // After a rename from Foo.md to foo.md, [[Foo]] still reaches foo.md with
  // case folded, yet it is rewritten to [[foo]]. A move that keeps the file
  // name leaves [[real]] alone while it still reaches the note, as Obsidian
  // does on a folder move.
  const fileNameChanges =
    posix.basename(context.oldTargetPath) !== posix.basename(context.newTargetPath)
  const resolvedAfter =
    linksToMovedNote && fileNameChanges
      ? links.resolveInExactCase({
          target: rawTarget,
          allPaths: context.allNotePathsAfter,
          sourcePath: context.newSourcePath,
        })
      : resolveFromNewSource(rawTarget)

  if (resolvedAfter === desiredTarget) return null

  // The replacement keeps the original link's extension state. The extension
  // is kept only when the original carried the resolved file's real
  // extension, in any letter case, since ![[Photo.PNG]] resolves to
  // photo.png. As a result:
  // - a markdown link keeps its extension state, with or without one;
  // - a wikilink to a note and a stem-form asset link stay extensionless,
  //   except a wikilink whose extensionless spelling does not reach its
  //   target, which buildReplacementTarget writes with the extension.
  const grammarWritesExtension = targetKind === "asset" || grammar === "markdown"
  const carriesResolvedExtension =
    originalExtension.toLowerCase() === posix.extname(desiredTarget).toLowerCase()
  const keepExtension = grammarWritesExtension && carriesResolvedExtension

  // A markdown link that starts with "./" or "../" keeps a relative start.
  // Without one, Obsidian reads a link holding a ":", such as a ":" in its
  // heading, as a URL.
  const writesRelativeStart =
    grammar === "markdown" && (rawTarget.startsWith("./") || rawTarget.startsWith("../"))

  return buildReplacementTarget({
    grammar,
    form: classifyLinkForm({
      rawTarget,
      sourcePath: context.oldSourcePath,
      resolvedTarget: resolvedBefore,
    }),
    desiredTarget,
    newSourcePath: context.newSourcePath,
    keepExtension,
    writesRelativeStart,
    resolveFromNewSource,
    readsBack,
  })
}

// ── Body rewriting ──────────────────────────────────────────────

type LinkEdit = { start: number; end: number; replacement: string }

type LinkMatch = ReturnType<typeof links.matchLinksInLine>[number]

/** Takes a raw link target (with its original extension state and grammar) and
 *  returns its replacement, or null to leave the link unchanged. readsBack
 *  says whether a spelling, written into the link's own text, reads back as
 *  that spelling. Created by binding rewriteTarget to a context. */
type RewriteLink = (params: RewriteLinkParams) => string | null

type RewriteLinkParams = {
  rawTarget: string
  originalExtension: string
  grammar: LinkGrammar
  readsBack: (candidate: string) => boolean
}

/** Splices link replacements into text in start order. Shared by body-line and
 *  frontmatter-string rewriting. */
const applyLinkEdits = (text: string, edits: LinkEdit[]): string => {
  if (edits.length === 0) return text
  const orderedEdits = edits.toSorted((left, right) => left.start - right.start)

  // Splice replacements left-to-right; the cursor state is sequential, so a
  // plain loop.
  let result = ""
  let cursor = 0
  for (const edit of orderedEdits) {
    result += text.slice(cursor, edit.start) + edit.replacement
    cursor = edit.end
  }
  return result + text.slice(cursor)
}

/** Rewrites one matched wikilink, preserving the embed marker, heading, and
 *  alias; null when the target is empty or needs no change. */
const rewriteWikilinkText = (linkText: string, rewriteLink: RewriteLink): string | null => {
  const parts = links.splitWikilink(linkText)

  if (!parts) return null
  const rawTarget = parts.target.trim()

  // An empty target (`[[ ]]`, `[[ #h]]`) names no note, and the index skips
  // it. Resolved from the moved note's folder, it would match a file named
  // like that folder (`A/B.png` beside `A/B/`) and become a link to it.
  if (!rawTarget) return null
  const newTarget = rewriteLink({
    rawTarget,
    originalExtension: posix.extname(rawTarget),
    grammar: "wikilink",
    readsBack: wikilinkReadsBackAs,
  })

  if (newTarget === null) return null
  return `${parts.embed}[[${newTarget}${parts.heading}${parts.alias}]]`
}

/** A destination to write in place of a markdown link's target and heading,
 *  and the suffix the link must then read back with. */
type DestinationCandidate = { destination: string; suffix: string }

/** Whether `linkText` is one whole markdown link with this target, heading
 *  and suffix, read as links.extractFromBody reads it. */
const readsBackAs = (
  linkText: string,
  expected: { target: string; heading: string; suffix: string },
): boolean => {
  const parts = links.splitMarkdownLink(linkText)

  if (!parts) return false
  return (
    parts.storedTarget === expected.target &&
    parts.heading === expected.heading &&
    parts.suffix === expected.suffix
  )
}

/** Rewrites one matched markdown link's destination, keeping the link text,
 *  the heading, the title and the original extension state. Returns the edit
 *  with offsets in the link, or null when the target needs no change or no
 *  candidate reads back as the new target:
 *  - a bare destination that does not read back is tried in angle brackets,
 *    which keep a heading's `)` and an embed's undecoded text;
 *  - the edit covers only the target and heading, so the link text and the
 *    title stay byte for byte. Spaces between the target and the heading go
 *    with the old target, and every other space stays. */
const rewriteMarkdownDestination = (params: {
  linkText: string
  rewriteLink: RewriteLink
}): LinkEdit | null => {
  const { linkText, rewriteLink } = params
  const parts = links.splitMarkdownLink(linkText)

  if (!parts) return null

  const targetStart = parts.prefix.length
  const headingEnd = targetStart + parts.writtenTarget.length + parts.heading.length

  // The destination this link would write for a target, in its own form or
  // in angle brackets, or undefined when neither reads back as the target.
  const findWrittenDestination = (target: string): DestinationCandidate | undefined => {
    const sameForm = {
      destination: `${links.encodeMarkdownDestination(target, parts.destinationForm)}${parts.heading}`,
      suffix: parts.suffix,
    }
    const angleForm = {
      destination: `<${links.encodeMarkdownDestination(target, "angle")}${parts.heading}>`,
      suffix: `>${parts.suffix}`,
    }
    const candidates: DestinationCandidate[] =
      parts.destinationForm === "bare" ? [sameForm, angleForm] : [sameForm]
    return candidates.find(({ destination, suffix }) => {
      const candidateLink = `${linkText.slice(0, targetStart)}${destination}${linkText.slice(headingEnd)}`
      return readsBackAs(candidateLink, { target, heading: parts.heading, suffix })
    })
  }

  // The link resolves by its target as Obsidian stores it, not as written,
  // and its extension comes from that target too, since percent-encoding can
  // hide the dot (photo%2Epng) or span the extension (photo.p%6Eg). Each
  // spelling the rewrite tries must read back, so one that cannot (a name
  // with a leading space, which Obsidian trims) falls through to the next.
  const newTarget = rewriteLink({
    rawTarget: parts.storedTarget,
    originalExtension: posix.extname(parts.storedTarget),
    grammar: "markdown",
    readsBack: (candidate) => Boolean(findWrittenDestination(candidate)),
  })

  if (newTarget === null) return null
  const written = findWrittenDestination(newTarget)

  // rewriteLink returns only a spelling its readsBack accepted.
  if (!written) throw new Error("rewriteLink returned a spelling no destination carries")
  return { start: targetStart, end: headingEnd, replacement: written.destination }
}

/** The edits one matched link needs, offset into its line: none, or one. */
const rewriteLinkMatch = (params: {
  linkMatch: LinkMatch
  rewriteLink: RewriteLink
}): LinkEdit[] => {
  const { linkMatch, rewriteLink } = params

  if (linkMatch.kind === "wikilink") {
    const replacement = rewriteWikilinkText(linkMatch.text, rewriteLink)

    if (replacement === null) return []
    return [{ start: linkMatch.start, end: linkMatch.end, replacement }]
  }

  const destinationEdit = rewriteMarkdownDestination({ linkText: linkMatch.text, rewriteLink })

  if (!destinationEdit) return []
  return [
    {
      start: linkMatch.start + destinationEdit.start,
      end: linkMatch.start + destinationEdit.end,
      replacement: destinationEdit.replacement,
    },
  ]
}

/** Rewrites link targets in a single body line, skipping links inside
 *  inline-code spans. */
const rewriteBodyLine = (
  line: string,
  rewriteLink: RewriteLink,
): { line: string; linksRewritten: number } => {
  // Links are found outside inline code, as links.extractFromBody finds them,
  // so a link opener inside a code span cannot swallow a link after it.
  const edits = links
    .matchLinksInLine(line)
    .flatMap((linkMatch) => rewriteLinkMatch({ linkMatch, rewriteLink }))
  return { line: applyLinkEdits(line, edits), linksRewritten: edits.length }
}

/** Rewrites every link in a note body, skipping fenced code blocks. */
const rewriteBody = (
  body: string,
  rewriteLink: RewriteLink,
): { body: string; linksRewritten: number } => {
  // Code lines (fence delimiters and fenced content) pass through verbatim;
  // classifyLines from obsidian-markdown/lines.ts owns the fence state machine.
  // The tally runs over a sequential line walk, so use a plain loop with mutable counters.
  let linksRewritten = 0
  const outputLines: string[] = []

  for (const { text, inCode } of classifyLines(body)) {
    if (inCode) {
      outputLines.push(text)
      continue
    }
    const rewrite = rewriteBodyLine(text, rewriteLink)
    outputLines.push(rewrite.line)
    linksRewritten += rewrite.linksRewritten
  }

  return { body: outputLines.join("\n"), linksRewritten }
}

// ── Frontmatter rewriting ───────────────────────────────────────

type FrontmatterRewrite = { value: unknown; linksRewritten: number }

/** Total links rewritten across a set of child results. */
const totalLinksRewritten = (rewrites: ReadonlyArray<FrontmatterRewrite>): number => {
  return rewrites.reduce((runningTotal, child) => runningTotal + child.linksRewritten, 0)
}

/** Rewrites wikilinks inside a frontmatter value, recursing into arrays and
 *  objects. Markdown links are body-only and left untouched. */
const rewriteFrontmatterValue = (value: unknown, rewriteLink: RewriteLink): FrontmatterRewrite => {
  if (typeof value === "string") {
    // Frontmatter has no code fences/spans, so every wikilink match is live.
    const edits = links.matchWikilinks(value).flatMap((linkMatch) => {
      const replacement = rewriteWikilinkText(linkMatch.text, rewriteLink)

      if (replacement === null) return []
      return [{ start: linkMatch.start, end: linkMatch.end, replacement }]
    })
    return { value: applyLinkEdits(value, edits), linksRewritten: edits.length }
  }

  if (Array.isArray(value)) {
    const rewrittenItems = value.map((item) => rewriteFrontmatterValue(item, rewriteLink))
    return {
      value: rewrittenItems.map((item) => item.value),
      linksRewritten: totalLinksRewritten(rewrittenItems),
    }
  }

  if (value !== null && typeof value === "object") {
    const rewrittenEntries = Object.entries(value).map(([key, nestedValue]) => ({
      key,
      result: rewriteFrontmatterValue(nestedValue, rewriteLink),
    }))
    return {
      value: Object.fromEntries(rewrittenEntries.map(({ key, result }) => [key, result.value])),
      linksRewritten: totalLinksRewritten(rewrittenEntries.map(({ result }) => result)),
    }
  }

  return { value, linksRewritten: 0 }
}

// ── Whole-note rewriting ────────────────────────────────────────

/** Rewrites all links (body + frontmatter) in a note's raw content. Returns the
 *  serialized note only when something changed, so callers can skip no-op writes.
 *  - No link inside the properties block changes: the block goes back as written.
 *  - A block that is not valid YAML reads as no properties, as Obsidian's
 *    metadata cache reads it, so its links stay as they are and it goes back
 *    as written.
 *  - A link inside the block changes: the block is rewritten from its values.
 *  In every case the block gets LF line breaks and the body keeps its own, so
 *  a CRLF note comes back with mixed line endings. */
const rewriteNoteContent = (
  rawContent: string,
  rewriteLink: RewriteLink,
): { content: string; linksRewritten: number } | null => {
  const parsed = parseNoteSkippingUnreadableBlock(rawContent)
  const frontmatter: Record<string, unknown> = parsed.data

  const bodyResult = rewriteBody(parsed.content, rewriteLink)
  const frontmatterResult = rewriteFrontmatterValue(frontmatter, rewriteLink)
  const linksRewritten = bodyResult.linksRewritten + frontmatterResult.linksRewritten

  if (linksRewritten === 0) return null

  if (frontmatterResult.linksRewritten === 0) {
    const { textBeforeBody } = splitNoteKeepingBlock(rawContent)
    return {
      content: joinNoteKeepingBlock({ textBeforeBody, body: bodyResult.body }),
      linksRewritten,
    }
  }

  // Called only for the error it throws on a value with an explicit YAML tag,
  // which stringifyNote below would drop. Its other refusals cannot fire here:
  // a link inside the block changed, so the block reads as key-value
  // properties, and an unreadable, list or single-value block reads as none,
  // which returned above.
  parseNoteForRewrite(rawContent)

  const rewrittenData = frontmatterResult.value

  if (typeof rewrittenData !== "object" || rewrittenData === null) {
    throw new Error("rewriteFrontmatterValue returned non-object after rewriting links")
  }
  const content = stringifyNote(bodyResult.body, rewrittenData)
  return { content, linksRewritten }
}

/** Rewrites the links in a Canvas source: text cards through the body
 *  rewriter, file cards through rewriteFilePath. Returns null when nothing
 *  changed. */
const rewriteCanvasContent = (params: {
  rawContent: string
  rewriteLink: RewriteLink
  rewriteFilePath: (filePath: string) => string | null
}): { content: string; linksRewritten: number } | null => {
  return rewriteCanvasLinks({
    canvasJson: params.rawContent,
    rewriteCardText: (text) => {
      const { body, linksRewritten } = rewriteBody(text, params.rewriteLink)
      return { text: body, linksRewritten }
    },
    rewriteFilePath: params.rewriteFilePath,
  })
}

/** The error a move aborts with when a note or Canvas it must rewrite cannot be
 *  planned. The message says which step failed:
 *  - "could not read": any failure that is not a properties-block refusal.
 *  - "could not rewrite": a link inside a block the rewrite would lose, or a
 *    rewrite that would leave `---` lines at the top of the note.
 *
 *  A properties-block refusal keeps its class (and kind), so the tool
 *  boundary still adds how to fix it. */
const buildMoveAbortError = (params: { subject: string; error: unknown }): Error => {
  const { subject, error } = params

  if (error instanceof UnkeepableOpeningBlockError) {
    return new UnkeepableOpeningBlockError(
      `move aborted: could not rewrite ${subject}: ${error.message}. Nothing was written.`,
      { cause: error },
    )
  }
  // The message names the rewrite: a refusal here always comes from rewriting
  // a link inside a readable block, because an unreadable block reads as no
  // properties and never refuses
  if (error instanceof UnsupportedPropertiesBlockError) {
    return new UnsupportedPropertiesBlockError({
      message: `move aborted: could not rewrite ${subject}: ${error.message}. Nothing was written.`,
      kind: error.kind,
      cause: error,
    })
  }
  return new Error(`move aborted: could not read ${subject}. Nothing was written.`, {
    cause: error,
  })
}

// ── Orchestration ───────────────────────────────────────────────

/** True when two stats describe one file. ino is the file's identity on disk,
 *  independent of its name; dev is the filesystem it lives on.
 *  - Both must match: inode numbers repeat across filesystems, so ino alone
 *    can name two different files.
 *  - Some mounts report inode 0 for every file, so an inode of 0 matches
 *    nothing, as in stored-path.ts's isSameEntry. That rule compares the
 *    entries a path opens; this one compares the files they lead to, following
 *    symlinks, because a move asks whether two spellings open one note. */
const isSameFile = (statsA: Stats, statsB: Stats): boolean => {
  const sharesNonzeroInode = statsA.ino === statsB.ino && statsA.ino !== 0
  return sharesNonzeroInode && statsA.dev === statsB.dev
}

/** The filesystem listing's spelling for a path it does not contain verbatim.
 *
 *  - Why: rewrite planning and the vault-wide scan key on
 *    the listing's on-disk spelling, so a case-aliased input (one file, two
 *    spellings on a case-insensitive filesystem) would silently miss every
 *    backlink.
 *  - Guard: the input and the listed spelling must name the same file
 *    (inode comparison), so on a case-sensitive filesystem a distinct
 *    case-variant sibling is never substituted for the requested note.
 *  - No match: the input passes through unchanged and the move fails
 *    cleanly at its not-found check. */
const listedSpellingForAliasedPath = async (params: {
  vaultPath: string
  path: string
  allNotePaths: readonly string[]
}): Promise<string> => {
  const inputStats = await statOrNull(resolveSafePath(params.vaultPath, params.path))

  if (!inputStats) return params.path

  const foldedPath = caseFoldPath(params.path)
  const listedSpelling = params.allNotePaths.find(
    (notePath) => caseFoldPath(notePath) === foldedPath,
  )

  if (!listedSpelling) return params.path

  const listedStats = await statOrNull(resolveStoredPath(params.vaultPath, listedSpelling))
  const namesSameFile = listedStats !== null && isSameFile(listedStats, inputStats)
  return namesSameFile ? listedSpelling : params.path
}

/** True when both spellings resolve to one existing file (inode equality) —
 *  a case-variant pair on a case-insensitive filesystem. */
const namesSameFileOnDisk = async (params: {
  vaultPath: string
  pathA: string
  pathB: string
}): Promise<boolean> => {
  const [statsA, statsB] = await Promise.all([
    statOrNull(resolveSafePath(params.vaultPath, params.pathA)),
    statOrNull(resolveSafePath(params.vaultPath, params.pathB)),
  ])
  return statsA !== null && statsB !== null && isSameFile(statsA, statsB)
}

/** Refuses a move whose source or destination opens a hidden entry or one
 *  inside a protected folder, judged by the entries the paths open. moveNote's
 *  checks on the canonical spellings run first; a mount can open a guarded
 *  entry under a spelling they pass. The protected-folder errors quote the
 *  canonical paths. */
const assertMoveOpensNoGuardedEntry = async (params: {
  vaultPath: string
  oldFullPath: string
  canonicalOldPath: string
  newFullPath: string
  canonicalNewPath: string
  protectedPaths: readonly string[]
}): Promise<void> => {
  const { vaultPath, protectedPaths } = params
  const oldStoredPath = await readVisibleStoredPath({ vaultPath, fullPath: params.oldFullPath })
  const newStoredPath = await readVisibleStoredPath({ vaultPath, fullPath: params.newFullPath })
  const sourceIsProtected = await isInsideProtectedFolderEntry({
    vaultPath,
    storedPath: oldStoredPath,
    protectedPaths,
  })

  if (sourceIsProtected) {
    throw new Error(`cannot move protected path "${params.canonicalOldPath}"`)
  }

  const destinationIsProtected = await isInsideProtectedFolderEntry({
    vaultPath,
    storedPath: newStoredPath,
    protectedPaths,
  })

  if (destinationIsProtected) {
    throw new Error(`cannot move into protected path "${params.canonicalNewPath}"`)
  }
}

/** Puts the moved note at its destination, with its links rewritten.
 *  - A case-only rename: both spellings name one file, so rename changes the
 *    casing atomically and the rewritten content (when any links changed)
 *    overwrites in place. The exclusive write would collide with the source,
 *    so this branch replaces it.
 *  - Every other move: an exclusive write, so a destination that appeared
 *    since the collision check is never replaced.
 *  Throws the move's own errors; nothing is written when it throws before the
 *  rename or the exclusive write lands. */
const commitDestination = async (
  params: {
    oldFullPath: string
    newFullPath: string
    oldPath: string
    newPath: string
    movedContent: string
    movedLinksRewritten: number
    isCaseOnlyRename: boolean
    hardLinksSupported: boolean
  },
  logger: Logger,
): Promise<void> => {
  const { oldFullPath, newFullPath, oldPath, newPath, movedContent } = params
  await mkdir(dirname(newFullPath), { recursive: true })

  if (!params.isCaseOnlyRename) {
    try {
      await atomicWriteFileExclusive(
        {
          filePath: newFullPath,
          content: movedContent,
          hardLinksSupported: params.hardLinksSupported,
        },
        logger,
      )
    } catch (error) {
      if (isErrnoException(error, "EEXIST")) {
        throw new Error(`destination exists: "${newPath}"`, {
          cause: error,
        })
      }
      logger.error("note move aborted: could not write the note to its new path", {
        from: oldPath,
        to: newPath,
        error: describeError(error),
      })
      throw new Error(`move aborted: could not write to "${newPath}". Nothing was written.`, {
        cause: error,
      })
    }
    return
  }

  try {
    await rename(oldFullPath, newFullPath)
  } catch (error) {
    logger.error("note move aborted: could not rename the note's casing", {
      from: oldPath,
      to: newPath,
      error: describeError(error),
    })
    throw new Error(`move aborted: could not rename to "${newPath}". Nothing was written.`, {
      cause: error,
    })
  }

  if (params.movedLinksRewritten === 0) return
  try {
    await atomicWriteFile({ filePath: newFullPath, content: movedContent }, logger)
  } catch (error) {
    logger.error("note move failed while rewriting the renamed note's links", {
      from: oldPath,
      to: newPath,
      error: describeError(error),
    })
    throw new Error(
      `move incomplete: renamed to "${newPath}" but its own links still use the old casing. Edit the note to update them.`,
      { cause: error },
    )
  }
}

/** Caps concurrent file handles during rewriting and filesystem scanning. */
const REWRITE_CONCURRENCY = 10

/** Max retries when the filesystem scan discovers backlink sources the index
 *  missed — each retry expands the lock set and re-verifies. */
const MAX_BACKLINK_VERIFY_RETRIES = 3

/** The links a file holds:
 *  - linkTargets: a note's body and frontmatter links, or the links typed in
 *    a Canvas's text cards, each resolved like a link;
 *  - fileCardPaths: a Canvas's file cards, each an exact vault path. */
const extractLinks = (params: {
  path: string
  content: string
}): { linkTargets: string[]; fileCardPaths: string[] } => {
  if (isCanvasPath(params.path)) {
    const { fileCardPaths, textCardLinks } = extractCanvasLinks(params.content)
    return { linkTargets: textCardLinks, fileCardPaths }
  }

  // A note whose block is not valid YAML still links from its body, as the
  // index and Obsidian's metadata cache read it
  const parsed = parseNoteSkippingUnreadableBlock(params.content)
  const frontmatter: Record<string, unknown> = parsed.data
  return { linkTargets: links.extractAll(parsed.content, frontmatter), fileCardPaths: [] }
}

/** Every lowercased spelling a link to a note named `targetStem` can take in a
 *  note's or Canvas's text, for a substring pre-filter before the full parse.
 *  A link that percent-encodes, escapes or references the name's characters
 *  holds the plain stem in the decoded view someSearchableViewHolds tries,
 *  except an embed with a malformed escape, which Obsidian stores with its
 *  percent text undecoded. */
const listLowercaseStemSpellings = (targetStem: string): string[] => {
  // Pre-filter stems are lowercased so a case-mismatched link is never
  // skipped before the resolver runs. The fold matches a stem to a link that
  // writes the name before ".md", where a capital sigma ending the name
  // lowercases to σ rather than ς.
  const lowercaseStem = links.lowercaseLinkName(targetStem)
  // A Canvas stores its links inside JSON strings, which escape `"` and `\`.
  // JSON.stringify applies that escaping; the slice drops the quotes it adds
  // around the string.
  const jsonEscapedStem = JSON.stringify(targetStem).slice(1, -1)
  const lowercaseJsonEscapedStem = links.lowercaseLinkName(jsonEscapedStem)
  // Some JSON writers (Python's json.dump by default) escape each non-ASCII
  // UTF-16 unit, writing "Café" as "Caf\u00e9" and an emoji as two escapes;
  // the regex has no u flag, so it matches those units one at a time. Escape
  // before lowercasing, because an escape keeps the letter's case:
  // É's escape is \u00c9.
  const nonAsciiCodeUnit = /[\u0080-\uffff]/g
  const lowercaseAsciiEscapedStem = jsonEscapedStem
    .replace(nonAsciiCodeUnit, (codeUnit) => {
      return `\\u${codeUnit.charCodeAt(0).toString(16).padStart(4, "0")}`
    })
    .toLowerCase()

  return [lowercaseStem, lowercaseJsonEscapedStem, lowercaseAsciiEscapedStem]
}

/** An escape in a JSON string that a link's target can hold: an escaped quote
 *  or backslash, or a `\u` escape of one UTF-16 code unit, which some JSON
 *  writers use for `&` (Go) or for every non-ASCII character (Python's
 *  json.dump). Global — use only through replaceAllInBatches, which copies it. */
const JSON_STRING_ESCAPE = /\\(?:(?<escapedCharacter>["\\])|u(?<codeUnitHex>[0-9A-Fa-f]{4}))/g

/** The character a JSON_STRING_ESCAPE match stands for. */
const decodeJsonStringEscape = ({ groups }: RegExpExecArray): string => {
  if (groups?.escapedCharacter) return groups.escapedCharacter
  if (groups?.codeUnitHex) return String.fromCharCode(Number.parseInt(groups.codeUnitHex, 16))
  throw new Error("decodeJsonStringEscape takes a JSON_STRING_ESCAPE match")
}

/** Whether `holdsSpelling` accepts a view of a file's text a link's target
 *  spelling can appear in. The views are tried in this order, each built only
 *  when the ones before it fail, so a file found in an early view builds no
 *  later one:
 *  1. the text itself;
 *  2. for a Canvas, its JSON strings unescaped, the form in which a file
 *     card's path and a wikilink store a name (`Q\u0026A.md` reads as `Q&A.md`);
 *  3. that text decoded the way a stored markdown link reads it, so a text
 *     card's `a\_b.md` reads as `a_b.md`.
 *  A view identical to an earlier one is not tried again. */
const someSearchableViewHolds = (params: {
  path: string
  content: string
  holdsSpelling: (view: string) => boolean
}): boolean => {
  const { path, content, holdsSpelling } = params

  if (holdsSpelling(content)) return true
  const unescapedView = isCanvasPath(path)
    ? replaceAllInBatches({
        text: content,
        pattern: JSON_STRING_ESCAPE,
        replacement: decodeJsonStringEscape,
      })
    : content

  if (unescapedView !== content && holdsSpelling(unescapedView)) return true
  const decodedView = links.decodeLinkSpellings(unescapedView)

  return decodedView !== unescapedView && decodedView !== content && holdsSpelling(decodedView)
}

/** Scans vault notes and Canvas files for links to targetPath, returning the
 *  paths the caller didn't already know about, such as a note or Canvas saved
 *  since the index last read it. A link counts when it resolves to
 *  targetPath, and a Canvas file card only when it holds targetPath exactly.
 *  Pre-filters by basename substring before parsing. Read failures on
 *  individual files are logged and skipped. */
const discoverBacklinksFromFilesystem = async (
  params: {
    vaultPath: string
    targetPath: string
    allNotePaths: readonly string[]
    /** Read only to pick out the Canvas files to scan; links resolve against
     *  allNotePaths alone. */
    allAssetPaths: readonly string[]
    knownPaths: ReadonlySet<string>
  },
  logger: Logger,
): Promise<string[]> => {
  const lowercaseStemSpellings = listLowercaseStemSpellings(
    posix.basename(params.targetPath, ".md"),
  )
  // A view's final sigmas matter only to a spelling holding a sigma, so a
  // move of any other name lowercases each view without the fold.
  const foldsSigma = lowercaseStemSpellings.some((spelling) => spelling.includes("σ"))
  const holdsStemSpelling = (view: string): boolean => {
    const lowercaseView = foldsSigma ? links.lowercaseLinkName(view) : view.toLowerCase()
    return lowercaseStemSpellings.some((spelling) => lowercaseView.includes(spelling))
  }

  const candidatePaths = [...params.allNotePaths, ...params.allAssetPaths.filter(isCanvasPath)]
  // The target itself is never its own backlink source: moveNote rewrites the
  // moved note's own links separately.
  const isUnknownSource = (candidatePath: string): boolean => {
    return candidatePath !== params.targetPath && !params.knownPaths.has(candidatePath)
  }
  const pathsToScan = candidatePaths.filter(isUnknownSource)

  const scanResults = await mapWithConcurrency({
    items: pathsToScan,
    concurrency: REWRITE_CONCURRENCY,
    mapper: async (candidatePath): Promise<string | null> => {
      try {
        const fullPath = resolveStoredPath(params.vaultPath, candidatePath)
        const content = await readFile(fullPath, "utf8")
        // Skip files whose text can't contain a link — a cheap substring
        // pre-filter before the full parse below.
        const couldContainLink = someSearchableViewHolds({
          path: candidatePath,
          content,
          holdsSpelling: holdsStemSpelling,
        })

        if (!couldContainLink) return null

        // Parse and resolve in full to confirm the candidate actually links
        // to the target.
        const { linkTargets, fileCardPaths } = extractLinks({ path: candidatePath, content })
        const resolvesToMovedNote = (linkTarget: string): boolean => {
          return (
            links.resolve({
              target: linkTarget,
              allPaths: params.allNotePaths,
              sourcePath: candidatePath,
            }) === params.targetPath
          )
        }
        // Obsidian opens a file card by its exact path, so a card that names
        // the note any other way does not open it.
        const hasFileCardForTarget = fileCardPaths.includes(params.targetPath)
        const linksToTarget = hasFileCardForTarget || linkTargets.some(resolvesToMovedNote)
        return linksToTarget ? candidatePath : null
      } catch (error) {
        // Skipped rather than aborting the whole scan
        logger.warn("backlink scan: skipping a file that could not be read or parsed", {
          path: candidatePath,
          error: describeError(error),
        })
        return null
      }
    },
  })

  return scanResults.filter((sourcePath) => sourcePath !== null)
}

/** Moves a note and rewrites every link across the vault that resolves to it.
 *
 *  Three phases, each under an exclusive multi-file lock:
 *    1. Verify — filesystem scan confirms the backlink set is complete,
 *       catching sources the search index hasn't indexed yet.
 *    2. Preflight — reads all files and computes rewrites, aborting on any
 *       failure before touching the vault.
 *    3. Commit — writes the destination, updates backlink sources, deletes
 *       the original last (so a failure never loses data).
 *
 *  The lock covers every affected file (moved note, destination, backlink
 *  sources); the move rejects fail-fast when any of them already has a write
 *  in flight. If verification discovers sources the caller missed, the lock
 *  releases, the set expands, and the lock reacquires — capped at
 *  MAX_BACKLINK_VERIFY_RETRIES. */
const moveNote = async (
  params: {
    vaultPath: string
    oldPath: string
    newPath: string
    protectedPaths: readonly string[]
    backlinkSources: readonly string[]
    /** Every .md path in the vault — links.resolve checks against this to determine where links point. */
    allNotePaths: readonly string[]
    /** Every non-.md path in the vault — links.resolveAsset checks against
     *  this for asset targets (images, canvases, PDFs, …). */
    allAssetPaths: readonly string[]
    /** When set, remove any source folders the move leaves empty. */
    pruneEmptyFolders: boolean
    /** Windows-drive bind mount — write the destination via rename, not a hard
     *  link (unsupported across the Docker Desktop ↔ WSL2 bridge). */
    windowsBindMount: boolean
  },
  logger: Logger,
): Promise<MoveResult> => {
  const { vaultPath, protectedPaths, allNotePaths, allAssetPaths, pruneEmptyFolders } = params
  assertPathHasExtension(params.oldPath, ".md")
  assertPathHasExtension(params.newPath, ".md")
  // Canonicalize before every guard and comparison — an aliased spelling
  // (traversal, separator variant) must not evade the protected check or the
  // same-path comparison, and every downstream use (index queries, link
  // rewriting, reported paths) expects the canonical form. Absolute input
  // throws here.
  const canonicalOldPath = resolveVaultRelativePath({
    vaultPath,
    notePath: params.oldPath,
  })
  // The destination doesn't exist yet, so the file listing holds no other
  // spelling of it. This canonical form is final, unlike oldPath, which is
  // rebound below to the spelling allNotePaths lists for it.
  const newPath = resolveVaultRelativePath({
    vaultPath,
    notePath: params.newPath,
  })

  if (canonicalOldPath === newPath) {
    throw new Error("source and destination are the same path")
  }
  if (isProtectedPath({ path: canonicalOldPath, protectedPaths })) {
    throw new Error(`cannot move protected path "${canonicalOldPath}"`)
  }
  if (isProtectedPath({ path: newPath, protectedPaths })) {
    throw new Error(`cannot move into protected path "${newPath}"`)
  }

  // A case-variant pair may name one file on a case-insensitive filesystem —
  // the move is then a case-only rename of that file (Obsidian supports it),
  // and the commit renames in place instead of write-then-delete, because the
  // destination check would see the source and the trailing unlink would
  // delete the renamed file. Only this rare branch awaits before the lock;
  // ordinary moves keep the synchronous path to acquisition.
  const namesDifferOnlyByCase = caseFoldPath(canonicalOldPath) === caseFoldPath(newPath)
  const isCaseOnlyRename =
    namesDifferOnlyByCase &&
    (await namesSameFileOnDisk({
      vaultPath,
      pathA: canonicalOldPath,
      pathB: newPath,
    }))

  // The name checks above use the canonical spelling. File operations, and
  // the entry check inside the lock, open the source by the spelling
  // allNotePaths lists.
  // A listed path skips the await, so an ordinary move takes its file locks
  // before moveNote returns its promise. A write the caller starts right after
  // then finds the files locked instead of racing the move.
  const oldPath = allNotePaths.includes(canonicalOldPath)
    ? canonicalOldPath
    : await listedSpellingForAliasedPath({
        vaultPath,
        path: canonicalOldPath,
        allNotePaths,
      })

  const oldFullPath = resolveStoredPath(vaultPath, oldPath)
  const newFullPath = resolveSafePath(vaultPath, newPath)

  // ── Backlink verification + retry loop ──────────────────────────
  // The index-derived backlink set (from the tool handler) may be stale — a
  // note written moments ago might not be indexed yet. Under the lock, the
  // filesystem is scanned to verify completeness. If new sources are found,
  // the lock releases, the set expands, and the lock reacquires — capped at
  // MAX_BACKLINK_VERIFY_RETRIES.

  const backlinkSourcePaths = [...params.backlinkSources]
  // Counts the retries made so far, so it is 0 on the first pass and the scan
  // runs at most MAX_BACKLINK_VERIFY_RETRIES + 1 times. Mutable because the
  // loop below advances it.
  let attempt = 0

  while (true) {
    // Sources come from the search index and the filesystem scan, so each is a
    // name as the vault stores it; a "\" in one is part of the name.
    const resolvedBacklinkSources = backlinkSourcePaths.map((source) => {
      try {
        return { source, fullPath: resolveStoredPath(vaultPath, source) }
      } catch (error) {
        logger.error("note move aborted: could not resolve a backlink source path", {
          source,
          from: oldPath,
          to: newPath,
          error: describeError(error),
        })
        throw new Error(
          `move aborted: could not resolve backlink source "${source}". Nothing was written.`,
          {
            cause: error,
          },
        )
      }
    })
    // Dedupe by resolved path — duplicate or alias spellings of the same
    // file must not produce two rewrite plans (double writes, over-counted
    // links_updated). The moved note is excluded by resolved path too, so an
    // alias of old_path can't slip in as a backlink source and receive a
    // wrong-context rewrite.
    const backlinkSourcesByFullPath = new Map(
      resolvedBacklinkSources
        .filter((backlinkSource) => backlinkSource.fullPath !== oldFullPath)
        .map((backlinkSource) => [backlinkSource.fullPath, backlinkSource]),
    )
    const backlinkSources = [...backlinkSourcesByFullPath.values()]

    const lockPaths = [
      oldFullPath,
      newFullPath,
      ...backlinkSources.map((backlinkSource) => backlinkSource.fullPath),
    ]

    const lockResult:
      { retry: true; additionalSources: string[] } | { retry: false; result: MoveResult } =
      await withExclusiveMultiFileLock(lockPaths, async () => {
        await assertMoveOpensNoGuardedEntry({
          vaultPath,
          oldFullPath,
          canonicalOldPath,
          newFullPath,
          canonicalNewPath: newPath,
          protectedPaths,
        })

        // ── Filesystem verification: catch backlinks the index missed ──
        const knownPaths = new Set([
          newPath,
          ...backlinkSources.map((backlinkSource) => backlinkSource.source),
        ])
        const additionalSources = await discoverBacklinksFromFilesystem(
          { vaultPath, targetPath: oldPath, allNotePaths, allAssetPaths, knownPaths },
          logger,
        )

        if (additionalSources.length > 0) {
          logger.info("backlink verification discovered sources the index missed", {
            from: oldPath,
            to: newPath,
            additionalSources,
            attempt,
          })
          return { retry: true as const, additionalSources }
        }

        // ── All backlinks accounted for — proceed with the move ──

        if (!(await fileExists(oldFullPath))) {
          throw new Error(`note not found: "${oldPath}"`)
        }
        // A case-only rename's destination is the source itself, so the
        // collision check does not apply.
        if (!isCaseOnlyRename && (await fileExists(newFullPath))) {
          throw new Error(`destination exists: "${newPath}"`)
        }

        const allNotePathsAfter = allNotePaths.map((path) => (path === oldPath ? newPath : path))

        // Bind rewriteTarget to a context for one source note, producing a simple
        // callback. Backlink sources stay put (before === after); the moved note
        // shifts old → new.
        const rewriteLinkForSource = (sourceLocation: {
          before: string
          after: string
        }): RewriteLink => {
          const context: RewriteContext = {
            oldSourcePath: sourceLocation.before,
            newSourcePath: sourceLocation.after,
            oldTargetPath: oldPath,
            newTargetPath: newPath,
            allNotePaths,
            allNotePathsAfter,
            allAssetPaths,
          }
          return (rewriteParams) => rewriteTarget(rewriteParams, context)
        }

        // Obsidian opens a file card by its exact vault path, so only a card
        // holding oldPath opens the moved note; the backlink scan matches cards
        // the same way.
        const rewriteCanvasFilePath = (filePath: string): string | null => {
          return filePath === oldPath ? newPath : null
        }

        const rewriteBacklinkSource = ({
          source,
          rawContent,
        }: {
          source: string
          rawContent: string
        }): { content: string; linksRewritten: number } | null => {
          const rewriteLink = rewriteLinkForSource({ before: source, after: source })

          if (isCanvasPath(source)) {
            return rewriteCanvasContent({
              rawContent,
              rewriteLink,
              rewriteFilePath: rewriteCanvasFilePath,
            })
          }
          return rewriteNoteContent(rawContent, rewriteLink)
        }

        // ── Preflight: read every file and compute its rewrite, mutating nothing. ──

        // Rewrite the moved note's self-links and source-relative links so they still
        // resolve from the new folder. A read failure aborts before any write.
        const planMovedNote = async (): Promise<{
          content: string
          linksRewritten: number
        }> => {
          try {
            const rawContent = await readFile(oldFullPath, "utf8")
            const rewrite = rewriteNoteContent(
              rawContent,
              rewriteLinkForSource({ before: oldPath, after: newPath }),
            )
            return {
              content: rewrite?.content ?? rawContent,
              linksRewritten: rewrite?.linksRewritten ?? 0,
            }
          } catch (error) {
            logger.error("note move aborted: could not read/plan the note being moved", {
              from: oldPath,
              to: newPath,
              error: describeError(error),
            })
            throw buildMoveAbortError({ subject: `"${oldPath}"`, error })
          }
        }
        const { content: movedContent, linksRewritten: movedLinksRewritten } = await planMovedNote()

        const plannedRewrites = (
          await mapWithConcurrency({
            items: backlinkSources,
            concurrency: REWRITE_CONCURRENCY,
            mapper: async ({ source, fullPath }) => {
              try {
                const rawContent = await readFile(fullPath, "utf8")
                const rewrite = rewriteBacklinkSource({ source, rawContent })
                return rewrite === null
                  ? null
                  : {
                      source,
                      fullPath,
                      content: rewrite.content,
                      linksRewritten: rewrite.linksRewritten,
                    }
              } catch (error) {
                logger.error("note move aborted: could not read/plan a backlink source", {
                  source,
                  from: oldPath,
                  to: newPath,
                  error: describeError(error),
                })
                throw buildMoveAbortError({ subject: `backlink source "${source}"`, error })
              }
            },
          })
        ).filter((planned) => planned !== null)

        // ── Commit: all reads succeeded — write destination, update sources, delete original last. ──

        await commitDestination(
          {
            oldFullPath,
            newFullPath,
            oldPath,
            newPath,
            movedContent,
            movedLinksRewritten,
            isCaseOnlyRename,
            hardLinksSupported: !params.windowsBindMount,
          },
          logger,
        )

        // Mutable so a mid-commit failure can report how far the writes got.
        // Other writes may still be in flight when one fails, so the count it
        // reports is a lower bound.
        let sourcesWritten = 0
        await mapWithConcurrency({
          items: plannedRewrites,
          concurrency: REWRITE_CONCURRENCY,
          mapper: async (planned) => {
            try {
              await atomicWriteFile(
                { filePath: planned.fullPath, content: planned.content },
                logger,
              )
              sourcesWritten += 1
            } catch (error) {
              logger.error("note move failed while writing a backlink source", {
                source: planned.source,
                from: oldPath,
                to: newPath,
                sourcesWritten,
                sourcesPlanned: plannedRewrites.length,
                error: describeError(error),
              })
              // Neither kind of move can simply be re-run:
              // - a case-only rename already renamed the note, so a re-run
              //   fails not-found on the old spelling;
              // - an ordinary move already wrote newPath, so a re-run fails
              //   "destination exists" until that copy is deleted.
              const partialStateRemediation = isCaseOnlyRename
                ? `The note was already renamed to "${newPath}"; update the remaining links directly.`
                : `Original not deleted — delete "${newPath}", then re-run to finish.`
              throw new Error(
                `move incomplete: failed updating "${planned.source}" (${sourcesWritten}/${plannedRewrites.length} sources written). ${partialStateRemediation}`,
                { cause: error },
              )
            }
          },
        })
        const backlinkLinksRewritten = plannedRewrites
          .map((planned) => planned.linksRewritten)
          .reduce((sum, count) => sum + count, 0)
        const linksUpdated = movedLinksRewritten + backlinkLinksRewritten

        // Delete the original last — if this fails, both copies exist but no
        // data is lost. A case-only rename has no second copy — old and new
        // are one file, and unlinking the old spelling would delete it.
        if (!isCaseOnlyRename) {
          try {
            await unlink(oldFullPath)
          } catch (error) {
            logger.error("note move failed while deleting the original note", {
              from: oldPath,
              to: newPath,
              sourcesUpdated: plannedRewrites.length,
              linksUpdated,
              error: describeError(error),
            })
            throw new Error(
              `move incomplete: "${newPath}" written but could not delete "${oldPath}". Delete "${oldPath}" manually to finish.`,
              { cause: error },
            )
          }
        }

        // Prune from the OLD note's folder — a same-folder rename or a move into a
        // subfolder leaves the source non-empty, so nothing is pruned in those cases.
        const prunedFolderCount = pruneEmptyFolders
          ? await pruneEmptyParents({ vaultPath, path: oldPath }, logger)
          : 0

        logger.info("note move complete", {
          from: oldPath,
          to: newPath,
          linksUpdated,
          sourcesUpdated: plannedRewrites.length,
          prunedFolderCount,
        })

        return {
          retry: false as const,
          result: {
            moved_to: newPath,
            links_updated: linksUpdated,
            updated_notes: plannedRewrites.map((planned) => planned.source).toSorted(),
            pruned_empty_folders: prunedFolderCount,
          },
        }
      })

    if (!lockResult.retry) return lockResult.result

    if (attempt >= MAX_BACKLINK_VERIFY_RETRIES) {
      throw new Error(
        `move aborted: backlink set did not stabilize after ${MAX_BACKLINK_VERIFY_RETRIES} retries (${lockResult.additionalSources.length} new sources on last attempt). Nothing was written.`,
      )
    }

    // Expand the backlink set with the newly-discovered sources and retry
    // with the wider lock set.
    backlinkSourcePaths.push(...lockResult.additionalSources)
    attempt++
  }
}

export const mover = {
  moveNote,
}
