/** Rewrites the links of one note or canvas for a move, and lists the links it
 *  holds. It reads no file and writes none: a move hands it the text and the
 *  vault's paths before and after the move.
 *
 *  Reuses the link grammar, parsing, destination encoding and resolution from
 *  links.ts, so the rewriter and the indexer read links alike, except inside the
 *  expressions of the Templater plugin (`<% … %>`): the indexer's
 *  links.extractFromBody skips a link in one, and links.matchLinksInLine, which
 *  this module calls, finds it.
 *
 *  Building blocks first, whole files last:
 *    1. Target classification — decides IF a link needs rewriting and what form
 *       (basename, absolute, relative) the replacement should take.
 *    2. Body rewriting — walks each line, skipping code blocks and inline code,
 *       rewrites wikilinks and markdown links via the target classifier.
 *    3. Frontmatter rewriting — rewrites wikilinks inside frontmatter values
 *       (strings, arrays, nested objects). Markdown links are body-only.
 *    4. Whole-note rewriting — combines body + frontmatter into one call; returns
 *       null when nothing changed so the caller can skip the write. A Canvas
 *       source is rewritten as JSON instead: its text cards through the body
 *       rewriter, and file cards and group backgrounds that hold a moved path
 *       get its new path. */

import { posix } from "node:path"
import { joinNoteKeepingBlock, splitNoteKeepingBlock } from "./frontmatter.js"
import { rewritePropertyTexts } from "./properties-block-edits.js"
import { links } from "./links.js"
import { classifyLines } from "./lines.js"
import { extractCanvasLinks, rewriteCanvasLinks } from "./canvas.js"
import { isCanvasPath } from "./file-kinds.js"
import { applyTextEdits, type TextEdit } from "../../utils/apply-text-edits.js"
import { toComposedUnicode } from "../../utils/to-composed-unicode.js"

/** The vault's paths before a move and after it. Build one with
 *  listPathsBeforeAndAfterMove. */
export type PathsBeforeAndAfterMove = {
  /** Every note path and every file path in the vault, before the move and after
   *  it. */
  allNotePaths: readonly string[]
  allNotePathsAfter: readonly string[]
  allAssetPaths: readonly string[]
  allAssetPathsAfter: readonly string[]
  /** The new path of each moved note and file, by its old path. One path names
   *  a note or a file, never both, so the map needs no kind. */
  newPathsByOldPath: ReadonlyMap<string, string>
  /** The names of the links that can reach a moved note or file, at its old path
   *  or its new one (links.listLinkNamesReaching). In a file that keeps its place,
   *  a link with any other name reaches the same file before and after. */
  linkNamesMoveCanAffect: ReadonlySet<string>
}

export const listPathsBeforeAndAfterMove = (params: {
  allNotePaths: readonly string[]
  allAssetPaths: readonly string[]
  newPathsByOldPath: ReadonlyMap<string, string>
}): PathsBeforeAndAfterMove => {
  const { allNotePaths, allAssetPaths, newPathsByOldPath } = params
  const toPathAfterMove = (path: string): string => newPathsByOldPath.get(path) ?? path
  const oldAndNewPaths = [...newPathsByOldPath.keys(), ...newPathsByOldPath.values()]
  return {
    allNotePaths,
    allNotePathsAfter: allNotePaths.map(toPathAfterMove),
    allAssetPaths,
    allAssetPathsAfter: allAssetPaths.map(toPathAfterMove),
    newPathsByOldPath,
    linkNamesMoveCanAffect: new Set(oldAndNewPaths.flatMap(links.listLinkNamesReaching)),
  }
}

/** Context for rewriting the links of one note or canvas, the source.
 *  oldSourcePath is where its links resolve from before the move, and
 *  newSourcePath is where they resolve from afterwards. The two differ only for
 *  a source that itself moves, which shifts how its relative links resolve. */
type RewriteContext = PathsBeforeAndAfterMove & {
  oldSourcePath: string
  newSourcePath: string
}

/** Which of Obsidian's link forms a raw target used to resolve, so the
 *  replacement can be written back in the same style.
 *  The absolute form names the path from the vault root. A link may write it
 *  with a leading slash, and a replacement writes it without one.
 *  The basename form also stands for a partial path, such as `[[sub/Note]]` for
 *  `A/sub/Note.md`. Its replacement is the bare name when that reaches the
 *  file. */
type LinkForm = "basename" | "absolute" | "relative"

/** Which link grammar a replacement is written back into. Markdown links
 *  carry their extension ([text](Note.md), ![alt](photo.png)); wikilinks to
 *  notes drop it ([[Note]]). */
type LinkGrammar = "wikilink" | "markdown"

/** A link's target as Obsidian stores it, with its grammar. readsBack says
 *  whether a spelling, written into the link's own text, reads back as that
 *  spelling. */
type LinkToRewrite = {
  rawTarget: string
  grammar: LinkGrammar
  readsBack: (candidate: string) => boolean
}

/** Returns a link's replacement target, or null to leave the link unchanged. A
 *  move binds chooseNewTarget to its paths, and extractLinks passes a function
 *  that records each target and changes nothing. */
type ChooseNewTarget = (link: LinkToRewrite) => string | null

// ── Target classification + construction ────────────────────────

/** Whether a link writes the whole name of the file it reaches, extension
 *  included, in any letter case and accent form. `[[photo.png]]` does not when
 *  it reaches `photo.png.webp`. */
const writesWholeFileName = (params: { rawTarget: string; resolvedPath: string }): boolean => {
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
  const targetWithExtension = writesWholeFileName({ rawTarget, resolvedPath: resolvedTarget })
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
 *     link always keeps its extension state, so it gets no third spelling;
 *  4. the file name alone, with and without the extension as in steps 2 and 3.
 *     This serves a folder whose name no link can write: `[[C#/Plan]]` names a
 *     heading in a note `C`, and `[[Plan]]` reaches `C#/Plan.md` when no other
 *     `Plan.md` takes it.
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
  const bareNameSpellings = vaultAbsoluteSpellings.map((path) => posix.basename(path))
  return [...vaultAbsoluteSpellings, ...bareNameSpellings].find(resolvesToDesired) ?? null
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
 *  not pass for `photo.jpg.webp`.
 *  A match on the end of a name, as `oto.png` has in `photo.png`, does no harm,
 *  because the caller also requires that the link reaches this file. */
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

/** Whether the file name a link writes needs no change.
 *  - When the move changes the file name, even only in letter case, the link must
 *    write the new name in its own letter case. After a rename from Foo.md to
 *    foo.md, [[Foo]] still reaches foo.md, yet it is rewritten to [[foo]].
 *  - A move that keeps the file name leaves [[real]] alone, as Obsidian does on a
 *    folder move. */
const needsNoNameUpdate = (params: {
  rawTarget: string
  targetPathBefore: string
  desiredTarget: string
  keepsExtension: boolean
}): boolean => {
  const { rawTarget, targetPathBefore, desiredTarget, keepsExtension } = params
  const keepsFileName = posix.basename(targetPathBefore) === posix.basename(desiredTarget)

  if (keepsFileName) return true
  return linkWritesNewNameExactly({ rawTarget, newTargetPath: desiredTarget, keepsExtension })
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
 *  In order, a link stays as written when:
 *  1. it reaches nothing before the move;
 *  2. neither the source nor the target moves, the link omits its asset
 *     target's extension, and a note takes it;
 *  3. it still reaches the right file, needs no name update, and any ./ or ../
 *     path that named the file before the move still names it afterwards;
 *  4. no spelling reaches the right file from the new location.
 *
 *  The right file is the one the link reached before the move, at its new path if
 *  it moved. So a link to a file that stays changes only when its own note moves,
 *  or when the moved file would take it: a `real.md` moved under the linking
 *  note's folder takes `[[real]]` from `m/real.md`. A target matching both a note
 *  and an asset resolves to the note. */
const chooseNewTarget = (link: LinkToRewrite, context: RewriteContext): string | null => {
  const { rawTarget, grammar, readsBack } = link

  const resolvedTargetBefore = links.resolveNoteOrAsset({
    target: rawTarget,
    allPaths: context.allNotePaths,
    allAssetPaths: context.allAssetPaths,
    sourcePath: context.oldSourcePath,
  })

  if (resolvedTargetBefore === null) return null

  const { kind: targetKind, path: targetPathBefore } = resolvedTargetBefore

  // Follow a moved note or file to its new location; every other target
  // keeps its resolved path, and the rewrite below only re-expresses how the
  // link reaches it.
  const movedTargetPath = context.newPathsByOldPath.get(targetPathBefore)
  const desiredTarget = movedTargetPath ?? targetPathBefore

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
  const writesResolvedName = writesWholeFileName({ rawTarget, resolvedPath: targetPathBefore })
  const reachesFileWithoutExtension = targetKind === "asset" && !writesResolvedName
  const sourceStays = context.oldSourcePath === context.newSourcePath
  const neitherEndMoves = sourceStays && !movedTargetPath
  const givesWayToNote =
    neitherEndMoves && reachesFileWithoutExtension && resolveAfterMove(rawTarget)?.kind === "note"

  if (givesWayToNote) return null

  const form = classifyLinkForm({
    rawTarget,
    sourcePath: context.oldSourcePath,
    resolvedTarget: targetPathBefore,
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
  const keepExtension = grammarWritesExtension && writesResolvedName

  // The three checks below decide whether the link can stay as written.
  const staysAsWritten =
    resolveFromNewSource(rawTarget) === desiredTarget &&
    needsNoNameUpdate({
      rawTarget,
      targetPathBefore,
      desiredTarget,
      keepsExtension: keepExtension,
    }) &&
    relativePathStillNamesTarget({
      rawTarget,
      formBeforeMove: form,
      newSourcePath: context.newSourcePath,
      desiredTarget,
    })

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

// ── Body rewriting ──────────────────────────────────────────────

type LinkMatch = ReturnType<typeof links.matchLinksInLine>[number]

/** Rewrites one matched wikilink, preserving the embed marker, heading, and
 *  alias; null when the target needs no change. */
const rewriteWikilinkText = (linkText: string, chooseTarget: ChooseNewTarget): string | null => {
  const parts = links.splitWikilink(linkText)

  if (!parts) return null
  const newTarget = chooseTarget({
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
  chooseTarget: ChooseNewTarget
}): TextEdit | null => {
  const { linkText, chooseTarget } = params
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
  const newTarget = chooseTarget({
    rawTarget: parts.storedTarget,
    grammar: "markdown",
    readsBack: (candidate) => Boolean(findWrittenDestination(candidate)),
  })

  if (newTarget === null) return null
  const written = findWrittenDestination(newTarget)

  // chooseTarget returns only a spelling its readsBack accepted.
  if (!written) throw new Error("chooseTarget returned a spelling no destination carries")
  return { start: targetStart, end: headingEnd, replacement: written.destination }
}

/** The edits one matched link needs, offset into its line: none, or one. */
const rewriteLinkMatch = (params: {
  linkMatch: LinkMatch
  chooseTarget: ChooseNewTarget
}): TextEdit[] => {
  const { linkMatch, chooseTarget } = params

  if (linkMatch.kind === "wikilink") {
    const replacement = rewriteWikilinkText(linkMatch.text, chooseTarget)

    if (replacement === null) return []
    return [{ start: linkMatch.start, end: linkMatch.end, replacement }]
  }

  const destinationEdit = rewriteMarkdownDestination({ linkText: linkMatch.text, chooseTarget })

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
  chooseTarget: ChooseNewTarget,
): { line: string; linksRewritten: number } => {
  // Links are found outside inline code, so a link opener inside a code span
  // cannot swallow a link after it. Matches can nest (`[![a](b.png)](c.md)`),
  // but their edits never overlap, as applyTextEdits requires: the inner link
  // sits in the outer link's text, and the outer link's edit covers only its
  // destination.
  const edits = links
    .matchLinksInLine(line)
    .flatMap((linkMatch) => rewriteLinkMatch({ linkMatch, chooseTarget }))
  return { line: applyTextEdits(line, edits), linksRewritten: edits.length }
}

/** Rewrites every link in a note body, skipping fenced code blocks. */
const rewriteBody = (
  body: string,
  chooseTarget: ChooseNewTarget,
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
    const rewrite = rewriteBodyLine(text, chooseTarget)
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
  chooseTarget: ChooseNewTarget,
): { textBeforeBody: string; linksRewritten: number } => {
  // rewritePropertyTexts passes the values to a callback, so the tally is a
  // counter the callback adds to
  let linksRewritten = 0

  const rewrittenTextBeforeBody = rewritePropertyTexts(textBeforeBody, (value) => {
    // Frontmatter has no code fences/spans, so every wikilink match is live.
    const edits = links
      .matchWikilinks(value)
      .flatMap((linkMatch) => rewriteLinkMatch({ linkMatch, chooseTarget }))
    linksRewritten += edits.length
    return applyTextEdits(value, edits)
  })
  return { textBeforeBody: rewrittenTextBeforeBody, linksRewritten }
}

// ── Whole-note rewriting ────────────────────────────────────────

/** A note or canvas with its links rewritten, and how many changed. */
export type LinkRewrite = { content: string; linksRewritten: number }

/** Rewrites all links (body + frontmatter) in a note's raw content. Returns the
 *  rewritten note only when something changed, so callers can skip no-op writes.
 *  The properties block gets LF line breaks and the body keeps its own, so a
 *  CRLF note comes back with mixed line endings. */
const rewriteNoteContent = (
  rawContent: string,
  chooseTarget: ChooseNewTarget,
): LinkRewrite | null => {
  const { textBeforeBody, body } = splitNoteKeepingBlock(rawContent)
  const bodyResult = rewriteBody(body, chooseTarget)
  const propertiesResult = rewritePropertyLinks(textBeforeBody, chooseTarget)
  const linksRewritten = bodyResult.linksRewritten + propertiesResult.linksRewritten

  if (linksRewritten === 0) return null
  const content = joinNoteKeepingBlock({
    textBeforeBody: propertiesResult.textBeforeBody,
    body: bodyResult.body,
  })
  return { content, linksRewritten }
}

/** Rewrites the links in a Canvas source: text cards through the body
 *  rewriter, and the exact paths of file cards and group backgrounds from a
 *  moved note or file's old path to its new one. Returns null when nothing
 *  changed. */
const rewriteCanvasContent = (params: {
  rawContent: string
  chooseTarget: ChooseNewTarget
  newPathsByOldPath: ReadonlyMap<string, string>
}): LinkRewrite | null => {
  return rewriteCanvasLinks({
    canvasJson: params.rawContent,
    rewriteCardText: (text) => {
      const { body, linksRewritten } = rewriteBody(text, params.chooseTarget)
      return { text: body, linksRewritten }
    },
    // Obsidian opens a file card, and draws a group background, by its exact
    // vault path, so only one holding an old path reaches a moved note or
    // file; the backlink scan matches them the same way.
    rewriteExactPath: (exactPath) => params.newPathsByOldPath.get(exactPath) ?? null,
  })
}

/** Rewrites the links in one note or canvas for a move, a moved one included.
 *  `sourcePath` is the file's path before the move. Returns null when no link
 *  changes. Throws on a canvas whose JSON does not parse. */
export const rewriteLinksForMove = (
  params: { sourcePath: string; rawContent: string },
  pathsBeforeAndAfter: PathsBeforeAndAfterMove,
): LinkRewrite | null => {
  const { sourcePath, rawContent } = params
  const { newPathsByOldPath } = pathsBeforeAndAfter
  const sourceMoves = newPathsByOldPath.has(sourcePath)
  const context: RewriteContext = {
    ...pathsBeforeAndAfter,
    oldSourcePath: sourcePath,
    newSourcePath: newPathsByOldPath.get(sourcePath) ?? sourcePath,
  }
  const chooseTarget: ChooseNewTarget = (link) => {
    // Resolving is the slow part, so a link the move cannot affect skips it.
    const moveCanAffectLink =
      sourceMoves ||
      pathsBeforeAndAfter.linkNamesMoveCanAffect.has(links.pathToLinkName(link.rawTarget))

    return moveCanAffectLink ? chooseNewTarget(link, context) : null
  }

  if (isCanvasPath(sourcePath)) {
    return rewriteCanvasContent({ rawContent, chooseTarget, newPathsByOldPath })
  }
  return rewriteNoteContent(rawContent, chooseTarget)
}

/** The links a file holds:
 *  - linkTargets: a note's body and frontmatter links, or the links typed in
 *    a Canvas's text cards, each resolved like a link;
 *  - exactPaths: the exact vault paths of a Canvas's file cards and group
 *    backgrounds. */
export const extractLinks = (params: {
  path: string
  content: string
}): { linkTargets: string[]; exactPaths: string[] } => {
  if (isCanvasPath(params.path)) {
    const { exactPaths, textCardLinks } = extractCanvasLinks(params.content)
    return { linkTargets: textCardLinks, exactPaths }
  }

  // The rewriter reads the note, so the scan finds every link a move can
  // rewrite, the ones inside Templater expressions included. The index leaves
  // those out, so no other step finds their note.
  const linkTargets: string[] = []
  rewriteNoteContent(params.content, ({ rawTarget }) => {
    linkTargets.push(rawTarget)
    return null
  })
  return { linkTargets, exactPaths: [] }
}
