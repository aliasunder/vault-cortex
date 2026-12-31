/** Tells whether the links in a file's earlier text still lead to the same files. A
 *  note made since can have the name that a link uses, and the link then leads to
 *  that note. */

import { extractCanvasLinks } from "../../obsidian-markdown/canvas.js"
import { isCanvasPath } from "../../obsidian-markdown/file-kinds.js"
import { links } from "../../obsidian-markdown/links.js"

/** Every note, and every other file, in the vault as it is now. */
export type VaultPaths = Readonly<{
  allPaths: readonly string[]
  allAssetPaths: readonly string[]
}>

/** The targets of the links in one line of a file. A Canvas counts as one line. Its
 *  file cards are left out, because they name exact paths. */
const extractLinkTargets = ({ path, line }: { path: string; line: string }): readonly string[] => {
  return isCanvasPath(path) ? extractCanvasLinks(line).textCardLinks : links.extractFromBody(line)
}

/** Whether a link in the earlier text would lead to the wrong file now. It is right
 *  when it leads to the moved file, or to a file that the same line leads to now. A
 *  move changes links in place, so both texts have the same lines. */
export const wouldLinkElsewhere = (params: {
  path: string
  earlierText: Buffer
  textNow: Buffer
  /** Where the moved file is, now that it is back. */
  movedFilePath: string
  vaultPaths: VaultPaths
}): boolean => {
  const { path, earlierText, textNow, movedFilePath, vaultPaths } = params
  const splitIntoLines = (text: Buffer): string[] => {
    return isCanvasPath(path) ? [text.toString("utf8")] : text.toString("utf8").split("\n")
  }
  const findLinkedFiles = (line: string): string[] => {
    return extractLinkTargets({ path, line }).flatMap((target) => {
      return links.resolveNoteOrAsset({ target, sourcePath: path, ...vaultPaths })?.path ?? []
    })
  }

  const linesNow = splitIntoLines(textNow)
  return splitIntoLines(earlierText).some((earlierLine, lineIndex) => {
    const lineNow = linesNow[lineIndex] ?? ""

    // A line the move did not change leads to the same files. Reading its links all
    // the same would block the server for seconds on a note of a million lines.
    if (earlierLine === lineNow) return false
    const rightFiles = new Set([movedFilePath, ...findLinkedFiles(lineNow)])
    return findLinkedFiles(earlierLine).some((linkedFile) => !rightFiles.has(linkedFile))
  })
}
