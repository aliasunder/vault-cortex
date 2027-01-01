import { describe, expect, it, vi } from "vitest"
import { join } from "node:path"

// Pass-through spies, so a test can stand in for a disk that opens one entry
// under two spellings (stub-entry-identity.ts)
vi.mock("node:fs/promises", { spy: true })
import { logger } from "../../../../logger.js"
import { stubLstatAliases } from "../../__tests__/helpers/stub-entry-identity.js"
import { listVersions } from "../list-versions.js"
import type { VersionList } from "../list-versions.js"
import { createTestHistory } from "./helpers/create-test-history.js"
import type { TestHistory } from "./helpers/create-test-history.js"
import { createVersionScope, getNewestOperationId } from "./helpers/version-operation-params.js"

type VersionQuery = {
  path?: string
  operationId?: string
  limit?: number
  maxPathsPerOperation?: number
  notesOnly?: boolean
}

const listWithDefaults = (testHistory: TestHistory, query: VersionQuery): Promise<VersionList> => {
  const { limit = 20, maxPathsPerOperation = 5, notesOnly = false, ...names } = query
  return listVersions(
    { ...createVersionScope(testHistory, notesOnly), ...names, limit, maxPathsPerOperation },
    logger,
  )
}

const isListOfKind = <Kind extends VersionList["kind"]>(
  versionList: VersionList,
  kind: Kind,
): versionList is Extract<VersionList, { kind: Kind }> => versionList.kind === kind

/** Lists versions, and fails the test when the result answers another query form. */
const listOfKind = async <Kind extends VersionList["kind"]>(
  kind: Kind,
  testHistory: TestHistory,
  query: VersionQuery,
): Promise<Extract<VersionList, { kind: Kind }>> => {
  const versionList = await listWithDefaults(testHistory, query)

  if (!isListOfKind(versionList, kind)) throw new Error(`listed ${versionList.kind}`)
  return versionList
}

describe("listVersions with a path", () => {
  it("lists the newest changes up to the limit and counts all of them", async () => {
    const testHistory = await createTestHistory()
    await testHistory.saveFile("Plan.md", "1")
    await testHistory.saveFile("Plan.md", "22")
    await testHistory.saveFile("Plan.md", "333")

    const { path, versions, total } = await listOfKind("fileVersions", testHistory, {
      path: "./Plan.md",
      limit: 2,
    })

    const earlierByteLengths = versions.map(({ earlierText }) => earlierText?.byteLength)
    expect({ path, earlierByteLengths, total }).toEqual({
      path: "Plan.md",
      earlierByteLengths: [2, 1],
      total: 3,
    })
  })

  it("lists only the change of an operation when one is named", async () => {
    const testHistory = await createTestHistory()
    await testHistory.saveFile("Plan.md", "1")
    const operationId = getNewestOperationId(testHistory, "Plan.md")
    await testHistory.saveFile("Plan.md", "2")

    const { versions, total } = await listOfKind("fileVersions", testHistory, {
      path: "Plan.md",
      operationId,
    })

    expect(versions.map(({ operation }) => operation.operationId)).toEqual([operationId])
    expect(total).toBe(1)
  })

  it("lists nothing for a path without a recorded change", async () => {
    const testHistory = await createTestHistory()

    expect(await listWithDefaults(testHistory, { path: "Missing.md" })).toEqual({
      kind: "fileVersions",
      path: "Missing.md",
      versions: [],
      total: 0,
    })
  })

  it("refuses a file that is no note while only notes are served", async () => {
    const testHistory = await createTestHistory()

    await expect(
      listWithDefaults(testHistory, { path: "Map.canvas", notesOnly: true }),
    ).rejects.toThrow(new Error('path must end in ".md" (received "Map.canvas")'))
  })

  it("refuses an alias of a hidden folder", async () => {
    const testHistory = await createTestHistory()
    const { vaultPath, writeOutsideServer } = testHistory
    await writeOutsideServer(".trash/Plan.md", "first")
    stubLstatAliases(new Map([[join(vaultPath, "Work"), join(vaultPath, ".trash")]]))

    await expect(listWithDefaults(testHistory, { path: "Work/Plan.md" })).rejects.toThrow(
      new Error('hidden path blocked: "Work/Plan.md" targets a hidden file or folder'),
    )
  })
})

describe("listVersions with an operation alone", () => {
  it("lists the files one operation changed, only the notes while only notes are served", async () => {
    const testHistory = await createTestHistory()
    const recorder = testHistory.startCall("vault_move_note")
    await testHistory.saveFile("Plan.md", "1", recorder)
    await testHistory.saveFile("Map.canvas", "{}", recorder)
    await testHistory.saveFile("Home.md", "1", recorder)
    const operationId = getNewestOperationId(testHistory, "Plan.md")
    const listPaths = async (notesOnly: boolean, limit: number) => {
      const { operation, files, total } = await listOfKind("operationFiles", testHistory, {
        operationId,
        limit,
        notesOnly,
      })
      return { tool: operation?.tool, paths: files.map(({ path }) => path), total }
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

    expect(await listWithDefaults(testHistory, { operationId: "unknown" })).toEqual({
      kind: "operationFiles",
      operation: null,
      files: [],
      total: 0,
    })
  })
})

describe("listVersions with no path or operation", () => {
  it("lists the newest operations up to the limit and counts all of them", async () => {
    const testHistory = await createTestHistory()
    for (const tool of ["first", "second", "third"]) {
      await testHistory.saveFile(`${tool}.md`, "text", testHistory.startCall(tool))
    }

    const { operations, total } = await listOfKind("recentOperations", testHistory, { limit: 2 })

    expect({ tools: operations.map(({ tool }) => tool), total }).toEqual({
      tools: ["third", "second"],
      total: 3,
    })
  })

  it("names the first files of each operation up to the maximum, and the number of all", async () => {
    const testHistory = await createTestHistory()
    const recorder = testHistory.startCall("vault_rename_tag")
    for (const name of ["a", "b", "c", "d"]) {
      await testHistory.saveFile(`${name}.md`, "text", recorder)
    }

    const { operations, total } = await listOfKind("recentOperations", testHistory, {
      maxPathsPerOperation: 3,
    })

    expect(operations.map(({ fileCount, firstPaths }) => ({ fileCount, firstPaths }))).toEqual([
      { fileCount: 4, firstPaths: ["a.md", "b.md", "c.md"] },
    ])
    expect(total).toBe(1)
  })

  it("counts and names only the notes of an operation while only notes are served", async () => {
    const testHistory = await createTestHistory()
    const recorder = testHistory.startCall("vault_move_note")
    await testHistory.saveFile("Map.canvas", "{}", recorder)
    await testHistory.saveFile("Plan.md", "text", recorder)
    await testHistory.saveFile("Home.md", "text", recorder)

    const { operations } = await listOfKind("recentOperations", testHistory, { notesOnly: true })

    expect(operations.map(({ fileCount, firstPaths }) => ({ fileCount, firstPaths }))).toEqual([
      { fileCount: 2, firstPaths: ["Plan.md", "Home.md"] },
    ])
  })
})
