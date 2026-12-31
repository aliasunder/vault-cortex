/** MCP tool definitions — computes the enabled tool set from the registry
 *  and orchestrates tool group registration through the gated wrapper. */

import type { McpServer, ToolCallback } from "@modelcontextprotocol/server"
import type { PdfExtractor } from "../vault-operations/pdf-extractor.js"
import type { UploadLinks } from "../uploads/upload-links.js"
import type { BodyTagParser } from "../search/body-tag-parser.js"
import type { SearchIndex } from "../search/search-index.js"
import type { VaultConfig } from "../config.js"
import type { Logger } from "../../logger.js"
import { TOOL_NAMES, TOOL_REGISTRY, TOOL_REGISTRY_BY_NAME } from "./tool-registry.js"
import type { RegistryEntry, ToolGroup, ToolName } from "./tool-registry.js"
import { createToolAvailability } from "./utils/tool-availability.js"
import { createSafeHandlers, createStrictInputObject } from "./tools/tool-helpers.js"
import type { RegisterGatedTool, ToolRegistrationContext } from "./tools/tool-helpers.js"
import { registerVaultCrudTools } from "./tools/vault-crud-tools.js"
import { registerSearchTools } from "./tools/search-tools.js"
import { registerMemoryTools } from "./tools/memory-tools.js"
import { registerDailyNoteTools } from "./tools/daily-note-tools.js"
import { registerTaskTools } from "./tools/task-tools.js"
import { registerAssetTools } from "./tools/asset-tools.js"

/** Upload links write through vault_write_file's checks, so the link tool is
 *  served only with UPLOAD_LINKS_ENABLED and while vault_write_file is not
 *  disabled; READONLY_MODE removes both through their annotations. */
const uploadLinksServed = (config: VaultConfig): boolean => {
  return config.uploadLinksEnabled && !config.disabledTools.has(TOOL_NAMES.VAULT_WRITE_FILE)
}

/** One AND-chain of independent predicates over the registry decides the
 *  tool surface. Each axis contributes one predicate: the flag-gated groups
 *  (memory, asset), the upload-link setting, read-only mode — which keeps exactly the tools whose own
 *  `readOnlyHint` annotation says they don't write — create-only mode, which
 *  hides the write tools that always change something that exists, and the
 *  DISABLED_TOOLS per-tool list. Subtractive only: no predicate can re-enable
 *  a tool another predicate removed. */
const isEntryEnabled = (entry: RegistryEntry, config: VaultConfig): boolean => {
  if (entry.group === "memory" && !config.memoryEnabled) return false
  if (entry.group === "asset" && !config.fileToolsEnabled) return false
  if (entry.name === TOOL_NAMES.VAULT_GET_UPLOAD_LINK && !uploadLinksServed(config)) return false
  if (config.readOnlyMode && !entry.annotations.readOnlyHint) return false
  if (config.createOnlyMode && entry.changesExisting === "always") return false
  if (config.disabledTools.has(entry.name)) return false
  return true
}

/** Whether the tools that create may also replace an existing note or file. In
 *  create-only mode they are served without their `overwrite` input. The set of
 *  served tools cannot answer this, because DISABLED_TOOLS can leave
 *  vault_write_note alone with `overwrite` working. */
export const isOverwriteAllowed = (config: VaultConfig): boolean => !config.createOnlyMode

/** The set of tool names this config serves — shared by registration, the
 *  server's metadata, and prompt gating so they cannot disagree. */
export const computeEnabledToolNames = (config: VaultConfig): ReadonlySet<ToolName> => {
  const enabledEntries = TOOL_REGISTRY.filter((entry) => isEntryEnabled(entry, config))
  return new Set(enabledEntries.map((entry) => entry.name))
}

/** The annotations a client gets. A tool that changes what exists only through
 *  `overwrite` destroys nothing once it is served without that input. */
const buildServedAnnotations = (params: {
  entry: RegistryEntry
  overwriteAllowed: boolean
}): RegistryEntry["annotations"] => {
  const { entry, overwriteAllowed } = params
  const servedWithoutOverwrite =
    !overwriteAllowed && entry.changesExisting === "only-with-overwrite"

  if (servedWithoutOverwrite) return { ...entry.annotations, destructiveHint: false }
  return entry.annotations
}

/** Binds the SDK server and the enabled set into the gate every group module
 *  registers through. See RegisterGatedTool for the contract. */
const createGatedRegisterTool = (params: {
  server: McpServer
  enabledToolNames: ReadonlySet<ToolName>
  overwriteAllowed: boolean
  search: Pick<SearchIndex, "trackForegroundWork">
  parentLogger: Logger
}): RegisterGatedTool => {
  const { server, enabledToolNames, overwriteAllowed, search, parentLogger } = params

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
      return search.trackForegroundWork(() => handler(args, reqLogger))
    }

    server.registerTool(
      name,
      {
        ...toolConfig,
        inputSchema,
        annotations: buildServedAnnotations({ entry, overwriteAllowed }),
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
]

export const registerTools = (params: {
  server: McpServer
  vaultPath: string
  search: SearchIndex
  pdfExtractor: PdfExtractor
  bodyTagParser: Pick<BodyTagParser, "parse">
  uploadLinks: UploadLinks
  logger: Logger
  config: VaultConfig
  approvedBy: string | undefined
}): void => {
  const enabledToolNames = computeEnabledToolNames(params.config)
  const overwriteAllowed = isOverwriteAllowed(params.config)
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
      overwriteAllowed,
      search: params.search,
      parentLogger: params.logger,
    }),
    vaultPath: params.vaultPath,
    search: params.search,
    pdfExtractor: params.pdfExtractor,
    bodyTagParser: params.bodyTagParser,
    uploadLinks: params.uploadLinks,
    config: params.config,
    overwriteAllowed,
    approvedBy: params.approvedBy,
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
