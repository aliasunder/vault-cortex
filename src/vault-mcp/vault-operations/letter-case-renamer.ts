/** Renames a note or file whose new name differs from its old one only in letter
 *  case, without losing it on a synced device.
 *
 *  Why a plain rename does not do:
 *  - Obsidian Sync uploads a new name at once and reports a removed one only
 *    after it checks again. A device that ignores letter case then saves the
 *    new file into the old one, and the old name's deletion removes it, there
 *    and everywhere.
 *  - On a Docker Desktop mount, and on a FAT disk, a rename between the two
 *    spellings reports success and changes nothing.
 *
 *  So the old name leaves first, and the new one appears once Sync has noticed:
 *    1. Park the entry in the vault's .trash/ folder, which nothing syncs.
 *    2. Wait until the old name has left the Sync client's list.
 *    3. Place the entry at the new spelling, or back at the old one when the
 *       wait or the placing fails.
 *  A server killed between steps 1 and 3 leaves the entry in .trash/.
 *
 *  After step 1 the folder's listing is the only evidence of what is there. A
 *  Docker Desktop mount keeps opening the parked entry under a spelling that was
 *  looked up before, long after the listing has dropped it. A hard link or an
 *  exclusive create at that spelling still works there. */
import { link, lstat, mkdir, readdir, unlink } from "node:fs/promises"
import { basename, dirname, join, posix, relative } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import {
  moveToTrash,
  pruneEmptyParents,
  renameToReservedName,
  trashDomainLockKey,
} from "./vault-filesystem.js"
import { openSyncClientRecord } from "./sync-client-record.js"
import type { SyncClientRecord } from "./sync-client-record.js"
import { foldPathAsMacDisk } from "../../utils/case-fold-path.js"
import { describeError } from "../../utils/describe-error.js"
import { withFileLock } from "../../utils/file-write-lock.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import type { Logger } from "../../logger.js"

/** The Sync client that shares the vault's folder with the server:
 *  - `in-container`: the `:remote` image's own client, whose list of files the
 *    server can read. The path is missing when the container's startup did not
 *    provide it.
 *  - `unknown`: whatever runs outside the container, such as the Obsidian app on
 *    the same computer, or no Sync at all. */
export type SyncClient =
  { kind: "in-container"; stateDbPath: string | undefined } | { kind: "unknown" }

type LetterCaseRename = {
  vaultPath: string
  /** Both paths are vault-relative and have the same folder. */
  oldPath: string
  newPath: string
  kind: "note" | "file"
  hardLinksSupported: boolean
  syncClient: SyncClient
  /** Drops the search index's row for a file that was at the parked path before,
   *  as a delete does. The retention sweep (trash-sweeper.ts) would otherwise
   *  take the parked entry for that file and could delete it. */
  clearStaleTrashEntry: (trashRelativePath: string) => void
}

/** The pause when no list can show that the old name has left. Obsidian checks a
 *  removed file again after 100 ms, so this allows a busy app 50 times that. */
const UNOBSERVED_PAUSE_MS = 5_000

/** The wait for the list to drop the old name, UNOBSERVED_PAUSE_MS included when
 *  it comes first. The server's shutdown gives a running call 10 seconds, and
 *  the move still has to place the entry and update the links. */
const LIST_WAIT_MS = 6_000

const LIST_POLL_INTERVAL_MS = 50

/** Another writer created a spelling of the name while the entry was parked.
 *  `takenName` is that spelling. */
class SpellingTakenError extends Error {
  constructor(
    readonly takenName: string,
    options?: ErrorOptions,
  ) {
    super(`"${takenName}" was created during the rename`, options)
  }
}

/** The Sync client's list, and whether it held the old name before the entry was
 *  parked. */
type SyncObservation = { record: SyncClientRecord; oldNameWasListed: boolean }

const openSyncObservation = (params: {
  stateDbPath: string | undefined
  oldPath: string
}): SyncObservation => {
  const { stateDbPath } = params

  if (!stateDbPath) throw new Error("the path to the Sync client's record is not set")

  const record = openSyncClientRecord(stateDbPath)
  try {
    return { record, oldNameWasListed: record.listsPath(params.oldPath) }
  } catch (error) {
    record.close()
    throw error
  }
}

/** Returns null when there is no list to read. Throws when there should be one
 *  and it cannot be read, before anything moves, because the rename would then
 *  be as unsafe as a plain one. */
const openSyncObservationOrNull = (
  params: LetterCaseRename,
  logger: Logger,
): SyncObservation | null => {
  const { syncClient, oldPath } = params

  if (syncClient.kind === "unknown") return null
  try {
    return openSyncObservation({ stateDbPath: syncClient.stateDbPath, oldPath })
  } catch (error) {
    logger.error("letter-case rename refused: the Sync client's record is unreadable", {
      path: oldPath,
      error: describeError(error),
    })
    throw new Error(
      `move aborted: cannot read Obsidian Sync's record of the vault, which shows when a letter-case rename of "${oldPath}" is safe. Nothing was written. Ask the server's operator to restart the server.`,
      { cause: error },
    )
  }
}

const parkEntry = async (params: LetterCaseRename, logger: Logger): Promise<string> => {
  const { vaultPath, oldPath, newPath } = params
  try {
    return await moveToTrash(
      {
        vaultPath,
        relativePath: oldPath,
        fullPath: join(vaultPath, oldPath),
        clearStaleTrashEntry: params.clearStaleTrashEntry,
      },
      logger,
    )
  } catch (error) {
    logger.error(`${params.kind} move aborted: could not take the old name away`, {
      from: oldPath,
      to: newPath,
      error: describeError(error),
    })
    throw new Error(
      `move aborted: could not rename to "${newPath}", because the ${params.kind} could not be moved through .trash/. Nothing was written.`,
      { cause: error },
    )
  }
}

/** Resolves true when the new spelling is safe to create.
 *  - Without a list, time is the only evidence.
 *  - When the list did not hold the entry, the client may not have noticed it yet
 *    and can still add it. So the pause comes first, and the list is read after
 *    it.
 *  - The first poll that finds the name gone decides, with no second poll to
 *    confirm it, because an upload that is already running can write the row
 *    back after the client has stopped syncing the file.
 *  - A list that stops being readable proves nothing, so it resolves false. */
const waitForOldNameToLeave = async (
  params: { observation: SyncObservation | null; oldPath: string },
  logger: Logger,
): Promise<boolean> => {
  const { observation, oldPath } = params

  if (!observation) {
    await sleep(UNOBSERVED_PAUSE_MS)
    return true
  }

  const { record, oldNameWasListed } = observation

  if (!oldNameWasListed) await sleep(UNOBSERVED_PAUSE_MS)

  const pollingMs = oldNameWasListed ? LIST_WAIT_MS : LIST_WAIT_MS - UNOBSERVED_PAUSE_MS
  const pollLimit = pollingMs / LIST_POLL_INTERVAL_MS
  try {
    for (let pollsLeft = pollLimit; pollsLeft > 0; pollsLeft -= 1) {
      if (!record.listsPath(oldPath)) return true
      await sleep(LIST_POLL_INTERVAL_MS)
    }
  } catch (error) {
    logger.error("letter-case rename: the Sync client's record became unreadable", {
      path: oldPath,
      error: describeError(error),
    })
  }
  return false
}

const assertNoSpellingListed = async (fullPath: string): Promise<void> => {
  const foldedName = foldPathAsMacDisk(basename(fullPath))
  const listedNames = await readdir(dirname(fullPath))
  const takenName = listedNames.find((name) => foldPathAsMacDisk(name) === foldedName)

  if (takenName) throw new SpellingTakenError(takenName)
}

type ParkedEntryPlacement = {
  parkedFullPath: string
  targetFullPath: string
  hardLinksSupported: boolean
}

/** Places the parked entry at the target without replacing a file there, which
 *  fails with EEXIST. Returns whether the parked name remains as a second link
 *  to the entry.
 *  - Where the disk refuses a hard link, the entry is renamed. Parking it took a
 *    rename as well, so a rename works on any disk that got this far.
 *  - A symlink is always renamed, because a hard link to one follows it on some
 *    systems. */
const linkOrRenameParkedEntry = async (
  params: ParkedEntryPlacement,
  logger: Logger,
): Promise<{ parkedNameRemains: boolean }> => {
  const { parkedFullPath, targetFullPath } = params
  const parkedStats = await lstat(parkedFullPath)

  if (params.hardLinksSupported && !parkedStats.isSymbolicLink()) {
    try {
      await link(parkedFullPath, targetFullPath)
      return { parkedNameRemains: true }
    } catch (error) {
      if (isErrnoException(error, "EEXIST")) throw error
      logger.warn("could not hard-link a renamed entry, so it is renamed instead", {
        error: describeError(error),
      })
    }
  }

  await renameToReservedName({ fromPath: parkedFullPath, toPath: targetFullPath }, logger)
  return { parkedNameRemains: false }
}

/** Gives the parked entry a name that must be free in every spelling. */
const giveParkedEntryName = async (
  params: ParkedEntryPlacement,
  logger: Logger,
): Promise<{ parkedNameRemains: boolean }> => {
  const { targetFullPath } = params

  // Another call can prune the folder while the entry is parked. The folder's
  // own name is not checked for a second spelling, because a refusal here would
  // leave the entry in .trash/.
  await mkdir(dirname(targetFullPath), { recursive: true })
  await assertNoSpellingListed(targetFullPath)
  try {
    return await linkOrRenameParkedEntry(params, logger)
  } catch (error) {
    if (!isErrnoException(error, "EEXIST")) throw error

    // A file appeared at the target after the listing was read
    throw new SpellingTakenError(basename(targetFullPath), { cause: error })
  }
}

/** Removes what parking left in .trash/. The entry already has its name, so a
 *  failure is logged and never undoes the rename. */
const cleanUpTrash = async (
  params: { vaultPath: string; parkedPath: string; parkedNameRemains: boolean },
  logger: Logger,
): Promise<void> => {
  const trashRoot = join(params.vaultPath, ".trash")
  const parkedFullPath = join(params.vaultPath, params.parkedPath)
  try {
    // Deletes and the retention sweep take this lock too, so neither has its
    // .trash/ folder pruned while it works there
    await withFileLock(trashDomainLockKey(params.vaultPath), async () => {
      if (params.parkedNameRemains) await unlink(parkedFullPath)

      // Walks up from the parked name and stops at .trash/, which stays
      await pruneEmptyParents(
        { vaultPath: trashRoot, path: relative(trashRoot, parkedFullPath) },
        logger,
      )
    })
  } catch (error) {
    logger.warn("could not clean up .trash/ after a letter-case rename", {
      path: params.parkedPath,
      error: describeError(error),
    })
  }
}

/** `parkedPath` is the entry's vault-relative path in .trash/. */
type ParkedEntry = { rename: LetterCaseRename; parkedPath: string }

const unparkEntry = async (
  params: ParkedEntry & { targetPath: string },
  logger: Logger,
): Promise<void> => {
  const { parkedPath } = params
  const { vaultPath, hardLinksSupported } = params.rename
  const { parkedNameRemains } = await giveParkedEntryName(
    {
      parkedFullPath: join(vaultPath, parkedPath),
      targetFullPath: join(vaultPath, params.targetPath),
      hardLinksSupported,
    },
    logger,
  )
  await cleanUpTrash({ vaultPath, parkedPath, parkedNameRemains }, logger)
}

/** Where to find an entry that stays parked. No tool opens .trash/, and no
 *  device shows the `:remote` image's, so that message leads with what the
 *  vault's owner can reach. */
const parkedEntryRemedy = ({ rename, parkedPath }: ParkedEntry): string => {
  const { oldPath, kind, syncClient } = rename

  switch (syncClient.kind) {
    case "in-container":
      return `Ask the vault's owner to restore "${oldPath}" from Obsidian Sync's deleted files; the server also holds it as "${parkedPath}".`
    case "unknown":
      return `The ${kind} is in the vault as "${parkedPath}"; ask the vault's owner to move it back.`
  }
}

/** The error for an entry that stays parked because neither name could be given
 *  to it. */
const buildStaysParkedError = (params: ParkedEntry & { error: unknown }): Error => {
  const { error } = params
  const { oldPath } = params.rename
  const remedy = parkedEntryRemedy(params)

  if (!(error instanceof SpellingTakenError)) {
    return new Error(`move incomplete: could not put "${oldPath}" back. ${remedy}`, {
      cause: error,
    })
  }

  const takenPath = posix.join(posix.dirname(oldPath), error.takenName)
  return new Error(
    `move incomplete: another program created "${takenPath}" during the rename, and it was left as it is. ${remedy}`,
    { cause: error },
  )
}

const putEntryBack = async (parkedEntry: ParkedEntry, logger: Logger): Promise<void> => {
  const { oldPath, newPath, kind } = parkedEntry.rename
  try {
    await unparkEntry({ ...parkedEntry, targetPath: oldPath }, logger)
  } catch (error) {
    logger.error(`${kind} move incomplete: the ${kind} stays in .trash/`, {
      from: oldPath,
      to: newPath,
      parkedPath: parkedEntry.parkedPath,
      error: describeError(error),
    })
    throw buildStaysParkedError({ ...parkedEntry, error })
  }
}

const placeAtNewName = async (parkedEntry: ParkedEntry, logger: Logger): Promise<void> => {
  const { oldPath, newPath, kind } = parkedEntry.rename
  try {
    await unparkEntry({ ...parkedEntry, targetPath: newPath }, logger)
  } catch (error) {
    // A spelling of the name is there again. The old one would be a second
    // spelling beside it, so the entry stays parked.
    if (error instanceof SpellingTakenError) {
      logger.error(`${kind} move incomplete: the ${kind} stays in .trash/`, {
        from: oldPath,
        to: newPath,
        parkedPath: parkedEntry.parkedPath,
        error: describeError(error),
      })
      throw buildStaysParkedError({ ...parkedEntry, error })
    }

    logger.error(`${kind} move aborted: could not create the new name`, {
      from: oldPath,
      to: newPath,
      error: describeError(error),
    })
    await putEntryBack(parkedEntry, logger)
    throw new Error(
      `move aborted: could not rename to "${newPath}", so the ${kind} is back under its old name.`,
      { cause: error },
    )
  }
}

/** Throws the move's own errors. Each one says where the entry is:
 *  - "move aborted": at its old name, unchanged;
 *  - "move incomplete": parked in .trash/. */
const renameLetterCase = async (params: LetterCaseRename, logger: Logger): Promise<void> => {
  const { oldPath, kind } = params
  const observation = openSyncObservationOrNull(params, logger)
  try {
    const parkedPath = await parkEntry(params, logger)
    const parkedEntry: ParkedEntry = { rename: params, parkedPath }
    const oldNameLeft = await waitForOldNameToLeave({ observation, oldPath }, logger)

    if (!oldNameLeft) {
      await putEntryBack(parkedEntry, logger)
      throw new Error(
        `move aborted: Obsidian Sync has not noticed that "${oldPath}" left, so the ${kind} is back under that name. Retry in a minute.`,
      )
    }

    await placeAtNewName(parkedEntry, logger)
  } finally {
    observation?.record.close()
  }
}

export const letterCaseRenamer = { renameLetterCase }
