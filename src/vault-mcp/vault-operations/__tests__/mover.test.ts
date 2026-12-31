import { describe, it, expect, vi, onTestFinished } from "vitest"
import {
  chmod,
  rm,
  writeFile,
  mkdir,
  readFile,
  readdir,
  stat,
  lstat,
  link,
  readlink,
  symlink,
  rename,
  unlink,
} from "node:fs/promises"
import {
  CHILD_DEADLINE_MS,
  runScriptInChild,
} from "../../../__tests__/helpers/run-script-in-child.js"
import {
  measureWorkerHeapGrowth,
  readNumberDetail,
} from "../../../__tests__/helpers/measure-worker-heap.js"
import { mkdtempSync } from "node:fs"
import { basename, join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { mover } from "../mover.js"
import { links } from "../../obsidian-markdown/links.js"
import { vaultFs, atomicCopyFileExclusive, atomicWriteFile } from "../vault-filesystem.js"
import { vaultPatcher } from "../vault-patcher.js"
import { UnkeepableOpeningBlockError } from "../../obsidian-markdown/frontmatter.js"
import { withExclusiveFileLock } from "../file-write-lock.js"
import { statOrNull } from "../../../utils/fs.js"
import { runsAsRoot } from "../../../__tests__/runs-as-root.js"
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
import { captureRejection } from "./helpers/capture-rejection.js"
import { entryExists } from "./helpers/entry-exists.js"
import { stubLstatAliases, stubZeroInodes } from "./helpers/stub-entry-identity.js"
import { stubRenameWait } from "./helpers/stub-rename-wait.js"
import type { MoveParams } from "../mover.js"
import type { Logger } from "../../../logger.js"

// The modules are spy-wrapped so single tests can shape the aliased-path
// disk probes and fail specific rename/write calls while every other call
// keeps the real implementation.
vi.mock("../../../utils/fs.js", { spy: true })
vi.mock("node:fs/promises", { spy: true })
vi.mock("../vault-filesystem.js", { spy: true })
// helpers/stub-rename-wait.ts stubs the wait of a spelling rename
vi.mock("node:timers/promises", { spy: true })

const PROTECTED = ["About Me", "Daily Notes"] as const

/** What the tool layer hands the mover on the local image, where no Sync client
 *  shares the container. Only a spelling rename reads it, and
 *  spelling-renamer.test.ts covers the other image. */
const LOCAL_IMAGE_INPUTS: Pick<MoveParams, "syncClient"> = {
  syncClient: { kind: "unknown" },
}

/** The refusal of a move that changes only the spelling of a folder's name. */
const folderSpellingError = (folder: string): Error => {
  return new Error(
    `cannot change only the spelling of the folder "${folder}": Obsidian Sync or some devices can't keep the two spellings apart; keep "${folder}", or move to a folder with a clearly different name`,
  )
}

/** U+FEFF, which a Windows editor can write at the start of a UTF-8 file. */
const BYTE_ORDER_MARK = "\uFEFF"

/** A name one byte under the 255-byte name limit of APFS and ext4. */
const NAME_ONE_BYTE_UNDER_LIMIT = `${"n".repeat(251)}.md`

/** A Logger whose methods are spies, so a test can assert on its log calls
 *  (vi.mocked(logger.info)…) without touching the shared logger singleton.
 *  child() returns the same mock so any childed logger is asserted on too. */
const createLoggerMock = (): Logger => {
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

/** Creates an isolated temp vault for a single test — removed automatically when
 *  the test finishes — plus a per-test logger mock and helpers bound to them. Each
 *  test calls this for its own vault, so there is no shared mutable state. */
const setupVault = () => {
  const vault = mkdtempSync(join(tmpdir(), "mover-test-"))
  onTestFinished(() => rm(vault, { recursive: true, force: true }))
  const logger = createLoggerMock()

  const writeFixture = async (path: string, content: string): Promise<void> => {
    const fullPath = join(vault, path)
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, content, "utf8")
  }

  const readNote = (path: string): Promise<string> => readFile(join(vault, path), "utf8")

  /** Writes a non-markdown file's bytes as they are, with no encoding. */
  const writeBytes = async (path: string, bytes: Buffer): Promise<void> => {
    const fullPath = join(vault, path)
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, bytes)
  }

  const readBytes = (path: string): Promise<Buffer> => readFile(join(vault, path))

  const noteExists = (path: string): Promise<boolean> => entryExists(join(vault, path))

  /** True when a folder still exists in the vault — used to assert pruning. */
  const folderExists = (path: string): Promise<boolean> => noteExists(path)

  /** Moves a note, snapshotting the pre-move path lists the way the tool does.
   *  Named params mirror mover.moveNote so call sites are self-describing;
   *  vault plumbing and the defaults (no links from the index, no pruning, no
   *  Windows mode) are filled in here. */
  const moveNote = async (params: {
    oldPath: string
    newPath: string
    backlinkSources?: string[]
    linksNamingDestination?: ReadonlyArray<{ source: string; rawTarget: string }>
    pruneEmptyFolders?: boolean
    windowsBindMount?: boolean
  }) =>
    mover.moveNote(
      {
        vaultPath: vault,
        oldPath: params.oldPath,
        newPath: params.newPath,
        protectedPaths: PROTECTED,
        backlinkSources: params.backlinkSources ?? [],
        linksNamingDestination: params.linksNamingDestination ?? [],
        allNotePaths: await vaultFs.listNotes({ vaultPath: vault }, logger),
        allAssetPaths: await vaultFs.listAssets({ vaultPath: vault }, logger),
        pruneEmptyFolders: params.pruneEmptyFolders ?? false,
        windowsBindMount: params.windowsBindMount ?? false,
        ...LOCAL_IMAGE_INPUTS,
      },
      logger,
    )

  /** Moves a non-markdown file the way moveNote above moves a note. */
  const moveFile = async (params: {
    oldPath: string
    newPath: string
    backlinkSources?: string[]
    linksNamingDestination?: ReadonlyArray<{ source: string; rawTarget: string }>
    pruneEmptyFolders?: boolean
    windowsBindMount?: boolean
    maxTextBytes?: number
  }) => {
    return mover.moveFile(
      {
        vaultPath: vault,
        oldPath: params.oldPath,
        newPath: params.newPath,
        protectedPaths: PROTECTED,
        backlinkSources: params.backlinkSources ?? [],
        linksNamingDestination: params.linksNamingDestination ?? [],
        allNotePaths: await vaultFs.listNotes({ vaultPath: vault }, logger),
        allAssetPaths: await vaultFs.listAssets({ vaultPath: vault }, logger),
        pruneEmptyFolders: params.pruneEmptyFolders ?? false,
        windowsBindMount: params.windowsBindMount ?? false,
        ...LOCAL_IMAGE_INPUTS,
        ...(params.maxTextBytes && { maxTextBytes: params.maxTextBytes }),
      },
      logger,
    )
  }

  return {
    vault,
    logger,
    writeFixture,
    writeBytes,
    readNote,
    readBytes,
    noteExists,
    folderExists,
    moveNote,
    moveFile,
  }
}

it("refuses a move through a link to the data folder", async () => {
  const root = mkdtempSync(join(tmpdir(), "linked-move-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const vaultPath = join(root, "vault")
  const data = join(root, "data")
  await mkdir(vaultPath)
  await mkdir(data)
  await writeFile(join(data, "state.md"), "server state")
  await symlink(data, join(vaultPath, "linked"))
  vi.stubEnv("INDEX_DB_PATH", join(data, "index.db"))
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const moveLogger = createLoggerMock()
  await expect(
    mover.moveNote(
      {
        vaultPath,
        oldPath: "linked/state.md",
        newPath: "moved.md",
        protectedPaths: [],
        backlinkSources: [],
        linksNamingDestination: [],
        allNotePaths: ["linked/state.md"],
        allAssetPaths: [],
        pruneEmptyFolders: false,
        windowsBindMount: false,
        syncClient: { kind: "unknown" },
      },
      moveLogger,
    ),
  ).rejects.toThrow(
    new Error(
      'path traversal blocked: "linked/state.md" follows a link to the server\'s own files',
    ),
  )
  expect(await readFile(join(data, "state.md"), "utf8")).toBe("server state")
  expect(await entryExists(join(vaultPath, "moved.md"))).toBe(false)
})

describe("moveNote — file relocation", () => {
  it("writes the note at the new path and removes the old one", async () => {
    const { writeFixture, moveNote, noteExists, readNote } = setupVault()
    await writeFixture("Inbox/Draft.md", "Just a body.\n")

    await moveNote({ oldPath: "Inbox/Draft.md", newPath: "Inbox/Spec.md" })

    expect(await noteExists("Inbox/Draft.md")).toBe(false)
    expect(await readNote("Inbox/Spec.md")).toBe("Just a body.\n")
  })

  it("creates destination parent folders that do not yet exist", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Inbox/Draft.md", "Body.\n")

    await moveNote({
      oldPath: "Inbox/Draft.md",
      newPath: "Projects/Specs/Draft.md",
    })

    expect(await readNote("Projects/Specs/Draft.md")).toBe("Body.\n")
  })

  it("returns the full move summary for a move with no backlinks", async () => {
    const { writeFixture, moveNote } = setupVault()
    await writeFixture("Inbox/Draft.md", "Body.\n")

    const result = await moveNote({
      oldPath: "Inbox/Draft.md",
      newPath: "Done/Draft.md",
    })

    expect(result).toEqual({
      moved_to: "Done/Draft.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("keeps the note's permission bits at its new path", async () => {
    const { vault, writeFixture, moveNote } = setupVault()
    await writeFixture("Private.md", "# Private\n")
    // A new file's mode is 0o666 less the umask, so it never has an execute
    // bit and a write that skipped the mode can't match 0o750 by chance.
    await chmod(join(vault, "Private.md"), 0o750)

    await moveNote({ oldPath: "Private.md", newPath: "Moved/Private.md" })

    const movedMode = (await stat(join(vault, "Moved/Private.md"))).mode & 0o7777
    expect(movedMode).toBe(0o750)
  })

  it("moves a note to a name one byte under the filesystem's name limit", async () => {
    const { vault, writeFixture, moveNote, noteExists, readNote } = setupVault()
    await writeFixture("Draft.md", "Body.\n")

    await moveNote({ oldPath: "Draft.md", newPath: NAME_ONE_BYTE_UNDER_LIMIT })

    expect(await noteExists("Draft.md")).toBe(false)
    expect(await readNote(NAME_ONE_BYTE_UNDER_LIMIT)).toBe("Body.\n")
    expect(await readdir(vault)).toEqual([NAME_ONE_BYTE_UNDER_LIMIT])
  })
})

describe("moveNote — a backslash in a backlink source's stored name", () => {
  // A Linux tool can store "\" inside a name. The source "a\b.md" sits at the
  // vault root beside a folder note "a/b.md" that does not link to the target,
  // so reading the "\" as a separator would rewrite or scan the wrong note.
  const writeLiteralSourceAndDecoy = async (
    writeFixture: (path: string, content: string) => Promise<void>,
  ): Promise<void> => {
    await writeFixture("Target.md", "Target body.\n")
    await writeFixture("a\\b.md", "See [[Target]].\n")
    await writeFixture("a/b.md", "Unrelated.\n")
  }

  it("rewrites the stored name the search index reports as a source", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeLiteralSourceAndDecoy(writeFixture)

    const result = await moveNote({
      oldPath: "Target.md",
      newPath: "Moved.md",
      backlinkSources: ["a\\b.md"],
    })

    expect(result).toEqual({
      moved_to: "Moved.md",
      links_updated: 1,
      updated_notes: ["a\\b.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("a\\b.md")).toBe("See [[Moved]].\n")
    expect(await readNote("a/b.md")).toBe("Unrelated.\n")
  })

  it("finds and rewrites the stored name when the index has not reported it", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeLiteralSourceAndDecoy(writeFixture)

    const result = await moveNote({ oldPath: "Target.md", newPath: "Moved.md" })

    expect(result).toEqual({
      moved_to: "Moved.md",
      links_updated: 1,
      updated_notes: ["a\\b.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("a\\b.md")).toBe("See [[Moved]].\n")
    expect(await readNote("a/b.md")).toBe("Unrelated.\n")
  })
})

describe("moveNote — a backslash in a caller's path", () => {
  it("moves a note named with the separator spelling of its folder path", async () => {
    const { writeFixture, moveNote, readNote, noteExists } = setupVault()
    await writeFixture("Inbox/Draft.md", "Body.\n")

    const result = await moveNote({ oldPath: "Inbox\\Draft.md", newPath: "Done\\Draft.md" })

    expect(result).toEqual({
      moved_to: "Done/Draft.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await noteExists("Inbox/Draft.md")).toBe(false)
    expect(await readNote("Done/Draft.md")).toBe("Body.\n")
  })

  it("prunes the source folder the separator spelling names", async () => {
    const { writeFixture, moveNote, readNote, folderExists } = setupVault()
    await writeFixture("Inbox/Draft.md", "Body.\n")

    const result = await moveNote({
      oldPath: "Inbox\\Draft.md",
      newPath: "Draft.md",
      pruneEmptyFolders: true,
    })

    expect(result).toEqual({
      moved_to: "Draft.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 1,
    })
    expect(await folderExists("Inbox")).toBe(false)
    expect(await readNote("Draft.md")).toBe("Body.\n")
  })
})

describe("moveNote — link rewriting forms", () => {
  it("rewrites a bare wikilink on rename", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "See [[Foo]] for details.\n")

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("See [[Bar]] for details.\n")
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("leaves a bare wikilink untouched on a folder move when the short name stays unambiguous", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "See [[Foo]] for details.\n")

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Archive/Foo.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("See [[Foo]] for details.\n")
    expect(result).toEqual({
      moved_to: "Archive/Foo.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a full vault-path wikilink to the new path", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Projects/Foo.md", "content\n")
    await writeFixture("Hub.md", "See [[Projects/Foo]] here.\n")

    await moveNote({
      oldPath: "Projects/Foo.md",
      newPath: "Archive/Foo.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("See [[Archive/Foo]] here.\n")
  })

  it("rewrites a folder-path wikilink whose letter case differs from the moved note's path", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Folder/Real.md", "content\n")
    await writeFixture("src.md", "See [[folder/real]] here.\n")

    const result = await moveNote({
      oldPath: "Folder/Real.md",
      newPath: "Other/Real.md",
      backlinkSources: ["src.md"],
    })

    expect(result).toEqual({
      moved_to: "Other/Real.md",
      links_updated: 1,
      updated_notes: ["src.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("src.md")).toBe("See [[Other/Real]] here.\n")
  })

  it("leaves a bare wikilink in another letter case alone on a move that keeps the file name", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Folder/Real.md", "content\n")
    await writeFixture("src.md", "See [[real]] and [[folder/real]].\n")

    const result = await moveNote({
      oldPath: "Folder/Real.md",
      newPath: "Other/Real.md",
      backlinkSources: ["src.md"],
    })

    expect(result).toEqual({
      moved_to: "Other/Real.md",
      links_updated: 1,
      updated_notes: ["src.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("src.md")).toBe("See [[real]] and [[Other/Real]].\n")
  })

  it("keeps the source-relative form of a wikilink whose letter case differs from the moved note's path", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Notes/Sub/Target.md", "content\n")
    await writeFixture("Notes/Hub.md", "See [[sub/target]] here.\n")

    const result = await moveNote({
      oldPath: "Notes/Sub/Target.md",
      newPath: "Notes/Sub/Renamed.md",
      backlinkSources: ["Notes/Hub.md"],
    })

    expect(result).toEqual({
      moved_to: "Notes/Sub/Renamed.md",
      links_updated: 1,
      updated_notes: ["Notes/Hub.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Notes/Hub.md")).toBe("See [[Sub/Renamed]] here.\n")
  })

  it("preserves an alias when rewriting a wikilink", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "See [[Foo|the foo note]].\n")

    await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("See [[Bar|the foo note]].\n")
  })

  it("preserves a heading anchor when rewriting a wikilink", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "Jump to [[Foo#Setup]].\n")

    await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("Jump to [[Bar#Setup]].\n")
  })

  it("preserves the embed marker when rewriting an embed", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "![[Foo]]\n")

    await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("![[Bar]]\n")
  })

  it("rewrites a markdown link, preserving its text and re-encoding spaces", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old Note.md", "content\n")
    await writeFixture("Hub.md", "Read the [summary](Old%20Note.md) now.\n")

    await moveNote({
      oldPath: "Old Note.md",
      newPath: "New Note.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("Read the [summary](New%20Note.md) now.\n")
  })

  it("rewrites a markdown embed whose raw percent sign Obsidian keeps undecoded", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("100%.md", "content\n")
    await writeFixture("Hub.md", "Progress: ![n](100%.md)\n")

    const result = await moveNote({
      oldPath: "100%.md",
      newPath: "99%.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("Progress: ![n](99%25.md)\n")
    expect(result).toEqual({
      moved_to: "99%.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("percent-encodes a space and keeps balanced parentheses raw in a rewritten markdown link", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Hub.md", "Read the [summary](Old.md) now.\n")

    await moveNote({
      oldPath: "Old.md",
      newPath: "New (Draft).md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("Read the [summary](New%20(Draft).md) now.\n")
  })

  it("leaves a markdown asset link untouched while rewriting a note link beside it", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Hub.md", "See [doc](report.pdf) and [summary](Old.md).\n")

    const result = await moveNote({
      oldPath: "Old.md",
      newPath: "New.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("See [doc](report.pdf) and [summary](New.md).\n")
    expect(result).toEqual({
      moved_to: "New.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("leaves the moved note's own relative markdown asset link untouched while rewriting its relative note link", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("A/Sibling.md", "sibling\n")
    await writeFixture("B/Draft.md", "![img](../assets/photo.png) and [sib](../A/Sibling.md).\n")

    const result = await moveNote({
      oldPath: "B/Draft.md",
      newPath: "C/Deep/Draft.md",
    })

    // The relative note link is rewritten to keep resolving from the new
    // folder; the relative asset link stays unchanged because no asset file
    // exists in this fixture — the link is unresolved, so moveNote leaves
    // it alone.
    expect(await readNote("C/Deep/Draft.md")).toBe(
      "![img](../assets/photo.png) and [sib](../../A/Sibling.md).\n",
    )
    expect(result).toEqual({
      moved_to: "C/Deep/Draft.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a wikilink stored in a frontmatter property", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", '---\nrelated:\n  - "[[Foo]]"\n---\nBody\n')

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe('---\nrelated:\n  - "[[Bar]]"\n---\nBody\n')
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a wikilink with an escaped pipe in a table cell", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    const table = ["| Link | Topic |", "| --- | --- |", "| [[Foo\\|display]] | A topic |"].join(
      "\n",
    )
    await writeFixture("Hub.md", `${table}\n`)

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    const expected = ["| Link | Topic |", "| --- | --- |", "| [[Bar\\|display]] | A topic |"].join(
      "\n",
    )
    expect(await readNote("Hub.md")).toBe(`${expected}\n`)
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites multiple escaped pipe wikilinks in a single table", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    const table = [
      "| Link | Topic |",
      "| --- | --- |",
      "| [[Foo\\|first]] | Row 1 |",
      "| [[Foo\\|second]] | Row 2 |",
    ].join("\n")
    await writeFixture("Hub.md", `${table}\n`)

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    const expected = [
      "| Link | Topic |",
      "| --- | --- |",
      "| [[Bar\\|first]] | Row 1 |",
      "| [[Bar\\|second]] | Row 2 |",
    ].join("\n")
    expect(await readNote("Hub.md")).toBe(`${expected}\n`)
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 2,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a wikilink that a `]]` inside a code span closes", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("a `.md", "content\n")
    await writeFixture("Hub.md", "See [[a `]]` b]].\n")

    const result = await moveNote({
      oldPath: "a `.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("See [[Bar]]` b]].\n")
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites wikilinks whose target, heading or alias holds a lone `]` inside a code span", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("a `]` b.md", "content\n")
    await writeFixture("Hub.md", "See [[a `]` b]], [[a `]` b#h `]` c]] and [[a `]` b|x `]` c]].\n")

    const result = await moveNote({
      oldPath: "a `]` b.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("See [[Bar]], [[Bar#h `]` c]] and [[Bar|x `]` c]].\n")
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 3,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a wikilink whose alias is empty because a `]]` inside a code span closes it", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "See [[Foo#h `|]]` c]].\n")

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("See [[Bar#h `|]]` c]].\n")
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("keeps a path-form wikilink's folder when the note's name ends in a capital sigma", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("F/ΟΣ.md", "content\n")
    await writeFixture("Hub.md", "See [[F/ΟΣ]].\n")

    const result = await moveNote({
      oldPath: "F/ΟΣ.md",
      newPath: "G/ΟΣ.md",
      backlinkSources: ["Hub.md"],
    })

    // Σ before "/" lowercases to ς and before ".md" to σ, so the form is read
    // with the fold on both sides.
    expect(await readNote("Hub.md")).toBe("See [[G/ΟΣ]].\n")
    expect(result).toEqual({
      moved_to: "G/ΟΣ.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites wikilinks that a `]]` inside a code span in the heading or alias closes", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "See [[Foo#h `]]` c]] and [[Foo|x `]]` c]].\n")

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("See [[Bar#h `]]` c]] and [[Bar|x `]]` c]].\n")
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 2,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a table link with a space before its escaped pipe", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "| [[Foo \\|display]] | A topic |\n")

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("| [[Bar\\|display]] | A topic |\n")
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a link with a space after its escaped pipe's backslash", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "See [[Foo\\ |display]].\n")

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("See [[Bar\\ |display]].\n")
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("keeps the backslash before a heading when it rewrites a link", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "See [[Foo\\#h]].\n")

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("See [[Bar\\#h]].\n")
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("preserves an escaped pipe in a non-table context", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "See [[Foo\\|display text]].\n")

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("See [[Bar\\|display text]].\n")
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("preserves a heading anchor adjacent to an escaped pipe during rewrite", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    const table = ["| Link | Topic |", "| --- | --- |", "| [[Foo#Setup\\|link]] | A topic |"].join(
      "\n",
    )
    await writeFixture("Hub.md", `${table}\n`)

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    const expected = [
      "| Link | Topic |",
      "| --- | --- |",
      "| [[Bar#Setup\\|link]] | A topic |",
    ].join("\n")
    expect(await readNote("Hub.md")).toBe(`${expected}\n`)
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a source-relative wikilink in another folder", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("B/Target.md", "content\n")
    await writeFixture("A/Note.md", "Up and over to [[../B/Target]].\n")

    await moveNote({
      oldPath: "B/Target.md",
      newPath: "B/Renamed.md",
      backlinkSources: ["A/Note.md"],
    })

    expect(await readNote("A/Note.md")).toBe("Up and over to [[../B/Renamed]].\n")
  })

  it("rewrites the moved note's own relative link so it still resolves from the new folder", async () => {
    const { writeFixture, moveNote, noteExists, readNote } = setupVault()
    await writeFixture("A/Sibling.md", "sibling\n")
    await writeFixture("B/Target.md", "Points to [[../A/Sibling]].\n")

    const result = await moveNote({
      oldPath: "B/Target.md",
      newPath: "C/Deep/Target.md",
    })

    expect(await noteExists("B/Target.md")).toBe(false)
    expect(await readNote("C/Deep/Target.md")).toBe("Points to [[../../A/Sibling]].\n")
    expect(result).toEqual({
      moved_to: "C/Deep/Target.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("upgrades a bare wikilink to a full path when the new basename is no longer unique", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Common.md", "the other common\n")
    await writeFixture("Inbox/Special.md", "content\n")
    await writeFixture("Hub.md", "See [[Special]].\n")

    await moveNote({
      oldPath: "Inbox/Special.md",
      newPath: "Archive/Common.md",
      backlinkSources: ["Hub.md"],
    })

    // A bare [[Common]] would resolve to the root Common.md, so the rewrite must
    // use the full path to keep pointing at the moved note.
    expect(await readNote("Hub.md")).toBe("See [[Archive/Common]].\n")
  })
})

describe("moveNote — markdown link destinations", () => {
  /** A line linking Old (v1).md in angle-bracket, titled and escaped forms,
   *  with a code span after the links. */
  const HUB_LINE = '[a](<Old (v1).md>) [b](Old%20(v1).md "tip") [c](Old%20\\(v1\\).md) and `code`'

  // Each case holds the line a move to newPath writes in place of HUB_LINE,
  // and the links Obsidian 1.15.1 stores for that line, recorded by running
  // its worker as a black box.
  const destinationCases = [
    {
      newPath: "New (Draft).md",
      written: '[a](<New (Draft).md>) [b](New%20(Draft).md "tip") [c](New%20(Draft).md) and `code`',
      obsidian: ["New (Draft).md", "New (Draft).md", "New (Draft).md"],
    },
    {
      newPath: "My Note.md",
      written: '[a](<My Note.md>) [b](My%20Note.md "tip") [c](My%20Note.md) and `code`',
      obsidian: ["My Note.md", "My Note.md", "My Note.md"],
    },
    {
      newPath: "Q&A.md",
      written: '[a](<Q&%41.md>) [b](Q&%41.md "tip") [c](Q&%41.md) and `code`',
      obsidian: ["Q&A.md", "Q&A.md", "Q&A.md"],
    },
    {
      newPath: "R+D @ Home.md",
      written:
        '[a](<R+D @ Home.md>) [b](R+D%20@%20Home.md "tip") [c](R+D%20@%20Home.md) and `code`',
      obsidian: ["R+D @ Home.md", "R+D @ Home.md", "R+D @ Home.md"],
    },
    {
      newPath: "A &amp; B.md",
      written:
        '[a](<A &%61mp; B.md>) [b](A%20&%61mp;%20B.md "tip") [c](A%20&%61mp;%20B.md) and `code`',
      obsidian: ["A &amp; B.md", "A &amp; B.md", "A &amp; B.md"],
    },
    {
      newPath: "A &amplt; B.md",
      written:
        '[a](<A &%61mplt; B.md>) [b](A%20&%61mplt;%20B.md "tip") [c](A%20&%61mplt;%20B.md) and `code`',
      obsidian: ["A &amplt; B.md", "A &amplt; B.md", "A &amplt; B.md"],
    },
    {
      newPath: "meeting_notes.md",
      written:
        '[a](<meeting_notes.md>) [b](meeting_notes.md "tip") [c](meeting_notes.md) and `code`',
      obsidian: ["meeting_notes.md", "meeting_notes.md", "meeting_notes.md"],
    },
    {
      newPath: "a__b.md",
      written: '[a](<a\\_\\_b.md>) [b](a\\_\\_b.md "tip") [c](a\\_\\_b.md) and `code`',
      obsidian: ["a__b.md", "a__b.md", "a__b.md"],
    },
    {
      newPath: "x$y.md",
      written: '[a](<x\\$y.md>) [b](x\\$y.md "tip") [c](x\\$y.md) and `code`',
      obsidian: ["x$y.md", "x$y.md", "x$y.md"],
    },
    {
      newPath: "a`b`c.md",
      written: '[a](<a%60b%60c.md>) [b](a%60b%60c.md "tip") [c](a%60b%60c.md) and `code`',
      obsidian: ["a`b`c.md", "a`b`c.md", "a`b`c.md"],
    },
    {
      newPath: "_draft_.md",
      written: '[a](<\\_draft\\_.md>) [b](\\_draft\\_.md "tip") [c](\\_draft\\_.md) and `code`',
      obsidian: ["_draft_.md", "_draft_.md", "_draft_.md"],
    },
    {
      newPath: "Plan_(v2).md",
      written: '[a](<Plan\\_(v2).md>) [b](Plan\\_(v2).md "tip") [c](Plan\\_(v2).md) and `code`',
      obsidian: ["Plan_(v2).md", "Plan_(v2).md", "Plan_(v2).md"],
    },
    {
      newPath: "a<b>c.md",
      written: '[a](<a%3Cb%3Ec.md>) [b](a\\<b\\>c.md "tip") [c](a\\<b\\>c.md) and `code`',
      obsidian: ["a<b>c.md", "a<b>c.md", "a<b>c.md"],
      advisories: [
        `Windows and Android can't store "<" and ">" in a name, so "a<b>c.md" can't be kept on a device that runs either; a name without them can.`,
      ],
    },
    {
      newPath: "Half (open.md",
      written:
        '[a](<Half (open.md>) [b](Half%20%28open.md "tip") [c](Half%20%28open.md) and `code`',
      obsidian: ["Half (open.md", "Half (open.md", "Half (open.md"],
    },
  ]

  it.each(destinationCases)(
    "rewrites angle, titled and escaped links in their own forms on a move to $newPath",
    async ({ newPath, written, advisories }) => {
      const { writeFixture, moveNote, readNote } = setupVault()
      await writeFixture("Old (v1).md", "content\n")
      await writeFixture("Hub.md", `${HUB_LINE}\n`)

      const result = await moveNote({
        oldPath: "Old (v1).md",
        newPath,
        backlinkSources: ["Hub.md"],
      })

      expect(await readNote("Hub.md")).toBe(`${written}\n`)
      expect(result).toEqual({
        moved_to: newPath,
        links_updated: 3,
        updated_notes: ["Hub.md"],
        pruned_empty_folders: 0,
        ...(advisories && { advisories }),
      })
    },
  )

  it.each(destinationCases)(
    "writes links to $newPath that Obsidian and extraction both read back as that path",
    ({ newPath, written, obsidian }) => {
      expect(obsidian).toEqual([newPath, newPath, newPath])
      expect(links.extractFromBody(written)).toEqual([newPath])
    },
  )

  it("keeps a heading written as a character reference when the target moves", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Hub.md", "See [x](Old&num;Heading).\n")

    await moveNote({ oldPath: "Old.md", newPath: "New.md", backlinkSources: ["Hub.md"] })

    expect(await readNote("Hub.md")).toBe("See [x](New&num;Heading).\n")
  })

  it("writes a markdown link's full path when its bare name has a leading space Obsidian trims", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Z/Old.md", "content\n")
    await writeFixture("Src.md", "See [x](Old.md).\n")

    const result = await moveNote({
      oldPath: "Z/Old.md",
      newPath: "A/ b.md",
      backlinkSources: ["Src.md"],
    })

    // The bare name ` b.md` resolves but reads back trimmed as `b.md`.
    expect(await readNote("Src.md")).toBe("See [x](A/%20b.md).\n")
    expect(result).toEqual({
      moved_to: "A/ b.md",
      links_updated: 1,
      updated_notes: ["Src.md"],
      pruned_empty_folders: 0,
    })
  })

  it("leaves a link with a reserved escape alone, since Obsidian reads it as another path", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Q&A.md", "content\n")
    await writeFixture("Hub.md", "Old [x](Q%26A.md) and new [y](Q&%41.md).\n")

    const result = await moveNote({ oldPath: "Q&A.md", newPath: "New.md", backlinkSources: [] })

    expect(await readNote("Hub.md")).toBe("Old [x](Q%26A.md) and new [y](New.md).\n")
    expect(result).toEqual({
      moved_to: "New.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  const unindexedCases = [
    {
      label: "a link around an image",
      oldPath: "Old.md",
      link: "[![Changelog](badge.svg)](Old.md)",
      rewritten: "[![Changelog](badge.svg)](New.md)",
    },
    {
      // The index leaves the link out, so no indexed source ever names this note.
      label: "a wikilink inside a Templater expression",
      oldPath: "Old.md",
      link: '<% tp.file.include("[[Old]]") %>',
      rewritten: '<% tp.file.include("[[New]]") %>',
    },
    {
      label: "a markdown link inside a Templater expression",
      oldPath: "Old.md",
      link: '<%* tR += "[x](Old.md)" %>',
      rewritten: '<%* tR += "[x](New.md)" %>',
    },
    {
      label: "a name that holds a lone `]`",
      oldPath: "[A] Title.md",
      link: "[[[A] Title#Part [1]|see [it]]]",
      rewritten: "[[New#Part [1]|see [it]]]",
    },
    {
      label: "an empty alias",
      oldPath: "Old.md",
      link: "[[Old|]]",
      rewritten: "[[New|]]",
    },
    {
      label: "a character reference",
      oldPath: "A&B.md",
      link: "[x](A&amp;B.md)",
      rewritten: "[x](New.md)",
    },
    {
      label: "a mixed escape",
      oldPath: "a(b)c.md",
      link: "[x](a%28b\\)c.md)",
      rewritten: "[x](New.md)",
    },
    {
      label: "an escaped parenthesis",
      oldPath: "a(b.md",
      link: "[x](a\\(b.md)",
      rewritten: "[x](New.md)",
    },
    {
      label: "a no-break space",
      oldPath: "a b.md",
      link: "[x](<a\u00a0b.md>)",
      rewritten: "[x](<New.md>)",
    },
    {
      label: "the encoder's reserved characters",
      oldPath: "R+D @ Home.md",
      link: "[x](R+D%20@%20Home.md)",
      rewritten: "[x](New.md)",
    },
    {
      label: "the encoder's character reference",
      oldPath: "A &amp; B.md",
      link: "[x](A%20&%61mp;%20B.md)",
      rewritten: "[x](New.md)",
    },
    {
      label: "a multi-byte escape beside escaped parentheses",
      oldPath: "Café (1).md",
      link: "[x](Caf%C3%A9%20\\(1\\).md)",
      rewritten: "[x](New.md)",
    },
    {
      label: "a mixed escape beside a malformed escape in another link",
      oldPath: "a(b)c.md",
      link: "[y](%E9.md) and [x](a%28b\\)c.md)",
      rewritten: "[y](%E9.md) and [x](New.md)",
    },
    {
      // Lowercased alone the name ends in ς, and before .md in σ.
      label: "a capital sigma ending the name before the extension",
      oldPath: "ΟΣ.md",
      link: "[x](ΟΣ.md)",
      rewritten: "[x](New.md)",
    },
    {
      // The link lowercases to a final ς and the stem before .md to σ, so
      // only the fold on the view side finds the link.
      label: "a wikilink whose name ends in a capital sigma",
      oldPath: "ΟΔΟΣ.md",
      link: "[[ΟΔΟΣ]]",
      rewritten: "[[New]]",
    },
  ]

  it.each(unindexedCases)(
    "finds and rewrites an unindexed note linking with $label",
    async ({ oldPath, link, rewritten }) => {
      const { writeFixture, moveNote, readNote } = setupVault()
      await writeFixture(oldPath, "content\n")
      await writeFixture("Linker.md", `See ${link}.\n`)

      const result = await moveNote({ oldPath, newPath: "New.md", backlinkSources: [] })

      expect(await readNote("Linker.md")).toBe(`See ${rewritten}.\n`)
      expect(result).toEqual({
        moved_to: "New.md",
        links_updated: 1,
        updated_notes: ["Linker.md"],
        pruned_empty_folders: 0,
      })
    },
  )

  it("finds and rewrites an unindexed Canvas whose text card escapes the name", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("a__b.md", "content\n")
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"See [x](a\\\\_\\\\_b.md)","x":0,"y":0,"width":250,"height":60}',
      ]),
    )

    const result = await moveNote({ oldPath: "a__b.md", newPath: "New.md", backlinkSources: [] })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"See [x](New.md)","x":0,"y":0,"width":250,"height":60}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "New.md",
      links_updated: 1,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
  })
})

describe("moveNote — selectivity (must-not-rewrite cases)", () => {
  it("rewrites only the link to the moved note, leaving unrelated links intact", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Keep.md", "keep\n")
    await writeFixture("Hub.md", "Both [[Foo]] and [[Keep]] matter.\n")

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("Both [[Bar]] and [[Keep]] matter.\n")
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("does not rewrite a link inside a fenced code block", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    const body = "Real link [[Foo]].\n\n```\nExample: [[Foo]] in code\n```\n"
    await writeFixture("Hub.md", body)

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe(
      "Real link [[Bar]].\n\n```\nExample: [[Foo]] in code\n```\n",
    )
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("does not rewrite a link inside an inline code span", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "Use `[[Foo]]` syntax to link [[Foo]].\n")

    await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("Use `[[Foo]]` syntax to link [[Bar]].\n")
  })

  it("rewrites a markdown link that sits between two code spans holding a link opener", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "Type `[a](<` then [b](Foo.md) then `>)` to close.\n")

    await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("Type `[a](<` then [b](Bar.md) then `>)` to close.\n")
  })

  it("rewrites a wikilink that sits between two code spans holding wikilink brackets", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "Open with `[[a` then [[Foo]] then close with `]]`.\n")

    await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("Open with `[[a` then [[Bar]] then close with `]]`.\n")
  })

  it("rewrites a markdown link after a prose bracket whose closer sits in a code span", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Hub.md", "Type [ to open, `]` to close, or read [the guide](Old.md).\n")

    await moveNote({ oldPath: "Old.md", newPath: "New.md", backlinkSources: ["Hub.md"] })

    expect(await readNote("Hub.md")).toBe(
      "Type [ to open, `]` to close, or read [the guide](New.md).\n",
    )
  })

  it("rewrites a markdown link's destination and leaves a wikilink in its title as text", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Hub.md", 'See [x](<Old.md> "[[Old]]") here.\n')

    const result = await moveNote({
      oldPath: "Old.md",
      newPath: "New.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe('See [x](<New.md> "[[Old]]") here.\n')
    expect(result).toEqual({
      moved_to: "New.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("reads backticks in a markdown destination as part of the name, so another note's move leaves it", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("`draft`Old.md", "content\n")
    await writeFixture("Hub.md", "See [x](<`draft`Old.md>) here.\n")

    const result = await moveNote({
      oldPath: "Old.md",
      newPath: "New.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("See [x](<`draft`Old.md>) here.\n")
    expect(result).toEqual({
      moved_to: "New.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a markdown link to a note whose name holds backticks", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("`draft`Old.md", "content\n")
    await writeFixture("Hub.md", "See [x](<`draft`Old.md>) here.\n")

    await moveNote({ oldPath: "`draft`Old.md", newPath: "Final.md", backlinkSources: ["Hub.md"] })

    expect(await readNote("Hub.md")).toBe("See [x](<Final.md>) here.\n")
  })

  it("rewrites a markdown link whose title holds a code span, keeping the title as written", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Hub.md", 'See [x](Old.md "run `npm test` first") here.\n')

    await moveNote({ oldPath: "Old.md", newPath: "New.md", backlinkSources: ["Hub.md"] })

    expect(await readNote("Hub.md")).toBe('See [x](New.md "run `npm test` first") here.\n')
  })

  it("rewrites a wikilink after a markdown destination that a code span ends", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Hub.md", 'See [x](b.md `foo` "[[Old]]") here.\n')

    await moveNote({ oldPath: "Old.md", newPath: "New.md", backlinkSources: ["Hub.md"] })

    expect(await readNote("Hub.md")).toBe('See [x](b.md `foo` "[[New]]") here.\n')
  })

  it("rewrites a markdown link whose heading holds a wikilink as one link", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("x.md", "content\n")
    await writeFixture("Hub.md", "See [x](x.md#[[x]]) here\n")

    const result = await moveNote({
      oldPath: "x.md",
      newPath: "y.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("See [x](y.md#[[x]]) here\n")
    expect(result).toEqual({
      moved_to: "y.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites an image, a wikilink and the link around both in one line", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Hub.md", "See [![a](Old.md) and [[Old]]](<Old.md> 'tip').\n")

    const result = await moveNote({
      oldPath: "Old.md",
      newPath: "A longer name.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe(
      "See [![a](A%20longer%20name.md) and [[A longer name]]](<A longer name.md> 'tip').\n",
    )
    expect(result).toEqual({
      moved_to: "A longer name.md",
      links_updated: 3,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("leaves an escaped wikilink as text", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Hub.md", "Write \\[[Old]] to reach [[Old]].\n")

    const result = await moveNote({
      oldPath: "Old.md",
      newPath: "New.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("Write \\[[Old]] to reach [[New]].\n")
    expect(result).toEqual({
      moved_to: "New.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a self-link inside a Templater expression in the moved note", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", '<% tp.file.include("[[Old]]") %>\n')

    const result = await moveNote({ oldPath: "Old.md", newPath: "New.md" })

    expect(await readNote("New.md")).toBe('<% tp.file.include("[[New]]") %>\n')
    expect(result).toEqual({
      moved_to: "New.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites links inside a Templater expression in a note it rewrites for a link outside one", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture(
      "Hub.md",
      'See [[Old]].\n<% tp.file.include("[[Old]]") %> and <% "[x](Old.md)" %>\n',
    )

    const result = await moveNote({
      oldPath: "Old.md",
      newPath: "New.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe(
      'See [[New]].\n<% tp.file.include("[[New]]") %> and <% "[x](New.md)" %>\n',
    )
    expect(result).toEqual({
      moved_to: "New.md",
      links_updated: 3,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("finds an unindexed note and an unindexed Canvas by a link inside a Templater expression", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Linker.md", "<% [[Old]] %>\n")
    await writeFixture("Board.canvas", canvasWithCard("<% [[Old]] %>"))

    const result = await moveNote({ oldPath: "Old.md", newPath: "New.md", backlinkSources: [] })

    expect(await readNote("Linker.md")).toBe("<% [[New]] %>\n")
    expect(await readNote("Board.canvas")).toBe(canvasWithCard("<% [[New]] %>"))
    expect(result).toEqual({
      moved_to: "New.md",
      links_updated: 2,
      updated_notes: ["Board.canvas", "Linker.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a frontmatter wikilink between backticks, which frontmatter reads as a link", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", '---\nrelated: "`[[Foo]]`"\n---\nBody\n')

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe('---\nrelated: "`[[Bar]]`"\n---\nBody\n')
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("writes no ./ when a wikilink that climbed with ../ now names its own folder", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Sub/Hub.md", "See [[../Old#a:b]].\n")

    await moveNote({ oldPath: "Old.md", newPath: "Sub/Old.md", backlinkSources: ["Sub/Hub.md"] })

    expect(await readNote("Sub/Hub.md")).toBe("See [[Old#a:b]].\n")
  })

  it("keeps the ./ that lets a markdown link with a colon in its heading count", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Hub.md", "See [x](./Old.md#Step%201:%20Setup).\n")

    await moveNote({ oldPath: "Old.md", newPath: "New.md", backlinkSources: ["Hub.md"] })

    expect(await readNote("Hub.md")).toBe("See [x](./New.md#Step%201:%20Setup).\n")
  })

  it("writes ./ when a markdown link that climbed with ../ now names its own folder", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Sub/Hub.md", "See [x](../Old.md#a:b).\n")

    await moveNote({ oldPath: "Old.md", newPath: "Sub/Old.md", backlinkSources: ["Sub/Hub.md"] })

    expect(await readNote("Sub/Hub.md")).toBe("See [x](./Old.md#a:b).\n")
  })

  it("writes angle brackets when an embed's malformed escape would leave the new path undecoded", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Hub.md", "Progress: ![n](Old.md#100%)\n")

    await moveNote({ oldPath: "Old.md", newPath: "New Plan.md", backlinkSources: ["Hub.md"] })

    expect(await readNote("Hub.md")).toBe("Progress: ![n](<New Plan.md#100%>)\n")
  })

  it("keeps a title after the angle brackets a fallback rewrite writes", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Hub.md", 'Progress: ![n](Old.md#100% "tip")\n')

    await moveNote({ oldPath: "Old.md", newPath: "New Plan.md", backlinkSources: ["Hub.md"] })

    expect(await readNote("Hub.md")).toBe('Progress: ![n](<New Plan.md#100%> "tip")\n')
  })

  it("writes angle brackets when the old path's ( kept a heading's ) inside the link", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("A(B.md", "content\n")
    await writeFixture("Hub.md", "See [x](A(B.md#h)c) here.\n")

    await moveNote({ oldPath: "A(B.md", newPath: "New.md", backlinkSources: ["Hub.md"] })

    expect(await readNote("Hub.md")).toBe("See [x](<New.md#h)c>) here.\n")
  })

  it("writes a final & as a reference so a numeric heading cannot complete it", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Hub.md", "See [x](Old#35;) here.\n")

    await moveNote({ oldPath: "Old.md", newPath: "R&D&.md", backlinkSources: ["Hub.md"] })

    expect(await readNote("Hub.md")).toBe("See [x](R&%44&amp;#35;) here.\n")
  })

  it("leaves a markdown link unchanged when no spelling reads back as the new name", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "content\n")
    await writeFixture("Hub.md", "See [x](Old.md) here.\n")

    const result = await moveNote({
      oldPath: "Old.md",
      newPath: "a#b.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("See [x](Old.md) here.\n")
    expect(result).toEqual({
      moved_to: "a#b.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
      advisories: [linkAdvisory({ quotedCharacter: '"#"', addedPath: "a#b.md" })],
    })
  })

  it("rewrites only the moved note's escaped pipe link, leaving other escaped pipe links intact", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Other.md", "other\n")
    const table = [
      "| Link | Topic |",
      "| --- | --- |",
      "| [[Foo\\|display]] | Moved |",
      "| [[Other\\|label]] | Stays |",
    ].join("\n")
    await writeFixture("Hub.md", `${table}\n`)

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    const expected = [
      "| Link | Topic |",
      "| --- | --- |",
      "| [[Bar\\|display]] | Moved |",
      "| [[Other\\|label]] | Stays |",
    ].join("\n")
    expect(await readNote("Hub.md")).toBe(`${expected}\n`)
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("does not touch a backlink source whose only escaped pipe link points elsewhere", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("NotMoved.md", "other\n")
    const table = ["| Link | Topic |", "| --- | --- |", "| [[NotMoved\\|alias]] | A topic |"].join(
      "\n",
    )
    const original = `${table}\n`
    await writeFixture("Hub.md", original)

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe(original)
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("does not rewrite a same-named link that resolves to a different note, even when passed as a candidate", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Deep/Foo.md", "the moved note\n")
    await writeFixture("Near/Foo.md", "a different foo\n")
    // [[Foo]] here resolves to Near/Foo.md (same folder), not the moved Deep/Foo.md.
    await writeFixture("Near/Note.md", "Local [[Foo]].\n")

    const result = await moveNote({
      oldPath: "Deep/Foo.md",
      newPath: "Deep/Bar.md",
      backlinkSources: ["Near/Note.md"],
    })

    expect(await readNote("Near/Note.md")).toBe("Local [[Foo]].\n")
    expect(result).toEqual({
      moved_to: "Deep/Bar.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("leaves a link to a README.MD file alone when a README.md note in another folder is renamed", async () => {
    const { writeFixture, moveNote, noteExists, readNote } = setupVault()
    await writeFixture("one/README.MD", "# One\n")
    await writeFixture("two/README.md", "# Two\n")
    await writeFixture("one/index.md", "[[README.MD]] and [x](README.MD)\n")

    const result = await moveNote({ oldPath: "two/README.md", newPath: "two/Overview.md" })

    expect(await noteExists("two/Overview.md")).toBe(true)
    expect(await readNote("one/index.md")).toBe("[[README.MD]] and [x](README.MD)\n")
    expect(result).toEqual({
      moved_to: "two/Overview.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })
})

describe("moveNote — accent forms and a .MD ending", () => {
  it("keeps the folder of a path link written in the other accent form", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Food/Caf\u00e9.md", "# Menu\n")
    await writeFixture("Linker.md", "See [[Food/Cafe\u0301]].\n")

    const result = await moveNote({
      oldPath: "Food/Caf\u00e9.md",
      newPath: "Places/Bistro.md",
      backlinkSources: ["Linker.md"],
    })

    expect(await readNote("Linker.md")).toBe("See [[Places/Bistro]].\n")
    expect(result).toEqual({
      moved_to: "Places/Bistro.md",
      links_updated: 1,
      updated_notes: ["Linker.md"],
      pruned_empty_folders: 0,
    })
  })

  it("leaves a link in the other accent form alone while it still reaches the moved note", async () => {
    const { writeFixture, moveNote, noteExists, readNote } = setupVault()
    await writeFixture("Food/Caf\u00e9.md", "# Menu\n")
    await writeFixture("Linker.md", "See [[Cafe\u0301]].\n")

    const result = await moveNote({
      oldPath: "Food/Caf\u00e9.md",
      newPath: "Places/Caf\u00e9.md",
      backlinkSources: ["Linker.md"],
    })

    expect(await noteExists("Places/Caf\u00e9.md")).toBe(true)
    expect(await readNote("Linker.md")).toBe("See [[Cafe\u0301]].\n")
    expect(result).toEqual({
      moved_to: "Places/Caf\u00e9.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("leaves [[Note.MD]] alone on a folder move, since it still reaches the note", async () => {
    const { writeFixture, moveNote, noteExists, readNote } = setupVault()
    await writeFixture("Inbox/Note.md", "# Note\n")
    await writeFixture("Linker.md", "See [[Note.MD]] and [[Inbox/Note]].\n")

    const result = await moveNote({
      oldPath: "Inbox/Note.md",
      newPath: "Done/Note.md",
      backlinkSources: ["Linker.md"],
    })

    expect(await noteExists("Done/Note.md")).toBe(true)
    expect(await readNote("Linker.md")).toBe("See [[Note.MD]] and [[Done/Note]].\n")
    expect(result).toEqual({
      moved_to: "Done/Note.md",
      links_updated: 1,
      updated_notes: ["Linker.md"],
      pruned_empty_folders: 0,
    })
  })

  it("leaves both accent forms alone when a rename changes only the accent form", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Cafe\u0301.md", "# Menu\n")
    // The link in capitals is rewritten, which shows the rename read this note.
    await writeFixture("Linker.md", "[[Cafe\u0301]] [[Caf\u00e9]] [[CAF\u00c9]]\n")
    stubRenameWait()

    const result = await moveNote({
      oldPath: "Cafe\u0301.md",
      newPath: "Caf\u00e9.md",
      backlinkSources: ["Linker.md"],
    })

    expect(await readNote("Linker.md")).toBe("[[Cafe\u0301]] [[Caf\u00e9]] [[Caf\u00e9]]\n")
    expect(result).toEqual({
      moved_to: "Caf\u00e9.md",
      links_updated: 1,
      updated_notes: ["Linker.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a wikilink and a markdown link that write the note's .md as .MD", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Note.md", "# Note\n")
    await writeFixture("Linker.md", "See [[Note.MD]] and [note](Note.MD).\n")

    const result = await moveNote({ oldPath: "Note.md", newPath: "Plan.md", backlinkSources: [] })

    expect(await readNote("Linker.md")).toBe("See [[Plan]] and [note](Plan.md).\n")
    expect(result).toEqual({
      moved_to: "Plan.md",
      links_updated: 2,
      updated_notes: ["Linker.md"],
      pruned_empty_folders: 0,
    })
  })
})

describe("moveNote — asset link rewriting", () => {
  it("leaves the moved note's empty-target wikilinks alone when a file shares its old folder's name", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    const content = '---\ncover: "[[ ]]"\n---\nLinks: [[ ]], ![[ ]], [[\\|x]] and [[ #h]].\n'
    await writeFixture("A/B.png", "img")
    await writeFixture("A/B/note.md", content)

    const result = await moveNote({ oldPath: "A/B/note.md", newPath: "C/note.md" })

    expect(await readNote("C/note.md")).toBe(content)
    expect(result).toEqual({
      moved_to: "C/note.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a moved note's file link to its full path when the bare name would reach a note with the same name", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("M/q/B.png", "img")
    await writeFixture("T/q/B.pdf", "pdf")
    await writeFixture("Z/B.md", "content\n")
    await writeFixture("S/note.md", "See ![[q/B]] and [x](q/B).\n")

    const result = await moveNote({ oldPath: "S/note.md", newPath: "T/note.md" })

    // From T/, q/B names T/q/B.pdf. The bare B would name the note Z/B.md,
    // since a note wins over a file, so the rewrite spells the full path.
    expect(await readNote("T/note.md")).toBe("See ![[M/q/B]] and [x](M/q/B).\n")
    expect(result).toEqual({
      moved_to: "T/note.md",
      links_updated: 2,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("adds the extension to a moved note's file wikilink when the note's new name takes the extensionless spelling", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Galleries/q/B.png", "img")
    await writeFixture("S/note.md", "See ![[q/B]] and [x](q/B).\n")

    const result = await moveNote({ oldPath: "S/note.md", newPath: "Galleries/q/B.md" })

    // The markdown link keeps its extension state, so no spelling of it
    // reaches the image and it stays as written.
    expect(await readNote("Galleries/q/B.md")).toBe("See ![[Galleries/q/B.png]] and [x](q/B).\n")
    expect(result).toEqual({
      moved_to: "Galleries/q/B.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("leaves a moved note's file link as written when the note's new name takes every spelling of it", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Galleries/q/B.png", "img")
    await writeFixture("S/note.md", "See [x](q/B.png).\n")

    const result = await moveNote({ oldPath: "S/note.md", newPath: "Galleries/q/B.png.md" })

    expect(await readNote("Galleries/q/B.png.md")).toBe("See [x](q/B.png).\n")
    expect(result).toEqual({
      moved_to: "Galleries/q/B.png.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("keeps a file link naming its file when the file's stem names a folder above the moved note", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("A/B.png", "img")
    await writeFixture("A/B/C/B.png", "img")
    await writeFixture("A/note.md", "See ![[B]] and ![[B#h|al]].\n")

    const result = await moveNote({ oldPath: "A/note.md", newPath: "A/B/C/note.md" })

    expect(await readNote("A/B/C/note.md")).toBe("See ![[../../B]] and ![[../../B#h|al]].\n")
    expect(result).toEqual({
      moved_to: "A/B/C/note.md",
      links_updated: 2,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("leaves a file link alone while its file's path starts with the text of the moved note's new folder", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("A/B.png", "img")
    await writeFixture("A/B/B.png", "img")
    await writeFixture("A/note.md", "See ![[B.png]].\n")

    const result = await moveNote({ oldPath: "A/note.md", newPath: "A/B/note.md" })

    // Both paths start with "A/B", and A/B.png is the shorter one.
    expect(await readNote("A/B/note.md")).toBe("See ![[B.png]].\n")
    expect(result).toEqual({
      moved_to: "A/B/note.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a relative markdown file link to a climbing spelling when a note takes its full path", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("A/B.png", "img")
    await writeFixture("A/B/C/B.png", "img")
    await writeFixture("Z/A/B.md", "content\n")
    await writeFixture("A/note.md", "See ![x](./B).\n")

    const result = await moveNote({ oldPath: "A/note.md", newPath: "A/B/C/note.md" })

    // From A/B/C/, ./B names A/B/C/B.png and A/B names the note Z/A/B.md.
    expect(await readNote("A/B/C/note.md")).toBe("See ![x](../../B).\n")
    expect(result).toEqual({
      moved_to: "A/B/C/note.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it.each([
    {
      label: "a folder holding #",
      file: "q#1/B.png",
      content: "See ![[B]].\n",
      oldPath: "note.md",
      newPath: "B.md",
    },
    {
      label: "an extension holding #",
      file: "Galleries/q/B.txt#draft",
      content: "See [[q/B|reference]].\n",
      oldPath: "S/note.md",
      newPath: "Galleries/q/B.md",
    },
  ])(
    "leaves a moved note's file wikilink as written when every spelling of the file's path in $label reads back as another target",
    async ({ file, content, oldPath, newPath }) => {
      const { writeFixture, moveNote, readNote } = setupVault()
      await writeFixture(file, "data")
      await writeFixture(oldPath, content)

      const result = await moveNote({ oldPath, newPath })

      expect(await readNote(newPath)).toBe(content)
      expect(result).toEqual({
        moved_to: newPath,
        links_updated: 0,
        updated_notes: [],
        pruned_empty_folders: 0,
      })
    },
  )

  it("rewrites a backlink to a renamed note that ends in a space with a spelling that keeps the space", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("B.pdf", "pdf")
    await writeFixture("Old.md", "content\n")
    await writeFixture("Hub.md", "See [[Old|x]].\n")

    const result = await moveNote({
      oldPath: "Old.md",
      newPath: "B .md",
      backlinkSources: ["Hub.md"],
    })

    // [[B |x]] would store B, which names B.pdf; only the spelling with the
    // extension keeps the space.
    expect(await readNote("Hub.md")).toBe("See [[B .md|x]].\n")
    expect(result).toEqual({
      moved_to: "B .md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a relative wikilink embed to an asset when the note moves deeper", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("assets/photo.png", "img")
    await writeFixture("Notes/Note.md", "Image: ![[../assets/photo.png]]\n")

    const result = await moveNote({
      oldPath: "Notes/Note.md",
      newPath: "Notes/Sub/Note.md",
    })

    expect(await readNote("Notes/Sub/Note.md")).toBe("Image: ![[../../assets/photo.png]]\n")
    expect(result).toEqual({
      moved_to: "Notes/Sub/Note.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a relative markdown link to an asset when the note moves deeper", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("assets/photo.png", "img")
    await writeFixture("Notes/Note.md", "![img](../assets/photo.png)\n")

    const result = await moveNote({
      oldPath: "Notes/Note.md",
      newPath: "Notes/Sub/Note.md",
    })

    expect(await readNote("Notes/Sub/Note.md")).toBe("![img](../../assets/photo.png)\n")
    expect(result).toEqual({
      moved_to: "Notes/Sub/Note.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("keeps the extension of an asset link whose extension differs in letter case", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("assets/photo.png", "img")
    await writeFixture(
      "Notes/Note.md",
      "![img](../assets/Photo.PNG) and ![[../assets/Photo.PNG]]\n",
    )

    const result = await moveNote({
      oldPath: "Notes/Note.md",
      newPath: "Notes/Sub/Note.md",
    })

    expect(await readNote("Notes/Sub/Note.md")).toBe(
      "![img](../../assets/photo.png) and ![[../../assets/photo.png]]\n",
    )
    expect(result).toEqual({
      moved_to: "Notes/Sub/Note.md",
      links_updated: 2,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("leaves a basename-form asset embed untouched — it still resolves after the move", async () => {
    const { writeFixture, moveNote, readNote, noteExists } = setupVault()
    await writeFixture("assets/photo.png", "img")
    await writeFixture("Notes/Note.md", "Image: ![[photo.png]]\n")

    const result = await moveNote({
      oldPath: "Notes/Note.md",
      newPath: "Archive/Deep/Note.md",
    })

    // The note provably moved, so the unchanged content is a deliberate
    // leave-alone, not a silent no-op.
    expect(await noteExists("Notes/Note.md")).toBe(false)
    expect(await readNote("Archive/Deep/Note.md")).toBe("Image: ![[photo.png]]\n")
    expect(result).toEqual({
      moved_to: "Archive/Deep/Note.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("leaves a vault-absolute asset link untouched", async () => {
    const { writeFixture, moveNote, readNote, noteExists } = setupVault()
    await writeFixture("assets/photo.png", "img")
    await writeFixture("Notes/Note.md", "Image: ![[assets/photo.png]]\n")

    const result = await moveNote({
      oldPath: "Notes/Note.md",
      newPath: "Archive/Deep/Note.md",
    })

    expect(await noteExists("Notes/Note.md")).toBe(false)
    expect(await readNote("Archive/Deep/Note.md")).toBe("Image: ![[assets/photo.png]]\n")
    expect(result).toEqual({
      moved_to: "Archive/Deep/Note.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a backlink source's note links but leaves its asset links byte-identical", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("assets/photo.png", "img")
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Docs/Hub.md", "Links [[Foo]].\nImage: ![[../assets/photo.png]]\n")

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Docs/Hub.md"],
    })

    // The source note itself didn't move, so its relative asset link still
    // resolves — only the link to the moved note is rewritten.
    expect(await readNote("Docs/Hub.md")).toBe("Links [[Bar]].\nImage: ![[../assets/photo.png]]\n")
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Docs/Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a stem-form asset embed, preserving the extensionless form", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("boards/Trip Route.canvas", "{}")
    await writeFixture("Notes/Note.md", "Route: ![[../boards/Trip Route]]\n")

    const result = await moveNote({
      oldPath: "Notes/Note.md",
      newPath: "Notes/Sub/Note.md",
    })

    expect(await readNote("Notes/Sub/Note.md")).toBe("Route: ![[../../boards/Trip Route]]\n")
    expect(result).toEqual({
      moved_to: "Notes/Sub/Note.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("resolves a file link by the file's name without its last extension when no file has the full name", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    // Only photo.png.canvas exists, so ![[../assets/photo.png]] reaches it by
    // its name without the extension, as in the index.
    await writeFixture("assets/photo.png.canvas", "{}")
    await writeFixture("Notes/Note.md", "Image: ![[../assets/photo.png]]\n")

    const result = await moveNote({
      oldPath: "Notes/Note.md",
      newPath: "Notes/Sub/Note.md",
    })

    expect(await readNote("Notes/Sub/Note.md")).toBe("Image: ![[../../assets/photo.png]]\n")
    expect(result).toEqual({
      moved_to: "Notes/Sub/Note.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites an extensionless markdown link to a note, preserving the extensionless form", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    // "a/Target.md" defeats the basename fallback (shorter than
    // deep/x/Target.md), so the link must be rewritten to keep pointing at
    // the deep note; left as written, it would open the decoy.
    await writeFixture("a/Target.md", "decoy\n")
    await writeFixture("deep/x/Target.md", "content\n")
    await writeFixture("deep/x/Note.md", "See [text](Target).\n")

    const result = await moveNote({
      oldPath: "deep/x/Note.md",
      newPath: "deep/y/Note.md",
    })

    expect(await readNote("deep/y/Note.md")).toBe("See [text](../x/Target).\n")
    expect(result).toEqual({
      moved_to: "deep/y/Note.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("resolves a bare target to the note over a same-named asset", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("assets/icon.md", "note\n")
    await writeFixture("assets/icon.png", "img")
    // "other/icon.md" defeats the basename fallback, forcing a rewrite — had
    // [[../assets/icon]] stem-matched the asset instead, it would still
    // resolve after the move and stay byte-identical.
    await writeFixture("other/icon.md", "decoy\n")
    await writeFixture("Notes/Note.md", "Link: [[../assets/icon]]\n")

    const result = await moveNote({
      oldPath: "Notes/Note.md",
      newPath: "Notes/Sub/Note.md",
    })

    expect(await readNote("Notes/Sub/Note.md")).toBe("Link: [[../../assets/icon]]\n")
    expect(result).toEqual({
      moved_to: "Notes/Sub/Note.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("resolves an explicit-extension target to the asset over a same-named note", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("assets/icon.md", "note\n")
    await writeFixture("assets/icon.png", "img")
    await writeFixture("Notes/Note.md", "Asset: ![[../assets/icon.png]]\n")

    const result = await moveNote({
      oldPath: "Notes/Note.md",
      newPath: "Notes/Sub/Note.md",
    })

    expect(await readNote("Notes/Sub/Note.md")).toBe("Asset: ![[../../assets/icon.png]]\n")
    expect(result).toEqual({
      moved_to: "Notes/Sub/Note.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("keeps a basename asset embed pointing at the same file when a shorter same-named asset exists elsewhere", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    // "a/photo.png" has the shorter path, but "other/photo.png" is under the
    // note's own folder, so the link reaches it. The rewrite must not switch
    // files.
    await writeFixture("a/photo.png", "img-a")
    await writeFixture("other/photo.png", "img-other")
    await writeFixture("other/Note.md", "Image: ![[photo.png]]\n")

    const result = await moveNote({
      oldPath: "other/Note.md",
      newPath: "z/Note.md",
    })

    expect(await readNote("z/Note.md")).toBe("Image: ![[../other/photo.png]]\n")
    expect(result).toEqual({
      moved_to: "z/Note.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites an asset embed stored in a frontmatter property", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("assets/photo.png", "img")
    await writeFixture("Notes/Note.md", '---\nbanner: "![[../assets/photo.png]]"\n---\nBody\n')

    const result = await moveNote({
      oldPath: "Notes/Note.md",
      newPath: "Notes/Sub/Note.md",
    })

    expect(await readNote("Notes/Sub/Note.md")).toBe(
      '---\nbanner: "![[../../assets/photo.png]]"\n---\nBody\n',
    )
    expect(result).toEqual({
      moved_to: "Notes/Sub/Note.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })
})

/** A canvas in the layout Obsidian saves: one node per line, no edges, no
 *  trailing newline. Each entry is a node's literal JSON. */
const obsidianCanvas = (nodeLines: readonly string[]): string => {
  return `{\n\t"nodes":[\n\t\t${nodeLines.join(",\n\t\t")}\n\t],\n\t"edges":[]\n}`
}

/** A canvas, as Obsidian saves it, with one text card. */
const canvasWithCard = (text: string): string => {
  return obsidianCanvas([
    `{"id":"t1","type":"text","text":"${text}","x":0,"y":0,"width":250,"height":60}`,
  ])
}

describe("moveNote — Canvas sources", () => {
  it("points a Canvas file card at the moved note's new path and rewrites its text-card link", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Inbox/Note.md", "# Note\n")
    await writeFixture("Other.md", "# Other\n")
    await writeFixture("Hub.md", "See [[Inbox/Note]].\n")
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Inbox/Note.md","subpath":"#Goals","x":0,"y":0,"width":400,"height":400}',
        '{"id":"t1","type":"text","text":"See [[Inbox/Note]] and [[Other]]","x":500,"y":0,"width":250,"height":60}',
        '{"id":"f2","type":"file","file":"Other.md","x":0,"y":500,"width":400,"height":400}',
      ]),
    )

    const result = await moveNote({
      oldPath: "Inbox/Note.md",
      newPath: "Projects/Note.md",
      backlinkSources: ["Board.canvas", "Hub.md"],
    })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Projects/Note.md","subpath":"#Goals","x":0,"y":0,"width":400,"height":400}',
        '{"id":"t1","type":"text","text":"See [[Projects/Note]] and [[Other]]","x":500,"y":0,"width":250,"height":60}',
        '{"id":"f2","type":"file","file":"Other.md","x":0,"y":500,"width":400,"height":400}',
      ]),
    )
    expect(await readNote("Hub.md")).toBe("See [[Projects/Note]].\n")
    expect(result).toEqual({
      moved_to: "Projects/Note.md",
      links_updated: 3,
      updated_notes: ["Board.canvas", "Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("points a file card at the new path on a rename, where the card's path is the only link", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Plan.md", "# Plan\n")
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Plan.md","x":0,"y":0,"width":400,"height":400}',
      ]),
    )

    const result = await moveNote({
      oldPath: "Plan.md",
      newPath: "Roadmap.md",
      backlinkSources: ["Board.canvas"],
    })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Roadmap.md","x":0,"y":0,"width":400,"height":400}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "Roadmap.md",
      links_updated: 1,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
  })

  it("points a group background that names the note at its new path, as Obsidian does", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Plan.md", "# Plan\n")
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"g1","type":"group","x":0,"y":0,"width":400,"height":300,"background":"Plan.md"}',
      ]),
    )

    const result = await moveNote({
      oldPath: "Plan.md",
      newPath: "Roadmap.md",
      backlinkSources: ["Board.canvas"],
    })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"g1","type":"group","x":0,"y":0,"width":400,"height":300,"background":"Roadmap.md"}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "Roadmap.md",
      links_updated: 1,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
  })

  it("leaves a link inside a text card's code block unchanged", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    // In the JSON, \n is an escaped newline, so the card text holds a fence.
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"[[Foo]]\\n```\\n[[Foo]]\\n```\\n`[[Foo]]`","x":0,"y":0,"width":250,"height":60}',
      ]),
    )

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Board.canvas"],
    })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"[[Bar]]\\n```\\n[[Foo]]\\n```\\n`[[Foo]]`","x":0,"y":0,"width":250,"height":60}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
  })

  it("keeps a text card's CRLF line endings and leaves its CRLF code block unchanged", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    // In the JSON, \r\n is an escaped CRLF, as in a card pasted from Windows.
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"[[Foo]]\\r\\n```\\r\\n[[Foo]]\\r\\n```\\r\\nthen [[Foo]]","x":0,"y":0,"width":250,"height":60}',
      ]),
    )

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Board.canvas"],
    })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"[[Bar]]\\r\\n```\\r\\n[[Foo]]\\r\\n```\\r\\nthen [[Bar]]","x":0,"y":0,"width":250,"height":60}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 2,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
  })

  /** Holds "Note" in a card and in an exact path, but nothing in it resolves
   *  to Inbox/Note.md: both cards open the same-named Archive/Note.md. */
  const sameNameDecoyCanvas = obsidianCanvas([
    '{"id":"f1","type":"file","file":"Archive/Note.md","x":0,"y":0,"width":400,"height":400}',
    '{"id":"t1","type":"text","text":"Note to self: [[Archive/Note]]","x":500,"y":0,"width":250,"height":60}',
  ])

  it("leaves a backlink-source Canvas whose cards open a same-named note elsewhere byte-identical", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Inbox/Note.md", "# Note\n")
    await writeFixture("Archive/Note.md", "# Archived note\n")
    await writeFixture("Decoy.canvas", sameNameDecoyCanvas)

    const result = await moveNote({
      oldPath: "Inbox/Note.md",
      newPath: "Projects/Note.md",
      backlinkSources: ["Decoy.canvas"],
    })

    expect(result).toEqual({
      moved_to: "Projects/Note.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Decoy.canvas")).toBe(sameNameDecoyCanvas)
    expect(await readNote("Projects/Note.md")).toBe("# Note\n")
  })

  it("does not report a Canvas whose cards open a same-named note elsewhere as a missed backlink", async () => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture("Inbox/Note.md", "# Note\n")
    await writeFixture("Archive/Note.md", "# Archived note\n")
    // Not a backlink source, so the scan reads it: it passes the substring
    // pre-filter, and only link resolution can rule it out.
    await writeFixture("Decoy.canvas", sameNameDecoyCanvas)

    const result = await moveNote({ oldPath: "Inbox/Note.md", newPath: "Projects/Note.md" })

    expect(result).toEqual({
      moved_to: "Projects/Note.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Decoy.canvas")).toBe(sameNameDecoyCanvas)
    // A rewrite of the decoy would change nothing, so only this log shows a
    // false match. No file links Inbox/Note.md, so it must never fire,
    // whatever its context.
    expect(vi.mocked(logger.info)).not.toHaveBeenCalledWith(
      "backlink verification discovered sources the index missed",
      expect.anything(),
    )
  })

  it("finds and rewrites a Canvas that links the note only from a text card", async () => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    // No backlink sources are passed, as when the index has not read this
    // Canvas yet, so the move's own scan has to find it.
    await writeFixture(
      "Ideas.canvas",
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"Start from [[Foo]]","x":0,"y":0,"width":250,"height":60}',
      ]),
    )

    const result = await moveNote({ oldPath: "Foo.md", newPath: "Bar.md" })

    expect(await readNote("Ideas.canvas")).toBe(
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"Start from [[Bar]]","x":0,"y":0,"width":250,"height":60}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Ideas.canvas"],
      pruned_empty_folders: 0,
    })
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      "backlink verification discovered sources the index missed",
      { from: "Foo.md", to: "Bar.md", additionalSources: ["Ideas.canvas"], attempt: 0 },
    )
  })

  it("finds a Canvas file card the index has not recorded yet", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Foo.md","x":0,"y":0,"width":400,"height":400}',
      ]),
    )

    const result = await moveNote({ oldPath: "Foo.md", newPath: "Bar.md" })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Bar.md","x":0,"y":0,"width":400,"height":400}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
  })

  /** A Canvas holding a file card and a text-card link to Inbox/Note.md. */
  const noteLinkingCanvas = obsidianCanvas([
    '{"id":"f1","type":"file","file":"Inbox/Note.md","x":0,"y":0,"width":400,"height":400}',
    '{"id":"t1","type":"text","text":"See [[Inbox/Note]]","x":500,"y":0,"width":250,"height":60}',
  ])
  const rewrittenNoteLinkingCanvas = obsidianCanvas([
    '{"id":"f1","type":"file","file":"Projects/Note.md","x":0,"y":0,"width":400,"height":400}',
    '{"id":"t1","type":"text","text":"See [[Projects/Note]]","x":500,"y":0,"width":250,"height":60}',
  ])

  it("rewrites a backlink-source Canvas that starts with a byte-order mark and saves it without the mark", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Inbox/Note.md", "# Note\n")
    await writeFixture("Board.canvas", `${BYTE_ORDER_MARK}${noteLinkingCanvas}`)

    const result = await moveNote({
      oldPath: "Inbox/Note.md",
      newPath: "Projects/Note.md",
      backlinkSources: ["Board.canvas"],
    })

    expect(await readNote("Board.canvas")).toBe(rewrittenNoteLinkingCanvas)
    expect(result).toEqual({
      moved_to: "Projects/Note.md",
      links_updated: 2,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
  })

  it("finds and rewrites a Canvas that starts with a byte-order mark when the index has not recorded it", async () => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture("Inbox/Note.md", "# Note\n")
    // No backlink sources are passed, so the move's own scan has to parse it.
    await writeFixture("Board.canvas", `${BYTE_ORDER_MARK}${noteLinkingCanvas}`)

    const result = await moveNote({ oldPath: "Inbox/Note.md", newPath: "Projects/Note.md" })

    expect(await readNote("Board.canvas")).toBe(rewrittenNoteLinkingCanvas)
    expect(result).toEqual({
      moved_to: "Projects/Note.md",
      links_updated: 2,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      "backlink verification discovered sources the index missed",
      {
        from: "Inbox/Note.md",
        to: "Projects/Note.md",
        additionalSources: ["Board.canvas"],
        attempt: 0,
      },
    )
    // The scan skipped the Canvas with this warning while the mark broke its
    // parse, so it must not fire, whatever its context.
    expect(vi.mocked(logger.warn)).not.toHaveBeenCalledWith(
      "backlink scan: skipping a file that could not be read or parsed",
      expect.anything(),
    )
  })

  it("leaves a backlink-source Canvas that starts with a byte-order mark and links elsewhere byte-identical", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Inbox/Note.md", "# Note\n")
    await writeFixture("Archive/Note.md", "# Archived note\n")
    const decoyWithMark = `${BYTE_ORDER_MARK}${sameNameDecoyCanvas}`
    await writeFixture("Decoy.canvas", decoyWithMark)

    const result = await moveNote({
      oldPath: "Inbox/Note.md",
      newPath: "Projects/Note.md",
      backlinkSources: ["Decoy.canvas"],
    })

    expect(result).toEqual({
      moved_to: "Projects/Note.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Decoy.canvas")).toBe(decoyWithMark)
  })

  it("leaves a file card written as a bare name or a relative path unchanged and does not report its Canvas", async () => {
    const { writeFixture, moveNote, readNote, noteExists, logger } = setupVault()
    await writeFixture("Inbox/Note.md", "# Note\n")
    // Obsidian opens a file card by its exact path, so neither card opens
    // Inbox/Note.md. No backlink sources are passed, as the index lists none,
    // so the move's own scan must not report the Canvas either.
    const boardCanvas = obsidianCanvas([
      '{"id":"f1","type":"file","file":"Note.md","x":0,"y":0,"width":400,"height":400}',
      '{"id":"f2","type":"file","file":"../Inbox/Note.md","x":500,"y":0,"width":400,"height":400}',
    ])
    await writeFixture("Boards/Board.canvas", boardCanvas)

    const result = await moveNote({ oldPath: "Inbox/Note.md", newPath: "Projects/Plan.md" })

    expect(await noteExists("Inbox/Note.md")).toBe(false)
    expect(await readNote("Projects/Plan.md")).toBe("# Note\n")
    expect(await readNote("Boards/Board.canvas")).toBe(boardCanvas)
    expect(result).toEqual({
      moved_to: "Projects/Plan.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    // No file links Inbox/Note.md, so this log must never fire, whatever its
    // context.
    expect(vi.mocked(logger.info)).not.toHaveBeenCalledWith(
      "backlink verification discovered sources the index missed",
      expect.anything(),
    )
  })

  it("rewrites the text-card link in a backlink-source Canvas and leaves its bare-name and relative file cards unchanged", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Inbox/Note.md", "# Note\n")
    // The text card links the note, so the index lists the Canvas as a
    // backlink source; neither file card holds the note's exact path.
    await writeFixture(
      "Boards/Board.canvas",
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Note.md","x":0,"y":0,"width":400,"height":400}',
        '{"id":"f2","type":"file","file":"../Inbox/Note.md","x":500,"y":0,"width":400,"height":400}',
        '{"id":"t1","type":"text","text":"See [[Inbox/Note]]","x":0,"y":500,"width":250,"height":60}',
      ]),
    )

    const result = await moveNote({
      oldPath: "Inbox/Note.md",
      newPath: "Projects/Plan.md",
      backlinkSources: ["Boards/Board.canvas"],
    })

    expect(await readNote("Boards/Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Note.md","x":0,"y":0,"width":400,"height":400}',
        '{"id":"f2","type":"file","file":"../Inbox/Note.md","x":500,"y":0,"width":400,"height":400}',
        '{"id":"t1","type":"text","text":"See [[Projects/Plan]]","x":0,"y":500,"width":250,"height":60}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "Projects/Plan.md",
      links_updated: 1,
      updated_notes: ["Boards/Board.canvas"],
      pruned_empty_folders: 0,
    })
  })

  it("finds and rewrites a relative text-card link, resolving it from the Canvas's folder", async () => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture("Note.md", "# Note\n")
    // Boards/Note.md is the decoy: [[../Note]] from Boards/ opens the root
    // Note.md, never the note beside the Canvas.
    await writeFixture("Boards/Note.md", "# Board note\n")
    await writeFixture(
      "Boards/Board.canvas",
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"Up one folder: [[../Note]]","x":0,"y":0,"width":250,"height":60}',
      ]),
    )

    const result = await moveNote({ oldPath: "Note.md", newPath: "Archive/Note.md" })

    expect(await readNote("Boards/Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"Up one folder: [[../Archive/Note]]","x":0,"y":0,"width":250,"height":60}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "Archive/Note.md",
      links_updated: 1,
      updated_notes: ["Boards/Board.canvas"],
      pruned_empty_folders: 0,
    })
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      "backlink verification discovered sources the index missed",
      {
        from: "Note.md",
        to: "Archive/Note.md",
        additionalSources: ["Boards/Board.canvas"],
        attempt: 0,
      },
    )
  })

  it("leaves a file card that names the note in other letter case unchanged", async () => {
    const { writeFixture, moveNote, readNote, noteExists } = setupVault()
    await writeFixture("Inbox/Note.md", "# Note\n")
    const boardCanvas = obsidianCanvas([
      '{"id":"f1","type":"file","file":"inbox/note.md","x":0,"y":0,"width":400,"height":400}',
    ])
    await writeFixture("Boards/Board.canvas", boardCanvas)

    const result = await moveNote({
      oldPath: "Inbox/Note.md",
      newPath: "Projects/Note.md",
      backlinkSources: ["Boards/Board.canvas"],
    })

    expect(await noteExists("Inbox/Note.md")).toBe(false)
    expect(await readNote("Projects/Note.md")).toBe("# Note\n")
    expect(await readNote("Boards/Board.canvas")).toBe(boardCanvas)
    expect(result).toEqual({
      moved_to: "Projects/Note.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("finds a Canvas linking a note whose name holds a double quote, which the JSON escapes", async () => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture('Say "Hi".md', "# Hi\n")
    // The file holds only the escaped form, Say \"Hi\", so of the scan's
    // substring checks only the JSON-escaped one can match it.
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Say \\"Hi\\".md","x":0,"y":0,"width":400,"height":400}',
        '{"id":"t1","type":"text","text":"See [[Say \\"Hi\\"]]","x":500,"y":0,"width":250,"height":60}',
      ]),
    )

    const result = await moveNote({ oldPath: 'Say "Hi".md', newPath: "Greeting.md" })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Greeting.md","x":0,"y":0,"width":400,"height":400}',
        '{"id":"t1","type":"text","text":"See [[Greeting]]","x":500,"y":0,"width":250,"height":60}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "Greeting.md",
      links_updated: 2,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      "backlink verification discovered sources the index missed",
      { from: 'Say "Hi".md', to: "Greeting.md", additionalSources: ["Board.canvas"], attempt: 0 },
    )
  })

  it("finds a Canvas that escapes a double quote in the note's name but keeps its accented letters", async () => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture('Café "Menu".md', "# Menu\n")
    // The file holds Café \"Menu\", as Obsidian writes it, so of the scan's
    // substring checks only the JSON-escaped one can match it: the plain stem
    // lacks the backslashes, and the fully escaped one writes é as \u00e9.
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"See [[Café \\"Menu\\"]]","x":0,"y":0,"width":250,"height":60}',
      ]),
    )

    const result = await moveNote({ oldPath: 'Café "Menu".md', newPath: "Menu.md" })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"See [[Menu]]","x":0,"y":0,"width":250,"height":60}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "Menu.md",
      links_updated: 1,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      "backlink verification discovered sources the index missed",
      { from: 'Café "Menu".md', to: "Menu.md", additionalSources: ["Board.canvas"], attempt: 0 },
    )
  })

  it("finds a Canvas whose JSON escapes the accented letters in the note's name", async () => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture("École.md", "# École\n")
    // The file holds only the escape for É, as JSON writers that escape every
    // non-ASCII character store it, so of the scan's substring checks only the
    // escaped one can match it. A capital É also needs the stem escaped before
    // it is lowercased.
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"See [[\\u00C9cole]]","x":0,"y":0,"width":250,"height":60}',
      ]),
    )

    const result = await moveNote({ oldPath: "École.md", newPath: "School.md" })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"See [[School]]","x":0,"y":0,"width":250,"height":60}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "School.md",
      links_updated: 1,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      "backlink verification discovered sources the index missed",
      { from: "École.md", to: "School.md", additionalSources: ["Board.canvas"], attempt: 0 },
    )
  })

  it("finds a Canvas whose JSON escapes an ampersand in the note's name", async () => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture("Q&A.md", "# Q&A\n")
    // Go's encoding/json writes & as \u0026, an escape of an ASCII character,
    // which no spelling of the stem holds.
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"See [[Q\\u0026A]]","x":0,"y":0,"width":250,"height":60}',
      ]),
    )

    const result = await moveNote({ oldPath: "Q&A.md", newPath: "Answers.md" })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"See [[Answers]]","x":0,"y":0,"width":250,"height":60}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "Answers.md",
      links_updated: 1,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      "backlink verification discovered sources the index missed",
      { from: "Q&A.md", to: "Answers.md", additionalSources: ["Board.canvas"], attempt: 0 },
    )
  })

  it("finds a Canvas file card whose JSON escapes the & of a name that spells a character reference", async () => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture("Q&copy;.md", "# Q\n")
    // A file card stores the name as written, so only the view with the JSON
    // escapes undone holds it: decoding it as a markdown link turns &copy;
    // into a copyright sign.
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Q\\u0026copy;.md","x":0,"y":0,"width":400,"height":400}',
      ]),
    )

    const result = await moveNote({ oldPath: "Q&copy;.md", newPath: "Answers.md" })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Answers.md","x":0,"y":0,"width":400,"height":400}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "Answers.md",
      links_updated: 1,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      "backlink verification discovered sources the index missed",
      { from: "Q&copy;.md", to: "Answers.md", additionalSources: ["Board.canvas"], attempt: 0 },
    )
  })

  it("finds a Canvas whose JSON escapes an accented letter in a link written in another case", async () => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture("Café.md", "# Café\n")
    // The link's É is escaped as \u00C9 and the note's é as \u00e9, so the
    // two escapes differ even after lowercasing.
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"See [[CAF\\u00C9]]","x":0,"y":0,"width":250,"height":60}',
      ]),
    )

    const result = await moveNote({ oldPath: "Café.md", newPath: "Bistro.md" })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"See [[Bistro]]","x":0,"y":0,"width":250,"height":60}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "Bistro.md",
      links_updated: 1,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      "backlink verification discovered sources the index missed",
      { from: "Café.md", to: "Bistro.md", additionalSources: ["Board.canvas"], attempt: 0 },
    )
  })

  it("leaves a file card that opens a PDF alone when the moved note is named after it", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Plan.pdf", "%PDF-1.4\n")
    await writeFixture("Plan.pdf.md", "# Notes on the plan\n")
    // The resolver's ".md" fallback matches f1's Plan.pdf to the moved note,
    // but Obsidian opens f1 by its exact path, the PDF. f2 opens the note.
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Plan.pdf","x":0,"y":0,"width":400,"height":400}',
        '{"id":"f2","type":"file","file":"Plan.pdf.md","x":500,"y":0,"width":400,"height":400}',
      ]),
    )

    const result = await moveNote({
      oldPath: "Plan.pdf.md",
      newPath: "Archive/Plan.pdf.md",
      backlinkSources: ["Board.canvas"],
    })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Plan.pdf","x":0,"y":0,"width":400,"height":400}',
        '{"id":"f2","type":"file","file":"Archive/Plan.pdf.md","x":500,"y":0,"width":400,"height":400}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "Archive/Plan.pdf.md",
      links_updated: 1,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
  })

  it("does not report a Canvas whose only matching card opens a PDF as a missed backlink", async () => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture("Plan.pdf", "%PDF-1.4\n")
    await writeFixture("Plan.pdf.md", "# Notes on the plan\n")
    const pdfCardCanvas = obsidianCanvas([
      '{"id":"f1","type":"file","file":"Plan.pdf","x":0,"y":0,"width":400,"height":400}',
    ])
    // Not a backlink source, so the scan reads it and must rule it out.
    await writeFixture("Board.canvas", pdfCardCanvas)

    const result = await moveNote({ oldPath: "Plan.pdf.md", newPath: "Archive/Plan.pdf.md" })

    expect(result).toEqual({
      moved_to: "Archive/Plan.pdf.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Board.canvas")).toBe(pdfCardCanvas)
    // The rewrite leaves the card alone either way, so only this log shows
    // the scan matching the PDF card to the moved note. It must never fire,
    // whatever its context.
    expect(vi.mocked(logger.info)).not.toHaveBeenCalledWith(
      "backlink verification discovered sources the index missed",
      expect.anything(),
    )
  })

  it("leaves a backlink-source Canvas with no nodes list byte-identical and completes the move", async () => {
    const { writeFixture, moveNote, readNote, noteExists } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    // Each names Foo, but neither has a nodes list for a card to sit in.
    const topLevelArrayCanvas = '[{"id":"f1","type":"file","file":"Foo.md"}]'
    const nodesStringCanvas = '{"nodes":"[[Foo]]"}'
    await writeFixture("List.canvas", topLevelArrayCanvas)
    await writeFixture("Odd.canvas", nodesStringCanvas)

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["List.canvas", "Odd.canvas"],
    })

    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await noteExists("Foo.md")).toBe(false)
    expect(await readNote("List.canvas")).toBe(topLevelArrayCanvas)
    expect(await readNote("Odd.canvas")).toBe(nodesStringCanvas)
  })

  it("scans past a Canvas with no nodes list without logging it as unreadable", async () => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    // Names Foo, so it passes the substring pre-filter and is parsed.
    const nodesStringCanvas = '{"nodes":"[[Foo]]"}'
    await writeFixture("Odd.canvas", nodesStringCanvas)

    const result = await moveNote({ oldPath: "Foo.md", newPath: "Bar.md" })

    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Odd.canvas")).toBe(nodesStringCanvas)
    expect(vi.mocked(logger.warn)).not.toHaveBeenCalled()
  })

  it("points the file card of a Canvas with an uppercase extension at the moved note's new path", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Plan.md", "# Plan\n")
    await writeFixture(
      "Board.Canvas",
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Plan.md","x":0,"y":0,"width":400,"height":400}',
      ]),
    )

    const result = await moveNote({
      oldPath: "Plan.md",
      newPath: "Roadmap.md",
      backlinkSources: ["Board.Canvas"],
    })

    expect(await readNote("Board.Canvas")).toBe(
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Roadmap.md","x":0,"y":0,"width":400,"height":400}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "Roadmap.md",
      links_updated: 1,
      updated_notes: ["Board.Canvas"],
      pruned_empty_folders: 0,
    })
  })

  it("finds and rewrites a text-card link in a Canvas with an uppercase extension that the index missed", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    await writeFixture(
      "Board.CANVAS",
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"Start from [[Foo]]","x":0,"y":0,"width":250,"height":60}',
      ]),
    )

    const result = await moveNote({ oldPath: "Foo.md", newPath: "Bar.md" })

    expect(await readNote("Board.CANVAS")).toBe(
      obsidianCanvas([
        '{"id":"t1","type":"text","text":"Start from [[Bar]]","x":0,"y":0,"width":250,"height":60}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Board.CANVAS"],
      pruned_empty_folders: 0,
    })
  })

  it("aborts without writing when a Canvas backlink source is not valid JSON", async () => {
    const { writeFixture, moveNote, readNote, noteExists } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    await writeFixture("Hub.md", "See [[Foo]].\n")
    const brokenCanvas = '{"nodes":[{"id":"f1","type":"file","file":"Foo.md"'
    await writeFixture("Broken.canvas", brokenCanvas)

    await expect(
      moveNote({
        oldPath: "Foo.md",
        newPath: "Bar.md",
        backlinkSources: ["Broken.canvas", "Hub.md"],
      }),
    ).rejects.toThrow(
      new Error(
        'move aborted: could not read backlink source "Broken.canvas". Nothing was written.',
      ),
    )
    expect(await readNote("Foo.md")).toBe("# Foo\n")
    expect(await noteExists("Bar.md")).toBe(false)
    expect(await readNote("Hub.md")).toBe("See [[Foo]].\n")
    expect(await readNote("Broken.canvas")).toBe(brokenCanvas)
  })

  it("skips a Canvas that is not valid JSON during the scan and still completes the move", async () => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    const brokenCanvas = '{"nodes":[{"id":"f1","type":"file","file":"Foo.md"'
    await writeFixture("Broken.canvas", brokenCanvas)

    const result = await moveNote({ oldPath: "Foo.md", newPath: "Bar.md" })

    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Broken.canvas")).toBe(brokenCanvas)
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      "backlink scan: skipping a file that could not be read or parsed",
      {
        path: "Broken.canvas",
        // The text after the prefix is the JavaScript engine's own parse message.
        error: expect.stringMatching(/^\[Error\]: invalid \.canvas JSON: /),
      },
    )
  })
})

describe("moveNote — counts and summary", () => {
  it("counts every rewritten occurrence and lists changed notes sorted", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Beta.md", "[[Foo]] and again [[Foo|alias]].\n")
    await writeFixture("Alpha.md", "Single [[Foo]].\n")

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Beta.md", "Alpha.md"],
    })

    expect(await readNote("Beta.md")).toBe("[[Bar]] and again [[Bar|alias]].\n")
    expect(await readNote("Alpha.md")).toBe("Single [[Bar]].\n")
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 3,
      updated_notes: ["Alpha.md", "Beta.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites every source when there are more than one batch of them", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    // 25 sources span three batches of 10, exercising the batch-boundary
    // logic.
    const sources = Array.from({ length: 25 }, (_unused, index) => {
      const padded = String(index).padStart(2, "0")
      return `src-${padded}.md`
    })
    await Promise.all(sources.map((source) => writeFixture(source, "Link to [[Foo]].\n")))

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: sources,
    })

    const allRewritten = await Promise.all(sources.map((source) => readNote(source)))
    expect(allRewritten).toEqual(Array.from({ length: sources.length }, () => "Link to [[Bar]].\n"))
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 25,
      updated_notes: sources.toSorted(),
      pruned_empty_folders: 0,
    })
  })
})

describe("moveNote — guards", () => {
  it("throws when the destination already exists", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Bar.md", "occupied\n")

    await expect(moveNote({ oldPath: "Foo.md", newPath: "Bar.md" })).rejects.toThrow(
      new Error('destination exists: "Bar.md"'),
    )
    // The existing destination is left untouched.
    expect(await readNote("Bar.md")).toBe("occupied\n")
    expect(await readNote("Foo.md")).toBe("content\n")
  })

  it("throws when the source note does not exist", async () => {
    const { moveNote } = setupVault()
    await expect(moveNote({ oldPath: "Missing.md", newPath: "Bar.md" })).rejects.toThrow(
      new Error('note not found: "Missing.md"'),
    )
  })

  it("throws when the source is under a protected path", async () => {
    const { writeFixture, moveNote, noteExists } = setupVault()
    await writeFixture("About Me/Me.md", "memory\n")

    await expect(moveNote({ oldPath: "About Me/Me.md", newPath: "Bar.md" })).rejects.toThrow(
      new Error('cannot move protected path "About Me/Me.md"'),
    )
    expect(await noteExists("About Me/Me.md")).toBe(true)
  })

  it("throws when the destination is under a protected path", async () => {
    const { writeFixture, moveNote, noteExists } = setupVault()
    await writeFixture("Foo.md", "content\n")

    await expect(moveNote({ oldPath: "Foo.md", newPath: "About Me/Foo.md" })).rejects.toThrow(
      new Error('cannot move into protected path "About Me/Foo.md"'),
    )
    expect(await noteExists("Foo.md")).toBe(true)
  })

  it("refuses a destination that reaches a protected path through .. segments", async () => {
    const { writeFixture, moveNote, noteExists } = setupVault()
    await writeFixture("Foo.md", "content\n")

    // Normalizes to "Daily Notes/Foo.md", which must not slip past the guard.
    await expect(
      moveNote({ oldPath: "Foo.md", newPath: "Inbox/../Daily Notes/Foo.md" }),
    ).rejects.toThrow(new Error('cannot move into protected path "Daily Notes/Foo.md"'))
    expect(await noteExists("Foo.md")).toBe(true)
    expect(await noteExists("Daily Notes/Foo.md")).toBe(false)
  })

  it("rejects an absolute container path as the source", async () => {
    // Absolute inputs are rejected outright — the old bypass route into
    // protected folders never reaches a guard or the filesystem.
    const { vault, writeFixture, moveNote, noteExists } = setupVault()
    await writeFixture("About Me/Me.md", "memory\n")

    await expect(
      moveNote({ oldPath: `${vault}/About Me/Me.md`, newPath: "Bar.md" }),
    ).rejects.toThrow(
      new Error(`absolute path blocked: "${vault}/About Me/Me.md" must be vault-relative`),
    )
    expect(await noteExists("About Me/Me.md")).toBe(true)
    expect(await noteExists("Bar.md")).toBe(false)
  })

  it("rejects an absolute container path as the destination", async () => {
    const { vault, writeFixture, moveNote, noteExists } = setupVault()
    await writeFixture("Foo.md", "content\n")

    await expect(
      moveNote({ oldPath: "Foo.md", newPath: `${vault}/About Me/Foo.md` }),
    ).rejects.toThrow(
      new Error(`absolute path blocked: "${vault}/About Me/Foo.md" must be vault-relative`),
    )
    expect(await noteExists("Foo.md")).toBe(true)
    expect(await noteExists("About Me/Foo.md")).toBe(false)
  })

  it("refuses a source that escapes and re-enters the vault into a protected folder", async () => {
    const { vault, writeFixture, moveNote, noteExists } = setupVault()
    await writeFixture("About Me/Me.md", "memory\n")

    await expect(
      moveNote({
        oldPath: join("..", basename(vault), "About Me/Me.md"),
        newPath: "Bar.md",
      }),
    ).rejects.toThrow(new Error('cannot move protected path "About Me/Me.md"'))
    expect(await noteExists("About Me/Me.md")).toBe(true)
  })

  it("refuses a case-aliased spelling of a protected source", async () => {
    // On a case-insensitive filesystem "about me/" names the same folder as
    // "About Me/" — the guard's comparison is case-folded so the alias cannot
    // slip past it.
    const { writeFixture, moveNote, noteExists } = setupVault()
    await writeFixture("About Me/Me.md", "memory\n")

    await expect(moveNote({ oldPath: "about me/Me.md", newPath: "Bar.md" })).rejects.toThrow(
      new Error('cannot move protected path "about me/Me.md"'),
    )
    expect(await noteExists("About Me/Me.md")).toBe(true)
  })

  it("throws when source and destination are identical", async () => {
    const { writeFixture, moveNote } = setupVault()
    await writeFixture("Foo.md", "content\n")

    await expect(moveNote({ oldPath: "Foo.md", newPath: "Foo.md" })).rejects.toThrow(
      new Error("source and destination are the same path"),
    )
  })

  it("recognizes a traversal and a plain spelling of the same note as the same path", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")

    await expect(moveNote({ oldPath: "Inbox/../Foo.md", newPath: "Foo.md" })).rejects.toThrow(
      new Error("source and destination are the same path"),
    )
    expect(await readNote("Foo.md")).toBe("content\n")
  })

  it("moves a case-aliased old path via the on-disk spelling and rewrites backlinks", async (testContext) => {
    // This test is only meaningful where the filesystem resolves case-aliased
    // paths to the same file (macOS/Windows bind mounts) — the sibling test
    // below covers the case-sensitive branch, so exactly one of the two runs
    // per platform.
    const { writeFixture, moveNote, noteExists, readNote } = setupVault()
    await writeFixture("Projects/todo.md", "content\n")
    if (!(await noteExists("projects/todo.md"))) testContext.skip()
    await writeFixture("Hub.md", "Links [[todo]].\n")

    const result = await moveNote({
      oldPath: "projects/todo.md",
      newPath: "Archive/done.md",
    })

    expect(result).toEqual({
      moved_to: "Archive/done.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
    expect(await noteExists("Projects/todo.md")).toBe(false)
    expect(await readNote("Archive/done.md")).toBe("content\n")
    expect(await readNote("Hub.md")).toBe("Links [[done]].\n")
  })

  it("refuses a case-aliased old path when the filesystem is case-sensitive", async (testContext) => {
    // On a case-sensitive filesystem the aliased spelling names a file that
    // does not exist, so nothing may be moved — the inverse platform branch
    // of the sibling test above.
    const { writeFixture, moveNote, noteExists } = setupVault()
    await writeFixture("Projects/todo.md", "content\n")
    if (await noteExists("projects/todo.md")) testContext.skip()

    await expect(
      moveNote({ oldPath: "projects/todo.md", newPath: "Archive/done.md" }),
    ).rejects.toThrow(new Error('note not found: "projects/todo.md"'))
    expect(await noteExists("Projects/todo.md")).toBe(true)
  })

  it("reconciles a case-aliased old path to the filesystem listing's spelling on any host", async () => {
    // The identity read is redirected to the real spelling for the aliased
    // path, so the listing-reconciliation branch runs on every host — CI's
    // case-sensitive filesystem would otherwise never execute it. The
    // platform-gated pair above covers the real-filesystem behavior.
    const { vault, writeFixture, moveNote, noteExists, readNote } = setupVault()
    await writeFixture("Projects/todo.md", "content\n")
    await writeFixture("Hub.md", "Links [[todo]].\n")
    stubLstatAliases(new Map([[join(vault, "projects/todo.md"), join(vault, "Projects/todo.md")]]))

    const result = await moveNote({
      oldPath: "projects/todo.md",
      newPath: "Archive/done.md",
    })

    expect(result).toEqual({
      moved_to: "Archive/done.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
    expect(await noteExists("Projects/todo.md")).toBe(false)
    expect(await readNote("Archive/done.md")).toBe("content\n")
    expect(await readNote("Hub.md")).toBe("Links [[done]].\n")
  })

  it.skipIf(tempDiskIgnoresLetterCase)(
    "does not substitute a case-variant sibling that is a different file",
    async () => {
      // The requested note is absent from the supplied path list, and the
      // identity read reports a real but different entry for it. The
      // reconciliation must decline, because matching by folded name alone
      // would move and unlink the sibling, the wrong user-visible note.
      const { vault, writeFixture, moveNote, noteExists, readNote } = setupVault()
      await writeFixture("Projects/todo.md", "sibling content\n")
      await writeFixture("Hub.md", "Links [[todo]].\n")
      stubLstatAliases(new Map([[join(vault, "projects/todo.md"), join(vault, "Hub.md")]]))

      await expect(
        moveNote({ oldPath: "projects/todo.md", newPath: "Archive/done.md" }),
      ).rejects.toThrow(new Error('note not found: "projects/todo.md"'))
      expect(await readNote("Projects/todo.md")).toBe("sibling content\n")
      expect(await noteExists("Archive/done.md")).toBe(false)
    },
  )

  /** Prepares a letter-case rename of "Foo.md" to "foo.md" on any host: the wait
   *  returns at once, and both spellings open one entry, as on a mount that
   *  ignores letter case. The folder lists only "Foo.md", so both spellings walk
   *  to that one stored name. */
  const stubLetterCaseRename = (vault: string): void => {
    stubRenameWait()
    stubLstatAliases(new Map([[join(vault, "foo.md"), join(vault, "Foo.md")]]))
  }

  /** Saves new text over "Foo.md" while a letter-case rename has it parked in
   *  its own folder in .vault-cortex-tmp/. On a Docker Desktop mount, another
   *  program's save at the new spelling can land there. */
  const writeParkedFoo = async (vault: string, content: string): Promise<void> => {
    const [parkingFolder = "none"] = await readdir(join(vault, ".vault-cortex-tmp"))
    await writeFile(join(vault, ".vault-cortex-tmp", parkingFolder, "Foo.md"), content, "utf8")
  }

  /** The real stats of a file with inode 0, as some mounts report for every file. */
  const statWithZeroInode = async (path: string) => {
    const actualFs =
      await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
    const stats = await actualFs.statOrNull(path)

    if (stats) stats.ino = 0
    return stats
  }

  it("refuses a case-aliased old path on a mount that reports inode 0", async () => {
    // Inode 0 cannot show that the listed spelling is the requested note, so
    // the move keeps the spelling it was sent and the walk refuses it, as the
    // other tools do.
    const { vault, writeFixture, moveNote, noteExists } = setupVault()
    await writeFixture("Projects/todo.md", "content\n")
    const aliasedFullPath = join(vault, "projects/todo.md")
    vi.mocked(statOrNull).mockImplementation((path) => {
      return statWithZeroInode(path === aliasedFullPath ? join(vault, "Projects/todo.md") : path)
    })
    onTestFinished(() => vi.mocked(statOrNull).mockRestore())
    stubZeroInodes(new Map([[join(vault, "projects"), join(vault, "Projects")]]))

    await expect(
      moveNote({ oldPath: "projects/todo.md", newPath: "Archive/done.md" }),
    ).rejects.toThrow(
      new Error(
        'ENOENT: "projects/todo.md" matches no name its folder lists; use the spelling a listing returns',
      ),
    )
    expect(await noteExists("Projects/todo.md")).toBe(true)
    expect(await noteExists("Archive/done.md")).toBe(false)
  })

  it.skipIf(tempDiskIgnoresLetterCase)(
    "refuses a letter-case rename onto a distinct note on a mount that reports inode 0",
    async () => {
      // With inode 0 on both notes, only the names tell them apart, so the move
      // must check the destination instead of renaming over it.
      const { writeFixture, moveNote, readNote } = setupVault()
      await writeFixture("Foo.md", "# Foo\n")
      await writeFixture("foo.md", "# Other\n")
      stubZeroInodes()

      await expect(moveNote({ oldPath: "Foo.md", newPath: "foo.md" })).rejects.toThrow(
        new Error('destination exists: "foo.md"'),
      )
      expect(await readNote("Foo.md")).toBe("# Foo\n")
      expect(await readNote("foo.md")).toBe("# Other\n")
    },
  )

  it("renames letter case and rewrites links to the new casing", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "Self [[Foo]].\n")
    await writeFixture("Hub.md", "Links [[Foo]].\n")
    stubLetterCaseRename(vault)

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "foo.md",
      backlinkSources: ["Hub.md"],
    })

    expect(result).toEqual({
      moved_to: "foo.md",
      links_updated: 2,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
    // The listing shows the stored spelling; on a disk that ignores letter case
    // a read of "foo.md" would also open an unrenamed "Foo.md"
    expect((await readdir(vault)).toSorted()).toEqual([".vault-cortex-tmp", "Hub.md", "foo.md"])
    expect(await readdir(join(vault, ".vault-cortex-tmp"))).toEqual([])
    expect(await readNote("foo.md")).toBe("Self [[foo]].\n")
    expect(await readNote("Hub.md")).toBe("Links [[foo]].\n")
  })

  it("leaves / and ../ links that already write the new casing, and rewrites the ones that do not", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    await writeFixture("A/Hub.md", "[[/foo]] [[../foo]] [[../../foo]], [[/Foo]] [[../FOO]]\n")
    stubLetterCaseRename(vault)

    const result = await moveNote({ oldPath: "Foo.md", newPath: "foo.md" })

    expect(await readNote("A/Hub.md")).toBe(
      "[[/foo]] [[../foo]] [[../../foo]], [[foo]] [[../foo]]\n",
    )
    expect(result).toEqual({
      moved_to: "foo.md",
      links_updated: 2,
      updated_notes: ["A/Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("keeps an edit the renamed note gets during the wait of a letter-case rename", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    // The self-link makes the rename save the note's text again
    await writeFixture("Foo.md", "Self [[Foo]].\n")
    stubLstatAliases(new Map([[join(vault, "foo.md"), join(vault, "Foo.md")]]))
    stubRenameWait(() => writeParkedFoo(vault, "Self [[Foo]] and [[Foo]], edited.\n"))

    const result = await moveNote({ oldPath: "Foo.md", newPath: "foo.md" })

    expect(await readNote("foo.md")).toBe("Self [[foo]] and [[foo]], edited.\n")
    expect(result).toEqual({
      moved_to: "foo.md",
      links_updated: 2,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("keeps the renamed note's text when its own link is removed during the wait of a letter-case rename", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "Self [[Foo]].\n")
    stubLstatAliases(new Map([[join(vault, "foo.md"), join(vault, "Foo.md")]]))
    stubRenameWait(() => writeParkedFoo(vault, "Links nothing.\n"))

    const result = await moveNote({ oldPath: "Foo.md", newPath: "foo.md" })

    expect(await readNote("foo.md")).toBe("Links nothing.\n")
    expect(result).toEqual({
      moved_to: "foo.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("keeps an edit a linking note gets during the wait of a letter-case rename", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    await writeFixture("Hub.md", "Links [[Foo]].\n")
    stubLstatAliases(new Map([[join(vault, "foo.md"), join(vault, "Foo.md")]]))
    stubRenameWait(() => writeFixture("Hub.md", "Links [[Foo]] and [[Foo]] again.\n"))

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "foo.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("Links [[foo]] and [[foo]] again.\n")
    expect(result).toEqual({
      moved_to: "foo.md",
      links_updated: 2,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("leaves a linking note deleted during the wait of a letter-case rename deleted", async () => {
    const { vault, writeFixture, moveNote, noteExists, readNote } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    await writeFixture("Gone.md", "Links [[Foo]].\n")
    await writeFixture("Hub.md", "Links [[Foo]].\n")
    stubLstatAliases(new Map([[join(vault, "foo.md"), join(vault, "Foo.md")]]))
    stubRenameWait(() => rm(join(vault, "Gone.md"), { force: true }))

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "foo.md",
      backlinkSources: ["Gone.md", "Hub.md"],
    })

    expect(await noteExists("Gone.md")).toBe(false)
    expect(await readNote("Hub.md")).toBe("Links [[foo]].\n")
    expect(result).toEqual({
      moved_to: "foo.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("keeps a linking note's text when its link is removed during the wait of a letter-case rename", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    await writeFixture("Edited.md", "Links [[Foo]].\n")
    await writeFixture("Hub.md", "Links [[Foo]].\n")
    stubLstatAliases(new Map([[join(vault, "foo.md"), join(vault, "Foo.md")]]))
    stubRenameWait(() => writeFixture("Edited.md", "Links nothing.\n"))

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "foo.md",
      backlinkSources: ["Edited.md", "Hub.md"],
    })

    expect(await readNote("Edited.md")).toBe("Links nothing.\n")
    expect(await readNote("Hub.md")).toBe("Links [[foo]].\n")
    expect(result).toEqual({
      moved_to: "foo.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it.skipIf(tempDiskIgnoresLetterCase)(
    "refuses a letter-case rename beside a third spelling before anything moves",
    async () => {
      const { vault, writeFixture, moveNote, readNote } = setupVault()
      await writeFixture("Foo.md", "# Foo\n")
      await writeFixture("FOO.md", "# Other\n")
      stubRenameWait()

      await expect(moveNote({ oldPath: "Foo.md", newPath: "foo.md" })).rejects.toThrow(
        new Error(secondSpellingMessage({ newPath: "foo.md", existingPath: "FOO.md" })),
      )
      expect((await readdir(vault)).toSorted()).toEqual(["FOO.md", "Foo.md"])
      expect(await readNote("Foo.md")).toBe("# Foo\n")
      expect(await readNote("FOO.md")).toBe("# Other\n")
    },
  )

  it("refuses a letter-case rename beside a look-alike on a disk that ignores letter case", async () => {
    // "team plan.md" opens the renamed note itself there, so the path has no
    // new name to compare with the look-alike
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Team Plan.md", "# Plan\n")
    await writeFixture("Team\u00A0Plan.md", "# Other\n")
    stubRenameWait()
    stubLstatAliases(new Map([[join(vault, "team plan.md"), join(vault, "Team Plan.md")]]))

    await expect(moveNote({ oldPath: "Team Plan.md", newPath: "team plan.md" })).rejects.toThrow(
      new Error(
        secondSpellingMessage({ newPath: "Team Plan.md", existingPath: "Team\u00A0Plan.md" }),
      ),
    )
    expect((await readdir(vault)).toSorted()).toEqual(["Team Plan.md", "Team\u00A0Plan.md"])
    expect(await readNote("Team Plan.md")).toBe("# Plan\n")
    expect(await readNote("Team\u00A0Plan.md")).toBe("# Other\n")
  })

  it.each(LOOK_ALIKE_NOTE_NAMES)(
    "renames a note to a name that differs only in $label once the old name has left",
    async ({ name, lookAlike }) => {
      const { vault, writeFixture, moveNote, readNote } = setupVault()
      await writeFixture(lookAlike, "# Plan\n")
      const namesDuringWait: string[][] = []
      stubRenameWait(async () => {
        namesDuringWait.push(await readdir(vault))
      })

      const result = await moveNote({ oldPath: lookAlike, newPath: name })

      expect(result).toEqual({
        moved_to: name,
        links_updated: 0,
        updated_notes: [],
        pruned_empty_folders: 0,
      })
      // Neither name is in the folder while the rename waits
      expect(namesDuringWait).toEqual([[".vault-cortex-tmp"]])
      expect((await readdir(vault)).toSorted()).toEqual([".vault-cortex-tmp", name].toSorted())
      expect(await readNote(name)).toBe("# Plan\n")
    },
  )

  it("rewrites the links to a note whose no-break space a rename removes", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Team\u00A0plan.md", "Self [[Team\u00A0plan]].\n")
    await writeFixture("Hub.md", "Links [[Team\u00A0plan|the plan]].\n")
    stubRenameWait()

    const result = await moveNote({
      oldPath: "Team\u00A0plan.md",
      newPath: "Team plan.md",
      backlinkSources: ["Hub.md"],
    })

    expect(result).toEqual({
      moved_to: "Team plan.md",
      links_updated: 2,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Team plan.md")).toBe("Self [[Team plan]].\n")
    expect(await readNote("Hub.md")).toBe("Links [[Team plan|the plan]].\n")
  })

  it("refuses to create a look-alike of a note while the note is renamed", async () => {
    const { vault, writeFixture, moveNote } = setupVault()
    await writeFixture("Team Plan.md", "# Plan\n")
    const createOutcomes: PromiseSettledResult<unknown>[] = []
    stubRenameWait(async () => {
      const createLookAlike = async () => {
        return vaultFs.writeNote(
          {
            vaultPath: vault,
            path: "Team\u00A0plan.md",
            body: "other\n",
            windowsBindMount: false,
          },
          createLoggerMock(),
        )
      }
      createOutcomes.push(...(await Promise.allSettled([createLookAlike()])))
    })

    const result = await moveNote({ oldPath: "Team Plan.md", newPath: "Team plan.md" })

    expect(result).toEqual({
      moved_to: "Team plan.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(createOutcomes).toEqual([
      { status: "rejected", reason: new Error("concurrent write in progress") },
    ])
    expect((await readdir(vault)).toSorted()).toEqual([".vault-cortex-tmp", "Team plan.md"])
  })

  it("refuses a folder named as a note while the note is renamed", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Work/Plan.md", "# Plan\n")
    const createOutcomes: PromiseSettledResult<unknown>[] = []
    stubRenameWait(async () => {
      const createInFolder = vaultFs.writeNote(
        {
          vaultPath: vault,
          path: "Work/PLAN.md/a.md",
          body: "other\n",
          windowsBindMount: false,
        },
        createLoggerMock(),
      )
      createOutcomes.push(...(await Promise.allSettled([createInFolder])))
    })

    const result = await moveNote({ oldPath: "Work/Plan.md", newPath: "Work/plan.md" })

    expect(result).toEqual({
      moved_to: "Work/plan.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(createOutcomes).toEqual([
      { status: "rejected", reason: new Error("concurrent write in progress") },
    ])
    expect(await readdir(join(vault, "Work"))).toEqual(["plan.md"])
    expect(await readNote("Work/plan.md")).toBe("# Plan\n")
  })

  it("keeps the folder of a note while the note is renamed", async () => {
    const { vault, writeFixture, moveNote } = setupVault()
    await writeFixture("Work/Plan.md", "# Plan\n")
    await writeFixture("Work/Old.md", "# Old\n")
    const deleteResults: unknown[] = []
    stubRenameWait(async () => {
      deleteResults.push(
        await vaultFs.deleteNote(
          {
            vaultPath: vault,
            path: "Work/Old.md",
            protectedPaths: PROTECTED,
            pruneEmptyFolders: true,
            trashOption: "none",
          },
          createLoggerMock(),
        ),
      )
    })

    await moveNote({ oldPath: "Work/Plan.md", newPath: "Work/plan.md" })

    // Without its folder, another call could create "work" before the note is back
    expect(deleteResults).toEqual([{ prunedFolderCount: 0 }])
    expect(await readdir(join(vault, "Work"))).toEqual(["plan.md"])
  })

  it("moves a note whose name holds a no-break space to another folder", async () => {
    const { writeFixture, moveNote, readNote, noteExists } = setupVault()
    await writeFixture("Team\u00A0plan.md", "# Plan\n")

    const result = await moveNote({
      oldPath: "Team\u00A0plan.md",
      newPath: "Archive/Team\u00A0plan.md",
    })

    expect(result).toEqual({
      moved_to: "Archive/Team\u00A0plan.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Archive/Team\u00A0plan.md")).toBe("# Plan\n")
    expect(await noteExists("Team\u00A0plan.md")).toBe(false)
  })

  it("moves a note between folders whose names differ in a dotless i", async () => {
    // A Mac's disk keeps "ı" and "i" apart, so this is not a letter-case rename
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Sınır/Plan.md", "# Plan\n")

    const result = await moveNote({ oldPath: "Sınır/Plan.md", newPath: "Sinir/Plan.md" })

    expect(result).toEqual({
      moved_to: "Sinir/Plan.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readdir(join(vault, "Sınır"))).toEqual([])
    expect(await readNote("Sinir/Plan.md")).toBe("# Plan\n")
  })

  it("refuses to change the letter case of a folder's name and moves nothing", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Inbox/Foo.md", "# Foo\n")

    await expect(moveNote({ oldPath: "Inbox/Foo.md", newPath: "inbox/Foo.md" })).rejects.toThrow(
      folderSpellingError("Inbox"),
    )
    expect(await readdir(vault)).toEqual(["Inbox"])
    expect(await readNote("Inbox/Foo.md")).toBe("# Foo\n")
  })

  it.skipIf(tempDiskIgnoresLetterCase)(
    "refuses a move between two spellings of one folder when both exist",
    async () => {
      const { vault, writeFixture, moveNote } = setupVault()
      await writeFixture("Inbox/Foo.md", "# Foo\n")
      await writeFixture("inbox/Bar.md", "# Bar\n")

      await expect(moveNote({ oldPath: "Inbox/Foo.md", newPath: "inbox/Foo.md" })).rejects.toThrow(
        folderSpellingError("Inbox"),
      )
      expect((await readdir(vault, { recursive: true })).toSorted()).toEqual([
        "Inbox",
        "Inbox/Foo.md",
        "inbox",
        "inbox/Bar.md",
      ])
    },
  )

  it.each(LOOK_ALIKE_FOLDER_NAMES)(
    "refuses a move between two folders whose names differ only in $label",
    async ({ name, lookAlike }) => {
      const { vault, writeFixture, moveNote } = setupVault()
      await writeFixture(`${lookAlike}/Foo.md`, "# Foo\n")
      await writeFixture(`${name}/Bar.md`, "# Bar\n")

      await expect(
        moveNote({ oldPath: `${lookAlike}/Foo.md`, newPath: `${name}/Foo.md` }),
      ).rejects.toThrow(folderSpellingError(lookAlike))
      expect((await readdir(vault, { recursive: true })).toSorted()).toEqual(
        [lookAlike, `${lookAlike}/Foo.md`, name, `${name}/Bar.md`].toSorted(),
      )
    },
  )

  it.each(LOOK_ALIKE_FOLDER_NAMES)(
    "moves a note under another file name between two folders whose names differ only in $label",
    async ({ name, lookAlike }) => {
      const { vault, writeFixture, moveNote, readNote } = setupVault()
      await writeFixture(`${lookAlike}/Foo.md`, "# Foo\n")
      await writeFixture(`${name}/Bar.md`, "# Bar\n")

      const result = await moveNote({
        oldPath: `${lookAlike}/Foo.md`,
        newPath: `${name}/Foo 2.md`,
      })

      expect(result).toEqual({
        moved_to: `${name}/Foo 2.md`,
        links_updated: 0,
        updated_notes: [],
        pruned_empty_folders: 0,
      })
      expect((await readdir(vault, { recursive: true })).toSorted()).toEqual(
        [lookAlike, name, `${name}/Bar.md`, `${name}/Foo 2.md`].toSorted(),
      )
      expect(await readNote(`${name}/Foo 2.md`)).toBe("# Foo\n")
    },
  )

  it("refuses a destination that differs from another note only in a no-break space", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Draft.md", "# Draft\n")
    await writeFixture("Notes/Team plan.md", "# Plan\n")

    await expect(
      moveNote({ oldPath: "Draft.md", newPath: "Notes/Team\u00A0plan.md" }),
    ).rejects.toThrow(
      new Error(
        secondSpellingMessage({
          newPath: "Notes/Team\u00A0plan.md",
          existingPath: "Notes/Team plan.md",
        }),
      ),
    )
    expect(await readdir(join(vault, "Notes"))).toEqual(["Team plan.md"])
    expect(await readNote("Draft.md")).toBe("# Draft\n")
  })

  it.skipIf(tempDiskIgnoresLetterCase)(
    "refuses a destination that is a second spelling of another note",
    async () => {
      const { vault, writeFixture, moveNote, readNote } = setupVault()
      await writeFixture("Draft.md", "# Draft\n")
      await writeFixture("Notes/Plan.md", "# Plan\n")

      await expect(moveNote({ oldPath: "Draft.md", newPath: "Notes/plan.md" })).rejects.toThrow(
        new Error(
          secondSpellingMessage({ newPath: "Notes/plan.md", existingPath: "Notes/Plan.md" }),
        ),
      )
      expect((await readdir(vault, { recursive: true })).toSorted()).toEqual([
        "Draft.md",
        "Notes",
        "Notes/Plan.md",
      ])
      expect(await readNote("Draft.md")).toBe("# Draft\n")
    },
  )

  it.skipIf(tempDiskIgnoresLetterCase)(
    "refuses a destination that is a second spelling of a note named like the source",
    async () => {
      const { vault, writeFixture, moveNote, readNote } = setupVault()
      await writeFixture("Drafts/Plan.md", "# Draft\n")
      await writeFixture("Notes/Plan.md", "# Plan\n")

      await expect(
        moveNote({ oldPath: "Drafts/Plan.md", newPath: "Notes/plan.md" }),
      ).rejects.toThrow(
        new Error(
          secondSpellingMessage({ newPath: "Notes/plan.md", existingPath: "Notes/Plan.md" }),
        ),
      )
      expect((await readdir(vault, { recursive: true })).toSorted()).toEqual([
        "Drafts",
        "Drafts/Plan.md",
        "Notes",
        "Notes/Plan.md",
      ])
      expect(await readNote("Drafts/Plan.md")).toBe("# Draft\n")
    },
  )

  it("refuses a rename to the name the note is already stored under", async () => {
    const { vault, writeFixture, moveNote } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    stubLstatAliases(new Map([[join(vault, "foo.md"), join(vault, "Foo.md")]]))

    await expect(moveNote({ oldPath: "foo.md", newPath: "Foo.md" })).rejects.toThrow(
      new Error("source and destination are the same path"),
    )
    expect(await readdir(vault)).toEqual(["Foo.md"])
  })

  it("leaves a link already in the new casing alone on a letter-case rename", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    await writeFixture("Hub.md", "Old [[Foo]], new [[foo]].\n")
    stubLetterCaseRename(vault)

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "foo.md",
      backlinkSources: ["Hub.md"],
    })

    // The old-casing link is the control: rewriting it proves the rename
    // reached the link rewrite, so the count of one is the new-casing link
    // being skipped
    expect(result).toEqual({
      moved_to: "foo.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Hub.md")).toBe("Old [[foo]], new [[foo]].\n")
  })

  it("points a Canvas file card and text card at the new casing on a letter-case rename", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Foo.md","x":0,"y":0,"width":400,"height":400}',
        '{"id":"t1","type":"text","text":"See [[Foo]]","x":500,"y":0,"width":250,"height":60}',
      ]),
    )
    stubLetterCaseRename(vault)

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "foo.md",
      backlinkSources: ["Board.canvas"],
    })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"foo.md","x":0,"y":0,"width":400,"height":400}',
        '{"id":"t1","type":"text","text":"See [[foo]]","x":500,"y":0,"width":250,"height":60}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "foo.md",
      links_updated: 2,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
  })

  it("renames letter case on the host's own disk", async () => {
    // Nothing but the wait is stubbed, so CI runs this on a disk that keeps the
    // two spellings apart and a Mac runs it on one that does not.
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    stubRenameWait()

    const result = await moveNote({ oldPath: "Foo.md", newPath: "foo.md" })

    expect(result).toEqual({
      moved_to: "foo.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect((await readdir(vault)).toSorted()).toEqual([".vault-cortex-tmp", "foo.md"])
    expect(await readNote("foo.md")).toBe("content\n")
  })

  it("refuses to rename a symlinked note onto the note it points at", async (testContext) => {
    const { vault, writeFixture, moveNote, readNote, noteExists } = setupVault()
    await writeFixture("Foo.md", "content\n")

    // Runs only where the filesystem is case-sensitive: elsewhere the two
    // spellings cannot be two entries.
    if (await noteExists("foo.md")) testContext.skip()
    await symlink("Foo.md", join(vault, "foo.md"))

    await expect(moveNote({ oldPath: "foo.md", newPath: "Foo.md" })).rejects.toThrow(
      new Error('destination exists: "Foo.md"'),
    )
    expect(await readNote("Foo.md")).toBe("content\n")
    expect((await lstat(join(vault, "foo.md"))).isSymbolicLink()).toBe(true)
  })

  it.skipIf(tempDiskIgnoresLetterCase)(
    "refuses a letter-case rename onto a broken symlink and leaves the note in place",
    async () => {
      const { vault, writeFixture, moveNote, readNote } = setupVault()
      await writeFixture("Foo.md", "content\n")
      await symlink("missing.md", join(vault, "foo.md"))
      stubRenameWait()

      await expect(moveNote({ oldPath: "Foo.md", newPath: "foo.md" })).rejects.toThrow(
        new Error('destination exists: "foo.md"'),
      )
      expect((await readdir(vault)).toSorted()).toEqual(["Foo.md", "foo.md"])
      expect(await readNote("Foo.md")).toBe("content\n")
    },
  )

  it("refuses to rename a hard-linked note onto its case-variant twin", async (testContext) => {
    const { vault, writeFixture, moveNote, readNote, noteExists } = setupVault()
    await writeFixture("Foo.md", "content\n")

    // Runs only where the filesystem is case-sensitive: elsewhere the two
    // spellings cannot be two entries.
    if (await noteExists("foo.md")) testContext.skip()
    await link(join(vault, "Foo.md"), join(vault, "foo.md"))

    await expect(moveNote({ oldPath: "foo.md", newPath: "Foo.md" })).rejects.toThrow(
      new Error('destination exists: "Foo.md"'),
    )
    expect((await readdir(vault)).toSorted()).toEqual(["Foo.md", "foo.md"])
    expect(await readNote("foo.md")).toBe("content\n")
  })

  it("reports the renamed-but-stale-links state when the post-rename write fails", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    // The self-link makes the post-rename content write happen.
    await writeFixture("Foo.md", "Self [[Foo]].\n")
    stubLetterCaseRename(vault)

    const newFullPath = join(vault, "foo.md")
    vi.mocked(atomicWriteFile).mockImplementation(async (writeParams, writeLogger) => {
      if (writeParams.filePath === newFullPath) {
        throw new Error("ENOSPC: no space left")
      }
      const actualVaultFilesystem =
        await vi.importActual<typeof import("../vault-filesystem.js")>("../vault-filesystem.js")
      return actualVaultFilesystem.atomicWriteFile(writeParams, writeLogger)
    })
    onTestFinished(() => vi.mocked(atomicWriteFile).mockRestore())

    await expect(moveNote({ oldPath: "Foo.md", newPath: "foo.md" })).rejects.toThrow(
      new Error(
        'move incomplete: renamed to "foo.md" but its own links still use the old spelling. Edit the note to update them.',
      ),
    )
    // The rename itself went through — the note lives at the new spelling
    // with its original content.
    expect(await readNote("foo.md")).toBe("Self [[Foo]].\n")
  })

  it("names the already-renamed state when a backlink write fails after a letter-case rename", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    // No self-link, so the only atomicWriteFile call is the backlink source.
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "Links [[Foo]].\n")
    stubLetterCaseRename(vault)

    const hubFullPath = join(vault, "Hub.md")
    vi.mocked(atomicWriteFile).mockImplementation(async (writeParams, writeLogger) => {
      if (writeParams.filePath === hubFullPath) {
        throw new Error("ENOSPC: no space left")
      }
      const actualVaultFilesystem =
        await vi.importActual<typeof import("../vault-filesystem.js")>("../vault-filesystem.js")
      return actualVaultFilesystem.atomicWriteFile(writeParams, writeLogger)
    })
    onTestFinished(() => vi.mocked(atomicWriteFile).mockRestore())

    await expect(
      moveNote({
        oldPath: "Foo.md",
        newPath: "foo.md",
        backlinkSources: ["Hub.md"],
      }),
    ).rejects.toThrow(
      new Error(
        'move incomplete: failed updating "Hub.md" (0/1 sources written). ' +
          'The note was already renamed to "foo.md"; update the remaining ' +
          "links directly.",
      ),
    )
    expect(await readNote("foo.md")).toBe("content\n")
    expect(await readNote("Hub.md")).toBe("Links [[Foo]].\n")
  })

  it("tells the caller to delete the written copy when a backlink write fails in an ordinary move", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "Links [[Foo]].\n")

    const hubFullPath = join(vault, "Hub.md")
    vi.mocked(atomicWriteFile).mockImplementation(async (writeParams, writeLogger) => {
      if (writeParams.filePath === hubFullPath) {
        throw new Error("ENOSPC: no space left")
      }
      const actualVaultFilesystem =
        await vi.importActual<typeof import("../vault-filesystem.js")>("../vault-filesystem.js")
      return actualVaultFilesystem.atomicWriteFile(writeParams, writeLogger)
    })
    onTestFinished(() => vi.mocked(atomicWriteFile).mockRestore())

    await expect(
      moveNote({ oldPath: "Foo.md", newPath: "Bar.md", backlinkSources: ["Hub.md"] }),
    ).rejects.toThrow(
      new Error(
        'move incomplete: failed updating "Hub.md" (0/1 sources written). ' +
          'Original not deleted — delete "Bar.md", then re-run to finish.',
      ),
    )
    // Both copies exist, which is why a plain re-run would fail on the destination.
    expect(await readNote("Foo.md")).toBe("content\n")
    expect(await readNote("Bar.md")).toBe("content\n")
  })

  it("keeps backlink locks until every started save finishes after a save fails", async () => {
    const { vault, logger, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Failed.md", "Links [[Foo]].\n")
    await writeFixture("Delayed.md", "Links [[Foo]].\n")
    const delayedSave = Promise.withResolvers<undefined>()
    const failedSaveStarted = Promise.withResolvers<undefined>()
    const delayedSaveStarted = Promise.withResolvers<undefined>()
    const actualVaultFilesystem =
      await vi.importActual<typeof import("../vault-filesystem.js")>("../vault-filesystem.js")
    vi.mocked(atomicWriteFile).mockImplementation(async (writeParams, writeLogger) => {
      if (writeParams.filePath === join(vault, "Failed.md")) {
        await delayedSaveStarted.promise
        failedSaveStarted.resolve(undefined)
        throw new Error("ENOSPC: no space left")
      }
      const isDelayedRewrite =
        writeParams.filePath === join(vault, "Delayed.md") &&
        writeParams.content === "Links [[Bar]].\n"

      if (isDelayedRewrite) {
        delayedSaveStarted.resolve(undefined)
        await delayedSave.promise
      }
      return actualVaultFilesystem.atomicWriteFile(writeParams, writeLogger)
    })
    onTestFinished(() => vi.mocked(atomicWriteFile).mockRestore())
    const rejection = captureRejection(
      moveNote({
        oldPath: "Foo.md",
        newPath: "Bar.md",
        backlinkSources: ["Failed.md", "Delayed.md"],
      }),
    )
    onTestFinished(async () => {
      delayedSave.resolve(undefined)
      await rejection
    })

    await failedSaveStarted.promise
    await new Promise<void>((resolve) => setImmediate(resolve))
    await expect(
      vaultPatcher.patchNote(
        { vaultPath: vault, path: "Delayed.md", operation: "append", content: "Racing edit." },
        logger,
      ),
    ).rejects.toThrow(new Error("concurrent write in progress"))

    delayedSave.resolve(undefined)
    expect(await rejection).toEqual(
      new Error(
        'move incomplete: failed updating "Failed.md" (0/2 sources written). ' +
          'Original not deleted — delete "Bar.md", then re-run to finish.',
      ),
    )
    expect(await readNote("Foo.md")).toBe("content\n")
    expect(await readNote("Bar.md")).toBe("content\n")
    expect(await readNote("Failed.md")).toBe("Links [[Foo]].\n")
    expect(await readNote("Delayed.md")).toBe("Links [[Bar]].\n")
    await vaultPatcher.patchNote(
      { vaultPath: vault, path: "Delayed.md", operation: "append", content: "After the move." },
      logger,
    )
    expect(await readNote("Delayed.md")).toBe("Links [[Bar]].\nAfter the move.\n")
  })

  it("tells the caller to delete the original when deleting it fails in an ordinary move", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "Links [[Foo]].\n")

    const oldFullPath = join(vault, "Foo.md")
    vi.mocked(unlink).mockImplementation(async (path) => {
      if (path === oldFullPath) {
        throw new Error("EACCES: permission denied")
      }
      const actualFsPromises =
        await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
      return actualFsPromises.unlink(path)
    })
    onTestFinished(() => vi.mocked(unlink).mockRestore())

    await expect(
      moveNote({ oldPath: "Foo.md", newPath: "Bar.md", backlinkSources: ["Hub.md"] }),
    ).rejects.toThrow(
      new Error(
        'move incomplete: "Bar.md" written but could not delete "Foo.md". Delete "Foo.md" manually to finish.',
      ),
    )
    // Every write landed before the delete, so only the original copy is left over.
    expect({
      original: await readNote("Foo.md"),
      moved: await readNote("Bar.md"),
      backlinkSource: await readNote("Hub.md"),
    }).toEqual({
      original: "content\n",
      moved: "content\n",
      backlinkSource: "Links [[Bar]].\n",
    })
  })

  it("throws when a path does not end in .md", async () => {
    const { writeFixture, moveNote } = setupVault()
    await writeFixture("Foo.md", "content\n")

    await expect(moveNote({ oldPath: "Foo.md", newPath: "Bar.txt" })).rejects.toThrow(
      new Error('path must end in ".md" (received "Bar.txt")'),
    )
  })

  it("throws when a path escapes the vault root", async () => {
    const { writeFixture, moveNote } = setupVault()
    await writeFixture("Foo.md", "content\n")

    await expect(moveNote({ oldPath: "Foo.md", newPath: "../escape.md" })).rejects.toThrow(
      new Error('path traversal blocked: "../escape.md" escapes vault root'),
    )
  })
})

describe("moveNote — characters in the new name", () => {
  it.each([
    { label: "a colon", newPath: "Q: A.md", message: colonNameMessage("Q: A.md") },
    {
      label: "a colon in a new folder's name",
      newPath: "Meeting 10:30/A.md",
      message: colonNameMessage("Meeting 10:30/A.md"),
    },
    {
      label: "a control character",
      newPath: "A\tB.md",
      message: controlCharacterNameMessage("U+0009"),
    },
    {
      label: "the form of a Windows short name",
      newPath: "Archive/NOTES~1.md",
      message: windowsShortNameMessage("NOTES~1.md"),
    },
  ])("refuses $label before anything changes", async ({ newPath, message }) => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("A.md", "# A\n")
    await writeFixture("Hub.md", "Links [[A]].\n")

    await expect(
      moveNote({ oldPath: "A.md", newPath, backlinkSources: ["Hub.md"] }),
    ).rejects.toThrow(new Error(message))
    expect((await readdir(vault)).toSorted()).toEqual(["A.md", "Hub.md"])
    expect(await readNote("A.md")).toBe("# A\n")
    expect(await readNote("Hub.md")).toBe("Links [[A]].\n")
  })

  it("refuses to move a note in the form of a Windows short name under that name", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("NOTES~1.md", "# A\n")
    await writeFixture("Hub.md", "Links [[NOTES~1]].\n")

    await expect(
      moveNote({
        oldPath: "NOTES~1.md",
        newPath: "Archive/NOTES~1.md",
        backlinkSources: ["Hub.md"],
      }),
    ).rejects.toThrow(new Error(windowsShortNameMessage("NOTES~1.md")))
    expect((await readdir(vault)).toSorted()).toEqual(["Hub.md", "NOTES~1.md"])
    expect(await readNote("NOTES~1.md")).toBe("# A\n")
    expect(await readNote("Hub.md")).toBe("Links [[NOTES~1]].\n")
  })

  it("moves a note in the form of a Windows short name under another name", async () => {
    const { writeFixture, moveNote, readNote, noteExists } = setupVault()
    await writeFixture("NOTES~1.md", "# A\n")

    const result = await moveNote({ oldPath: "NOTES~1.md", newPath: "Archive/Notes.md" })

    expect(result).toEqual({
      moved_to: "Archive/Notes.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Archive/Notes.md")).toBe("# A\n")
    expect(await noteExists("NOTES~1.md")).toBe(false)
  })

  it.each([
    { label: "to another folder", newPath: "Archive/Q: A | B.md" },
    { label: "to a new name that keeps them", newPath: "Q: A | B (old).md" },
    { label: "to a plain name", newPath: "A.md" },
  ])("moves a note whose name holds a colon and a pipe $label", async ({ newPath }) => {
    const { writeFixture, moveNote, readNote, noteExists } = setupVault()
    await writeFixture("Q: A | B.md", "# A\n")

    const result = await moveNote({ oldPath: "Q: A | B.md", newPath })

    expect(result).toEqual({
      moved_to: newPath,
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readNote(newPath)).toBe("# A\n")
    expect(await noteExists("Q: A | B.md")).toBe(false)
  })

  it("moves a note between folders whose names hold a colon", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Meeting 10:30/a.md", "# A\n")

    const result = await moveNote({
      oldPath: "Meeting 10:30/a.md",
      newPath: "Meetings 10:30/a.md",
    })

    expect(result).toEqual({
      moved_to: "Meetings 10:30/a.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Meetings 10:30/a.md")).toBe("# A\n")
  })

  it.skipIf(tempDiskIgnoresLetterCase)(
    "changes the letter case of a name holding a colon on a disk that keeps both spellings",
    async () => {
      const { vault, writeFixture, moveNote, readNote } = setupVault()
      await writeFixture("Q: a.md", "# A\n")
      stubRenameWait()

      const result = await moveNote({ oldPath: "Q: a.md", newPath: "q: a.md" })

      expect(result).toEqual({
        moved_to: "q: a.md",
        links_updated: 0,
        updated_notes: [],
        pruned_empty_folders: 0,
      })
      expect((await readdir(vault)).filter((name) => name.endsWith(".md"))).toEqual(["q: a.md"])
      expect(await readNote("q: a.md")).toBe("# A\n")
    },
  )

  it("changes the letter case of a name holding a colon where both spellings open one entry", async () => {
    const { vault, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Q: a.md", "# A\n")
    stubRenameWait()
    stubLstatAliases(new Map([[join(vault, "q: a.md"), join(vault, "Q: a.md")]]))

    const result = await moveNote({ oldPath: "Q: a.md", newPath: "q: a.md" })

    expect(result).toEqual({
      moved_to: "q: a.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readNote("q: a.md")).toBe("# A\n")
  })

  it("reports a new folder's character beside the links it rewrote", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("A.md", "# A\n")
    await writeFixture("Hub.md", "Links [x](A.md).\n")

    const result = await moveNote({
      oldPath: "A.md",
      newPath: "What?/B.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("Links [x](What?/B.md).\n")
    expect(result).toEqual({
      moved_to: "What?/B.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
      advisories: [deviceAdvisory({ quotedCharacter: '"?"', addedPath: "What?/B.md" })],
    })
  })

  // `[[draft]]]` would end one character early, so the link to `draft].md`
  // keeps the extension.
  it.each([
    { newPath: "a]b.md", link: "[[a]b]]" },
    { newPath: "draft].md", link: "[[draft].md]]" },
  ])(
    "rewrites links to the new name $newPath in a body, a property and a Canvas card",
    async ({ newPath, link }) => {
      const { writeFixture, moveNote, readNote } = setupVault()
      const buildNote = (wikilink: string) => `---\nup: "${wikilink}"\n---\nLinks ${wikilink}.\n`
      const buildCanvas = (wikilink: string) => {
        return obsidianCanvas([
          `{"id":"t1","type":"text","text":"See ${wikilink}","x":0,"y":0,"width":250,"height":60}`,
        ])
      }
      await writeFixture("A.md", "# A\n")
      await writeFixture("Hub.md", buildNote("[[A]]"))
      await writeFixture("Board.canvas", buildCanvas("[[A]]"))

      const result = await moveNote({
        oldPath: "A.md",
        newPath,
        backlinkSources: ["Board.canvas", "Hub.md"],
      })

      expect(await readNote("Hub.md")).toBe(buildNote(link))
      expect(await readNote("Board.canvas")).toBe(buildCanvas(link))
      expect(result).toEqual({
        moved_to: newPath,
        links_updated: 3,
        updated_notes: ["Board.canvas", "Hub.md"],
        pruned_empty_folders: 0,
        advisories: [linkAdvisory({ quotedCharacter: '"]"', addedPath: newPath })],
      })
    },
  )

  it("says links may not work even when it could rewrite them", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("A.md", "# A\n")
    await writeFixture("Hub.md", "Links [[A]].\n")

    const result = await moveNote({
      oldPath: "A.md",
      newPath: "a^b.md",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("Links [[a^b]].\n")
    expect(result).toEqual({
      moved_to: "a^b.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
      advisories: [linkAdvisory({ quotedCharacter: '"^"', addedPath: "a^b.md" })],
    })
  })

  it("reports a hash in the new file name when only the source's folder held one", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("C#/notes.md", "# Notes\n")

    const result = await moveNote({ oldPath: "C#/notes.md", newPath: "C#/C# notes.md" })

    expect(result).toEqual({
      moved_to: "C#/C# notes.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
      advisories: [linkAdvisory({ quotedCharacter: '"#"', addedPath: "C# notes.md" })],
    })
    expect(await readNote("C#/C# notes.md")).toBe("# Notes\n")
  })
})

describe("moveNote — failure safety", () => {
  it("aborts without writing anything when a backlink source cannot be read", async () => {
    const { writeFixture, moveNote, noteExists, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "Links [[Foo]].\n")

    // "Ghost.md" is listed as a backlink source (as a stale index row might be)
    // but has no file on disk, so its preflight read fails. The preflight must
    // fail before any write so the vault is left untouched.
    await expect(
      moveNote({
        oldPath: "Foo.md",
        newPath: "Bar.md",
        backlinkSources: ["Hub.md", "Ghost.md"],
      }),
    ).rejects.toThrow(
      new Error('move aborted: could not read backlink source "Ghost.md". Nothing was written.'),
    )

    expect(await noteExists("Foo.md")).toBe(true)
    expect(await noteExists("Bar.md")).toBe(false)
    expect(await readNote("Hub.md")).toBe("Links [[Foo]].\n")
  })

  it("creates no destination folder when a backlink source cannot be read", async () => {
    const { vault, writeFixture, moveNote } = setupVault()
    await writeFixture("Foo.md", "content\n")

    // "Ghost.md" is listed as a backlink source but has no file on disk, so
    // reading it fails after the destination was found free.
    await expect(
      moveNote({ oldPath: "Foo.md", newPath: "New/Folder/Foo.md", backlinkSources: ["Ghost.md"] }),
    ).rejects.toThrow(
      new Error('move aborted: could not read backlink source "Ghost.md". Nothing was written.'),
    )
    expect(await readdir(vault)).toEqual(["Foo.md"])
  })

  it("aborts without writing anything when a backlink source path cannot be resolved", async () => {
    const { writeFixture, moveNote, noteExists, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "Links [[Foo]].\n")

    // "../escape.md" fails path resolution (traversal out of the vault), which
    // the move checks upfront while building its lock set — a resolve-specific
    // abort, distinct from the read failure of a missing source file.
    await expect(
      moveNote({
        oldPath: "Foo.md",
        newPath: "Bar.md",
        backlinkSources: ["Hub.md", "../escape.md"],
      }),
    ).rejects.toThrow(
      new Error(
        'move aborted: could not resolve backlink source "../escape.md". Nothing was written.',
      ),
    )

    expect(await noteExists("Foo.md")).toBe(true)
    expect(await noteExists("Bar.md")).toBe(false)
    expect(await readNote("Hub.md")).toBe("Links [[Foo]].\n")
  })

  it("logs the resolution failure distinctly from a read failure", async () => {
    const { writeFixture, moveNote, logger } = setupVault()
    await writeFixture("Foo.md", "content\n")

    await expect(
      moveNote({
        oldPath: "Foo.md",
        newPath: "Bar.md",
        backlinkSources: ["../escape.md"],
      }),
    ).rejects.toThrow(
      new Error(
        'move aborted: could not resolve backlink source "../escape.md". Nothing was written.',
      ),
    )

    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
      "note move aborted: could not resolve a backlink source path",
      {
        source: "../escape.md",
        from: "Foo.md",
        to: "Bar.md",
        error: '[Error]: path traversal blocked: "../escape.md" escapes vault root',
      },
    )
  })

  it("logs the offending source and destination when a rewrite aborts the move", async () => {
    const { vault, writeFixture, moveNote, logger } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "Links [[Foo]].\n")

    await expect(
      moveNote({
        oldPath: "Foo.md",
        newPath: "Bar.md",
        backlinkSources: ["Hub.md", "Ghost.md"],
      }),
    ).rejects.toThrow(
      new Error('move aborted: could not read backlink source "Ghost.md". Nothing was written.'),
    )

    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
      "note move aborted: could not read/plan a backlink source",
      {
        source: "Ghost.md",
        from: "Foo.md",
        to: "Bar.md",
        error: `[Error]: ENOENT: no such file or directory, open '${join(vault, "Ghost.md")}'`,
      },
    )
  })

  it("logs a completion summary with the link, source and pruned-folder counts", async () => {
    const { writeFixture, moveNote, logger } = setupVault()
    // Distinct counts (2 links, 1 source, 1 folder), so a swapped field fails
    await writeFixture("Old/Foo.md", "content\n")
    await writeFixture("Hub.md", "Links [[Foo]] and [[Foo|again]].\n")

    await moveNote({
      oldPath: "Old/Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
      pruneEmptyFolders: true,
    })

    expect(vi.mocked(logger.info)).toHaveBeenCalledWith("note move complete", {
      from: "Old/Foo.md",
      to: "Bar.md",
      linksUpdated: 2,
      sourcesUpdated: 1,
      prunedFolderCount: 1,
    })
  })
})

describe("moveNote — properties blocks", () => {
  // Each linking note's body link changes, and its block goes back as written
  it.each([
    { label: "a list block", block: "---\n- a\n---\n" },
    { label: "a single-value block", block: "---\nJust a paragraph.\n---\n" },
    { label: "a block that is not valid YAML", block: "---\ntitle: [unclosed\n---\n" },
    { label: "a commented block", block: "---\n# keep me\ntitle: 'Quoted'   # inline\n---\n" },
    // The YAML parser reads `# scope\rnote: kept` as one comment line, so an
    // LF in place of the CR would add a `note` property
    {
      label: "a carriage return inside a block line",
      block: "---\n# scope\rnote: kept\na: 1\n---\n",
    },
    // The empty block stays above the body's own --- lines, so they never
    // become the note's first block
    {
      label: "an empty block above body --- lines",
      block: "---\n---\n---\ntitle: [unclosed\n---\n",
    },
  ])(
    "rewrites the body links of a backlink source holding $label and keeps its block",
    async ({ block }) => {
      const { writeFixture, moveNote, readNote } = setupVault()
      await writeFixture("Old/Target.md", "Target body\n")
      await writeFixture("Hub.md", "Links [[Old/Target]].\n")
      await writeFixture("Notes/Linking.md", `${block}See [[Old/Target]]\n`)

      const result = await moveNote({
        oldPath: "Old/Target.md",
        newPath: "New/Target.md",
        backlinkSources: ["Hub.md", "Notes/Linking.md"],
      })

      expect(result).toEqual({
        moved_to: "New/Target.md",
        links_updated: 2,
        updated_notes: ["Hub.md", "Notes/Linking.md"],
        pruned_empty_folders: 0,
      })
      expect({
        "New/Target.md": await readNote("New/Target.md"),
        "Hub.md": await readNote("Hub.md"),
        "Notes/Linking.md": await readNote("Notes/Linking.md"),
      }).toEqual({
        "New/Target.md": "Target body\n",
        "Hub.md": "Links [[New/Target]].\n",
        "Notes/Linking.md": `${block}See [[New/Target]]\n`,
      })
    },
  )

  it("finds and rewrites a linking note whose block is not valid YAML when the index did not list it", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old/Target.md", "Target body\n")
    await writeFixture("Hub.md", "Links [[Old/Target]].\n")
    await writeFixture("Notes/Broken.md", "---\ntitle: [unclosed\n---\nSee [[Old/Target]]\n")

    const result = await moveNote({
      oldPath: "Old/Target.md",
      newPath: "New/Target.md",
      backlinkSources: ["Hub.md"],
    })

    expect(result).toEqual({
      moved_to: "New/Target.md",
      links_updated: 2,
      updated_notes: ["Hub.md", "Notes/Broken.md"],
      pruned_empty_folders: 0,
    })
    expect({
      "Hub.md": await readNote("Hub.md"),
      "Notes/Broken.md": await readNote("Notes/Broken.md"),
    }).toEqual({
      "Hub.md": "Links [[New/Target]].\n",
      "Notes/Broken.md": "---\ntitle: [unclosed\n---\nSee [[New/Target]]\n",
    })
  })

  it("leaves a link inside a block that is not valid YAML as it was, as Obsidian does", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    const block = '---\nrelated: "[[Old/Target]]"\ntitle: [unclosed\n---\n'
    await writeFixture("Old/Target.md", "Target body\n")
    await writeFixture("Notes/Broken.md", `${block}See [[Old/Target]]\n`)

    const result = await moveNote({
      oldPath: "Old/Target.md",
      newPath: "New/Target.md",
      backlinkSources: ["Notes/Broken.md"],
    })

    // Only the body link is counted; the one inside the block stays as it was
    expect(result).toEqual({
      moved_to: "New/Target.md",
      links_updated: 1,
      updated_notes: ["Notes/Broken.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Notes/Broken.md")).toBe(`${block}See [[New/Target]]\n`)
  })

  it("aborts as a rewrite failure when a backlink source with no block would open with one once saved", async () => {
    const { writeFixture, moveNote, noteExists, readNote } = setupVault()
    // The note has no block as written; the save drops one of its two BOMs,
    // so its opening --- lines would become a block the server cannot keep.
    // Built from the code point so no invisible literal hides in the source.
    const twoBoms = String.fromCharCode(0xfeff).repeat(2)
    const fixtures = {
      "Old/Target.md": "Target body\n",
      "Notes/Two BOMs.md": `${twoBoms}---\ntitle: [unclosed\n---\nSee [[Old/Target]]\n`,
    }
    for (const [path, content] of Object.entries(fixtures)) await writeFixture(path, content)

    const refusal = await captureRejection(
      moveNote({
        oldPath: "Old/Target.md",
        newPath: "New/Target.md",
        backlinkSources: ["Notes/Two BOMs.md"],
      }),
    )

    expect({
      isOpeningBlockRefusal: refusal instanceof UnkeepableOpeningBlockError,
      message: refusal instanceof Error ? refusal.message : null,
    }).toEqual({
      isOpeningBlockRefusal: true,
      message:
        'move aborted: could not rewrite backlink source "Notes/Two BOMs.md": the note would open with a properties block the server cannot keep: properties block is not valid YAML at line 2, column 17: Flow sequence in block collection must be sufficiently indented and end with a ]. Nothing was written.',
    })
    expect(await noteExists("New/Target.md")).toBe(false)
    expect({
      "Old/Target.md": await readNote("Old/Target.md"),
      "Notes/Two BOMs.md": await readNote("Notes/Two BOMs.md"),
    }).toEqual(fixtures)
  })

  it("aborts as a rewrite failure when the moved note has no block but would open with one once saved", async () => {
    const { writeFixture, moveNote, noteExists, readNote } = setupVault()
    // The move one folder deeper must rewrite the relative image link, and the
    // save drops one of the two BOMs, as in the backlink-source case above
    const twoBoms = String.fromCharCode(0xfeff).repeat(2)
    const fixtures = {
      "assets/photo.png": "img",
      "Notes/Two BOMs.md": `${twoBoms}---\ntitle: [unclosed\n---\n![[../assets/photo.png]]\n`,
    }
    for (const [path, content] of Object.entries(fixtures)) await writeFixture(path, content)

    const refusal = await captureRejection(
      moveNote({ oldPath: "Notes/Two BOMs.md", newPath: "Notes/Sub/Two BOMs.md" }),
    )

    expect({
      isOpeningBlockRefusal: refusal instanceof UnkeepableOpeningBlockError,
      message: refusal instanceof Error ? refusal.message : null,
    }).toEqual({
      isOpeningBlockRefusal: true,
      message:
        'move aborted: could not rewrite "Notes/Two BOMs.md": the note would open with a properties block the server cannot keep: properties block is not valid YAML at line 2, column 17: Flow sequence in block collection must be sufficiently indented and end with a ]. Nothing was written.',
    })
    expect(await noteExists("Notes/Sub/Two BOMs.md")).toBe(false)
    expect(await readNote("Notes/Two BOMs.md")).toBe(fixtures["Notes/Two BOMs.md"])
  })

  /** A block that dumping its parsed values would change on almost every line.
   *  Two of its values hold the link, and a text that ends the block is one. */
  const handWrittenBlock = (link: string): string => {
    return [
      "---",
      "# review states",
      `up: "${link}"  # parent`,
      "id: 12345678901234567890",
      "lead: 007",
      "ver: 1.0",
      "hex: 0x1F",
      "created: !!timestamp 2026-01-01",
      "base: &b [x]",
      "copy: *b",
      "folded: >",
      "  one",
      "  two",
      "text: |",
      `  see ${link}`,
      "---",
      "",
    ].join("\n")
  }

  it("changes only the property values that link to a moved note", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old/Target.md", "Target body\n")
    await writeFixture("Notes/Linking.md", `${handWrittenBlock("[[Old/Target]]")}body\n`)

    const result = await moveNote({
      oldPath: "Old/Target.md",
      newPath: "New/Target.md",
      backlinkSources: ["Notes/Linking.md"],
    })

    expect(result).toEqual({
      moved_to: "New/Target.md",
      links_updated: 2,
      updated_notes: ["Notes/Linking.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Notes/Linking.md")).toBe(`${handWrittenBlock("[[New/Target]]")}body\n`)
  })

  it("changes only the property values that link to a moved file", async () => {
    const { writeFixture, moveFile, readNote } = setupVault()
    await writeFixture("assets/photo.png", "img")
    await writeFixture("Notes/Linking.md", `${handWrittenBlock("[[assets/photo.png]]")}body\n`)

    const result = await moveFile({
      oldPath: "assets/photo.png",
      newPath: "pictures/photo.png",
      backlinkSources: ["Notes/Linking.md"],
    })

    expect(result).toEqual({
      moved_to: "pictures/photo.png",
      links_updated: 2,
      updated_notes: ["Notes/Linking.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Notes/Linking.md")).toBe(
      `${handWrittenBlock("[[pictures/photo.png]]")}body\n`,
    )
  })

  it("changes only the relative links in the moved note's own property values", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("assets/photo.png", "img")
    await writeFixture("Notes/Plan.md", `${handWrittenBlock("[[../assets/photo.png]]")}body\n`)

    const result = await moveNote({ oldPath: "Notes/Plan.md", newPath: "Notes/Sub/Plan.md" })

    expect(result).toEqual({
      moved_to: "Notes/Sub/Plan.md",
      links_updated: 2,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Notes/Sub/Plan.md")).toBe(
      `${handWrittenBlock("[[../../assets/photo.png]]")}body\n`,
    )
  })

  it("counts a property link that two properties share through a YAML alias once", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old/Target.md", "Target body\n")
    await writeFixture("Notes/Linking.md", '---\nup: &up "[[Old/Target]]"\nfrom: *up\n---\nbody\n')

    const result = await moveNote({
      oldPath: "Old/Target.md",
      newPath: "New/Target.md",
      backlinkSources: ["Notes/Linking.md"],
    })

    expect(result).toEqual({
      moved_to: "New/Target.md",
      links_updated: 1,
      updated_notes: ["Notes/Linking.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Notes/Linking.md")).toBe(
      '---\nup: &up "[[New/Target]]"\nfrom: *up\n---\nbody\n',
    )
  })

  // A rewrite would change the block's CRLF line breaks to LF and end the note
  // with a line break, so unchanged bytes show that the move did not rewrite it
  it.each([
    { label: "a list block", content: "---\r\n- a\r\n- b\r\n---\r\nbody" },
    { label: "a single-value block", content: "---\r\nJust a paragraph.\r\n---\r\nbody" },
    { label: "an explicitly tagged block", content: "---\r\nstatus: !done\r\n---\r\nbody" },
  ])(
    "renames a note holding $label byte-for-byte when it has no links to rewrite",
    async ({ content }) => {
      const { writeFixture, moveNote, noteExists, readNote } = setupVault()
      await writeFixture("Inbox/Draft.md", content)

      const result = await moveNote({ oldPath: "Inbox/Draft.md", newPath: "Inbox/Spec.md" })

      expect(result).toEqual({
        moved_to: "Inbox/Spec.md",
        links_updated: 0,
        updated_notes: [],
        pruned_empty_folders: 0,
      })
      expect(await noteExists("Inbox/Draft.md")).toBe(false)
      expect(await readNote("Inbox/Spec.md")).toBe(content)
    },
  )

  it("moves a note whose block is not valid YAML byte-for-byte when it has no links to rewrite", async () => {
    const { writeFixture, moveNote, noteExists, readNote } = setupVault()
    const content = "---\r\ntitle: [unclosed\r\n---\r\nbody"
    await writeFixture("Old/Broken.md", content)

    const result = await moveNote({ oldPath: "Old/Broken.md", newPath: "New/Broken.md" })

    expect(result).toEqual({
      moved_to: "New/Broken.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await noteExists("Old/Broken.md")).toBe(false)
    expect(await readNote("New/Broken.md")).toBe(content)
  })

  it("rewrites the moved note's own relative link and keeps its empty block above body --- lines", async () => {
    const { writeFixture, moveNote, noteExists, readNote } = setupVault()
    // The move one folder deeper must rewrite the relative image link; the
    // empty block stays, so the body's own --- lines never open the note
    await writeFixture("assets/photo.png", "img")
    await writeFixture(
      "Notes/Stacked.md",
      "---\n---\n---\ntitle: [unclosed\n---\n![[../assets/photo.png]]\n",
    )

    const result = await moveNote({ oldPath: "Notes/Stacked.md", newPath: "Notes/Sub/Stacked.md" })

    expect(result).toEqual({
      moved_to: "Notes/Sub/Stacked.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await noteExists("Notes/Stacked.md")).toBe(false)
    expect(await readNote("Notes/Sub/Stacked.md")).toBe(
      "---\n---\n---\ntitle: [unclosed\n---\n![[../../assets/photo.png]]\n",
    )
  })
})

describe("moveNote — empty-folder prune", () => {
  it("leaves the source folder in place when prune is off (Obsidian default)", async () => {
    const { writeFixture, moveNote, folderExists, noteExists } = setupVault()
    await writeFixture("Inbox/draft.md", "body\n")

    const result = await moveNote({
      oldPath: "Inbox/draft.md",
      newPath: "Projects/draft.md",
    })

    expect(await noteExists("Inbox/draft.md")).toBe(false)
    expect(await noteExists("Projects/draft.md")).toBe(true)
    expect(await folderExists("Inbox")).toBe(true)
    expect(result).toEqual({
      moved_to: "Projects/draft.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("removes the source folder when its last note is moved out and prune is on", async () => {
    const { writeFixture, moveNote, folderExists, noteExists } = setupVault()
    await writeFixture("Inbox/draft.md", "body\n")

    const result = await moveNote({
      oldPath: "Inbox/draft.md",
      newPath: "Projects/draft.md",
      pruneEmptyFolders: true,
    })

    expect(await folderExists("Inbox")).toBe(false)
    expect(await noteExists("Projects/draft.md")).toBe(true)
    expect(result).toEqual({
      moved_to: "Projects/draft.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 1,
    })
  })

  it("walks up removing nested empty source parents", async () => {
    const { writeFixture, moveNote, folderExists, noteExists } = setupVault()
    await writeFixture("A/B/note.md", "body\n")

    const result = await moveNote({
      oldPath: "A/B/note.md",
      newPath: "Dest/note.md",
      pruneEmptyFolders: true,
    })

    expect(await noteExists("A/B/note.md")).toBe(false)
    expect(await noteExists("Dest/note.md")).toBe(true)
    expect(await folderExists("A/B")).toBe(false)
    expect(await folderExists("A")).toBe(false)
    expect(result).toEqual({
      moved_to: "Dest/note.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 2,
    })
  })

  it("leaves the source folder when another note remains", async () => {
    const { writeFixture, moveNote, folderExists, noteExists } = setupVault()
    await writeFixture("Inbox/keep.md", "keep\n")
    await writeFixture("Inbox/move.md", "move\n")

    const result = await moveNote({
      oldPath: "Inbox/move.md",
      newPath: "Projects/move.md",
      pruneEmptyFolders: true,
    })

    // The move must actually happen, so Inbox survives only because keep.md
    // remains — not because the move silently no-op'd.
    expect(await noteExists("Inbox/move.md")).toBe(false)
    expect(await noteExists("Projects/move.md")).toBe(true)
    expect(await folderExists("Inbox")).toBe(true)
    expect(await noteExists("Inbox/keep.md")).toBe(true)
    expect(result).toEqual({
      moved_to: "Projects/move.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("does not prune on an in-place rename within the same folder", async () => {
    const { writeFixture, moveNote, folderExists, noteExists } = setupVault()
    await writeFixture("Notes/old.md", "body\n")

    const result = await moveNote({
      oldPath: "Notes/old.md",
      newPath: "Notes/new.md",
      pruneEmptyFolders: true,
    })

    expect(await noteExists("Notes/old.md")).toBe(false)
    expect(await folderExists("Notes")).toBe(true)
    expect(await noteExists("Notes/new.md")).toBe(true)
    expect(result).toEqual({
      moved_to: "Notes/new.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("does not prune when moving into a subfolder of the source", async () => {
    const { writeFixture, moveNote, folderExists, noteExists } = setupVault()
    await writeFixture("Parent/note.md", "body\n")

    const result = await moveNote({
      oldPath: "Parent/note.md",
      newPath: "Parent/Sub/note.md",
      pruneEmptyFolders: true,
    })

    expect(await noteExists("Parent/note.md")).toBe(false)
    expect(await folderExists("Parent")).toBe(true)
    expect(await noteExists("Parent/Sub/note.md")).toBe(true)
    expect(result).toEqual({
      moved_to: "Parent/Sub/note.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })
})

// windowsBindMount routes the destination write through rename instead of a
// hard link (unsupported on a Windows-drive Docker bind mount). These cover the
// end-to-end Windows-mode move behavior; the rename-path O_EXCL/wx no-clobber
// guard itself is unit-tested in vault-filesystem.test.ts.
describe("moveNote — Windows mode (rename-based exclusive write)", () => {
  it("moves the note and rewrites backlinks in Windows mode", async () => {
    const { writeFixture, moveNote, noteExists, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "See [[Foo]] for details.\n")

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
      windowsBindMount: true,
    })

    // Assert the move actually happened — not a silent no-op — on both ends.
    expect(await noteExists("Foo.md")).toBe(false)
    expect(await readNote("Bar.md")).toBe("content\n")
    expect(await readNote("Hub.md")).toBe("See [[Bar]] for details.\n")
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("refuses an existing destination in Windows mode", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Bar.md", "occupied\n")

    await expect(
      moveNote({
        oldPath: "Foo.md",
        newPath: "Bar.md",
        windowsBindMount: true,
      }),
    ).rejects.toThrow(new Error('destination exists: "Bar.md"'))
    // Both notes are untouched — the failed move wrote nothing.
    expect(await readNote("Bar.md")).toBe("occupied\n")
    expect(await readNote("Foo.md")).toBe("content\n")
  })

  it("moves a note to a name one byte under the filesystem's name limit in Windows mode", async () => {
    const { vault, writeFixture, moveNote, noteExists, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")

    await moveNote({
      oldPath: "Foo.md",
      newPath: NAME_ONE_BYTE_UNDER_LIMIT,
      windowsBindMount: true,
    })

    expect(await noteExists("Foo.md")).toBe(false)
    expect(await readNote(NAME_ONE_BYTE_UNDER_LIMIT)).toBe("content\n")
    expect(await readdir(vault)).toEqual([NAME_ONE_BYTE_UNDER_LIMIT])
  })

  it("leaves the note's mode alone in Windows mode", async () => {
    const { vault, writeFixture, moveNote, noteExists, readNote } = setupVault()
    await writeFixture("Private.md", "# Private\n")
    // The moved note takes the create mode the source was written with, which
    // has no execute bit, so a write that carried the source's 0o750 can't match it.
    const createMode = (await stat(join(vault, "Private.md"))).mode & 0o7777
    await chmod(join(vault, "Private.md"), 0o750)

    await moveNote({ oldPath: "Private.md", newPath: "Moved/Private.md", windowsBindMount: true })

    expect(await noteExists("Private.md")).toBe(false)
    expect(await readNote("Moved/Private.md")).toBe("# Private\n")
    expect((await stat(join(vault, "Moved/Private.md"))).mode & 0o7777).toBe(createMode)
  })
})

describe("moveNote — concurrent write locking", () => {
  const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

  /** Invokes moveNote WITHOUT awaiting it. The multi-file lock is acquired
   *  synchronously before moveNote's first await, so the locks are already
   *  held when this returns. Callers pass a pre-fetched path list so nothing
   *  yields the event loop before acquisition — deliberately a plain (not
   *  async) function, because an async wrapper would flatten the returned
   *  promise. */
  const startMove = (params: {
    vault: string
    logger: Logger
    oldPath: string
    newPath: string
    backlinkSources: string[]
    allNotePaths: string[]
    allAssetPaths?: string[]
  }): ReturnType<typeof mover.moveNote> => {
    const movePromise = mover.moveNote(
      {
        vaultPath: params.vault,
        oldPath: params.oldPath,
        newPath: params.newPath,
        protectedPaths: PROTECTED,
        backlinkSources: params.backlinkSources,
        linksNamingDestination: [],
        allNotePaths: params.allNotePaths,
        allAssetPaths: params.allAssetPaths ?? [],
        pruneEmptyFolders: false,
        windowsBindMount: false,
        ...LOCAL_IMAGE_INPUTS,
      },
      params.logger,
    )
    // Settle the move during cleanup so an assertion failing between start
    // and await can't leave an unhandled rejection or an in-flight move
    // behind the test.
    onTestFinished(async () => {
      await Promise.allSettled([movePromise])
    })
    return movePromise
  }

  it("rejects a concurrent patch to a backlink source while a move is in flight", async () => {
    const { vault, logger, writeFixture, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "Links [[Foo]].\n")
    const allNotePaths = await vaultFs.listNotes({ vaultPath: vault }, logger)

    const movePromise = startMove({
      vault,
      logger,
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
      allNotePaths,
    })

    // The move already holds Hub.md's lock, so the patch must fail fast
    // instead of racing the move's read-then-write and losing its edit.
    await expect(
      vaultPatcher.patchNote(
        {
          vaultPath: vault,
          path: "Hub.md",
          operation: "append",
          content: "A racing appended line.",
        },
        logger,
      ),
    ).rejects.toThrow(new Error("concurrent write in progress"))

    // The move itself completes untouched by the rejected patch.
    const result = await movePromise
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Hub.md")).toBe("Links [[Bar]].\n")
  })

  it("rejects a concurrent write to the destination while a move is in flight", async () => {
    const { vault, logger, writeFixture, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    const allNotePaths = await vaultFs.listNotes({ vaultPath: vault }, logger)

    const movePromise = startMove({
      vault,
      logger,
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: [],
      allNotePaths,
    })

    await expect(
      vaultFs.writeNote(
        { vaultPath: vault, path: "Bar.md", body: "squatter", windowsBindMount: false },
        logger,
      ),
    ).rejects.toThrow(new Error("concurrent write in progress"))

    await movePromise
    expect(await readNote("Bar.md")).toBe("content\n")
  })

  it("rejects a concurrent delete of the note being moved", async () => {
    const { vault, logger, writeFixture, noteExists } = setupVault()
    await writeFixture("Foo.md", "content\n")
    const allNotePaths = await vaultFs.listNotes({ vaultPath: vault }, logger)

    const movePromise = startMove({
      vault,
      logger,
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: [],
      allNotePaths,
    })

    await expect(
      vaultFs.deleteNote(
        {
          vaultPath: vault,
          path: "Foo.md",
          protectedPaths: PROTECTED,
          pruneEmptyFolders: false,
          trashOption: "system",
        },
        logger,
      ),
    ).rejects.toThrow(new Error("concurrent write in progress"))

    await movePromise
    expect(await noteExists("Bar.md")).toBe(true)
  })

  it("rejects a second move of the same note while one is in flight", async () => {
    const { vault, logger, writeFixture, noteExists } = setupVault()
    await writeFixture("Foo.md", "content\n")
    const allNotePaths = await vaultFs.listNotes({ vaultPath: vault }, logger)

    const firstMove = startMove({
      vault,
      logger,
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: [],
      allNotePaths,
    })
    const secondMove = startMove({
      vault,
      logger,
      oldPath: "Foo.md",
      newPath: "Baz.md",
      backlinkSources: [],
      allNotePaths,
    })

    await expect(secondMove).rejects.toThrow(new Error("concurrent write in progress"))

    await firstMove
    expect(await noteExists("Bar.md")).toBe(true)
    expect(await noteExists("Baz.md")).toBe(false)
  })

  it("rejects the move when a write is already in flight on a backlink source", async () => {
    const { vault, logger, writeFixture, noteExists, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "Links [[Foo]].\n")
    const allNotePaths = await vaultFs.listNotes({ vaultPath: vault }, logger)

    // Simulate an in-flight single-file write on the backlink source.
    const holdHubLock = withExclusiveFileLock(join(vault, "Hub.md"), async () => {
      await delay(50)
    })

    const movePromise = startMove({
      vault,
      logger,
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
      allNotePaths,
    })
    await expect(movePromise).rejects.toThrow(new Error("concurrent write in progress"))

    // Fail-fast means fail-clean — nothing was moved or rewritten.
    await holdHubLock
    expect(await noteExists("Foo.md")).toBe(true)
    expect(await noteExists("Bar.md")).toBe(false)
    expect(await readNote("Hub.md")).toBe("Links [[Foo]].\n")
  })

  it("releases every lock when the move completes", async () => {
    const { vault, logger, writeFixture, moveNote, noteExists, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "Links [[Foo]].\n")

    await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md"],
    })
    // The move actually ran — the release assertions below aren't passing
    // because nothing was ever locked.
    expect(await noteExists("Foo.md")).toBe(false)

    // Every path the move locked (old path, destination, backlink source)
    // accepts writes again.
    await vaultFs.writeNote(
      { vaultPath: vault, path: "Foo.md", body: "recreated after move", windowsBindMount: false },
      logger,
    )
    await vaultFs.writeNote(
      {
        vaultPath: vault,
        path: "Hub.md",
        body: "rewritten after move",
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )
    await vaultFs.writeNote(
      {
        vaultPath: vault,
        path: "Bar.md",
        body: "updated after move",
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )
    expect(await readNote("Foo.md")).toBe("recreated after move\n")
    expect(await readNote("Hub.md")).toBe("rewritten after move\n")
    expect(await readNote("Bar.md")).toBe("updated after move\n")
  })

  it("releases every lock when the move fails", async () => {
    const { vault, logger, writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Bar.md", "occupied\n")
    await writeFixture("Hub.md", "Links [[Foo]].\n")

    // The move fails inside the lock, after acquisition — the existence
    // check runs within the locked span.
    await expect(
      moveNote({
        oldPath: "Foo.md",
        newPath: "Bar.md",
        backlinkSources: ["Hub.md"],
      }),
    ).rejects.toThrow(new Error('destination exists: "Bar.md"'))

    // Every path the failed move locked (old path, destination, backlink
    // source) accepts writes again.
    await vaultFs.writeNote(
      {
        vaultPath: vault,
        path: "Foo.md",
        body: "written after failed move",
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )
    await vaultFs.writeNote(
      {
        vaultPath: vault,
        path: "Bar.md",
        body: "destination writable",
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )
    await vaultFs.writeNote(
      {
        vaultPath: vault,
        path: "Hub.md",
        body: "also writable",
        overwrite: true,
        windowsBindMount: false,
      },
      logger,
    )
    expect(await readNote("Foo.md")).toBe("written after failed move\n")
    expect(await readNote("Bar.md")).toBe("destination writable\n")
    expect(await readNote("Hub.md")).toBe("also writable\n")
  })
})

describe("moveNote — backlink source hygiene", () => {
  it("rewrites a backlink source once when it is listed under duplicate and alias spellings", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "content\n")
    await writeFixture("Hub.md", "Links [[Foo]].\n")

    // "Hub.md", "./Hub.md", and a second "Hub.md" all resolve to one file —
    // it must get exactly one rewrite plan, not three.
    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Hub.md", "./Hub.md", "Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("Links [[Bar]].\n")
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("excludes an alias spelling of the moved note from the backlink sources", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    // A self-link makes the difference observable — as the moved note it is
    // rewritten once (counted in links_updated); if "./Foo.md" slipped past
    // the old-path filter it would also get a backlink-source rewrite plan,
    // inflating links_updated to 2 and listing "./Foo.md" in updated_notes.
    await writeFixture("Foo.md", "See [[Foo]].\n")

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["./Foo.md"],
    })

    expect(await readNote("Bar.md")).toBe("See [[Bar]].\n")
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })
})

describe("moveNote — hidden paths", () => {
  it("rejects a hidden old_path", async () => {
    const { writeFixture, moveNote } = setupVault()
    // The note exists on disk so a removed guard would let the move succeed.
    await writeFixture(".trash/secret.md", "# Secret\n")
    await expect(moveNote({ oldPath: ".trash/secret.md", newPath: "Rescued.md" })).rejects.toThrow(
      new Error('hidden path blocked: ".trash/secret.md" targets a hidden file or folder'),
    )
  })

  it("rejects a hidden new_path and leaves the source note in place", async () => {
    const { writeFixture, moveNote, noteExists, readNote } = setupVault()
    await writeFixture("Visible.md", "# Visible\n")
    await expect(
      moveNote({ oldPath: "Visible.md", newPath: ".obsidian/hidden.md" }),
    ).rejects.toThrow(
      new Error('hidden path blocked: ".obsidian/hidden.md" targets a hidden file or folder'),
    )
    expect(await noteExists("Visible.md")).toBe(true)
    expect(await readNote("Visible.md")).toBe("# Visible\n")
  })
})

describe("moveNote — filesystem backlink verification", () => {
  it("discovers and rewrites a backlink the index missed", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    await writeFixture("Linker.md", "See [[Foo]] for details.\n")

    // Pass empty backlinkSources — simulates a stale index that hasn't
    // indexed Linker.md's link yet. The filesystem scan should find it.
    // Rename (not folder move) so the basename changes and the link needs
    // rewriting — a folder move with unchanged basename keeps [[Foo]]
    // resolvable via shortest-path matching and would be a no-op.
    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: [],
    })

    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Linker.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Linker.md")).toBe("See [[Bar]] for details.\n")
  })

  it("discovers and rewrites a backlink in another letter case the index missed", async () => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture("Folder/Real.md", "# Real\n")
    await writeFixture("Linker.md", "See [[FOLDER/REAL]] for details.\n")

    const result = await moveNote({
      oldPath: "Folder/Real.md",
      newPath: "Other/Real.md",
      backlinkSources: [],
    })

    expect(result).toEqual({
      moved_to: "Other/Real.md",
      links_updated: 1,
      updated_notes: ["Linker.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Linker.md")).toBe("See [[Other/Real]] for details.\n")
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      "backlink verification discovered sources the index missed",
      {
        from: "Folder/Real.md",
        to: "Other/Real.md",
        additionalSources: ["Linker.md"],
        attempt: 0,
      },
    )
  })

  it.each([
    {
      label: "a decomposed link to a composed name",
      oldPath: "Caf\u00e9.md",
      linkText: "Cafe\u0301",
    },
    {
      label: "a composed link to a decomposed name",
      oldPath: "Cafe\u0301.md",
      linkText: "Caf\u00e9",
    },
    {
      label: "a decomposed link in another letter case",
      oldPath: "Caf\u00e9.md",
      linkText: "CAFE\u0301",
    },
  ])("discovers and rewrites $label the index missed", async ({ oldPath, linkText }) => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture(oldPath, "# Menu\n")
    await writeFixture("Linker.md", `See [[${linkText}]] and [menu](${linkText}.md).\n`)

    const result = await moveNote({ oldPath, newPath: "Bistro.md", backlinkSources: [] })

    expect(result).toEqual({
      moved_to: "Bistro.md",
      links_updated: 2,
      updated_notes: ["Linker.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Linker.md")).toBe("See [[Bistro]] and [menu](Bistro.md).\n")
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      "backlink verification discovered sources the index missed",
      { from: oldPath, to: "Bistro.md", additionalSources: ["Linker.md"], attempt: 0 },
    )
  })

  it.each([
    { label: "an ASCII name", oldPath: "Why;.md" },
    { label: "a name stored with that character", oldPath: "Why\u037e.md" },
  ])("discovers a link writing a Greek question mark for the ; of $label", async ({ oldPath }) => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture(oldPath, "# Why\n")
    await writeFixture("Linker.md", "See [[Why\u037e]].\n")

    const result = await moveNote({ oldPath, newPath: "Reasons.md" })

    expect(await readNote("Linker.md")).toBe("See [[Reasons]].\n")
    expect(result).toEqual({
      moved_to: "Reasons.md",
      links_updated: 1,
      updated_notes: ["Linker.md"],
      pruned_empty_folders: 0,
    })
  })

  it("discovers a Canvas link whose JSON escapes a decomposed accent", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Caf\u00e9.md", "# Menu\n")
    await writeFixture(
      "Board.canvas",
      '{"nodes":[{"id":"t1","type":"text","text":"See [[Cafe\\u0301]]","x":0,"y":0,"width":250,"height":60}],"edges":[]}',
    )

    const result = await moveNote({ oldPath: "Caf\u00e9.md", newPath: "Bistro.md" })

    expect(result).toEqual({
      moved_to: "Bistro.md",
      links_updated: 1,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
    expect(JSON.parse(await readNote("Board.canvas"))).toEqual({
      nodes: [
        { id: "t1", type: "text", text: "See [[Bistro]]", x: 0, y: 0, width: 250, height: 60 },
      ],
      edges: [],
    })
  })

  it("discovers backlinks in frontmatter the index missed", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    await writeFixture("Related.md", '---\nrelated:\n  - "[[Foo]]"\n---\nBody.\n')

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Renamed.md",
      backlinkSources: [],
    })

    expect(result).toEqual({
      moved_to: "Renamed.md",
      links_updated: 1,
      updated_notes: ["Related.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Related.md")).toBe('---\nrelated:\n  - "[[Renamed]]"\n---\nBody.\n')
  })

  it("does not false-positive on notes containing the basename as prose", async () => {
    const { writeFixture, moveNote, logger } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    // The fixture contains "Foo" as prose text, not as a link.
    await writeFixture("Prose.md", "The Foo concept is clear.\n")

    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: [],
    })

    // Prose.md passes the pre-filter (contains "Foo") but should NOT be
    // identified as a backlink source because "Foo" is prose, not a link.
    // Full result assertion also proves the move executed (not a silent no-op).
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    // The retry log must NOT have fired with Prose.md — a scan that
    // false-positives on prose would still produce the same result (the
    // preflight finds no links, planned rewrite is filtered out), so the
    // result assertion alone can't catch the regression. No other note links
    // Foo.md, so the log must never fire, whatever its context.
    expect(vi.mocked(logger.info)).not.toHaveBeenCalledWith(
      "backlink verification discovered sources the index missed",
      expect.anything(),
    )
  })

  it("skips unreadable notes during the scan without aborting", async () => {
    const { vault, writeFixture, readNote, logger } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    await writeFixture("Good.md", "Link: [[Foo]]\n")

    // Call moveNote directly with allNotePaths including "Ghost.md" — a path
    // that doesn't exist on disk. The filesystem scan will try to read it,
    // fail with ENOENT, log a warning, and skip it without aborting.
    const result = await mover.moveNote(
      {
        vaultPath: vault,
        oldPath: "Foo.md",
        newPath: "Bar.md",
        protectedPaths: PROTECTED,
        backlinkSources: [],
        linksNamingDestination: [],
        allNotePaths: ["Foo.md", "Ghost.md", "Good.md"],
        allAssetPaths: [],
        pruneEmptyFolders: false,
        windowsBindMount: false,
        ...LOCAL_IMAGE_INPUTS,
      },
      logger,
    )

    // Good.md should still be discovered and rewritten
    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 1,
      updated_notes: ["Good.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Good.md")).toBe("Link: [[Bar]]\n")
    // The ghost note should have been logged as a warning
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      "backlink scan: skipping a file that could not be read or parsed",
      {
        path: "Ghost.md",
        error: `[Error]: ENOENT: no such file or directory, open '${join(vault, "Ghost.md")}'`,
      },
    )
  })

  it("handles index-known and filesystem-discovered sources together", async () => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture("Foo.md", "# Foo\n")
    await writeFixture("Known.md", "Index knows: [[Foo]]\n")
    await writeFixture("Unknown.md", "Index missed: [[Foo]]\n")

    // Known.md is in backlinkSources (from the index); Unknown.md is not
    const result = await moveNote({
      oldPath: "Foo.md",
      newPath: "Bar.md",
      backlinkSources: ["Known.md"],
    })

    expect(result).toEqual({
      moved_to: "Bar.md",
      links_updated: 2,
      updated_notes: ["Known.md", "Unknown.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Known.md")).toBe("Index knows: [[Bar]]\n")
    expect(await readNote("Unknown.md")).toBe("Index missed: [[Bar]]\n")
    // The retry loop fires because Unknown.md was not in backlinkSources
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      "backlink verification discovered sources the index missed",
      { from: "Foo.md", to: "Bar.md", additionalSources: ["Unknown.md"], attempt: 0 },
    )
  })

  it("discovers a property link whose YAML doubles the apostrophe in the name", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Don't Stop.md", "# Song\n")
    await writeFixture("Linker.md", "---\nup: '[[Don''t Stop]]'\n---\nBody.\n")

    const result = await moveNote({ oldPath: "Don't Stop.md", newPath: "Keep Going.md" })

    expect(await readNote("Linker.md")).toBe("---\nup: '[[Keep Going]]'\n---\nBody.\n")
    expect(result).toEqual({
      moved_to: "Keep Going.md",
      links_updated: 1,
      updated_notes: ["Linker.md"],
      pruned_empty_folders: 0,
    })
  })

  it("discovers a YAML property link with a bracketed folder before a doubled apostrophe", async () => {
    const { writeFixture, moveNote, readNote, noteExists } = setupVault()
    await writeFixture("Papers [A]/Don't Stop.md", "# Source\n")
    await writeFixture("Linker.md", "---\nup: '[[Papers [A]/Don''t Stop]]'\n---\nBody.\n")

    const result = await moveNote({ oldPath: "Papers [A]/Don't Stop.md", newPath: "New.md" })

    expect(await readNote("Linker.md")).toBe("---\nup: '[[New]]'\n---\nBody.\n")
    expect(await noteExists("Papers [A]/Don't Stop.md")).toBe(false)
    expect(await readNote("New.md")).toBe("# Source\n")
    expect(result).toEqual({
      moved_to: "New.md",
      links_updated: 1,
      updated_notes: ["Linker.md"],
      pruned_empty_folders: 0,
    })
  })

  it("stops without writing when a discovered source cannot be rewritten", async () => {
    const { writeFixture, moveNote, readNote, noteExists, logger } = setupVault()
    await writeFixture("Foo.md", "# Source\n")
    await writeFixture("Linker.md", "[[Foo]]\n")
    const rewriteError = new Error("chooseTarget returned a spelling no destination carries")
    const rewriteSpy = vi.spyOn(links, "resolveNoteOrAsset").mockImplementationOnce(() => {
      throw rewriteError
    })
    onTestFinished(() => rewriteSpy.mockRestore())

    await expect(moveNote({ oldPath: "Foo.md", newPath: "Bar.md" })).rejects.toThrow(
      new Error(
        'move aborted: could not rewrite backlink source "Linker.md". Nothing was written.',
      ),
    )

    expect(rewriteSpy).toHaveBeenCalledTimes(1)
    expect(vi.mocked(logger.error)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
      "backlink scan: could not rewrite a file",
      {
        path: "Linker.md",
        error: "[Error]: chooseTarget returned a spelling no destination carries",
      },
    )
    expect(await readNote("Foo.md")).toBe("# Source\n")
    expect(await readNote("Linker.md")).toBe("[[Foo]]\n")
    expect(await noteExists("Bar.md")).toBe(false)
  })

  it(
    "scans unclosed property wikilinks with linear CPU growth",
    () => {
      const moverUrl = new URL("../mover.ts", import.meta.url).href
      const loggerUrl = new URL("../../../logger.ts", import.meta.url).href
      const timingUrl = new URL(
        "../../obsidian-markdown/__tests__/helpers/linear-timing.ts",
        import.meta.url,
      ).href
      const output = runScriptInChild(String.raw`
      import assert from "node:assert/strict";
      import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      import { mover } from ${JSON.stringify(moverUrl)};
      import { logger } from ${JSON.stringify(loggerUrl)};
      import { assertLinearGrowth } from ${JSON.stringify(timingUrl)};
      const vaultPath = await mkdtemp(join(tmpdir(), "move-property-scan-"));
      const sizes = [2000, 16000];
      const samples = sizes.map(() => []);
      try {
        for (let round = 0; round < 4; round += 1) {
          for (const [index, size] of sizes.entries()) {
            const content = '---\nvalue: "' + "[[".repeat(size) + ']]"\n---\n';
            await writeFile(join(vaultPath, "Source.md"), "source");
            await writeFile(join(vaultPath, "Linker.md"), content);
            await rm(join(vaultPath, "Target.md"), { force: true });
            const started = process.threadCpuUsage();
            const result = await mover.moveNote({
              vaultPath, oldPath: "Source.md", newPath: "Target.md",
              protectedPaths: [], backlinkSources: [], linksNamingDestination: [],
              allNotePaths: ["Source.md", "Linker.md"], allAssetPaths: [],
              pruneEmptyFolders: false, windowsBindMount: false,
              syncClient: { kind: "unknown" },
            }, logger);
            const cpu = process.threadCpuUsage(started);
            if (round > 0) samples[index].push((cpu.user + cpu.system) / 1000);
            assert.deepEqual(result, {
              moved_to: "Target.md", links_updated: 0,
              updated_notes: [], pruned_empty_folders: 0,
            });
            assert.equal(await readFile(join(vaultPath, "Target.md"), "utf8"), "source");
            assert.equal(await readFile(join(vaultPath, "Linker.md"), "utf8"), content);
          }
        }
        const medians = samples.map(values => values.toSorted((a, b) => a - b)[1]);
        assertLinearGrowth({ label: "move property scan", sizes, medians, floorMs: 1 });
        process.stdout.write("passed");
      } finally {
        await rm(vaultPath, { recursive: true, force: true });
      }
    `)

      expect(output).toBe("passed")
    },
    CHILD_DEADLINE_MS,
  )

  it("discovers a markdown-link backlink via percent-encoded pre-filter", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("My Note.md", "# My Note\n")
    // The link carries a percent-encoded space — the raw content contains
    // "My%20Note" but not "My Note" as a contiguous substring in the URL part.
    // The pre-filter finds "My Note" in the file's decoded view.
    await writeFixture("Linker.md", "See [here](My%20Note.md) for info.\n")

    const result = await moveNote({
      oldPath: "My Note.md",
      newPath: "Renamed Note.md",
      backlinkSources: [],
    })

    expect(result).toEqual({
      moved_to: "Renamed Note.md",
      links_updated: 1,
      updated_notes: ["Linker.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Linker.md")).toBe("See [here](Renamed%20Note.md) for info.\n")
  })

  it("discovers a markdown-link backlink whose target uses %28/%29 encoding", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("New (Draft).md", "# Draft\n")
    // A bare link may write parentheses as %28/%29, so the raw content holds
    // neither "New (Draft)" nor "New%20(Draft)". The pre-filter finds
    // "New (Draft)" in the file's decoded view.
    await writeFixture("Hub.md", "See [x](New%20%28Draft%29.md).\n")

    const result = await moveNote({
      oldPath: "New (Draft).md",
      newPath: "Finished.md",
      backlinkSources: [],
    })

    expect(result).toEqual({
      moved_to: "Finished.md",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Hub.md")).toBe("See [x](Finished.md).\n")
  })

  it("discovers a wikilink backlink to a note whose name holds a double quote", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture('Say "Hi".md', "# Hi\n")
    // A note's text holds the quote unescaped, so only the pre-filter's plain
    // stem check matches it
    await writeFixture("Linker.md", 'See [[Say "Hi"]].\n')

    const result = await moveNote({
      oldPath: 'Say "Hi".md',
      newPath: "Greeting.md",
      backlinkSources: [],
    })

    expect(result).toEqual({
      moved_to: "Greeting.md",
      links_updated: 1,
      updated_notes: ["Linker.md"],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Linker.md")).toBe("See [[Greeting]].\n")
  })
})

/**
 * Runs one move in a child process with a million-character padded path (a
 * long segment followed by many "b/.." pairs) as the old or the new path,
 * and prints "refused" when it throws the length refusal for that path.
 * Without the check before normalizing, the move stalls for minutes, so the
 * deadline's SIGKILL fails the test instead of hanging the suite.
 */
const runPaddedMoveInChild = (paddedSide: "old path" | "new path"): string => {
  const moverUrl = new URL("../mover.ts", import.meta.url).href
  const loggerUrl = new URL("../../../logger.ts", import.meta.url).href

  return runScriptInChild(
    `
      import { mkdtemp, rm } from "node:fs/promises";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      import { mover } from ${JSON.stringify(moverUrl)};
      import { logger } from ${JSON.stringify(loggerUrl)};
      const vaultPath = await mkdtemp(join(tmpdir(), "move-long-path-"));
      const paddedPath = "a".repeat(500000) + "/b/..".repeat(500000) + "/x.md";
      const paddedOld = ${JSON.stringify(paddedSide)} === "old path";
      try {
        await mover.moveNote({
          vaultPath,
          oldPath: paddedOld ? paddedPath : "x.md",
          newPath: paddedOld ? "y.md" : paddedPath,
          protectedPaths: [],
          backlinkSources: [],
          linksNamingDestination: [],
          allNotePaths: ["x.md"],
          allAssetPaths: [],
          pruneEmptyFolders: false,
          windowsBindMount: false,
          syncClient: { kind: "unknown" },
        }, logger);
        process.stdout.write("not refused");
      } catch (error) {
        const refused = error.message === "ENAMETOOLONG: name too long, '" + paddedPath + "'";
        process.stdout.write(refused ? "refused" : "other error: " + error.message.slice(0, 200));
      } finally {
        await rm(vaultPath, { recursive: true, force: true });
      }
    `,
  )
}

describe("moveNote on over-long paths within a child deadline", () => {
  it(
    "refuses a million-character padded old path before normalizing it",
    () => {
      expect(runPaddedMoveInChild("old path")).toBe("refused")
    },
    CHILD_DEADLINE_MS + 5_000,
  )

  it(
    "refuses a million-character padded new path before normalizing it",
    () => {
      expect(runPaddedMoveInChild("new path")).toBe("refused")
    },
    CHILD_DEADLINE_MS + 5_000,
  )
})

describe("moveNote memory on a long backlinking file the index has not read", () => {
  /** The move copies the whole text several times: the read, the pre-filter's
   *  views, the parse, the rewritten text and the write, about 14 bytes per
   *  character in all. A decode that held a piece per escape measured 39 to
   *  63. */
  const BYTES_PER_CHARACTER = 20

  const moveCases = [
    { shape: "escaped-punctuation-note", text: "a note dense with escapes" },
    { shape: "escaped-punctuation-canvas", text: "a Canvas text card dense with escapes" },
  ] as const

  it.each(moveCases)(
    "grows the heap at most 20 bytes per character moving the note that $text links",
    async ({ shape }) => {
      // The test owns the vault folder, so a worker that fails or times out
      // still leaves nothing behind.
      const vaultPath = mkdtempSync(join(tmpdir(), "move-memory-"))
      onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))

      const { peakGrowth, ready, done } = await measureWorkerHeapGrowth({
        workerUrl: new URL("./helpers/move-memory-worker.ts", import.meta.url),
        workerData: { shape, vaultPath },
      })

      expect(readNumberDetail(done, "linksUpdated")).toBe(1)
      expect(peakGrowth).toBeLessThan(BYTES_PER_CHARACTER * readNumberDetail(ready, "fileLength"))
    },
    60_000,
  )
})

describe("moveNote — guards on the entry a path opens", () => {
  // Each alias is a spelling no folder lists, whose lstat the stub answers
  // with a guarded folder's identity, as a mount that opens one folder under
  // two spellings would. Nothing exists at an alias for any other call.
  const setupAliasedVault = async () => {
    const vaultSetup = setupVault()
    const { vault, writeFixture } = vaultSetup
    await writeFixture(".trash/secret.md", "secret\n")
    await writeFixture("About Me/keep.md", "keep\n")
    await writeFixture("Open/note.md", "note\n")
    stubLstatAliases(
      new Map([
        [join(vault, "alias-of-trash"), join(vault, ".trash")],
        [join(vault, "alias-of-about-me"), join(vault, "About Me")],
      ]),
    )
    return vaultSetup
  }

  it("refuses a source that is an alias of a hidden folder and moves nothing", async () => {
    const { moveNote, noteExists } = await setupAliasedVault()

    await expect(
      moveNote({ oldPath: "alias-of-trash/secret.md", newPath: "Open/moved.md" }),
    ).rejects.toThrow(
      new Error('hidden path blocked: "alias-of-trash/secret.md" targets a hidden file or folder'),
    )
    expect(await noteExists(".trash/secret.md")).toBe(true)
    expect(await noteExists("Open/moved.md")).toBe(false)
  })

  it("refuses a destination that is an alias of a hidden folder and moves nothing", async () => {
    const { moveNote, noteExists } = await setupAliasedVault()

    await expect(
      moveNote({ oldPath: "Open/note.md", newPath: "alias-of-trash/moved.md" }),
    ).rejects.toThrow(
      new Error('hidden path blocked: "alias-of-trash/moved.md" targets a hidden file or folder'),
    )
    expect(await noteExists("Open/note.md")).toBe(true)
    expect(await noteExists(".trash/moved.md")).toBe(false)
  })

  it("reports a source spelling no listed name carries and moves nothing", async () => {
    const { vault, writeFixture, moveNote, noteExists } = setupVault()
    await writeFixture("Projects/Plan.md", "plan\n")
    // An alias, not a case variant: a case-insensitive filesystem opens
    // "projects/Plan.md" itself, so the move would take the listed spelling
    // and never reach the walk.
    stubZeroInodes(new Map([[join(vault, "alias-of-projects"), join(vault, "Projects")]]))

    await expect(
      moveNote({ oldPath: "alias-of-projects/Plan.md", newPath: "Projects/Moved.md" }),
    ).rejects.toThrow(
      new Error(
        'ENOENT: "alias-of-projects/Plan.md" matches no name its folder lists; use the spelling a listing returns',
      ),
    )
    expect(await noteExists("Projects/Plan.md")).toBe(true)
    expect(await noteExists("Projects/Moved.md")).toBe(false)
  })

  it("refuses a source that is an alias of a protected folder and moves nothing", async () => {
    const { moveNote, noteExists } = await setupAliasedVault()

    await expect(
      moveNote({ oldPath: "alias-of-about-me/keep.md", newPath: "Open/moved.md" }),
    ).rejects.toThrow(new Error('cannot move protected path "alias-of-about-me/keep.md"'))
    expect(await noteExists("About Me/keep.md")).toBe(true)
    expect(await noteExists("Open/moved.md")).toBe(false)
  })

  it("refuses a destination that is an alias of a protected folder and moves nothing", async () => {
    const { moveNote, noteExists } = await setupAliasedVault()

    await expect(
      moveNote({ oldPath: "Open/note.md", newPath: "alias-of-about-me/moved.md" }),
    ).rejects.toThrow(new Error('cannot move into protected path "alias-of-about-me/moved.md"'))
    expect(await noteExists("Open/note.md")).toBe(true)
    expect(await noteExists("About Me/moved.md")).toBe(false)
  })

  // isProtectedPath reads a no-break space as a plain one, but no lookup of
  // "Daily Notes" opens a folder stored under this name.
  const setupDailyNotesStoredApart = async () => {
    const vaultSetup = setupVault()
    const { vault, writeFixture } = vaultSetup
    await writeFixture("Daily\u00a0Notes/keep.md", "keep\n")
    await writeFixture("Open/note.md", "note\n")
    stubLstatAliases(
      new Map([[join(vault, "alias-of-daily-notes"), join(vault, "Daily\u00a0Notes")]]),
    )
    return vaultSetup
  }

  it("refuses a source in an alias of a protected folder stored under a name its setting does not open", async () => {
    const { moveNote, noteExists } = await setupDailyNotesStoredApart()

    await expect(
      moveNote({ oldPath: "alias-of-daily-notes/keep.md", newPath: "Open/moved.md" }),
    ).rejects.toThrow(new Error('cannot move protected path "alias-of-daily-notes/keep.md"'))
    expect(await noteExists("Daily\u00a0Notes/keep.md")).toBe(true)
    expect(await noteExists("Open/moved.md")).toBe(false)
  })

  it("refuses a destination in an alias of a protected folder stored under a name its setting does not open", async () => {
    const { moveNote, noteExists } = await setupDailyNotesStoredApart()

    await expect(
      moveNote({ oldPath: "Open/note.md", newPath: "alias-of-daily-notes/moved.md" }),
    ).rejects.toThrow(new Error('cannot move into protected path "alias-of-daily-notes/moved.md"'))
    expect(await noteExists("Open/note.md")).toBe(true)
    expect(await noteExists("Daily\u00a0Notes/moved.md")).toBe(false)
  })
})

// ── moveFile ────────────────────────────────────────────────────

/** Bytes no text decoder keeps: a NUL, an invalid UTF-8 sequence (0xff 0xfe),
 *  a lone continuation byte and a byte-order mark, between ASCII runs. */
const BINARY_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0xff, 0xfe, 0x80, 0xef, 0xbb, 0xbf, 0x41, 0x42, 0x00,
])

describe("moveFile — the moved file's bytes", () => {
  /** Fails the hard link from the source with `error`; the copy's own link
   *  from its temp name, in the destination folder, keeps working. */
  const stubSourceLinkFailure = async (params: {
    sourceFullPath: string
    error: Error
  }): Promise<void> => {
    const actualFsPromises =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(link).mockImplementation(async (existingPath, newPath) => {
      if (existingPath === params.sourceFullPath) throw params.error
      return actualFsPromises.link(existingPath, newPath)
    })
    onTestFinished(() => vi.mocked(link).mockRestore())
  }

  /** Fails the hard link from the source with EXDEV, as when the destination
   *  sits on another filesystem. */
  const stubCrossFilesystemLink = async (sourceFullPath: string): Promise<void> => {
    await stubSourceLinkFailure({
      sourceFullPath,
      error: Object.assign(new Error("EXDEV: cross-device link not permitted"), {
        code: "EXDEV",
      }),
    })
  }

  it.each([
    { label: "an image", path: "assets/photo.png", newPath: "pictures/photo.png" },
    { label: "a PDF", path: "papers/report.pdf", newPath: "archive/report.pdf" },
    { label: "a Base", path: "Bases/Books.base", newPath: "Bases/Library.base" },
  ])("moves $label byte for byte", async ({ path, newPath }) => {
    const { writeBytes, readBytes, moveFile, noteExists } = setupVault()
    await writeBytes(path, BINARY_BYTES)

    const result = await moveFile({ oldPath: path, newPath })

    expect(await noteExists(path)).toBe(false)
    expect(await readBytes(newPath)).toEqual(BINARY_BYTES)
    expect(result).toEqual({
      moved_to: newPath,
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("copies the bytes unchanged on a Windows-drive bind mount, where a hard link is unavailable", async () => {
    const { writeBytes, readBytes, moveFile, noteExists } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    // Every hard link fails, as across the Docker Desktop bridge. A failed link
    // also falls back to a copy, so the test checks that Windows mode tries no
    // link at all.
    vi.mocked(link).mockImplementation(async () => {
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })
    })
    onTestFinished(() => vi.mocked(link).mockRestore())
    vi.mocked(link).mockClear()

    await moveFile({
      oldPath: "assets/photo.png",
      newPath: "pictures/photo.png",
      windowsBindMount: true,
    })

    expect(link).not.toHaveBeenCalled()
    expect(await noteExists("assets/photo.png")).toBe(false)
    expect(await readBytes("pictures/photo.png")).toEqual(BINARY_BYTES)
  })

  it("copies the bytes unchanged when the destination is on another filesystem", async () => {
    const { vault, logger, writeBytes, readBytes, moveFile, noteExists } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    await stubCrossFilesystemLink(join(vault, "assets/photo.png"))

    await moveFile({ oldPath: "assets/photo.png", newPath: "pictures/photo.png" })

    expect(await noteExists("assets/photo.png")).toBe(false)
    expect(await readBytes("pictures/photo.png")).toEqual(BINARY_BYTES)
    // A move to another filesystem is ordinary, so it logs no warning.
    expect(vi.mocked(logger.warn)).not.toHaveBeenCalled()
  })

  it("copies the bytes and logs why when the hard link from the source is refused", async () => {
    const { vault, logger, writeBytes, readBytes, moveFile, noteExists } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    // Linux's fs.protected_hardlinks refuses a hard link to a file the server
    // does not own with EPERM; the staged copy, which the server owns, links.
    const linkRefusal = Object.assign(new Error("EPERM: operation not permitted"), {
      code: "EPERM",
    })
    await stubSourceLinkFailure({
      sourceFullPath: join(vault, "assets/photo.png"),
      error: linkRefusal,
    })
    vi.mocked(writeFile).mockClear()

    await moveFile({ oldPath: "assets/photo.png", newPath: "pictures/photo.png" })

    expect(await noteExists("assets/photo.png")).toBe(false)
    expect(await readBytes("pictures/photo.png")).toEqual(BINARY_BYTES)
    expect(writeFile).not.toHaveBeenCalled()
    expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      "could not hard-link the moved file, so it is copied instead",
      {
        path: join(vault, "pictures/photo.png"),
        error: "[Error]: EPERM: operation not permitted",
      },
    )
  })

  it("copies the bytes and mode through a reservation when the disk refuses every hard link", async () => {
    const { vault, logger, writeBytes, readBytes, moveFile, noteExists } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    // A new file's mode is 0o666 less the umask, so it never has an execute
    // bit, and a copy that kept the reservation's mode can't match 0o750.
    await chmod(join(vault, "assets/photo.png"), 0o750)
    const destinationFullPath = join(vault, "pictures/photo.png")
    // FAT and exFAT refuse every hard link with EPERM: the one from the source
    // and the one that would publish the staged copy.
    vi.mocked(link).mockImplementation(async () => {
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })
    })
    onTestFinished(() => vi.mocked(link).mockRestore())
    vi.mocked(writeFile).mockClear()

    await moveFile({ oldPath: "assets/photo.png", newPath: "pictures/photo.png" })

    expect(await noteExists("assets/photo.png")).toBe(false)
    expect(await readBytes("pictures/photo.png")).toEqual(BINARY_BYTES)
    expect((await stat(destinationFullPath)).mode & 0o7777).toBe(0o750)
    expect(writeFile).toHaveBeenCalledTimes(1)
    expect(writeFile).toHaveBeenCalledWith(destinationFullPath, "", { flag: "wx" })
    expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(2)
    expect(vi.mocked(logger.warn)).toHaveBeenNthCalledWith(
      1,
      "could not hard-link the moved file, so it is copied instead",
      { path: destinationFullPath, error: "[Error]: EPERM: operation not permitted" },
    )
    expect(vi.mocked(logger.warn)).toHaveBeenNthCalledWith(
      2,
      "could not hard-link the saved file, so it is reserved and renamed instead",
      { path: destinationFullPath, error: "[Error]: EPERM: operation not permitted" },
    )
  })

  it("refuses a destination that appears when the file is hard-linked to it", async () => {
    const { vault, logger, writeBytes, readBytes, moveFile } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    const destinationFullPath = join(vault, "pictures/photo.png")
    const deliveredBytes = Buffer.from("delivered by Sync\n")
    const actualFsPromises =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    // Another writer saves the destination after every check, just before the
    // link, so only the link's own EEXIST can refuse it.
    vi.mocked(link).mockImplementationOnce(async (existingPath, newPath) => {
      await actualFsPromises.writeFile(destinationFullPath, deliveredBytes)
      return actualFsPromises.link(existingPath, newPath)
    })
    onTestFinished(() => vi.mocked(link).mockRestore())

    await expect(
      moveFile({ oldPath: "assets/photo.png", newPath: "pictures/photo.png" }),
    ).rejects.toThrow(new Error('destination exists: "pictures/photo.png"'))
    expect(await readBytes("pictures/photo.png")).toEqual(deliveredBytes)
    expect(await readBytes("assets/photo.png")).toEqual(BINARY_BYTES)
    // A taken name refuses at the link itself; the copy route never runs.
    expect(vi.mocked(logger.warn)).not.toHaveBeenCalled()
  })

  it("keeps the source's permission bits when the destination is on another filesystem", async () => {
    const { vault, writeBytes, moveFile } = setupVault()
    await writeBytes("assets/private.png", BINARY_BYTES)
    // A new file's mode is 0o666 less the umask, so it never has an execute
    // bit and a copy that skipped the chmod can't match 0o750 by chance.
    await chmod(join(vault, "assets/private.png"), 0o750)
    await stubCrossFilesystemLink(join(vault, "assets/private.png"))

    await moveFile({ oldPath: "assets/private.png", newPath: "pictures/private.png" })

    const movedMode = (await stat(join(vault, "pictures/private.png"))).mode & 0o7777
    expect(movedMode).toBe(0o750)
  })

  it("drops the setuid bit when it copies the source's permission bits", async () => {
    const { vault, writeBytes, moveFile } = setupVault()
    await writeBytes("assets/tool.bin", BINARY_BYTES)
    await chmod(join(vault, "assets/tool.bin"), 0o4750)
    await stubCrossFilesystemLink(join(vault, "assets/tool.bin"))

    await moveFile({ oldPath: "assets/tool.bin", newPath: "pictures/tool.bin" })

    const movedMode = (await stat(join(vault, "pictures/tool.bin"))).mode & 0o7777
    expect(movedMode).toBe(0o750)
  })

  it("never carries group or other write onto the copy", async () => {
    const { vault, writeBytes, moveFile } = setupVault()
    await writeBytes("assets/shared.bin", BINARY_BYTES)
    await chmod(join(vault, "assets/shared.bin"), 0o666)
    await stubCrossFilesystemLink(join(vault, "assets/shared.bin"))

    await moveFile({ oldPath: "assets/shared.bin", newPath: "pictures/shared.bin" })

    const movedMode = (await stat(join(vault, "pictures/shared.bin"))).mode & 0o7777
    expect(movedMode).toBe(0o644)
  })

  it("finishes the move and warns when the destination refuses the permission bits", async () => {
    const { vault, logger, writeBytes, readBytes, moveFile, noteExists } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    await stubCrossFilesystemLink(join(vault, "assets/photo.png"))
    // A vfat or SMB mount refuses Unix modes on the staged copy.
    const chmodError = Object.assign(new Error("EPERM: operation not permitted, chmod"), {
      code: "EPERM",
    })
    vi.mocked(chmod).mockRejectedValueOnce(chmodError)
    onTestFinished(() => vi.mocked(chmod).mockRestore())

    const result = await moveFile({ oldPath: "assets/photo.png", newPath: "pictures/photo.png" })

    expect(result).toEqual({
      moved_to: "pictures/photo.png",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await noteExists("assets/photo.png")).toBe(false)
    expect(await readBytes("pictures/photo.png")).toEqual(BINARY_BYTES)
    expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      "the filesystem refused the requested mode; the staged file keeps its create mode",
      {
        path: join(vault, "pictures/photo.png"),
        error: "[Error]: EPERM: operation not permitted, chmod",
      },
    )
  })

  it("leaves the copy's mode alone on a Windows-drive bind mount", async () => {
    const { vault, writeBytes, readBytes, moveFile, noteExists } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    // The copy takes the create mode the source was written with, which has
    // no execute bit, so a copy that carried the source's 0o750 can't match it.
    const createMode = (await stat(join(vault, "assets/photo.png"))).mode & 0o7777
    await chmod(join(vault, "assets/photo.png"), 0o750)

    await moveFile({
      oldPath: "assets/photo.png",
      newPath: "pictures/photo.png",
      windowsBindMount: true,
    })

    expect(await noteExists("assets/photo.png")).toBe(false)
    expect(await readBytes("pictures/photo.png")).toEqual(BINARY_BYTES)
    expect((await stat(join(vault, "pictures/photo.png"))).mode & 0o7777).toBe(createMode)
  })

  it("moves a symlinked file as the link itself", async () => {
    const { vault, writeBytes, readBytes, moveFile, noteExists } = setupVault()
    await writeBytes("assets/real.png", BINARY_BYTES)
    await symlink("real.png", join(vault, "assets/alias.png"))

    await moveFile({ oldPath: "assets/alias.png", newPath: "assets/moved.png" })

    expect(await noteExists("assets/alias.png")).toBe(false)
    expect((await lstat(join(vault, "assets/moved.png"))).isSymbolicLink()).toBe(true)
    expect(await readBytes("assets/real.png")).toEqual(BINARY_BYTES)
  })

  it("refuses to carry a symlink with a relative target into another folder", async () => {
    const { vault, writeBytes, readBytes, moveFile } = setupVault()
    await writeBytes("assets/real.png", BINARY_BYTES)
    await symlink("real.png", join(vault, "assets/alias.png"))

    await expect(
      moveFile({ oldPath: "assets/alias.png", newPath: "pictures/alias.png" }),
    ).rejects.toThrow(
      new Error(
        'cannot move symlinked file "assets/alias.png" to another folder: its link target is relative to that folder; rename it in place, or ask the vault\'s owner to move it',
      ),
    )
    expect((await lstat(join(vault, "assets/alias.png"))).isSymbolicLink()).toBe(true)
    // lstat, because a carried link would dangle and stat would miss it.
    await expect(lstat(join(vault, "pictures/alias.png"))).rejects.toThrow("ENOENT")
    expect(await readBytes("assets/real.png")).toEqual(BINARY_BYTES)
  })

  it("carries a symlink with an absolute target into another folder as the link", async () => {
    const { vault, writeBytes, readBytes, moveFile, noteExists } = setupVault()
    await writeBytes("assets/real.png", BINARY_BYTES)
    await symlink(join(vault, "assets/real.png"), join(vault, "assets/alias.png"))

    await moveFile({ oldPath: "assets/alias.png", newPath: "pictures/alias.png" })

    expect(await noteExists("assets/alias.png")).toBe(false)
    expect((await lstat(join(vault, "pictures/alias.png"))).isSymbolicLink()).toBe(true)
    expect(await readBytes("pictures/alias.png")).toEqual(BINARY_BYTES)
  })

  it("recreates a symlinked file as the link when the destination is on another filesystem", async () => {
    const { vault, writeBytes, readBytes, moveFile, noteExists } = setupVault()
    const realPath = join(vault, "assets/real.png")
    await writeBytes("assets/real.png", BINARY_BYTES)
    await symlink(realPath, join(vault, "assets/alias.png"))
    await stubCrossFilesystemLink(join(vault, "assets/alias.png"))

    await moveFile({ oldPath: "assets/alias.png", newPath: "pictures/alias.png" })

    expect(await noteExists("assets/alias.png")).toBe(false)
    expect(await readlink(join(vault, "pictures/alias.png"))).toBe(realPath)
    expect(await readBytes("assets/real.png")).toEqual(BINARY_BYTES)
  })

  // APFS refuses a name that is not valid UTF-8, so this runs on Linux only.
  it.skipIf(process.platform !== "linux")(
    "recreates a link whose target name is not valid UTF-8 with the same target bytes",
    async () => {
      const { vault, readBytes, moveFile, noteExists } = setupVault()
      // Outside the vault, so the vault listing never meets the name.
      const outsideFolder = mkdtempSync(join(tmpdir(), "mover-test-outside-"))
      onTestFinished(() => rm(outsideFolder, { recursive: true, force: true }))
      // A lone Latin-1 "é" (0xE9) is not valid UTF-8, so reading the link as a
      // string would turn it into U+FFFD.
      const targetPath = Buffer.concat([
        Buffer.from(`${outsideFolder}/caf`),
        Buffer.from([0xe9]),
        Buffer.from(".png"),
      ])
      await writeFile(targetPath, BINARY_BYTES)
      await mkdir(join(vault, "assets"), { recursive: true })
      await symlink(targetPath, join(vault, "assets/alias.png"))
      await stubCrossFilesystemLink(join(vault, "assets/alias.png"))

      await moveFile({ oldPath: "assets/alias.png", newPath: "pictures/alias.png" })

      expect(await noteExists("assets/alias.png")).toBe(false)
      expect(await readlink(join(vault, "pictures/alias.png"), { encoding: "buffer" })).toEqual(
        targetPath,
      )
      expect(await readBytes("pictures/alias.png")).toEqual(BINARY_BYTES)
    },
  )

  it("keeps a symlinked file a link on a Windows-drive bind mount", async () => {
    const { vault, writeBytes, moveFile, noteExists } = setupVault()
    await writeBytes("assets/real.png", BINARY_BYTES)
    await symlink("real.png", join(vault, "assets/alias.png"))

    await moveFile({
      oldPath: "assets/alias.png",
      newPath: "assets/moved.png",
      windowsBindMount: true,
    })

    expect(await noteExists("assets/alias.png")).toBe(false)
    expect(await readlink(join(vault, "assets/moved.png"))).toBe("real.png")
  })
})

describe("moveFile — link rewriting", () => {
  it("rewrites an embed to a renamed image to its exact new text", async () => {
    const { writeBytes, writeFixture, moveFile, readNote, noteExists } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    await writeFixture("Trip.md", "Here ![[photo.png]] and again ![[photo.png|wide]].\n")

    const result = await moveFile({
      oldPath: "assets/photo.png",
      newPath: "assets/kyoto.png",
      backlinkSources: ["Trip.md"],
    })

    expect(await noteExists("assets/photo.png")).toBe(false)
    expect(await noteExists("assets/kyoto.png")).toBe(true)
    expect(await readNote("Trip.md")).toBe("Here ![[kyoto.png]] and again ![[kyoto.png|wide]].\n")
    expect(result).toEqual({
      moved_to: "assets/kyoto.png",
      links_updated: 2,
      updated_notes: ["Trip.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a stem-form wikilink without adding the extension", async () => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("Boards/plan.canvas", Buffer.from('{"nodes":[],"edges":[]}'))
    await writeFixture("Hub.md", "Open [[plan]].\n")

    const result = await moveFile({
      oldPath: "Boards/plan.canvas",
      newPath: "Boards/roadmap.canvas",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("Open [[roadmap]].\n")
    expect(result).toEqual({
      moved_to: "Boards/roadmap.canvas",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a markdown image link, keeping its text and extension", async () => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    await writeFixture("Trip.md", "![Kyoto](assets/photo.png)\n")

    const result = await moveFile({
      oldPath: "assets/photo.png",
      newPath: "assets/kyoto.png",
      backlinkSources: ["Trip.md"],
    })

    expect(await readNote("Trip.md")).toBe("![Kyoto](assets/kyoto.png)\n")
    expect(result).toEqual({
      moved_to: "assets/kyoto.png",
      links_updated: 1,
      updated_notes: ["Trip.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a relative link from a subfolder in its relative form", async () => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("photo.png", BINARY_BYTES)
    await writeFixture("Notes/Trip.md", "See [[../photo.png]].\n")

    const result = await moveFile({
      oldPath: "photo.png",
      newPath: "kyoto.png",
      backlinkSources: ["Notes/Trip.md"],
    })

    expect(await readNote("Notes/Trip.md")).toBe("See [[../kyoto.png]].\n")
    expect(result).toEqual({
      moved_to: "kyoto.png",
      links_updated: 1,
      updated_notes: ["Notes/Trip.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites links to a file whose name holds a lone `]` in a property and a body", async () => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("papers/[PODC'21] (26) DAG.pdf", BINARY_BYTES)
    await writeFixture(
      "Trip.md",
      "---\nsource: \"[[papers/[PODC'21] (26) DAG.pdf]]\"\n---\n![[[PODC'21] (26) DAG.pdf#page=2]]\n",
    )

    const result = await moveFile({
      oldPath: "papers/[PODC'21] (26) DAG.pdf",
      newPath: "papers/dag.pdf",
      backlinkSources: ["Trip.md"],
    })

    expect(await readNote("Trip.md")).toBe(
      '---\nsource: "[[papers/dag.pdf]]"\n---\n![[dag.pdf#page=2]]\n',
    )
    expect(result).toEqual({
      moved_to: "papers/dag.pdf",
      links_updated: 2,
      updated_notes: ["Trip.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a wikilink inside a property", async () => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    await writeFixture("Trip.md", '---\ncover: "[[photo.png]]"\n---\nBody\n')

    const result = await moveFile({
      oldPath: "assets/photo.png",
      newPath: "assets/kyoto.png",
      backlinkSources: ["Trip.md"],
    })

    expect(await readNote("Trip.md")).toBe('---\ncover: "[[kyoto.png]]"\n---\nBody\n')
    expect(result).toEqual({
      moved_to: "assets/kyoto.png",
      links_updated: 1,
      updated_notes: ["Trip.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a Canvas text-card link and points its file card at the new path", async () => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"assets/photo.png","x":0,"y":0,"width":400,"height":400}',
        '{"id":"t1","type":"text","text":"See ![[photo.png]]","x":500,"y":0,"width":250,"height":60}',
      ]),
    )

    const result = await moveFile({
      oldPath: "assets/photo.png",
      newPath: "pictures/kyoto.png",
      backlinkSources: ["Board.canvas"],
    })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"pictures/kyoto.png","x":0,"y":0,"width":400,"height":400}',
        '{"id":"t1","type":"text","text":"See ![[kyoto.png]]","x":500,"y":0,"width":250,"height":60}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "pictures/kyoto.png",
      links_updated: 2,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
  })

  it("points a Canvas group's background at the new path on a move to another folder", async () => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("pics/bg.png", BINARY_BYTES)
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"g1","type":"group","x":0,"y":0,"width":400,"height":300,"label":"Trip","background":"pics/bg.png","backgroundStyle":"cover"}',
      ]),
    )

    const result = await moveFile({
      oldPath: "pics/bg.png",
      newPath: "art/kyoto.png",
      backlinkSources: ["Board.canvas"],
    })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"g1","type":"group","x":0,"y":0,"width":400,"height":300,"label":"Trip","background":"art/kyoto.png","backgroundStyle":"cover"}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "art/kyoto.png",
      links_updated: 1,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
  })

  it("finds a Canvas the index missed whose only link to the file is a group background", async () => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("pics/bg.png", BINARY_BYTES)
    await writeFixture(
      "Unindexed.canvas",
      obsidianCanvas([
        '{"id":"g1","type":"group","x":0,"y":0,"width":400,"height":300,"background":"pics/bg.png"}',
      ]),
    )

    const result = await moveFile({ oldPath: "pics/bg.png", newPath: "pics/kyoto.png" })

    expect(await readNote("Unindexed.canvas")).toBe(
      obsidianCanvas([
        '{"id":"g1","type":"group","x":0,"y":0,"width":400,"height":300,"background":"pics/kyoto.png"}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "pics/kyoto.png",
      links_updated: 1,
      updated_notes: ["Unindexed.canvas"],
      pruned_empty_folders: 0,
    })
  })

  it("keeps the exact bytes of a Canvas whose group backgrounds do not hold the file's exact path", async () => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("pics/bg.png", BINARY_BYTES)
    // On one line, unlike the layout a rewrite saves, so any rewrite would show
    const canvas = JSON.stringify({
      nodes: [
        "pics/other.png",
        "bg.png",
        "../pics/bg.png",
        "Pics/BG.png",
        "https://example.com/pics/bg.png",
      ].map((background, index) => {
        return { id: `g${index}`, type: "group", x: 0, y: 0, width: 400, height: 300, background }
      }),
      edges: [],
    })
    await writeFixture("boards/Board.canvas", canvas)

    const result = await moveFile({
      oldPath: "pics/bg.png",
      newPath: "pics/kyoto.png",
      backlinkSources: ["boards/Board.canvas"],
    })

    expect(await readNote("boards/Board.canvas")).toBe(canvas)
    expect(result).toEqual({
      moved_to: "pics/kyoto.png",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("finds a backlink source the index missed through the filesystem scan", async () => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    await writeFixture("Unindexed.md", "![x](assets/photo.png) and [[photo]]\n")

    const result = await moveFile({ oldPath: "assets/photo.png", newPath: "assets/kyoto.png" })

    expect(await readNote("Unindexed.md")).toBe("![x](assets/kyoto.png) and [[kyoto]]\n")
    expect(result).toEqual({
      moved_to: "assets/kyoto.png",
      links_updated: 2,
      updated_notes: ["Unindexed.md"],
      pruned_empty_folders: 0,
    })
  })

  it("finds an unindexed source that names the file only by its stem", async () => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    // The text holds "photo" but never "photo.png", so the scan's name filter
    // must try the stem to read this note at all.
    await writeFixture("Unindexed.md", "Only [[photo]] here.\n")

    const result = await moveFile({ oldPath: "assets/photo.png", newPath: "assets/kyoto.png" })

    expect(await readNote("Unindexed.md")).toBe("Only [[kyoto]] here.\n")
    expect(result).toEqual({
      moved_to: "assets/kyoto.png",
      links_updated: 1,
      updated_notes: ["Unindexed.md"],
      pruned_empty_folders: 0,
    })
  })

  it("works under the file listing's spelling when old_path is a case alias of it", async () => {
    // The identity read sends the lowercase spelling to the stored file, as a
    // case-insensitive mount would, so the reconciliation runs on every host.
    const { vault, writeBytes, writeFixture, readBytes, moveFile, readNote, noteExists } =
      setupVault()
    await writeBytes("Assets/Photo.png", BINARY_BYTES)
    await writeFixture("Hub.md", "![[Photo.png]]\n")
    stubLstatAliases(new Map([[join(vault, "assets/photo.png"), join(vault, "Assets/Photo.png")]]))

    const result = await moveFile({ oldPath: "assets/photo.png", newPath: "pictures/kyoto.png" })

    expect(result).toEqual({
      moved_to: "pictures/kyoto.png",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
    expect(await noteExists("Assets/Photo.png")).toBe(false)
    expect(await readBytes("pictures/kyoto.png")).toEqual(BINARY_BYTES)
    expect(await readNote("Hub.md")).toBe("![[kyoto.png]]\n")
  })

  it("rewrites the listed spelling in a Canvas's file card and group background when old_path is a case alias", async () => {
    const { vault, writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("Assets/Photo.png", BINARY_BYTES)
    await writeFixture(
      "Board.canvas",
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"Assets/Photo.png","x":0,"y":0,"width":400,"height":400}',
        '{"id":"g1","type":"group","x":500,"y":0,"width":400,"height":300,"background":"Assets/Photo.png"}',
      ]),
    )
    stubLstatAliases(new Map([[join(vault, "assets/photo.png"), join(vault, "Assets/Photo.png")]]))

    const result = await moveFile({ oldPath: "assets/photo.png", newPath: "pictures/kyoto.png" })

    expect(await readNote("Board.canvas")).toBe(
      obsidianCanvas([
        '{"id":"f1","type":"file","file":"pictures/kyoto.png","x":0,"y":0,"width":400,"height":400}',
        '{"id":"g1","type":"group","x":500,"y":0,"width":400,"height":300,"background":"pictures/kyoto.png"}',
      ]),
    )
    expect(result).toEqual({
      moved_to: "pictures/kyoto.png",
      links_updated: 2,
      updated_notes: ["Board.canvas"],
      pruned_empty_folders: 0,
    })
  })

  it("leaves a bare embed alone on a folder move and rewrites a path-form link in the same note", async () => {
    const { writeBytes, writeFixture, moveFile, readNote, noteExists } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    await writeFixture("Trip.md", "Bare ![[photo.png]] and path [[assets/photo.png]].\n")

    const result = await moveFile({
      oldPath: "assets/photo.png",
      newPath: "pictures/photo.png",
      backlinkSources: ["Trip.md"],
    })

    expect(await noteExists("pictures/photo.png")).toBe(true)
    expect(await readNote("Trip.md")).toBe("Bare ![[photo.png]] and path [[pictures/photo.png]].\n")
    expect(result).toEqual({
      moved_to: "pictures/photo.png",
      links_updated: 1,
      updated_notes: ["Trip.md"],
      pruned_empty_folders: 0,
    })
  })

  it("leaves a link to a note named like the file alone", async () => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    await writeFixture("photo.md", "# A note named photo\n")
    await writeFixture("Hub.md", "Note [[photo]], file ![[photo.png]].\n")

    const result = await moveFile({
      oldPath: "assets/photo.png",
      newPath: "assets/kyoto.png",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("Note [[photo]], file ![[kyoto.png]].\n")
    expect(result).toEqual({
      moved_to: "assets/kyoto.png",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })
})

describe("moveFile — a rename that changes the extension", () => {
  it("rewrites a markdown link and a wikilink to the new extension", async () => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("A/photo.png", BINARY_BYTES)
    await writeFixture("Hub.md", "![x](A/photo.png) and ![[photo.png]] and [[photo]]\n")

    const result = await moveFile({
      oldPath: "A/photo.png",
      newPath: "B/photo.jpg",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("![x](B/photo.jpg) and ![[photo.jpg]] and [[photo]]\n")
    expect(result).toEqual({
      moved_to: "B/photo.jpg",
      links_updated: 2,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("keeps a markdown link reaching the file when a note takes the extensionless name", async () => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("A/photo.png", BINARY_BYTES)
    await writeFixture("B/photo.md", "# A note named photo\n")
    await writeFixture("Hub.md", "![x](A/photo.png) and ![[A/photo.png]]\n")

    const result = await moveFile({
      oldPath: "A/photo.png",
      newPath: "B/photo.jpg",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("![x](B/photo.jpg) and ![[B/photo.jpg]]\n")
    expect(result).toEqual({
      moved_to: "B/photo.jpg",
      links_updated: 2,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("writes the extension into a stem wikilink when a note takes the new stem", async () => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("A/photo.png", BINARY_BYTES)
    await writeFixture("B/photo.md", "# A note named photo\n")
    await writeFixture("Hub.md", "[[A/photo]]\n")

    const result = await moveFile({
      oldPath: "A/photo.png",
      newPath: "B/photo.jpg",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("[[B/photo.jpg]]\n")
    expect(result).toEqual({
      moved_to: "B/photo.jpg",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })
})

describe("moveFile — an image or PDF over the text limit given another kind", () => {
  const TEXT_LIMIT_BYTES = 16
  const OVER_LIMIT_BYTES = Buffer.alloc(TEXT_LIMIT_BYTES + 1, "x")

  it("refuses a spelling that is no image name but opens a stored image", async () => {
    // "ı" (dotless i) upper-cases to "I", so a disk that compares names by that
    // rule opens "big.gif" for "big.gıf"; the stub plays that disk
    const { vault, writeBytes, readBytes, moveFile, noteExists } = setupVault()
    await writeBytes("big.gif", OVER_LIMIT_BYTES)
    stubLstatAliases(new Map([[join(vault, "big.gıf"), join(vault, "big.gif")]]))

    await expect(
      moveFile({ oldPath: "big.gıf", newPath: "big.canvas", maxTextBytes: TEXT_LIMIT_BYTES }),
    ).rejects.toThrow(
      new Error(
        'cannot move "big.gıf" to "big.canvas": it is 17 bytes, and an image or PDF over 16 bytes keeps an image or PDF extension',
      ),
    )
    expect(await readBytes("big.gif")).toEqual(OVER_LIMIT_BYTES)
    expect(await noteExists("big.canvas")).toBe(false)
  })

  it("refuses the move and leaves the file and its links as they were", async () => {
    const { writeBytes, writeFixture, readBytes, readNote, moveFile, noteExists } = setupVault()
    await writeBytes("Scans/scan.pdf", OVER_LIMIT_BYTES)
    await writeFixture("Hub.md", "![[Scans/scan.pdf]]\n")

    await expect(
      moveFile({
        oldPath: "Scans/scan.pdf",
        newPath: "Boards/scan.canvas",
        backlinkSources: ["Hub.md"],
        maxTextBytes: TEXT_LIMIT_BYTES,
      }),
    ).rejects.toThrow(
      new Error(
        'cannot move "Scans/scan.pdf" to "Boards/scan.canvas": it is 17 bytes, and an image or PDF over 16 bytes keeps an image or PDF extension',
      ),
    )
    expect(await readBytes("Scans/scan.pdf")).toEqual(OVER_LIMIT_BYTES)
    expect(await noteExists("Boards/scan.canvas")).toBe(false)
    expect(await readNote("Hub.md")).toBe("![[Scans/scan.pdf]]\n")
  })

  it("refuses the move of an image whose extension is in upper case", async () => {
    const { writeBytes, readBytes, moveFile, noteExists } = setupVault()
    await writeBytes("Photo.PNG", OVER_LIMIT_BYTES)

    await expect(
      moveFile({ oldPath: "Photo.PNG", newPath: "Photo.txt", maxTextBytes: TEXT_LIMIT_BYTES }),
    ).rejects.toThrow(
      new Error(
        'cannot move "Photo.PNG" to "Photo.txt": it is 17 bytes, and an image or PDF over 16 bytes keeps an image or PDF extension',
      ),
    )
    expect(await readBytes("Photo.PNG")).toEqual(OVER_LIMIT_BYTES)
    expect(await noteExists("Photo.txt")).toBe(false)
  })

  it("reads the source's size while the move holds the source's lock", async () => {
    const { vault, writeBytes, moveFile } = setupVault()
    await writeBytes("scan.pdf", OVER_LIMIT_BYTES)
    const sourceFullPath = join(vault, "scan.pdf")
    const actualFsPromises =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    // An upload that took the source's lock between the size read and the
    // rename could grow the file after the check passed, so each stat of the
    // source records whether a write could take that lock at that moment.
    const sourceLockHeldAtStat: boolean[] = []
    const isSourceLockHeld = (): boolean => {
      try {
        void withExclusiveFileLock(sourceFullPath, async () => {})
        return false
      } catch (error) {
        if (error instanceof Error && error.message === "concurrent write in progress") return true
        throw error
      }
    }
    vi.mocked(stat).mockImplementation(async (path, options) => {
      if (path === sourceFullPath) sourceLockHeldAtStat.push(isSourceLockHeld())
      return actualFsPromises.stat(path, options)
    })
    onTestFinished(() => vi.mocked(stat).mockRestore())

    await expect(
      moveFile({ oldPath: "scan.pdf", newPath: "scan.txt", maxTextBytes: TEXT_LIMIT_BYTES }),
    ).rejects.toThrow(
      new Error(
        'cannot move "scan.pdf" to "scan.txt": it is 17 bytes, and an image or PDF over 16 bytes keeps an image or PDF extension',
      ),
    )
    expect(sourceLockHeldAtStat).toEqual([true])
  })

  it("reports a missing image as not found", async () => {
    const { moveFile, noteExists } = setupVault()

    await expect(
      moveFile({ oldPath: "missing.png", newPath: "missing.txt", maxTextBytes: TEXT_LIMIT_BYTES }),
    ).rejects.toThrow(new Error('file not found: "missing.png"'))
    expect(await noteExists("missing.txt")).toBe(false)
  })

  it("reports a folder named like a PDF as not found, whatever its size", async () => {
    const { writeFixture, moveFile, folderExists } = setupVault()
    // The child gives the folder a size over 1 byte on every filesystem,
    // btrfs included, where an empty folder's size is 0.
    await writeFixture("Scans.pdf/page.txt", "page")

    await expect(
      moveFile({ oldPath: "Scans.pdf", newPath: "Scans.txt", maxTextBytes: 1 }),
    ).rejects.toThrow(new Error('file not found: "Scans.pdf"'))
    expect(await folderExists("Scans.pdf/page.txt")).toBe(true)
    expect(await folderExists("Scans.txt")).toBe(false)
  })

  it("moves a PDF exactly at the limit to another kind", async () => {
    const { writeBytes, readBytes, moveFile } = setupVault()
    const atLimitBytes = Buffer.alloc(TEXT_LIMIT_BYTES, "x")
    await writeBytes("scan.pdf", atLimitBytes)

    const result = await moveFile({
      oldPath: "scan.pdf",
      newPath: "scan.canvas",
      maxTextBytes: TEXT_LIMIT_BYTES,
    })

    expect(result).toEqual({
      moved_to: "scan.canvas",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readBytes("scan.canvas")).toEqual(atLimitBytes)
  })

  it.each([
    { label: "another PDF name", newPath: "Archive/scan-2026.pdf" },
    { label: "an image extension", newPath: "scan.png" },
  ])("moves a PDF over the limit to $label", async ({ newPath }) => {
    const { writeBytes, readBytes, moveFile } = setupVault()
    await writeBytes("scan.pdf", OVER_LIMIT_BYTES)

    const result = await moveFile({ oldPath: "scan.pdf", newPath, maxTextBytes: TEXT_LIMIT_BYTES })

    expect(result).toEqual({
      moved_to: newPath,
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readBytes(newPath)).toEqual(OVER_LIMIT_BYTES)
  })

  it("moves a file that is not an image or PDF over the limit to another kind", async () => {
    const { writeBytes, readBytes, moveFile } = setupVault()
    await writeBytes("rows.csv", OVER_LIMIT_BYTES)

    const result = await moveFile({
      oldPath: "rows.csv",
      newPath: "rows.txt",
      maxTextBytes: TEXT_LIMIT_BYTES,
    })

    expect(result).toEqual({
      moved_to: "rows.txt",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readBytes("rows.txt")).toEqual(OVER_LIMIT_BYTES)
  })

  it("moves an image over the limit to another kind when no limit is given", async () => {
    const { writeBytes, readBytes, moveFile } = setupVault()
    await writeBytes("photo.png", OVER_LIMIT_BYTES)

    const result = await moveFile({ oldPath: "photo.png", newPath: "photo.txt" })

    expect(result).toEqual({
      moved_to: "photo.txt",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readBytes("photo.txt")).toEqual(OVER_LIMIT_BYTES)
  })
})

describe("moveFile — letter case", () => {
  it.each([
    { label: "a folder name", newPath: "assets/Photo.PNG" },
    { label: "a folder name and the file name", newPath: "assets/photo.png" },
  ])("refuses to change only the letter case of $label and moves nothing", async ({ newPath }) => {
    const { vault, writeBytes, writeFixture, readBytes, readNote, moveFile } = setupVault()
    await writeBytes("Assets/Photo.PNG", BINARY_BYTES)
    await writeFixture("Hub.md", "![[Assets/Photo.PNG]]\n")

    await expect(
      moveFile({ oldPath: "Assets/Photo.PNG", newPath, backlinkSources: ["Hub.md"] }),
    ).rejects.toThrow(folderSpellingError("Assets"))
    expect((await readdir(vault, { recursive: true })).toSorted()).toEqual([
      "Assets",
      "Assets/Photo.PNG",
      "Hub.md",
    ])
    expect(await readBytes("Assets/Photo.PNG")).toEqual(BINARY_BYTES)
    expect(await readNote("Hub.md")).toBe("![[Assets/Photo.PNG]]\n")
  })

  it("changes the letter case of a file name and rewrites links to it", async () => {
    const { vault, writeBytes, writeFixture, readBytes, readNote, moveFile } = setupVault()
    await writeBytes("Assets/Photo.PNG", BINARY_BYTES)
    await writeFixture("Hub.md", "![[Photo.PNG]] and [p](Assets/Photo.PNG)\n")
    stubRenameWait()

    const result = await moveFile({
      oldPath: "Assets/Photo.PNG",
      newPath: "Assets/photo.png",
      backlinkSources: ["Hub.md"],
    })

    expect(result).toEqual({
      moved_to: "Assets/photo.png",
      links_updated: 2,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
    expect(await readdir(join(vault, "Assets"))).toEqual(["photo.png"])
    expect(await readBytes("Assets/photo.png")).toEqual(BINARY_BYTES)
    expect(await readNote("Hub.md")).toBe("![[photo.png]] and [p](Assets/photo.png)\n")
  })

  it("renames a file to a name without the dot at its end once the old name has left", async () => {
    const { vault, writeFixture, moveFile, readNote } = setupVault()
    await writeFixture("Board.canvas.", "{}")
    const namesDuringWait: string[][] = []
    stubRenameWait(async () => {
      namesDuringWait.push(await readdir(vault))
    })

    const result = await moveFile({ oldPath: "Board.canvas.", newPath: "Board.canvas" })

    expect(result).toEqual({
      moved_to: "Board.canvas",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(namesDuringWait).toEqual([[".vault-cortex-tmp"]])
    expect((await readdir(vault)).toSorted()).toEqual([".vault-cortex-tmp", "Board.canvas"])
    expect(await readNote("Board.canvas")).toBe("{}")
  })

  it("rewrites links in the old letter case, and leaves links in the new one, when the folder changes too", async () => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes("Assets/Photo.PNG", BINARY_BYTES)
    await writeFixture("Folder/Source.md", "Old ![[Photo.PNG]], new ![[photo.png]].\n")

    const result = await moveFile({
      oldPath: "Assets/Photo.PNG",
      newPath: "pictures/photo.png",
      backlinkSources: ["Folder/Source.md"],
    })

    expect(await readNote("Folder/Source.md")).toBe("Old ![[photo.png]], new ![[photo.png]].\n")
    expect(result).toEqual({
      moved_to: "pictures/photo.png",
      links_updated: 1,
      updated_notes: ["Folder/Source.md"],
      pruned_empty_folders: 0,
    })
  })
})

describe("moveFile — characters in the new name", () => {
  it("refuses a colon before anything changes", async () => {
    const { vault, writeFixture, moveFile, readNote } = setupVault()
    await writeFixture("chart.svg", "<svg/>")
    await writeFixture("Hub.md", "![[chart.svg]]\n")

    await expect(
      moveFile({
        oldPath: "chart.svg",
        newPath: "chart 10:30.svg",
        backlinkSources: ["Hub.md"],
      }),
    ).rejects.toThrow(new Error(colonNameMessage("chart 10:30.svg")))
    expect((await readdir(vault)).toSorted()).toEqual(["Hub.md", "chart.svg"])
    expect(await readNote("chart.svg")).toBe("<svg/>")
    expect(await readNote("Hub.md")).toBe("![[chart.svg]]\n")
  })

  it("moves a file whose name holds a colon to another folder", async () => {
    const { writeFixture, moveFile, readNote } = setupVault()
    await writeFixture("chart 10:30.svg", "<svg/>")

    const result = await moveFile({
      oldPath: "chart 10:30.svg",
      newPath: "Archive/chart 10:30.svg",
    })

    expect(result).toEqual({
      moved_to: "Archive/chart 10:30.svg",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readNote("Archive/chart 10:30.svg")).toBe("<svg/>")
  })

  it("reports what a new name's character limits", async () => {
    const { writeFixture, moveFile, readNote } = setupVault()
    await writeFixture("chart.svg", "<svg/>")

    const result = await moveFile({ oldPath: "chart.svg", newPath: "C# chart.svg" })

    expect(result).toEqual({
      moved_to: "C# chart.svg",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
      advisories: [linkAdvisory({ quotedCharacter: '"#"', addedPath: "C# chart.svg" })],
    })
    expect(await readNote("C# chart.svg")).toBe("<svg/>")
  })
})

/** Logged when the move's own scan finds a file to rewrite, which makes it scan again. */
const FOUND_BY_SCAN = "backlink verification discovered sources the index missed"

describe("a move among files that share a name", () => {
  it("leaves a link to one note alone when another note of that name moves", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("longer/deep/real.md", "# Deep\n")
    await writeFixture("m/real.md", "# Short\n")
    await writeFixture("longer/note.md", "See [[real]].\n")

    const result = await moveNote({ oldPath: "m/real.md", newPath: "m/other.md" })

    expect(await readNote("longer/note.md")).toBe("See [[real]].\n")
    expect(result).toEqual({
      moved_to: "m/other.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a link to the note under the linking note's folder when that note moves", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("longer/deep/real.md", "# Deep\n")
    await writeFixture("m/real.md", "# Short\n")
    await writeFixture("longer/note.md", "See [[real]].\n")

    const result = await moveNote({ oldPath: "longer/deep/real.md", newPath: "longer/other.md" })

    expect(await readNote("longer/note.md")).toBe("See [[other]].\n")
    expect(result).toEqual({
      moved_to: "longer/other.md",
      links_updated: 1,
      updated_notes: ["longer/note.md"],
      pruned_empty_folders: 0,
    })
  })

  // Each expected text is what Obsidian 1.16.2 wrote for the same rename.
  it.each([
    {
      label: "a note moved under the linking note's folder",
      linkedNote: "m/real.md",
      movedFrom: "z/q/real.md",
      movedTo: "p/x/q/real.md",
      source: "p/s.md",
      written: "See [[real]].\n",
      expected: "See [[m/real]].\n",
      linksUpdated: 1,
    },
    {
      label: "a note moved to the vault root",
      linkedNote: "m/real.md",
      movedFrom: "z/q/real.md",
      movedTo: "real.md",
      source: "p/s.md",
      written: "See [[real]].\n",
      expected: "See [[m/real]].\n",
      linksUpdated: 1,
    },
    {
      label: "a note renamed to a name another note has",
      linkedNote: "mm/deep/real.md",
      movedFrom: "m/draft.md",
      movedTo: "m/real.md",
      source: "s.md",
      written: "See [[real]].\n",
      expected: "See [[mm/deep/real]].\n",
      linksUpdated: 1,
    },
    {
      label: "a note that would take a link with an alias and a markdown link with a heading",
      linkedNote: "m/real.md",
      movedFrom: "z/q/real.md",
      movedTo: "p/x/q/real.md",
      source: "p/s.md",
      written: "See [[real|shown]] and [x](real.md#Part).\n",
      expected: "See [[m/real|shown]] and [x](m/real.md#Part).\n",
      linksUpdated: 2,
    },
  ])(
    "rewrites another note's link so it keeps its note, in one scan when the index lists the link: $label",
    async ({ linkedNote, movedFrom, movedTo, source, written, expected, linksUpdated }) => {
      const { writeFixture, moveNote, readNote, logger } = setupVault()
      await writeFixture(linkedNote, "# Linked\n")
      await writeFixture(movedFrom, "# Moved\n")
      await writeFixture(source, written)

      const result = await moveNote({
        oldPath: movedFrom,
        newPath: movedTo,
        linksNamingDestination: [{ source, rawTarget: "real" }],
      })

      expect(await readNote(source)).toBe(expected)
      expect(result).toEqual({
        moved_to: movedTo,
        links_updated: linksUpdated,
        updated_notes: [source],
        pruned_empty_folders: 0,
      })
      expect(vi.mocked(logger.info)).not.toHaveBeenCalledWith(FOUND_BY_SCAN, expect.anything())
    },
  )

  it("rewrites an embed so it keeps its file when another file of that name moves under its note's folder", async () => {
    const { writeFixture, writeBytes, moveFile, readNote } = setupVault()
    await writeBytes("m/pic.png", BINARY_BYTES)
    await writeBytes("z/q/pic.png", BINARY_BYTES)
    await writeFixture("p/s.md", "![[pic.png]]\n")

    const result = await moveFile({
      oldPath: "z/q/pic.png",
      newPath: "p/x/q/pic.png",
      linksNamingDestination: [{ source: "p/s.md", rawTarget: "pic.png" }],
    })

    expect(await readNote("p/s.md")).toBe("![[m/pic.png]]\n")
    expect(result).toEqual({
      moved_to: "p/x/q/pic.png",
      links_updated: 1,
      updated_notes: ["p/s.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites an embed that writes its file's extension in another letter case so it keeps its file", async () => {
    const { writeFixture, writeBytes, moveFile, readNote } = setupVault()
    await writeBytes("m/pic.png", BINARY_BYTES)
    await writeBytes("z/q/pic.png", BINARY_BYTES)
    await writeFixture("p/s.md", "![[Pic.PNG]]\n")

    const result = await moveFile({
      oldPath: "z/q/pic.png",
      newPath: "p/x/q/pic.png",
      linksNamingDestination: [{ source: "p/s.md", rawTarget: "Pic.PNG" }],
    })

    expect(await readNote("p/s.md")).toBe("![[m/pic.png]]\n")
    expect(result).toEqual({
      moved_to: "p/x/q/pic.png",
      links_updated: 1,
      updated_notes: ["p/s.md"],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a link to a file that has no extension when a note takes its name", async () => {
    const { writeFixture, writeBytes, moveNote, readNote } = setupVault()
    await writeBytes("m/LICENSE", BINARY_BYTES)
    await writeFixture("Draft.md", "# Draft\n")
    await writeFixture("p/s.md", "See [[LICENSE]].\n")

    const result = await moveNote({
      oldPath: "Draft.md",
      newPath: "LICENSE.md",
      linksNamingDestination: [{ source: "p/s.md", rawTarget: "LICENSE" }],
    })

    expect(await readNote("p/s.md")).toBe("See [[m/LICENSE]].\n")
    expect(result).toEqual({
      moved_to: "LICENSE.md",
      links_updated: 1,
      updated_notes: ["p/s.md"],
      pruned_empty_folders: 0,
    })
  })

  it("leaves a renamed note's own link to another note as written when only its letter case differs", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Folder/Real.md", "# Real\n")
    await writeFixture("Old.md", "See [[real]].\n")

    const result = await moveNote({ oldPath: "Old.md", newPath: "New.md" })

    expect(await readNote("New.md")).toBe("See [[real]].\n")
    expect(result).toEqual({
      moved_to: "New.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("rewrites a canvas text card's link so it keeps its note", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    const canvasWithCard = (text: string): string => {
      const card = { id: "1", type: "text", text, x: 0, y: 0, width: 250, height: 60 }
      return JSON.stringify({ nodes: [card], edges: [] })
    }
    await writeFixture("m/real.md", "# Linked\n")
    await writeFixture("z/q/real.md", "# Moved\n")
    await writeFixture("p/board.canvas", canvasWithCard("[[real]]"))

    const result = await moveNote({
      oldPath: "z/q/real.md",
      newPath: "p/x/q/real.md",
      linksNamingDestination: [{ source: "p/board.canvas", rawTarget: "real" }],
    })

    expect(JSON.parse(await readNote("p/board.canvas"))).toEqual(
      JSON.parse(canvasWithCard("[[m/real]]")),
    )
    expect(result).toEqual({
      moved_to: "p/x/q/real.md",
      links_updated: 1,
      updated_notes: ["p/board.canvas"],
      pruned_empty_folders: 0,
    })
  })

  it.each([
    {
      label: "alone in its note",
      written: "See [[photo]].\n",
      expected: "See [[photo]].\n",
      updatedNotes: [],
    },
    {
      label: "beside a link to the moved note",
      written: "See [[photo]] and [[Draft|the draft]].\n",
      expected: "See [[photo]] and [[photo|the draft]].\n",
      updatedNotes: ["p/s.md"],
    },
  ])(
    "leaves a link to a file without its extension to the note that takes its name: $label",
    async ({ written, expected, updatedNotes }) => {
      const { writeFixture, writeBytes, moveNote, readNote } = setupVault()
      await writeBytes("a/photo.png", BINARY_BYTES)
      await writeFixture("Draft.md", "# Draft\n")
      await writeFixture("p/s.md", written)

      const result = await moveNote({
        oldPath: "Draft.md",
        newPath: "photo.md",
        linksNamingDestination: [{ source: "p/s.md", rawTarget: "photo" }],
      })

      expect(await readNote("p/s.md")).toBe(expected)
      expect(result).toEqual({
        moved_to: "photo.md",
        links_updated: updatedNotes.length,
        updated_notes: updatedNotes,
        pruned_empty_folders: 0,
      })
    },
  )

  it("rewrites a link to a file without its extension when another file would take it", async () => {
    const { writeFixture, writeBytes, moveFile, readNote } = setupVault()
    await writeBytes("a/pic.png", BINARY_BYTES)
    await writeBytes("z/qq/pic.png", BINARY_BYTES)
    await writeFixture("m/s.md", "See [[pic]].\n")

    const result = await moveFile({
      oldPath: "z/qq/pic.png",
      newPath: "m/pic.png",
      linksNamingDestination: [{ source: "m/s.md", rawTarget: "pic" }],
    })

    expect(await readNote("m/s.md")).toBe("See [[a/pic]].\n")
    expect(result).toEqual({
      moved_to: "m/pic.png",
      links_updated: 1,
      updated_notes: ["m/s.md"],
      pruned_empty_folders: 0,
    })
  })

  it("moves a note onto the path of a note just deleted, whose own link the index still lists", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("x/B.md", "# Other\n")
    await writeFixture("A.md", "# Moved\n")

    const result = await moveNote({
      oldPath: "A.md",
      newPath: "B.md",
      linksNamingDestination: [{ source: "B.md", rawTarget: "B" }],
    })

    expect(await readNote("B.md")).toBe("# Moved\n")
    expect(result).toEqual({
      moved_to: "B.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it.skipIf(runsAsRoot)(
    "aborts with nothing written when a note whose link it would redirect cannot be read",
    async () => {
      const { vault, writeFixture, moveNote, readNote } = setupVault()
      await writeFixture("m/real.md", "# Linked\n")
      await writeFixture("z/q/real.md", "# Moved\n")
      await writeFixture("p/s.md", "[[real]]\n")
      await chmod(join(vault, "p/s.md"), 0o000)

      await expect(
        moveNote({
          oldPath: "z/q/real.md",
          newPath: "p/x/q/real.md",
          linksNamingDestination: [{ source: "p/s.md", rawTarget: "real" }],
        }),
      ).rejects.toThrow(
        new Error('move aborted: could not read backlink source "p/s.md". Nothing was written.'),
      )

      expect(await readNote("z/q/real.md")).toBe("# Moved\n")
    },
  )
})

// The helpers pass no link from the index, so only the move's own scan can find
// these links. Each one writes the name the moved note or file gets.
describe("a link the move would redirect that the index has not read", () => {
  it.each([
    {
      label: "when the moved note keeps its name",
      movedFrom: "z/q/real.md",
      movedTo: "p/x/q/real.md",
      written: "See [[real]].\n",
      expected: "See [[m/real]].\n",
    },
    {
      label: "when the moved note gets the name",
      movedFrom: "z/draft.md",
      movedTo: "p/x/real.md",
      written: "See [[real]].\n",
      expected: "See [[m/real]].\n",
    },
    {
      label: "in another letter case",
      movedFrom: "z/draft.md",
      movedTo: "p/x/real.md",
      written: "See [[REAL|shown]].\n",
      expected: "See [[m/real|shown]].\n",
    },
    {
      label: "in a property",
      movedFrom: "z/draft.md",
      movedTo: "p/x/real.md",
      written: '---\nup: "[[real]]"\n---\nBody.\n',
      expected: '---\nup: "[[m/real]]"\n---\nBody.\n',
    },
    {
      label: "inside a Templater expression",
      movedFrom: "z/draft.md",
      movedTo: "p/x/real.md",
      written: '<% tp.file.include("[[real]]") %>\n',
      expected: '<% tp.file.include("[[m/real]]") %>\n',
    },
  ])("is rewritten $label", async ({ movedFrom, movedTo, written, expected }) => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture("m/real.md", "# Linked\n")
    await writeFixture(movedFrom, "# Moved\n")
    await writeFixture("p/s.md", written)

    const result = await moveNote({ oldPath: movedFrom, newPath: movedTo })

    expect(await readNote("p/s.md")).toBe(expected)
    expect(result).toEqual({
      moved_to: movedTo,
      links_updated: 1,
      updated_notes: ["p/s.md"],
      pruned_empty_folders: 0,
    })
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(FOUND_BY_SCAN, {
      from: movedFrom,
      to: movedTo,
      additionalSources: ["p/s.md"],
      attempt: 0,
    })
  })

  it.each([
    { label: "with its extension", written: "![[pic.png]]\n", expected: "![[m/pic.png]]\n" },
    { label: "without its extension", written: "[[pic]]\n", expected: "[[m/pic]]\n" },
  ])("is rewritten when it names a file $label", async ({ written, expected }) => {
    const { writeFixture, writeBytes, moveFile, readNote } = setupVault()
    await writeBytes("m/pic.png", BINARY_BYTES)
    await writeBytes("z/scan.png", BINARY_BYTES)
    await writeFixture("p/s.md", written)

    const result = await moveFile({ oldPath: "z/scan.png", newPath: "p/x/pic.png" })

    expect(await readNote("p/s.md")).toBe(expected)
    expect(result).toEqual({
      moved_to: "p/x/pic.png",
      links_updated: 1,
      updated_notes: ["p/s.md"],
      pruned_empty_folders: 0,
    })
  })

  // Only a YAML parse shows these names
  it.each([
    {
      label: "with a doubled apostrophe",
      name: "Don't Stop",
      written: "up: '[[Don''t Stop]]'",
      expected: "up: '[[m/Don''t Stop]]'",
    },
    {
      label: "with a hexadecimal escape",
      name: "Caf\u00e9",
      written: 'up: "[[Caf\\xE9]]"',
      expected: 'up: "[[m/Caf\u00e9]]"',
    },
    {
      label: "with an escaped opening bracket and name",
      name: "Caf\u00e9",
      written: 'up: "\\x5B[Caf\\xE9]]"',
      expected: 'up: "[[m/Caf\u00e9]]"',
    },
    {
      label: "with brackets before a folded line",
      name: "Paper [2024] Long Name",
      written: 'up: "[[Paper [2024] Long\n  Name]]"',
      expected: 'up: "[[m/Paper [2024] Long Name]]"',
      advisories: [
        'Links to "x/Paper [2024] Long Name.md" may not work, because Obsidian uses "[" and "]" in link syntax; a name without them avoids that.',
      ],
    },
    {
      label: "folded over two lines",
      name: "A Long Name",
      written: 'up: "[[A Long\n  Name]]"',
      expected: 'up: "[[m/A Long Name]]"',
    },
    {
      label: "with a CRLF fold",
      name: "A Long Name",
      written: 'up: "[[A Long\r\n  Name]]"',
      expected: 'up: "[[m/A Long Name]]"',
    },
  ])("is rewritten in a property $label", async ({ name, written, expected, advisories }) => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture(`m/${name}.md`, "# Linked\n")
    await writeFixture("z/draft.md", "# Moved\n")
    await writeFixture("p/s.md", `---\n${written}\n---\nBody.\n`)

    const result = await moveNote({ oldPath: "z/draft.md", newPath: `p/x/${name}.md` })

    expect(await readNote("p/s.md")).toBe(`---\n${expected}\n---\nBody.\n`)
    expect(result).toEqual({
      moved_to: `p/x/${name}.md`,
      links_updated: 1,
      updated_notes: ["p/s.md"],
      pruned_empty_folders: 0,
      ...(advisories && { advisories }),
    })
  })

  it.each([
    { label: "known to the index", backlinkSources: ["p/s.md"] },
    { label: "missing from the index", backlinkSources: [] },
  ])(
    "leaves a lone carriage return inside a property target when its source is $label",
    async ({ backlinkSources }) => {
      const { writeFixture, moveNote, readNote, noteExists } = setupVault()
      const written = '---\nup: "[[A Long\r  Name]]"\n---\nBody.\n'
      await writeFixture("m/A Long Name.md", "# Linked\n")
      await writeFixture("z/draft.md", "# Moved\n")
      await writeFixture("p/s.md", written)

      const result = await moveNote({
        oldPath: "z/draft.md",
        newPath: "p/x/A Long Name.md",
        backlinkSources,
      })

      expect(await readNote("p/s.md")).toBe(written)
      expect(await readNote("p/x/A Long Name.md")).toBe("# Moved\n")
      expect(await noteExists("z/draft.md")).toBe(false)
      expect(result).toEqual({
        moved_to: "p/x/A Long Name.md",
        links_updated: 0,
        updated_notes: [],
        pruned_empty_folders: 0,
      })
    },
  )

  it("is rewritten in a Canvas text card", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("m/real.md", "# Linked\n")
    await writeFixture("z/draft.md", "# Moved\n")
    await writeFixture("p/board.canvas", canvasWithCard("[[real]]"))

    const result = await moveNote({ oldPath: "z/draft.md", newPath: "p/x/real.md" })

    expect(await readNote("p/board.canvas")).toBe(canvasWithCard("[[m/real]]"))
    expect(result).toEqual({
      moved_to: "p/x/real.md",
      links_updated: 1,
      updated_notes: ["p/board.canvas"],
      pruned_empty_folders: 0,
    })
  })

  it("stops the move when its note cannot be saved with the link rewritten", async () => {
    const { writeFixture, moveNote, noteExists, readNote } = setupVault()
    // The save drops one of the two BOMs, so the --- lines would open the note
    // with a block the server cannot keep.
    const twoBoms = String.fromCharCode(0xfeff).repeat(2)
    const linkingNote = `${twoBoms}---\ntitle: [unclosed\n---\nSee [[real]].\n`
    await writeFixture("m/real.md", "# Linked\n")
    await writeFixture("z/draft.md", "# Moved\n")
    await writeFixture("p/s.md", linkingNote)

    await expect(moveNote({ oldPath: "z/draft.md", newPath: "p/x/real.md" })).rejects.toThrow(
      new UnkeepableOpeningBlockError(
        'move aborted: could not rewrite backlink source "p/s.md": the note would open with a properties block the server cannot keep: properties block is not valid YAML at line 2, column 17: Flow sequence in block collection must be sufficiently indented and end with a ]. Nothing was written.',
      ),
    )

    expect(await noteExists("p/x/real.md")).toBe(false)
    expect(await readNote("p/s.md")).toBe(linkingNote)
  })

  it.each([
    { label: "a note that has the name only in its text", written: "The real one.\n" },
    { label: "a link by a path that still reaches its note", written: "See [[m/real]].\n" },
  ])("does not count $label", async ({ written }) => {
    const { writeFixture, moveNote, readNote, logger } = setupVault()
    await writeFixture("m/real.md", "# Linked\n")
    await writeFixture("z/draft.md", "# Moved\n")
    await writeFixture("p/s.md", written)

    const result = await moveNote({ oldPath: "z/draft.md", newPath: "p/x/real.md" })

    expect(await readNote("p/s.md")).toBe(written)
    expect(result).toEqual({
      moved_to: "p/x/real.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(vi.mocked(logger.info)).not.toHaveBeenCalledWith(FOUND_BY_SCAN, expect.anything())
  })

  it(
    "is rewritten in every note of a vault with linear CPU growth",
    () => {
      const moverUrl = new URL("../mover.ts", import.meta.url).href
      const loggerUrl = new URL("../../../logger.ts", import.meta.url).href
      const timingUrl = new URL(
        "../../obsidian-markdown/__tests__/helpers/linear-timing.ts",
        import.meta.url,
      ).href
      const output = runScriptInChild(String.raw`
      import assert from "node:assert/strict";
      import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      import { mover } from ${JSON.stringify(moverUrl)};
      import { logger } from ${JSON.stringify(loggerUrl)};
      import { assertLinearGrowth } from ${JSON.stringify(timingUrl)};
      const rootPath = await mkdtemp(join(tmpdir(), "move-redirect-scan-"));
      const sizes = [125, 1000];
      const samples = sizes.map(() => []);
      try {
        for (let round = 0; round < 4; round += 1) {
          for (const [index, size] of sizes.entries()) {
            const vaultPath = join(rootPath, round + "-" + size);
            const linkingPaths = Array.from({ length: size }, (_, number) => "p/s" + number + ".md");
            for (const folder of ["m", "p", "z"]) await mkdir(join(vaultPath, folder), { recursive: true });
            await writeFile(join(vaultPath, "m/real.md"), "linked");
            await writeFile(join(vaultPath, "z/draft.md"), "moved");
            for (const path of linkingPaths) await writeFile(join(vaultPath, path), "See [[real]].\n");
            const started = process.threadCpuUsage();
            const result = await mover.moveNote({
              vaultPath, oldPath: "z/draft.md", newPath: "p/x/real.md",
              protectedPaths: [], backlinkSources: [], linksNamingDestination: [],
              allNotePaths: ["m/real.md", "z/draft.md", ...linkingPaths], allAssetPaths: [],
              pruneEmptyFolders: false, windowsBindMount: false,
              syncClient: { kind: "unknown" },
            }, logger);
            const cpu = process.threadCpuUsage(started);
            // The first round warms the code up
            if (round > 0) samples[index].push((cpu.user + cpu.system) / 1000);
            assert.deepEqual(result, {
              moved_to: "p/x/real.md", links_updated: size,
              updated_notes: linkingPaths.toSorted(), pruned_empty_folders: 0,
            });
            for (const path of linkingPaths) {
              assert.equal(await readFile(join(vaultPath, path), "utf8"), "See [[m/real]].\n");
            }
          }
        }
        const medians = samples.map(values => values.toSorted((a, b) => a - b)[1]);
        assertLinearGrowth({ label: "move redirect scan", sizes, medians, floorMs: 10 });
        process.stdout.write("passed");
      } finally {
        await rm(rootPath, { recursive: true, force: true });
      }
    `)

      expect(output).toBe("passed")
    },
    CHILD_DEADLINE_MS,
  )
})

describe("a rename that adds or removes a file's last extension", () => {
  it("does not count a link whose text already is its replacement", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("m/x.md", "# X\n")
    await writeFixture("s.md", "[[x.MD]]\n")

    const result = await moveNote({ oldPath: "m/x.md", newPath: "n/x.MD.md" })

    expect(await readNote("s.md")).toBe("[[x.MD]]\n")
    expect(result).toEqual({
      moved_to: "n/x.MD.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it.each([
    {
      label: "photo.jpg to photo.jpg.webp",
      oldPath: "a/photo.jpg",
      newPath: "a/photo.jpg.webp",
      written: "![[photo.jpg]] and [x](a/photo.jpg)\n",
      expected: "![[photo.jpg.webp]] and [x](a/photo.jpg.webp)\n",
    },
    {
      label: "LICENSE to LICENSE.txt",
      oldPath: "LICENSE",
      newPath: "LICENSE.txt",
      written: "[[LICENSE]] and [x](LICENSE)\n",
      expected: "[[LICENSE.txt]] and [x](LICENSE.txt)\n",
    },
    {
      label: "photo.jpg.webp to photo.jpg",
      oldPath: "a/photo.jpg.webp",
      newPath: "a/photo.jpg",
      written: "![[photo.jpg.webp]] and [x](a/photo.jpg.webp)\n",
      expected: "![[photo.jpg]] and [x](a/photo.jpg)\n",
    },
  ])(
    "rewrites the links that write the whole name: $label",
    async ({ oldPath, newPath, written, expected }) => {
      const { writeFixture, writeBytes, moveFile, readNote } = setupVault()
      await writeBytes(oldPath, BINARY_BYTES)
      await writeFixture("s.md", written)

      const result = await moveFile({ oldPath, newPath })

      expect(await readNote("s.md")).toBe(expected)
      expect(result).toEqual({
        moved_to: newPath,
        links_updated: 2,
        updated_notes: ["s.md"],
        pruned_empty_folders: 0,
      })
    },
  )
})

describe("links that write where their path starts", () => {
  // Obsidian reads a link that holds ":" as a URL unless it starts with "./"
  // or "../". Here the steps end at the vault root, and the note is found in
  // another folder.
  it("keeps the ../ of a markdown link whose note is not where its steps lead", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("m/real.md", "# a:b\n")
    await writeFixture("p/s.md", "[x](../real.md#a:b) and [y](../real.md#ab)\n")

    const result = await moveNote({
      oldPath: "m/real.md",
      newPath: "m/other.md",
      backlinkSources: ["p/s.md"],
    })

    expect(await readNote("p/s.md")).toBe("[x](../m/other.md#a:b) and [y](../m/other.md#ab)\n")
    expect(result).toEqual({
      moved_to: "m/other.md",
      links_updated: 2,
      updated_notes: ["p/s.md"],
      pruned_empty_folders: 0,
    })
  })

  it.each([
    {
      label: "a path from the vault root",
      source: "A/Hub.md",
      written: "[[/folder/Old]] and [x](/folder/Old.md)\n",
      expected: "[[folder/New]] and [x](folder/New.md)\n",
      linksUpdated: 2,
    },
    {
      label: "a ../ path into another folder",
      source: "A/Hub.md",
      written: "[[../folder/Old]]\n",
      expected: "[[../folder/New]]\n",
      linksUpdated: 1,
    },
    {
      label: "a ../ path past the vault root",
      source: "A/Hub.md",
      written: "[[../../folder/Old]]\n",
      expected: "[[New]]\n",
      linksUpdated: 1,
    },
  ])("follow a rename: $label", async ({ source, written, expected, linksUpdated }) => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("folder/Old.md", "# Old\n")
    await writeFixture(source, written)

    const result = await moveNote({ oldPath: "folder/Old.md", newPath: "folder/New.md" })

    expect(await readNote(source)).toBe(expected)
    expect(result).toEqual({
      moved_to: "folder/New.md",
      links_updated: linksUpdated,
      updated_notes: [source],
      pruned_empty_folders: 0,
    })
  })

  it("stay as written on a folder move when only the name after their steps reached the note", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("m/real.md", "# Real\n")
    await writeFixture("A/Hub.md", "[[../real]] and [[../../real]]\n")

    const result = await moveNote({ oldPath: "m/real.md", newPath: "k/real.md" })

    expect(await readNote("A/Hub.md")).toBe("[[../real]] and [[../../real]]\n")
    expect(result).toEqual({
      moved_to: "k/real.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("are rewritten in the moved note when their steps now climb past the vault root", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("B.md", "# B\n")
    await writeFixture("A/note.md", "[x](../B.md)\n")

    const result = await moveNote({ oldPath: "A/note.md", newPath: "note.md" })

    // The resolver still reaches B.md from ../B.md, by its name.
    expect(await readNote("note.md")).toBe("[x](./B.md)\n")
    expect(result).toEqual({
      moved_to: "note.md",
      links_updated: 1,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })

  it("follow a note into another folder when their steps end at the vault root", async () => {
    const { writeFixture, moveNote, readNote } = setupVault()
    await writeFixture("Old.md", "# Old\n")
    await writeFixture("Hub.md", "[x](./Old.md)\n")
    await writeFixture("A/Hub.md", "[x](../Old.md) and [[Old]]\n")

    const result = await moveNote({ oldPath: "Old.md", newPath: "Archive/Old.md" })

    // Every link would still reach the note by its name, but the first two name
    // a path that no longer holds it.
    expect(await readNote("Hub.md")).toBe("[x](./Archive/Old.md)\n")
    expect(await readNote("A/Hub.md")).toBe("[x](../Archive/Old.md) and [[Old]]\n")
    expect(result).toEqual({
      moved_to: "Archive/Old.md",
      links_updated: 2,
      updated_notes: ["A/Hub.md", "Hub.md"],
      pruned_empty_folders: 0,
    })
  })
})

describe("moveFile — accented names", () => {
  it("leaves a link that writes the new name with its extension in the other accent form", async () => {
    const { writeFixture, moveFile, readNote } = setupVault()
    await writeFixture("Data/X.\u00e9", "data\n")
    await writeFixture("Hub.md", "Old [[X.\u00e9]], new [[x.e\u0301]].\n")

    const result = await moveFile({
      oldPath: "Data/X.\u00e9",
      newPath: "Files/x.\u00e9",
      backlinkSources: ["Hub.md"],
    })

    expect(await readNote("Hub.md")).toBe("Old [[x.\u00e9]], new [[x.e\u0301]].\n")
    expect(result).toEqual({
      moved_to: "Files/x.\u00e9",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it("keeps an extension the link writes in the other accent form", async () => {
    const { writeFixture, moveFile, readNote } = setupVault()
    await writeFixture("x.e\u0301", "data\n")
    // [f](y) would reach this note, so only the link with its extension works.
    await writeFixture("y.md", "# Y\n")
    await writeFixture("Hub.md", "[f](x.\u00e9)\n")

    const result = await moveFile({ oldPath: "x.e\u0301", newPath: "y.\u00e9" })

    expect(await readNote("Hub.md")).toBe("[f](y.%C3%A9)\n")
    expect(result).toEqual({
      moved_to: "y.\u00e9",
      links_updated: 1,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it.each([
    { label: "another letter case", oldPath: "\u00c9clair.png", written: "\u00e9clair" },
    { label: "a decomposed spelling", oldPath: "\u00c9clair.png", written: "E\u0301clair" },
    { label: "a composed spelling", oldPath: "E\u0301clair.png", written: "\u00c9clair" },
    { label: "capitals ending in a sigma", oldPath: "ΣΧΕΔΙΑ/ΧΑΡΤΗΣ.png", written: "ΣΧΕΔΙΑ/ΧΑΡΤΗΣ" },
  ])("rewrites links in $label of the file's name", async ({ oldPath, written }) => {
    const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
    await writeBytes(oldPath, BINARY_BYTES)
    await writeFixture("Hub.md", `![[${written}.png]] and [[${written}]]\n`)

    const result = await moveFile({ oldPath, newPath: "Cake.png", backlinkSources: [] })

    expect(await readNote("Hub.md")).toBe("![[Cake.png]] and [[Cake]]\n")
    expect(result).toEqual({
      moved_to: "Cake.png",
      links_updated: 2,
      updated_notes: ["Hub.md"],
      pruned_empty_folders: 0,
    })
  })

  it.each([
    { label: "decomposed", newName: "\u00c9clair.png", writtenNewName: "E\u0301clair.png" },
    { label: "composed", newName: "E\u0301clair.png", writtenNewName: "\u00c9clair.png" },
  ])(
    "leaves a link that already writes the new name in $label form",
    async ({ newName, writtenNewName }) => {
      const { writeBytes, writeFixture, moveFile, readNote } = setupVault()
      await writeBytes("Sweets/\u00e9clair.png", BINARY_BYTES)
      await writeFixture("Hub.md", `Old ![[\u00e9clair.png]], new ![[${writtenNewName}]].\n`)

      const result = await moveFile({
        oldPath: "Sweets/\u00e9clair.png",
        newPath: `Cakes/${newName}`,
        backlinkSources: ["Hub.md"],
      })

      expect(await readNote("Hub.md")).toBe(`Old ![[${newName}]], new ![[${writtenNewName}]].\n`)
      expect(result).toEqual({
        moved_to: `Cakes/${newName}`,
        links_updated: 1,
        updated_notes: ["Hub.md"],
        pruned_empty_folders: 0,
      })
    },
  )
})

describe("moveFile — refusals", () => {
  it.each([
    {
      label: "a lowercase .md source",
      notePath: "owned.md",
      oldPath: "owned.md",
      newPath: "moved.png",
      quoted: "owned.md",
    },
    {
      label: "an uppercase .MD source",
      notePath: "Owned.MD",
      oldPath: "Owned.MD",
      newPath: "moved.png",
      quoted: "Owned.MD",
    },
    {
      label: "a source whose trailing backslash canonicalizes away",
      notePath: "owned.md",
      oldPath: "owned.md\\",
      newPath: "moved.png",
      quoted: "owned.md\\",
    },
    {
      label: "a .md destination",
      notePath: "owned.md",
      oldPath: "photo.png",
      newPath: "note.md",
      quoted: "note.md",
    },
    {
      label: "a .MD destination",
      notePath: "owned.md",
      oldPath: "photo.png",
      newPath: "Note.MD",
      quoted: "Note.MD",
    },
  ])(
    "refuses $label as a markdown note and moves nothing",
    async ({ notePath, oldPath, newPath, quoted }) => {
      const { writeBytes, writeFixture, readNote, moveFile, noteExists } = setupVault()
      await writeFixture(notePath, "# Owned\n")
      await writeBytes("photo.png", BINARY_BYTES)

      await expect(moveFile({ oldPath, newPath })).rejects.toThrow(
        new Error(`not a file: "${quoted}" is a markdown note`),
      )
      expect(await readNote(notePath)).toBe("# Owned\n")
      expect(await noteExists("photo.png")).toBe(true)
      expect(await noteExists(newPath)).toBe(false)
    },
  )

  it.each([
    { label: "a dot", newPath: "board.canvas." },
    { label: "a space", newPath: "board.canvas " },
  ])("refuses to add $label to a file's name on a disk that drops it", async ({ newPath }) => {
    // FAT32 drops the dots and spaces at the end of a name, so newPath opens the
    // file itself there; the stub plays that disk
    const { vault, writeFixture, moveFile, readNote } = setupVault()
    await writeFixture("board.canvas", "{}")
    await writeFixture("Hub.md", "[[board.canvas]]\n")
    stubLstatAliases(new Map([[join(vault, newPath), join(vault, "board.canvas")]]))

    await expect(
      moveFile({ oldPath: "board.canvas", newPath, backlinkSources: ["Hub.md"] }),
    ).rejects.toThrow(
      new Error(
        `ENOENT: "${newPath}" is stored as "board.canvas"; use the spelling a listing returns`,
      ),
    )
    expect((await readdir(vault)).toSorted()).toEqual(["Hub.md", "board.canvas"])
    expect(await readNote("Hub.md")).toBe("[[board.canvas]]\n")
  })

  it("changes the letter case of a name that ends in a dot on a disk that ignores letter case", async () => {
    const { vault, writeFixture, moveFile, readNote } = setupVault()
    await writeFixture("Board v1.", "{}")
    stubLstatAliases(new Map([[join(vault, "BOARD v1."), join(vault, "Board v1.")]]))
    stubRenameWait()

    const result = await moveFile({ oldPath: "Board v1.", newPath: "BOARD v1." })

    expect(result).toEqual({
      moved_to: "BOARD v1.",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect((await readdir(vault)).toSorted()).toEqual([".vault-cortex-tmp", "BOARD v1."])
    expect(await readNote("BOARD v1.")).toBe("{}")
  })

  it("refuses a destination name some device would store as a note", async () => {
    const { writeBytes, moveFile, noteExists } = setupVault()
    await writeBytes("photo.png", BINARY_BYTES)

    await expect(moveFile({ oldPath: "photo.png", newPath: "notes/x.md." })).rejects.toThrow(
      new Error(
        'EINVAL: "notes/x.md." would be saved as a note on some devices; name the file without .md',
      ),
    )
    expect(await noteExists("photo.png")).toBe(true)
  })

  it("refuses a source under a protected folder", async () => {
    const { writeBytes, moveFile, noteExists } = setupVault()
    await writeBytes("About Me/avatar.png", BINARY_BYTES)

    await expect(
      moveFile({ oldPath: "About Me/avatar.png", newPath: "avatar.png" }),
    ).rejects.toThrow(new Error('cannot move protected path "About Me/avatar.png"'))
    expect(await noteExists("About Me/avatar.png")).toBe(true)
  })

  it("refuses a destination under a protected folder", async () => {
    const { writeBytes, moveFile, noteExists } = setupVault()
    await writeBytes("avatar.png", BINARY_BYTES)

    await expect(
      moveFile({ oldPath: "avatar.png", newPath: "Daily Notes/avatar.png" }),
    ).rejects.toThrow(new Error('cannot move into protected path "Daily Notes/avatar.png"'))
    expect(await noteExists("avatar.png")).toBe(true)
  })

  it("refuses a hidden destination", async () => {
    const { writeBytes, moveFile, noteExists } = setupVault()
    await writeBytes("avatar.png", BINARY_BYTES)

    await expect(
      moveFile({ oldPath: "avatar.png", newPath: ".obsidian/avatar.png" }),
    ).rejects.toThrow(
      new Error('hidden path blocked: ".obsidian/avatar.png" targets a hidden file or folder'),
    )
    expect(await noteExists("avatar.png")).toBe(true)
  })

  it("refuses an existing destination and keeps both files", async () => {
    const { writeBytes, readBytes, moveFile } = setupVault()
    await writeBytes("a.png", BINARY_BYTES)
    await writeBytes("b.png", Buffer.from("other"))

    await expect(moveFile({ oldPath: "a.png", newPath: "b.png" })).rejects.toThrow(
      new Error('destination exists: "b.png"'),
    )
    expect(await readBytes("a.png")).toEqual(BINARY_BYTES)
    expect((await readBytes("b.png")).toString()).toBe("other")
  })

  it("refuses a move onto the same path", async () => {
    const { writeBytes, moveFile } = setupVault()
    await writeBytes("a.png", BINARY_BYTES)

    await expect(moveFile({ oldPath: "a.png", newPath: "./a.png" })).rejects.toThrow(
      new Error("source and destination are the same path"),
    )
  })

  it("reports a missing source as a file not found", async () => {
    const { moveFile } = setupVault()

    await expect(moveFile({ oldPath: "missing.png", newPath: "moved.png" })).rejects.toThrow(
      new Error('file not found: "missing.png"'),
    )
  })

  it("reports a folder as a file not found and leaves it in place", async () => {
    const { vault, writeBytes, moveFile, folderExists } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)

    await expect(moveFile({ oldPath: "assets", newPath: "pictures" })).rejects.toThrow(
      new Error('file not found: "assets"'),
    )
    expect(await folderExists("assets")).toBe(true)
    expect(await readdir(join(vault, "assets"))).toEqual(["photo.png"])
  })

  it("refuses a source spelling stored under another name beyond the case fold", async () => {
    const { vault, writeBytes, moveFile, noteExists } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    stubLstatAliases(new Map([[join(vault, "alias-of-assets"), join(vault, "assets")]]))

    await expect(
      moveFile({ oldPath: "alias-of-assets/photo.png", newPath: "pictures/photo.png" }),
    ).rejects.toThrow(
      new Error(
        'ENOENT: "alias-of-assets/photo.png" is stored as "assets/photo.png"; use the spelling a listing returns',
      ),
    )
    expect(await noteExists("assets/photo.png")).toBe(true)
    expect(await noteExists("pictures/photo.png")).toBe(false)
  })

  it("reports a missing source under an aliased folder as a file not found", async () => {
    const { vault, writeBytes, moveFile, noteExists } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    stubLstatAliases(new Map([[join(vault, "alias-of-assets"), join(vault, "assets")]]))

    await expect(
      moveFile({ oldPath: "alias-of-assets/missing.png", newPath: "pictures/missing.png" }),
    ).rejects.toThrow(new Error('file not found: "alias-of-assets/missing.png"'))
    expect(await noteExists("assets/photo.png")).toBe(true)
    expect(await noteExists("pictures/missing.png")).toBe(false)
  })

  it("refuses a destination folder stored under another spelling beyond the case fold", async () => {
    const { vault, writeBytes, moveFile, noteExists } = setupVault()
    await writeBytes("inbox/photo.png", BINARY_BYTES)
    await writeBytes("assets/other.png", BINARY_BYTES)
    stubLstatAliases(new Map([[join(vault, "alias-of-assets"), join(vault, "assets")]]))

    await expect(
      moveFile({ oldPath: "inbox/photo.png", newPath: "alias-of-assets/photo.png" }),
    ).rejects.toThrow(
      new Error(
        'ENOENT: "alias-of-assets/photo.png" is stored as "assets/photo.png"; use the spelling a listing returns',
      ),
    )
    expect(await noteExists("inbox/photo.png")).toBe(true)
    expect(await noteExists("assets/photo.png")).toBe(false)
  })

  it("refuses a destination folder stored under another letter case", async () => {
    const { vault, writeBytes, moveFile, noteExists } = setupVault()
    await writeBytes("inbox/photo.png", BINARY_BYTES)
    await writeBytes("assets/other.png", BINARY_BYTES)
    stubLstatAliases(new Map([[join(vault, "Assets"), join(vault, "assets")]]))

    await expect(
      moveFile({ oldPath: "inbox/photo.png", newPath: "Assets/photo.png" }),
    ).rejects.toThrow(
      new Error(
        'ENOENT: "Assets/photo.png" is stored as "assets/photo.png"; use the spelling a listing returns',
      ),
    )
    expect(await noteExists("inbox/photo.png")).toBe(true)
    expect(await noteExists("assets/photo.png")).toBe(false)
  })

  it("refuses a source that is an alias of a hidden folder", async () => {
    const { vault, writeBytes, moveFile, noteExists } = setupVault()
    await writeBytes(".trash/secret.png", BINARY_BYTES)
    stubLstatAliases(new Map([[join(vault, "alias-of-trash"), join(vault, ".trash")]]))

    await expect(
      moveFile({ oldPath: "alias-of-trash/secret.png", newPath: "rescued.png" }),
    ).rejects.toThrow(
      new Error('hidden path blocked: "alias-of-trash/secret.png" targets a hidden file or folder'),
    )
    expect(await noteExists(".trash/secret.png")).toBe(true)
    expect(await noteExists("rescued.png")).toBe(false)
  })

  it("refuses a destination that is an alias of a protected folder", async () => {
    const { vault, writeBytes, moveFile, noteExists } = setupVault()
    await writeBytes("avatar.png", BINARY_BYTES)
    await mkdir(join(vault, "About Me"), { recursive: true })
    stubLstatAliases(new Map([[join(vault, "alias-of-about-me"), join(vault, "About Me")]]))

    await expect(
      moveFile({ oldPath: "avatar.png", newPath: "alias-of-about-me/avatar.png" }),
    ).rejects.toThrow(new Error('cannot move into protected path "alias-of-about-me/avatar.png"'))
    expect(await noteExists("avatar.png")).toBe(true)
    expect(await noteExists("About Me/avatar.png")).toBe(false)
  })

  it("refuses a source that is an alias of a note stored without .md", async () => {
    const { vault, writeBytes, writeFixture, moveFile, readNote, noteExists } = setupVault()
    await writeFixture("Plan.md", "# Plan\n")
    await writeBytes("photo.png", BINARY_BYTES)
    stubLstatAliases(new Map([[join(vault, "plan.txt"), join(vault, "Plan.md")]]))

    await expect(moveFile({ oldPath: "plan.txt", newPath: "moved.txt" })).rejects.toThrow(
      new Error('not a file: "plan.txt" is a markdown note'),
    )
    expect(await readNote("Plan.md")).toBe("# Plan\n")
    expect(await noteExists("moved.txt")).toBe(false)
  })

  it("rejects a concurrent write to the moved file while the move is in flight", async () => {
    const { vault, logger, writeBytes } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    const allAssetPaths = await vaultFs.listAssets({ vaultPath: vault }, logger)
    const movePromise = mover.moveFile(
      {
        vaultPath: vault,
        oldPath: "assets/photo.png",
        newPath: "pictures/photo.png",
        protectedPaths: PROTECTED,
        backlinkSources: [],
        linksNamingDestination: [],
        allNotePaths: [],
        allAssetPaths,
        pruneEmptyFolders: false,
        windowsBindMount: false,
        ...LOCAL_IMAGE_INPUTS,
      },
      logger,
    )
    onTestFinished(async () => {
      await Promise.allSettled([movePromise])
    })

    // The lock refuses synchronously, before any operation runs.
    expect(() => withExclusiveFileLock(join(vault, "assets/photo.png"), async () => {})).toThrow(
      new Error("concurrent write in progress"),
    )
    await expect(movePromise).resolves.toEqual({
      moved_to: "pictures/photo.png",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
  })
})

describe("moveFile — failures during the commit", () => {
  it("aborts before any write when the destination cannot be created", async () => {
    const { vault, writeBytes, readBytes, moveFile, noteExists } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    // The destination folder refuses every write: the hard link, then the
    // copy the move falls back to.
    vi.mocked(link).mockImplementation(async () => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
    })
    onTestFinished(() => vi.mocked(link).mockRestore())
    vi.mocked(atomicCopyFileExclusive).mockRejectedValueOnce(
      Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
    )
    onTestFinished(() => vi.mocked(atomicCopyFileExclusive).mockRestore())

    await expect(
      moveFile({ oldPath: "assets/photo.png", newPath: "pictures/photo.png" }),
    ).rejects.toThrow(
      new Error('move aborted: could not write to "pictures/photo.png". Nothing was written.'),
    )
    expect(await readBytes("assets/photo.png")).toEqual(BINARY_BYTES)
    expect(await noteExists("pictures/photo.png")).toBe(false)
    expect(await readdir(join(vault, "pictures"))).toEqual([])
  })

  it.skipIf(runsAsRoot)(
    "aborts after the copy fallback when a read-only destination folder refuses the link",
    async () => {
      const { vault, logger, writeBytes, readBytes, moveFile } = setupVault()
      await writeBytes("assets/photo.png", BINARY_BYTES)
      const destinationFolder = join(vault, "pictures")
      await mkdir(destinationFolder)
      await chmod(destinationFolder, 0o555)
      onTestFinished(() => chmod(destinationFolder, 0o755))

      await expect(
        moveFile({ oldPath: "assets/photo.png", newPath: "pictures/photo.png" }),
      ).rejects.toThrow(
        new Error('move aborted: could not write to "pictures/photo.png". Nothing was written.'),
      )
      expect(await readBytes("assets/photo.png")).toEqual(BINARY_BYTES)
      expect(await readdir(destinationFolder)).toEqual([])
      // The real link fails with EACCES, so the move tries the copy, whose
      // staged temp file the folder refuses too.
      expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1)
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        "could not hard-link the moved file, so it is copied instead",
        {
          path: join(vault, "pictures/photo.png"),
          error: `[Error]: EACCES: permission denied, link '${join(vault, "assets/photo.png")}' -> '${join(vault, "pictures/photo.png")}'`,
        },
      )
    },
  )

  it.skipIf(runsAsRoot)(
    "aborts and leaves nothing at the destination when the source's bytes cannot be read",
    async () => {
      const { vault, writeBytes, readBytes, moveFile } = setupVault()
      await writeBytes("assets/photo.png", BINARY_BYTES)
      await chmod(join(vault, "assets/photo.png"), 0o000)

      // A Windows-drive bind mount copies the bytes; a hard link never opens them.
      await expect(
        moveFile({
          oldPath: "assets/photo.png",
          newPath: "pictures/photo.png",
          windowsBindMount: true,
        }),
      ).rejects.toThrow(
        new Error('move aborted: could not write to "pictures/photo.png". Nothing was written.'),
      )
      expect(await readdir(join(vault, "pictures"))).toEqual([])
      await chmod(join(vault, "assets/photo.png"), 0o600)
      expect(await readBytes("assets/photo.png")).toEqual(BINARY_BYTES)
    },
  )

  it("names the state to finish from when a backlink write fails after the destination exists", async () => {
    const { vault, writeBytes, writeFixture, readBytes, moveFile, readNote } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    await writeFixture("Hub.md", "![[photo.png]]\n")
    const hubFullPath = join(vault, "Hub.md")
    vi.mocked(atomicWriteFile).mockImplementation(async (writeParams, writeLogger) => {
      if (writeParams.filePath === hubFullPath) {
        throw new Error("ENOSPC: no space left")
      }
      const actualVaultFilesystem =
        await vi.importActual<typeof import("../vault-filesystem.js")>("../vault-filesystem.js")
      return actualVaultFilesystem.atomicWriteFile(writeParams, writeLogger)
    })
    onTestFinished(() => vi.mocked(atomicWriteFile).mockRestore())

    await expect(
      moveFile({
        oldPath: "assets/photo.png",
        newPath: "pictures/kyoto.png",
        backlinkSources: ["Hub.md"],
      }),
    ).rejects.toThrow(
      new Error(
        'move incomplete: failed updating "Hub.md" (0/1 sources written). ' +
          'Original not deleted — delete "pictures/kyoto.png", then re-run to finish.',
      ),
    )
    expect(await readBytes("assets/photo.png")).toEqual(BINARY_BYTES)
    expect(await readBytes("pictures/kyoto.png")).toEqual(BINARY_BYTES)
    expect(await readNote("Hub.md")).toBe("![[photo.png]]\n")
  })

  it("names both copies when the original cannot be removed", async () => {
    const { vault, writeBytes, readBytes, moveFile } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    vi.mocked(unlink).mockImplementation(async (path) => {
      if (path === join(vault, "assets/photo.png")) {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
      }
      const actualFsPromises =
        await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
      return actualFsPromises.unlink(path)
    })
    onTestFinished(() => vi.mocked(unlink).mockRestore())

    await expect(
      moveFile({ oldPath: "assets/photo.png", newPath: "pictures/photo.png" }),
    ).rejects.toThrow(
      new Error(
        'move incomplete: "pictures/photo.png" written but could not delete "assets/photo.png". Delete "assets/photo.png" manually to finish.',
      ),
    )
    expect(await readBytes("assets/photo.png")).toEqual(BINARY_BYTES)
    expect(await readBytes("pictures/photo.png")).toEqual(BINARY_BYTES)
  })
})

describe("moveFile — a Windows-drive bind mount's publication window", () => {
  /** Replaces the destination with another writer's bytes right after the
   *  exclusive writer reserves the name, as Obsidian Sync landing the same
   *  path in that instant would. */
  const stubWriterAfterReservation = async (destinationFullPath: string): Promise<void> => {
    const actualFsPromises =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(writeFile).mockImplementation(async (path, data, options) => {
      await actualFsPromises.writeFile(path, data, options)
      const isReservation =
        path === destinationFullPath && typeof options === "object" && options?.flag === "wx"

      if (isReservation) await actualFsPromises.writeFile(path, "intruder")
    })
    onTestFinished(() => vi.mocked(writeFile).mockRestore())
  }

  it("publishes the moved bytes over a writer that replaced the reservation", async () => {
    const { vault, writeBytes, readBytes, moveFile } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    const destinationFullPath = join(vault, "pictures/photo.png")
    await stubWriterAfterReservation(destinationFullPath)
    vi.mocked(writeFile).mockClear()

    await moveFile({
      oldPath: "assets/photo.png",
      newPath: "pictures/photo.png",
      windowsBindMount: true,
    })

    // The stub replaces the destination on exactly this call, so the call
    // shows the other writer's bytes were there before the publication.
    expect(writeFile).toHaveBeenCalledTimes(1)
    expect(writeFile).toHaveBeenCalledWith(destinationFullPath, "", { flag: "wx" })
    expect(await readBytes("pictures/photo.png")).toEqual(BINARY_BYTES)
  })

  it("keeps another writer's file when the rename over the reservation fails", async () => {
    const { vault, writeBytes, readBytes, moveFile, readNote } = setupVault()
    await writeBytes("assets/photo.png", BINARY_BYTES)
    const destinationFullPath = join(vault, "pictures/photo.png")
    await stubWriterAfterReservation(destinationFullPath)
    const actualFsPromises =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(rename).mockImplementation(async (source, destination) => {
      if (destination === destinationFullPath) {
        throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" })
      }
      return actualFsPromises.rename(source, destination)
    })
    onTestFinished(() => vi.mocked(rename).mockRestore())
    vi.mocked(writeFile).mockClear()

    await expect(
      moveFile({
        oldPath: "assets/photo.png",
        newPath: "pictures/photo.png",
        windowsBindMount: true,
      }),
    ).rejects.toThrow(
      new Error('move aborted: could not write to "pictures/photo.png". Nothing was written.'),
    )
    expect(writeFile).toHaveBeenCalledTimes(1)
    expect(writeFile).toHaveBeenCalledWith(destinationFullPath, "", { flag: "wx" })
    expect(await readNote("pictures/photo.png")).toBe("intruder")
    expect(await readBytes("assets/photo.png")).toEqual(BINARY_BYTES)
  })
})

describe("runUnlessSpellingRenameOverlaps", () => {
  const LETTER_CASE_RENAME = { vaultPath: "/vault", oldPath: "Beta.md", newPath: "beta.md" }
  const ORDINARY_MOVE = { vaultPath: "/vault", oldPath: "Solo.md", newPath: "Renamed.md" }

  /** Starts a move that stays running until `finish` is called. */
  const startMove = (paths: typeof ORDINARY_MOVE) => {
    const { promise: moveResult, resolve: resolveMove } = Promise.withResolvers<string>()
    const move = mover.runUnlessSpellingRenameOverlaps(paths, () => moveResult)
    const finish = (): void => resolveMove("moved")
    // The running moves are shared by the whole file, so a failed assertion must
    // not leave this one running
    onTestFinished(finish)
    return { move, finish }
  }

  it.each([
    {
      label: "a move during a letter-case rename",
      running: LETTER_CASE_RENAME,
      later: ORDINARY_MOVE,
    },
    {
      label: "a letter-case rename during a move",
      running: ORDINARY_MOVE,
      later: LETTER_CASE_RENAME,
    },
    {
      label: "a second letter-case rename",
      running: LETTER_CASE_RENAME,
      later: { vaultPath: "/vault", oldPath: "Gamma.md", newPath: "gamma.md" },
    },
    {
      // A Mac's disk holds both names as one file, so the rename waits like one
      // that changes only letter case
      label: "a rename of ß to ss during a move",
      running: ORDINARY_MOVE,
      later: { vaultPath: "/vault", oldPath: "Maße.md", newPath: "Masse.md" },
    },
    {
      label: "a rename that removes a no-break space during a move",
      running: ORDINARY_MOVE,
      later: { vaultPath: "/vault", oldPath: "Team\u00A0plan.md", newPath: "Team plan.md" },
    },
  ])("refuses $label, then runs it once the first has ended", async ({ running, later }) => {
    const { move, finish } = startMove(running)
    const laterMove = vi.fn(async () => "moved later")

    await expect(mover.runUnlessSpellingRenameOverlaps(later, laterMove)).rejects.toThrow(
      new Error("concurrent write in progress"),
    )
    expect(laterMove).not.toHaveBeenCalled()

    finish()
    await expect(move).resolves.toBe("moved")
    await expect(mover.runUnlessSpellingRenameOverlaps(later, laterMove)).resolves.toBe(
      "moved later",
    )
  })

  it.each([
    {
      label: "two ordinary moves",
      running: ORDINARY_MOVE,
      later: { vaultPath: "/vault", oldPath: "Gamma.md", newPath: "Delta.md" },
    },
    {
      label: "a move in another vault",
      running: LETTER_CASE_RENAME,
      later: { ...ORDINARY_MOVE, vaultPath: "/other" },
    },
  ])("lets $label overlap", async ({ running, later }) => {
    const { move, finish } = startMove(running)

    await expect(
      mover.runUnlessSpellingRenameOverlaps(later, async () => "moved meanwhile"),
    ).resolves.toBe("moved meanwhile")

    finish()
    await expect(move).resolves.toBe("moved")
  })

  it("lets other moves run after a letter-case rename fails", async () => {
    const failedRename = mover.runUnlessSpellingRenameOverlaps(LETTER_CASE_RENAME, async () => {
      throw new Error("the rename failed")
    })
    await expect(failedRename).rejects.toThrow(new Error("the rename failed"))

    await expect(
      mover.runUnlessSpellingRenameOverlaps(ORDINARY_MOVE, async () => "moved"),
    ).resolves.toBe("moved")
  })
})

describe("moveFile — empty-folder prune", () => {
  it("removes the emptied source folder on request and reports it", async () => {
    const { writeBytes, moveFile, folderExists } = setupVault()
    await writeBytes("Inbox/photo.png", BINARY_BYTES)

    const result = await moveFile({
      oldPath: "Inbox/photo.png",
      newPath: "pictures/photo.png",
      pruneEmptyFolders: true,
    })

    expect(await folderExists("Inbox")).toBe(false)
    expect(result).toEqual({
      moved_to: "pictures/photo.png",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 1,
    })
  })
})
