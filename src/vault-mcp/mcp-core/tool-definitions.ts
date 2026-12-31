/** MCP tool definitions — computes the enabled tool set from the registry
 *  and orchestrates tool group registration through the gated wrapper. */

import type { CallToolResult, McpServer, ToolCallback } from "@modelcontextprotocol/server"
import type { PdfExtractor } from "../vault-operations/pdf-extractor.js"
import type { ChangeRecorder } from "../vault-operations/version-history/change-recorder.js"
import type { VersionHistory } from "../vault-operations/version-history/version-history.js"
import type { UploadLinks } from "../uploads/upload-links.js"
import type { BodyTagParser } from "../search/body-tag-parser.js"
import type { SearchIndex } from "../search/search-index.js"
import type { VaultConfig } from "../config.js"
import type { Logger } from "../../logger.js"
import { TOOL_NAMES, TOOL_REGISTRY, TOOL_REGISTRY_BY_NAME } from "./tool-registry.js"
import type { RegistryEntry, ToolGroup, ToolName } from "./tool-registry.js"
import { appendRemedy } from "./utils/coded-error-remedy.js"
import { createToolAvailability } from "./utils/tool-availability.js"
import { createSafeHandlers, createStrictInputObject } from "./tools/tool-helpers.js"
import type { RegisterGatedTool, ToolRegistrationContext } from "./tools/tool-helpers.js"
import { registerVaultCrudTools } from "./tools/vault-crud-tools.js"
import { registerSearchTools } from "./tools/search-tools.js"
import { registerMemoryTools } from "./tools/memory-tools.js"
import { registerDailyNoteTools } from "./tools/daily-note-tools.js"
import { registerTaskTools } from "./tools/task-tools.js"
import { registerAssetTools } from "./tools/asset-tools.js"
import { registerVersionTools } from "./tools/version-tools.js"

/** Upload links write through vault_write_file's checks, so the link tool is
 *  served only with UPLOAD_LINKS_ENABLED and while vault_write_file is not
 *  disabled; READONLY_MODE removes both through their annotations. */
const uploadLinksServed = (config: VaultConfig): boolean => {
  return config.uploadLinksEnabled && !config.disabledTools.has(TOOL_NAMES.VAULT_WRITE_FILE)
}

/** The tools that write earlier texts back. Each writes whole notes, as
 *  vault_write_note does, so it is served only while that tool is not disabled.
 *  Any other file or step also needs its own tool (tools/version-tools.ts). */
const RESTORING_TOOL_NAMES: ReadonlySet<ToolName> = new Set([
  TOOL_NAMES.VAULT_RESTORE_VERSION,
  TOOL_NAMES.VAULT_UNDO_OPERATION,
])

const restoringToolsServed = (config: VaultConfig): boolean => {
  return !config.disabledTools.has(TOOL_NAMES.VAULT_WRITE_NOTE)
}

/** One AND-chain of independent predicates over the registry decides the
 *  tool surface. Each axis contributes one predicate: the flag-gated groups
 *  (memory, asset, version history), the upload-link setting, the note write tool that
 *  a restore and an undo depend on, read-only mode — which keeps exactly the tools whose own
 *  `readOnlyHint` annotation says they don't write — and the DISABLED_TOOLS per-tool
 *  list. Subtractive only: no predicate can re-enable a tool another predicate
 *  removed. */
const isEntryEnabled = (entry: RegistryEntry, config: VaultConfig): boolean => {
  if (entry.group === "memory" && !config.memoryEnabled) return false
  if (entry.group === "asset" && !config.fileToolsEnabled) return false
  if (entry.group === "version-history" && !config.versionHistoryEnabled) return false
  if (entry.name === TOOL_NAMES.VAULT_GET_UPLOAD_LINK && !uploadLinksServed(config)) return false
  if (RESTORING_TOOL_NAMES.has(entry.name) && !restoringToolsServed(config)) return false
  if (config.readOnlyMode && !entry.annotations.readOnlyHint) return false
  if (config.disabledTools.has(entry.name)) return false
  return true
}

/** The set of tool names this config serves — shared by registration, the
 *  server's metadata, and prompt gating so they cannot disagree. */
export const computeEnabledToolNames = (config: VaultConfig): ReadonlySet<ToolName> => {
  const enabledEntries = TOOL_REGISTRY.filter((entry) => isEntryEnabled(entry, config))
  return new Set(enabledEntries.map((entry) => entry.name))
}

/** Adds to a failed call's error how to take back what the call had changed by then,
 *  such as the first notes of a tag rename that stopped halfway. The sentence goes
 *  into the first text, because some clients show only that one of an error. */
const nameChangesOfFailedCall = (params: {
  result: CallToolResult
  operationId: string | null
  isUndoServed: boolean
}): CallToolResult => {
  const { result, operationId, isUndoServed } = params
  const [firstBlock, ...furtherBlocks] = result.content
  const hasChangesToName = result.isError && operationId && isUndoServed

  if (!hasChangesToName || firstBlock?.type !== "text") return result
  const text = appendRemedy({
    message: firstBlock.text,
    remedy: `This call had already changed files; to take that back, use vault_undo_operation with operation_id "${operationId}".`,
  })
  return { ...result, content: [{ ...firstBlock, text }, ...furtherBlocks] }
}

/** Runs one call of a tool with the recorder that keeps what the call changes. */
type RunOperation = <T>(
  tool: ToolName,
  runCall: (changeRecorder: ChangeRecorder) => Promise<T>,
) => Promise<T>

/** Binds the SDK server and the enabled set into the gate every group module
 *  registers through. See RegisterGatedTool for the contract. */
const createGatedRegisterTool = (params: {
  server: McpServer
  enabledToolNames: ReadonlySet<ToolName>
  search: Pick<SearchIndex, "trackForegroundWork">
  runOperation: RunOperation
  parentLogger: Logger
}): RegisterGatedTool => {
  const { server, enabledToolNames, search, runOperation, parentLogger } = params

  return (name, toolConfig, handler) => {
    const entry = TOOL_REGISTRY_BY_NAME.get(name)

    if (!entry) {
      throw new Error(`tool is not in the registry: ${name}`)
    }
    if (!enabledToolNames.has(name)) return

    const inputSchema = createStrictInputObject(toolConfig.inputSchema)
    const trackedHandler: ToolCallback<typeof inputSchema> = (args, requestContext) => {
      const reqLogger = parentLogger.child({ requestId: requestContext.mcpReq.id, tool: name })

      // The index counts the call as in flight and returns the handler's own result. Background
      // embedding shares the one JavaScript thread, so before each model call it waits, for a few
      // seconds at most, until no call is in flight.
      return search.trackForegroundWork(() => {
        return runOperation(name, async (changeRecorder) => {
          const result = await handler(args, reqLogger, changeRecorder)
          return nameChangesOfFailedCall({
            result,
            operationId: changeRecorder.getOperationId(),
            isUndoServed: enabledToolNames.has(TOOL_NAMES.VAULT_UNDO_OPERATION),
          })
        })
      })
    }

    server.registerTool(
      name,
      {
        ...toolConfig,
        inputSchema,
        annotations: entry.annotations,
      },
      trackedHandler,
    )
  }
}

/** Group register functions, invoked in registration order. */
const GROUP_REGISTRARS: readonly (readonly [
  ToolGroup,
  (context: ToolRegistrationContext) => void,
])[] = [
  ["vault-crud", registerVaultCrudTools],
  ["search", registerSearchTools],
  ["memory", registerMemoryTools],
  ["daily-note", registerDailyNoteTools],
  ["task", registerTaskTools],
  ["asset", registerAssetTools],
  ["version-history", registerVersionTools],
]

export const registerTools = (params: {
  server: McpServer
  vaultPath: string
  search: SearchIndex
  pdfExtractor: PdfExtractor
  bodyTagParser: Pick<BodyTagParser, "parse">
  uploadLinks: UploadLinks
  versionHistory: VersionHistory
  logger: Logger
  config: VaultConfig
  approvedBy: string | undefined
  clientName: string | undefined
}): void => {
  const { versionHistory, approvedBy, clientName } = params
  const enabledToolNames = computeEnabledToolNames(params.config)
  const availability = createToolAvailability(enabledToolNames)
  const context: ToolRegistrationContext = {
    ...availability,
    ...createSafeHandlers({
      isToolEnabled: availability.isToolEnabled,
      vaultPath: params.vaultPath,
    }),
    registerTool: createGatedRegisterTool({
      server: params.server,
      enabledToolNames,
      search: params.search,
      runOperation: (tool, runCall) => {
        return versionHistory.runOperation({ tool, member: approvedBy, app: clientName }, runCall)
      },
      parentLogger: params.logger,
    }),
    vaultPath: params.vaultPath,
    search: params.search,
    pdfExtractor: params.pdfExtractor,
    bodyTagParser: params.bodyTagParser,
    uploadLinks: params.uploadLinks,
    versionHistory,
    config: params.config,
    approvedBy,
    clientName,
  }

  const groupHasEnabledTools = (group: ToolGroup): boolean => {
    return TOOL_REGISTRY.some((entry) => entry.group === group && enabledToolNames.has(entry.name))
  }

  // A group whose tools are all disabled is skipped, so it performs none of its
  // per-group setup
  for (const [group, registerGroup] of GROUP_REGISTRARS) {
    if (groupHasEnabledTools(group)) {
      registerGroup(context)
    }
  }

  params.logger.debug("registered tools", { count: enabledToolNames.size })
}
