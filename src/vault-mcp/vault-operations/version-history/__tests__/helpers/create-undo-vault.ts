import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { logger as defaultLogger } from "../../../../../logger.js"
import type { Logger } from "../../../../../logger.js"
import { inProcessBodyTagParser } from "../../../../search/__tests__/body-tag-test-helpers.js"
import { mover } from "../../../mover.js"
import { tagRenamer } from "../../../tag-renamer.js"
import { vaultFs } from "../../../vault-filesystem.js"
import type { ChangeRecorder } from "../../change-recorder.js"
import { operationUndoer } from "../../operation-undoer.js"
import type { UndoResult } from "../../operation-undoer.js"
import { createTestHistory } from "./create-test-history.js"
import type { TestHistory } from "./create-test-history.js"

/** Paths with their content, as text or as bytes. */
export type VaultFiles = Readonly<Record<string, string | Uint8Array>>

type UndoParams = Parameters<typeof operationUndoer.undoOperation>[0]

/** What an undo reports, without the undone operation, which holds an ID and a
 *  time. */
type UndoSummary = Omit<UndoResult, "operation">

const UNDO_TOOL = "vault_undo_operation"

export type UndoVault = TestHistory & {
  /** Every file outside `.trash/`, with its bytes as Latin-1 text, so any two that
   *  differ in a byte differ here. */
  readVault: () => Promise<Record<string, string>>
  /** Runs one call, and returns the ID of its operation. */
  runCall: (
    makeChanges: (changeRecorder: ChangeRecorder) => Promise<unknown>,
    tool?: string,
  ) => Promise<string>
  writeNote: (path: string, body: string) => Promise<string>
  deleteNote: (path: string) => Promise<string>
  renameTag: (params: { from: string; to: string }) => Promise<string>
  /** Moves a note or another file with the real mover. */
  move: (oldPath: string, newPath: string) => Promise<string>
  /** The move an undo makes, for a test that acts around it. Without a recorder it
   *  belongs to the undo that runs. */
  moveBack: (
    paths: { fromPath: string; toPath: string },
    logger: Logger,
    changeRecorder?: ChangeRecorder,
  ) => ReturnType<UndoParams["moveFile"]>
  /** Undoes an operation with the real mover and the real delete. */
  undo: (operationId: string, overrides?: Partial<UndoParams>) => Promise<UndoSummary>
  preview: (operationId: string, overrides?: Partial<UndoParams>) => Promise<UndoSummary>
  /** The ID of the newest operation, such as the undo that ran last. */
  findNewestOperationId: () => string
}

/** Makes a vault with the given files and its version history, and the calls that
 *  an undo takes back. */
export const createUndoVault = async (
  files: VaultFiles = {},
  options: { maxBytes?: number; logger?: Logger } = {},
): Promise<UndoVault> => {
  const { logger = defaultLogger, ...historySettings } = options
  const testHistory = await createTestHistory(historySettings)
  const { history, vaultPath } = testHistory

  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(vaultPath, path)), { recursive: true })
    await writeFile(join(vaultPath, path), content)
  }

  const runCall: UndoVault["runCall"] = async (makeChanges, tool = "vault_write_note") => {
    return history.runOperation({ tool, member: undefined, app: undefined }, async (recorder) => {
      await makeChanges(recorder)
      return recorder.getOperationId() ?? "nothing recorded"
    })
  }

  const moveWithRecorder = async (params: {
    oldPath: string
    newPath: string
    pruneEmptyFolders?: boolean
    changeRecorder: ChangeRecorder
  }): ReturnType<UndoParams["moveFile"]> => {
    const [allNotePaths, allAssetPaths] = await Promise.all([
      vaultFs.listNotes({ vaultPath }, logger),
      vaultFs.listAssets({ vaultPath }, logger),
    ])
    const moveParams = {
      vaultPath,
      protectedPaths: ["About Me"],
      // The mover's own scan of the vault finds the linking notes
      backlinkSources: [],
      linksNamingDestination: [],
      allNotePaths,
      allAssetPaths,
      pruneEmptyFolders: false,
      windowsBindMount: false,
      syncClient: { kind: "unknown" as const },
      ...params,
    }
    return params.oldPath.endsWith(".md")
      ? mover.moveNote(moveParams, logger)
      : mover.moveFile(moveParams, logger)
  }

  // Set while an undo runs, so that moveBack records in the undo's operation
  let undoRecorder: ChangeRecorder | undefined

  const runUndo = async (
    params: Pick<UndoParams, "operationId" | "dryRun"> & Partial<UndoParams>,
  ): Promise<UndoSummary> => {
    return history.runOperation(
      { tool: UNDO_TOOL, member: undefined, app: undefined },
      async (changeRecorder) => {
        undoRecorder = changeRecorder
        const { operation: _operation, ...summary } = await operationUndoer.undoOperation(
          {
            versionHistory: history,
            vaultPath,
            windowsBindMount: false,
            isStepAllowed: () => true,
            changeRecorder,
            moveFile: ({ fromPath, toPath }) => {
              return moveWithRecorder({ oldPath: fromPath, newPath: toPath, changeRecorder })
            },
            deleteFile: ({ path, checkBeforeDelete }, undoLogger) => {
              const deleteParams = {
                vaultPath,
                path,
                protectedPaths: ["About Me"],
                pruneEmptyFolders: false,
                trashOption: "none" as const,
                changeRecorder,
                checkBeforeDelete,
              }
              return path.endsWith(".md")
                ? vaultFs.deleteNote(deleteParams, undoLogger)
                : vaultFs.deleteAsset(deleteParams, undoLogger)
            },
            ...params,
          },
          logger,
        )
        return summary
      },
    )
  }

  return {
    ...testHistory,
    runCall,
    readVault: async () => {
      const entries = await readdir(vaultPath, { recursive: true, withFileTypes: true })
      const filePaths = entries
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
      const contents = await Promise.all(
        filePaths.map(async (filePath) => {
          return [relative(vaultPath, filePath), await readFile(filePath, "latin1")] as const
        }),
      )
      const visibleContents = contents.filter(([path]) => !path.startsWith(".trash/"))
      return Object.fromEntries(visibleContents.toSorted(([a], [b]) => (a < b ? -1 : 1)))
    },
    writeNote: (path, body) => {
      return runCall((changeRecorder) => {
        const writeParams = { vaultPath, path, body, overwrite: true, windowsBindMount: false }
        return vaultFs.writeNote({ ...writeParams, changeRecorder }, logger)
      })
    },
    deleteNote: (path) => {
      return runCall((changeRecorder) => {
        return vaultFs.deleteNote(
          {
            vaultPath,
            path,
            protectedPaths: [],
            pruneEmptyFolders: false,
            trashOption: "none",
            changeRecorder,
          },
          logger,
        )
      }, "vault_delete_note")
    },
    renameTag: ({ from, to }) => {
      return runCall((changeRecorder) => {
        return tagRenamer.renameTag(
          {
            vaultPath,
            from,
            to,
            merge: true,
            dryRun: false,
            bodyTagParser: inProcessBodyTagParser,
            changeRecorder,
          },
          logger,
        )
      }, "vault_rename_tag")
    },
    moveBack: ({ fromPath, toPath }, _moveLogger, changeRecorder = undoRecorder) => {
      if (!changeRecorder) throw new Error("no undo runs")
      return moveWithRecorder({ oldPath: fromPath, newPath: toPath, changeRecorder })
    },
    move: (oldPath, newPath) => {
      return runCall((changeRecorder) => {
        return moveWithRecorder({ oldPath, newPath, changeRecorder })
      }, "vault_move_note")
    },
    undo: (operationId, overrides) => runUndo({ operationId, dryRun: false, ...overrides }),
    preview: (operationId, overrides) => runUndo({ operationId, dryRun: true, ...overrides }),
    findNewestOperationId: () => {
      const { operations } = history.listOperations({ limit: 1, notesOnly: false }, logger)
      return operations.at(0)?.operationId ?? "no operation"
    },
  }
}
