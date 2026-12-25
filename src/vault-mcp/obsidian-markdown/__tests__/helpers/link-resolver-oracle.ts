/** A copy of the scanning resolvers links.ts shipped before its per-list
 *  lookups: every tier scans the whole path list. The oracle tests compare
 *  the current resolvers with it, so a change to the lookups cannot change an
 *  answer. Only the helpers both versions share come from links.ts.
 *  A change to the forms a pass compares is made in both, and links.test.ts
 *  pins it with its own expected answers.
 *  Some comments describe the index as it was then, with an SQL twin of the
 *  asset resolver. */

import { posix } from "node:path"
import { links } from "../../links.js"

const { isWithinLinkTargetLimit, stripExtension } = links

/** A link target's path segments without the "." and empty ones, which path
 *  normalization skips. */
const meaningfulSegments = (target: string): string[] => {
  return target.split("/").filter((segment) => segment !== "" && segment !== ".")
}

const countLeadingParentSegments = (segments: readonly string[]): number => {
  const firstNameIndex = segments.findIndex((segment) => segment !== "..")
  return firstNameIndex === -1 ? segments.length : firstNameIndex
}

/** Joins a link target to the linking note's folder ("path from current
 *  file"), or returns null when the target's leading ".." run climbs above the
 *  vault root, where no vault file is. Skipping that join keeps a long leading
 *  run of "../" from costing more than linear time. A caller bounds every other
 *  shape by checking isWithinLinkTargetLimit first. */
const joinToSourceFolder = (sourcePath: string, target: string): string | null => {
  const sourceFolder = posix.dirname(sourcePath)
  const leadingParentCount = countLeadingParentSegments(meaningfulSegments(target))
  const sourceFolderDepth = meaningfulSegments(sourceFolder).length

  if (leadingParentCount > sourceFolderDepth) return null
  return posix.join(sourceFolder, target)
}

/** Code-point count of a path — SQLite's length() metric, not the UTF-16
 *  code-unit count that String.length reports (they differ on paths with
 *  emoji or other non-BMP characters). */
const codePointLength = (path: string): number => [...path].length

const composeAccents = (path: string): string => path.normalize("NFC")

const foldCase = (path: string): string => path.toLowerCase().normalize("NFC")

/** Picks the winner among same-tier resolution matches: the shortest path,
 *  with a byte-order tiebreak for determinism — the same total order as the
 *  SQL resolver's ORDER BY length(path), path LIMIT 1 (code-point length,
 *  BINARY collation), so the array-based and SQL-backed resolvers can never
 *  pick different files for one target. The Buffer.compare tie-break is
 *  deliberately inline: this leaf layer cannot import utils, so it must
 *  stay in lockstep with utils/compare-utf8-bytes.ts. */
const shortestOf = (paths: string[]): string | null => {
  if (paths.length === 0) return null
  return paths.reduce((shortest, candidatePath) => {
    const candidateLength = codePointLength(candidatePath)
    const shortestLength = codePointLength(shortest)

    if (candidateLength < shortestLength) return candidatePath
    const tieBreaksEarlier =
      candidateLength === shortestLength &&
      Buffer.compare(Buffer.from(candidatePath), Buffer.from(shortest)) < 0
    return tieBreaksEarlier ? candidatePath : shortest
  })
}

/** How one resolution pass compares paths: in their own letter case, or with
 *  letter case folded. The folded pass runs only after the exact pass finds
 *  nothing, so a link that resolves with its own letter case keeps its target. */
type LetterCase = "exact" | "folded"

/** A stored path beside the form of it that one resolution pass compares. */
type ComparablePath = { storedPath: string; comparablePath: string }

/** Folds each list once, on its first lookup, however many links resolve
 *  against it. The cache is keyed by the list itself, so a caller must not
 *  change a list after passing it in. */
const createComparablePathsCache = (
  toComparablePath: (path: string) => string,
): ((paths: readonly string[]) => readonly ComparablePath[]) => {
  const comparablePathsByList = new WeakMap<readonly string[], readonly ComparablePath[]>()

  return (paths) => {
    const cachedComparablePaths = comparablePathsByList.get(paths)

    if (cachedComparablePaths) return cachedComparablePaths

    const comparablePaths = paths.map((storedPath) => {
      return { storedPath, comparablePath: toComparablePath(storedPath) }
    })
    comparablePathsByList.set(paths, comparablePaths)
    return comparablePaths
  }
}

const getComposedPaths = createComparablePathsCache(composeAccents)

const getFoldedPaths = createComparablePathsCache(foldCase)

// A stem folds without its extension, as the target it is compared with does.
const getComposedStems = createComparablePathsCache((path) => composeAccents(stripExtension(path)))

const getFoldedStems = createComparablePathsCache((path) => foldCase(stripExtension(path)))

const getComparableStems = (
  paths: readonly string[],
  letterCase: LetterCase,
): readonly ComparablePath[] => {
  switch (letterCase) {
    case "exact":
      return getComposedStems(paths)
    case "folded":
      return getFoldedStems(paths)
  }
}

const getComparablePaths = (
  paths: readonly string[],
  letterCase: LetterCase,
): readonly ComparablePath[] => {
  switch (letterCase) {
    case "exact":
      return getComposedPaths(paths)
    case "folded":
      return getFoldedPaths(paths)
  }
}

const findStoredPathsWhere = (
  comparablePaths: readonly ComparablePath[],
  comparablePathMatches: (comparablePath: string) => boolean,
): string[] => {
  return comparablePaths
    .filter(({ comparablePath }) => comparablePathMatches(comparablePath))
    .map(({ storedPath }) => storedPath)
}

/** The form of a vault path or link target that one pass compares. */
const pathForComparison = (path: string, letterCase: LetterCase): string => {
  switch (letterCase) {
    case "exact":
      return composeAccents(path)
    case "folded":
      return foldCase(path)
  }
}

/** One pass over the three note tiers, comparing paths in `letterCase`. A
 *  match returns the stored path, never the link's spelling. */
const resolveNoteInLetterCase = (params: {
  targetWithExtension: string
  allPaths: readonly string[]
  sourcePath: string | undefined
  letterCase: LetterCase
}): string | null => {
  const { targetWithExtension, allPaths, sourcePath, letterCase } = params
  const comparableTarget = pathForComparison(targetWithExtension, letterCase)

  // Two notes can share one compared form, so every tier picks with
  // shortestOf rather than taking the first hit.
  const comparablePaths = getComparablePaths(allPaths, letterCase)
  const findPathsEqualTo = (comparablePath: string): string[] => {
    return findStoredPathsWhere(comparablePaths, (candidate) => candidate === comparablePath)
  }

  // Exact path match ("path from vault folder"): "folder/Note.md" or "Note.md"
  const exactMatch = shortestOf(findPathsEqualTo(comparableTarget))

  if (exactMatch) return exactMatch

  // Relative-to-source match ("path from current file"): resolve the target
  // against the linking note's directory so "../C/target" and "sub/target"
  // land on the right note. The join collapses ".."/".". A target whose
  // leading ".." run climbs above the vault root gets no join; one that
  // escapes later, as "a/../../x" does from a note at the vault root, joins
  // to a path that starts with ".." and matches nothing in allPaths.
  const targetRelativeToSource = sourcePath
    ? joinToSourceFolder(sourcePath, targetWithExtension)
    : null

  if (targetRelativeToSource) {
    const relativeMatch = shortestOf(
      findPathsEqualTo(pathForComparison(targetRelativeToSource, letterCase)),
    )

    if (relativeMatch) return relativeMatch
  }

  // A path-suffix match is any path that ends with the whole target, folders
  // included, so [[sub/Note]] reaches A/sub/Note.md. A path equal to the
  // target already returned at the exact tier.
  const comparableSuffix = `/${comparableTarget}`
  const pathSuffixMatches = findStoredPathsWhere(comparablePaths, (candidate) => {
    return candidate.endsWith(comparableSuffix)
  })

  // With multiple matches, Obsidian's heuristic prefers the shortest path;
  // shortestOf also breaks equal-length ties lexicographically, so the
  // winner never depends on allPaths order (callers feed it from unordered
  // SQL scans that change across index rebuilds).
  return shortestOf(pathSuffixMatches)
}

const noteTargetWithExtension = (target: string): string => {
  return target.endsWith(".md") ? target : `${target}.md`
}

/** Resolves a link target the way `resolve` does, but only in the link's own
 *  letter case, so `[[real]]` misses `Folder/Real.md`. A match means the link
 *  already spells the path in that path's letter case. */
const resolveInExactCase = (params: {
  target: string
  allPaths: readonly string[]
  sourcePath?: string
}): string | null => {
  const { target, allPaths, sourcePath } = params

  if (!isWithinLinkTargetLimit(target)) return null

  return resolveNoteInLetterCase({
    targetWithExtension: noteTargetWithExtension(target),
    allPaths,
    sourcePath,
    letterCase: "exact",
  })
}

/** Resolves a link target to a vault-relative path using all known paths,
 *  covering Obsidian's three "New link format" modes: path from vault folder
 *  (exact), shortest path / basename, and — when the linking note's `sourcePath`
 *  is supplied — path from current file, including upward "../" segments.
 *  All three tiers run with exact letter case first, then again with letter
 *  case folded, so `[[real]]` reaches `Folder/Real.md` only when no note
 *  matches it exactly. Returns null if unresolvable, including for a target
 *  over the link-target limit. The folded forms of `allPaths` are cached by
 *  the array, so the caller must not change it after the call. */
const resolve = (params: {
  target: string
  allPaths: readonly string[]
  sourcePath?: string
}): string | null => {
  const { target, allPaths, sourcePath } = params

  if (!isWithinLinkTargetLimit(target)) return null

  const targetWithExtension = noteTargetWithExtension(target)

  return (
    resolveNoteInLetterCase({ targetWithExtension, allPaths, sourcePath, letterCase: "exact" }) ??
    resolveNoteInLetterCase({ targetWithExtension, allPaths, sourcePath, letterCase: "folded" })
  )
}

/** One pass over the asset tiers, with the exact, relative, stem exact, stem
 *  relative and bare-stem comparisons in `letterCase`. The two suffix tiers
 *  run in the exact pass only, as in the SQL twin's walks. */
const resolveAssetInLetterCase = (params: {
  target: string
  allAssetPaths: readonly string[]
  sourcePath: string | undefined
  letterCase: LetterCase
}): string | null => {
  const { target, allAssetPaths, sourcePath, letterCase } = params
  const relativeTarget = sourcePath ? joinToSourceFolder(sourcePath, target) : null
  const comparableTarget = pathForComparison(target, letterCase)
  const comparableRelativeTarget = relativeTarget
    ? pathForComparison(relativeTarget, letterCase)
    : null

  const foldedAssetPaths = getFoldedPaths(allAssetPaths)

  // Two files can share one compared form, so the exact tiers pick with
  // shortestOf as the stem tiers do.
  const comparablePaths = getComparablePaths(allAssetPaths, letterCase)
  const findPathsWhere = (comparablePathMatches: (comparablePath: string) => boolean): string[] => {
    return findStoredPathsWhere(comparablePaths, comparablePathMatches)
  }
  const comparableStems = getComparableStems(allAssetPaths, letterCase)
  const findStemsWhere = (comparableStemMatches: (comparableStem: string) => boolean): string[] => {
    return findStoredPathsWhere(comparableStems, comparableStemMatches)
  }

  // ── Full-filename family: exact → relative → path suffix ──

  const exactMatch = shortestOf(
    findPathsWhere((comparableAssetPath) => comparableAssetPath === comparableTarget),
  )

  if (exactMatch) return exactMatch

  if (comparableRelativeTarget) {
    const relativeMatch = shortestOf(
      findPathsWhere((comparableAssetPath) => comparableAssetPath === comparableRelativeTarget),
    )

    if (relativeMatch) return relativeMatch
  }

  // The suffix tiers fold case already in the exact pass, so in the folded
  // pass they could only repeat their miss.
  const runsSuffixTiers = letterCase === "exact"
  const foldedTargetSuffix = foldCase(`/${target}`)
  const fullPathSuffixMatch = runsSuffixTiers
    ? shortestOf(
        findStoredPathsWhere(foldedAssetPaths, (foldedPath) => {
          return foldedPath.endsWith(foldedTargetSuffix)
        }),
      )
    : null

  if (fullPathSuffixMatch) return fullPathSuffixMatch

  // ── Stem family: exact → relative → suffix/basename ──

  const exactStemMatch = shortestOf(
    findStemsWhere((comparableStem) => comparableStem === comparableTarget),
  )

  if (exactStemMatch) return exactStemMatch

  if (comparableRelativeTarget) {
    const relativeStemMatch = shortestOf(
      findStemsWhere((comparableStem) => comparableStem === comparableRelativeTarget),
    )

    if (relativeStemMatch) return relativeStemMatch
  }

  // A target with folder segments keeps them in the match (suffix on the
  // stem, case folded like the other suffix tier); a bare name matches the
  // filename stem in the pass's letter case, as its SQL twin compares the
  // basename with =. Either way this is the pass's last tier: a miss ends
  // the pass with null.
  if (target.includes("/")) {
    if (!runsSuffixTiers) return null

    return shortestOf(
      findStoredPathsWhere(getFoldedStems(allAssetPaths), (foldedStem) => {
        return foldedStem.endsWith(foldedTargetSuffix)
      }),
    )
  }
  return shortestOf(
    findStemsWhere((comparableStem) => posix.basename(comparableStem) === comparableTarget),
  )
}

/** Resolves a link target to a known non-markdown vault file, or null when no
 *  match exists, by the same tiers in the same order as links.resolveAsset. */
const resolveAsset = (params: {
  target: string
  allAssetPaths: readonly string[]
  sourcePath?: string
}): string | null => {
  const { target, allAssetPaths, sourcePath } = params

  if (!isWithinLinkTargetLimit(target)) return null

  return (
    resolveAssetInLetterCase({ target, allAssetPaths, sourcePath, letterCase: "exact" }) ??
    resolveAssetInLetterCase({ target, allAssetPaths, sourcePath, letterCase: "folded" })
  )
}

export const linkResolverOracle = { resolve, resolveInExactCase, resolveAsset }
