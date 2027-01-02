import { describe, expect, it } from "vitest"
import { mkdir } from "node:fs/promises"
import { zstdCompressSync } from "node:zlib"
import Database from "better-sqlite3"
import { logger } from "../../../../../logger.js"
import { createVersionHistory } from "../version-history-factory.js"
import { createVaultAndDataFolder } from "../../__tests__/helpers/create-vault-and-data-folder.js"
import { createTestHistory } from "../../__tests__/helpers/create-test-history.js"

/** The tables of layout 1, as the first release with a version history made them.
 *  A change to them that the test below notices has to raise LAYOUT_VERSION
 *  (history-schema.ts). */
const LAYOUT_1_SQL = `
  CREATE TABLE operations (
    operation_id TEXT PRIMARY KEY,
    started_at INTEGER NOT NULL,
    tool TEXT NOT NULL,
    member TEXT,
    app TEXT
  );
  CREATE TABLE texts (
    text_id INTEGER PRIMARY KEY,
    base_id INTEGER,
    kept_at INTEGER NOT NULL,
    byte_length INTEGER NOT NULL,
    data BLOB NOT NULL
  );
  CREATE TABLE changes (
    change_id INTEGER PRIMARY KEY,
    operation_id TEXT NOT NULL,
    path_before TEXT,
    path_after TEXT,
    text_id INTEGER,
    mode_before INTEGER,
    result_fingerprint TEXT
  );
  PRAGMA user_version = 1;
`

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

  it("reads the versions in a file that an earlier release wrote", async () => {
    const { dbPath, vaultPath } = await createVaultAndDataFolder()
    const wholeText = Buffer.from("- [ ] task\n".repeat(100))
    const nextText = Buffer.from(`${wholeText.toString()}one more line`)
    const db = new Database(dbPath)
    db.exec(LAYOUT_1_SQL)
    db.exec(`
      INSERT INTO operations VALUES
        ('first', 1767268800000, 'vault_write_note', 'Sam', 'Claude'),
        ('second', 1767268801000, 'vault_move_note', NULL, NULL);
      INSERT INTO changes VALUES
        (1, 'first', 'Draft.md', 'Draft.md', 1, 420, 'sha256:00'),
        (2, 'second', 'Draft.md', 'Plan.md', 2, 384, 'sha256:01');
    `)
    const insertText = db.prepare("INSERT INTO texts VALUES (?, ?, ?, ?, ?)")
    insertText.run(1, null, 1767268800000, wholeText.length, zstdCompressSync(wholeText))
    // The second text is stored as its difference to the first
    const difference = zstdCompressSync(nextText, { dictionary: wholeText })
    insertText.run(2, 1, 1767268801000, nextText.length, difference)
    db.close()

    const history = createVersionHistory(
      { vaultPath, dbPath, retentionDays: 30, maxBytes: 500_000_000 },
      logger,
    )

    expect(history.listFileVersions("Plan.md", logger)).toEqual([
      {
        changeKind: "moved",
        path: "Draft.md",
        newPath: "Plan.md",
        operation: {
          operationId: "second",
          startedAt: 1767268801000,
          tool: "vault_move_note",
          member: null,
          app: null,
        },
        earlierText: { textId: 2, byteLength: nextText.length },
        modeBefore: 384,
      },
      {
        changeKind: "edited",
        path: "Draft.md",
        operation: {
          operationId: "first",
          startedAt: 1767268800000,
          tool: "vault_write_note",
          member: "Sam",
          app: "Claude",
        },
        earlierText: { textId: 1, byteLength: wholeText.length },
        modeBefore: 420,
      },
    ])
    expect(history.readEarlierText(1, logger)).toEqual(wholeText)
    expect(history.readEarlierText(2, logger)).toEqual(nextText)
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
