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
import { buildServerMetadata } from "./server-metadata.js"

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
  const enabledToolNames = computeEnabledToolNames(config)
  const { instructions, description } = buildServerMetadata(config, enabledToolNames)
  // With every tool disabled no tool registers, and the SDK answers tools/list
  // only once one does, so the tools capability is left out.
  const capabilities =
    enabledToolNames.size > 0 ? SERVER_CAPABILITIES : { prompts: SERVER_CAPABILITIES.prompts }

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
      { instructions, capabilities },
    )

    registerTools({ server, vaultPath, search, pdfExtractor, logger, config, approvedBy })
    registerPrompts({ server, vaultPath, search, logger, config })
    return server
  }
}
