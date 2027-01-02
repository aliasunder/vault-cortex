import { describe, expect, it, onTestFinished } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  assertLinearGrowth,
  measureCpuMedians,
  TIMING_FLOOR_MS,
} from "../../../../obsidian-markdown/__tests__/helpers/linear-timing.js"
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
  { baseId = null }: { baseId?: number | null } = {},
): { changeId: number; textId: number } => {
  const { textId } = store.addText({
    baseId,
    storedAt: 1,
    byteLength: 4,
    data: Buffer.from("text"),
  })
  store.addOperationIfMissing({ operationId, startedAt: 1, tool: "test", member: null, app: null })
  const { changeId } = store.addChange({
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
    expect(store.findStoredText(textId)).toBeUndefined()
    expect(store.findOldestOperation()).toBeUndefined()
  })

  it("keeps the whole text a removed difference was made from while a change needs it", async () => {
    const store = await createTestStore()
    const firstEdit = addEdit(store, "first edit")
    const failedEdit = addEdit(store, "failed edit", { baseId: firstEdit.textId })

    store.removeChange({ changeId: failedEdit.changeId, operationId: "failed edit" })

    expect(store.findStoredText(failedEdit.textId)).toBeUndefined()
    expect(store.findStoredText(firstEdit.textId)).toEqual({
      data: Buffer.from("text"),
      baseId: null,
      baseData: null,
    })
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

describe("listChangesOfPath", () => {
  it("takes time linear in the moves of a note that was moved back and forth", async () => {
    const sizes = [500, 1_000, 2_000]
    const stores = await Promise.all(sizes.map(() => createTestStore()))
    const prepareRun = (moveCount: number) => {
      const store = stores[sizes.indexOf(moveCount)]

      if (!store) throw new Error(`no store for ${moveCount} moves`)
      store.runInTransaction(() => {
        for (const index of Array.from({ length: moveCount }).keys()) {
          const [pathBefore, pathAfter] = index % 2 === 0 ? ["A.md", "B.md"] : ["B.md", "A.md"]
          const operationId = `move ${index}`
          store.addOperationIfMissing({
            operationId,
            startedAt: index,
            tool: "move",
            member: null,
            app: null,
          })
          store.addChange({
            operationId,
            pathBefore,
            pathAfter,
            textId: null,
            modeBefore: 0o644,
            resultFingerprint: "sha256:00",
          })
        }
      })
      expect(store.listChangesOfPath("A.md")).toHaveLength(moveCount)
      return () => void store.listChangesOfPath("A.md")
    }

    const medians = measureCpuMedians({ sizes, prepareRun, rounds: 3 })

    assertLinearGrowth({
      label: "history of a note moved back and forth",
      sizes,
      medians,
      floorMs: TIMING_FLOOR_MS,
    })
  })
})
