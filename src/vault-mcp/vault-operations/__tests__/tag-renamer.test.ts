import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import * as fc from "fast-check"
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { runsAsRoot } from "../../../__tests__/runs-as-root.js"
import type { Logger } from "../../../logger.js"
import { applyTextEdits } from "../../../utils/apply-text-edits.js"
import { withExclusiveFileLock } from "../../../utils/file-write-lock.js"
import {
  DISK_PROPERTY_TIMEOUT_MS,
  fixedRuns,
} from "../../obsidian-markdown/__tests__/helpers/property-test-settings.js"
import { locateBodyTags } from "../../obsidian-markdown/body-tags.js"
import { isSameOrNestedTag } from "../../obsidian-markdown/tag-rename-rules.js"
import { inProcessBodyTagParser } from "../../search/__tests__/body-tag-test-helpers.js"
import { tagRenamer } from "../tag-renamer.js"
import { createTestHistory } from "../version-history/__tests__/helpers/create-test-history.js"
import {
  createRefusingRecorder,
  textNotKeptMessage,
} from "../version-history/__tests__/helpers/create-refusing-recorder.js"
import { unrecordedChanges } from "../version-history/change-recorder.js"
import { atomicWriteFile, vaultFs } from "../vault-filesystem.js"
import { createTempVault } from "./helpers/create-temp-vault.js"

// Spy-wrapped so single tests can fail a write or act before one, while every
// other call keeps the real implementation
vi.mock("../vault-filesystem.js", { spy: true })

/** Written as a code point so no invisible literal hides in the source. */
const BOM = String.fromCodePoint(0xfeff)

afterEach(() => {
  vi.resetAllMocks()
})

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
    const filePath = join(vaultPath, path)
    await mkdir(dirname(filePath), { recursive: true })
    await writeFile(filePath, content)
  }
  return vaultPath
}

/** Every file of the vault with its text, temp files of a save included. */
const readVault = async (vaultPath: string): Promise<VaultFiles> => {
  const folderEntries = await readdir(vaultPath, { recursive: true, withFileTypes: true })
  const filePaths = folderEntries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
  const textByPath = await Promise.all(
    filePaths.map(async (filePath) => {
      return [relative(vaultPath, filePath), await readFile(filePath, "utf8")] as const
    }),
  )
  return Object.fromEntries(textByPath)
}

type RenameParams = Parameters<typeof tagRenamer.renameTag>[0]

/** Renames `project` to `work` unless a test says otherwise. */
const renameTag = (
  params: Pick<RenameParams, "vaultPath"> & Partial<RenameParams>,
  logger: Logger = createLogger(),
): ReturnType<typeof tagRenamer.renameTag> => {
  return tagRenamer.renameTag(
    {
      from: "project",
      to: "work",
      merge: false,
      dryRun: false,
      bodyTagParser: inProcessBodyTagParser,
      changeRecorder: unrecordedChanges,
      ...params,
    },
    logger,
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

  it("renames in every folder, protected ones included, but in no hidden folder", async () => {
    const hiddenFiles = { ".trash/Old.md": "#project\n", ".obsidian/Cache.md": "#project\n" }
    const vaultPath = await createVault({
      ...hiddenFiles,
      "About Me/Me.md": "#project\n",
      "Areas/Home/Log.md": "#project\n",
    })

    const result = await renameTag({ vaultPath })

    expect(result.notes).toEqual(["About Me/Me.md", "Areas/Home/Log.md"])
    expect(await readVault(vaultPath)).toEqual({
      ...hiddenFiles,
      "About Me/Me.md": "#work\n",
      "Areas/Home/Log.md": "#work\n",
    })
  })

  it("keeps the BOM of a note whose properties do not change", async () => {
    const vaultPath = await createVault({ "a.md": `${BOM}---\nid: 007\n---\n#project\n` })

    await renameTag({ vaultPath })

    expect(await readVault(vaultPath)).toEqual({
      "a.md": `${BOM}---\nid: 007\n---\n#work\n`,
    })
  })

  it("skips a note that is deleted after the notes are listed", async () => {
    const vaultPath = await createVault({ "a.md": "#project\n", "gone.md": "#project\n" })
    vi.mocked(vaultFs.listNotes).mockImplementationOnce(async () => {
      await rm(join(vaultPath, "gone.md"))
      return ["a.md", "gone.md"]
    })

    expect(await renameTag({ vaultPath })).toEqual({
      notes_changed: 1,
      occurrences: 1,
      renamed_tags: [{ from: "project", to: "work" }],
      notes: ["a.md"],
    })
    expect(await readVault(vaultPath)).toEqual({ "a.md": "#work\n" })
  })

  it.each([
    { label: "a dry run", dryRun: true, message: "previewed a tag rename" },
    { label: "a real run", dryRun: false, message: "renamed a tag" },
  ])("logs one summary of $label", async ({ dryRun, message }) => {
    const vaultPath = await createVault({ "a.md": "#project #project/x\n" })
    const logger = createLogger()

    await renameTag({ vaultPath, dryRun }, logger)

    // Listing the notes logs its own line first
    expect(logger.info).toHaveBeenCalledTimes(2)
    expect(logger.info).toHaveBeenLastCalledWith(message, {
      from: "project",
      to: "work",
      dryRun,
      notesChanged: 1,
      occurrences: 2,
    })
  })

  it("returns on a dry run what a real run returns, and writes nothing", async () => {
    const files = { "a.md": "#project\n", "b.md": "---\ntags: [project/x]\n---\n" }
    const vaultPath = await createVault(files)

    const dryResult = await renameTag({ vaultPath, dryRun: true })

    expect(await readVault(vaultPath)).toEqual(files)
    const realResult = await renameTag({ vaultPath })
    const expectedResult = {
      notes_changed: 2,
      occurrences: 2,
      renamed_tags: [
        { from: "project", to: "work" },
        { from: "project/x", to: "work/x" },
      ],
      notes: ["a.md", "b.md"],
    }
    expect(dryResult).toEqual({ dry_run: true, ...expectedResult })
    expect(realResult).toEqual(expectedResult)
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

  it.each([
    { before: "_#project_", after: "_#work_" },
    { before: "__#project__", after: "__#work__" },
    { before: "*#project*", after: "*#work*" },
    { before: "~~#project~~", after: "~~#work~~" },
    { before: "==#project==", after: "==#work==" },
    { before: "==_#Project_==", after: "==_#work_==" },
  ])("renames a tag with formatting marks around it: $before", async ({ before, after }) => {
    const vaultPath = await createVault({ "a.md": `${before}\n` })

    await renameTag({ vaultPath })

    expect(await readVault(vaultPath)).toEqual({ "a.md": `${after}\n` })
  })

  // A note is parsed only when a search of its text finds the name. A tag that the
  // search missed would keep its old name while the call reports success.
  it(
    "renames every tag the parser finds, whatever text is around it",
    { timeout: DISK_PROPERTY_TIMEOUT_MS },
    async () => {
      const textPieces = [
        ...["#project", "#Project/a", "#projects", "#project-x", "#project_"],
        ...["_", "__", "*", "~~", "==", "`", "%%", "[", "]", "- ", "> ", "\n", " ", "x", "1", "-"],
      ]
      const bodies = await fc.sample(
        fc.array(fc.constantFrom(...textPieces), { minLength: 2, maxLength: 8 }),
        fixedRuns(1_500),
      )
      const files = Object.fromEntries(
        bodies.map((pieces, index) => [`${index}.md`, `text ${pieces.join("")}`]),
      )
      const vaultPath = await createVault(files)

      const { occurrences } = await renameTag({ vaultPath })

      const expectedFiles = Object.fromEntries(
        Object.entries(files).map(([path, body]) => {
          const edits = locateBodyTags(body)
            .filter(({ name }) => isSameOrNestedTag({ tag: name, parentTag: "project" }))
            .map(({ nameStart }) => ({
              start: nameStart,
              end: nameStart + "project".length,
              replacement: "work",
            }))
          return [path, applyTextEdits(body, edits)]
        }),
      )
      expect(await readVault(vaultPath)).toEqual(expectedFiles)
      // A run whose notes held no such tags would check nothing
      expect(occurrences).toBeGreaterThan(300)
    },
  )

  it("parses no body that only has a longer tag starting with the name", async () => {
    const vaultPath = await createVault({ "a.md": "#project\n", "b.md": "#projects #project-x\n" })
    const parse = vi.fn(inProcessBodyTagParser.parse)
    const logger = createLogger()

    await renameTag({ vaultPath, bodyTagParser: { parse } }, logger)

    expect(parse).toHaveBeenCalledTimes(1)
    expect(parse).toHaveBeenCalledWith({ notePath: "a.md", body: "#project\n" }, logger)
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
          `new tag name "work" is already in use, and no other rename can take merged tags apart; nothing was written. Tags in use: ${tags}`,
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
          `new tag name "work" is already in use, and no other rename can take merged tags apart; nothing was written. Tags in use: ${usedTags.slice(0, 10).join(", ")}, and 2 more`,
        ),
      )
    })

    it("is found when formatting marks are around it", async () => {
      const files = { "a.md": "#project\n", "b.md": "Some _#work_ here\n" }
      const vaultPath = await createVault(files)

      await expect(renameTag({ vaultPath })).rejects.toThrow(
        new Error(
          'new tag name "work" is already in use, and no other rename can take merged tags apart; nothing was written. Tags in use: #work',
        ),
      )
      expect(await readVault(vaultPath)).toEqual(files)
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

    it("is not looked for with merge, so a note with only that name cannot stop the rename", async () => {
      const vaultPath = await createVault({ "a.md": "#project\n", "slow.md": "#work\n" })
      const parse: RenameParams["bodyTagParser"]["parse"] = async (params, logger) => {
        if (params.notePath === "slow.md") return { outcome: "over-limit" }
        return inProcessBodyTagParser.parse(params, logger)
      }

      await expect(renameTag({ vaultPath, bodyTagParser: { parse } })).rejects.toThrow(
        new Error(
          'tag rename aborted, nothing was written. Notes that could not be handled: "slow.md": reading the tags in its text took too long',
        ),
      )
      await renameTag({ vaultPath, merge: true, bodyTagParser: { parse } })

      expect(await readVault(vaultPath)).toEqual({ "a.md": "#work\n", "slow.md": "#work\n" })
    })

    it("is named when a note stops the rename, unless the caller asked for a merge", async () => {
      const vaultPath = await createVault({
        "a.md": "#project\n",
        "b.md": "#work #work/y\n",
        "slow.md": "#project\n",
      })
      const parse: RenameParams["bodyTagParser"]["parse"] = async (params, logger) => {
        if (params.notePath === "slow.md") return { outcome: "over-limit" }
        return inProcessBodyTagParser.parse(params, logger)
      }
      const abortMessage =
        'tag rename aborted, nothing was written. Notes that could not be handled: "slow.md": reading the tags in its text took too long'

      await expect(renameTag({ vaultPath, bodyTagParser: { parse } })).rejects.toThrow(
        new Error(
          `${abortMessage}. New tag name "work" is also in use, and no other rename can take merged tags apart. Tags in use: #work, #work/y`,
        ),
      )
      await expect(renameTag({ vaultPath, merge: true, bodyTagParser: { parse } })).rejects.toThrow(
        new Error(abortMessage),
      )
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
      {
        outcome: "unavailable",
        reason: "the server's tag parser was not running, so the same call can be sent again",
      },
      {
        outcome: "closed",
        reason: "the server's tag parser was not running, so the same call can be sent again",
      },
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

    it("naming ten of the notes that cannot be handled and counting the rest", async () => {
      const notePaths = Array.from("abcdefghijkl", (letter) => `${letter}.md`)
      const files = Object.fromEntries(notePaths.map((path) => [path, "#project\n"]))
      const vaultPath = await createVault(files)
      const parse: RenameParams["bodyTagParser"]["parse"] = async () => ({ outcome: "over-limit" })
      const listedNotes = notePaths
        .slice(0, 10)
        .map((path) => `"${path}": reading the tags in its text took too long`)

      await expect(renameTag({ vaultPath, bodyTagParser: { parse } })).rejects.toThrow(
        new Error(
          `tag rename aborted, nothing was written. Notes that could not be handled: ${listedNotes.join("; ")}; and 2 more`,
        ),
      )
      expect(await readVault(vaultPath)).toEqual(files)
    })

    // The é of a Latin-1 file is one byte that is not UTF-8
    it("when a note with the tag is not UTF-8 text", async () => {
      const vaultPath = await createVault({ "a.md": "#project\n" })
      const latinNote = Buffer.from("caf\u00e9 #project\n", "latin1")
      await writeFile(join(vaultPath, "latin.md"), latinNote)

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
      const lockedPath = join(vaultPath, "locked.md")
      await chmod(lockedPath, 0o000)
      const logger = createLogger()

      await expect(renameTag({ vaultPath }, logger)).rejects.toThrow(
        new Error(
          'tag rename aborted, nothing was written. Notes that could not be handled: "locked.md": it could not be read (EACCES)',
        ),
      )
      expect(logger.error).toHaveBeenCalledTimes(1)
      expect(logger.error).toHaveBeenCalledWith("tag rename could not read a note", {
        path: "locked.md",
        error: `[Error]: EACCES: permission denied, open '${lockedPath}'`,
      })
      expect(await readFile(join(vaultPath, "a.md"), "utf8")).toBe("#project\n")
    })

    // The YAML library throws on a list nested this deep when a property follows it
    it("naming a note whose properties make the parser throw", async () => {
      const deepNote = `---\ntags: [project]\nx:\n  ${"- ".repeat(6000)}a\ny: 1\n---\n`
      const files = { "a.md": "#project\n", "deep.md": deepNote }
      const vaultPath = await createVault(files)
      const logger = createLogger()

      await expect(renameTag({ vaultPath }, logger)).rejects.toThrow(
        new Error(
          'tag rename aborted, nothing was written. Notes that could not be handled: "deep.md": its tags could not be read',
        ),
      )
      expect(await readVault(vaultPath)).toEqual(files)
      expect(logger.error).toHaveBeenCalledTimes(1)
      expect(logger.error).toHaveBeenCalledWith("tag rename could not read a note's tags", {
        path: "deep.md",
        error: "[RangeError]: Maximum call stack size exceeded",
      })
    })

    it("when another write holds one of the notes", async () => {
      const files = { "a.md": "#project\n", "b.md": "#project\n" }
      const vaultPath = await createVault(files)
      const { promise: heldWrite, resolve: endHeldWrite } = Promise.withResolvers<undefined>()
      const lockHeld = withExclusiveFileLock(join(vaultPath, "b.md"), () => heldWrite)
      onTestFinished(async () => {
        endHeldWrite(undefined)
        await lockHeld
      })

      await expect(renameTag({ vaultPath })).rejects.toThrow(
        new Error("concurrent write in progress"),
      )
      expect(await readVault(vaultPath)).toEqual(files)
    })
  })

  // The body holds the new name's letters, so the note is read for its tags
  it("keeps the bytes of a note that is not UTF-8 text and does not have the tag", async () => {
    const vaultPath = await createVault({ "a.md": "#project\n" })
    const latinNote = Buffer.from("caf\u00e9 #work-log\n", "latin1")
    await writeFile(join(vaultPath, "latin.md"), latinNote)

    expect(await renameTag({ vaultPath })).toEqual({
      notes_changed: 1,
      occurrences: 1,
      renamed_tags: [{ from: "project", to: "work" }],
      notes: ["a.md"],
    })
    expect(await readFile(join(vaultPath, "latin.md"))).toEqual(latinNote)
  })

  it("keeps the bytes of a note that is not UTF-8 text and spells the tag the new way already", async () => {
    const vaultPath = await createVault({ "a.md": "#Project\n" })
    const latinNote = Buffer.from("caf\u00e9 #project\n", "latin1")
    await writeFile(join(vaultPath, "latin.md"), latinNote)

    expect(await renameTag({ vaultPath, from: "Project", to: "project" })).toEqual({
      notes_changed: 1,
      occurrences: 1,
      renamed_tags: [{ from: "Project", to: "project" }],
      notes: ["a.md"],
    })
    expect(await readFile(join(vaultPath, "latin.md"))).toEqual(latinNote)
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
      expect(result).toEqual({
        notes_changed: 11,
        occurrences: 12,
        renamed_tags: [{ from: "project", to: "work" }],
        notes: [...Object.keys(firstNotes), "z.md"],
      })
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
      expect(result).toEqual({
        notes_changed: 10,
        occurrences: 10,
        renamed_tags: [{ from: "project", to: "work" }],
        notes: Object.keys(firstNotes),
      })
    })

    it.skipIf(runsAsRoot)(
      "is named in an error when it can no longer be read, and the rest is written",
      async () => {
        const vaultPath = await createVault({ ...firstNotes, "z.md": "#project\n" })
        const lastNotePath = join(vaultPath, "z.md")
        await actBeforeFirstWrite(() => chmod(lastNotePath, 0o000))

        await expect(renameTag({ vaultPath })).rejects.toThrow(
          new Error(
            'tag rename incomplete: 10 of 11 notes were written. To finish, make the same call again with merge set to true. Notes that still have the old tag: "z.md": it could not be read (EACCES)',
          ),
        )
        await chmod(lastNotePath, 0o600)
        expect(await readVault(vaultPath)).toEqual({ ...renamedFirstNotes, "z.md": "#project\n" })
      },
    )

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

    // The YAML library throws on a list nested this deep when a property follows it
    it("is named in an error when its new properties make the parser throw, and the rest is written", async () => {
      const deepNote = `---\ntags: [project]\nx:\n  ${"- ".repeat(6000)}a\ny: 1\n---\n`
      const vaultPath = await createVault({ ...firstNotes, "z.md": "#project\n" })
      await actBeforeFirstWrite(() => writeFile(join(vaultPath, "z.md"), deepNote))
      const logger = createLogger()

      await expect(renameTag({ vaultPath }, logger)).rejects.toThrow(
        new Error(
          'tag rename incomplete: 10 of 11 notes were written. To finish, make the same call again with merge set to true. Notes that still have the old tag: "z.md": its tags could not be read',
        ),
      )
      expect(await readVault(vaultPath)).toEqual({ ...renamedFirstNotes, "z.md": deepNote })
      expect(logger.error).toHaveBeenCalledTimes(1)
      expect(logger.error).toHaveBeenCalledWith("tag rename could not read a note's tags", {
        path: "z.md",
        error: "[RangeError]: Maximum call stack size exceeded",
      })
    })

    // The byte 0xff is read as U+FFFD, so both versions of the note give one text
    it("is named in an error when it holds a byte that is not UTF-8 where the planned text had U+FFFD", async () => {
      const brokenNote = Buffer.concat([Buffer.from("#project "), Buffer.from([0xff])])
      const vaultPath = await createVault({ ...firstNotes, "z.md": "#project \ufffd" })
      const lastNotePath = join(vaultPath, "z.md")
      await actBeforeFirstWrite(() => writeFile(lastNotePath, brokenNote))

      await expect(renameTag({ vaultPath })).rejects.toThrow(
        new Error(
          'tag rename incomplete: 10 of 11 notes were written. To finish, make the same call again with merge set to true. Notes that still have the old tag: "z.md": it holds bytes that are not UTF-8 text, and saving it would lose them',
        ),
      )
      expect(await readFile(lastNotePath)).toEqual(brokenNote)
    })

    it("stays locked against another call until it is written", async () => {
      const vaultPath = await createVault({ ...firstNotes, "z.md": "#project\n" })
      const otherCalls: PromiseSettledResult<void>[] = []
      await actBeforeFirstWrite(async () => {
        const writeLastNote = async (): Promise<void> => {
          const lastNotePath = join(vaultPath, "z.md")
          await withExclusiveFileLock(lastNotePath, () => writeFile(lastNotePath, "Other text\n"))
        }
        otherCalls.push(...(await Promise.allSettled([writeLastNote()])))
      })

      await renameTag({ vaultPath })

      expect(otherCalls).toEqual([
        { status: "rejected", reason: new Error("concurrent write in progress") },
      ])
      expect(await readVault(vaultPath)).toEqual({ ...renamedFirstNotes, "z.md": "#work\n" })
    })

    it("keeps an earlier note locked until the last note is written", async () => {
      const vaultPath = await createVault({ ...firstNotes, "z.md": "#project\n" })
      const otherCalls: PromiseSettledResult<void>[] = []
      const writeForReal = await importRealWrite()

      vi.mocked(atomicWriteFile).mockImplementation(async (params, logger) => {
        if (params.filePath.endsWith("z.md")) {
          const writeEarlierNote = async (): Promise<void> => {
            const earlierPath = join(vaultPath, "a0.md")
            await withExclusiveFileLock(earlierPath, () => {
              return writeFile(earlierPath, "Other text\n")
            })
          }
          otherCalls.push(...(await Promise.allSettled([writeEarlierNote()])))
        }
        return writeForReal(params, logger)
      })

      await renameTag({ vaultPath })

      expect(otherCalls).toEqual([
        { status: "rejected", reason: new Error("concurrent write in progress") },
      ])
      expect(await readVault(vaultPath)).toEqual({ ...renamedFirstNotes, "z.md": "#work\n" })
    })
  })

  it("names the note a write failed on, and the same call with merge finishes", async () => {
    const vaultPath = await createVault({ "a.md": "#project\n", "b.md": "#project\n" })
    const writeForReal = await importRealWrite()
    vi.mocked(atomicWriteFile).mockImplementation(async (params, logger) => {
      if (!params.filePath.endsWith("a.md")) return writeForReal(params, logger)
      throw Object.assign(new Error("no space left on device, write"), { code: "ENOSPC" })
    })

    const logger = createLogger()

    await expect(renameTag({ vaultPath }, logger)).rejects.toThrow(
      new Error(
        'tag rename incomplete: 1 of 2 notes were written. To finish, make the same call again with merge set to true. Notes that still have the old tag: "a.md": it could not be written (ENOSPC)',
      ),
    )
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith("tag rename could not write a note", {
      path: "a.md",
      error: "[Error]: no space left on device, write",
    })
    expect(await readVault(vaultPath)).toEqual({ "a.md": "#project\n", "b.md": "#work\n" })

    vi.mocked(atomicWriteFile).mockImplementation(writeForReal)
    await renameTag({ vaultPath, merge: true })

    expect(await readVault(vaultPath)).toEqual({ "a.md": "#work\n", "b.md": "#work\n" })
  })

  // Ten notes are written at once, so the last note is written after the failure
  it("writes the notes that come after one whose write failed", async () => {
    const laterNotePaths = Array.from("bcdefghijkl", (letter) => `${letter}.md`)
    const vaultPath = await createVault(
      Object.fromEntries(["a.md", ...laterNotePaths].map((path) => [path, "#project\n"])),
    )
    const writeForReal = await importRealWrite()
    vi.mocked(atomicWriteFile).mockImplementation(async (params, logger) => {
      if (!params.filePath.endsWith("a.md")) return writeForReal(params, logger)
      throw Object.assign(new Error("no space left on device, write"), { code: "ENOSPC" })
    })

    await expect(renameTag({ vaultPath })).rejects.toThrow(
      new Error(
        'tag rename incomplete: 11 of 12 notes were written. To finish, make the same call again with merge set to true. Notes that still have the old tag: "a.md": it could not be written (ENOSPC)',
      ),
    )
    expect(await readVault(vaultPath)).toEqual({
      "a.md": "#project\n",
      ...Object.fromEntries(laterNotePaths.map((path) => [path, "#work\n"])),
    })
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

  it("refuses a new name with a control character, and writes nothing", async () => {
    const vaultPath = await createVault({ "a.md": "#project\n" })

    await expect(renameTag({ vaultPath, to: "wo\u0001rk" })).rejects.toThrow(
      new Error(
        "to contains a control character (U+0001 at position 2) — control characters other than tab, LF, and CR are not allowed",
      ),
    )
    expect(await readVault(vaultPath)).toEqual({ "a.md": "#project\n" })
  })

  // Each long note's old and new text are 26 million characters, so only the first
  // fits under 50 million. Ten notes are planned at once, so the second is the
  // eleventh.
  it("builds a note's new text again at its write when the texts held before it leave no room", async () => {
    const longText = "x".repeat(13_000_000)
    const shortNotes = Object.fromEntries(
      Array.from({ length: 9 }, (_unused, index) => [`b${index}.md`, "#project\n"]),
    )
    const vaultPath = await createVault({
      "a.md": `#project ${longText}`,
      ...shortNotes,
      "z.md": `#project ${longText}`,
    })
    const parse = vi.fn<RenameParams["bodyTagParser"]["parse"]>(async () => {
      return { outcome: "parsed", tags: [{ name: "project", nameStart: 1 }] }
    })

    const result = await renameTag({ vaultPath, bodyTagParser: { parse } })

    const notePaths = ["a.md", ...Object.keys(shortNotes), "z.md"]
    expect(result).toEqual({
      notes_changed: 11,
      occurrences: 11,
      renamed_tags: [{ from: "project", to: "work" }],
      notes: notePaths,
    })
    expect(parse.mock.calls.map(([{ notePath }]) => notePath).toSorted()).toEqual([
      ...notePaths,
      "z.md",
    ])
    const { "a.md": firstText, "z.md": lastText, ...otherFiles } = await readVault(vaultPath)
    // Compared as booleans, because a failed match would print the whole text
    expect(firstText === `#work ${longText}`).toBe(true)
    expect(lastText === `#work ${longText}`).toBe(true)
    expect(otherFiles).toEqual(
      Object.fromEntries(Object.keys(shortNotes).map((path) => [path, "#work\n"])),
    )
  })

  it("renames in the text of a note whose properties the parser fails on, when they lack the tag", async () => {
    const block = `---\nx:\n  ${"- ".repeat(6000)}a\ny: 1\n---\n`
    const vaultPath = await createVault({ "deep.md": `${block}#project\n` })

    const result = await renameTag({ vaultPath })

    expect(result).toEqual({
      notes_changed: 1,
      occurrences: 1,
      renamed_tags: [{ from: "project", to: "work" }],
      notes: ["deep.md"],
    })
    expect(await readVault(vaultPath)).toEqual({ "deep.md": `${block}#work\n` })
  })
})

describe("version history", () => {
  it("keeps every note's earlier text under one operation", async () => {
    const {
      describeHistory,
      history,
      isUnchangedSinceLastRecord,
      startCall,
      vaultPath,
      writeOutsideServer,
    } = await createTestHistory()
    await writeOutsideServer("a.md", "#project\n")
    await writeOutsideServer("b.md", "---\ntags: [project]\n---\n")
    await writeOutsideServer("c.md", "No tag\n")

    await renameTag({ vaultPath, changeRecorder: startCall("vault_rename_tag") })

    const edit = { changeKind: "edited", tool: "vault_rename_tag" }
    expect(describeHistory("a.md")).toEqual([{ ...edit, path: "a.md", earlierText: "#project\n" }])
    expect(describeHistory("b.md")).toEqual([
      { ...edit, path: "b.md", earlierText: "---\ntags: [project]\n---\n" },
    ])
    const { operations } = history.listRecentOperations(
      { limit: 20, maxPathsPerOperation: 5, notesOnly: false },
      createLogger(),
    )
    expect(
      operations.map(({ tool, firstPaths }) => ({ tool, paths: firstPaths.toSorted() })),
    ).toEqual([{ tool: "vault_rename_tag", paths: ["a.md", "b.md"] }])
    expect(await isUnchangedSinceLastRecord("a.md")).toBe(true)
    expect(await isUnchangedSinceLastRecord("b.md")).toBe(true)
  })

  it("says why a note was left alone when its earlier text cannot be kept", async () => {
    const vaultPath = await createVault({ "a.md": "#project\n", "b.md": "#project\n" })
    const changeRecorder = createRefusingRecorder(({ fullPath }) => fullPath.endsWith("a.md"))

    await expect(renameTag({ vaultPath, changeRecorder })).rejects.toThrow(
      new Error(
        `tag rename incomplete: 1 of 2 notes were written. To finish, make the same call again with merge set to true. Notes that still have the old tag: "a.md": ${textNotKeptMessage("a.md")}`,
      ),
    )

    expect(await readVault(vaultPath)).toEqual({ "a.md": "#project\n", "b.md": "#work\n" })
  })
})
