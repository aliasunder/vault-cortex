/** Moves/renames a note or a non-markdown file and rewrites every vault-wide
 *  link that resolves to it, mirroring Obsidian's built-in rename. Reuses the
 *  link grammar, parsing, destination encoding and resolution from
 *  ../obsidian-markdown/links.ts so the rewriter and indexer read links alike
 *  except around Templater expressions, which only the indexer blanks:
 *  - the indexer skips a link inside one;
 *  - the rewriter rewrites a link inside one only in the moved note and in a
 *    note that also links to the moved note or file outside one, because its
 *    backlink scan reads links as the indexer does.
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
 *       rewriter, and file cards that open the moved path get its new path.
 *    5. Orchestration (moveNoteOrFile, wrapped by moveNote and moveFile) —
 *       verify backlinks via filesystem scan, preflight all rewrites, commit
 *       writes + delete original. Each attempt runs under a multi-file lock;
 *       the lock releases and reacquires when verification widens the source
 *       set. A moved note is rewritten on the way (its own relative links
 *       shift); a moved file is never decoded, so its bytes are unchanged. A
 *       rename that changes only letter case goes through
 *       letter-case-renamer.ts. */

import { link, lstat, readFile, readlink, stat, symlink, unlink } from "node:fs/promises"
import { posix } from "node:path"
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
  assertNotMarkdownNote,
  assertNewNameNotSavedAsNote,
  atomicWriteFile,
  atomicWriteFileExclusive,
  atomicCopyFileExclusive,
  carriedMode,
  assertNoSecondSpellingAndCreateParents,
  pruneEmptyParents,
} from "./vault-filesystem.js"
import { letterCaseRenamer } from "./letter-case-renamer.js"
import type { SyncClient } from "./letter-case-renamer.js"
import {
  isSameEntry,
  readIdentityOrNull,
  readStoredPath,
  readVisibleStoredPath,
} from "./stored-path.js"
import type { StoredPath } from "./stored-path.js"
import { links } from "../obsidian-markdown/links.js"
import { classifyLines } from "../obsidian-markdown/lines.js"
import { extractCanvasLinks, rewriteCanvasLinks } from "../obsidian-markdown/canvas.js"
import { isCanvasPath } from "../obsidian-markdown/file-kinds.js"
import { replaceAllInBatches } from "../../utils/batched-text.js"
import { withExclusiveMultiFileLock } from "../../utils/file-write-lock.js"
import { caseFoldPath, foldPathAsMacDisk } from "../../utils/case-fold-path.js"
import { mapWithConcurrency } from "../../utils/map-with-concurrency.js"
import { describeError } from "../../utils/describe-error.js"
import { lstatOrNull, readFileOrNull, statOrNull } from "../../utils/fs.js"
import { assertPathHasExtension } from "../../utils/assert-path-has-extension.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import type { Logger } from "../../logger.js"

// ── Types ───────────────────────────────────────────────────────

/** The kind of thing a move relocates, a markdown note or any other file. The
 *  two kinds share the orchestrator and differ in what the commit does to the
 *  moved path's own content and in which path list the moved path leaves. */
type MovedKind = "note" | "file"

/** Structured summary of a completed move. */
type MoveResult = {
  /** Vault-relative destination path the note or file now lives at. */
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

/** Context for rewriting links in one note. Two paths are in play, named by
 *  link-graph direction: the "source" holds the link (its location is where
 *  relative links resolve from), the "target" is the note or file being
 *  moved. The source has an old/new path pair because when rewriting the moved
 *  note's own links, the source IS the moved note — its location changes,
 *  which shifts how its relative links resolve. For every other note,
 *  old === new. Each path list has a "before" and an "after" form; only the
 *  moved kind's list differs between the two. */
type RewriteContext = {
  movedKind: MovedKind
  oldSourcePath: string
  newSourcePath: string
  oldTargetPath: string
  newTargetPath: string
  allNotePaths: readonly string[]
  allNotePathsAfter: readonly string[]
  allAssetPaths: readonly string[]
  allAssetPathsAfter: readonly string[]
}

/** Whether a link's resolved kind is the kind being moved. The resolver names
 *  a non-markdown file an "asset"; the mover names it a "file". */
const resolvedKindMatches = (movedKind: MovedKind, resolvedKind: "note" | "asset"): boolean => {
  return movedKind === "note" ? resolvedKind === "note" : resolvedKind === "asset"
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
 *  3. for a wikilink whose step 2 dropped the extension, the vault-absolute
 *     path with desiredTarget's extension, because the extensionless `B`
 *     reaches a note `B.md` beside `B.png` instead of the file. A markdown
 *     link always keeps its extension state, so it gets no third spelling.
 *
 *  - A note named like the file with its extension (`B.png.md`) takes every
 *    spelling, so this returns null and the caller leaves the link as
 *    written.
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

  const triesExtensionSpelling = grammar === "wikilink" && !keepExtension
  const vaultAbsoluteSpellings = triesExtensionSpelling
    ? [absoluteForm, desiredTarget]
    : [absoluteForm]
  return vaultAbsoluteSpellings.find(resolvesToDesired) ?? null
}

/** Whether a link to a renamed file already writes the file's new name in its
 *  own letter case, so the rename leaves it as it is. The link's written
 *  segments, with the new extension appended when the link omits one and with
 *  `./` and `../` resolved against the source's folder, must equal the tail
 *  of the new path byte for byte: `photo.png` and `../Assets/photo.png` (from
 *  `Folder/Source.md`) match `Assets/photo.png`; `Photo.PNG` and
 *  `assets/photo.png` do not. This is the file counterpart of the exact-case
 *  note check in links.resolveInExactCase; the asset resolver has no exact
 *  pass, because its suffix tiers fold letter case. */
const linkWritesFileNameExactly = (params: {
  rawTarget: string
  newTargetPath: string
  sourcePath: string
}): boolean => {
  const { rawTarget, newTargetPath, sourcePath } = params
  const extension = posix.extname(newTargetPath)
  // The extension is detected in any letter case, so a link that writes it in
  // another case (`photo.PNG`) gains no second extension. The byte comparison
  // below then refuses it for its letter case.
  const carriesExtension = rawTarget.toLowerCase().endsWith(extension.toLowerCase())
  const writtenPath = carriesExtension ? rawTarget : `${rawTarget}${extension}`
  const isRelativeSyntax = writtenPath.startsWith("./") || writtenPath.startsWith("../")
  const writtenSegments = isRelativeSyntax
    ? posix.join(posix.dirname(sourcePath), writtenPath)
    : writtenPath
  return newTargetPath === writtenSegments || newTargetPath.endsWith(`/${writtenSegments}`)
}

/** Returns the replacement target for one link, or null to leave it unchanged.
 *  Null when unresolved, still pointing at the right path, not affected, or
 *  when no spelling reaches the target from the new location. A target
 *  matching both a note and an asset resolves to the note. Only a link to the
 *  moved kind follows the move. A link to the other kind is rewritten only when
 *  its source note moves, or when the moved path's new name captures it: a
 *  note renamed to `B.md` takes `[[B]]` from `B.png`. */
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

  // Follow the moved note or file to its new location; every other target
  // keeps its resolved path, and the rewrite below only re-expresses how the
  // link reaches it.
  const linksToMovedTarget =
    resolvedKindMatches(context.movedKind, targetKind) && resolvedBefore === context.oldTargetPath
  const desiredTarget = linksToMovedTarget ? context.newTargetPath : resolvedBefore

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
      allAssetPaths: context.allAssetPathsAfter,
      sourcePath: context.newSourcePath,
    })
    return resolvedAfterMove?.path ?? null
  }

  // A link that already resolves correctly from the new location is left
  // alone. When the move changes the file name, even only in letter case, a
  // link to the moved path qualifies only when it matches in its own letter
  // case. After a rename from Foo.md to foo.md, [[Foo]] still reaches foo.md
  // with case folded, yet it is rewritten to [[foo]]. A move that keeps the
  // file name leaves [[real]] alone while it still reaches the note, as
  // Obsidian does on a folder move.
  const fileNameChanges =
    posix.basename(context.oldTargetPath) !== posix.basename(context.newTargetPath)
  const resolvedAfter = resolveLinkAfterMove({
    rawTarget,
    targetKind,
    context,
    exactCaseRequired: linksToMovedTarget && fileNameChanges,
    resolveFromNewSource,
  })

  if (resolvedAfter === desiredTarget) return null

  // The replacement keeps the original link's extension state. The extension
  // is kept only when the original carried the file's real extension before
  // the move, in any letter case, since ![[Photo.PNG]] resolves to photo.png;
  // the replacement then writes the extension the file has after the move,
  // which a rename can change. As a result:
  // - a markdown link keeps its extension state, with or without one;
  // - a wikilink to a note and a stem-form asset link stay extensionless,
  //   except a wikilink whose extensionless spelling does not reach its
  //   target, which buildReplacementTarget writes with the extension.
  const grammarWritesExtension = targetKind === "asset" || grammar === "markdown"
  const carriesResolvedExtension =
    originalExtension.toLowerCase() === posix.extname(resolvedBefore).toLowerCase()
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

/** Where a link reaches after the move, or null. With exactCaseRequired, a
 *  link to the renamed path counts only when it writes the new name in its own
 *  letter case: notes through links.resolveInExactCase, files through
 *  linkWritesFileNameExactly on top of the ordinary resolution. */
const resolveLinkAfterMove = (params: {
  rawTarget: string
  targetKind: "note" | "asset"
  context: RewriteContext
  exactCaseRequired: boolean
  resolveFromNewSource: (candidate: string) => string | null
}): string | null => {
  const { rawTarget, targetKind, context, exactCaseRequired, resolveFromNewSource } = params

  if (!exactCaseRequired) return resolveFromNewSource(rawTarget)
  if (targetKind === "note") {
    return links.resolveInExactCase({
      target: rawTarget,
      allPaths: context.allNotePathsAfter,
      sourcePath: context.newSourcePath,
    })
  }
  const resolvedAfter = resolveFromNewSource(rawTarget)
  const writesNewName =
    resolvedAfter === context.newTargetPath &&
    linkWritesFileNameExactly({
      rawTarget,
      newTargetPath: context.newTargetPath,
      sourcePath: context.newSourcePath,
    })
  return writesNewName ? resolvedAfter : null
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
 *  frontmatter-string rewriting. The edits never overlap, because each one
 *  covers a part of a different link match. */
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
const markdownLinkReadsBackAs = (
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
    // links.splitMarkdownLink counts an angle destination's closing `>` as
    // part of the suffix, so the read-back expects it there.
    const angleForm = {
      destination: `<${links.encodeMarkdownDestination(target, "angle")}${parts.heading}>`,
      suffix: `>${parts.suffix}`,
    }
    const candidates: DestinationCandidate[] =
      parts.destinationForm === "bare" ? [sameForm, angleForm] : [sameForm]
    return candidates.find(({ destination, suffix }) => {
      const candidateLink = `${linkText.slice(0, targetStart)}${destination}${linkText.slice(headingEnd)}`
      return markdownLinkReadsBackAs(candidateLink, { target, heading: parts.heading, suffix })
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
 *  A properties-block refusal keeps its class (and kind), because the tool
 *  layer picks the remedy it appends by that class (tool-helpers.ts). */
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
  // properties and never refuses.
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

/** The filesystem listing's spelling for a path it does not contain verbatim.
 *
 *  - Why: rewrite planning and the vault-wide scan key on
 *    the listing's on-disk spelling, so a case-aliased input (one file, two
 *    spellings on a case-insensitive filesystem) would silently miss every
 *    backlink.
 *  - Guard: the input and the listed spelling must open the same entry
 *    (lstat identity), so on a case-sensitive filesystem a distinct
 *    case-variant sibling, or a symlink to the listed entry, is never
 *    substituted for the requested path.
 *  - No match: the input passes through unchanged and the move fails
 *    cleanly at its not-found check. */
const listedSpellingForAliasedPath = async (params: {
  vaultPath: string
  path: string
  listedPaths: readonly string[]
}): Promise<string> => {
  const inputIdentity = await readIdentityOrNull(resolveSafePath(params.vaultPath, params.path))

  if (!inputIdentity) return params.path

  const foldedPath = caseFoldPath(params.path)
  const listedSpelling = params.listedPaths.find(
    (listedPath) => caseFoldPath(listedPath) === foldedPath,
  )

  if (!listedSpelling) return params.path

  const listedIdentity = await readIdentityOrNull(
    resolveStoredPath(params.vaultPath, listedSpelling),
  )
  const namesSameEntry = listedIdentity !== null && isSameEntry(inputIdentity, listedIdentity)
  return namesSameEntry ? listedSpelling : params.path
}

/** True when two spellings open one directory entry, which only a
 *  case-insensitive filesystem does for a case-variant pair. Both the lstat
 *  identity and the stored pathname must agree:
 *  - identity alone would admit two hard links to one file, which share device
 *    and inode but are two listed names, and the move would then skip its check
 *    for an existing destination;
 *  - lstat, not stat, so a symlink and its target are two entries. */
const namesSameEntryOnDisk = async (params: {
  vaultPath: string
  pathA: string
  pathB: string
}): Promise<boolean> => {
  const fullPathA = resolveSafePath(params.vaultPath, params.pathA)
  const fullPathB = resolveSafePath(params.vaultPath, params.pathB)
  const [identityA, identityB] = await Promise.all([
    readIdentityOrNull(fullPathA),
    readIdentityOrNull(fullPathB),
  ])
  const sharesIdentity =
    identityA !== null && identityB !== null && isSameEntry(identityA, identityB)

  if (!sharesIdentity) return false

  const [storedA, storedB] = await Promise.all([
    readStoredPath({ rootPath: params.vaultPath, fullPath: fullPathA }),
    readStoredPath({ rootPath: params.vaultPath, fullPath: fullPathB }),
  ])
  return storedA.names.join("/") === storedB.names.join("/")
}

/** Refuses a move whose source or destination opens a hidden entry or one
 *  inside a protected folder, judged by the entries the paths open, and
 *  returns both stored paths for the checks that follow. moveNoteOrFile runs
 *  the same checks on the canonical spellings before the lock; a mount can
 *  open a guarded entry under a spelling they pass. The protected-folder
 *  errors quote the canonical paths. */
const readGuardedStoredPaths = async (params: {
  vaultPath: string
  oldFullPath: string
  canonicalOldPath: string
  newFullPath: string
  canonicalNewPath: string
  protectedPaths: readonly string[]
}): Promise<{ oldStoredPath: StoredPath; newStoredPath: StoredPath }> => {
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
  return { oldStoredPath, newStoredPath }
}

/** The refusal for a spelling that opens an entry stored under another name:
 *  a character the filesystem ignores in names, a trailing dot a mount drops,
 *  or, for a destination folder, letter case as well. The message takes a
 *  filesystem error's form, which the path tools' "another filesystem error"
 *  entry covers. */
const storedUnderAnotherNameMessage = (params: { path: string; storedPath: string }): string => {
  return `ENOENT: "${params.path}" is stored as "${params.storedPath}"; use the spelling a listing returns`
}

/** Refuses a move whose existing source, or whose destination's existing
 *  parent folders, are stored under names other than the ones the move works
 *  with. The path lists, the backlink scan and every rewritten link carry the
 *  working spelling, so a source or a destination folder opened through an
 *  alias beyond the case fold would move the entry under its stored name
 *  while the links pointed at the alias. The destination's final name is the
 *  caller's to choose, so only its existing parents are compared. A source
 *  refusal quotes the canonical spelling the caller sent. */
const assertMoveWorksWithStoredSpellings = (params: {
  oldPath: string
  oldStoredPath: StoredPath
  canonicalOldPath: string
  newPath: string
  newStoredPath: StoredPath
}): void => {
  const { names: oldStoredNames, identities: oldStoredIdentities } = params.oldStoredPath
  const storedOldPath = oldStoredNames.join("/")
  // A missing source has no stored name, only the requested names past its
  // last existing folder, so the not-found check reports it instead.
  const sourceExists = oldStoredIdentities.length === oldStoredNames.length
  const sourceStoredElsewhere = sourceExists && storedOldPath !== params.oldPath

  if (sourceStoredElsewhere) {
    throw new Error(
      storedUnderAnotherNameMessage({ path: params.canonicalOldPath, storedPath: storedOldPath }),
    )
  }

  const { names, identities } = params.newStoredPath
  const existingSegmentCount = identities.length
  const parentCount = names.length - 1
  const existingParentCount = Math.min(existingSegmentCount, parentCount)
  const requestedNames = params.newPath.split("/")
  const requestedParents = requestedNames.slice(0, existingParentCount)
  const storedParents = names.slice(0, existingParentCount)
  const parentsMatch = requestedParents.every((name, index) => name === storedParents[index])

  if (parentsMatch) return
  const storedNewPath = [...storedParents, ...requestedNames.slice(existingParentCount)].join("/")
  throw new Error(
    storedUnderAnotherNameMessage({ path: params.newPath, storedPath: storedNewPath }),
  )
}

/** What the commit puts at the destination: a note's content with its own
 *  links rewritten, or a file's bytes as they are. */
type MovedContent = { kind: "note"; content: string; linksRewritten: number } | { kind: "file" }

/** Refuses to carry a symlink with a relative target into another folder.
 *  - A symlink moves as the link, and a relative target is read from the
 *    link's own folder, so from another folder it would be read against a
 *    folder its creator never chose. Every such move is refused, even one
 *    whose target would happen to name the same file from both folders.
 *  - A rename in place keeps the folder, and an absolute target names one
 *    file from anywhere, so both pass.
 *  - A note never reaches this: its content is read and written as a
 *    regular file. */
const assertSymlinkKeepsItsTarget = async (params: {
  oldFullPath: string
  oldPath: string
  newPath: string
}): Promise<void> => {
  const sourceStats = await lstat(params.oldFullPath)

  if (!sourceStats.isSymbolicLink()) return

  const linkTarget = await readlink(params.oldFullPath)
  const staysInItsFolder = posix.dirname(params.oldPath) === posix.dirname(params.newPath)

  if (posix.isAbsolute(linkTarget) || staysInItsFolder) return
  throw new Error(
    `cannot move symlinked file "${params.oldPath}" to another folder: its link target is relative to that folder; rename it in place, or ask the vault's owner to move it`,
  )
}

/** The mode option for the file a move creates: carriedMode of the source's
 *  mode, or none on a Windows-drive bind mount, which ignores Unix modes. */
const movedModeOption = (params: {
  sourceMode: number
  hardLinksSupported: boolean
}): { mode?: number } => {
  return params.hardLinksSupported ? { mode: carriedMode(params.sourceMode) } : {}
}

/** Puts a file's bytes at the destination without decoding them.
 *  - A symlink is recreated with the same target on every route: a hard link
 *    of a symlink links the link itself on Linux but follows it on macOS, and
 *    a copy would publish the target's bytes as a regular file. symlink fails
 *    with EEXIST on a taken destination, as link does.
 *  - A hard link names the same bytes under the new name and fails with
 *    EEXIST when the destination appeared since the destination check inside
 *    the lock.
 *  - Where a hard link is impossible (a Windows-drive bind mount, or a
 *    destination on another filesystem, EXDEV), atomicCopyFileExclusive
 *    streams the bytes into a staged temp name, so a file of any size moves
 *    without being held in memory, then publishes it without replacing a file
 *    already there. An EXDEV copy takes the source's mode through
 *    movedModeOption, so a private file (0600) is never readable by others at
 *    its new name. */
const placeFileBytes = async (
  params: { oldFullPath: string; newFullPath: string; hardLinksSupported: boolean },
  logger: Logger,
): Promise<void> => {
  const { oldFullPath, newFullPath, hardLinksSupported } = params
  const sourceStats = await lstat(oldFullPath)

  if (sourceStats.isSymbolicLink()) {
    // The target is read as bytes: a name that is not valid UTF-8 would decode
    // to U+FFFD, and the new link would point at a different name.
    const linkTarget = await readlink(oldFullPath, { encoding: "buffer" })
    await symlink(linkTarget, newFullPath)
    return
  }

  if (hardLinksSupported) {
    try {
      await link(oldFullPath, newFullPath)
      return
    } catch (error) {
      if (!isErrnoException(error, "EXDEV")) throw error
    }
  }

  await atomicCopyFileExclusive(
    {
      sourcePath: oldFullPath,
      filePath: newFullPath,
      hardLinksSupported,
      ...movedModeOption({ sourceMode: sourceStats.mode, hardLinksSupported }),
    },
    logger,
  )
}

/** What both commits take. */
type CommitParams = {
  vaultPath: string
  oldFullPath: string
  newFullPath: string
  oldPath: string
  newPath: string
  moved: MovedContent
  hardLinksSupported: boolean
}

/** Puts the moved note or file at a destination that is not a letter-case
 *  rename of its source.
 *  - A note's content is written exclusively and a file goes through
 *    placeFileBytes, so a destination that appeared since the destination check
 *    inside the lock is never replaced.
 *  - On a Windows-drive bind mount, the exclusive write reserves the
 *    destination's name and then renames the staged file over it, so a
 *    writer outside the server that replaces the reservation in between is
 *    overwritten.
 *  Throws the move's own errors, or the error of the spelling check and folder
 *  creation that run first. No note or file is written when it throws. */
const commitDestination = async (params: CommitParams, logger: Logger): Promise<void> => {
  const { vaultPath, oldFullPath, newFullPath, oldPath, newPath, moved, hardLinksSupported } =
    params
  await assertNoSecondSpellingAndCreateParents({ vaultPath, fullPath: newFullPath })

  try {
    if (moved.kind === "file") {
      await placeFileBytes({ oldFullPath, newFullPath, hardLinksSupported }, logger)
    } else {
      // The note is written as new content rather than linked, so its mode
      // has to be carried over.
      const sourceStats = await stat(oldFullPath)
      await atomicWriteFileExclusive(
        {
          filePath: newFullPath,
          content: moved.content,
          hardLinksSupported,
          ...movedModeOption({ sourceMode: sourceStats.mode, hardLinksSupported }),
        },
        logger,
      )
    }
  } catch (error) {
    if (isErrnoException(error, "EEXIST")) {
      throw new Error(`destination exists: "${newPath}"`, {
        cause: error,
      })
    }
    logger.error(`${moved.kind} move aborted: could not write the ${moved.kind} to its new path`, {
      from: oldPath,
      to: newPath,
      error: describeError(error),
    })
    throw new Error(`move aborted: could not write to "${newPath}". Nothing was written.`, {
      cause: error,
    })
  }
}

/** Gives the moved note or file its new letter case, then saves a note's own
 *  rewritten links over it. The old name is gone when this returns. */
const commitLetterCaseRename = async (
  params: CommitParams &
    Pick<MoveParams, "syncClient" | "clearStaleTrashEntry"> & {
      rewriteMovedNote: (rawContent: string) => ReturnType<typeof rewriteNoteContent>
    },
  logger: Logger,
): Promise<void> => {
  const { vaultPath, newFullPath, oldPath, newPath, moved, hardLinksSupported } = params

  // The old name is the one sibling the new name may collide with, because the
  // rename takes it away.
  await assertNoSecondSpellingAndCreateParents({
    vaultPath,
    fullPath: newFullPath,
    ignoredSiblingName: posix.basename(oldPath),
  })
  await letterCaseRenamer.renameLetterCase(
    {
      vaultPath,
      oldPath,
      newPath,
      kind: moved.kind,
      hardLinksSupported,
      syncClient: params.syncClient,
      clearStaleTrashEntry: params.clearStaleTrashEntry,
    },
    logger,
  )

  if (moved.kind === "file" || moved.linksRewritten === 0) return

  // The note is read again, because the planned text can be old by now. Another
  // program can save the note before it is parked, and on a Docker Desktop mount
  // a save at the new spelling can reach the parked note (letter-case-renamer.ts).
  try {
    const rewrite = params.rewriteMovedNote(await readFile(newFullPath, "utf8"))

    if (rewrite) await atomicWriteFile({ filePath: newFullPath, content: rewrite.content }, logger)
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

/** Every lowercased spelling that a link writing `linkableName` (one of
 *  listLinkableNames's names) can take in a note's or Canvas's text, for a
 *  substring pre-filter before the full parse. A link that percent-encodes,
 *  escapes or references the name's characters holds the plain name in the
 *  decoded view someSearchableViewHolds tries, except an embed with a
 *  malformed escape, which Obsidian stores with its percent text undecoded. */
const listLowercaseNameSpellings = (linkableName: string): string[] => {
  // Pre-filter names are lowercased so a case-mismatched link is never
  // skipped before the resolver runs. The fold matches a note's stem to a
  // link that writes the name before ".md", where a capital sigma ending the
  // name lowercases to σ rather than ς.
  const lowercaseName = links.lowercaseLinkName(linkableName)
  // A Canvas stores its links inside JSON strings, which escape `"` and `\`.
  // JSON.stringify applies that escaping; the slice drops the quotes it adds
  // around the string.
  const jsonEscapedName = JSON.stringify(linkableName).slice(1, -1)
  const lowercaseJsonEscapedName = links.lowercaseLinkName(jsonEscapedName)
  // Some JSON writers (Python's json.dump by default) escape each non-ASCII
  // UTF-16 unit, writing "Café" as "Caf\u00e9" and an emoji as two escapes;
  // the regex has no u flag, so it matches those units one at a time. Escape
  // before lowercasing, because an escape keeps the letter's case:
  // É's escape is \u00c9.
  const nonAsciiCodeUnit = /[\u0080-\uffff]/g
  const lowercaseAsciiEscapedName = jsonEscapedName
    .replace(nonAsciiCodeUnit, (codeUnit) => {
      return `\\u${codeUnit.charCodeAt(0).toString(16).padStart(4, "0")}`
    })
    .toLowerCase()

  return [lowercaseName, lowercaseJsonEscapedName, lowercaseAsciiEscapedName]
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
  const isNewView = decodedView !== unescapedView && decodedView !== content

  return isNewView && holdsSpelling(decodedView)
}

/** The names a link to the moved path can write, before the pre-filter
 *  lowercases them: a note's stem; a file's full name and its stem, since
 *  `![[photo.png]]` and `[[photo]]` both reach `photo.png`. */
const listLinkableNames = (params: { targetPath: string; movedKind: MovedKind }): string[] => {
  const fileName = posix.basename(params.targetPath)

  if (params.movedKind === "note") return [posix.basename(params.targetPath, ".md")]
  const stem = links.stripExtension(fileName)
  return stem === fileName ? [fileName] : [fileName, stem]
}

/** Scans vault notes and Canvas files for links to targetPath, returning the
 *  paths the caller didn't already know about, such as a note or Canvas saved
 *  since the index last read it. A link counts when it resolves to
 *  targetPath as the moved kind, and a Canvas file card only when it holds
 *  targetPath exactly. Pre-filters by name substring before parsing. Read
 *  failures on individual files are logged and skipped. */
const discoverBacklinksFromFilesystem = async (
  params: {
    vaultPath: string
    targetPath: string
    movedKind: MovedKind
    allNotePaths: readonly string[]
    allAssetPaths: readonly string[]
    knownPaths: ReadonlySet<string>
  },
  logger: Logger,
): Promise<string[]> => {
  const lowercaseNameSpellings = listLinkableNames(params).flatMap(listLowercaseNameSpellings)
  // A view's final sigmas matter only to a spelling holding a sigma, so a
  // move of any other name lowercases each view without the fold.
  const foldsSigma = lowercaseNameSpellings.some((spelling) => spelling.includes("σ"))
  const holdsNameSpelling = (view: string): boolean => {
    const lowercaseView = foldsSigma ? links.lowercaseLinkName(view) : view.toLowerCase()
    return lowercaseNameSpellings.some((spelling) => lowercaseView.includes(spelling))
  }

  const candidatePaths = [...params.allNotePaths, ...params.allAssetPaths.filter(isCanvasPath)]
  // The moved path is never its own backlink source: a moved note's own links
  // are planned separately, and a moved file's content is never edited.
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
          holdsSpelling: holdsNameSpelling,
        })

        if (!couldContainLink) return null

        // Parse and resolve in full to confirm the candidate actually links
        // to the target.
        const { linkTargets, fileCardPaths } = extractLinks({ path: candidatePath, content })
        const resolvesToMovedTarget = (linkTarget: string): boolean => {
          const resolved = links.resolveNoteOrAsset({
            target: linkTarget,
            allPaths: params.allNotePaths,
            allAssetPaths: params.allAssetPaths,
            sourcePath: candidatePath,
          })
          return (
            resolved !== null &&
            resolvedKindMatches(params.movedKind, resolved.kind) &&
            resolved.path === params.targetPath
          )
        }
        // Obsidian opens a file card by its exact path, so a card that names
        // the moved path any other way does not open it.
        const hasFileCardForTarget = fileCardPaths.includes(params.targetPath)
        const linksToTarget = hasFileCardForTarget || linkTargets.some(resolvesToMovedTarget)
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

/** Refuses a letter-case rename that changes a folder's name. The caller has
 *  checked that the whole paths differ only in letter case. Two folders
 *  that differ only in letter case are one folder on a device that ignores it,
 *  so the server and that device keep uploading and deleting each other's
 *  copies. This holds whether or not the other folder exists already. */
const assertKeepsFolderLetterCase = (params: { oldPath: string; newPath: string }): void => {
  const oldFolder = posix.dirname(params.oldPath)

  if (oldFolder === posix.dirname(params.newPath)) return
  throw new Error(
    `cannot change only the letter case of the folder "${oldFolder}": a synced device that ignores letter case can't keep the two spellings apart; keep "${oldFolder}", or move to a folder with a different name`,
  )
}

/** A backlink source with its links rewritten, ready to save. */
type PlannedRewrite = {
  source: string
  fullPath: string
  content: string
  linksRewritten: number
}

/** The inputs both move wrappers take. */
export type MoveParams = {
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
  /** How a letter-case rename learns that Obsidian Sync saw the old name leave. */
  syncClient: SyncClient
  /** Drops the retention sweep's row for a .trash/ path a letter-case rename
   *  parks an entry at. */
  clearStaleTrashEntry: (trashRelativePath: string) => void
}

/** Moves a note or a file and rewrites every link across the vault that
 *  resolves to it.
 *
 *  Three phases, each under an exclusive multi-file lock:
 *    1. Verify — filesystem scan confirms the backlink set is complete,
 *       catching sources the search index hasn't indexed yet.
 *    2. Preflight — reads all files and computes rewrites, aborting on any
 *       failure before touching the vault.
 *    3. Commit — writes the destination, updates backlink sources, deletes
 *       the original last (so a failure never loses data). A letter-case
 *       rename takes the original away first (letter-case-renamer.ts).
 *
 *  The lock covers every affected file (moved path, destination, backlink
 *  sources); the move rejects fail-fast when any of them already has a write
 *  in flight. If verification discovers sources the caller missed, the lock
 *  releases, the set expands, and the lock reacquires — capped at
 *  MAX_BACKLINK_VERIFY_RETRIES.
 *
 *  assertOldStoredPath runs inside the lock after the hidden and protected
 *  checks, with the names the source's entry is stored under, so a wrapper
 *  can judge the kind of entry that spelling opens. */
const moveNoteOrFile = async (
  params: MoveParams & {
    movedKind: MovedKind
    assertOldStoredPath?: (oldStoredPath: StoredPath) => void
  },
  logger: Logger,
): Promise<MoveResult> => {
  const { vaultPath, protectedPaths, allNotePaths, allAssetPaths, pruneEmptyFolders, movedKind } =
    params
  // Canonicalize before every guard and comparison — an aliased spelling
  // (traversal, separator variant) must not evade the protected check or the
  // same-path comparison, and every downstream use (index queries, link
  // rewriting, reported paths) expects the canonical form. Absolute input
  // throws here.
  const canonicalOldPath = resolveVaultRelativePath({
    vaultPath,
    notePath: params.oldPath,
  })
  // The destination is the name the caller chose, so this canonical form is
  // final. The source's is not: listedOldPath below replaces it with the
  // spelling the moved kind's list has.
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

  // The name checks above use the canonical spelling. File operations, and
  // the entry check inside the lock, open the source by the spelling the
  // moved kind's list has for it.
  // A listed path skips the await, so an ordinary move takes its file locks
  // before the move returns its promise. A write the caller starts right after
  // then finds the files locked instead of racing the move.
  const movedKindPaths = movedKind === "note" ? allNotePaths : allAssetPaths
  const listedOldPath = movedKindPaths.includes(canonicalOldPath)
    ? canonicalOldPath
    : await listedSpellingForAliasedPath({
        vaultPath,
        path: canonicalOldPath,
        listedPaths: movedKindPaths,
      })

  // The caller wrote the source in another letter case, and it is already
  // stored under the name asked for.
  if (listedOldPath === newPath) throw new Error("source and destination are the same path")

  // Also true for two Unicode forms of one name and for "Maße" and "Masse",
  // because a Mac's disk holds each pair as one file too
  const isLetterCaseRename = foldPathAsMacDisk(listedOldPath) === foldPathAsMacDisk(newPath)

  if (isLetterCaseRename) assertKeepsFolderLetterCase({ oldPath: listedOldPath, newPath })

  // True where both spellings open one entry, as on a Mac's disk. The check for
  // an existing destination would then find the source itself. Only this rare
  // case awaits here, so an ordinary move still reaches the lock synchronously.
  const destinationIsSource =
    isLetterCaseRename &&
    (await namesSameEntryOnDisk({ vaultPath, pathA: listedOldPath, pathB: newPath }))

  const oldFullPath = resolveStoredPath(vaultPath, listedOldPath)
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
        logger.error(`${movedKind} move aborted: could not resolve a backlink source path`, {
          source,
          from: listedOldPath,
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
    // links_updated). The moved path is excluded by resolved path too, so an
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
        const storedPaths = await readGuardedStoredPaths({
          vaultPath,
          oldFullPath,
          canonicalOldPath,
          newFullPath,
          canonicalNewPath: newPath,
          protectedPaths,
        })
        // The kind check runs first, so a spelling that opens a note says so
        // rather than failing on its spelling.
        params.assertOldStoredPath?.(storedPaths.oldStoredPath)
        assertMoveWorksWithStoredSpellings({
          oldPath: listedOldPath,
          canonicalOldPath,
          newPath,
          ...storedPaths,
        })

        // ── Filesystem verification: catch backlinks the index missed ──
        // The destination is never scanned: a file already there makes the
        // move refuse below, and scanning it first would only add a retry.
        const knownPaths = new Set([
          newPath,
          ...backlinkSources.map((backlinkSource) => backlinkSource.source),
        ])
        const additionalSources = await discoverBacklinksFromFilesystem(
          {
            vaultPath,
            targetPath: listedOldPath,
            movedKind,
            allNotePaths,
            allAssetPaths,
            knownPaths,
          },
          logger,
        )

        if (additionalSources.length > 0) {
          logger.info("backlink verification discovered sources the index missed", {
            from: listedOldPath,
            to: newPath,
            additionalSources,
            attempt,
          })
          return { retry: true as const, additionalSources }
        }

        // ── All backlinks accounted for — proceed with the move ──

        // A folder at the path is not found: a note never is one, and a file
        // move must not hard-link a folder.
        const sourceIsFile = Boolean((await statOrNull(oldFullPath))?.isFile())

        if (!sourceIsFile) {
          throw new Error(`${movedKind} not found: "${listedOldPath}"`)
        }
        if (movedKind === "file") {
          await assertSymlinkKeepsItsTarget({ oldFullPath, oldPath: listedOldPath, newPath })
        }
        // lstat, so a broken symlink counts as taken. A letter-case rename would
        // otherwise find it only after parking the source in .trash/.
        if (!destinationIsSource && (await lstatOrNull(newFullPath))) {
          throw new Error(`destination exists: "${newPath}"`)
        }

        // Only the moved kind's list changes; the other kind's "after" list is
        // its "before" list.
        const movedKindPathsAfter = movedKindPaths.map((path) =>
          path === listedOldPath ? newPath : path,
        )
        const allNotePathsAfter = movedKind === "note" ? movedKindPathsAfter : allNotePaths
        const allAssetPathsAfter = movedKind === "file" ? movedKindPathsAfter : allAssetPaths

        // Bind rewriteTarget to a context for one source note, producing a simple
        // callback. Backlink sources stay put (before === after); the moved note
        // shifts old → new.
        const rewriteLinkForSource = (sourceLocation: {
          before: string
          after: string
        }): RewriteLink => {
          const context: RewriteContext = {
            movedKind,
            oldSourcePath: sourceLocation.before,
            newSourcePath: sourceLocation.after,
            oldTargetPath: listedOldPath,
            newTargetPath: newPath,
            allNotePaths,
            allNotePathsAfter,
            allAssetPaths,
            allAssetPathsAfter,
          }
          return (rewriteParams) => rewriteTarget(rewriteParams, context)
        }

        // Obsidian opens a file card by its exact vault path, so only a card
        // holding the old path opens the moved path; the backlink scan matches cards
        // the same way.
        const rewriteCanvasFilePath = (filePath: string): string | null => {
          return filePath === listedOldPath ? newPath : null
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

        const rewriteMovedNote = (rawContent: string): ReturnType<typeof rewriteNoteContent> => {
          return rewriteNoteContent(
            rawContent,
            rewriteLinkForSource({ before: listedOldPath, after: newPath }),
          )
        }

        // Rewrite the moved note's self-links and source-relative links so they still
        // resolve from the new folder. A read failure aborts before any write.
        // A moved file is never decoded, so its content is not planned.
        const planMovedNote = async (): Promise<MovedContent> => {
          try {
            const rawContent = await readFile(oldFullPath, "utf8")
            const rewrite = rewriteMovedNote(rawContent)
            return {
              kind: "note",
              content: rewrite?.content ?? rawContent,
              linksRewritten: rewrite?.linksRewritten ?? 0,
            }
          } catch (error) {
            logger.error("note move aborted: could not read/plan the note being moved", {
              from: listedOldPath,
              to: newPath,
              error: describeError(error),
            })
            throw buildMoveAbortError({ subject: `"${listedOldPath}"`, error })
          }
        }
        const moved: MovedContent = movedKind === "note" ? await planMovedNote() : { kind: "file" }
        const movedLinksRewritten = moved.kind === "note" ? moved.linksRewritten : 0

        const plannedRewrites = (
          await mapWithConcurrency({
            items: backlinkSources,
            concurrency: REWRITE_CONCURRENCY,
            mapper: async ({ source, fullPath }): Promise<PlannedRewrite | null> => {
              try {
                const rawContent = await readFile(fullPath, "utf8")
                const rewrite = rewriteBacklinkSource({ source, rawContent })
                return rewrite && { source, fullPath, ...rewrite }
              } catch (error) {
                logger.error(`${movedKind} move aborted: could not read/plan a backlink source`, {
                  source,
                  from: listedOldPath,
                  to: newPath,
                  error: describeError(error),
                })
                throw buildMoveAbortError({ subject: `backlink source "${source}"`, error })
              }
            },
          })
        ).filter((planned) => planned !== null)

        // ── Commit: all reads succeeded, so the vault changes from here on. ──

        const commitParams: CommitParams = {
          vaultPath,
          oldFullPath,
          newFullPath,
          oldPath: listedOldPath,
          newPath,
          moved,
          hardLinksSupported: !params.windowsBindMount,
        }

        if (isLetterCaseRename) {
          const { syncClient, clearStaleTrashEntry } = params
          await commitLetterCaseRename(
            { ...commitParams, syncClient, clearStaleTrashEntry, rewriteMovedNote },
            logger,
          )
        } else {
          await commitDestination(commitParams, logger)
        }

        /** The rewrite of a source's text as it is now. A letter-case rename
         *  waits for seconds, and Obsidian or its Sync client can save the
         *  source meanwhile, because the locks stop only the server's writes.
         *  Returns null for a source that is gone or has no link left to
         *  change, because saving the planned text would undo that. */
        const planFromCurrentText = async (
          planned: PlannedRewrite,
        ): Promise<PlannedRewrite | null> => {
          const rawContent = await readFileOrNull(planned.fullPath)

          if (rawContent === null) return null
          const rewrite = rewriteBacklinkSource({ source: planned.source, rawContent })
          return rewrite && { ...planned, ...rewrite }
        }

        // Mutable so a mid-commit failure can report how far the writes got.
        // Other writes may still be in flight when one fails, so the count it
        // reports is a lower bound.
        let sourcesWritten = 0
        const rewritesOrNull = await mapWithConcurrency({
          items: plannedRewrites,
          concurrency: REWRITE_CONCURRENCY,
          mapper: async (planned) => {
            try {
              const rewrite = isLetterCaseRename ? await planFromCurrentText(planned) : planned

              if (!rewrite) return null
              await atomicWriteFile(
                { filePath: rewrite.fullPath, content: rewrite.content },
                logger,
              )
              sourcesWritten += 1
              return rewrite
            } catch (error) {
              logger.error(`${movedKind} move failed while writing a backlink source`, {
                source: planned.source,
                from: listedOldPath,
                to: newPath,
                sourcesWritten,
                sourcesPlanned: plannedRewrites.length,
                error: describeError(error),
              })
              // Neither kind of move can simply be re-run:
              // - a letter-case rename already renamed the entry, so a re-run
              //   has nothing left to rename;
              // - an ordinary move already wrote newPath, so a re-run fails
              //   "destination exists" until that copy is deleted.
              const partialStateRemediation = isLetterCaseRename
                ? `The ${movedKind} was already renamed to "${newPath}"; update the remaining links directly.`
                : `Original not deleted — delete "${newPath}", then re-run to finish.`
              throw new Error(
                `move incomplete: failed updating "${planned.source}" (${sourcesWritten}/${plannedRewrites.length} sources written). ${partialStateRemediation}`,
                { cause: error },
              )
            }
          },
        })
        const writtenRewrites = rewritesOrNull.filter((rewrite) => rewrite !== null)
        const backlinkLinksRewritten = writtenRewrites
          .map((rewrite) => rewrite.linksRewritten)
          .reduce((sum, count) => sum + count, 0)
        const linksUpdated = movedLinksRewritten + backlinkLinksRewritten

        // Delete the original last — if this fails, both copies exist but no
        // data is lost. A letter-case rename already took the old name away,
        // and on a disk that ignores letter case the old spelling opens the
        // renamed entry.
        if (!isLetterCaseRename) {
          try {
            await unlink(oldFullPath)
          } catch (error) {
            logger.error(`${movedKind} move failed while deleting the original ${movedKind}`, {
              from: listedOldPath,
              to: newPath,
              sourcesUpdated: writtenRewrites.length,
              linksUpdated,
              error: describeError(error),
            })
            throw new Error(
              `move incomplete: "${newPath}" written but could not delete "${listedOldPath}". Delete "${listedOldPath}" manually to finish.`,
              { cause: error },
            )
          }
        }

        // Prune from the OLD folder — a same-folder rename or a move into a
        // subfolder leaves the source non-empty, so nothing is pruned in those cases.
        const prunedFolderCount = pruneEmptyFolders
          ? await pruneEmptyParents({ vaultPath, path: listedOldPath }, logger)
          : 0

        logger.info(`${movedKind} move complete`, {
          from: listedOldPath,
          to: newPath,
          linksUpdated,
          sourcesUpdated: writtenRewrites.length,
          prunedFolderCount,
        })

        return {
          retry: false as const,
          result: {
            moved_to: newPath,
            links_updated: linksUpdated,
            updated_notes: writtenRewrites.map((rewrite) => rewrite.source).toSorted(),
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

/** Moves a note; both paths must end in ".md". */
const moveNote = async (params: MoveParams, logger: Logger): Promise<MoveResult> => {
  assertPathHasExtension(params.oldPath, ".md")
  assertPathHasExtension(params.newPath, ".md")
  return moveNoteOrFile({ ...params, movedKind: "note" }, logger)
}

/** Moves a non-markdown file; a path naming a note is refused. The checks
 *  read the canonical paths, the ones the move acts on, and ignore letter
 *  case, as deleteAsset and writeAssetContent do: "owned.md\" canonicalizes
 *  to "owned.md", and a case-insensitive mount opens "Plan.MD" as the note
 *  "Plan.md". The destination's new name is also refused when FAT and exFAT
 *  drives would store it as a note. The name the source is stored under is
 *  checked again inside the lock, because a mount can open a note under a
 *  spelling that does not end in ".md". The destination needs no stored-name
 *  check: a spelling that opens an existing note meets the destination-exists
 *  refusal, and a new name keeps the spelling checked above. */
const moveFile = async (params: MoveParams, logger: Logger): Promise<MoveResult> => {
  const { vaultPath, oldPath, newPath } = params
  const canonicalOldPath = resolveVaultRelativePath({ vaultPath, notePath: oldPath })
  const canonicalNewPath = resolveVaultRelativePath({ vaultPath, notePath: newPath })
  assertNotMarkdownNote({ resolvedPath: canonicalOldPath.toLowerCase(), path: oldPath })
  assertNotMarkdownNote({ resolvedPath: canonicalNewPath.toLowerCase(), path: newPath })
  assertNewNameNotSavedAsNote({ createdPath: canonicalNewPath, path: newPath })

  const assertOldStoredPath = (oldStoredPath: StoredPath): void => {
    assertNotMarkdownNote({
      resolvedPath: oldStoredPath.names.join("/").toLowerCase(),
      path: oldPath,
    })
  }
  return moveNoteOrFile({ ...params, movedKind: "file", assertOldStoredPath }, logger)
}

/** The moves running now, each from before it lists the vault to its last save. */
const runningMoves = new Set<{ vaultPath: string; isLetterCaseRename: boolean }>()

/** Runs a whole move, its listing of the vault included, unless it would overlap a
 *  letter-case rename in the same vault. Such a rename takes its note out of the
 *  vault for up to 6 seconds (letter-case-renamer.ts), and a move that lists and
 *  scans the vault meanwhile would leave the links in that note broken. The later
 *  call is refused, as it is when a file lock is taken. Ordinary moves can
 *  overlap, because no note is missing while they run.
 *  Both paths are canonical. */
const runUnlessLetterCaseRenameOverlaps = async <T>(
  params: { vaultPath: string; oldPath: string; newPath: string },
  listVaultAndMove: () => Promise<T>,
): Promise<T> => {
  const { vaultPath } = params
  const isLetterCaseRename = foldPathAsMacDisk(params.oldPath) === foldPathAsMacDisk(params.newPath)
  const overlapsLetterCaseRename = [...runningMoves].some((running) => {
    return running.vaultPath === vaultPath && (running.isLetterCaseRename || isLetterCaseRename)
  })

  if (overlapsLetterCaseRename) throw new Error("concurrent write in progress")

  const move = { vaultPath, isLetterCaseRename }
  runningMoves.add(move)
  try {
    return await listVaultAndMove()
  } finally {
    runningMoves.delete(move)
  }
}

export const mover = {
  moveNote,
  moveFile,
  runUnlessLetterCaseRenameOverlaps,
}
