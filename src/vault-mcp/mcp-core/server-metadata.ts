/** Writes the server's instructions and description from the config and the
 *  enabled tool set. */

import type { VaultConfig } from "../config.js"
import { TOOL_REGISTRY } from "./tool-registry.js"
import type { ToolName } from "./tool-registry.js"
import { createToolAvailability } from "./utils/tool-availability.js"
import { getRestoreAvailability } from "./utils/restore-availability.js"

/** Metadata names only served tools; memory and search framing follow config. */
export const buildServerMetadata = (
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

  const restoreAvailability = getRestoreAvailability({ isToolEnabled })

  if (restoreAvailability.canRestoreVersions) {
    const restorableChangeText = restoreAvailability.canRestoreNonNoteFiles
      ? "a change"
      : "a change to a note"
    sentences.push(
      `To take back ${restorableChangeText} made through this server, find it with vault_list_versions and put the earlier text back with vault_restore_version.`,
    )
  }

  const instructionBody = sentences.length > 0 ? ` ${sentences.join(" ")}` : ""
  const instructions = `${accessDescription} an Obsidian vault.${instructionBody}

${markdownClause}`
  const description = config.memoryEnabled
    ? `${accessDescription} an Obsidian vault. Provides ${searchDescription}, tag queries, and a structured memory layer (${config.memoryDir}/) for personalization across conversations.`
    : `${accessDescription} an Obsidian vault. Provides ${searchDescription}, tag queries, and property-based filtering.`
  return { instructions, description }
}
