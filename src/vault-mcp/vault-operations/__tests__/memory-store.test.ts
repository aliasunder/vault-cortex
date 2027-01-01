import { execFileSync } from "node:child_process"
import { describe, it, expect, beforeEach, afterEach, vi, onTestFinished } from "vitest"
import {
  chmod,
  lstat,
  mkdtemp,
  rm,
  writeFile,
  mkdir,
  readFile,
  readdir,
  symlink,
} from "node:fs/promises"
import {
  CHILD_DEADLINE_MS,
  runScriptInChild,
} from "../../../__tests__/helpers/run-script-in-child.js"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { parseNote, UnkeepableOpeningBlockError } from "../../obsidian-markdown/frontmatter.js"
import { createMemoryStore as createRecordedMemoryStore } from "../memory-store.js"
import { createTestHistory } from "../version-history/__tests__/helpers/create-test-history.js"
import { createMemoryStore } from "./helpers/writes-with-test-defaults.js"
import { logger } from "../../../logger.js"
import { runsAsRoot } from "../../../__tests__/runs-as-root.js"
import { tempDiskIgnoresLetterCase } from "../../../__tests__/helpers/temp-disk-ignores-letter-case.js"
import { colonNameMessage } from "../../../__tests__/helpers/new-name-messages.js"
import { stubLstatAliases } from "./helpers/stub-entry-identity.js"
vi.mock("node:fs/promises", { spy: true })

const createBlockedMemoryReads = async (vaultPath: string) => {
  const memoryDir = "Bounded"
  await mkdir(join(vaultPath, memoryDir))
  const files = Array.from({ length: 17 }, (_unused, index) => {
    const name = `Entry-${index.toString().padStart(2, "0")}`
    return { name, content: index === 16 ? "" : `# ${name}` }
  })
  const fileNames = files.map((file) => file.name)
  const fileContents = files.map((file) => file.content)
  await Promise.all(
    files.map((file) => {
      return writeFile(join(vaultPath, memoryDir, `${file.name}.md`), file.content)
    }),
  )
  const contentByPath = new Map(
    files.map((file) => {
      return [join(vaultPath, memoryDir, `${file.name}.md`), file.content] as const
    }),
  )
  const firstBatchStarted = Promise.withResolvers<undefined>()
  const releaseReads = Promise.withResolvers<undefined>()
  const startedReads: string[] = []
  onTestFinished(() => {
    releaseReads.resolve(undefined)
    vi.mocked(readFile).mockRestore()
  })
  vi.mocked(readFile).mockImplementation(async (filePath) => {
    const content = contentByPath.get(String(filePath))

    if (content === undefined) throw new Error("unexpected memory fixture path")
    startedReads.push(String(filePath))
    if (startedReads.length === 16) firstBatchStarted.resolve(undefined)
    await releaseReads.promise
    return content
  })
  return {
    store: createMemoryStore({ memoryDir }),
    fileNames,
    fileContents,
    firstBatchStarted: firstBatchStarted.promise,
    releaseReads,
  }
}

const {
  getMemory,
  getMemoryEntries,
  updateMemory,
  listMemoryFiles,
  listMemoryFileNames,
  deleteMemory,
} = createMemoryStore({ memoryDir: "About Me" })

let vault: string

const PRINCIPLES_MD = `---
title: "Principles — About Me"
type: profile
tags:
  - about-me
  - principles
created: 2026-04-22T20:51:21-04:00
related:
  - "[[People/Alex Rivera|Alex Rivera]]"
---

# Principles

> [!info] Scope of this file
> **Contains:** Values, decision heuristics, non-negotiables.
> **Convention:** Append newest first; never overwrite dated entries.

## Decision heuristics (newest first)
- **2026-05-06**: Secrets invisible at every layer
- **2026-05-05**: Least-privilege for AI agents

## Working style (newest first)
- **2026-05-04**: Single-purpose files

## Empty section (newest first)
`

const OPINIONS_MD = `---
title: "Opinions — About Me"
type: profile
tags:
  - about-me
  - opinions
created: 2026-04-22T22:04:32-04:00
---

# Opinions

## AI tooling & memory (newest first)
- **2026-05-07**: **Research current docs before configuring.** AI agents should consult docs
- **2026-05-04**: **Clean breaks over placeholders.** Remove all references

## Code patterns (newest first)
- **2026-05-07**: **.reduce() over filter/map chains.** Single reduce pass
`

/** A fixture as a read returns it: the properties block dropped and the
 *  surrounding blank lines trimmed. */
const bodyWithoutProperties = (fileContent: string): string => {
  return fileContent.slice(fileContent.indexOf("\n---\n") + "\n---\n".length).trim()
}

/** A memory file name whose first visible character is a dot, so it is hidden
 *  though its first character is not one. Built from the code point so no
 *  invisible literal hides in the source. */
const HIDDEN_NAME_AFTER_INVISIBLE_CHARACTER = `${String.fromCodePoint(0xfeff)}.Secret.md`

/** The all-files read of the two fixtures, in alphabetical order. */
const ALL_FILES_READ = [
  bodyWithoutProperties(OPINIONS_MD),
  bodyWithoutProperties(PRINCIPLES_MD),
].join("\n\n---\n\n")

const DECISION_HEURISTICS_BODY =
  "- **2026-05-06**: Secrets invisible at every layer\n- **2026-05-05**: Least-privilege for AI agents"

/** A vault whose Notes memory file holds `content`. */
const createNotesVault = async (
  content: string,
): Promise<{ vaultPath: string; readNotes: () => Promise<string> }> => {
  const vaultPath = await mkdtemp(join(tmpdir(), "notes-memory-"))
  onTestFinished(() => rm(vaultPath, { recursive: true }))
  const filePath = join(vaultPath, "About Me", "Notes.md")
  await mkdir(join(vaultPath, "About Me"))
  await writeFile(filePath, content, "utf8")
  return { vaultPath, readNotes: () => readFile(filePath, "utf8") }
}

beforeEach(async () => {
  vault = await mkdtemp(join(tmpdir(), "memory-test-"))
  await mkdir(join(vault, "About Me"), { recursive: true })
  await writeFile(join(vault, "About Me/Principles.md"), PRINCIPLES_MD, "utf8")
  await writeFile(join(vault, "About Me/Opinions.md"), OPINIONS_MD, "utf8")
})

afterEach(async () => {
  await rm(vault, { recursive: true })
})

describe("getMemory", () => {
  it.each([
    { label: "listing", file: undefined, message: 'cannot list memory folder "About Me"' },
    { label: "single file", file: "State", message: 'cannot read memory file "About Me/State.md"' },
  ])("refuses a memory $label through a link to a containing folder", async ({ file, message }) => {
    const root = await mkdtemp(join(tmpdir(), "memory-containing-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    await mkdir(join(root, "data"))
    await writeFile(join(root, "State.md"), "ordinary content")
    vi.stubEnv("INDEX_DB_PATH", join(root, "data/index.db"))
    vi.stubEnv("VAULT_PATH", vault)
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    await rm(join(vault, "About Me"), { recursive: true })
    await symlink(root, join(vault, "About Me"))
    const reading = file
      ? getMemory({ vaultPath: vault, file }, logger)
      : listMemoryFiles({ vaultPath: vault }, logger)

    await expect(reading).rejects.toThrow(new Error(message))
  })

  it("refuses a memory file that links to the data folder with the memory read error", async () => {
    const data = await mkdtemp(join(tmpdir(), "memory-data-"))
    onTestFinished(() => rm(data, { recursive: true, force: true }))
    vi.stubEnv("INDEX_DB_PATH", join(data, "index.db"))
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    await writeFile(join(data, "state.md"), "server state")
    await symlink(join(data, "state.md"), join(vault, "About Me", "State.md"))
    await expect(getMemory({ vaultPath: vault, file: "State" }, logger)).rejects.toThrow(
      new Error('cannot read memory file "About Me/State.md"'),
    )
  })

  it.each([{ operation: "all" }, { operation: "outlines" }])(
    "rechecks a queued memory link before the $operation read",
    async ({ operation }) => {
      const blocked = await createBlockedMemoryReads(vault)
      const data = await mkdtemp(join(tmpdir(), "queued-memory-data-"))
      onTestFinished(() => rm(data, { recursive: true, force: true }))
      vi.stubEnv("INDEX_DB_PATH", join(data, "index.db"))
      vi.stubEnv("VAULT_PATH", vault)
      onTestFinished(() => {
        vi.unstubAllEnvs()
      })
      await writeFile(join(data, "state.md"), "server state")
      const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
      const reading =
        operation === "all"
          ? blocked.store.getMemory({ vaultPath: vault }, logger)
          : blocked.store.listMemoryFiles({ vaultPath: vault }, logger)
      const refused = expect(reading).rejects.toThrow(
        new Error('cannot read memory file "Bounded/Entry-16.md"'),
      )
      await blocked.firstBatchStarted
      await rm(join(vault, "Bounded", "Entry-16.md"))
      await symlink(join(data, "state.md"), join(vault, "Bounded", "Entry-16.md"))
      vi.mocked(readFile).mockImplementation(actualFs.readFile)
      blocked.releaseReads.resolve(undefined)
      await refused
    },
  )

  it("refuses a memory folder that links to the data folder with the memory listing error", async () => {
    const data = await mkdtemp(join(tmpdir(), "memory-folder-data-"))
    onTestFinished(() => rm(data, { recursive: true, force: true }))
    vi.stubEnv("INDEX_DB_PATH", join(data, "index.db"))
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    await writeFile(join(data, "State.md"), "server state")
    await rm(join(vault, "About Me"), { recursive: true })
    await symlink(data, join(vault, "About Me"))
    await expect(getMemory({ vaultPath: vault }, logger)).rejects.toThrow(
      new Error('cannot list memory folder "About Me"'),
    )
  })

  it("bounds simultaneous all-file reads and retains every file in order", async () => {
    const fixture = await createBlockedMemoryReads(vault)
    const reading = fixture.store.getMemory({ vaultPath: vault }, logger)
    onTestFinished(async () => {
      fixture.releaseReads.resolve(undefined)
      await reading
    })
    await fixture.firstBatchStarted
    expect(readFile).toHaveBeenCalledTimes(16)
    fixture.releaseReads.resolve(undefined)
    expect(await reading).toBe(fixture.fileContents.join("\n\n---\n\n"))
    expect(readFile).toHaveBeenCalledTimes(17)
  })

  // A pre-existing hidden file on disk (created outside the server) must not
  // leak through the concatenate-all read — the enumeration filter, not just
  // the explicit-name rejection, is what excludes it.
  it("excludes pre-existing hidden memory files from the all-files read", async () => {
    await writeFile(
      join(vault, "About Me", ".secret.md"),
      "# Hidden\n\nleaked-fixture-content\n",
      "utf8",
    )
    await writeFile(
      join(vault, "About Me", HIDDEN_NAME_AFTER_INVISIBLE_CHARACTER),
      "# Hidden\n\nleaked-fixture-content\n",
      "utf8",
    )
    const result = await getMemory({ vaultPath: vault }, logger)
    // The read returns the two visible files and nothing else, so it ran and
    // left the hidden files out.
    expect(result).toBe(ALL_FILES_READ)
  })

  it("leaves a file whose name ends in .md twice out of the all-files read", async () => {
    const withoutDoubledName = await getMemory({ vaultPath: vault }, logger)
    await writeFile(join(vault, "About Me", "Opinions.MD.md"), "# Doubled\n", "utf8")
    expect(await getMemory({ vaultPath: vault }, logger)).toBe(withoutDoubledName)
  })

  it("skips a folder whose name ends in .md in the all-files read", async () => {
    const withoutFolder = await getMemory({ vaultPath: vault }, logger)
    await mkdir(join(vault, "About Me", "Archive.md"), { recursive: true })
    expect(await getMemory({ vaultPath: vault }, logger)).toBe(withoutFolder)
  })

  it("skips a dangling symlink in the all-files read", async () => {
    const withoutSymlink = await getMemory({ vaultPath: vault }, logger)
    await symlink(join(vault, "missing-target.md"), join(vault, "About Me", "Old Setup.md"))
    expect(await getMemory({ vaultPath: vault }, logger)).toBe(withoutSymlink)
  })

  it.skipIf(runsAsRoot)(
    "rejects an unreadable memory file with a vault-relative message in the all-files read",
    async () => {
      // afterEach deletes the vault, which removes a mode-000 file inside it, so
      // the permissions need no restore.
      await chmod(join(vault, "About Me", "Opinions.md"), 0o000)
      await expect(getMemory({ vaultPath: vault }, logger)).rejects.toThrow(
        new Error('cannot read memory file "About Me/Opinions.md"'),
      )
    },
  )

  it("concatenates all memory files when no file specified", async () => {
    const result = await getMemory({ vaultPath: vault }, logger)
    expect(result).toBe(ALL_FILES_READ)
  })

  it("returns files in alphabetical order", async () => {
    const result = await getMemory({ vaultPath: vault }, logger)
    const memoryTitles = result.split("\n").filter((line) => line.startsWith("# "))
    expect(memoryTitles).toEqual(["# Opinions", "# Principles"])
  })

  it("returns a single file without frontmatter", async () => {
    const result = await getMemory({ vaultPath: vault, file: "Principles" }, logger)
    expect(result).toBe(bodyWithoutProperties(PRINCIPLES_MD))
  })

  it("returns a specific section body", async () => {
    const result = await getMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
      },
      logger,
    )
    expect(result).toBe(DECISION_HEURISTICS_BODY)
  })

  it("section matching is case-insensitive", async () => {
    const result = await getMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "decision heuristics (newest first)",
      },
      logger,
    )
    expect(result).toBe(DECISION_HEURISTICS_BODY)
  })

  it("resolves a section addressed by its short name (no suffix)", async () => {
    const result = await getMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Working style",
      },
      logger,
    )
    expect(result).toBe("- **2026-05-04**: Single-purpose files")
  })

  it("returns empty string for section with no entries", async () => {
    const result = await getMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Empty section (newest first)",
      },
      logger,
    )
    expect(result).toBe("")
  })

  it("throws on non-existent file", async () => {
    await expect(getMemory({ vaultPath: vault, file: "Nonexistent" }, logger)).rejects.toThrow(
      new Error('memory file not found: "About Me/Nonexistent.md"'),
    )
  })

  it("reports a folder named like the file as not found, never the server's path", async () => {
    await mkdir(join(vault, "About Me", "Archive.md"), { recursive: true })
    await expect(getMemory({ vaultPath: vault, file: "Archive" }, logger)).rejects.toThrow(
      new Error('memory file not found: "About Me/Archive.md"'),
    )
  })

  it.skipIf(runsAsRoot)(
    "rejects an unreadable memory file with a vault-relative message in the named read and logs the raw error",
    async () => {
      const lockedFile = join(vault, "About Me", "Opinions.md")
      // afterEach deletes the vault, which removes a mode-000 file inside it, so
      // the permissions need no restore.
      await chmod(lockedFile, 0o000)
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
      onTestFinished(() => warnSpy.mockRestore())

      await expect(getMemory({ vaultPath: vault, file: "Opinions" }, logger)).rejects.toThrow(
        new Error('cannot read memory file "About Me/Opinions.md"'),
      )
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith("cannot read memory file", {
        file: "Opinions.md",
        error: `[Error]: EACCES: permission denied, open '${lockedFile}'`,
      })
    },
  )

  it("throws on non-existent section", async () => {
    await expect(
      getMemory(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Nonexistent section",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'section not found: "Nonexistent section" in About Me/Principles.md. Available sections: Decision heuristics (newest first), Working style (newest first), Empty section (newest first)',
      ),
    )
  })

  it("returns empty string when About Me directory does not exist", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "empty-vault-"))
    onTestFinished(() => rm(emptyVault, { recursive: true }))
    const result = await getMemory({ vaultPath: emptyVault }, logger)
    expect(result).toBe("")
  })

  // A memory file is a bare name, never a path — a separator would let
  // "../.." read notes outside the memory directory (or the vault).
  it("rejects a file name containing path separators instead of reading outside the memory directory", async () => {
    // A real note one level above About Me/ — the guard, not a missing
    // file, must be what rejects the read.
    await writeFile(join(vault, "Outside.md"), "# Outside\n", "utf8")
    await expect(getMemory({ vaultPath: vault, file: "../Outside" }, logger)).rejects.toThrow(
      new Error('memory file must be a bare name without path separators: "../Outside"'),
    )
  })

  // A dot-prefixed name would create a file hidden from Obsidian, listings,
  // and the index — memory paths bypass resolveSafePath's hidden-path guard,
  // so the name gate is the only defense.
  it("rejects a dot-prefixed file name instead of reading a hidden file", async () => {
    // A real hidden memory file on disk — the guard, not a missing file,
    // must be what rejects the read.
    await writeFile(join(vault, "About Me", ".secret.md"), "# Hidden\n", "utf8")
    await expect(getMemory({ vaultPath: vault, file: ".secret" }, logger)).rejects.toThrow(
      new Error('memory file must not start with a dot: ".secret" would be a hidden file'),
    )
  })

  // The store adds .md itself, so "Opinions.md" names "Opinions.md.md". A real
  // file of that name on disk makes the name check, not a missing file, the
  // only possible rejection.
  it.each([
    { label: "lowercase", file: "Opinions.md" },
    { label: "uppercase", file: "Opinions.MD" },
  ])("rejects a file name ending in .md ($label) even when that file exists", async ({ file }) => {
    await writeFile(join(vault, "About Me", `${file}.md`), "## Notes (newest first)\n", "utf8")

    await expect(getMemory({ vaultPath: vault, file }, logger)).rejects.toThrow(
      new Error(`memory file must be named without .md: "${file}"`),
    )
  })
})

describe("updateMemory", () => {
  // Guards the dot-prefix rejection through the WRITE surface — a refactor of
  // updateMemory's file access that bypassed memoryFilePath would silently
  // start creating hidden files while the getMemory test stayed green.
  it("rejects a dot-prefixed file name instead of creating a hidden file", async () => {
    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: ".secret",
          section: "Notes (newest first)",
          entry: "hidden entry",
          date: "2026-05-08",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error('memory file must not start with a dot: ".secret" would be a hidden file'),
    )
    expect((await readdir(join(vault, "About Me"))).toSorted()).toEqual([
      "Opinions.md",
      "Principles.md",
    ])
  })

  it("rejects a file name whose first visible character is a dot instead of creating a file", async () => {
    const file = `${String.fromCodePoint(0xfeff)}.Secret`

    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file,
          section: "Notes (newest first)",
          entry: "hidden entry",
          date: "2026-05-08",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(`memory file must not start with a dot: "${file}" would be a hidden file`),
    )
    expect((await readdir(join(vault, "About Me"))).toSorted()).toEqual([
      "Opinions.md",
      "Principles.md",
    ])
  })

  it.each([
    { label: "lowercase", file: "Opinions.md" },
    { label: "uppercase", file: "Opinions.MD" },
  ])("rejects a file name ending in .md ($label) and writes nothing", async ({ file }) => {
    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file,
          section: "Notes (newest first)",
          entry: "never written",
          date: "2026-05-08",
        },
        logger,
      ),
    ).rejects.toThrow(new Error(`memory file must be named without .md: "${file}"`))
    expect((await readdir(join(vault, "About Me"))).toSorted()).toEqual([
      "Opinions.md",
      "Principles.md",
    ])
    expect(await readFile(join(vault, "About Me/Opinions.md"), "utf8")).toBe(OPINIONS_MD)
  })

  it("inserts entry at top of section by default", async () => {
    await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
        entry: "new entry text",
        date: "2026-05-08",
      },
      logger,
    )
    const result = await getMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
      },
      logger,
    )
    expect(result).toBe(`- **2026-05-08**: new entry text\n${DECISION_HEURISTICS_BODY}`)
  })

  it("keeps a last line that holds only a carriage return", async () => {
    await writeFile(
      join(vault, "About Me/CrTail.md"),
      "## Notes (newest first)\n- **2026-05-01**: old entry\n\r",
      "utf8",
    )
    await updateMemory(
      {
        vaultPath: vault,
        file: "CrTail",
        section: "Notes (newest first)",
        entry: "new entry",
        date: "2026-05-08",
      },
      logger,
    )

    expect(await readFile(join(vault, "About Me/CrTail.md"), "utf8")).toBe(
      "## Notes (newest first)\n- **2026-05-08**: new entry\n- **2026-05-01**: old entry\n\n",
    )
  })

  it("inserts entry at bottom when position is 'bottom'", async () => {
    await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
        entry: "bottom entry",
        date: "2026-04-01",
        position: "bottom",
      },
      logger,
    )
    const result = await getMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
      },
      logger,
    )
    const lines = result.split("\n").filter((line) => line.startsWith("- "))
    expect(lines.at(-1)).toBe("- **2026-04-01**: bottom entry")
  })

  it("inserts bottom entry after the last entry's continuation lines", async () => {
    const multiLineFixture = `---
title: MultiBottom
type: profile
created: 2026-01-01T00:00:00-05:00
---

# MultiBottom

## Notes (newest first)
- **2026-06-15**: First entry
  continuation line one
  continuation line two
`
    await writeFile(join(vault, "About Me/MultiBottom.md"), multiLineFixture, "utf8")

    await updateMemory(
      {
        vaultPath: vault,
        file: "MultiBottom",
        section: "Notes",
        entry: "Bottom entry",
        date: "2026-06-14",
        position: "bottom",
      },
      logger,
    )

    const section = await getMemory(
      { vaultPath: vault, file: "MultiBottom", section: "Notes" },
      logger,
    )

    // The bottom entry must land after the continuation lines, not between
    // the bullet and its continuations. A trailing blank line from the
    // section body is expected (bodyEndLine includes it).
    expect(section).toBe(
      [
        "- **2026-06-15**: First entry",
        "  continuation line one",
        "  continuation line two",
        "",
        "- **2026-06-14**: Bottom entry",
      ].join("\n"),
    )
  })

  it("inserts entry into empty section", async () => {
    await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Empty section (newest first)",
        entry: "first entry",
        date: "2026-05-08",
      },
      logger,
    )
    const result = await getMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Empty section (newest first)",
      },
      logger,
    )
    expect(result).toBe("- **2026-05-08**: first entry")
  })

  it("preserves frontmatter round-trip", async () => {
    await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
        entry: "new entry",
        date: "2026-05-08",
      },
      logger,
    )
    // The block goes back as written: the quoted title and the local-offset
    // created stamp are never re-serialized
    expect(await readFile(join(vault, "About Me/Principles.md"), "utf8")).toBe(
      PRINCIPLES_MD.replace(
        "## Decision heuristics (newest first)\n",
        "## Decision heuristics (newest first)\n- **2026-05-08**: new entry\n",
      ),
    )
  })

  it("uses today's date when no date option provided", async () => {
    vi.useFakeTimers()
    vi.setSystemTime("2026-07-15T14:00:00")
    try {
      await updateMemory(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Working style (newest first)",
          entry: "today entry",
        },
        logger,
      )
      const result = await getMemory(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Working style (newest first)",
        },
        logger,
      )
      expect(result).toBe("- **2026-07-15**: today entry\n- **2026-05-04**: Single-purpose files")
    } finally {
      vi.useRealTimers()
    }
  })

  it("case-insensitive section matching", async () => {
    await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "WORKING STYLE (NEWEST FIRST)",
        entry: "case test",
        date: "2026-05-08",
      },
      logger,
    )
    const result = await getMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Working style (newest first)",
      },
      logger,
    )
    expect(result).toBe("- **2026-05-08**: case test\n- **2026-05-04**: Single-purpose files")
  })

  it("auto-creates file when it does not exist", async () => {
    await updateMemory(
      {
        vaultPath: vault,
        file: "Ghost",
        section: "New section",
        entry: "first entry",
        date: "2026-05-15",
      },
      logger,
    )
    const result = await getMemory(
      {
        vaultPath: vault,
        file: "Ghost",
        section: "New section (newest first)",
      },
      logger,
    )
    expect(result).toBe("- **2026-05-15**: first entry")
  })

  it.skipIf(runsAsRoot)(
    "rejects an unreadable memory file with a vault-relative message",
    async () => {
      // afterEach deletes the vault, which removes a mode-000 file inside it, so
      // the permissions need no restore.
      await chmod(join(vault, "About Me", "Opinions.md"), 0o000)
      await expect(
        updateMemory(
          {
            vaultPath: vault,
            file: "Opinions",
            section: "Code patterns",
            entry: "never written",
            date: "2026-05-15",
          },
          logger,
        ),
      ).rejects.toThrow(new Error('cannot read memory file "About Me/Opinions.md"'))
    },
  )

  it("leaves a symlink to a folder in place when it has the memory file's name", async () => {
    await mkdir(join(vault, "linked-folder"))
    const linkPath = join(vault, "About Me", "Archive.md")
    await symlink(join(vault, "linked-folder"), linkPath)

    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: "Archive",
          section: "Notes",
          entry: "never written",
          date: "2026-05-15",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error('cannot write memory file "About Me/Archive.md": that path is not a file'),
    )
    const linkStats = await lstat(linkPath)
    expect(linkStats.isSymbolicLink()).toBe(true)
  })

  it("wraps the memory folder's mkdir failure with the folder's vault-relative path", async () => {
    // The folder is server configuration, so a file at its path is the vault
    // owner's to move; the raw EEXIST from mkdir would read as the caller's path
    const memoryFolder = join(vault, "About Me")
    await rm(memoryFolder, { recursive: true })
    await writeFile(memoryFolder, "not a folder")
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: "Archive",
          section: "Notes",
          entry: "never written",
          date: "2026-05-15",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error('cannot create memory folder "About Me"', {
        cause: Object.assign(new Error(`EEXIST: file already exists, mkdir '${memoryFolder}'`), {
          errno: -17,
          code: "EEXIST",
          syscall: "mkdir",
          path: memoryFolder,
        }),
      }),
    )
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith("cannot create memory folder", {
      folder: "About Me",
      error: `[Error]: EEXIST: file already exists, mkdir '${memoryFolder}'`,
    })
  })

  it("wraps the mkdir failure when the memory folder is a symlink that points nowhere", async () => {
    // mkdir reports ENOENT here, and a retry cannot fix a broken link, so the
    // failure is the vault owner's like a file at the folder's path
    const memoryFolder = join(vault, "About Me")
    await rm(memoryFolder, { recursive: true })
    await symlink(join(vault, "missing-folder"), memoryFolder)
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: "Archive",
          section: "Notes",
          entry: "never written",
          date: "2026-05-15",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error('cannot create memory folder "About Me"', {
        cause: Object.assign(
          new Error(`ENOENT: no such file or directory, mkdir '${memoryFolder}'`),
          { errno: -2, code: "ENOENT", syscall: "mkdir", path: memoryFolder },
        ),
      }),
    )
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith("cannot create memory folder", {
      folder: "About Me",
      error: `[Error]: ENOENT: no such file or directory, mkdir '${memoryFolder}'`,
    })
  })

  it("wraps the mkdir failure when a file sits where a parent of the memory folder belongs", async () => {
    // mkdir reports ENOTDIR, not EEXIST, when the file is a parent of the
    // folder it creates
    const nestedStore = createMemoryStore({ memoryDir: "Meta/About Me" })
    const memoryFolder = join(vault, "Meta", "About Me")
    await writeFile(join(vault, "Meta"), "not a folder")
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    await expect(
      nestedStore.updateMemory(
        {
          vaultPath: vault,
          file: "Archive",
          section: "Notes",
          entry: "never written",
          date: "2026-05-15",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error('cannot create memory folder "Meta/About Me"', {
        cause: Object.assign(new Error(`ENOTDIR: not a directory, mkdir '${memoryFolder}'`), {
          errno: -20,
          code: "ENOTDIR",
          syscall: "mkdir",
          path: memoryFolder,
        }),
      }),
    )
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith("cannot create memory folder", {
      folder: "Meta/About Me",
      error: `[Error]: ENOTDIR: not a directory, mkdir '${memoryFolder}'`,
    })
  })

  it.skipIf(runsAsRoot)(
    "lets a permission failure creating the memory folder through with its code",
    async () => {
      // Only a file or broken symlink in the folder's way is wrapped; a
      // permission failure keeps Node's coded error so the tool boundary can
      // name its remedy
      const readOnlyVault = await mkdtemp(join(tmpdir(), "read-only-vault-"))
      const memoryFolder = join(readOnlyVault, "About Me")
      onTestFinished(() => rm(readOnlyVault, { recursive: true }))
      await chmod(readOnlyVault, 0o500)
      // Registered after the removal so that it runs first, which makes the
      // vault writable again before it is removed.
      onTestFinished(() => chmod(readOnlyVault, 0o700))
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
      onTestFinished(() => warnSpy.mockRestore())

      await expect(
        updateMemory(
          {
            vaultPath: readOnlyVault,
            file: "Archive",
            section: "Notes",
            entry: "never written",
            date: "2026-05-15",
          },
          logger,
        ),
      ).rejects.toThrow(
        Object.assign(new Error(`EACCES: permission denied, mkdir '${memoryFolder}'`), {
          errno: -13,
          code: "EACCES",
          syscall: "mkdir",
          path: memoryFolder,
        }),
      )
      expect(warnSpy).not.toHaveBeenCalled()
    },
  )

  it("rejects a folder named like the memory file with a vault-relative message", async () => {
    await mkdir(join(vault, "About Me", "Archive.md"))
    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: "Archive",
          section: "Notes",
          entry: "never written",
          date: "2026-05-15",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error('cannot write memory file "About Me/Archive.md": that path is not a file'),
    )
  })

  it("auto-creates section in existing file", async () => {
    await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Brand new section",
        entry: "section entry",
        date: "2026-05-15",
      },
      logger,
    )
    const result = await getMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Brand new section (newest first)",
      },
      logger,
    )
    expect(result).toBe("- **2026-05-15**: section entry")
  })

  it("drops a new section name's trailing spaces, so the name without them appends to it", async () => {
    await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Spaced  ",
        entry: "first entry",
        date: "2026-05-15",
      },
      logger,
    )
    await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Spaced",
        entry: "second entry",
        date: "2026-05-16",
      },
      logger,
    )

    expect(await readFile(join(vault, "About Me/Principles.md"), "utf8")).toBe(
      `${PRINCIPLES_MD}\n## Spaced (newest first)\n- **2026-05-16**: second entry\n- **2026-05-15**: first entry\n`,
    )
  })

  it("appends to an existing section by its short name without duplicating it", async () => {
    await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Working style",
        entry: "short-name entry",
        date: "2026-05-09",
      },
      logger,
    )
    const principlesContent = await readFile(join(vault, "About Me/Principles.md"), "utf8")
    // The entry lands in the existing section — no second "## Working style …"
    // heading is appended at EOF (the duplicate-section bug).
    expect(principlesContent).toBe(
      PRINCIPLES_MD.replace(
        "## Working style (newest first)\n",
        "## Working style (newest first)\n- **2026-05-09**: short-name entry\n",
      ),
    )

    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    const principles = outlines.find((outline) => outline.file === "Principles")

    expect(principles?.headings).toEqual([
      { level: 1, text: "Principles" },
      { level: 2, text: "Decision heuristics (newest first)", entry_count: 2 },
      { level: 2, text: "Working style (newest first)", entry_count: 2 },
      { level: 2, text: "Empty section (newest first)", entry_count: 0 },
    ])
  })
})

describe("updateMemory idempotency", () => {
  it("returns 'unchanged' and writes nothing when the exact entry already exists in the section", async () => {
    const firstOutcome = await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
        entry: "retry-safe entry",
        date: "2026-07-02",
      },
      logger,
    )
    expect(firstOutcome).toBe("appended")
    const contentAfterFirstCall = await readFile(join(vault, "About Me/Principles.md"), "utf8")

    const secondOutcome = await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
        entry: "retry-safe entry",
        date: "2026-07-02",
      },
      logger,
    )
    expect(secondOutcome).toBe("unchanged")

    // The file is byte-identical to the state after the first call — the
    // retry neither duplicated the entry nor touched anything else.
    const contentAfterSecondCall = await readFile(join(vault, "About Me/Principles.md"), "utf8")
    expect(contentAfterSecondCall).toBe(contentAfterFirstCall)
    const bulletOccurrenceCount =
      contentAfterSecondCall.split("- **2026-07-02**: retry-safe entry").length - 1
    expect(bulletOccurrenceCount).toBe(1)
  })

  it("treats an entry already present from a hand edit as unchanged", async () => {
    // Duplicates the fixture line that exists in PRINCIPLES_MD verbatim.
    const outcome = await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
        entry: "Secrets invisible at every layer",
        date: "2026-05-06",
      },
      logger,
    )
    expect(outcome).toBe("unchanged")
    // The no-op left the file byte-identical to the fixture — the entry was
    // neither duplicated nor was anything else touched.
    const fileContent = await readFile(join(vault, "About Me/Principles.md"), "utf8")
    expect(fileContent).toBe(PRINCIPLES_MD)
  })

  it("ignores a dated-bullet-looking line inside a code fence when computing insertion offsets", async () => {
    const fencedFixture = `---
title: Fenced
type: profile
created: 2026-01-01T00:00:00-05:00
---

# Fenced

## Notes (newest first)
- **2026-06-15**: Entry with a code example
\`\`\`
- **2026-01-01**: This looks like an entry but is inside a fence
\`\`\`
- **2026-06-14**: Earlier entry
`
    await writeFile(join(vault, "About Me/Fenced.md"), fencedFixture, "utf8")

    await updateMemory(
      {
        vaultPath: vault,
        file: "Fenced",
        section: "Notes",
        entry: "New entry appended at top",
        date: "2026-06-16",
      },
      logger,
    )

    const section = await getMemory({ vaultPath: vault, file: "Fenced", section: "Notes" }, logger)

    // The new entry is inserted before the first real entry, not before
    // the column-0 fenced bullet that looks like an entry.
    expect(section).toBe(
      [
        "- **2026-06-16**: New entry appended at top",
        "- **2026-06-15**: Entry with a code example",
        "```",
        "- **2026-01-01**: This looks like an entry but is inside a fence",
        "```",
        "- **2026-06-14**: Earlier entry",
      ].join("\n"),
    )
  })

  it("does not treat a fenced duplicate as an existing entry in the idempotency guard", async () => {
    const fencedDuplicateFixture = `---
title: FencedDup
type: profile
created: 2026-01-01T00:00:00-05:00
---

# FencedDup

## Notes (newest first)
- **2026-06-15**: Real entry
\`\`\`
- **2026-06-10**: Retry-safe entry
\`\`\`
`
    await writeFile(join(vault, "About Me/FencedDup.md"), fencedDuplicateFixture, "utf8")

    const outcome = await updateMemory(
      {
        vaultPath: vault,
        file: "FencedDup",
        section: "Notes",
        entry: "Retry-safe entry",
        date: "2026-06-10",
      },
      logger,
    )

    // The fenced line has the exact same bullet text, but the guard must
    // not treat it as a duplicate — the entry should be appended.
    expect(outcome).toBe("appended")
  })

  // A multiline entry would write a block the line-based duplicate guard
  // (and deleteMemory's exact line match) can never detect — it must be
  // rejected before anything is written.
  it.each([
    { lineBreakKind: "a line feed", entry: "line one\nline two" },
    { lineBreakKind: "a carriage return", entry: "carriage\rreturn" },
  ])(
    "rejects an entry containing $lineBreakKind, which duplicate detection could never see",
    async ({ entry }) => {
      await expect(
        updateMemory(
          {
            vaultPath: vault,
            file: "Principles",
            section: "Decision heuristics (newest first)",
            entry,
            date: "2026-07-02",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          "entry must be a single line: memory entries are single dated bullets — collapse newlines or append multiple entries",
        ),
      )
      // Nothing was written — the file is byte-identical to the fixture.
      const fileContent = await readFile(join(vault, "About Me/Principles.md"), "utf8")
      expect(fileContent).toBe(PRINCIPLES_MD)
    },
  )

  // The date lands inside the same single-line bullet as the entry, so a
  // malformed or newline-bearing date corrupts the format the same way a
  // multiline entry does — it must be rejected before anything is written.
  // "2026-13-40" is shape-valid but calendar-impossible.
  it.each([
    { dateKind: "a non-zero-padded date", date: "2026-7-2" },
    { dateKind: "a timestamp", date: "2026-07-02T10:00:00" },
    { dateKind: "free text with a line break", date: "today\n" },
    { dateKind: "a calendar-impossible date", date: "2026-13-40" },
    { dateKind: "a day past the end of its month", date: "2026-02-30" },
  ])("rejects $dateKind as the entry date", async ({ date }) => {
    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Decision heuristics (newest first)",
          entry: "valid entry",
          date,
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error("date must be a real ISO calendar date (YYYY-MM-DD, e.g. 2026-07-02)"),
    )
    // Nothing was written — the file is byte-identical to the fixture.
    const fileContent = await readFile(join(vault, "About Me/Principles.md"), "utf8")
    expect(fileContent).toBe(PRINCIPLES_MD)
  })

  // A section name with a line break would write a corrupted multi-line
  // "## heading" that findSection could never match again — every retry
  // would append another broken section instead of hitting the duplicate
  // guard, so it must be rejected before anything is written.
  it("rejects a section name containing a line break, which would corrupt the heading", async () => {
    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Decision heuristics\n(newest first)",
          entry: "valid entry",
          date: "2026-07-02",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        "section must be a single line: section names become H2 headings — remove line breaks",
      ),
    )
    // Nothing was written — the file is byte-identical to the fixture.
    const fileContent = await readFile(join(vault, "About Me/Principles.md"), "utf8")
    expect(fileContent).toBe(PRINCIPLES_MD)
  })

  it("rejects an entry containing a control character", async () => {
    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Decision heuristics (newest first)",
          entry: "likes\x00nulls",
          date: "2026-07-02",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        "entry contains a control character (U+0000 at position 5) — control characters other than tab, LF, and CR are not allowed",
      ),
    )
  })

  it("rejects a section name containing a control character", async () => {
    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Bad\x07Section",
          entry: "valid entry",
          date: "2026-07-02",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        "section contains a control character (U+0007 at position 3) — control characters other than tab, LF, and CR are not allowed",
      ),
    )
  })

  // A memory file is a bare name, never a path — a separator would let
  // "../.." escape the memory directory (and the vault) entirely.
  it.each([
    { separatorKind: "a forward slash", file: "../Escaped" },
    { separatorKind: "a backslash", file: "..\\Escaped" },
  ])(
    "rejects a file name containing $separatorKind instead of writing outside the memory directory",
    async ({ file }) => {
      await expect(
        updateMemory(
          {
            vaultPath: vault,
            file,
            section: "Decision heuristics (newest first)",
            entry: "valid entry",
            date: "2026-07-02",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error(`memory file must be a bare name without path separators: "${file}"`),
      )
      // No file escaped the memory directory into the vault root.
      expect(await readdir(vault)).toEqual(["About Me"])
    },
  )

  it("appends when the same text arrives with a different date", async () => {
    await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
        entry: "same text",
        date: "2026-07-01",
      },
      logger,
    )
    const outcome = await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
        entry: "same text",
        date: "2026-07-02",
      },
      logger,
    )
    expect(outcome).toBe("appended")
    const result = await getMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
      },
      logger,
    )
    expect(result).toBe(
      `- **2026-07-02**: same text\n- **2026-07-01**: same text\n${DECISION_HEURISTICS_BODY}`,
    )
  })

  it("appends when the same date arrives with different text", async () => {
    await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
        entry: "first entry of the day",
        date: "2026-07-02",
      },
      logger,
    )
    const outcome = await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
        entry: "second entry of the day",
        date: "2026-07-02",
      },
      logger,
    )
    expect(outcome).toBe("appended")
    const result = await getMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
      },
      logger,
    )
    expect(result).toBe(
      `- **2026-07-02**: second entry of the day\n- **2026-07-02**: first entry of the day\n${DECISION_HEURISTICS_BODY}`,
    )
  })

  it("an identical bullet in a different section does not suppress the append", async () => {
    const firstOutcome = await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
        entry: "cross-section entry",
        date: "2026-07-02",
      },
      logger,
    )
    // The duplicate must actually be on disk before the cross-section call —
    // otherwise the second "appended" proves nothing about section scoping.
    expect(firstOutcome).toBe("appended")
    const outcome = await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Working style (newest first)",
        entry: "cross-section entry",
        date: "2026-07-02",
      },
      logger,
    )
    expect(outcome).toBe("appended")
    const workingStyle = await getMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Working style (newest first)",
      },
      logger,
    )
    expect(workingStyle).toBe(
      "- **2026-07-02**: cross-section entry\n- **2026-05-04**: Single-purpose files",
    )
  })

  // A named section resolves to the first H2 with that text, so the same
  // bullet under a later H2 with the same text is a different entry
  it("an identical bullet under a later H2 with the same text does not suppress the append", async () => {
    await writeFile(
      join(vault, "About Me/Twice.md"),
      "# T\n\n## S (newest first)\n- **2026-01-01**: first section\n\n## S (newest first)\n- **2026-01-02**: repeated\n",
      "utf8",
    )

    const outcome = await updateMemory(
      { vaultPath: vault, file: "Twice", section: "S", entry: "repeated", date: "2026-01-02" },
      logger,
    )

    expect(outcome).toBe("appended")
    expect(await readFile(join(vault, "About Me/Twice.md"), "utf8")).toBe(
      "# T\n\n## S (newest first)\n- **2026-01-02**: repeated\n- **2026-01-01**: first section\n\n## S (newest first)\n- **2026-01-02**: repeated\n",
    )
  })
})

describe("updateMemory auto-creation", () => {
  it("auto-creates directory and file when neither exist", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "no-dir-"))
    onTestFinished(() => rm(emptyVault, { recursive: true }))
    await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Preferences",
        section: "Editor settings",
        entry: "Prefers dark mode",
        date: "2026-05-15",
      },
      logger,
    )
    const result = await getMemory(
      {
        vaultPath: emptyVault,
        file: "Preferences",
        section: "Editor settings (newest first)",
      },
      logger,
    )
    expect(result).toBe("- **2026-05-15**: Prefers dark mode")
  })

  it("auto-created file has correct frontmatter", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "fm-test-"))
    onTestFinished(() => rm(emptyVault, { recursive: true }))
    await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Working Preferences",
        section: "Tools",
        entry: "Uses VS Code",
        date: "2026-05-15",
      },
      logger,
    )
    const raw = await readFile(join(emptyVault, "About Me/Working Preferences.md"), "utf8")
    const parsed = parseNote(raw)
    expect(parsed.data.title).toBe("Working Preferences")
    expect(parsed.data.type).toBe("profile")
    expect(parsed.data.tags).toEqual(["memory", "working-preferences"])
    expect(parsed.data.created).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/)
    // DateTime.now().toISO() stamps an offset-form ISO 8601 string; the
    // serializer must write it unquoted and verbatim — never re-encoded
    // to a Z-suffixed UTC form
    expect(raw).toMatch(/^created: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/m)
  })

  it("seeds a generic scope callout in an auto-created file and reports created-file", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "new-callout-"))
    onTestFinished(() => rm(emptyVault, { recursive: true }))
    const outcome = await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Health",
        section: "Sleep",
        entry: "Aims for 8 hours",
        date: "2026-05-15",
      },
      logger,
    )
    expect(outcome).toBe("created-file")
    const outlines = await listMemoryFiles({ vaultPath: emptyVault }, logger)
    const health = outlines.find((outline) => outline.file === "Health")
    expect(health?.leading_callout?.title).toBe("Scope of this file")
    // Generic form has the convention line and a Contains placeholder, but no per-file Does-NOT-contain.
    expect(health?.leading_callout?.body).toBe(
      "**Contains:** (describe what belongs in this file — and what doesn't)\n**Convention:** append newest first; never overwrite dated entries; ISO dates only.",
    )
  })

  it("reports created-section then appended for subsequent writes", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "outcome-"))
    onTestFinished(() => rm(emptyVault, { recursive: true }))
    const first = await updateMemory(
      { vaultPath: emptyVault, file: "Notes", section: "A", entry: "one" },
      logger,
    )
    const second = await updateMemory(
      { vaultPath: emptyVault, file: "Notes", section: "B", entry: "two" },
      logger,
    )
    const third = await updateMemory(
      { vaultPath: emptyVault, file: "Notes", section: "B", entry: "three" },
      logger,
    )
    expect(first).toBe("created-file")
    expect(second).toBe("created-section")
    expect(third).toBe("appended")
  })

  it("adds a new section above a comment that never closes, where a retry finds it", async () => {
    const commentedVault = await mkdtemp(join(tmpdir(), "unclosed-comment-"))
    onTestFinished(() => rm(commentedVault, { recursive: true }))
    const filePath = join(commentedVault, "About Me", "Notes.md")
    await mkdir(join(commentedVault, "About Me"))
    await writeFile(
      filePath,
      "# Notes\n\n## Kept (newest first)\n- **2026-01-01**: Kept entry\n\n%% draft\n## Hidden\n",
      "utf8",
    )
    const params = {
      vaultPath: commentedVault,
      file: "Notes",
      section: "Added",
      entry: "New entry",
      date: "2026-05-15",
    }

    const firstOutcome = await updateMemory(params, logger)
    const contentAfterFirst = await readFile(filePath, "utf8")
    const entries = await getMemoryEntries({ vaultPath: commentedVault, file: "Notes" }, logger)
    const retryOutcome = await updateMemory(params, logger)

    expect(firstOutcome).toBe("created-section")
    expect(contentAfterFirst).toBe(
      "# Notes\n\n## Kept (newest first)\n- **2026-01-01**: Kept entry\n\n## Added (newest first)\n- **2026-05-15**: New entry\n\n%% draft\n## Hidden\n",
    )
    expect(entries.map(({ section, date }) => ({ section, date }))).toEqual([
      { section: "Kept (newest first)", date: "2026-01-01" },
      { section: "Added (newest first)", date: "2026-05-15" },
    ])
    expect(retryOutcome).toBe("unchanged")
    expect(await readFile(filePath, "utf8")).toBe(contentAfterFirst)
  })

  it("adds a new section right below a list item's open comment, which the heading ends", async () => {
    const commentedVault = await mkdtemp(join(tmpdir(), "open-item-comment-"))
    onTestFinished(() => rm(commentedVault, { recursive: true }))
    const filePath = join(commentedVault, "About Me", "Notes.md")
    await mkdir(join(commentedVault, "About Me"))
    const contentBefore =
      "## Kept (newest first)\n- **2026-01-01**: Kept entry\n  %% private\nwrapped"
    await writeFile(filePath, contentBefore, "utf8")
    const params = {
      vaultPath: commentedVault,
      file: "Notes",
      section: "Added",
      entry: "New entry",
      date: "2026-05-15",
    }

    const firstOutcome = await updateMemory(params, logger)
    const contentAfterFirst = await readFile(filePath, "utf8")
    const entries = await getMemoryEntries({ vaultPath: commentedVault, file: "Notes" }, logger)
    const retryOutcome = await updateMemory(params, logger)

    expect(firstOutcome).toBe("created-section")
    expect(contentAfterFirst).toBe(
      `${contentBefore}\n## Added (newest first)\n- **2026-05-15**: New entry\n`,
    )
    expect(entries.map(({ section, text }) => ({ section, text }))).toEqual([
      {
        section: "Kept (newest first)",
        text: "- **2026-01-01**: Kept entry\n  %% private\nwrapped",
      },
      { section: "Added (newest first)", text: "- **2026-05-15**: New entry" },
    ])
    expect(retryOutcome).toBe("unchanged")
    expect(await readFile(filePath, "utf8")).toBe(contentAfterFirst)
  })

  it("auto-created file has correct H1 and H2 structure", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "structure-"))
    onTestFinished(() => rm(emptyVault, { recursive: true }))
    await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Preferences",
        section: "Editor settings",
        entry: "Dark mode",
        date: "2026-05-15",
      },
      logger,
    )
    // The read drops the properties block, whose created stamp is the clock's.
    const body = await getMemory({ vaultPath: emptyVault, file: "Preferences" }, logger)
    expect(body).toBe(
      [
        "# Preferences",
        "",
        "> [!info] Scope of this file",
        "> **Contains:** (describe what belongs in this file — and what doesn't)",
        "> **Convention:** append newest first; never overwrite dated entries; ISO dates only.",
        "",
        "## Editor settings (newest first)",
        "- **2026-05-15**: Dark mode",
      ].join("\n"),
    )
  })

  it("auto-created section preserves existing file content", async () => {
    await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "New category",
        entry: "appended entry",
        date: "2026-05-15",
      },
      logger,
    )
    expect(await readFile(join(vault, "About Me/Principles.md"), "utf8")).toBe(
      `${PRINCIPLES_MD}\n## New category (newest first)\n- **2026-05-15**: appended entry\n`,
    )
  })

  it("auto-created section entry is readable via getMemory", async () => {
    await updateMemory(
      {
        vaultPath: vault,
        file: "Opinions",
        section: "Design preferences",
        entry: "Minimalist UI",
        date: "2026-05-15",
      },
      logger,
    )
    const result = await getMemory(
      {
        vaultPath: vault,
        file: "Opinions",
        section: "Design preferences (newest first)",
      },
      logger,
    )
    expect(result).toBe("- **2026-05-15**: Minimalist UI")
  })

  it("does not double-append suffix when section already has it", async () => {
    await updateMemory(
      {
        vaultPath: vault,
        file: "Opinions",
        section: "Design preferences (newest first)",
        entry: "Already suffixed",
        date: "2026-05-15",
      },
      logger,
    )
    const raw = await readFile(join(vault, "About Me/Opinions.md"), "utf8")
    expect(raw).toBe(
      `${OPINIONS_MD}\n## Design preferences (newest first)\n- **2026-05-15**: Already suffixed\n`,
    )
  })

  it.skipIf(tempDiskIgnoresLetterCase)(
    "refuses a second spelling of an existing memory file",
    async () => {
      const filesBefore = await readdir(join(vault, "About Me"))

      await expect(
        updateMemory(
          { vaultPath: vault, file: "opinions", section: "Tools", entry: "Uses VS Code" },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          'EEXIST: a device that ignores letter case can\'t keep "About Me/opinions.md" apart from the existing "About Me/Opinions.md"; use that spelling, or a name that differs in more than letter case',
        ),
      )
      expect(await readdir(join(vault, "About Me"))).toEqual(filesBefore)
      expect(await readFile(join(vault, "About Me/Opinions.md"), "utf8")).toBe(OPINIONS_MD)
    },
  )

  it("refuses a new memory file whose name holds a colon", async () => {
    const filesBefore = await readdir(join(vault, "About Me"))

    await expect(
      updateMemory(
        { vaultPath: vault, file: "Q3: goals", section: "Goals", entry: "Ship it" },
        logger,
      ),
    ).rejects.toThrow(new Error(colonNameMessage("Q3: goals.md")))
    expect(await readdir(join(vault, "About Me"))).toEqual(filesBefore)
  })

  it("adds an entry to an existing memory file whose name holds a colon", async () => {
    const filePath = join(vault, "About Me/Q3: goals.md")
    await writeFile(filePath, "# Q3\n\n## Goals (newest first)\n- **2026-01-02**: First\n", "utf8")

    const outcome = await updateMemory(
      {
        vaultPath: vault,
        file: "Q3: goals",
        section: "Goals (newest first)",
        entry: "Second",
        date: "2026-01-03",
      },
      logger,
    )

    expect(outcome).toBe("appended")
    expect(await readFile(filePath, "utf8")).toBe(
      "# Q3\n\n## Goals (newest first)\n- **2026-01-03**: Second\n- **2026-01-02**: First\n",
    )
  })

  it.skipIf(tempDiskIgnoresLetterCase)(
    "refuses to create the memory folder beside another spelling of it",
    async () => {
      const otherVault = await mkdtemp(join(tmpdir(), "folder-case-"))
      onTestFinished(() => rm(otherVault, { recursive: true }))
      await mkdir(join(otherVault, "About me"))

      await expect(
        updateMemory(
          { vaultPath: otherVault, file: "Opinions", section: "Tools", entry: "Uses VS Code" },
          logger,
        ),
      ).rejects.toThrow(
        new Error('cannot create memory folder "About Me": the vault already has "About me"'),
      )
      expect(await readdir(otherVault)).toEqual(["About me"])
    },
  )
})

describe("updateMemory below a code block that is not closed", () => {
  const OPEN_BLOCK = "```js\ncode\n"
  const CLOSED_BLOCK = `${OPEN_BLOCK}\`\`\`\n`
  const NEW_BULLET = "- **2026-05-15**: New entry"

  const placementsBelowBlock: ReadonlyArray<{
    label: string
    buildNotes: (block: string) => string
    section: string
    position?: "bottom"
    outcomeWhenClosed: "appended" | "created-section"
    notesWhenClosed: string
  }> = [
    {
      label: "at the bottom of the section that holds the block",
      buildNotes: (block) => `## Kept (newest first)\n- **2026-01-01**: Kept entry\n${block}`,
      section: "Kept",
      position: "bottom",
      outcomeWhenClosed: "appended",
      notesWhenClosed: `## Kept (newest first)\n- **2026-01-01**: Kept entry\n${CLOSED_BLOCK}\n${NEW_BULLET}\n`,
    },
    {
      label: "in a section that holds the block and no entry",
      buildNotes: (block) => `## Kept (newest first)\n${block}`,
      section: "Kept",
      outcomeWhenClosed: "appended",
      notesWhenClosed: `## Kept (newest first)\n${CLOSED_BLOCK}\n${NEW_BULLET}\n`,
    },
    {
      label: "in a new section",
      buildNotes: (block) => `## Kept (newest first)\n- **2026-01-01**: Kept entry\n${block}`,
      section: "Added",
      outcomeWhenClosed: "created-section",
      notesWhenClosed: `## Kept (newest first)\n- **2026-01-01**: Kept entry\n${CLOSED_BLOCK}\n## Added (newest first)\n${NEW_BULLET}\n`,
    },
    {
      label: "in an existing section below the block",
      buildNotes: (block) => {
        return `## Kept (newest first)\n${block}\n## Later (newest first)\n- **2026-01-02**: Later entry\n`
      },
      section: "Later",
      outcomeWhenClosed: "appended",
      notesWhenClosed: `## Kept (newest first)\n${CLOSED_BLOCK}\n## Later (newest first)\n${NEW_BULLET}\n- **2026-01-02**: Later entry\n`,
    },
  ]

  it.each(placementsBelowBlock)(
    "refuses an entry $label, on a repeat too",
    async ({ buildNotes, section, position }) => {
      const notes = buildNotes(OPEN_BLOCK)
      const { vaultPath, readNotes } = await createNotesVault(notes)
      const params = {
        vaultPath,
        file: "Notes",
        section,
        entry: "New entry",
        date: "2026-05-15",
        ...(position && { position }),
      }
      const refusal = new Error(
        'entry not added: in "About Me/Notes.md" it would be inside a code block that is not closed above it',
      )

      await expect(updateMemory(params, logger)).rejects.toThrow(refusal)
      await expect(updateMemory(params, logger)).rejects.toThrow(refusal)
      expect(await readNotes()).toBe(notes)
    },
  )

  it.each(placementsBelowBlock)(
    "adds an entry $label once the block is closed, and a repeat writes nothing",
    async ({ buildNotes, section, position, outcomeWhenClosed, notesWhenClosed }) => {
      const { vaultPath, readNotes } = await createNotesVault(buildNotes(CLOSED_BLOCK))
      const params = {
        vaultPath,
        file: "Notes",
        section,
        entry: "New entry",
        date: "2026-05-15",
        ...(position && { position }),
      }

      expect(await updateMemory(params, logger)).toBe(outcomeWhenClosed)
      expect(await updateMemory(params, logger)).toBe("unchanged")
      expect(await readNotes()).toBe(notesWhenClosed)
    },
  )

  it("adds an entry above the section's first entry when the block stands below that entry", async () => {
    const { vaultPath, readNotes } = await createNotesVault(
      `## Kept (newest first)\n- **2026-01-01**: Kept entry\n${OPEN_BLOCK}`,
    )
    const params = {
      vaultPath,
      file: "Notes",
      section: "Kept",
      entry: "New entry",
      date: "2026-05-15",
    }

    expect(await updateMemory(params, logger)).toBe("appended")
    expect(await updateMemory(params, logger)).toBe("unchanged")
    expect(await readNotes()).toBe(
      `## Kept (newest first)\n${NEW_BULLET}\n- **2026-01-01**: Kept entry\n${OPEN_BLOCK}`,
    )
  })
})

describe("updateMemory near-duplicate section guard", () => {
  it("rejects an HTML-entity variant of an existing section instead of creating a duplicate", async () => {
    const contentBefore = await readFile(join(vault, "About Me/Opinions.md"), "utf8")
    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: "Opinions",
          section: "AI tooling &amp; memory (newest first)",
          entry: "Entity-mangled section name",
          date: "2026-07-31",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'section not created: "AI tooling &amp; memory (newest first)" is nearly identical to existing section "AI tooling & memory (newest first)". Existing sections: AI tooling & memory (newest first), Code patterns (newest first)',
      ),
    )
    const contentAfter = await readFile(join(vault, "About Me/Opinions.md"), "utf8")
    expect(contentAfter).toBe(contentBefore)
  })

  it("rejects a typo within the edit budget of an existing section", async () => {
    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Working stlye",
          entry: "Typo'd section name",
          date: "2026-07-31",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'section not created: "Working stlye" is nearly identical to existing section "Working style (newest first)". Existing sections: Decision heuristics (newest first), Working style (newest first), Empty section (newest first)',
      ),
    )
  })

  it("rejects a whitespace variant that the strict matcher misses", async () => {
    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Working  style",
          entry: "Double-spaced section name",
          date: "2026-07-31",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'section not created: "Working  style" is nearly identical to existing section "Working style (newest first)". Existing sections: Decision heuristics (newest first), Working style (newest first), Empty section (newest first)',
      ),
    )
  })

  // The near-miss comparison drops the "(newest first)" suffix from both names.
  // The typo keeps the strict matcher from finding the section. If the suffix
  // stayed on the requested name, its extra length would pass the edit budget
  // and a duplicate section would be created.
  it("rejects a typo whose suffix has no space before it as a near miss", async () => {
    const contentBefore = await readFile(join(vault, "About Me/Principles.md"), "utf8")

    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Working stlye(newest first)",
          entry: "Unspaced suffix",
          date: "2026-07-31",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'section not created: "Working stlye(newest first)" is nearly identical to existing section "Working style (newest first)". Existing sections: Decision heuristics (newest first), Working style (newest first), Empty section (newest first)',
      ),
    )
    expect(await readFile(join(vault, "About Me/Principles.md"), "utf8")).toBe(contentBefore)
  })

  // The near-miss comparison strips the "(newest first)" suffix and only then
  // trims, so the extra spaces in front of the suffix fall away. Against a
  // hand-written heading with no suffix, a three-character name has no edit
  // budget: if the trim ran first, the space left behind would make the names
  // differ and a duplicate section would be created.
  it("rejects a short name with extra spaces before its suffix as a near miss", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "suffix-spacing-sections-"))
    onTestFinished(async () => {
      await rm(emptyVault, { recursive: true })
    })
    await mkdir(join(emptyVault, "About Me"))
    const contentBefore = "## Tax\n- **2026-07-30**: Hand-written section\n"
    await writeFile(join(emptyVault, "About Me/Notes.md"), contentBefore, "utf8")

    await expect(
      updateMemory(
        {
          vaultPath: emptyVault,
          file: "Notes",
          section: "Tax   (newest first)",
          entry: "Spaced suffix",
          date: "2026-07-31",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'section not created: "Tax   (newest first)" is nearly identical to existing section "Tax". Existing sections: Tax',
      ),
    )
    expect(await readFile(join(emptyVault, "About Me/Notes.md"), "utf8")).toBe(contentBefore)
  })

  it("still creates a genuinely distinct new section", async () => {
    const outcome = await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Compensation philosophy",
        entry: "Equity matters more than base",
        date: "2026-07-31",
      },
      logger,
    )
    expect(outcome).toBe("created-section")
    const body = await getMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Compensation philosophy (newest first)",
      },
      logger,
    )
    expect(body).toBe("- **2026-07-31**: Equity matters more than base")
  })

  it("allows section names that differ only in digits", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "digit-sections-"))
    onTestFinished(async () => {
      await rm(emptyVault, { recursive: true })
    })
    await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Yearly",
        section: "2025",
        entry: "First year",
        date: "2026-07-31",
      },
      logger,
    )
    const outcome = await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Yearly",
        section: "2026",
        entry: "Second year",
        date: "2026-07-31",
      },
      logger,
    )
    expect(outcome).toBe("created-section")
    const secondYearBody = await getMemory(
      { vaultPath: emptyVault, file: "Yearly", section: "2026" },
      logger,
    )
    expect(secondYearBody).toBe("- **2026-07-31**: Second year")
  })

  it("decodes entities a single round — a double-encoded name is not collapsed to the raw character", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "double-encoded-"))
    onTestFinished(async () => {
      await rm(emptyVault, { recursive: true })
    })
    await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Notes",
        section: "a < b",
        entry: "Literal angle bracket",
        date: "2026-07-31",
      },
      logger,
    )
    // "&amp;lt;" decodes ONE round to the literal "&lt;" — not all the way to
    // "<" — so it is a distinct name, not a near miss of "a < b". A
    // double-unescaping decoder would collapse it to "a < b" and wrongly
    // reject the create.
    const outcome = await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Notes",
        section: "a &amp;lt; b",
        entry: "Double-encoded name stays distinct",
        date: "2026-07-31",
      },
      logger,
    )
    expect(outcome).toBe("created-section")
  })

  it("rejects a one-edit typo of a medium-length section name (one-edit budget tier)", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "medium-sections-"))
    onTestFinished(async () => {
      await rm(emptyVault, { recursive: true })
    })
    await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Notes",
        section: "Goals",
        entry: "Original section",
        date: "2026-07-31",
      },
      logger,
    )
    // "goal" vs "goals" is one edit; the shorter form is 4 characters, which
    // lands in the one-edit budget tier — a rejection.
    await expect(
      updateMemory(
        {
          vaultPath: emptyVault,
          file: "Notes",
          section: "Goal",
          entry: "Dropped-letter typo",
          date: "2026-07-31",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'section not created: "Goal" is nearly identical to existing section "Goals (newest first)". Existing sections: Goals (newest first)',
      ),
    )
  })

  it("allows a one-edit variant of a three-character name (zero-budget tier boundary)", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "three-char-sections-"))
    onTestFinished(async () => {
      await rm(emptyVault, { recursive: true })
    })
    await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Notes",
        section: "Tax",
        entry: "Three-character section",
        date: "2026-07-31",
      },
      logger,
    )
    // "tax" vs "tab" is one edit, but at 3 characters the fuzzy budget is
    // zero — distinct short names are never treated as typos.
    const outcome = await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Notes",
        section: "Tab",
        entry: "Distinct three-character section",
        date: "2026-07-31",
      },
      logger,
    )
    expect(outcome).toBe("created-section")
  })

  it("rejects a one-edit variant of a four-character name (zero-to-one budget boundary)", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "four-char-sections-"))
    onTestFinished(async () => {
      await rm(emptyVault, { recursive: true })
    })
    await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Notes",
        section: "Taxi",
        entry: "Four-character section",
        date: "2026-07-31",
      },
      logger,
    )
    // One character longer than the zero-budget tier: "taxa" vs "taxi" is one
    // edit at 4 characters, which the one-edit budget flags.
    await expect(
      updateMemory(
        {
          vaultPath: emptyVault,
          file: "Notes",
          section: "Taxa",
          entry: "One-edit variant",
          date: "2026-07-31",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'section not created: "Taxa" is nearly identical to existing section "Taxi (newest first)". Existing sections: Taxi (newest first)',
      ),
    )
  })

  it("allows a two-edit variant of a seven-character name (one-edit budget tier ceiling)", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "seven-char-sections-"))
    onTestFinished(async () => {
      await rm(emptyVault, { recursive: true })
    })
    await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Notes",
        section: "Journal",
        entry: "Seven-character section",
        date: "2026-07-31",
      },
      logger,
    )
    // "journla" is a transposition (two edits) of "journal"; at 7 characters
    // the budget is still one edit, so this is treated as a distinct name.
    const outcome = await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Notes",
        section: "Journla",
        entry: "Two-edit variant stays distinct",
        date: "2026-07-31",
      },
      logger,
    )
    expect(outcome).toBe("created-section")
  })

  it("rejects a two-edit variant of an eight-character name (one-to-two budget boundary)", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "eight-char-sections-"))
    onTestFinished(async () => {
      await rm(emptyVault, { recursive: true })
    })
    await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Notes",
        section: "Practice",
        entry: "Eight-character section",
        date: "2026-07-31",
      },
      logger,
    )
    // One character longer than the one-edit tier: "practiec" is a
    // transposition (two edits) of "practice", which the two-edit budget flags.
    await expect(
      updateMemory(
        {
          vaultPath: emptyVault,
          file: "Notes",
          section: "Practiec",
          entry: "Transposition typo",
          date: "2026-07-31",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'section not created: "Practiec" is nearly identical to existing section "Practice (newest first)". Existing sections: Practice (newest first)',
      ),
    )
  })

  it("does not treat short distinct names as typos of each other", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "short-sections-"))
    onTestFinished(async () => {
      await rm(emptyVault, { recursive: true })
    })
    await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Notes",
        section: "QA",
        entry: "Quality assurance note",
        date: "2026-07-31",
      },
      logger,
    )
    const outcome = await updateMemory(
      {
        vaultPath: emptyVault,
        file: "Notes",
        section: "QB",
        entry: "Different short section",
        date: "2026-07-31",
      },
      logger,
    )
    expect(outcome).toBe("created-section")
  })
})

// Every memory section heading carries "(newest first)". A hand-written
// heading without it is unreachable by name, so each section lookup that
// refuses names that heading as the reason, beside the list of sections.
describe("a section heading without the (newest first) suffix", () => {
  const NOTES_WITH_UNSUFFIXED_HEADING =
    "# Notes\n\n## Tax\n- **2026-07-30**: Hand-written section\n\n## Travel (newest first)\n- **2026-07-29**: Window seat\n"
  const MISSING_SUFFIX_SENTENCE =
    'The heading "Tax" has no "(newest first)" suffix, which every memory section heading needs.'
  const SECTION_LIST = "Tax, Travel (newest first)"

  const writeNotesWithUnsuffixedHeading = async (): Promise<string> => {
    const notesPath = join(vault, "About Me/Notes.md")
    await writeFile(notesPath, NOTES_WITH_UNSUFFIXED_HEADING, "utf8")
    return notesPath
  }

  it.each([
    { label: "short name", section: "Tax" },
    { label: "suffixed name", section: "Tax (newest first)" },
    { label: "lowercase name", section: "tax" },
  ])(
    "a section read by its $label names the heading that lacks the suffix",
    async ({ section }) => {
      await writeNotesWithUnsuffixedHeading()

      await expect(getMemory({ vaultPath: vault, file: "Notes", section }, logger)).rejects.toThrow(
        new Error(
          `section not found: "${section}" in About Me/Notes.md. ${MISSING_SUFFIX_SENTENCE} Available sections: ${SECTION_LIST}`,
        ),
      )
    },
  )

  it("an entries read by section names the heading that lacks the suffix", async () => {
    await writeNotesWithUnsuffixedHeading()

    await expect(
      getMemoryEntries({ vaultPath: vault, file: "Notes", section: "Tax" }, logger),
    ).rejects.toThrow(
      new Error(
        `section not found: "Tax" in About Me/Notes.md. ${MISSING_SUFFIX_SENTENCE} Available sections: ${SECTION_LIST}`,
      ),
    )
  })

  it("a delete names the heading that lacks the suffix and leaves the file unchanged", async () => {
    const notesPath = await writeNotesWithUnsuffixedHeading()

    await expect(
      deleteMemory(
        {
          vaultPath: vault,
          file: "Notes",
          section: "Tax",
          date: "2026-07-30",
          entry: "Hand-written section",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        `section not found: "Tax" in About Me/Notes.md. ${MISSING_SUFFIX_SENTENCE} Available sections: ${SECTION_LIST}`,
      ),
    )
    expect(await readFile(notesPath, "utf8")).toBe(NOTES_WITH_UNSUFFIXED_HEADING)
  })

  it("an update names the heading that lacks the suffix and creates no second section", async () => {
    const notesPath = await writeNotesWithUnsuffixedHeading()

    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: "Notes",
          section: "Tax (newest first)",
          entry: "Filed early",
          date: "2026-07-31",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        `section not created: "Tax (newest first)" names an existing section. ${MISSING_SUFFIX_SENTENCE} Existing sections: ${SECTION_LIST}`,
      ),
    )
    expect(await readFile(notesPath, "utf8")).toBe(NOTES_WITH_UNSUFFIXED_HEADING)
  })

  it("a name that matches no heading gets no suffix sentence", async () => {
    await writeNotesWithUnsuffixedHeading()

    await expect(
      getMemory({ vaultPath: vault, file: "Notes", section: "Taxes" }, logger),
    ).rejects.toThrow(
      new Error(
        `section not found: "Taxes" in About Me/Notes.md. Available sections: ${SECTION_LIST}`,
      ),
    )
  })

  it("an update named after the file's unsuffixed H1 title creates the section", async () => {
    const notesPath = await writeNotesWithUnsuffixedHeading()

    const outcome = await updateMemory(
      {
        vaultPath: vault,
        file: "Notes",
        section: "Notes",
        entry: "Weekly review",
        date: "2026-08-01",
      },
      logger,
    )
    expect(outcome).toBe("created-section")
    expect(await readFile(notesPath, "utf8")).toBe(
      `${NOTES_WITH_UNSUFFIXED_HEADING}\n## Notes (newest first)\n- **2026-08-01**: Weekly review\n`,
    )
  })

  it("a suffixed heading in the same file stays reachable by its short name", async () => {
    await writeNotesWithUnsuffixedHeading()

    const travelSection = await getMemory(
      { vaultPath: vault, file: "Notes", section: "Travel" },
      logger,
    )
    expect(travelSection).toBe("- **2026-07-29**: Window seat")
  })
})

describe("deleteMemory", () => {
  // Same guard through the DELETE surface (see the updateMemory dot test).
  it("rejects a dot-prefixed file name", async () => {
    await expect(
      deleteMemory(
        {
          vaultPath: vault,
          file: ".secret",
          section: "Notes (newest first)",
          date: "2026-05-05",
          entry: "hidden entry",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error('memory file must not start with a dot: ".secret" would be a hidden file'),
    )
  })

  // A ### subsection after an entry is the section's own content, as the entry
  // reader treats it, so deleting the entry leaves the subsection in place
  it.each([
    {
      label: "the last entry before a ### subsection",
      before: "# T\n\n## S (newest first)\n- **2026-01-01**: one\n\n### Sub\nkeep me\n",
      after: "# T\n\n## S (newest first)\n\n### Sub\nkeep me\n",
    },
    {
      label: "an entry followed by a ### subsection and a later entry",
      before:
        "# T\n\n## S (newest first)\n- **2026-01-02**: two\n- **2026-01-01**: one\n\n### Sub\nkeep me\n- **2025-12-31**: older\n",
      after:
        "# T\n\n## S (newest first)\n- **2026-01-02**: two\n\n### Sub\nkeep me\n- **2025-12-31**: older\n",
    },
  ])("deleting $label keeps the subsection", async ({ before, after }) => {
    await writeFile(join(vault, "About Me/Sectioned.md"), before, "utf8")

    await deleteMemory(
      { vaultPath: vault, file: "Sectioned", section: "S", date: "2026-01-01", entry: "one" },
      logger,
    )

    expect(await readFile(join(vault, "About Me/Sectioned.md"), "utf8")).toBe(after)
  })

  // A ### line inside code or a comment is not a heading, so it stays the
  // entry's continuation and goes with it
  it.each([
    { label: "a code fence", opener: "```md", closer: "```" },
    { label: "a %% comment", opener: "%%", closer: "%%" },
  ])("deletes a ### line inside $label along with its entry", async ({ opener, closer }) => {
    await writeFile(
      join(vault, "About Me/Sectioned.md"),
      `# T\n\n## S (newest first)\n- **2026-01-02**: two\n- **2026-01-01**: one\n${opener}\n### not a subsection\n${closer}\n- **2025-12-31**: older\n`,
      "utf8",
    )

    await deleteMemory(
      { vaultPath: vault, file: "Sectioned", section: "S", date: "2026-01-01", entry: "one" },
      logger,
    )

    expect(await readFile(join(vault, "About Me/Sectioned.md"), "utf8")).toBe(
      "# T\n\n## S (newest first)\n- **2026-01-02**: two\n- **2025-12-31**: older\n",
    )
  })

  it("deleting an entry keeps the next entry when a ### subsection follows that entry", async () => {
    await writeFile(
      join(vault, "About Me/Sectioned.md"),
      "# T\n\n## S (newest first)\n- **2026-01-02**: two\n- **2026-01-01**: one\n\n### Sub\nkeep me\n",
      "utf8",
    )

    await deleteMemory(
      { vaultPath: vault, file: "Sectioned", section: "S", date: "2026-01-02", entry: "two" },
      logger,
    )

    expect(await readFile(join(vault, "About Me/Sectioned.md"), "utf8")).toBe(
      "# T\n\n## S (newest first)\n- **2026-01-01**: one\n\n### Sub\nkeep me\n",
    )
  })

  it("deleting an entry keeps a ### subsection and the entry after it", async () => {
    await writeFile(
      join(vault, "About Me/Sectioned.md"),
      "# T\n\n## S (newest first)\n- **2026-01-02**: two\n\n### Sub\nkeep\n- **2026-01-01**: one\n",
      "utf8",
    )

    await deleteMemory(
      { vaultPath: vault, file: "Sectioned", section: "S", date: "2026-01-02", entry: "two" },
      logger,
    )

    expect(await readFile(join(vault, "About Me/Sectioned.md"), "utf8")).toBe(
      "# T\n\n## S (newest first)\n\n### Sub\nkeep\n- **2026-01-01**: one\n",
    )
  })

  // parseHeadings' ATX pattern stops at a carriage return or a Unicode line
  // separator, so it reads this line as text while the entry reads end the
  // entry there; the delete follows the reads and keeps the lines that belong
  // to no entry.
  it.each([
    { label: "a carriage return", lineBreak: "\r" },
    { label: "a Unicode line separator", lineBreak: " " },
  ])(
    "deleting an entry keeps a heading line that holds $label and the lines after it",
    async ({ lineBreak }) => {
      await writeFile(
        join(vault, "About Me/Sectioned.md"),
        `# T\n\n## S (newest first)\n- **2026-01-02**: two\n\n### Sub${lineBreak}text\nkeep\n- **2026-01-01**: one\n`,
        "utf8",
      )

      const entriesBefore = await getMemoryEntries(
        { vaultPath: vault, file: "Sectioned", section: "S", onOrAfter: "2026-01-02" },
        logger,
      )
      await deleteMemory(
        { vaultPath: vault, file: "Sectioned", section: "S", date: "2026-01-02", entry: "two" },
        logger,
      )

      // Lines: 0 "# T", 1 "", 2 the H2, 3 the bullet, 4 the blank line the
      // entry's text leaves out.
      expect(entriesBefore).toEqual([
        {
          section: "S (newest first)",
          date: "2026-01-02",
          text: "- **2026-01-02**: two",
          entryIndex: 0,
          sectionStartLine: 2,
          startLine: 3,
          endLine: 4,
        },
      ])
      expect(await readFile(join(vault, "About Me/Sectioned.md"), "utf8")).toBe(
        `# T\n\n## S (newest first)\n\n### Sub${lineBreak}text\nkeep\n- **2026-01-01**: one\n`,
      )
    },
  )

  it("deletes an exact matching entry and keeps the rest of the file, properties included, as written", async () => {
    await deleteMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
        date: "2026-05-05",
        entry: "Least-privilege for AI agents",
      },
      logger,
    )

    // The block goes back as written, the local-offset created stamp included
    expect(await readFile(join(vault, "About Me/Principles.md"), "utf8")).toBe(
      PRINCIPLES_MD.replace("- **2026-05-05**: Least-privilege for AI agents\n", ""),
    )
  })

  it("resolves a section addressed by its short name (no suffix)", async () => {
    await deleteMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics",
        date: "2026-05-06",
        entry: "Secrets invisible at every layer",
      },
      logger,
    )

    expect(await readFile(join(vault, "About Me/Principles.md"), "utf8")).toBe(
      PRINCIPLES_MD.replace("- **2026-05-06**: Secrets invisible at every layer\n", ""),
    )
  })

  it("throws on no matching entry", async () => {
    await expect(
      deleteMemory(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Decision heuristics (newest first)",
          date: "2026-05-05",
          entry: "nonexistent text",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'no entry matching (2026-05-05, "nonexistent text") under ## Decision heuristics (newest first) in About Me/Principles.md',
      ),
    )
  })

  // An entry's date is read by its shape alone, so a date of another shape
  // can never match — the guard turns a guaranteed "no entry matching" miss
  // into a format error before any file read.
  it("rejects a date that is not YYYY-MM-DD and leaves the file unchanged", async () => {
    await expect(
      deleteMemory(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Decision heuristics (newest first)",
          date: "2026-5-5",
          entry: "Least-privilege for AI agents",
        },
        logger,
      ),
    ).rejects.toThrow(new Error("date must be YYYY-MM-DD (e.g. 2026-07-02)"))
    const fileContent = await readFile(join(vault, "About Me/Principles.md"), "utf8")
    expect(fileContent).toBe(PRINCIPLES_MD)
  })

  // The built bullet "- **2026-01-01**: **Tip**: rest" is a line in the file,
  // so only the date check stops the delete
  it("rejects a date with entry text after it and leaves the file unchanged", async () => {
    const boldLeadPath = join(vault, "About Me/BoldLead.md")
    const boldLeadContent = "## Notes (newest first)\n- **2026-01-01**: **Tip**: rest\n"
    await writeFile(boldLeadPath, boldLeadContent, "utf8")

    await expect(
      deleteMemory(
        {
          vaultPath: vault,
          file: "BoldLead",
          section: "Notes",
          date: "2026-01-01**: **Tip",
          entry: "rest",
        },
        logger,
      ),
    ).rejects.toThrow(new Error("date must be YYYY-MM-DD (e.g. 2026-07-02)"))
    expect(await readFile(boldLeadPath, "utf8")).toBe(boldLeadContent)
  })

  it("deletes a hand-edited entry whose date is not a real calendar day", async () => {
    const handEditedPath = join(vault, "About Me/Hand.md")
    await writeFile(
      handEditedPath,
      "## Notes (newest first)\n- **2026-02-30**: typed by hand\n- **2026-01-01**: kept\n",
      "utf8",
    )

    await deleteMemory(
      {
        vaultPath: vault,
        file: "Hand",
        section: "Notes",
        date: "2026-02-30",
        entry: "typed by hand",
      },
      logger,
    )

    expect(await readFile(handEditedPath, "utf8")).toBe(
      "## Notes (newest first)\n- **2026-01-01**: kept\n",
    )
  })

  it("rejects a file name ending in .md and leaves a file of that name unchanged", async () => {
    const doubledExtensionPath = join(vault, "About Me", "Opinions.md.md")
    const doubledExtensionContent = "## Notes (newest first)\n- **2026-01-01**: old\n"
    await writeFile(doubledExtensionPath, doubledExtensionContent, "utf8")

    await expect(
      deleteMemory(
        {
          vaultPath: vault,
          file: "Opinions.md",
          section: "Notes",
          date: "2026-01-01",
          entry: "old",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('memory file must be named without .md: "Opinions.md"'))
    expect(await readFile(doubledExtensionPath, "utf8")).toBe(doubledExtensionContent)
  })

  it("throws on ambiguous match", async () => {
    const dupeContent = `---
title: Dupe
---

# Dupe

## Section (newest first)
- **2026-01-01**: same entry
- **2026-01-01**: same entry
`
    await writeFile(join(vault, "About Me/Dupe.md"), dupeContent, "utf8")
    await expect(
      deleteMemory(
        {
          vaultPath: vault,
          file: "Dupe",
          section: "Section (newest first)",
          date: "2026-01-01",
          entry: "same entry",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'ambiguous: 2 entries match (2026-01-01, "same entry") under ## Section (newest first) in About Me/Dupe.md',
      ),
    )
  })

  it("case-insensitive section matching", async () => {
    await deleteMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "DECISION HEURISTICS (NEWEST FIRST)",
        date: "2026-05-06",
        entry: "Secrets invisible at every layer",
      },
      logger,
    )

    expect(await readFile(join(vault, "About Me/Principles.md"), "utf8")).toBe(
      PRINCIPLES_MD.replace("- **2026-05-06**: Secrets invisible at every layer\n", ""),
    )
  })

  it("throws on non-existent file", async () => {
    await expect(
      deleteMemory(
        {
          vaultPath: vault,
          file: "Ghost",
          section: "Section",
          date: "2026-01-01",
          entry: "entry",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('memory file not found: "About Me/Ghost.md"'))
  })

  it("throws on non-existent section", async () => {
    await expect(
      deleteMemory(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Nope",
          date: "2026-01-01",
          entry: "entry",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'section not found: "Nope" in About Me/Principles.md. Available sections: Decision heuristics (newest first), Working style (newest first), Empty section (newest first)',
      ),
    )
  })

  it("removes a multi-line entry's continuation lines along with its bullet", async () => {
    const multiLineDeleteFixture = `---
title: MultiDel
type: profile
created: 2026-01-01T00:00:00-05:00
---

# MultiDel

## Notes (newest first)
- **2026-06-15**: Entry before
- **2026-06-14**: Target entry
  continuation line one
  continuation line two
- **2026-06-13**: Entry after
`
    await writeFile(join(vault, "About Me/MultiDel.md"), multiLineDeleteFixture, "utf8")

    await deleteMemory(
      {
        vaultPath: vault,
        file: "MultiDel",
        section: "Notes",
        date: "2026-06-14",
        entry: "Target entry",
      },
      logger,
    )

    const section = await getMemory(
      { vaultPath: vault, file: "MultiDel", section: "Notes" },
      logger,
    )

    // The bullet and both continuation lines are gone; neighboring entries intact.
    expect(section).toBe(
      ["- **2026-06-15**: Entry before", "- **2026-06-13**: Entry after"].join("\n"),
    )
  })

  it("does not match a fenced line when deleting an entry", async () => {
    const fencedDeleteFixture = `---
title: FencedDelete
type: profile
created: 2026-01-01T00:00:00-05:00
---

# FencedDelete

## Notes (newest first)
- **2026-06-15**: Real entry
\`\`\`
- **2026-06-10**: Fenced duplicate text
\`\`\`
- **2026-06-10**: Fenced duplicate text
`
    await writeFile(join(vault, "About Me/FencedDelete.md"), fencedDeleteFixture, "utf8")

    // The real entry at column 0 (after the fence) should be deleted.
    // The fenced copy inside the code block must not be counted.
    await deleteMemory(
      {
        vaultPath: vault,
        file: "FencedDelete",
        section: "Notes",
        date: "2026-06-10",
        entry: "Fenced duplicate text",
      },
      logger,
    )

    const section = await getMemory(
      { vaultPath: vault, file: "FencedDelete", section: "Notes" },
      logger,
    )

    // The real entry is gone, the fenced copy survives inside the code block.
    expect(section).toBe(
      [
        "- **2026-06-15**: Real entry",
        "```",
        "- **2026-06-10**: Fenced duplicate text",
        "```",
      ].join("\n"),
    )
  })

  // A named section resolves to the first H2 with that text, so a delete
  // never reaches an entry under a later H2 with the same text
  it("does not delete a matching entry under a later H2 with the same text", async () => {
    const twiceContent =
      "# T\n\n## S (newest first)\n- **2026-01-01**: first section\n\n## S (newest first)\n- **2026-01-02**: only in the second\n"
    await writeFile(join(vault, "About Me/Twice.md"), twiceContent, "utf8")

    await expect(
      deleteMemory(
        {
          vaultPath: vault,
          file: "Twice",
          section: "S",
          date: "2026-01-02",
          entry: "only in the second",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'no entry matching (2026-01-02, "only in the second") under ## S (newest first) in About Me/Twice.md',
      ),
    )
    expect(await readFile(join(vault, "About Me/Twice.md"), "utf8")).toBe(twiceContent)
  })
})

describe("deleteMemory of an entry whose code or comment holds another entry or section", () => {
  const TARGET = "- **2026-01-01**: Target\n"
  const NEXT = "- **2025-01-01**: Next\n"

  const deleteTarget = (vaultPath: string): Promise<void> => {
    return deleteMemory(
      { vaultPath, file: "Notes", section: "S", date: "2026-01-01", entry: "Target" },
      logger,
    )
  }

  it.each([
    {
      label: "a section below a block that is not closed",
      notes: `## S (newest first)\n${TARGET}\`\`\`\ncode\n\n## Later (newest first)\n${NEXT}`,
      hiddenLine: 5,
    },
    {
      label: "a section below a block that a later block's fence closes",
      notes: `## S (newest first)\n${TARGET}\`\`\`\ncode\n\n## Later (newest first)\n${NEXT}\`\`\`js\nx\n\`\`\`\n`,
      hiddenLine: 5,
    },
    {
      label: "a heading without the suffix below a block that a later tagged block closes",
      notes: `## S (newest first)\n${TARGET}\`\`\`\ncode\n\n## Tax\nkept\n\`\`\`js\nx\n\`\`\`\n`,
      hiddenLine: 5,
    },
    {
      label: "a section below a block that is indented under the entry and not closed",
      notes: `## S (newest first)\n${TARGET}  \`\`\`\n  code\n\n## Later (newest first)\n${NEXT}`,
      hiddenLine: 5,
    },
    {
      label: "a heading without the suffix below a block that is not closed",
      notes: `## S (newest first)\n${TARGET}\`\`\`\ncode\n\n## Tax\nkept\n`,
      hiddenLine: 5,
    },
    {
      label: "an underlined heading below a block that is not closed",
      notes: `## S (newest first)\n${TARGET}\`\`\`\ncode\n\nTax\n---\nkept\n`,
      hiddenLine: 5,
    },
    {
      label: "the section's next entry below a block that is not closed",
      notes: `## S (newest first)\n${TARGET}\`\`\`\ncode\n${NEXT}`,
      hiddenLine: 4,
    },
    {
      label: "a section inside a comment",
      notes: `## S (newest first)\n${TARGET}%%\n## Hidden (newest first)\n%%\n${NEXT}`,
      hiddenLine: 3,
    },
    {
      label: "a heading without the suffix inside a comment",
      notes: `## S (newest first)\n${TARGET}%%\n## Hidden\n%%\n${NEXT}`,
      hiddenLine: 3,
    },
    {
      // The comment ends with the list item, so the underline is outside it.
      label: "an underlined heading that is the last line of a comment",
      notes: `## S (newest first)\n${TARGET}  %%\nLater (newest first)\n---\n${NEXT}`,
      hiddenLine: 3,
    },
    {
      label: "an entry of the same section inside a comment",
      notes: `## S (newest first)\n${TARGET}%%\n- **2025-06-01**: Hidden\n%%\n${NEXT}`,
      hiddenLine: 3,
    },
    {
      label: "a dated bullet inside a closed block",
      notes: `## S (newest first)\n${TARGET}\`\`\`md\n- **2025-06-01**: Sample\n\`\`\`\n${NEXT}`,
      hiddenLine: 3,
    },
    {
      label: "a heading with the suffix and closing hashes inside a closed block",
      notes: `## S (newest first)\n${TARGET}\`\`\`md\n## Sample (newest first) ##\n\`\`\`\n${NEXT}`,
      hiddenLine: 3,
    },
    {
      label: "a heading with the suffix in another letter case inside a closed block",
      notes: `## S (newest first)\n${TARGET}\`\`\`md\n## Sample (Newest First)\n\`\`\`\n${NEXT}`,
      hiddenLine: 3,
    },
    {
      // With one fence missing, a block that looks closed can hold a section.
      label: "a heading inside a closed block while a later block is not closed",
      notes: `## S (newest first)\n${TARGET}\`\`\`md\n## Sample\n\`\`\`\n\n## Later (newest first)\n${NEXT}\`\`\`\ncode\n`,
      hiddenLine: 3,
    },
    {
      label: "a heading below a block that is not closed, as the section's second entry",
      notes: `## S (newest first)\n${NEXT}${TARGET}\`\`\`\ncode\n\n## Tax\nkept\n`,
      hiddenLine: 5,
    },
    {
      label: "a heading inside a closed block while a block above the entry is not closed",
      notes: `## A (newest first)\n- **2026-02-01**: Above\n\`\`\`\ncode\n\n\`\`\`js\nx\n\`\`\`\n\n## S (newest first)\n${TARGET}\`\`\`md\n## Sample\n\`\`\`\n${NEXT}`,
      hiddenLine: 3,
    },
  ])("refuses when it holds $label, on a repeat too", async ({ notes, hiddenLine }) => {
    const { vaultPath, readNotes } = await createNotesVault(notes)
    const refusal = new Error(
      `nothing was deleted: code or a comment in the entry holds another entry or section, at line ${hiddenLine} of the entry`,
    )

    await expect(deleteTarget(vaultPath)).rejects.toThrow(refusal)
    await expect(deleteTarget(vaultPath)).rejects.toThrow(refusal)
    expect(await readNotes()).toBe(notes)
  })

  it("gives the hidden section's line, not the file's shrink, when the entry is most of the file", async () => {
    const longSection = `## Later (newest first)\n- **2025-01-01**: ${"x".repeat(1400)}\n`
    const notes = `## S (newest first)\n${TARGET}\`\`\`\ncode\n\n${longSection}`
    const { vaultPath, readNotes } = await createNotesVault(notes)

    await expect(deleteTarget(vaultPath)).rejects.toThrow(
      new Error(
        "nothing was deleted: code or a comment in the entry holds another entry or section, at line 5 of the entry",
      ),
    )
    expect(await readNotes()).toBe(notes)
  })

  it("deletes the entry and keeps the section below once the block is closed where its code ends", async () => {
    const { vaultPath, readNotes } = await createNotesVault(
      `## S (newest first)\n${TARGET}\`\`\`\ncode\n\`\`\`\n\n## Tax\nkept\n`,
    )

    await deleteTarget(vaultPath)

    expect(await readNotes()).toBe("## S (newest first)\n\n## Tax\nkept\n")
  })

  it.each([
    {
      label: "a block that is not closed at the end of the file",
      notes: `## S (newest first)\n${NEXT}${TARGET}\`\`\`\ncode\n`,
      remaining: `## S (newest first)\n${NEXT}`,
    },
    {
      label: "a shell sample with a # comment that is not closed at the end of the file",
      notes: `## S (newest first)\n${NEXT}${TARGET}\`\`\`sh\n# install\nnpm ci\n`,
      remaining: `## S (newest first)\n${NEXT}`,
    },
    {
      label: "a shell sample with comments",
      notes: `## S (newest first)\n${TARGET}\`\`\`sh\n# install\n## tools\nnpm ci\n\`\`\`\n${NEXT}`,
      remaining: `## S (newest first)\n${NEXT}`,
    },
    {
      label: "a sample properties block",
      notes: `## S (newest first)\n${TARGET}\`\`\`yaml\n---\ntitle: x\n---\n\`\`\`\n${NEXT}`,
      remaining: `## S (newest first)\n${NEXT}`,
    },
    {
      // The closing fence is the file's last line, with no line break below it.
      label: "a Markdown sample that ends the file",
      notes: `## S (newest first)\n${NEXT}${TARGET}\`\`\`md\n## Sample\n\`\`\``,
      remaining: `## S (newest first)\n${NEXT}`,
    },
    {
      // Read alone, "a" above "-" would look like an underlined heading.
      label: "a formula with a lone minus sign",
      notes: `## S (newest first)\n${TARGET}$$\na\n-\nb\n$$\n${NEXT}`,
      remaining: `## S (newest first)\n${NEXT}`,
    },
    {
      label: "a comment with no entry or section in it",
      notes: `## S (newest first)\n${TARGET}%%\nprivate\n%%\n${NEXT}`,
      remaining: `## S (newest first)\n${NEXT}`,
    },
    {
      label: "a comment below it that holds a section and ends the file",
      notes: `## S (newest first)\n${TARGET}\n%%\n## Hidden (newest first)\n%%\n`,
      remaining: "## S (newest first)\n\n%%\n## Hidden (newest first)\n%%\n",
    },
  ])("deletes an entry with $label", async ({ notes, remaining }) => {
    const { vaultPath, readNotes } = await createNotesVault(notes)

    await deleteTarget(vaultPath)

    expect(await readNotes()).toBe(remaining)
  })
})

describe("listMemoryFiles", () => {
  it("bounds simultaneous outline reads and retains every file in order", async () => {
    const fixture = await createBlockedMemoryReads(vault)
    const reading = fixture.store.listMemoryFiles({ vaultPath: vault }, logger)
    onTestFinished(async () => {
      fixture.releaseReads.resolve(undefined)
      await reading
    })
    await fixture.firstBatchStarted
    expect(readFile).toHaveBeenCalledTimes(16)
    fixture.releaseReads.resolve(undefined)
    const outlines = await reading
    expect(outlines.map((outline) => outline.file)).toEqual(fixture.fileNames)
    expect(readFile).toHaveBeenCalledTimes(17)
  })

  it("excludes pre-existing hidden memory files from the outlines", async () => {
    await writeFile(join(vault, "About Me", ".secret.md"), "# Hidden\n", "utf8")
    await writeFile(
      join(vault, "About Me", HIDDEN_NAME_AFTER_INVISIBLE_CHARACTER),
      "# Hidden\n",
      "utf8",
    )
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    expect(outlines.map((outline) => outline.file)).toEqual(["Opinions", "Principles"])
  })

  // Listed, it would show as file "Opinions.md", which every memory tool refuses
  it("leaves a file whose name ends in .md twice out of the outlines", async () => {
    await writeFile(join(vault, "About Me", "Opinions.md.md"), "# Doubled\n", "utf8")
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    expect(outlines.map((outline) => outline.file)).toEqual(["Opinions", "Principles"])
  })

  it("skips a folder whose name ends in .md and still lists the files", async () => {
    await mkdir(join(vault, "About Me", "Archive.md"), { recursive: true })
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    expect(outlines.map((outline) => outline.file)).toEqual(["Opinions", "Principles"])
  })

  it("skips a dangling symlink and still lists the files", async () => {
    await symlink(join(vault, "missing-target.md"), join(vault, "About Me", "Old Setup.md"))
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    expect(outlines.map((outline) => outline.file)).toEqual(["Opinions", "Principles"])
  })

  it("leaves out a file that links to the data folder, logs it and still lists the files", async () => {
    const data = await mkdtemp(join(tmpdir(), "memory-listing-data-"))
    onTestFinished(() => rm(data, { recursive: true, force: true }))
    vi.stubEnv("INDEX_DB_PATH", join(data, "index.db"))
    vi.stubEnv("VAULT_PATH", vault)
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    await writeFile(join(data, "state.md"), "server state")
    await symlink(join(data, "state.md"), join(vault, "About Me", "State.md"))
    const warn = vi.spyOn(logger, "warn")
    onTestFinished(() => warn.mockRestore())
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    expect(outlines.map((outline) => outline.file)).toEqual(["Opinions", "Principles"])
    expect(warn).toHaveBeenCalledExactlyOnceWith("symlink target refused, skipping", {
      path: join("About Me", "State.md"),
    })
  })

  it.skipIf(runsAsRoot)(
    "rejects an unreadable memory file with a vault-relative message",
    async () => {
      const lockedFile = join(vault, "About Me", "Opinions.md")
      // afterEach deletes the vault, which removes a mode-000 file inside it, so
      // the permissions need no restore.
      await chmod(lockedFile, 0o000)
      await expect(listMemoryFiles({ vaultPath: vault }, logger)).rejects.toThrow(
        new Error('cannot read memory file "About Me/Opinions.md"'),
      )
    },
  )

  it("returns outlines sorted by filename", async () => {
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    expect(outlines.map((outline) => outline.file)).toEqual(["Opinions", "Principles"])
  })

  it("includes byte size per file", async () => {
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    expect(outlines.map(({ file, bytes }) => ({ file, bytes }))).toEqual([
      { file: "Opinions", bytes: Buffer.byteLength(OPINIONS_MD, "utf8") },
      { file: "Principles", bytes: Buffer.byteLength(PRINCIPLES_MD, "utf8") },
    ])
  })

  it("uses frontmatter title", async () => {
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    expect(outlines[0]?.title).toBe("Opinions — About Me")
    expect(outlines[1]?.title).toBe("Principles — About Me")
  })

  it("surfaces each file's leading scope callout (null when absent)", async () => {
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    const principles = outlines.find((outline) => outline.file === "Principles")
    const opinions = outlines.find((outline) => outline.file === "Opinions")
    expect(principles?.leading_callout).toEqual({
      type: "info",
      title: "Scope of this file",
      body: "**Contains:** Values, decision heuristics, non-negotiables.\n**Convention:** Append newest first; never overwrite dated entries.",
    })
    // OPINIONS_MD has no leading callout.
    expect(opinions?.leading_callout).toBeNull()
  })

  it("falls back to filename when no frontmatter title", async () => {
    await writeFile(
      join(vault, "About Me/NoTitle.md"),
      "---\ntype: profile\n---\n\n# NoTitle\n",
      "utf8",
    )
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    const noTitle = outlines.find((outline) => outline.file === "NoTitle")
    expect(noTitle?.title).toBe("NoTitle")
  })

  it("lists a file that has no frontmatter", async () => {
    await writeFile(join(vault, "About Me/Bare.md"), "# Bare\n", "utf8")
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    const bare = outlines.find((outline) => outline.file === "Bare")
    expect(bare).toEqual({
      file: "Bare",
      title: "Bare",
      bytes: 7,
      entry_policy: "append-only",
      leading_callout: null,
      headings: [{ level: 1, text: "Bare" }],
    })
  })

  it("does not read notes inside subfolders of the memory folder", async () => {
    await mkdir(join(vault, "About Me/Archive"))
    await writeFile(join(vault, "About Me/Archive/Old.md"), "# Old\n", "utf8")
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    expect(outlines.map((outline) => outline.file)).toEqual(["Opinions", "Principles"])
  })

  it("defaults entry_policy to append-only when the property is absent", async () => {
    // The base fixtures (Principles, Opinions) declare no entry-policy.
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    const principles = outlines.find((outline) => outline.file === "Principles")
    expect(principles?.entry_policy).toBe("append-only")
  })

  it("surfaces entry_policy living when declared in frontmatter", async () => {
    await writeFile(
      join(vault, "About Me/Living.md"),
      [
        "---",
        "title: Living",
        "type: profile",
        "entry-policy: living",
        "---",
        "",
        "# Living",
        "",
        "## Upcoming (newest first)",
        "- **2026-07-11**: a current-state entry",
      ].join("\n"),
      "utf8",
    )
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    const living = outlines.find((outline) => outline.file === "Living")
    expect(living?.entry_policy).toBe("living")
  })

  it("reads entry-policy living as the last property of a file with Windows line endings", async () => {
    const content = [
      "---",
      "title: Living",
      "entry-policy: living",
      "---",
      "",
      "# Living",
      "",
      "## Upcoming (newest first)",
      "- **2026-07-11**: a current-state entry",
      "",
    ].join("\r\n")
    await writeFile(join(vault, "About Me/Living.md"), content, "utf8")

    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    const living = outlines.find((outline) => outline.file === "Living")

    expect(living).toEqual({
      file: "Living",
      title: "Living",
      bytes: Buffer.byteLength(content, "utf8"),
      entry_policy: "living",
      leading_callout: null,
      headings: [
        { level: 1, text: "Living" },
        { level: 2, text: "Upcoming (newest first)", entry_count: 1 },
      ],
    })
  })

  it("treats an unrecognized entry-policy value as append-only", async () => {
    // Only the explicit "living" opt-in relaxes append-only; a typo must not
    // silently authorize destructive maintenance.
    await writeFile(
      join(vault, "About Me/Typo.md"),
      ["---", "title: Typo", "type: profile", "entry-policy: sometimes", "---", "", "# Typo"].join(
        "\n",
      ),
      "utf8",
    )
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    const typo = outlines.find((outline) => outline.file === "Typo")
    expect(typo?.entry_policy).toBe("append-only")
  })

  it("does not treat a heading-looking line inside a code fence as a section", async () => {
    // The shared heading parser is fence-aware, so a "## ..."-looking line inside
    // a code block is not surfaced as a section. The prior memory-local parser was
    // not fence-aware and would have added "Fake Section" as a real H2.
    await writeFile(
      join(vault, "About Me/Fenced.md"),
      [
        "---",
        "title: Fenced",
        "type: profile",
        "---",
        "",
        "# Fenced",
        "",
        "## Real (newest first)",
        "- **2026-06-22**: a real entry",
        "",
        "```md",
        "## Fake Section",
        "```",
      ].join("\n"),
      "utf8",
    )
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    const fenced = outlines.find((outline) => outline.file === "Fenced")
    expect(fenced?.headings.map((heading) => heading.text)).toEqual([
      "Fenced",
      "Real (newest first)",
    ])
  })

  it("includes correct entry counts per section", async () => {
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    const principles = outlines.find((outline) => outline.file === "Principles")

    expect(principles?.headings).toEqual([
      { level: 1, text: "Principles" },
      { level: 2, text: "Decision heuristics (newest first)", entry_count: 2 },
      { level: 2, text: "Working style (newest first)", entry_count: 1 },
      { level: 2, text: "Empty section (newest first)", entry_count: 0 },
    ])
  })

  it("lists an H1 that sits below an H2 in file order", async () => {
    await writeFile(
      join(vault, "About Me/Reordered.md"),
      "## S (newest first)\n- **2026-01-02**: in the section\n\n# Reordered\n",
      "utf8",
    )

    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)

    expect(outlines.find((outline) => outline.file === "Reordered")?.headings).toEqual([
      { level: 2, text: "S (newest first)", entry_count: 1 },
      { level: 1, text: "Reordered" },
    ])
  })

  it("counts the entries of two H2s with the same text separately", async () => {
    await writeFile(
      join(vault, "About Me/Twice.md"),
      "# Twice\n\n## S (newest first)\n- **2026-01-02**: first section\n\n## S (newest first)\n- **2026-01-03**: second section\n- **2026-01-01**: second section, older\n",
      "utf8",
    )

    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)

    expect(outlines.find((outline) => outline.file === "Twice")?.headings).toEqual([
      { level: 1, text: "Twice" },
      { level: 2, text: "S (newest first)", entry_count: 1 },
      { level: 2, text: "S (newest first)", entry_count: 2 },
    ])
  })

  it("counts the entries getMemoryEntries reads when an empty line ends a fence inside a blockquote", async () => {
    // The empty line ends the quoted fence, so `> %%` opens a comment, and the
    // comment ends with the quote, so the bullet below it is an entry
    await writeFile(
      join(vault, "About Me/Quoted.md"),
      [
        "# Quoted",
        "",
        "## Notes (newest first)",
        "- **2026-01-03**: before the quote",
        "> ```",
        "",
        "> %%",
        "- **2026-01-01**: after the quote",
        "",
      ].join("\n"),
      "utf8",
    )

    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    const entries = await getMemoryEntries({ vaultPath: vault, file: "Quoted" }, logger)

    expect(entries.map((entry) => entry.date)).toEqual(["2026-01-03", "2026-01-01"])
    expect(outlines.find((outline) => outline.file === "Quoted")?.headings).toEqual([
      { level: 1, text: "Quoted" },
      { level: 2, text: "Notes (newest first)", entry_count: 2 },
    ])
  })

  it("counts the entry after a %% comment that holds a fence marker", async () => {
    // A fence opened inside the comment would make the closing %% code, which
    // would hide the entry after the comment
    await writeFile(
      join(vault, "About Me/Commented.md"),
      [
        "# Commented",
        "",
        "## Notes (newest first)",
        "%%",
        "```",
        "%%",
        "- **2026-01-01**: after the comment",
        "",
      ].join("\n"),
      "utf8",
    )

    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    const entries = await getMemoryEntries({ vaultPath: vault, file: "Commented" }, logger)

    expect(entries.map((entry) => entry.date)).toEqual(["2026-01-01"])
    expect(outlines.find((outline) => outline.file === "Commented")?.headings).toEqual([
      { level: 1, text: "Commented" },
      { level: 2, text: "Notes (newest first)", entry_count: 1 },
    ])
  })

  it("counts the entry after a fence that holds a %% marker", async () => {
    // A comment opened by the fenced %% would hide the entry after the fence
    await writeFile(
      join(vault, "About Me/Fenced.md"),
      [
        "# Fenced",
        "",
        "## Notes (newest first)",
        "- **2026-01-03**: before the fence",
        "```",
        "%%",
        "```",
        "- **2026-01-01**: after the fence",
        "",
      ].join("\n"),
      "utf8",
    )

    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    const entries = await getMemoryEntries({ vaultPath: vault, file: "Fenced" }, logger)

    expect(entries.map((entry) => entry.date)).toEqual(["2026-01-03", "2026-01-01"])
    expect(outlines.find((outline) => outline.file === "Fenced")?.headings).toEqual([
      { level: 1, text: "Fenced" },
      { level: 2, text: "Notes (newest first)", entry_count: 2 },
    ])
  })

  it("identifies H1 and H2 headings correctly", async () => {
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    const principles = outlines.find((outline) => outline.file === "Principles")
    const h1s = principles?.headings.filter((heading) => heading.level === 1)
    const h2s = principles?.headings.filter((heading) => heading.level === 2)
    expect(h1s?.map((heading) => heading.text)).toEqual(["Principles"])
    expect(h2s?.map((heading) => heading.text)).toEqual([
      "Decision heuristics (newest first)",
      "Working style (newest first)",
      "Empty section (newest first)",
    ])
  })

  it("gives the H1 heading no entry count", async () => {
    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)
    const principles = outlines.find((outline) => outline.file === "Principles")
    const h1 = principles?.headings.find((heading) => heading.level === 1)
    expect(h1).toStrictEqual({ level: 1, text: "Principles" })
  })

  it("returns empty array when About Me directory is empty", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "empty-mem-"))
    onTestFinished(() => rm(emptyVault, { recursive: true }))
    await mkdir(join(emptyVault, "About Me"))
    const outlines = await listMemoryFiles({ vaultPath: emptyVault }, logger)
    expect(outlines).toEqual([])
  })

  it("returns empty array when About Me directory does not exist", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "no-dir-"))
    onTestFinished(() => rm(emptyVault, { recursive: true }))
    const outlines = await listMemoryFiles({ vaultPath: emptyVault }, logger)
    expect(outlines).toEqual([])
  })
})

describe("listMemoryFileNames", () => {
  it("returns file names (without .md) sorted alphabetically", async () => {
    const names = await listMemoryFileNames({ vaultPath: vault }, logger)
    expect(names).toEqual(["Opinions", "Principles"])
  })

  it("ignores non-markdown files", async () => {
    await writeFile(join(vault, "About Me/notes.txt"), "ignore me", "utf8")
    const names = await listMemoryFileNames({ vaultPath: vault }, logger)
    expect(names).toEqual(["Opinions", "Principles"])
  })

  it("excludes pre-existing hidden memory files", async () => {
    await writeFile(join(vault, "About Me/.secret.md"), "# Hidden\n", "utf8")
    await writeFile(
      join(vault, "About Me", HIDDEN_NAME_AFTER_INVISIBLE_CHARACTER),
      "# Hidden\n",
      "utf8",
    )
    const names = await listMemoryFileNames({ vaultPath: vault }, logger)
    expect(names).toEqual(["Opinions", "Principles"])
  })

  it("leaves out a file whose name ends in .md twice", async () => {
    await writeFile(join(vault, "About Me/Opinions.md.md"), "# Doubled\n", "utf8")
    const names = await listMemoryFileNames({ vaultPath: vault }, logger)
    expect(names).toEqual(["Opinions", "Principles"])
  })

  it("skips a folder whose name ends in .md", async () => {
    await mkdir(join(vault, "About Me", "Archive.md"), { recursive: true })
    const names = await listMemoryFileNames({ vaultPath: vault }, logger)
    expect(names).toEqual(["Opinions", "Principles"])
  })

  it("skips a dangling symlink", async () => {
    await symlink(join(vault, "missing-target.md"), join(vault, "About Me", "Old Setup.md"))
    const names = await listMemoryFileNames({ vaultPath: vault }, logger)
    expect(names).toEqual(["Opinions", "Principles"])
  })

  it("returns an empty array when the memory directory does not exist", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "no-dir-names-"))
    onTestFinished(() => rm(emptyVault, { recursive: true }))
    const names = await listMemoryFileNames({ vaultPath: emptyVault }, logger)
    expect(names).toEqual([])
  })

  it("rejects a file at the memory folder's path with a vault-relative message", async () => {
    const vaultWithFileAtMemoryPath = await mkdtemp(join(tmpdir(), "file-at-memory-path-"))
    onTestFinished(() => rm(vaultWithFileAtMemoryPath, { recursive: true }))
    await writeFile(join(vaultWithFileAtMemoryPath, "About Me"), "not a folder\n", "utf8")
    await expect(
      listMemoryFileNames({ vaultPath: vaultWithFileAtMemoryPath }, logger),
    ).rejects.toThrow(new Error('cannot list memory folder "About Me"'))
  })

  it.skipIf(runsAsRoot)(
    "rejects an unreadable memory folder with a vault-relative message and logs the raw error",
    async () => {
      const vaultWithLockedMemoryFolder = await mkdtemp(join(tmpdir(), "locked-memory-folder-"))
      onTestFinished(() => rm(vaultWithLockedMemoryFolder, { recursive: true }))
      const memoryFolder = join(vaultWithLockedMemoryFolder, "About Me")
      await mkdir(memoryFolder)
      await chmod(memoryFolder, 0o000)
      // Registered after the removal so that it runs first, which makes the
      // folder readable again before the vault is removed.
      onTestFinished(() => chmod(memoryFolder, 0o700))
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
      onTestFinished(() => warnSpy.mockRestore())

      await expect(
        listMemoryFileNames({ vaultPath: vaultWithLockedMemoryFolder }, logger),
      ).rejects.toThrow(new Error('cannot list memory folder "About Me"'))
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith("cannot list memory folder", {
        folder: "About Me",
        error: `[Error]: EACCES: permission denied, scandir '${memoryFolder}'`,
      })
    },
  )
})

describe("custom memoryDir", () => {
  const customStore = createMemoryStore({ memoryDir: "Profile" })

  it("reads from the configured directory", async () => {
    const customVault = await mkdtemp(join(tmpdir(), "custom-mem-"))
    onTestFinished(() => rm(customVault, { recursive: true }))
    await mkdir(join(customVault, "Profile"), { recursive: true })
    await writeFile(join(customVault, "Profile/Principles.md"), PRINCIPLES_MD, "utf8")
    const result = await customStore.getMemory(
      { vaultPath: customVault, file: "Principles" },
      logger,
    )
    expect(result).toBe(bodyWithoutProperties(PRINCIPLES_MD))
  })

  it("error messages reference the configured directory name", async () => {
    const customVault = await mkdtemp(join(tmpdir(), "custom-mem-"))
    onTestFinished(() => rm(customVault, { recursive: true }))
    await expect(
      customStore.getMemory({ vaultPath: customVault, file: "Nonexistent" }, logger),
    ).rejects.toThrow(new Error('memory file not found: "Profile/Nonexistent.md"'))
  })

  it("returns empty string when configured directory does not exist", async () => {
    const customVault = await mkdtemp(join(tmpdir(), "custom-mem-"))
    onTestFinished(() => rm(customVault, { recursive: true }))
    const result = await customStore.getMemory({ vaultPath: customVault }, logger)
    expect(result).toBe("")
  })
})

describe("bootstrapMemoryDir", () => {
  const { bootstrapMemoryDir, listMemoryFiles } = createMemoryStore({
    memoryDir: "About Me",
  })

  it("creates memory directory and template files when dir does not exist", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "bootstrap-"))
    onTestFinished(() => rm(emptyVault, { recursive: true }))
    await bootstrapMemoryDir({ vaultPath: emptyVault }, logger)
    const outlines = await listMemoryFiles({ vaultPath: emptyVault }, logger)
    expect(outlines.map((outline) => outline.file).toSorted()).toEqual([
      "Agents",
      "Me",
      "Opinions",
      "Principles",
      "Routines",
    ])
  })

  it("template files have correct frontmatter", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "bootstrap-fm-"))
    onTestFinished(() => rm(emptyVault, { recursive: true }))
    await bootstrapMemoryDir({ vaultPath: emptyVault }, logger)
    const raw = await readFile(join(emptyVault, "About Me/Principles.md"), "utf8")
    const parsed = parseNote(raw)
    expect(parsed.data.title).toBe("Principles")
    expect(parsed.data.type).toBe("profile")
    expect(parsed.data["entry-policy"]).toBe("append-only")
    expect(parsed.data.tags).toEqual(["memory", "principles"])
    expect(parsed.data.created).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    expect(parsed.data.related).toEqual([
      "[[About Me/Opinions]]",
      "[[About Me/Me]]",
      "[[About Me/Agents]]",
    ])
  })

  it("bootstraps the Agents template with directive sections", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "bootstrap-agents-"))
    onTestFinished(() => rm(emptyVault, { recursive: true }))
    await bootstrapMemoryDir({ vaultPath: emptyVault }, logger)
    const outlines = await listMemoryFiles({ vaultPath: emptyVault }, logger)
    const agents = outlines.find((outline) => outline.file === "Agents")
    expect(agents?.entry_policy).toBe("append-only")
    const sectionNames = agents?.headings
      .filter((heading) => heading.level === 2)
      .map((heading) => heading.text)
    expect(sectionNames).toEqual([
      "Communication (newest first)",
      "Working style (newest first)",
      "Verification & scope (newest first)",
    ])
  })

  it("bootstraps the Routines template as a living current-state file", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "bootstrap-living-"))
    onTestFinished(() => rm(emptyVault, { recursive: true }))
    await bootstrapMemoryDir({ vaultPath: emptyVault }, logger)
    const outlines = await listMemoryFiles({ vaultPath: emptyVault }, logger)
    const routines = outlines.find((outline) => outline.file === "Routines")
    expect(routines?.entry_policy).toBe("living")
    const sectionNames = routines?.headings
      .filter((heading) => heading.level === 2)
      .map((heading) => heading.text)
    expect(sectionNames).toEqual([
      "Active commitments (newest first)",
      "Upcoming (newest first)",
      "Daily/weekly rhythm (newest first)",
      "Recent past (newest first)",
    ])
  })

  it("template files have correct H2 sections", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "bootstrap-h2-"))
    onTestFinished(() => rm(emptyVault, { recursive: true }))
    await bootstrapMemoryDir({ vaultPath: emptyVault }, logger)
    const outlines = await listMemoryFiles({ vaultPath: emptyVault }, logger)
    const principles = outlines.find((outline) => outline.file === "Principles")
    const sectionNames = principles?.headings
      .filter((heading) => heading.level === 2)
      .map((heading) => heading.text)
    expect(sectionNames).toEqual([
      "Decision heuristics (newest first)",
      "Working style (newest first)",
      "Non-negotiables (newest first)",
    ])
  })

  it("template files open with a scope callout and count zero entries", async () => {
    const emptyVault = await mkdtemp(join(tmpdir(), "bootstrap-callout-"))
    onTestFinished(() => rm(emptyVault, { recursive: true }))
    await bootstrapMemoryDir({ vaultPath: emptyVault }, logger)
    const outlines = await listMemoryFiles({ vaultPath: emptyVault }, logger)
    const opinions = outlines.find((outline) => outline.file === "Opinions")
    // The callout is surfaced and is NOT miscounted as a dated entry.
    expect(opinions?.leading_callout).toEqual({
      type: "info",
      title: "Scope of this file",
      body: [
        "**Contains:** Evolving views on tools, patterns, methods, and processes — stances that may shift over time.",
        "**Does NOT contain:** Stable values or decision heuristics (→ Principles), identity or interests (→ Me), directives for AI agents (→ Agents).",
        '**Section structure:** H2 sections by topic, each suffixed "(newest first)".',
        "**Convention:** append newest first; never overwrite dated entries; ISO dates only. Entry policy: append-only (declared in frontmatter).",
      ].join("\n"),
    })
    const totalEntries = opinions?.headings.reduce(
      (sum, heading) => sum + (heading.entry_count ?? 0),
      0,
    )
    expect(totalEntries).toBe(0)
  })

  it.skipIf(tempDiskIgnoresLetterCase)(
    "writes no templates beside another spelling of the memory folder",
    async () => {
      const otherVault = await mkdtemp(join(tmpdir(), "bootstrap-case-"))
      onTestFinished(() => rm(otherVault, { recursive: true }))
      await mkdir(join(otherVault, "About me"))
      const warn = vi.spyOn(logger, "warn")
      onTestFinished(() => warn.mockRestore())

      await bootstrapMemoryDir({ vaultPath: otherVault }, logger)

      expect(await readdir(otherVault)).toEqual(["About me"])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        "memory templates not written: the vault has the folder in another letter case",
        { memoryDir: "About Me", existingFolder: "About me" },
      )
    },
  )

  it.each([
    {
      label: "the memory folder links to a missing folder in the data folder",
      memoryDir: "About Me",
      linkName: "About Me",
      targetName: "data/missing",
    },
    {
      label: "a folder above it links to the data folder",
      memoryDir: "Notes/About Me",
      linkName: "Notes",
      targetName: "data",
    },
  ])("writes no templates when $label", async ({ memoryDir, linkName, targetName }) => {
    const root = await mkdtemp(join(tmpdir(), "bootstrap-link-"))
    onTestFinished(() => rm(root, { recursive: true }))
    const linkedVault = join(root, "vault")
    await mkdir(linkedVault)
    await mkdir(join(root, "data"))
    vi.stubEnv("VAULT_PATH", linkedVault)
    vi.stubEnv("INDEX_DB_PATH", join(root, "data/index.db"))
    const warn = vi.spyOn(logger, "warn")
    onTestFinished(() => {
      vi.unstubAllEnvs()
      warn.mockRestore()
    })
    await symlink(join(root, targetName), join(linkedVault, linkName))

    await createMemoryStore({ memoryDir }).bootstrapMemoryDir({ vaultPath: linkedVault }, logger)

    expect(await readdir(join(root, "data"))).toEqual([])
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "memory templates not written: the folder leads to the server's own files",
      { memoryDir },
    )
  })

  it("is a no-op when memory directory already exists", async () => {
    const contentBefore = await readFile(join(vault, "About Me/Principles.md"), "utf8")
    await bootstrapMemoryDir({ vaultPath: vault }, logger)
    const contentAfter = await readFile(join(vault, "About Me/Principles.md"), "utf8")
    expect(contentAfter).toBe(contentBefore)
  })

  it("preserves existing files when directory already exists", async () => {
    await bootstrapMemoryDir({ vaultPath: vault }, logger)
    expect(await readFile(join(vault, "About Me/Principles.md"), "utf8")).toBe(PRINCIPLES_MD)
  })
})

describe("large-shrink guard", () => {
  it("refuses a delete that would shrink the file by more than half", async () => {
    // Deleting the dominant entry drops the file from ~2 KB to ~90 bytes,
    // a >50% shrink the guard must reject.
    const dominantEntry = "x".repeat(2000)
    const fileContent = `---
title: Big
---

# Big

## Notes (newest first)
- **2026-06-14**: ${dominantEntry}
- **2026-06-13**: small tail entry
`
    await writeFile(join(vault, "About Me/Big.md"), fileContent, "utf8")
    const beforeBytes = Buffer.byteLength(fileContent, "utf8")
    const afterBytes = Buffer.byteLength(
      fileContent.replace(`- **2026-06-14**: ${dominantEntry}\n`, ""),
      "utf8",
    )

    await expect(
      deleteMemory(
        {
          vaultPath: vault,
          file: "Big",
          section: "Notes (newest first)",
          date: "2026-06-14",
          entry: dominantEntry,
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        `refusing memory write: deleting memory entry would shrink content from ${beforeBytes} to ${afterBytes} bytes (>50% reduction) — the on-disk content has likely diverged from the copy this write was based on`,
      ),
    )

    // The guard fires before the write, so the file is left fully intact.
    expect(await readFile(join(vault, "About Me/Big.md"), "utf8")).toBe(fileContent)
  })

  it("allows a normal single-entry delete on a real-sized file", async () => {
    const fileContent = `---
title: Big
---

# Big

## Notes (newest first)
- **2026-06-14**: small entry
- **2026-06-13**: ${"y".repeat(1300)}
`
    // Above the 1250-byte floor, so the shrink check runs instead of being skipped
    expect(Buffer.byteLength(fileContent, "utf8")).toBeGreaterThan(1250)
    await writeFile(join(vault, "About Me/Big.md"), fileContent, "utf8")

    await deleteMemory(
      {
        vaultPath: vault,
        file: "Big",
        section: "Notes (newest first)",
        date: "2026-06-14",
        entry: "small entry",
      },
      logger,
    )

    expect(await readFile(join(vault, "About Me/Big.md"), "utf8")).toBe(
      fileContent.replace("- **2026-06-14**: small entry\n", ""),
    )
  })

  it("skips the guard for files at or below the 1250-byte floor", async () => {
    // Deleting the dominant entry shrinks the file by more than half, which
    // the guard would refuse above the floor.
    const dominantEntry = "x".repeat(1000)
    const tiny = `---
title: T
---

# T

## S (newest first)
- **2026-06-14**: ${dominantEntry}
`
    expect(Buffer.byteLength(tiny, "utf8")).toBeLessThan(1250)
    await writeFile(join(vault, "About Me/T.md"), tiny, "utf8")

    await deleteMemory(
      {
        vaultPath: vault,
        file: "T",
        section: "S (newest first)",
        date: "2026-06-14",
        entry: dominantEntry,
      },
      logger,
    )

    expect(await readFile(join(vault, "About Me/T.md"), "utf8")).toBe(
      "---\ntitle: T\n---\n\n# T\n\n## S (newest first)\n",
    )
  })
})

describe("memory write size logging", () => {
  it("updateMemory logs before/after byte counts", async () => {
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())

    await updateMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Working style (newest first)",
        entry: "new entry",
        date: "2026-06-14",
      },
      logger,
    )
    const written = await readFile(join(vault, "About Me/Principles.md"), "utf8")

    expect(infoSpy).toHaveBeenCalledWith("updated memory", {
      file: "Principles",
      section: "Working style (newest first)",
      date: "2026-06-14",
      outcome: "appended",
      beforeBytes: Buffer.byteLength(PRINCIPLES_MD, "utf8"),
      afterBytes: Buffer.byteLength(written, "utf8"),
    })
  })

  it("deleteMemory logs before/after byte counts", async () => {
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())

    await deleteMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
        date: "2026-05-05",
        entry: "Least-privilege for AI agents",
      },
      logger,
    )
    const written = await readFile(join(vault, "About Me/Principles.md"), "utf8")

    expect(infoSpy).toHaveBeenCalledWith("deleted memory entry", {
      file: "Principles",
      section: "Decision heuristics (newest first)",
      date: "2026-05-05",
      beforeBytes: Buffer.byteLength(PRINCIPLES_MD, "utf8"),
      afterBytes: Buffer.byteLength(written, "utf8"),
    })
  })
})

describe("concurrent memory writes", () => {
  it("does not lose entries when appending to the same section concurrently", async () => {
    // Each updateMemory is a read-modify-write. Fired together they would
    // interleave (all read the same base, last write wins) and silently drop
    // entries without serialization. With the per-file lock, all five land.
    const entries = ["alpha", "bravo", "charlie", "delta", "echo"]
    await Promise.all(
      entries.map((entry) => {
        return updateMemory(
          {
            vaultPath: vault,
            file: "Principles",
            section: "Working style (newest first)",
            entry,
            date: "2026-06-14",
          },
          logger,
        )
      }),
    )

    const section = await getMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Working style (newest first)",
      },
      logger,
    )
    // All five new entries plus the original survive, newest-first in the order
    // they serialized (each appends at the top), with no losses or duplicates.
    const bulletLines = section.split("\n").filter((line) => line.startsWith("- **"))
    expect(bulletLines).toEqual([
      "- **2026-06-14**: echo",
      "- **2026-06-14**: delta",
      "- **2026-06-14**: charlie",
      "- **2026-06-14**: bravo",
      "- **2026-06-14**: alpha",
      "- **2026-05-04**: Single-purpose files",
    ])
  })

  it("persists concurrent updates to different files without interference", async () => {
    // Different files key on different lock paths, so concurrent writes to each
    // must both land intact and not corrupt one another (or deadlock).
    await Promise.all([
      updateMemory(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Working style (newest first)",
          entry: "principles entry",
          date: "2026-06-14",
        },
        logger,
      ),
      updateMemory(
        {
          vaultPath: vault,
          file: "Opinions",
          section: "Code patterns (newest first)",
          entry: "opinions entry",
          date: "2026-06-14",
        },
        logger,
      ),
    ])

    const principles = await getMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Working style (newest first)",
      },
      logger,
    )
    const opinions = await getMemory(
      {
        vaultPath: vault,
        file: "Opinions",
        section: "Code patterns (newest first)",
      },
      logger,
    )
    expect(principles.split("\n").filter((line) => line.startsWith("- **"))).toEqual([
      "- **2026-06-14**: principles entry",
      "- **2026-05-04**: Single-purpose files",
    ])
    expect(opinions.split("\n").filter((line) => line.startsWith("- **"))).toEqual([
      "- **2026-06-14**: opinions entry",
      "- **2026-05-07**: **.reduce() over filter/map chains.** Single reduce pass",
    ])
  })

  it("leaves a consistent file when an update and delete race on one file", async () => {
    // A concurrent add + remove on the same file must serialize so neither
    // operates on stale content: the deleted entry is gone, the added entry is
    // present, and the untouched original survives — no torn or lost lines.
    await Promise.all([
      updateMemory(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Decision heuristics (newest first)",
          entry: "freshly added",
          date: "2026-06-14",
        },
        logger,
      ),
      deleteMemory(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Decision heuristics (newest first)",
          date: "2026-05-05",
          entry: "Least-privilege for AI agents",
        },
        logger,
      ),
    ])

    const section = await getMemory(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics (newest first)",
      },
      logger,
    )
    // The add applied then the delete: new entry on top, the targeted entry
    // gone, the untouched entry intact — exactly two bullets, no torn lines.
    const bulletLines = section.split("\n").filter((line) => line.startsWith("- **"))
    expect(bulletLines).toEqual([
      "- **2026-06-14**: freshly added",
      "- **2026-05-06**: Secrets invisible at every layer",
    ])
  })
})

describe("getMemoryEntries", () => {
  it("returns entries on or after the boundary date", async () => {
    const entries = await getMemoryEntries(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics",
        onOrAfter: "2026-05-06",
      },
      logger,
    )
    expect(entries).toEqual([
      {
        section: "Decision heuristics (newest first)",
        date: "2026-05-06",
        text: "- **2026-05-06**: Secrets invisible at every layer",
        entryIndex: 0,
        sectionStartLine: 7,
        startLine: 8,
        endLine: 9,
      },
    ])
  })

  it("includes entries exactly on the boundary date (inclusive)", async () => {
    const entries = await getMemoryEntries(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics",
        onOrAfter: "2026-05-05",
      },
      logger,
    )
    expect(entries).toEqual([
      {
        section: "Decision heuristics (newest first)",
        date: "2026-05-06",
        text: "- **2026-05-06**: Secrets invisible at every layer",
        entryIndex: 0,
        sectionStartLine: 7,
        startLine: 8,
        endLine: 9,
      },
      {
        section: "Decision heuristics (newest first)",
        date: "2026-05-05",
        text: "- **2026-05-05**: Least-privilege for AI agents",
        entryIndex: 1,
        sectionStartLine: 7,
        startLine: 9,
        endLine: 10,
      },
    ])
  })

  it("includes all entries when multiple share the boundary date", async () => {
    const sameDayFixture = `---
title: SameDay
type: profile
created: 2026-01-01T00:00:00-05:00
---

# SameDay

## Items (newest first)
- **2026-06-15**: Third entry on same day
- **2026-06-15**: Second entry on same day
- **2026-06-15**: First entry on same day
- **2026-06-14**: Earlier entry
`
    await writeFile(join(vault, "About Me/SameDay.md"), sameDayFixture, "utf8")

    const entries = await getMemoryEntries(
      {
        vaultPath: vault,
        file: "SameDay",
        section: "Items",
        onOrAfter: "2026-06-15",
      },
      logger,
    )
    expect(entries).toEqual([
      {
        section: "Items (newest first)",
        date: "2026-06-15",
        text: "- **2026-06-15**: Third entry on same day",
        entryIndex: 0,
        sectionStartLine: 3,
        startLine: 4,
        endLine: 5,
      },
      {
        section: "Items (newest first)",
        date: "2026-06-15",
        text: "- **2026-06-15**: Second entry on same day",
        entryIndex: 1,
        sectionStartLine: 3,
        startLine: 5,
        endLine: 6,
      },
      {
        section: "Items (newest first)",
        date: "2026-06-15",
        text: "- **2026-06-15**: First entry on same day",
        entryIndex: 2,
        sectionStartLine: 3,
        startLine: 6,
        endLine: 7,
      },
    ])
  })

  it("returns all entries when boundary is older than everything", async () => {
    const entries = await getMemoryEntries(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics",
        onOrAfter: "2020-01-01",
      },
      logger,
    )
    expect(entries).toEqual([
      {
        section: "Decision heuristics (newest first)",
        date: "2026-05-06",
        text: "- **2026-05-06**: Secrets invisible at every layer",
        entryIndex: 0,
        sectionStartLine: 7,
        startLine: 8,
        endLine: 9,
      },
      {
        section: "Decision heuristics (newest first)",
        date: "2026-05-05",
        text: "- **2026-05-05**: Least-privilege for AI agents",
        entryIndex: 1,
        sectionStartLine: 7,
        startLine: 9,
        endLine: 10,
      },
    ])
  })

  it("filters correctly when entries are not in date order", async () => {
    const outOfOrderFixture = `---
title: OutOfOrder
type: profile
created: 2026-01-01T00:00:00-05:00
---

# OutOfOrder

## Items (newest first)
- **2026-05-04**: Older entry placed first
- **2026-05-06**: Newer entry placed second
- **2026-05-03**: Oldest entry placed last
`
    await writeFile(join(vault, "About Me/OutOfOrder.md"), outOfOrderFixture, "utf8")

    const entries = await getMemoryEntries(
      {
        vaultPath: vault,
        file: "OutOfOrder",
        section: "Items",
        onOrAfter: "2026-05-05",
      },
      logger,
    )
    // Line indexes count the body below the properties block: 0 is the blank
    // line after it, 3 the H2, and the matching bullet is the second entry.
    expect(entries).toEqual([
      {
        section: "Items (newest first)",
        date: "2026-05-06",
        text: "- **2026-05-06**: Newer entry placed second",
        entryIndex: 1,
        sectionStartLine: 3,
        startLine: 5,
        endLine: 6,
      },
    ])
  })

  it("returns empty array when boundary is newer than all entries", async () => {
    const entries = await getMemoryEntries(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics",
        onOrAfter: "2030-01-01",
      },
      logger,
    )
    expect(entries).toEqual([])
  })

  it("returns empty array for an empty section", async () => {
    const entries = await getMemoryEntries(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Empty section",
      },
      logger,
    )
    expect(entries).toEqual([])
  })

  it("preserves newest-first (document) order", async () => {
    const entries = await getMemoryEntries(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Decision heuristics",
      },
      logger,
    )
    expect(entries).toEqual([
      {
        section: "Decision heuristics (newest first)",
        date: "2026-05-06",
        text: "- **2026-05-06**: Secrets invisible at every layer",
        entryIndex: 0,
        sectionStartLine: 7,
        startLine: 8,
        endLine: 9,
      },
      {
        section: "Decision heuristics (newest first)",
        date: "2026-05-05",
        text: "- **2026-05-05**: Least-privilege for AI agents",
        entryIndex: 1,
        sectionStartLine: 7,
        startLine: 9,
        endLine: 10,
      },
    ])
  })

  it("includes continuation lines in multi-line entries", async () => {
    const multiLineFixture = `---
title: MultiLine
type: profile
created: 2026-01-01T00:00:00-05:00
---

# MultiLine

## Notes (newest first)
- **2026-06-15**: First line of the entry
  Continuation line one
  Continuation line two
- **2026-06-14**: Simple entry
`
    await writeFile(join(vault, "About Me/MultiLine.md"), multiLineFixture, "utf8")

    const entries = await getMemoryEntries(
      {
        vaultPath: vault,
        file: "MultiLine",
        section: "Notes",
        onOrAfter: "2026-06-15",
      },
      logger,
    )
    expect(entries).toEqual([
      {
        section: "Notes (newest first)",
        date: "2026-06-15",
        text: "- **2026-06-15**: First line of the entry\n  Continuation line one\n  Continuation line two",
        entryIndex: 0,
        sectionStartLine: 3,
        startLine: 4,
        endLine: 7,
      },
    ])
  })

  it("throws when the section does not exist", async () => {
    await expect(
      getMemoryEntries(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Nonexistent section",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'section not found: "Nonexistent section" in About Me/Principles.md. Available sections: Decision heuristics (newest first), Working style (newest first), Empty section (newest first)',
      ),
    )
  })

  it("throws when the section does not exist even with onOrAfter set", async () => {
    await expect(
      getMemoryEntries(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Nonexistent section",
          onOrAfter: "2026-05-01",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'section not found: "Nonexistent section" in About Me/Principles.md. Available sections: Decision heuristics (newest first), Working style (newest first), Empty section (newest first)',
      ),
    )
  })

  it("throws when the memory file does not exist", async () => {
    await expect(
      getMemoryEntries(
        {
          vaultPath: vault,
          file: "Ghost",
          section: "Decision heuristics",
          onOrAfter: "2026-05-01",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('memory file not found: "About Me/Ghost.md"'))
  })

  it("throws on an invalid on_or_after date", async () => {
    await expect(
      getMemoryEntries(
        {
          vaultPath: vault,
          file: "Principles",
          section: "Decision heuristics",
          onOrAfter: "not-a-date",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error("date must be a real ISO calendar date (YYYY-MM-DD, e.g. 2026-07-02)"),
    )
  })

  it("returns entries with correct field shape", async () => {
    const entries = await getMemoryEntries(
      {
        vaultPath: vault,
        file: "Principles",
        section: "Working style",
      },
      logger,
    )
    expect(entries).toEqual([
      {
        section: "Working style (newest first)",
        date: "2026-05-04",
        text: "- **2026-05-04**: Single-purpose files",
        entryIndex: 2,
        sectionStartLine: 11,
        startLine: 12,
        endLine: 13,
      },
    ])
  })

  it("resolves the section name case-insensitively with suffix normalization", async () => {
    const entries = await getMemoryEntries(
      {
        vaultPath: vault,
        file: "Principles",
        section: "working style",
      },
      logger,
    )
    expect(entries).toEqual([
      {
        section: "Working style (newest first)",
        date: "2026-05-04",
        text: "- **2026-05-04**: Single-purpose files",
        entryIndex: 2,
        sectionStartLine: 11,
        startLine: 12,
        endLine: 13,
      },
    ])
  })

  it("returns entries from every section in document order when section is omitted", async () => {
    const entries = await getMemoryEntries(
      {
        vaultPath: vault,
        file: "Principles",
        onOrAfter: "2026-05-01",
      },
      logger,
    )
    expect(entries).toEqual([
      {
        section: "Decision heuristics (newest first)",
        date: "2026-05-06",
        text: "- **2026-05-06**: Secrets invisible at every layer",
        entryIndex: 0,
        sectionStartLine: 7,
        startLine: 8,
        endLine: 9,
      },
      {
        section: "Decision heuristics (newest first)",
        date: "2026-05-05",
        text: "- **2026-05-05**: Least-privilege for AI agents",
        entryIndex: 1,
        sectionStartLine: 7,
        startLine: 9,
        endLine: 10,
      },
      {
        section: "Working style (newest first)",
        date: "2026-05-04",
        text: "- **2026-05-04**: Single-purpose files",
        entryIndex: 2,
        sectionStartLine: 11,
        startLine: 12,
        endLine: 13,
      },
    ])
  })

  it("applies the boundary within every section when section is omitted", async () => {
    const entries = await getMemoryEntries(
      {
        vaultPath: vault,
        file: "Principles",
        onOrAfter: "2026-05-05",
      },
      logger,
    )
    expect(entries).toEqual([
      {
        section: "Decision heuristics (newest first)",
        date: "2026-05-06",
        text: "- **2026-05-06**: Secrets invisible at every layer",
        entryIndex: 0,
        sectionStartLine: 7,
        startLine: 8,
        endLine: 9,
      },
      {
        section: "Decision heuristics (newest first)",
        date: "2026-05-05",
        text: "- **2026-05-05**: Least-privilege for AI agents",
        entryIndex: 1,
        sectionStartLine: 7,
        startLine: 9,
        endLine: 10,
      },
    ])
  })

  // The section read, the write and the delete all use the first H2 a name
  // resolves to; the entries read must not add a second H2 with the same text.
  it("reads only the first of two H2s with the same text for a named section", async () => {
    await writeFile(
      join(vault, "About Me/Twice.md"),
      "# T\n\n## S (newest first)\n- **2026-01-02**: first section\n\n## S (newest first)\n- **2026-01-03**: second section\n",
      "utf8",
    )

    const entries = await getMemoryEntries(
      { vaultPath: vault, file: "Twice", section: "S", onOrAfter: "2026-01-01" },
      logger,
    )

    expect(entries).toEqual([
      {
        section: "S (newest first)",
        date: "2026-01-02",
        text: "- **2026-01-02**: first section",
        entryIndex: 0,
        sectionStartLine: 2,
        startLine: 3,
        endLine: 4,
      },
    ])
  })

  it("keeps document order rather than a global date sort across sections", async () => {
    const entries = await getMemoryEntries(
      {
        vaultPath: vault,
        file: "Opinions",
        onOrAfter: "2026-05-01",
      },
      logger,
    )
    // Dates run 07 → 04 → 07, so any global date sort would reorder them.
    expect(entries).toEqual([
      {
        section: "AI tooling & memory (newest first)",
        date: "2026-05-07",
        text: "- **2026-05-07**: **Research current docs before configuring.** AI agents should consult docs",
        entryIndex: 0,
        sectionStartLine: 3,
        startLine: 4,
        endLine: 5,
      },
      {
        section: "AI tooling & memory (newest first)",
        date: "2026-05-04",
        text: "- **2026-05-04**: **Clean breaks over placeholders.** Remove all references",
        entryIndex: 1,
        sectionStartLine: 3,
        startLine: 5,
        endLine: 6,
      },
      {
        section: "Code patterns (newest first)",
        date: "2026-05-07",
        text: "- **2026-05-07**: **.reduce() over filter/map chains.** Single reduce pass",
        entryIndex: 2,
        sectionStartLine: 7,
        startLine: 8,
        endLine: 9,
      },
    ])
  })

  it("returns an empty array when no section has an entry at or after the boundary", async () => {
    const entries = await getMemoryEntries(
      {
        vaultPath: vault,
        file: "Principles",
        onOrAfter: "2030-01-01",
      },
      logger,
    )
    expect(entries).toEqual([])
  })

  it("returns every entry in document order when section and on_or_after are both omitted", async () => {
    const entries = await getMemoryEntries({ vaultPath: vault, file: "Opinions" }, logger)
    // Dates run 07 → 04 → 07, so any global date sort would reorder them.
    expect(entries).toEqual([
      {
        section: "AI tooling & memory (newest first)",
        date: "2026-05-07",
        text: "- **2026-05-07**: **Research current docs before configuring.** AI agents should consult docs",
        entryIndex: 0,
        sectionStartLine: 3,
        startLine: 4,
        endLine: 5,
      },
      {
        section: "AI tooling & memory (newest first)",
        date: "2026-05-04",
        text: "- **2026-05-04**: **Clean breaks over placeholders.** Remove all references",
        entryIndex: 1,
        sectionStartLine: 3,
        startLine: 5,
        endLine: 6,
      },
      {
        section: "Code patterns (newest first)",
        date: "2026-05-07",
        text: "- **2026-05-07**: **.reduce() over filter/map chains.** Single reduce pass",
        entryIndex: 2,
        sectionStartLine: 7,
        startLine: 8,
        endLine: 9,
      },
    ])
  })

  it("throws when the memory file does not exist and no section is given", async () => {
    await expect(
      getMemoryEntries({ vaultPath: vault, file: "Ghost", onOrAfter: "2026-05-01" }, logger),
    ).rejects.toThrow(new Error('memory file not found: "About Me/Ghost.md"'))
  })
})

describe("memory file with a properties block the server cannot read or keep", () => {
  /** A memory body under a given block, holding one entry deleteMemory can match. */
  const buildMemoryFile = (block: string): string => {
    return `${block}# Broken\n\n## Notes (newest first)\n- **2026-05-05**: kept entry\n`
  }

  const plantBrokenFile = async (content: string): Promise<void> => {
    await writeFile(join(vault, "About Me/Broken.md"), content, "utf8")
    expect(await readFile(join(vault, "About Me/Broken.md"), "utf8")).toBe(content)
  }

  const readBrokenFile = (): Promise<string> => readFile(join(vault, "About Me/Broken.md"), "utf8")

  // Each block is one a rewrite of the properties would refuse; an edit that
  // leaves the properties alone writes it back as it was
  const BLOCK_CASES = [
    { label: "a block that is not valid YAML", block: "---\ntitle: [unclosed\n---\n" },
    { label: "a list block", block: "---\n- a\n- b\n---\n" },
    { label: "a single-value block", block: "---\nJust a paragraph.\n---\n" },
    { label: "an explicitly tagged block", block: "---\nstatus: !done\n---\n" },
    { label: "a comment-only block", block: "---\n# keep\n---\n" },
  ]

  it.each(BLOCK_CASES)("updateMemory appends under $label and keeps it", async ({ block }) => {
    await plantBrokenFile(buildMemoryFile(block))

    await updateMemory(
      {
        vaultPath: vault,
        file: "Broken",
        section: "Notes (newest first)",
        entry: "new entry",
        date: "2026-05-06",
      },
      logger,
    )

    expect(await readBrokenFile()).toBe(
      `${block}# Broken\n\n## Notes (newest first)\n- **2026-05-06**: new entry\n- **2026-05-05**: kept entry\n`,
    )
  })

  it.each(BLOCK_CASES)(
    "updateMemory adds a section under $label and keeps it",
    async ({ block }) => {
      await plantBrokenFile(buildMemoryFile(block))

      await updateMemory(
        {
          vaultPath: vault,
          file: "Broken",
          section: "Brand new section",
          entry: "new entry",
          date: "2026-05-06",
        },
        logger,
      )

      expect(await readBrokenFile()).toBe(
        `${buildMemoryFile(block)}\n## Brand new section (newest first)\n- **2026-05-06**: new entry\n`,
      )
    },
  )

  it.each(BLOCK_CASES)(
    "deleteMemory removes an entry under $label and keeps it",
    async ({ block }) => {
      await plantBrokenFile(buildMemoryFile(block))

      await deleteMemory(
        {
          vaultPath: vault,
          file: "Broken",
          section: "Notes (newest first)",
          date: "2026-05-05",
          entry: "kept entry",
        },
        logger,
      )

      expect(await readBrokenFile()).toBe(`${block}# Broken\n\n## Notes (newest first)\n`)
    },
  )

  it.each(BLOCK_CASES)("listMemoryFiles lists a file holding $label", async ({ block }) => {
    const content = buildMemoryFile(block)
    await plantBrokenFile(content)

    const outlines = await listMemoryFiles({ vaultPath: vault }, logger)

    expect(outlines.find((outline) => outline.file === "Broken")).toEqual({
      file: "Broken",
      title: "Broken",
      bytes: Buffer.byteLength(content, "utf8"),
      entry_policy: "append-only",
      leading_callout: null,
      headings: [
        { level: 1, text: "Broken" },
        { level: 2, text: "Notes (newest first)", entry_count: 1 },
      ],
    })
  })

  it("listMemoryFiles logs the file whose block is not valid YAML", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())
    await plantBrokenFile(buildMemoryFile("---\ntitle: [unclosed\n---\n"))

    await listMemoryFiles({ vaultPath: vault }, logger)

    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith("memory file properties block unreadable", {
      file: "Broken.md",
      error:
        "[Error]: properties block is not valid YAML at line 2, column 17: Flow sequence in block collection must be sufficiently indented and end with a ]",
    })
  })

  it.skipIf(runsAsRoot)(
    "listMemoryFiles still fails when a listed file cannot be read",
    async () => {
      await plantBrokenFile(buildMemoryFile("---\ntitle: [unclosed\n---\n"))
      // afterEach removes the vault; removing a file needs only its folder's permissions
      await chmod(join(vault, "About Me/Broken.md"), 0o000)

      await expect(listMemoryFiles({ vaultPath: vault }, logger)).rejects.toThrow(
        new Error('cannot read memory file "About Me/Broken.md"'),
      )
    },
  )

  it.each(BLOCK_CASES)("getMemory with no file reads a file holding $label", async ({ block }) => {
    await plantBrokenFile(buildMemoryFile(block))
    // Only the planted file stays, so the read returns its body alone
    await rm(join(vault, "About Me/Principles.md"))
    await rm(join(vault, "About Me/Opinions.md"))

    expect(await getMemory({ vaultPath: vault }, logger)).toBe(
      "# Broken\n\n## Notes (newest first)\n- **2026-05-05**: kept entry",
    )
  })

  it.each(BLOCK_CASES)("getMemory for the file reads a file holding $label", async ({ block }) => {
    await plantBrokenFile(buildMemoryFile(block))

    expect(await getMemory({ vaultPath: vault, file: "Broken" }, logger)).toBe(
      "# Broken\n\n## Notes (newest first)\n- **2026-05-05**: kept entry",
    )
  })

  it.each(BLOCK_CASES)("getMemory for a section reads a file holding $label", async ({ block }) => {
    await plantBrokenFile(buildMemoryFile(block))

    expect(await getMemory({ vaultPath: vault, file: "Broken", section: "Notes" }, logger)).toBe(
      "- **2026-05-05**: kept entry",
    )
  })

  it.each(BLOCK_CASES)("getMemoryEntries reads a file holding $label", async ({ block }) => {
    await plantBrokenFile(buildMemoryFile(block))

    expect(
      await getMemoryEntries({ vaultPath: vault, file: "Broken", onOrAfter: "2026-01-01" }, logger),
    ).toEqual([
      {
        section: "Notes (newest first)",
        date: "2026-05-05",
        text: "- **2026-05-05**: kept entry",
        entryIndex: 0,
        sectionStartLine: 2,
        startLine: 3,
        endLine: 4,
      },
    ])
  })

  /** An empty block followed by body --- lines: a rewrite of the properties
   *  would write no block, so the body's --- lines would become the file's
   *  first block. A kept block stays above them. */
  const STACKED_BLOCK_PREFIX = "---\n---\n---\nJust a paragraph.\n---\n"

  it("updateMemory keeps an empty block above the body's --- lines", async () => {
    await plantBrokenFile(buildMemoryFile(STACKED_BLOCK_PREFIX))

    await updateMemory(
      {
        vaultPath: vault,
        file: "Broken",
        section: "Notes (newest first)",
        entry: "new entry",
        date: "2026-05-06",
      },
      logger,
    )

    expect(await readBrokenFile()).toBe(
      `${STACKED_BLOCK_PREFIX}# Broken\n\n## Notes (newest first)\n- **2026-05-06**: new entry\n- **2026-05-05**: kept entry\n`,
    )
  })

  it("deleteMemory keeps an empty block above the body's --- lines", async () => {
    await plantBrokenFile(buildMemoryFile(STACKED_BLOCK_PREFIX))

    await deleteMemory(
      {
        vaultPath: vault,
        file: "Broken",
        section: "Notes (newest first)",
        date: "2026-05-05",
        entry: "kept entry",
      },
      logger,
    )

    expect(await readBrokenFile()).toBe(
      `${STACKED_BLOCK_PREFIX}# Broken\n\n## Notes (newest first)\n`,
    )
  })

  /** The YAML parser reads `# scope\rnote: kept` as one comment line, so the
   *  block holds only `a`; an LF in place of the CR would add a `note` property. */
  const CR_INSIDE_LINE_BLOCK = "---\n# scope\rnote: kept\na: 1\n---\n"

  it("updateMemory keeps a carriage return inside a properties line as written", async () => {
    await plantBrokenFile(buildMemoryFile(CR_INSIDE_LINE_BLOCK))

    await updateMemory(
      {
        vaultPath: vault,
        file: "Broken",
        section: "Notes (newest first)",
        entry: "new entry",
        date: "2026-05-06",
      },
      logger,
    )

    expect(await readBrokenFile()).toBe(
      `${CR_INSIDE_LINE_BLOCK}# Broken\n\n## Notes (newest first)\n- **2026-05-06**: new entry\n- **2026-05-05**: kept entry\n`,
    )
  })

  it("deleteMemory keeps a carriage return inside a properties line as written", async () => {
    await plantBrokenFile(buildMemoryFile(CR_INSIDE_LINE_BLOCK))

    await deleteMemory(
      {
        vaultPath: vault,
        file: "Broken",
        section: "Notes (newest first)",
        date: "2026-05-05",
        entry: "kept entry",
      },
      logger,
    )

    expect(await readBrokenFile()).toBe(
      `${CR_INSIDE_LINE_BLOCK}# Broken\n\n## Notes (newest first)\n`,
    )
  })

  // Each file has no properties block as written, but its opening lines would
  // become one once saved: the save drops one of two BOMs, or one of two CRs
  const OPENS_A_BLOCK_WHEN_SAVED_CASES = [
    { label: "two leading BOMs", prefix: "\uFEFF\uFEFF---\ntitle: [unclosed\n---\n" },
    { label: "a first line of --- and two CRs", prefix: "---\r\r\ntitle: [unclosed\n---\n" },
  ]

  /** The refusal each case expects. The class matters as well as the message:
   *  the tool boundary picks the repair step by it, and toThrow compares only
   *  the message. */
  const OPENS_A_BLOCK_REFUSAL = {
    isOpeningBlockRefusal: true,
    message:
      'memory file "About Me/Broken.md": the note would open with a properties block the server cannot keep: properties block is not valid YAML at line 2, column 17: Flow sequence in block collection must be sufficiently indented and end with a ]',
  }

  /** Awaits a call that must reject and returns its class check and message. */
  const describeRejection = async (
    pending: Promise<unknown>,
  ): Promise<{ isOpeningBlockRefusal: boolean; message: string | null }> => {
    try {
      await pending
    } catch (error) {
      return {
        isOpeningBlockRefusal: error instanceof UnkeepableOpeningBlockError,
        message: error instanceof Error ? error.message : null,
      }
    }
    throw new Error("expected the call to reject, but it resolved")
  }

  it.each(OPENS_A_BLOCK_WHEN_SAVED_CASES)(
    "updateMemory refuses a file with $label and leaves it unchanged",
    async ({ prefix }) => {
      const content = buildMemoryFile(prefix)
      await plantBrokenFile(content)

      const refusal = await describeRejection(
        updateMemory(
          {
            vaultPath: vault,
            file: "Broken",
            section: "Notes (newest first)",
            entry: "new entry",
            date: "2026-05-06",
          },
          logger,
        ),
      )

      expect(refusal).toEqual(OPENS_A_BLOCK_REFUSAL)
      expect(await readBrokenFile()).toBe(content)
    },
  )

  it.each(OPENS_A_BLOCK_WHEN_SAVED_CASES)(
    "updateMemory refuses a new section in a file with $label and leaves it unchanged",
    async ({ prefix }) => {
      const content = buildMemoryFile(prefix)
      await plantBrokenFile(content)

      const refusal = await describeRejection(
        updateMemory(
          {
            vaultPath: vault,
            file: "Broken",
            section: "Brand new section",
            entry: "new entry",
            date: "2026-05-06",
          },
          logger,
        ),
      )

      expect(refusal).toEqual(OPENS_A_BLOCK_REFUSAL)
      expect(await readBrokenFile()).toBe(content)
    },
  )

  it.each(OPENS_A_BLOCK_WHEN_SAVED_CASES)(
    "deleteMemory refuses a file with $label and leaves it unchanged",
    async ({ prefix }) => {
      const content = buildMemoryFile(prefix)
      await plantBrokenFile(content)

      const refusal = await describeRejection(
        deleteMemory(
          {
            vaultPath: vault,
            file: "Broken",
            section: "Notes (newest first)",
            date: "2026-05-05",
            entry: "kept entry",
          },
          logger,
        ),
      )

      expect(refusal).toEqual(OPENS_A_BLOCK_REFUSAL)
      expect(await readBrokenFile()).toBe(content)
    },
  )
})

describe("over-long memory file names", () => {
  // "About Me/" (9 bytes) + name + ".md" (3 bytes) makes 4,096 bytes, one more
  // than the longest path Linux accepts (PATH_MAX less its terminating NUL)
  const tooLongName = "a".repeat(4096 - 12)
  const tooLongRefusal = new Error(`ENAMETOOLONG: name too long, 'About Me/${tooLongName}.md'`)

  it("updateMemory refuses a name whose memory path is 4,096 bytes and writes nothing", async () => {
    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: tooLongName,
          section: "Decision heuristics (newest first)",
          entry: "valid entry",
          date: "2026-07-02",
        },
        logger,
      ),
    ).rejects.toThrow(tooLongRefusal)
    expect((await readdir(join(vault, "About Me"))).toSorted()).toEqual([
      "Opinions.md",
      "Principles.md",
    ])
  })

  it("updateMemory passes a name whose memory path is exactly 4,095 bytes on to the filesystem", async () => {
    // The check measures the vault-relative path, so this name passes it. The
    // read then fails, because the file name exceeds the per-name limit (255
    // bytes on ext4)
    const longestAcceptedName = "a".repeat(4095 - 12)

    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: longestAcceptedName,
          section: "Decision heuristics (newest first)",
          entry: "valid entry",
          date: "2026-07-02",
        },
        logger,
      ),
    ).rejects.toThrow(new Error(`cannot read memory file "About Me/${longestAcceptedName}.md"`))
  })

  it("deleteMemory refuses a name whose memory path is 4,096 bytes", async () => {
    await expect(
      deleteMemory(
        {
          vaultPath: vault,
          file: tooLongName,
          section: "Decision heuristics (newest first)",
          date: "2026-05-06",
          entry: "Secrets invisible at every layer",
        },
        logger,
      ),
    ).rejects.toThrow(tooLongRefusal)
  })

  it("getMemory keeps its read-failure message for a name whose memory path is 4,096 bytes", async () => {
    // Reads take no lock, so the length check does not run and the filesystem's
    // refusal surfaces under the read wrapper's own message
    await expect(getMemory({ vaultPath: vault, file: tooLongName }, logger)).rejects.toThrow(
      new Error(`cannot read memory file "About Me/${tooLongName}.md"`),
    )
  })

  it("keeps the separator refusal for an over-long name holding a separator", async () => {
    const file = `../${tooLongName}`

    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file,
          section: "Decision heuristics (newest first)",
          entry: "valid entry",
          date: "2026-07-02",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(`memory file must be a bare name without path separators: "${file}"`),
    )
  })
})

describe("memory file names holding a NUL character", () => {
  it("getMemory keeps its read-failure message for a name holding a NUL", async () => {
    // The filesystem's refusal surfaces under the read wrapper's own message
    await expect(getMemory({ vaultPath: vault, file: "Bad\u0000Name" }, logger)).rejects.toThrow(
      new Error('cannot read memory file "About Me/Bad\u0000Name.md"'),
    )
  })
})

/**
 * Runs one memory write in a child process with a name made of a million
 * out-of-order combining marks, and prints "refused" when it throws the
 * length refusal for that name. Without the check before the write lock,
 * case-folding the lock key stalls for minutes, so the deadline's SIGKILL
 * fails the test instead of hanging the suite. `memoryCall` is an
 * expression that may use `vaultPath`, `file`, `store` and `logger`.
 */
const runMemoryWriteInChild = (memoryCall: string): string => {
  const memoryStoreUrl = new URL("../memory-store.ts", import.meta.url).href
  const loggerUrl = new URL("../../../logger.ts", import.meta.url).href

  return runScriptInChild(
    `
      import { mkdtemp, mkdir, rm } from "node:fs/promises";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      import { createMemoryStore } from ${JSON.stringify(memoryStoreUrl)};
      import { logger } from ${JSON.stringify(loggerUrl)};
      const vaultPath = await mkdtemp(join(tmpdir(), "memory-long-name-"));
      await mkdir(join(vaultPath, "About Me"));
      const store = createMemoryStore({ memoryDir: "About Me" });
      const file = "a" + "\\u0316\\u0301".repeat(500000);
      try {
        await (${memoryCall});
        process.stdout.write("not refused");
      } catch (error) {
        const refused = error.message === "ENAMETOOLONG: name too long, 'About Me/" + file + ".md'";
        process.stdout.write(refused ? "refused" : "other error: " + error.message.slice(0, 200));
      } finally {
        await rm(vaultPath, { recursive: true, force: true });
      }
    `,
  )
}

describe("over-long memory file names within a child deadline", () => {
  it(
    "updateMemory refuses a million-character combining-mark name",
    () => {
      const output = runMemoryWriteInChild(
        `store.updateMemory({ vaultPath, file, section: "Notes", entry: "x", date: "2026-07-02" }, logger)`,
      )

      expect(output).toBe("refused")
    },
    CHILD_DEADLINE_MS + 5_000,
  )

  it(
    "deleteMemory refuses a million-character combining-mark name",
    () => {
      const output = runMemoryWriteInChild(
        `store.deleteMemory({ vaultPath, file, section: "Notes", date: "2026-07-02", entry: "x" }, logger)`,
      )

      expect(output).toBe("refused")
    },
    CHILD_DEADLINE_MS + 5_000,
  )
})

/** A quadratic scan of a run this long takes minutes; a linear one takes
 *  milliseconds. */
const LONG_RUN_LENGTH = 1_000_000

describe("updateMemory with a long new section name", () => {
  it(
    "creates a section whose name holds a million-space run within a child deadline",
    async () => {
      const memoryStoreUrl = new URL("../memory-store.ts", import.meta.url).href
      execFileSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          `
      import { createMemoryStore } from ${JSON.stringify(memoryStoreUrl)};
      const silentLogger = new Proxy({}, {
        get: (_target, property) => (property === "child" ? () => silentLogger : () => {}),
      });
      const { updateMemory } = createMemoryStore({ memoryDir: "About Me" });
      await updateMemory(
        {
          vaultPath: ${JSON.stringify(vault)},
          file: "Principles",
          section: 'a' + ' '.repeat(${LONG_RUN_LENGTH}) + 'b',
          entry: "long section probe",
          date: "2026-05-08",
          changeRecorder: { recordChange: ({ applyChange }) => applyChange() },
        },
        silentLogger,
      );
    `,
        ],
        { encoding: "utf8", timeout: CHILD_DEADLINE_MS, killSignal: "SIGKILL" },
      )

      const content = await readFile(join(vault, "About Me/Principles.md"), "utf8")
      const expectedContent = `${PRINCIPLES_MD}\n## a${" ".repeat(LONG_RUN_LENGTH)}b (newest first)\n- **2026-05-08**: long section probe\n`

      // A boolean keeps a million-character diff out of a failure report.
      expect(content === expectedContent).toBe(true)
    },
    CHILD_DEADLINE_MS + 5_000,
  )

  it(
    "checks a million-character name against a same-length existing section within a child deadline",
    async () => {
      const existingSection = "a".repeat(LONG_RUN_LENGTH)
      const requestedSection = `${"a".repeat(LONG_RUN_LENGTH - 3)}bcd`
      const contentBefore = `${PRINCIPLES_MD}\n## ${existingSection} (newest first)\n- **2026-05-07**: existing long entry\n`
      await writeFile(join(vault, "About Me/Principles.md"), contentBefore, "utf8")
      const memoryStoreUrl = new URL("../memory-store.ts", import.meta.url).href
      execFileSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          `
      import { createMemoryStore } from ${JSON.stringify(memoryStoreUrl)};
      const silentLogger = new Proxy({}, {
        get: (_target, property) => (property === "child" ? () => silentLogger : () => {}),
      });
      const { updateMemory } = createMemoryStore({ memoryDir: "About Me" });
      await updateMemory(
        {
          vaultPath: ${JSON.stringify(vault)},
          file: "Principles",
          section: 'a'.repeat(${LONG_RUN_LENGTH - 3}) + 'bcd',
          entry: "near-miss probe",
          date: "2026-05-08",
          changeRecorder: { recordChange: ({ applyChange }) => applyChange() },
        },
        silentLogger,
      );
    `,
        ],
        { encoding: "utf8", timeout: CHILD_DEADLINE_MS, killSignal: "SIGKILL" },
      )

      // Three edits apart, past the long-name budget of 2, so the request is
      // a new section rather than a near miss of the existing one.
      const content = await readFile(join(vault, "About Me/Principles.md"), "utf8")
      const expectedContent = `${contentBefore}\n## ${requestedSection} (newest first)\n- **2026-05-08**: near-miss probe\n`

      // A boolean keeps a million-character diff out of a failure report.
      expect(content === expectedContent).toBe(true)
    },
    CHILD_DEADLINE_MS + 5_000,
  )
})

describe("memory names judged by the file they open", () => {
  // "alias-of-secret.md" is a name the memory folder does not list, whose
  // lstat the stub answers with a hidden memory file's identity, as a mount
  // that opens one file under two names would. Nothing exists at it for any
  // other call.
  const HIDDEN_CONTENT = "# Hidden\n\n## Notes (newest first)\n- **2026-05-05**: hidden entry\n"
  const hiddenAliasError = new Error(
    'memory file must not start with a dot: "alias-of-secret" would be a hidden file',
  )

  const createHiddenAlias = async (): Promise<void> => {
    await writeFile(join(vault, "About Me", ".secret.md"), HIDDEN_CONTENT, "utf8")
    stubLstatAliases(
      new Map([
        [join(vault, "About Me", "alias-of-secret.md"), join(vault, "About Me", ".secret.md")],
      ]),
    )
  }

  it("getMemory refuses a name that opens a hidden file before reading", async () => {
    await createHiddenAlias()

    await expect(getMemory({ vaultPath: vault, file: "alias-of-secret" }, logger)).rejects.toThrow(
      hiddenAliasError,
    )
    expect(readFile).not.toHaveBeenCalledWith(join(vault, "About Me", "alias-of-secret.md"), "utf8")
  })

  it("getMemoryEntries refuses a name that opens a hidden file before reading", async () => {
    await createHiddenAlias()

    await expect(
      getMemoryEntries({ vaultPath: vault, file: "alias-of-secret" }, logger),
    ).rejects.toThrow(hiddenAliasError)
    expect(readFile).not.toHaveBeenCalledWith(join(vault, "About Me", "alias-of-secret.md"), "utf8")
  })

  it("updateMemory refuses a name that opens a hidden file and writes nothing", async () => {
    await createHiddenAlias()

    await expect(
      updateMemory(
        {
          vaultPath: vault,
          file: "alias-of-secret",
          section: "Notes (newest first)",
          entry: "new entry",
          date: "2026-05-08",
        },
        logger,
      ),
    ).rejects.toThrow(hiddenAliasError)
    expect((await readdir(join(vault, "About Me"))).toSorted()).toEqual([
      ".secret.md",
      "Opinions.md",
      "Principles.md",
    ])
    expect(await readFile(join(vault, "About Me", ".secret.md"), "utf8")).toBe(HIDDEN_CONTENT)
  })

  it("deleteMemory refuses a name that opens a hidden file and leaves it", async () => {
    await createHiddenAlias()

    await expect(
      deleteMemory(
        {
          vaultPath: vault,
          file: "alias-of-secret",
          section: "Notes (newest first)",
          date: "2026-05-05",
          entry: "hidden entry",
        },
        logger,
      ),
    ).rejects.toThrow(hiddenAliasError)
    expect(await readFile(join(vault, "About Me", ".secret.md"), "utf8")).toBe(HIDDEN_CONTENT)
    expect(readFile).not.toHaveBeenCalledWith(join(vault, "About Me", "alias-of-secret.md"), "utf8")
  })

  it("wraps a walk that matches no listed name as a memory read failure and logs the walk's error", async () => {
    await writeFile(join(vault, "Elsewhere.md"), "elsewhere", "utf8")
    stubLstatAliases(
      new Map([[join(vault, "About Me", "alias-of-elsewhere.md"), join(vault, "Elsewhere.md")]]),
    )
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    await expect(
      getMemory({ vaultPath: vault, file: "alias-of-elsewhere" }, logger),
    ).rejects.toThrow(new Error('cannot read memory file "About Me/alias-of-elsewhere.md"'))
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith("cannot read memory file", {
      file: "alias-of-elsewhere.md",
      error:
        '[Error]: ENOENT: "alias-of-elsewhere.md" matches no name its folder lists; use the spelling a listing returns',
    })
  })
})

describe("version history", () => {
  const PRINCIPLES = "# Principles\n\n## Style (newest first)\n\n- **2026-05-01**: Be plain\n"
  const memoryStore = createRecordedMemoryStore({ memoryDir: "About Me" })

  it.each([
    { label: "an entry is added", section: "Style" },
    { label: "a section is added", section: "Tools" },
  ])("keeps a memory file's earlier text when $label", async ({ section }) => {
    const {
      describeHistory,
      isUnchangedSinceLastRecord,
      startCall,
      vaultPath,
      writeOutsideServer,
    } = await createTestHistory()
    await writeOutsideServer("About Me/Principles.md", PRINCIPLES)

    await memoryStore.updateMemory(
      {
        vaultPath,
        file: "Principles",
        section,
        entry: "Say it once",
        changeRecorder: startCall("vault_update_memory"),
      },
      logger,
    )

    expect(describeHistory("About Me/Principles.md")).toEqual([
      {
        changeKind: "edited",
        path: "About Me/Principles.md",
        tool: "vault_update_memory",
        earlierText: PRINCIPLES,
      },
    ])
    expect(await isUnchangedSinceLastRecord("About Me/Principles.md")).toBe(true)
  })

  it("records a memory file that an entry starts", async () => {
    const { describeHistory, isUnchangedSinceLastRecord, startCall, vaultPath } =
      await createTestHistory()

    await memoryStore.updateMemory(
      {
        vaultPath,
        file: "Opinions",
        section: "Tools",
        entry: "Say it once",
        changeRecorder: startCall("vault_update_memory"),
      },
      logger,
    )

    expect(describeHistory("About Me/Opinions.md")).toEqual([
      {
        changeKind: "created",
        path: "About Me/Opinions.md",
        tool: "vault_update_memory",
        earlierText: null,
      },
    ])
    expect(await isUnchangedSinceLastRecord("About Me/Opinions.md")).toBe(true)
  })

  it("keeps a memory file's earlier text when an entry is deleted", async () => {
    const {
      describeHistory,
      isUnchangedSinceLastRecord,
      startCall,
      vaultPath,
      writeOutsideServer,
    } = await createTestHistory()
    await writeOutsideServer("About Me/Principles.md", PRINCIPLES)

    await memoryStore.deleteMemory(
      {
        vaultPath,
        file: "Principles",
        section: "Style",
        date: "2026-05-01",
        entry: "Be plain",
        changeRecorder: startCall("vault_delete_memory"),
      },
      logger,
    )

    expect(describeHistory("About Me/Principles.md")).toEqual([
      {
        changeKind: "edited",
        path: "About Me/Principles.md",
        tool: "vault_delete_memory",
        earlierText: PRINCIPLES,
      },
    ])
    expect(await isUnchangedSinceLastRecord("About Me/Principles.md")).toBe(true)
  })
})
