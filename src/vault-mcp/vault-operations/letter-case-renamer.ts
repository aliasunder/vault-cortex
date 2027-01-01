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
 *    1. Park the entry in a new folder of its own inside .vault-cortex-tmp/.
 *    2. Wait until the old name has left the Sync client's list.
 *    3. Place the entry at the new spelling, or back at the old one when the
 *       wait or the placing fails.
 *  A server killed between steps 1 and 3 leaves the entry in .vault-cortex-tmp/.
 *
 *  After step 1 the folder's listing is the only evidence of what is there. A
 *  Docker Desktop mount keeps opening the parked entry under a spelling that was
 *  looked up before, long after the listing has dropped it. A hard link or an
 *  exclusive create at that spelling still works there. */
import type { Stats } from "node:fs"
import { link, lstat, mkdir, mkdtemp, readdir, rename, rmdir, unlink } from "node:fs/promises"
import { basename, dirname, join, posix, relative } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { isNameListed, renameToReservedName } from "./vault-filesystem.js"
import { openSyncClientRecord } from "./sync-client-record.js"
import type { SyncClientRecord } from "./sync-client-record.js"
import { foldPathAsMacDisk } from "../../utils/case-fold-path.js"
import { describeError } from "../../utils/describe-error.js"
import { lstatOrNull } from "../../utils/fs.js"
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
}

/** The folder at the vault's root where an entry waits, one new folder per
 *  rename. Obsidian Sync skips a root folder whose name starts with a dot, and
 *  nothing but this module writes to or empties this one. */
const PARKING_FOLDER = ".vault-cortex-tmp"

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
  constructor(readonly takenName: string) {
    super(`"${takenName}" was created during the rename`)
  }
}

/** The Sync client's list, and whether it held the old name before the entry was
 *  parked. */
type SyncObservation = { record: SyncClientRecord; oldNameWasListed: boolean }

/** Opens the Sync client's list and reads whether it holds the old name. Throws
 *  when the container's startup gave no path, and closes the list when that
 *  first read fails. */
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

/** Removes a rename's folder in PARKING_FOLDER once the entry has left it. rmdir
 *  removes only an empty folder, so anything another program put there stays,
 *  and a failure is only logged. */
const removeParkingFolder = async (parkingFolder: string, logger: Logger): Promise<void> => {
  try {
    await rmdir(parkingFolder)
  } catch (error) {
    logger.warn(`could not remove a letter-case rename's folder in ${PARKING_FOLDER}/`, {
      path: parkingFolder,
      error: describeError(error),
    })
  }
}

/** Whether the entry has left one name and reached another, judged by the two
 *  folders' listings. */
const hasEntryMoved = async (params: {
  fromFullPath: string
  toFullPath: string
}): Promise<boolean> => {
  const [fromNameListed, toNameListed] = await Promise.all([
    isNameListed(params.fromFullPath),
    isNameListed(params.toFullPath),
  ])
  return toNameListed && !fromNameListed
}

/** Moves the entry into a new folder of its own in PARKING_FOLDER and returns
 *  its vault-relative path there. The folder's random name means nothing else
 *  can be at that path. */
const moveIntoParkingFolder = async (
  params: { vaultPath: string; oldPath: string },
  logger: Logger,
): Promise<string> => {
  const parkingRoot = join(params.vaultPath, PARKING_FOLDER)
  await mkdir(parkingRoot, { recursive: true })
  const parkingFolder = await mkdtemp(join(parkingRoot, "rename-"))
  const oldFullPath = join(params.vaultPath, params.oldPath)
  const parkedFullPath = join(parkingFolder, basename(params.oldPath))
  try {
    await rename(oldFullPath, parkedFullPath)
  } catch (error) {
    // Some disks report a failure for a rename they carried out. The entry is
    // then parked, so the rename goes on from there instead of reporting that
    // nothing was written.
    if (await hasEntryMoved({ fromFullPath: oldFullPath, toFullPath: parkedFullPath })) {
      logger.warn("the disk reported a failure for a rename it carried out", {
        path: params.oldPath,
        error: describeError(error),
      })
      return relative(params.vaultPath, parkedFullPath)
    }
    await removeParkingFolder(parkingFolder, logger)
    throw error
  }
  return relative(params.vaultPath, parkedFullPath)
}

/** Takes the old name away by parking the entry, and returns its vault-relative
 *  path in PARKING_FOLDER. Any failure is a "move aborted" error, because the
 *  entry is then still under its old name. */
const parkEntry = async (params: LetterCaseRename, logger: Logger): Promise<string> => {
  const { oldPath, newPath } = params
  try {
    return await moveIntoParkingFolder({ vaultPath: params.vaultPath, oldPath }, logger)
  } catch (error) {
    logger.error(`${params.kind} move aborted: could not take the old name away`, {
      from: oldPath,
      to: newPath,
      error: describeError(error),
    })
    throw new Error(
      `move aborted: could not rename to "${newPath}", because the ${params.kind} could not be moved into ${PARKING_FOLDER}/ first. Nothing was written.`,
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

/** Throws SpellingTakenError when the folder's listing holds the name in any
 *  letter case. It reads the listing rather than looking the name up, because a
 *  Docker Desktop mount keeps opening a spelling looked up before. */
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

/** Whether a hard link that reported a failure was made. The parked entry then
 *  has one more name, and the target is listed. The target is never looked up,
 *  because a Docker Desktop mount can answer that lookup with the parked entry
 *  when no link exists, and its only name would then be removed. */
const isLinkMade = async (
  params: ParkedEntryPlacement & { linksBefore: number },
): Promise<boolean> => {
  const parkedStats = await lstatOrNull(params.parkedFullPath)
  const hasNewLink = Boolean(parkedStats && parkedStats.nlink > params.linksBefore)
  return hasNewLink && (await isNameListed(params.targetFullPath))
}

/** Whether a rename that reported a failure placed the parked entry. A rename
 *  keeps the entry's size and modified time, so another program's file that
 *  took the new name in the meantime does not count. */
const isParkedEntryPlaced = async (
  params: ParkedEntryPlacement & { parkedStats: Stats },
): Promise<boolean> => {
  const { parkedFullPath, targetFullPath, parkedStats } = params
  const hasMoved = await hasEntryMoved({ fromFullPath: parkedFullPath, toFullPath: targetFullPath })

  if (!hasMoved) return false

  const placedStats = await lstatOrNull(targetFullPath)
  return placedStats?.size === parkedStats.size && placedStats.mtimeMs === parkedStats.mtimeMs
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
      // A disk can report a failure for a link it made, with EEXIST as well
      if (await isLinkMade({ ...params, linksBefore: parkedStats.nlink })) {
        logger.warn("the disk reported a failure for a hard link it made", {
          path: targetFullPath,
          error: describeError(error),
        })
        return { parkedNameRemains: true }
      }
      if (isErrnoException(error, "EEXIST")) throw error
      logger.warn("could not hard-link a renamed entry, so it is renamed instead", {
        error: describeError(error),
      })
    }
  }

  try {
    await renameToReservedName({ fromPath: parkedFullPath, toPath: targetFullPath }, logger)
  } catch (error) {
    // The reservation found a file at the new name, so nothing was renamed
    if (isErrnoException(error, "EEXIST")) throw error

    // As when parking, a disk can report a failure for a rename it carried out
    const isPlaced = await isParkedEntryPlaced({ ...params, parkedStats })

    if (!isPlaced) throw error
    logger.warn("the disk reported a failure for a rename it carried out", {
      path: targetFullPath,
      error: describeError(error),
    })
  }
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
  // leave the entry in PARKING_FOLDER.
  await mkdir(dirname(targetFullPath), { recursive: true })
  await assertNoSpellingListed(targetFullPath)
  return linkOrRenameParkedEntry(params, logger)
}

/** Removes the parked name when a hard link kept it, then the folder parking
 *  made for it. The entry already has its name, so a failure is logged and
 *  never undoes the rename. PARKING_FOLDER itself stays, because removing it
 *  could race another rename that is creating its folder there. */
const cleanUpParkingFolder = async (
  params: { vaultPath: string; parkedPath: string; parkedNameRemains: boolean },
  logger: Logger,
): Promise<void> => {
  const parkedFullPath = join(params.vaultPath, params.parkedPath)

  if (params.parkedNameRemains) {
    try {
      await unlink(parkedFullPath)
    } catch (error) {
      logger.warn(`could not remove the parked name in ${PARKING_FOLDER}/`, {
        path: params.parkedPath,
        error: describeError(error),
      })
      return
    }
  }
  await removeParkingFolder(dirname(parkedFullPath), logger)
}

/** `parkedPath` is the entry's vault-relative path in PARKING_FOLDER. */
type ParkedEntry = { rename: LetterCaseRename; parkedPath: string }

/** Gives the parked entry `targetPath`, the new spelling or the old one, then
 *  removes what parking left. */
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
  await cleanUpParkingFolder({ vaultPath, parkedPath, parkedNameRemains }, logger)
}

/** Where to find an entry that stays parked. No tool opens PARKING_FOLDER, and
 *  no device shows the `:remote` image's, so that message leads with what the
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

/** Whether the parked entry is still in its folder in PARKING_FOLDER. A missing
 *  folder does not hold it. A folder that cannot be listed for any other reason
 *  counts as holding it, so the error keeps naming the parked path. */
const isEntryStillParked = async (parkedEntry: ParkedEntry, logger: Logger): Promise<boolean> => {
  const parkedFullPath = join(parkedEntry.rename.vaultPath, parkedEntry.parkedPath)
  try {
    return await isNameListed(parkedFullPath)
  } catch (error) {
    if (isErrnoException(error, "ENOENT")) return false
    logger.warn(`could not list a letter-case rename's folder in ${PARKING_FOLDER}/`, {
      path: parkedEntry.parkedPath,
      error: describeError(error),
    })
    return true
  }
}

/** Gives the parked entry its old name again. When that fails too, the
 *  "move incomplete" error says where the entry may be:
 *  - An entry still in PARKING_FOLDER is named by its parked path.
 *  - An entry that left PARKING_FOLDER may be at either name already, because a
 *    disk can report a failure for a rename it carried out, the put-back's own
 *    included. The error then names both and asks that nothing be removed. */
const putEntryBack = async (parkedEntry: ParkedEntry, logger: Logger): Promise<void> => {
  const { oldPath, newPath, kind } = parkedEntry.rename
  try {
    await unparkEntry({ ...parkedEntry, targetPath: oldPath }, logger)
  } catch (error) {
    const entryStillParked = await isEntryStillParked(parkedEntry, logger)

    logger.error(`${kind} move incomplete: could not put the ${kind} back`, {
      from: oldPath,
      to: newPath,
      parkedPath: parkedEntry.parkedPath,
      entryStillParked,
      error: describeError(error),
    })

    if (!entryStillParked) {
      throw new Error(
        `move incomplete: the ${kind} is no longer in ${PARKING_FOLDER}/ and may already be "${newPath}" or "${oldPath}". Check both names before removing anything.`,
        { cause: error },
      )
    }
    throw buildStaysParkedError({ ...parkedEntry, error })
  }
}

/** Gives the parked entry its new name. When that fails, the entry goes back to
 *  its old name and the error is "move aborted"; when the put-back fails as
 *  well, its "move incomplete" error is thrown instead. */
const placeAtNewName = async (parkedEntry: ParkedEntry, logger: Logger): Promise<void> => {
  const { oldPath, newPath, kind } = parkedEntry.rename
  try {
    await unparkEntry({ ...parkedEntry, targetPath: newPath }, logger)
  } catch (error) {
    logger.error(`${kind} move aborted: could not create the new name`, {
      from: oldPath,
      to: newPath,
      error: describeError(error),
    })

    // When a spelling of the name is there again, the old one would be a second
    // spelling beside it. This call refuses that, and the entry stays parked.
    await putEntryBack(parkedEntry, logger)
    throw new Error(
      `move aborted: could not rename to "${newPath}", so the ${kind} is back under its old name.`,
      { cause: error },
    )
  }
}

/** Throws the move's own errors. Each one says where the entry is:
 *  - "move aborted": at its old name, unchanged;
 *  - "move incomplete": parked in PARKING_FOLDER or, when it left that folder
 *    unseen, at the new or the old name. */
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
