import { mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises"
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

/** Longer than two 64 MiB read calls, and not a multiple of one. */
const LARGE_FILE_BYTES = 150_000_001

/** A file of zeros that takes no disk space, because truncate only sets its length. */
const createLargeFile = async (): Promise<string> => {
  const path = join(await createTempFolder(), "search.db")
  await writeFile(path, "")
  await truncate(path, LARGE_FILE_BYTES)
  return path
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
  it("reads the whole file and logs its size, for a file longer than two read calls", async () => {
    const indexDbPath = await createLargeFile()
    const logCalls: LogCall[] = []

    await preloadIndexFile({ indexDbPath }, recordingLogger(logCalls))

    expect(logCalls).toEqual([
      {
        level: "info",
        message: "search index preload complete",
        data: { bytes: LARGE_FILE_BYTES, durationMs: expect.any(Number) },
      },
    ])
  })

  it("needs few turns of a busy thread, as while the startup passes index the vault", async () => {
    const indexDbPath = await createLargeFile()
    const logCalls: LogCall[] = []
    // Changed by the busy work below: how often it held the thread, and when it stops
    let threadHolds = 0
    let preloadEnded = false
    const holdThreadAgain = (): void => {
      if (preloadEnded) return
      threadHolds += 1
      const holdEnd = performance.now() + 20
      while (performance.now() < holdEnd);
      setImmediate(holdThreadAgain)
    }
    onTestFinished(() => {
      preloadEnded = true
    })
    holdThreadAgain()

    await preloadIndexFile({ indexDbPath }, recordingLogger(logCalls))
    preloadEnded = true

    expect(logCalls.map((logCall) => logCall.message)).toEqual(["search index preload complete"])
    // Reads of 1 MiB would need at least one turn each, 143 in all
    expect(threadHolds).toBeLessThan(70)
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
