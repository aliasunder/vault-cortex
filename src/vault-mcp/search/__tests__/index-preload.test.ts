import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Database from "better-sqlite3"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { logger } from "../../../logger.js"
import { preloadIndexFile } from "../index-preload.js"

const createTempFolder = async (): Promise<string> => {
  const folder = await mkdtemp(join(tmpdir(), "index-preload-"))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))
  return folder
}

const spyOnLogs = () => {
  const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
  const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
  onTestFinished(() => {
    infoSpy.mockRestore()
    warnSpy.mockRestore()
  })
  return { infoSpy, warnSpy }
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
    const { infoSpy, warnSpy } = spyOnLogs()

    await preloadIndexFile({ indexDbPath }, logger)

    expect(infoSpy).toHaveBeenCalledExactlyOnceWith("search index preload complete", {
      bytes: 2_500_000,
      durationMs: expect.any(Number),
    })
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("logs a warning and resolves when the file can't be opened", async () => {
    const indexDbPath = join(await createTempFolder(), "missing.db")
    const { infoSpy, warnSpy } = spyOnLogs()

    await preloadIndexFile({ indexDbPath }, logger)

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      "search index preload failed, so the first search may be slow",
      { error: `[Error]: ENOENT: no such file or directory, open '${indexDbPath}'` },
    )
    expect(infoSpy).not.toHaveBeenCalled()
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
      const { infoSpy } = spyOnLogs()
      const locksBefore = await readOwnFileLocks(indexDbPath)

      await preloadIndexFile({ indexDbPath }, logger)

      const { size } = await stat(indexDbPath)
      expect(infoSpy).toHaveBeenCalledExactlyOnceWith("search index preload complete", {
        bytes: size,
        durationMs: expect.any(Number),
      })
      expect(locksBefore).toHaveLength(1)
      expect(await readOwnFileLocks(indexDbPath)).toEqual(locksBefore)
    },
  )
})
