import { mkdir, rename, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { logger } from "../../../../../logger.js"
import type { ChangeRecorder } from "../../contract/change-recorder-contract.js"
import { readFileState } from "../../versioned-files/file-state.js"
import { createVersionHistory } from "../../factory/version-history-factory.js"
import type { FileVersion, VersionHistory } from "../../contract/version-history-contract.js"
import { createVaultAndDataFolder } from "./create-vault-and-data-folder.js"

export type TestHistory = {
  vaultPath: string
  dbPath: string
  history: VersionHistory
  /** A recorder for one tool call. */
  startCall: (tool?: string) => ChangeRecorder
  /** Writes a file as an outside program does, with no record. */
  writeOutsideServer: (path: string, content: string | Uint8Array) => Promise<void>
  /** Saves a file through a recorder. */
  saveFile: (path: string, content: string | Uint8Array, recorder?: ChangeRecorder) => Promise<void>
  deleteFile: (path: string, recorder?: ChangeRecorder) => Promise<void>
  /** Moves a file through a recorder, with one rename. */
  moveFile: (
    paths: { oldPath: string; newPath: string },
    recorder?: ChangeRecorder,
  ) => Promise<void>
  /** The earlier texts of a path as strings, newest first; null where none is
   *  kept. */
  readEarlierTexts: (path: string) => (string | null)[]
  /** A path's history without its IDs and times, newest first. */
  describeHistory: (path: string) => DescribedVersion[]
  /** Whether the file at a path is what the newest record says a change left. */
  isUnchangedSinceLastRecord: (path: string) => Promise<boolean>
}

type DescribedVersion = {
  changeKind: FileVersion["changeKind"]
  path: string
  newPath?: string
  tool: string
  earlierText: string | null
}

/** Makes an empty vault and a data folder beside it, removed when the test ends,
 *  with a version history over them. */
export const createTestHistory = async (
  settings: { retentionDays?: number; maxBytes?: number } = {},
): Promise<TestHistory> => {
  const { vaultPath, dbPath } = await createVaultAndDataFolder()
  const history = createVersionHistory(
    { vaultPath, dbPath, retentionDays: 30, maxBytes: 500_000_000, ...settings },
    logger,
  )

  const startCall: TestHistory["startCall"] = (tool = "vault_write_note") => {
    return history.startRecorder({ tool, member: undefined, app: undefined })
  }
  const writeOutsideServer: TestHistory["writeOutsideServer"] = async (path, content) => {
    await mkdir(dirname(join(vaultPath, path)), { recursive: true })
    await writeFile(join(vaultPath, path), content)
  }
  const readEarlierText = ({ earlierText }: FileVersion): string | null => {
    return earlierText ? history.readEarlierText(earlierText.textId, logger).toString("utf8") : null
  }

  return {
    vaultPath,
    dbPath,
    history,
    startCall,
    writeOutsideServer,
    saveFile: async (path, content, recorder = startCall()) => {
      const fullPath = join(vaultPath, path)
      await recorder.recordChange(
        {
          change: { kind: "saved", fullPath, content },
          applyChange: () => writeOutsideServer(path, content),
        },
        logger,
      )
    },
    deleteFile: async (path, recorder = startCall("vault_delete_note")) => {
      const fullPath = join(vaultPath, path)
      await recorder.recordChange(
        { change: { kind: "deleted", fullPath }, applyChange: () => unlink(fullPath) },
        logger,
      )
    },
    moveFile: async ({ oldPath, newPath }, recorder = startCall("vault_move_note")) => {
      const fullPath = join(vaultPath, oldPath)
      const newFullPath = join(vaultPath, newPath)
      await mkdir(dirname(newFullPath), { recursive: true })
      await recorder.recordChange(
        {
          change: { kind: "moved", fullPath, newFullPath },
          applyChange: () => rename(fullPath, newFullPath),
        },
        logger,
      )
    },
    readEarlierTexts: (path) => history.listFileVersions(path, logger).map(readEarlierText),
    describeHistory: (path) => {
      return history.listFileVersions(path, logger).map((version) => ({
        changeKind: version.changeKind,
        path: version.path,
        ...(version.changeKind === "moved" && { newPath: version.newPath }),
        tool: version.operation.tool,
        earlierText: readEarlierText(version),
      }))
    },
    isUnchangedSinceLastRecord: async (path) => {
      const state = await readFileState(join(vaultPath, path))

      if (state.kind === "absent") throw new Error(`no file at ${path}`)
      return history.isUnchangedSinceLastRecord({ path, fingerprint: state.fingerprint }, logger)
    },
  }
}
