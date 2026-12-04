import { describe, it, expect, onTestFinished, vi } from "vitest"
import { link, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Pass-through spies, so a test can stub the identity and listing reads the
// walk makes (helpers/stub-entry-identity.ts)
vi.mock("node:fs/promises", { spy: true })
import { readStoredPath, readVisibleStoredPath } from "../stored-path.js"
import type { EntryIdentity } from "../stored-path.js"
import { assertNotMarkdownNote } from "../vault-filesystem.js"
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

describe("readStoredPath", () => {
  it("returns an exactly listed path's names and every segment's identity", async () => {
    const vault = await createVault({ "Projects/Plan.md": "plan" })

    const storedPath = await readStoredPath({
      vaultPath: vault,
      fullPath: join(vault, "Projects/Plan.md"),
    })

    expect(storedPath).toEqual({
      names: ["Projects", "Plan.md"],
      identities: [
        await readIdentity(join(vault, "Projects")),
        await readIdentity(join(vault, "Projects/Plan.md")),
      ],
    })
  })

  it("returns the listed name for a case variant that opens the same entry", async () => {
    const vault = await createVault({ "Projects/Plan.md": "plan" })
    stubLstatAliases(new Map([[join(vault, "projects"), join(vault, "Projects")]]))

    const storedPath = await readStoredPath({
      vaultPath: vault,
      fullPath: join(vault, "projects/Plan.md"),
    })

    expect(storedPath.names).toEqual(["Projects", "Plan.md"])
  })

  it("keeps the requested names from the first segment that does not exist", async () => {
    const vault = await createVault({ "Projects/Plan.md": "plan" })

    const storedPath = await readStoredPath({
      vaultPath: vault,
      fullPath: join(vault, "Projects/Missing/new.md"),
    })

    expect(storedPath).toEqual({
      names: ["Projects", "Missing", "new.md"],
      identities: [await readIdentity(join(vault, "Projects"))],
    })
  })

  it("keeps the requested names below a segment that is a file", async () => {
    const vault = await createVault({ "Plan.md": "plan" })

    const storedPath = await readStoredPath({
      vaultPath: vault,
      fullPath: join(vault, "Plan.md/child.md"),
    })

    expect(storedPath).toEqual({
      names: ["Plan.md", "child.md"],
      identities: [await readIdentity(join(vault, "Plan.md"))],
    })
  })

  it("keeps the requested names from a name longer than the filesystem stores", async () => {
    const vault = await createVault({ "Projects/Plan.md": "plan" })
    const longName = `${"a".repeat(300)}.md`

    const storedPath = await readStoredPath({
      vaultPath: vault,
      fullPath: join(vault, "Projects", longName),
    })

    expect(storedPath).toEqual({
      names: ["Projects", longName],
      identities: [await readIdentity(join(vault, "Projects"))],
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
      vaultPath: vault,
      fullPath: join(notesFolder, "unlisted-alias"),
    })

    expect(storedPath.names).toEqual(["Notes", "note.md"])
  })

  it("refuses an unlisted spelling whose entry no listed name carries", async () => {
    const vault = await createVault({ "Elsewhere/x.md": "x", "Notes/note.md": "note" })
    stubLstatAliases(
      new Map([[join(vault, "Notes/unlisted-alias"), join(vault, "Elsewhere/x.md")]]),
    )

    await expect(
      readStoredPath({ vaultPath: vault, fullPath: join(vault, "Notes/unlisted-alias") }),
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
      vaultPath: vault,
      fullPath: join(vault, "Projects/Plan.md"),
    })

    expect(storedPath.names).toEqual(["Projects", "Plan.md"])
  })

  it("refuses a case variant on a mount that reports inode 0", async () => {
    const vault = await createVault({ "Projects/Plan.md": "plan" })
    stubZeroInodes(new Map([[join(vault, "projects"), join(vault, "Projects")]]))

    await expect(
      readStoredPath({ vaultPath: vault, fullPath: join(vault, "projects/Plan.md") }),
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

    expect(storedPath.names).toEqual(["Notes", "note.md"])
  })

  it("names the visible note, not a hidden temp name listed first, so the .md check refuses", async () => {
    const vault = await createVault({ "Notes/note.md": "note" })
    const notesFolder = join(vault, "Notes")
    // A save's temp file is linked to its target until the rename; here it is
    // listed ahead of the note it shares an entry with
    const tempName = ".123e4567-e89b-12d3-a456-426614174000.tmp"
    await link(join(notesFolder, "note.md"), join(notesFolder, tempName))
    stubFolderListing({ folderPath: notesFolder, listedNames: [tempName, "note.md"] })
    stubLstatAliases(new Map([[join(notesFolder, "unlisted-alias"), join(notesFolder, "note.md")]]))

    const storedPath = await readVisibleStoredPath({
      vaultPath: vault,
      fullPath: join(notesFolder, "unlisted-alias"),
    })

    const checkStoredName = (): void => {
      assertNotMarkdownNote({
        resolvedPath: storedPath.names.join("/"),
        path: "Notes/unlisted-alias",
      })
    }

    expect(checkStoredName).toThrow(
      new Error('not a file: "Notes/unlisted-alias" is a markdown note'),
    )
  })

  it("allows a note whose name holds an emoji joined by a zero-width joiner", async () => {
    const emojiName = `\u{1F469}${String.fromCodePoint(0x200d)}\u{1F4BB} notes.md`
    const vault = await createVault({ [`Notes/${emojiName}`]: "note" })

    const storedPath = await readVisibleStoredPath({
      vaultPath: vault,
      fullPath: join(vault, "Notes", emojiName),
    })

    expect(storedPath.names).toEqual(["Notes", emojiName])
  })
})
