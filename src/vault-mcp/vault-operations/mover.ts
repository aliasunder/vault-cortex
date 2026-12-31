/** Moves/renames a note or a non-markdown file and rewrites every vault-wide
 *  link that resolves to it, mirroring Obsidian's built-in rename. The rewrite
 *  of one note or canvas is in ../obsidian-markdown/link-rewriter.ts, and the
 *  checks every move runs are in move-guards.ts.
 *
 *  The index supplies the files to rewrite, and a scan of the vault (step 1
 *  below) adds the ones it missed: a file saved moments ago, or one whose only
 *  link is inside a Templater expression, which the indexer skips. So a move
 *  finds the links in every file it can read, however far behind the index is.
 *  The index is still asked first, because the scan repeats when it adds files.
 *
 *  How a move runs (moveNoteOrFile, wrapped by moveNote and moveFile):
 *    1. Verify the files to rewrite via a filesystem scan.
 *    2. Preflight all rewrites.
 *    3. Commit the writes and delete the original.
 *  Each attempt runs under a multi-file lock; the lock releases and reacquires
 *  when verification widens the source set. A moved note is rewritten on the way
 *  (its own relative links shift); a moved file is never decoded, so its bytes
 *  are unchanged. A rename that changes only letter case goes through
 *  letter-case-renamer.ts.
 *
 *  A caller lists the vault and moves inside runNoteOrFileMoveUnlessConflicting,
 *  because the listing has to be inside the guard too. moveFolder
 *  (folder-mover.ts) lists the vault itself, so it takes the guard itself. */

import { link, lstat, readFile, readlink, stat, symlink, unlink } from "node:fs/promises"
import { posix } from "node:path"
import {
  resolveStoredPath,
  resolveSafePath,
  resolveVaultRelativePath,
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
import { assetOperations } from "./asset-operations.js"
import { letterCaseRenamer } from "./letter-case-renamer.js"
import type { SyncClient } from "./letter-case-renamer.js"
import { isSameEntry, readIdentityOrNull } from "./stored-path.js"
import type { StoredPath } from "./stored-path.js"
import {
  assertPathsAreSpelledAsStored,
  buildMoveAbortError,
  differOnlyInLetterCase,
  readUnprotectedStoredPaths,
  runMoveUnlessConflicting,
} from "./move-guards.js"
import {
  splitNoteKeepingBlock,
  UnkeepableOpeningBlockError,
} from "../obsidian-markdown/frontmatter.js"
import {
  listPathsBeforeAndAfterMove,
  rewriteLinksForMove,
} from "../obsidian-markdown/link-rewriter.js"
import type { PathsBeforeAndAfterMove } from "../obsidian-markdown/link-rewriter.js"
import { links } from "../obsidian-markdown/links.js"
import { isCanvasPath } from "../obsidian-markdown/file-kinds.js"
import { replaceAllInBatches } from "../../utils/batched-text.js"
import { withExclusiveMultiFileLock } from "../../utils/file-write-lock.js"
import { caseFoldPath } from "../../utils/case-fold-path.js"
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
  /** What some devices or links can't do with a name the move added. Present
   *  only when there is something to say. */
  advisories?: string[]
}

/** The target of a link in the note or canvas at `source`, as Obsidian stores
 *  it. */
type LinkFromSource = { source: string; rawTarget: string }

/** Whether the move would send a link in another note to a different file than
 *  the one it reaches now, which Obsidian prevents by rewriting the link: with
 *  `[[real]]` in `p/s.md` reaching `m/real.md`, a `real.md` moved into `p/x/`
 *  would take it. */
const isRedirectedByMove = (
  link: LinkFromSource,
  pathsBeforeAndAfter: PathsBeforeAndAfterMove,
): boolean => {
  const linkToResolve = { target: link.rawTarget, sourcePath: link.source }
  const before = links.resolveNoteOrAsset({
    ...linkToResolve,
    allPaths: pathsBeforeAndAfter.allNotePaths,
    allAssetPaths: pathsBeforeAndAfter.allAssetPaths,
  })

  if (!before) return false
  const after = links.resolveNoteOrAsset({
    ...linkToResolve,
    allPaths: pathsBeforeAndAfter.allNotePathsAfter,
    allAssetPaths: pathsBeforeAndAfter.allAssetPathsAfter,
  })
  return after?.path !== before.path
}

/** The notes and canvases holding a link that the move would redirect. A
 *  source missing from the path lists is left out, because the index can still
 *  list a note deleted moments ago, such as one deleted to free the
 *  destination, and a source that cannot be read aborts the move. */
const listRedirectedSources = (
  linksNamingDestination: readonly LinkFromSource[],
  pathsBeforeAndAfter: PathsBeforeAndAfterMove,
): string[] => {
  const listedPaths = new Set([
    ...pathsBeforeAndAfter.allNotePaths,
    ...pathsBeforeAndAfter.allAssetPaths,
  ])
  return linksNamingDestination
    .filter((link) => listedPaths.has(link.source) && isRedirectedByMove(link, pathsBeforeAndAfter))
    .map((link) => link.source)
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

  // The copy is staged beside the destination and published by a link of its own.
  // That one can work where the link above failed: it stays on one disk, and
  // fs.protected_hardlinks refuses only a file the server does not own.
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
  newFullPath: string
  oldPath: string
  newPath: string
  movedContent: MovedContent
  hardLinksSupported: boolean
}

/** Puts the moved note or file at a destination that is not a letter-case
 *  rename of its source.
 *  - A note's content is written exclusively and a file goes through
 *    placeFileBytes, so a destination that appeared after moveNoteOrFile found
 *    it free inside the lock is never replaced.
 *  - Where the link is not made (a Windows-drive bind mount, or a link that
 *    fails for any reason but a taken name), a writer outside the server that
 *    replaces the destination in the instant before the publish is
 *    overwritten.
 *  Returns how many of the note's own links it rewrote, or 0 for a file. No note
 *  or file is written when it throws. */
const createAtNewPath = async (
  params: CommitParams & { oldFullPath: string },
  logger: Logger,
): Promise<number> => {
  const { oldFullPath, newFullPath, oldPath, newPath, movedContent, hardLinksSupported } = params

  try {
    if (movedContent.kind === "file") {
      await placeFileBytes({ oldFullPath, newFullPath, hardLinksSupported }, logger)
      return 0
    }

    // The note is written as new content rather than linked, so its mode has to
    // be carried over.
    const sourceStats = await stat(oldFullPath)
    await atomicWriteFileExclusive(
      {
        filePath: newFullPath,
        content: movedContent.content,
        hardLinksSupported,
        ...movedModeOption({ sourceMode: sourceStats.mode, hardLinksSupported }),
      },
      logger,
    )
    return movedContent.linksRewritten
  } catch (error) {
    if (isErrnoException(error, "EEXIST")) {
      throw new Error(`destination exists: "${newPath}"`, {
        cause: error,
      })
    }
    logger.error(
      `${movedContent.kind} move aborted: could not write the ${movedContent.kind} to its new path`,
      {
        from: oldPath,
        to: newPath,
        error: describeError(error),
      },
    )
    throw new Error(`move aborted: could not write to "${newPath}". Nothing was written.`, {
      cause: error,
    })
  }
}

/** Gives the moved note or file its new letter case, then saves a note's own
 *  rewritten links over it. The old name is gone when this returns. Returns how
 *  many of the note's own links it rewrote. */
const commitLetterCaseRename = async (
  params: CommitParams & Pick<MoveOperation, "vaultPath" | "syncClient" | "pathsBeforeAndAfter">,
  logger: Logger,
): Promise<number> => {
  const { vaultPath, newFullPath, oldPath, newPath, movedContent, hardLinksSupported } = params

  await letterCaseRenamer.renameLetterCase(
    {
      vaultPath,
      oldPath,
      newPath,
      kind: movedContent.kind,
      hardLinksSupported,
      syncClient: params.syncClient,
    },
    logger,
  )

  const needsOwnLinksRewritten = movedContent.kind === "note" && movedContent.linksRewritten > 0

  if (!needsOwnLinksRewritten) return 0

  // The note is read again, because the prepared text can be old by now. Another
  // program can save the note before it is parked, and on a Docker Desktop mount
  // a save at the new spelling can reach the parked note (letter-case-renamer.ts).
  try {
    const rawContent = await readFile(newFullPath, "utf8")
    const rewrite = rewriteLinksForMove(
      { sourcePath: oldPath, rawContent },
      params.pathsBeforeAndAfter,
    )

    if (!rewrite) return 0
    await atomicWriteFile({ filePath: newFullPath, content: rewrite.content }, logger)
    return rewrite.linksRewritten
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
const FILE_CONCURRENCY = 10

/** Max retries when the filesystem scan discovers backlink sources the index
 *  missed — each retry expands the lock set and re-verifies. */
const MAX_BACKLINK_VERIFY_RETRIES = 3

/** Every folded spelling that a link writing `linkableName` (one of
 *  listLinkableNames's names) can take in a note's or Canvas's text, for a
 *  substring pre-filter before the full parse. A link that percent-encodes,
 *  escapes or references the name's characters holds the plain name in the
 *  decoded view rawOrDecodedTextHolds tries, except an embed with a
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
const rawOrDecodedTextHolds = (params: {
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
 *  the caller did not already know about: the ones rewriteLinksForMove changes.
 *  - A name substring pre-filter runs before the parse. It looks for the old
 *    name and the new one, because a link the move redirects writes the new one.
 *    A note whose properties can hide a name passes it.
 *  - An unreadable file or malformed Canvas is logged and skipped. Other
 *    rewrite failures stop the move before anything is written. */
const discoverBacklinksFromFilesystem = async (
  params: {
    vaultPath: string
    paths: MovePaths
    movedKind: MovedKind
    pathsBeforeAndAfter: PathsBeforeAndAfterMove
    knownPaths: ReadonlySet<string>
  },
  logger: Logger,
): Promise<string[]> => {
  const { vaultPath, paths, movedKind, pathsBeforeAndAfter, knownPaths } = params
  const linkableNames = [paths.oldPath, paths.newPath].flatMap((path) => {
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
    ...pathsBeforeAndAfter.allNotePaths,
    ...pathsBeforeAndAfter.allAssetPaths.filter(isCanvasPath),
  ]
  // The moved path is never its own backlink source: a moved note's own links
  // are rewritten separately, and a moved file's content is never edited.
  const isUnknownSource = (candidatePath: string): boolean => {
    return candidatePath !== paths.oldPath && !knownPaths.has(candidatePath)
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
      rawOrDecodedTextHolds({ ...candidate, holdsSpelling: holdsNameSpelling }) ||
      propertiesCouldHideLinkName(candidate)

    if (!couldNeedRewrite) return null
    try {
      const rewrite = rewriteLinksForMove(
        { sourcePath: candidatePath, rawContent },
        pathsBeforeAndAfter,
      )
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
    concurrency: FILE_CONCURRENCY,
    mapper: findSourceToRewrite,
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
type PreparedRewrite = {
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
}

/** The spellings and places of one move, settled before its first lock. */
type MovePaths = {
  /** The source as the caller's path normalizes, for errors that quote it. */
  canonicalOldPath: string
  /** The source as the vault lists it. */
  oldPath: string
  newPath: string
  oldFullPath: string
  newFullPath: string
  isLetterCaseRename: boolean
}

/** One move, with everything each of its steps reads. Its paths are only in
 *  `paths`, so no step can take the spelling the caller sent by mistake. */
type MoveOperation = Omit<MoveParams, "oldPath" | "newPath"> & {
  movedKind: MovedKind
  /** Runs inside the lock after the hidden and protected checks, with the names
   *  the source's entry is stored under and its full path, so a wrapper can
   *  judge the kind and size of the entry that spelling opens while no other
   *  server write can change it. */
  checkSourceEntry?: (source: { oldStoredPath: StoredPath; oldFullPath: string }) => Promise<void>
  paths: MovePaths
  pathsBeforeAndAfter: PathsBeforeAndAfterMove
}

/** Canonicalizes both paths and refuses a move its names alone rule out. An
 *  aliased spelling (traversal, separator variant) must not evade the protected
 *  check or the same-path comparison, and every downstream use (index queries,
 *  link rewriting, reported paths) expects the canonical form. Absolute input
 *  throws here. */
const canonicalizeMovePaths = (
  params: Pick<MoveParams, "vaultPath" | "oldPath" | "newPath" | "protectedPaths">,
): { canonicalOldPath: string; newPath: string } => {
  const { vaultPath, protectedPaths } = params
  const canonicalOldPath = resolveVaultRelativePath({ vaultPath, notePath: params.oldPath })
  // The destination is the name the caller chose, so this canonical form is
  // final. The source's is not: the moved kind's list can spell it differently.
  const newPath = resolveVaultRelativePath({ vaultPath, notePath: params.newPath })

  if (canonicalOldPath === newPath) {
    throw new Error("source and destination are the same path")
  }
  if (isProtectedPath({ path: canonicalOldPath, protectedPaths })) {
    throw new Error(`cannot move protected path "${canonicalOldPath}"`)
  }
  if (isProtectedPath({ path: newPath, protectedPaths })) {
    throw new Error(`cannot move into protected path "${newPath}"`)
  }
  return { canonicalOldPath, newPath }
}

/** Settles the move's paths once the source's listed spelling is known. */
const resolveMovePaths = (params: {
  vaultPath: string
  canonicalOldPath: string
  listedOldPath: string
  newPath: string
}): MovePaths => {
  const { vaultPath, canonicalOldPath, listedOldPath, newPath } = params

  // The caller wrote the source in another letter case, and it is already
  // stored under the name asked for.
  if (listedOldPath === newPath) throw new Error("source and destination are the same path")

  const isLetterCaseRename = differOnlyInLetterCase({ oldPath: listedOldPath, newPath })

  if (isLetterCaseRename) assertKeepsFolderLetterCase({ oldPath: listedOldPath, newPath })

  return {
    canonicalOldPath,
    oldPath: listedOldPath,
    newPath,
    oldFullPath: resolveStoredPath(vaultPath, listedOldPath),
    newFullPath: resolveStoredPath(vaultPath, newPath),
    isLetterCaseRename,
  }
}

type BacklinkSource = { source: string; fullPath: string }

/** The files to rewrite, each once and without the moved path. */
const resolveBacklinkSources = (
  params: { operation: MoveOperation; backlinkSourcePaths: readonly string[] },
  logger: Logger,
): BacklinkSource[] => {
  const { vaultPath, movedKind, paths } = params.operation
  // Sources come from the search index and the filesystem scan, so each is a
  // name as the vault stores it; a "\" in one is part of the name.
  const resolvedSources = params.backlinkSourcePaths.map((source): BacklinkSource => {
    try {
      return { source, fullPath: resolveStoredPath(vaultPath, source) }
    } catch (error) {
      logger.error(`${movedKind} move aborted: could not resolve a backlink source path`, {
        source,
        from: paths.oldPath,
        to: paths.newPath,
        error: describeError(error),
      })
      throw new Error(
        `move aborted: could not resolve backlink source "${source}". Nothing was written.`,
        { cause: error },
      )
    }
  })
  // Dedupe by resolved path — duplicate or alias spellings of the same
  // file must not produce two rewrite plans (double writes, over-counted
  // links_updated). The moved path is excluded by resolved path too, so an
  // alias of old_path can't slip in as a backlink source and receive a
  // wrong-context rewrite.
  const sourcesByFullPath = new Map(
    resolvedSources
      .filter((backlinkSource) => backlinkSource.fullPath !== paths.oldFullPath)
      .map((backlinkSource) => [backlinkSource.fullPath, backlinkSource]),
  )
  return [...sourcesByFullPath.values()]
}

/** Refuses a move whose source is missing or cannot be carried, or whose
 *  destination is taken. */
const assertSourceExistsAndDestinationIsFree = async (params: {
  movedKind: MovedKind
  paths: MovePaths
  newStoredPath: StoredPath
}): Promise<void> => {
  const { movedKind, paths, newStoredPath } = params
  const { oldPath, newPath, oldFullPath, newFullPath } = paths
  // A folder at the path is not found: a note never is one, and a file
  // move must not hard-link a folder.
  const sourceIsFile = Boolean((await statOrNull(oldFullPath))?.isFile())

  if (!sourceIsFile) throw new Error(`${movedKind} not found: "${oldPath}"`)
  if (movedKind === "file") await assertSymlinkKeepsItsTarget({ oldFullPath, oldPath, newPath })

  // True where the new spelling opens the source itself, as on a Mac's
  // disk. Two hard links to one file are two stored names, so a link at
  // the new spelling still counts as an existing destination.
  const destinationIsSource = paths.isLetterCaseRename && newStoredPath.names.join("/") === oldPath

  if (destinationIsSource) return

  // lstat, so a broken symlink counts as taken. A letter-case rename would
  // otherwise find it only after parking the source in .vault-cortex-tmp/.
  if (await lstatOrNull(newFullPath)) throw new Error(`destination exists: "${newPath}"`)
}

/** Everything a move writes, computed before its first write. */
type PreparedWrites = { movedContent: MovedContent; linkRewrites: PreparedRewrite[] }

/** Rewrites the moved note's self-links and source-relative links so they still
 *  resolve from the new folder. A read failure aborts before any write. A moved
 *  file is never decoded, so it has no content to prepare. */
const prepareMovedContent = async (
  operation: MoveOperation,
  logger: Logger,
): Promise<MovedContent> => {
  const { movedKind, pathsBeforeAndAfter, paths } = operation

  if (movedKind === "file") return { kind: "file" }

  const { oldPath, newPath, oldFullPath } = paths
  try {
    const rawContent = await readFile(oldFullPath, "utf8")
    const rewrite = rewriteLinksForMove({ sourcePath: oldPath, rawContent }, pathsBeforeAndAfter)
    return {
      kind: "note",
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

/** Preflight: reads every file and computes its rewrite, mutating nothing. */
const prepareWrites = async (
  params: { operation: MoveOperation; backlinkSources: readonly BacklinkSource[] },
  logger: Logger,
): Promise<PreparedWrites> => {
  const { movedKind, pathsBeforeAndAfter, paths } = params.operation
  const movedContent = await prepareMovedContent(params.operation, logger)
  const rewritesOrNull = await mapWithConcurrency({
    items: params.backlinkSources,
    concurrency: FILE_CONCURRENCY,
    mapper: async ({ source, fullPath }): Promise<PreparedRewrite | null> => {
      try {
        const rawContent = await readFile(fullPath, "utf8")
        const rewrite = rewriteLinksForMove({ sourcePath: source, rawContent }, pathsBeforeAndAfter)
        return rewrite && { source, fullPath, ...rewrite }
      } catch (error) {
        logger.error(`${movedKind} move aborted: could not read/plan a backlink source`, {
          source,
          from: paths.oldPath,
          to: paths.newPath,
          error: describeError(error),
        })
        throw buildMoveAbortError({ subject: `backlink source "${source}"`, error })
      }
    },
  })
  return { movedContent, linkRewrites: rewritesOrNull.filter((rewrite) => rewrite !== null) }
}

/** The rewrite of a source's text as it is now. A letter-case rename
 *  waits for seconds, and Obsidian or its Sync client can save the
 *  source meanwhile, because the locks stop only the server's writes.
 *  Returns null for a source that is gone or has no link left to
 *  change, because saving the prepared text would undo that. */
const rewriteCurrentText = async (
  prepared: PreparedRewrite,
  pathsBeforeAndAfter: PathsBeforeAndAfterMove,
): Promise<PreparedRewrite | null> => {
  const rawContent = await readFileOrNull(prepared.fullPath)

  if (rawContent === null) return null
  const rewrite = rewriteLinksForMove(
    { sourcePath: prepared.source, rawContent },
    pathsBeforeAndAfter,
  )
  return rewrite && { ...prepared, ...rewrite }
}

/** Saves the backlink sources once the moved entry is at its new path. Returns
 *  the rewrites it wrote. */
const saveRewrites = async (
  params: { operation: MoveOperation; rewrites: readonly PreparedRewrite[] },
  logger: Logger,
): Promise<PreparedRewrite[]> => {
  const { rewrites } = params
  const { movedKind, pathsBeforeAndAfter, paths } = params.operation
  const { oldPath, newPath, isLetterCaseRename } = paths
  // Mutable so a mid-commit failure can report how far the writes got.
  // Other writes may still be in flight when one fails, so the count it
  // reports is a lower bound.
  let sourcesWritten = 0
  const rewritesOrNull = await mapWithConcurrency({
    items: rewrites,
    concurrency: FILE_CONCURRENCY,
    mapper: async (prepared) => {
      try {
        const rewrite = isLetterCaseRename
          ? await rewriteCurrentText(prepared, pathsBeforeAndAfter)
          : prepared

        if (!rewrite) return null
        await atomicWriteFile({ filePath: rewrite.fullPath, content: rewrite.content }, logger)
        sourcesWritten += 1
        return rewrite
      } catch (error) {
        logger.error(`${movedKind} move failed while writing a backlink source`, {
          source: prepared.source,
          from: oldPath,
          to: newPath,
          sourcesWritten,
          sourcesPlanned: rewrites.length,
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
          `move incomplete: failed updating "${prepared.source}" (${sourcesWritten}/${rewrites.length} sources written). ${partialStateRemediation}`,
          { cause: error },
        )
      }
    },
  })
  return rewritesOrNull.filter((rewrite) => rewrite !== null)
}

/** Deletes the original last — if this fails, both copies exist but no data is
 *  lost. A letter-case rename already took the old name away, and on a disk
 *  that ignores letter case the old spelling opens the renamed entry, so it is
 *  never passed here. */
const deleteOriginal = async (
  params: { operation: MoveOperation; sourcesUpdated: number; linksUpdated: number },
  logger: Logger,
): Promise<void> => {
  const { operation, sourcesUpdated, linksUpdated } = params
  const { movedKind, paths } = operation
  const { oldPath, newPath } = paths
  try {
    await unlink(paths.oldFullPath)
  } catch (error) {
    logger.error(`${movedKind} move failed while deleting the original ${movedKind}`, {
      from: oldPath,
      to: newPath,
      sourcesUpdated,
      linksUpdated,
      error: describeError(error),
    })
    throw new Error(
      `move incomplete: "${newPath}" written but could not delete "${oldPath}". Delete "${oldPath}" manually to finish.`,
      { cause: error },
    )
  }
}

/** Writes a prepared move. The vault changes from here on. */
const commitMove = async (
  params: { operation: MoveOperation; preparedWrites: PreparedWrites },
  logger: Logger,
): Promise<MoveResult> => {
  const { operation, preparedWrites } = params
  const { vaultPath, movedKind, pathsBeforeAndAfter, paths } = operation
  const { oldPath, newPath, oldFullPath, newFullPath, isLetterCaseRename } = paths
  const advisories = await checkNewNamesAndCreateParents({
    vaultPath,
    fullPath: newFullPath,
    sourcePath: oldPath,
    // The old name is the one sibling a letter-case rename may collide
    // with, because the rename takes it away. On any other move, a
    // sibling with that name is another note or file.
    ignoredSiblingName: isLetterCaseRename ? posix.basename(oldPath) : undefined,
  })

  const commitParams: CommitParams = {
    newFullPath,
    oldPath,
    newPath,
    movedContent: preparedWrites.movedContent,
    hardLinksSupported: !operation.windowsBindMount,
  }
  const movedLinksRewritten = isLetterCaseRename
    ? await commitLetterCaseRename(
        { ...commitParams, vaultPath, syncClient: operation.syncClient, pathsBeforeAndAfter },
        logger,
      )
    : await createAtNewPath({ ...commitParams, oldFullPath }, logger)

  const writtenRewrites = await saveRewrites(
    { operation, rewrites: preparedWrites.linkRewrites },
    logger,
  )
  const backlinkLinksRewritten = writtenRewrites
    .map((rewrite) => rewrite.linksRewritten)
    .reduce((sum, count) => sum + count, 0)
  const linksUpdated = movedLinksRewritten + backlinkLinksRewritten
  const sourcesUpdated = writtenRewrites.length

  if (!isLetterCaseRename) {
    await deleteOriginal({ operation, sourcesUpdated, linksUpdated }, logger)
  }

  // Prune from the OLD folder — a same-folder rename or a move into a
  // subfolder leaves the source non-empty, so nothing is pruned in those cases.
  const prunedFolderCount = operation.pruneEmptyFolders
    ? await pruneEmptyParents({ vaultPath, path: oldPath }, logger)
    : 0

  logger.info(`${movedKind} move complete`, {
    from: oldPath,
    to: newPath,
    linksUpdated,
    sourcesUpdated,
    prunedFolderCount,
  })

  return {
    moved_to: newPath,
    links_updated: linksUpdated,
    updated_notes: writtenRewrites.map((rewrite) => rewrite.source).toSorted(),
    pruned_empty_folders: prunedFolderCount,
    ...(advisories.length > 0 && { advisories }),
  }
}

/** What one locked attempt ends with: the finished move, or the backlink sources
 *  its scan found outside the locked set. */
type AttemptOutcome =
  { status: "moved"; result: MoveResult } | { status: "found-sources"; sources: string[] }

/** Runs the whole move under one lock over the moved path, the destination and
 *  the backlink sources it is given. Returns without writing anything when the
 *  scan finds a source outside that set. */
const attemptMove = (
  params: { operation: MoveOperation; backlinkSourcePaths: readonly string[] },
  logger: Logger,
): Promise<AttemptOutcome> => {
  const { operation } = params
  const { vaultPath, movedKind, pathsBeforeAndAfter, paths } = operation
  const { canonicalOldPath, oldPath, newPath, oldFullPath, newFullPath } = paths
  const backlinkSources = resolveBacklinkSources(params, logger)
  const lockPaths = [
    oldFullPath,
    newFullPath,
    ...backlinkSources.map((backlinkSource) => backlinkSource.fullPath),
  ]

  return withExclusiveMultiFileLock(lockPaths, async () => {
    const storedPaths = await readUnprotectedStoredPaths({
      vaultPath,
      oldFullPath,
      canonicalOldPath,
      newFullPath,
      canonicalNewPath: newPath,
      protectedPaths: operation.protectedPaths,
    })
    // The kind check runs first, so a spelling that opens a note says so
    // rather than failing on its spelling.
    await operation.checkSourceEntry?.({ oldStoredPath: storedPaths.oldStoredPath, oldFullPath })
    assertPathsAreSpelledAsStored({ oldPath, canonicalOldPath, newPath, ...storedPaths })

    // Filesystem verification: catch the sources the index missed.
    // The destination is never scanned: a file already there makes the
    // move refuse below, and scanning it first would only add a retry.
    const knownPaths = new Set([
      newPath,
      ...backlinkSources.map((backlinkSource) => backlinkSource.source),
    ])
    const additionalSources = await discoverBacklinksFromFilesystem(
      { vaultPath, paths, movedKind, pathsBeforeAndAfter, knownPaths },
      logger,
    )

    if (additionalSources.length > 0) {
      return { status: "found-sources", sources: additionalSources }
    }

    // After the scan, which can take seconds in a large vault. Obsidian or its
    // Sync can remove the source or fill the destination in that time.
    await assertSourceExistsAndDestinationIsFree({
      movedKind,
      paths,
      newStoredPath: storedPaths.newStoredPath,
    })
    const preparedWrites = await prepareWrites({ operation, backlinkSources }, logger)
    const result = await commitMove({ operation, preparedWrites }, logger)
    return { status: "moved", result }
  })
}

/** Moves a note or a file and rewrites every link across the vault that
 *  resolves to it or that it would take from another file.
 *
 *  Each attempt runs under one exclusive lock over the moved path, the
 *  destination and the backlink sources. The move is refused when any of them is
 *  being written. */
const moveNoteOrFile = async (
  params: MoveParams & Pick<MoveOperation, "movedKind" | "checkSourceEntry">,
  logger: Logger,
): Promise<MoveResult> => {
  const { vaultPath, allNotePaths, allAssetPaths } = params
  const { canonicalOldPath, newPath } = canonicalizeMovePaths(params)

  // The name checks above use the canonical spelling. File operations, and
  // the entry check inside the lock, open the source by the spelling the
  // moved kind's list has for it.
  // A listed path skips the await, so an ordinary move takes its file locks
  // before the move returns its promise. A write the caller starts right after
  // then finds the files locked instead of racing the move.
  const movedKindPaths = params.movedKind === "note" ? allNotePaths : allAssetPaths
  const listedOldPath = movedKindPaths.includes(canonicalOldPath)
    ? canonicalOldPath
    : await listedSpellingForAliasedPath({
        vaultPath,
        path: canonicalOldPath,
        listedPaths: movedKindPaths,
      })
  const paths = resolveMovePaths({ vaultPath, canonicalOldPath, listedOldPath, newPath })
  const pathsBeforeAndAfter = listPathsBeforeAndAfterMove({
    allNotePaths,
    allAssetPaths,
    newPathsByOldPath: new Map([[listedOldPath, newPath]]),
  })
  const operation: MoveOperation = { ...params, paths, pathsBeforeAndAfter }

  // From here on, a note whose link the move would redirect counts as a backlink
  // source. The index can miss a source (see the top of this file), so each
  // attempt scans the filesystem under its lock to verify completeness. If it
  // finds new sources, the lock releases, the set expands, and the lock
  // reacquires — capped at MAX_BACKLINK_VERIFY_RETRIES.
  const backlinkSourcePaths = [
    ...params.backlinkSources,
    ...listRedirectedSources(params.linksNamingDestination, pathsBeforeAndAfter),
  ]
  // Counts the retries made so far, so it is 0 on the first pass and the scan
  // runs at most MAX_BACKLINK_VERIFY_RETRIES + 1 times. Mutable because the
  // loop below advances it.
  let retriesMade = 0

  while (true) {
    const outcome = await attemptMove({ operation, backlinkSourcePaths }, logger)

    if (outcome.status === "moved") return outcome.result

    const additionalSources = outcome.sources
    logger.info("backlink verification discovered sources the index missed", {
      from: listedOldPath,
      to: newPath,
      additionalSources,
      attempt: retriesMade,
    })

    if (retriesMade >= MAX_BACKLINK_VERIFY_RETRIES) {
      throw new Error(
        `move aborted: backlink set did not stabilize after ${MAX_BACKLINK_VERIFY_RETRIES} retries (${additionalSources.length} new sources on last attempt). Nothing was written.`,
      )
    }

    // Expand the backlink set with the newly-discovered sources and retry
    // with the wider lock set.
    backlinkSourcePaths.push(...additionalSources)
    retriesMade++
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

/** Runs the move of one note or file through runMoveUnlessConflicting. Both paths are
 *  canonical. Only a letter-case rename runs alone, because it takes its note or
 *  file out of the vault for seconds (letter-case-renamer.ts). */
const runNoteOrFileMoveUnlessConflicting = async <T>(
  params: { vaultPath: string; oldPath: string; newPath: string },
  listVaultAndMove: () => Promise<T>,
): Promise<T> => {
  const mustRunAlone = differOnlyInLetterCase(params)
  return runMoveUnlessConflicting({ vaultPath: params.vaultPath, mustRunAlone }, listVaultAndMove)
}

export const mover = {
  moveNote,
  moveFile,
  runNoteOrFileMoveUnlessConflicting,
}
