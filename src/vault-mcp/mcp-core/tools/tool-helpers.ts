/** Shared types and helpers for tool group modules: registration plumbing,
 *  the vault-wide inputs both move tools read (`readMoveInputs`), and the text a
 *  handler returns per call (`format*`). What a failed call returns is in
 *  tool-error-results.ts, and text that two or more tool groups render into
 *  their descriptions is in tool-description-text.ts. */

import { z } from "zod"
import type { CallToolResult } from "@modelcontextprotocol/server"
import type { PdfExtractor } from "../../vault-operations/pdf-extractor.js"
import type { UploadLinks } from "../../uploads/upload-links.js"
import type { BodyTagParser } from "../../search/body-tag-parser.js"
import type { SearchIndex } from "../../search/search-index.js"
import type { VaultConfig } from "../../config.js"
import type { Logger } from "../../../logger.js"
import type { LineWindow } from "../../obsidian-markdown/lines.js"
import type { ToolName } from "../tool-registry.js"
import type { ToolAvailability } from "../utils/tool-availability.js"
import type { SafeHandlers } from "./tool-error-results.js"
import { vaultFs } from "../../vault-operations/vault-filesystem.js"
import type { MoveParams } from "../../vault-operations/mover.js"
import { resolveEffectiveProtectedPaths } from "../../vault-operations/vault-folder-config.js"

/** Registers one tool through the enabled-set gate: skips silently when the
 *  config disables the tool, and injects the tool's annotations so group
 *  modules never restate them — the config type carries no annotations key,
 *  making an inline block a compile error. Throws on a name missing from the
 *  registry (a typo'd registration would otherwise be invisible forever).
 *  Each call hands the handler a logger that carries the request's ID and the
 *  tool's name. inputSchema is required because the SDK validates nothing
 *  without one. */
export type RegisterGatedTool = <InputShape extends z.ZodRawShape>(
  name: ToolName,
  config: { title: string; description: string; inputSchema: InputShape },
  handler: (args: z.output<z.ZodObject<InputShape>>, reqLogger: Logger) => Promise<CallToolResult>,
) => void

/** An input object that rejects keys its shape lacks, naming the accepted
 *  ones in the error; a shape with no keys accepts any key. The SDK checks a
 *  call against it before the handler runs, so a refused call never reaches
 *  `safeHandler`. */
export const createStrictInputObject = <Shape extends z.ZodRawShape>(
  shape: Shape,
): z.ZodObject<Shape> => {
  const acceptedKeys = Object.keys(shape)

  // Some clients send a placeholder argument to tools that take no parameters
  if (acceptedKeys.length === 0) return z.object(shape)

  const acceptedKeysText = `accepted: ${acceptedKeys.join(", ")}`

  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined

      const keyNoun = issue.keys.length === 1 ? "key" : "keys"
      const quotedKeys = issue.keys.map((key) => `"${key}"`).join(", ")
      return `unrecognized ${keyNoun} ${quotedKeys} (${acceptedKeysText})`
    },
  })
}

export type ToolRegistrationContext = ToolAvailability &
  SafeHandlers & {
    registerTool: RegisterGatedTool
    vaultPath: string
    search: SearchIndex
    pdfExtractor: PdfExtractor
    bodyTagParser: Pick<BodyTagParser, "parse">
    uploadLinks: UploadLinks
    config: VaultConfig
    /** The name of the member who approved the client's sign-in, or
     *  undefined for MCP_AUTH_TOKEN and the static bearer. */
    approvedBy: string | undefined
  }

/** Reads the vault-wide inputs both move tools hand the mover, once per call.
 *  Both paths are canonical, as `resolveVaultRelativePath` returns them. */
export const readMoveInputs = async (
  params: Pick<ToolRegistrationContext, "vaultPath" | "search" | "config"> & {
    canonicalOldPath: string
    canonicalNewPath: string
  },
  logger: Logger,
): Promise<
  Pick<
    MoveParams,
    | "protectedPaths"
    | "backlinkSources"
    | "linksNamingDestination"
    | "allNotePaths"
    | "allAssetPaths"
    | "windowsBindMount"
    | "syncClient"
  >
> => {
  const { vaultPath, search, config, canonicalOldPath, canonicalNewPath } = params

  // The index stores links under a file's spelling on disk, so a path in another
  // letter case finds no backlinks here; the mover's filesystem scan finds
  // them after it switches to that spelling.
  const backlinks = search.getBacklinks({ path: canonicalOldPath }, logger)
  const [allNotePaths, allAssetPaths, protectedPaths] = await Promise.all([
    vaultFs.listNotes({ vaultPath }, logger),
    vaultFs.listAssets({ vaultPath }, logger),
    resolveEffectiveProtectedPaths({ config, vaultPath }, logger),
  ])
  return {
    protectedPaths,
    backlinkSources: backlinks.map((backlink) => backlink.path),
    linksNamingDestination: search.getLinksNaming({ path: canonicalNewPath }, logger),
    allNotePaths,
    allAssetPaths,
    windowsBindMount: config.windowsBindMount,
    syncClient: config.obsidianSyncEnabled
      ? { kind: "in-container", stateDbPath: config.syncStateDbPath }
      : { kind: "unknown" },
  }
}

// picomatch throws its own SyntaxError on a pattern over 65,536 characters, so
// the glob schema stops a long pattern before the matcher runs. Real patterns
// are a few dozen characters.
export const MAX_GLOB_LENGTH = 1024

/** Shared Zod schema for one date filter ({ before, on, after }) — used by
 *  vault_list_tasks' task date filters and vault_search's created/modified. */
export const dateFilterSchema = createStrictInputObject({
  before: z
    .string()
    .min(1)
    .optional()
    .describe("Exclusive upper bound (YYYY-MM-DD) — strictly earlier dates"),
  on: z.string().min(1).optional().describe("Exact date match (YYYY-MM-DD)"),
  after: z
    .string()
    .min(1)
    .optional()
    .describe("Exclusive lower bound (YYYY-MM-DD) — strictly later dates"),
}).optional()

/** One-line, model-facing summary of a paged text read: the window served,
 *  the paged text's total line count, and the next start_line when more
 *  remains — shared by vault_read_note and vault_read_file. */
export const formatTextWindow = (path: string, lineWindow: LineWindow): string => {
  const { startLine, endLine, totalLines } = lineWindow

  if (totalLines === 0) return `${path} — 0 lines (end of file)`

  const isLastWindow = endLine >= totalLines
  const continuation = isLastWindow ? "(end of file)" : `(continue with start_line: ${endLine + 1})`

  return `${path} — lines ${startLine}–${endLine} of ${totalLines} ${continuation}`
}

/** The confirmation text both delete tools return. */
export const formatDeleteResult = (params: {
  path: string
  prunedFolderCount: number
  trashLocation?: string | undefined
}): string => {
  const { path, prunedFolderCount, trashLocation } = params
  const folderLabel = prunedFolderCount > 1 ? "folders" : "folder"
  const pruneSuffix =
    prunedFolderCount > 0 ? ` (removed ${prunedFolderCount} empty ${folderLabel})` : ""

  if (trashLocation) return `Moved ${path} to trash (${trashLocation})${pruneSuffix}`
  return `Deleted ${path}${pruneSuffix}`
}
