/** Version history tool registration — list, read, restore. */

import { z } from "zod"
import { epochMsToIso } from "../../../utils/epoch-ms-to-iso.js"
import { MAX_TEXT_OUTPUT_BYTES } from "../../vault-operations/asset-text.js"
import type { Operation } from "../../vault-operations/version-history/db/versions-store.js"
import { MAX_KEPT_FILE_MIB } from "../../vault-operations/version-history/file-state.js"
import type {
  FileVersion,
  OperationSummary,
} from "../../vault-operations/version-history/version-history.js"
import { versionReader } from "../../vault-operations/version-history/version-reader.js"
import { versionRestorer } from "../../vault-operations/version-history/version-restorer.js"
import type { RestoreResult } from "../../vault-operations/version-history/version-restorer.js"
import { TOOL_NAMES } from "../tool-registry.js"
import { appendSentences } from "../utils/write-result-text.js"
import { formatTextWindow } from "./tool-helpers.js"
import type { ToolRegistrationContext } from "./tool-helpers.js"
import {
  CONCURRENT_WRITE_RETRY_ERROR_ENTRY,
  FILESYSTEM_ERROR_ENTRY,
  formatVersionRetention,
  PATH_SAFETY_ERROR_ENTRY,
} from "./tool-description-text.js"

// ── Description text ───────────────────────────────────────────

/** What the tools' texts say of the files served. A tool can serve notes alone
 *  while another serves text files too, so each picks its texts separately. */
type ServedFilesTexts = Readonly<{
  listPurpose: string
  readPurpose: string
  restorePurpose: string
  pathDescription: string
  pathErrorEntries: string
  /** Ends before the remedy, which depends on the enabled tools. */
  noEarlierTextErrorEntry: string
}>

const NOTES_ONLY_TEXTS: ServedFilesTexts = {
  listPurpose: "List the changes this server made to a note, or across the vault, newest first.",
  readPurpose: "Read the text a note had just before one operation changed, moved or deleted it.",
  restorePurpose: "Put back the text a note had just before one operation.",
  noEarlierTextErrorEntry: "- no earlier text — the operation created the note",
  pathDescription:
    'Vault-relative path of the note, deleted or not, including ".md" (e.g. "Projects/plan.md"). Use the exact letter case.',
  pathErrorEntries: `${PATH_SAFETY_ERROR_ENTRY}
- path must end in .md — add the extension; only notes are served
${FILESYSTEM_ERROR_ENTRY}`,
}

const NOTES_AND_TEXT_FILES_TEXTS: ServedFilesTexts = {
  listPurpose:
    "List the changes this server made to a note or text file, or across the vault, newest first.",
  readPurpose:
    "Read the text a note or text file had just before one operation changed, moved or deleted it.",
  restorePurpose: "Put back the text a note or text file had just before one operation.",
  noEarlierTextErrorEntry:
    "- no earlier text — the operation created the file, or its text was not kept",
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

const formatRestoreConfirmation = ({ path, outcome, bytes, advisories }: RestoreResult): string => {
  if (outcome === "unchanged") return `${path} has that text already, so nothing was changed`
  return appendSentences(`Restored ${path} (${bytes} bytes)`, advisories)
}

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
}: ToolRegistrationContext): void => {
  const notesOnly = !config.fileToolsEnabled
  const historyScope = { versionHistory, vaultPath, notesOnly }
  const servedFilesTexts = notesOnly ? NOTES_ONLY_TEXTS : NOTES_AND_TEXT_FILES_TEXTS

  // A restore writes a whole file, as vault_write_file does, so it puts back
  // files other than notes only while that tool is served
  const restoresNotesOnly = !isToolEnabled("vault_write_file")
  const restoreScope = { versionHistory, vaultPath, notesOnly: restoresNotesOnly }
  const restoredFilesTexts = restoresNotesOnly ? NOTES_ONLY_TEXTS : NOTES_AND_TEXT_FILES_TEXTS
  const restorableVersionText = restoresNotesOnly ? "a note's version" : "a version"

  // A note's text is kept whatever its size or encoding, so only a folder can be in
  // the way of restoring one
  const obstacleErrorEntry = restoresNotesOnly
    ? "- cannot restore, a folder has this name now — ask the user to move it away first"
    : `- cannot restore, what is there now is a folder, is not UTF-8 text, is larger than ${MAX_KEPT_FILE_MIB} MiB or is a file the server has no permission to read — no version of it could be kept, so ask the user to move it away first`

  const keptFilesText = notesOnly
    ? "Every note's text is kept."
    : `The text of every note is kept, and of any other UTF-8 file up to ${MAX_KEPT_FILE_MIB} MiB. Any other file, such as an image or a PDF, is listed, but no version of it can be read or restored.`

  const operationIdRemedy = isToolEnabled("vault_list_versions")
    ? "copy operation_id from vault_list_versions with the same path; the version can also have expired"
    : "the version can have expired"
  const noSuchVersionErrorEntry = `- no such version — ${operationIdRemedy}`

  const earlierTextRemedy = isToolEnabled("vault_list_versions")
    ? "use an operation that vault_list_versions shows with earlier_bytes"
    : "use another operation"

  const moveToolNames = formatEnabledToolList(["vault_move_note", "vault_move_file"])
  const moveBackText = moveToolNames ? `; to move the file back, use ${moveToolNames}` : ""

  const operationIdSchema = z
    .string()
    .min(1)
    .describe("The operation whose earlier text to use, from the list of versions.")

  registerTool(
    TOOL_NAMES.VAULT_LIST_VERSIONS,
    {
      title: "List Versions",
      description: `${servedFilesTexts.listPurpose} Each entry names an operation (one tool call) and stands for the text the file had just before it.

Example: vault_list_versions({ path: "Projects/plan.md" })
Example: vault_list_versions({ operation_id: "0b6f0c0e-5d0a-4c55-9d1e-3f1f6a1c2b7d" }) — the files one tag rename changed
Example: vault_list_versions({ limit: 5 }) — the newest operations in the vault

When to use: Finding the version to go back to after an edit, an overwrite, a move or a delete, or seeing what an earlier call changed.${whenToolEnabledText("vault_read_version", " Read a version with vault_read_version.")}${whenToolEnabledText("vault_restore_version", ` Put ${restorableVersionText} back with vault_restore_version.`)}

Parameters:
- path: a deleted file, or one moved in Obsidian, is found at the path it had. One moved through this server is found at its new path, with its changes from before the move.
- path and operation_id together: what that operation did to that file.

Behavior:
- Versions are kept for up to ${formatVersionRetention(config)}. ${keptFilesText}
- A change made in Obsidian has no entry. The text it left is the version of the first entry made after it.
- A path or an operation with nothing recorded returns an empty list, not an error.

Errors:
${servedFilesTexts.pathErrorEntries}

Returns: JSON, always with total (the full count before limit).
- With path: versions, each with operation_id, changed_at, tool, change (created, edited, moved or deleted) and earlier_bytes (the size of the version, absent when no text is kept); member (whose member secret approved the app's sign-in, when one did) and app (what the client calls itself); path when the file had another one before the change, and new_path for a move.
- With operation_id alone: operation (operation_id, changed_at, tool, member, app) and files, each with path, change, new_path and earlier_bytes.
- With no path or operation_id: operations, each with operation_id, changed_at, tool, member, app, file_count and first_paths (at most five).`,
      inputSchema: {
        path: z.string().min(1).optional().describe(servedFilesTexts.pathDescription),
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
      description: `${servedFilesTexts.readPurpose}

Example: vault_read_version({ path: "Projects/plan.md", operation_id: "0b6f0c0e-5d0a-4c55-9d1e-3f1f6a1c2b7d" })
Example: vault_read_version({ path: "Projects/plan.md", operation_id: "0b6f0c0e-5d0a-4c55-9d1e-3f1f6a1c2b7d", start_line: 1, limit: 50 }) — its first 50 lines

When to use: Checking a version before it is put back, or taking one lost passage out of it to add to the current text.${whenToolEnabledText("vault_list_versions", " Find operation_id with vault_list_versions.")}${whenToolEnabledText("vault_restore_version", ` To put ${restorableVersionText} back whole, use vault_restore_version, which needs no read first.`)}

Errors:
${noSuchVersionErrorEntry}
${servedFilesTexts.noEarlierTextErrorEntry}; ${earlierTextRemedy}
- text output too large, over ${MAX_TEXT_OUTPUT_BYTES / 1024} KiB — page it with start_line and limit, or reduce limit when a single window overflows
- start line past the end — the message states the line count; resend a start_line within it
${servedFilesTexts.pathErrorEntries}

Returns: The whole text, a note's properties block included. When start_line or limit is given, the lines come after a line that states the window ("Projects/plan.md — lines 1–50 of 250 (continue with start_line: 51)").`,
      inputSchema: {
        path: z.string().min(1).describe(servedFilesTexts.pathDescription),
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
      description: `${restoredFilesTexts.restorePurpose} It replaces the file's whole text, later edits included, and creates a deleted file again.

Example: vault_restore_version({ path: "Projects/plan.md", operation_id: "0b6f0c0e-5d0a-4c55-9d1e-3f1f6a1c2b7d" })

When to use: Taking back an edit, an overwrite or a delete.${whenToolEnabledText("vault_list_versions", " Find operation_id with vault_list_versions.")}${whenToolEnabledText("vault_read_version", " When later edits should stay, read the version with vault_read_version and add only the lost passage to the current text.")}

Behavior:
- The text it replaces is kept as a version too.
- It changes one file. At the old path of a moved file it makes a copy${moveBackText}.

Errors:
${noSuchVersionErrorEntry}
${restoredFilesTexts.noEarlierTextErrorEntry}; ${earlierTextRemedy}
- changed since the last recorded change — somebody edited the file outside this server; tell the user what the restore would replace, then set overwrite: true
${obstacleErrorEntry}
- not a file — a broken link has this name; ask the user to move it away
${CONCURRENT_WRITE_RETRY_ERROR_ENTRY}
${restoredFilesTexts.pathErrorEntries}

Returns: Confirmation message — "Restored <path> (<bytes> bytes)", or that the file has that text already. When the text comes from another path, a sentence names that path.`,
      inputSchema: {
        path: z.string().min(1).describe(restoredFilesTexts.pathDescription),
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
              ...restoreScope,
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
          return formatRestoreConfirmation(result)
        },
      )
    },
  )
}
