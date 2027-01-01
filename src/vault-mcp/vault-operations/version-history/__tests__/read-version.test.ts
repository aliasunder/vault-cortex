import { describe, expect, it } from "vitest"
import { logger } from "../../../../logger.js"
import { readVersion } from "../read-version.js"
import { createTestHistory } from "./helpers/create-test-history.js"
import { createVersionScope, getNewestOperationId } from "./helpers/version-operation-params.js"

describe("readVersion", () => {
  it("reads the text from before an operation, whole or by lines", async () => {
    const testHistory = await createTestHistory()
    await testHistory.writeOutsideServer("Plan.md", "one\ntwo\nthree\n")
    await testHistory.saveFile("Plan.md", "new")
    const operationId = getNewestOperationId(testHistory, "Plan.md")
    const version = { ...createVersionScope(testHistory), path: "Plan.md", operationId }

    expect(await readVersion(version, logger)).toEqual({
      kind: "text",
      path: "Plan.md",
      text: "one\ntwo\nthree\n",
    })
    expect(await readVersion({ ...version, startLine: 2, limit: 1 }, logger)).toEqual({
      kind: "text",
      path: "Plan.md",
      text: "two",
      lineWindow: { startLine: 2, endLine: 2, totalLines: 3 },
    })
  })

  it("refuses a whole text over 100 KiB, which can still be read by lines", async () => {
    const testHistory = await createTestHistory()
    await testHistory.writeOutsideServer("Plan.md", `${"a".repeat(99)}\n`.repeat(1_100))
    await testHistory.saveFile("Plan.md", "new")
    const operationId = getNewestOperationId(testHistory, "Plan.md")
    const version = { ...createVersionScope(testHistory), path: "Plan.md", operationId }

    await expect(readVersion(version, logger)).rejects.toThrow(
      new Error('text output too large: "Plan.md" renders to 110000 bytes (cap 102400 bytes)'),
    )
    const { text } = await readVersion({ ...version, limit: 1 }, logger)
    expect(text).toBe("a".repeat(99))
  })
})
