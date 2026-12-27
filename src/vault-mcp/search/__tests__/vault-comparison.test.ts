import { describe, expect, it } from "vitest"
import { compareVaultWithIndex, groupFilesBySize, type VaultFile } from "../vault-comparison.js"

const vaultFile = (relativePath: string, modifiedAtMs = 1000, sizeBytes = 10): VaultFile => ({
  relativePath,
  absolutePath: `/vault/${relativePath}`,
  modifiedAtMs,
  sizeBytes,
})

/** Compares with every file expected to have a search row, and none that is always read. */
const compare = (
  params: Pick<Parameters<typeof compareVaultWithIndex>[0], "vaultFiles" | "stored"> &
    Partial<Parameters<typeof compareVaultWithIndex>[0]>,
) => {
  const { keptFiles, filesToRead, addedPaths, removedPaths } = compareVaultWithIndex({
    hasSearchRow: () => true,
    needsReading: () => false,
    ...params,
  })
  return {
    kept: keptFiles.map((file) => file.relativePath),
    read: filesToRead.map((file) => file.relativePath),
    addedPaths,
    removedPaths,
  }
}

const NOTHING_STORED = { notes: new Map(), assetSizes: new Map(), fileContent: new Map() }

describe("compareVaultWithIndex", () => {
  it("keeps a note with the stored time and size, and reads one that is new or differs in either", () => {
    const comparison = compare({
      vaultFiles: [
        vaultFile("same.md"),
        vaultFile("touched.md", 1000.5),
        vaultFile("grown.md", 1000, 11),
        vaultFile("new.md"),
      ],
      stored: {
        ...NOTHING_STORED,
        notes: new Map([
          ["same.md", { mtime: 1000, bytes: 10 }],
          ["touched.md", { mtime: 1000, bytes: 10 }],
          ["grown.md", { mtime: 1000, bytes: 10 }],
        ]),
      },
    })

    expect(comparison).toEqual({
      kept: ["same.md"],
      read: ["touched.md", "grown.md", "new.md"],
      addedPaths: ["new.md"],
      removedPaths: [],
    })
  })

  it("keeps a file whose search row holds its time rounded to a millisecond", () => {
    const comparison = compare({
      vaultFiles: [vaultFile("photo.png", 1000.4), vaultFile("later.png", 1001.6)],
      stored: {
        ...NOTHING_STORED,
        assetSizes: new Map([
          ["photo.png", 10],
          ["later.png", 10],
        ]),
        fileContent: new Map([
          ["photo.png", { mtime: 1000, bytes: 10 }],
          ["later.png", { mtime: 1001, bytes: 10 }],
        ]),
      },
    })

    expect(comparison).toEqual({
      kept: ["photo.png"],
      read: ["later.png"],
      addedPaths: [],
      removedPaths: [],
    })
  })

  it("reads a file that has an asset row but no search row, unless its kind gets none", () => {
    const vaultFiles = [vaultFile("photo.png")]
    const stored = { ...NOTHING_STORED, assetSizes: new Map([["photo.png", 10]]) }

    expect(compare({ vaultFiles, stored }).read).toEqual(["photo.png"])
    expect(compare({ vaultFiles, stored, hasSearchRow: () => false }).kept).toEqual(["photo.png"])
  })

  it("counts a file with only a search row as added, since links resolve without it", () => {
    const comparison = compare({
      vaultFiles: [vaultFile("photo.png")],
      stored: {
        ...NOTHING_STORED,
        fileContent: new Map([["photo.png", { mtime: 1000, bytes: 10 }]]),
      },
    })

    expect(comparison).toEqual({
      kept: [],
      read: ["photo.png"],
      addedPaths: ["photo.png"],
      removedPaths: [],
    })
  })

  it("reads a file that is always read, whatever is stored for it", () => {
    const comparison = compare({
      vaultFiles: [vaultFile("About Me/Me.md"), vaultFile("note.md")],
      stored: {
        ...NOTHING_STORED,
        notes: new Map([
          ["About Me/Me.md", { mtime: 1000, bytes: 10 }],
          ["note.md", { mtime: 1000, bytes: 10 }],
        ]),
      },
      needsReading: (path) => path.startsWith("About Me/"),
    })

    expect(comparison).toEqual({
      kept: ["note.md"],
      read: ["About Me/Me.md"],
      addedPaths: [],
      removedPaths: [],
    })
  })

  it("names each path that only one table still holds as removed, once", () => {
    const comparison = compare({
      vaultFiles: [],
      stored: {
        notes: new Map([["gone.md", { mtime: 1, bytes: 1 }]]),
        assetSizes: new Map([["gone.png", 1]]),
        fileContent: new Map([
          ["gone.png", { mtime: 1, bytes: 1 }],
          ["row-only.txt", { mtime: 1, bytes: 1 }],
        ]),
      },
    })

    expect(comparison.removedPaths).toEqual(["gone.md", "gone.png", "row-only.txt"])
  })
})

describe("groupFilesBySize", () => {
  const groupSizes = (sizes: readonly number[], maxGroupFiles = 10): number[][] => {
    return groupFilesBySize({
      files: sizes,
      bytesToRead: (size) => size,
      maxGroupBytes: 10,
      maxGroupFiles,
    })
  }

  it("fills each group up to the byte limit, in order", () => {
    expect(groupSizes([4, 6, 1, 9, 2])).toEqual([[4, 6], [1, 9], [2]])
  })

  it("gives a file over the byte limit a group of its own", () => {
    expect(groupSizes([1, 25, 1])).toEqual([[1], [25], [1]])
  })

  it("starts a new group at the file limit", () => {
    expect(groupSizes([0, 0, 0], 2)).toEqual([[0, 0], [0]])
  })

  it("makes no group from no files", () => {
    expect(groupSizes([])).toEqual([])
  })
})
