import { describe, it, expect, onTestFinished, vi } from "vitest"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

// Pass-through spies, so a test can stub the identity reads the walk makes
// (helpers/stub-entry-identity.ts)
vi.mock("node:fs/promises", { spy: true })
import {
  assertWithinWriteLimit,
  findWritableFolderDepth,
  isFolderWritable,
  readWritableStoredPath,
} from "../writable-folders.js"
import { logger } from "../../../logger.js"
import { createUploadLinks } from "../../uploads/upload-links.js"
import { assetOperations } from "../asset-operations.js"
import { createMemoryStore } from "../memory-store.js"
import { noteTemplates } from "../note-templates.js"
import { taskMutations } from "../task-mutations.js"
import { vaultFs } from "../vault-filesystem.js"
import { vaultPatcher } from "../vault-patcher.js"
import { listChangedPaths, readFolderTree } from "../../../__tests__/helpers/folder-tree.js"
import { tempDiskIgnoresLetterCase } from "../../../__tests__/helpers/temp-disk-ignores-letter-case.js"
import { withFileLock } from "../../../utils/file-write-lock.js"
import { stubLstatAliases } from "./helpers/stub-entry-identity.js"

/** A vault with a folder beside it that no tool may reach, both removed when
 *  the test ends. `files` are paths inside the vault. */
const createVaultBesideOutsideFolder = async (
  files: readonly string[],
): Promise<{ vaultPath: string; outsideFolder: string }> => {
  const root = await mkdtemp(join(tmpdir(), "writable-folders-test-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))

  const vaultPath = join(root, "vault")
  const outsideFolder = join(root, "outside")
  await mkdir(vaultPath)
  await mkdir(outsideFolder)

  for (const file of files) {
    await mkdir(dirname(join(vaultPath, file)), { recursive: true })
    await writeFile(join(vaultPath, file), "text", "utf8")
  }
  return { vaultPath, outsideFolder }
}

/** The names readWritableStoredPath returns for a path it allows. */
const readWritableNames = async (params: {
  vaultPath: string
  path: string
  writableFolders: readonly string[] | null
}): Promise<readonly string[]> => {
  const { vaultPath, path, writableFolders } = params
  const storedPath = await readWritableStoredPath({
    vaultPath,
    fullPath: join(vaultPath, path),
    writableFolders,
  })
  return storedPath.names
}

const outsideMessage = (params: { path: string; listedFolders: string }): string => {
  return `write blocked: "${params.path}" is outside the folders that can be written (${params.listedFolders})`
}

const linkMessage = (path: string): string => {
  return `write blocked: "${path}" goes through a symbolic link`
}

describe("readWritableStoredPath", () => {
  it.each([
    { label: "a note in the listed folder", path: "Inbox/a.md", writableFolders: ["Inbox"] },
    { label: "a note in a folder below it", path: "Inbox/2026/a.md", writableFolders: ["Inbox"] },
    {
      label: "a note in a listed folder that lies in another folder",
      path: "Drafts/Agent/a.md",
      writableFolders: ["Drafts/Agent"],
    },
    {
      label: "a note in the second listed folder",
      path: "Drafts/Agent/a.md",
      writableFolders: ["Inbox", "Drafts/Agent"],
    },
  ])("allows $label", async ({ path, writableFolders }) => {
    const { vaultPath } = await createVaultBesideOutsideFolder([path])

    expect(await readWritableNames({ vaultPath, path, writableFolders })).toEqual(path.split("/"))
  })

  it.each([
    { label: "a note in another folder", path: "Projects/a.md" },
    { label: "a note at the vault root", path: "a.md" },
    { label: "a folder whose name starts with the listed one", path: "Inbox2/a.md" },
    { label: "a folder of the same name below another folder", path: "Projects/Inbox/a.md" },
    { label: "an entry named like the listed folder", path: "Inbox" },
  ])("refuses $label", async ({ path }) => {
    const { vaultPath } = await createVaultBesideOutsideFolder([path])

    await expect(
      readWritableNames({ vaultPath, path, writableFolders: ["Inbox"] }),
    ).rejects.toThrow(new Error(outsideMessage({ path, listedFolders: '"Inbox"' })))
  })

  it("names every listed folder in the refusal", async () => {
    const { vaultPath } = await createVaultBesideOutsideFolder(["Drafts/a.md"])

    await expect(
      readWritableNames({
        vaultPath,
        path: "Drafts/a.md",
        writableFolders: ["Inbox", "Drafts/Agent"],
      }),
    ).rejects.toThrow(
      new Error(outsideMessage({ path: "Drafts/a.md", listedFolders: '"Inbox", "Drafts/Agent"' })),
    )
  })

  it("allows every visible path with no limit, a linked folder included", async () => {
    const { vaultPath, outsideFolder } = await createVaultBesideOutsideFolder(["Projects/a.md"])
    await symlink(outsideFolder, join(vaultPath, "Projects/shared"))

    expect(
      await readWritableNames({
        vaultPath,
        path: "Projects/shared/new.md",
        writableFolders: null,
      }),
    ).toEqual(["Projects", "shared", "new.md"])
  })

  it("refuses a hidden entry in a listed folder with the hidden path error", async () => {
    const { vaultPath } = await createVaultBesideOutsideFolder(["Inbox/.secret/a.md"])

    await expect(
      readWritableNames({ vaultPath, path: "Inbox/.secret/a.md", writableFolders: ["Inbox"] }),
    ).rejects.toThrow(
      new Error('hidden path blocked: "Inbox/.secret/a.md" targets a hidden file or folder'),
    )
  })

  describe("letter case", () => {
    it.skipIf(tempDiskIgnoresLetterCase)(
      "refuses a new path that spells the listed folder in another letter case",
      async () => {
        const { vaultPath } = await createVaultBesideOutsideFolder(["Inbox/a.md"])

        await expect(
          readWritableNames({ vaultPath, path: "inbox/new.md", writableFolders: ["Inbox"] }),
        ).rejects.toThrow(
          new Error(outsideMessage({ path: "inbox/new.md", listedFolders: '"Inbox"' })),
        )
      },
    )

    it("allows another spelling that opens the listed folder, by its stored name", async () => {
      const { vaultPath } = await createVaultBesideOutsideFolder(["Inbox/a.md"])
      stubLstatAliases(new Map([[join(vaultPath, "inbox"), join(vaultPath, "Inbox")]]))

      expect(
        await readWritableNames({ vaultPath, path: "inbox/a.md", writableFolders: ["Inbox"] }),
      ).toEqual(["Inbox", "a.md"])
    })

    it("refuses a spelling that matches the list but opens a folder stored under another", async () => {
      const { vaultPath } = await createVaultBesideOutsideFolder(["Projects/a.md"])
      stubLstatAliases(new Map([[join(vaultPath, "Inbox"), join(vaultPath, "Projects")]]))

      await expect(
        readWritableNames({ vaultPath, path: "Inbox/a.md", writableFolders: ["Inbox"] }),
      ).rejects.toThrow(new Error(outsideMessage({ path: "Inbox/a.md", listedFolders: '"Inbox"' })))
    })
  })

  // Written as escapes, because an editor can turn one form into the other
  describe("accented names", () => {
    const COMPOSED = "Caf\u00e9"
    const DECOMPOSED = "Cafe\u0301"

    it.each([
      { label: "decomposed", storedFolder: DECOMPOSED, listedFolder: COMPOSED },
      { label: "composed", storedFolder: COMPOSED, listedFolder: DECOMPOSED },
    ])(
      "allows a folder stored in $label form that is listed in the other",
      async ({ storedFolder, listedFolder }) => {
        const path = `${storedFolder}/a.md`
        const { vaultPath } = await createVaultBesideOutsideFolder([path])

        expect(
          await readWritableNames({ vaultPath, path, writableFolders: [listedFolder] }),
        ).toEqual([storedFolder, "a.md"])
      },
    )

    it("refuses a folder whose name only lacks the accent", async () => {
      const { vaultPath } = await createVaultBesideOutsideFolder(["Cafe/a.md"])

      await expect(
        readWritableNames({ vaultPath, path: "Cafe/a.md", writableFolders: [COMPOSED] }),
      ).rejects.toThrow(
        new Error(outsideMessage({ path: "Cafe/a.md", listedFolders: `"${COMPOSED}"` })),
      )
    })
  })

  describe("a listed folder that does not exist yet", () => {
    it("allows a new note in it", async () => {
      const { vaultPath } = await createVaultBesideOutsideFolder([])

      expect(
        await readWritableNames({ vaultPath, path: "Inbox/new.md", writableFolders: ["Inbox"] }),
      ).toEqual(["Inbox", "new.md"])
    })

    it("refuses a new note in a folder spelled in another letter case", async () => {
      const { vaultPath } = await createVaultBesideOutsideFolder([])

      await expect(
        readWritableNames({ vaultPath, path: "inbox/new.md", writableFolders: ["Inbox"] }),
      ).rejects.toThrow(
        new Error(outsideMessage({ path: "inbox/new.md", listedFolders: '"Inbox"' })),
      )
    })
  })

  describe("symbolic links", () => {
    it("refuses a path through a linked folder below the listed one", async () => {
      const { vaultPath, outsideFolder } = await createVaultBesideOutsideFolder(["Inbox/a.md"])
      await symlink(outsideFolder, join(vaultPath, "Inbox/shared"))

      await expect(
        readWritableNames({
          vaultPath,
          path: "Inbox/shared/new.md",
          writableFolders: ["Inbox"],
        }),
      ).rejects.toThrow(new Error(linkMessage("Inbox/shared/new.md")))
    })

    it("refuses a linked note in the listed folder", async () => {
      const { vaultPath, outsideFolder } = await createVaultBesideOutsideFolder(["Inbox/a.md"])
      await writeFile(join(outsideFolder, "target.md"), "text", "utf8")
      await symlink(join(outsideFolder, "target.md"), join(vaultPath, "Inbox/linked.md"))

      await expect(
        readWritableNames({ vaultPath, path: "Inbox/linked.md", writableFolders: ["Inbox"] }),
      ).rejects.toThrow(new Error(linkMessage("Inbox/linked.md")))
    })

    it("refuses a link that stays inside the listed folder", async () => {
      const { vaultPath } = await createVaultBesideOutsideFolder(["Inbox/real/a.md"])
      await symlink(join(vaultPath, "Inbox/real"), join(vaultPath, "Inbox/alias"))

      await expect(
        readWritableNames({ vaultPath, path: "Inbox/alias/a.md", writableFolders: ["Inbox"] }),
      ).rejects.toThrow(new Error(linkMessage("Inbox/alias/a.md")))
    })

    it("allows a listed folder that is a link itself", async () => {
      const { vaultPath, outsideFolder } = await createVaultBesideOutsideFolder([])
      await symlink(outsideFolder, join(vaultPath, "Inbox"))

      expect(
        await readWritableNames({ vaultPath, path: "Inbox/new.md", writableFolders: ["Inbox"] }),
      ).toEqual(["Inbox", "new.md"])
    })

    it("refuses a listed folder that is a link to the server's own files", async () => {
      const { vaultPath, outsideFolder } = await createVaultBesideOutsideFolder([])
      vi.stubEnv("VAULT_PATH", vaultPath)
      vi.stubEnv("INDEX_DB_PATH", join(outsideFolder, "index.db"))
      onTestFinished(() => {
        vi.unstubAllEnvs()
      })
      await symlink(outsideFolder, join(vaultPath, "Inbox"))

      await expect(
        readWritableNames({ vaultPath, path: "Inbox/new.md", writableFolders: ["Inbox"] }),
      ).rejects.toThrow(
        new Error(
          'path traversal blocked: "Inbox/new.md" follows a link to the server\'s own files',
        ),
      )
    })

    it("allows a listed folder that lies below a linked one", async () => {
      const { vaultPath, outsideFolder } = await createVaultBesideOutsideFolder([])
      await mkdir(join(outsideFolder, "Inbox"))
      await symlink(outsideFolder, join(vaultPath, "Drafts"))

      expect(
        await readWritableNames({
          vaultPath,
          path: "Drafts/Inbox/new.md",
          writableFolders: ["Drafts/Inbox"],
        }),
      ).toEqual(["Drafts", "Inbox", "new.md"])
    })

    it("allows a linked folder that is listed beside the folder it lies in", async () => {
      const { vaultPath, outsideFolder } = await createVaultBesideOutsideFolder(["Drafts/a.md"])
      await symlink(outsideFolder, join(vaultPath, "Drafts/Shared"))

      expect(
        await readWritableNames({
          vaultPath,
          path: "Drafts/Shared/new.md",
          writableFolders: ["Drafts", "Drafts/Shared"],
        }),
      ).toEqual(["Drafts", "Shared", "new.md"])
    })
  })
})

describe("assertWithinWriteLimit", () => {
  it("refuses a path outside the list", async () => {
    const { vaultPath } = await createVaultBesideOutsideFolder(["Projects/a.md"])

    await expect(
      assertWithinWriteLimit({
        vaultPath,
        fullPath: join(vaultPath, "Projects/a.md"),
        writableFolders: ["Inbox"],
      }),
    ).rejects.toThrow(
      new Error(outsideMessage({ path: "Projects/a.md", listedFolders: '"Inbox"' })),
    )
  })

  it("refuses nothing with no limit, not even a hidden entry", async () => {
    const { vaultPath } = await createVaultBesideOutsideFolder([".hidden/a.md"])

    await expect(
      assertWithinWriteLimit({
        vaultPath,
        fullPath: join(vaultPath, ".hidden/a.md"),
        writableFolders: null,
      }),
    ).resolves.toBeUndefined()
  })
})

describe("findWritableFolderDepth", () => {
  it.each([
    {
      label: "3 for a path in the deepest of three folders",
      path: "Drafts/Agent/2026/a.md",
      folderDepth: 3,
    },
    {
      label: "1 for a path that only the outer one holds",
      path: "Drafts/Other/a.md",
      folderDepth: 1,
    },
    { label: "0 for a path in none of them", path: "Projects/a.md", folderDepth: 0 },
  ])("returns $label", ({ path, folderDepth }) => {
    expect(
      findWritableFolderDepth({
        pathNames: path.split("/"),
        writableFolders: ["Drafts", "Drafts/Agent/2026", "Drafts/Agent"],
      }),
    ).toBe(folderDepth)
  })
})

describe("isFolderWritable", () => {
  it.each([
    {
      label: "any folder with no limit",
      folder: "About Me",
      writableFolders: null,
      writable: true,
    },
    { label: "a listed folder", folder: "About Me", writableFolders: ["About Me"], writable: true },
    {
      label: "a folder inside a listed one",
      folder: "Agent/Memory",
      writableFolders: ["Inbox", "Agent"],
      writable: true,
    },
    {
      label: "a folder that is not listed",
      folder: "About Me",
      writableFolders: ["Inbox"],
      writable: false,
    },
    {
      label: "a folder that only holds a listed one",
      folder: "Agent",
      writableFolders: ["Agent/Memory"],
      writable: false,
    },
    {
      label: "a listed folder spelled in another letter case",
      folder: "About Me",
      writableFolders: ["about me"],
      writable: false,
    },
    {
      label: "a listed folder with its accent in the other form",
      folder: "Me\u0301moire",
      writableFolders: ["M\u00e9moire"],
      writable: true,
    },
  ])("answers $writable for $label", ({ folder, writableFolders, writable }) => {
    expect(isFolderWritable({ folder, writableFolders })).toBe(writable)
  })
})

describe("every write function", () => {
  const NOTE_TEXT = "---\nstatus: open\n---\n## Log\n\n- [ ] First ^first\n\nold text\n"
  const MEMORY_TEXT =
    "## Facts (newest first)\n\n- **2026-01-02**: First\n- **2026-01-01**: Second\n"

  /** A vault with the same files in `Inbox`, in `Projects` and in a folder
   *  outside the vault that `Inbox/shared` links to. `root` holds the vault and
   *  that folder. */
  const createVaultWithLinkedFolder = async (): Promise<{ root: string; vaultPath: string }> => {
    const { vaultPath, outsideFolder } = await createVaultBesideOutsideFolder([])
    const files = { "plan.md": NOTE_TEXT, "facts.md": MEMORY_TEXT, "rows.csv": "a,b\n" }

    for (const folder of [join(vaultPath, "Inbox"), join(vaultPath, "Projects"), outsideFolder]) {
      await mkdir(folder, { recursive: true })
      for (const [name, text] of Object.entries(files)) {
        await writeFile(join(folder, name), text, "utf8")
      }
    }
    await mkdir(join(vaultPath, "Templates"))
    await writeFile(join(vaultPath, "Templates/Meeting.md"), "# {{title}}\n", "utf8")
    await symlink(outsideFolder, join(vaultPath, "Inbox/shared"))
    return { root: dirname(vaultPath), vaultPath }
  }

  type WriteCall = {
    label: string
    /** The file the call names, inside the folder under test. */
    fileName: string
    write: (params: {
      vaultPath: string
      folder: string
      path: string
      writableFolders: readonly string[]
    }) => Promise<unknown>
  }

  const WRITE_CALLS: readonly WriteCall[] = [
    {
      label: "writeNote, for a new note",
      fileName: "new.md",
      write: ({ vaultPath, path, writableFolders }) => {
        return vaultFs.writeNote(
          { vaultPath, path, body: "text", windowsBindMount: false, writableFolders },
          logger,
        )
      },
    },
    {
      label: "writeNote, for an overwrite",
      fileName: "plan.md",
      write: ({ vaultPath, path, writableFolders }) => {
        return vaultFs.writeNote(
          {
            vaultPath,
            path,
            body: "text",
            overwrite: true,
            windowsBindMount: false,
            writableFolders,
          },
          logger,
        )
      },
    },
    {
      label: "createNote, from a template",
      fileName: "new.md",
      write: ({ vaultPath, path, writableFolders }) => {
        return noteTemplates.createNote(
          {
            vaultPath,
            path,
            templatePath: "Templates/Meeting.md",
            body: "",
            dailyNotesFolder: undefined,
            windowsBindMount: false,
            writableFolders,
          },
          logger,
        )
      },
    },
    {
      label: "updateProperties",
      fileName: "plan.md",
      write: ({ vaultPath, path, writableFolders }) => {
        return vaultFs.updateProperties(
          { vaultPath, path, properties: { status: "done" }, writableFolders },
          logger,
        )
      },
    },
    {
      label: "replaceProperties",
      fileName: "plan.md",
      write: ({ vaultPath, path, writableFolders }) => {
        return vaultFs.replaceProperties(
          { vaultPath, path, properties: { status: "done" }, writableFolders },
          logger,
        )
      },
    },
    {
      label: "patchNote",
      fileName: "plan.md",
      write: ({ vaultPath, path, writableFolders }) => {
        return vaultPatcher.patchNote(
          { vaultPath, path, operation: "append", content: "more", writableFolders },
          logger,
        )
      },
    },
    {
      label: "replaceInNote",
      fileName: "plan.md",
      write: ({ vaultPath, path, writableFolders }) => {
        return vaultPatcher.replaceInNote(
          { vaultPath, path, oldText: "old text", newText: "new text", writableFolders },
          logger,
        )
      },
    },
    {
      label: "deleteSpan",
      fileName: "plan.md",
      write: ({ vaultPath, path, writableFolders }) => {
        return vaultPatcher.deleteSpan(
          { vaultPath, path, startAnchor: "old text", writableFolders },
          logger,
        )
      },
    },
    {
      label: "replaceSpan",
      fileName: "plan.md",
      write: ({ vaultPath, path, writableFolders }) => {
        return vaultPatcher.replaceSpan(
          { vaultPath, path, startAnchor: "old text", content: "new text", writableFolders },
          logger,
        )
      },
    },
    {
      label: "insertAtAnchor",
      fileName: "plan.md",
      write: ({ vaultPath, path, writableFolders }) => {
        return vaultPatcher.insertAtAnchor(
          {
            vaultPath,
            path,
            anchor: "old text",
            position: "after",
            content: "more",
            writableFolders,
          },
          logger,
        )
      },
    },
    {
      label: "createTask",
      fileName: "plan.md",
      write: ({ vaultPath, path, writableFolders }) => {
        return taskMutations.createTask(
          {
            vaultPath,
            path,
            statusRegistry: new Map(),
            description: "Second",
            blockId: "second",
            writableFolders,
          },
          logger,
        )
      },
    },
    {
      label: "updateTask",
      fileName: "plan.md",
      write: ({ vaultPath, path, writableFolders }) => {
        return taskMutations.updateTask(
          {
            vaultPath,
            path,
            statusRegistry: new Map(),
            blockId: "first",
            description: "Changed",
            writableFolders,
          },
          logger,
        )
      },
    },
    {
      label: "deleteNote",
      fileName: "plan.md",
      write: ({ vaultPath, path, writableFolders }) => {
        return vaultFs.deleteNote(
          {
            vaultPath,
            path,
            protectedPaths: [],
            pruneEmptyFolders: true,
            trashOption: "none",
            writableFolders,
          },
          logger,
        )
      },
    },
    {
      label: "deleteAsset",
      fileName: "rows.csv",
      write: ({ vaultPath, path, writableFolders }) => {
        return vaultFs.deleteAsset(
          {
            vaultPath,
            path,
            protectedPaths: [],
            pruneEmptyFolders: true,
            trashOption: "none",
            writableFolders,
          },
          logger,
        )
      },
    },
    {
      label: "writeAssetContent",
      fileName: "rows.csv",
      write: ({ vaultPath, path, writableFolders }) => {
        return assetOperations.writeAssetContent(
          {
            vaultPath,
            path,
            content: "c,d\n",
            overwrite: true,
            windowsBindMount: false,
            writableFolders,
          },
          logger,
        )
      },
    },
    {
      label: "writeAssetBytes",
      fileName: "new.csv",
      write: ({ vaultPath, path, writableFolders }) => {
        return assetOperations.writeAssetBytes(
          {
            vaultPath,
            path,
            bytes: Buffer.from("c,d\n"),
            overwrite: false,
            windowsBindMount: false,
            writableFolders,
          },
          logger,
        )
      },
    },
    {
      label: "updateMemory",
      fileName: "facts.md",
      write: ({ vaultPath, folder, writableFolders }) => {
        return createMemoryStore({ memoryDir: folder, writableFolders }).updateMemory(
          { vaultPath, file: "facts", section: "Facts (newest first)", entry: "Third" },
          logger,
        )
      },
    },
    {
      label: "deleteMemory",
      fileName: "facts.md",
      write: ({ vaultPath, folder, writableFolders }) => {
        return createMemoryStore({ memoryDir: folder, writableFolders }).deleteMemory(
          {
            vaultPath,
            file: "facts",
            section: "Facts (newest first)",
            date: "2026-01-01",
            entry: "Second",
          },
          logger,
        )
      },
    },
  ]

  it.each(WRITE_CALLS)(
    "$label refuses a path outside the list and changes nothing",
    async ({ fileName, write }) => {
      const { root, vaultPath } = await createVaultWithLinkedFolder()
      const treeBefore = await readFolderTree(root)
      const path = `Projects/${fileName}`

      await expect(
        write({ vaultPath, folder: "Projects", path, writableFolders: ["Inbox"] }),
      ).rejects.toThrow(new Error(outsideMessage({ path, listedFolders: '"Inbox"' })))

      expect(await readFolderTree(root)).toEqual(treeBefore)
    },
  )

  it.each(WRITE_CALLS)(
    "$label refuses a path through a linked folder and changes nothing",
    async ({ fileName, write }) => {
      const { root, vaultPath } = await createVaultWithLinkedFolder()
      const treeBefore = await readFolderTree(root)
      const path = `Inbox/shared/${fileName}`

      await expect(
        write({ vaultPath, folder: "Inbox/shared", path, writableFolders: ["Inbox"] }),
      ).rejects.toThrow(new Error(linkMessage(path)))

      expect(await readFolderTree(root)).toEqual(treeBefore)
    },
  )

  it.each(WRITE_CALLS)(
    "$label changes only its own path in the listed folder",
    async ({ fileName, write }) => {
      const { root, vaultPath } = await createVaultWithLinkedFolder()
      const treeBefore = await readFolderTree(root)

      await write({
        vaultPath,
        folder: "Inbox",
        path: `Inbox/${fileName}`,
        writableFolders: ["Inbox"],
      })

      const changedPaths = listChangedPaths(treeBefore, await readFolderTree(root))
      expect(changedPaths).toEqual([`vault/Inbox/${fileName}`])
    },
  )

  /** Holds the write lock of a path until `release` is called, or the test ends. */
  const holdWriteLock = (fullPath: string): { release: () => Promise<void> } => {
    const { promise: lockReleased, resolve: releaseLock } = Promise.withResolvers<undefined>()
    const holdingWrite = withFileLock(fullPath, () => lockReleased)
    const release = async (): Promise<void> => {
      releaseLock(undefined)
      await holdingWrite
    }
    onTestFinished(release)
    return { release }
  }

  // A check that ran before the lock would answer with the list here. The folders
  // could then change between that check and the write.
  const isMemoryCall = ({ label }: WriteCall): boolean => label.endsWith("Memory")
  it.each(WRITE_CALLS.filter((writeCall) => !isMemoryCall(writeCall)))(
    "$label checks the list only once it has the path's lock",
    async ({ fileName, write }) => {
      const { vaultPath } = await createVaultWithLinkedFolder()
      const path = `Projects/${fileName}`
      holdWriteLock(join(vaultPath, path))

      await expect(
        write({ vaultPath, folder: "Projects", path, writableFolders: ["Inbox"] }),
      ).rejects.toThrow(new Error("concurrent write in progress"))
    },
  )

  // The memory store waits for the lock instead of refusing.
  it.each(WRITE_CALLS.filter(isMemoryCall))(
    "$label refuses a file that became a link while it waited for the lock",
    async ({ fileName, write }) => {
      const { root, vaultPath } = await createVaultWithLinkedFolder()
      const path = `Inbox/${fileName}`
      const { release } = holdWriteLock(join(vaultPath, path))

      const waitingWrite = write({ vaultPath, folder: "Inbox", path, writableFolders: ["Inbox"] })
      await rm(join(vaultPath, path))
      await symlink(join(vaultPath, "Projects", fileName), join(vaultPath, path))
      const treeBefore = await readFolderTree(root)
      const refusal = expect(waitingWrite).rejects.toThrow(new Error(linkMessage(path)))
      await release()
      await refusal

      expect(await readFolderTree(root)).toEqual(treeBefore)
    },
  )

  it.each([
    {
      label: "writeNote",
      fileName: "deep.md",
      write: (params: { vaultPath: string; path: string }) => {
        return vaultFs.writeNote(
          { ...params, body: "text", windowsBindMount: false, writableFolders: ["Inbox"] },
          logger,
        )
      },
    },
    {
      label: "writeAssetContent",
      fileName: "deep.csv",
      write: (params: { vaultPath: string; path: string }) => {
        return assetOperations.writeAssetContent(
          {
            ...params,
            content: "a,b\n",
            overwrite: false,
            windowsBindMount: false,
            writableFolders: ["Inbox"],
          },
          logger,
        )
      },
    },
  ])("$label creates no folder for a refused new path", async ({ fileName, write }) => {
    const { root, vaultPath } = await createVaultWithLinkedFolder()
    const treeBefore = await readFolderTree(root)
    const path = `Projects/New/${fileName}`

    await expect(write({ vaultPath, path })).rejects.toThrow(
      new Error(outsideMessage({ path, listedFolders: '"Inbox"' })),
    )

    expect(await readFolderTree(root)).toEqual(treeBefore)
  })

  it.each([
    {
      label: "outside the list",
      path: "Projects/new.png",
      message: outsideMessage({ path: "Projects/new.png", listedFolders: '"Inbox"' }),
    },
    {
      label: "through a linked folder",
      path: "Inbox/shared/new.png",
      message: linkMessage("Inbox/shared/new.png"),
    },
  ])("createLink refuses an upload link for a path $label", async ({ path, message }) => {
    const { vaultPath } = await createVaultWithLinkedFolder()
    const uploadLinks = createUploadLinks({
      vaultPath,
      uploadUrl: "https://vault.example.com/upload",
      maxFileBytes: 1000,
      proxyMaxBodyBytes: undefined,
      mcpJsonBodyLimitBytes: 1000,
      writableFolders: ["Inbox"],
    })

    await expect(
      uploadLinks.createLink({ path, overwrite: false, approvedBy: undefined }, logger),
    ).rejects.toThrow(new Error(message))
  })
})
