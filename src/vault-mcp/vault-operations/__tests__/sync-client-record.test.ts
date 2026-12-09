import { describe, it, expect, onTestFinished } from "vitest"
import Database from "better-sqlite3"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { openSyncClientRecord } from "../sync-client-record.js"
import { createSyncClientDb } from "../../../__tests__/helpers/sync-client-db.js"

/** Opens the record and closes it when the test ends, even after a failed
 *  assertion. */
const openForTest = (stateDbPath: string) => {
  const record = openSyncClientRecord(stateDbPath)
  onTestFinished(() => record.close())
  return record
}

describe("openSyncClientRecord", () => {
  it("lists a path until the client removes its row", () => {
    const { stateDbPath, dropPath } = createSyncClientDb(["Notes/Spec.md", "Notes/Other.md"])
    const record = openForTest(stateDbPath)

    expect(record.listsPath("Notes/Spec.md")).toBe(true)
    dropPath("Notes/Spec.md")

    expect(record.listsPath("Notes/Spec.md")).toBe(false)
    expect(record.listsPath("Notes/Other.md")).toBe(true)
  })

  it("tells two letter cases of one name apart", () => {
    const { stateDbPath } = createSyncClientDb(["Spec.md"])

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
    const { stateDbPath } = createSyncClientDb([recordedPath])

    expect(openForTest(stateDbPath).listsPath(diskPath)).toBe(true)
  })

  it("throws when the file does not exist and creates none", () => {
    const { folder } = createSyncClientDb([])
    const missingDbPath = join(folder, "missing.db")

    expect(() => openSyncClientRecord(missingDbPath)).toThrow(
      new Database.SqliteError("unable to open database file", "SQLITE_CANTOPEN"),
    )
    expect(existsSync(missingDbPath)).toBe(false)
  })

  it("throws when the database has no list of files", () => {
    const { stateDbPath, clientDb } = createSyncClientDb([])
    clientDb.exec("DROP TABLE local_files")

    expect(() => openSyncClientRecord(stateDbPath)).toThrow(
      new Database.SqliteError("no such table: local_files", "SQLITE_ERROR"),
    )
  })
})
