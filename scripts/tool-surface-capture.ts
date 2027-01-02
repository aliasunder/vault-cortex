/** Captures the MCP wire surface — tool schemas, descriptions, annotations,
 *  prompts, server description, and server instructions — per config combo,
 *  over a real in-process server. It feeds `tool-surface-snapshot.test.ts` in
 *  `src/vault-mcp/mcp-core/__tests__/`, which pins the committed baseline and
 *  caps the tool list's size; `tool-surface-size.ts`, the size report; and
 *  `lobehub-manifest.ts`, which publishes the upload-links combo's surface,
 *  every tool a server can serve. */

import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import type { Prompt, Tool } from "@modelcontextprotocol/client"
import { loadConfig } from "../src/vault-mcp/config.js"
import { createSearchIndex } from "../src/vault-mcp/search/search-index.js"
import { createMcpServerFactory } from "../src/vault-mcp/mcp-core/mcp-server-factory.js"
import type { Logger } from "../src/logger.js"
import { createUploadLinks } from "../src/vault-mcp/uploads/upload-links.js"
import { createVersionHistory } from "../src/vault-mcp/vault-operations/version-history/factory/version-history-factory.js"
import { UPLOAD_ROUTE_PATH } from "../src/vault-mcp/uploads/upload-routes.js"
import { MCP_JSON_BODY_LIMIT_BYTES } from "../src/vault-mcp/mcp-core/mcp-routes.js"

type SurfaceAxis = {
  envVar: string
  /** The non-default value that changes the surface. */
  flippedValue: string
  /** Short label used in the combo's snapshot filename. */
  label: string
}

/** Boolean config axes that change which tools are registered or the text of
 *  several tools. The snapshot combos are the cross-product of this array — a
 *  new gating axis in config.ts must be added here, or its states go unpinned.
 *  - A setting gets a single combo in SURFACE_COMBOS instead when it adds, drops or
 *    rewords one tool's text, or when crossing it with the axes would show no text
 *    that the single combo leaves out.
 *  - A unit test covers a setting that only changes a number. */
const SURFACE_AXES: readonly SurfaceAxis[] = [
  { envVar: "READONLY_MODE", flippedValue: "true", label: "readonly" },
  { envVar: "MEMORY_ENABLED", flippedValue: "false", label: "memory-off" },
  {
    envVar: "FILE_TOOLS_ENABLED",
    flippedValue: "false",
    label: "file-tools-off",
  },
  {
    envVar: "EMBEDDING_ENABLED",
    flippedValue: "false",
    label: "embedding-off",
  },
  {
    envVar: "UPLOAD_LINKS_ENABLED",
    flippedValue: "true",
    label: "upload-links",
  },
]

export type SurfaceCombo = {
  /** Snapshot filename stem; multi-flip combos join axis labels with "+". */
  name: string
  env: Readonly<Record<string, string>>
}

/** All subsets of the axis list, built by extending every existing subset
 *  with and without each axis — 2^n subsets, the empty (default) one first. */
const axisSubsets = SURFACE_AXES.reduce<readonly (readonly SurfaceAxis[])[]>(
  (subsets, axis) => {
    const subsetsWithAxis = subsets.map((subset) => [...subset, axis])
    return [...subsets, ...subsetsWithAxis]
  },
  [[]],
)

const comboFromFlippedAxes = (flippedAxes: readonly SurfaceAxis[]): SurfaceCombo => {
  if (flippedAxes.length === 0) {
    return { name: "default", env: {} }
  }
  return {
    name: flippedAxes.map((axis) => axis.label).join("+"),
    env: Object.fromEntries(flippedAxes.map((axis) => [axis.envVar, axis.flippedValue])),
  }
}

/** One combo per subset of SURFACE_AXES, because some text renders only when
 *  several settings are flipped together. Five more combos each pin text that no
 *  subset of the axes shows:
 *  - disabled-tools: vault_patch_note and vault_list_tasks are both
 *    cross-referenced from other tools' descriptions, so the combo verifies
 *    those references disappear and their fallback text renders when the
 *    tools are disabled.
 *  - obsidian-sync: OBSIDIAN_SYNC changes only the text of the two delete tools,
 *    the two move tools, vault_write_file and vault_get_upload_link
 *    (vault-crud-tools.ts and asset-tools.ts), so one combo pins it; crossing it
 *    with the axes would double the baseline to add one state. That state is
 *    vault_get_upload_link, which needs upload links on and then says what
 *    vault_write_file says; tool-definitions.test.ts checks it.
 *  - author-property: AUTHOR_PROPERTY adds one Behavior bullet to
 *    vault_write_note and changes no other text, so one combo pins it.
 *  - version-history-off: VERSION_HISTORY_ENABLED=false hides the three version
 *    tools, drops the sentences that name them, and restores the ones that call a
 *    delete or an overwrite final.
 *  - obsidian-sync+version-history-off: the two delete tools and vault_write_file
 *    then say that no tool takes the change back, and name only Obsidian Sync's
 *    own history.
 *  Two other settings change what the texts say of versions. With file-tools-off
 *  the version tools leave non-markdown files out, which the crossed combos show.
 *  While DISABLED_TOOLS names vault_write_file a restore serves notes only, and
 *  while it names vault_write_note none is served; tool-definitions.test.ts checks
 *  both. */
export const SURFACE_COMBOS: readonly SurfaceCombo[] = [
  ...axisSubsets.map(comboFromFlippedAxes),
  { name: "disabled-tools", env: { DISABLED_TOOLS: "vault_patch_note,vault_list_tasks" } },
  { name: "obsidian-sync", env: { OBSIDIAN_SYNC: "true" } },
  { name: "author-property", env: { AUTHOR_PROPERTY: "author" } },
  { name: "version-history-off", env: { VERSION_HISTORY_ENABLED: "false" } },
  {
    name: "obsidian-sync+version-history-off",
    env: { OBSIDIAN_SYNC: "true", VERSION_HISTORY_ENABLED: "false" },
  },
]

const noop = (): void => {}
/** Every consumer prints its own output, so the summary lines registerTools
 *  and registerPrompts log stay quiet. */
const silentLogger: Logger = {
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
  child: () => silentLogger,
}

/** Bytewise name sort so registration-order refactors don't churn the
 *  baseline — list order is not part of the stability contract. Tool and
 *  prompt names are unique, so the comparator never needs to return 0. */
const sortByName = <T extends { name: string }>(items: readonly T[]): T[] => {
  return items.toSorted((first, second) => (first.name < second.name ? -1 : 1))
}

export type SurfaceCapture = {
  env: Readonly<Record<string, string>>
  description: string
  instructions: string
  tools: readonly Tool[]
  prompts: readonly Prompt[]
}

/**
 * Boots the real registration path for one combo and reads the tools, prompts
 * and instructions a connected client sees — the SDK's own schema
 * serialization, not a re-derived copy. The server description is captured too,
 * but nothing else mcp-server-factory.ts sets, such as the icons and the declared
 * capabilities. The search index is an empty in-memory database and the vault
 * path is never read: registration only declares metadata, and no tool handler
 * runs.
 */
export const captureToolSurface = async (combo: SurfaceCombo): Promise<SurfaceCapture> => {
  const config = loadConfig(combo.env)
  const createMcpServer = createMcpServerFactory({
    vaultPath: "/vault",
    bodyTagParser: {
      parse: async () => {
        throw new Error("registration must not parse notes")
      },
    },
    pdfExtractor: {
      extractForIndex: async () => {
        throw new Error("registration must not extract PDFs")
      },
      readText: async () => {
        throw new Error("registration must not read PDFs")
      },
      renderPages: async () => {
        throw new Error("registration must not render PDFs")
      },
      fitImage: async () => {
        throw new Error("registration must not read images")
      },
      close: async () => {},
      startIndexing: () => {},
    },
    uploadLinks: createUploadLinks({
      vaultPath: "/vault",
      uploadUrl: `http://localhost:8000${UPLOAD_ROUTE_PATH}`,
      maxFileBytes: config.maxFileBytes,
      proxyMaxBodyBytes: config.proxyMaxBodyBytes,
      mcpJsonBodyLimitBytes: MCP_JSON_BODY_LIMIT_BYTES,
    }),
    versionHistory: createVersionHistory(
      {
        vaultPath: "/vault",
        dbPath: ":memory:",
        retentionDays: config.versionHistoryRetentionDays,
        maxBytes: config.versionHistoryMaxBytes,
      },
      silentLogger,
    ),
    search: createSearchIndex(":memory:", undefined, undefined, {
      memoryDir: config.memoryDir,
    }),
    config,
  })
  const server = createMcpServer({
    logger: silentLogger,
    // A member's or an app's name changes what a tool call does, never the text
    // it lists.
    approvedBy: undefined,
    clientName: undefined,
  })

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "tool-surface-capture", version: "0.0.0" })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

  // Called without a cursor, the client reads every page, so neither list can
  // be cut short.
  const toolsResult = await client.listTools()
  const promptsResult = await client.listPrompts()
  const description = client.getServerVersion()?.description
  const instructions = client.getInstructions()
  await client.close()

  if (!description || !instructions) {
    throw new Error(
      "server sent no description or no instructions; buildServerMetadata always provides both",
    )
  }

  return {
    env: combo.env,
    description,
    instructions,
    tools: sortByName(toolsResult.tools),
    prompts: sortByName(promptsResult.prompts),
  }
}

type ToolDefinitionChars = Readonly<{
  descriptionChars: number
  inputSchemaChars: number
  totalChars: number
}>

/** Measures the context a client spends on one tool definition, in UTF-16 code
 *  units (JavaScript string length): the description plus the JSON-serialized
 *  input schema. The name, title, and annotations are left out because they are
 *  short and change only when a tool is added. The size cap in
 *  `tool-surface-snapshot.test.ts` and `npm run report:tool-surface-size` both
 *  use this measure. */
export const measureToolDefinitionChars = (tool: Tool): ToolDefinitionChars => {
  const descriptionChars = tool.description?.length ?? 0
  const inputSchemaChars = JSON.stringify(tool.inputSchema).length

  return { descriptionChars, inputSchemaChars, totalChars: descriptionChars + inputSchemaChars }
}

export const measureToolListChars = (tools: readonly Tool[]): number => {
  const toolTotals = tools.map((tool) => measureToolDefinitionChars(tool).totalChars)
  return toolTotals.reduce((sum, toolChars) => sum + toolChars, 0)
}

/** A description line that opens the next section after `Errors:`, such as
 *  `Returns:` or `Obsidian syntax:`: a capital letter, then 1 to 30 letters or
 *  spaces, then a colon. Bullet lines start with `- `, so they never match. */
const SECTION_LABEL_LINE = /^[A-Z][A-Za-z ]{1,30}:/

/** Measures a tool description's `Errors:` section in UTF-16 code units: the
 *  `Errors:` line and every line after it up to the next section label, plus
 *  one per line for its line break, counted even on a last line that has no
 *  break after it. A tool with no description or no `Errors:` line measures
 *  zero. */
export const measureErrorsSectionChars = (tool: Tool): number => {
  if (!tool.description) return 0

  const lines = tool.description.split("\n")
  const errorsStart = lines.findIndex((line) => line.startsWith("Errors:"))

  if (errorsStart === -1) return 0

  const linesAfterErrors = lines.slice(errorsStart + 1)
  const nextSectionOffset = linesAfterErrors.findIndex((line) => SECTION_LABEL_LINE.test(line))
  const errorsEnd = nextSectionOffset === -1 ? lines.length : errorsStart + 1 + nextSectionOffset
  const errorsLines = lines.slice(errorsStart, errorsEnd)

  return errorsLines.reduce((sum, line) => sum + line.length + 1, 0)
}

/** The combos the size cap in `tool-surface-snapshot.test.ts` checks, which
 *  hold the five largest tool lists:
 *  - default registers every tool a fresh install serves.
 *  - embedding-off renders the search tools' keyword-only text, which default
 *    never shows.
 *  - author-property adds vault_write_note's author bullet to default.
 *  - upload-links adds vault_get_upload_link and vault_write_file's sentence
 *    naming it.
 *  - embedding-off+upload-links holds the changes of embedding-off and of
 *    upload-links.
 *
 *  Every other combo drops tools, cross-references, or Errors entries from one
 *  of these five, so its total is smaller than a checked total. Its average per
 *  tool can still exceed that cap's `CHARS_PER_TOOL_ALLOWANCE` (memory-off
 *  drops five small tools), so the allowance bounds the checked lists, not
 *  every combo's average. */
export const SIZE_CAPPED_COMBO_NAMES = [
  "default",
  "embedding-off",
  "author-property",
  "upload-links",
  "embedding-off+upload-links",
] as const

/** Byte-exact committed form: pre-serialized so vitest writes the file
 *  verbatim (the snapshot directory is prettier-ignored to keep it that way). */
export const serializeSurfaceCapture = (capture: SurfaceCapture): string => {
  return `${JSON.stringify(capture, null, 2)}\n`
}
