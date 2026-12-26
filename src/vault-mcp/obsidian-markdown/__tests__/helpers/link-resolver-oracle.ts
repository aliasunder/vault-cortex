/** The rules by which a link reaches one of several files that share a name,
 *  written as a plain scan of the whole path list. links.ts answers from
 *  lookups, so the oracle tests compare the two. links.test.ts pins the rules
 *  themselves with Obsidian's own answers, and has its own tests of the target
 *  limit, which this file takes from links.ts. */

import { posix } from "node:path"
import { links } from "../../links.js"

const { isWithinLinkTargetLimit } = links

const comparedForm = (path: string): string => path.toLowerCase().normalize("NFC")

const lastSegment = (path: string): string => path.split("/").at(-1) ?? ""

/** Shorter paths first, by UTF-16 length with accents composed, then byte order. */
const comparePaths = (leftPath: string, rightPath: string): number => {
  const lengthDifference = leftPath.normalize("NFC").length - rightPath.normalize("NFC").length
  return lengthDifference || Buffer.compare(Buffer.from(leftPath), Buffer.from(rightPath))
}

/** Moves from the note's folder by a target's leading "./" and "../" steps, one
 *  at a time, stopping at the vault root. */
const followSteps = (
  target: string,
  sourceFolder: string,
): { folder: string; rest: string; tookStep: boolean } => {
  // One pass per step; each takes the step off the target's start.
  let folder = sourceFolder
  let rest = target
  while (rest.startsWith("./") || rest.startsWith("../")) {
    if (rest.startsWith("../")) folder = folder.split("/").slice(0, -1).join("/")
    rest = rest.slice(rest.indexOf("/") + 1)
  }
  return { folder, rest, tookStep: rest !== target }
}

/** A path beside the form a target is compared with. */
type Candidate = { path: string; form: string }

/** Sorts and folds each list once, however many targets are scanned against
 *  it. `toComparedPart` gives the part of a path a target is compared with. */
const createCandidatesCache = (
  toComparedPart: (path: string) => string,
): ((paths: readonly string[]) => readonly Candidate[]) => {
  const candidatesByList = new WeakMap<readonly string[], readonly Candidate[]>()

  return (paths) => {
    const cachedCandidates = candidatesByList.get(paths)

    if (cachedCandidates) return cachedCandidates
    const candidates = paths
      .toSorted(comparePaths)
      .map((path) => ({ path, form: comparedForm(toComparedPart(path)) }))
    candidatesByList.set(paths, candidates)
    return candidates
  }
}

const getCandidates = createCandidatesCache((path) => path)

const getCandidatesWithoutExtension = createCandidatesCache((path) => {
  return path.slice(0, path.length - posix.extname(path).length)
})

/** Scans the candidates, best first, for the one a target reaches. */
const scanCandidates = (params: {
  target: string
  candidates: readonly Candidate[]
  sourcePath: string
}): string | null => {
  const { target, candidates, sourcePath } = params
  const findWholePath = (path: string): string | null => {
    return candidates.find(({ form }) => form === comparedForm(path))?.path ?? null
  }

  if (target.startsWith("/")) return findWholePath(target.slice(1))

  const sourceFolder = sourcePath.split("/").slice(0, -1).join("/")
  const { folder, rest, tookStep } = followSteps(target, sourceFolder)

  if (tookStep && folder) return findWholePath(`${folder}/${rest}`)
  const wholePathMatch = findWholePath(rest)

  if (wholePathMatch) return wholePathMatch
  const ending = comparedForm(rest)
  const matches = candidates.filter(({ form }) => {
    return form.endsWith(ending) && lastSegment(form) === lastSegment(ending)
  })
  // The folder has no "/" after it, so `Trips 2024/` also passes for `Trips/`.
  const ownFolderMatch = matches.find(({ form }) => form.startsWith(comparedForm(folder)))
  return (ownFolderMatch ?? matches[0])?.path ?? null
}

const resolve = (params: {
  target: string
  allPaths: readonly string[]
  sourcePath?: string
}): string | null => {
  const { target, allPaths, sourcePath = "" } = params

  if (!isWithinLinkTargetLimit(target)) return null
  return scanCandidates({
    target: target.endsWith(".md") ? target : `${target}.md`,
    candidates: getCandidates(allPaths),
    sourcePath,
  })
}

const resolveAsset = (params: {
  target: string
  allAssetPaths: readonly string[]
  sourcePath?: string
}): string | null => {
  const { target, allAssetPaths, sourcePath = "" } = params

  if (!isWithinLinkTargetLimit(target)) return null
  return (
    scanCandidates({ target, candidates: getCandidates(allAssetPaths), sourcePath }) ??
    scanCandidates({
      target,
      candidates: getCandidatesWithoutExtension(allAssetPaths),
      sourcePath,
    })
  )
}

export const linkResolverOracle = { resolve, resolveAsset }
