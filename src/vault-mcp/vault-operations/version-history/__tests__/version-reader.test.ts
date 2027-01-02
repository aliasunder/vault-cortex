import { describe, expect, it, vi } from "vitest"
import { chmod } from "node:fs/promises"
import { join } from "node:path"

// Pass-through spies, so a test can stand in for a disk that opens one entry
// under two spellings (stub-entry-identity.ts)
vi.mock("node:fs/promises", { spy: true })
import { logger } from "../../../../logger.js"
import { runsAsRoot } from "../../../../__tests__/runs-as-root.js"
import { stubLstatAliases } from "../../__tests__/helpers/stub-entry-identity.js"
import { versionReader } from "../version-reader.js"
import { createTestHistory } from "./helpers/create-test-history.js"
import type { TestHistory } from "./helpers/create-test-history.js"

const createScope = ({ history, vaultPath }: TestHistory, notesOnly = false) => {
  return { versionHistory: history, vaultPath, notesOnly }
}

const newestOperationId = ({ history }: TestHistory, path: string): string => {
  const [version] = history.listVersions(path, logger)

  if (!version) throw new Error(`no version of ${path}`)
  return version.operation.operationId
}

describe("listFileVersions", () => {
  it("lists the newest changes up to the limit and counts all of them", async () => {
    const testHistory = await createTestHistory()
    await testHistory.save("Plan.md", "1")
    await testHistory.save("Plan.md", "2")
    await testHistory.save("Plan.md", "3")

    const { path, versions, total } = await versionReader.listFileVersions(
      { ...createScope(testHistory), path: "./Plan.md", limit: 2 },
      logger,
    )

    expect({ path, changes: versions.map(({ change }) => change), total }).toEqual({
      path: "Plan.md",
      changes: ["edited", "edited"],
      total: 3,
    })
  })

  it("lists only the change of an operation when one is named", async () => {
    const testHistory = await createTestHistory()
    await testHistory.save("Plan.md", "1")
    const operationId = newestOperationId(testHistory, "Plan.md")
    await testHistory.save("Plan.md", "2")

    const { versions, total } = await versionReader.listFileVersions(
      { ...createScope(testHistory), path: "Plan.md", operationId, limit: 20 },
      logger,
    )

    expect(versions.map(({ operation }) => operation.operationId)).toEqual([operationId])
    expect(total).toBe(1)
  })

  it("lists nothing for a path without a recorded change", async () => {
    const testHistory = await createTestHistory()

    expect(
      await versionReader.listFileVersions(
        { ...createScope(testHistory), path: "Missing.md", limit: 20 },
        logger,
      ),
    ).toEqual({ path: "Missing.md", versions: [], total: 0 })
  })

  it("refuses a file that is no note while only notes are served", async () => {
    const testHistory = await createTestHistory()

    await expect(
      versionReader.listFileVersions(
        { ...createScope(testHistory, true), path: "Map.canvas", limit: 20 },
        logger,
      ),
    ).rejects.toThrow(new Error('path must end in ".md" (received "Map.canvas")'))
  })

  it("refuses an alias of a hidden folder", async () => {
    const testHistory = await createTestHistory()
    const { vaultPath, writeOutside } = testHistory
    await writeOutside(".trash/Plan.md", "first")
    stubLstatAliases(new Map([[join(vaultPath, "Work"), join(vaultPath, ".trash")]]))

    await expect(
      versionReader.listFileVersions(
        { ...createScope(testHistory), path: "Work/Plan.md", limit: 20 },
        logger,
      ),
    ).rejects.toThrow(
      new Error('hidden path blocked: "Work/Plan.md" targets a hidden file or folder'),
    )
  })
})

describe("listOperationFiles", () => {
  it("lists the files one operation changed, only the notes while only notes are served", async () => {
    const testHistory = await createTestHistory()
    const recorder = testHistory.startCall("vault_move_note")
    await testHistory.save("Plan.md", "1", recorder)
    await testHistory.save("Map.canvas", "{}", recorder)
    await testHistory.save("Home.md", "1", recorder)
    const operationId = newestOperationId(testHistory, "Plan.md")
    const listPaths = async (notesOnly: boolean, limit: number) => {
      const result = await versionReader.listOperationFiles(
        { ...createScope(testHistory, notesOnly), operationId, limit },
        logger,
      )
      return {
        tool: result.operation?.tool,
        paths: result.files.map(({ path }) => path),
        total: result.total,
      }
    }

    expect(await listPaths(false, 2)).toEqual({
      tool: "vault_move_note",
      paths: ["Plan.md", "Map.canvas"],
      total: 3,
    })
    expect(await listPaths(true, 20)).toEqual({
      tool: "vault_move_note",
      paths: ["Plan.md", "Home.md"],
      total: 2,
    })
  })

  it("lists nothing for an operation the history does not hold", async () => {
    const testHistory = await createTestHistory()

    expect(
      await versionReader.listOperationFiles(
        { ...createScope(testHistory), operationId: "unknown", limit: 20 },
        logger,
      ),
    ).toEqual({ operation: null, files: [], total: 0 })
  })
})

describe("listOperations", () => {
  it("names the first five files of each operation, and the number of all", async () => {
    const testHistory = await createTestHistory()
    const recorder = testHistory.startCall("vault_rename_tag")
    for (const name of ["a", "b", "c", "d", "e", "f"]) {
      await testHistory.save(`${name}.md`, "text", recorder)
    }

    const { operations, total } = await versionReader.listOperations(
      { ...createScope(testHistory), limit: 20 },
      logger,
    )

    expect(operations.map(({ fileCount, firstPaths }) => ({ fileCount, firstPaths }))).toEqual([
      { fileCount: 6, firstPaths: ["a.md", "b.md", "c.md", "d.md", "e.md"] },
    ])
    expect(total).toBe(1)
  })

  it("counts and names only the notes of an operation while only notes are served", async () => {
    const testHistory = await createTestHistory()
    const recorder = testHistory.startCall("vault_move_note")
    await testHistory.save("Map.canvas", "{}", recorder)
    await testHistory.save("Plan.md", "text", recorder)
    await testHistory.save("Home.md", "text", recorder)

    const { operations } = await versionReader.listOperations(
      { ...createScope(testHistory, true), limit: 20 },
      logger,
    )

    expect(operations.map(({ fileCount, firstPaths }) => ({ fileCount, firstPaths }))).toEqual([
      { fileCount: 2, firstPaths: ["Plan.md", "Home.md"] },
    ])
  })
})

describe("readVersion", () => {
  it("reads the text from before an operation, whole or by lines", async () => {
    const testHistory = await createTestHistory()
    await testHistory.writeOutside("Plan.md", "one\ntwo\nthree\n")
    await testHistory.save("Plan.md", "new")
    const operationId = newestOperationId(testHistory, "Plan.md")
    const version = { ...createScope(testHistory), path: "Plan.md", operationId }

    expect(await versionReader.readVersion(version, logger)).toEqual({
      kind: "text",
      path: "Plan.md",
      text: "one\ntwo\nthree\n",
    })
    expect(await versionReader.readVersion({ ...version, startLine: 2, limit: 1 }, logger)).toEqual(
      {
        kind: "text",
        path: "Plan.md",
        text: "two",
        lineWindow: { startLine: 2, endLine: 2, totalLines: 3 },
      },
    )
  })

  it("refuses a whole text over 100 KiB, which can still be read by lines", async () => {
    const testHistory = await createTestHistory()
    await testHistory.writeOutside("Plan.md", `${"a".repeat(99)}\n`.repeat(1_100))
    await testHistory.save("Plan.md", "new")
    const operationId = newestOperationId(testHistory, "Plan.md")
    const version = { ...createScope(testHistory), path: "Plan.md", operationId }

    await expect(versionReader.readVersion(version, logger)).rejects.toThrow(
      new Error('text output too large: "Plan.md" renders to 110000 bytes (cap 102400 bytes)'),
    )
    const { text } = await versionReader.readVersion({ ...version, limit: 1 }, logger)
    expect(text).toBe("a".repeat(99))
  })

  it.skipIf(runsAsRoot)(
    "refuses a file the server had no permission to read when a tool deleted it",
    async () => {
      const testHistory = await createTestHistory()
      const { deleteFile, describeHistory, vaultPath, writeOutside } = testHistory
      await writeOutside("private.csv", "a,b")
      await chmod(join(vaultPath, "private.csv"), 0o000)
      await deleteFile("private.csv")
      const operationId = newestOperationId(testHistory, "private.csv")

      await expect(
        versionReader.readVersion(
          { ...createScope(testHistory), path: "private.csv", operationId },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          'no earlier text: "private.csv" was an image, a PDF, another file that is not UTF-8 text, a file larger than 5 MiB, or a file the server had no permission to read, and no version of those is kept',
        ),
      )
      expect(describeHistory("private.csv").map(({ change }) => change)).toEqual(["deleted"])
    },
  )
})
