/** Reads the search index file into the operating system's file cache after startup.
 *
 *  A search reads its vectors through better-sqlite3, which runs on the server's one JavaScript
 *  thread. While the index is only on disk, as after a host restart or after a Docker image pull
 *  pushes it out of memory, that read makes every client wait for the disk. */

import { open, read } from "node:fs"
import { promisify } from "node:util"
import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"

const openFile = promisify(open)
const readFromFile = promisify(read)

/** Large enough that a disk limited by reads per second serves the file quickly, and small enough
 *  for a host with little memory, because every read reuses the one buffer. */
const READ_BUFFER_BYTES = 1024 * 1024

/** Reads the index file from start to end with asynchronous reads and drops the bytes. Never
 *  rejects: a failure is logged, and the first search then reads the index from disk itself. */
export const preloadIndexFile = async (
  { indexDbPath }: { indexDbPath: string },
  logger: Logger,
): Promise<void> => {
  const preloadStart = performance.now()

  try {
    // This descriptor stays open for the life of the process:
    // - The process holds SQLite's lock on this file, and closing any descriptor of a file drops
    //   every POSIX lock the process has on it, which can corrupt the index:
    //   https://www.sqlite.org/howtocorrupt.html#_posix_advisory_locks_canceled_by_a_separate_thread_doing_close_
    // - A FileHandle from node:fs/promises can't stand in for the descriptor, because Node closes
    //   one and throws an uncaught error when it is garbage-collected.
    const indexFileDescriptor = await openFile(indexDbPath, "r")
    const readBuffer = Buffer.allocUnsafe(READ_BUFFER_BYTES)
    // Both change with each read: the loop ends at the first read that returns nothing.
    let totalBytesRead = 0
    let lastBytesRead: number

    do {
      const { bytesRead } = await readFromFile(indexFileDescriptor, { buffer: readBuffer })
      lastBytesRead = bytesRead
      totalBytesRead += bytesRead
    } while (lastBytesRead > 0)

    logger.info("search index preload complete", {
      bytes: totalBytesRead,
      durationMs: Math.round(performance.now() - preloadStart),
    })
  } catch (error) {
    logger.warn("search index preload failed, so the first search may be slow", {
      error: describeError(error),
    })
  }
}
