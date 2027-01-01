/** daily-review prompt — review a day's daily note and reconcile activity.
 *
 *  Daily notes are the journaling surface of the daily rhythm and they feed
 *  the append-with-dates memory loop — so this prompt closes by inviting
 *  durable facts up into the memory layer. Task data (due/overdue, scheduled,
 *  in-note) is surfaced from the task index so the agent sees structured
 *  results instead of hand-parsing checkboxes. */

import { dirname } from "node:path"
import { DateTime } from "luxon"
import { z } from "zod"
import {
  STRICT_ISO_DATE_RE,
  describeNonCalendarDate,
  getDailyNote,
  readDailyNotesConfig,
} from "../../vault-operations/daily-notes.js"
import type { DailyNoteResult } from "../../vault-operations/daily-notes.js"
import { isFolderWritable } from "../../vault-operations/writable-folders.js"
import { toCanonicalVaultPath } from "../../obsidian-markdown/vault-paths.js"
import { describeErrorForLog } from "../../../utils/describe-error.js"
import type { OutgoingLinkEntry, TaskEntry } from "../../search/search-index.js"
import {
  type PromptRegistrationContext,
  describeErrorForPromptFallback,
  textResult,
  formatNoteLine,
  wrapWithDataMarkers,
  exceedsCharCap,
  maxCharsArg,
  trackedPromptHandler,
} from "./prompt-helpers.js"

const PROMPT_NAMES = {
  DAILY_REVIEW: "daily-review",
} as const
export { PROMPT_NAMES as DAILY_REVIEW_PROMPT_NAMES }

/** What decides which writes a review step may suggest. */
type WriteSuggestionContext = Pick<
  PromptRegistrationContext,
  "config" | "isToolEnabled" | "formatEnabledToolList"
>

const DAILY_RECENT_LIMIT = 10
const DAILY_TASK_LIMIT = 20

/** A link to a daily note not created yet resolves to that note once it
 *  exists, so it is not a broken link. */
const isBrokenLink = (link: OutgoingLinkEntry): boolean => {
  return !link.exists && !link.daily_note_forward_ref
}

/** Formats a single outgoing link as a bullet, flagging broken targets. */
const formatOutgoingLink = (link: OutgoingLinkEntry): string => {
  if (link.daily_note_forward_ref) return `- ${link.path} (daily note not created yet)`
  if (isBrokenLink(link)) return `- ${link.path} (**broken** — target does not exist)`

  const titleSuffix = link.title ? ` — ${link.title}` : ""
  return `- ${link.path}${titleSuffix}`
}

/** Which writes to the day's note can succeed.
 *  - WRITABLE_FOLDERS leaves both tools served, so a served tool can still
 *    refuse the note.
 *  - A missing note has to be created before anything can be added to it. */
const getDailyNoteWriteAccess = (params: {
  dailyNote: DailyNoteResult
  context: WriteSuggestionContext
}): { canCreateDailyNote: boolean; canPatchDailyNote: boolean } => {
  const { dailyNote, context } = params
  const { config, isToolEnabled } = context
  const folderWritable = isFolderWritable({
    // A daily note format can hold "//" or "..", which a write resolves first
    folder: dirname(toCanonicalVaultPath(dailyNote.path)),
    writableFolders: config.writableFolders,
  })
  const canCreateDailyNote = folderWritable && isToolEnabled("vault_write_note")
  const noteCanExist = dailyNote.exists || canCreateDailyNote
  return {
    canCreateDailyNote,
    canPatchDailyNote: folderWritable && noteCanExist && isToolEnabled("vault_patch_note"),
  }
}

/** The review's first line: the note under review, or how to create the
 *  missing one. */
const formatDailyNoteLine = (params: {
  dailyNote: DailyNoteResult
  canCreateDailyNote: boolean
}): string => {
  const { dailyNote, canCreateDailyNote } = params

  if (dailyNote.exists) return `Daily note: \`${dailyNote.path}\``

  const missingNoteSentence = `No daily note found at \`${dailyNote.path}\`.`

  if (!canCreateDailyNote) return missingNoteSentence

  const templateClause = dailyNote.template ? `, from the template \`${dailyNote.template}\`` : ""
  return `${missingNoteSentence} If you'd like one, create it at that path with vault_write_note${templateClause}.`
}

/** Follow-ups go into the daily note when the agent can edit it, and otherwise to
 *  the user. */
const formatFollowUpsStep = (canPatchDailyNote: boolean): string => {
  if (canPatchDailyNote) {
    return "**Capture follow-ups** as concrete next actions; with my OK, append them to the daily note with vault_patch_note."
  }
  return "**Capture follow-ups** as concrete next actions and list them for me to record."
}

const formatMemoryStep = ({ config, isToolEnabled }: WriteSuggestionContext): string => {
  if (!config.memoryEnabled) return ""
  if (isToolEnabled("vault_update_memory")) {
    return `**Surface durable facts** — any preference, decision, or fact worth remembering long-term — and propose saving it to ${config.memoryDir}/ memory via vault_update_memory (append-with-dates, newest-first). Confirm before writing.`
  }
  return "**Surface durable facts** — any preference, decision, or fact worth remembering long-term — and tell me so I can record them."
}

/** How a task gets changed: with a served tool, or by the user. The tasks come
 *  from the whole vault, so with a write limit the tools refuse some of them. */
const formatTaskUpdateDirective = ({
  config,
  isToolEnabled,
  formatEnabledToolList,
}: WriteSuggestionContext): string => {
  const rescheduleTools = formatEnabledToolList(["vault_patch_note", "vault_replace_in_note"])
  const taskWriteLimitSentence = config.writableFolders
    ? " You can change only the tasks in folders where writes are allowed; flag the others so I can change them in Obsidian."
    : ""

  if (isToolEnabled("vault_update_task")) {
    return `Update status, priority, or dates with vault_update_task.${taskWriteLimitSentence}`
  }
  if (rescheduleTools) {
    return `Reschedule by editing the date with ${rescheduleTools}.${taskWriteLimitSentence}`
  }
  return "Flag what needs updating so I can change it in Obsidian."
}

/** The numbered steps of the review. A step suggests a write only when the agent
 *  can make it, and otherwise asks for the answer in the conversation. */
const describeReviewSteps = (params: {
  dailyNoteExists: boolean
  canPatchDailyNote: boolean
  hasTaskData: boolean
  context: WriteSuggestionContext
}): string => {
  const { dailyNoteExists, canPatchDailyNote, hasTaskData, context } = params
  const reviewTasksStep = `**Review tasks** — check the task summaries above. Are any blocked or need rescheduling? ${formatTaskUpdateDirective(context)}`
  const scanForTasksStep = dailyNoteExists
    ? "**Scan for tasks** — no structured tasks surfaced for this date. Look for informal action items or commitments in the daily note."
    : ""
  const noteContextSteps = dailyNoteExists
    ? [
        "**Follow the links** — read linked notes (see outgoing links above) for full context on what was referenced today.",
        "**Pattern recognition** — look for recurring themes, repeated tasks, or persistent concerns across this note and recent activity.",
      ]
    : []

  return [
    "**Reconcile the day** — what got done, what's still open, what changed — cross-referencing the notes and links above.",
    formatFollowUpsStep(canPatchDailyNote),
    formatMemoryStep(context),
    hasTaskData ? reviewTasksStep : scanForTasksStep,
    ...noteContextSteps,
  ]
    .filter(Boolean)
    .map((step, index) => `${index + 1}. ${step}`)
    .join("\n")
}

/** Assembles the outgoing links section with a broken-link summary. */
const formatOutgoingLinksSection = (
  noteExists: boolean,
  outgoingLinks: readonly OutgoingLinkEntry[],
  brokenLinks: readonly OutgoingLinkEntry[],
): string => {
  if (!noteExists) return "_Daily note does not exist — no link analysis available._"
  if (outgoingLinks.length === 0) return "No outgoing links in this daily note."

  const linkLines = outgoingLinks.map(formatOutgoingLink).join("\n")

  if (brokenLinks.length === 0) return linkLines

  const brokenCount = brokenLinks.length
  const brokenSummary =
    brokenCount === 1
      ? "1 broken link — the target note does not exist yet."
      : `${brokenCount} broken links — the target notes do not exist yet.`
  return `${linkLines}\n\n${brokenSummary}`
}

/** Assembles the backlinks section. */
const formatBacklinksSection = (
  noteExists: boolean,
  backlinks: ReadonlyArray<{ path: string; title: string }>,
): string => {
  if (!noteExists) return "_Daily note does not exist — no link analysis available._"
  if (backlinks.length === 0) return "No other notes link to this daily note."
  return backlinks.map(formatNoteLine).join("\n")
}

/** Formats a task entry as a prompt-friendly bullet with location and metadata. */
const formatTaskForPrompt = (task: TaskEntry, includePath: boolean): string => {
  const checkbox = `[${task.status_char}]`
  const locationParts = [includePath ? `\`${task.path}\`` : null, task.heading].filter(Boolean)
  const locationSuffix = locationParts.length > 0 ? ` — ${locationParts.join(" → ")}` : ""
  const metadataParts = [
    task.due ? `due: ${task.due}` : null,
    task.priority ? `priority: ${task.priority}` : null,
    task.scheduled ? `scheduled: ${task.scheduled}` : null,
  ].filter(Boolean)
  const metadataSuffix = metadataParts.length > 0 ? ` [${metadataParts.join(", ")}]` : ""
  return `- ${checkbox} ${task.description}${locationSuffix}${metadataSuffix}`
}

/** Assembles the modified-notes section. The query fetches one note past
 *  DAILY_RECENT_LIMIT, so a longer list means more notes changed that day than
 *  the section shows. */
const formatModifiedNotesSection = (
  modifiedNotes: ReadonlyArray<{ path: string; title: string }>,
  date: string,
): string => {
  if (modifiedNotes.length === 0) return `No notes were modified on ${date}.`

  const noteLines = modifiedNotes.slice(0, DAILY_RECENT_LIMIT).map(formatNoteLine).join("\n")

  if (modifiedNotes.length <= DAILY_RECENT_LIMIT) return noteLines
  return `${noteLines}\n\n_Showing the ${DAILY_RECENT_LIMIT} most recently modified; more notes changed on ${date}._`
}

/** Assembles a task section with an overflow hint when results are capped.
 *  overflowToolHint is keyed on availability so the hint never names a tool
 *  the server doesn't serve. */
const formatTasksSection = ({
  tasks,
  total,
  emptyMessage,
  includePath,
  overflowToolHint,
}: {
  tasks: readonly TaskEntry[]
  total: number
  emptyMessage: string
  includePath: boolean
  overflowToolHint: string
}): string => {
  if (tasks.length === 0) return emptyMessage
  const lines = tasks.map((task) => formatTaskForPrompt(task, includePath)).join("\n")
  const overflowHint =
    total > tasks.length ? `\n\n_Showing ${tasks.length} of ${total}.${overflowToolHint}_` : ""
  return `${lines}${overflowHint}`
}

export const registerDailyReviewPrompt = ({
  server,
  vaultPath,
  search,
  logger: parentLogger,
  config,
  isToolEnabled,
  whenToolEnabledText,
  formatEnabledToolList,
}: PromptRegistrationContext): void => {
  server.registerPrompt(
    PROMPT_NAMES.DAILY_REVIEW,
    {
      title: "Daily review & reconciliation",
      description: config.memoryEnabled
        ? `Reconcile a day — daily note, vault-wide task status (due/overdue, scheduled), modified notes, and links — surface what happened, what's open, and durable facts worth saving to ${config.memoryDir}/ memory.`
        : `Reconcile a day — daily note, vault-wide task status (due/overdue, scheduled), modified notes, and links — surface what happened, what's open, and what needs follow-up.`,
      argsSchema: z.object({
        date: z
          .string()
          .regex(STRICT_ISO_DATE_RE, "use YYYY-MM-DD")
          .optional()
          .describe("Day to review in YYYY-MM-DD format (defaults to today)"),
        max_chars: maxCharsArg,
      }),
    },
    trackedPromptHandler(search, async (args, requestContext) => {
      const reqLogger = parentLogger.child({
        requestId: requestContext.mcpReq.id,
        prompt: PROMPT_NAMES.DAILY_REVIEW,
      })
      reqLogger.info("prompt_call", {
        date: args.date,
        maxChars: args.max_chars,
      })
      const maxChars = args.max_chars ? Number(args.max_chars) : undefined

      try {
        // Resolve the date once so all queries target the same calendar day,
        // even around midnight.
        const resolvedDate = args.date ?? DateTime.now().toISODate()

        if (!resolvedDate) {
          return textResult(
            "Could not determine today's date. Pass an explicit date in YYYY-MM-DD format.",
          )
        }

        // Tomorrow is the exclusive upper bound: due < tomorrow captures
        // both due-today and overdue tasks in a single query.
        const tomorrow = DateTime.fromISO(resolvedDate).plus({ days: 1 }).toISODate()

        // The argument's regex admits a well-formed day that does not exist,
        // such as a February 30, which Luxon reads as invalid. Bad client
        // input → warn.
        if (!tomorrow) {
          reqLogger.warn("prompt_bad_argument", { argument: "date", value: resolvedDate })
          return textResult(describeNonCalendarDate(resolvedDate))
        }

        // Resolved once so the note path and the link classification below
        // see the same settings.
        const dailyNotesConfig = await readDailyNotesConfig(
          {
            vaultPath,
            envSettings: { folder: config.dailyNotesFolder, format: config.dailyNotesFormat },
          },
          reqLogger,
        )
        const dailyNote = await getDailyNote(
          {
            vaultPath,
            date: resolvedDate,
            settings: { source: "resolved", config: dailyNotesConfig },
          },
          reqLogger,
        )
        // One note past the cap tells the review whether it lists every note
        // modified that day
        const modifiedOnDate = search.modifiedOnDate(
          { date: resolvedDate, limit: DAILY_RECENT_LIMIT + 1 },
          reqLogger,
        )
        const outgoingLinks = dailyNote.exists
          ? search.getOutgoingLinks(
              {
                path: dailyNote.path,
                dailyNotesFolder: dailyNotesConfig.dedicatedFolder,
                dailyNotesFormat: dailyNotesConfig.format,
              },
              reqLogger,
            )
          : []
        const backlinks = dailyNote.exists
          ? search.getBacklinks({ path: dailyNote.path }, reqLogger)
          : []

        // Task queries — vault-wide due/scheduled + daily-note-scoped
        const dueOrOverdue = search.listTasks(
          {
            due: { before: tomorrow },
            status: "not_done",
            sortBy: "due",
            limit: DAILY_TASK_LIMIT,
          },
          reqLogger,
        )
        const scheduledToday = search.listTasks(
          {
            scheduled: { on: resolvedDate },
            status: "not_done",
            sortBy: "scheduled",
            limit: DAILY_TASK_LIMIT,
          },
          reqLogger,
        )
        // note_mtime is constant within a single note, so the line-number
        // tiebreaker governs — tasks render in document order.
        const dailyNoteTasks = dailyNote.exists
          ? search.listTasks(
              {
                path: dailyNote.path,
                status: "all",
                sortBy: "note_mtime",
                limit: DAILY_TASK_LIMIT,
              },
              reqLogger,
            )
          : { total: 0, tasks: [] }

        const trimmedDaily = dailyNote.content?.trim() ?? ""
        const truncated = exceedsCharCap(trimmedDaily, maxChars)
        const cappedDailyContent = wrapWithDataMarkers({
          content: trimmedDaily,
          markerAttributes: {
            source: dailyNote.path,
            type: "daily-note",
            date: resolvedDate,
          },
          maxChars,
          truncationToolName: isToolEnabled("vault_get_daily_note")
            ? "vault_get_daily_note"
            : undefined,
        })
        const describeDailySection = (): string => {
          if (!dailyNote.exists) return `_No daily note exists at \`${dailyNote.path}\` yet._`
          if (trimmedDaily.length === 0) {
            return `_The daily note at \`${dailyNote.path}\` is empty._`
          }
          return cappedDailyContent
        }
        const dailySection = describeDailySection()

        const brokenLinks = outgoingLinks.filter(isBrokenLink)
        const outgoingSection = formatOutgoingLinksSection(
          dailyNote.exists,
          outgoingLinks,
          brokenLinks,
        )
        const backlinksSection = formatBacklinksSection(dailyNote.exists, backlinks)
        const modifiedSection = formatModifiedNotesSection(modifiedOnDate, resolvedDate)

        const taskOverflowHint = whenToolEnabledText(
          "vault_list_tasks",
          " Use vault_list_tasks for the full list.",
        )
        const dueSection = formatTasksSection({
          tasks: dueOrOverdue.tasks,
          total: dueOrOverdue.total,
          emptyMessage: `No tasks are due on ${resolvedDate} or overdue.`,
          includePath: true,
          overflowToolHint: taskOverflowHint,
        })
        const scheduledSection = formatTasksSection({
          tasks: scheduledToday.tasks,
          total: scheduledToday.total,
          emptyMessage: `No tasks scheduled for ${resolvedDate}.`,
          includePath: true,
          overflowToolHint: taskOverflowHint,
        })
        const dailyTasksSection = dailyNote.exists
          ? formatTasksSection({
              tasks: dailyNoteTasks.tasks,
              total: dailyNoteTasks.total,
              emptyMessage: "No checkbox tasks in this daily note.",
              includePath: false,
              overflowToolHint: taskOverflowHint,
            })
          : null

        const hasTaskData =
          dueOrOverdue.tasks.length > 0 ||
          scheduledToday.tasks.length > 0 ||
          dailyNoteTasks.tasks.length > 0
        const writeSuggestionContext = { config, isToolEnabled, formatEnabledToolList }
        const { canCreateDailyNote, canPatchDailyNote } = getDailyNoteWriteAccess({
          dailyNote,
          context: writeSuggestionContext,
        })
        const reviewSection = describeReviewSteps({
          dailyNoteExists: dailyNote.exists,
          canPatchDailyNote,
          hasTaskData,
          context: writeSuggestionContext,
        })

        const dailyReview = [
          "# Daily review",
          "",
          formatDailyNoteLine({ dailyNote, canCreateDailyNote }),
          "",
          "## Daily note",
          "",
          dailySection,
          "",
          "## Outgoing links",
          "",
          outgoingSection,
          "",
          "## Backlinks",
          "",
          backlinksSection,
          "",
          `## Notes modified on ${resolvedDate}`,
          "",
          modifiedSection,
          "",
          `## Tasks due on ${resolvedDate} or overdue`,
          "",
          dueSection,
          "",
          `## Tasks scheduled for ${resolvedDate}`,
          "",
          scheduledSection,
          ...(dailyTasksSection !== null
            ? ["", "## Tasks in the daily note", "", dailyTasksSection]
            : []),
          "",
          "## How to review",
          "",
          reviewSection,
        ].join("\n")
        reqLogger.info("prompt_result", {
          outcome: dailyNote.exists ? "ok" : "no_note",
          chars: dailyReview.length,
          truncated,
          outgoingLinks: outgoingLinks.length,
          brokenLinks: brokenLinks.length,
          backlinks: backlinks.length,
          tasksDueOrOverdue: dueOrOverdue.total,
          tasksScheduled: scheduledToday.total,
          tasksDailyNote: dailyNoteTasks.total,
        })
        return textResult(dailyReview)
      } catch (error) {
        // The date checks above return bad input early, so a failure caught
        // here is the server's own and logs at error, not warn. 9999-12-31 is
        // the exception: it passes those checks, but the task filter refuses
        // the day after it
        reqLogger.error("prompt_error", describeErrorForLog(error))
        const clientMessage = describeErrorForPromptFallback({ error, vaultPath })
        const dailyFallbackHint = whenToolEnabledText(
          "vault_get_daily_note",
          " Try vault_get_daily_note to fetch the note directly.",
        )
        return textResult(
          `Could not assemble the daily review (${clientMessage}).${dailyFallbackHint}`,
        )
      }
    }),
  )
}
