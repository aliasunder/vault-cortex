/** Per-file write locks — three modes sharing one lock map so all vault write
 *  paths are aware of each other regardless of which mode they use.
 *
 *  - `withFileLock` — **serializing.** Queues behind the previous write so
 *    each operation runs against the latest state. Used where the operation
 *    reads inside the lock: memory-store's appends and deletes, the trash moves
 *    and sweep, and the checks on new names.
 *  - `withExclusiveFileLock` — **fail-fast.** Rejects immediately when a
 *    write is already in progress, so the caller knows to re-read and retry
 *    rather than executing a write planned against stale state. Used by the
 *    note, file and task edits, where the caller's intent (e.g. old_text for
 *    replace) was formed from an earlier read.
 *  - `withExclusiveMultiFileLock` — **fail-fast over a set of files.** Locks
 *    every path all-or-nothing: if any is busy, rejects without locking the
 *    rest. Used by the mover, whose move writes the moved note or file's new
 *    path, removes its old one and rewrites every backlink source in one
 *    operation, and by the tag renamer, which writes every note that has the
 *    tag.
 *
 *  The lock map is a module-level singleton — all importers in the same
 *  process share it, so a vault_update_memory and a vault_replace_in_note
 *  targeting the same file correctly block/reject each other.
 *
 *  Lock keys are folded (see lockKeyForPath), so two spellings that the vault's
 *  disk, Obsidian Sync or another device treats as one name mutually exclude. */

import { resolve } from "node:path"
import { caseFoldPath } from "../../utils/case-fold-path.js"
import { foldPathAsAnyDevice } from "../obsidian-markdown/vault-paths.js"

// The map holds one promise per file path — that file's most recent write.
// An entry is removed once the file's writes settle and no later write is
// queued (see forgetIfStillTail), so the map only holds files with a write
// in flight.
const fileWriteLocks = new Map<string, Promise<unknown>>()

/** The key is folded on every platform, for two reasons:
 *  - Where the vault's disk opens one file under both spellings (macOS and
 *    Windows bind mounts), they must share a key, or concurrent writes lose
 *    updates.
 *  - A new name is checked against the names its folder already has. Two calls
 *    that create two spellings at once must share a key, or neither check sees
 *    the other's note.
 *
 *  caseFoldPath runs on top, so "ı" and "i" share a key too, in case some disk
 *  joins them. Joining too much costs little, because keys never touch disk. Two
 *  files under one key at worst hit a spurious fail-fast rejection or a harmless
 *  queue. */
const lockKeyForPath = (filePath: string): string => {
  return caseFoldPath(foldPathAsAnyDevice(resolve(filePath)))
}

/** Throws when a write holds this path in any spelling. It has the path from
 *  before its checks until its file is saved, so the path can still be missing
 *  from the disk. */
export const assertPathNotBeingWritten = (filePath: string): void => {
  if (fileWriteLocks.has(lockKeyForPath(filePath))) {
    throw new Error("concurrent write in progress")
  }
}

/** Whether a write holds a path inside this folder, other than `ownFilePath`,
 *  the one the caller itself holds. */
export const isFolderBeingWrittenTo = (params: {
  folderPath: string
  ownFilePath: string
}): boolean => {
  const folderKeyPrefix = `${lockKeyForPath(params.folderPath)}/`
  const ownKey = lockKeyForPath(params.ownFilePath)

  return [...fileWriteLocks.keys()].some((key) => {
    return key !== ownKey && key.startsWith(folderKeyPrefix)
  })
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
  const lockKeys = filePaths.map(lockKeyForPath)
  const uniqueLockKeys = [...new Set(lockKeys)]
  const anyFileBusy = uniqueLockKeys.some((key) => fileWriteLocks.has(key))

  if (anyFileBusy) {
    throw new Error("concurrent write in progress")
  }
  // Deferring the operation to a microtask lets every key register first —
  // otherwise the operation's synchronous prefix could observe its own paths
  // as still unlocked and re-enter another lock helper on them.
  const thisWrite = Promise.resolve().then(operation)
  for (const key of uniqueLockKeys) {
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
