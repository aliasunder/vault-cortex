/** Shared types and helpers for prompt group modules. */

import type { GetPromptResult, McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"
import type { SearchIndex } from "../../search/search-index.js"
import type { VaultConfig } from "../../config.js"
import type { Logger } from "../../../logger.js"
import type { ToolAvailability } from "../utils/tool-availability.js"
import { truncateToCodePointLimit } from "../../../utils/truncate-to-code-point-limit.js"
import { describeErrorRelativeTo } from "../../../utils/describe-error.js"
import { appendRemedy, remedyForCodedError } from "../utils/coded-error-remedy.js"

export type PromptRegistrationContext = ToolAvailability & {
  server: McpServer
  vaultPath: string
  search: SearchIndex
  logger: Logger
  config: VaultConfig
}

/** Matches a positive integer with no leading zero — the wire format for the
 *  optional max_chars prompt argument (MCP prompt args arrive as strings). */
const POSITIVE_INT_REGEX = /^[1-9]\d*$/

/** Shared description for the optional max_chars argument on content-embedding
 *  prompts. Omitted by default, which embeds the full content. */
const MAX_CHARS_DESCRIPTION =
  "Optional cap on embedded content length (characters); omit for full content"

/** Reusable Zod schema for the max_chars prompt argument — shared by
 *  memory-review and daily-review. */
export const maxCharsArg = z
  .string()
  .regex(POSITIVE_INT_REGEX, "must be a positive integer")
  .optional()
  .describe(MAX_CHARS_DESCRIPTION)

/** One bullet line for a note: path, plus title when it adds information. */
export const formatNoteLine = (note: { path: string; title: string }): string => {
  return note.title.length > 0 ? `- ${note.path} — ${note.title}` : `- ${note.path}`
}

/** Runs a prompt handler as foreground work: the index counts it as in flight, and
 *  background embedding waits while it runs, because model inference would share
 *  the one JavaScript thread with it. The generic parameters take the
 *  SDK's `registerPrompt` callback type, so a prompt with arguments passes
 *  `(args, requestContext) =>`, one without passes `(requestContext) =>`, and
 *  both get their types inferred. */
export const trackedPromptHandler = <HandlerArgs extends unknown[], HandlerResult>(
  search: Pick<SearchIndex, "trackForegroundWork">,
  handler: (...handlerArgs: HandlerArgs) => Promise<HandlerResult>,
): ((...handlerArgs: HandlerArgs) => Promise<HandlerResult>) => {
  return (...handlerArgs) => search.trackForegroundWork(() => handler(...handlerArgs))
}

/** Wraps assembled text as a single user-role prompt message. */
export const textResult = (text: string): GetPromptResult => ({
  messages: [{ role: "user", content: { type: "text", text } }],
})

/** The error text a prompt's fallback message quotes in parentheses: the
 *  message with a Node error's paths made vault-relative, then its remedy, if
 *  any. A closing period is dropped, because the fallback's own sentence ends
 *  with one after the parenthesis. */
export const describeErrorForPromptFallback = (params: {
  error: unknown
  vaultPath: string
}): string => {
  const { error, vaultPath } = params
  // Prompts write nothing and read through paths that never refuse a
  // properties block, so only coded remedies apply, never the tool boundary's
  // repair steps
  const errorText = appendRemedy({
    message: describeErrorRelativeTo({ error, directory: vaultPath }),
    remedy: remedyForCodedError(error),
  })

  return errorText.endsWith(".") ? errorText.slice(0, -1) : errorText
}

/** Whether capContent would cut `text`: more than `maxChars` characters,
 *  counted in code points. Always false without a cap. */
export const exceedsCharCap = (text: string, maxChars: number | undefined): boolean => {
  // A string never holds more code points than UTF-16 units, so a length
  // within the cap settles it without walking the text.
  if (!maxChars || text.length <= maxChars) return false

  // A string's iterator yields code points, not UTF-16 units
  const codePointsPastCap = text[Symbol.iterator]().drop(maxChars)

  return !codePointsPastCap.next().done
}

/** Opt-in safety cap for live content embedded in a prompt. When the caller
 *  passes a max (the max_chars argument) and the content exceeds it, truncate
 *  and append a marker pointing at the tool for the full content. When omitted
 *  (the default), content is returned in full — preserving review fidelity. */
export const capContent = (
  text: string,
  maxChars: number | undefined,
  toolName: string | undefined,
): string => {
  // exceedsCharCap also checks !maxChars, but only this check narrows
  // maxChars to a number for the truncation below
  if (!maxChars || !exceedsCharCap(text, maxChars)) return text

  const keptText = truncateToCodePointLimit(text, maxChars)

  return `${keptText}\n\n…(truncated at ${maxChars} characters${toolName ? ` — use ${toolName} for the full content` : ""})`
}

/** Escapes any closing `</vault-content>` tag in the body so an attacker who
 *  controls vault content cannot break out of the data-marker boundary. The
 *  slash is HTML-entity-escaped (`&#x2F;`), preserving readability while making
 *  the closing tag syntactically inert to an LLM parsing XML structure. */
export const escapeVaultContentClosingTag = (text: string): string => {
  return text.replace(/<\/vault-content\s*>/gi, "<&#x2F;vault-content>")
}

/** Wraps vault content in XML data markers so consuming LLMs treat it as data,
 *  not instruction — defense-in-depth for shared/synced vault scenarios. Content
 *  is truncated at maxChars when set; the XML tags always survive truncation.
 *  Any `</vault-content>` in the body is escaped to prevent tag-breakout injection. */
export const wrapWithDataMarkers = ({
  content,
  markerAttributes,
  maxChars,
  truncationToolName,
}: {
  content: string
  markerAttributes: Record<string, string>
  maxChars: number | undefined
  truncationToolName: string | undefined
}): string => {
  const attributeString = Object.entries(markerAttributes)
    .map(([key, value]) => `${key}="${value.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`)
    .join(" ")
  return [
    `<vault-content ${attributeString}>`,
    escapeVaultContentClosingTag(capContent(content, maxChars, truncationToolName)),
    "</vault-content>",
  ].join("\n")
}
