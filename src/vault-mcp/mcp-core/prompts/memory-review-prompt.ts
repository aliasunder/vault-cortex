/** memory-review prompt — reflect on the memory layer as an evolution.
 *
 *  The memory layer is append-with-dates, read as an EVOLUTION — never a
 *  "newest supersedes older" record. This prompt narrates the trajectory and
 *  proposes append-only changes; it deliberately does not hunt for "stale"
 *  entries to prune or frame evolving beliefs as contradictions to reconcile.
 *  The one exception is a file whose frontmatter declares `entry-policy:
 *  living` (a current-state snapshot, e.g. a Routines file): there, expired
 *  entries are maintenance debt, and the review may propose pruning them. */

import { completable } from "@modelcontextprotocol/server"
import { z } from "zod"
import { createMemoryStore, type MemoryFileOutline } from "../../vault-operations/memory-store.js"
import { describeError, describeErrorForLog } from "../../../utils/describe-error.js"
import {
  type PromptRegistrationContext,
  describeErrorForPromptFallback,
  textResult,
  wrapWithDataMarkers,
  exceedsCharCap,
  maxCharsArg,
  trackedPromptHandler,
} from "./prompt-helpers.js"

const PROMPT_NAMES = {
  MEMORY_REVIEW: "memory-review",
} as const
export { PROMPT_NAMES as MEMORY_REVIEW_PROMPT_NAMES }

/** Formats a single memory file outline as a bullet with scope and section details. */
const formatFileOutline = (outline: MemoryFileOutline): string => {
  const titleLine = `- **${outline.file}** (${outline.bytes} bytes, ${outline.entry_policy})`

  const scopeLines = (outline.leading_callout?.body ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => `  ${line}`)

  const sectionLines = outline.headings
    .filter((heading) => heading.level === 2)
    .map((heading) => {
      const entryCount = heading.entry_count != null ? ` (${heading.entry_count} entries)` : ""
      return `  - ${heading.text}${entryCount}`
    })

  return [titleLine, ...scopeLines, ...sectionLines].join("\n")
}

/** Renders a structural overview of memory files: file count, scope callouts,
 *  section names with entry counts, and file sizes. Shown before the raw
 *  content in memory-review so the LLM has structural context. */
const formatMemoryStructuralOverview = (
  outlines: readonly MemoryFileOutline[],
  memoryDir: string,
): string => {
  const fileCount = outlines.length
  const header = `${fileCount} memory file${fileCount === 1 ? "" : "s"} in ${memoryDir}/:`
  const fileDetails = outlines.map(formatFileOutline).join("\n")

  return [header, "", fileDetails].join("\n")
}

export const registerMemoryReviewPrompt = ({
  server,
  vaultPath,
  search,
  logger: parentLogger,
  config,
  isToolEnabled,
  whenToolEnabledText,
  formatEnabledToolList,
}: PromptRegistrationContext): void => {
  const memoryStore = createMemoryStore({
    memoryDir: config.memoryDir,
    writableFolders: config.writableFolders,
  })

  server.registerPrompt(
    PROMPT_NAMES.MEMORY_REVIEW,
    {
      title: "Reflect on memory (read as an evolution)",
      // The pruning caveat describes a step the handler drops when
      // vault_delete_memory isn't served, so the picker entry has to drop it
      // too — otherwise prompts/list advertises maintenance no invocation
      // performs. The append-only promise holds either way.
      description: `Reflect on the ${config.memoryDir}/ memory layer — review its structure and scopes, read dated entries as a timeline, surface scope-fit issues and coverage gaps, and propose append-only updates.${whenToolEnabledText("vault_delete_memory", " Never prunes entries for being old, except expired entries in files marked entry-policy: living.")}`,
      argsSchema: z.object({
        // .optional() wraps completable(), because the SDK looks for the
        // completer inside the optional. The other way round completes
        // nothing, and no error says so.
        file: completable(
          z
            .string()
            .describe(
              `Memory file to review (e.g. one from ${config.memoryDir}/); omit to review all`,
            ),
          // Autocomplete from the live set of memory file names (prefix match).
          // Uses the name-only lister (readdir, no parsing) because completion
          // fires per keystroke. No request context here, so use the parent
          // logger; degrade to [] so completion never hard-fails.
          async (value) => {
            try {
              const names = await memoryStore.listMemoryFileNames({ vaultPath }, parentLogger)
              const loweredValue = value.toLowerCase()
              return names.filter((name) => name.toLowerCase().startsWith(loweredValue))
            } catch (error) {
              // Recoverable and high-frequency (fires per keystroke), so warn
              // rather than error — but never swallow it silently.
              parentLogger.warn("prompt_completion_failed", {
                prompt: PROMPT_NAMES.MEMORY_REVIEW,
                error: describeError(error),
              })
              return []
            }
          },
        ).optional(),
        max_chars: maxCharsArg,
      }),
    },
    trackedPromptHandler(search, async (args, requestContext) => {
      const reqLogger = parentLogger.child({
        requestId: requestContext.mcpReq.id,
        prompt: PROMPT_NAMES.MEMORY_REVIEW,
      })
      reqLogger.info("prompt_call", {
        file: args.file,
        maxChars: args.max_chars,
      })
      // MCP args are strings (some transports stringify numbers); coerce here.
      const maxChars = args.max_chars ? Number(args.max_chars) : undefined

      try {
        const outlines = await memoryStore.listMemoryFiles({ vaultPath }, reqLogger)

        // Empty memory is not an error — explain how the layer gets started.
        if (outlines.length === 0) {
          reqLogger.info("prompt_result", { outcome: "empty_memory" })
          return textResult(
            `The ${config.memoryDir}/ memory layer is empty — there's nothing to review yet.\n\nMemory is built with vault_update_memory, which appends dated entries (newest-first) under H2 sections of files like Me, Principles, and Opinions. Once a few entries exist, run this prompt again to reflect on them.`,
          )
        }

        // A bad file name degrades to a friendly "valid names" message rather
        // than throwing through to the client. Bad client input → warn.
        const isUnknownFile =
          Boolean(args.file) && !outlines.some((outline) => outline.file === args.file)

        if (isUnknownFile) {
          reqLogger.warn("prompt_bad_argument", {
            argument: "file",
            value: args.file,
          })
          return textResult(
            `No memory file named "${args.file}" in ${config.memoryDir}/. Available files: ${outlines
              .map((outline) => outline.file)
              .join(", ")}.`,
          )
        }

        const memory = await memoryStore.getMemory({ vaultPath, file: args.file }, reqLogger)
        const trimmedMemory = memory.trim()
        const truncated = exceedsCharCap(trimmedMemory, maxChars)
        const scope = args.file
          ? `the ${config.memoryDir}/${args.file} memory file`
          : `the ${config.memoryDir}/ memory layer`

        const structuralOverview = formatMemoryStructuralOverview(
          args.file ? outlines.filter((outline) => outline.file === args.file) : outlines,
          config.memoryDir,
        )

        const memorySource = args.file ? `${config.memoryDir}/${args.file}` : config.memoryDir
        const cappedMemoryContent = wrapWithDataMarkers({
          content: trimmedMemory,
          markerAttributes: { source: memorySource, type: "memory" },
          maxChars,
          truncationToolName: isToolEnabled("vault_get_memory") ? "vault_get_memory" : undefined,
        })
        const memoryContentOrEmpty =
          trimmedMemory.length > 0 ? cappedMemoryContent : "_(the selected memory is empty)_"

        // vault_update_memory is guaranteed here — this prompt is only
        // registered when it is served. vault_delete_memory is not: it can be
        // dropped on its own, and the deletion-shaped guidance (corrections,
        // living-file pruning) has to go with it. Numbering is derived so a
        // dropped step doesn't leave a gap in the list.
        const canDeleteMemory = isToolEnabled("vault_delete_memory")
        const correctionsStep = canDeleteMemory
          ? "**Corrections (rare, separate).** Only a fact that is mis-recorded or now genuinely incorrect — not one that simply changed over time — warrants a fix. Prefer an appended dated correction that preserves the old entry (history matters); reserve vault_delete_memory for genuinely wrong facts."
          : "**Corrections (rare, separate).** Only a fact that is mis-recorded or now genuinely incorrect — not one that simply changed over time — warrants a fix. Propose an appended dated correction that preserves the old entry — history matters."
        const reflectionSteps = [
          '**Read it as an evolution.** Summarize the current picture (the newest entries) *and* the trajectory that led there. Earlier entries aren\'t wrong — they\'re how things got here. Do **not** treat a newer entry as "overriding" or "superseding" an older one, and do **not** flag beliefs that changed over time as contradictions to reconcile — that misreads the system.',
          "**Scope-fit.** Using the scopes shown in the Structure section above, note any entry that seems to belong in a different file or section — does the entry match the file's declared Contains/Does NOT contain scope?",
          "**Backfill gaps.** Point out durable facts that are implied but not yet captured, and propose them as dated append entries (bullet + target file + section).",
          correctionsStep,
          "**Coverage analysis.** What areas of the user's life, work, or preferences are NOT yet represented? Use the file scopes and section names above to identify gaps worth filling.",
          canDeleteMemory
            ? "**Expired current-state entries (living files only).** A file marked `living` in the Structure section is a current-state snapshot, not a history ledger — flag entries whose date or commitment has passed and propose pruning them (vault_delete_memory), with the outcome appended to a history section when worth keeping. Never propose this for append-only files."
            : "",
        ]
          .filter(Boolean)
          .map((step, index) => `${index + 1}. ${step}`)
          .join("\n")
        const proposalDirective = canDeleteMemory
          ? "Propose updates as explicit vault_update_memory calls and deletions as explicit vault_delete_memory calls; for living-file pruning, append any worthwhile outcome to the appropriate history section first. The server stamps update dates. **Confirm with me before writing or deleting anything**. Never delete an entry just for being old from an append-only file."
          : "Propose updates as explicit vault_update_memory calls. The server stamps update dates. **Confirm with me before writing anything.**"

        const memoryReview = [
          `# Memory review — ${args.file ?? "all files"}`,
          "",
          `Below is the current content of ${scope}. It is an **append-with-dates, newest-first** record: each dated entry was true when it was written, and the timeline read top-to-bottom *is* the meaning.`,
          "",
          "## Structure",
          "",
          structuralOverview,
          "",
          "## Current memory",
          "",
          memoryContentOrEmpty,
          "",
          "## How to reflect",
          "",
          reflectionSteps,
          "",
          proposalDirective,
        ].join("\n")
        reqLogger.info("prompt_result", {
          outcome: "ok",
          file: args.file ?? null,
          files: outlines.length,
          chars: memoryReview.length,
          truncated,
        })
        return textResult(memoryReview)
      } catch (error) {
        // An unknown file returns earlier in the try, so a failure caught here
        // is the server's own and logs at error, not warn
        reqLogger.error("prompt_error", describeErrorForLog(error))
        const clientMessage = describeErrorForPromptFallback({ error, vaultPath })
        const fallbackTools = formatEnabledToolList(["vault_list_memory_files", "vault_get_memory"])
        const fallbackHint = fallbackTools
          ? ` Try ${fallbackTools} to inspect the ${config.memoryDir}/ layer directly.`
          : ""
        return textResult(`Could not load memory for review (${clientMessage}).${fallbackHint}`)
      }
    }),
  )
}
