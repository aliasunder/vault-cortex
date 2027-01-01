/** Memory tool registrations — read, update, list, and delete About Me/ entries. */

import { z } from "zod"
import { describeNewNameLimits } from "../../obsidian-markdown/name-characters.js"
import { createMemoryStore } from "../../vault-operations/memory-store.js"
import { isFolderWritable } from "../../vault-operations/writable-folders.js"
import { TOOL_NAMES } from "../tool-registry.js"
import { appendSentences } from "../utils/write-result-text.js"
import type { ToolRegistrationContext } from "./tool-helpers.js"
import { createStrictInputObject, toolInputErrorResult } from "./tool-helpers.js"
import {
  FILESYSTEM_ERROR_ENTRY,
  formatServedSentencesLine,
  INDEX_ENGINE_ERROR_ENTRY,
  INSIDE_CODE_BLOCK_ERROR_ENTRY,
} from "./tool-description-text.js"

/** One entry for the bare-name checks every tool taking a memory file name
 *  runs, so the three descriptions cannot drift apart. */
const MEMORY_FILE_NAME_ERROR_ENTRY =
  "- memory file must not start with a dot, hold path separators or end in .md — the message names the part to drop"

/** The memory store names a folder standing where the file would go. That
 *  folder is the vault owner's, so the caller picks another name instead of
 *  removing it. */
const MEMORY_FILE_IS_FOLDER_ERROR_ENTRY =
  "- cannot write memory file, that path is not a file — a folder already has this name; choose another file name"

/** The memory store words this failure itself, since the folder is server
 *  configuration and what stands in its way is the vault owner's. */
const MEMORY_FOLDER_ERROR_ENTRY =
  "- cannot create memory folder — a file, or the folder in another letter case, is in its place; ask the vault's owner to rename it"

/** How every memory tool's section name matches a heading. One string keeps
 *  the three tools' parameter text in step. */
const SECTION_NAME_MATCHING_TEXT =
  'Case-insensitive. The note\'s H2 must end in "(newest first)". This argument may omit it.'

/** A memory write keeps the file's properties block, so it refuses only a
 *  file with no block whose opening lines would become one once saved:
 *  - two leading BOMs before `---`, of which the save drops one;
 *  - a first line `---\r\r\n`, which the save writes as `---\r\n`. */
const MEMORY_OPENING_BLOCK_ERROR_ENTRY =
  "- memory file would open with a properties block the server cannot keep — the error says how to avoid it"

export const registerMemoryTools = ({
  registerTool,
  safeHandler,
  formatEnabledToolList,
  isToolEnabled,
  whenToolEnabledText,
  vaultPath,
  search,
  config,
}: ToolRegistrationContext): void => {
  const memoryStore = createMemoryStore({
    memoryDir: config.memoryDir,
    writableFolders: config.writableFolders,
  })

  // Both write tools are served only when the settings list the memory folder or
  // a folder above it. A write is still refused for a link, or for a folder
  // stored under another spelling than the settings', and the caller can change
  // neither. The entry starts with a line break because it joins a list mid-way.
  const writeLimitErrorEntry = config.writableFolders
    ? "\n- write or path traversal blocked — the memory file is outside the folders that can be written, or behind a symbolic link; ask the vault's owner to change that"
    : ""

  // A wrong file name's remedy names vault_list_memory_files only while it is
  // served; otherwise it falls back to a check that needs no tool.
  const listMemoryFilesEnabled = isToolEnabled("vault_list_memory_files")
  const memoryFileNotFoundRemedy = listMemoryFilesEnabled
    ? "call vault_list_memory_files to discover valid names"
    : "check file's spelling and letter case"
  const memoryFileNameCheckRemedy = listMemoryFilesEnabled
    ? "check file against vault_list_memory_files and shorten an over-long name"
    : "check file's spelling and length"

  // The memory store wraps a failed read without the Node error's code, so the
  // filesystem-error entry's code names never match this message.
  const memoryFileReadErrorEntry = `- cannot read memory file — ${memoryFileNameCheckRemedy}; otherwise ask the vault's owner to fix its permissions`

  // A heading without "(newest first)" is fixed in the note itself, so the
  // remedy names the note editor while it is served. With the memory folder left
  // out of WRITABLE_FOLDERS no tool can fix it, but a read of the whole file
  // still returns the section.
  const memoryFolderWritable = isFolderWritable({
    folder: config.memoryDir,
    writableFolders: config.writableFolders,
  })
  const addMissingSuffixRemedy = memoryFolderWritable
    ? `add the H2's "(newest first)"${whenToolEnabledText("vault_replace_in_note", " with vault_replace_in_note")}`
    : `for an H2 without "(newest first)", omit section, or ask the vault's owner to add that ending`
  const sectionNotFoundErrorEntry = `- section not found — check the H2s the message lists; ${addMissingSuffixRemedy}.`

  // Tools a reader follows vault_list_memory_files with. Every one of them —
  // the read tool included — can be dropped individually via DISABLED_TOOLS,
  // so the purpose sentence falls back to the discovery value alone rather
  // than rendering a dangling "BEFORE calling .".
  const discoveryFollowUpTools = formatEnabledToolList([
    TOOL_NAMES.VAULT_GET_MEMORY,
    TOOL_NAMES.VAULT_UPDATE_MEMORY,
    TOOL_NAMES.VAULT_DELETE_MEMORY,
  ])
  const discoveryPurpose = discoveryFollowUpTools
    ? `Discovering what memory files and sections exist — and what each file is for — BEFORE calling ${discoveryFollowUpTools}`
    : "Discovering what memory files and sections exist — and what each file is for"

  // The tools a recall entry's file/section fields feed into. Rendered as a
  // trailing clause (semicolon included) so the surrounding sentence keeps its
  // punctuation when neither consumer is served.
  const recallConsumerTools = formatEnabledToolList([
    TOOL_NAMES.VAULT_GET_MEMORY,
    TOOL_NAMES.VAULT_DELETE_MEMORY,
  ])
  const recallConsumerClause = recallConsumerTools
    ? `; file and section feed directly into ${recallConsumerTools}`
    : ""

  const memoryReadAlternativesLine = formatServedSentencesLine([
    whenToolEnabledText("vault_read_note", "Prefer vault_read_note for reading non-memory notes."),
    whenToolEnabledText(
      "vault_memory_recall",
      "To find entries by topic across every file, use vault_memory_recall.",
    ),
  ])

  registerTool(
    TOOL_NAMES.VAULT_GET_MEMORY,
    {
      title: "Get Memory",
      description: `Read semantic memory from ${config.memoryDir}/ files. Each file holds dated bullet entries under H2 headings. With file: that file. With file+section: just that H2 section's entries. With file+on_or_after: only the entries dated on or after that date, from one H2 section when section is given and otherwise from every section.

Example: vault_get_memory({ file: "Principles" }) — the whole file
Example: vault_get_memory({ file: "Principles", section: "Decision heuristics (newest first)" })
Example: vault_get_memory({ file: "Opinions", section: "Code patterns", on_or_after: "2026-09-01" })
Example: vault_get_memory({ file: "Opinions", on_or_after: "2026-09-01" })

When to use: Reading user preferences, principles, opinions, or other persistent context stored in ${config.memoryDir}/ files.${whenToolEnabledText("vault_list_memory_files", " Call vault_list_memory_files first to discover valid file and section names.")}${memoryReadAlternativesLine}

Behavior:
- No args reads every file, joined by --- lines, which can be large.
- Entries come back in the order the file holds them, which is newest first when entries were added at the top.
- With no memory files yet, a read returns an empty string; with on_or_after, an empty match returns { entries: [], total: 0, on_or_after }.

Errors:
- section or on_or_after requires a file — add file
- memory file not found — ${memoryFileNotFoundRemedy}
${MEMORY_FILE_NAME_ERROR_ENTRY}
${sectionNotFoundErrorEntry}
- date must be a real ISO calendar date — on_or_after must be a valid YYYY-MM-DD date
- cannot read memory file, or cannot list memory folder (on a call without file) — ${memoryFileNameCheckRemedy}; otherwise ask the vault's owner to check the folder

Returns: Without on_or_after, raw markdown with the properties block stripped. With on_or_after, JSON { entries, total, on_or_after } where each entry is { file, section, date, text } — text is the raw entry markdown (bullet + continuation lines, wikilinks intact).`,
      inputSchema: {
        file: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Memory file name without .md (e.g. "Principles", "Opinions"). Use the exact letter case.',
          ),
        section: z
          .string()
          .min(1)
          .optional()
          .describe(
            `H2 section heading (e.g. "Decision heuristics (newest first)"). ${SECTION_NAME_MATCHING_TEXT}`,
          ),
        on_or_after: z.string().min(1).optional().describe("Inclusive date filter (YYYY-MM-DD)."),
      },
    },
    async ({ file, section, on_or_after: onOrAfter }, reqLogger) => {
      reqLogger.info("tool_call", { file, section, onOrAfter })

      const returnError = (message: string) => toolInputErrorResult({ message, logger: reqLogger })

      if (onOrAfter) {
        if (!file) return returnError("on_or_after requires a file")

        return safeHandler(
          reqLogger,
          () => {
            return memoryStore.getMemoryEntries({ vaultPath, file, section, onOrAfter }, reqLogger)
          },
          (entries) => {
            reqLogger.info("tool_result", {
              mode: "entries",
              total: entries.length,
              onOrAfter,
            })
            const wireEntries = entries.map((entry) => ({
              file,
              section: entry.section,
              date: entry.date,
              text: entry.text,
            }))
            return JSON.stringify({
              entries: wireEntries,
              total: wireEntries.length,
              on_or_after: onOrAfter,
            })
          },
        )
      }

      if (section && !file) return returnError("section requires a file")

      return safeHandler(
        reqLogger,
        () => memoryStore.getMemory({ vaultPath, file, section }, reqLogger),
        (text) => {
          // Three read modes: "all" (no file), "file" (file only), "section" (file + section).
          const modeWithinFile = section ? "section" : "file"
          const mode = file ? modeWithinFile : "all"
          reqLogger.info("tool_result", { mode })
          return text
        },
      )
    },
  )

  registerTool(
    TOOL_NAMES.VAULT_LIST_MEMORY_FILES,
    {
      title: "List Memory Files",
      description: `Discovery tool — lists ${config.memoryDir}/ memory files with each file's heading outline, per-section entry counts, and leading callout. Does NOT return actual entries.

Example: vault_list_memory_files()

When to use: ${discoveryPurpose}${whenToolEnabledText("vault_delete_memory", "; and checking each file's entry_policy before pruning entries")}.${whenToolEnabledText("vault_memory_recall", " To find entries by topic instead, use vault_memory_recall.")}

Behavior: An empty or nonexistent memory folder returns an empty array, not an error. Lists every .md file directly inside ${config.memoryDir}/, sorted by file name. Subfolders are not read, and hidden (dot-prefixed) files are skipped.

Errors:
- cannot list memory folder — a file stands at the memory folder's path, or its permissions block the server; ask the vault's owner to fix it
- cannot read memory file — one unreadable file fails the whole listing; retry once, then ask the vault's owner to check that file

Returns: JSON array of file outlines, each { file, title, bytes, entry_policy, leading_callout, headings } — file is the name the other memory tools take as file (no .md); title is the title property, or file when there is none; bytes is the on-disk file size; headings lists H1 and H2 headings in order, each { level, text }, with entry_count on H2s; leading_callout is the top-of-file callout ({ type, title, body }; by convention a "Scope of this file" block describing what belongs in the file), or null; entry_policy is "append-only" (the default: by convention, entries are never edited or deleted) or "living" (a current-state file whose expired entries may be pruned; declared by an \`entry-policy\` property). The server does not enforce either policy.`,
      inputSchema: {},
    },
    async (_args, reqLogger) => {
      reqLogger.info("tool_call")
      return safeHandler(
        reqLogger,
        () => memoryStore.listMemoryFiles({ vaultPath }, reqLogger),
        (outlines) => {
          reqLogger.info("tool_result", { resultCount: outlines.length })
          return JSON.stringify(outlines)
        },
      )
    },
  )

  // The two alternatives share one "Prefer …; prefer …" sentence, so each
  // clause joins it only while its tool is served.
  const recallAlternatives = [
    whenToolEnabledText(
      "vault_get_memory",
      "vault_get_memory to read a known file or section verbatim",
    ),
    whenToolEnabledText("vault_search", "vault_search for notes outside the memory layer"),
  ]
    .filter(Boolean)
    .join("; prefer ")
  const recallAlternativesSentence = recallAlternatives ? ` Prefer ${recallAlternatives}.` : ""

  // These parts read the same with or without embeddings, so both
  // vault_memory_recall description variants share them
  const recallUsageSections = `Example: vault_memory_recall({ query: "working hours and pacing" })
Example: vault_memory_recall({ query: "testing philosophy", file: "Opinions" })

When to use: Answering "what does my memory say about X?" or "how has my view on Y evolved?" — topic-based recall across memory files.${recallAlternativesSentence}

Behavior: A memory file change takes a few seconds to appear here. No matching entries returns entries: [] and total: 0, not an error; so does an unknown file — ${memoryFileNotFoundRemedy}.

Errors:
${INDEX_ENGINE_ERROR_ENTRY}`
  const recallReturnsLead = `Returns: JSON { entries, total, truncated, search_mode, reranked }. Each entry is { file, section, date, text } — text is the raw entry markdown (wikilinks intact, continuation lines included)${recallConsumerClause}. The total counts every matched entry; truncated=true means limit dropped the least-relevant matches, whatever their dates, so raise limit or narrow the query for the complete set. With file, limit keeps the most relevant matches from that file.`

  // The recall description leads with its matching mode — hybrid semantic
  // matching is the tool's core promise, so keyword-only deployments
  // (EMBEDDING_ENABLED=false) get an honest variant with a synonym-requery
  // workaround instead of an overclaim.
  const memoryRecallDescription = config.embeddingEnabled
    ? `Recall memory entries about a topic — entry-granular hybrid (keyword + semantic) retrieval across ALL ${config.memoryDir}/ files and ALL time. Returns the relevant dated entries, up to limit, sorted oldest-first — semantic matching finds early entries even when their phrasing differs from the query. Tuned for recall over precision: expect some marginal entries. Content-word queries ("testing philosophy", "sustainable pacing") rank best. A meta-framed query ("opinions on testing") that scores below the relevance threshold degrades to any-term keyword matching instead of returning nothing.

${recallUsageSections}

${recallReturnsLead} search_mode is "hybrid" when semantic matching contributed and "fts" when keyword matching alone did, the any-term fallback included; reranked is true when the reranker ran.`
    : `Recall memory entries about a topic — entry-granular keyword retrieval across ALL ${config.memoryDir}/ files and ALL time. Returns the matching dated entries, up to limit, sorted oldest-first, so the evolution of a preference, opinion, or fact reads in order. Matching is stemmed keywords only (semantic matching is off), and phrasing drifts across months, so re-query with synonyms to cover a topic fully (e.g. "pacing", then "recovery", then "sustainable hours"). A multi-word query whose terms never co-occur in one entry degrades to any-term matching instead of returning nothing.

${recallUsageSections}

${recallReturnsLead} In keyword-only mode search_mode is always "fts" and reranked always false.`

  registerTool(
    TOOL_NAMES.VAULT_MEMORY_RECALL,
    {
      title: "Memory Recall",
      description: memoryRecallDescription,
      inputSchema: {
        query: z
          .string()
          .min(1)
          .describe(
            config.embeddingEnabled
              ? "Topic to recall, in natural language."
              : "Topic to recall — use specific keywords.",
          ),
        file: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Restrict to one memory file, name without .md (e.g. "Opinions"), in its exact letter case. Omit for cross-file recall — the default and usual choice.',
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .default(50)
          .describe("Cap on returned entries (default 50)."),
      },
    },
    async ({ query, file, limit }, reqLogger) => {
      reqLogger.info("tool_call", {
        query,
        ...(file ? { file } : {}),
        limit,
      })
      return safeHandler(
        reqLogger,
        () => search.memoryRecall({ query, file, limit }, reqLogger),
        (recallResult) => {
          reqLogger.info("tool_result", {
            resultCount: recallResult.entries.length,
            total: recallResult.total,
            truncated: recallResult.truncated,
            searchMode: recallResult.search_mode,
            reranked: recallResult.reranked,
          })
          return JSON.stringify(recallResult)
        },
      )
    },
  )

  const updateMemoryReuseNamesSentence = listMemoryFilesEnabled
    ? "Call vault_list_memory_files first and reuse existing file and section names so entries stay grouped."
    : "Reuse existing file and section names so entries stay grouped."
  const updateMemoryAlternativesLine = formatServedSentencesLine([
    whenToolEnabledText(
      "vault_write_note",
      "Prefer vault_write_note for creating non-memory notes.",
    ),
  ])

  const createdFileReplyReplaceStep = isToolEnabled("vault_replace_in_note")
    ? "use vault_replace_in_note to replace"
    : "replace"

  registerTool(
    TOOL_NAMES.VAULT_UPDATE_MEMORY,
    {
      title: "Update Memory",
      description: `Append a dated entry to a section of a memory file in ${config.memoryDir}/. Memory files are append-only by default: when a preference changes, append the new state (newest wins) rather than deleting the old one. A file may declare \`entry-policy: living\` in its properties${whenToolEnabledText("vault_list_memory_files", " (surfaced by vault_list_memory_files)")} — a current-state file where pruning expired entries${whenToolEnabledText("vault_delete_memory", " with vault_delete_memory")} is expected maintenance.

Example: vault_update_memory({ file: "Opinions", section: "Code patterns (newest first)", entry: "Prefer immutable data structures" })
Example: vault_update_memory({ file: "Routines", section: "Daily/weekly rhythm (newest first)", entry: "Gym Mon/Wed at 6am", options: { date: "2026-10-01", position: "bottom" } }) — a backdated entry placed below the existing ones

When to use: Recording a new preference, principle, opinion, or fact about the user. ${updateMemoryReuseNamesSentence}${updateMemoryAlternativesLine}

Parameters:
- options.date only sets the bullet's date; placement follows options.position, never the date.

Behavior:
- An exact duplicate (same date + text in the same section) is a no-op, so retrying a timed-out call is safe.
- A missing file or section is created automatically.

Obsidian syntax: Entry text is Obsidian Flavored Markdown. Watch for: #word = tag, [[ = wikilink. Escape with \\# or backticks when unintentional.

Errors:
- entry or section must be a single line — the message names the fix.
- date must be a real ISO calendar date — pass options.date as an existing calendar date in bare YYYY-MM-DD form, not a timestamp.
- entry or section contains a control character — remove the character the message names.
${MEMORY_FILE_NAME_ERROR_ENTRY}
- section names an existing section whose H2 lacks its ending — ${addMissingSuffixRemedy}.
- section is nearly identical to an existing one — use the existing heading or a clearly different name.
${INSIDE_CODE_BLOCK_ERROR_ENTRY}
${memoryFileReadErrorEntry}
${MEMORY_FILE_IS_FOLDER_ERROR_ENTRY}
${FILESYSTEM_ERROR_ENTRY}${writeLimitErrorEntry}
${MEMORY_FOLDER_ERROR_ENTRY}
${MEMORY_OPENING_BLOCK_ERROR_ENTRY}

Returns: "Added entry to ${config.memoryDir}/<file>.md → ## <section>", plus a note to fill in the placeholder scope callout when the file is new; an exact duplicate returns "Entry already exists in ${config.memoryDir}/<file>.md → ## <section> — nothing was written."`,
      inputSchema: {
        file: z
          .string()
          .min(1)
          .describe('Memory file name without .md (e.g. "Principles"). Use the exact letter case.'),
        section: z
          .string()
          .min(1)
          .describe(
            `H2 section heading (e.g. "Decision heuristics (newest first)"). ${SECTION_NAME_MATCHING_TEXT}`,
          ),
        entry: z
          .string()
          .min(1)
          .describe(
            'Raw entry text — a single line, without the "- **YYYY-MM-DD**: " prefix, which the server prepends.',
          ),
        options: createStrictInputObject({
          date: z
            .string()
            .min(1)
            .optional()
            .describe("ISO YYYY-MM-DD date (defaults to today in the server's timezone)"),
          position: z
            .enum(["top", "bottom"])
            .optional()
            .default("top")
            .describe('Insert position (default "top" = newest first)'),
        })
          .optional()
          .describe("Optional date and position overrides"),
      },
    },
    async ({ file, section, entry, options }, reqLogger) => {
      reqLogger.info("tool_call", { file, section })
      return safeHandler(
        reqLogger,
        () => {
          return memoryStore.updateMemory(
            {
              vaultPath,
              file,
              section,
              entry,
              date: options?.date,
              position: options?.position,
            },
            reqLogger,
          )
        },
        (outcome) => {
          reqLogger.info("tool_result", { outcome })
          const confirmation = `Added entry to ${config.memoryDir}/${file}.md → ## ${section}`

          switch (outcome) {
            case "unchanged":
              return `Entry already exists in ${config.memoryDir}/${file}.md → ## ${section} — nothing was written.`
            case "created-file": {
              // Nudge the caller to author the scope callout the new file was
              // seeded with, so the file self-documents what belongs in it.
              const scopeCalloutNudge = `Created a new memory file with a placeholder scope callout — ${createdFileReplyReplaceStep} its "(describe what belongs in this file — and what doesn't)" placeholder with what the file contains, so other agents know what it is for.`
              // The folder's name is left out, because it is a server setting
              // (MEMORY_DIR) the caller can't change.
              const advisories = describeNewNameLimits({ addedPath: `${file}.md` })
              return appendSentences(confirmation, [scopeCalloutNudge, ...advisories])
            }
            case "created-section":
            case "appended":
              return confirmation
          }
        },
      )
    },
  )

  const entryNotFoundRemedy = isToolEnabled("vault_get_memory")
    ? "verify the exact text with vault_get_memory(file, section)"
    : "check entry's letter case and spacing"
  const entryLinesRemovalMethod = isToolEnabled("vault_replace_in_note")
    ? "vault_replace_in_note"
    : "a manual edit"

  // A PROTECTED_PATHS override replaces the default list and may leave out the
  // memory folder; vault_delete_note's own text lists the override folders, so
  // this tool names protected paths only without an override
  const deleteNoteProtectedPathsClause = config.protectedPathsOverride
    ? ""
    : `; it refuses protected paths, ${config.memoryDir}/ among them`
  const deleteMemoryAlternativesLine = formatServedSentencesLine([
    whenToolEnabledText(
      "vault_delete_note",
      `Prefer vault_delete_note for deleting whole notes${deleteNoteProtectedPathsClause}.`,
    ),
  ])

  registerTool(
    TOOL_NAMES.VAULT_DELETE_MEMORY,
    {
      title: "Delete Memory Entry",
      description: `Delete a single dated entry from a memory file in ${config.memoryDir}/.

Example: vault_delete_memory({ file: "Opinions", section: "Tools and workflows (newest first)", date: "2026-05-01", entry: "Prefer X over Y" })
Example: vault_delete_memory({ file: "Routines", section: "Daily/weekly rhythm (newest first)", date: "2026-03-10", entry: "Gym Tue/Thu at 7am" }) — prune an expired entry from an entry-policy: living file

When to use: Removing an entry that was wrong when it was written. Memory files are append-only by default, so do NOT delete to reflect a change: append the new state${whenToolEnabledText("vault_update_memory", " via vault_update_memory")} instead. The exception is a file whose properties declare \`entry-policy: living\`${whenToolEnabledText("vault_list_memory_files", " (check via vault_list_memory_files)")} — a current-state file where deleting an expired entry is the intended maintenance.${whenToolEnabledText("vault_get_memory", " Call vault_get_memory(file, section) first to see exact entry text for matching.")}${deleteMemoryAlternativesLine}

Parameters:
- date + entry match one bullet's first line in the section; the delete also removes its continuation lines.

Errors:
- memory file not found — ${memoryFileNotFoundRemedy}.
${MEMORY_FILE_NAME_ERROR_ENTRY}
- date must be YYYY-MM-DD — pass the entry's date exactly as the file shows it, zero-padded.
${sectionNotFoundErrorEntry}
- no entry matching — ${entryNotFoundRemedy}.
- ambiguous, N entries match — remove the extra copy with ${whenToolEnabledText("vault_delete_span", "vault_delete_span (first_match: true) or ")}a manual edit, then retry.
- code or a comment in the entry holds another entry or section — close an open code block where its code ends, at its opening fence's indent, and retry; otherwise remove only the entry's lines with ${entryLinesRemovalMethod}.
- refusing memory write, would shrink content — the delete would remove more than half the file; ${whenToolEnabledText("vault_get_memory", "re-read it with vault_get_memory, and ")}remove an entry that really is that large with ${whenToolEnabledText("vault_delete_span", "vault_delete_span or ")}a manual edit.
${memoryFileReadErrorEntry}
${FILESYSTEM_ERROR_ENTRY}${writeLimitErrorEntry}
${MEMORY_OPENING_BLOCK_ERROR_ENTRY}

Returns: "Deleted entry from ${config.memoryDir}/<file>.md → ## <section>".`,
      inputSchema: {
        file: z
          .string()
          .min(1)
          .describe('Memory file name without .md (e.g. "Principles"). Use the exact letter case.'),
        section: z
          .string()
          .min(1)
          .describe(`H2 section heading containing the entry. ${SECTION_NAME_MATCHING_TEXT}`),
        date: z.string().min(1).describe('ISO YYYY-MM-DD date of the entry (e.g. "2026-05-01").'),
        entry: z
          .string()
          .min(1)
          .describe('Exact entry text, without the "- **YYYY-MM-DD**: " prefix or bullet.'),
      },
    },
    async ({ file, section, date, entry }, reqLogger) => {
      reqLogger.info("tool_call", { file, section, date })
      return safeHandler(
        reqLogger,
        () => {
          return memoryStore.deleteMemory({ vaultPath, file, section, date, entry }, reqLogger)
        },
        () => {
          reqLogger.info("tool_result", { outcome: "entry_deleted" })
          return `Deleted entry from ${config.memoryDir}/${file}.md → ## ${section}`
        },
      )
    },
  )
}
