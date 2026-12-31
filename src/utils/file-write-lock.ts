/** Per-file write locks — three modes sharing one lock map so all vault write
 *  paths are aware of each other regardless of which mode they use.
 *
 *  - `withFileLock` — **serializing.** Queues behind the previous write so
 *    each operation runs against the latest state. Used by memory-store,
 *    whose append/delete operations read inside the lock.
 *  - `withExclusiveFileLock` — **fail-fast.** Rejects immediately when a
 *    write is already in progress, so the caller knows to re-read and retry
 *    rather than executing a write planned against stale state. Used by
 *    vault-patcher and vault-filesystem, where the caller's intent (e.g.
 *    old_text for replace) was formed from an earlier read.
 *  - `withExclusiveMultiFileLock` — **fail-fast over a set of files.** Locks
 *    every path all-or-nothing: if any is busy, rejects without locking the
 *    rest. Used by the mover, whose move writes the moved note or file's new
 *    path, removes its old one and rewrites every backlink source in one
 *    operation. The folder mover uses it too, for the folder's files and then
 *    for the linking files. The tag renamer locks every note that has the tag.
 *
 *  The lock map is a module-level singleton — all importers in the same
 *  process share it, so a vault_update_memory and a vault_replace_in_note
 *  targeting the same file correctly block/reject each other.
 *
 *  Lock keys are case- and Unicode-normalization-folded (see lockKeyForPath),
 *  so two spellings of the same file mutually exclude on the filesystems
 *  where they ARE the same file (macOS/Windows bind mounts). */

import { resolve, sep } from "node:path"
import { caseFoldPath } from "./case-fold-path.js"

// The map holds one promise per file path — that file's most recent write.
// An entry is removed once the file's writes settle and no later write is
// queued (see forgetIfStillTail), so the map only holds files with a write
// in flight.
const fileWriteLocks = new Map<string, Promise<unknown>>()

/** The key is case-folded on every platform.
 *
 *  - case-insensitive filesystems (macOS/Windows bind mounts) — two spellings
 *    of one file must share a lock key, or concurrent writes lose updates
 *  - case-sensitive filesystems — the fold costs nothing; keys never touch
 *    disk, and genuinely distinct case-colliding files at worst hit a
 *    spurious fail-fast rejection or a harmless queue */
const lockKeyForPath = (filePath: string): string => {
  return caseFoldPath(resolve(filePath))
}

/** Removes the map entry once the write settles, but only if no later write
 *  has queued behind it — the settled write is still the tail. */
const cleanupAfterWrite = (key: string, thisWrite: Promise<unknown>): void => {
  const forgetIfStillTail = (): void => {
    if (fileWriteLocks.get(key) === thisWrite) {
      fileWriteLocks.delete(key)
    }
  }
  void thisWrite.then(forgetIfStillTail, forgetIfStillTail)
}

/** Serializing lock — queues `operation` behind the previous write to the
 *  same file so concurrent operations run one-at-a-time. Passing `operation`
 *  as both `.then` handlers runs it whether the previous write resolved or
 *  threw, so one failed write can't make later ones skip their turn.
 *
 *  Uses `.then()` rather than `async/await` because the function must queue
 *  the operation behind the previous promise without itself awaiting the
 *  chain — awaiting would make the caller wait for the entire chain, not
 *  just its own operation. */
export const withFileLock = <T>(filePath: string, operation: () => Promise<T>): Promise<T> => {
  const key = lockKeyForPath(filePath)
  const previousWrite = fileWriteLocks.get(key) ?? Promise.resolve()
  const thisWrite = previousWrite.then(operation, operation)
  fileWriteLocks.set(key, thisWrite)
  cleanupAfterWrite(key, thisWrite)
  return thisWrite
}

/** Fail-fast lock over a set of files — throws at once, before returning a
 *  promise, when a write is already in progress on any of them, without
 *  locking the rest, so a partial acquisition can never strand a lock. An
 *  async caller that awaits the call sees the throw as a rejection.
 *  Acquisition is synchronous (checked and taken in one event-loop tick), so
 *  two overlapping calls can't deadlock or interleave. Used for operations
 *  that write several files as one unit (a move rewriting the moved path
 *  plus its backlink sources). */
export const withExclusiveMultiFileLock = <T>(
  filePaths: readonly string[],
  operation: () => Promise<T>,
): Promise<T> => {
  const keys = [...new Set(filePaths.map(lockKeyForPath))]
  const anyFileBusy = keys.some((key) => fileWriteLocks.has(key))

  if (anyFileBusy) {
    throw new Error("concurrent write in progress")
  }
  // Deferring the operation to a microtask lets every key register first —
  // otherwise the operation's synchronous prefix could observe its own paths
  // as still unlocked and re-enter another lock helper on them.
  const thisWrite = Promise.resolve().then(operation)
  for (const key of keys) {
    fileWriteLocks.set(key, thisWrite)
    cleanupAfterWrite(key, thisWrite)
  }
  return thisWrite
}

/** Fail-fast lock — rejects immediately when a write is already in progress
 *  on the same file rather than queuing behind it. This prevents a write
 *  planned against stale state from silently executing after the in-flight
 *  write changes the file. The caller should re-read the file and retry.
 *  This is the single-file case of withExclusiveMultiFileLock. */
export const withExclusiveFileLock = <T>(
  filePath: string,
  operation: () => Promise<T>,
): Promise<T> => withExclusiveMultiFileLock([filePath], operation)

/** Whether a write is in progress on any path below `folderPath`, leaving out
 *  the locks on `ownLockedPaths`, which the caller holds itself. An operation on a
 *  whole folder needs this check, because a lock on the folder covers that one
 *  path and nothing below it. */
export const isOtherWriteInsideFolder = (params: {
  folderPath: string
  ownLockedPaths: readonly string[]
}): boolean => {
  const folderPrefix = `${lockKeyForPath(params.folderPath)}${sep}`
  const ownKeys = new Set(params.ownLockedPaths.map(lockKeyForPath))
  return [...fileWriteLocks.keys()].some((key) => {
    return key.startsWith(folderPrefix) && !ownKeys.has(key)
  })
}
