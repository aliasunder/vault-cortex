import { describe, it, expect, beforeEach, afterEach, vi, onTestFinished } from "vitest"
import {
  mkdtemp,
  rm,
  writeFile,
  mkdir,
  readFile,
  readdir,
  stat,
  lstat,
  chmod,
  utimes,
  rename,
  symlink,
  link,
} from "node:fs/promises"
import { writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import {
  CHILD_DEADLINE_MS,
  runScriptInChild,
} from "../../../__tests__/helpers/run-script-in-child.js"
import { basename, join } from "node:path"
import { tmpdir } from "node:os"
import { DateTime } from "luxon"

// Every node:fs/promises export becomes a pass-through spy — real behavior
// everywhere, and a test can inject a one-shot competitor or failure at the
// exact call the production code makes (the forced-collision and
// rename-failure trash tests).
vi.mock("node:fs/promises", { spy: true })
// A pass-through spy too, so a test can fix the UUID a save's temp name uses
// and assert the exact path
vi.mock("node:crypto", { spy: true })
import {
  vaultFs,
  atomicWriteFile,
  atomicWriteFileExclusive,
  atomicCopyFileExclusive,
  carriedMode,
  checkNewNamesAndCreateParents,
  isInsideProtectedFolderEntry,
  isProtectedPath,
  pruneEmptyParents,
  readTrashFileState,
  resolveSafePath,
  resolveVaultRelativePath,
  tempSavePath,
  trashDomainLockKey,
} from "../vault-filesystem.js"
import { readStoredPath } from "../stored-path.js"
import { captureRejection } from "./helpers/capture-rejection.js"
import { entryExists } from "./helpers/entry-exists.js"
import { stubLstatAliases, stubZeroInodes } from "./helpers/stub-entry-identity.js"
import { withFileLock } from "../file-write-lock.js"
import { caseFoldPath } from "../../../utils/case-fold-path.js"
import {
  OverwriteBlockedError,
  parseNote,
  splitNoteKeepingBlock,
  UnkeepableOpeningBlockError,
  UnsupportedPropertiesBlockError,
} from "../../obsidian-markdown/frontmatter.js"
import { mergePropertiesIntoBlock } from "../../obsidian-markdown/properties-block-edits.js"
import { logger } from "../../../logger.js"
import { tempDiskIgnoresLetterCase } from "../../../__tests__/helpers/temp-disk-ignores-letter-case.js"
import {
  colonNameMessage,
  controlCharacterNameMessage,
  deviceAdvisory,
  linkAdvisory,
  secondSpellingMessage,
  windowsShortNameMessage,
} from "../../../__tests__/helpers/new-name-messages.js"
import {
  LOOK_ALIKE_FOLDER_NAMES,
  LOOK_ALIKE_NOTE_NAMES,
} from "../../../__tests__/helpers/look-alike-names.js"

const {
  readNote,
  readNoteOutline,
  readNoteSection,
  readNoteProperties,
  writeNote,
  updateProperties,
  replaceProperties,
  deleteNote,
  deleteAsset,
  listNotes,
  listAssets,
  readAsset,
  statAssets,
} = vaultFs

const LIST_BLOCK_MESSAGE =
  "properties block holds a list, not key-value pairs, so rewriting the note would delete it"

const SINGLE_VALUE_MESSAGE =
  "properties block holds a single value, not key-value pairs (a --- line at the top and a later --- line make a properties block), so rewriting the note would delete it"

const DONE_TAG_MESSAGE =
  "properties block uses the YAML tag !done, which rewriting the note would drop"

const UNCLOSED_FLOW_MESSAGE =
  "properties block is not valid YAML at line 2, column 17: Flow sequence in block collection must be sufficiently indented and end with a ]"

/** Blocks a merge of a new status refuses. */
const UNMERGEABLE_BLOCK_CASES = [
  {
    label: "a block that is not valid YAML",
    block: "---\ntitle: [unclosed\n---\n",
    refusal: { kind: "invalid-yaml", message: UNCLOSED_FLOW_MESSAGE },
  },
  {
    label: "a list block",
    block: "---\n- a\n- b\n---\n",
    refusal: { kind: "not-key-value", message: LIST_BLOCK_MESSAGE },
  },
  {
    label: "a single-value block",
    block: "---\nJust a paragraph.\n---\n",
    refusal: { kind: "not-key-value", message: SINGLE_VALUE_MESSAGE },
  },
  {
    label: "a block whose status has an explicit tag",
    block: "---\nstatus: !done\n---\n",
    refusal: { kind: "explicit-tag", message: DONE_TAG_MESSAGE },
  },
]

const TWO_SPELLINGS_NOTE = "---\nTags: [rules]\ntags: [stray]\n---\nold body\n"

const TWO_SPELLINGS_REFUSAL = {
  kind: "two-spellings",
  message:
    'note spells one property in more than one way ("Tags", "tags"), and only "Tags" is read',
}

/** A block that dumping its parsed values would change on every line. */
const HAND_WRITTEN_BLOCK =
  "---\n# review states\nstatus: draft  # draft | done\nid: 12345678901234567890\nlead: 007\nver: 1.0\ntags: [a, b]\nwhen: !!timestamp 2024-01-01\n---\n"

/** The parts of a properties-block refusal callers rely on, or null when the throw is anything else. */
const describeRefusal = (thrown: unknown): { kind: string; message: string } | null => {
  if (!(thrown instanceof UnsupportedPropertiesBlockError)) return null
  return { kind: thrown.kind, message: thrown.message }
}

/** The refusal a merge of a new status into a note's block gives, or null when it merges. */
const describeMergeRefusal = (content: string): { kind: string; message: string } | null => {
  const { textBeforeBody } = splitNoteKeepingBlock(content)
  try {
    mergePropertiesIntoBlock({ textBeforeBody, updates: { status: "new" } })
    return null
  } catch (error) {
    return describeRefusal(error)
  }
}

/** The message of an output refusal, an UnkeepableOpeningBlockError whose cause is the block refusal. */
const describeOutputRefusal = (
  thrown: unknown,
): { message: string; causeIsBlockRefusal: boolean } | null => {
  if (!(thrown instanceof UnkeepableOpeningBlockError)) return null
  return {
    message: thrown.message,
    causeIsBlockRefusal: thrown.cause instanceof UnsupportedPropertiesBlockError,
  }
}

const FIXED_UUID = "123e4567-e89b-12d3-a456-426614174000"

/** The error Node's fs raises, with every field it sets, so `rejects.toEqual`
 *  compares the whole error. errno is negative, as libuv reports it, and has
 *  the same value on Linux and macOS for the codes used here. */
const nodeFsError = (params: {
  message: string
  errno: number
  code: string
  syscall: string
  path: string
  dest?: string
}): Error => {
  const { message, ...fields } = params
  return Object.assign(new Error(message), fields)
}

/** The EEXIST that link() raises when the staged temp file's target exists. */
const linkTargetExistsError = (params: { tmpPath: string; target: string }): Error => {
  return nodeFsError({
    message: `EEXIST: file already exists, link '${params.tmpPath}' -> '${params.target}'`,
    errno: -17,
    code: "EEXIST",
    syscall: "link",
    path: params.tmpPath,
    dest: params.target,
  })
}

/** The EPERM that link() raises on a disk without hard links, such as FAT. */
const linkRefusedError = (params: { tmpPath: string; target: string }): Error => {
  return nodeFsError({
    message: `EPERM: operation not permitted, link '${params.tmpPath}' -> '${params.target}'`,
    errno: -1,
    code: "EPERM",
    syscall: "link",
    path: params.tmpPath,
    dest: params.target,
  })
}

/** The EEXIST that the reservation's 'wx' open raises when the target exists. */
const reservationTargetExistsError = (target: string): Error => {
  return nodeFsError({
    message: `EEXIST: file already exists, open '${target}'`,
    errno: -17,
    code: "EEXIST",
    syscall: "open",
    path: target,
  })
}

/** The refusal of a name that is another spelling of an existing one. */
const secondSpellingError = (params: { newPath: string; existingPath: string }): Error => {
  return new Error(secondSpellingMessage(params))
}

/** A name one byte under the 255-byte name limit of APFS and ext4. */
const NAME_ONE_BYTE_UNDER_LIMIT = `${"n".repeat(251)}.md`

let vault: string

beforeEach(async () => {
  vault = await mkdtemp(join(tmpdir(), "vault-test-"))
})

afterEach(async () => {
  await rm(vault, { recursive: true })
})

describe("atomicWriteFile", () => {
  it("writes the exact content to the target path", async () => {
    const target = join(vault, "atomic.md")
    await atomicWriteFile({ filePath: target, content: "exact content\n" }, logger)
    expect(await readFile(target, "utf8")).toBe("exact content\n")
  })

  it("leaves no .tmp staging file behind on success", async () => {
    await atomicWriteFile({ filePath: join(vault, "clean.md"), content: "body\n" }, logger)
    expect(await readdir(vault)).toEqual(["clean.md"])
  })

  it("cleans up the staging file and rethrows when the rename fails", async () => {
    // A directory sitting at the target path makes the final rename fail with
    // EISDIR — after the temp file has already been staged — so this exercises
    // the catch-and-cleanup branch, not the initial writeFile.
    const target = join(vault, "occupied")
    await mkdir(target)
    await expect(atomicWriteFile({ filePath: target, content: "body\n" }, logger)).rejects.toThrow(
      /EISDIR/,
    )
    expect(await readdir(vault)).toEqual(["occupied"])
  })

  it("logs the temp-file cleanup failure when both the rename and the cleanup fail", async () => {
    const target = join(vault, "occupied")
    await mkdir(target)
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    vi.mocked(randomUUID).mockReturnValueOnce(FIXED_UUID)
    // The next rm call is the temp-file cleanup after the EISDIR rename
    vi.mocked(rm).mockImplementationOnce(async () => {
      throw new Error("EPERM: injected cleanup failure")
    })

    await expect(atomicWriteFile({ filePath: target, content: "body\n" }, logger)).rejects.toThrow(
      /EISDIR/,
    )

    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith("failed to remove temp file", {
      path: join(vault, `.${FIXED_UUID}.tmp`),
      error: "[Error]: EPERM: injected cleanup failure",
    })
  })

  /** The permission bits the process umask leaves on a file created with every
   *  bit set, so the expected modes hold under any contributor's umask. */
  const bitsTheUmaskKeeps = async (): Promise<number> => {
    const probe = join(vault, "umask-probe")
    await writeFile(probe, "", { mode: 0o777 })
    return (await stat(probe)).mode & 0o777
  }

  it.each([
    { label: "a private file", mode: 0o600 },
    { label: "an executable script", mode: 0o755 },
  ])("keeps the permission bits of $label it replaces", async ({ mode }) => {
    const target = join(vault, "kept-mode.sh")
    await writeFile(target, "before\n", "utf8")
    await chmod(target, mode)

    await atomicWriteFile({ filePath: target, content: "after\n" }, logger)

    expect(await readFile(target, "utf8")).toBe("after\n")
    expect((await stat(target)).mode & 0o777).toBe(mode & (await bitsTheUmaskKeeps()))
  })

  it("never copies the setuid, setgid or sticky bit of the file it replaces", async () => {
    // Writing content clears setuid and setgid for a process without
    // CAP_FSETID, but the sticky bit stays, so only the save's own mask drops it
    const target = join(vault, "privileged.sh")
    await writeFile(target, "before\n", "utf8")
    await chmod(target, 0o7755)
    expect((await stat(target)).mode & 0o7777).toBe(0o7755)

    await atomicWriteFile({ filePath: target, content: "after\n" }, logger)

    expect(await readFile(target, "utf8")).toBe("after\n")
    expect((await stat(target)).mode & 0o7777).toBe(0o755 & (await bitsTheUmaskKeeps()))
  })

  it("saves a note whose name is one byte under the filesystem's name limit", async () => {
    const target = join(vault, NAME_ONE_BYTE_UNDER_LIMIT)

    await atomicWriteFile({ filePath: target, content: "near the limit\n" }, logger)

    expect(await readFile(target, "utf8")).toBe("near the limit\n")
    expect(await readdir(vault)).toEqual([NAME_ONE_BYTE_UNDER_LIMIT])
  })
})

describe("tempSavePath", () => {
  it("names a hidden file in the target's folder: a dot, the UUID and .tmp", () => {
    vi.mocked(randomUUID).mockReturnValueOnce(FIXED_UUID)

    expect(tempSavePath("/vault/Notes/a.md")).toBe(`/vault/Notes/.${FIXED_UUID}.tmp`)
  })

  // Sync and the file watcher skip a hidden name, and a fixed length means a
  // note's own name length never decides whether its save fits
  it("gives a long name the same 41-byte temp name as a short one", () => {
    vi.mocked(randomUUID).mockReturnValueOnce(FIXED_UUID)

    expect(tempSavePath(`/vault/${NAME_ONE_BYTE_UNDER_LIMIT}`)).toBe(`/vault/.${FIXED_UUID}.tmp`)
  })
})

describe("carriedMode", () => {
  it.each([
    { label: "a private file stays private", source: 0o600, carried: 0o600 },
    { label: "group and other write are dropped", source: 0o666, carried: 0o644 },
    { label: "execute bits are kept", source: 0o755, carried: 0o755 },
    {
      label: "a file readable only through its group gains owner read",
      source: 0o040,
      carried: 0o440,
    },
    { label: "setuid, setgid and sticky are dropped", source: 0o6755, carried: 0o755 },
  ])("$label", ({ source, carried }) => {
    expect(carriedMode(source)).toBe(carried)
  })
})

describe("atomicCopyFileExclusive", () => {
  const copiedBytes = Buffer.from([0x89, 0x50, 0x00, 0xff, 0xfe, 0x0a])

  it("copies the source's bytes to a new target path and leaves the source", async () => {
    const source = join(vault, "source.bin")
    const target = join(vault, "copy.bin")
    await writeFile(source, copiedBytes)

    await atomicCopyFileExclusive(
      { sourcePath: source, filePath: target, hardLinksSupported: true },
      logger,
    )

    expect(await readFile(target)).toEqual(copiedBytes)
    expect(await readFile(source)).toEqual(copiedBytes)
    expect((await readdir(vault)).toSorted()).toEqual(["copy.bin", "source.bin"])
  })

  it("throws EEXIST and leaves the existing target when it exists", async () => {
    const source = join(vault, "source.bin")
    const target = join(vault, "taken.bin")
    await writeFile(source, copiedBytes)
    await writeFile(target, "kept\n", "utf8")
    vi.mocked(randomUUID).mockReturnValueOnce(FIXED_UUID)

    await expect(
      atomicCopyFileExclusive(
        { sourcePath: source, filePath: target, hardLinksSupported: true },
        logger,
      ),
    ).rejects.toEqual(linkTargetExistsError({ tmpPath: join(vault, `.${FIXED_UUID}.tmp`), target }))
    expect(await readFile(target, "utf8")).toBe("kept\n")
    expect((await readdir(vault)).toSorted()).toEqual(["source.bin", "taken.bin"])
  })

  it("publishes through the reservation route when hard links are unavailable", async () => {
    const source = join(vault, "source.bin")
    const target = join(vault, "copy.bin")
    await writeFile(source, copiedBytes)

    await atomicCopyFileExclusive(
      { sourcePath: source, filePath: target, hardLinksSupported: false },
      logger,
    )

    expect(await readFile(target)).toEqual(copiedBytes)
    expect((await readdir(vault)).toSorted()).toEqual(["copy.bin", "source.bin"])
  })

  it("publishes the target with the exact mode it is given under a umask that strips it", async () => {
    const source = join(vault, "source.bin")
    const target = join(vault, "copy.bin")
    await writeFile(source, copiedBytes)
    // A 0o077 umask strips the group and other bits from the staged file's
    // create, so the copy has 0o644 only when the staged file is set to it.
    const previousUmask = process.umask(0o077)
    onTestFinished(() => {
      process.umask(previousUmask)
    })

    await atomicCopyFileExclusive(
      { sourcePath: source, filePath: target, hardLinksSupported: true, mode: 0o644 },
      logger,
    )

    expect((await stat(target)).mode & 0o7777).toBe(0o644)
    expect(await readFile(target)).toEqual(copiedBytes)
  })

  it("stages the copy with the mode it is given, before any chmod", async () => {
    const source = join(vault, "source.bin")
    const target = join(vault, "copy.bin")
    await writeFile(source, copiedBytes)
    // A umask of 0 strips nothing, so a create that ignored the mode would
    // leave 0o666. The refused chmod leaves the create mode on the target.
    const previousUmask = process.umask(0)
    onTestFinished(() => {
      process.umask(previousUmask)
    })
    vi.mocked(chmod).mockRejectedValueOnce(new Error("EPERM: injected chmod refusal"))
    onTestFinished(() => vi.mocked(chmod).mockRestore())

    await atomicCopyFileExclusive(
      { sourcePath: source, filePath: target, hardLinksSupported: true, mode: 0o600 },
      logger,
    )

    expect((await stat(target)).mode & 0o7777).toBe(0o600)
    expect(await readFile(target)).toEqual(copiedBytes)
  })

  it("rejects and leaves no target or staged temp file when the source cannot be read", async () => {
    const source = join(vault, "missing.bin")
    const target = join(vault, "copy.bin")

    await expect(
      atomicCopyFileExclusive(
        { sourcePath: source, filePath: target, hardLinksSupported: true },
        logger,
      ),
    ).rejects.toEqual(
      nodeFsError({
        message: `ENOENT: no such file or directory, open '${source}'`,
        errno: -2,
        code: "ENOENT",
        syscall: "open",
        path: source,
      }),
    )
    expect(await readdir(vault)).toEqual([])
  })
})

describe("atomicWriteFileExclusive", () => {
  it("publishes the target with the mode it is given", async () => {
    const target = join(vault, "private.md")

    // 0o750 has an execute bit, which a create under any umask never grants,
    // so a write that ignored the mode could not match it by chance.
    await atomicWriteFileExclusive(
      { filePath: target, content: "secret\n", mode: 0o750, hardLinksSupported: true },
      logger,
    )

    expect((await stat(target)).mode & 0o7777).toBe(0o750)
    expect(await readFile(target, "utf8")).toBe("secret\n")
  })

  it("publishes the target with the exact mode it is given under a umask that strips it", async () => {
    const target = join(vault, "shared.md")
    // A 0o077 umask strips the group and other bits from the staged file's
    // create, so the file has 0o644 only when the staged file is set to it.
    const previousUmask = process.umask(0o077)
    onTestFinished(() => {
      process.umask(previousUmask)
    })

    await atomicWriteFileExclusive(
      { filePath: target, content: "shared\n", mode: 0o644, hardLinksSupported: true },
      logger,
    )

    expect((await stat(target)).mode & 0o7777).toBe(0o644)
    expect(await readFile(target, "utf8")).toBe("shared\n")
  })

  it("stages the content with the mode it is given, before any chmod", async () => {
    const target = join(vault, "private.md")
    // A umask of 0 strips nothing, so a create that ignored the mode would
    // leave 0o666. The refused chmod leaves the create mode on the target.
    const previousUmask = process.umask(0)
    onTestFinished(() => {
      process.umask(previousUmask)
    })
    vi.mocked(chmod).mockRejectedValueOnce(new Error("EPERM: injected chmod refusal"))
    onTestFinished(() => vi.mocked(chmod).mockRestore())

    await atomicWriteFileExclusive(
      { filePath: target, content: "secret\n", mode: 0o600, hardLinksSupported: true },
      logger,
    )

    expect((await stat(target)).mode & 0o7777).toBe(0o600)
    expect(await readFile(target, "utf8")).toBe("secret\n")
  })

  it("sets the mode on the staged file and never on the published name", async () => {
    const target = join(vault, "private.md")
    vi.mocked(randomUUID).mockReturnValueOnce(FIXED_UUID)
    vi.mocked(chmod).mockClear()

    await atomicWriteFileExclusive(
      { filePath: target, content: "secret\n", mode: 0o600, hardLinksSupported: true },
      logger,
    )

    // One chmod, on the temp name: another writer can replace the published
    // name at any moment, and a chmod there would change that writer's file.
    expect(chmod).toHaveBeenCalledTimes(1)
    expect(chmod).toHaveBeenCalledWith(join(vault, `.${FIXED_UUID}.tmp`), 0o600)
    expect((await stat(target)).mode & 0o7777).toBe(0o600)
  })

  it("writes the exact content to a new target path", async () => {
    const target = join(vault, "created.md")
    await atomicWriteFileExclusive(
      { filePath: target, content: "fresh content\n", hardLinksSupported: true },
      logger,
    )
    expect(await readFile(target, "utf8")).toBe("fresh content\n")
  })

  it("throws EEXIST and leaves existing content untouched when the target exists", async () => {
    const target = join(vault, "taken.md")
    await atomicWriteFile({ filePath: target, content: "original\n" }, logger)
    vi.mocked(randomUUID).mockReturnValueOnce(FIXED_UUID)

    await expect(
      atomicWriteFileExclusive(
        { filePath: target, content: "overwrite\n", hardLinksSupported: true },
        logger,
      ),
    ).rejects.toEqual(linkTargetExistsError({ tmpPath: join(vault, `.${FIXED_UUID}.tmp`), target }))
    // The no-clobber guard must not have modified the existing file.
    expect(await readFile(target, "utf8")).toBe("original\n")
  })

  it("leaves no .tmp staging file behind on success", async () => {
    await atomicWriteFileExclusive(
      { filePath: join(vault, "clean.md"), content: "body\n", hardLinksSupported: true },
      logger,
    )
    expect(await readdir(vault)).toEqual(["clean.md"])
  })

  it("leaves no .tmp staging file behind when the target already exists", async () => {
    const target = join(vault, "exists.md")
    await atomicWriteFile({ filePath: target, content: "original\n" }, logger)
    vi.mocked(randomUUID).mockReturnValueOnce(FIXED_UUID)

    await expect(
      atomicWriteFileExclusive(
        { filePath: target, content: "body\n", hardLinksSupported: true },
        logger,
      ),
    ).rejects.toEqual(linkTargetExistsError({ tmpPath: join(vault, `.${FIXED_UUID}.tmp`), target }))
    expect(await readdir(vault)).toEqual(["exists.md"])
  })

  it("logs the temp-file cleanup failure when the claim fails and the cleanup fails", async () => {
    const target = join(vault, "taken.md")
    await atomicWriteFile({ filePath: target, content: "original\n" }, logger)
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    vi.mocked(randomUUID).mockReturnValueOnce(FIXED_UUID)
    // The next rm call is the finally block's temp-file cleanup, reached
    // after link throws EEXIST on the occupied target
    vi.mocked(rm).mockImplementationOnce(async () => {
      throw new Error("EPERM: injected cleanup failure")
    })

    await expect(
      atomicWriteFileExclusive(
        { filePath: target, content: "overwrite\n", hardLinksSupported: true },
        logger,
      ),
    ).rejects.toEqual(linkTargetExistsError({ tmpPath: join(vault, `.${FIXED_UUID}.tmp`), target }))

    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith("failed to remove temp file", {
      path: join(vault, `.${FIXED_UUID}.tmp`),
      error: "[Error]: EPERM: injected cleanup failure",
    })
    // The intercepted cleanup genuinely left the staging file on disk, and
    // the occupied target survives untouched
    expect((await readdir(vault)).toSorted()).toEqual([`.${FIXED_UUID}.tmp`, "taken.md"])
    expect(await readFile(target, "utf8")).toBe("original\n")
  })

  it("creates a note whose name is one byte under the filesystem's name limit", async () => {
    const target = join(vault, NAME_ONE_BYTE_UNDER_LIMIT)

    await atomicWriteFileExclusive(
      { filePath: target, content: "near the limit\n", hardLinksSupported: true },
      logger,
    )

    expect(await readFile(target, "utf8")).toBe("near the limit\n")
    expect(await readdir(vault)).toEqual([NAME_ONE_BYTE_UNDER_LIMIT])
  })

  it("logs nothing when the hard link succeeds", async () => {
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())

    await atomicWriteFileExclusive(
      { filePath: join(vault, "created.md"), content: "body\n", hardLinksSupported: true },
      logger,
    )

    expect(await readFile(join(vault, "created.md"), "utf8")).toBe("body\n")
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("throws the link's EEXIST without reserving the name or logging", async () => {
    const target = join(vault, "taken.md")
    await atomicWriteFile({ filePath: target, content: "original\n" }, logger)
    vi.mocked(randomUUID).mockReturnValueOnce(FIXED_UUID)
    vi.mocked(writeFile).mockClear()
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())

    await expect(
      atomicWriteFileExclusive(
        { filePath: target, content: "overwrite\n", hardLinksSupported: true },
        logger,
      ),
    ).rejects.toEqual(linkTargetExistsError({ tmpPath: join(vault, `.${FIXED_UUID}.tmp`), target }))
    // A taken name is the one link failure that must not fall back.
    expect(writeFile).not.toHaveBeenCalledWith(target, "", { flag: "wx" })
    expect(warnSpy).not.toHaveBeenCalled()
    expect(await readFile(target, "utf8")).toBe("original\n")
  })

  // A disk without hard links (FAT, exFAT) refuses link() even when
  // hardLinksSupported is true, because nothing tells the server about the disk.
  describe("when the disk refuses the hard link", () => {
    it("saves through the reservation and logs the refusal", async () => {
      const target = join(vault, "created.md")
      const tmpPath = join(vault, `.${FIXED_UUID}.tmp`)
      vi.mocked(randomUUID).mockReturnValueOnce(FIXED_UUID)
      vi.mocked(link).mockRejectedValueOnce(linkRefusedError({ tmpPath, target }))
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())

      await atomicWriteFileExclusive(
        { filePath: target, content: "fresh content\n", hardLinksSupported: true },
        logger,
      )

      expect(await readFile(target, "utf8")).toBe("fresh content\n")
      expect(await readdir(vault)).toEqual(["created.md"])
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith(
        "could not hard-link the saved file, so it is reserved and renamed instead",
        {
          path: target,
          error: `[Error]: EPERM: operation not permitted, link '${tmpPath}' -> '${target}'`,
        },
      )
    })

    it("publishes the target with the mode it is given through the reservation", async () => {
      const target = join(vault, "private.md")
      vi.mocked(randomUUID).mockReturnValueOnce(FIXED_UUID)
      vi.mocked(link).mockRejectedValueOnce(
        linkRefusedError({ tmpPath: join(vault, `.${FIXED_UUID}.tmp`), target }),
      )
      vi.mocked(writeFile).mockClear()

      // 0o750 has an execute bit, which a create under any umask never grants.
      await atomicWriteFileExclusive(
        { filePath: target, content: "secret\n", mode: 0o750, hardLinksSupported: true },
        logger,
      )

      // The first write stages the content; the second reserves the target.
      expect(writeFile).toHaveBeenCalledTimes(2)
      expect(writeFile).toHaveBeenNthCalledWith(2, target, "", { flag: "wx" })
      expect((await stat(target)).mode & 0o7777).toBe(0o750)
      expect(await readFile(target, "utf8")).toBe("secret\n")
    })

    it("still refuses a target that exists", async () => {
      const target = join(vault, "taken.md")
      await atomicWriteFile({ filePath: target, content: "original\n" }, logger)
      vi.mocked(randomUUID).mockReturnValueOnce(FIXED_UUID)
      vi.mocked(link).mockRejectedValueOnce(
        linkRefusedError({ tmpPath: join(vault, `.${FIXED_UUID}.tmp`), target }),
      )

      await expect(
        atomicWriteFileExclusive(
          { filePath: target, content: "overwrite\n", hardLinksSupported: true },
          logger,
        ),
      ).rejects.toEqual(reservationTargetExistsError(target))
      expect(await readFile(target, "utf8")).toBe("original\n")
      expect(await readdir(vault)).toEqual(["taken.md"])
    })
  })

  // Covers the rename fallback path taken on filesystems without hard-link
  // support (e.g. a Windows-drive Docker bind mount).
  describe("hardLinksSupported: false (rename strategy)", () => {
    it("writes the exact content to a new target path via rename", async () => {
      const target = join(vault, "created.md")
      await atomicWriteFileExclusive(
        {
          filePath: target,
          content: "fresh content\n",
          hardLinksSupported: false,
        },
        logger,
      )
      expect(await readFile(target, "utf8")).toBe("fresh content\n")
    })

    it("throws EEXIST and leaves existing content untouched when the target exists", async () => {
      const target = join(vault, "taken.md")
      await atomicWriteFile({ filePath: target, content: "original\n" }, logger)

      await expect(
        atomicWriteFileExclusive(
          {
            filePath: target,
            content: "overwrite\n",
            hardLinksSupported: false,
          },
          logger,
        ),
      ).rejects.toEqual(
        nodeFsError({
          message: `EEXIST: file already exists, open '${target}'`,
          errno: -17,
          code: "EEXIST",
          syscall: "open",
          path: target,
        }),
      )
      // The no-clobber guard must not have modified the existing file.
      expect(await readFile(target, "utf8")).toBe("original\n")
    })

    it("leaves no .tmp staging file behind on success", async () => {
      await atomicWriteFileExclusive(
        {
          filePath: join(vault, "clean.md"),
          content: "body\n",
          hardLinksSupported: false,
        },
        logger,
      )
      expect(await readdir(vault)).toEqual(["clean.md"])
    })

    it("creates a note whose name is one byte under the filesystem's name limit", async () => {
      const target = join(vault, NAME_ONE_BYTE_UNDER_LIMIT)

      await atomicWriteFileExclusive(
        { filePath: target, content: "near the limit\n", hardLinksSupported: false },
        logger,
      )

      expect(await readFile(target, "utf8")).toBe("near the limit\n")
      expect(await readdir(vault)).toEqual([NAME_ONE_BYTE_UNDER_LIMIT])
    })

    it("logs the placeholder cleanup failure when both the swap and the cleanup fail", async () => {
      const target = join(vault, "reserved.md")
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())
      vi.mocked(rename).mockImplementationOnce(async () => {
        throw new Error("EIO: injected swap failure")
      })
      // The next rm call is the reservation-placeholder cleanup; the finally
      // block's temp-file rm runs unmocked afterward and succeeds
      vi.mocked(rm).mockImplementationOnce(async () => {
        throw new Error("EPERM: injected cleanup failure")
      })

      await expect(
        atomicWriteFileExclusive(
          { filePath: target, content: "body\n", hardLinksSupported: false },
          logger,
        ),
      ).rejects.toThrow(new Error("EIO: injected swap failure"))

      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith("failed to remove reservation placeholder", {
        path: target,
        error: "[Error]: EPERM: injected cleanup failure",
      })
    })
  })
})

describe("links to server folders", () => {
  const createLinkedData = async () => {
    const root = await mkdtemp(join(tmpdir(), "linked-data-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const vaultPath = join(root, "vault")
    const data = join(root, "data")
    await mkdir(vaultPath)
    await mkdir(data)
    await writeFile(join(data, "state.md"), "server state")
    vi.stubEnv("INDEX_DB_PATH", join(data, "index.db"))
    vi.stubEnv("VAULT_PATH", vaultPath)
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    await symlink(data, join(vaultPath, "linked"))
    return { vaultPath, data }
  }

  it.each([
    {
      label: "a write",
      run: (vaultPath: string) =>
        writeNote(
          {
            vaultPath,
            path: "linked/state.md",
            body: "replacement",
            overwrite: true,
            windowsBindMount: false,
          },
          logger,
        ),
      path: "linked/state.md",
    },
    {
      label: "a delete",
      run: (vaultPath: string) =>
        deleteNote(
          {
            vaultPath,
            path: "linked/state.md",
            protectedPaths: [],
            pruneEmptyFolders: false,
            trashOption: "none",
          },
          logger,
        ),
      path: "linked/state.md",
    },
    {
      label: "a folder listing",
      run: (vaultPath: string) => listNotes({ vaultPath, folder: "linked" }, logger),
      path: "linked",
    },
  ])("refuses $label through a link to the data folder", async ({ run, path }) => {
    const { vaultPath, data } = await createLinkedData()
    await expect(run(vaultPath)).rejects.toThrow(
      new Error(`path traversal blocked: "${path}" follows a link to the server's own files`),
    )
    expect(await readFile(join(data, "state.md"), "utf8")).toBe("server state")
  })

  it("leaves a refused link out of a listing and logs the skipped path", async () => {
    const { vaultPath, data } = await createLinkedData()
    await symlink(join(data, "state.md"), join(vaultPath, "state.md"))
    await writeFile(join(vaultPath, "ordinary.md"), "ordinary")
    const warn = vi.spyOn(logger, "warn")
    onTestFinished(() => warn.mockRestore())
    expect(await listNotes({ vaultPath }, logger)).toEqual(["ordinary.md"])
    expect(warn).toHaveBeenCalledWith("symlink target refused, skipping", { path: "state.md" })
  })

  it("reads links to ordinary files and folders inside and outside the vault", async () => {
    const { vaultPath } = await createLinkedData()
    const outside = join(vaultPath, "..", "notes")
    await mkdir(outside)
    await writeFile(join(outside, "ordinary.md"), "outside note")
    await writeFile(join(vaultPath, "inside.md"), "inside note")
    await symlink(outside, join(vaultPath, "outside"))
    await symlink(join(outside, "ordinary.md"), join(vaultPath, "external.md"))
    await symlink("inside.md", join(vaultPath, "internal.md"))
    expect(await readNote({ vaultPath, path: "outside/ordinary.md" }, logger)).toBe("outside note")
    expect(await readNote({ vaultPath, path: "external.md" }, logger)).toBe("outside note")
    expect(await readNote({ vaultPath, path: "internal.md" }, logger)).toBe("inside note")
  })
})

describe("path traversal", () => {
  it("resolves a child entry when the vault is the filesystem root", () => {
    expect(resolveSafePath("/", "note.md")).toBe("/note.md")
  })

  it("rejects the vault root because it does not name an entry", () => {
    expect(() => resolveSafePath(vault, ".")).toThrow(
      new Error('path traversal blocked: "." resolves to the vault root'),
    )
  })

  // Paths carry .md so they clear the markdown-path guard and reach the
  // traversal check (the behavior under test).
  it.each(["../escape.md", "../../etc/passwd.md", "foo/../../escape.md"])(
    "readNote rejects %s",
    async (path) => {
      await expect(readNote({ vaultPath: vault, path }, logger)).rejects.toThrow(
        new Error(`path traversal blocked: "${path}" escapes vault root`),
      )
    },
  )

  // deleteNote normalizes the path before the traversal check, so the
  // refusal quotes the normalized form
  it.each([
    { path: "../escape.md", quotedPath: "../escape.md" },
    { path: "../../etc/passwd.md", quotedPath: "../../etc/passwd.md" },
    { path: "foo/../../escape.md", quotedPath: "../escape.md" },
  ])("deleteNote rejects $path", async ({ path, quotedPath }) => {
    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path,
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ).rejects.toThrow(new Error(`path traversal blocked: "${quotedPath}" escapes vault root`))
  })

  it.each(["../escape", "foo/../../escape"])("listNotes rejects folder %s", async (folder) => {
    await expect(listNotes({ vaultPath: vault, folder }, logger)).rejects.toThrow(
      new Error(`path traversal blocked: "${folder}" escapes vault root`),
    )
  })

  it.each(["../escape", "foo/../../escape"])("listAssets rejects folder %s", async (folder) => {
    await expect(listAssets({ vaultPath: vault, folder }, logger)).rejects.toThrow(
      new Error(`path traversal blocked: "${folder}" escapes vault root`),
    )
  })

  it("listNotes rejects a folder that names the vault root", async () => {
    await expect(listNotes({ vaultPath: vault, folder: "." }, logger)).rejects.toThrow(
      new Error('path traversal blocked: "." resolves to the vault root'),
    )
  })

  it("listAssets rejects a folder that names the vault root", async () => {
    await expect(listAssets({ vaultPath: vault, folder: "." }, logger)).rejects.toThrow(
      new Error('path traversal blocked: "." resolves to the vault root'),
    )
  })
})

describe("absolute paths", () => {
  it("readNote rejects an absolute container path", async () => {
    await writeFile(join(vault, "note.md"), "content", "utf8")
    await expect(readNote({ vaultPath: vault, path: `${vault}/note.md` }, logger)).rejects.toThrow(
      new Error(`absolute path blocked: "${vault}/note.md" must be vault-relative`),
    )
  })

  it("deleteNote rejects an absolute container path and leaves the note in place", async () => {
    await writeFile(join(vault, "note.md"), "content", "utf8")
    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: `${vault}/note.md`,
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ).rejects.toThrow(new Error(`absolute path blocked: "${vault}/note.md" must be vault-relative`))
    expect(await readFile(join(vault, "note.md"), "utf8")).toBe("content")
  })

  it("listNotes rejects an absolute container folder", async () => {
    await expect(listNotes({ vaultPath: vault, folder: `${vault}/notes` }, logger)).rejects.toThrow(
      new Error(`absolute path blocked: "${vault}/notes" must be vault-relative`),
    )
  })

  it("listAssets rejects an absolute container folder", async () => {
    await expect(
      listAssets({ vaultPath: vault, folder: `${vault}/notes` }, logger),
    ).rejects.toThrow(new Error(`absolute path blocked: "${vault}/notes" must be vault-relative`))
  })
})

describe("a backslash in a caller's path", () => {
  // Each test that reads or writes also holds a root-level file whose name
  // carries the backslash literally, so reading "\" as a character instead of
  // a separator lands on that decoy and the test fails.
  const writeNestedNoteAndDecoy = async (): Promise<void> => {
    await mkdir(join(vault, "Projects"))
    await writeFile(join(vault, "Projects/Plan.md"), "nested", "utf8")
    await writeFile(join(vault, "Projects\\Plan.md"), "literal decoy", "utf8")
  }

  it("readNote reads the note the separator spelling names", async () => {
    await writeNestedNoteAndDecoy()

    const content = await readNote({ vaultPath: vault, path: "Projects\\Plan.md" }, logger)

    expect(content).toBe("nested")
  })

  it("writeNote writes the note the separator spelling names", async () => {
    await writeNestedNoteAndDecoy()

    await writeNote(
      {
        vaultPath: vault,
        path: "Projects\\Plan.md",
        body: "rewritten",
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )

    expect(await readFile(join(vault, "Projects/Plan.md"), "utf8")).toBe("rewritten\n")
    expect(await readFile(join(vault, "Projects\\Plan.md"), "utf8")).toBe("literal decoy")
  })

  it("refuses a hidden folder spelled with backslashes", async () => {
    // On disk, so the read would succeed if the hidden check missed the folder
    await mkdir(join(vault, "a/.obsidian"), { recursive: true })
    await writeFile(join(vault, "a/.obsidian/x.md"), "secret", "utf8")

    await expect(
      readNote({ vaultPath: vault, path: "a\\.obsidian\\x.md" }, logger),
    ).rejects.toThrow(
      new Error('hidden path blocked: "a/.obsidian/x.md" targets a hidden file or folder'),
    )
  })

  it("refuses a backslash-led path as absolute", async () => {
    await expect(readNote({ vaultPath: vault, path: "\\etc\\x.md" }, logger)).rejects.toThrow(
      new Error('absolute path blocked: "/etc/x.md" must be vault-relative'),
    )
  })

  it("listNotes lists the folder and glob a separator spelling names", async () => {
    await mkdir(join(vault, "Projects/Sub"), { recursive: true })
    await writeFile(join(vault, "Projects/Sub/a.md"), "a", "utf8")
    await writeFile(join(vault, "Projects/Sub/b.md"), "b", "utf8")
    await writeFile(join(vault, "Projects/other.md"), "other", "utf8")

    const listed = await listNotes(
      { vaultPath: vault, folder: "Projects\\Sub", glob: "a.md" },
      logger,
    )

    expect(listed).toEqual(["Projects/Sub/a.md"])
  })

  it("listAssets lists the folder a separator spelling names", async () => {
    await mkdir(join(vault, "Projects/Sub"), { recursive: true })
    await writeFile(join(vault, "Projects/Sub/a.png"), "a", "utf8")
    await writeFile(join(vault, "Projects/b.png"), "b", "utf8")

    const listed = await listAssets({ vaultPath: vault, folder: "Projects\\Sub" }, logger)

    expect(listed).toEqual(["Projects/Sub/a.png"])
  })

  it("deleteNote with pruning removes the folder the separator spelling names", async () => {
    await mkdir(join(vault, "Folder"))
    await writeFile(join(vault, "Folder/only.md"), "body", "utf8")

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "Folder\\only.md",
        protectedPaths: [],
        pruneEmptyFolders: true,
        trashOption: "none",
      },
      logger,
    )

    expect(result).toEqual({ prunedFolderCount: 1 })
    expect(await readdir(vault)).toEqual([])
  })
})

describe("a backslash in a name read from the vault", () => {
  // A Linux tool can store "\" inside a name. Each test fails if the function
  // read that "\" as a separator.

  it("statAssets sizes a listed name whose backslashes would climb out of the vault", async () => {
    await writeFile(join(vault, "a\\..\\..\\x.png"), "12345", "utf8")

    const statted = await statAssets({ vaultPath: vault, paths: ["a\\..\\..\\x.png"] }, logger)

    expect(statted).toEqual([{ path: "a\\..\\..\\x.png", bytes: 5 }])
  })

  it("readAsset reads the file whose stored name holds the backslash", async () => {
    await mkdir(join(vault, "Assets"))
    await writeFile(join(vault, "Assets/a.png"), "nested", "utf8")
    await writeFile(join(vault, "Assets\\a.png"), "literal", "utf8")

    const asset = await readAsset(
      { vaultPath: vault, path: "Assets\\a.png", maxBytes: 1024 },
      logger,
    )

    expect(asset).toEqual({ buffer: Buffer.from("literal"), bytes: 7, extension: ".png" })
  })

  it("pruneEmptyParents starts from the stored name's own folder", async () => {
    // An empty folder the "\" would name if it were read as a separator
    await mkdir(join(vault, "a"))

    const pruned = await pruneEmptyParents({ vaultPath: vault, path: "a\\b.md" }, logger)

    expect(pruned).toBe(0)
    expect(await readdir(vault)).toEqual(["a"])
  })
})

// The longest path Linux accepts: PATH_MAX (4,096 bytes) less its terminating NUL
const LONGEST_ACCEPTED_PATH_BYTES = 4095

/** The refusal a path longer than any filesystem accepts gets, quoting it as sent. */
const pathTooLongError = (path: string): Error => {
  return new Error(`ENAMETOOLONG: name too long, '${path}'`)
}

describe("over-long paths", () => {
  const longestAcceptedPath = `${"a".repeat(LONGEST_ACCEPTED_PATH_BYTES - 3)}.md`
  const oneByteTooLongPath = `${"a".repeat(LONGEST_ACCEPTED_PATH_BYTES - 2)}.md`
  // 4,108 bytes that normalize to "x.md": 100 + 800 × 5 + 8
  const paddedPath = `${"a".repeat(100)}${"/b/..".repeat(800)}/../x.md`

  it("resolveSafePath resolves a path of exactly 4,095 bytes", () => {
    expect(resolveSafePath(vault, longestAcceptedPath)).toBe(join(vault, longestAcceptedPath))
  })

  it("resolveSafePath refuses a path of 4,096 bytes, quoting it as given", () => {
    expect(() => resolveSafePath(vault, oneByteTooLongPath)).toThrow(
      pathTooLongError(oneByteTooLongPath),
    )
  })

  it("resolveSafePath keeps the absolute-path message for an over-long absolute path", () => {
    const absolutePath = `/${oneByteTooLongPath}`

    expect(() => resolveSafePath(vault, absolutePath)).toThrow(
      new Error(`absolute path blocked: "${absolutePath}" must be vault-relative`),
    )
  })

  it("resolveVaultRelativePath keeps the absolute-path message for an over-long absolute path", () => {
    const absolutePath = `/${oneByteTooLongPath}`

    expect(() => resolveVaultRelativePath({ vaultPath: vault, notePath: absolutePath })).toThrow(
      new Error(`absolute path blocked: "${absolutePath}" must be vault-relative`),
    )
  })

  it("resolveVaultRelativePath refuses a padded path that normalizes short, quoting it as sent", () => {
    expect(() => resolveVaultRelativePath({ vaultPath: vault, notePath: paddedPath })).toThrow(
      pathTooLongError(paddedPath),
    )
  })

  it("deleteNote refuses a padded path, quoting it as sent, and leaves the note in place", async () => {
    await writeFile(join(vault, "x.md"), "content", "utf8")

    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: paddedPath,
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ).rejects.toThrow(pathTooLongError(paddedPath))
    expect(await readFile(join(vault, "x.md"), "utf8")).toBe("content")
  })

  it("writeNote refuses a path of 4,096 bytes and writes nothing", async () => {
    await expect(
      writeNote(
        { vaultPath: vault, path: oneByteTooLongPath, body: "body", windowsBindMount: false },
        logger,
      ),
    ).rejects.toThrow(pathTooLongError(oneByteTooLongPath))
    expect(await readdir(vault)).toEqual([])
  })
})

/** The refusal a path holding a NUL character gets, quoting it as sent. */
const pathHasNulError = (path: string): Error => {
  return new Error(`EINVAL: a path cannot contain a NUL character, '${path}'`)
}

describe("paths holding a NUL character", () => {
  // 4,096 bytes holding a NUL, one more than the longest path Linux accepts
  const overLongNulPath = `\u0000${"a".repeat(LONGEST_ACCEPTED_PATH_BYTES - 3)}.md`

  it("resolveSafePath refuses a path holding a NUL, quoting it as given", () => {
    expect(() => resolveSafePath(vault, "Notes/Bad\u0000Name.md")).toThrow(
      pathHasNulError("Notes/Bad\u0000Name.md"),
    )
  })

  it("resolveSafePath refuses a path whose only character is a NUL", () => {
    expect(() => resolveSafePath(vault, "\u0000")).toThrow(pathHasNulError("\u0000"))
  })

  it("resolveSafePath resolves a path holding other control characters", () => {
    expect(resolveSafePath(vault, "Notes/tab\there\u0001.md")).toBe(
      join(vault, "Notes/tab\there\u0001.md"),
    )
  })

  it("resolveVaultRelativePath refuses a path holding a NUL, quoting it as sent", () => {
    const notePath = "./Notes\\Bad\u0000Name.md"

    expect(() => resolveVaultRelativePath({ vaultPath: vault, notePath })).toThrow(
      pathHasNulError(notePath),
    )
  })

  it("resolveVaultRelativePath refuses a NUL in a segment that '..' cancels", () => {
    const notePath = "a\u0000/../b.md"

    expect(() => resolveVaultRelativePath({ vaultPath: vault, notePath })).toThrow(
      pathHasNulError(notePath),
    )
  })

  it("resolveSafePath gives an over-long path holding a NUL the length refusal", () => {
    expect(() => resolveSafePath(vault, overLongNulPath)).toThrow(pathTooLongError(overLongNulPath))
  })

  it("writeNote refuses a path holding a NUL and writes nothing", async () => {
    await expect(
      writeNote(
        { vaultPath: vault, path: "Bad\u0000Name.md", body: "body", windowsBindMount: false },
        logger,
      ),
    ).rejects.toThrow(pathHasNulError("Bad\u0000Name.md"))
    expect(await readdir(vault)).toEqual([])
  })
})

/**
 * Runs one vault call on a million-character path in a child process and
 * prints "refused" when it throws the length refusal for that path. Without
 * the check placed before the work, the call stalls for minutes, so the
 * deadline's SIGKILL fails the test instead of hanging the suite.
 *
 * - `combining marks`: a long run of out-of-order combining marks, which
 *   makes case-folding the path slow.
 * - `padded`: a long segment followed by many "b/.." pairs, which makes
 *   normalizing and resolving the path slow.
 *
 * `vaultCall` is an expression that may use `vaultPath`, `path`, `vaultFs`,
 * `resolveVaultRelativePath` and `logger`.
 */
const runVaultCallInChild = (params: {
  pathShape: "combining marks" | "padded"
  vaultCall: string
}): string => {
  const vaultFilesystemUrl = new URL("../vault-filesystem.ts", import.meta.url).href
  const loggerUrl = new URL("../../../logger.ts", import.meta.url).href

  return runScriptInChild(
    `
      import { mkdtemp, rm } from "node:fs/promises";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      import { vaultFs, resolveVaultRelativePath } from ${JSON.stringify(vaultFilesystemUrl)};
      import { logger } from ${JSON.stringify(loggerUrl)};
      const vaultPath = await mkdtemp(join(tmpdir(), "vault-long-path-"));
      const pathsByShape = {
        "combining marks": "a" + "\\u0316\\u0301".repeat(500000) + ".md",
        padded: "a".repeat(500000) + "/b/..".repeat(500000) + "/x.md",
      };
      const path = pathsByShape[${JSON.stringify(params.pathShape)}];
      try {
        await (${params.vaultCall});
        process.stdout.write("not refused");
      } catch (error) {
        const refused = error.message === "ENAMETOOLONG: name too long, '" + path + "'";
        process.stdout.write(refused ? "refused" : "other error: " + error.message.slice(0, 200));
      } finally {
        await rm(vaultPath, { recursive: true, force: true });
      }
    `,
  )
}

describe("over-long paths within a child deadline", () => {
  it(
    "writeNote refuses a million-character combining-mark path",
    () => {
      const output = runVaultCallInChild({
        pathShape: "combining marks",
        vaultCall: `vaultFs.writeNote({ vaultPath, path, body: "x" }, logger)`,
      })

      expect(output).toBe("refused")
    },
    CHILD_DEADLINE_MS + 5_000,
  )

  it(
    "writeNote refuses a million-character padded path before resolving it",
    () => {
      const output = runVaultCallInChild({
        pathShape: "padded",
        vaultCall: `vaultFs.writeNote({ vaultPath, path, body: "x" }, logger)`,
      })

      expect(output).toBe("refused")
    },
    CHILD_DEADLINE_MS + 5_000,
  )

  it(
    "deleteNote refuses a million-character padded path before normalizing it",
    () => {
      const output = runVaultCallInChild({
        pathShape: "padded",
        vaultCall: `vaultFs.deleteNote({ vaultPath, path, protectedPaths: [], pruneEmptyFolders: false, trashOption: "system" }, logger)`,
      })

      expect(output).toBe("refused")
    },
    CHILD_DEADLINE_MS + 5_000,
  )

  it(
    "resolveVaultRelativePath refuses a million-character padded path before normalizing it",
    () => {
      const output = runVaultCallInChild({
        pathShape: "padded",
        vaultCall: `resolveVaultRelativePath({ vaultPath, notePath: path })`,
      })

      expect(output).toBe("refused")
    },
    CHILD_DEADLINE_MS + 5_000,
  )
})

describe("markdown path requirement", () => {
  it("readNote rejects a path without the .md extension", async () => {
    await expect(readNote({ vaultPath: vault, path: "Projects/Plan" }, logger)).rejects.toThrow(
      new Error('path must end in ".md" (received "Projects/Plan")'),
    )
  })

  it("readNoteOutline rejects a path without the .md extension", async () => {
    await expect(
      readNoteOutline({ vaultPath: vault, path: "Projects/Plan" }, logger),
    ).rejects.toThrow(new Error('path must end in ".md" (received "Projects/Plan")'))
  })

  it("readNoteSection rejects a path without the .md extension", async () => {
    await expect(
      readNoteSection({ vaultPath: vault, path: "Projects/Plan", heading: "Any" }, logger),
    ).rejects.toThrow(new Error('path must end in ".md" (received "Projects/Plan")'))
  })

  it("readNoteProperties rejects a path without the .md extension", async () => {
    await expect(
      readNoteProperties({ vaultPath: vault, path: "Projects/Plan" }, logger),
    ).rejects.toThrow(new Error('path must end in ".md" (received "Projects/Plan")'))
  })

  it("writeNote rejects a path without the .md extension", async () => {
    await expect(
      writeNote(
        { vaultPath: vault, path: "Projects/Plan", body: "x", windowsBindMount: false },
        logger,
      ),
    ).rejects.toThrow(new Error('path must end in ".md" (received "Projects/Plan")'))
  })

  it("updateProperties rejects a path without the .md extension", async () => {
    await expect(
      updateProperties({ vaultPath: vault, path: "Projects/Plan", properties: { a: 1 } }, logger),
    ).rejects.toThrow(new Error('path must end in ".md" (received "Projects/Plan")'))
  })

  it("replaceProperties rejects a path without the .md extension", async () => {
    await expect(
      replaceProperties({ vaultPath: vault, path: "Projects/Plan", properties: { a: 1 } }, logger),
    ).rejects.toThrow(new Error('path must end in ".md" (received "Projects/Plan")'))
  })

  it("deleteNote rejects a path without the .md extension", async () => {
    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: "Projects/Plan",
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('path must end in ".md" (received "Projects/Plan")'))
  })
})

describe("readNote", () => {
  it("refuses a note that links to the data folder", async () => {
    const data = await mkdtemp(join(tmpdir(), "note-data-"))
    onTestFinished(() => rm(data, { recursive: true, force: true }))
    vi.stubEnv("INDEX_DB_PATH", join(data, "index.db"))
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    await writeFile(join(data, "state.md"), "server state")
    await symlink(join(data, "state.md"), join(vault, "linked.md"))
    await expect(readNote({ vaultPath: vault, path: "linked.md" }, logger)).rejects.toThrow(
      new Error('path traversal blocked: "linked.md" follows a link to the server\'s own files'),
    )
  })

  it("reads an existing file", async () => {
    await writeFile(join(vault, "test.md"), "hello world", "utf8")
    const content = await readNote({ vaultPath: vault, path: "test.md" }, logger)
    expect(content).toBe("hello world")
  })

  it("reads a file with frontmatter", async () => {
    const raw = "---\ntitle: Test\ntags: [a, b]\n---\n\n# Hello\n"
    await writeFile(join(vault, "note.md"), raw, "utf8")
    const content = await readNote({ vaultPath: vault, path: "note.md" }, logger)
    expect(content).toBe(raw)
  })

  it("throws on non-existent file", async () => {
    await expect(readNote({ vaultPath: vault, path: "missing.md" }, logger)).rejects.toThrow(
      new Error('note not found: "missing.md"'),
    )
  })

  it("reports a path through a file as not found, never the server's path", async () => {
    await writeFile(join(vault, "plan.md"), "# plan", "utf8")
    await expect(readNote({ vaultPath: vault, path: "plan.md/child.md" }, logger)).rejects.toThrow(
      new Error('note not found: "plan.md/child.md"'),
    )
  })

  it("reports a folder at the note path as not found", async () => {
    await mkdir(join(vault, "Archive.md"))
    await expect(readNote({ vaultPath: vault, path: "Archive.md" }, logger)).rejects.toThrow(
      new Error('note not found: "Archive.md"'),
    )
  })
})

describe("writeNote new-note properties", () => {
  const AUTHOR_DEFAULT = { author: "alice" }

  it("adds a new-note property when it creates a note", async () => {
    await writeNote(
      {
        vaultPath: vault,
        path: "made.md",
        body: "Body\n",
        newNoteProperties: AUTHOR_DEFAULT,
        windowsBindMount: false,
      },
      logger,
    )

    expect(await readFile(join(vault, "made.md"), "utf8")).toBe("---\nauthor: alice\n---\nBody\n")
  })

  it("places a new-note property after the properties the call gives", async () => {
    await writeNote(
      {
        vaultPath: vault,
        path: "made.md",
        body: "Body\n",
        properties: { title: "Made", tags: ["a"] },
        newNoteProperties: AUTHOR_DEFAULT,
        windowsBindMount: false,
      },
      logger,
    )

    expect(await readFile(join(vault, "made.md"), "utf8")).toBe(
      "---\ntitle: Made\ntags:\n  - a\nauthor: alice\n---\nBody\n",
    )
  })

  it("adds no default to a new note whose body opens with its own properties block", async () => {
    const bodyWithBlock = "---\ntitle: Plan\ntags: [project]\n---\n# Plan\n"

    await writeNote(
      {
        vaultPath: vault,
        path: "made.md",
        body: bodyWithBlock,
        newNoteProperties: AUTHOR_DEFAULT,
        windowsBindMount: false,
      },
      logger,
    )

    expect(await readFile(join(vault, "made.md"), "utf8")).toBe(bodyWithBlock)
  })

  it("keeps the call's own value for that property", async () => {
    await writeNote(
      {
        vaultPath: vault,
        path: "made.md",
        body: "Body\n",
        properties: { author: "bob" },
        newNoteProperties: AUTHOR_DEFAULT,
        windowsBindMount: false,
      },
      logger,
    )

    expect(await readFile(join(vault, "made.md"), "utf8")).toBe("---\nauthor: bob\n---\nBody\n")
  })

  it("adds a new-note property when overwrite is set but no note stands at the path", async () => {
    await writeNote(
      {
        vaultPath: vault,
        path: "made.md",
        body: "Body\n",
        newNoteProperties: AUTHOR_DEFAULT,
        windowsBindMount: false,
        overwrite: true,
      },
      logger,
    )

    expect(await readFile(join(vault, "made.md"), "utf8")).toBe("---\nauthor: alice\n---\nBody\n")
  })

  it("leaves the property out when the call sets it to null", async () => {
    await writeNote(
      {
        vaultPath: vault,
        path: "made.md",
        body: "Body\n",
        properties: { title: "Made", author: null },
        newNoteProperties: AUTHOR_DEFAULT,
        windowsBindMount: false,
      },
      logger,
    )

    expect(await readFile(join(vault, "made.md"), "utf8")).toBe("---\ntitle: Made\n---\nBody\n")
  })

  it("adds nothing when it overwrites a note that lacks the property", async () => {
    await writeFile(join(vault, "kept.md"), "---\ntitle: Kept\n---\nold body\n", "utf8")

    await writeNote(
      {
        vaultPath: vault,
        path: "kept.md",
        body: "new body\n",
        newNoteProperties: AUTHOR_DEFAULT,
        windowsBindMount: false,
        overwrite: true,
      },
      logger,
    )

    expect(await readFile(join(vault, "kept.md"), "utf8")).toBe("---\ntitle: Kept\n---\nnew body\n")
  })

  it("adds nothing when it overwrites with properties that lack it", async () => {
    await writeFile(join(vault, "kept.md"), "---\ntitle: Kept\n---\nold body\n", "utf8")

    await writeNote(
      {
        vaultPath: vault,
        path: "kept.md",
        body: "new body\n",
        properties: { status: "done" },
        newNoteProperties: AUTHOR_DEFAULT,
        windowsBindMount: false,
        overwrite: true,
      },
      logger,
    )

    expect(await readFile(join(vault, "kept.md"), "utf8")).toBe(
      "---\ntitle: Kept\nstatus: done\n---\nnew body\n",
    )
  })
})

describe("writeNote", () => {
  it("overwrites the tags of a note whose property is spelled Tags under that key", async () => {
    await writeFile(join(vault, "rules.md"), "---\nTags: [rules]\nid: 007\n---\nold body\n", "utf8")

    await writeNote(
      {
        vaultPath: vault,
        path: "rules.md",
        body: "new body\n",
        properties: { tags: ["rules", "new"] },
        windowsBindMount: false,
        overwrite: true,
      },
      logger,
    )

    expect(await readFile(join(vault, "rules.md"), "utf8")).toBe(
      "---\nTags:\n  - rules\n  - new\nid: 007\n---\nnew body\n",
    )
  })

  it("refuses an overwrite whose tags are unclear on a note with Tags and tags, and leaves the note", async () => {
    await writeFile(join(vault, "rules.md"), TWO_SPELLINGS_NOTE, "utf8")

    const thrown = await writeNote(
      {
        vaultPath: vault,
        path: "rules.md",
        body: "new body\n",
        properties: { tags: ["rules", "new"] },
        windowsBindMount: false,
        overwrite: true,
      },
      logger,
    ).catch((error: unknown) => error)

    expect(thrown).toBeInstanceOf(OverwriteBlockedError)
    expect(describeRefusal(thrown)).toEqual(TWO_SPELLINGS_REFUSAL)
    expect(await readFile(join(vault, "rules.md"), "utf8")).toBe(TWO_SPELLINGS_NOTE)
  })

  it("creates a note whose body opens with Multi Column plugin syntax", async () => {
    const pluginBody = "--- start-multi-column: ExampleRegion1\ncolumn text\n--- end-multi-column\n"
    await writeNote(
      { vaultPath: vault, path: "snippet.md", body: pluginBody, windowsBindMount: false },
      logger,
    )
    const written = await readFile(join(vault, "snippet.md"), "utf8")
    expect(written).toBe(pluginBody)
  })

  it("creates a new file with frontmatter", async () => {
    await writeNote(
      {
        vaultPath: vault,
        path: "new.md",
        body: "# New\n",
        properties: { title: "New" },
        windowsBindMount: false,
      },
      logger,
    )
    const content = await readFile(join(vault, "new.md"), "utf8")
    expect(content).toBe("---\ntitle: New\n---\n# New\n")
  })

  it("creates a new file without frontmatter", async () => {
    await writeNote(
      { vaultPath: vault, path: "bare.md", body: "Just body\n", windowsBindMount: false },
      logger,
    )
    const content = await readFile(join(vault, "bare.md"), "utf8")
    expect(content).toBe("Just body\n")
  })

  it("creates parent directories", async () => {
    await writeNote(
      { vaultPath: vault, path: "deep/nested/note.md", body: "body\n", windowsBindMount: false },
      logger,
    )
    const content = await readFile(join(vault, "deep/nested/note.md"), "utf8")
    expect(content).toBe("body\n")
  })

  it("preserves existing frontmatter when updating body only", async () => {
    await writeFile(
      join(vault, "existing.md"),
      "---\ntitle: Original\ndate: 2025-01-01\ncreated: 2026-05-13T20:00:00-04:00\n---\nold body\n",
      "utf8",
    )
    await writeNote(
      {
        vaultPath: vault,
        path: "existing.md",
        body: "new body\n",
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )
    const content = await readFile(join(vault, "existing.md"), "utf8")
    expect(content).toBe(
      "---\ntitle: Original\ndate: 2025-01-01\ncreated: 2026-05-13T20:00:00-04:00\n---\nnew body\n",
    )
  })

  it("merges new frontmatter keys without destroying existing", async () => {
    await writeFile(join(vault, "merge.md"), "---\ntitle: Keep\ntags: [a]\n---\nbody\n", "utf8")
    await writeNote(
      {
        vaultPath: vault,
        path: "merge.md",
        body: "body\n",
        properties: { status: "active" },
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )
    const content = await readFile(join(vault, "merge.md"), "utf8")
    expect(content).toBe("---\ntitle: Keep\ntags: [a]\nstatus: active\n---\nbody\n")
  })

  it("removes keys set to null when merging into an existing note", async () => {
    await writeFile(
      join(vault, "merge.md"),
      "---\ntitle: Keep\ndraft: true\n---\nold body\n",
      "utf8",
    )
    await writeNote(
      {
        vaultPath: vault,
        path: "merge.md",
        body: "new body\n",
        properties: { draft: null },
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )
    const content = await readFile(join(vault, "merge.md"), "utf8")
    expect(content).toBe("---\ntitle: Keep\n---\nnew body\n")
  })

  it("does not serialize null properties when creating a new file", async () => {
    await writeNote(
      {
        vaultPath: vault,
        path: "fresh.md",
        body: "body\n",
        properties: { title: "Fresh", draft: null },
        windowsBindMount: false,
      },
      logger,
    )
    const content = await readFile(join(vault, "fresh.md"), "utf8")
    expect(content).toBe("---\ntitle: Fresh\n---\nbody\n")
  })

  it("rejects when the file already exists and overwrite is not set", async () => {
    await writeFile(join(vault, "guarded.md"), "---\ntitle: Keep\n---\nold body\n", "utf8")
    await expect(
      writeNote(
        {
          vaultPath: vault,
          path: "guarded.md",
          body: "clobber attempt\n",
          windowsBindMount: false,
        },
        logger,
      ),
    ).rejects.toThrow(new Error('note already exists: "guarded.md"'))
    const content = await readFile(join(vault, "guarded.md"), "utf8")
    expect(content).toBe("---\ntitle: Keep\n---\nold body\n")
  })

  it("rejects when overwrite is explicitly false", async () => {
    await writeFile(join(vault, "explicit.md"), "original\n", "utf8")
    await expect(
      writeNote(
        {
          vaultPath: vault,
          path: "explicit.md",
          body: "clobber\n",
          overwrite: false,
          windowsBindMount: false,
        },
        logger,
      ),
    ).rejects.toThrow(new Error('note already exists: "explicit.md"'))
  })

  it.each([
    { label: "without overwrite", overwrite: false },
    { label: "with overwrite", overwrite: true },
  ])("leaves a symlink to a folder in place $label", async ({ overwrite }) => {
    await mkdir(join(vault, "linked-folder"))
    const linkPath = join(vault, "Projects.md")
    await symlink(join(vault, "linked-folder"), linkPath)

    await expect(
      writeNote(
        {
          vaultPath: vault,
          path: "Projects.md",
          body: "# Notes\n",
          overwrite,
          windowsBindMount: false,
        },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot write note "Projects.md": that path is not a file'))
    const linkStats = await lstat(linkPath)
    expect(linkStats.isSymbolicLink()).toBe(true)
  })

  it("rejects a folder at the note path with a vault-relative message", async () => {
    await mkdir(join(vault, "Archive.md"))
    await expect(
      writeNote(
        { vaultPath: vault, path: "Archive.md", body: "# Notes\n", windowsBindMount: false },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot write note "Archive.md": that path is not a file'))
  })

  it.each([
    { label: "without overwrite", overwrite: false },
    { label: "with overwrite", overwrite: true },
  ])("refuses a broken symlink at the note path $label and leaves it", async ({ overwrite }) => {
    const linkPath = join(vault, "Dangling.md")
    await symlink(join(vault, "missing-target.md"), linkPath)

    await expect(
      writeNote(
        {
          vaultPath: vault,
          path: "Dangling.md",
          body: "# Notes\n",
          overwrite,
          windowsBindMount: false,
        },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot write note "Dangling.md": that path is not a file'))
    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true)
    expect(await readdir(vault)).toEqual(["Dangling.md"])
  })

  describe("a note Obsidian Sync delivers while the save stages a new one", () => {
    const target = (): string => join(vault, "Inbox.md")

    /** Writes Sync's copy of the note when the save names its temp file,
     *  which comes after every check and before anything is saved. */
    const deliverNoteWhileStaging = (): void => {
      vi.mocked(randomUUID).mockImplementationOnce(() => {
        writeFileSync(target(), "delivered by Sync\n")
        return FIXED_UUID
      })
    }

    it.each([
      { label: "without overwrite", overwrite: false },
      { label: "with overwrite", overwrite: true },
    ])("is refused, not replaced, where hard links work, $label", async ({ overwrite }) => {
      deliverNoteWhileStaging()
      vi.mocked(link).mockClear()

      await expect(
        writeNote(
          {
            vaultPath: vault,
            path: "Inbox.md",
            body: "agent's note\n",
            overwrite,
            windowsBindMount: false,
          },
          logger,
        ),
      ).rejects.toEqual(
        new Error('note already exists: "Inbox.md"', {
          cause: linkTargetExistsError({
            tmpPath: join(vault, `.${FIXED_UUID}.tmp`),
            target: target(),
          }),
        }),
      )
      expect(await readFile(target(), "utf8")).toBe("delivered by Sync\n")
      expect(await readdir(vault)).toEqual(["Inbox.md"])
      // The save got as far as the link, so the link's own check refused it.
      expect(link).toHaveBeenCalledTimes(1)
      expect(link).toHaveBeenCalledWith(join(vault, `.${FIXED_UUID}.tmp`), target())
    })

    it("is refused, not replaced, under WINDOWS_MODE", async () => {
      deliverNoteWhileStaging()
      vi.mocked(link).mockClear()
      vi.mocked(writeFile).mockClear()

      await expect(
        writeNote(
          { vaultPath: vault, path: "Inbox.md", body: "agent's note\n", windowsBindMount: true },
          logger,
        ),
      ).rejects.toEqual(
        new Error('note already exists: "Inbox.md"', {
          cause: reservationTargetExistsError(target()),
        }),
      )
      expect(await readFile(target(), "utf8")).toBe("delivered by Sync\n")
      expect(await readdir(vault)).toEqual(["Inbox.md"])
      // Windows mode skips the link, and the reservation's own check refused it.
      expect(link).not.toHaveBeenCalled()
      expect(writeFile).toHaveBeenCalledWith(target(), "", { flag: "wx" })
    })
  })

  it("passes a new note's save failure other than a taken name through as it is", async () => {
    const tmpPath = join(vault, `.${FIXED_UUID}.tmp`)
    const diskFullError = nodeFsError({
      message: `ENOSPC: no space left on device, open '${tmpPath}'`,
      errno: -28,
      code: "ENOSPC",
      syscall: "open",
      path: tmpPath,
    })
    vi.mocked(randomUUID).mockReturnValueOnce(FIXED_UUID)
    vi.mocked(writeFile).mockClear()
    vi.mocked(writeFile).mockRejectedValueOnce(diskFullError)

    await expect(
      writeNote(
        { vaultPath: vault, path: "Inbox.md", body: "agent's note\n", windowsBindMount: false },
        logger,
      ),
    ).rejects.toBe(diskFullError)
    expect(writeFile).toHaveBeenCalledTimes(1)
    expect(writeFile).toHaveBeenCalledWith(tmpPath, "agent's note\n", { encoding: "utf8" })
    expect(await readdir(vault)).toEqual([])
  })

  it("succeeds when overwrite is set and the file exists", async () => {
    await writeFile(join(vault, "replace.md"), "---\ntitle: Old\n---\nold body\n", "utf8")
    await writeNote(
      {
        vaultPath: vault,
        path: "replace.md",
        body: "new body\n",
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )
    const content = await readFile(join(vault, "replace.md"), "utf8")
    expect(content).toBe("---\ntitle: Old\n---\nnew body\n")
  })

  it("creates a new file when overwrite is set but the file does not exist", async () => {
    await writeNote(
      {
        vaultPath: vault,
        path: "fresh-overwrite.md",
        body: "created\n",
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )
    const content = await readFile(join(vault, "fresh-overwrite.md"), "utf8")
    expect(content).toBe("created\n")
  })

  it("rejects body containing a control character", async () => {
    await expect(
      writeNote(
        { vaultPath: vault, path: "bad.md", body: "hello\x00world", windowsBindMount: false },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        "body contains a control character (U+0000 at position 5) — control characters other than tab, LF, and CR are not allowed",
      ),
    )
  })

  it.skipIf(tempDiskIgnoresLetterCase).each([
    { label: "without overwrite", overwrite: false },
    { label: "with overwrite", overwrite: true },
  ])("refuses a second spelling of an existing note $label", async ({ overwrite }) => {
    await writeFile(join(vault, "Findings.md"), "first\n", "utf8")

    await expect(
      writeNote(
        {
          vaultPath: vault,
          path: "findings.md",
          body: "second\n",
          overwrite,
          windowsBindMount: false,
        },
        logger,
      ),
    ).rejects.toThrow(secondSpellingError({ newPath: "findings.md", existingPath: "Findings.md" }))
    expect(await readdir(vault)).toEqual(["Findings.md"])
    expect(await readFile(join(vault, "Findings.md"), "utf8")).toBe("first\n")
  })

  it.each(
    LOOK_ALIKE_NOTE_NAMES.flatMap((pair) => [
      { ...pair, overwrite: false },
      { ...pair, overwrite: true },
    ]),
  )(
    "refuses a name that differs from an existing note only in $label (overwrite: $overwrite)",
    async ({ name, lookAlike, overwrite }) => {
      await writeFile(join(vault, name), "first\n", "utf8")

      await expect(
        writeNote(
          {
            vaultPath: vault,
            path: lookAlike,
            body: "second\n",
            overwrite,
            windowsBindMount: false,
          },
          logger,
        ),
      ).rejects.toThrow(secondSpellingError({ newPath: lookAlike, existingPath: name }))
      expect(await readdir(vault)).toEqual([name])
      expect(await readFile(join(vault, name), "utf8")).toBe("first\n")
    },
  )

  it.each(LOOK_ALIKE_FOLDER_NAMES)(
    "refuses a new folder that differs from an existing one only in $label",
    async ({ name, lookAlike }) => {
      await mkdir(join(vault, name))

      await expect(
        writeNote(
          {
            vaultPath: vault,
            path: `${lookAlike}/Sub/plan.md`,
            body: "plan\n",
            windowsBindMount: false,
          },
          logger,
        ),
      ).rejects.toThrow(secondSpellingError({ newPath: lookAlike, existingPath: name }))
      expect(await readdir(vault, { recursive: true })).toEqual([name])
    },
  )

  it.each(LOOK_ALIKE_FOLDER_NAMES)(
    "creates a note in either of two existing folders that differ only in $label",
    async ({ name, lookAlike }) => {
      await mkdir(join(vault, name))
      await mkdir(join(vault, lookAlike))

      for (const folder of [name, lookAlike]) {
        await writeNote(
          {
            vaultPath: vault,
            path: `${folder}/plan.md`,
            body: "plan\n",
            windowsBindMount: false,
          },
          logger,
        )
      }

      expect((await readdir(vault, { recursive: true })).toSorted()).toEqual(
        [name, `${name}/plan.md`, lookAlike, `${lookAlike}/plan.md`].toSorted(),
      )
    },
  )

  it.each(LOOK_ALIKE_NOTE_NAMES)(
    "creates one note when two calls ask for names that differ only in $label at once",
    async ({ name, lookAlike }) => {
      const outcomes = await Promise.allSettled(
        [name, lookAlike].map((path) => {
          return writeNote(
            { vaultPath: vault, path, body: `${path}\n`, windowsBindMount: false },
            logger,
          )
        }),
      )

      expect(outcomes).toEqual([
        { status: "fulfilled", value: { advisories: [] } },
        { status: "rejected", reason: new Error("concurrent write in progress") },
      ])
      expect(await readdir(vault)).toEqual([name])
    },
  )

  it("replaces and edits an existing note whose name holds a no-break space", async () => {
    const name = "Meeting\u00A0notes.md"
    await writeFile(join(vault, name), "first\n", "utf8")

    const result = await writeNote(
      {
        vaultPath: vault,
        path: name,
        body: "second\n",
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )
    await updateProperties({ vaultPath: vault, path: name, properties: { status: "done" } }, logger)

    expect(result).toEqual({ advisories: [] })
    expect(await readdir(vault)).toEqual([name])
    expect(await readFile(join(vault, name), "utf8")).toBe("---\nstatus: done\n---\nsecond\n")
  })

  it.skipIf(tempDiskIgnoresLetterCase)(
    "refuses a note in a second spelling of a folder and creates no folder",
    async () => {
      await mkdir(join(vault, "Projects"))

      await expect(
        writeNote(
          {
            vaultPath: vault,
            path: "projects/Sub/plan.md",
            body: "plan\n",
            windowsBindMount: false,
          },
          logger,
        ),
      ).rejects.toThrow(secondSpellingError({ newPath: "projects", existingPath: "Projects" }))
      expect(await readdir(vault)).toEqual(["Projects"])
    },
  )

  it.each([
    {
      label: "a colon",
      path: "Standup 10:30.md",
      message: colonNameMessage("Standup 10:30.md"),
    },
    {
      label: "a line break",
      path: "Notes/one\ntwo.md",
      message: controlCharacterNameMessage("U+000A"),
    },
    {
      label: "a colon in a new folder's name",
      path: "Meeting 10:30/notes.md",
      message: colonNameMessage("Meeting 10:30/notes.md"),
    },
    {
      label: "the form of a Windows short name",
      path: "NOTES~1.md",
      message: windowsShortNameMessage("NOTES~1.md"),
    },
    {
      label: "that form in a new folder in the middle of the path",
      path: "Work/MEETIN~1/Sub/plan.md",
      message: windowsShortNameMessage("MEETIN~1"),
    },
  ])("refuses a new name holding $label and creates nothing", async ({ path, message }) => {
    await expect(
      writeNote({ vaultPath: vault, path, body: "text\n", windowsBindMount: false }, logger),
    ).rejects.toThrow(new Error(message))
    expect(await readdir(vault)).toEqual([])
  })

  it("replaces an existing note whose name holds a colon and a pipe, with no advisory", async () => {
    await writeFile(join(vault, "Q: A | B.md"), "first\n", "utf8")

    const result = await writeNote(
      {
        vaultPath: vault,
        path: "Q: A | B.md",
        body: "second\n",
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )

    expect(result).toEqual({ advisories: [] })
    expect(await readFile(join(vault, "Q: A | B.md"), "utf8")).toBe("second\n")
  })

  it("replaces an existing note in the form of a Windows short name", async () => {
    await writeFile(join(vault, "NOTES~1.md"), "first\n", "utf8")

    const result = await writeNote(
      {
        vaultPath: vault,
        path: "NOTES~1.md",
        body: "second\n",
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )

    expect(result).toEqual({ advisories: [] })
    expect(await readFile(join(vault, "NOTES~1.md"), "utf8")).toBe("second\n")
  })

  it("creates a note in an existing folder in the form of a Windows short name", async () => {
    await mkdir(join(vault, "MEETIN~1"))

    await writeNote(
      { vaultPath: vault, path: "MEETIN~1/plan.md", body: "plan\n", windowsBindMount: false },
      logger,
    )

    expect(await readdir(vault, { recursive: true })).toEqual(["MEETIN~1", "MEETIN~1/plan.md"])
  })

  it("checks the names before it reads the note it overwrites", async () => {
    await writeFile(join(vault, "plan.md"), "first\n", "utf8")
    vi.mocked(mkdir).mockClear()
    vi.mocked(readFile).mockClear()

    await writeNote(
      {
        vaultPath: vault,
        path: "plan.md",
        body: "second\n",
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )

    // The shared name check ends by creating the note's missing folders
    expect(mkdir).toHaveBeenCalledBefore(vi.mocked(readFile))
    expect(await readFile(join(vault, "plan.md"), "utf8")).toBe("second\n")
  })

  it("creates a note in an existing folder whose name holds a colon and a hash", async () => {
    await mkdir(join(vault, "Meeting 10:30 #1"))

    const result = await writeNote(
      {
        vaultPath: vault,
        path: "Meeting 10:30 #1/notes.md",
        body: "text\n",
        windowsBindMount: false,
      },
      logger,
    )

    expect(result).toEqual({ advisories: [] })
    expect(await readFile(join(vault, "Meeting 10:30 #1/notes.md"), "utf8")).toBe("text\n")
  })

  it.each([
    {
      label: "a new note's name",
      path: "What is it?.md",
      advisories: [deviceAdvisory({ quotedCharacter: '"?"', addedPath: "What is it?.md" })],
    },
    {
      label: "a new folder's name",
      path: "C#/notes.md",
      advisories: [linkAdvisory({ quotedCharacter: '"#"', addedPath: "C#/notes.md" })],
    },
  ])("creates the note and reports what limits $label", async ({ path, advisories }) => {
    const result = await writeNote(
      { vaultPath: vault, path, body: "text\n", windowsBindMount: false },
      logger,
    )

    expect(result).toEqual({ advisories })
    expect(await readFile(join(vault, path), "utf8")).toBe("text\n")
  })

  it("creates a note with an ordinary name and gives no advisory", async () => {
    const result = await writeNote(
      { vaultPath: vault, path: "Notes/plan.md", body: "text\n", windowsBindMount: false },
      logger,
    )

    expect(result).toEqual({ advisories: [] })
    expect(await readFile(join(vault, "Notes/plan.md"), "utf8")).toBe("text\n")
  })
})

describe("checkNewNamesAndCreateParents", () => {
  it.skipIf(tempDiskIgnoresLetterCase)(
    "creates one folder when two calls ask for two spellings at once",
    async () => {
      const outcomes = await Promise.allSettled([
        checkNewNamesAndCreateParents({
          vaultPath: vault,
          fullPath: join(vault, "Notes/a.md"),
        }),
        checkNewNamesAndCreateParents({
          vaultPath: vault,
          fullPath: join(vault, "notes/b.md"),
        }),
      ])

      expect(outcomes).toEqual([
        { status: "fulfilled", value: [] },
        {
          status: "rejected",
          reason: secondSpellingError({ newPath: "notes", existingPath: "Notes" }),
        },
      ])
      expect(await readdir(vault)).toEqual(["Notes"])
    },
  )

  it.skipIf(tempDiskIgnoresLetterCase)(
    "allows a second spelling of the sibling it is told to ignore",
    async () => {
      await writeFile(join(vault, "Plan.md"), "plan\n", "utf8")

      await expect(
        checkNewNamesAndCreateParents({
          vaultPath: vault,
          fullPath: join(vault, "plan.md"),
          ignoredSiblingName: "Plan.md",
        }),
      ).resolves.toEqual([])
    },
  )

  it.skipIf(tempDiskIgnoresLetterCase)(
    "names the existing spelling first when the new one holds a colon too",
    async () => {
      await mkdir(join(vault, "Meeting 10:30"))

      await expect(
        checkNewNamesAndCreateParents({
          vaultPath: vault,
          fullPath: join(vault, "meeting 10:30/a.md"),
        }),
      ).rejects.toThrow(
        secondSpellingError({ newPath: "meeting 10:30", existingPath: "Meeting 10:30" }),
      )
      expect(await readdir(vault)).toEqual(["Meeting 10:30"])
    },
  )

  it("creates a folder whose colon the source path holds", async () => {
    const advisories = await checkNewNamesAndCreateParents({
      vaultPath: vault,
      fullPath: join(vault, "Archive 10:30/a.md"),
      sourcePath: "Meeting 10:30/a.md",
    })

    expect(advisories).toEqual([])
    expect(await readdir(vault)).toEqual(["Archive 10:30"])
  })

  it("returns what limits a new folder's name and creates the folder", async () => {
    const advisories = await checkNewNamesAndCreateParents({
      vaultPath: vault,
      fullPath: join(vault, "C#/a.md"),
    })

    expect(advisories).toEqual([linkAdvisory({ quotedCharacter: '"#"', addedPath: "C#/a.md" })])
    expect(await readdir(vault)).toEqual(["C#"])
  })

  it.each([
    { label: "in the same spelling", folder: "Plan.md" },
    { label: "in another letter case", folder: "PLAN.md" },
    { label: "with an invisible character", folder: "Pl\u200Ban.md" },
  ])("refuses a new folder named $label as a note being written", async ({ folder }) => {
    await mkdir(join(vault, "Notes"))
    // The write has its lock and has not saved the note yet
    const refusal = await withFileLock(join(vault, "Notes/Plan.md"), async () => {
      const [outcome] = await Promise.allSettled([
        checkNewNamesAndCreateParents({
          vaultPath: vault,
          fullPath: join(vault, `Notes/${folder}/a.md`),
        }),
      ])
      return outcome
    })

    expect(refusal).toEqual({
      status: "rejected",
      reason: new Error("concurrent write in progress"),
    })
    expect(await readdir(vault, { recursive: true })).toEqual(["Notes"])
  })

  it("refuses a new folder with another new folder in it, named as a note being written", async () => {
    await withFileLock(join(vault, "Plan.md"), async () => {
      await expect(
        checkNewNamesAndCreateParents({
          vaultPath: vault,
          fullPath: join(vault, "plan.md/Sub/a.md"),
        }),
      ).rejects.toThrow(new Error("concurrent write in progress"))
    })

    expect(await readdir(vault)).toEqual([])
  })

  it("creates a folder while a note with another name is being written beside it", async () => {
    await withFileLock(join(vault, "Plan.md"), async () => {
      await checkNewNamesAndCreateParents({
        vaultPath: vault,
        fullPath: join(vault, "Plans/a.md"),
      })
    })

    expect(await readdir(vault)).toEqual(["Plans"])
  })

  it("leaves a path whose names all exist alone", async () => {
    await mkdir(join(vault, "Notes"))
    await writeFile(join(vault, "Notes/plan.md"), "plan\n", "utf8")

    await checkNewNamesAndCreateParents({
      vaultPath: vault,
      fullPath: join(vault, "Notes/plan.md"),
    })

    expect(await readdir(vault, { recursive: true })).toEqual(["Notes", "Notes/plan.md"])
  })
})

const DEFAULT_PROTECTED = ["About Me", "Daily Notes"]

describe("a note and a folder of the same name, created at once", () => {
  it.each([
    { label: "first", paths: ["Plan.md", "plan.md/a.md"], statuses: ["fulfilled", "rejected"] },
    { label: "second", paths: ["plan.md/a.md", "Plan.md"], statuses: ["rejected", "fulfilled"] },
  ])("creates only the note when its call comes $label", async ({ paths, statuses }) => {
    const outcomes = await Promise.allSettled(
      paths.map((path) => {
        return writeNote(
          { vaultPath: vault, path, body: "text\n", windowsBindMount: false },
          logger,
        )
      }),
    )

    expect(outcomes.map((outcome) => outcome.status)).toEqual(statuses)
    expect(await readdir(vault, { recursive: true })).toEqual(["Plan.md"])
  })
})

describe("pruneEmptyParents", () => {
  it("keeps an empty folder that a write is about to fill", async () => {
    await mkdir(join(vault, "Projects"))

    const pruned = await withFileLock(join(vault, "Projects/New.md"), () => {
      return pruneEmptyParents({ vaultPath: vault, path: "Projects/Old.md" }, logger)
    })

    expect(pruned).toBe(0)
    expect(await readdir(vault)).toEqual(["Projects"])
  })

  it("keeps an empty folder that a write is about to fill through a new subfolder", async () => {
    await mkdir(join(vault, "Projects/2026"), { recursive: true })

    const pruned = await withFileLock(join(vault, "Projects/2027/New.md"), () => {
      return pruneEmptyParents({ vaultPath: vault, path: "Projects/2026/Old.md" }, logger)
    })

    expect(pruned).toBe(1)
    expect(await readdir(vault, { recursive: true })).toEqual(["Projects"])
  })

  it("removes an empty folder while its own deleted note is still locked", async () => {
    await mkdir(join(vault, "Projects"))

    const pruned = await withFileLock(join(vault, "Projects/Old.md"), () => {
      return pruneEmptyParents({ vaultPath: vault, path: "Projects/Old.md" }, logger)
    })

    expect(pruned).toBe(1)
    expect(await readdir(vault)).toEqual([])
  })

  it("removes an empty folder while a write runs in a folder whose name starts the same", async () => {
    await mkdir(join(vault, "Projects"))
    await mkdir(join(vault, "Projects 2"))

    const pruned = await withFileLock(join(vault, "Projects 2/New.md"), () => {
      return pruneEmptyParents({ vaultPath: vault, path: "Projects/Old.md" }, logger)
    })

    expect(pruned).toBe(1)
    expect(await readdir(vault)).toEqual(["Projects 2"])
  })
})

describe("deleteNote", () => {
  it("deletes an existing file", async () => {
    await writeFile(join(vault, "delete-me.md"), "bye", "utf8")
    await deleteNote(
      {
        vaultPath: vault,
        path: "delete-me.md",
        protectedPaths: DEFAULT_PROTECTED,
        pruneEmptyFolders: false,
        trashOption: "system",
      },
      logger,
    )
    await expect(readFile(join(vault, "delete-me.md"))).rejects.toThrow(/ENOENT/)
  })

  it.each(["About Me/Principles.md", "Daily Notes/2025-01-01.md"])(
    "rejects protected path %s with a message naming no MCP tool",
    async (path) => {
      await expect(
        deleteNote(
          {
            vaultPath: vault,
            path,
            protectedPaths: DEFAULT_PROTECTED,
            pruneEmptyFolders: false,
            trashOption: "system",
          },
          logger,
        ),
      ).rejects.toThrow(new Error(`cannot delete protected path "${path}"`))
    },
  )

  it("rejects custom protected paths", async () => {
    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: "Secrets/keys.md",
          protectedPaths: ["Secrets"],
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot delete protected path "Secrets/keys.md"'))
  })

  it("allows deletion when path is not in protected list", async () => {
    await writeFile(join(vault, "ok.md"), "ok", "utf8")
    await deleteNote(
      {
        vaultPath: vault,
        path: "ok.md",
        protectedPaths: ["Locked"],
        pruneEmptyFolders: false,
        trashOption: "system",
      },
      logger,
    )
    await expect(readFile(join(vault, "ok.md"))).rejects.toThrow(/ENOENT/)
  })

  it("allows deletion in a folder whose name starts with a protected folder's name", async () => {
    await mkdir(join(vault, "Secrets Archive"))
    await writeFile(join(vault, "Secrets Archive/old.md"), "old", "utf8")
    await deleteNote(
      {
        vaultPath: vault,
        path: "Secrets Archive/old.md",
        protectedPaths: ["Secrets"],
        pruneEmptyFolders: false,
        trashOption: "system",
      },
      logger,
    )
    await expect(readFile(join(vault, "Secrets Archive/old.md"))).rejects.toThrow(/ENOENT/)
  })

  it("rejects a non-existent note with a vault-relative note-not-found error", async () => {
    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: "ghost.md",
          protectedPaths: DEFAULT_PROTECTED,
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('note not found: "ghost.md"'))
  })

  it("reports a folder named like a note as not found and leaves it and its contents in place", async () => {
    // Under "system" a folder that passed the existence check would be renamed
    // into .trash/ whole, contents and all.
    await mkdir(join(vault, "Archive.md"))
    await writeFile(join(vault, "Archive.md/kept.md"), "kept", "utf8")

    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: "Archive.md",
          protectedPaths: DEFAULT_PROTECTED,
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('note not found: "Archive.md"'))
    expect(await readFile(join(vault, "Archive.md/kept.md"), "utf8")).toBe("kept")
    await expect(stat(join(vault, ".trash"))).rejects.toThrow(/ENOENT/)
  })

  it("rejects a traversal path that resolves into a protected folder", async () => {
    // "decoy/../About Me/..." does not literally start with "About Me/" but
    // resolves into it — the guard must normalize before the prefix check.
    await mkdir(join(vault, "About Me"), { recursive: true })
    await writeFile(join(vault, "About Me/Principles.md"), "protected", "utf8")

    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: "decoy/../About Me/Principles.md",
          protectedPaths: DEFAULT_PROTECTED,
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot delete protected path "About Me/Principles.md"'))
    // The protected file must survive — the guard prevented its deletion.
    expect(await readFile(join(vault, "About Me/Principles.md"), "utf8")).toBe("protected")
  })

  it("rejects a backslash-separated path that resolves into a protected folder", async () => {
    // A Windows-style separator must not evade the protected-path check — the
    // guard normalizes "\\" to "/" before the prefix comparison.
    await mkdir(join(vault, "About Me"), { recursive: true })
    await writeFile(join(vault, "About Me/Principles.md"), "protected", "utf8")

    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: "About Me\\Principles.md",
          protectedPaths: DEFAULT_PROTECTED,
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot delete protected path "About Me/Principles.md"'))
    expect(await readFile(join(vault, "About Me/Principles.md"), "utf8")).toBe("protected")
  })

  it("rejects an absolute container path into a protected folder", async () => {
    // Absolute inputs are rejected outright — the old bypass route into
    // protected folders never reaches the guard or the filesystem.
    await mkdir(join(vault, "About Me"), { recursive: true })
    await writeFile(join(vault, "About Me/Principles.md"), "protected", "utf8")

    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: `${vault}/About Me/Principles.md`,
          protectedPaths: DEFAULT_PROTECTED,
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(`absolute path blocked: "${vault}/About Me/Principles.md" must be vault-relative`),
    )
    expect(await readFile(join(vault, "About Me/Principles.md"), "utf8")).toBe("protected")
  })

  it("rejects a traversal path that escapes and re-enters the vault into a protected folder", async () => {
    // "../<vault dir>/About Me/..." leaves the root and comes back in under
    // the vault's own directory name — it resolves inside the vault, so the
    // traversal check passes, and only the canonical-form guard catches it.
    await mkdir(join(vault, "About Me"), { recursive: true })
    await writeFile(join(vault, "About Me/Principles.md"), "protected", "utf8")

    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: join("..", basename(vault), "About Me/Principles.md"),
          protectedPaths: DEFAULT_PROTECTED,
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot delete protected path "About Me/Principles.md"'))
    expect(await readFile(join(vault, "About Me/Principles.md"), "utf8")).toBe("protected")
  })

  it("rejects a case-aliased spelling of a protected path", async () => {
    // On a case-insensitive filesystem (macOS/Windows bind mounts)
    // "about me/" names the same folder as "About Me/" — the guard's
    // comparison is case-folded so the alias cannot slip past it.
    await mkdir(join(vault, "About Me"), { recursive: true })
    await writeFile(join(vault, "About Me/Principles.md"), "protected", "utf8")

    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: "about me/Principles.md",
          protectedPaths: DEFAULT_PROTECTED,
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot delete protected path "about me/Principles.md"'))
    expect(await readFile(join(vault, "About Me/Principles.md"), "utf8")).toBe("protected")
  })

  it("protects a folder whose stored name holds a no-break space", async () => {
    // The folder readers return "Journal Log" with a plain space, while a
    // folder created from an earlier setting can hold U+00A0 on disk.
    const storedFolder = "Journal\u00A0Log"
    await mkdir(join(vault, storedFolder), { recursive: true })
    await writeFile(join(vault, storedFolder, "Principles.md"), "protected", "utf8")

    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: `${storedFolder}/Principles.md`,
          protectedPaths: ["Journal Log"],
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ).rejects.toThrow(new Error(`cannot delete protected path "${storedFolder}/Principles.md"`))
    expect(await readFile(join(vault, storedFolder, "Principles.md"), "utf8")).toBe("protected")
  })

  it.each([
    {
      // loadConfig trims "Space End " from the env to "Space End".
      label: "a stored name ending in a space, set without it",
      storedFolder: "Space End ",
      protectedFolder: "Space End",
    },
    {
      // daily-notes.json keeps the spaces in a setting of " Journal ".
      label: "a setting with edge spaces, stored without them",
      storedFolder: "Journal",
      protectedFolder: " Journal ",
    },
    {
      // daily-notes.json keeps " /Journal"; the folder stored under that
      // spelling (a "Journal" inside a folder named " ") stays protected.
      label: "a whitespace-only name before it, set and stored the same",
      storedFolder: " /Journal",
      protectedFolder: " /Journal",
    },
  ])("protects a folder when $label", async ({ storedFolder, protectedFolder }) => {
    await mkdir(join(vault, storedFolder), { recursive: true })
    await writeFile(join(vault, storedFolder, "keep.md"), "protected", "utf8")

    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: `${storedFolder}/keep.md`,
          protectedPaths: [protectedFolder],
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ).rejects.toThrow(new Error(`cannot delete protected path "${storedFolder}/keep.md"`))
    expect(await readFile(join(vault, storedFolder, "keep.md"), "utf8")).toBe("protected")
  })

  describe("empty-folder prune", () => {
    const folderExists = (path: string): Promise<boolean> => entryExists(join(vault, path))

    const deleteWithPrune = (path: string) => {
      return deleteNote(
        {
          vaultPath: vault,
          path,
          protectedPaths: DEFAULT_PROTECTED,
          pruneEmptyFolders: true,
          trashOption: "system",
        },
        logger,
      )
    }

    it("leaves the parent folder in place when prune is off (Obsidian default)", async () => {
      await mkdir(join(vault, "Folder"))
      await writeFile(join(vault, "Folder/only.md"), "body", "utf8")

      const pruned = await deleteNote(
        {
          vaultPath: vault,
          path: "Folder/only.md",
          protectedPaths: DEFAULT_PROTECTED,
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      )

      expect(await folderExists("Folder")).toBe(true)
      expect(await folderExists("Folder/only.md")).toBe(false)
      expect(pruned.prunedFolderCount).toBe(0)
    })

    it("removes the now-empty parent folder when prune is enabled", async () => {
      await mkdir(join(vault, "Folder"))
      await writeFile(join(vault, "Folder/only.md"), "body", "utf8")

      const pruned = await deleteWithPrune("Folder/only.md")

      expect(await folderExists("Folder")).toBe(false)
      expect(pruned.prunedFolderCount).toBe(1)
    })

    it("walks up removing multiple empty parents when prune is enabled", async () => {
      await mkdir(join(vault, "A/B/C"), { recursive: true })
      await writeFile(join(vault, "A/B/C/note.md"), "body", "utf8")

      const pruned = await deleteWithPrune("A/B/C/note.md")

      expect(await folderExists("A/B/C")).toBe(false)
      expect(await folderExists("A/B")).toBe(false)
      expect(await folderExists("A")).toBe(false)
      expect(pruned.prunedFolderCount).toBe(3)
    })

    it("stops at the first non-empty parent", async () => {
      await mkdir(join(vault, "A/B"), { recursive: true })
      await writeFile(join(vault, "A/keep.md"), "keep", "utf8")
      await writeFile(join(vault, "A/B/note.md"), "body", "utf8")

      const pruned = await deleteWithPrune("A/B/note.md")

      expect(await folderExists("A/B")).toBe(false)
      expect(await folderExists("A")).toBe(true)
      expect(await folderExists("A/keep.md")).toBe(true)
      expect(pruned.prunedFolderCount).toBe(1)
    })

    it("never removes the vault root", async () => {
      await writeFile(join(vault, "root-note.md"), "body", "utf8")

      const pruned = await deleteWithPrune("root-note.md")

      expect(await folderExists("root-note.md")).toBe(false)
      expect(await folderExists("")).toBe(true)
      expect(pruned.prunedFolderCount).toBe(0)
    })

    it("leaves a folder that still contains a hidden file", async () => {
      await mkdir(join(vault, "Folder"))
      await writeFile(join(vault, "Folder/note.md"), "body", "utf8")
      await writeFile(join(vault, "Folder/.DS_Store"), "junk", "utf8")

      const pruned = await deleteWithPrune("Folder/note.md")

      // The note must actually be gone, so the folder survives only because of
      // the hidden file — not because the delete silently no-op'd.
      expect(await folderExists("Folder/note.md")).toBe(false)
      expect(await folderExists("Folder")).toBe(true)
      expect(await folderExists("Folder/.DS_Store")).toBe(true)
      expect(pruned.prunedFolderCount).toBe(0)
    })

    it("logs a warning and returns 0 without throwing when a folder cannot be removed", async () => {
      // A plain file where a parent folder is expected makes readdir throw
      // ENOTDIR — a real filesystem failure (no mocking), exercising the catch.
      await writeFile(join(vault, "NotADir"), "i am a file", "utf8")
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())

      const pruned = await pruneEmptyParents({ vaultPath: vault, path: "NotADir/note.md" }, logger)

      expect(pruned).toBe(0)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith("could not remove empty folder", {
        folder: "NotADir",
        error: `[Error]: ENOTDIR: not a directory, scandir '${join(vault, "NotADir")}'`,
      })
    })
  })
})

describe("isProtectedPath", () => {
  // The check folds more than letter case. Each extra fold may only widen what
  // it protects, so every path a case-folded prefix match protects must stay
  // protected; a fold that narrows the check fails here.
  it("protects every path that a case-folded prefix match protects", () => {
    const folders = [
      "About Me",
      "Journal",
      "Area/Journal",
      " Journal ",
      "Journal/ ",
      " /Journal",
      "Space End ",
      "Journal Log",
      " ",
      ".",
    ]
    const paths = [
      "About Me/x.md",
      "about me/x.md",
      "About Me/ ",
      "About Me/\u00A0",
      "About Me/ /x.md",
      "Journal/x.md",
      "Journal/ ",
      " /Journal/x.md",
      "Area/Journal/x.md",
      " Journal /x.md",
      "Space End /x.md",
      "Journal Log/ ",
      " /x.md",
      "Other/x.md",
    ]
    const isPrefixMatch = (folder: string, path: string): boolean => {
      return caseFoldPath(path).startsWith(caseFoldPath(`${folder}/`))
    }

    const narrowed = folders.flatMap((folder) => {
      const missedPaths = paths.filter((path) => {
        return isPrefixMatch(folder, path) && !isProtectedPath({ path, protectedPaths: [folder] })
      })
      return missedPaths.map((path) => `${folder} -> ${path}`)
    })

    expect(narrowed).toEqual([])
  })

  // Each path's first name trims to its entry's first name, so these fail when
  // the vault-root check runs on trimmed names or is removed.
  it.each([
    { label: "an empty vault-root entry", protectedFolder: "", path: " /x.md" },
    { label: "a dot vault-root entry", protectedFolder: ".", path: " ./x.md" },
    {
      label: "an entry above the vault root",
      protectedFolder: "../Journal",
      path: " ../Journal/x.md",
    },
  ])("protects nothing for $label", ({ protectedFolder, path }) => {
    expect(isProtectedPath({ path, protectedPaths: [protectedFolder] })).toBe(false)
  })

  it('protects the folder a setting written as " ../Journal" names', () => {
    expect(isProtectedPath({ path: " ../Journal/x.md", protectedPaths: [" ../Journal"] })).toBe(
      true,
    )
  })

  it("protects only whitespace-named folders for an entry of whitespace-only names", () => {
    // daily-notes.json keeps a folder setting of " ". Trimmed, the entry has
    // no names left, and an entry with no names must not match every path.
    const paths = [" /x.md", "Other/x.md", "x.md"]

    const protectedResults = paths.map((path) => isProtectedPath({ path, protectedPaths: [" "] }))

    expect(protectedResults).toEqual([true, false, false])
  })

  it.each([
    ...LOOK_ALIKE_FOLDER_NAMES,
    {
      label: "an invisible character and a space at its start",
      name: "Team Notes",
      lookAlike: "\u200B Team Notes",
    },
    { label: "a tab after the dot at its end", name: "Team Notes.", lookAlike: "Team Notes.\t" },
  ])("protects a folder whose name differs only in $label", ({ name, lookAlike }) => {
    const protectedResults = [
      isProtectedPath({ path: `${lookAlike}/x.md`, protectedPaths: [name] }),
      isProtectedPath({ path: `${name}/x.md`, protectedPaths: [lookAlike] }),
    ]

    expect(protectedResults).toEqual([true, true])
  })

  it("leaves a file named like a protected folder unprotected", () => {
    // A case-sensitive filesystem can hold a file "journal" beside the
    // protected folder "Journal"; only paths below the folder are protected.
    const paths = ["journal", "Journal/x.md"]

    const protectedResults = paths.map((path) => {
      return isProtectedPath({ path, protectedPaths: ["Journal"] })
    })

    expect(protectedResults).toEqual([false, true])
  })
})

describe("isInsideProtectedFolderEntry", () => {
  /** Writes `About Me/keep.md` and `Open/x.md`, with "About Me" protected. */
  const createProtectedFixtures = async (): Promise<void> => {
    await mkdir(join(vault, "About Me"), { recursive: true })
    await writeFile(join(vault, "About Me", "keep.md"), "keep", "utf8")
    await mkdir(join(vault, "Open"), { recursive: true })
    await writeFile(join(vault, "Open", "x.md"), "x", "utf8")
  }

  const isInsideAboutMe = async (relativePath: string): Promise<boolean> => {
    const storedPath = await readStoredPath({
      rootPath: vault,
      fullPath: join(vault, relativePath),
    })
    return isInsideProtectedFolderEntry({
      vaultPath: vault,
      storedPath,
      protectedPaths: ["About Me"],
    })
  }

  it("matches a path through an unlisted alias of a protected folder", async () => {
    await createProtectedFixtures()
    stubLstatAliases(new Map([[join(vault, "alias-of-about-me"), join(vault, "About Me")]]))

    expect(await isInsideAboutMe("alias-of-about-me/keep.md")).toBe(true)
  })

  it("matches an alias of a protected folder whose setting ends in a whitespace-only name", async () => {
    await createProtectedFixtures()
    stubLstatAliases(new Map([[join(vault, "alias-of-about-me"), join(vault, "About Me")]]))
    const storedPath = await readStoredPath({
      rootPath: vault,
      fullPath: join(vault, "alias-of-about-me", "keep.md"),
    })

    const isProtected = await isInsideProtectedFolderEntry({
      vaultPath: vault,
      storedPath,
      protectedPaths: ["About Me/ "],
    })

    expect(isProtected).toBe(true)
  })

  it("does not match the vault's own folder through a setting whose first name trims to a step in place", async () => {
    await createProtectedFixtures()
    const storedPath = await readStoredPath({
      rootPath: vault,
      fullPath: join(vault, "About Me", "keep.md"),
    })
    // isProtectedPath protects only the About Me inside a folder named " ."
    // for this setting, so the lookup keeps that name as written. The plain
    // setting shows the same path matches.
    const settings = [[" ./About Me"], ["About Me"]]

    const protectedResults = await Promise.all(
      settings.map((protectedPaths) => {
        return isInsideProtectedFolderEntry({ vaultPath: vault, storedPath, protectedPaths })
      }),
    )

    expect(protectedResults).toEqual([false, true])
  })

  // For each setting, isProtectedPath protects only the Journal inside a
  // whitespace-padded folder in Archive. The plain setting shows the same path
  // matches.
  it.each([
    { label: "a step up", setting: "Archive/ ../Journal", unrelatedFolder: "Journal" },
    { label: "a step in place", setting: "Archive/ ./Journal", unrelatedFolder: "Archive/Journal" },
  ])(
    "does not match an unrelated folder through a setting name that trims to $label",
    async ({ setting, unrelatedFolder }) => {
      await mkdir(join(vault, unrelatedFolder), { recursive: true })
      await writeFile(join(vault, unrelatedFolder, "plan.md"), "plan", "utf8")
      const storedPath = await readStoredPath({
        rootPath: vault,
        fullPath: join(vault, unrelatedFolder, "plan.md"),
      })
      const settings = [[setting], [unrelatedFolder]]

      const protectedResults = await Promise.all(
        settings.map((protectedPaths) => {
          return isInsideProtectedFolderEntry({ vaultPath: vault, storedPath, protectedPaths })
        }),
      )

      expect(protectedResults).toEqual([false, true])
    },
  )

  it("matches an alias of a protected folder whose setting has a name that trims to a step up", async () => {
    await mkdir(join(vault, "Archive", " ..", "Journal"), { recursive: true })
    await mkdir(join(vault, "alias-of-journal"), { recursive: true })
    await writeFile(join(vault, "alias-of-journal", "plan.md"), "plan", "utf8")
    stubLstatAliases(
      new Map([[join(vault, "alias-of-journal"), join(vault, "Archive", " ..", "Journal")]]),
    )
    const storedPath = await readStoredPath({
      rootPath: vault,
      fullPath: join(vault, "alias-of-journal", "plan.md"),
    })

    const isProtected = await isInsideProtectedFolderEntry({
      vaultPath: vault,
      storedPath,
      protectedPaths: ["Archive/ ../Journal"],
    })

    expect(isProtected).toBe(true)
  })

  it("matches an alias of a protected folder whose setting mixes a step name with a padded name", async () => {
    await mkdir(join(vault, "Archive", " ..", "Journal", "Sub"), { recursive: true })
    await mkdir(join(vault, "alias-of-sub"), { recursive: true })
    await writeFile(join(vault, "alias-of-sub", "plan.md"), "plan", "utf8")
    stubLstatAliases(
      new Map([[join(vault, "alias-of-sub"), join(vault, "Archive", " ..", "Journal", "Sub")]]),
    )
    const storedPath = await readStoredPath({
      rootPath: vault,
      fullPath: join(vault, "alias-of-sub", "plan.md"),
    })

    const isProtected = await isInsideProtectedFolderEntry({
      vaultPath: vault,
      storedPath,
      protectedPaths: ["Archive/ ../Journal /Sub"],
    })

    expect(isProtected).toBe(true)
  })

  it("matches an alias of a protected folder stored under a name only the name check matches to its setting", async () => {
    // isProtectedPath reads a no-break space as a plain one, but no lookup of
    // "About Me" opens this folder.
    await mkdir(join(vault, "About\u00a0Me"), { recursive: true })
    await writeFile(join(vault, "About\u00a0Me", "keep.md"), "keep", "utf8")
    stubLstatAliases(new Map([[join(vault, "alias-of-about-me"), join(vault, "About\u00a0Me")]]))

    expect(await isInsideAboutMe("alias-of-about-me/keep.md")).toBe(true)
  })

  it("does not match a path in a folder that is not protected", async () => {
    await createProtectedFixtures()

    expect(await isInsideAboutMe("Open/x.md")).toBe(false)
  })

  it("does not match a protected folder named as the path's final segment", async () => {
    await createProtectedFixtures()

    expect(await isInsideAboutMe("About Me")).toBe(false)
  })

  it("matches no folder on a mount that reports inode 0", async () => {
    await createProtectedFixtures()
    stubZeroInodes()

    expect(await isInsideAboutMe("Open/x.md")).toBe(false)
  })
})

describe("deleteAsset", () => {
  const deleteWith = (path: string, options: { pruneEmptyFolders?: boolean } = {}) => {
    return deleteAsset(
      {
        vaultPath: vault,
        path,
        protectedPaths: DEFAULT_PROTECTED,
        pruneEmptyFolders: options.pruneEmptyFolders ?? false,
        trashOption: "none",
      },
      logger,
    )
  }

  it.each([
    { label: "an image", path: "media/photo.png" },
    { label: "a PDF", path: "papers/paper.pdf" },
    { label: "a canvas", path: "Boards/board.canvas" },
    { label: "a Base", path: "Bases/books.base" },
    { label: "a text file", path: "exports/data.txt" },
    { label: "an extensionless file", path: "scripts/Makefile" },
  ])("deletes $label for good under the none setting", async ({ path }) => {
    // The delete reads no content, so any bytes serve for every kind.
    await mkdir(join(vault, path, ".."), { recursive: true })
    await writeFile(join(vault, path), Buffer.from([0x00, 0xff, 0x10]))

    const result = await deleteWith(path)

    expect(result).toEqual({ prunedFolderCount: 0 })
    await expect(stat(join(vault, path))).rejects.toThrow(/ENOENT/)
  })

  it('moves the file to .trash/ under the "system" setting and records the landed path', async () => {
    await mkdir(join(vault, ".trash"), { recursive: true })
    await writeFile(join(vault, ".trash", "photo.png"), "older copy", "utf8")
    await writeFile(join(vault, "photo.png"), "fresh", "utf8")
    const recordTrashEntry = vi.fn()

    const result = await deleteAsset(
      {
        vaultPath: vault,
        path: "photo.png",
        protectedPaths: DEFAULT_PROTECTED,
        pruneEmptyFolders: false,
        trashOption: "system",
        recordTrashEntry,
      },
      logger,
    )

    // The collision suffix goes before the extension, as Obsidian names it.
    expect(result).toEqual({ prunedFolderCount: 0, trashLocation: ".trash/photo 1.png" })
    expect(await readFile(join(vault, ".trash", "photo 1.png"), "utf8")).toBe("fresh")
    const landedStats = await lstat(join(vault, ".trash", "photo 1.png"), { bigint: true })
    expect(recordTrashEntry).toHaveBeenCalledTimes(1)
    expect(recordTrashEntry).toHaveBeenCalledWith({
      trashPath: ".trash/photo 1.png",
      fileIdentity: `${landedStats.ino}:${landedStats.size}:${landedStats.mtimeNs}`,
    })
  })

  it.each([
    { label: "as written", path: "Scratch/owned.md" },
    { label: "in upper case", path: "Scratch/Owned.MD" },
    { label: "with a trailing backslash", path: "Scratch/owned.md\\" },
    { label: "with a trailing slash", path: "Scratch/owned.md/" },
    { label: "with a trailing dot segment", path: "Scratch/owned.md/." },
  ])("refuses a note spelled $label and leaves it in place", async ({ path }) => {
    // Every spelling canonicalizes to the note's path, and on a
    // case-insensitive mount the upper-case one opens the same note. A check on
    // the input as sent would let the backslash spelling through, because
    // resolveSafePath leaves backslashes alone and only the canonical form
    // turns it into "/".
    await mkdir(join(vault, "Scratch"), { recursive: true })
    await writeFile(join(vault, "Scratch/owned.md"), "keep", "utf8")

    await expect(deleteWith(path)).rejects.toThrow(
      new Error(`not a file: "${path}" is a markdown note`),
    )
    expect(await readFile(join(vault, "Scratch/owned.md"), "utf8")).toBe("keep")
  })

  it("deletes a file whose upper-case extension is not .MD", async () => {
    // Pins that the refusal keys on the markdown extension, not on letter case.
    await mkdir(join(vault, "Scratch"), { recursive: true })
    await writeFile(join(vault, "Scratch/owned.TXT"), "text", "utf8")

    const result = await deleteWith("Scratch/owned.TXT")

    expect(result).toEqual({ prunedFolderCount: 0 })
    await expect(stat(join(vault, "Scratch/owned.TXT"))).rejects.toThrow(/ENOENT/)
  })

  it.each([
    { label: "as written", path: "About Me/avatar.png", quotedPath: "About Me/avatar.png" },
    {
      label: "through a traversal segment",
      path: "decoy/../About Me/avatar.png",
      quotedPath: "About Me/avatar.png",
    },
    {
      label: "with a backslash separator",
      path: "About Me\\avatar.png",
      quotedPath: "About Me/avatar.png",
    },
  ])("refuses a file under a protected folder $label", async ({ path, quotedPath }) => {
    await mkdir(join(vault, "About Me"), { recursive: true })
    await writeFile(join(vault, "About Me/avatar.png"), "protected", "utf8")

    await expect(deleteWith(path)).rejects.toThrow(
      new Error(`cannot delete protected path "${quotedPath}"`),
    )
    expect(await readFile(join(vault, "About Me/avatar.png"), "utf8")).toBe("protected")
  })

  it("reports a missing file as not found, in the read side's words", async () => {
    await expect(deleteWith("media/ghost.png")).rejects.toThrow(
      new Error('file not found: "media/ghost.png"'),
    )
  })

  it("reports a folder as not found and leaves it and its contents in place", async () => {
    await mkdir(join(vault, "media"), { recursive: true })
    await writeFile(join(vault, "media/kept.png"), "kept", "utf8")

    await expect(deleteWith("media")).rejects.toThrow(new Error('file not found: "media"'))
    expect(await readFile(join(vault, "media/kept.png"), "utf8")).toBe("kept")
  })

  it("reports a broken symlink as not found", async () => {
    await symlink(join(vault, "nowhere.png"), join(vault, "dangling.png"))

    await expect(deleteWith("dangling.png")).rejects.toThrow(
      new Error('file not found: "dangling.png"'),
    )
    expect((await lstat(join(vault, "dangling.png"))).isSymbolicLink()).toBe(true)
  })

  it("prunes the parent folders the delete empties when asked", async () => {
    await mkdir(join(vault, "A/B"), { recursive: true })
    await writeFile(join(vault, "A/B/only.png"), "bytes", "utf8")

    const result = await deleteWith("A/B/only.png", { pruneEmptyFolders: true })

    expect(result).toEqual({ prunedFolderCount: 2 })
    await expect(stat(join(vault, "A"))).rejects.toThrow(/ENOENT/)
  })

  it("refuses a second delete while the first holds the file's lock", async () => {
    await writeFile(join(vault, "busy.png"), "bytes", "utf8")
    const fullPath = join(vault, "busy.png")

    await withFileLock(fullPath, async () => {
      await expect(deleteWith("busy.png")).rejects.toThrow(
        new Error("concurrent write in progress"),
      )
    })
    expect(await readFile(fullPath, "utf8")).toBe("bytes")
  })

  it("logs the delete as a file, with the trash option", async () => {
    await writeFile(join(vault, "logged.png"), "bytes", "utf8")
    const infoSpy = vi.spyOn(logger, "info")
    onTestFinished(() => infoSpy.mockRestore())

    await deleteWith("logged.png")

    expect(infoSpy).toHaveBeenCalledWith("deleted file", {
      path: "logged.png",
      trashOption: "none",
      prunedFolderCount: 0,
    })
  })
})

describe("readTrashFileState", () => {
  /** A whole-second timestamp, so every file set to it has the same mtimeNs. */
  const FIXED_EPOCH_SECONDS = 1_700_000_000

  /** Linux stamps inode times from a clock that advances once per scheduler
   *  tick (up to 10 ms), so two changes inside one tick share a change time.
   *  Waiting past a tick makes the next change land a new one. */
  const waitPastTimestampTick = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }

  it("reads the link's own inode number, size, modification time and change time", async () => {
    await writeFile(join(vault, "target.md"), "a longer target body", "utf8")
    await symlink(join(vault, "target.md"), join(vault, "link.md"))
    const linkStats = await lstat(join(vault, "link.md"), { bigint: true })
    const targetStats = await lstat(join(vault, "target.md"), { bigint: true })
    // The link and its target differ in inode and size, so reading through
    // the link would change the expected identity.
    expect(linkStats.ino).not.toBe(targetStats.ino)

    const linkState = await readTrashFileState(join(vault, "link.md"))

    expect(linkState).toEqual({
      identity: `${linkStats.ino}:${linkStats.size}:${linkStats.mtimeNs}`,
      changeTimeNs: linkStats.ctimeNs,
    })
  })

  it("stays the same when the file is only read", async () => {
    const notePath = join(vault, "read-only.md")
    await writeFile(notePath, "content", "utf8")
    const stateBeforeRead = await readTrashFileState(notePath)
    await waitPastTimestampTick()

    await readFile(notePath, "utf8")

    expect(await readTrashFileState(notePath)).toEqual(stateBeforeRead)
  })

  it("keeps the identity but moves the change time when the file is renamed out of .trash/ and back", async () => {
    // A trashed note restored by hand and trashed again keeps its inode, size
    // and modification time; only the change time records the two renames.
    await mkdir(join(vault, ".trash"), { recursive: true })
    await writeFile(join(vault, ".trash", "restored.md"), "content", "utf8")
    const stateWhenTrashed = await readTrashFileState(join(vault, ".trash", "restored.md"))
    await waitPastTimestampTick()

    await rename(join(vault, ".trash", "restored.md"), join(vault, "restored.md"))
    await rename(join(vault, "restored.md"), join(vault, ".trash", "restored.md"))

    const stateWhenRetrashed = await readTrashFileState(join(vault, ".trash", "restored.md"))
    expect(stateWhenRetrashed.identity).toBe(stateWhenTrashed.identity)
    expect(stateWhenRetrashed.changeTimeNs).toBeGreaterThan(stateWhenTrashed.changeTimeNs)
  })

  it("keeps the identity but moves the change time when only the file's attributes change", async () => {
    const notePath = join(vault, "chmodded.md")
    await writeFile(notePath, "content", "utf8")
    const originalState = await readTrashFileState(notePath)
    await waitPastTimestampTick()

    await chmod(notePath, 0o600)

    const chmoddedState = await readTrashFileState(notePath)
    expect(chmoddedState.identity).toBe(originalState.identity)
    expect(chmoddedState.changeTimeNs).toBeGreaterThan(originalState.changeTimeNs)
  })

  it("differs by inode number for another file with the same size and modification time", async () => {
    await writeFile(join(vault, "first.md"), "same", "utf8")
    await writeFile(join(vault, "second.md"), "same", "utf8")
    await utimes(join(vault, "first.md"), FIXED_EPOCH_SECONDS, FIXED_EPOCH_SECONDS)
    await utimes(join(vault, "second.md"), FIXED_EPOCH_SECONDS, FIXED_EPOCH_SECONDS)
    const firstStats = await lstat(join(vault, "first.md"), { bigint: true })
    const secondStats = await lstat(join(vault, "second.md"), { bigint: true })
    // Same size and modification time, so the inode number is the only field
    // left to tell the two files apart.
    expect([secondStats.size, secondStats.mtimeNs]).toEqual([firstStats.size, firstStats.mtimeNs])

    const firstState = await readTrashFileState(join(vault, "first.md"))
    const secondState = await readTrashFileState(join(vault, "second.md"))

    expect(secondState.identity).not.toBe(firstState.identity)
  })

  it("differs by modification time after the file is rewritten in place at the same size", async () => {
    const notePath = join(vault, "rewritten.md")
    await writeFile(notePath, "aaaa", "utf8")
    await utimes(notePath, FIXED_EPOCH_SECONDS, FIXED_EPOCH_SECONDS)
    const originalStats = await lstat(notePath, { bigint: true })
    const originalState = await readTrashFileState(notePath)

    await writeFile(notePath, "bbbb", "utf8")
    await utimes(notePath, FIXED_EPOCH_SECONDS + 60, FIXED_EPOCH_SECONDS + 60)

    // Same inode and size; the rewrite moved the modification time.
    const rewrittenStats = await lstat(notePath, { bigint: true })
    expect([rewrittenStats.ino, rewrittenStats.size]).toEqual([
      originalStats.ino,
      originalStats.size,
    ])
    const rewrittenState = await readTrashFileState(notePath)
    expect(rewrittenState.identity).not.toBe(originalState.identity)
  })

  it("differs by size after the file grows, even with its modification time restored", async () => {
    const notePath = join(vault, "resized.md")
    await writeFile(notePath, "short", "utf8")
    await utimes(notePath, FIXED_EPOCH_SECONDS, FIXED_EPOCH_SECONDS)
    const originalStats = await lstat(notePath, { bigint: true })
    const originalState = await readTrashFileState(notePath)

    await writeFile(notePath, "much longer content", "utf8")
    await utimes(notePath, FIXED_EPOCH_SECONDS, FIXED_EPOCH_SECONDS)

    const resizedStats = await lstat(notePath, { bigint: true })
    expect([resizedStats.ino, resizedStats.mtimeNs]).toEqual([
      originalStats.ino,
      originalStats.mtimeNs,
    ])
    const resizedState = await readTrashFileState(notePath)
    expect(resizedState.identity).not.toBe(originalState.identity)
  })

  it("rejects with lstat's ENOENT when nothing is at the path", async () => {
    // The sweep reads the error code to tell a missing file from a failed read.
    const absentPath = join(vault, "absent.md")

    await expect(readTrashFileState(absentPath)).rejects.toEqual(
      nodeFsError({
        message: `ENOENT: no such file or directory, lstat '${absentPath}'`,
        errno: -2,
        code: "ENOENT",
        syscall: "lstat",
        path: absentPath,
      }),
    )
  })
})

describe("deleteNote — trash behavior", () => {
  it('moves the note to .trash/ when trashOption is "local"', async () => {
    await writeFile(join(vault, "trash-me.md"), "content", "utf8")

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "trash-me.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "local",
      },
      logger,
    )

    expect(result.trashLocation).toBe(".trash/trash-me.md")
    const trashedContent = await readFile(join(vault, ".trash", "trash-me.md"), "utf8")
    expect(trashedContent).toBe("content")
    await expect(stat(join(vault, "trash-me.md"))).rejects.toThrow(/ENOENT/)
  })

  it("trashes a note named by a re-entrant traversal path at the canonical trash location", async () => {
    // The trash path is built from the vault-relative form — before the guard
    // canonicalized it, an aliased input baked its alias segments into the
    // ".trash/…" layout.
    await mkdir(join(vault, "Notes"), { recursive: true })
    await writeFile(join(vault, "Notes", "x.md"), "content", "utf8")

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: join("..", basename(vault), "Notes/x.md"),
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "local",
      },
      logger,
    )

    expect(result.trashLocation).toBe(".trash/Notes/x.md")
    const trashedContent = await readFile(join(vault, ".trash", "Notes", "x.md"), "utf8")
    expect(trashedContent).toBe("content")
    await expect(stat(join(vault, "Notes", "x.md"))).rejects.toThrow(/ENOENT/)
  })

  it("creates .trash/ subdirectories matching the source path", async () => {
    await mkdir(join(vault, "Projects"), { recursive: true })
    await writeFile(join(vault, "Projects", "deep.md"), "nested", "utf8")

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "Projects/deep.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "local",
      },
      logger,
    )

    expect(result.trashLocation).toBe(".trash/Projects/deep.md")
    const trashedContent = await readFile(join(vault, ".trash", "Projects", "deep.md"), "utf8")
    expect(trashedContent).toBe("nested")
  })

  it("appends a numeric suffix on name collision", async () => {
    await mkdir(join(vault, ".trash"), { recursive: true })
    await writeFile(join(vault, ".trash", "dup.md"), "first", "utf8")
    await writeFile(join(vault, "dup.md"), "second", "utf8")

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "dup.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "local",
      },
      logger,
    )

    expect(result.trashLocation).toBe(".trash/dup 1.md")
    const trashedContent = await readFile(join(vault, ".trash", "dup 1.md"), "utf8")
    expect(trashedContent).toBe("second")
  })

  it("skips past multiple collisions to find a free suffix", async () => {
    await mkdir(join(vault, ".trash"), { recursive: true })
    await writeFile(join(vault, ".trash", "multi.md"), "v0", "utf8")
    await writeFile(join(vault, ".trash", "multi 1.md"), "v1", "utf8")
    await writeFile(join(vault, ".trash", "multi 2.md"), "v2", "utf8")
    await writeFile(join(vault, "multi.md"), "current", "utf8")

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "multi.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "local",
      },
      logger,
    )

    expect(result.trashLocation).toBe(".trash/multi 3.md")
  })

  it('moves the note to .trash/ when trashOption is "system"', async () => {
    // "system" is Obsidian's default and what an absent setting reads as —
    // inside a container it maps to Obsidian's own .trash/ fallback.
    await writeFile(join(vault, "sys.md"), "kept", "utf8")

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "sys.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "system",
      },
      logger,
    )

    expect(result.trashLocation).toBe(".trash/sys.md")
    const trashedContent = await readFile(join(vault, ".trash", "sys.md"), "utf8")
    expect(trashedContent).toBe("kept")
    await expect(stat(join(vault, "sys.md"))).rejects.toThrow(/ENOENT/)
  })

  it("reports the landed trash path and the landed file's identity to recordTrashEntry exactly once, suffixes included", async () => {
    // The recorded path must be where the file actually landed — a collision
    // shifts it to a suffixed name, and recording the original would make the
    // retention sweep act on someone else's trash copy. The identity must
    // describe that landed file, or the sweep would never match it.
    await mkdir(join(vault, ".trash"), { recursive: true })
    await writeFile(join(vault, ".trash", "rec.md"), "older copy", "utf8")
    await writeFile(join(vault, "rec.md"), "fresh", "utf8")
    const recordTrashEntry = vi.fn()

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "rec.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "system",
        recordTrashEntry,
      },
      logger,
    )

    expect(result.trashLocation).toBe(".trash/rec 1.md")
    const landedStats = await lstat(join(vault, ".trash", "rec 1.md"), { bigint: true })
    expect(recordTrashEntry).toHaveBeenCalledTimes(1)
    expect(recordTrashEntry).toHaveBeenCalledWith({
      trashPath: ".trash/rec 1.md",
      fileIdentity: `${landedStats.ino}:${landedStats.size}:${landedStats.mtimeNs}`,
    })
  })

  it("contains a failed identity read — warns, clears the stale row, and the delete still succeeds", async () => {
    // The identity is read after the rename, so its failure must take the same
    // fail-open path as a failed row write, never the claim cleanup that
    // would delete the moved note.
    await writeFile(join(vault, "noident.md"), "survives", "utf8")
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    const recordTrashEntry = vi.fn()
    const clearStaleTrashEntry = vi.fn()
    // Only the identity read on the landed file fails; the path walk before
    // the delete reads the note's own path.
    const landedPath = join(vault, ".trash", "noident.md")
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(lstat).mockImplementation(async (path, options) => {
      if (String(path) === landedPath) throw new Error("EIO: injected lstat failure")
      return actualFs.lstat(path, options)
    })
    onTestFinished(() => vi.mocked(lstat).mockRestore())

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "noident.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "system",
        recordTrashEntry,
        clearStaleTrashEntry,
      },
      logger,
    )

    expect(result.trashLocation).toBe(".trash/noident.md")
    const trashedContent = await readFile(join(vault, ".trash", "noident.md"), "utf8")
    expect(trashedContent).toBe("survives")
    expect(recordTrashEntry).not.toHaveBeenCalled()
    expect(clearStaleTrashEntry).toHaveBeenCalledTimes(1)
    expect(clearStaleTrashEntry).toHaveBeenCalledWith(".trash/noident.md")
    expect(warnSpy).toHaveBeenCalledWith("failed to record trash entry", {
      path: ".trash/noident.md",
      error: "[Error]: EIO: injected lstat failure",
    })
  })

  it("contains a throwing recordTrashEntry — warns, and the delete still succeeds with the note intact in .trash/", async () => {
    // The rename has already happened when recording runs, so a throw must
    // not reach the claim cleanup, which would delete the moved note itself.
    // An unrecorded entry is never swept.
    await writeFile(join(vault, "unrec.md"), "survives", "utf8")
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    const recordTrashEntry = vi.fn(() => {
      throw new Error("db unavailable")
    })

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "unrec.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "system",
        recordTrashEntry,
      },
      logger,
    )

    expect(result.trashLocation).toBe(".trash/unrec.md")
    const trashedContent = await readFile(join(vault, ".trash", "unrec.md"), "utf8")
    expect(trashedContent).toBe("survives")
    expect(recordTrashEntry).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith("failed to record trash entry", {
      path: ".trash/unrec.md",
      error: "[Error]: db unavailable",
    })
  })

  it("an unrecorded move reports the landed path to clearStaleTrashEntry", async () => {
    // A "local" (keep-forever) delete can land at a path a swept-or-emptied
    // system entry once occupied; clearing that stale row is what stops the
    // next sweep from unlinking the keep-forever copy.
    await writeFile(join(vault, "keep.md"), "keep forever", "utf8")
    const clearStaleTrashEntry = vi.fn()

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "keep.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "local",
        clearStaleTrashEntry,
      },
      logger,
    )

    expect(result.trashLocation).toBe(".trash/keep.md")
    expect(clearStaleTrashEntry).toHaveBeenCalledTimes(1)
    expect(clearStaleTrashEntry).toHaveBeenCalledWith(".trash/keep.md")
  })

  it("a recorded move never invokes clearStaleTrashEntry", async () => {
    // Recording replaces any stale row under the same key, so a second
    // clear would be a redundant write.
    await writeFile(join(vault, "rec-only.md"), "recorded", "utf8")
    const recordTrashEntry = vi.fn()
    const clearStaleTrashEntry = vi.fn()

    await deleteNote(
      {
        vaultPath: vault,
        path: "rec-only.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "system",
        recordTrashEntry,
        clearStaleTrashEntry,
      },
      logger,
    )

    expect(recordTrashEntry).toHaveBeenCalledTimes(1)
    expect(clearStaleTrashEntry).not.toHaveBeenCalled()
  })

  it("a throwing recordTrashEntry still clears the stale row for the landed path", async () => {
    // A failed record leaves any stale row in place — without the fallback
    // clear, the next sweep would unlink the just-trashed copy.
    await writeFile(join(vault, "fallback.md"), "fresh", "utf8")
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    const recordTrashEntry = vi.fn(() => {
      throw new Error("db unavailable")
    })
    const clearStaleTrashEntry = vi.fn()

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "fallback.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "system",
        recordTrashEntry,
        clearStaleTrashEntry,
      },
      logger,
    )

    expect(result.trashLocation).toBe(".trash/fallback.md")
    expect(clearStaleTrashEntry).toHaveBeenCalledTimes(1)
    expect(clearStaleTrashEntry).toHaveBeenCalledWith(".trash/fallback.md")
    expect(warnSpy).toHaveBeenCalledWith("failed to record trash entry", {
      path: ".trash/fallback.md",
      error: "[Error]: db unavailable",
    })
  })

  it('permanently deletes when trashOption is "none"', async () => {
    await writeFile(join(vault, "perm-none.md"), "gone", "utf8")

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "perm-none.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "none",
      },
      logger,
    )

    expect(result.trashLocation).toBeUndefined()
    await expect(stat(join(vault, "perm-none.md"))).rejects.toThrow(/ENOENT/)
  })

  it("prunes empty source parents after a trash move", async () => {
    await mkdir(join(vault, "Empty", "Sub"), { recursive: true })
    await writeFile(join(vault, "Empty", "Sub", "leaf.md"), "x", "utf8")

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "Empty/Sub/leaf.md",
        protectedPaths: [],
        pruneEmptyFolders: true,
        trashOption: "local",
      },
      logger,
    )

    expect(result).toEqual({
      trashLocation: ".trash/Empty/Sub/leaf.md",
      prunedFolderCount: 2,
    })
    await expect(stat(join(vault, "Empty"))).rejects.toThrow(/ENOENT/)
  })

  it("rejects when 100 collisions exhaust the suffix space", async () => {
    const trashDir = join(vault, ".trash")
    await mkdir(trashDir, { recursive: true })
    await writeFile(join(vault, "crowded.md"), "content", "utf8")
    // Seed the base name and suffixes 1–100 in .trash/
    await writeFile(join(trashDir, "crowded.md"), "v0", "utf8")
    const writes = Array.from({ length: 100 }, (_, index) => {
      return writeFile(join(trashDir, `crowded ${index + 1}.md`), `v${index + 1}`, "utf8")
    })
    await Promise.all(writes)

    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: "crowded.md",
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "local",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot move to trash "crowded.md" — 100 collisions in .trash/'))

    // Source file stays untouched — the move never happened
    const content = await readFile(join(vault, "crowded.md"), "utf8")
    expect(content).toBe("content")
  })

  it("protected path check fires before trash logic", async () => {
    await mkdir(join(vault, "About Me"), { recursive: true })
    await writeFile(join(vault, "About Me", "Principles.md"), "protected", "utf8")

    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: "About Me/Principles.md",
          protectedPaths: DEFAULT_PROTECTED,
          pruneEmptyFolders: false,
          trashOption: "local",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot delete protected path "About Me/Principles.md"'))

    const content = await readFile(join(vault, "About Me", "Principles.md"), "utf8")
    expect(content).toBe("protected")
  })

  it("throws a vault-relative error when .trash/ mkdir fails and preserves the source note", async () => {
    await mkdir(join(vault, "Projects"), { recursive: true })
    await writeFile(join(vault, "Projects", "deep.md"), "keep me", "utf8")
    await mkdir(join(vault, ".trash"), { recursive: true })
    await writeFile(join(vault, ".trash", "Projects"), "blocker", "utf8")

    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: "Projects/deep.md",
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "local",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot move to trash "Projects/deep.md"'))

    const content = await readFile(join(vault, "Projects", "deep.md"), "utf8")
    expect(content).toBe("keep me")
  })

  it("advances past a directory occupying the trash target", async () => {
    await mkdir(join(vault, ".trash", "dirocc.md"), { recursive: true })
    await writeFile(join(vault, "dirocc.md"), "payload", "utf8")

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "dirocc.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "local",
      },
      logger,
    )

    expect(result.trashLocation).toBe(".trash/dirocc 1.md")
    expect(await readFile(join(vault, ".trash", "dirocc 1.md"), "utf8")).toBe("payload")
    const occupantStat = await stat(join(vault, ".trash", "dirocc.md"))
    expect(occupantStat.isDirectory()).toBe(true)
  })

  it("advances past a dangling symlink occupying the trash target", async () => {
    await mkdir(join(vault, ".trash"), { recursive: true })
    await symlink(join(vault, ".trash", "missing-target"), join(vault, ".trash", "dang.md"))
    await writeFile(join(vault, "dang.md"), "payload", "utf8")

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "dang.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "local",
      },
      logger,
    )

    expect(result.trashLocation).toBe(".trash/dang 1.md")
    expect(await readFile(join(vault, ".trash", "dang 1.md"), "utf8")).toBe("payload")
    const occupantStat = await lstat(join(vault, ".trash", "dang.md"))
    expect(occupantStat.isSymbolicLink()).toBe(true)
  })

  it("uses suffix 100 when it is the only free name", async () => {
    const trashDir = join(vault, ".trash")
    await mkdir(trashDir, { recursive: true })
    await writeFile(join(vault, "edge.md"), "payload", "utf8")
    await writeFile(join(trashDir, "edge.md"), "v0", "utf8")
    const seeds = Array.from({ length: 99 }, (_, index) => {
      return writeFile(join(trashDir, `edge ${index + 1}.md`), `v${index + 1}`, "utf8")
    })
    await Promise.all(seeds)

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "edge.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "local",
      },
      logger,
    )

    expect(result.trashLocation).toBe(".trash/edge 100.md")
    expect(await readFile(join(trashDir, "edge 100.md"), "utf8")).toBe("payload")
  })

  it("preserves raw bytes, mode, and mtime through the trash move", async () => {
    const sourcePath = join(vault, "bytes.md")
    // 0xff 0xfe is not valid UTF-8 — a text-based copy would re-encode it
    const rawBytes = Buffer.from([0x68, 0x69, 0xff, 0xfe, 0x0a])
    await writeFile(sourcePath, rawBytes)
    await chmod(sourcePath, 0o640)
    // The mtime is pinned to 2020-01-02T03:04:05Z (epoch seconds) so the
    // test can assert it survives the move
    const fixedTimeSeconds = 1_577_934_245
    await utimes(sourcePath, fixedTimeSeconds, fixedTimeSeconds)
    const sourceStat = await stat(sourcePath)

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "bytes.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "local",
      },
      logger,
    )

    expect(result.trashLocation).toBe(".trash/bytes.md")
    const trashedPath = join(vault, ".trash", "bytes.md")
    expect(await readFile(trashedPath)).toEqual(rawBytes)
    const trashedStat = await stat(trashedPath)
    expect(trashedStat.mode).toBe(sourceStat.mode)
    expect(trashedStat.mtimeMs).toBe(sourceStat.mtimeMs)
  })

  it("moves a symlink note as a symlink, leaving its target untouched", async () => {
    await writeFile(join(vault, "target.md"), "target content", "utf8")
    await symlink(join(vault, "target.md"), join(vault, "linknote.md"))

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "linknote.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "local",
      },
      logger,
    )

    expect(result.trashLocation).toBe(".trash/linknote.md")
    const movedStat = await lstat(join(vault, ".trash", "linknote.md"))
    expect(movedStat.isSymbolicLink()).toBe(true)
    expect(await readFile(join(vault, "target.md"), "utf8")).toBe("target content")
  })

  it("does not overwrite a competitor that lands mid-operation — the claim, not a stale check, decides", async () => {
    await mkdir(join(vault, ".trash"), { recursive: true })
    await writeFile(join(vault, "raced.md"), "mine", "utf8")
    // Plant the competitor between parent-directory creation and the claim.
    // A check-then-rename flow decides the base name is free before this
    // window, so restoring plain rename makes this test fail by overwriting
    // "competitor". The .trash/ directory already exists, so skipping the
    // real mkdir is a faithful no-op.
    vi.mocked(mkdir).mockImplementationOnce(async () => {
      await writeFile(join(vault, ".trash", "raced.md"), "competitor", "utf8")
      return undefined
    })

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "raced.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "local",
      },
      logger,
    )

    // The injection ran — without this the test could pass vacuously
    expect(await readFile(join(vault, ".trash", "raced.md"), "utf8")).toBe("competitor")
    expect(result.trashLocation).toBe(".trash/raced 1.md")
    expect(await readFile(join(vault, ".trash", "raced 1.md"), "utf8")).toBe("mine")
  })

  it("concurrent deletes contending for one trash name both land without loss", async () => {
    await mkdir(join(vault, ".trash"), { recursive: true })
    await writeFile(join(vault, ".trash", "dup.md"), "seed", "utf8")
    // Both deletes contend for ".trash/dup 1.md" — deleting "dup.md" finds
    // its base name occupied by the seed and advances to "dup 1.md", while
    // deleting "dup 1.md" targets that name directly. Whichever loses the
    // claim advances once more ("dup 2.md" or "dup 1 1.md").
    await writeFile(join(vault, "dup.md"), "payload-a", "utf8")
    await writeFile(join(vault, "dup 1.md"), "payload-b", "utf8")

    const [resultA, resultB] = await Promise.all([
      deleteNote(
        {
          vaultPath: vault,
          path: "dup.md",
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "local",
        },
        logger,
      ),
      deleteNote(
        {
          vaultPath: vault,
          path: "dup 1.md",
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "local",
        },
        logger,
      ),
    ])

    if (!resultA.trashLocation || !resultB.trashLocation) {
      throw new Error("expected both deletes to report a trash location")
    }
    expect(resultA.trashLocation).not.toBe(resultB.trashLocation)
    expect(await readFile(join(vault, ".trash", "dup.md"), "utf8")).toBe("seed")
    expect(await readFile(join(vault, resultA.trashLocation), "utf8")).toBe("payload-a")
    expect(await readFile(join(vault, resultB.trashLocation), "utf8")).toBe("payload-b")
  })

  it("creates the trash folder under the trash-domain lock, so a sweep's folder prune cannot fail the move", async () => {
    await mkdir(join(vault, "Projects"), { recursive: true })
    await writeFile(join(vault, "Projects", "late.md"), "content", "utf8")
    // As soon as the move's trash folder exists, queue what the retention
    // sweep does after unlinking that folder's last expired file: prune it
    // under the shared trash-domain lock. A folder created before the move
    // takes the lock is still empty when the queued prune runs, so the prune
    // removes it and the move's claim fails.
    const queuedSweepPrunes: Promise<number>[] = []
    vi.mocked(mkdir).mockImplementationOnce(async () => {
      await mkdir(join(vault, ".trash", "Projects"), { recursive: true })
      queuedSweepPrunes.push(
        withFileLock(trashDomainLockKey(vault), () => {
          return pruneEmptyParents(
            { vaultPath: join(vault, ".trash"), path: "Projects/swept.md" },
            logger,
          )
        }),
      )
      return undefined
    })

    const result = await deleteNote(
      {
        vaultPath: vault,
        path: "Projects/late.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "local",
      },
      logger,
    )

    // The prune ran after the move, found the trashed note, and removed nothing.
    expect(await Promise.all(queuedSweepPrunes)).toEqual([0])
    expect(result.trashLocation).toBe(".trash/Projects/late.md")
    expect(await readFile(join(vault, ".trash", "Projects", "late.md"), "utf8")).toBe("content")
  })

  it("removes its claim placeholder and preserves the source when the rename fails", async () => {
    await writeFile(join(vault, "renamefail.md"), "keep me", "utf8")
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    vi.mocked(rename).mockImplementationOnce(async () => {
      throw new Error("EIO: injected rename failure")
    })

    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: "renamefail.md",
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "local",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot move to trash "renamefail.md"'))

    // The claim placeholder is gone — no 0-byte file occupies the name
    await expect(stat(join(vault, ".trash", "renamefail.md"))).rejects.toThrow(/ENOENT/)
    expect(await readFile(join(vault, "renamefail.md"), "utf8")).toBe("keep me")
    expect(warnSpy).toHaveBeenCalledWith("failed to move to trash", {
      path: "renamefail.md",
      error: "[Error]: EIO: injected rename failure",
    })
  })

  it("keeps the note in .trash/ when the disk reports a failure for a rename it carried out", async () => {
    await writeFile(join(vault, "moved.md"), "the only copy", "utf8")
    const actualFsPromises =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(rename).mockImplementationOnce(async (source, destination) => {
      await actualFsPromises.rename(source, destination)
      throw new Error("ENOENT: injected failure after the rename")
    })

    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: "moved.md",
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "local",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot move to trash "moved.md"'))

    expect(await readFile(join(vault, ".trash", "moved.md"), "utf8")).toBe("the only copy")
  })

  it("logs the placeholder cleanup failure when both the rename and the cleanup fail", async () => {
    await writeFile(join(vault, "cleanupfail.md"), "keep me", "utf8")
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    vi.mocked(rename).mockImplementationOnce(async () => {
      throw new Error("EIO: injected rename failure")
    })
    // The next rm call is the placeholder cleanup inside moveToTrash
    vi.mocked(rm).mockImplementationOnce(async () => {
      throw new Error("EPERM: injected cleanup failure")
    })

    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: "cleanupfail.md",
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "local",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot move to trash "cleanupfail.md"'))

    // The failed cleanup is visible in the logs, and the placeholder it could
    // not remove genuinely survives — proof the injected rm was the cleanup
    expect(warnSpy).toHaveBeenCalledWith("failed to remove reservation placeholder", {
      path: join(vault, ".trash", "cleanupfail.md"),
      error: "[Error]: EPERM: injected cleanup failure",
    })
    expect(warnSpy).toHaveBeenCalledWith("failed to move to trash", {
      path: "cleanupfail.md",
      error: "[Error]: EIO: injected rename failure",
    })
    expect((await stat(join(vault, ".trash", "cleanupfail.md"))).size).toBe(0)
    expect(await readFile(join(vault, "cleanupfail.md"), "utf8")).toBe("keep me")
  })

  it("surfaces a vault-relative error and preserves the source when the claim fails for a non-EEXIST reason", async () => {
    await writeFile(join(vault, "claimfail.md"), "keep me", "utf8")
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    // The next writeFile call is the claim's exclusive create inside
    // deleteNote — a non-EEXIST failure (e.g. EACCES on .trash/) must
    // rethrow, not read as occupancy and silently advance the suffix loop.
    vi.mocked(writeFile).mockImplementationOnce(async () => {
      throw new Error("EACCES: injected claim failure")
    })

    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: "claimfail.md",
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "local",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot move to trash "claimfail.md"'))

    // The failed create left nothing behind, and no suffixed copy was made
    expect(await readdir(join(vault, ".trash"))).toEqual([])
    expect(await readFile(join(vault, "claimfail.md"), "utf8")).toBe("keep me")
    expect(warnSpy).toHaveBeenCalledWith("failed to move to trash", {
      path: "claimfail.md",
      error: "[Error]: EACCES: injected claim failure",
    })
  })

  it('the "deleted note" log includes trashOption so an operator can distinguish swept from kept', async () => {
    await writeFile(join(vault, "log-field.md"), "content", "utf8")
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())

    await deleteNote(
      {
        vaultPath: vault,
        path: "log-field.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "local",
      },
      logger,
    )

    expect(infoSpy).toHaveBeenCalledWith("deleted note", {
      path: "log-field.md",
      trashOption: "local",
      trashLocation: ".trash/log-field.md",
      prunedFolderCount: 0,
    })
  })
})

describe("listNotes", () => {
  beforeEach(async () => {
    await mkdir(join(vault, "notes"), { recursive: true })
    await mkdir(join(vault, ".obsidian"), { recursive: true })
    await mkdir(join(vault, "notes/.hidden"), { recursive: true })
    await writeFile(join(vault, "root.md"), "r", "utf8")
    await writeFile(join(vault, "notes/a.md"), "a", "utf8")
    await writeFile(join(vault, "notes/b.md"), "b", "utf8")
    await writeFile(join(vault, "notes/data.json"), "{}", "utf8")
    await writeFile(join(vault, ".obsidian/config.md"), "x", "utf8")
    await writeFile(join(vault, "notes/.hidden/secret.md"), "s", "utf8")
  })

  it("lists all visible .md files recursively", async () => {
    const files = await listNotes({ vaultPath: vault }, logger)
    expect(files).toEqual(["notes/a.md", "notes/b.md", "root.md"])
  })

  it("lists files under a specific folder", async () => {
    const files = await listNotes({ vaultPath: vault, folder: "notes" }, logger)
    expect(files).toEqual(["notes/a.md", "notes/b.md"])
  })

  it("skips hidden directories", async () => {
    const files = await listNotes({ vaultPath: vault }, logger)
    expect(files).toEqual(["notes/a.md", "notes/b.md", "root.md"])
  })

  it("skips non-.md files", async () => {
    const files = await listNotes({ vaultPath: vault }, logger)
    expect(files).toEqual(["notes/a.md", "notes/b.md", "root.md"])
  })

  it("applies glob filter", async () => {
    const files = await listNotes({ vaultPath: vault, glob: "notes/a*" }, logger)
    expect(files).toEqual(["notes/a.md"])
  })

  describe("with a folder and a glob", () => {
    const seedNestedNotes = async (): Promise<void> => {
      await mkdir(join(vault, "notes/sub/deep"), { recursive: true })
      await mkdir(join(vault, "other"), { recursive: true })
      await writeFile(join(vault, "notes/sub/c.md"), "c", "utf8")
      await writeFile(join(vault, "notes/sub/deep/d.md"), "d", "utf8")
      await writeFile(join(vault, "other/e.md"), "e", "utf8")
    }

    it("matches the glob against paths relative to the folder", async () => {
      await seedNestedNotes()
      const files = await listNotes({ vaultPath: vault, folder: "notes", glob: "*.md" }, logger)
      expect(files).toEqual(["notes/a.md", "notes/b.md"])
    })

    it("matches a recursive glob at every depth inside the folder only", async () => {
      await seedNestedNotes()
      const files = await listNotes({ vaultPath: vault, folder: "notes", glob: "**/*.md" }, logger)
      expect(files).toEqual(["notes/a.md", "notes/b.md", "notes/sub/c.md", "notes/sub/deep/d.md"])
    })

    it("treats a folder with a trailing slash like the same folder without one", async () => {
      await seedNestedNotes()
      const files = await listNotes({ vaultPath: vault, folder: "notes/", glob: "*.md" }, logger)
      expect(files).toEqual(["notes/a.md", "notes/b.md"])
    })

    it("matches a subfolder-prefixed glob relative to the folder", async () => {
      await seedNestedNotes()
      const files = await listNotes(
        { vaultPath: vault, folder: "notes", glob: "sub/**/*.md" },
        logger,
      )
      expect(files).toEqual(["notes/sub/c.md", "notes/sub/deep/d.md"])
    })

    it("treats a folder with a leading ./ segment like the same folder without one", async () => {
      await seedNestedNotes()
      const files = await listNotes(
        { vaultPath: vault, folder: "./notes", glob: "sub/*.md" },
        logger,
      )
      expect(files).toEqual(["notes/sub/c.md"])
    })
  })

  it("returns empty array for non-existent folder", async () => {
    const files = await listNotes({ vaultPath: vault, folder: "nope" }, logger)
    expect(files).toEqual([])
  })

  it("returns empty array when folder names a note, not a folder", async () => {
    const files = await listNotes({ vaultPath: vault, folder: "notes/a.md" }, logger)
    expect(files).toEqual([])
  })

  it("returns sorted results", async () => {
    await writeFile(join(vault, "notes/z.md"), "z", "utf8")
    const files = await listNotes({ vaultPath: vault, folder: "notes" }, logger)
    expect(files).toEqual(["notes/a.md", "notes/b.md", "notes/z.md"])
  })

  it("sorts uppercase names before lowercase ones", async () => {
    await writeFile(join(vault, "notes/C.md"), "c", "utf8")
    const files = await listNotes({ vaultPath: vault, folder: "notes" }, logger)
    expect(files).toEqual(["notes/C.md", "notes/a.md", "notes/b.md"])
  })

  it("does not list a sibling folder whose name starts with the folder's name", async () => {
    await mkdir(join(vault, "notesOld"), { recursive: true })
    await writeFile(join(vault, "notesOld/old.md"), "old", "utf8")
    const files = await listNotes({ vaultPath: vault, folder: "notes" }, logger)
    expect(files).toEqual(["notes/a.md", "notes/b.md"])
  })

  it("keeps a single-star glob within one folder level", async () => {
    await mkdir(join(vault, "notes/sub"), { recursive: true })
    await writeFile(join(vault, "notes/sub/c.md"), "c", "utf8")
    const files = await listNotes({ vaultPath: vault, glob: "notes/*.md" }, logger)
    expect(files).toEqual(["notes/a.md", "notes/b.md"])
  })

  it("matches a double-star glob at any depth", async () => {
    await mkdir(join(vault, "notes/sub"), { recursive: true })
    await writeFile(join(vault, "notes/sub/c.md"), "c", "utf8")
    const files = await listNotes({ vaultPath: vault, glob: "**/*.md" }, logger)
    expect(files).toEqual(["notes/a.md", "notes/b.md", "notes/sub/c.md", "root.md"])
  })

  it("matches glob case-sensitively", async () => {
    const upperCaseFiles = await listNotes({ vaultPath: vault, glob: "NOTES/*.md" }, logger)
    const matchingCaseFiles = await listNotes({ vaultPath: vault, glob: "notes/*.md" }, logger)
    expect(upperCaseFiles).toEqual([])
    expect(matchingCaseFiles).toEqual(["notes/a.md", "notes/b.md"])
  })

  it("includes a symlinked .md file in the listing", async () => {
    await symlink("notes/a.md", join(vault, "sym.md"))
    const files = await listNotes({ vaultPath: vault }, logger)
    expect(files).toEqual(["notes/a.md", "notes/b.md", "root.md", "sym.md"])
  })

  it("includes a symlink whose target is outside the vault root", async () => {
    // Obsidian supports symlinks to external files (e.g. repo files
    // symlinked into the vault for browsing) — vault-cortex follows suit
    const outsideDir = await mkdtemp(join(tmpdir(), "vault-outside-"))
    onTestFinished(async () => rm(outsideDir, { recursive: true }))
    await writeFile(join(outsideDir, "external.md"), "external", "utf8")
    await symlink(join(outsideDir, "external.md"), join(vault, "linked-external.md"))

    const files = await listNotes({ vaultPath: vault }, logger)
    expect(files).toEqual(["linked-external.md", "notes/a.md", "notes/b.md", "root.md"])
  })

  it("excludes a broken symlink without crashing", async () => {
    // A valid internal symlink proves symlinks are listed —
    // without it, the test passes trivially even if all symlinks are ignored
    await symlink("notes/a.md", join(vault, "valid-link.md"))
    await symlink("nonexistent/target.md", join(vault, "broken.md"))
    const files = await listNotes({ vaultPath: vault }, logger)
    expect(files).toEqual(["notes/a.md", "notes/b.md", "root.md", "valid-link.md"])
  })

  it("excludes a symlink whose target is a directory, not a file", async () => {
    // A valid internal symlink proves symlinks are listed —
    // without it, the test passes trivially even if all symlinks are ignored
    await symlink("notes/a.md", join(vault, "valid-link.md"))
    await mkdir(join(vault, "realdir"), { recursive: true })
    await writeFile(join(vault, "realdir/inner.md"), "inner", "utf8")
    await symlink(join(vault, "realdir"), join(vault, "dirlink.md"))
    const files = await listNotes({ vaultPath: vault }, logger)
    expect(files).toEqual([
      "notes/a.md",
      "notes/b.md",
      "realdir/inner.md",
      "root.md",
      "valid-link.md",
    ])
  })

  it("lists a symlinked folder's contents when folder names the link", async () => {
    await mkdir(join(vault, "realdir"))
    await writeFile(join(vault, "realdir/inner.md"), "inner", "utf8")
    await symlink(join(vault, "realdir"), join(vault, "linked"))

    const files = await listNotes({ vaultPath: vault, folder: "linked" }, logger)
    expect(files).toEqual(["linked/inner.md"])
  })
})

describe("listAssets", () => {
  beforeEach(async () => {
    await mkdir(join(vault, "assets"), { recursive: true })
    await mkdir(join(vault, ".obsidian"), { recursive: true })
    await writeFile(join(vault, "assets/photo.png"), "img", "utf8")
    await writeFile(join(vault, "assets/board.canvas"), "{}", "utf8")
    await writeFile(join(vault, "root.md"), "r", "utf8")
    await writeFile(join(vault, "notes.md"), "n", "utf8")
    await writeFile(join(vault, ".obsidian/plugin.js"), "x", "utf8")
    await writeFile(join(vault, ".DS_Store"), "x", "utf8")
  })

  it("lists non-.md files recursively, excluding notes", async () => {
    const files = await listAssets({ vaultPath: vault }, logger)
    expect(files).toEqual(["assets/board.canvas", "assets/photo.png"])
  })

  it("skips hidden files and directories", async () => {
    await writeFile(join(vault, "readme.txt"), "visible", "utf8")
    const files = await listAssets({ vaultPath: vault }, logger)
    // readme.txt is listed; .DS_Store and .obsidian/plugin.js (from
    // beforeEach) are excluded by the hidden-segment filter.
    expect(files).toEqual(["assets/board.canvas", "assets/photo.png", "readme.txt"])
  })

  it("scopes the listing to a folder, excluding assets outside it", async () => {
    await writeFile(join(vault, "outside.txt"), "not in assets/", "utf8")
    const files = await listAssets({ vaultPath: vault, folder: "assets" }, logger)
    expect(files).toEqual(["assets/board.canvas", "assets/photo.png"])
  })

  it("returns an empty listing when folder names a file", async () => {
    const files = await listAssets({ vaultPath: vault, folder: "assets/photo.png" }, logger)
    expect(files).toEqual([])
  })

  it("includes a symlinked asset in the listing", async () => {
    await symlink("assets/photo.png", join(vault, "linked.png"))
    const files = await listAssets({ vaultPath: vault }, logger)
    expect(files).toEqual(["assets/board.canvas", "assets/photo.png", "linked.png"])
  })

  it("returns an empty array when the vault has no assets", async () => {
    await rm(join(vault, "assets"), { recursive: true })
    const files = await listAssets({ vaultPath: vault }, logger)
    expect(files).toEqual([])
  })
})

describe("readNoteProperties", () => {
  it("returns parsed frontmatter as an object", async () => {
    await writeFile(
      join(vault, "test.md"),
      "---\ntitle: Test\ntags: [a, b]\nstatus: active\n---\n\n# Body\n",
      "utf8",
    )
    const properties = await readNoteProperties({ vaultPath: vault, path: "test.md" }, logger)
    expect(properties).toEqual({
      title: "Test",
      tags: ["a", "b"],
      status: "active",
    })
  })

  it("throws on non-existent file", async () => {
    await expect(
      readNoteProperties({ vaultPath: vault, path: "missing.md" }, logger),
    ).rejects.toThrow(new Error('note not found: "missing.md"'))
  })

  it("returns empty object for file with no frontmatter", async () => {
    await writeFile(join(vault, "plain.md"), "# No frontmatter\n", "utf8")
    const properties = await readNoteProperties({ vaultPath: vault, path: "plain.md" }, logger)
    expect(properties).toEqual({})
  })

  it("returns datetime properties as their original strings, not Dates", async () => {
    await writeFile(
      join(vault, "stamped.md"),
      "---\ndate: 2026-05-13\ncreated: 2026-05-13T20:00:00-04:00\n---\nbody\n",
      "utf8",
    )
    const properties = await readNoteProperties({ vaultPath: vault, path: "stamped.md" }, logger)
    expect(properties).toEqual({ date: "2026-05-13", created: "2026-05-13T20:00:00-04:00" })
  })

  it("parses YAML arrays and nested values", async () => {
    await writeFile(
      join(vault, "nested.md"),
      '---\ntags:\n  - one\n  - two\nrelated:\n  - "[[Note A]]"\n---\nbody\n',
      "utf8",
    )
    const properties = await readNoteProperties({ vaultPath: vault, path: "nested.md" }, logger)
    expect(properties).toEqual({ tags: ["one", "two"], related: ["[[Note A]]"] })
  })

  it("returns an empty object for a note whose properties block holds a list", async () => {
    const content = "---\n- a\n- b\n---\nbody\n"
    await writeFile(join(vault, "list-block.md"), content, "utf8")
    // A merge refuses this block, so the read below shows that reads still accept it
    expect(describeMergeRefusal(content)).toEqual({
      kind: "not-key-value",
      message: LIST_BLOCK_MESSAGE,
    })

    const properties = await readNoteProperties({ vaultPath: vault, path: "list-block.md" }, logger)
    expect(properties).toEqual({})
  })
})

describe("updateProperties", () => {
  it("prepends a properties block above Multi Column plugin syntax", async () => {
    const pluginBody = "--- start-multi-column: ExampleRegion1\ncolumn text\n--- end-multi-column\n"
    await writeFile(join(vault, "snippet.md"), pluginBody, "utf8")
    await updateProperties(
      {
        vaultPath: vault,
        path: "snippet.md",
        properties: { title: "Snippet" },
      },
      logger,
    )
    const written = await readFile(join(vault, "snippet.md"), "utf8")
    expect(written).toBe("---\ntitle: Snippet\n---\n" + pluginBody)
  })

  it("preserves a body that opens with a horizontal rule", async () => {
    // The serializer must not re-parse the body — an HR-leading body read
    // back through gray-matter's string form is consumed as an unclosed
    // frontmatter fence and erased.
    await writeFile(
      join(vault, "rules.md"),
      "---\ntitle: Original\n---\n---\nbody after rule\n",
      "utf8",
    )
    await updateProperties(
      { vaultPath: vault, path: "rules.md", properties: { status: "active" } },
      logger,
    )
    const written = await readFile(join(vault, "rules.md"), "utf8")
    expect(written).toBe("---\ntitle: Original\nstatus: active\n---\n---\nbody after rule\n")
  })

  it("keeps a CRLF note's last property without a carriage return and its body's bytes", async () => {
    await writeFile(join(vault, "crlf.md"), "---\r\ntitle: C\r\ntype: x\r\n---\r\nbody\r\n", "utf8")
    await updateProperties(
      { vaultPath: vault, path: "crlf.md", properties: { status: "active" } },
      logger,
    )

    // The new block uses LF; the body keeps its CRLF line breaks
    const written = await readFile(join(vault, "crlf.md"), "utf8")
    expect(written).toBe("---\ntitle: C\ntype: x\nstatus: active\n---\nbody\r\n")
  })

  it("changes the tags of a note whose property is spelled Tags under that key", async () => {
    await writeFile(join(vault, "rules.md"), "---\nTags: [rules]\nid: 007\n---\nbody\n", "utf8")

    await updateProperties(
      { vaultPath: vault, path: "rules.md", properties: { tags: ["rules", "new"] } },
      logger,
    )

    expect(await readFile(join(vault, "rules.md"), "utf8")).toBe(
      "---\nTags:\n  - rules\n  - new\nid: 007\n---\nbody\n",
    )
  })

  it("refuses null for tags on a note with Tags and tags, and leaves the note", async () => {
    await writeFile(join(vault, "rules.md"), TWO_SPELLINGS_NOTE, "utf8")

    const thrown = await updateProperties(
      { vaultPath: vault, path: "rules.md", properties: { tags: null } },
      logger,
    ).catch((error: unknown) => error)

    expect(describeRefusal(thrown)).toEqual(TWO_SPELLINGS_REFUSAL)
    expect(await readFile(join(vault, "rules.md"), "utf8")).toBe(TWO_SPELLINGS_NOTE)
  })

  it("merges new keys without changing body", async () => {
    await writeFile(join(vault, "test.md"), "---\ntitle: Original\n---\nBody content\n", "utf8")
    await updateProperties(
      {
        vaultPath: vault,
        path: "test.md",
        properties: { status: "active" },
      },
      logger,
    )
    const content = await readFile(join(vault, "test.md"), "utf8")
    expect(content).toBe("---\ntitle: Original\nstatus: active\n---\nBody content\n")
  })

  it("overwrites existing key values", async () => {
    await writeFile(join(vault, "test.md"), "---\nstatus: draft\n---\nbody\n", "utf8")
    await updateProperties(
      {
        vaultPath: vault,
        path: "test.md",
        properties: { status: "published" },
      },
      logger,
    )
    const content = await readFile(join(vault, "test.md"), "utf8")
    expect(content).toBe("---\nstatus: published\n---\nbody\n")
  })

  it("preserves unmentioned keys", async () => {
    await writeFile(join(vault, "test.md"), "---\ntitle: Keep\ntags: [a, b]\n---\nbody\n", "utf8")
    await updateProperties(
      {
        vaultPath: vault,
        path: "test.md",
        properties: { status: "active" },
      },
      logger,
    )
    const content = await readFile(join(vault, "test.md"), "utf8")
    expect(content).toBe("---\ntitle: Keep\ntags: [a, b]\nstatus: active\n---\nbody\n")
  })

  it("keeps an untouched local-offset created datetime byte-identical", async () => {
    await writeFile(
      join(vault, "stamped.md"),
      "---\ntitle: Stamped\ncreated: 2026-05-13T20:00:00-04:00\n---\nbody\n",
      "utf8",
    )
    await updateProperties(
      {
        vaultPath: vault,
        path: "stamped.md",
        properties: { status: "active" },
      },
      logger,
    )
    const content = await readFile(join(vault, "stamped.md"), "utf8")
    expect(content).toBe(
      "---\ntitle: Stamped\ncreated: 2026-05-13T20:00:00-04:00\nstatus: active\n---\nbody\n",
    )
  })

  it("deletes a key set to null", async () => {
    await writeFile(join(vault, "test.md"), "---\ntitle: Keep\nstatus: draft\n---\nbody\n", "utf8")
    await updateProperties(
      {
        vaultPath: vault,
        path: "test.md",
        properties: { status: null },
      },
      logger,
    )
    const content = await readFile(join(vault, "test.md"), "utf8")
    expect(content).toBe("---\ntitle: Keep\n---\nbody\n")
  })

  it("treats null for a non-existent key as a no-op", async () => {
    const original = "---\ntitle: Keep\n---\nbody\n"
    await writeFile(join(vault, "test.md"), original, "utf8")
    await updateProperties(
      {
        vaultPath: vault,
        path: "test.md",
        properties: { ghost: null },
      },
      logger,
    )
    const content = await readFile(join(vault, "test.md"), "utf8")
    expect(content).toBe(original)
  })

  it("deletes and sets keys in the same call", async () => {
    await writeFile(join(vault, "test.md"), "---\nstatus: draft\ntitle: Keep\n---\nbody\n", "utf8")
    await updateProperties(
      {
        vaultPath: vault,
        path: "test.md",
        properties: { status: null, priority: 1 },
      },
      logger,
    )
    const content = await readFile(join(vault, "test.md"), "utf8")
    expect(content).toBe("---\ntitle: Keep\npriority: 1\n---\nbody\n")
  })

  it("removes the frontmatter block entirely when the last key is deleted", async () => {
    await writeFile(join(vault, "test.md"), "---\nstatus: draft\n---\nbody\n", "utf8")
    await updateProperties(
      {
        vaultPath: vault,
        path: "test.md",
        properties: { status: null },
      },
      logger,
    )
    const content = await readFile(join(vault, "test.md"), "utf8")
    expect(content).toBe("body\n")
  })

  it("preserves an unmentioned pre-existing empty property", async () => {
    await writeFile(join(vault, "test.md"), "---\ndue:\ntitle: Keep\n---\nbody\n", "utf8")
    await updateProperties(
      {
        vaultPath: vault,
        path: "test.md",
        properties: { status: "active" },
      },
      logger,
    )
    const content = await readFile(join(vault, "test.md"), "utf8")
    expect(content).toBe("---\ndue:\ntitle: Keep\nstatus: active\n---\nbody\n")
  })

  it("throws on non-existent file", async () => {
    await expect(
      updateProperties(
        {
          vaultPath: vault,
          path: "missing.md",
          properties: { key: "val" },
        },
        logger,
      ),
    ).rejects.toThrow(new Error('note not found: "missing.md"'))
  })

  it("adds frontmatter block to file with no existing frontmatter", async () => {
    await writeFile(join(vault, "plain.md"), "# Just a body\n", "utf8")
    await updateProperties(
      {
        vaultPath: vault,
        path: "plain.md",
        properties: { status: "active" },
      },
      logger,
    )
    const content = await readFile(join(vault, "plain.md"), "utf8")
    expect(content).toBe("---\nstatus: active\n---\n# Just a body\n")
  })

  it("blocks path traversal", async () => {
    await expect(
      updateProperties(
        {
          vaultPath: vault,
          path: "../escape.md",
          properties: { key: "val" },
        },
        logger,
      ),
    ).rejects.toThrow(new Error('path traversal blocked: "../escape.md" escapes vault root'))
  })

  it("refuses to remove the last property when the body would then open with a block it cannot keep", async () => {
    const original = "---\nold: 1\n---\n---\n\nSome text\n\n---\n"
    await writeFile(join(vault, "merge.md"), original, "utf8")
    expect(await readFile(join(vault, "merge.md"), "utf8")).toBe(original)

    const refusal = await captureRejection(
      updateProperties({ vaultPath: vault, path: "merge.md", properties: { old: null } }, logger),
    )

    expect(describeOutputRefusal(refusal)).toEqual({
      message: `the note would open with a properties block the server cannot keep: ${SINGLE_VALUE_MESSAGE}`,
      causeIsBlockRefusal: true,
    })
    expect(await readFile(join(vault, "merge.md"), "utf8")).toBe(original)
  })
})

describe("writes that keep the properties block", () => {
  it("updateProperties changes only the line of the property it is given", async () => {
    await writeFile(join(vault, "kept.md"), `${HAND_WRITTEN_BLOCK}body\n`, "utf8")

    await updateProperties(
      { vaultPath: vault, path: "kept.md", properties: { status: "done" } },
      logger,
    )

    expect(await readFile(join(vault, "kept.md"), "utf8")).toBe(
      `${HAND_WRITTEN_BLOCK.replace("status: draft ", "status: done ")}body\n`,
    )
  })

  it("writeNote overwrite with properties changes only the line of the property it is given", async () => {
    await writeFile(join(vault, "kept.md"), `${HAND_WRITTEN_BLOCK}body\n`, "utf8")

    await writeNote(
      {
        vaultPath: vault,
        path: "kept.md",
        body: "new body\n",
        properties: { status: "done" },
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )

    expect(await readFile(join(vault, "kept.md"), "utf8")).toBe(
      `${HAND_WRITTEN_BLOCK.replace("status: draft ", "status: done ")}new body\n`,
    )
  })

  it.each([
    { label: "a hand-written block", block: HAND_WRITTEN_BLOCK },
    { label: "a comment-only block", block: "---\n# kept for later\n---\n" },
    ...UNMERGEABLE_BLOCK_CASES,
  ])("writeNote overwrite without properties keeps $label as written", async ({ block }) => {
    await writeFile(join(vault, "kept.md"), `${block}body\n`, "utf8")

    await writeNote(
      {
        vaultPath: vault,
        path: "kept.md",
        body: "new body\n",
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )

    expect(await readFile(join(vault, "kept.md"), "utf8")).toBe(`${block}new body\n`)
  })
})

describe("writes refuse a properties block they cannot merge into", () => {
  it.each(UNMERGEABLE_BLOCK_CASES)(
    "updateProperties refuses $label and leaves the note unchanged",
    async ({ block, refusal: expectedRefusal }) => {
      const content = `${block}body\n`
      await writeFile(join(vault, "kept.md"), content, "utf8")

      const refusal = await captureRejection(
        updateProperties(
          { vaultPath: vault, path: "kept.md", properties: { status: "new" } },
          logger,
        ),
      )

      expect(describeRefusal(refusal)).toEqual(expectedRefusal)
      expect(await readFile(join(vault, "kept.md"), "utf8")).toBe(content)
    },
  )

  it.each(UNMERGEABLE_BLOCK_CASES)(
    "writeNote overwrite with properties refuses $label and leaves the note unchanged",
    async ({ block, refusal: expectedRefusal }) => {
      const content = `${block}body\n`
      await writeFile(join(vault, "kept.md"), content, "utf8")

      const refusal = await captureRejection(
        writeNote(
          {
            vaultPath: vault,
            path: "kept.md",
            body: "new body\n",
            properties: { status: "new" },
            overwrite: true,
            windowsBindMount: false,
          },
          logger,
        ),
      )

      // The overwrite subclass is what gives the client overwrite-specific repair steps
      expect(refusal).toBeInstanceOf(OverwriteBlockedError)
      expect(describeRefusal(refusal)).toEqual(expectedRefusal)
      expect(await readFile(join(vault, "kept.md"), "utf8")).toBe(content)
    },
  )

  it("writeNote overwrite refuses a body that would open the note with --- lines it cannot keep", async () => {
    const original = "body\n"
    await writeFile(join(vault, "plain.md"), original, "utf8")
    expect(await readFile(join(vault, "plain.md"), "utf8")).toBe(original)

    const refusal = await captureRejection(
      writeNote(
        {
          vaultPath: vault,
          path: "plain.md",
          body: "---\nJust a paragraph.\n---\n",
          overwrite: true,
          windowsBindMount: false,
        },
        logger,
      ),
    )

    expect(describeOutputRefusal(refusal)).toEqual({
      message: `the note would open with a properties block the server cannot keep: ${SINGLE_VALUE_MESSAGE}`,
      causeIsBlockRefusal: true,
    })
    expect(await readFile(join(vault, "plain.md"), "utf8")).toBe(original)
  })

  it("writeNote without overwrite still refuses an existing broken note as existing", async () => {
    const content = "---\ntitle: [unclosed\n---\nbody\n"
    await writeFile(join(vault, "broken.md"), content, "utf8")
    expect(await readFile(join(vault, "broken.md"), "utf8")).toBe(content)

    await expect(
      writeNote(
        {
          vaultPath: vault,
          path: "broken.md",
          body: "new body\n",
          overwrite: false,
          windowsBindMount: false,
        },
        logger,
      ),
    ).rejects.toThrow(new Error('note already exists: "broken.md"'))
    expect(await readFile(join(vault, "broken.md"), "utf8")).toBe(content)
  })
})

describe("replaceProperties", () => {
  /** Blocks a merge cannot repair, plus a valid one; `mergeRefusal` is the planted precondition. */
  const REPLACEABLE_BLOCKS = [
    {
      label: "an unreadable",
      block: "---\ntitle: [unclosed\n---\n",
      mergeRefusal: { kind: "invalid-yaml", message: UNCLOSED_FLOW_MESSAGE },
    },
    {
      label: "a list",
      block: "---\n- a\n- b\n---\n",
      mergeRefusal: { kind: "not-key-value", message: LIST_BLOCK_MESSAGE },
    },
    {
      label: "a tagged",
      block: "---\nstatus: !done\n---\n",
      mergeRefusal: { kind: "explicit-tag", message: DONE_TAG_MESSAGE },
    },
    {
      label: "a valid",
      block: "---\nold: 1\nkeep: 2\n---\n",
      mergeRefusal: null,
    },
  ]

  const BODIES = [
    { label: "a body ending in a newline", body: "body\n" },
    { label: "a body with no trailing newline", body: "body" },
    { label: "an empty body", body: "" },
  ]

  const buildReplaceCasesForBlock = (blockCase: (typeof REPLACEABLE_BLOCKS)[number]) => {
    return BODIES.map((bodyCase) => ({
      label: `${blockCase.label} block over ${bodyCase.label}`,
      original: `${blockCase.block}${bodyCase.body}`,
      body: bodyCase.body,
      mergeRefusal: blockCase.mergeRefusal,
    }))
  }

  const REPLACE_CASES = REPLACEABLE_BLOCKS.flatMap(buildReplaceCasesForBlock)

  it.each(REPLACE_CASES)(
    "replaces $label with exactly the new block and the body's bytes",
    async ({ original, body, mergeRefusal }) => {
      await writeFile(join(vault, "repair.md"), original, "utf8")
      expect(await readFile(join(vault, "repair.md"), "utf8")).toBe(original)
      expect(describeMergeRefusal(original)).toEqual(mergeRefusal)

      await replaceProperties(
        { vaultPath: vault, path: "repair.md", properties: { title: "Fixed" } },
        logger,
      )

      expect(await readFile(join(vault, "repair.md"), "utf8")).toBe(
        `---\ntitle: Fixed\n---\n${body}`,
      )
    },
  )

  it("removes the block when the properties are empty", async () => {
    const original = "---\ntitle: [unclosed\n---\nbody\n"
    await writeFile(join(vault, "repair.md"), original, "utf8")
    expect(await readFile(join(vault, "repair.md"), "utf8")).toBe(original)

    await replaceProperties({ vaultPath: vault, path: "repair.md", properties: {} }, logger)

    expect(await readFile(join(vault, "repair.md"), "utf8")).toBe("body\n")
  })

  it("adds a block to a note that has none", async () => {
    await writeFile(join(vault, "plain.md"), "body\n", "utf8")
    expect(await readFile(join(vault, "plain.md"), "utf8")).toBe("body\n")

    await replaceProperties(
      { vaultPath: vault, path: "plain.md", properties: { title: "Fixed" } },
      logger,
    )

    expect(await readFile(join(vault, "plain.md"), "utf8")).toBe("---\ntitle: Fixed\n---\nbody\n")
  })

  it("writes a null value as an empty property", async () => {
    await writeFile(join(vault, "repair.md"), "---\nold: 1\n---\nbody\n", "utf8")
    expect(await readFile(join(vault, "repair.md"), "utf8")).toBe("---\nold: 1\n---\nbody\n")

    await replaceProperties(
      { vaultPath: vault, path: "repair.md", properties: { due: null } },
      logger,
    )

    expect(await readFile(join(vault, "repair.md"), "utf8")).toBe("---\ndue:\n---\nbody\n")
  })

  it("refuses to remove a block when the body would then open with a block it cannot keep", async () => {
    const original = "---\nold: 1\n---\n---\n\nSome text\n\n---\n"
    await writeFile(join(vault, "repair.md"), original, "utf8")
    expect(await readFile(join(vault, "repair.md"), "utf8")).toBe(original)

    const refusal = await captureRejection(
      replaceProperties({ vaultPath: vault, path: "repair.md", properties: {} }, logger),
    )

    expect(describeOutputRefusal(refusal)).toEqual({
      message: `the note would open with a properties block the server cannot keep: ${SINGLE_VALUE_MESSAGE}`,
      causeIsBlockRefusal: true,
    })
    expect(await readFile(join(vault, "repair.md"), "utf8")).toBe(original)
  })

  it("replaces the block above a body that opens with --- lines it cannot keep", async () => {
    // Replacing with {} refuses this note; with a property in front, the body's
    // --- lines are no longer the note's first block
    const original = "---\nold: 1\n---\n---\n\nSome text\n\n---\n"
    await writeFile(join(vault, "repair.md"), original, "utf8")
    expect(await readFile(join(vault, "repair.md"), "utf8")).toBe(original)

    await replaceProperties(
      { vaultPath: vault, path: "repair.md", properties: { title: "Fixed" } },
      logger,
    )

    expect(await readFile(join(vault, "repair.md"), "utf8")).toBe(
      "---\ntitle: Fixed\n---\n---\n\nSome text\n\n---\n",
    )
  })

  it("refuses a note that does not exist and creates nothing", async () => {
    await expect(
      replaceProperties(
        { vaultPath: vault, path: "missing.md", properties: { title: "Fixed" } },
        logger,
      ),
    ).rejects.toThrow(new Error('note not found: "missing.md"'))
    expect(await readdir(vault)).toEqual([])
  })

  it("blocks path traversal", async () => {
    await expect(
      replaceProperties(
        { vaultPath: vault, path: "../escape.md", properties: { title: "Fixed" } },
        logger,
      ),
    ).rejects.toThrow(new Error('path traversal blocked: "../escape.md" escapes vault root'))
  })

  it("repairs a broken memory file", async () => {
    const original = "---\ntitle: [unclosed\n---\n# Broken\n"
    await mkdir(join(vault, "About Me"))
    await writeFile(join(vault, "About Me/Broken.md"), original, "utf8")
    expect(describeMergeRefusal(original)).toEqual({
      kind: "invalid-yaml",
      message: UNCLOSED_FLOW_MESSAGE,
    })

    await replaceProperties(
      { vaultPath: vault, path: "About Me/Broken.md", properties: { title: "Broken" } },
      logger,
    )

    expect(await readFile(join(vault, "About Me/Broken.md"), "utf8")).toBe(
      "---\ntitle: Broken\n---\n# Broken\n",
    )
  })
})

describe("write size logging", () => {
  it("writeNote logs beforeBytes 0 and afterBytes for a new file", async () => {
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())

    await writeNote(
      { vaultPath: vault, path: "n.md", body: "hello\n", windowsBindMount: false },
      logger,
    )
    const written = await readFile(join(vault, "n.md"), "utf8")

    expect(infoSpy).toHaveBeenCalledWith("wrote note", {
      path: "n.md",
      beforeBytes: 0,
      afterBytes: Buffer.byteLength(written, "utf8"),
    })
  })

  it("writeNote logs the prior file size as beforeBytes when overwriting", async () => {
    const original = "---\ntitle: T\n---\nold body\n"
    await writeFile(join(vault, "e.md"), original, "utf8")
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())

    await writeNote(
      { vaultPath: vault, path: "e.md", body: "new\n", overwrite: true, windowsBindMount: false },
      logger,
    )
    const written = await readFile(join(vault, "e.md"), "utf8")

    expect(infoSpy).toHaveBeenCalledWith("wrote note", {
      path: "e.md",
      beforeBytes: Buffer.byteLength(original, "utf8"),
      afterBytes: Buffer.byteLength(written, "utf8"),
    })
  })

  it("updateProperties logs before/after byte counts", async () => {
    const original = "---\ntitle: Original\n---\nBody content\n"
    await writeFile(join(vault, "p.md"), original, "utf8")
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())

    await updateProperties(
      { vaultPath: vault, path: "p.md", properties: { status: "active" } },
      logger,
    )
    const written = await readFile(join(vault, "p.md"), "utf8")

    expect(infoSpy).toHaveBeenCalledWith("updated properties", {
      path: "p.md",
      beforeBytes: Buffer.byteLength(original, "utf8"),
      afterBytes: Buffer.byteLength(written, "utf8"),
    })
  })

  it("replaceProperties logs before/after byte counts", async () => {
    // 30 bytes before; 26 bytes after ("---\ntitle: Fixed\n---\nbody\n")
    await writeFile(join(vault, "r.md"), "---\ntitle: [unclosed\n---\nbody\n", "utf8")
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())

    await replaceProperties(
      { vaultPath: vault, path: "r.md", properties: { title: "Fixed" } },
      logger,
    )

    expect(infoSpy).toHaveBeenCalledWith("replaced properties", {
      path: "r.md",
      beforeBytes: 30,
      afterBytes: 26,
    })
  })

  it("updateProperties does not log a replace", async () => {
    // 29 bytes before; 44 bytes after ("---\ntitle: Original\nstatus: active\n---\nbody\n")
    await writeFile(join(vault, "p.md"), "---\ntitle: Original\n---\nbody\n", "utf8")
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())

    await updateProperties(
      { vaultPath: vault, path: "p.md", properties: { status: "active" } },
      logger,
    )

    // The merge's own line is the only info line, so no replace line was logged
    expect(infoSpy).toHaveBeenCalledTimes(1)
    expect(infoSpy).toHaveBeenCalledWith("updated properties", {
      path: "p.md",
      beforeBytes: 29,
      afterBytes: 44,
    })
  })
})

describe("readNoteOutline", () => {
  const getExpectedFileMetadata = async (
    path: string,
  ): Promise<{ bytes: number; modified: string }> => {
    const fileStats = await stat(join(vault, path))
    const modified = DateTime.fromMillis(Math.round(fileStats.mtimeMs)).toISO()

    if (modified === null) throw new Error(`invalid test mtime: ${fileStats.mtimeMs}`)
    return { bytes: fileStats.size, modified }
  }

  it("returns whole-file bytes and modified time", async () => {
    const path = "metadata.md"
    const body = "# Café\n\nrésumé\n"
    const content = `---\ntitle: Café\n---\n${body}`
    const modifiedAt = DateTime.fromISO("2026-09-17T14:30:00.000Z")

    if (!modifiedAt.isValid) throw new Error("invalid test timestamp")
    await writeFile(join(vault, path), content, "utf8")
    await utimes(join(vault, path), modifiedAt.toSeconds(), modifiedAt.toSeconds())

    expect(await readNoteOutline({ vaultPath: vault, path }, logger)).toEqual({
      bytes: Buffer.byteLength(content, "utf8"),
      modified: modifiedAt.toLocal().toISO(),
      max_heading_level: 1,
      headings: [
        {
          level: 1,
          text: "Café",
          bytes: Buffer.byteLength(body, "utf8"),
        },
      ],
    })
  })

  it("returns each heading's level, text, and section byte size", async () => {
    const body = "# Title\n\nIntro line.\n\n## Active\n\n- one\n- two\n"
    await writeFile(join(vault, "outline.md"), body, "utf8")

    const outline = await readNoteOutline({ vaultPath: vault, path: "outline.md" }, logger)

    // "# Title" (H1) has no later H1, so its span includes the nested "## Active"
    // child — its byte size is the whole body. "## Active" is just its own span.
    // No leading callout, so `leading_callout` is omitted from the outline object.
    expect(outline).toEqual({
      ...(await getExpectedFileMetadata("outline.md")),
      max_heading_level: 2,
      headings: [
        { level: 1, text: "Title", bytes: Buffer.byteLength(body, "utf8") },
        {
          level: 2,
          text: "Active",
          bytes: Buffer.byteLength("## Active\n\n- one\n- two\n", "utf8"),
        },
      ],
    })
  })

  it("outlines a note whose properties block holds a list the way it outlines its body alone", async () => {
    const content = "---\n- a\n- b\n---\nIntro\n\n## Plan\nStep one\n"
    await writeFile(join(vault, "list-block.md"), content, "utf8")
    // A merge refuses this block, so the read below shows that reads still accept it
    expect(describeMergeRefusal(content)).toEqual({
      kind: "not-key-value",
      message: LIST_BLOCK_MESSAGE,
    })

    expect(await readNoteOutline({ vaultPath: vault, path: "list-block.md" }, logger)).toEqual({
      ...(await getExpectedFileMetadata("list-block.md")),
      leading_content: "Intro",
      max_heading_level: 2,
      headings: [
        { level: 2, text: "Plan", bytes: Buffer.byteLength("## Plan\nStep one\n", "utf8") },
      ],
    })
  })

  it("outlines a note whose properties block is not valid YAML the way it outlines its body alone", async () => {
    await writeFile(
      join(vault, "broken-block.md"),
      "---\ntitle: [unclosed\n---\nIntro\n\n## Plan\nStep one\n",
      "utf8",
    )
    // The properties read refuses this block, so the outline below skips it
    const propertiesRefusal = await captureRejection(
      readNoteProperties({ vaultPath: vault, path: "broken-block.md" }, logger),
    )
    expect(describeRefusal(propertiesRefusal)).toEqual({
      kind: "invalid-yaml",
      message: UNCLOSED_FLOW_MESSAGE,
    })

    expect(await readNoteOutline({ vaultPath: vault, path: "broken-block.md" }, logger)).toEqual({
      ...(await getExpectedFileMetadata("broken-block.md")),
      leading_content: "Intro",
      max_heading_level: 2,
      headings: [
        { level: 2, text: "Plan", bytes: Buffer.byteLength("## Plan\nStep one\n", "utf8") },
      ],
    })
  })

  it("returns the whole body as leading_content for a note with no headings", async () => {
    await writeFile(join(vault, "flat.md"), "just prose, no headings\n", "utf8")
    expect(await readNoteOutline({ vaultPath: vault, path: "flat.md" }, logger)).toEqual({
      ...(await getExpectedFileMetadata("flat.md")),
      leading_content: "just prose, no headings",
      headings: [],
    })
  })

  it("returns prose above the first heading as leading_content", async () => {
    const body = "Intro prose.\nSecond line.\n\n## Section\n\nbody\n"
    await writeFile(join(vault, "intro.md"), body, "utf8")

    expect(await readNoteOutline({ vaultPath: vault, path: "intro.md" }, logger)).toEqual({
      ...(await getExpectedFileMetadata("intro.md")),
      leading_content: "Intro prose.\nSecond line.",
      max_heading_level: 2,
      headings: [
        {
          level: 2,
          text: "Section",
          bytes: Buffer.byteLength("## Section\n\nbody\n", "utf8"),
        },
      ],
    })
  })

  it("excludes the leading callout's own lines from leading_content", async () => {
    const body = "> [!info] Scope\n> the callout body\n\nProse after the callout.\n\n## Section\n"
    await writeFile(join(vault, "both.md"), body, "utf8")

    // Whole-object equality is what proves the two fields are disjoint — a
    // not.toContain check would pass trivially on an empty leading_content.
    expect(await readNoteOutline({ vaultPath: vault, path: "both.md" }, logger)).toEqual({
      ...(await getExpectedFileMetadata("both.md")),
      leading_callout: {
        type: "info",
        title: "Scope",
        body: "the callout body",
      },
      leading_content: "Prose after the callout.",
      max_heading_level: 2,
      headings: [
        {
          level: 2,
          text: "Section",
          bytes: Buffer.byteLength("## Section\n", "utf8"),
        },
      ],
    })
  })

  it("omits leading_content when the leading callout is the entire region", async () => {
    const body = "> [!info] Scope\n> only this\n\n## Section\n"
    await writeFile(join(vault, "calloutonly.md"), body, "utf8")

    const outline = await readNoteOutline({ vaultPath: vault, path: "calloutonly.md" }, logger)
    expect(outline).toEqual({
      ...(await getExpectedFileMetadata("calloutonly.md")),
      leading_callout: { type: "info", title: "Scope", body: "only this" },
      max_heading_level: 2,
      headings: [
        {
          level: 2,
          text: "Section",
          bytes: Buffer.byteLength("## Section\n", "utf8"),
        },
      ],
    })
    expect("leading_content" in outline).toBe(false)
  })

  it("keeps trailing blank blockquote lines out of leading_content", async () => {
    // The rendered callout body drops these lines, but they are still callout
    // lines on disk — if the span excluded them they would surface as raw "> ".
    const body = "> [!info] Scope\n> content\n>\n>  \n\nProse.\n\n## S\n"
    await writeFile(join(vault, "blankquote.md"), body, "utf8")

    const outline = await readNoteOutline({ vaultPath: vault, path: "blankquote.md" }, logger)
    expect(outline.leading_content).toBe("Prose.")
  })

  it("surfaces the second of two stacked callouts as leading_content", async () => {
    // parseLeadingCallout claims only the first callout, so the second is
    // ordinary leading content — intended, and the shape a no-heading prepend
    // of a callout produces.
    const body = "> [!info] First\n> a\n\n> [!warning] Second\n> b\n\n## S\n"
    await writeFile(join(vault, "stacked.md"), body, "utf8")

    const outline = await readNoteOutline({ vaultPath: vault, path: "stacked.md" }, logger)
    expect(outline.leading_content).toBe("> [!warning] Second\n> b")
  })

  it("omits leading_content when the region is blank only", async () => {
    await writeFile(join(vault, "blank.md"), "\n\n## Section\n", "utf8")

    const outline = await readNoteOutline({ vaultPath: vault, path: "blank.md" }, logger)
    expect(outline).toEqual({
      ...(await getExpectedFileMetadata("blank.md")),
      max_heading_level: 2,
      headings: [
        {
          level: 2,
          text: "Section",
          bytes: Buffer.byteLength("## Section\n", "utf8"),
        },
      ],
    })
    expect("leading_content" in outline).toBe(false)
  })

  it("keeps a fenced pseudo-heading inside leading_content", async () => {
    // A naive first-heading scan would cut the region mid-fence and emit an
    // unterminated code block; deriving the boundary from parseHeadings doesn't.
    const body = "```md\n## Example\n```\n\nProse.\n\n## Real\n"
    await writeFile(join(vault, "fenced.md"), body, "utf8")

    const outline = await readNoteOutline({ vaultPath: vault, path: "fenced.md" }, logger)
    expect(outline.leading_content).toBe("```md\n## Example\n```\n\nProse.")
  })

  it("omits leading_content for a Kanban board whose only body is its settings block", async () => {
    // An empty board is all trailing `%%` comment — reporting it as leading
    // content would surface unrendered settings JSON as note text.
    const body = "\n%% kanban:settings\n```json\n{}\n```\n%%\n"
    await writeFile(join(vault, "board.md"), body, "utf8")

    expect(await readNoteOutline({ vaultPath: vault, path: "board.md" }, logger)).toEqual({
      ...(await getExpectedFileMetadata("board.md")),
      headings: [],
    })
  })

  it("keeps a board's leading note out of its trailing settings block", async () => {
    const body =
      "Board notes.\n\n## Backlog\n\n- card\n\n%% kanban:settings\n```json\n{}\n```\n%%\n"
    await writeFile(join(vault, "lanes.md"), body, "utf8")

    const outline = await readNoteOutline({ vaultPath: vault, path: "lanes.md" }, logger)
    expect(outline.leading_content).toBe("Board notes.")
  })

  it("normalizes CRLF line endings in leading_content", async () => {
    await writeFile(join(vault, "crlf.md"), "Intro line.\r\nSecond.\r\n\r\n## S\r\n", "utf8")

    const outline = await readNoteOutline({ vaultPath: vault, path: "crlf.md" }, logger)
    expect(outline.leading_content).toBe("Intro line.\nSecond.")
  })

  it("omits leading_content for a note with only frontmatter", async () => {
    await writeFile(join(vault, "fmonly.md"), "---\ntitle: A\n---\n", "utf8")

    expect(await readNoteOutline({ vaultPath: vault, path: "fmonly.md" }, logger)).toEqual({
      ...(await getExpectedFileMetadata("fmonly.md")),
      headings: [],
    })
  })

  it("surfaces a leading callout below the H1 alongside the headings", async () => {
    const body =
      "# Me\n\n> [!info] Scope of this file\n> **Contains:** identity facts.\n> **Convention:** append newest first.\n\n## Identity\n\n- a\n"
    await writeFile(join(vault, "scoped.md"), body, "utf8")

    const outline = await readNoteOutline({ vaultPath: vault, path: "scoped.md" }, logger)

    // Whole-object equality, so a spurious leading_content fails here too: when
    // the callout sits below an H1 that H1 is the first heading, leaving the
    // region above it empty.
    expect(outline).toEqual({
      ...(await getExpectedFileMetadata("scoped.md")),
      leading_callout: {
        type: "info",
        title: "Scope of this file",
        body: "**Contains:** identity facts.\n**Convention:** append newest first.",
      },
      max_heading_level: 2,
      headings: [
        { level: 1, text: "Me", bytes: Buffer.byteLength(body, "utf8") },
        {
          level: 2,
          text: "Identity",
          bytes: Buffer.byteLength("## Identity\n\n- a\n", "utf8"),
        },
      ],
    })
  })

  it("omits callout when the first body content is not a callout", async () => {
    const body = "# Title\n\nIntro prose, not a callout.\n\n## Section\n"
    await writeFile(join(vault, "nocallout.md"), body, "utf8")
    const outline = await readNoteOutline({ vaultPath: vault, path: "nocallout.md" }, logger)
    // The H1 is the first heading, so the intro prose lives inside its section
    // rather than above it — neither leading key applies.
    expect(outline).toEqual({
      ...(await getExpectedFileMetadata("nocallout.md")),
      max_heading_level: 2,
      headings: [
        { level: 1, text: "Title", bytes: Buffer.byteLength(body, "utf8") },
        {
          level: 2,
          text: "Section",
          bytes: Buffer.byteLength("## Section\n", "utf8"),
        },
      ],
    })
    expect("leading_callout" in outline).toBe(false)
    expect("leading_content" in outline).toBe(false)
  })

  it("excludes frontmatter from section line ranges", async () => {
    // The heading sits after a multi-line frontmatter block; bytes must be
    // computed on the body only, so a longer frontmatter doesn't change them.
    const body = "## Only\n\nbody\n"
    await writeFile(
      join(vault, "fm.md"),
      `---\ntitle: A\ntags:\n  - x\n  - y\n---\n${body}`,
      "utf8",
    )
    const outline = await readNoteOutline({ vaultPath: vault, path: "fm.md" }, logger)
    expect(outline).toEqual({
      ...(await getExpectedFileMetadata("fm.md")),
      max_heading_level: 2,
      headings: [{ level: 2, text: "Only", bytes: Buffer.byteLength(body, "utf8") }],
    })
  })

  it.each([
    { headingDepth: 1, listedTexts: ["Title"], headingsOmitted: 4 },
    { headingDepth: 2, listedTexts: ["Title", "First", "Second"], headingsOmitted: 2 },
    { headingDepth: 3, listedTexts: ["Title", "First", "Detail", "Second"], headingsOmitted: 1 },
  ])(
    "lists only headings down to level $headingDepth and still reports the note's deepest level",
    async ({ headingDepth, listedTexts, headingsOmitted }) => {
      // The deepest heading is not the last one, so the last heading's level is not the answer
      const body = "# Title\n\n## First\n\n### Detail\n\n#### Deep\n\n## Second\n"
      await writeFile(join(vault, "levels.md"), body, "utf8")

      const outline = await readNoteOutline(
        { vaultPath: vault, path: "levels.md", headingDepth },
        logger,
      )

      expect({ ...outline, headings: outline.headings.map((heading) => heading.text) }).toEqual({
        ...(await getExpectedFileMetadata("levels.md")),
        max_heading_level: 4,
        headings_omitted: headingsOmitted,
        headings: listedTexts,
      })
    },
  )

  it("lists headings of all six levels when no filter is given", async () => {
    const body = "# One\n\n## Two\n\n### Three\n\n#### Four\n\n##### Five\n\n###### Six\n"
    await writeFile(join(vault, "all-levels.md"), body, "utf8")

    const outline = await readNoteOutline({ vaultPath: vault, path: "all-levels.md" }, logger)

    expect({ ...outline, headings: outline.headings.map((heading) => heading.text) }).toEqual({
      ...(await getExpectedFileMetadata("all-levels.md")),
      max_heading_level: 6,
      headings: ["One", "Two", "Three", "Four", "Five", "Six"],
    })
  })

  it("lists a level-6 heading at depth 6 and leaves nothing out", async () => {
    await writeFile(join(vault, "deepest.md"), "# Title\n\n###### Deepest\n", "utf8")

    expect(
      await readNoteOutline({ vaultPath: vault, path: "deepest.md", headingDepth: 6 }, logger),
    ).toEqual({
      ...(await getExpectedFileMetadata("deepest.md")),
      max_heading_level: 6,
      headings: [
        { level: 1, text: "Title", bytes: Buffer.byteLength("# Title\n\n###### Deepest\n") },
        { level: 6, text: "Deepest", bytes: Buffer.byteLength("###### Deepest\n") },
      ],
    })
  })

  it("counts depth by a heading's own level, not from the note's shallowest heading", async () => {
    await writeFile(join(vault, "no-title.md"), "## First\n\n### Detail\n", "utf8")

    expect(
      await readNoteOutline({ vaultPath: vault, path: "no-title.md", headingDepth: 1 }, logger),
    ).toEqual({
      ...(await getExpectedFileMetadata("no-title.md")),
      max_heading_level: 3,
      headings_omitted: 2,
      headings: [],
    })
  })

  it.each([
    {
      label: "in another letter case",
      headingPrefix: "pHASE",
      listedTexts: ["Phase 1", "PHASE 2"],
    },
    { label: "with an accented letter", headingPrefix: "ÄND", listedTexts: ["Änderung"] },
    { label: "that ends in a space", headingPrefix: "Update ", listedTexts: ["Update 1"] },
  ])("lists headings that start with a prefix $label", async ({ headingPrefix, listedTexts }) => {
    // "After Phase 1" and "Updates" are the near misses a looser match would list
    const body =
      "# Phase 1\n\n## PHASE 2\n\n## After Phase 1\n\n## Änderung\n\n## Update 1\n\n## Updates\n"
    await writeFile(join(vault, "prefixes.md"), body, "utf8")

    const outline = await readNoteOutline(
      { vaultPath: vault, path: "prefixes.md", headingPrefix },
      logger,
    )

    expect({ ...outline, headings: outline.headings.map((heading) => heading.text) }).toEqual({
      ...(await getExpectedFileMetadata("prefixes.md")),
      max_heading_level: 2,
      headings_omitted: 6 - listedTexts.length,
      headings: listedTexts,
    })
  })

  it("matches a Greek prefix whose last capital sigma sits inside the heading's word", async () => {
    await writeFile(join(vault, "greek.md"), "## ΚΟΣΜΟΣ\n\n## ΚΟΡΗ\n", "utf8")

    expect(
      await readNoteOutline({ vaultPath: vault, path: "greek.md", headingPrefix: "ΚΟΣ" }, logger),
    ).toEqual({
      ...(await getExpectedFileMetadata("greek.md")),
      max_heading_level: 2,
      headings_omitted: 1,
      headings: [{ level: 2, text: "ΚΟΣΜΟΣ", bytes: Buffer.byteLength("## ΚΟΣΜΟΣ\n") }],
    })
  })

  it("matches a prefix typed with a capital sharp s to a heading written with the small one", async () => {
    await writeFile(join(vault, "sharp-s.md"), "## Straße\n\n## Strand\n", "utf8")

    expect(
      await readNoteOutline(
        { vaultPath: vault, path: "sharp-s.md", headingPrefix: "STRAẞ" },
        logger,
      ),
    ).toEqual({
      ...(await getExpectedFileMetadata("sharp-s.md")),
      max_heading_level: 2,
      headings_omitted: 1,
      headings: [{ level: 2, text: "Straße", bytes: Buffer.byteLength("## Straße\n") }],
    })
  })

  it("lists a heading only when it passes both the depth and the prefix", async () => {
    // Depth 2 alone keeps "Notes", and the prefix alone keeps "Week 1 details"
    const body = "## Week 1\n\n### Week 1 details\n\n## Notes\n"
    await writeFile(join(vault, "both-filters.md"), body, "utf8")

    const outline = await readNoteOutline(
      { vaultPath: vault, path: "both-filters.md", headingDepth: 2, headingPrefix: "week" },
      logger,
    )

    // Its bytes still count the child heading the filters left out, as a section read returns it
    expect(outline).toEqual({
      ...(await getExpectedFileMetadata("both-filters.md")),
      max_heading_level: 3,
      headings_omitted: 2,
      headings: [
        {
          level: 2,
          text: "Week 1",
          bytes: Buffer.byteLength("## Week 1\n\n### Week 1 details\n"),
        },
      ],
    })
  })

  it("keeps the leading callout and leading text as they are when no heading matches", async () => {
    const body = "> [!info] Map\n> read this first\n\nIntro.\n\n## Section\n\nbody\n"
    await writeFile(join(vault, "no-match.md"), body, "utf8")

    expect(
      await readNoteOutline(
        { vaultPath: vault, path: "no-match.md", headingPrefix: "missing" },
        logger,
      ),
    ).toEqual({
      ...(await getExpectedFileMetadata("no-match.md")),
      leading_callout: { type: "info", title: "Map", body: "read this first" },
      leading_content: "Intro.",
      max_heading_level: 2,
      headings_omitted: 1,
      headings: [],
    })
  })

  it("omits both heading counts for a filtered note with no headings", async () => {
    await writeFile(join(vault, "no-headings.md"), "just prose\n", "utf8")

    const outline = await readNoteOutline(
      { vaultPath: vault, path: "no-headings.md", headingDepth: 2, headingPrefix: "a" },
      logger,
    )

    expect(outline).toEqual({
      ...(await getExpectedFileMetadata("no-headings.md")),
      leading_content: "just prose",
      headings: [],
    })
    expect("max_heading_level" in outline).toBe(false)
    expect("headings_omitted" in outline).toBe(false)
  })

  it("logs how many headings it listed beside how many the filters left out", async () => {
    const body = "Intro.\n\n## Week 1\n\nbody\n\n### Detail\n\n## Notes\n"
    await writeFile(join(vault, "logged.md"), body, "utf8")
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())

    await readNoteOutline({ vaultPath: vault, path: "logged.md", headingPrefix: "week" }, logger)

    expect(infoSpy).toHaveBeenCalledTimes(1)
    expect(infoSpy).toHaveBeenCalledWith("read note outline", {
      path: "logged.md",
      headingCount: 1,
      headingsOmitted: 2,
      hasCallout: false,
      hasLeadingContent: true,
      fileBytes: Buffer.byteLength(body, "utf8"),
      totalSectionBytes: Buffer.byteLength("## Week 1\n\nbody\n\n### Detail\n", "utf8"),
    })
  })

  it("throws note not found for a missing path", async () => {
    await expect(readNoteOutline({ vaultPath: vault, path: "missing.md" }, logger)).rejects.toThrow(
      new Error('note not found: "missing.md"'),
    )
  })
})

describe("readNoteSection", () => {
  const board = "# Board\n\n## Active\n\n- [ ] task A\n\n## Done\n\n- [x] task B\n"

  beforeEach(async () => {
    await writeFile(join(vault, "board.md"), board, "utf8")
  })

  it("returns the heading line plus its body, stopping at the next same-level heading", async () => {
    const section = await readNoteSection(
      { vaultPath: vault, path: "board.md", heading: "Active" },
      logger,
    )
    expect(section).toBe("## Active\n\n- [ ] task A\n")
  })

  it("includes child headings in a parent section", async () => {
    const body = "## Parent\n\nintro\n\n### Child\n\nchild body\n\n## Sibling\n\nx\n"
    await writeFile(join(vault, "nested.md"), body, "utf8")
    const section = await readNoteSection(
      { vaultPath: vault, path: "nested.md", heading: "Parent" },
      logger,
    )
    expect(section).toBe("## Parent\n\nintro\n\n### Child\n\nchild body\n")
  })

  it("disambiguates duplicate headings via heading_level", async () => {
    // "Notes" appears as both an H2 and an H3; heading_level picks the H3.
    const body = "## Notes\n\ntop notes\n\n## Other\n\n### Notes\n\nsub notes\n"
    await writeFile(join(vault, "dup.md"), body, "utf8")
    const section = await readNoteSection(
      { vaultPath: vault, path: "dup.md", heading: "Notes", headingLevel: 3 },
      logger,
    )
    expect(section).toBe("### Notes\n\nsub notes\n")
  })

  it("excludes a trailing Kanban %% settings block from the last section", async () => {
    const withSettings = "## Active\n\n- [ ] task\n\n%% kanban:settings\n```\n{}\n```\n%%\n"
    await writeFile(join(vault, "kanban.md"), withSettings, "utf8")
    const section = await readNoteSection(
      { vaultPath: vault, path: "kanban.md", heading: "Active" },
      logger,
    )
    // The blank line before the %% block is absorbed too — no dangling blank.
    expect(section).toBe("## Active\n\n- [ ] task")
  })

  it("throws and lists available headings when the heading is not found", async () => {
    await expect(
      readNoteSection({ vaultPath: vault, path: "board.md", heading: "Missing" }, logger),
    ).rejects.toThrow(
      new Error('heading not found: "Missing". Available headings: # Board, ## Active, ## Done'),
    )
  })

  it("throws ambiguous when two headings share text and level", async () => {
    const body = "## Dup\n\na\n\n## Dup\n\nb\n"
    await writeFile(join(vault, "amb.md"), body, "utf8")
    await expect(
      readNoteSection({ vaultPath: vault, path: "amb.md", heading: "Dup" }, logger),
    ).rejects.toThrow(
      new Error('ambiguous heading: "Dup" matches 2 sections: ## Dup (line 1), ## Dup (line 5)'),
    )
  })

  it("names file lines in the ambiguity error for a note with properties", async () => {
    await writeFile(
      join(vault, "amb-props.md"),
      "---\na: 1\nb: 2\n---\n## Notes\nx\n## Notes\ny\n",
      "utf8",
    )
    await expect(
      readNoteSection({ vaultPath: vault, path: "amb-props.md", heading: "Notes" }, logger),
    ).rejects.toThrow(
      new Error(
        'ambiguous heading: "Notes" matches 2 sections: ## Notes (line 5), ## Notes (line 7)',
      ),
    )
  })

  it("throws note not found for a missing path", async () => {
    await expect(
      readNoteSection({ vaultPath: vault, path: "missing.md", heading: "Active" }, logger),
    ).rejects.toThrow(new Error('note not found: "missing.md"'))
  })

  it("throws heading cannot be empty for an empty heading", async () => {
    await expect(
      readNoteSection({ vaultPath: vault, path: "board.md", heading: "" }, logger),
    ).rejects.toThrow(new Error("heading cannot be empty"))
  })

  it("reads a section of a note whose properties block holds a list", async () => {
    const content = "---\n- a\n- b\n---\n## Plan\nStep one\n\n## Later\nStep two\n"
    await writeFile(join(vault, "list-block.md"), content, "utf8")
    // A merge refuses this block, so the read below shows that reads still accept it
    expect(describeMergeRefusal(content)).toEqual({
      kind: "not-key-value",
      message: LIST_BLOCK_MESSAGE,
    })

    const section = await readNoteSection(
      { vaultPath: vault, path: "list-block.md", heading: "Plan" },
      logger,
    )
    expect(section).toBe("## Plan\nStep one\n")
  })

  it("reads a section of a note whose properties block is not valid YAML", async () => {
    await writeFile(
      join(vault, "broken-block.md"),
      "---\ntitle: [unclosed\n---\n## Plan\nStep one\n\n## Later\nStep two\n",
      "utf8",
    )
    // The properties read refuses this block, so the section read below skips it
    const propertiesRefusal = await captureRejection(
      readNoteProperties({ vaultPath: vault, path: "broken-block.md" }, logger),
    )
    expect(describeRefusal(propertiesRefusal)).toEqual({
      kind: "invalid-yaml",
      message: UNCLOSED_FLOW_MESSAGE,
    })

    const section = await readNoteSection(
      { vaultPath: vault, path: "broken-block.md", heading: "Plan" },
      logger,
    )
    expect(section).toBe("## Plan\nStep one\n")
  })

  it("returns a section of a CRLF note with LF line breaks", async () => {
    const content = "---\r\ntitle: C\r\n---\r\n## Plan\r\nStep one\r\n\r\n## Later\r\nStep two\r\n"
    await writeFile(join(vault, "crlf.md"), content, "utf8")

    const section = await readNoteSection(
      { vaultPath: vault, path: "crlf.md", heading: "Plan" },
      logger,
    )
    expect(section).toBe("## Plan\nStep one\n")
  })
})

// ── Concurrent writes ─────────────────────────────────────────

describe("concurrent writes (exclusive lock)", () => {
  it("rejects the second write when two writeNote calls target the same file", async () => {
    await writeFile(join(vault, "race.md"), "---\ntitle: Race\n---\n\nBody.\n", "utf8")

    // Promise.allSettled preserves input order; withExclusiveFileLock throws
    // synchronously, so the first call acquires the lock and the second rejects.
    const [first, second] = await Promise.allSettled([
      vaultFs.writeNote(
        {
          vaultPath: vault,
          path: "race.md",
          body: "Body.",
          properties: { alpha: "a" },
          overwrite: true,
          windowsBindMount: false,
        },
        logger,
      ),
      vaultFs.writeNote(
        {
          vaultPath: vault,
          path: "race.md",
          body: "Body.",
          properties: { beta: "b" },
          overwrite: true,
          windowsBindMount: false,
        },
        logger,
      ),
    ])

    expect(first.status).toBe("fulfilled")
    expect(second).toEqual({
      status: "rejected",
      reason: new Error("concurrent write in progress"),
    })
  })

  it("rejects the second write when two updateProperties calls target the same note", async () => {
    await writeFile(join(vault, "props.md"), "---\ntitle: Props\n---\n\nBody.\n", "utf8")

    const [first, second] = await Promise.allSettled([
      vaultFs.updateProperties(
        {
          vaultPath: vault,
          path: "props.md",
          properties: { one: 1 },
        },
        logger,
      ),
      vaultFs.updateProperties(
        {
          vaultPath: vault,
          path: "props.md",
          properties: { two: 2 },
        },
        logger,
      ),
    ])

    expect(first.status).toBe("fulfilled")
    expect(second).toEqual({
      status: "rejected",
      reason: new Error("concurrent write in progress"),
    })
  })

  it("rejects the second delete when two deleteNote calls target the same note", async () => {
    await writeFile(join(vault, "doomed.md"), "body\n", "utf8")

    // The lock — not the unlink — must reject the loser. The second call
    // fails with the concurrent-write message, not the ENOENT a second
    // unlink of an already-deleted file would raise.
    const [first, second] = await Promise.allSettled([
      deleteNote(
        {
          vaultPath: vault,
          path: "doomed.md",
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
      deleteNote(
        {
          vaultPath: vault,
          path: "doomed.md",
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ])

    expect(first.status).toBe("fulfilled")
    expect(second).toEqual({
      status: "rejected",
      reason: new Error("concurrent write in progress"),
    })
    // Assert ENOENT specifically — it proves the first delete removed the
    // file, not that the read failed for some unrelated reason.
    await expect(readFile(join(vault, "doomed.md"), "utf8")).rejects.toThrow(/ENOENT/)
  })

  it("rejects a delete while a write is in flight on the same note", async () => {
    await writeFile(join(vault, "contested.md"), "original\n", "utf8")

    // Without the delete lock this interleaving resurrects the note — the
    // write reads the file, the delete unlinks it, and the write's
    // atomic-rename recreates it. The delete must fail fast instead.
    const [write, del] = await Promise.allSettled([
      writeNote(
        {
          vaultPath: vault,
          path: "contested.md",
          body: "updated",
          overwrite: true,
          windowsBindMount: false,
        },
        logger,
      ),
      deleteNote(
        {
          vaultPath: vault,
          path: "contested.md",
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ])

    expect(write.status).toBe("fulfilled")
    expect(del).toEqual({ status: "rejected", reason: new Error("concurrent write in progress") })
    // The write landed and the note survived.
    expect(parseNote(await readFile(join(vault, "contested.md"), "utf8")).content).toBe("updated\n")
  })

  it("rejects a write while a delete is in flight on the same note", async () => {
    await writeFile(join(vault, "vanishing.md"), "original\n", "utf8")

    const [del, write] = await Promise.allSettled([
      deleteNote(
        {
          vaultPath: vault,
          path: "vanishing.md",
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
      writeNote(
        {
          vaultPath: vault,
          path: "vanishing.md",
          body: "resurrected?",
          overwrite: true,
          windowsBindMount: false,
        },
        logger,
      ),
    ])

    expect(del.status).toBe("fulfilled")
    expect(write).toEqual({ status: "rejected", reason: new Error("concurrent write in progress") })
    // The delete won — the note stays deleted (ENOENT specifically, so an
    // unrelated read failure can't stand in for "the note is gone").
    await expect(readFile(join(vault, "vanishing.md"), "utf8")).rejects.toThrow(/ENOENT/)
  })

  it("releases the lock after a delete so the path can be recreated", async () => {
    await writeFile(join(vault, "reborn.md"), "first life\n", "utf8")

    await deleteNote(
      {
        vaultPath: vault,
        path: "reborn.md",
        protectedPaths: [],
        pruneEmptyFolders: false,
        trashOption: "system",
      },
      logger,
    )
    // The delete actually removed the file — the recreate below isn't just
    // overwriting a note the delete never touched.
    await expect(readFile(join(vault, "reborn.md"), "utf8")).rejects.toThrow(/ENOENT/)

    await writeNote(
      { vaultPath: vault, path: "reborn.md", body: "second life", windowsBindMount: false },
      logger,
    )
    expect(parseNote(await readFile(join(vault, "reborn.md"), "utf8")).content).toBe(
      "second life\n",
    )
  })
})

describe("readAsset", () => {
  it("reads a binary file whole with its byte count and lowercased extension", async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])
    await writeFile(join(vault, "photo.PNG"), bytes)
    const asset = await readAsset({ vaultPath: vault, path: "photo.PNG", maxBytes: 1024 }, logger)
    expect(asset).toEqual({ buffer: bytes, bytes: 6, extension: ".png" })
  })

  it("reports the extension of the file read, not of a trailing dot segment", async () => {
    const bytes = Buffer.from([0x89, 0x50])
    await writeFile(join(vault, "photo.PNG"), bytes)

    await expect(
      readAsset({ vaultPath: vault, path: "photo.PNG/.", maxBytes: 1024 }, logger),
    ).resolves.toEqual({ buffer: bytes, bytes: 2, extension: ".png" })
  })

  it("rejects a .md path as not a file", async () => {
    await writeFile(join(vault, "note.md"), "# note", "utf8")
    await expect(
      readAsset({ vaultPath: vault, path: "note.md", maxBytes: 1024 }, logger),
    ).rejects.toThrow(new Error('not a file: "note.md" is a markdown note'))
  })

  it("reads a file whose extension is .md in another letter case", async () => {
    const bytes = Buffer.from("# Readme\n", "utf8")
    await writeFile(join(vault, "README.MD"), bytes)

    await expect(
      readAsset({ vaultPath: vault, path: "README.MD", maxBytes: 1024 }, logger),
    ).resolves.toEqual({ buffer: bytes, bytes: 9, extension: ".md" })
  })

  it.each([
    { label: "a trailing slash", path: "note.md/" },
    { label: "a trailing dot segment", path: "note.md/." },
  ])("rejects a .md path hidden behind $label", async ({ path }) => {
    await writeFile(join(vault, "note.md"), "# note", "utf8")
    await expect(readAsset({ vaultPath: vault, path, maxBytes: 1024 }, logger)).rejects.toThrow(
      new Error(`not a file: "${path}" is a markdown note`),
    )
  })

  it("blocks path traversal out of the vault", async () => {
    await expect(
      readAsset({ vaultPath: vault, path: "../outside.png", maxBytes: 1024 }, logger),
    ).rejects.toThrow(new Error('path traversal blocked: "../outside.png" escapes vault root'))
  })

  it("rejects a missing file as file not found", async () => {
    await expect(
      readAsset({ vaultPath: vault, path: "ghost.png", maxBytes: 1024 }, logger),
    ).rejects.toThrow(new Error('file not found: "ghost.png"'))
  })

  it("reports a path through a file as not found, never the server's path", async () => {
    await writeFile(join(vault, "photo.png"), Buffer.from([0x89]))
    await expect(
      readAsset({ vaultPath: vault, path: "photo.png/inner.png", maxBytes: 1024 }, logger),
    ).rejects.toThrow(new Error('file not found: "photo.png/inner.png"'))
  })

  it("rejects a file that grew between its size check and the read", async () => {
    await writeFile(join(vault, "growing.bin"), "123456", "utf8")
    // Report one byte fewer than the file holds, as a write landing right
    // after the stat would
    vi.mocked(stat).mockImplementationOnce(async (path) => {
      const realStats = await stat(path)
      return Object.assign(realStats, { size: realStats.size - 1 })
    })
    await expect(
      readAsset({ vaultPath: vault, path: "growing.bin", maxBytes: 1024 }, logger),
    ).rejects.toThrow(
      new Error(
        'file changed while reading: "growing.bin" grew past its measured size — retry the read',
      ),
    )
  })

  it("rejects a file over the byte cap before reading it", async () => {
    await writeFile(join(vault, "big.bin"), "12345678901", "utf8")
    await expect(
      readAsset({ vaultPath: vault, path: "big.bin", maxBytes: 10 }, logger),
    ).rejects.toThrow(
      new Error(
        'file too large: "big.bin" is 11 bytes (cap 10 bytes — raise MAX_FILE_BYTES to read larger files)',
      ),
    )
  })
})

describe("statAssets", () => {
  it("returns each path's byte size in input order", async () => {
    await writeFile(join(vault, "a.png"), "12345", "utf8")
    await writeFile(join(vault, "b.canvas"), "12", "utf8")
    const statted = await statAssets({ vaultPath: vault, paths: ["a.png", "b.canvas"] }, logger)
    expect(statted).toEqual([
      { path: "a.png", bytes: 5 },
      { path: "b.canvas", bytes: 2 },
    ])
  })

  it("drops a path that vanished instead of throwing", async () => {
    await writeFile(join(vault, "kept.png"), "1234", "utf8")
    const statted = await statAssets(
      { vaultPath: vault, paths: ["kept.png", "vanished.png"] },
      logger,
    )
    expect(statted).toEqual([{ path: "kept.png", bytes: 4 }])
  })
})

describe("hidden paths", () => {
  // Fixtures are created ON DISK so that if the guard were removed, every
  // call below would succeed — the tests then fail because the operation
  // resolved, never via a coincidental "not found" (wrong-error pass).
  const createHiddenFixtures = async () => {
    await mkdir(join(vault, ".obsidian", "plugins", "some-plugin"), {
      recursive: true,
    })
    await writeFile(
      join(vault, ".obsidian", "plugins", "some-plugin", "data.json"),
      '{"apiKey":"fake-fixture-secret"}',
      "utf8",
    )
    await mkdir(join(vault, ".trash"), { recursive: true })
    await writeFile(join(vault, ".trash", "secret.md"), "# Secret\n", "utf8")
  }

  it("readNote rejects a note inside a hidden folder", async () => {
    await createHiddenFixtures()
    await expect(readNote({ vaultPath: vault, path: ".trash/secret.md" }, logger)).rejects.toThrow(
      new Error('hidden path blocked: ".trash/secret.md" targets a hidden file or folder'),
    )
  })

  it("readNoteOutline rejects a note inside a hidden folder", async () => {
    await createHiddenFixtures()
    await expect(
      readNoteOutline({ vaultPath: vault, path: ".trash/secret.md" }, logger),
    ).rejects.toThrow(
      new Error('hidden path blocked: ".trash/secret.md" targets a hidden file or folder'),
    )
  })

  it("readNoteSection rejects a note inside a hidden folder", async () => {
    await createHiddenFixtures()
    await expect(
      readNoteSection({ vaultPath: vault, path: ".trash/secret.md", heading: "Secret" }, logger),
    ).rejects.toThrow(
      new Error('hidden path blocked: ".trash/secret.md" targets a hidden file or folder'),
    )
  })

  it("readNoteProperties rejects a note inside a hidden folder", async () => {
    await createHiddenFixtures()
    await expect(
      readNoteProperties({ vaultPath: vault, path: ".trash/secret.md" }, logger),
    ).rejects.toThrow(
      new Error('hidden path blocked: ".trash/secret.md" targets a hidden file or folder'),
    )
  })

  it("readAsset rejects a plugin data file inside .obsidian", async () => {
    await createHiddenFixtures()
    await expect(
      readAsset(
        {
          vaultPath: vault,
          path: ".obsidian/plugins/some-plugin/data.json",
          maxBytes: 1024,
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'hidden path blocked: ".obsidian/plugins/some-plugin/data.json" targets a hidden file or folder',
      ),
    )
  })

  it("writeNote rejects a hidden path and creates nothing on disk", async () => {
    await expect(
      writeNote(
        { vaultPath: vault, path: ".secret/new.md", body: "# New\n", windowsBindMount: false },
        logger,
      ),
    ).rejects.toThrow(
      new Error('hidden path blocked: ".secret/new.md" targets a hidden file or folder'),
    )
    expect(await readdir(vault)).toEqual([])
  })

  it("writeNote rejects a folder whose first visible character is a dot and creates nothing on disk", async () => {
    const path = `${String.fromCodePoint(0xfeff)}.probe/new.md`

    await expect(
      writeNote({ vaultPath: vault, path, body: "# New\n", windowsBindMount: false }, logger),
    ).rejects.toThrow(new Error(`hidden path blocked: "${path}" targets a hidden file or folder`))
    expect(await readdir(vault)).toEqual([])
  })

  it("updateProperties rejects a note inside a hidden folder", async () => {
    await createHiddenFixtures()
    await expect(
      updateProperties(
        { vaultPath: vault, path: ".trash/secret.md", properties: { a: 1 } },
        logger,
      ),
    ).rejects.toThrow(
      new Error('hidden path blocked: ".trash/secret.md" targets a hidden file or folder'),
    )
  })

  it("deleteNote rejects a note inside a hidden folder and leaves it on disk", async () => {
    await createHiddenFixtures()
    await expect(
      deleteNote(
        {
          vaultPath: vault,
          path: ".trash/secret.md",
          protectedPaths: [],
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error('hidden path blocked: ".trash/secret.md" targets a hidden file or folder'),
    )
    expect(await readFile(join(vault, ".trash", "secret.md"), "utf8")).toBe("# Secret\n")
  })

  it("listNotes rejects an explicitly hidden folder", async () => {
    await createHiddenFixtures()
    await expect(listNotes({ vaultPath: vault, folder: ".obsidian" }, logger)).rejects.toThrow(
      new Error('hidden path blocked: ".obsidian" targets a hidden file or folder'),
    )
  })

  it("listAssets rejects an explicitly hidden folder", async () => {
    await createHiddenFixtures()
    await expect(listAssets({ vaultPath: vault, folder: ".obsidian" }, logger)).rejects.toThrow(
      new Error('hidden path blocked: ".obsidian" targets a hidden file or folder'),
    )
  })

  it("rejects a traversal-normalized path that lands in a hidden folder", async () => {
    await createHiddenFixtures()
    await expect(
      readAsset(
        {
          vaultPath: vault,
          path: "notes/../.obsidian/plugins/some-plugin/data.json",
          maxBytes: 1024,
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'hidden path blocked: "notes/../.obsidian/plugins/some-plugin/data.json" targets a hidden file or folder',
      ),
    )
  })

  it("accepts a './'-prefixed path to a visible note", async () => {
    await mkdir(join(vault, "notes"), { recursive: true })
    await writeFile(join(vault, "notes", "plan.md"), "# Plan\n", "utf8")
    const note = await readNote({ vaultPath: vault, path: "notes/./plan.md" }, logger)
    expect(note).toBe("# Plan\n")
  })

  it("accepts an interior-dot folder name as visible", async () => {
    await mkdir(join(vault, "notes", "version.2"), { recursive: true })
    await writeFile(join(vault, "notes", "version.2", "file.md"), "# V2\n", "utf8")
    const note = await readNote({ vaultPath: vault, path: "notes/version.2/file.md" }, logger)
    expect(note).toBe("# V2\n")
  })
})

describe("guards on the entry a path opens", () => {
  // Each alias is a spelling no folder lists, whose lstat the stub answers
  // with another entry's identity, as a mount that opens one entry under two
  // spellings would. Nothing exists at an alias for any other call, so an
  // operation the guard fails to stop ends in a different error.
  const createAliasedFixtures = async (): Promise<void> => {
    await mkdir(join(vault, ".trash"), { recursive: true })
    await writeFile(join(vault, ".trash", "secret.md"), "# Secret\n", "utf8")
    await mkdir(join(vault, ".obsidian"), { recursive: true })
    await writeFile(join(vault, ".obsidian", "app.json"), "{}", "utf8")
    await mkdir(join(vault, "About Me"), { recursive: true })
    await writeFile(join(vault, "About Me", "keep.md"), "keep", "utf8")
    await writeFile(join(vault, "About Me", "keep.txt"), "keep", "utf8")
    await mkdir(join(vault, "Open"), { recursive: true })
    await writeFile(join(vault, "Open", "note.md"), "note", "utf8")
    stubLstatAliases(
      new Map([
        [join(vault, "alias-of-trash"), join(vault, ".trash")],
        [join(vault, "alias-of-obsidian"), join(vault, ".obsidian")],
        [join(vault, "alias-of-about-me"), join(vault, "About Me")],
        [join(vault, "Open", "alias-of-note"), join(vault, "Open", "note.md")],
      ]),
    )
  }

  const hiddenAliasError = (path: string): Error => {
    return new Error(`hidden path blocked: "${path}" targets a hidden file or folder`)
  }

  const deleteOptions = (path: string) => {
    return {
      vaultPath: vault,
      path,
      protectedPaths: ["About Me"],
      pruneEmptyFolders: false,
      trashOption: "none" as const,
    }
  }

  it("readNote reports a spelling no listed name carries before reading", async () => {
    await mkdir(join(vault, "Projects"), { recursive: true })
    await writeFile(join(vault, "Projects", "Plan.md"), "plan", "utf8")
    stubZeroInodes(new Map([[join(vault, "projects"), join(vault, "Projects")]]))

    await expect(readNote({ vaultPath: vault, path: "projects/Plan.md" }, logger)).rejects.toThrow(
      new Error(
        'ENOENT: "projects/Plan.md" matches no name its folder lists; use the spelling a listing returns',
      ),
    )
    expect(readFile).not.toHaveBeenCalledWith(join(vault, "projects/Plan.md"), "utf8")
  })

  it("deleteNote reports a spelling no listed name carries and leaves the note", async () => {
    await mkdir(join(vault, "Projects"), { recursive: true })
    await writeFile(join(vault, "Projects", "Plan.md"), "plan", "utf8")
    stubZeroInodes(new Map([[join(vault, "projects"), join(vault, "Projects")]]))

    await expect(deleteNote(deleteOptions("projects/Plan.md"), logger)).rejects.toThrow(
      new Error(
        'ENOENT: "projects/Plan.md" matches no name its folder lists; use the spelling a listing returns',
      ),
    )
    expect(await readFile(join(vault, "Projects", "Plan.md"), "utf8")).toBe("plan")
  })

  it("readNote refuses an alias of a hidden folder before reading", async () => {
    await createAliasedFixtures()

    await expect(
      readNote({ vaultPath: vault, path: "alias-of-trash/secret.md" }, logger),
    ).rejects.toThrow(hiddenAliasError("alias-of-trash/secret.md"))
    expect(readFile).not.toHaveBeenCalledWith(join(vault, "alias-of-trash/secret.md"), "utf8")
  })

  it("readNoteOutline refuses an alias of a hidden folder before reading", async () => {
    await createAliasedFixtures()

    await expect(
      readNoteOutline({ vaultPath: vault, path: "alias-of-trash/secret.md" }, logger),
    ).rejects.toThrow(hiddenAliasError("alias-of-trash/secret.md"))
    expect(readFile).not.toHaveBeenCalledWith(join(vault, "alias-of-trash/secret.md"), "utf8")
  })

  it("readNoteSection refuses an alias of a hidden folder before reading", async () => {
    await createAliasedFixtures()

    await expect(
      readNoteSection(
        { vaultPath: vault, path: "alias-of-trash/secret.md", heading: "Secret" },
        logger,
      ),
    ).rejects.toThrow(hiddenAliasError("alias-of-trash/secret.md"))
    expect(readFile).not.toHaveBeenCalledWith(join(vault, "alias-of-trash/secret.md"), "utf8")
  })

  it("readNoteProperties refuses an alias of a hidden folder before reading", async () => {
    await createAliasedFixtures()

    await expect(
      readNoteProperties({ vaultPath: vault, path: "alias-of-trash/secret.md" }, logger),
    ).rejects.toThrow(hiddenAliasError("alias-of-trash/secret.md"))
    expect(readFile).not.toHaveBeenCalledWith(join(vault, "alias-of-trash/secret.md"), "utf8")
  })

  it("writeNote refuses an alias of a hidden folder before reading", async () => {
    await createAliasedFixtures()

    await expect(
      writeNote(
        {
          vaultPath: vault,
          path: "alias-of-trash/secret.md",
          body: "# New\n",
          windowsBindMount: false,
        },
        logger,
      ),
    ).rejects.toThrow(hiddenAliasError("alias-of-trash/secret.md"))
    expect(readFile).not.toHaveBeenCalledWith(join(vault, "alias-of-trash/secret.md"), "utf8")
  })

  it("writeNote refuses an alias of a hidden folder and creates nothing", async () => {
    await createAliasedFixtures()
    const entriesBefore = await readdir(vault)

    await expect(
      writeNote(
        {
          vaultPath: vault,
          path: "alias-of-trash/new.md",
          body: "# New\n",
          windowsBindMount: false,
        },
        logger,
      ),
    ).rejects.toThrow(hiddenAliasError("alias-of-trash/new.md"))
    expect(await readdir(vault)).toEqual(entriesBefore)
  })

  it("updateProperties refuses an alias of a hidden folder before reading", async () => {
    await createAliasedFixtures()

    await expect(
      updateProperties(
        { vaultPath: vault, path: "alias-of-trash/secret.md", properties: { a: 1 } },
        logger,
      ),
    ).rejects.toThrow(hiddenAliasError("alias-of-trash/secret.md"))
    expect(readFile).not.toHaveBeenCalledWith(join(vault, "alias-of-trash/secret.md"), "utf8")
  })

  it("replaceProperties refuses an alias of a hidden folder before reading", async () => {
    await createAliasedFixtures()

    await expect(
      replaceProperties(
        { vaultPath: vault, path: "alias-of-trash/secret.md", properties: { a: 1 } },
        logger,
      ),
    ).rejects.toThrow(hiddenAliasError("alias-of-trash/secret.md"))
    expect(readFile).not.toHaveBeenCalledWith(join(vault, "alias-of-trash/secret.md"), "utf8")
  })

  it("listNotes refuses an alias of a hidden folder before listing it", async () => {
    await createAliasedFixtures()

    await expect(listNotes({ vaultPath: vault, folder: "alias-of-trash" }, logger)).rejects.toThrow(
      hiddenAliasError("alias-of-trash"),
    )
    expect(readdir).not.toHaveBeenCalledWith(join(vault, "alias-of-trash"), {
      recursive: true,
      withFileTypes: true,
    })
  })

  it("listAssets refuses an alias of a hidden folder before listing it", async () => {
    await createAliasedFixtures()

    await expect(
      listAssets({ vaultPath: vault, folder: "alias-of-obsidian" }, logger),
    ).rejects.toThrow(hiddenAliasError("alias-of-obsidian"))
    expect(readdir).not.toHaveBeenCalledWith(join(vault, "alias-of-obsidian"), {
      recursive: true,
      withFileTypes: true,
    })
  })

  it("deleteNote refuses an alias of a hidden folder and leaves the note", async () => {
    await createAliasedFixtures()

    await expect(deleteNote(deleteOptions("alias-of-trash/secret.md"), logger)).rejects.toThrow(
      hiddenAliasError("alias-of-trash/secret.md"),
    )
    expect(await readFile(join(vault, ".trash", "secret.md"), "utf8")).toBe("# Secret\n")
  })

  it("deleteAsset refuses an alias of a hidden folder and leaves the file", async () => {
    await createAliasedFixtures()

    await expect(deleteAsset(deleteOptions("alias-of-obsidian/app.json"), logger)).rejects.toThrow(
      hiddenAliasError("alias-of-obsidian/app.json"),
    )
    expect(await readFile(join(vault, ".obsidian", "app.json"), "utf8")).toBe("{}")
  })

  it("deleteNote refuses an alias of a protected folder and leaves the note", async () => {
    await createAliasedFixtures()

    await expect(deleteNote(deleteOptions("alias-of-about-me/keep.md"), logger)).rejects.toThrow(
      new Error('cannot delete protected path "alias-of-about-me/keep.md"'),
    )
    expect(await readFile(join(vault, "About Me", "keep.md"), "utf8")).toBe("keep")
  })

  it("deleteNote refuses an alias of a protected folder whose stored name differs from its setting and leaves the note", async () => {
    // isProtectedPath reads a no-break space as a plain one, but no lookup of
    // "About Me" opens this folder.
    await mkdir(join(vault, "About\u00a0Me"), { recursive: true })
    await writeFile(join(vault, "About\u00a0Me", "keep.md"), "keep", "utf8")
    stubLstatAliases(new Map([[join(vault, "alias-of-about-me"), join(vault, "About\u00a0Me")]]))

    await expect(deleteNote(deleteOptions("alias-of-about-me/keep.md"), logger)).rejects.toThrow(
      new Error('cannot delete protected path "alias-of-about-me/keep.md"'),
    )
    expect(await readFile(join(vault, "About\u00a0Me", "keep.md"), "utf8")).toBe("keep")
  })

  it("deleteAsset refuses an alias of a protected folder and leaves the file", async () => {
    await createAliasedFixtures()

    await expect(deleteAsset(deleteOptions("alias-of-about-me/keep.txt"), logger)).rejects.toThrow(
      new Error('cannot delete protected path "alias-of-about-me/keep.txt"'),
    )
    expect(await readFile(join(vault, "About Me", "keep.txt"), "utf8")).toBe("keep")
  })

  it("deleteAsset refuses a spelling of a note in a hidden folder as hidden, not as a note", async () => {
    await mkdir(join(vault, ".trash"), { recursive: true })
    await writeFile(join(vault, ".trash", "secret.md"), "# Secret\n", "utf8")
    // The spelling ends in neither ".md" nor a hidden name, so only the stored
    // names show that it opens a note inside a hidden folder.
    stubLstatAliases(
      new Map([
        [join(vault, "alias-of-trash"), join(vault, ".trash")],
        // The walk looks each later segment up under the stored folder name
        [join(vault, ".trash", "secret-note"), join(vault, ".trash", "secret.md")],
      ]),
    )

    await expect(deleteAsset(deleteOptions("alias-of-trash/secret-note"), logger)).rejects.toThrow(
      hiddenAliasError("alias-of-trash/secret-note"),
    )
    expect(await readFile(join(vault, ".trash", "secret.md"), "utf8")).toBe("# Secret\n")
  })

  it("deleteAsset refuses an alias of a note and leaves the note", async () => {
    await createAliasedFixtures()

    await expect(deleteAsset(deleteOptions("Open/alias-of-note"), logger)).rejects.toThrow(
      new Error('not a file: "Open/alias-of-note" is a markdown note'),
    )
    expect(await readFile(join(vault, "Open", "note.md"), "utf8")).toBe("note")
  })
})
