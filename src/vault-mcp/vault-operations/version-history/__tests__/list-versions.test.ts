import { describe, expect, it, vi } from "vitest"
import { join } from "node:path"

// Pass-through spies, so a test can stand in for a disk that opens one entry
// under two spellings (stub-entry-identity.ts)
vi.mock("node:fs/promises", { spy: true })
import { logger } from "../../../../logger.js"
import { stubLstatAliases } from "../../__tests__/helpers/stub-entry-identity.js"
import { listVersions } from "../list-versions.js"
import { createTestHistory } from "./helpers/create-test-history.js"
import { createVersionScope, getNewestOperationId } from "./helpers/version-operation-params.js"

describe("listFileVersions", () => {
  it("lists the newest changes up to the limit and counts all of them", async () => {
    const testHistory = await createTestHistory()
    await testHistory.saveFile("Plan.md", "1")
    await testHistory.saveFile("Plan.md", "2")
    await testHistory.saveFile("Plan.md", "3")

    const { path, versions, total } = await listVersions.listFileVersions(
      { ...createVersionScope(testHistory), path: "./Plan.md", limit: 2 },
      logger,
    )

    expect({ path, changeKinds: versions.map(({ changeKind }) => changeKind), total }).toEqual({
      path: "Plan.md",
      changeKinds: ["edited", "edited"],
      total: 3,
    })
  })

  it("lists only the change of an operation when one is named", async () => {
    const testHistory = await createTestHistory()
    await testHistory.saveFile("Plan.md", "1")
    const operationId = getNewestOperationId(testHistory, "Plan.md")
    await testHistory.saveFile("Plan.md", "2")

    const { versions, total } = await listVersions.listFileVersions(
      { ...createVersionScope(testHistory), path: "Plan.md", operationId, limit: 20 },
      logger,
    )

    expect(versions.map(({ operation }) => operation.operationId)).toEqual([operationId])
    expect(total).toBe(1)
  })

  it("lists nothing for a path without a recorded change", async () => {
    const testHistory = await createTestHistory()

    expect(
      await listVersions.listFileVersions(
        { ...createVersionScope(testHistory), path: "Missing.md", limit: 20 },
        logger,
      ),
    ).toEqual({ path: "Missing.md", versions: [], total: 0 })
  })

  it("refuses a file that is no note while only notes are served", async () => {
    const testHistory = await createTestHistory()

    await expect(
      listVersions.listFileVersions(
        { ...createVersionScope(testHistory, true), path: "Map.canvas", limit: 20 },
        logger,
      ),
    ).rejects.toThrow(new Error('path must end in ".md" (received "Map.canvas")'))
  })

  it("refuses an alias of a hidden folder", async () => {
    const testHistory = await createTestHistory()
    const { vaultPath, writeOutsideServer } = testHistory
    await writeOutsideServer(".trash/Plan.md", "first")
    stubLstatAliases(new Map([[join(vaultPath, "Work"), join(vaultPath, ".trash")]]))

    await expect(
      listVersions.listFileVersions(
        { ...createVersionScope(testHistory), path: "Work/Plan.md", limit: 20 },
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
    await testHistory.saveFile("Plan.md", "1", recorder)
    await testHistory.saveFile("Map.canvas", "{}", recorder)
    await testHistory.saveFile("Home.md", "1", recorder)
    const operationId = getNewestOperationId(testHistory, "Plan.md")
    const listPaths = async (notesOnly: boolean, limit: number) => {
      const result = await listVersions.listOperationFiles(
        { ...createVersionScope(testHistory, notesOnly), operationId, limit },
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
      await listVersions.listOperationFiles(
        { ...createVersionScope(testHistory), operationId: "unknown", limit: 20 },
        logger,
      ),
    ).toEqual({ operation: null, files: [], total: 0 })
  })
})

describe("listRecentOperations", () => {
  it("names the first five files of each operation, and the number of all", async () => {
    const testHistory = await createTestHistory()
    const recorder = testHistory.startCall("vault_rename_tag")
    for (const name of ["a", "b", "c", "d", "e", "f"]) {
      await testHistory.saveFile(`${name}.md`, "text", recorder)
    }

    const { operations, total } = await listVersions.listRecentOperations(
      { ...createVersionScope(testHistory), limit: 20 },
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
    await testHistory.saveFile("Map.canvas", "{}", recorder)
    await testHistory.saveFile("Plan.md", "text", recorder)
    await testHistory.saveFile("Home.md", "text", recorder)

    const { operations } = await listVersions.listRecentOperations(
      { ...createVersionScope(testHistory, true), limit: 20 },
      logger,
    )

    expect(operations.map(({ fileCount, firstPaths }) => ({ fileCount, firstPaths }))).toEqual([
      { fileCount: 2, firstPaths: ["Plan.md", "Home.md"] },
    ])
  })
})
