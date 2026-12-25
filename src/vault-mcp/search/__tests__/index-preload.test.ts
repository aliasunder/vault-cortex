import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Database from "better-sqlite3"
import { describe, expect, it, onTestFinished } from "vitest"
import { recordingLogger, type LogCall } from "../../../__tests__/helpers/recording-logger.js"
import { preloadIndexFile } from "../index-preload.js"

const createTempFolder = async (): Promise<string> => {
  const folder = await mkdtemp(join(tmpdir(), "index-preload-"))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))
  return folder
}

/** The locks this process holds on a file. Linux lists one lock per line in /proc/locks: a line
 *  number, the lock's type, the process ID, the file's device and inode (`08:01:1234`), and the
 *  locked bytes. The line number is left out, because other processes' locks change it. */
const readOwnFileLocks = async (path: string): Promise<string[]> => {
  const { ino } = await stat(path)
  const lockLines = (await readFile("/proc/locks", "utf8")).split("\n")
  return lockLines
    .map((lockLine) => lockLine.replace(/^\d+:\s+/, ""))
    .filter((lock) => {
      const fields = lock.split(/\s+/)
      return (
        fields.includes(String(process.pid)) && fields.some((field) => field.endsWith(`:${ino}`))
      )
    })
}

describe("preloadIndexFile", () => {
  it("reads the whole file and logs its size, for a file longer than two read buffers", async () => {
    const indexDbPath = join(await createTempFolder(), "search.db")
    await writeFile(indexDbPath, Buffer.alloc(2_500_000))
    const logCalls: LogCall[] = []

    await preloadIndexFile({ indexDbPath }, recordingLogger(logCalls))

    expect(logCalls).toEqual([
      {
        level: "info",
        message: "search index preload complete",
        data: { bytes: 2_500_000, durationMs: expect.any(Number) },
      },
    ])
  })

  it("logs a warning and resolves when the file can't be opened", async () => {
    const indexDbPath = join(await createTempFolder(), "missing.db")
    const logCalls: LogCall[] = []

    await preloadIndexFile({ indexDbPath }, recordingLogger(logCalls))

    expect(logCalls).toEqual([
      {
        level: "warn",
        message: "search index preload failed, so the first search may be slow",
        data: { error: `[Error]: ENOENT: no such file or directory, open '${indexDbPath}'` },
      },
    ])
  })

  // Only Linux lists a process's file locks in /proc/locks.
  it.skipIf(process.platform !== "linux")(
    "keeps SQLite's lock on an index the process has open",
    async () => {
      const indexDbPath = join(await createTempFolder(), "search.db")
      const db = new Database(indexDbPath)
      onTestFinished(() => {
        db.close()
      })
      db.pragma("journal_mode = WAL")
      db.exec("CREATE TABLE notes (path TEXT)")
      const logCalls: LogCall[] = []
      const locksBefore = await readOwnFileLocks(indexDbPath)

      await preloadIndexFile({ indexDbPath }, recordingLogger(logCalls))

      const { size } = await stat(indexDbPath)
      expect(logCalls).toEqual([
        {
          level: "info",
          message: "search index preload complete",
          data: { bytes: size, durationMs: expect.any(Number) },
        },
      ])
      expect(locksBefore).toHaveLength(1)
      expect(await readOwnFileLocks(indexDbPath)).toEqual(locksBefore)
    },
  )
})
