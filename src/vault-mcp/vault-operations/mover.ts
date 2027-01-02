/** Moves/renames a note or a non-markdown file and rewrites every vault-wide
 *  link that resolves to it, mirroring Obsidian's built-in rename. Reuses the
 *  link grammar, parsing, destination encoding and resolution from
 *  ../obsidian-markdown/links.ts, so the rewriter and indexer read links alike,
 *  except inside the expressions of the Templater plugin (`<% … %>`): the
 *  indexer skips a link in one, and a move rewrites it. The move's own scan
 *  finds every note and Canvas the same rewriter changes, including links
 *  that would reach another file after the move. Discovery uses the old and
 *  new names and parses properties whose YAML spelling hides the name.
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
 *       rewriter, and file cards and group backgrounds that hold the moved path
 *       get its new path.
 *    5. Orchestration (moveNoteOrFile, wrapped by moveNote and moveFile) —
 *       verify backlinks via filesystem scan, preflight all rewrites, commit
 *       writes + delete original. Each attempt runs under a multi-file lock;
 *       the lock releases and reacquires when verification widens the source
 *       set. A moved note is rewritten on the way (its own relative links
 *       shift); a moved file is never decoded, so its bytes are unchanged. A
 *       rename that changes only letter case goes through
 *       letter-case-renamer.ts.
 *    6. Overlap check (runUnlessLetterCaseRenameOverlaps) — a caller lists the
 *       vault and moves inside it, because moveNote and moveFile do not check
 *       for a running letter-case rename themselves. */

import { link, lstat, readFile, readlink, stat, symlink, unlink } from "node:fs/promises"
import { posix } from "node:path"
import {
  joinNoteKeepingBlock,
  splitNoteKeepingBlock,
  UnkeepableOpeningBlockError,
} from "../obsidian-markdown/frontmatter.js"
import { rewritePropertyTexts } from "../obsidian-markdown/properties-block-edits.js"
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
  checkNewNamesAndCreateParents,
  pruneEmptyParents,
} from "./vault-filesystem.js"
import { EarlierTextNotKeptError } from "./version-history/contract/change-recorder-contract.js"
import type { ChangeRecording } from "./version-history/contract/change-recorder-contract.js"
import { assetOperations } from "./asset-operations.js"
import { letterCaseRenamer } from "./letter-case-renamer.js"
import type { SyncClient } from "./letter-case-renamer.js"
import { isSameEntry, readIdentityOrNull, readVisibleStoredPath } from "./stored-path.js"
import type { StoredPath } from "./stored-path.js"
import { links } from "../obsidian-markdown/links.js"
import { classifyLines } from "../obsidian-markdown/lines.js"
import { rewriteCanvasLinks } from "../obsidian-markdown/canvas.js"
import { isCanvasPath } from "../obsidian-markdown/file-kinds.js"
import { applyTextEdits, type TextEdit } from "../../utils/apply-text-edits.js"
import { replaceAllInBatches } from "../../utils/batched-text.js"
import { withExclusiveMultiFileLock } from "../../utils/file-write-lock.js"
import { caseFoldPath, foldPathAsMacDisk } from "../../utils/case-fold-path.js"
import { mapWithConcurrency } from "../../utils/map-with-concurrency.js"
import { describeError } from "../../utils/describe-error.js"
import { lstatOrNull, readFileOrNull, statOrNull } from "../../utils/fs.js"
import { assertPathHasExtension } from "../../utils/assert-path-has-extension.js"
import { toComposedUnicode } from "../../utils/to-composed-unicode.js"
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
  /** What some devices or links can't do with a name the move added. Present
   *  only when there is something to say. */
  advisories?: string[]
}

/** The target of a link in the note or canvas at `source`, as Obsidian stores
 *  it. */
type LinkFromSource = { source: string; rawTarget: string }

/** Every note path and every file path in the vault, before the move and after
 *  it. Only the moved kind's two lists differ. */
type MovePathLists = {
  allNotePaths: readonly string[]
  allNotePathsAfter: readonly string[]
  allAssetPaths: readonly string[]
  allAssetPathsAfter: readonly string[]
}

/** Context for rewriting links in one note. Two paths are in play, named by
 *  link-graph direction: the "source" holds the link (its location is where
 *  relative links resolve from), the "target" is the note or file being
 *  moved. The source has an old/new path pair because when rewriting the moved
 *  note's own links, the source IS the moved note — its location changes,
 *  which shifts how its relative links resolve. For every other note,
 *  old === new. */
type RewriteContext = MovePathLists & {
  movedKind: MovedKind
  oldSourcePath: string
  newSourcePath: string
  oldTargetPath: string
  newTargetPath: string
}

/** Whether a link's resolved kind is the kind being moved. The resolver names
 *  a non-markdown file an "asset"; the mover names it a "file". */
const resolvedKindMatches = (movedKind: MovedKind, resolvedKind: "note" | "asset"): boolean => {
  return movedKind === "note" ? resolvedKind === "note" : resolvedKind === "asset"
}

/** Which of Obsidian's link forms a raw target used to resolve, so the
 *  replacement can be written back in the same style.
 *  The absolute form names the path from the vault root. A link may write it
 *  with a leading slash, and a replacement writes it without one. */
type LinkForm = "basename" | "absolute" | "relative"

/** Which link grammar a replacement is written back into. Markdown links
 *  carry their extension ([text](Note.md), ![alt](photo.png)); wikilinks to
 *  notes drop it ([[Note]]). */
type LinkGrammar = "wikilink" | "markdown"

// ── Target classification + construction ────────────────────────

/** Whether a link writes the whole name of the file it reaches, extension
 *  included, in any letter case and accent form. `[[photo.png]]` does not when
 *  it reaches `photo.png.webp`. */
const carriesExtension = (params: { rawTarget: string; resolvedPath: string }): boolean => {
  const { rawTarget, resolvedPath } = params
  const writtenName = links.foldLinkText(posix.basename(rawTarget))
  return writtenName === links.foldLinkText(posix.basename(resolvedPath))
}

const startsWithStep = (rawTarget: string): boolean => {
  return rawTarget.startsWith("./") || rawTarget.startsWith("../")
}

/** Determines which link form (basename, absolute, relative) was used, so the
 *  replacement can be written back in the same style. */
const classifyLinkForm = (params: {
  rawTarget: string
  sourcePath: string
  resolvedTarget: string
}): LinkForm => {
  const { rawTarget, sourcePath, resolvedTarget } = params

  // Links resolve whatever their letter case and however their accents are
  // spelled, so the form is read with letter case, accents and final sigma folded:
  // [[folder/real]] for Folder/Real.md is a path-form link, and its rewrite
  // keeps the folder. All three folds share foldLinkText, because a
  // capital Σ lowercases to ς before "/" and to σ before ".md".
  const foldedTarget = links.foldLinkText(rawTarget)
  const foldedResolvedTarget = links.foldLinkText(resolvedTarget)
  // `/folder/note` names the path from the vault root too.
  const foldedPath = foldedTarget.startsWith("/") ? foldedTarget.slice(1) : foldedTarget

  // The resolved path carries the file's real extension — ".md" for notes,
  // the asset's own otherwise — so one rule covers both kinds (a stem-form
  // asset link gets its extension appended, exactly like an extensionless
  // wikilink to a note).
  const targetWithExtension = carriesExtension({ rawTarget, resolvedPath: resolvedTarget })
    ? foldedPath
    : `${foldedPath}${posix.extname(foldedResolvedTarget)}`

  if (targetWithExtension === foldedResolvedTarget) return "absolute"

  const foldedSourceFolder = links.foldLinkText(posix.dirname(sourcePath))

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
 *  - A note whose path ends with the file's whole path and ".md" (`B.png.md`
 *    in any folder, for a `B.png` at the vault root) takes every spelling, so
 *    this returns null and the caller leaves the link as written.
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

/** Matches what a target writes before its first name: the `/` of a path from
 *  the vault root, or `./` and `../` steps. */
const TARGET_START = /^(?:\/|(?:\.\.?\/)+)/

/** Whether a link that reaches a renamed note or file already writes its new
 *  name, and the folders it writes, in their own letter case, so the rename
 *  leaves it as it is. Accents count as written either way: for
 *  `Assets/photo.png`, `photo.png`, `/Assets/photo.png` and
 *  `../Assets/photo.png` pass; `Photo.PNG` and `assets/photo.png` do not.
 *  A link that keeps its extension must write the new one too: `photo.jpg` does
 *  not pass for `photo.jpg.webp`. */
const linkWritesNewNameExactly = (params: {
  rawTarget: string
  newTargetPath: string
  keepsExtension: boolean
}): boolean => {
  const { rawTarget, newTargetPath, keepsExtension } = params
  const writtenPath = rawTarget.replace(TARGET_START, "")
  const pathWithExtension = `${writtenPath}${posix.extname(newTargetPath)}`
  const spellings = keepsExtension ? [writtenPath] : [writtenPath, pathWithExtension]
  const composedNewPath = toComposedUnicode(newTargetPath)
  return spellings.some((spelling) => composedNewPath.endsWith(toComposedUnicode(spelling)))
}

/** Whether a link that named its target by a `./` or `../` path still does
 *  from the new places of its note and target. When the steps end at the
 *  vault root, the resolver searches the whole vault for what follows them, so
 *  it can still reach a file that has left that path. Another program would
 *  find nothing there. A link in any other form passes. */
const relativePathStillNamesTarget = (params: {
  rawTarget: string
  formBeforeMove: LinkForm
  newSourcePath: string
  desiredTarget: string
}): boolean => {
  const { rawTarget, formBeforeMove, newSourcePath, desiredTarget } = params

  if (!startsWithStep(rawTarget) || formBeforeMove !== "relative") return true
  const formAfterMove = classifyLinkForm({
    rawTarget,
    sourcePath: newSourcePath,
    resolvedTarget: desiredTarget,
  })
  return formAfterMove === "relative"
}

/** Returns the replacement target for one link, or null to leave it unchanged.
 *  Null when unresolved, still pointing at the right path, not affected, left
 *  to a note that takes its name, or when no spelling reaches the target from
 *  the new location. A target matching both a note and an asset resolves to
 *  the note. Only a link to the moved path follows the move. A link to any
 *  other file is rewritten only when its source note moves, or when the moved
 *  file would take it: a `real.md` moved under the linking note's folder takes
 *  `[[real]]` from `m/real.md`. */
const rewriteTarget = (params: RewriteLinkParams, context: RewriteContext): string | null => {
  const { rawTarget, grammar, readsBack } = params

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
  // A note wins over a file here as in the index. For a link to `B.png`, a
  // bare `B` that also names a note `Z/B.md` therefore does not count as
  // reaching the file.
  const resolveAfterMove = (candidate: string): ReturnType<typeof links.resolveNoteOrAsset> => {
    return links.resolveNoteOrAsset({
      target: candidate,
      allPaths: context.allNotePathsAfter,
      allAssetPaths: context.allAssetPathsAfter,
      sourcePath: context.newSourcePath,
    })
  }
  const resolveFromNewSource = (candidate: string): string | null => {
    return resolveAfterMove(candidate)?.path ?? null
  }

  // Obsidian reads `[[photo]]` for photo.png as broken, so once a note becomes
  // photo.md, that note is what the link means there. The moved note's own
  // links still keep their files.
  const carriesResolvedExtension = carriesExtension({ rawTarget, resolvedPath: resolvedBefore })
  const reachesFileWithoutExtension = targetKind === "asset" && !carriesResolvedExtension
  const sourceStays = context.oldSourcePath === context.newSourcePath
  const isOtherFile = sourceStays && !linksToMovedTarget
  const givesWayToNote =
    isOtherFile && reachesFileWithoutExtension && resolveAfterMove(rawTarget)?.kind === "note"

  if (givesWayToNote) return null

  const form = classifyLinkForm({
    rawTarget,
    sourcePath: context.oldSourcePath,
    resolvedTarget: resolvedBefore,
  })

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
  const keepExtension = grammarWritesExtension && carriesResolvedExtension

  // A link that already resolves correctly from the new location is left
  // alone. When the move changes the file name, even only in letter case, a
  // link to the moved path must also write the new name in its own letter
  // case. After a rename from Foo.md to foo.md, [[Foo]] still reaches foo.md,
  // yet it is rewritten to [[foo]]. A move that keeps the file name leaves
  // [[real]] alone while it still reaches the note, as Obsidian does on a
  // folder move.
  const fileNameChanges =
    posix.basename(context.oldTargetPath) !== posix.basename(context.newTargetPath)
  const mustWriteNewName = linksToMovedTarget && fileNameChanges
  const staysAsWritten =
    resolveFromNewSource(rawTarget) === desiredTarget &&
    relativePathStillNamesTarget({
      rawTarget,
      formBeforeMove: form,
      newSourcePath: context.newSourcePath,
      desiredTarget,
    }) &&
    (!mustWriteNewName ||
      linkWritesNewNameExactly({
        rawTarget,
        newTargetPath: desiredTarget,
        keepsExtension: keepExtension,
      }))

  if (staysAsWritten) return null

  // A markdown link that starts with "./" or "../" keeps a relative start.
  // Without one, Obsidian reads a link holding a ":", such as a ":" in its
  // heading, as a URL.
  const writesRelativeStart = grammar === "markdown" && startsWithStep(rawTarget)

  return buildReplacementTarget({
    grammar,
    // Such a link has the basename form when the resolver found its target by
    // searching the vault, not at the path its steps name.
    form: writesRelativeStart ? "relative" : form,
    desiredTarget,
    newSourcePath: context.newSourcePath,
    keepExtension,
    writesRelativeStart,
    resolveFromNewSource,
    readsBack,
  })
}

/** Whether the move would send a link in another note to a different file than
 *  the one it reaches now, which Obsidian prevents by rewriting the link: with
 *  `[[real]]` in `p/s.md` reaching `m/real.md`, a `real.md` moved into `p/x/`
 *  would take it. */
const isRedirectedByMove = (link: LinkFromSource, pathLists: MovePathLists): boolean => {
  const target = { target: link.rawTarget, sourcePath: link.source }
  const before = links.resolveNoteOrAsset({
    ...target,
    allPaths: pathLists.allNotePaths,
    allAssetPaths: pathLists.allAssetPaths,
  })

  if (!before) return false
  const after = links.resolveNoteOrAsset({
    ...target,
    allPaths: pathLists.allNotePathsAfter,
    allAssetPaths: pathLists.allAssetPathsAfter,
  })
  return after?.path !== before.path
}

/** The notes and canvases holding a link that the move would redirect. A
 *  source missing from the path lists is left out, because the index can still
 *  list a note deleted moments ago, such as one deleted to free the
 *  destination, and a source that cannot be read aborts the move. */
const listRedirectedSources = (
  linksNamingDestination: readonly LinkFromSource[],
  pathLists: MovePathLists,
): string[] => {
  const listedPaths = new Set([...pathLists.allNotePaths, ...pathLists.allAssetPaths])
  return linksNamingDestination
    .filter((link) => listedPaths.has(link.source) && isRedirectedByMove(link, pathLists))
    .map((link) => link.source)
}

// ── Body rewriting ──────────────────────────────────────────────

type LinkMatch = ReturnType<typeof links.matchLinksInLine>[number]

/** Takes a link's target as Obsidian stores it, with its grammar, and returns
 *  its replacement, or null to leave the link unchanged. readsBack says whether
 *  a spelling, written into the link's own text, reads back as that spelling.
 *  Discovery and preflight use the same callback bound to the move's context. */
type RewriteLink = (params: RewriteLinkParams) => string | null

type RewriteLinkParams = {
  rawTarget: string
  grammar: LinkGrammar
  readsBack: (candidate: string) => boolean
}

/** Rewrites one matched wikilink, preserving the embed marker, heading, and
 *  alias; null when the target needs no change. */
const rewriteWikilinkText = (linkText: string, rewriteLink: RewriteLink): string | null => {
  const parts = links.splitWikilink(linkText)

  if (!parts) return null
  const newTarget = rewriteLink({
    rawTarget: parts.storedTarget,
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
 *  and suffix. */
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
}): TextEdit | null => {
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
}): TextEdit[] => {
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
  // Links are found outside inline code, so a link opener inside a code span
  // cannot swallow a link after it. Matches can nest (`[![a](b.png)](c.md)`),
  // but their edits never overlap, as applyTextEdits requires: the inner link
  // sits in the outer link's text, and the outer link's edit covers only its
  // destination.
  const edits = links
    .matchLinksInLine(line)
    .flatMap((linkMatch) => rewriteLinkMatch({ linkMatch, rewriteLink }))
  return { line: applyTextEdits(line, edits), linksRewritten: edits.length }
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

/** Rewrites the wikilinks in a note's property values, in the text before its
 *  body, and leaves the rest of that text as it is. Markdown links are body-only
 *  and left untouched. rewritePropertyTexts returns a block that is not valid
 *  YAML as it is, as Obsidian's metadata cache reads no properties in it. */
const rewritePropertyLinks = (
  textBeforeBody: string,
  rewriteLink: RewriteLink,
): { textBeforeBody: string; linksRewritten: number } => {
  // rewritePropertyTexts passes the values to a callback, so the tally is a
  // counter the callback adds to
  let linksRewritten = 0

  const rewrittenTextBeforeBody = rewritePropertyTexts(textBeforeBody, (value) => {
    // Frontmatter has no code fences/spans, so every wikilink match is live.
    const edits = links
      .matchWikilinks(value)
      .flatMap((linkMatch) => rewriteLinkMatch({ linkMatch, rewriteLink }))
    linksRewritten += edits.length
    return applyTextEdits(value, edits)
  })
  return { textBeforeBody: rewrittenTextBeforeBody, linksRewritten }
}

// ── Whole-note rewriting ────────────────────────────────────────

/** Rewrites all links (body + frontmatter) in a note's raw content. Returns the
 *  rewritten note only when something changed, so callers can skip no-op writes.
 *  The properties block gets LF line breaks and the body keeps its own, so a
 *  CRLF note comes back with mixed line endings. */
const rewriteNoteContent = (
  rawContent: string,
  rewriteLink: RewriteLink,
): { content: string; linksRewritten: number } | null => {
  const { textBeforeBody, body } = splitNoteKeepingBlock(rawContent)
  const bodyResult = rewriteBody(body, rewriteLink)
  const propertiesResult = rewritePropertyLinks(textBeforeBody, rewriteLink)
  const linksRewritten = bodyResult.linksRewritten + propertiesResult.linksRewritten

  if (linksRewritten === 0) return null
  const content = joinNoteKeepingBlock({
    textBeforeBody: propertiesResult.textBeforeBody,
    body: bodyResult.body,
  })
  return { content, linksRewritten }
}

/** Rewrites the links in a Canvas source: text cards through the body
 *  rewriter, and the exact paths of file cards and group backgrounds from the
 *  moved file's old path to its new one. Returns null when nothing changed. */
const rewriteCanvasContent = (params: {
  rawContent: string
  rewriteLink: RewriteLink
  oldTargetPath: string
  newTargetPath: string
}): { content: string; linksRewritten: number } | null => {
  return rewriteCanvasLinks({
    canvasJson: params.rawContent,
    rewriteCardText: (text) => {
      const { body, linksRewritten } = rewriteBody(text, params.rewriteLink)
      return { text: body, linksRewritten }
    },
    // Obsidian opens a file card, and draws a group background, by its exact
    // vault path, so only one holding the old path reaches the moved file; the
    // backlink scan matches them the same way.
    rewriteExactPath: (exactPath) => {
      return exactPath === params.oldTargetPath ? params.newTargetPath : null
    },
  })
}

/** The error a move aborts with when a note or Canvas it must rewrite cannot be
 *  planned. The message says which step failed:
 *  - "could not rewrite": the rewrite would leave `---` lines at the top of
 *    the note that the server cannot keep as properties. The error keeps its
 *    class, because the tool layer picks the remedy it appends by that class
 *    (tool-helpers.ts).
 *  - "could not read": any other failure. */
const buildMoveAbortError = (params: { subject: string; error: unknown }): Error => {
  const { subject, error } = params

  if (error instanceof UnkeepableOpeningBlockError) {
    return new UnkeepableOpeningBlockError(
      `move aborted: could not rewrite ${subject}: ${error.message}. Nothing was written.`,
      { cause: error },
    )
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
 *  filesystem error's form, which the path tools' "filesystem error code"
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
 *    EEXIST when the destination appeared after moveNoteOrFile found it free
 *    inside the lock.
 *  - Where the link is not made (a Windows-drive bind mount, or a link that
 *    fails for any reason but a taken name), atomicCopyFileExclusive
 *    streams the bytes into a staged temp name, so a file of any size moves
 *    without being held in memory, then publishes it without replacing a file
 *    already there. A copy takes the source's mode through movedModeOption,
 *    except on a Windows-drive bind mount, so a private file (0600) is never
 *    readable by others at its new name. */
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
    } catch (linkError) {
      if (isErrnoException(linkError, "EEXIST")) throw linkError

      // EXDEV, a destination folder mounted from another filesystem inside the
      // vault, is the ordinary reason to copy. Any other failure is logged: a
      // disk without hard links, or Linux's fs.protected_hardlinks refusing a
      // file the server reads but does not own.
      if (!isErrnoException(linkError, "EXDEV")) {
        logger.warn("could not hard-link the moved file, so it is copied instead", {
          path: newFullPath,
          error: describeError(linkError),
        })
      }
    }
  }

  // The copy is still published by link: fs.protected_hardlinks refuses only a
  // file the server does not own, and the server owns the staged copy.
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

/** What a move's error adds when a file was left alone because its earlier text
 *  could not be kept: why that was, which the owner has to fix first. */
const formatTextNotKeptSuffix = (error: unknown): string => {
  return error instanceof EarlierTextNotKeptError ? ` ${error.message}.` : ""
}

/** What both commits take. */
type CommitParams = {
  oldFullPath: string
  newFullPath: string
  oldPath: string
  newPath: string
  moved: MovedContent
  hardLinksSupported: boolean
} & ChangeRecording

/** Puts the moved note or file at a destination that is not a letter-case
 *  rename of its source.
 *  - A note's content is written exclusively and a file goes through
 *    placeFileBytes, so a destination that appeared after moveNoteOrFile found
 *    it free inside the lock is never replaced.
 *  - Where the link is not made (a Windows-drive bind mount, or a link that
 *    fails for any reason but a taken name), a writer outside the server that
 *    replaces the destination in the instant before the publish is
 *    overwritten.
 *  Returns how many of the note's own links it rewrote, or 0 for a file. When it
 *  throws, it has not changed the old note or file, and a disk that reported a
 *  false failure can have created the new one. */
const commitDestination = async (params: CommitParams, logger: Logger): Promise<number> => {
  const { oldFullPath, newFullPath, oldPath, newPath, moved, hardLinksSupported } = params

  const placeAtDestination = async (): Promise<number> => {
    try {
      if (moved.kind === "file") {
        await placeFileBytes({ oldFullPath, newFullPath, hardLinksSupported }, logger)
        return 0
      }

      // The note is written as new content rather than linked, so its mode has to
      // be carried over.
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
      return moved.linksRewritten
    } catch (error) {
      if (isErrnoException(error, "EEXIST")) {
        throw new Error(`destination exists: "${newPath}"`, {
          cause: error,
        })
      }
      logger.error(
        `${moved.kind} move aborted: could not write the ${moved.kind} to its new path`,
        {
          from: oldPath,
          to: newPath,
          error: describeError(error),
        },
      )
      // A disk can report a failure for a file it did create, and another program
      // can change the old path meanwhile, so the message only says what is certain
      throw new Error(
        `move aborted: could not write to "${newPath}". The server did not change "${oldPath}".`,
        { cause: error },
      )
    }
  }

  const change = {
    kind: "moved" as const,
    fullPath: oldFullPath,
    newFullPath,
    ...(moved.kind === "note" && { newContent: moved.content }),
  }
  return params.changeRecorder.recordChange({ change, applyChange: placeAtDestination }, logger)
}

/** Gives the moved note or file its new letter case, then saves a note's own
 *  rewritten links over it. The old name is gone when this returns. Version
 *  history records the rename and the save as two changes and lists them as one
 *  (version-history-factory.ts). Returns how many of the note's own links it rewrote. */
const commitLetterCaseRename = async (
  params: CommitParams &
    Pick<MoveParams, "vaultPath" | "syncClient"> & {
      rewriteMovedNote: (rawContent: string) => ReturnType<typeof rewriteNoteContent>
    },
  logger: Logger,
): Promise<number> => {
  const { vaultPath, oldFullPath, newFullPath, oldPath, newPath, moved, changeRecorder } = params

  const renameLetterCase = (): Promise<void> => {
    return letterCaseRenamer.renameLetterCase(
      {
        vaultPath,
        oldPath,
        newPath,
        kind: moved.kind,
        hardLinksSupported: params.hardLinksSupported,
        syncClient: params.syncClient,
      },
      logger,
    )
  }
  await changeRecorder.recordChange(
    {
      change: { kind: "moved", fullPath: oldFullPath, newFullPath },
      applyChange: renameLetterCase,
    },
    logger,
  )

  const needsOwnLinksRewritten = moved.kind === "note" && moved.linksRewritten > 0

  if (!needsOwnLinksRewritten) return 0

  // The note is read again, because the planned text can be old by now. Another
  // program can save the note before it is parked, and on a Docker Desktop mount
  // a save at the new spelling can reach the parked note (letter-case-renamer.ts).
  try {
    const rewrite = params.rewriteMovedNote(await readFile(newFullPath, "utf8"))

    if (!rewrite) return 0
    await atomicWriteFile(
      { filePath: newFullPath, content: rewrite.content, changeRecorder },
      logger,
    )
    return rewrite.linksRewritten
  } catch (error) {
    logger.error("note move failed while rewriting the renamed note's links", {
      from: oldPath,
      to: newPath,
      error: describeError(error),
    })
    throw new Error(
      `move incomplete: renamed to "${newPath}" but its own links still use the old casing.${formatTextNotKeptSuffix(error)} Edit the note to update them.`,
      { cause: error },
    )
  }
}

/** Caps concurrent file handles during rewriting and filesystem scanning. */
const REWRITE_CONCURRENCY = 10

/** Max retries when the filesystem scan discovers backlink sources the index
 *  missed — each retry expands the lock set and re-verifies. */
const MAX_BACKLINK_VERIFY_RETRIES = 3

/** Every folded spelling that a link writing `linkableName` (one of
 *  listLinkableNames's names) can take in a note's or Canvas's text, for a
 *  substring pre-filter before the full parse. A link that percent-encodes,
 *  escapes or references the name's characters holds the plain name in the
 *  decoded view someSearchableViewHolds tries, except an embed with a
 *  malformed escape, which Obsidian stores with its percent text undecoded. */
const listFoldedNameSpellings = (linkableName: string): string[] => {
  // Pre-filter names are folded so a link in another letter case or accent
  // spelling is never skipped before the resolver runs. The sigma fold
  // matches a note's stem to a link that writes the name before ".md", where a
  // capital sigma ending the name lowercases to σ rather than ς.
  const foldedName = links.foldLinkText(linkableName)
  // A Canvas stores its links inside JSON strings, which escape `"` and `\`.
  // JSON.stringify applies that escaping; the slice drops the quotes it adds
  // around the string.
  const jsonEscapedName = JSON.stringify(linkableName).slice(1, -1)
  const foldedJsonEscapedName = links.foldLinkText(jsonEscapedName)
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

  return [foldedName, foldedJsonEscapedName, lowercaseAsciiEscapedName]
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
 *  2. for a Canvas, its JSON strings unescaped, the form in which an exact
 *     path and a wikilink store a name (`Q\u0026A.md` reads as `Q&A.md`);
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

/** Matches a wikilink whose YAML spelling can hide its name: a doubled apostrophe
 *  in single quotes (`'[[Don''t]]'`), a `\` escape in double quotes
 *  (`"[[Caf\xE9]]"`), or a line break where a long value folds. It stops at the
 *  next `[[`, so a block of unclosed brackets is read once. */
const LINK_IN_YAML_SPELLING = /\[\[(?:[^[\]\\\n']|'(?!')|\[(?!\[)|\](?!\]))*(?:''|\\|\n)/

const propertiesCouldHideLinkName = (params: { path: string; content: string }): boolean => {
  if (isCanvasPath(params.path)) return false
  const propertiesText = splitNoteKeepingBlock(params.content).textBeforeBody

  // A YAML escape can hide the opening brackets too, so those values need a
  // parse even when no literal wikilink opener is visible.
  return propertiesText.includes("\\") || LINK_IN_YAML_SPELLING.test(propertiesText)
}

/** The names a link that reaches a note or file at `path` can write, before the
 *  pre-filter folds them: a note's stem; a file's full name and its stem, since
 *  `![[photo.png]]` and `[[photo]]` both reach `photo.png`. */
const listLinkableNames = (params: { path: string; movedKind: MovedKind }): string[] => {
  const fileName = posix.basename(params.path)

  if (params.movedKind === "note") return [posix.basename(params.path, ".md")]
  const stem = links.stripExtension(fileName)
  return stem === fileName ? [fileName] : [fileName, stem]
}

/** Scans the vault's notes and Canvas files for ones the move has to rewrite and
 *  the caller did not already know about: the ones the preflight rewriter changes.
 *  - A name substring pre-filter runs before the parse. It looks for the old
 *    name and the new one, because a link the move redirects writes the new one.
 *    A note whose properties can hide a name passes it.
 *  - An unreadable file or malformed Canvas is logged and skipped. Other
 *    rewrite failures stop the move before anything is written. */
const discoverBacklinksFromFilesystem = async (
  params: {
    vaultPath: string
    oldPath: string
    newPath: string
    movedKind: MovedKind
    pathLists: MovePathLists
    rewriteSource: (params: {
      source: string
      rawContent: string
    }) => ReturnType<typeof rewriteNoteContent>
    knownPaths: ReadonlySet<string>
  },
  logger: Logger,
): Promise<string[]> => {
  const { vaultPath, oldPath, newPath, movedKind, pathLists, knownPaths } = params
  const linkableNames = [oldPath, newPath].flatMap((path) => {
    return listLinkableNames({ path, movedKind })
  })
  // Each spelling is searched for once. A move to another folder keeps the name,
  // and the three spellings of a plain ASCII name are the same text.
  const foldedSpellings = linkableNames.flatMap(listFoldedNameSpellings)
  const foldedNameSpellings = [...new Set(foldedSpellings)]
  const holdsNameSpelling = (view: string): boolean => {
    const foldedView = links.foldLinkText(view)
    return foldedNameSpellings.some((spelling) => foldedView.includes(spelling))
  }

  const candidatePaths = [
    ...pathLists.allNotePaths,
    ...pathLists.allAssetPaths.filter(isCanvasPath),
  ]
  // The moved path is never its own backlink source: a moved note's own links
  // are rewritten separately, and a moved file's content is never edited.
  const isUnknownSource = (candidatePath: string): boolean => {
    return candidatePath !== oldPath && !knownPaths.has(candidatePath)
  }
  const pathsToScan = candidatePaths.filter(isUnknownSource)
  const readSourceForScan = async (candidatePath: string): Promise<string | null> => {
    try {
      return await readFile(resolveStoredPath(vaultPath, candidatePath), "utf8")
    } catch (error) {
      logger.warn("backlink scan: skipping a file that could not be read or parsed", {
        path: candidatePath,
        error: describeError(error),
      })
      return null
    }
  }
  const findSourceToRewrite = async (candidatePath: string): Promise<string | null> => {
    const rawContent = await readSourceForScan(candidatePath)

    if (rawContent === null) return null
    const candidate = { path: candidatePath, content: rawContent }
    const couldNeedRewrite =
      someSearchableViewHolds({ ...candidate, holdsSpelling: holdsNameSpelling }) ||
      propertiesCouldHideLinkName(candidate)

    if (!couldNeedRewrite) return null
    try {
      const rewrite = params.rewriteSource({ source: candidatePath, rawContent })
      return rewrite && candidatePath
    } catch (error) {
      // Preflight names a source whose rewritten properties cannot be saved.
      if (error instanceof UnkeepableOpeningBlockError) return candidatePath
      const canvasCannotParse =
        isCanvasPath(candidatePath) && error instanceof Error && error.cause instanceof SyntaxError

      if (!canvasCannotParse) {
        logger.error("backlink scan: could not rewrite a file", {
          path: candidatePath,
          error: describeError(error),
        })
        throw new Error(
          `move aborted: could not rewrite backlink source "${candidatePath}". Nothing was written.`,
          { cause: error },
        )
      }
      logger.warn("backlink scan: skipping a file that could not be read or parsed", {
        path: candidatePath,
        error: describeError(error),
      })
      return null
    }
  }
  const scanResults = await mapWithConcurrency({
    items: pathsToScan,
    concurrency: REWRITE_CONCURRENCY,
    mapper: findSourceToRewrite,
  })

  return scanResults.filter((sourcePath) => sourcePath !== null)
}

/** Also true for two Unicode forms of one name and for "Maße" and "Masse",
 *  because a Mac's disk holds each pair as one file too. */
const differOnlyInLetterCase = (params: { oldPath: string; newPath: string }): boolean => {
  return foldPathAsMacDisk(params.oldPath) === foldPathAsMacDisk(params.newPath)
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
  /** The links in the vault that write newPath's file name, whichever file they
   *  reach now. The move can take one from its file. A Canvas's exact paths are
   *  left out, because a move cannot redirect them. */
  linksNamingDestination: readonly LinkFromSource[]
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
} & ChangeRecording

/** Moves a note or a file and rewrites every link across the vault that
 *  resolves to it or that it would take from another file.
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
 *  checkSourceEntry runs inside the lock after the hidden and protected
 *  checks, with the names the source's entry is stored under and its full
 *  path, so a wrapper can judge the kind and size of the entry that spelling
 *  opens while no other server write can change it. */
const moveNoteOrFile = async (
  params: MoveParams & {
    movedKind: MovedKind
    checkSourceEntry?: (source: { oldStoredPath: StoredPath; oldFullPath: string }) => Promise<void>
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

  const isLetterCaseRename = differOnlyInLetterCase({ oldPath: listedOldPath, newPath })

  if (isLetterCaseRename) assertKeepsFolderLetterCase({ oldPath: listedOldPath, newPath })

  const oldFullPath = resolveStoredPath(vaultPath, listedOldPath)
  const newFullPath = resolveSafePath(vaultPath, newPath)

  const movedKindPathsAfter = movedKindPaths.map((path) =>
    path === listedOldPath ? newPath : path,
  )
  const pathLists: MovePathLists = {
    allNotePaths,
    allNotePathsAfter: movedKind === "note" ? movedKindPathsAfter : allNotePaths,
    allAssetPaths,
    allAssetPathsAfter: movedKind === "file" ? movedKindPathsAfter : allAssetPaths,
  }

  // Bind rewriteTarget to a context for one source note, producing a simple
  // callback. Backlink sources stay put (before === after); the moved note
  // shifts old → new.
  const rewriteLinkForSource = (sourceLocation: { before: string; after: string }): RewriteLink => {
    const context: RewriteContext = {
      movedKind,
      oldSourcePath: sourceLocation.before,
      newSourcePath: sourceLocation.after,
      oldTargetPath: listedOldPath,
      newTargetPath: newPath,
      ...pathLists,
    }
    return (rewriteParams) => rewriteTarget(rewriteParams, context)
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
        oldTargetPath: listedOldPath,
        newTargetPath: newPath,
      })
    }
    return rewriteNoteContent(rawContent, rewriteLink)
  }

  // ── Backlink verification + retry loop ──────────────────────────
  // The backlink set from the index can miss a note: one written moments ago,
  // or one whose only link is inside a Templater expression, which the index
  // skips. From here on, a note whose link the move would
  // redirect counts as a backlink source. Under the lock, the
  // filesystem is scanned to verify completeness. If new sources are found,
  // the lock releases, the set expands, and the lock reacquires — capped at
  // MAX_BACKLINK_VERIFY_RETRIES.

  const backlinkSourcePaths = [
    ...params.backlinkSources,
    ...listRedirectedSources(params.linksNamingDestination, pathLists),
  ]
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
        await params.checkSourceEntry?.({ oldStoredPath: storedPaths.oldStoredPath, oldFullPath })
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
            oldPath: listedOldPath,
            newPath,
            movedKind,
            pathLists,
            rewriteSource: rewriteBacklinkSource,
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

        // True where the new spelling opens the source itself, as on a Mac's
        // disk. Two hard links to one file are two stored names, so a link at
        // the new spelling still counts as an existing destination.
        const destinationIsSource =
          isLetterCaseRename && storedPaths.newStoredPath.names.join("/") === listedOldPath

        // lstat, so a broken symlink counts as taken. A letter-case rename would
        // otherwise find it only after parking the source in .vault-cortex-tmp/.
        if (!destinationIsSource && (await lstatOrNull(newFullPath))) {
          throw new Error(`destination exists: "${newPath}"`)
        }

        // ── Preflight: read every file and compute its rewrite, mutating nothing. ──

        /** Rewrites the moved note's own links for its new path. A letter-case
         *  rename runs it again on the text it reads after its wait, so an
         *  edit made during the wait is kept. */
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

        const { nameAdvisories } = await checkNewNamesAndCreateParents({
          vaultPath,
          fullPath: newFullPath,
          sourcePath: listedOldPath,
          // The old name is the one sibling a letter-case rename may collide
          // with, because the rename takes it away. On any other move, a
          // sibling with that name is another note or file.
          ignoredSiblingName: isLetterCaseRename ? posix.basename(listedOldPath) : undefined,
        })

        const { changeRecorder } = params
        const commitParams: CommitParams = {
          oldFullPath,
          newFullPath,
          oldPath: listedOldPath,
          newPath,
          moved,
          hardLinksSupported: !params.windowsBindMount,
          changeRecorder,
        }

        const movedLinksRewritten = isLetterCaseRename
          ? await commitLetterCaseRename(
              { ...commitParams, vaultPath, syncClient: params.syncClient, rewriteMovedNote },
              logger,
            )
          : await commitDestination(commitParams, logger)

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
                { filePath: rewrite.fullPath, content: rewrite.content, changeRecorder },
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
                `move incomplete: failed updating "${planned.source}" (${sourcesWritten}/${plannedRewrites.length} sources written).${formatTextNotKeptSuffix(error)} ${partialStateRemediation}`,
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
            // The move's own record holds the old file's text, so the recorder
            // records this delete only when an edit has reached the old path since.
            await changeRecorder.recordChange(
              {
                change: { kind: "deleted", fullPath: oldFullPath },
                applyChange: () => unlink(oldFullPath),
              },
              logger,
            )
          } catch (error) {
            logger.error(`${movedKind} move failed while deleting the original ${movedKind}`, {
              from: listedOldPath,
              to: newPath,
              sourcesUpdated: writtenRewrites.length,
              linksUpdated,
              error: describeError(error),
            })
            throw new Error(
              `move incomplete: "${newPath}" written but could not delete "${listedOldPath}".${formatTextNotKeptSuffix(error)} Delete "${listedOldPath}" manually to finish.`,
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
            ...(nameAdvisories.length > 0 && { advisories: nameAdvisories }),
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
 *  refusal, and a new name keeps the spelling checked above.
 *
 *  With maxTextBytes set, an image or PDF over that size keeps an image or PDF
 *  extension. The readers of every other kind (the canvas parse, text search,
 *  the link scan of each move) are sized for files a client writes as text,
 *  and an upload link takes an image or PDF up to MAX_FILE_BYTES (50 MiB by
 *  default). */
const moveFile = async (
  params: MoveParams & {
    /** The largest file a client can write as text; unset when no client can
     *  write a larger image or PDF. */
    maxTextBytes?: number
  },
  logger: Logger,
): Promise<MoveResult> => {
  const { vaultPath, oldPath, newPath, maxTextBytes } = params
  const canonicalOldPath = resolveVaultRelativePath({ vaultPath, notePath: oldPath })
  const canonicalNewPath = resolveVaultRelativePath({ vaultPath, notePath: newPath })
  assertNotMarkdownNote({ resolvedPath: canonicalOldPath.toLowerCase(), path: oldPath })
  assertNotMarkdownNote({ resolvedPath: canonicalNewPath.toLowerCase(), path: newPath })
  assertNewNameNotSavedAsNote({ createdPath: canonicalNewPath, path: newPath })

  const destinationIsImageOrPdf = assetOperations.isImageOrPdfPath(canonicalNewPath)

  const checkSourceEntry = async (source: {
    oldStoredPath: StoredPath
    oldFullPath: string
  }): Promise<void> => {
    const storedOldPath = source.oldStoredPath.names.join("/")
    assertNotMarkdownNote({ resolvedPath: storedOldPath.toLowerCase(), path: oldPath })
    // A mount that folds letter case can open an image under a spelling that is
    // no image name ("big.gıf" opens "big.gif" on NTFS), so the stored name
    // counts as well as the one sent.
    const sourceIsImageOrPdf =
      assetOperations.isImageOrPdfPath(canonicalOldPath) ||
      assetOperations.isImageOrPdfPath(storedOldPath)

    if (!maxTextBytes || !sourceIsImageOrPdf || destinationIsImageOrPdf) return

    // Read under the move's lock, so an upload over the source is refused
    // until the move has renamed it.
    const sourceStats = await statOrNull(source.oldFullPath)

    // A missing source or a folder is left to the move's not-found refusal.
    if (!sourceStats?.isFile() || sourceStats.size <= maxTextBytes) return
    throw new Error(
      `cannot move "${oldPath}" to "${newPath}": it is ${sourceStats.size} bytes, and an image or PDF over ${maxTextBytes} bytes keeps an image or PDF extension`,
    )
  }
  return moveNoteOrFile({ ...params, movedKind: "file", checkSourceEntry }, logger)
}

/** The moves running now, each from before it lists the vault to its last save. */
const runningMoves = new Set<{ vaultPath: string; isLetterCaseRename: boolean }>()

/** Runs a whole move, its listing of the vault included, unless it would overlap a
 *  letter-case rename in the same vault. Both paths are canonical.
 *  - Such a rename takes its note or file out of the vault for seconds
 *    (letter-case-renamer.ts). A move that lists and scans the vault meanwhile
 *    would miss it, and leave the links in a missed note or Canvas broken.
 *  - The later call is refused, as it is when a file lock is taken.
 *  - Ordinary moves can overlap, because nothing is missing while they run. */
const runUnlessLetterCaseRenameOverlaps = async <T>(
  params: { vaultPath: string; oldPath: string; newPath: string },
  listVaultAndMove: () => Promise<T>,
): Promise<T> => {
  const { vaultPath } = params
  const isLetterCaseRename = differOnlyInLetterCase(params)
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
