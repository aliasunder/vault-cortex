/** Finds one file in a list of vault paths, for a link that names it:
 *  - findByPath: the file whose whole path is a text;
 *  - findByEnding: the best of the files whose path ends with a text, which is
 *    how a link reaches one of several files that share a name.
 *
 *  Each part of the lookup is built by the first link that needs it, and no
 *  later link visits the whole list. The first link to a shared name also
 *  sorts that name's files twice: by path, where the paths that start with one
 *  folder's text are neighbours, and by path read backwards, where the paths
 *  that end with one link's text are neighbours. Each link then asks for the
 *  best file that is in one range of each order. */

import { compareByUtf8Bytes } from "../../utils/compare-utf8-bytes.js"
import { toComposedUnicode } from "../../utils/to-composed-unicode.js"

/** The form in which paths are compared. Letter case and the way an accent is
 *  spelled never decide which file a link reaches.
 *  - Accents are composed after lowercasing, because "H" with a macron below
 *    has no one-character form, while "h" with a macron below has "ẖ".
 *  - A final "ς" stays apart from "σ", as in Obsidian, so this is not
 *    links.foldLinkText, which joins them to search a text for a name. */
const pathForComparison = (path: string): string => toComposedUnicode(path.toLowerCase())

/** The text after a path's last "/". posix.basename would drop a trailing "/"
 *  and name the segment before it. */
const getLastSegment = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

/** A file a link could reach. */
type LinkableFile = {
  /** The vault path as it is on disk. */
  storedPath: string
  /** The path, or the path without its extension, through pathForComparison. */
  comparedPath: string
  /** The path's UTF-16 length with its accents composed, as Obsidian measures it. */
  pathLength: number
}

/** Orders files that match a link equally well, best first: the shorter path,
 *  then the one earlier in UTF-8 byte order. Obsidian breaks a tie by the file
 *  it indexed first, which can change when it restarts; byte order gives one
 *  answer for one set of files. */
const compareShortestPathFirst = (left: LinkableFile, right: LinkableFile): number => {
  if (left.pathLength !== right.pathLength) return left.pathLength - right.pathLength
  return compareByUtf8Bytes(left.storedPath, right.storedPath)
}

/** The order findPrefixRange searches: JavaScript's own for `<`. */
const compareText = (left: string, right: string): number => {
  if (left === right) return 0
  return left < right ? -1 : 1
}

/** A range of list indexes; `end` is the first index after it. */
type IndexRange = { start: number; end: number }

/** The first index below `count` that `isReached` accepts, or `count`. From
 *  that index on, `isReached` must accept every index. */
const findFirstIndex = (count: number, isReached: (index: number) => boolean): number => {
  // The answer lies from `low` to `high`; each step halves the distance.
  let low = 0
  let high = count
  while (low < high) {
    const middle = Math.floor((low + high) / 2)

    if (isReached(middle)) high = middle
    else low = middle + 1
  }
  return low
}

/** Where the texts that start with `prefix` are in a list in compareText
 *  order. They are neighbours, so the range ends at the first text from
 *  `start` that starts another way. */
const findPrefixRange = (sortedTexts: readonly string[], prefix: string): IndexRange => {
  const start = findFirstIndex(sortedTexts.length, (index) => (sortedTexts[index] ?? "") >= prefix)
  const lengthFromStart = findFirstIndex(sortedTexts.length - start, (offset) => {
    return !sortedTexts[start + offset]?.startsWith(prefix)
  })
  return { start, end: start + lengthFromStart }
}

/** One range in the order of the paths, and one in the order of the paths read
 *  backwards. Each end is the first index after its range. */
type OrderRanges = {
  pathStart: number
  pathEnd: number
  endingStart: number
  endingEnd: number
}

/** Files that are near each other in both orders. The groups form a k-d tree
 *  (https://en.wikipedia.org/wiki/K-d_tree): each one is halved by one order,
 *  and its halves by the other. The ranges are the smallest that hold every file
 *  of the group. They are plain fields, because an object for each range takes
 *  about 40% more memory. */
type FileGroup = OrderRanges & {
  /** The rank of the group's best file: its place in compareShortestPathFirst
   *  order, 0 for the best of all. */
  bestRank: number
  /** Null for a group of one file. */
  halves: readonly [FileGroup, FileGroup] | null
}

/** Joins groups of one file into one group. Both lists hold the same files, so
 *  taking half of one list and filtering the other keeps both sorted. */
const createFileGroup = (params: {
  splitBy: "pathStart" | "endingStart"
  inSplitOrder: readonly FileGroup[]
  inOtherOrder: readonly FileGroup[]
}): FileGroup => {
  const { splitBy, inSplitOrder, inOtherOrder } = params
  const middle = Math.floor(inSplitOrder.length / 2)
  const middleFile = inSplitOrder[middle]

  if (!middleFile) throw new Error("createFileGroup takes at least one file")
  if (middle === 0) return middleFile

  // Every file has an index of its own in each order, even beside a file with
  // the same compared path, so exactly half of them come before the middle.
  const splitAt = middleFile[splitBy]
  const splitHalvesBy = splitBy === "pathStart" ? "endingStart" : "pathStart"
  const first = createFileGroup({
    splitBy: splitHalvesBy,
    inSplitOrder: inOtherOrder.filter((file) => file[splitBy] < splitAt),
    inOtherOrder: inSplitOrder.slice(0, middle),
  })
  const second = createFileGroup({
    splitBy: splitHalvesBy,
    inSplitOrder: inOtherOrder.filter((file) => file[splitBy] >= splitAt),
    inOtherOrder: inSplitOrder.slice(middle),
  })
  return {
    pathStart: Math.min(first.pathStart, second.pathStart),
    pathEnd: Math.max(first.pathEnd, second.pathEnd),
    endingStart: Math.min(first.endingStart, second.endingStart),
    endingEnd: Math.max(first.endingEnd, second.endingEnd),
    bestRank: Math.min(first.bestRank, second.bestRank),
    halves: [first, second],
  }
}

/** The rank of the group's best file that is in both `wanted` ranges, or
 *  `bestSoFar` when no file there is better. */
const findBestRank = (params: {
  group: FileGroup
  wanted: OrderRanges
  bestSoFar: number
}): number => {
  const { group, wanted, bestSoFar } = params

  if (group.bestRank >= bestSoFar) return bestSoFar

  const mayHoldWantedFile =
    group.pathStart < wanted.pathEnd &&
    wanted.pathStart < group.pathEnd &&
    group.endingStart < wanted.endingEnd &&
    wanted.endingStart < group.endingEnd

  if (!mayHoldWantedFile) return bestSoFar

  const everyFileIsWanted =
    wanted.pathStart <= group.pathStart &&
    group.pathEnd <= wanted.pathEnd &&
    wanted.endingStart <= group.endingStart &&
    group.endingEnd <= wanted.endingEnd

  if (everyFileIsWanted || !group.halves) return group.bestRank

  const [first, second] = group.halves
  const bestInFirst = findBestRank({ group: first, wanted, bestSoFar })
  return findBestRank({ group: second, wanted, bestSoFar: bestInFirst })
}

/** Reverses a text's UTF-16 units. Splitting an emoji is harmless, because
 *  both sides of every comparison are reversed the same way. */
const reverseText = (text: string): string => text.split("").reverse().join("")

/** What a link that names no exact path asks for: a file whose path ends with
 *  `pathEnding`, one whose path starts with the text of `sourceFolder` first.
 *  "" is the vault root, whose text starts every path. */
type EndingQuery = { pathEnding: string; sourceFolder: string }

/** Builds the lookup over every file of one name, and takes a query in the
 *  compared form. The groups a query visits grow with the square root of the
 *  number of files at most. The groups depend on the files alone, so no set of
 *  links can make them grow. */
const createSharedNameLookup = (
  files: readonly LinkableFile[],
): ((query: EndingQuery) => string | null) => {
  const [firstFile] = files

  // Most names belong to one file, which needs no sorting.
  if (firstFile && files.length === 1) {
    return ({ pathEnding }) => {
      return firstFile.comparedPath.endsWith(pathEnding) ? firstFile.storedPath : null
    }
  }

  const filesByRank = files.toSorted(compareShortestPathFirst)
  const filesByPath = filesByRank
    .map(({ comparedPath }, rank) => ({ comparedPath, rank }))
    .sort((left, right) => compareText(left.comparedPath, right.comparedPath))
  const filesByEnding = filesByPath
    .map(({ comparedPath, rank }, pathIndex) => {
      return { backwardsPath: reverseText(comparedPath), rank, pathIndex }
    })
    .sort((left, right) => compareText(left.backwardsPath, right.backwardsPath))

  const groupsOfOneFile = filesByEnding.map(({ rank, pathIndex }, endingIndex): FileGroup => {
    return {
      pathStart: pathIndex,
      pathEnd: pathIndex + 1,
      endingStart: endingIndex,
      endingEnd: endingIndex + 1,
      bestRank: rank,
      halves: null,
    }
  })
  const allFiles = createFileGroup({
    splitBy: "pathStart",
    inSplitOrder: groupsOfOneFile.toSorted((left, right) => left.pathStart - right.pathStart),
    inOtherOrder: groupsOfOneFile,
  })
  const comparedPaths = filesByPath.map(({ comparedPath }) => comparedPath)
  const backwardsPaths = filesByEnding.map(({ backwardsPath }) => backwardsPath)

  return ({ pathEnding, sourceFolder }) => {
    const endings = findPrefixRange(backwardsPaths, reverseText(pathEnding))
    const findBestFile = (paths: IndexRange): LinkableFile | undefined => {
      const wanted = {
        pathStart: paths.start,
        pathEnd: paths.end,
        endingStart: endings.start,
        endingEnd: endings.end,
      }
      return filesByRank[findBestRank({ group: allFiles, wanted, bestSoFar: Infinity })]
    }

    // The folder's text has no "/" after it: Obsidian also puts `Trips 2024/`
    // first for a note in `Trips/`.
    const bestFile =
      findBestFile(findPrefixRange(comparedPaths, sourceFolder)) ??
      findBestFile({ start: 0, end: comparedPaths.length })
    return bestFile?.storedPath ?? null
  }
}

/** Wraps `build` so it runs on the first call only; every call returns what it built. */
const buildOnFirstCall = <Built>(build: () => Built): (() => Built) => {
  // Empty until the first call. The wrapper object tells a value that is
  // built but undefined apart from one not built yet.
  let builtValue: { value: Built } | undefined

  return () => {
    builtValue ??= { value: build() }
    return builtValue.value
  }
}

/** Both methods ignore letter case and accent spelling, and return the path as
 *  it is on disk, or null. */
export type PathLookup = {
  /** The file whose whole path is `path`. */
  findByPath: (path: string) => string | null
  /** The best of the files whose path ends with `pathEnding`, which must hold
   *  the file's whole name. */
  findByEnding: (query: EndingQuery) => string | null
}

/** Builds each part of the lookup when a link first needs it.
 *  `toComparedPart` gives the part of a path that links are compared with. It
 *  runs before the letters are lowercased, because a link that omits the
 *  extension is lowercased without it: a "Σ" that ends the name gives "ς", and
 *  one before ".pdf" gives "σ". */
export const createPathLookup = (params: {
  paths: readonly string[]
  toComparedPart: (path: string) => string
}): PathLookup => {
  const { paths, toComparedPart } = params
  const getFiles = buildOnFirstCall((): readonly LinkableFile[] => {
    return paths.map((storedPath) => ({
      storedPath,
      comparedPath: pathForComparison(toComparedPart(storedPath)),
      pathLength: toComposedUnicode(storedPath).length,
    }))
  })
  // Two files share a compared path when they differ only in letter case or
  // accent spelling, or only in the extension that toComparedPart drops.
  const getFileByComparedPath = buildOnFirstCall(() => {
    const fileByComparedPath = new Map<string, LinkableFile>()
    for (const file of getFiles()) {
      const bestSoFar = fileByComparedPath.get(file.comparedPath)
      const isBestSoFar = !bestSoFar || compareShortestPathFirst(file, bestSoFar) < 0

      if (isBestSoFar) fileByComparedPath.set(file.comparedPath, file)
    }
    return fileByComparedPath
  })
  const getFilesByName = buildOnFirstCall(() => {
    return Map.groupBy(getFiles(), ({ comparedPath }) => getLastSegment(comparedPath))
  })
  const sharedNameLookups = new Map<string, ReturnType<typeof createSharedNameLookup>>()

  const getSharedNameLookup = (
    name: string,
  ): ReturnType<typeof createSharedNameLookup> | undefined => {
    const builtLookup = sharedNameLookups.get(name)

    if (builtLookup) return builtLookup
    const files = getFilesByName().get(name)

    if (!files) return undefined
    const lookup = createSharedNameLookup(files)
    sharedNameLookups.set(name, lookup)
    return lookup
  }

  return {
    findByPath: (path) => getFileByComparedPath().get(pathForComparison(path))?.storedPath ?? null,
    findByEnding: (query) => {
      const pathEnding = pathForComparison(query.pathEnding)
      const lookup = getSharedNameLookup(getLastSegment(pathEnding))
      return lookup?.({ pathEnding, sourceFolder: pathForComparison(query.sourceFolder) }) ?? null
    },
  }
}
