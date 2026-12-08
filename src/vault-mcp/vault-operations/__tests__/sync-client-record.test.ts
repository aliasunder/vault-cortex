import { describe, it, expect, onTestFinished } from "vitest"
import Database from "better-sqlite3"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openSyncClientRecord } from "../sync-client-record.js"

/** A database laid out as obsidian-headless lays out its state.db, with the
 *  given paths listed. The client's connection stays open until the test ends,
 *  as the running client's does. */
const createClientDb = (listedPaths: readonly string[]) => {
  const folder = mkdtempSync(join(tmpdir(), "sync-record-"))
  const stateDbPath = join(folder, "state.db")
  const clientDb = new Database(stateDbPath)
  clientDb.pragma("journal_mode = WAL")
  clientDb.exec("CREATE TABLE local_files (path TEXT PRIMARY KEY, data TEXT NOT NULL)")
  const insertListedFile = clientDb.prepare("INSERT INTO local_files (path, data) VALUES (?, '{}')")

  for (const path of listedPaths) insertListedFile.run(path)
  onTestFinished(() => {
    clientDb.close()
    rmSync(folder, { recursive: true, force: true })
  })
  return { folder, stateDbPath, clientDb }
}

const openForTest = (stateDbPath: string) => {
  const record = openSyncClientRecord(stateDbPath)
  onTestFinished(() => record.close())
  return record
}

describe("openSyncClientRecord", () => {
  it("lists a path until the client removes its row", () => {
    const { stateDbPath, clientDb } = createClientDb(["Notes/Spec.md", "Notes/Other.md"])
    const record = openForTest(stateDbPath)

    expect(record.listsPath("Notes/Spec.md")).toBe(true)
    clientDb.prepare("DELETE FROM local_files WHERE path = ?").run("Notes/Spec.md")

    expect(record.listsPath("Notes/Spec.md")).toBe(false)
    expect(record.listsPath("Notes/Other.md")).toBe(true)
  })

  it("tells two letter cases of one name apart", () => {
    const { stateDbPath } = createClientDb(["Spec.md"])

    expect(openForTest(stateDbPath).listsPath("spec.md")).toBe(false)
  })

  // The client stores each path composed (NFC) and with plain spaces, whatever
  // the disk holds.
  it.each([
    { label: "a decomposed accent", diskPath: "Cafe\u0301.md", recordedPath: "Caf\u00e9.md" },
    { label: "a no-break space", diskPath: "My\u00a0Note.md", recordedPath: "My Note.md" },
    {
      label: "a narrow no-break space",
      diskPath: "At 9\u202fAM.png",
      recordedPath: "At 9 AM.png",
    },
  ])("finds a name stored with $label", ({ diskPath, recordedPath }) => {
    const { stateDbPath } = createClientDb([recordedPath])

    expect(openForTest(stateDbPath).listsPath(diskPath)).toBe(true)
  })

  it("throws when the file does not exist and creates none", () => {
    const { folder } = createClientDb([])
    const missingDbPath = join(folder, "missing.db")

    expect(() => openSyncClientRecord(missingDbPath)).toThrow(
      new Database.SqliteError("unable to open database file", "SQLITE_CANTOPEN"),
    )
    expect(existsSync(missingDbPath)).toBe(false)
  })

  it("throws when the database has no list of files", () => {
    const { stateDbPath, clientDb } = createClientDb([])
    clientDb.exec("DROP TABLE local_files")

    expect(() => openSyncClientRecord(stateDbPath)).toThrow(
      new Database.SqliteError("no such table: local_files", "SQLITE_ERROR"),
    )
  })

  it("counts a path as listed while the client's write locks the list", () => {
    const { stateDbPath, clientDb } = createClientDb([])
    // Without WAL, any write locks readers out. WAL does so only for moments a
    // test cannot hold open.
    clientDb.pragma("journal_mode = DELETE")
    const record = openForTest(stateDbPath)
    expect(record.listsPath("Spec.md")).toBe(false)

    clientDb.exec("BEGIN EXCLUSIVE")

    expect(record.listsPath("Spec.md")).toBe(true)
  })
})
