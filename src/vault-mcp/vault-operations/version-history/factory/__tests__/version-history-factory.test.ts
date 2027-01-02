import { describe, expect, it } from "vitest"
import { mkdir } from "node:fs/promises"
import Database from "better-sqlite3"
import { logger } from "../../../../../logger.js"
import { createVersionHistory } from "../version-history-factory.js"
import { createVaultAndDataFolder } from "../../__tests__/helpers/create-vault-and-data-folder.js"
import { createTestHistory } from "../../__tests__/helpers/create-test-history.js"

describe("version history factory", () => {
  it("keeps the versions over a restart", async () => {
    const { dbPath, saveFile, vaultPath, writeOutsideServer } = await createTestHistory()
    await writeOutsideServer("Plan.md", "one")
    await saveFile("Plan.md", "two")

    const reopened = createVersionHistory(
      { vaultPath, dbPath, retentionDays: 30, maxBytes: 500_000_000 },
      logger,
    )

    const [version] = reopened.listFileVersions("Plan.md", logger)
    expect(version?.earlierText).toEqual({ textId: 1, byteLength: 3 })
    expect(reopened.readEarlierText(1, logger).toString()).toBe("one")
  })

  it("stops the start when the file cannot be opened", async () => {
    const { dbPath, vaultPath } = await createVaultAndDataFolder()
    await mkdir(dbPath)

    expect(() => {
      return createVersionHistory(
        { vaultPath, dbPath, retentionDays: 30, maxBytes: 500_000_000 },
        logger,
      )
    }).toThrow(new Database.SqliteError("unable to open database file", "SQLITE_CANTOPEN"))
  })
})
