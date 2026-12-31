/** Builds the MCP server that answers a client: its description, tools and
 *  prompts. A 2025 session keeps one for its lifetime; a request without a
 *  session gets its own. */

import { McpServer } from "@modelcontextprotocol/server"
// The `imports` entry in package.json defines `#package.json`. A relative path
// would stop the server from starting in the Docker image: from the compiled
// file it leads to dist/package.json, which the image does not hold.
import packageJson from "#package.json" with { type: "json" }
import type { PdfExtractor } from "../vault-operations/pdf-extractor.js"
import type { UploadLinks } from "../uploads/upload-links.js"
import type { BodyTagParser } from "../search/body-tag-parser.js"
import type { SearchIndex } from "../search/search-index.js"
import type { MemberAccess, MemberAccessByName, VaultConfig } from "../config.js"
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
//   handler, and sessionless-handler.ts builds a handler for each request, so
//   nothing would bound them there.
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
  bodyTagParser: Pick<BodyTagParser, "parse">
  /** One store for every member. A link keeps the `overwrite` it was made with,
   *  so a create-only member's link never replaces a file. */
  uploadLinks: UploadLinks
  config: VaultConfig
  memberAccessByName: MemberAccessByName
}

export type CreateMcpServer = (params: {
  /** The parent of every tool and prompt logger. */
  logger: Logger
  /** The member name the server's tools act under, or undefined when
   *  MCP_AUTH_TOKEN approved the sign-in or is itself the bearer token. The
   *  name also chooses the config that the tools, prompts and instructions
   *  are built from. */
  approvedBy: string | undefined
}) => McpServer

/** A limited member's config. Each mode only takes tools and inputs away, so
 *  turning one on never lets a member do more than the server's own modes allow. */
const limitConfig = (config: VaultConfig, access: MemberAccess): VaultConfig => {
  switch (access) {
    case "read-only":
      return { ...config, readOnlyMode: true }
    case "create-only":
      return { ...config, createOnlyMode: true }
  }
}

type ServerProfile = Readonly<{
  config: VaultConfig
  instructions: string
  description: string
}>

/** What a server built from this config tells its client, with the config. */
const configToServerProfile = (config: VaultConfig): ServerProfile => {
  return { config, ...buildServerMetadata(config, computeEnabledToolNames(config)) }
}

export const createMcpServerFactory = ({
  vaultPath,
  search,
  pdfExtractor,
  bodyTagParser,
  uploadLinks,
  config: serverConfig,
  memberAccessByName,
}: McpServerFactoryOptions): CreateMcpServer => {
  const serverProfile = configToServerProfile(serverConfig)
  const profileByLimitedMember = new Map(
    [...memberAccessByName].map(([name, access]) => {
      return [name, configToServerProfile(limitConfig(serverConfig, access))]
    }),
  )

  const findProfile = (approvedBy: string | undefined): ServerProfile => {
    if (!approvedBy) return serverProfile
    return profileByLimitedMember.get(approvedBy) ?? serverProfile
  }

  return ({ logger, approvedBy }) => {
    const { config, instructions, description } = findProfile(approvedBy)
    const server = new McpServer(
      {
        name: "vault-cortex",
        title: "Vault Cortex",
        version: packageJson.version,
        description,
        icons: SERVER_ICONS,
        websiteUrl: SERVER_WEBSITE_URL,
      },
      { instructions, capabilities: SERVER_CAPABILITIES },
    )

    registerTools({
      server,
      vaultPath,
      search,
      pdfExtractor,
      bodyTagParser,
      uploadLinks,
      logger,
      config,
      approvedBy,
    })
    registerPrompts({ server, vaultPath, search, logger, config })
    return server
  }
}
