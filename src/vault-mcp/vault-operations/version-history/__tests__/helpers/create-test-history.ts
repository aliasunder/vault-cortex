import { mkdir, mkdtemp, rename, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { onTestFinished } from "vitest"
import { logger } from "../../../../../logger.js"
import type { ChangeRecorder } from "../../change-recorder.js"
import { createVersionHistory } from "../../version-history.js"
import type { FileVersion, VersionHistory } from "../../version-history.js"

export type TestHistory = {
  vaultPath: string
  dbPath: string
  history: VersionHistory
  /** A recorder for one tool call. */
  startCall: (tool?: string) => ChangeRecorder
  /** Writes a file as an outside program does, with no record. */
  writeOutside: (path: string, content: string | Uint8Array) => Promise<void>
  /** Saves a file through a recorder. */
  save: (path: string, content: string | Uint8Array, recorder?: ChangeRecorder) => Promise<void>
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
  isAsLastRecorded: (path: string) => Promise<boolean>
}

type DescribedVersion = {
  change: FileVersion["change"]
  path: string
  newPath?: string
  tool: string
  earlierText: string | null
}

/** Makes an empty vault and a data folder beside it, removed when the test ends,
 *  with a version history over them. */
export const createTestHistory = async (
  settings: { enabled?: boolean; retentionDays?: number; maxBytes?: number } = {},
): Promise<TestHistory> => {
  const rootPath = await mkdtemp(join(tmpdir(), "version-history-"))
  onTestFinished(() => rm(rootPath, { recursive: true, force: true }))
  const vaultPath = join(rootPath, "vault")
  const dbPath = join(rootPath, "data", "history.db")
  await mkdir(vaultPath)
  await mkdir(dirname(dbPath))
  const history = createVersionHistory(
    {
      vaultPath,
      dbPath,
      enabled: true,
      retentionDays: 30,
      maxBytes: 500_000_000,
      ...settings,
    },
    logger,
  )

  const startCall: TestHistory["startCall"] = (tool = "vault_write_note") => {
    return history.startRecorder({ tool, member: undefined, app: undefined })
  }
  const writeOutside: TestHistory["writeOutside"] = async (path, content) => {
    await mkdir(dirname(join(vaultPath, path)), { recursive: true })
    await writeFile(join(vaultPath, path), content)
  }
  const readEarlierText = ({ earlierText }: FileVersion): string | null => {
    return earlierText ? history.readText(earlierText.textId, logger).toString("utf8") : null
  }

  return {
    vaultPath,
    dbPath,
    history,
    startCall,
    writeOutside,
    save: async (path, content, recorder = startCall()) => {
      const fullPath = join(vaultPath, path)
      await recorder.recordChange(
        {
          change: { kind: "saved", fullPath, content },
          applyChange: () => writeOutside(path, content),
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
    readEarlierTexts: (path) => history.listVersions(path, logger).map(readEarlierText),
    describeHistory: (path) => {
      return history.listVersions(path, logger).map((version) => ({
        change: version.change,
        path: version.path,
        ...(version.change === "moved" && { newPath: version.newPath }),
        tool: version.operation.tool,
        earlierText: readEarlierText(version),
      }))
    },
    isAsLastRecorded: (path) => {
      return history.isAsLastRecorded({ path, fullPath: join(vaultPath, path) }, logger)
    },
  }
}
