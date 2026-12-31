import { describe, expect, it, onTestFinished } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createVersionsStore } from "../versions-store.js"
import type { VersionsStore } from "../versions-store.js"

const createTestStore = async (): Promise<VersionsStore> => {
  const folderPath = await mkdtemp(join(tmpdir(), "versions-store-"))
  onTestFinished(() => rm(folderPath, { recursive: true, force: true }))
  const store = createVersionsStore(join(folderPath, "history.db"))
  onTestFinished(() => store.close())
  return store
}

/** Records one edit of a note, and returns the IDs of the change and its text. */
const addEdit = (
  store: VersionsStore,
  operationId: string,
): { changeId: number; textId: number } => {
  const textId = store.addText({
    baseId: null,
    keptAt: 1,
    byteLength: 4,
    data: Buffer.from("text"),
  })
  store.addOperation({ operationId, startedAt: 1, tool: "test", member: null, app: null })
  const changeId = store.addChange({
    operationId,
    pathBefore: "Plan.md",
    pathAfter: "Plan.md",
    textId,
    modeBefore: 0o644,
    resultFingerprint: "sha256:00",
  })
  return { changeId, textId }
}

describe("removeChange", () => {
  it("removes the change with its text and its operation", async () => {
    const store = await createTestStore()
    const { changeId, textId } = addEdit(store, "failed edit")

    store.removeChange({ changeId, operationId: "failed edit" })

    expect(store.listChangesOfPath("Plan.md")).toEqual([])
    expect(store.readText(textId)).toBeUndefined()
    expect(store.findOldestOperation()).toBeUndefined()
  })

  it("leaves a change of another operation that got the same ID in a new file", async () => {
    const store = await createTestStore()
    const { changeId } = addEdit(store, "edit in the new file")

    store.removeChange({ changeId, operationId: "edit in the damaged file" })

    expect(store.listChangesOfPath("Plan.md").map(({ operationId }) => operationId)).toEqual([
      "edit in the new file",
    ])
  })
})
