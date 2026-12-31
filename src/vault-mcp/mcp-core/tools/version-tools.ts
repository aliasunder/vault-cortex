/** Version history tool registration — list, read, restore, undo. */

import { z } from "zod"
import { epochMsToIso } from "../../../utils/epoch-ms-to-iso.js"
import { MAX_TEXT_OUTPUT_BYTES } from "../../vault-operations/asset-text.js"
import { resolveDeleteOptions } from "../../vault-operations/delete-options.js"
import { indexedMover } from "../../vault-operations/indexed-mover.js"
import { vaultFs } from "../../vault-operations/vault-filesystem.js"
import type { Operation } from "../../vault-operations/version-history/db/versions-store.js"
import { MAX_KEPT_FILE_MIB } from "../../vault-operations/version-history/file-state.js"
import { operationUndoer } from "../../vault-operations/version-history/operation-undoer.js"
import type { UndoResult } from "../../vault-operations/version-history/operation-undoer.js"
import type { UndoStep } from "../../vault-operations/version-history/undo-decisions.js"
import type {
  FileVersion,
  OperationSummary,
} from "../../vault-operations/version-history/version-history.js"
import { versionReader } from "../../vault-operations/version-history/version-reader.js"
import { versionRestorer } from "../../vault-operations/version-history/version-restorer.js"
import type { RestoreResult } from "../../vault-operations/version-history/version-restorer.js"
import { TOOL_NAMES } from "../tool-registry.js"
import type { ToolName } from "../tool-registry.js"
import { appendSentences } from "../utils/write-result-text.js"
import {
  MAX_LISTED_RESULT_ENTRIES,
  buildLimitedListFields,
  buildOperationIdField,
  formatTextWindow,
} from "./tool-helpers.js"
import type { ToolRegistrationContext } from "./tool-helpers.js"
import {
  CONCURRENT_WRITE_RETRY_ERROR_ENTRY,
  FILESYSTEM_ERROR_ENTRY,
  PATH_SAFETY_ERROR_ENTRY,
  PRUNE_KEEPS_FOLDER_SENTENCE,
} from "./tool-description-text.js"

// ── Description text ───────────────────────────────────────────

/** How a tool's texts name the files it serves, and what they say of a path. */
type ServedFilesWording = Readonly<{
  fileNoun: string
  pathDescription: string
  pathErrorEntries: string
}>

const NOTES_WORDING: ServedFilesWording = {
  fileNoun: "note",
  pathDescription:
    'Vault-relative path of the note, deleted or not, including ".md" (e.g. "Projects/plan.md"). Use the exact letter case.',
  pathErrorEntries: `${PATH_SAFETY_ERROR_ENTRY}
- path must end in .md — add the extension; only notes are served
${FILESYSTEM_ERROR_ENTRY}`,
}

const NOTES_AND_TEXT_FILES_WORDING: ServedFilesWording = {
  fileNoun: "note or text file",
  pathDescription:
    'Vault-relative path of the file, deleted or not, including its extension (e.g. "Projects/plan.md"). Use the exact letter case.',
  pathErrorEntries: `${PATH_SAFETY_ERROR_ENTRY}
${FILESYSTEM_ERROR_ENTRY}`,
}

// ── Results ────────────────────────────────────────────────────

/** An operation's own fields in a result. A name nobody gave is left out. */
const formatOperation = ({ operationId, startedAt, tool, member, app }: Operation) => {
  return {
    operation_id: operationId,
    changed_at: epochMsToIso(startedAt),
    tool,
    ...(member && { member }),
    ...(app && { app }),
  }
}

/** What an operation did to one file, without the file's path. */
const formatChange = (version: FileVersion) => {
  return {
    change: version.change,
    ...(version.change === "moved" && { new_path: version.newPath }),
    ...(version.earlierText && { earlier_bytes: version.earlierText.bytes }),
  }
}

const formatFileVersion = (version: FileVersion, requestedPath: string) => {
  const hadAnotherPath = version.path !== requestedPath
  return {
    ...formatOperation(version.operation),
    // A moved file's entry names both paths, so that new_path never stands alone
    ...((hadAnotherPath || version.change === "moved") && { path: version.path }),
    ...formatChange(version),
  }
}

const formatOperationFile = (version: FileVersion) => {
  return { path: version.path, ...formatChange(version) }
}

const formatOperationSummary = (operation: OperationSummary) => {
  return {
    ...formatOperation(operation),
    file_count: operation.fileCount,
    first_paths: operation.firstPaths,
  }
}

const describeRestore = ({ path, outcome, bytes, advisories }: RestoreResult): string => {
  if (outcome === "unchanged") return `${path} has that text already, so nothing was changed`
  return appendSentences(`Restored ${path} (${bytes} bytes)`, advisories)
}

const formatUndoResult = (result: UndoResult): Record<string, unknown> => {
  const { operation, undone, notUndone, unchangedCount, prunedFolderCount, advisories } = result
  const undoneEntries = undone.map(({ path, action, pathNow, isAsBefore }) => {
    return {
      path,
      action,
      ...(pathNow && { new_path: pathNow }),
      ...(isAsBefore === false && { as_before: isAsBefore }),
    }
  })
  return {
    undone_operation: formatOperation(operation),
    files_undone: undone.length,
    files_not_undone: notUndone.length,
    files_unchanged: unchangedCount,
    ...buildLimitedListFields("not_undone", notUndone),
    ...buildLimitedListFields("undone", undoneEntries),
    ...(prunedFolderCount > 0 && { pruned_empty_folders: prunedFolderCount }),
    ...(advisories.length > 0 && { advisories }),
  }
}

/** The tool that makes each step of an undo by hand. The server's owner can
 *  disable it, and an undo then leaves that step out too. */
const STEP_TOOL_NAMES: Readonly<Record<UndoStep, { note: ToolName; otherFile: ToolName }>> = {
  write: { note: "vault_write_note", otherFile: "vault_write_file" },
  delete: { note: "vault_delete_note", otherFile: "vault_delete_file" },
  move: { note: "vault_move_note", otherFile: "vault_move_file" },
}

const isNotePath = (path: string): boolean => path.endsWith(".md")

// ── Registration ───────────────────────────────────────────────

export const registerVersionTools = ({
  registerTool,
  safeHandler,
  safeHandlerContent,
  isToolEnabled,
  whenToolEnabledText,
  formatEnabledToolList,
  vaultPath,
  versionHistory,
  config,
  search,
  uploadLinks,
}: ToolRegistrationContext): void => {
  const notesOnly = !config.fileToolsEnabled
  const historyScope = { versionHistory, vaultPath, notesOnly }
  const servedFilesWording = notesOnly ? NOTES_WORDING : NOTES_AND_TEXT_FILES_WORDING

  // A restore writes a whole file, as vault_write_file does. Without that tool,
  // which a server's owner can disable, it puts back notes only.
  const restoresNotesOnly = !isToolEnabled("vault_write_file")
  const restoredFilesWording = restoresNotesOnly ? NOTES_WORDING : NOTES_AND_TEXT_FILES_WORDING

  const keptFilesText = notesOnly
    ? "Every note's text is kept."
    : `The text of every note is kept, and of any other UTF-8 file up to ${MAX_KEPT_FILE_MIB} MiB. Any other file, such as an image or a PDF, is listed, but no version of it can be read or restored.`

  const findOperationIdRemedy = isToolEnabled("vault_list_versions")
    ? "copy operation_id from vault_list_versions with the same path; the version can also have expired"
    : "the version can have expired"
  const findKeptTextRemedy = isToolEnabled("vault_list_versions")
    ? "use an operation that vault_list_versions shows with earlier_bytes"
    : "use another operation"
  const versionErrorEntries = `- no such version — ${findOperationIdRemedy}
- no earlier text — the operation created the file, or no version of this kind of file is kept; ${findKeptTextRemedy}`

  // Only an upload link places an image or a PDF over the text-write limit. An undone
  // move must not give such a file another kind's extension, which vault_move_file
  // refuses too.
  const maxTextBytes = isToolEnabled("vault_get_upload_link")
    ? uploadLinks.limits.maxTextBytes
    : undefined

  const moveToolNames = formatEnabledToolList(["vault_move_note", "vault_move_file"])
  const moveBackText = moveToolNames && `; to move the file back, use ${moveToolNames}`

  const operationIdSchema = z
    .string()
    .min(1)
    .describe("The operation whose earlier text to use, from the list of versions.")

  registerTool(
    TOOL_NAMES.VAULT_LIST_VERSIONS,
    {
      title: "List Versions",
      description: `List the changes this server made to a ${servedFilesWording.fileNoun}, newest first. Each entry names an operation (one tool call) and stands for the text the file had just before it.

Example: vault_list_versions({ path: "Projects/plan.md" })
Example: vault_list_versions({ operation_id: "0b6f0c0e-5d0a-4c55-9d1e-3f1f6a1c2b7d" }) — the files one tag rename changed
Example: vault_list_versions({ limit: 5 }) — the newest operations in the vault

When to use: Finding the version to go back to after an edit, an overwrite, a move or a delete, or seeing what an earlier call changed.${whenToolEnabledText("vault_read_version", " Read a version with vault_read_version.")}${whenToolEnabledText("vault_restore_version", " Put one back with vault_restore_version.")}${whenToolEnabledText("vault_undo_operation", " Take back a whole operation with vault_undo_operation.")}

Parameters:
- path: a deleted file is found at the path it had. A moved one is found at its new path, with its changes from before the move.
- path and operation_id together: what that operation did to that file.

Behavior:
- Versions are kept for up to ${config.versionHistoryRetentionDays} days. ${keptFilesText}
- A change made in Obsidian has no entry. The text it left is the version of the first entry made after it.
- A path or an operation with nothing recorded returns an empty list, not an error.

Errors:
${servedFilesWording.pathErrorEntries}

Returns: JSON, always with total (the full count before limit).
- With path: versions, each with operation_id, changed_at, tool, change (created, edited, moved or deleted) and earlier_bytes (the size of the version, absent when no text is kept); member (whose member secret approved the app's sign-in, when one did) and app (what the client calls itself, not checked); path when the file had another one before the change, and new_path for a move.
- With operation_id alone: operation (operation_id, changed_at, tool, member, app) and files, each with path, change, new_path and earlier_bytes.
- With no path or operation_id: operations, each with operation_id, changed_at, tool, member, app, file_count and first_paths (at most five).`,
      inputSchema: {
        path: z.string().min(1).optional().describe(servedFilesWording.pathDescription),
        operation_id: z
          .string()
          .min(1)
          .optional()
          .describe("Only this operation, by the ID an entry shows."),
        limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .default(20)
          .describe("Max entries returned (default 20)."),
      },
    },
    async ({ path, operation_id: operationId, limit }, reqLogger) => {
      reqLogger.info("tool_call", { path, operationId, limit })

      if (path) {
        return safeHandler(
          reqLogger,
          () => {
            return versionReader.listFileVersions(
              { ...historyScope, path, operationId, limit },
              reqLogger,
            )
          },
          (result) => {
            reqLogger.info("tool_result", { total: result.total })
            return JSON.stringify({
              versions: result.versions.map((version) => formatFileVersion(version, result.path)),
              total: result.total,
            })
          },
        )
      }

      if (operationId) {
        return safeHandler(
          reqLogger,
          () => {
            return versionReader.listOperationFiles(
              { ...historyScope, operationId, limit },
              reqLogger,
            )
          },
          ({ operation, files, total }) => {
            reqLogger.info("tool_result", { total })
            return JSON.stringify({
              ...(operation && { operation: formatOperation(operation) }),
              files: files.map(formatOperationFile),
              total,
            })
          },
        )
      }

      return safeHandler(
        reqLogger,
        () => versionReader.listOperations({ ...historyScope, limit }, reqLogger),
        ({ operations, total }) => {
          reqLogger.info("tool_result", { total })
          return JSON.stringify({ operations: operations.map(formatOperationSummary), total })
        },
      )
    },
  )

  registerTool(
    TOOL_NAMES.VAULT_READ_VERSION,
    {
      title: "Read Version",
      description: `Read the text a ${servedFilesWording.fileNoun} had just before one operation changed, moved or deleted it.

Example: vault_read_version({ path: "Projects/plan.md", operation_id: "0b6f0c0e-5d0a-4c55-9d1e-3f1f6a1c2b7d" })
Example: vault_read_version({ path: "Projects/plan.md", operation_id: "0b6f0c0e-5d0a-4c55-9d1e-3f1f6a1c2b7d", start_line: 1, limit: 50 }) — its first 50 lines

When to use: Checking a version before it is put back, or taking one lost passage out of it to add to the current text.${whenToolEnabledText("vault_list_versions", " Find operation_id with vault_list_versions.")}${whenToolEnabledText("vault_restore_version", " To put the whole version back, use vault_restore_version, which needs no read first.")}

Errors:
${versionErrorEntries}
- text output too large, over ${MAX_TEXT_OUTPUT_BYTES / 1024} KiB — page it with start_line and limit, or reduce limit when a single window overflows
- start line past the end — the message states the line count; resend a start_line within it
${servedFilesWording.pathErrorEntries}

Returns: The whole text, a note's properties block included. When start_line or limit is given, the lines come after a line that states the window ("Projects/plan.md — lines 1–50 of 250 (continue with start_line: 51)").`,
      inputSchema: {
        path: z.string().min(1).describe(servedFilesWording.pathDescription),
        operation_id: operationIdSchema,
        start_line: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("First line to return, 1-based (default 1)."),
        limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Maximum lines returned (default: all remaining)."),
      },
    },
    async ({ path, operation_id: operationId, start_line: startLine, limit }, reqLogger) => {
      reqLogger.info("tool_call", { path, operationId, startLine, limit })
      return safeHandlerContent(
        reqLogger,
        () => {
          return versionReader.readVersion(
            { ...historyScope, path, operationId, startLine, limit },
            reqLogger,
          )
        },
        ({ text, path: storedPath, lineWindow }) => {
          reqLogger.info("tool_result", { textBytes: Buffer.byteLength(text), ...lineWindow })
          const textBlock = { type: "text" as const, text }

          if (!lineWindow) return [textBlock]
          return [
            { type: "text" as const, text: formatTextWindow(storedPath, lineWindow) },
            textBlock,
          ]
        },
      )
    },
  )

  registerTool(
    TOOL_NAMES.VAULT_RESTORE_VERSION,
    {
      title: "Restore Version",
      description: `Put back the text a ${restoredFilesWording.fileNoun} had just before one operation. It replaces the file's whole text, later edits included, and creates a deleted file again.

Example: vault_restore_version({ path: "Projects/plan.md", operation_id: "0b6f0c0e-5d0a-4c55-9d1e-3f1f6a1c2b7d" })

When to use: Taking back an edit, an overwrite or a delete.${whenToolEnabledText("vault_list_versions", " Find operation_id with vault_list_versions.")}${whenToolEnabledText("vault_read_version", " When later edits should stay, read the version with vault_read_version and add only the lost passage to the current text.")}

Behavior:
- The text it replaces is kept as a version too.
- It changes one file.${whenToolEnabledText("vault_undo_operation", " To take back everything the operation changed, use vault_undo_operation.")} At the old path of a moved file it makes a copy${moveBackText}.

Errors:
${versionErrorEntries}
- changed since the last recorded change — somebody edited the file outside this server; tell the user what the restore would replace, then set overwrite: true
- cannot restore, what is there now is a folder, is not UTF-8 text or is larger than ${MAX_KEPT_FILE_MIB} MiB — no version of it could be kept, so ask the user to move it away first
- not a file — a broken link has this name; ask the user to move it away
${CONCURRENT_WRITE_RETRY_ERROR_ENTRY}
${restoredFilesWording.pathErrorEntries}

Returns: Confirmation message — "Restored <path> (<bytes> bytes)", or that the file has that text already. When the text comes from another path, a sentence names that path.`,
      inputSchema: {
        path: z.string().min(1).describe(restoredFilesWording.pathDescription),
        operation_id: operationIdSchema,
        overwrite: z
          .boolean()
          .optional()
          .default(false)
          .describe("Replace a file that was changed outside this server (default: false)."),
      },
    },
    async ({ path, operation_id: operationId, overwrite }, reqLogger, changeRecorder) => {
      reqLogger.info("tool_call", { path, operationId, overwrite })
      return safeHandler(
        reqLogger,
        () => {
          return versionRestorer.restoreVersion(
            {
              ...historyScope,
              notesOnly: restoresNotesOnly,
              path,
              operationId,
              overwrite,
              windowsBindMount: config.windowsBindMount,
              changeRecorder,
            },
            reqLogger,
          )
        },
        (result) => {
          reqLogger.info("tool_result", { outcome: result.outcome })
          return describeRestore(result)
        },
      )
    },
  )

  const findUndoIdRemedy = whenToolEnabledText(
    "vault_list_versions",
    "; find the ID with vault_list_versions",
  )

  registerTool(
    TOOL_NAMES.VAULT_UNDO_OPERATION,
    {
      title: "Undo Operation",
      description: `Undo everything one earlier tool call changed. Edited and deleted files get their exact earlier text back, files it created are deleted, and a moved file goes back with every link to it. A file that was changed since is left alone and named.

Example: vault_undo_operation({ operation_id: "0b6f0c0e-5d0a-4c55-9d1e-3f1f6a1c2b7d", dry_run: true }) — lists what the undo of a tag merge would do to each note
Example: vault_undo_operation({ operation_id: "0b6f0c0e-5d0a-4c55-9d1e-3f1f6a1c2b7d" })

When to use: Taking back a call that changed many files, such as a tag merge or a move, also one that stopped halfway. Make a dry run first.${whenToolEnabledText("vault_restore_version", " To put back one file, whatever was changed in it since, use vault_restore_version.")}

Parameters:
- ${PRUNE_KEEPS_FOLDER_SENTENCE}

Behavior:
- Undoing a move is the exception to "left alone": a file that was edited since goes back with its edits, and links to it are updated in every note, also in notes edited or written since. A dry run does not list the notes written since.
- Only the text decides what "changed since" means. When somebody made the same change again since, this takes that one back.
- No version of an image or a PDF is kept, so one that was added stays, and one that was replaced or deleted does not come back.
- An undo is an operation too, so it can be undone by its own operation_id.
- The same call again finishes an undo that stopped or left files out, and changes nothing when all is done. A large undo goes on after a client stops waiting for it.

Errors:
- no such operation — it changed nothing, or its versions have expired${findUndoIdRemedy}
- operation is still running or being undone — wait, then retry
- cannot undo the move, nothing was changed — the message names the files that stand in the way and what to do
- move aborted, or move incomplete — the message says what it left and the next step
${CONCURRENT_WRITE_RETRY_ERROR_ENTRY}
${FILESYSTEM_ERROR_ENTRY}

Returns: JSON with undone_operation (operation_id, changed_at, tool, member, app); files_undone, files_not_undone and files_unchanged (already as before the operation); not_undone, each with path and reason; undone, each with path and action (text_restored, created_again, deleted, moved_back or links_updated), and for a move new_path (where the file is now) and as_before: false when its content is not the earlier one, for example after a later edit. operation_id is this undo's own, absent from a dry run and when nothing changed. Each list holds at most ${MAX_LISTED_RESULT_ENTRIES} entries; not_undone_not_listed and undone_not_listed count the rest.`,
      inputSchema: {
        operation_id: z
          .string()
          .min(1)
          .describe(
            "The operation to undo, by the ID that its call returned or the list of versions shows.",
          ),
        dry_run: z
          .boolean()
          .optional()
          .default(false)
          .describe("Return the result without changing a file. Default false."),
        prune_empty_folders: z
          .boolean()
          .optional()
          .default(false)
          .describe("When true, also remove folders the undo leaves empty. Default false."),
      },
    },
    async (
      { operation_id: operationId, dry_run: dryRun, prune_empty_folders: pruneEmptyFolders },
      reqLogger,
      changeRecorder,
    ) => {
      reqLogger.info("tool_call", { operationId, dryRun, pruneEmptyFolders })
      return safeHandler(
        reqLogger,
        () => {
          return operationUndoer.undoOperation(
            {
              versionHistory,
              vaultPath,
              windowsBindMount: config.windowsBindMount,
              changeRecorder,
              operationId,
              dryRun,
              isStepAllowed: ({ step, path }) => {
                const { note, otherFile } = STEP_TOOL_NAMES[step]
                return isToolEnabled(isNotePath(path) ? note : otherFile)
              },
              moveFile: ({ fromPath, toPath }, logger) => {
                const moveParams = {
                  vaultPath,
                  config,
                  search,
                  oldPath: fromPath,
                  newPath: toPath,
                  pruneEmptyFolders,
                  changeRecorder,
                }

                if (isNotePath(fromPath)) return indexedMover.moveNote(moveParams, logger)
                return indexedMover.moveFile({ ...moveParams, maxTextBytes }, logger)
              },
              deleteFile: async ({ path, checkBeforeDelete }, logger) => {
                const deleteOptions = await resolveDeleteOptions(
                  { config, vaultPath, search },
                  logger,
                )
                const deleteParams = {
                  vaultPath,
                  path,
                  pruneEmptyFolders,
                  ...deleteOptions,
                  checkBeforeDelete,
                  changeRecorder,
                }

                if (isNotePath(path)) return vaultFs.deleteNote(deleteParams, logger)
                return vaultFs.deleteAsset(deleteParams, logger)
              },
            },
            reqLogger,
          )
        },
        (result) => {
          reqLogger.info("tool_result", {
            outcome: dryRun ? "undo_previewed" : "undone",
            filesUndone: result.undone.length,
            filesNotUndone: result.notUndone.length,
          })
          return JSON.stringify({
            ...buildOperationIdField({ isToolEnabled, changeRecorder }),
            ...(dryRun && { dry_run: true }),
            ...formatUndoResult(result),
          })
        },
      )
    },
  )
}
