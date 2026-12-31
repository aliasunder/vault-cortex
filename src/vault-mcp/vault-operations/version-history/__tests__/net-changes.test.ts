import { describe, expect, it } from "vitest"
import type { RecordedChange } from "../db/versions-store.js"
import { sumUpChanges } from "../net-changes.js"

const OPERATION_ID = "operation"

/** A recorded change with the fields a sum reads. The other fields are the same in
 *  every change of one operation. */
const recordChange = (
  change: Pick<RecordedChange, "changeId" | "pathBefore" | "pathAfter"> & Partial<RecordedChange>,
): RecordedChange => ({
  operationId: OPERATION_ID,
  startedAt: 1,
  tool: "test",
  member: null,
  app: null,
  textId: null,
  earlierBytes: null,
  modeBefore: null,
  resultFingerprint: null,
  ...change,
})

describe("sumUpChanges", () => {
  it("keeps one entry for each file, in the order the files were changed", () => {
    const changes = [
      recordChange({
        changeId: 4,
        pathBefore: "B.md",
        pathAfter: "B.md",
        textId: 1,
        modeBefore: 0o600,
        resultFingerprint: "b2",
      }),
      recordChange({ changeId: 5, pathBefore: null, pathAfter: "A.md", resultFingerprint: "a1" }),
      recordChange({ changeId: 6, pathBefore: "C.md", pathAfter: null, textId: 2 }),
    ]

    expect(sumUpChanges(changes)).toEqual([
      {
        change: "edited",
        path: "B.md",
        earlierText: { operationId: OPERATION_ID, textId: 1 },
        modeBefore: 0o600,
        resultFingerprint: "b2",
        lastChangeId: 4,
      },
      {
        change: "created",
        path: "A.md",
        earlierText: null,
        modeBefore: null,
        resultFingerprint: "a1",
        lastChangeId: 5,
      },
      {
        change: "deleted",
        path: "C.md",
        earlierText: { operationId: OPERATION_ID, textId: 2 },
        modeBefore: null,
        resultFingerprint: null,
        lastChangeId: 6,
      },
    ])
  })

  it("joins a rename and the edit after it: the first text, the last result", () => {
    const changes = [
      recordChange({
        changeId: 1,
        pathBefore: "plan.md",
        pathAfter: "Plan.md",
        textId: 7,
        modeBefore: 0o644,
        resultFingerprint: "renamed",
      }),
      recordChange({
        changeId: 2,
        pathBefore: "Plan.md",
        pathAfter: "Plan.md",
        textId: 8,
        modeBefore: 0o644,
        resultFingerprint: "links saved",
      }),
    ]

    expect(sumUpChanges(changes)).toEqual([
      {
        change: "moved",
        path: "plan.md",
        newPath: "Plan.md",
        earlierText: { operationId: OPERATION_ID, textId: 7 },
        modeBefore: 0o644,
        resultFingerprint: "links saved",
        lastChangeId: 2,
      },
    ])
  })

  it("sums up a file the operation created and then edited as created", () => {
    const changes = [
      recordChange({ changeId: 1, pathBefore: null, pathAfter: "New.md", resultFingerprint: "1" }),
      recordChange({
        changeId: 2,
        pathBefore: "New.md",
        pathAfter: "New.md",
        textId: 3,
        modeBefore: 0o644,
        resultFingerprint: "2",
      }),
    ]

    expect(sumUpChanges(changes)).toEqual([
      {
        change: "created",
        path: "New.md",
        earlierText: null,
        modeBefore: null,
        resultFingerprint: "2",
        lastChangeId: 2,
      },
    ])
  })

  it("starts a new entry for a file made at the path of a deleted one", () => {
    const changes = [
      recordChange({ changeId: 1, pathBefore: "Plan.md", pathAfter: null, textId: 1 }),
      recordChange({
        changeId: 2,
        pathBefore: "Draft.md",
        pathAfter: "Plan.md",
        textId: 2,
        resultFingerprint: "draft",
      }),
    ]

    expect(sumUpChanges(changes)).toEqual([
      {
        change: "deleted",
        path: "Plan.md",
        earlierText: { operationId: OPERATION_ID, textId: 1 },
        modeBefore: null,
        resultFingerprint: null,
        lastChangeId: 1,
      },
      {
        change: "moved",
        path: "Draft.md",
        newPath: "Plan.md",
        earlierText: { operationId: OPERATION_ID, textId: 2 },
        modeBefore: null,
        resultFingerprint: "draft",
        lastChangeId: 2,
      },
    ])
  })

  it("throws for a file that one operation created and deleted, which no tool does", () => {
    const changes = [
      recordChange({ changeId: 1, pathBefore: null, pathAfter: "New.md", resultFingerprint: "1" }),
      recordChange({ changeId: 2, pathBefore: "New.md", pathAfter: null, textId: 1 }),
    ]

    expect(() => sumUpChanges(changes)).toThrow(
      new Error("version history: a change names no path"),
    )
  })

  it("returns nothing for no changes", () => {
    expect(sumUpChanges([])).toEqual([])
  })
})
