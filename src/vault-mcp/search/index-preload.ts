/** Reads the search index file into the operating system's file cache after startup.
 *
 *  A search reads its vectors through better-sqlite3, which runs on the server's one JavaScript
 *  thread. While the index is only on disk, as after a host restart or after a Docker image pull
 *  pushes it out of memory, that read makes every client wait for the disk. */

import { open, readv } from "node:fs"
import { promisify } from "node:util"
import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"

const openFile = promisify(open)
const readIntoBuffers = promisify(readv)

/** The memory the preload uses, since every read reuses the one buffer. Small enough for a host with
 *  little memory. */
const READ_BUFFER_BYTES = 1024 * 1024

/** How many times each read call fills the buffer, which makes one call 64 MiB.
 *  - Each call has to be started by the server's one thread, and the passes that index the vault
 *    after startup keep that thread busy. With 1 MiB calls, the preload spends most of its time
 *    waiting to start the next one.
 *  - Ending the process waits for a call that is still running, so a call stays far shorter than the
 *    whole file. */
const BUFFER_FILLS_PER_READ = 64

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
    // The same buffer in every place, because the bytes are not used
    const readTargets = Array.from({ length: BUFFER_FILLS_PER_READ }, () => readBuffer)
    // Both change with each read: the loop ends at the first read that returns nothing.
    let totalBytesRead = 0
    let lastBytesRead: number

    do {
      const { bytesRead } = await readIntoBuffers(indexFileDescriptor, readTargets)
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
