import { describe, it, expect, onTestFinished, vi } from "vitest"
import { chmod, link, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Pass-through spies, so a test can stub the identity and listing reads the
// walk makes (helpers/stub-entry-identity.ts)
vi.mock("node:fs/promises", { spy: true })
import {
  findNewNameCollision,
  listNewNames,
  readStoredPath,
  readVisibleStoredPath,
} from "../stored-path.js"
import type { EntryIdentity } from "../stored-path.js"
import { runsAsRoot } from "../../../__tests__/runs-as-root.js"
import {
  stubFolderListing,
  stubLstatAliases,
  stubZeroInodes,
} from "./helpers/stub-entry-identity.js"

/** A temp vault holding the given files, removed when the test ends. */
const createVault = async (files: Readonly<Record<string, string>>): Promise<string> => {
  const vault = await mkdtemp(join(tmpdir(), "stored-path-test-"))
  onTestFinished(() => rm(vault, { recursive: true, force: true }))

  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = join(vault, relativePath)
    await mkdir(join(fullPath, ".."), { recursive: true })
    await writeFile(fullPath, content, "utf8")
  }
  return vault
}

/** The entry's real identity, read the way the walk reads it. */
const readIdentity = async (fullPath: string): Promise<EntryIdentity> => {
  const stats = await lstat(fullPath, { bigint: true })
  return { dev: stats.dev, ino: stats.ino }
}

/** The error Node raises when a permission check refuses `syscall`. */
const permissionDenied = (params: { syscall: string; path: string }): Error => {
  const { syscall, path } = params
  return Object.assign(new Error(`EACCES: permission denied, ${syscall} '${path}'`), {
    errno: -13,
    code: "EACCES",
    syscall,
    path,
  })
}

describe("listNewNames", () => {
  it.each([
    { label: "the file name in an existing folder", path: "Projects/New.md", newNames: ["New.md"] },
    {
      label: "each missing folder and the file name",
      path: "Projects/Q4/Sub/New.md",
      newNames: ["Q4", "Sub", "New.md"],
    },
    { label: "nothing for a path that exists", path: "Projects/Plan.md", newNames: [] },
  ])("lists $label", async ({ path, newNames }) => {
    const vault = await createVault({ "Projects/Plan.md": "plan" })

    const storedPath = await readStoredPath({ rootPath: vault, fullPath: join(vault, path) })

    expect(listNewNames(storedPath)).toEqual(newNames)
  })
})

describe("readStoredPath", () => {
  it("refuses a link inside an allowed outside folder before entering the data folder", async () => {
    const vault = await createVault({
      "Data/state.md": "server state",
      "Outside/note.md": "ordinary",
    })
    vi.stubEnv("VAULT_PATH", join(vault, "Notes"))
    vi.stubEnv("INDEX_DB_PATH", join(vault, "Data/index.db"))
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    await mkdir(join(vault, "Notes"))
    await symlink(join(vault, "Outside"), join(vault, "Notes", "outside"))
    await symlink(join(vault, "Data"), join(vault, "Outside", "state"))

    await expect(
      readStoredPath({
        rootPath: join(vault, "Notes"),
        fullPath: join(vault, "Notes/outside/state/state.md"),
      }),
    ).rejects.toThrow(
      new Error(
        'path traversal blocked: "outside/state/state.md" follows a link to the server\'s own files',
      ),
    )
  })

  it("returns an exactly listed path's names and every segment's identity", async () => {
    const vault = await createVault({ "Projects/Plan.md": "plan" })

    const storedPath = await readStoredPath({
      rootPath: vault,
      fullPath: join(vault, "Projects/Plan.md"),
    })

    expect(storedPath).toEqual({
      names: ["Projects", "Plan.md"],
      identities: [
        await readIdentity(join(vault, "Projects")),
        await readIdentity(join(vault, "Projects/Plan.md")),
      ],
      depthOfLastLink: 0,
    })
  })

  it("returns the listed name for a case variant that opens the same entry", async () => {
    const vault = await createVault({ "Projects/Plan.md": "plan" })
    stubLstatAliases(new Map([[join(vault, "projects"), join(vault, "Projects")]]))

    const storedPath = await readStoredPath({
      rootPath: vault,
      fullPath: join(vault, "projects/Plan.md"),
    })

    expect(storedPath).toEqual({
      names: ["Projects", "Plan.md"],
      identities: [
        await readIdentity(join(vault, "Projects")),
        await readIdentity(join(vault, "Projects/Plan.md")),
      ],
      depthOfLastLink: 0,
    })
  })

  it("returns a case variant's listed name before another hard link to the same entry", async () => {
    const vault = await createVault({ "Notes/Plan.md": "plan" })
    const notesFolder = join(vault, "Notes")
    // The other link, listed first, is not a note. The note check judges a
    // case variant of a note as that note only when the case-equal name is
    // compared first.
    await link(join(notesFolder, "Plan.md"), join(notesFolder, "plan-data.txt"))
    stubFolderListing({ folderPath: notesFolder, listedNames: ["plan-data.txt", "Plan.md"] })
    stubLstatAliases(new Map([[join(notesFolder, "plan.md"), join(notesFolder, "Plan.md")]]))

    const storedPath = await readStoredPath({
      rootPath: vault,
      fullPath: join(notesFolder, "plan.md"),
    })

    expect(storedPath).toEqual({
      names: ["Notes", "Plan.md"],
      identities: [
        await readIdentity(notesFolder),
        await readIdentity(join(notesFolder, "Plan.md")),
      ],
      depthOfLastLink: 0,
    })
  })

  it.each([
    { label: "0 when no name is a link", path: "Projects/Sub/Plan.md", depthOfLastLink: 0 },
    { label: "the depth of a linked folder", path: "Shared/Sub/Plan.md", depthOfLastLink: 1 },
    { label: "the depth of a linked note", path: "Projects/Linked.md", depthOfLastLink: 2 },
    { label: "the depth of the later of two links", path: "Shared/Linked.md", depthOfLastLink: 2 },
    { label: "the depth of a link above a new note", path: "Shared/New.md", depthOfLastLink: 1 },
  ])("reports $label", async ({ path, depthOfLastLink }) => {
    const vault = await createVault({ "Projects/Sub/Plan.md": "plan" })
    await symlink(join(vault, "Projects"), join(vault, "Shared"))
    await symlink(join(vault, "Projects/Sub/Plan.md"), join(vault, "Projects/Linked.md"))

    const storedPath = await readStoredPath({ rootPath: vault, fullPath: join(vault, path) })

    expect(storedPath.depthOfLastLink).toBe(depthOfLastLink)
  })

  it("keeps the requested names from the first segment that does not exist", async () => {
    const vault = await createVault({ "Projects/Plan.md": "plan" })

    const storedPath = await readStoredPath({
      rootPath: vault,
      fullPath: join(vault, "Projects/Missing/new.md"),
    })

    expect(storedPath).toEqual({
      names: ["Projects", "Missing", "new.md"],
      identities: [await readIdentity(join(vault, "Projects"))],
      depthOfLastLink: 0,
    })
  })

  it("keeps the requested names below a segment that is a file", async () => {
    const vault = await createVault({ "Plan.md": "plan" })

    const storedPath = await readStoredPath({
      rootPath: vault,
      fullPath: join(vault, "Plan.md/child.md"),
    })

    expect(storedPath).toEqual({
      names: ["Plan.md", "child.md"],
      identities: [await readIdentity(join(vault, "Plan.md"))],
      depthOfLastLink: 0,
    })
  })

  it("keeps the requested names from a name longer than the filesystem stores", async () => {
    const vault = await createVault({ "Projects/Plan.md": "plan" })
    const longName = `${"a".repeat(300)}.md`

    const storedPath = await readStoredPath({
      rootPath: vault,
      fullPath: join(vault, "Projects", longName),
    })

    expect(storedPath).toEqual({
      names: ["Projects", longName],
      identities: [await readIdentity(join(vault, "Projects"))],
      depthOfLastLink: 0,
    })
  })

  it("skips a listed name that disappears before its identity is read", async () => {
    const vault = await createVault({ "Notes/note.md": "note" })
    const notesFolder = join(vault, "Notes")
    // "gone.md" is listed first but no longer exists, as when another writer
    // removes it between the listing and the scan's lstat
    stubFolderListing({ folderPath: notesFolder, listedNames: ["gone.md", "note.md"] })
    stubLstatAliases(new Map([[join(notesFolder, "unlisted-alias"), join(notesFolder, "note.md")]]))

    const storedPath = await readStoredPath({
      rootPath: vault,
      fullPath: join(notesFolder, "unlisted-alias"),
    })

    expect(storedPath).toEqual({
      names: ["Notes", "note.md"],
      identities: [
        await readIdentity(notesFolder),
        await readIdentity(join(notesFolder, "note.md")),
      ],
      depthOfLastLink: 0,
    })
  })

  it("returns the visible name, not a hidden temp name listed first, for an alias of a note", async () => {
    const vault = await createVault({ "Notes/note.md": "note" })
    const notesFolder = join(vault, "Notes")
    // A save's temp file is linked to its target until the rename; here it is
    // listed ahead of the note it shares an entry with. The file tools' note
    // check reads these names, and the temp name does not end in .md.
    const tempName = ".123e4567-e89b-12d3-a456-426614174000.tmp"
    await link(join(notesFolder, "note.md"), join(notesFolder, tempName))
    stubFolderListing({ folderPath: notesFolder, listedNames: [tempName, "note.md"] })
    stubLstatAliases(new Map([[join(notesFolder, "unlisted-alias"), join(notesFolder, "note.md")]]))

    const storedPath = await readStoredPath({
      rootPath: vault,
      fullPath: join(notesFolder, "unlisted-alias"),
    })

    expect(storedPath).toEqual({
      names: ["Notes", "note.md"],
      identities: [
        await readIdentity(notesFolder),
        await readIdentity(join(notesFolder, "note.md")),
      ],
      depthOfLastLink: 0,
    })
  })

  it("refuses an unlisted spelling whose entry no listed name carries", async () => {
    const vault = await createVault({ "Elsewhere/x.md": "x", "Notes/note.md": "note" })
    stubLstatAliases(
      new Map([[join(vault, "Notes/unlisted-alias"), join(vault, "Elsewhere/x.md")]]),
    )

    await expect(
      readStoredPath({ rootPath: vault, fullPath: join(vault, "Notes/unlisted-alias") }),
    ).rejects.toThrow(
      new Error(
        'ENOENT: "Notes/unlisted-alias" matches no name its folder lists; use the spelling a listing returns',
      ),
    )
  })

  it("reads an exact spelling on a mount that reports inode 0", async () => {
    const vault = await createVault({ "Projects/Plan.md": "plan" })
    stubZeroInodes()

    const storedPath = await readStoredPath({
      rootPath: vault,
      fullPath: join(vault, "Projects/Plan.md"),
    })

    // readIdentity reads through the stub too, so both identities carry inode 0
    expect(storedPath).toEqual({
      names: ["Projects", "Plan.md"],
      identities: [
        await readIdentity(join(vault, "Projects")),
        await readIdentity(join(vault, "Projects/Plan.md")),
      ],
      depthOfLastLink: 0,
    })
  })

  it("refuses a case variant on a mount that reports inode 0", async () => {
    const vault = await createVault({ "Projects/Plan.md": "plan" })
    stubZeroInodes(new Map([[join(vault, "projects"), join(vault, "Projects")]]))

    await expect(
      readStoredPath({ rootPath: vault, fullPath: join(vault, "projects/Plan.md") }),
    ).rejects.toThrow(
      new Error(
        'ENOENT: "projects/Plan.md" matches no name its folder lists; use the spelling a listing returns',
      ),
    )
  })
})

describe("readVisibleStoredPath", () => {
  it("refuses an unlisted alias of a hidden folder", async () => {
    const vault = await createVault({ ".obsidian/app.json": "{}", "Notes/note.md": "note" })
    stubLstatAliases(new Map([[join(vault, "alias-of-obsidian"), join(vault, ".obsidian")]]))

    await expect(
      readVisibleStoredPath({
        vaultPath: vault,
        fullPath: join(vault, "alias-of-obsidian/app.json"),
      }),
    ).rejects.toThrow(
      new Error(
        'hidden path blocked: "alias-of-obsidian/app.json" targets a hidden file or folder',
      ),
    )
  })

  it("allows an alias of a note that a hidden hard link listed first also carries", async () => {
    const vault = await createVault({ "Notes/note.md": "note" })
    const notesFolder = join(vault, "Notes")
    await link(join(notesFolder, "note.md"), join(notesFolder, ".hidden-link.md"))
    stubFolderListing({ folderPath: notesFolder, listedNames: [".hidden-link.md", "note.md"] })
    stubLstatAliases(new Map([[join(notesFolder, "unlisted-alias"), join(notesFolder, "note.md")]]))

    const storedPath = await readVisibleStoredPath({
      vaultPath: vault,
      fullPath: join(notesFolder, "unlisted-alias"),
    })

    expect(storedPath).toEqual({
      names: ["Notes", "note.md"],
      identities: [
        await readIdentity(notesFolder),
        await readIdentity(join(notesFolder, "note.md")),
      ],
      depthOfLastLink: 0,
    })
  })
})

// Each test hands over a walk that found the new name missing, so it also runs
// on a disk that would open the other spelling.
describe("findNewNameCollision", () => {
  it("finds the existing file a new file name collides with", async () => {
    const vault = await createVault({ "Notes/Findings.md": "findings" })
    const storedPath = {
      names: ["Notes", "findings.md"],
      identities: [await readIdentity(join(vault, "Notes"))],
      depthOfLastLink: 0,
    }

    expect(await findNewNameCollision({ rootPath: vault, storedPath })).toEqual({
      newPath: "Notes/findings.md",
      existingPath: "Notes/Findings.md",
    })
  })

  it("reports the colliding folder, not the path below it", async () => {
    const vault = await createVault({ "Assets/photo.png": "photo" })
    const storedPath = {
      names: ["assets", "2026", "photo.png"],
      identities: [],
      depthOfLastLink: 0,
    }

    expect(await findNewNameCollision({ rootPath: vault, storedPath })).toEqual({
      newPath: "assets",
      existingPath: "Assets",
    })
  })

  it("finds nothing beside names that differ in more than letter case", async () => {
    const vault = await createVault({ "Plan.md": "plan", "Sınır.md": "border" })

    expect(
      await findNewNameCollision({
        rootPath: vault,
        storedPath: { names: ["Sinir.md"], identities: [], depthOfLastLink: 0 },
      }),
    ).toBeNull()
  })

  it("finds nothing when every name in the path exists", async () => {
    const vault = await createVault({ "Plan.md": "plan" })
    stubFolderListing({ folderPath: vault, listedNames: ["plan.md", "Plan.md"] })

    expect(
      await findNewNameCollision({
        rootPath: vault,
        storedPath: {
          names: ["Plan.md"],
          identities: [await readIdentity(join(vault, "Plan.md"))],
          depthOfLastLink: 0,
        },
      }),
    ).toBeNull()
  })

  it("skips the ignored name", async () => {
    const vault = await createVault({ "Plan.md": "plan" })
    const storedPath = { names: ["plan.md"], identities: [], depthOfLastLink: 0 }

    expect(
      await findNewNameCollision({ rootPath: vault, storedPath, ignoredName: "Plan.md" }),
    ).toBeNull()
  })

  it("finds a third spelling beside the ignored name", async () => {
    const vault = await createVault({})
    const storedPath = { names: ["plan.md"], identities: [], depthOfLastLink: 0 }
    stubFolderListing({ folderPath: vault, listedNames: ["Plan.md", "PLAN.md"] })

    expect(
      await findNewNameCollision({ rootPath: vault, storedPath, ignoredName: "Plan.md" }),
    ).toEqual({ newPath: "plan.md", existingPath: "PLAN.md" })
  })

  it("finds nothing when the new name itself appeared after the walk", async () => {
    const vault = await createVault({ "plan.md": "plan" })

    expect(
      await findNewNameCollision({
        rootPath: vault,
        storedPath: { names: ["plan.md"], identities: [], depthOfLastLink: 0 },
      }),
    ).toBeNull()
  })

  it.skipIf(runsAsRoot)("fails closed when the new name's folder cannot be listed", async () => {
    const vault = await createVault({ "Locked/Plan.md": "plan" })
    const lockedFolder = join(vault, "Locked")
    const storedPath = {
      names: ["Locked", "plan.md"],
      identities: [await readIdentity(lockedFolder)],
      depthOfLastLink: 0,
    }
    onTestFinished(() => chmod(lockedFolder, 0o755))
    // Write and search permission alone, so a file could still be created there
    await chmod(lockedFolder, 0o300)

    await expect(findNewNameCollision({ rootPath: vault, storedPath })).rejects.toThrow(
      permissionDenied({ syscall: "scandir", path: lockedFolder }),
    )
  })

  it("finds nothing below a file, so the write fails with its own error", async () => {
    const vault = await createVault({ "Plan.md": "plan" })

    expect(
      await findNewNameCollision({
        rootPath: vault,
        storedPath: {
          names: ["Plan.md", "note.md"],
          identities: [await readIdentity(join(vault, "Plan.md"))],
          depthOfLastLink: 0,
        },
      }),
    ).toBeNull()
  })
})

// A walk that cannot read an entry must refuse the path. Returning the
// spelling as sent would let the hidden, protected and note checks judge a
// name that may open another entry.
describe("readStoredPath when the filesystem refuses a read", () => {
  /** A vault holding `Locked/note.md`, with the `Locked` folder's permissions
   *  set to `mode` until the test ends. */
  const createLockedVault = async (
    mode: number,
  ): Promise<{ vault: string; lockedFolder: string; notePath: string }> => {
    const vault = await createVault({ "Locked/note.md": "note" })
    const lockedFolder = join(vault, "Locked")
    // onTestFinished runs its callbacks in reverse order, so the permissions
    // are restored before createVault's removal needs them
    onTestFinished(() => chmod(lockedFolder, 0o755))
    await chmod(lockedFolder, mode)
    return { vault, lockedFolder, notePath: join(lockedFolder, "note.md") }
  }

  it.skipIf(runsAsRoot)("fails closed when an entry's identity cannot be read", async () => {
    // Without search permission on the folder, lstat of its note fails
    const { vault, notePath } = await createLockedVault(0o000)

    await expect(readStoredPath({ rootPath: vault, fullPath: notePath })).rejects.toThrow(
      permissionDenied({ syscall: "lstat", path: notePath }),
    )
  })

  it.skipIf(runsAsRoot)("fails closed when a link's target cannot be resolved", async () => {
    const { vault, notePath } = await createLockedVault(0o000)
    await symlink(notePath, join(vault, "linked.md"))
    const reading = readStoredPath({ rootPath: vault, fullPath: join(vault, "linked.md") })

    // Node's message can hold the server's real path, so only the cause has it.
    await expect(reading).rejects.toHaveProperty(
      "message",
      'path traversal blocked: "linked.md" cannot resolve a link target',
    )
    await expect(reading).rejects.toHaveProperty("cause.code", "EACCES")
  })

  it.skipIf(runsAsRoot)("fails closed when a folder on the path cannot be listed", async () => {
    // Search permission alone lets lstat reach the note but refuses the listing
    const { vault, lockedFolder, notePath } = await createLockedVault(0o100)

    await expect(readStoredPath({ rootPath: vault, fullPath: notePath })).rejects.toThrow(
      permissionDenied({ syscall: "scandir", path: lockedFolder }),
    )
  })
})
