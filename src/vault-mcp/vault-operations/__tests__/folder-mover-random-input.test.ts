import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join, posix } from "node:path"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { recordingLogger } from "../../../__tests__/helpers/recording-logger.js"
import {
  DISK_PROPERTY_TIMEOUT_MS,
  fixedRuns,
} from "../../obsidian-markdown/__tests__/helpers/property-test-settings.js"
import { links } from "../../obsidian-markdown/links.js"
import { folderMover } from "../folder-mover.js"
import { createTempVault } from "./helpers/create-temp-vault.js"
import { readVaultTree } from "./helpers/read-vault-tree.js"

// ── Random vaults ───────────────────────────────────────────────

const OLD_FOLDER = "Old"

/** Folders that repeat names at several depths, so a bare name often fits
 *  several files and a move often changes which one it reaches. */
const FOLDERS = ["", "Old/", "Old/Sub/", "Area/", "Area/Sub/", "Side/"]

/** No note shares a name with a file, with or without its extension. A link that
 *  leaves the extension out then has no spelling for the file, and the rewriter
 *  leaves it to the note, which mover.test.ts covers by example. */
const FILE_NAMES = ["Plan.md", "Log.md", "Name.MD.md", "photo.png", "archive.tar.gz"]

const VAULT_PATHS = FOLDERS.flatMap((folder) => FILE_NAMES.map((name) => `${folder}${name}`))

const withoutExtension = (path: string): string => {
  return path.slice(0, path.length - posix.extname(path).length)
}

/** The ways a note can write a link to a file, given both paths. */
const LINK_FORMS: ((sourcePath: string, targetPath: string) => string)[] = [
  (_source, target) => `[[${withoutExtension(posix.basename(target))}]]`,
  (_source, target) => `[[${withoutExtension(target)}|alias]]`,
  (_source, target) => `![[${target}]]`,
  (source, target) => `[[${posix.relative(posix.dirname(source), withoutExtension(target))}]]`,
  (source, target) => `[t](${posix.relative(posix.dirname(source), target)})`,
  (_source, target) => `[t](${target}#Heading)`,
  (_source, target) => `[t](/${target})`,
]

type RandomLink = { sourceIndex: number; targetIndex: number; formIndex: number }

const randomVault = fc.record({
  paths: fc.subarray(VAULT_PATHS, { minLength: 6 }),
  randomLinks: fc.array(
    fc.record({
      sourceIndex: fc.nat(),
      targetIndex: fc.nat(),
      formIndex: fc.nat({ max: LINK_FORMS.length - 1 }),
    }),
    { minLength: 8, maxLength: 40 },
  ),
  newFolder: fc.constantFrom("New", "Area/Moved", "Side/Old", "Deep/Er/Old"),
})

/** The vault's files, with each link on its own line of the note it falls to. */
const buildFiles = (paths: string[], randomLinks: RandomLink[]): Record<string, string> => {
  const notePaths = paths.filter((path) => path.endsWith(".md"))
  const files: Record<string, string> = Object.fromEntries(paths.map((path) => [path, ""]))

  for (const { sourceIndex, targetIndex, formIndex } of randomLinks) {
    const sourcePath = notePaths[sourceIndex % notePaths.length]
    const targetPath = paths[targetIndex % paths.length]
    const writeLink = LINK_FORMS[formIndex]

    if (!sourcePath || !targetPath || !writeLink) continue
    files[sourcePath] += `${writeLink(sourcePath, targetPath)}\n`
  }
  return files
}

/** The path each link in each note reaches, by the note's path. */
const resolveAllLinks = (files: Record<string, string>): Map<string, (string | undefined)[]> => {
  const allPaths = Object.keys(files).filter((path) => path.endsWith(".md"))
  const allAssetPaths = Object.keys(files).filter((path) => !path.endsWith(".md"))
  return new Map(
    allPaths.map((sourcePath) => {
      // Line by line, because extractFromBody lists a target written twice once
      const lines = (files[sourcePath] ?? "").split("\n")
      const linkTargets = lines.flatMap((line) => links.extractFromBody(line))
      const reachedPaths = linkTargets.map((target) => {
        return links.resolveNoteOrAsset({ target, allPaths, allAssetPaths, sourcePath })?.path
      })
      return [sourcePath, reachedPaths]
    }),
  )
}

describe("moveFolder on random vaults", () => {
  it(
    "moves every file once, and each link reaches the file it reached before",
    { timeout: DISK_PROPERTY_TIMEOUT_MS },
    async () => {
      const logger = recordingLogger([])
      // Counted over all runs, so the property cannot pass on vaults where no
      // link needed a rewrite.
      let linksRewritten = 0

      await fc.assert(
        fc.asyncProperty(randomVault, async ({ paths, randomLinks, newFolder }) => {
          fc.pre(paths.some((path) => path.startsWith(`${OLD_FOLDER}/`)))
          fc.pre(paths.some((path) => path.endsWith(".md")))
          const files = buildFiles(paths, randomLinks)
          const vaultPath = await createTempVault("folder-mover-random-")

          for (const [path, content] of Object.entries(files)) {
            await mkdir(dirname(join(vaultPath, path)), { recursive: true })
            await writeFile(join(vaultPath, path), content)
          }

          const toNewPath = (path: string): string => {
            return path.startsWith(`${OLD_FOLDER}/`)
              ? `${newFolder}${path.slice(OLD_FOLDER.length)}`
              : path
          }
          const result = await folderMover.moveFolder(
            {
              vaultPath,
              oldPath: OLD_FOLDER,
              newPath: newFolder,
              protectedPaths: [],
              pruneEmptyFolders: false,
            },
            logger,
          )
          linksRewritten += result.links_updated

          const filesAfter = await readVaultTree(vaultPath)
          expect(Object.keys(filesAfter).toSorted()).toEqual(
            Object.keys(files).map(toNewPath).toSorted(),
          )

          const expectedTargets = new Map(
            [...resolveAllLinks(files)].map(([sourcePath, reachedPaths]) => [
              toNewPath(sourcePath),
              reachedPaths.map((path) => path && toNewPath(path)),
            ]),
          )
          expect(resolveAllLinks(filesAfter)).toEqual(expectedTargets)
        }),
        fixedRuns(120),
      )

      expect(linksRewritten).toBeGreaterThan(300)
    },
  )
})
