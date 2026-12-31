import { chmod, lstat, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { recordingLogger } from "../../../__tests__/helpers/recording-logger.js"
import type { LogCall } from "../../../__tests__/helpers/recording-logger.js"
import { colonNameMessage, linkAdvisory } from "../../../__tests__/helpers/new-name-messages.js"
import { tempDiskIgnoresLetterCase } from "../../../__tests__/helpers/temp-disk-ignores-letter-case.js"
import { runsAsRoot } from "../../../__tests__/runs-as-root.js"
import { withExclusiveFileLock } from "../../../utils/file-write-lock.js"
import { formatCanvas } from "../../obsidian-markdown/__tests__/helpers/canvas-text.js"
import { UnkeepableOpeningBlockError } from "../../obsidian-markdown/frontmatter.js"
import { folderMover } from "../folder-mover.js"
import { runMoveUnlessConflicting } from "../move-guards.js"
import { vaultFs } from "../vault-filesystem.js"
import { captureRejection } from "./helpers/capture-rejection.js"
import { createTempVault } from "./helpers/create-temp-vault.js"
import { readVaultTree } from "./helpers/read-vault-tree.js"
import { stubLstatAliases } from "./helpers/stub-entry-identity.js"

// Spy-wrapped, so a test can change a file at a chosen moment of the move or
// make one call fail, while every other call keeps the real implementation.
vi.mock("node:fs/promises", { spy: true })

const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")

/** A vault holding `files`, by path, removed when the test ends. A path ending in
 *  "/" is an empty folder. */
const setupVault = async (files: Record<string, string>) => {
  const vaultPath = await createTempVault("folder-mover-test-")
  const logCalls: LogCall[] = []
  const logger = recordingLogger(logCalls)

  for (const [path, content] of Object.entries(files)) {
    const fullPath = join(vaultPath, path)

    if (path.endsWith("/")) {
      await mkdir(fullPath, { recursive: true })
      continue
    }
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, content)
  }

  return {
    vaultPath,
    logger,
    logCalls,
    readTree: () => readVaultTree(vaultPath),
    moveFolder: (params: {
      oldPath: string
      newPath: string
      protectedPaths?: string[]
      pruneEmptyFolders?: boolean
    }) => {
      return folderMover.moveFolder(
        {
          vaultPath,
          oldPath: params.oldPath,
          newPath: params.newPath,
          protectedPaths: params.protectedPaths ?? ["About Me", "Daily Notes"],
          pruneEmptyFolders: params.pruneEmptyFolders ?? false,
        },
        logger,
      )
    },
  }
}

const protectedFolderMessage = (folder: string): string => {
  return `cannot move protected path "${folder}": a protected folder can't be moved, nor a folder that holds one`
}

/** Runs `change` once, right after the scan first reads the file at `fullPath`. */
const changeAfterScanReads = (fullPath: string, change: () => Promise<void>): void => {
  // Mutable because the change must run on the first read only.
  let hasChanged = false
  vi.mocked(readFile).mockImplementation(async (path, options) => {
    const content = await actualFs.readFile(path, options)

    if (String(path) === fullPath && !hasChanged) {
      hasChanged = true
      await change()
    }
    return content
  })
  onTestFinished(() => vi.mocked(readFile).mockRestore())
}

/** Runs `change` right before the disk is asked to rename the folder "Old". An
 *  error `change` throws is what the rename reports. */
const changeBeforeFolderRename = (vaultPath: string, change: () => Promise<void>): void => {
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (String(from) === join(vaultPath, "Old")) await change()
    return actualFs.rename(from, to)
  })
  onTestFinished(() => vi.mocked(rename).mockRestore())
}

describe("moveFolder — what moves", () => {
  it("moves notes, files, hidden files and empty subfolders, and counts notes and files apart", async () => {
    const { moveFolder, readTree } = await setupVault({
      "Old/Plan.md": "plan\n",
      "Old/Sub/Log.md": "log\n",
      "Old/Sub/photo.png": "png",
      "Old/.hidden": "hidden",
      "Old/Empty/": "",
      "Keep.md": "keep\n",
    })

    const result = await moveFolder({ oldPath: "Old", newPath: "Area/New" })

    expect(result).toEqual({
      moved_to: "Area/New",
      notes_moved: 2,
      files_moved: 1,
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readTree()).toEqual({
      "Area/New/Plan.md": "plan\n",
      "Area/New/Sub/Log.md": "log\n",
      "Area/New/Sub/photo.png": "png",
      "Area/New/.hidden": "hidden",
      "Area/New/Empty/": "",
      "Keep.md": "keep\n",
    })
  })

  it("moves an empty folder", async () => {
    const { moveFolder, readTree } = await setupVault({ "Old/": "" })

    const result = await moveFolder({ oldPath: "Old", newPath: "New" })

    expect(result).toEqual({
      moved_to: "New",
      notes_moved: 0,
      files_moved: 0,
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readTree()).toEqual({ "New/": "" })
  })

  it("leaves a sibling whose name only starts with the folder's name", async () => {
    const { moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Old notes/b.md": "[[Old notes/b]]\n",
    })

    const result = await moveFolder({ oldPath: "Old", newPath: "New" })

    expect(result).toEqual({
      moved_to: "New",
      notes_moved: 1,
      files_moved: 0,
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readTree()).toEqual({
      "New/a.md": "a\n",
      "Old notes/b.md": "[[Old notes/b]]\n",
    })
  })

  it.each([
    { pruneEmptyFolders: true, pruned: 2, tree: { "New/a.md": "a\n" } },
    { pruneEmptyFolders: false, pruned: 0, tree: { "New/a.md": "a\n", "Top/Mid/": "" } },
  ])(
    "removes $pruned emptied parent folders when pruneEmptyFolders is $pruneEmptyFolders",
    async ({ pruneEmptyFolders, pruned, tree }) => {
      const { moveFolder, readTree } = await setupVault({ "Top/Mid/Old/a.md": "a\n" })

      const result = await moveFolder({
        oldPath: "Top/Mid/Old",
        newPath: "New",
        pruneEmptyFolders,
      })

      expect(result.pruned_empty_folders).toBe(pruned)
      expect(await readTree()).toEqual(tree)
    },
  )
})

// The vault and the moves are the ones recorded from the running Obsidian
// 1.16.2. Obsidian moves the same entries and changes the same links; it writes
// each in its shortest form, where the server keeps the form the link had.
describe("moveFolder — links, on the vault recorded from Obsidian", () => {
  const alphaWith = (folder: string, up: string): string => {
    return [
      "---",
      "related:",
      `  - "[[${folder}/Beta]]"`,
      '  - "[[Beta]]"',
      "---",
      "# H",
      "bare [[Beta]]",
      `path [[${folder}/Beta]]`,
      "md-rel [b](Beta.md)",
      "md-dot [b](./Beta.md)",
      `md-path [b](${folder}/Beta.md)`,
      `wiki-up [[${up}Outside]]`,
      `md-up [o](${up}Outside.md)`,
      "md-bare-out [o](Outside.md)",
      "embed-bare ![[pic.png]]",
      "embed-rel ![](img/pic.png)",
      `embed-path ![[${folder}/img/pic.png]]`,
      `self [[${folder}/Alpha#H]]`,
      `up-sub [s](${up}Side/Other.md)`,
      `templater <% "[[${folder}/Beta]]" %>`,
      "",
    ].join("\n")
  }
  const outsideWith = (folder: string, dupLink: string): string => {
    return [
      "bare [[Alpha]]",
      `path [[${folder}/Alpha]]`,
      `path-heading [[${folder}/Alpha#H|x]]`,
      `md [a](${folder}/Alpha.md)`,
      `embed ![[${folder}/img/pic.png]]`,
      `md-embed ![](${folder}/img/pic.png)`,
      `stem [[${folder}/Trip Route]] [p](${folder}/img/pic)`,
      "folder [f](Old/) [[Old]]",
      `dup ${dupLink}`,
      "code `[[Old/Alpha]]`",
      "```dataview",
      'LIST FROM "Old"',
      "```",
      "",
    ].join("\n")
  }
  const boardWith = (folder: string, up: string): string => {
    return formatCanvas([
      `"type":"file","file":"${folder}/Beta.md"`,
      '"type":"file","file":"Outside.md"',
      `"type":"file","file":"${folder}/img/pic.png"`,
      '"type":"file","file":"Beta.md"',
      `"type":"text","text":"[[${folder}/Beta]] [b](Beta.md) [o](${up}Outside.md) ![[pic.png]]"`,
      `"type":"group","label":"g","background":"${folder}/img/pic.png"`,
    ])
  }
  const outsideCanvasWith = (folder: string): string => {
    return formatCanvas([
      `"type":"file","file":"${folder}/Alpha.md"`,
      '"type":"file","file":"Alpha.md"',
      `"type":"text","text":"[[${folder}/Alpha]] [[Alpha]] ![](${folder}/img/pic.png)"`,
      '"type":"group","label":"g","background":"pic.png"',
      `"type":"group","label":"h","background":"${folder}/img/pic.png"`,
    ])
  }
  const BASE_FILE = 'filters:\n  and:\n    - file.folder == "Old"\n    - file.inFolder("Old")\n'

  const FILES_BEFORE: Record<string, string> = {
    "Old/Alpha.md": alphaWith("Old", "../"),
    "Old/Beta.md": "[[Old/Alpha]]\n",
    "Old/Dup.md": "old dup\n",
    "Old/Deep/Take.md": "old take\n",
    "Old/img/pic.png": "png",
    "Old/Trip Route.canvas": "",
    "Old/Board.canvas": boardWith("Old", "../"),
    "Side/Dup.md": "side dup\n",
    "Side/Take.md": "side take\n",
    "Side/Other.md": "[a](../Old/Alpha.md) [[../Old/Beta]] [f](../Old/)\n",
    "Area/T.md": "take [[Take]] dup [[Dup]]\n",
    "Outside.md": outsideWith("Old", "[[Dup]]"),
    "Out.canvas": outsideCanvasWith("Old"),
    "Q.base": BASE_FILE,
    "About Me/Me.md": "protected [[Old/Alpha]]\n",
  }

  it("rewrites the links a move into another folder breaks or redirects, and nothing else", async () => {
    const { moveFolder, readTree } = await setupVault(FILES_BEFORE)

    const result = await moveFolder({ oldPath: "Old", newPath: "Area/New" })

    expect(await readTree()).toEqual({
      "Area/New/Alpha.md": alphaWith("Area/New", "../../"),
      "Area/New/Beta.md": "[[Area/New/Alpha]]\n",
      "Area/New/Dup.md": "old dup\n",
      "Area/New/Deep/Take.md": "old take\n",
      "Area/New/img/pic.png": "png",
      "Area/New/Trip Route.canvas": "",
      "Area/New/Board.canvas": boardWith("Area/New", "../../"),
      "Side/Dup.md": "side dup\n",
      "Side/Take.md": "side take\n",
      "Side/Other.md": "[a](../Area/New/Alpha.md) [[../Area/New/Beta]] [f](../Old/)\n",
      // [[Take]] would reach Area/New/Deep/Take.md. [[Dup]] reached Old/Dup.md
      // and still reaches it, because Area/ is the linking note's folder.
      "Area/T.md": "take [[Side/Take]] dup [[Dup]]\n",
      // At the vault root, [[Dup]] would now reach the shorter Side/Dup.md.
      "Outside.md": outsideWith("Area/New", "[[Area/New/Dup]]"),
      "Out.canvas": outsideCanvasWith("Area/New"),
      "Q.base": BASE_FILE,
      "About Me/Me.md": "protected [[Area/New/Alpha]]\n",
    })
    expect(result).toEqual({
      moved_to: "Area/New",
      notes_moved: 4,
      files_moved: 3,
      links_updated: 31,
      updated_notes: [
        "About Me/Me.md",
        "Area/New/Alpha.md",
        "Area/New/Beta.md",
        "Area/New/Board.canvas",
        "Area/T.md",
        "Out.canvas",
        "Outside.md",
        "Side/Other.md",
      ],
      pruned_empty_folders: 0,
    })
  })

  it("keeps relative links as they are when the folder is renamed in place", async () => {
    const { moveFolder, readTree } = await setupVault(FILES_BEFORE)

    await moveFolder({ oldPath: "Old", newPath: "Renamed" })

    expect(await readTree()).toEqual({
      "Renamed/Alpha.md": alphaWith("Renamed", "../"),
      "Renamed/Beta.md": "[[Renamed/Alpha]]\n",
      "Renamed/Dup.md": "old dup\n",
      "Renamed/Deep/Take.md": "old take\n",
      "Renamed/img/pic.png": "png",
      "Renamed/Trip Route.canvas": "",
      "Renamed/Board.canvas": boardWith("Renamed", "../"),
      "Side/Dup.md": "side dup\n",
      "Side/Take.md": "side take\n",
      "Side/Other.md": "[a](../Renamed/Alpha.md) [[../Renamed/Beta]] [f](../Old/)\n",
      "Area/T.md": "take [[Take]] dup [[Renamed/Dup]]\n",
      "Outside.md": outsideWith("Renamed", "[[Renamed/Dup]]"),
      "Out.canvas": outsideCanvasWith("Renamed"),
      "Q.base": BASE_FILE,
      "About Me/Me.md": "protected [[Renamed/Alpha]]\n",
    })
  })

  it("gives every link its old text back when the folder is moved there and back", async () => {
    const { moveFolder, readTree } = await setupVault({
      "Old/Alpha.md": alphaWith("Old", "../"),
      "Old/Beta.md": "[[Old/Alpha]]\n",
      "Old/img/pic.png": "png",
      "Side/Other.md": "[a](../Old/Alpha.md)\n",
      "Outside.md": "[[Old/Alpha]]\n",
    })
    const treeBefore = await readTree()

    await moveFolder({ oldPath: "Old", newPath: "Area/New" })
    const treeBetween = await readTree()
    await moveFolder({ oldPath: "Area/New", newPath: "Old" })

    expect(treeBetween["Outside.md"]).toBe("[[Area/New/Alpha]]\n")
    expect(await readTree()).toEqual({ ...treeBefore, "Area/": "" })
  })
})

describe("moveFolder — other links and names", () => {
  it("rewrites a link that names a moved file whose name has two extensions, or a note named .MD.md", async () => {
    const { moveFolder, readTree } = await setupVault({
      "Old/archive.tar.gz": "gz",
      "Old/Name.MD.md": "name\n",
      "Hub.md": "[[Old/archive.tar]] [[Old/archive.tar.gz]] [[Old/Name.MD]]\n",
    })

    await moveFolder({ oldPath: "Old", newPath: "New" })

    expect((await readTree())["Hub.md"]).toBe(
      "[[New/archive.tar]] [[New/archive.tar.gz]] [[New/Name.MD]]\n",
    )
  })

  it("advises about a new name that link syntax uses, and writes bare names for it", async () => {
    const { moveFolder, readTree } = await setupVault({
      "CSharp/Plan.md": "plan\n",
      "Hub.md": "[[CSharp/Plan]]\n",
    })

    const result = await moveFolder({ oldPath: "CSharp", newPath: "C#" })

    expect(result).toEqual({
      moved_to: "C#",
      notes_moved: 1,
      files_moved: 0,
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
      advisories: [linkAdvisory({ quotedCharacter: '"#"', addedPath: "C#" })],
    })
    expect(await readTree()).toEqual({ "C#/Plan.md": "plan\n", "Hub.md": "[[Plan]]\n" })
  })
})

describe("moveFolder — refusals, each leaving the vault as it was", () => {
  const PROTECTED_FILES = {
    "About Me/Me.md": "me\n",
    "Life/Journal/2026.md": "journal\n",
    "Life/Other.md": "other\n",
    "Hub.md": "[[Me]] [[Life/Other]] [[Old/a]]\n",
    "Old/a.md": "a\n",
    "Old/Journal/b.md": "b\n",
    "Old/file.txt": "text\n",
  }

  it.each([
    {
      label: "the same path",
      oldPath: "Old",
      newPath: "./Old/",
      message: "source and destination are the same path",
    },
    {
      label: "a path inside the folder",
      oldPath: "Old",
      newPath: "Old/Deep/Old",
      message: 'cannot move folder "Old" into itself: "Old/Deep/Old"',
    },
    {
      label: "a path inside the folder in another letter case",
      oldPath: "Old",
      newPath: "old/Deep",
      message: 'cannot move folder "Old" into itself: "old/Deep"',
    },
    {
      label: "a change of letter case only",
      oldPath: "Old",
      newPath: "old",
      message:
        'cannot change only the letter case of the folder "Old": a synced device that ignores letter case can\'t keep the two spellings apart; rename it to another name first, wait until every device has synced, then rename it to "old"',
    },
    {
      label: "a protected folder",
      oldPath: "About Me",
      newPath: "Archive",
      message: protectedFolderMessage("About Me"),
    },
    {
      label: "a protected folder in another letter case",
      oldPath: "about me",
      newPath: "Archive",
      message: protectedFolderMessage("about me"),
    },
    {
      label: "a folder that holds a protected one",
      oldPath: "Life",
      newPath: "Archive",
      message: protectedFolderMessage("Life"),
    },
    {
      label: "a destination that is a protected folder",
      oldPath: "Old",
      newPath: "Daily Notes",
      message: 'cannot move into protected path "Daily Notes"',
    },
    {
      label: "a destination in a protected folder",
      oldPath: "Old",
      newPath: "About Me/Old",
      message: 'cannot move into protected path "About Me/Old"',
    },
    {
      label: "a destination that puts a note in a protected folder",
      oldPath: "Old",
      newPath: "Vault",
      message: 'cannot move into protected path "Vault/Journal/b.md"',
    },
    {
      label: "an existing folder as the destination",
      oldPath: "Old",
      newPath: "Life/Journal/../../Taken",
      message: 'destination exists: "Taken"',
    },
    {
      label: "an existing note as the destination",
      oldPath: "Old",
      newPath: "Hub.md",
      message: 'destination exists: "Hub.md"',
    },
    {
      label: "a missing folder",
      oldPath: "Missing",
      newPath: "New",
      message: 'folder not found: "Missing"',
    },
    {
      label: "a missing folder beside a protected one",
      oldPath: "Life/Missing",
      newPath: "New",
      message: 'folder not found: "Life/Missing"',
    },
    {
      label: "the vault itself",
      oldPath: ".",
      newPath: "New",
      message: 'path traversal blocked: "." resolves to the vault root',
    },
    {
      label: "a hidden folder",
      oldPath: ".obsidian",
      newPath: "New",
      message: 'hidden path blocked: ".obsidian" targets a hidden file or folder',
    },
    {
      label: "a note as the source",
      oldPath: "Old/a.md",
      newPath: "New",
      message: 'folder not found: "Old/a.md"',
    },
    {
      label: "a colon in the new name",
      oldPath: "Old",
      newPath: "New: draft",
      message: colonNameMessage("New: draft"),
    },
    {
      label: "a hidden destination",
      oldPath: "Old",
      newPath: ".archive/Old",
      message: 'hidden path blocked: ".archive/Old" targets a hidden file or folder',
    },
  ])("refuses $label", async ({ oldPath, newPath, message }) => {
    const { moveFolder, readTree } = await setupVault({
      ...PROTECTED_FILES,
      ".obsidian/app.json": "{}",
      "Taken/": "",
    })
    const treeBefore = await readTree()

    await expect(
      moveFolder({
        oldPath,
        newPath,
        protectedPaths: ["About Me", "Daily Notes", "Life/Journal", "Vault/Journal"],
      }),
    ).rejects.toThrow(new Error(message))

    expect(await readTree()).toEqual(treeBefore)
  })

  it.skipIf(tempDiskIgnoresLetterCase)(
    "refuses a second spelling of an existing folder",
    async () => {
      const { moveFolder, readTree } = await setupVault({
        "Old/a.md": "a\n",
        "Projects/b.md": "b\n",
      })
      const treeBefore = await readTree()

      await expect(moveFolder({ oldPath: "Old", newPath: "projects" })).rejects.toThrow(
        new Error(
          'EEXIST: a device that ignores letter case can\'t keep "projects" apart from the existing "Projects"; use that spelling, or a name that differs in more than letter case',
        ),
      )

      expect(await readTree()).toEqual(treeBefore)
    },
  )

  it("refuses a source spelled differently from its stored name", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({ "Old/a.md": "a\n" })
    const treeBefore = await readTree()
    stubLstatAliases(new Map([[join(vaultPath, "old"), join(vaultPath, "Old")]]))

    await expect(moveFolder({ oldPath: "old", newPath: "New" })).rejects.toThrow(
      new Error('ENOENT: "old" is stored as "Old"; use the spelling a listing returns'),
    )

    expect(await readTree()).toEqual(treeBefore)
  })

  it("refuses a destination parent spelled differently from its stored name", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "area/b.md": "b\n",
    })
    const treeBefore = await readTree()
    stubLstatAliases(new Map([[join(vaultPath, "Area"), join(vaultPath, "area")]]))

    await expect(moveFolder({ oldPath: "Old", newPath: "Area/New" })).rejects.toThrow(
      new Error('ENOENT: "Area/New" is stored as "area/New"; use the spelling a listing returns'),
    )

    expect(await readTree()).toEqual(treeBefore)
  })

  it.each([
    { label: "is a protected folder", protectedPaths: ["Journal alias"] },
    { label: "holds a protected folder", protectedPaths: ["Journal alias/Private"] },
  ])("refuses a folder whose entry on disk $label under another name", async (scenario) => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Journal/Private/a.md": "a\n",
    })
    const treeBefore = await readTree()
    stubLstatAliases(new Map([[join(vaultPath, "Journal alias"), join(vaultPath, "Journal")]]))

    await expect(
      moveFolder({
        oldPath: "Journal",
        newPath: "Archive",
        protectedPaths: scenario.protectedPaths,
      }),
    ).rejects.toThrow(new Error(protectedFolderMessage("Journal")))

    expect(await readTree()).toEqual(treeBefore)
  })

  it("refuses a move that would turn a linking note's --- lines into properties it cannot keep", async () => {
    // The save drops one of the two byte-order marks, so the --- lines would open
    // the note. Built from the code point so no invisible literal hides here.
    const twoBoms = String.fromCharCode(0xfeff).repeat(2)
    const { moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Two BOMs.md": `${twoBoms}---\ntitle: [unclosed\n---\nSee [[Old/a]]\n`,
    })
    const treeBefore = await readTree()

    const refusal = await captureRejection(moveFolder({ oldPath: "Old", newPath: "New" }))

    expect({
      isOpeningBlockRefusal: refusal instanceof UnkeepableOpeningBlockError,
      message: refusal instanceof Error && refusal.message,
    }).toEqual({
      isOpeningBlockRefusal: true,
      message:
        'move aborted: could not rewrite "Two BOMs.md": the note would open with a properties block the server cannot keep: properties block is not valid YAML at line 2, column 17: Flow sequence in block collection must be sufficiently indented and end with a ]. Nothing was written.',
    })
    expect(await readTree()).toEqual(treeBefore)
  })
})

describe("moveFolder — symlinks", () => {
  it("moves symlinks whose target stays the same file", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/Sub/a.md": "a\n",
      "Out/b.md": "b\n",
    })
    const outsideTarget = join(vaultPath, "Out/b.md")
    await symlink("Sub/a.md", join(vaultPath, "Old/to-inside.md"))
    await symlink("..", join(vaultPath, "Old/Sub/to-folder"))
    await symlink(outsideTarget, join(vaultPath, "Old/to-outside.md"))

    const result = await moveFolder({ oldPath: "Old", newPath: "Area/New" })

    expect(result.moved_to).toBe("Area/New")
    expect(await readTree()).toEqual({
      "Area/New/Sub/a.md": "a\n",
      "Area/New/Sub/to-folder": "-> ..",
      "Area/New/to-inside.md": "-> Sub/a.md",
      "Area/New/to-outside.md": `-> ${outsideTarget}`,
      "Out/b.md": "b\n",
    })
  })

  it("keeps a relative symlink out of the folder when the folder is renamed in place", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Out/b.md": "b\n",
    })
    await symlink("../Out/b.md", join(vaultPath, "Old/link.md"))

    await moveFolder({ oldPath: "Old", newPath: "New" })

    expect(await readTree()).toEqual({
      "New/a.md": "a\n",
      "New/link.md": "-> ../Out/b.md",
      "Out/b.md": "b\n",
    })
  })

  it.each([
    { label: "a relative link out of the folder", name: "link.md", target: "../Out/b.md" },
    { label: "a hidden one", name: ".link", target: "../Out/b.md" },
    { label: "one to a folder", name: "link", target: "../Out" },
    { label: "a broken one", name: "link.md", target: "../Out/gone.md" },
    { label: "a relative link that names the folder", name: "link.md", target: "../Old/a.md" },
  ])("refuses a symlink in the folder that would lose its target: $label", async (scenario) => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Out/b.md": "b\n",
    })
    await symlink(scenario.target, join(vaultPath, "Old", scenario.name))
    const treeBefore = await readTree()

    await expect(moveFolder({ oldPath: "Old", newPath: "Area/New" })).rejects.toThrow(
      new Error(
        `cannot move folder "Old": the symlink "Old/${scenario.name}" would lose its target; ask the vault's owner to move the folder`,
      ),
    )

    expect(await readTree()).toEqual(treeBefore)
  })

  it("refuses an absolute symlink to a file in the folder", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({ "Old/a.md": "a\n" })
    await symlink(join(vaultPath, "Old/a.md"), join(vaultPath, "Old/link.md"))
    const treeBefore = await readTree()

    await expect(moveFolder({ oldPath: "Old", newPath: "New" })).rejects.toThrow(
      new Error(
        'cannot move folder "Old": the symlink "Old/link.md" would lose its target; ask the vault\'s owner to move the folder',
      ),
    )

    expect(await readTree()).toEqual(treeBefore)
  })

  it.each([
    { label: "a symlinked folder", oldPath: "Link", newPath: "New" },
    { label: "a folder behind a symlink", oldPath: "Link/Sub", newPath: "New" },
    { label: "a destination behind a symlink", oldPath: "Old", newPath: "Link/New" },
  ])("refuses $label", async ({ oldPath, newPath }) => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Real/Sub/b.md": "b\n",
    })
    await symlink("Real", join(vaultPath, "Link"))
    const treeBefore = await readTree()

    await expect(moveFolder({ oldPath, newPath })).rejects.toThrow(
      new Error(
        `cannot move folder "${oldPath}" to "${newPath}": "Link" is a symlink, and the server lists no notes behind one; ask the vault's owner to move it`,
      ),
    )

    expect(await readTree()).toEqual(treeBefore)
  })
})

describe("moveFolder — changes while the move prepares", () => {
  it("refuses when a note was added to the folder after the vault was listed", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Hub.md": "[[Old/a]]\n",
    })
    changeAfterScanReads(join(vaultPath, "Hub.md"), async () => {
      await writeFile(join(vaultPath, "Old/late.md"), "late\n")
    })

    await expect(moveFolder({ oldPath: "Old", newPath: "New" })).rejects.toThrow(
      new Error(
        'move aborted: a note or file was added to or removed from "Old" while the move prepared. Nothing was moved.',
      ),
    )

    expect(await readTree()).toEqual({
      "Old/a.md": "a\n",
      "Old/late.md": "late\n",
      "Hub.md": "[[Old/a]]\n",
    })
  })

  it("refuses when a file in the folder was replaced by another", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.png": "a",
      "Hub.md": "hub\n",
    })
    changeAfterScanReads(join(vaultPath, "Hub.md"), async () => {
      await rename(join(vaultPath, "Old/a.png"), join(vaultPath, "Old/b.png"))
    })

    await expect(moveFolder({ oldPath: "Old", newPath: "New" })).rejects.toThrow(
      new Error(
        'move aborted: a note or file was added to or removed from "Old" while the move prepared. Nothing was moved.',
      ),
    )

    expect(await readTree()).toEqual({ "Old/b.png": "a", "Hub.md": "hub\n" })
  })

  it("refuses when a note was deleted from the folder", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Old/b.md": "b\n",
      "Hub.md": "[[Old/a]]\n",
    })
    changeAfterScanReads(join(vaultPath, "Hub.md"), async () => {
      await rm(join(vaultPath, "Old/b.md"))
    })

    await expect(moveFolder({ oldPath: "Old", newPath: "New" })).rejects.toThrow(
      new Error(
        'move aborted: a note or file was added to or removed from "Old" while the move prepared. Nothing was moved.',
      ),
    )

    expect(await readTree()).toEqual({ "Old/a.md": "a\n", "Hub.md": "[[Old/a]]\n" })
  })

  it("keeps what another program saved in a linking note, and rewrites its links", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Hub.md": "[[Old/a]]\n",
    })
    changeAfterScanReads(join(vaultPath, "Hub.md"), async () => {
      await writeFile(join(vaultPath, "Hub.md"), "saved by Sync: [[Old/a]] and [[Old/a|again]]\n")
    })

    const result = await moveFolder({ oldPath: "Old", newPath: "New" })

    expect(result.links_updated).toBe(2)
    expect(await readTree()).toEqual({
      "New/a.md": "a\n",
      "Hub.md": "saved by Sync: [[New/a]] and [[New/a|again]]\n",
    })
  })

  it("keeps a linking note whose affected links were removed before saving", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Old/b.md": "[[Old/a]]\n",
      "Hub.md": "[[Old/a]]\n",
    })
    changeBeforeFolderRename(vaultPath, async () => {
      await writeFile(join(vaultPath, "Hub.md"), "saved by Sync without a link\n")
    })

    const result = await moveFolder({ oldPath: "Old", newPath: "New" })

    expect(result).toEqual({
      moved_to: "New",
      notes_moved: 2,
      files_moved: 0,
      links_updated: 1,
      updated_notes: ["New/b.md"],
      pruned_empty_folders: 0,
    })
    expect(await readTree()).toEqual({
      "New/a.md": "a\n",
      "New/b.md": "[[New/a]]\n",
      "Hub.md": "saved by Sync without a link\n",
    })
  })

  it("does not bring back a linking note that was deleted meanwhile", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Hub.md": "[[Old/a]]\n",
    })
    changeAfterScanReads(join(vaultPath, "Hub.md"), async () => {
      await rm(join(vaultPath, "Hub.md"))
    })

    const result = await moveFolder({ oldPath: "Old", newPath: "New" })

    expect(result).toEqual({
      moved_to: "New",
      notes_moved: 1,
      files_moved: 0,
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readTree()).toEqual({ "New/a.md": "a\n" })
  })

  it("passes over a note that was deleted after the vault was listed, before the scan read it", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Gone.md": "[[Old/a]]\n",
      "Hub.md": "[[Old/a]]\n",
    })
    const gonePath = join(vaultPath, "Gone.md")
    vi.mocked(readFile).mockImplementation(async (path, options) => {
      if (String(path) === gonePath) await rm(gonePath)
      return actualFs.readFile(path, options)
    })
    onTestFinished(() => vi.mocked(readFile).mockRestore())

    const result = await moveFolder({ oldPath: "Old", newPath: "New" })

    // No advisories: a deleted note has no links left to check.
    expect(result).toEqual({
      moved_to: "New",
      notes_moved: 1,
      files_moved: 0,
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
    expect(await readTree()).toEqual({ "New/a.md": "a\n", "Hub.md": "[[New/a]]\n" })
  })

  it.each([
    { label: "a note in the folder", lockedPath: "Old/a.md" },
    { label: "a linking note outside it", lockedPath: "Hub.md" },
    { label: "the new path of a note in the folder", lockedPath: "New/a.md" },
    { label: "a file at the folder's old path", lockedPath: "Old" },
    { label: "a file at the folder's new path", lockedPath: "New" },
  ])("refuses while $label is being written", async ({ lockedPath }) => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Hub.md": "[[Old/a]]\n",
    })
    const treeBefore = await readTree()

    await withExclusiveFileLock(join(vaultPath, lockedPath), async () => {
      await expect(moveFolder({ oldPath: "Old", newPath: "New" })).rejects.toThrow(
        new Error("concurrent write in progress"),
      )
    })

    expect(await readTree()).toEqual(treeBefore)
  })

  it("moves no note that takes the place of an empty folder during the scan", async () => {
    const { vaultPath, logger, moveFolder, readTree } = await setupVault({
      "Old.md/": "",
      "Hub.md": "hub\n",
    })
    const writeNoteAtOldPath = () => {
      return vaultFs.writeNote(
        { vaultPath, path: "Old.md", body: "a note", windowsBindMount: false },
        logger,
      )
    }
    // Mutable: set during the scan and asserted after the move, because the scan
    // catches what a read throws, a failed assertion included.
    let noteWriteError: unknown
    changeAfterScanReads(join(vaultPath, "Hub.md"), async () => {
      await rm(join(vaultPath, "Old.md"), { recursive: true })
      noteWriteError = await captureRejection(writeNoteAtOldPath())
    })

    await expect(moveFolder({ oldPath: "Old.md", newPath: "New.js" })).rejects.toThrow(
      new Error('folder not found: "Old.md"'),
    )

    expect(noteWriteError).toEqual(new Error("concurrent write in progress"))
    expect(await readTree()).toEqual({ "Hub.md": "hub\n" })
  })

  it("refuses while a new note is on its way into the folder", async () => {
    const { vaultPath, logger, moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Hub.md": "[[Old/a]]\n",
    })
    const { promise: moveHasAnswered, resolve: letNoteLand } = Promise.withResolvers<true>()
    const { promise: noteIsPastItsChecks, resolve: markPastChecks } = Promise.withResolvers<true>()
    // The write stages the note in a temporary file after its name check, so a
    // pause there holds a note that is checked and not saved yet.
    vi.mocked(writeFile).mockImplementation(async (path, ...rest) => {
      if (dirname(String(path)) === join(vaultPath, "Old")) {
        markPastChecks(true)
        await moveHasAnswered
      }
      return actualFs.writeFile(path, ...rest)
    })
    onTestFinished(() => vi.mocked(writeFile).mockRestore())
    // Mutable: started during the scan, awaited after the move.
    let noteWrite: Promise<unknown> = Promise.resolve()
    changeAfterScanReads(join(vaultPath, "Hub.md"), async () => {
      noteWrite = vaultFs.writeNote(
        { vaultPath, path: "Old/late.md", body: "[[Old/a]]\n", windowsBindMount: false },
        logger,
      )
      await noteIsPastItsChecks
    })
    // If the move listed the folder before it looked for running writes, the note
    // could land in between and be missed by both. This makes it land there.
    const { listNotes } = vaultFs
    const listNotesSpy = vi.spyOn(vaultFs, "listNotes")
    listNotesSpy.mockImplementation(async (params, listLogger) => {
      const listedPaths = await listNotes(params, listLogger)

      if (params.folder === "Old") {
        letNoteLand(true)
        await noteWrite
      }
      return listedPaths
    })
    onTestFinished(() => listNotesSpy.mockRestore())

    try {
      await expect(moveFolder({ oldPath: "Old", newPath: "New" })).rejects.toThrow(
        new Error("concurrent write in progress"),
      )
    } finally {
      letNoteLand(true)
      await Promise.allSettled([noteWrite])
    }
    await noteWrite

    expect(await readTree()).toEqual({
      "Old/a.md": "a\n",
      "Old/late.md": "[[Old/a]]\n",
      "Hub.md": "[[Old/a]]\n",
    })
  })

  it.each([
    {
      label: "an empty folder appears at the new path",
      change: async (vaultPath: string) => {
        await mkdir(join(vaultPath, "New.js"))
      },
      message: 'destination exists: "New.js"',
      treeAfter: { "Hub.md": "hub\n", "Old.md/": "", "New.js/": "" },
    },
    {
      label: "the folder goes and another one appears at the new path",
      change: async (vaultPath: string) => {
        await rm(join(vaultPath, "Old.md"), { recursive: true })
        await mkdir(join(vaultPath, "New.js"))
      },
      message: 'folder not found: "Old.md"',
      treeAfter: { "Hub.md": "hub\n", "New.js/": "" },
    },
    {
      label: "another program puts a note in the folder's place",
      change: async (vaultPath: string) => {
        await rm(join(vaultPath, "Old.md"), { recursive: true })
        await writeFile(join(vaultPath, "Old.md"), "a note\n")
      },
      message: 'folder not found: "Old.md"',
      treeAfter: { "Hub.md": "hub\n", "Old.md": "a note\n" },
    },
  ])("moves nothing when $label during the scan", async ({ change, message, treeAfter }) => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old.md/": "",
      "Hub.md": "hub\n",
    })
    changeAfterScanReads(join(vaultPath, "Hub.md"), () => change(vaultPath))

    await expect(moveFolder({ oldPath: "Old.md", newPath: "New.js" })).rejects.toThrow(
      new Error(message),
    )

    expect(await readTree()).toEqual(treeAfter)
  })

  it.skipIf(tempDiskIgnoresLetterCase)(
    "rewrites a linking note whose path differs from a moved note's only in letter case",
    async () => {
      const { moveFolder, readTree } = await setupVault({
        "Old/a.md": "a\n",
        "Old/b.md": "b\n",
        "old/a.md": "[[Old/b]]\n",
      })

      const result = await moveFolder({ oldPath: "Old", newPath: "New" })

      expect(result.updated_notes).toEqual(["old/a.md"])
      expect(await readTree()).toEqual({
        "New/a.md": "a\n",
        "New/b.md": "b\n",
        "old/a.md": "[[New/b]]\n",
      })
    },
  )

  it.skipIf(tempDiskIgnoresLetterCase)(
    "rewrites a linking note in a folder whose name differs from the moved one's only in letter case",
    async () => {
      const { moveFolder, readTree } = await setupVault({
        "Old/a.md": "a\n",
        "old/Hub.md": "[[Old/a]]\n",
      })

      const result = await moveFolder({ oldPath: "Old", newPath: "New" })

      expect(result).toEqual({
        moved_to: "New",
        notes_moved: 1,
        files_moved: 0,
        links_updated: 1,
        updated_notes: ["old/Hub.md"],
        pruned_empty_folders: 0,
      })
      expect(await readTree()).toEqual({ "New/a.md": "a\n", "old/Hub.md": "[[New/a]]\n" })
    },
  )

  it("refuses to start while another move runs", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({ "Old/a.md": "a\n" })

    await runMoveUnlessConflicting({ vaultPath, mustRunAlone: false }, async () => {
      await expect(moveFolder({ oldPath: "Old", newPath: "New" })).rejects.toThrow(
        new Error("concurrent write in progress"),
      )
    })

    expect(await readTree()).toEqual({ "Old/a.md": "a\n" })
  })

  it("keeps another move from starting until it ends", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({ "Old/a.md": "a\n" })
    const otherMove = { vaultPath, mustRunAlone: false }

    const runningMove = moveFolder({ oldPath: "Old", newPath: "New" })
    try {
      await expect(runMoveUnlessConflicting(otherMove, async () => "moved")).rejects.toThrow(
        new Error("concurrent write in progress"),
      )
    } finally {
      await Promise.allSettled([runningMove])
    }
    await runningMove

    expect(await readTree()).toEqual({ "New/a.md": "a\n" })
    await expect(runMoveUnlessConflicting(otherMove, async () => "moved")).resolves.toBe("moved")
  })

  it.skipIf(tempDiskIgnoresLetterCase)(
    "leaves one spelling when a note is written to another spelling of the new name meanwhile",
    async () => {
      const { vaultPath, logger, moveFolder, readTree } = await setupVault({ "Old/a.md": "a\n" })
      // Mutable: set when the rename starts, and awaited after the move.
      let noteWrite: Promise<unknown> | undefined
      vi.mocked(rename).mockImplementation(async (from, to) => {
        if (String(from) === join(vaultPath, "Old")) {
          noteWrite = captureRejection(
            vaultFs.writeNote(
              { vaultPath, path: "new/b.md", body: "b\n", windowsBindMount: false },
              logger,
            ),
          )
          // Long enough for the note to be saved if nothing held it back.
          await sleep(100)
        }
        return actualFs.rename(from, to)
      })
      onTestFinished(() => vi.mocked(rename).mockRestore())

      try {
        await moveFolder({ oldPath: "Old", newPath: "New" })
      } finally {
        await Promise.allSettled([noteWrite])
      }

      expect(await noteWrite).toEqual(
        new Error(
          'EEXIST: a device that ignores letter case can\'t keep "new" apart from the existing "New"; use that spelling, or a name that differs in more than letter case',
        ),
      )
      expect(await readTree()).toEqual({ "New/a.md": "a\n" })
    },
  )
})

describe("moveFolder — failures", () => {
  const failRename = (params: { vaultPath: string; code: string; carriesOut: boolean }): void => {
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (String(from) !== join(params.vaultPath, "Old")) return actualFs.rename(from, to)
      if (params.carriesOut) await actualFs.rename(from, to)
      throw Object.assign(new Error(`${params.code}: rename failed`), { code: params.code })
    })
    onTestFinished(() => vi.mocked(rename).mockRestore())
  }

  it("changes nothing and names the disk's error code when the rename fails", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.md": "[[Old/a]]\n",
      "Hub.md": "[[Old/a]]\n",
    })
    const treeBefore = await readTree()
    failRename({ vaultPath, code: "EXDEV", carriesOut: false })

    await expect(moveFolder({ oldPath: "Old", newPath: "New" })).rejects.toThrow(
      new Error(
        'move aborted: the disk could not rename "Old" to "New" (EXDEV). Nothing was moved.',
      ),
    )

    expect(await readTree()).toEqual(treeBefore)
  })

  it("changes nothing when another program creates the destination right before the rename", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.md": "[[Old/a]]\n",
      "Hub.md": "[[Old/a]]\n",
    })
    const treeBefore = await readTree()
    // The error is thrown here, because disks differ: ext4 answers ENOTEMPTY and
    // XFS EEXIST.
    changeBeforeFolderRename(vaultPath, async () => {
      await mkdir(join(vaultPath, "New"))
      await writeFile(join(vaultPath, "New/other.md"), "other\n")
      throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" })
    })

    await expect(moveFolder({ oldPath: "Old", newPath: "New" })).rejects.toThrow(
      new Error(
        'move aborted: the disk could not rename "Old" to "New" (ENOTEMPTY). Nothing was moved.',
      ),
    )

    expect(await readTree()).toEqual({ ...treeBefore, "New/other.md": "other\n" })
  })

  it("rewrites no link when another program takes the folder away right before the rename", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Hub.md": "[[Old/a]]\n",
    })
    changeBeforeFolderRename(vaultPath, async () => {
      await actualFs.rename(join(vaultPath, "Old"), join(vaultPath, "Elsewhere"))
    })

    await expect(moveFolder({ oldPath: "Old", newPath: "New" })).rejects.toThrow(
      new Error(
        'move aborted: the disk could not rename "Old" to "New" (ENOENT). Nothing was moved.',
      ),
    )

    expect(await readTree()).toEqual({ "Elsewhere/a.md": "a\n", "Hub.md": "[[Old/a]]\n" })
  })

  it("finishes the move when the disk reports a failure for a rename it carried out", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Hub.md": "[[Old/a]]\n",
    })
    failRename({ vaultPath, code: "ENOENT", carriesOut: true })

    const result = await moveFolder({ oldPath: "Old", newPath: "New" })

    expect(result.updated_notes).toEqual(["Hub.md"])
    expect(await readTree()).toEqual({ "New/a.md": "a\n", "Hub.md": "[[New/a]]\n" })
  })

  it("names the files whose links could not be saved, and saves the others", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Old/b.md": "[[Old/a]]\n",
      "Hub.md": "[[Old/a]]\n",
      "Zoo.md": "[[Old/a]]\n",
    })
    vi.mocked(rename).mockImplementation(async (from, to) => {
      const isRefusedSave = ["Hub.md", "New/b.md"].some(
        (path) => String(to) === join(vaultPath, path),
      )

      if (isRefusedSave) throw new Error("disk full")
      return actualFs.rename(from, to)
    })
    onTestFinished(() => vi.mocked(rename).mockRestore())

    await expect(moveFolder({ oldPath: "Old", newPath: "New" })).rejects.toThrow(
      new Error(
        'move incomplete: the folder is now at "New", but the links in 2 of 3 files could not be updated: "Hub.md", "New/b.md". Update the links in those files directly.',
      ),
    )

    expect(await readTree()).toEqual({
      "New/a.md": "a\n",
      "New/b.md": "[[Old/a]]\n",
      "Hub.md": "[[Old/a]]\n",
      "Zoo.md": "[[New/a]]\n",
    })
  })

  it("removes no emptied parent folder when a file's links could not be saved", async () => {
    const { vaultPath, moveFolder, readTree } = await setupVault({
      "Top/Old/a.md": "a\n",
      "Hub.md": "[[Top/Old/a]]\n",
    })
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (String(to) === join(vaultPath, "Hub.md")) throw new Error("disk full")
      return actualFs.rename(from, to)
    })
    onTestFinished(() => vi.mocked(rename).mockRestore())

    await expect(
      moveFolder({ oldPath: "Top/Old", newPath: "New", pruneEmptyFolders: true }),
    ).rejects.toThrow(
      new Error(
        'move incomplete: the folder is now at "New", but the links in 1 of 1 files could not be updated: "Hub.md". Update the links in those files directly.',
      ),
    )

    expect(await readTree()).toEqual({
      "New/a.md": "a\n",
      "Top/": "",
      "Hub.md": "[[Top/Old/a]]\n",
    })
  })

  it("logs the files to rewrite before it renames the folder", async () => {
    const { vaultPath, moveFolder, logCalls } = await setupVault({
      "Old/a.md": "[[Old/a]]\n",
      "Hub.md": "[[Old/a]]\n",
    })
    // Mutable: set when the disk is asked to rename the folder.
    let lastLineBeforeRename: LogCall | undefined
    changeBeforeFolderRename(vaultPath, async () => {
      lastLineBeforeRename = logCalls.at(-1)
    })

    await moveFolder({ oldPath: "Old", newPath: "New" })

    expect(lastLineBeforeRename?.message).toBe("renaming a folder, then rewriting links")

    const moveLogCalls = logCalls.filter(({ message }) => /renam|folder move/.test(message))
    expect(moveLogCalls).toEqual([
      {
        level: "info",
        message: "renaming a folder, then rewriting links",
        data: { from: "Old", to: "New", pathsToRewrite: ["Hub.md", "Old/a.md"] },
      },
      {
        level: "info",
        message: "folder move complete",
        data: {
          from: "Old",
          to: "New",
          notesMoved: 1,
          filesMoved: 0,
          linksUpdated: 2,
          sourcesUpdated: 2,
          uncheckedCount: 0,
          prunedFolderCount: 0,
        },
      },
    ])
  })
})

describe("moveFolder — files the scan cannot read", () => {
  it("names a damaged canvas in the advisories, and says nothing about an empty one", async () => {
    const { moveFolder, readTree } = await setupVault({
      "Old/a.md": "a\n",
      "Broken.canvas": "{",
      "Empty.canvas": "",
      "Hub.md": "[[Old/a]]\n",
    })

    const result = await moveFolder({ oldPath: "Old", newPath: "New" })

    expect(result).toEqual({
      moved_to: "New",
      notes_moved: 1,
      files_moved: 0,
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
      advisories: [
        'These files could not be read, so their links were not checked: "Broken.canvas".',
      ],
    })
    expect(await readTree()).toEqual({
      "New/a.md": "a\n",
      "Broken.canvas": "{",
      "Empty.canvas": "",
      "Hub.md": "[[New/a]]\n",
    })
  })

  it("names a damaged canvas of the folder at its path after the move", async () => {
    const { moveFolder, readTree } = await setupVault({ "Old/Broken.canvas": "{" })

    const result = await moveFolder({ oldPath: "Old", newPath: "New" })

    expect(result.advisories).toEqual([
      'These files could not be read, so their links were not checked: "New/Broken.canvas".',
    ])
    expect(await readTree()).toEqual({ "New/Broken.canvas": "{" })
  })

  it("gives the advisory on the new name before the one on unread files", async () => {
    const { moveFolder } = await setupVault({ "CSharp/a.md": "a\n", "Broken.canvas": "{" })

    const result = await moveFolder({ oldPath: "CSharp", newPath: "C#" })

    expect(result.advisories).toEqual([
      linkAdvisory({ quotedCharacter: '"#"', addedPath: "C#" }),
      'These files could not be read, so their links were not checked: "Broken.canvas".',
    ])
  })

  it.skipIf(runsAsRoot)("names a note the server may not read", async () => {
    const { vaultPath, moveFolder } = await setupVault({
      "Old/a.md": "a\n",
      "Private.md": "[[Old/a]]\n",
    })
    await chmod(join(vaultPath, "Private.md"), 0o000)

    const result = await moveFolder({ oldPath: "Old", newPath: "New" })

    expect(result.advisories).toEqual([
      'These files could not be read, so their links were not checked: "Private.md".',
    ])
    expect((await lstat(join(vaultPath, "New/a.md"))).isFile()).toBe(true)
  })
})
