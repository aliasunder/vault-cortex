import type { Dirent } from "node:fs"
import { describe, it, expect, onTestFinished, vi } from "vitest"
import {
  chmod,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
  mkdir,
} from "node:fs/promises"
import { join, relative } from "node:path"
import { tmpdir } from "node:os"

// Every node:fs/promises export becomes a pass-through spy, so the real
// filesystem answers every call except the one a test overrides.
vi.mock("node:fs/promises", { spy: true })
import {
  readFileOrNull,
  readFileBytePrefixOrNull,
  readFileTextPrefix,
  readDescendantEntries,
  readDescendantEntriesOrNull,
  realpathOrNull,
  lstatOrNull,
  statOrNull,
} from "../fs.js"
import { runsAsRoot } from "../../__tests__/runs-as-root.js"

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "utils-fs-test-"))
  onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

/** A folder nobody can enter, so any access through it fails with EACCES —
 *  the error class the helpers must still propagate. Permissions are restored
 *  before the temp dir is removed. */
const makeUnreadableDir = async (parent: string): Promise<string> => {
  const dir = join(parent, "locked")
  await mkdir(dir)
  await writeFile(join(dir, "inner.md"), "x", "utf8")
  await chmod(dir, 0o000)
  onTestFinished(async () => {
    await chmod(dir, 0o700)
  })
  return dir
}

/** The error Node raises when a system call is refused, for a whole-error comparison. */
const permissionDenied = (params: { syscall: string; path: string }): Error => {
  const { syscall, path } = params
  return Object.assign(new Error(`EACCES: permission denied, ${syscall} '${path}'`), {
    errno: -13,
    code: "EACCES",
    syscall,
    path,
  })
}

describe("readFileOrNull", () => {
  it("returns the file contents when the file exists", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "note.md")
    await writeFile(path, "hello", "utf8")
    expect(await readFileOrNull(path)).toBe("hello")
  })

  it("returns null when the file does not exist", async () => {
    const dir = await makeTempDir()
    expect(await readFileOrNull(join(dir, "missing.md"))).toBeNull()
  })

  it("returns null when a parent of the path is a file", async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, "note.md")
    await writeFile(filePath, "x", "utf8")
    expect(await readFileOrNull(join(filePath, "child.md"))).toBeNull()
  })

  it("returns null when the path is a folder", async () => {
    const dir = await makeTempDir()
    expect(await readFileOrNull(dir)).toBeNull()
  })

  it.skipIf(runsAsRoot)(
    "rethrows a permission error rather than swallowing it as missing",
    async () => {
      const dir = await makeTempDir()
      const lockedPath = join(await makeUnreadableDir(dir), "inner.md")
      await expect(readFileOrNull(lockedPath)).rejects.toThrow(
        permissionDenied({ syscall: "open", path: lockedPath }),
      )
    },
  )
})

describe("readFileTextPrefix", () => {
  it("returns the whole text of a file shorter than maxBytes", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "short.log")
    await writeFile(path, "short line\n", "utf8")

    expect(await readFileTextPrefix({ path, maxBytes: 100 })).toBe("short line\n")
  })

  it("returns an empty string for an empty file", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "empty.log")
    await writeFile(path, "", "utf8")

    expect(await readFileTextPrefix({ path, maxBytes: 100 })).toBe("")
  })

  it("reads the start of a file too large to load whole", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "huge.log")
    await writeFile(path, "first line\n", "utf8")
    // A sparse 3 GiB file takes no disk space, and readFile refuses any file over 2 GiB
    await truncate(path, 3 * 1024 ** 3)

    expect(await readFileTextPrefix({ path, maxBytes: 11 })).toBe("first line\n")
  })

  it("returns an empty string for a maxBytes below one byte", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "short.log")
    await writeFile(path, "short line\n", "utf8")

    expect(await readFileTextPrefix({ path, maxBytes: 0 })).toBe("")
    expect(await readFileTextPrefix({ path, maxBytes: 0.5 })).toBe("")
  })

  it("reads whole bytes only when maxBytes has a fraction", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "short.log")
    await writeFile(path, "short line\n", "utf8")

    expect(await readFileTextPrefix({ path, maxBytes: 2.5 })).toBe("sh")
  })

  it("returns only the first maxBytes of a longer file", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "long.log")
    await writeFile(path, "0123456789abcdef", "utf8")

    expect(await readFileTextPrefix({ path, maxBytes: 10 })).toBe("0123456789")
  })

  it("leaves out a character the cut splits instead of ending in a replacement character", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "accent.log")
    // "é" is the two bytes 0xC3 0xA9, so a 3-byte cut keeps only its first byte
    await writeFile(path, "abé", "utf8")

    expect(await readFileTextPrefix({ path, maxBytes: 3 })).toBe("ab")
  })

  it("replaces an unfinished character at the end of the file, as readFile does", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "unfinished.log")
    // 0xE2 0x82 starts a three-byte character that the file never finishes
    await writeFile(path, Buffer.from([0x61, 0x62, 0xe2, 0x82]))

    expect(await readFileTextPrefix({ path, maxBytes: 100 })).toBe("ab\uFFFD")
  })

  it("replaces an unfinished character at the end of a file exactly maxBytes long", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "exact.log")
    // The file ends at the limit, so nothing is cut and readFile's decoding applies
    await writeFile(path, Buffer.from([0x61, 0x62, 0xe2, 0x82]))

    expect(await readFileTextPrefix({ path, maxBytes: 4 })).toBe("ab\uFFFD")
  })

  it("keeps a byte-order mark and replaces an invalid byte, as readFile does", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "latin1.log")
    // 0xEF 0xBB 0xBF is the UTF-8 byte-order mark; 0xE9 alone is never valid UTF-8
    await writeFile(path, Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0xe9, 0x62]))

    expect(await readFileTextPrefix({ path, maxBytes: 100 })).toBe("\uFEFFa\uFFFDb")
  })

  it("rejects when no file exists at the path", async () => {
    const dir = await makeTempDir()
    const missingPath = join(dir, "missing.log")

    // Node reports ENOENT as errno -2 on both Linux and macOS
    const missingFileError = Object.assign(
      new Error(`ENOENT: no such file or directory, open '${missingPath}'`),
      { errno: -2, code: "ENOENT", syscall: "open", path: missingPath },
    )

    await expect(readFileTextPrefix({ path: missingPath, maxBytes: 100 })).rejects.toThrow(
      missingFileError,
    )
  })
})

describe("readFileBytePrefixOrNull", () => {
  it("returns the first maxBytes of a longer file", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "data.bin")
    await writeFile(path, Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04]))

    expect(await readFileBytePrefixOrNull({ path, maxBytes: 3 })).toEqual(
      Buffer.from([0x00, 0x01, 0x02]),
    )
  })

  it("returns the whole file when it is shorter than maxBytes", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "short.bin")
    await writeFile(path, Buffer.from([0x61, 0x00]))

    expect(await readFileBytePrefixOrNull({ path, maxBytes: 100 })).toEqual(
      Buffer.from([0x61, 0x00]),
    )
  })

  it("reads the start of a file too large to load whole", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "huge.bin")
    await writeFile(path, "head", "utf8")
    // A sparse 3 GiB file takes no disk space, and readFile refuses any file over 2 GiB
    await truncate(path, 3 * 1024 ** 3)

    expect(await readFileBytePrefixOrNull({ path, maxBytes: 4 })).toEqual(Buffer.from("head"))
  })

  it("returns an empty buffer for a maxBytes below one byte", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "short.bin")
    await writeFile(path, "abc", "utf8")

    expect(await readFileBytePrefixOrNull({ path, maxBytes: 0.5 })).toEqual(Buffer.alloc(0))
  })

  it("returns null when the file does not exist", async () => {
    const dir = await makeTempDir()

    expect(await readFileBytePrefixOrNull({ path: join(dir, "missing.bin"), maxBytes: 8 })).toBe(
      null,
    )
  })

  it("returns null when a parent of the path is a file", async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, "data.bin")
    await writeFile(filePath, "x", "utf8")

    expect(await readFileBytePrefixOrNull({ path: join(filePath, "child"), maxBytes: 8 })).toBe(
      null,
    )
  })

  it.skipIf(runsAsRoot)(
    "rethrows a permission error rather than swallowing it as missing",
    async () => {
      const dir = await makeTempDir()
      const lockedPath = join(await makeUnreadableDir(dir), "inner.md")

      await expect(readFileBytePrefixOrNull({ path: lockedPath, maxBytes: 8 })).rejects.toThrow(
        permissionDenied({ syscall: "open", path: lockedPath }),
      )
    },
  )
})

/** Each entry as its path under `root`, marked "/" for a folder and "@" for a symlink. */
const describeEntries = (root: string, entries: ReadonlyArray<Dirent>): string[] => {
  return entries.map((entry) => {
    const entryPath = relative(root, join(entry.parentPath, entry.name))

    if (entry.isDirectory()) return `${entryPath}/`
    return entry.isSymbolicLink() ? `${entryPath}@` : entryPath
  })
}

/** Makes the next readdir call return `entries`; later calls read the disk. The
 *  type argument picks the readdir overload that returns Dirents. */
const mockNextFolderRead = (entries: Dirent[]): void => {
  vi.mocked<(path: string, options: { withFileTypes: true }) => Promise<Dirent[]>>(
    readdir,
  ).mockResolvedValueOnce(entries)
}

/** Makes the next readdir call fail as it does on a disk that reports no entry
 *  types, when the entry at `entryPath` is deleted before Node looks it up. */
const mockEntryDeletedDuringNextFolderRead = (entryPath: string): Error => {
  const lookupError = Object.assign(
    new Error(`ENOENT: no such file or directory, lstat '${entryPath}'`),
    { errno: -2, code: "ENOENT", syscall: "lstat", path: entryPath },
  )
  vi.mocked(readdir).mockRejectedValueOnce(lookupError)
  return lookupError
}

describe("readDescendantEntries", () => {
  it("returns every file and folder at any depth", async () => {
    const dir = await makeTempDir()
    await mkdir(join(dir, "projects", "archive"), { recursive: true })
    await mkdir(join(dir, "empty"))
    await writeFile(join(dir, "root.md"), "x", "utf8")
    await writeFile(join(dir, "projects", "plan.md"), "x", "utf8")
    await writeFile(join(dir, "projects", "archive", "old.md"), "x", "utf8")

    const entries = await readDescendantEntries(dir)

    expect(describeEntries(dir, entries).toSorted()).toEqual([
      "empty/",
      "projects/",
      "projects/archive/",
      "projects/archive/old.md",
      "projects/plan.md",
      "root.md",
    ])
  })

  it("returns a symlinked folder as the link, without its contents", async () => {
    const dir = await makeTempDir()
    await mkdir(join(dir, "real"))
    await writeFile(join(dir, "real", "note.md"), "x", "utf8")
    await symlink("real", join(dir, "linked"))

    const entries = await readDescendantEntries(dir)

    expect(describeEntries(dir, entries).toSorted()).toEqual(["linked@", "real/", "real/note.md"])
  })

  it("returns each entry once when a symlink points back at a parent folder", async () => {
    const dir = await makeTempDir()
    await mkdir(join(dir, "sub"))
    await writeFile(join(dir, "sub", "note.md"), "x", "utf8")
    // One loop link only: a walk that follows links never ends on two, and
    // uses up the machine's memory instead of failing the test.
    await symlink("..", join(dir, "sub", "loop"))

    const entries = await readDescendantEntries(dir)

    expect(describeEntries(dir, entries).toSorted()).toEqual(["sub/", "sub/loop@", "sub/note.md"])
  })

  it("returns the other entries when a subfolder is deleted during the walk", async () => {
    const dir = await makeTempDir()
    await mkdir(join(dir, "deleted"))
    await mkdir(join(dir, "kept"))
    await writeFile(join(dir, "kept", "note.md"), "x", "utf8")
    // The walk's first read returns the folder as it was before the deletion
    const entriesBeforeDeletion = await readdir(dir, { withFileTypes: true })
    await rm(join(dir, "deleted"), { recursive: true })
    mockNextFolderRead(entriesBeforeDeletion)

    const entries = await readDescendantEntries(dir)

    expect(describeEntries(dir, entries).toSorted()).toEqual(["deleted/", "kept/", "kept/note.md"])
  })

  it("returns the other entries when a file replaces a subfolder during the walk", async () => {
    const dir = await makeTempDir()
    await mkdir(join(dir, "kept"))
    await mkdir(join(dir, "replaced"))
    await writeFile(join(dir, "kept", "note.md"), "x", "utf8")
    const entriesBeforeReplacement = await readdir(dir, { withFileTypes: true })
    await rm(join(dir, "replaced"), { recursive: true })
    await writeFile(join(dir, "replaced"), "now a file", "utf8")
    mockNextFolderRead(entriesBeforeReplacement)

    const entries = await readDescendantEntries(dir)

    expect(describeEntries(dir, entries).toSorted()).toEqual(["kept/", "kept/note.md", "replaced/"])
  })

  it("rejects when an entry's lookup fails in a subfolder that is still there", async () => {
    const dir = await makeTempDir()
    await mkdir(join(dir, "sub"))
    await writeFile(join(dir, "sub", "note.md"), "x", "utf8")
    mockNextFolderRead(await readdir(dir, { withFileTypes: true }))
    const lookupError = mockEntryDeletedDuringNextFolderRead(join(dir, "sub", "save.tmp"))

    await expect(readDescendantEntries(dir)).rejects.toThrow(lookupError)
  })

  it("rejects when the folder does not exist", async () => {
    const missingPath = join(await makeTempDir(), "nope")

    await expect(readDescendantEntries(missingPath)).rejects.toMatchObject({
      code: "ENOENT",
      syscall: "scandir",
      path: missingPath,
    })
  })
})

describe("readDescendantEntriesOrNull", () => {
  it("returns every entry at any depth when the directory exists", async () => {
    const dir = await makeTempDir()
    await mkdir(join(dir, "sub"))
    await writeFile(join(dir, "sub", "a.md"), "x", "utf8")
    const entries = await readDescendantEntriesOrNull(dir)
    expect(describeEntries(dir, entries ?? []).toSorted()).toEqual(["sub/", "sub/a.md"])
  })

  it("returns null when the directory does not exist", async () => {
    const dir = await makeTempDir()
    expect(await readDescendantEntriesOrNull(join(dir, "nope"))).toBeNull()
  })

  it("returns null when the path names a file, not a directory", async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, "note.md")
    await writeFile(filePath, "x", "utf8")
    expect(await readDescendantEntriesOrNull(filePath)).toBeNull()
  })

  it("returns null when a parent of the path is a file", async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, "note.md")
    await writeFile(filePath, "x", "utf8")
    expect(await readDescendantEntriesOrNull(join(filePath, "child"))).toBeNull()
  })

  it("rejects, not null, when an entry's lookup fails in a folder that is still there", async () => {
    const dir = await makeTempDir()
    const lookupError = mockEntryDeletedDuringNextFolderRead(join(dir, "save.tmp"))

    await expect(readDescendantEntriesOrNull(dir)).rejects.toThrow(lookupError)
  })

  it("rejects, not null, when an entry's lookup fails in a subfolder", async () => {
    const dir = await makeTempDir()
    await mkdir(join(dir, "sub"))
    mockNextFolderRead(await readdir(dir, { withFileTypes: true }))
    const lookupError = mockEntryDeletedDuringNextFolderRead(join(dir, "sub", "save.tmp"))

    await expect(readDescendantEntriesOrNull(dir)).rejects.toThrow(lookupError)
  })

  it.skipIf(runsAsRoot)("rethrows a permission error from a folder below the path", async () => {
    const dir = await makeTempDir()
    const lockedDir = await makeUnreadableDir(dir)

    await expect(readDescendantEntriesOrNull(dir)).rejects.toThrow(
      permissionDenied({ syscall: "scandir", path: lockedDir }),
    )
  })
})

describe("statOrNull", () => {
  it("returns Stats when the path exists", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "file.txt")
    await writeFile(path, "12345", "utf8")
    const stats = await statOrNull(path)
    expect(stats?.isFile()).toBe(true)
    expect(stats?.size).toBe(5)
  })

  it("returns null when the path does not exist", async () => {
    const dir = await makeTempDir()
    expect(await statOrNull(join(dir, "ghost.txt"))).toBeNull()
  })

  it("returns null when a parent of the path is a file", async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, "file.txt")
    await writeFile(filePath, "x", "utf8")
    expect(await statOrNull(join(filePath, "child"))).toBeNull()
  })

  it.skipIf(runsAsRoot)("rethrows a permission error rather than swallowing it", async () => {
    const dir = await makeTempDir()
    const lockedPath = join(await makeUnreadableDir(dir), "inner.md")
    await expect(statOrNull(lockedPath)).rejects.toThrow(
      permissionDenied({ syscall: "stat", path: lockedPath }),
    )
  })
})

describe("lstatOrNull", () => {
  it("returns Stats when the path exists", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "file.txt")
    await writeFile(path, "12345", "utf8")
    const stats = await lstatOrNull(path)
    expect(stats?.isFile()).toBe(true)
    expect(stats?.size).toBe(5)
  })

  it("returns Stats for a dangling symlink instead of following it", async () => {
    const dir = await makeTempDir()
    const link = join(dir, "dangling")
    await symlink(join(dir, "nonexistent-target"), link)
    const stats = await lstatOrNull(link)
    expect(stats?.isSymbolicLink()).toBe(true)
  })

  it("returns null when the path does not exist", async () => {
    const dir = await makeTempDir()
    expect(await lstatOrNull(join(dir, "ghost.txt"))).toBeNull()
  })

  it("returns null when a parent of the path is a file", async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, "file.txt")
    await writeFile(filePath, "x", "utf8")
    expect(await lstatOrNull(join(filePath, "child"))).toBeNull()
  })

  it.skipIf(runsAsRoot)("rethrows a permission error rather than swallowing it", async () => {
    const dir = await makeTempDir()
    const lockedPath = join(await makeUnreadableDir(dir), "inner.md")
    await expect(lstatOrNull(lockedPath)).rejects.toThrow(
      permissionDenied({ syscall: "lstat", path: lockedPath }),
    )
  })
})

describe("realpathOrNull", () => {
  it("returns the canonical path when the path exists", async () => {
    const dir = await makeTempDir()
    const path = join(dir, "note.md")
    await writeFile(path, "x", "utf8")
    const resolved = await realpathOrNull(path)
    // macOS: /var → /private/var symlink makes mkdtemp's path differ from
    // the canonical form; compare against the stdlib realpath as the oracle.
    expect(resolved).toBe(await realpath(path))
  })

  it("returns null when the path does not exist", async () => {
    const dir = await makeTempDir()
    expect(await realpathOrNull(join(dir, "missing.md"))).toBeNull()
  })

  it("returns null when a parent of the path is a file", async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, "file.txt")
    await writeFile(filePath, "x", "utf8")
    expect(await realpathOrNull(join(filePath, "child"))).toBeNull()
  })

  it.skipIf(runsAsRoot)("rethrows a permission error rather than swallowing it", async () => {
    const dir = await makeTempDir()
    const lockedPath = join(await makeUnreadableDir(dir), "inner.md")
    await expect(realpathOrNull(lockedPath)).rejects.toThrow(
      permissionDenied({ syscall: "realpath", path: lockedPath }),
    )
  })
})
