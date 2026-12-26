/** Times how long 2,000 links take to resolve against 1,000 and 8,000 paths,
 *  for the variant named in the first argument, and prints the times as JSON.
 *  links.test.ts runs it in a process of its own and limits the growth. */

import { links } from "../../links.js"

const variant = process.argv[2]

/** Eight times the paths, so a resolver that scans the list grows about 8x
 *  and one that reads a lookup stays flat. */
const PATH_COUNTS = [1_000, 8_000]

const LINK_COUNT = 2_000

/** The least of the runs counts, since other work can slow any one of them. */
const RUNS = 3

type Link = { target: string; sourcePath: string }

/** The first link builds the lookups, and only the others are timed. */
type Fixture = { links: Link[]; paths: string[]; resolveLink: (link: Link) => string | null }

const linksToMissingNames = (): Link[] => {
  return Array.from({ length: LINK_COUNT }, (_, index) => {
    return { target: `missing${index}`, sourcePath: "note.md" }
  })
}

/** Every count of a letter from 1 to `length`, so each text starts, and ends,
 *  every longer one. */
const nestedTexts = (length: number): string[] => {
  return Array.from({ length }, (_, index) => "a".repeat(index + 1))
}

const createFixture = (pathCount: number): Fixture => {
  switch (variant) {
    case "notes": {
      const paths = Array.from({ length: pathCount }, (_, index) => {
        return `folder${index % 50}/note${index}.md`
      })
      return {
        links: linksToMissingNames(),
        paths,
        resolveLink: ({ target, sourcePath }) => {
          return links.resolve({ target, sourcePath, allPaths: paths })
        },
      }
    }
    case "files": {
      const paths = Array.from({ length: pathCount }, (_, index) => {
        return `folder${index % 50}/file${index}.png`
      })
      return {
        links: linksToMissingNames(),
        paths,
        resolveLink: ({ target, sourcePath }) => {
          return links.resolveAsset({ target, sourcePath, allAssetPaths: paths })
        },
      }
    }
    // Every linking folder's text starts half of the paths and none of the
    // others, so both halves grow with the list.
    case "same-name-own-folder": {
      const longestFolder = "a".repeat(LINK_COUNT)
      const paths = Array.from({ length: pathCount }, (_, index) => {
        const isUnderLinkingFolders = index % 2 === 0
        return `${isUnderLinkingFolders ? longestFolder : "b"}/${index}/same.md`
      })
      return {
        links: nestedTexts(LINK_COUNT).map((folder) => {
          return { target: "same", sourcePath: `${folder}/note.md` }
        }),
        paths,
        resolveLink: ({ target, sourcePath }) => {
          return links.resolve({ target, sourcePath, allPaths: paths })
        },
      }
    }
    // The first 500 paths end in runs of a letter of 500 different lengths, and
    // the others in the longest run, so every target ends at least half of the
    // paths and the set it ends keeps changing.
    case "same-name-ending": {
      const paths = Array.from({ length: pathCount }, (_, index) => {
        const isShorter = index < LINK_COUNT / 4
        return `${index}/b${"a".repeat(isShorter ? index * 4 + 1 : LINK_COUNT)}/same.md`
      })
      return {
        links: nestedTexts(LINK_COUNT).map((folder) => {
          return { target: `${folder}/same`, sourcePath: "note.md" }
        }),
        paths,
        resolveLink: ({ target, sourcePath }) => {
          return links.resolve({ target, sourcePath, allPaths: paths })
        },
      }
    }
    default:
      throw new Error(`unknown variant: ${variant}`)
  }
}

const timeLinks = (pathCount: number): { resolvedCount: number; elapsedMs: number } => {
  // A new list each time, so nothing an earlier run resolved is still kept.
  const { links: fixtureLinks, resolveLink } = createFixture(pathCount)
  const [firstLink, ...timedLinks] = fixtureLinks

  if (firstLink) resolveLink(firstLink)
  const start = performance.now()
  const resolvedCount = timedLinks.filter((link) => resolveLink(link) !== null).length
  return { resolvedCount, elapsedMs: performance.now() - start }
}

const measurements = PATH_COUNTS.map((pathCount) => {
  const runs = Array.from({ length: RUNS }, () => timeLinks(pathCount))
  return {
    pathCount,
    resolvedCount: runs[0]?.resolvedCount,
    leastMs: Math.min(...runs.map(({ elapsedMs }) => elapsedMs)),
  }
})

process.stdout.write(JSON.stringify({ variant, measurements }))
