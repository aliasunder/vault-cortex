/** Builds the MCP server that answers a client: its description, tools and
 *  prompts. A 2025 session keeps one for its lifetime; a request without a
 *  session gets its own. */

import { McpServer } from "@modelcontextprotocol/server"
import type { PdfExtractor } from "../vault-operations/pdf-extractor.js"
import type { SearchIndex } from "../search/search-index.js"
import type { VaultConfig } from "../config.js"
import type { Logger } from "../../logger.js"
import { computeEnabledToolNames, registerTools } from "./tool-definitions.js"
import { registerPrompts } from "./prompt-definitions.js"
import { TOOL_REGISTRY } from "./tool-registry.js"
import type { ToolName } from "./tool-registry.js"
import { createToolAvailability } from "./utils/tool-availability.js"

/**
 * Server icon for MCP clients. Clients that support serverInfo.icons (SEP-973,
 * https://github.com/modelcontextprotocol/modelcontextprotocol/issues/973)
 * render this beside the connection instead of a generic or domain-derived
 * icon. Served from the repo so it stays valid regardless of the deployment
 * domain.
 */
const SERVER_ICONS = [
  {
    src: "https://raw.githubusercontent.com/aliasunder/vault-cortex/main/assets/icon-400.png",
    mimeType: "image/png",
    sizes: ["400x400"],
  },
]

const SERVER_WEBSITE_URL = "https://github.com/aliasunder/vault-cortex"

// - listChanged is false because the set of tools and prompts is fixed while
//   the process runs. The SDK advertises true unless it is told otherwise, and
//   would then hold a stream open for every client that asks to hear about
//   changes (subscriptions/listen). Its limit of 1,024 such streams counts per
//   handler, and the path without sessions builds one per request, so nothing
//   would bound them there.
// - The SDK adds the completions capability itself when a prompt argument has
//   a completer, the function that suggests its values.
const SERVER_CAPABILITIES = {
  tools: { listChanged: false },
  prompts: { listChanged: false },
}

/** Writes the server's instructions and description from the config and the
 *  enabled tool set. They name only served tools; memory and search framing
 *  follow config. */
const buildServerMetadata = (
  config: VaultConfig,
  enabledToolNames: ReadonlySet<ToolName>,
): { instructions: string; description: string } => {
  const { isToolEnabled, whenToolEnabledText } = createToolAvailability(enabledToolNames)

  const searchDescription = config.embeddingEnabled ? "hybrid search" : "full-text search"
  // Keyed on the enabled set, not config.readOnlyMode — the lint rule
  // enforces this; see utils/tool-availability.ts.
  const servesWriteTools = TOOL_REGISTRY.some(
    (entry) => enabledToolNames.has(entry.name) && !entry.annotations.readOnlyHint,
  )
  const accessDescription = servesWriteTools ? "Read, write, and search" : "Read and search"
  const markdownClause = servesWriteTools
    ? "Vault content is Obsidian Flavored Markdown. Write tools pass content through without escaping — be intentional about Obsidian syntax (#, [[, %%, etc.) in inputs."
    : "Vault content is Obsidian Flavored Markdown. No tools that modify the vault are available."

  // Build instruction sentences from separator-free fragments so any
  // combination (including all-disabled) produces clean prose. Each list of
  // enabled tools is joined with "and", because the tools are complementary
  // entry points, not alternatives.
  const fileToolsFragment = whenToolEnabledText(
    "vault_read_file",
    "vault_read_file for images, canvases, and other non-markdown files",
  )
  const namedDiscoveryTools = (["vault_search", "vault_read_note"] as const).filter(isToolEnabled)

  const sentences: string[] = []

  if (namedDiscoveryTools.length > 0) {
    const suffix = fileToolsFragment ? `; ${fileToolsFragment}` : ""
    sentences.push(`Use ${namedDiscoveryTools.join(" and ")} to find and read notes${suffix}.`)
  } else if (fileToolsFragment) {
    sentences.push(`Use ${fileToolsFragment}.`)
  }

  if (isToolEnabled("vault_get_memory")) {
    sentences.push(
      `Use vault_get_memory to retrieve user preferences and context from ${config.memoryDir}/ files.`,
    )
  }

  const namedWriteTools = (["vault_write_note", "vault_update_memory"] as const).filter(
    isToolEnabled,
  )

  if (namedWriteTools.length > 0) {
    sentences.push(`Use ${namedWriteTools.join(" and ")} for writes.`)
  }

  const instructionBody = sentences.length > 0 ? ` ${sentences.join(" ")}` : ""
  const instructions = `${accessDescription} an Obsidian vault.${instructionBody}

${markdownClause}`
  const description = config.memoryEnabled
    ? `${accessDescription} an Obsidian vault. Provides ${searchDescription}, tag queries, and a structured memory layer (${config.memoryDir}/) for personalization across conversations.`
    : `${accessDescription} an Obsidian vault. Provides ${searchDescription}, tag queries, and property-based filtering.`
  return { instructions, description }
}

type McpServerFactoryOptions = {
  vaultPath: string
  search: SearchIndex
  pdfExtractor: PdfExtractor
  config: VaultConfig
}

export type CreateMcpServer = (params: {
  /** The parent of every tool and prompt logger. */
  logger: Logger
  /** The member name the server's tools act under, or undefined when
   *  MCP_AUTH_TOKEN approved the sign-in or is itself the bearer token. */
  approvedBy: string | undefined
}) => McpServer

export const createMcpServerFactory = ({
  vaultPath,
  search,
  pdfExtractor,
  config,
}: McpServerFactoryOptions): CreateMcpServer => {
  const { instructions, description } = buildServerMetadata(config, computeEnabledToolNames(config))

  return ({ logger, approvedBy }) => {
    const server = new McpServer(
      {
        name: "vault-cortex",
        title: "Vault Cortex",
        version: "1.0.0",
        description,
        icons: SERVER_ICONS,
        websiteUrl: SERVER_WEBSITE_URL,
      },
      { instructions, capabilities: SERVER_CAPABILITIES },
    )

    registerTools({ server, vaultPath, search, pdfExtractor, logger, config, approvedBy })
    registerPrompts({ server, vaultPath, search, logger, config })
    return server
  }
}
