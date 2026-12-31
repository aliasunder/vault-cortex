/** Shared types and helpers for tool group modules: registration plumbing,
 *  the safe-handler wrappers, the vault-wide inputs both move tools read
 *  (`readMoveInputs`), and the text a handler returns per call (`format*`).
 *  Text that two or more tool groups render into their descriptions lives in
 *  tool-description-text.ts. */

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
import { describeErrorForLog, describeErrorRelativeTo } from "../../../utils/describe-error.js"
import { appendRemedy, remedyForCodedError } from "../utils/coded-error-remedy.js"
import { vaultFs } from "../../vault-operations/vault-filesystem.js"
import type { MoveParams } from "../../vault-operations/mover.js"
import { UnusableTemplateError } from "../../vault-operations/note-templates.js"
import { SectionEndLostError } from "../../vault-operations/vault-patcher.js"
import { resolveEffectiveProtectedPaths } from "../../vault-operations/vault-folder-config.js"
import {
  OverwriteBlockedError,
  UnkeepableOpeningBlockError,
  UnsupportedPropertiesBlockError,
} from "../../obsidian-markdown/frontmatter.js"

/** Registers one tool through the enabled-set gate: skips silently when the
 *  config disables the tool, and injects the tool's annotations
 *  (`buildServedAnnotations`) so group modules never restate them — the config
 *  type carries no annotations key, making an inline block a compile error.
 *  Throws on a name missing from the registry (a typo'd registration would
 *  otherwise be invisible forever). Each call hands the handler a logger that
 *  carries the request's ID and the tool's name. inputSchema is required
 *  because the SDK validates nothing without one. */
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

/** The `overwrite` input of a tool that creates, to spread into its input shape;
 *  nothing when the server never replaces what exists. Because the shape may
 *  lack the key, TypeScript types the handler's `overwrite` as unknown, so each
 *  handler passes on `overwrite === true`, which is false for a missing one. */
export const buildOverwriteInput = (params: {
  overwriteAllowed: boolean
  description: string
}): { overwrite?: z.ZodDefault<z.ZodBoolean> } => {
  if (!params.overwriteAllowed) return {}
  return { overwrite: z.boolean().default(false).describe(params.description) }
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
    /** False in create-only mode. A tool that creates then leaves out its
     *  `overwrite` input and all text about replacing what exists. No other
     *  write tool is served then, so their text needs no such check. */
    overwriteAllowed: boolean
    /** The name of the member who approved the client's sign-in, or
     *  undefined for MCP_AUTH_TOKEN and the static bearer. */
    approvedBy: string | undefined
  }

/** Reads the vault-wide inputs both move tools hand the mover, once per call. */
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

  // The index stores links under the listed spelling, so a path in another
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

type ToolHandlerResult = {
  content: CallToolResult["content"]
  isError?: true
}

/** The try/catch wrappers every tool handler runs inside, built for each
 *  McpServer from two inputs:
 *  - the enabled tool set, because the remedies they add name tools a server
 *    may not serve;
 *  - the vault path, which a Node error's text must not show. */
type SafeHandlers = {
  /** Wraps a handler with try/catch. A throw is logged as `tool_error` and
   *  returned as an isError result that holds only text, so the error's
   *  cause and stack never reach the client. The text is:
   *  - `[ErrorName]: message`, with a Node error's paths made vault-relative;
   *  - then how to fix it, for a raw filesystem or index error, a
   *    properties-block refusal, a refused section patch or a template that
   *    cannot start a note.
   *
   *  The format callback produces the full content-block array — text, image,
   *  or mixed (the SDK union) — for tools whose results aren't a single text
   *  block. */
  safeHandlerContent: <T>(
    logger: Logger,
    fn: () => Promise<T>,
    format: (result: T) => CallToolResult["content"],
  ) => Promise<ToolHandlerResult>
  /** The common single-text-block case. Delegates to safeHandlerContent so
   *  the error contract (error text, tool_error log, isError) has exactly
   *  one home. */
  safeHandler: <T>(
    logger: Logger,
    fn: () => Promise<T>,
    format: (result: T) => string,
  ) => Promise<ToolHandlerResult>
}

/** The tools each kind's repair steps name. Keep each list in step with the
 *  text describePropertiesBlockRepair returns for that kind.
 *  - An "explicit-tag" block is valid key-value YAML with a tag such as
 *    `!!timestamp` on one value, so removing that property is enough.
 *  - A "two-spellings" block needs only the refused call again, with more names.
 *  - The other kinds need a raw read and a whole-block replace, plus a body edit
 *    to put back the prose they often hold. */
const REPAIR_TOOLS_BY_KIND = {
  "explicit-tag": ["vault_update_properties"],
  "invalid-yaml": ["vault_read_note", "vault_update_properties", "vault_patch_note"],
  "not-key-value": ["vault_read_note", "vault_update_properties", "vault_patch_note"],
  "two-spellings": [],
} as const satisfies Record<UnsupportedPropertiesBlockError["kind"], readonly ToolName[]>

/** How an agent repairs a properties block the server refuses, by the kind
 *  of block. A server missing any tool the steps name points at Obsidian
 *  instead, so the error never names a tool the client cannot call. */
const describePropertiesBlockRepair = (params: {
  kind: UnsupportedPropertiesBlockError["kind"]
  isToolEnabled: (name: ToolName) => boolean
}): string => {
  const repairToolsServed = REPAIR_TOOLS_BY_KIND[params.kind].every(params.isToolEnabled)

  if (!repairToolsServed) return "Fix the properties block in Obsidian."

  switch (params.kind) {
    // The tag can be on a property the call does not name, so the step asks for
    // that property's value instead of leaving the property removed
    case "explicit-tag":
      return "To change it, remove the property that has the tag by setting it to null with vault_update_properties, then make this call again with the value that property should have."
    case "two-spellings":
      return "Make this call again and name every spelling: a value for each one to keep, and null for each one to remove."
    // replace drops the whole block, and a block of invalid YAML, a list or a
    // single value is often prose written as body text, so that text has to
    // be copied before the replace and put back after it
    case "invalid-yaml":
    case "not-key-value":
      return "To repair it: 1. read the note in full with vault_read_note; 2. copy any text between the --- lines that is not a property; 3. call vault_update_properties with replace: true and the complete corrected properties (leave out a key to remove it; null keeps it with an empty value); 4. add the copied text back to the body with vault_patch_note, without the --- lines."
  }
}

/** The tools an overwrite's repair names: a raw read to see the broken
 *  block, and a whole-block replace before the overwrite runs again. */
const OVERWRITE_REPAIR_TOOLS = [
  "vault_read_note",
  "vault_update_properties",
] as const satisfies readonly ToolName[]

/** How to finish an overwrite refused for the note's existing block. The
 *  overwrite replaces the body, so no prose needs carrying over. */
const describeOverwriteRepair = (isToolEnabled: (name: ToolName) => boolean): string => {
  const repairToolsServed = OVERWRITE_REPAIR_TOOLS.every(isToolEnabled)

  if (!repairToolsServed) return "Fix the properties block in Obsidian."
  return "To overwrite it, read the note in full with vault_read_note, call vault_update_properties with replace: true and the properties to keep ({} for none), then run this write again."
}

/** Each remedy keeps the body's `---` lines from opening the note:
 *  - with a property, the server writes its own properties block above them;
 *  - a line of text above them pushes them down the same way;
 *  - removing them leaves no block to read.
 *  The sentence names no tool, so it needs no gating. */
const OPENING_BLOCK_REMEDY =
  "To write it, give the note at least one property, put a line of text above the --- lines, or remove those lines."

/** The way round a template that cannot start a note. It says to leave the
 *  template alone, because the user keeps it for Obsidian, where it can work. */
const UNUSABLE_TEMPLATE_REMEDY =
  "Write the note with body and properties instead, and leave the template as it is."

/** The tools a refused section patch points to. `vault_insert_at_anchor` adds
 *  lines and `vault_replace_in_note` changes text. Neither tool checks the
 *  headings below the edit. */
const LINE_EDIT_TOOLS = [
  "vault_insert_at_anchor",
  "vault_replace_in_note",
] as const satisfies readonly ToolName[]

/** How to get past a refused section patch: complete the content, or edit the
 *  lines when the content is complete or the change is meant. A fence that
 *  starts on a list marker's line is complete Markdown, but `findLineKinds`
 *  reads that line as text and the closing fence as an opening one. */
const describeSectionEndRemedy = (isToolEnabled: (name: ToolName) => boolean): string => {
  const contentStep =
    "In the content, close every code block, %% comment and properties block (a --- line at the top of the note opens one, and the next --- line closes it), move a code fence that shares a line with a list marker onto the line below it, and put a longer fence around a code block that contains a fence line."
  const lineEditTools = LINE_EDIT_TOOLS.filter(isToolEnabled)

  if (lineEditTools.length === 0) return contentStep
  return `${contentStep} If the content already does this, or the result named above is intended, make the same edit with ${lineEditTools.join(" or ")}.`
}

/** A handler's refusal of its own arguments, before any data-layer call. The
 *  message names the fix, so it goes out with no remedy appended. */
export const toolInputErrorResult = (params: {
  message: string
  logger: Logger
}): { content: Array<{ type: "text"; text: string }>; isError: true } => {
  params.logger.warn("tool_error", { error: params.message })
  return {
    content: [{ type: "text" as const, text: params.message }],
    isError: true as const,
  }
}

export const createSafeHandlers = (params: {
  isToolEnabled: (name: ToolName) => boolean
  vaultPath: string
}): SafeHandlers => {
  const { isToolEnabled, vaultPath } = params

  /** How to fix an error, or undefined when its own text stands:
   *  - a way around `---` lines a write would leave at the top of the note;
   *  - the repair steps for a properties block already in the vault;
   *  - how to write content that keeps the note's headings;
   *  - how to write a note whose template cannot start it;
   *  - the remedy for a raw filesystem or index error. The errors above carry no
   *    code, so at most one of these applies. */
  const describeToolErrorRemedy = (error: unknown): string | undefined => {
    if (error instanceof UnkeepableOpeningBlockError) return OPENING_BLOCK_REMEDY
    // OverwriteBlockedError extends UnsupportedPropertiesBlockError, so it is
    // checked first: the parent's repair steps copy body text out and back,
    // which an overwrite does not need. The steps for the other kinds touch no
    // body text, so both errors share them.
    // UnkeepableOpeningBlockError extends Error directly, so its place in this
    // order is free.
    const overwriteNeedsBlockReplace =
      error instanceof OverwriteBlockedError &&
      (error.kind === "invalid-yaml" || error.kind === "not-key-value")

    if (overwriteNeedsBlockReplace) return describeOverwriteRepair(isToolEnabled)
    if (error instanceof UnsupportedPropertiesBlockError) {
      return describePropertiesBlockRepair({ kind: error.kind, isToolEnabled })
    }
    if (error instanceof SectionEndLostError) return describeSectionEndRemedy(isToolEnabled)
    if (error instanceof UnusableTemplateError) return UNUSABLE_TEMPLATE_REMEDY
    return remedyForCodedError(error)
  }

  /** The error's text with a Node error's paths made vault-relative, then its
   *  remedy, if any. */
  const describeToolError = (error: unknown): string => {
    const message = describeErrorRelativeTo({ error, directory: vaultPath })

    return appendRemedy({ message, remedy: describeToolErrorRemedy(error) })
  }

  const safeHandlerContent: SafeHandlers["safeHandlerContent"] = async (logger, fn, format) => {
    try {
      const result = await fn()
      return { content: format(result) }
    } catch (error) {
      // The log keeps the full message and the cause a wrapped error carries;
      // the vault-relative paths and repair steps are for the client
      logger.warn("tool_error", describeErrorForLog(error))
      return {
        content: [{ type: "text" as const, text: describeToolError(error) }],
        isError: true as const,
      }
    }
  }

  const safeHandler: SafeHandlers["safeHandler"] = (logger, fn, format) => {
    return safeHandlerContent(logger, fn, (result) => [
      { type: "text" as const, text: format(result) },
    ])
  }

  return { safeHandlerContent, safeHandler }
}
