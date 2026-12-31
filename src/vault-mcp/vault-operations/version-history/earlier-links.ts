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

/** The files that the links in a text lead to from a path, for each of its lines. A
 *  Canvas counts as one line. Its file cards are left out, because they name exact
 *  paths. */
const findLinkedFilesByLine = (params: {
  path: string
  text: Buffer
  vaultPaths: VaultPaths
}): ReadonlySet<string>[] => {
  const { path, vaultPaths } = params
  const text = params.text.toString("utf8")
  const targetsByLine = isCanvasPath(path)
    ? [extractCanvasLinks(text).textCardLinks]
    : text.split("\n").map(links.extractFromBody)

  return targetsByLine.map((targets) => {
    const linkedFiles = targets.map((target) => {
      return links.resolveNoteOrAsset({ target, sourcePath: path, ...vaultPaths })
    })
    return new Set(linkedFiles.flatMap((linkedFile) => linkedFile?.path ?? []))
  })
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

  if (earlierText.equals(textNow)) return false
  const linkedNow = findLinkedFilesByLine({ path, text: textNow, vaultPaths })
  const linkedByEarlierText = findLinkedFilesByLine({ path, text: earlierText, vaultPaths })
  return linkedByEarlierText.some((linkedFiles, lineIndex) => {
    const rightFiles = new Set([movedFilePath, ...(linkedNow[lineIndex] ?? [])])
    return !linkedFiles.isSubsetOf(rightFiles)
  })
}
