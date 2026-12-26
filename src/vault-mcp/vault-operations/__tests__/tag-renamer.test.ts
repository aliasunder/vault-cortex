import { chmod, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { runsAsRoot } from "../../../__tests__/runs-as-root.js"
import type { Logger } from "../../../logger.js"
import { withExclusiveFileLock } from "../../../utils/file-write-lock.js"
import { inProcessBodyTagParser } from "../../search/__tests__/body-tag-test-helpers.js"
import { tagRenamer } from "../tag-renamer.js"
import { atomicWriteFile } from "../vault-filesystem.js"
import { createTempVault } from "./helpers/create-temp-vault.js"

// Spy-wrapped so single tests can fail a write or act before one, while every
// other call keeps the real implementation
vi.mock("../vault-filesystem.js", { spy: true })

const createLogger = (): Logger => {
  const mock: Logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  }
  vi.mocked(mock.child).mockReturnValue(mock)
  return mock
}

type VaultFiles = Record<string, string>

const createVault = async (files: VaultFiles): Promise<string> => {
  const vaultPath = await createTempVault("tag-renamer-test-")
  for (const [path, content] of Object.entries(files)) {
    await writeFile(join(vaultPath, path), content)
  }
  return vaultPath
}

/** Every file of the vault with its text, temp files of a save included. */
const readVault = async (vaultPath: string): Promise<VaultFiles> => {
  const names = await readdir(vaultPath)
  const entries = await Promise.all(
    names.map(async (name) => [name, await readFile(join(vaultPath, name), "utf8")] as const),
  )
  return Object.fromEntries(entries)
}

type RenameParams = Parameters<typeof tagRenamer.renameTag>[0]

/** Renames `project` to `work` unless a test says otherwise. */
const renameTag = (
  params: Pick<RenameParams, "vaultPath"> & Partial<RenameParams>,
): ReturnType<typeof tagRenamer.renameTag> => {
  return tagRenamer.renameTag(
    {
      from: "project",
      to: "work",
      merge: false,
      dryRun: false,
      bodyTagParser: inProcessBodyTagParser,
      ...params,
    },
    createLogger(),
  )
}

const importRealWrite = async (): Promise<typeof atomicWriteFile> => {
  const actualModule =
    await vi.importActual<typeof import("../vault-filesystem.js")>("../vault-filesystem.js")
  return actualModule.atomicWriteFile
}

/** Runs `act` once, just before the next note is saved. */
const actBeforeFirstWrite = async (act: () => Promise<void>): Promise<void> => {
  const writeForReal = await importRealWrite()
  vi.mocked(atomicWriteFile).mockImplementationOnce(async (...args) => {
    await act()
    return writeForReal(...args)
  })
}

describe("renameTag", () => {
  it("renames the tag and its nested tags in properties and text, and changes no other file", async () => {
    const untouched = {
      "other-tag.md": "---\ntags: [projects]\n---\n#projects and `#project`\n",
      "plain.md": "The project has no tag.\n",
      "board.canvas": '{"nodes":[{"id":"1","type":"text","text":"#project"}],"edges":[]}',
      "data.txt": "#project\n",
    }
    const vaultPath = await createVault({
      ...untouched,
      "body.md": "a #project and #Project/Alpha, `#project`\r\nend",
      "both.md": "---\nid: 007 # keep\ntags: [project, x]\n---\n#project\n",
      "escaped.md": '---\ntags: ["\\u0070roject"]\n---\nbody\n',
    })

    const result = await renameTag({ vaultPath })

    expect(result).toEqual({
      notes_changed: 3,
      occurrences: 5,
      renamed_tags: [
        { from: "Project/Alpha", to: "work/Alpha" },
        { from: "project", to: "work" },
      ],
      notes: ["body.md", "both.md", "escaped.md"],
    })
    expect(await readVault(vaultPath)).toEqual({
      ...untouched,
      "body.md": "a #work and #work/Alpha, `#project`\r\nend",
      "both.md": "---\nid: 007 # keep\ntags:\n  - work\n  - x\n---\n#work\n",
      "escaped.md": "---\ntags:\n  - work\n---\nbody\n",
    })
  })

  it("returns on a dry run what a real run returns, and writes nothing", async () => {
    const files = { "a.md": "#project\n", "b.md": "---\ntags: [project/x]\n---\n" }
    const vaultPath = await createVault(files)

    const dryResult = await renameTag({ vaultPath, dryRun: true })

    expect(await readVault(vaultPath)).toEqual(files)
    const realResult = await renameTag({ vaultPath })
    expect(dryResult).toEqual({ dry_run: true, ...realResult })
    expect(realResult.notes).toEqual(["a.md", "b.md"])
  })

  it("changes only the letter case, without a merge", async () => {
    const vaultPath = await createVault({ "a.md": "#project #PROJECT/x\n", "b.md": "#Project\n" })

    const result = await renameTag({ vaultPath, to: "Project" })

    expect(result).toEqual({
      notes_changed: 1,
      occurrences: 2,
      renamed_tags: [
        { from: "PROJECT/x", to: "Project/x" },
        { from: "project", to: "Project" },
      ],
      notes: ["a.md"],
    })
    expect(await readVault(vaultPath)).toEqual({
      "a.md": "#Project #Project/x\n",
      "b.md": "#Project\n",
    })
  })

  it("lists the spelling that changes when another note has the new one already", async () => {
    const vaultPath = await createVault({ "a.md": "#project\n", "b.md": "#Project\n" })

    expect(await renameTag({ vaultPath, from: "Project", to: "project" })).toEqual({
      notes_changed: 1,
      occurrences: 1,
      renamed_tags: [{ from: "Project", to: "project" }],
      notes: ["b.md"],
    })
  })

  it("changes nothing when every note spells the tag the new way already", async () => {
    const files = { "a.md": "#project\n" }
    const vaultPath = await createVault(files)

    expect(await renameTag({ vaultPath, from: "Project", to: "project" })).toEqual({
      notes_changed: 0,
      occurrences: 0,
      renamed_tags: [],
      notes: [],
    })
    expect(await readVault(vaultPath)).toEqual(files)
  })

  it("changes the first of two spellings of the tags key and keeps the second", async () => {
    const vaultPath = await createVault({
      "a.md": "---\nTags: [project]\ntags: [project]\n---\n",
    })

    await renameTag({ vaultPath })

    expect(await readVault(vaultPath)).toEqual({
      "a.md": "---\nTags:\n  - work\ntags: [project]\n---\n",
    })
  })

  // In lowercase, the Σ of `ΟΔΟΣ` alone is ς, and before `:Χ` it is σ
  it("finds a tag whose letters fold differently beside the text after it", async () => {
    const vaultPath = await createVault({ "a.md": "#ΟΔΟΣ:Χ\n" })

    await renameTag({ vaultPath, from: "ΟΔΟΣ" })

    expect(await readVault(vaultPath)).toEqual({ "a.md": "#work:Χ\n" })
  })

  it("parses no body for a tag that is only in properties", async () => {
    const vaultPath = await createVault({
      "a.md": "---\ntags: [project]\n---\nThe project, see #other\n",
    })
    const parse = vi.fn(inProcessBodyTagParser.parse)

    await renameTag({ vaultPath, bodyTagParser: { parse } })

    expect(parse).not.toHaveBeenCalled()
    expect(await readVault(vaultPath)).toEqual({
      "a.md": "---\ntags:\n  - work\n---\nThe project, see #other\n",
    })
  })

  describe("a new name that is in use", () => {
    it.each([
      { label: "the same tag", inUse: "#Work\n", tags: "#Work" },
      { label: "only a tag nested under it", inUse: "#work/y\n", tags: "#work/y" },
      {
        label: "a property",
        inUse: "---\ntags: [work, work/x]\n---\n",
        tags: "#work, #work/x",
      },
    ])("is refused with nothing written, for $label", async ({ inUse, tags }) => {
      const files = { "a.md": "#project/x\n", "b.md": inUse }
      const vaultPath = await createVault(files)

      await expect(renameTag({ vaultPath })).rejects.toThrow(
        new Error(
          `new tag name "work" is already in use, and a merge cannot be undone; nothing was written. Tags in use: ${tags}`,
        ),
      )
      expect(await readVault(vaultPath)).toEqual(files)
    })

    it("names ten of the tags in use and counts the rest", async () => {
      const usedTags = Array.from(
        { length: 12 },
        (_unused, index) => `#work/${"abcdefghijkl"[index]}`,
      )
      const vaultPath = await createVault({
        "a.md": "#project\n",
        "b.md": `${usedTags.join(" ")}\n`,
      })

      await expect(renameTag({ vaultPath })).rejects.toThrow(
        new Error(
          `new tag name "work" is already in use, and a merge cannot be undone; nothing was written. Tags in use: ${usedTags.slice(0, 10).join(", ")}, and 2 more`,
        ),
      )
    })

    it("is listed by a dry run", async () => {
      const vaultPath = await createVault({ "a.md": "#project\n", "b.md": "#work #work/y\n" })

      expect(await renameTag({ vaultPath, dryRun: true })).toEqual({
        dry_run: true,
        notes_changed: 1,
        occurrences: 1,
        renamed_tags: [{ from: "project", to: "work" }],
        already_in_use: ["work", "work/y"],
        notes: ["a.md"],
      })
    })

    it("is merged when the caller asks for it", async () => {
      const vaultPath = await createVault({
        "a.md": "---\ntags: [project, work]\n---\n#project\n",
        "b.md": "#work\n",
      })

      expect(await renameTag({ vaultPath, merge: true })).toEqual({
        notes_changed: 1,
        occurrences: 2,
        renamed_tags: [{ from: "project", to: "work" }],
        notes: ["a.md"],
      })
      expect(await readVault(vaultPath)).toEqual({
        "a.md": "---\ntags:\n  - work\n---\n#work\n",
        "b.md": "#work\n",
      })
    })

    it("does not count the tags being renamed, when a nested tag moves up a level", async () => {
      const vaultPath = await createVault({ "a.md": "#project/x #project/x/y\n" })

      await renameTag({ vaultPath, from: "project/x", to: "project" })

      expect(await readVault(vaultPath)).toEqual({ "a.md": "#project #project/y\n" })
    })
  })

  describe("refuses the whole rename", () => {
    it("when no note has the tag", async () => {
      const files = { "a.md": "#projects and `#project`\n" }
      const vaultPath = await createVault(files)

      await expect(renameTag({ vaultPath })).rejects.toThrow(
        new Error('no note has the tag "project"'),
      )
      expect(await readVault(vaultPath)).toEqual(files)
    })

    it.each([
      { outcome: "over-limit", reason: "reading the tags in its text took too long" },
      { outcome: "failed", reason: "the tags in its text could not be read" },
      { outcome: "unavailable", reason: "the tags in its text could not be read" },
      { outcome: "closed", reason: "the tags in its text could not be read" },
    ] as const)("when the parser answers $outcome for one note", async ({ outcome, reason }) => {
      const files = { "a.md": "#project\n", "b.md": "#project\n" }
      const vaultPath = await createVault(files)
      const parse: RenameParams["bodyTagParser"]["parse"] = async (params, logger) => {
        if (params.notePath === "b.md") return { outcome }
        return inProcessBodyTagParser.parse(params, logger)
      }

      await expect(renameTag({ vaultPath, bodyTagParser: { parse } })).rejects.toThrow(
        new Error(
          `tag rename aborted, nothing was written. Notes that could not be handled: "b.md": ${reason}`,
        ),
      )
      expect(await readVault(vaultPath)).toEqual(files)
    })

    it("naming every note that cannot be changed", async () => {
      const files = {
        "a.md": "#project\n",
        "b.md": "---\ntags: !!seq [project]\n---\n",
        "c.md": "---\ntags: &t [project]\nother: *t\n---\n",
      }
      const vaultPath = await createVault(files)

      await expect(renameTag({ vaultPath })).rejects.toThrow(
        new Error(
          'tag rename aborted, nothing was written. Notes that could not be handled: "b.md": properties block uses the YAML tag !!seq, which rewriting the note would drop; "c.md": its properties block could only be written again whole, which can change its other properties',
        ),
      )
      expect(await readVault(vaultPath)).toEqual(files)
    })

    // The é of a Latin-1 file is one byte that is not UTF-8
    it("when a note with the tag is not UTF-8 text, and keeps the bytes of one without it", async () => {
      const vaultPath = await createVault({ "a.md": "#project\n" })
      const latinNote = Buffer.from("caf\u00e9 #project\n", "latin1")
      await writeFile(join(vaultPath, "latin.md"), latinNote)
      await writeFile(join(vaultPath, "other.md"), Buffer.from("caf\u00e9 #work-log\n", "latin1"))

      await expect(renameTag({ vaultPath })).rejects.toThrow(
        new Error(
          'tag rename aborted, nothing was written. Notes that could not be handled: "latin.md": it holds bytes that are not UTF-8 text, and saving it would lose them',
        ),
      )
      expect(await readFile(join(vaultPath, "latin.md"))).toEqual(latinNote)
      expect(await readFile(join(vaultPath, "a.md"), "utf8")).toBe("#project\n")
    })

    it.skipIf(runsAsRoot)("when a note cannot be read", async () => {
      const vaultPath = await createVault({ "a.md": "#project\n", "locked.md": "x\n" })
      await chmod(join(vaultPath, "locked.md"), 0o000)

      await expect(renameTag({ vaultPath })).rejects.toThrow(
        new Error(
          'tag rename aborted, nothing was written. Notes that could not be handled: "locked.md": it could not be read (EACCES)',
        ),
      )
      expect(await readFile(join(vaultPath, "a.md"), "utf8")).toBe("#project\n")
    })

    it("when another write holds one of the notes", async () => {
      const files = { "a.md": "#project\n", "b.md": "#project\n" }
      const vaultPath = await createVault(files)
      const { promise: heldWrite, resolve: endHeldWrite } = Promise.withResolvers<undefined>()
      const lockHeld = withExclusiveFileLock(join(vaultPath, "b.md"), () => heldWrite)

      await expect(renameTag({ vaultPath })).rejects.toThrow(
        new Error("concurrent write in progress"),
      )
      endHeldWrite(undefined)
      await lockHeld

      expect(await readVault(vaultPath)).toEqual(files)
    })
  })

  // Obsidian Sync writes past the server's locks. Ten notes are written at
  // once, so the changed note is the eleventh.
  describe("a note that changes while others are written", () => {
    const firstNotes = Object.fromEntries(
      Array.from({ length: 10 }, (_unused, index) => [`a${index}.md`, "#project\n"]),
    )
    const renamedFirstNotes = Object.fromEntries(
      Object.keys(firstNotes).map((path) => [path, "#work\n"]),
    )

    it("keeps the change and gets the rename", async () => {
      const vaultPath = await createVault({ ...firstNotes, "z.md": "#project\n" })
      await actBeforeFirstWrite(() => {
        return writeFile(join(vaultPath, "z.md"), "New line, #project #project/x\n")
      })

      const result = await renameTag({ vaultPath })

      expect(await readVault(vaultPath)).toEqual({
        ...renamedFirstNotes,
        "z.md": "New line, #work #work/x\n",
      })
      expect(result.notes_changed).toBe(11)
      expect(result.occurrences).toBe(12)
    })

    it.each([
      {
        label: "stays deleted",
        act: (path: string) => rm(path),
        lastNote: {},
      },
      {
        label: "is left alone when the tag is gone from it",
        act: (path: string) => writeFile(path, "No tag now.\n"),
        lastNote: { "z.md": "No tag now.\n" },
      },
    ])("$label", async ({ act, lastNote }) => {
      const vaultPath = await createVault({ ...firstNotes, "z.md": "#project\n" })
      await actBeforeFirstWrite(() => act(join(vaultPath, "z.md")))

      const result = await renameTag({ vaultPath })

      expect(await readVault(vaultPath)).toEqual({ ...renamedFirstNotes, ...lastNote })
      expect(result.notes).toEqual(Object.keys(firstNotes))
    })

    it("is named in an error when it can no longer be handled, and the rest is written", async () => {
      const changedNote = "---\ntags: !!seq [project]\n---\n"
      const vaultPath = await createVault({ ...firstNotes, "z.md": "#project\n" })
      await actBeforeFirstWrite(() => writeFile(join(vaultPath, "z.md"), changedNote))

      await expect(renameTag({ vaultPath })).rejects.toThrow(
        new Error(
          'tag rename incomplete: 10 of 11 notes were written. To finish, make the same call again with merge set to true. Notes that still have the old tag: "z.md": properties block uses the YAML tag !!seq, which rewriting the note would drop',
        ),
      )
      expect(await readVault(vaultPath)).toEqual({ ...renamedFirstNotes, "z.md": changedNote })
    })
  })

  it("names the note a write failed on, and the same call with merge finishes", async () => {
    const vaultPath = await createVault({ "a.md": "#project\n", "b.md": "#project\n" })
    const writeForReal = await importRealWrite()
    vi.mocked(atomicWriteFile).mockImplementation(async (params, logger) => {
      if (!params.filePath.endsWith("a.md")) return writeForReal(params, logger)
      throw Object.assign(new Error("no space left on device, write"), { code: "ENOSPC" })
    })

    await expect(renameTag({ vaultPath })).rejects.toThrow(
      new Error(
        'tag rename incomplete: 1 of 2 notes were written. To finish, make the same call again with merge set to true. Notes that still have the old tag: "a.md": it could not be written (ENOSPC)',
      ),
    )
    expect(await readVault(vaultPath)).toEqual({ "a.md": "#project\n", "b.md": "#work\n" })

    vi.mocked(atomicWriteFile).mockImplementation(writeForReal)
    await renameTag({ vaultPath, merge: true })

    expect(await readVault(vaultPath)).toEqual({ "a.md": "#work\n", "b.md": "#work\n" })
  })

  // The first run turns #project/x/x into #project/x, which a second run would
  // turn into #project
  it("does not advise the same call again when it would rename a tag twice", async () => {
    const vaultPath = await createVault({ "a.md": "#project/x\n", "b.md": "#project/x/x\n" })
    const writeForReal = await importRealWrite()
    vi.mocked(atomicWriteFile).mockImplementation(async (params, logger) => {
      if (!params.filePath.endsWith("a.md")) return writeForReal(params, logger)
      throw Object.assign(new Error("no space left on device, write"), { code: "ENOSPC" })
    })

    const rename = renameTag({ vaultPath, from: "project/x", to: "project" })

    await expect(rename).rejects.toThrow(
      new Error(
        'tag rename incomplete: 1 of 2 notes were written. To finish, change the tag in the remaining notes one by one, because the same call again would also change tags that are already renamed. Notes that still have the old tag: "a.md": it could not be written (ENOSPC)',
      ),
    )
    expect(await readVault(vaultPath)).toEqual({ "a.md": "#project/x\n", "b.md": "#project/x\n" })
  })
})
