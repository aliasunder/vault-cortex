/** Task mutations — create a task line, or edit one in place (fields,
 *  block_id, checklist sub-items, heading placement). Every operation is a
 *  single atomic read-modify-write under an exclusive file lock. */

import { DateTime } from "luxon"
import {
  findBodyStartLine,
  findJoinedBodyStartLine,
  joinNoteKeepingBlock,
  parseNoteSkippingUnreadableBlock,
  splitNoteKeepingBlock,
} from "../obsidian-markdown/frontmatter.js"
import { resolveSafePath, atomicWriteFile, readExistingNote } from "./vault-filesystem.js"
import { assertPathHasExtension } from "../../utils/assert-path-has-extension.js"
import { classifyIsoDate } from "../../utils/classify-iso-date.js"
import { withExclusiveFileLock } from "../../utils/file-write-lock.js"
import {
  findEndBeforeTrailingComment,
  formatHeadingList,
  parseHeadings,
  type HeadingInfo,
} from "../obsidian-markdown/headings.js"
import {
  advanceLineState,
  findLineKinds,
  findListItemTextStart,
  INITIAL_LINE_STATE,
  OWN_BLOCK_INDENT,
  splitIntoLines,
  type LineState,
} from "../obsidian-markdown/lines.js"
import { tasks } from "../obsidian-markdown/tasks.js"
import type {
  TaskStatus,
  TaskPriority,
  DateFieldKey,
  ParsedTask,
  SubmittedTaskFields,
  TaskRoundTripDivergence,
} from "../obsidian-markdown/tasks.js"
import {
  parseRecurrenceRule,
  nextOccurrenceDates,
  type NextOccurrenceDates,
} from "../obsidian-markdown/recurrence.js"
import {
  readTaskFormatConfig,
  type TaskFormatConfig,
  type StatusClassification,
} from "./task-format-config.js"
import type { Logger } from "../../logger.js"

// ── Types ───────────────────────────────────────────────────────

type CreateTaskParams = {
  vaultPath: string
  path: string
  /** The status registry the task index classifies with, so a write never
   *  places or types a checkbox differently than a listing reads it. The
   *  plugin file's registry is ignored on writes; its format and date
   *  toggles are read live. */
  statusRegistry: ReadonlyMap<string, StatusClassification>
  description: string
  /** Required, except on a sub-task on a Kanban board, which must not carry one. */
  blockId?: string | undefined
  heading?: string | undefined
  parentBlockId?: string | undefined
  parentLine?: number | undefined
  position?: "top" | "bottom" | number | undefined
  priority?: TaskPriority | undefined
  recurrence?: string | undefined
  onCompletion?: string | undefined
  due?: string | undefined
  scheduled?: string | undefined
  start?: string | undefined
  taskId?: string | undefined
  dependsOn?: string[] | undefined
  subtasks?: string[] | undefined
  format?: "emoji" | "dataview" | undefined
}

/** Where a checklist item written by this call landed — the handle for a
 *  follow-up update, since checklist items carry no block id. */
type SubtaskPosition = {
  line: number
  description: string
}

type CreateTaskResult = {
  path: string
  line: number
  description: string
  block_id?: string | undefined
  heading?: string | undefined
  subtasks?: SubtaskPosition[] | undefined
  changes: string[]
  /** Round-trip warnings — present only when the written line parses back
   *  differently than the call submitted (description text read as fields).
   *  The write itself succeeded; these are informational. */
  advisories?: string[] | undefined
}

type UpdateTaskParams = {
  vaultPath: string
  path: string
  /** See CreateTaskParams.statusRegistry. */
  statusRegistry: ReadonlyMap<string, StatusClassification>
  blockId?: string | undefined
  line?: number | undefined
  /** The task's description as the caller last read it. A precondition, not
   *  a change: the update is refused before any write when the located task's
   *  parsed description differs. */
  expectedDescription?: string | undefined
  status?: TaskStatus | undefined
  priority?: TaskPriority | null | undefined
  recurrence?: string | null | undefined
  onCompletion?: string | null | undefined
  heading?: string | undefined
  position?: "top" | "bottom" | number | undefined
  description?: string | undefined
  due?: string | null | undefined
  scheduled?: string | null | undefined
  start?: string | null | undefined
  created?: string | null | undefined
  taskId?: string | null | undefined
  dependsOn?: string[] | null | undefined
  addSubtasks?: string[] | undefined
  /** A new id for the line, or null to remove its id. */
  assignBlockId?: string | null | undefined
  /** The id to give the next occurrence that completing a recurring task
   *  creates. Refused unless the update creates one, and for an id the note
   *  already holds. */
  nextBlockId?: string | undefined
  format?: "emoji" | "dataview" | undefined
}

/** The spawned next occurrence of a completed recurring task. It carries a
 *  block id only when the update named one with nextBlockId; otherwise `line`
 *  is its only handle. Date fields are present only when the occurrence has
 *  them. */
type NextOccurrencePosition = {
  line: number
  description: string
  block_id?: string | undefined
  due?: string | undefined
  scheduled?: string | undefined
  start?: string | undefined
}

type UpdateTaskResult = {
  path: string
  line: number
  description: string
  block_id?: string | undefined
  heading?: string | undefined
  subtasks?: SubtaskPosition[] | undefined
  next_occurrence?: NextOccurrencePosition | undefined
  changes: string[]
  advisories?: string[] | undefined
  /** The onCompletion action that was applied (e.g. "delete"). Present only
   *  when a task with 🏁/[onCompletion::] was transitioned to done. */
  on_completion_applied?: string | undefined
}

const ABSENT_VALUE = "(none)"

/** One grammar for every `changes` entry: `field: before → after`, with
 *  "(none)" standing in for an absent value on either side. */
const formatChange = ({
  field,
  before,
  after,
}: {
  field: string
  before: string | number | null | undefined
  after: string | number | null | undefined
}): string => {
  return `${field}: ${before ?? ABSENT_VALUE} → ${after ?? ABSENT_VALUE}`
}

/** Joins a dependency list for a `changes` entry; an empty list is absent. */
const formatDependsOnForChange = (
  dependsOn: readonly string[] | null | undefined,
): string | null => {
  if (!dependsOn || dependsOn.length === 0) return null
  return dependsOn.join(",")
}

/** Quoted value for an advisory sentence; "(none)" for an absent value. */
const displayRoundTripValue = (value: string | null): string => {
  return value === null ? ABSENT_VALUE : `"${value}"`
}

/** The clause describing how a written description parses back.
 *  `storedTextNoun` is the subject phrase spliced into the sentence
 *  ("the stored description" / "its stored text"). */
const parsedDescriptionClause = ({
  storedValue,
  consumedTail,
  storedTextNoun,
}: {
  storedValue: string | null
  consumedTail: string | undefined
  storedTextNoun: string
}): string => {
  const parsedReading =
    storedValue === null
      ? `${storedTextNoun} parses back empty`
      : `${storedTextNoun} parses back as "${storedValue}"`
  const consumedNote = consumedTail
    ? ` — the trailing "${consumedTail}" was read as task metadata`
    : ""
  return `${parsedReading}${consumedNote}`
}

/** One advisory sentence per divergence, keyed on where the expectation came
 *  from — a value submitted this call, the line's previous parse, or nothing. */
const describeRoundTripDivergence = (divergence: TaskRoundTripDivergence): string => {
  if (divergence.field === "description") {
    const clause = parsedDescriptionClause({
      storedValue: divergence.storedValue,
      consumedTail: divergence.consumedTail,
      storedTextNoun: "the stored description",
    })
    return `description: the line was written as submitted, but ${clause}`
  }
  const storedDisplay = displayRoundTripValue(divergence.storedValue)

  switch (divergence.expectedSource) {
    case "submitted":
      return `${divergence.field}: submitted ${displayRoundTripValue(divergence.expected)} but the stored line parses back ${storedDisplay}`
    case "prior":
      return `${divergence.field}: previously ${displayRoundTripValue(divergence.expected)}, but the stored line now parses back ${storedDisplay} — this call's edits changed what the line parses as this field`
    case "none":
      return `${divergence.field}: the stored line parses back ${storedDisplay} although nothing set it — description text was read as this field`
  }
}

/** Advisory sentences for a written task line; empty when the line parses
 *  back exactly as the call's inputs say it should. */
const roundTripAdvisories = ({
  taskLine,
  priorTaskLine,
  submitted,
}: {
  taskLine: string
  priorTaskLine: string | null
  submitted: SubmittedTaskFields
}): string[] => {
  return tasks
    .diffTaskRoundTrip({ taskLine, priorTaskLine, submitted })
    .map(describeRoundTripDivergence)
}

/** Advisory for one subtask whose description text was consumed as metadata. */
const buildSubtaskAdvisory = (subtaskText: string): string[] => {
  // The written subtask line carries indentation; the diff strips the whole
  // checkbox prefix before parsing, so a bare synthetic line reads the same.
  const divergences = tasks.diffTaskRoundTrip({
    taskLine: `- [ ] ${subtaskText}`,
    priorTaskLine: null,
    submitted: { description: subtaskText },
  })
  const descriptionDivergence = divergences.find((divergence) => divergence.field === "description")

  if (!descriptionDivergence) return []
  const clause = parsedDescriptionClause({
    storedValue: descriptionDivergence.storedValue,
    consumedTail: descriptionDivergence.consumedTail,
    storedTextNoun: "its stored text",
  })
  return [`subtask "${subtaskText}": written as submitted, but ${clause}`]
}

/** Description-only advisories for newly written checklist lines — a
 *  checklist item carries no metadata params, so the only divergence worth
 *  reporting is its text truncating into fields. */
const subtaskRoundTripAdvisories = (subtaskDescriptions: readonly string[]): string[] => {
  return subtaskDescriptions.flatMap(buildSubtaskAdvisory)
}

/** The done/cancelled-date expectations a status change implies — the same
 *  dates updateTaskLineStatus stamps or strips for each target status, so a
 *  stamp never registers as a field appearing from nowhere. */
const statusImpliedDateFields = ({
  status,
  config,
  today,
}: {
  status: TaskStatus | undefined
  config: { setDoneDate: boolean; setCancelledDate: boolean }
  today: string
}): SubmittedTaskFields => {
  if (!status) return {}
  if (status === "done") {
    return {
      doneDate: config.setDoneDate ? today : null,
      cancelledDate: null,
    }
  }
  if (status === "cancelled") {
    return {
      doneDate: null,
      cancelledDate: config.setCancelledDate ? today : null,
    }
  }
  return { doneDate: null, cancelledDate: null }
}

/** 1-based file positions of checklist lines written starting at a body index. */
const subtaskPositionsFrom = ({
  bodyStartLine,
  firstBodyIndex,
  descriptions,
}: {
  bodyStartLine: number
  firstBodyIndex: number
  descriptions: readonly string[]
}): SubtaskPosition[] => {
  return descriptions.map((description, offset) => ({
    // frontmatter lines + body index of the first subtask + offset within
    // the batch + 1 for the file's 1-based line numbering
    line: bodyStartLine + firstBodyIndex + offset + 1,
    description,
  }))
}

// ── Shared constants ────────────────────────────────────────────

/** Matches a whole block id made of one or more ASCII letters, digits and
 *  hyphens (the block-id character class). Checked before an id is written. */
const BLOCK_ID_RE = new RegExp(`^${tasks.BLOCK_ID_CHARACTER_CLASS}+$`)

// ── Internal helpers ────────────────────────────────────────────

/** Resolves a note path for mutation — `.md` extension + vault-root safety.
 *  No I/O: the note is read once, inside the file lock. */
const resolveNotePath = ({ vaultPath, path }: { vaultPath: string; path: string }): string => {
  assertPathHasExtension(path, ".md")
  return resolveSafePath(vaultPath, path)
}

/** Finds the exclusive end of a task's block: the task line and every
 *  deeper-indented line below it, across blank lines. Blank lines at the
 *  block's end are left out. */
const findTaskBlockEnd = (lines: readonly string[], taskLineIndex: number): number => {
  const taskLine = lines[taskLineIndex]

  if (!taskLine) return taskLineIndex + 1

  // Structural indent — blockquote markers stripped, the same measure the
  // parser uses for depth, so a quoted card's block matches its sub-tasks.
  const taskIndent = tasks.getStructuralIndent(taskLine)
  // The first loop walks forward past blank and deeper-indented lines, and
  // the second walks back over trailing blank lines, so the index is mutable.
  let endIndex = taskLineIndex + 1

  while (endIndex < lines.length) {
    const line = lines[endIndex]

    if (line === undefined) break
    if (line.trim() === "") {
      endIndex++
      continue
    }
    const lineIndent = tasks.getStructuralIndent(line)

    if (lineIndent <= taskIndent) break
    endIndex++
  }

  // Trim trailing blank lines from the block
  while (endIndex > taskLineIndex + 1) {
    const prevLine = lines[endIndex - 1]

    if (prevLine?.trim()) break
    endIndex--
  }

  return endIndex
}

/** Matches everything before a line's list marker — blockquote markers and
 *  indentation — the same prefix class the task-line grammar accepts. */
const LIST_ITEM_PREFIX_RE = /^[ \t>]*/u

const readListItemPrefix = (line: string): string => {
  const prefixMatch = LIST_ITEM_PREFIX_RE.exec(line)

  // The pattern also matches an empty prefix, so it matches every line
  if (!prefixMatch) throw new Error("list-item prefix pattern did not match")
  return prefixMatch[0]
}

const countQuoteMarkers = (line: string): number => readListItemPrefix(line).split(">").length - 1

/** Columns a tab counts as when measuring a prefix. A tab reaches at most the
 *  next multiple of four, so this never measures a prefix narrower than
 *  Obsidian reads it. */
const TAB_COLUMNS = 4

const countPrefixColumns = (prefix: string): number => {
  return prefix.replaceAll("\t", " ".repeat(TAB_COLUMNS)).length
}

/** Prefix for a new checklist item under a task: the first existing child's
 *  prefix, or the parent's prefix indented to where the parent's text starts,
 *  which is three spaces under `1. `. Carrying the prefix rather than
 *  a space count keeps a quoted card's children inside the blockquote. A child
 *  in a quote of its own (`  > text`) is passed over, because its prefix would
 *  put the new item in that quote, where it is not the task's child. */
const subtaskIndentUnder = ({
  lines,
  parentLineIndex,
}: {
  lines: readonly string[]
  parentLineIndex: number
}): string => {
  const parentLine = lines[parentLineIndex]

  if (!parentLine) {
    throw new Error(`parent line index ${parentLineIndex} out of bounds`)
  }

  const blockEnd = findTaskBlockEnd(lines, parentLineIndex)
  const parentQuoteDepth = countQuoteMarkers(parentLine)
  // A blank line can sit between the parent and its first child.
  const firstChild = lines.slice(parentLineIndex + 1, blockEnd).find((blockLine) => {
    return blockLine.trim() !== "" && countQuoteMarkers(blockLine) === parentQuoteDepth
  })

  const parentPrefix = readListItemPrefix(parentLine)
  const parentTextStart = findListItemTextStart(parentLine.slice(parentPrefix.length)) ?? 2
  const childPrefix = firstChild ? readListItemPrefix(firstChild) : null

  // Obsidian reads a line OWN_BLOCK_INDENT or more columns past the task's text
  // as code or wrapped text, so a new item at that line's indent is not a task.
  const isChildIndentInItem =
    childPrefix !== null &&
    countPrefixColumns(childPrefix) <
      countPrefixColumns(parentPrefix) + parentTextStart + OWN_BLOCK_INDENT

  if (isChildIndentInItem) return childPrefix

  // A quote marker takes the one space after it, so under `>- [ ] task` the new
  // item needs one more space to start where the task's text does.
  const quoteMarkerSpace = parentPrefix.endsWith(">") ? " " : ""
  return `${parentPrefix}${quoteMarkerSpace}${" ".repeat(parentTextStart)}`
}

/** Where a line written under a task is read as the task's child. An unclosed
 *  `%%` note under the task runs to the end of its block, and a line written
 *  inside it is comment text that neither the task index nor Obsidian lists,
 *  so a retry would write it again. The line goes:
 *  - at the end of the task's block, normally;
 *  - above the comment open there, and above each comment still open above
 *    that one, until the line reads as text;
 *  - at the end of the block, when the task's own text opens the comment and
 *    no line under it is read. */
const insertIndexOutsideOpenComment = ({
  lines,
  taskLineIndex,
  blockEnd,
  indent,
}: {
  lines: readonly string[]
  taskLineIndex: number
  blockEnd: number
  indent: string
}): number => {
  // One pass records, after each line, the line state and the first line of the
  // comment open there.
  const statesAfter: LineState[] = []
  const commentStartsAfter: Array<number | undefined> = []
  // The walk threads the line state and the open comment's first line.
  let state = INITIAL_LINE_STATE
  let commentStart: number | undefined

  for (const [lineIndex, line] of lines.slice(0, blockEnd).entries()) {
    const step = advanceLineState(line, state)
    state = step.state

    // A comment that closes and reopens on one line keeps its first line, so a
    // line written above it splits neither comment.
    if (!state.openComment) commentStart = undefined
    if (state.openComment && !step.continuesComment) commentStart = lineIndex
    statesAfter.push(state)
    commentStartsAfter.push(commentStart)
  }

  // Whether a comment runs on at a line depends on the new line's indent, so
  // each candidate is checked with a task line at that indent.
  const newLine = `${indent}- [ ] task`
  // Each step moves above one comment, so the candidate only goes up.
  let candidate = blockEnd

  while (candidate > taskLineIndex) {
    const stateBefore = statesAfter[candidate - 1] ?? INITIAL_LINE_STATE

    if (!advanceLineState(newLine, stateBefore).continuesComment) return candidate

    const openCommentStart = commentStartsAfter[candidate - 1]

    // A line continues a comment only while one is open, and the pass recorded
    // the first line of every open comment.
    if (openCommentStart === undefined) {
      throw new Error(`no comment start recorded before body line index ${candidate}`)
    }
    candidate = openCommentStart
  }
  return blockEnd
}

/** Skips past a `**Complete**` marker when present — inserting above it
 *  would break done-lane detection on later reads. */
const taskInsertIndexUnderHeading = ({
  lines,
  heading,
}: {
  lines: readonly string[]
  heading: HeadingInfo
}): number => {
  const sectionLines = lines.slice(heading.bodyStartLine, heading.bodyEndLine)
  const firstContentOffset = sectionLines.findIndex((line) => line.trim() !== "")

  if (firstContentOffset === -1) return heading.bodyStartLine

  const startsWithCompleteMarker =
    sectionLines[firstContentOffset]?.trim() === tasks.COMPLETE_MARKER

  if (startsWithCompleteMarker) return heading.bodyStartLine + firstContentOffset + 1
  return heading.bodyStartLine
}

/** Appends after the last non-blank line of the lane's own lines so new tasks
 *  land without trailing blank-line gaps. Falls back to bodyStartLine for an
 *  empty lane. */
const taskAppendIndexUnderHeading = ({
  lines,
  heading,
  laneEndLine,
}: {
  lines: readonly string[]
  heading: HeadingInfo
  /** The line the lane's own lines end before: its first child heading, or
   *  the end of the heading's section. */
  laneEndLine: number
}): number => {
  const laneLines = lines.slice(heading.bodyStartLine, laneEndLine)
  const lastContentOffset = laneLines.findLastIndex((laneLine) => laneLine.trim() !== "")

  if (lastContentOffset === -1) return heading.bodyStartLine
  return heading.bodyStartLine + lastContentOffset + 1
}

/** Extracts the single character between `[` and `]` from a task line. */
const CHECKBOX_CHAR_RE = /\[(.)\]/u

/** True when the line's checkbox character is typed NON_TASK in the Tasks
 *  plugin's status registry — such a line matches the task grammar but is
 *  not a task the index lists. */
const isNonTaskCheckbox = ({
  taskLine,
  statusRegistry,
}: {
  taskLine: string
  statusRegistry: ReadonlyMap<string, StatusClassification>
}): boolean => {
  const statusChar = CHECKBOX_CHAR_RE.exec(taskLine)?.[1]

  if (!statusChar) return false

  return tasks.statusForChar(statusChar, statusRegistry) === "non_task"
}

/** The line of the first heading nested in a heading's section, or undefined
 *  when the section has none. The section ends at the next heading of the
 *  same or a shallower level, so every heading inside it is nested. */
const findFirstChildHeadingStart = ({
  lines,
  heading,
}: {
  lines: readonly string[]
  heading: HeadingInfo
}): number | undefined => {
  const firstChildHeading = parseHeadings(lines).find((childHeading) => {
    return (
      childHeading.startLine >= heading.bodyStartLine &&
      childHeading.startLine < heading.bodyEndLine
    )
  })
  return firstChildHeading?.startLine
}

/** Whether the task index skips one body line as code or comment. Each call
 *  passes over the whole note, so a caller checking many lines calls
 *  findLineKinds once instead. */
const isInsideFenceOrComment = (bodyLines: readonly string[], lineIndex: number): boolean => {
  const lineKind = findLineKinds(bodyLines)[lineIndex]
  return lineKind === "code" || lineKind === "comment"
}

/** A lane's top-level cards, as the line index each starts on, in order, and
 *  the line of the lane's first child heading, if any. Sub-item blocks and
 *  lines the index excludes (fence, comment, NON_TASK) are skipped, and the
 *  cards under a child heading belong to that heading, not this lane. Both
 *  insertion at a position and a card's reported position count these cards,
 *  so the two always agree. */
const findLaneCards = ({
  lines,
  heading,
  updatedTaskLineIndex,
  statusRegistry,
}: {
  lines: readonly string[]
  heading: HeadingInfo
  /** The line of the task this update edits. It counts as a card wherever a move
   *  put it, because the update already found it as a card. A quoted card can
   *  land inside an open comment in the same quote. When the card lands in a
   *  code block, writeEditedTaskNote refuses the save. */
  updatedTaskLineIndex?: number
  statusRegistry: ReadonlyMap<string, StatusClassification>
}): { cardStartIndices: readonly number[]; firstChildStart: number | undefined } => {
  const firstChildStart = findFirstChildHeadingStart({ lines, heading })
  const walkEnd = firstChildStart ?? heading.bodyEndLine
  const lineKinds = findLineKinds(lines)
  const cardStartIndices: number[] = []

  // The walk jumps over each card's sub-item block, so its step varies.
  let walkIndex = heading.bodyStartLine

  while (walkIndex < walkEnd) {
    const line = lines[walkIndex]

    // A plain bullet steps by one line, so a task indented under it counts as
    // a card, just as the index lists that task at depth 0.
    if (!line?.trim() || !tasks.isTaskLine(line)) {
      walkIndex++
      continue
    }
    const canBeCard = walkIndex === updatedTaskLineIndex || lineKinds[walkIndex] === "text"
    const isCard = canBeCard && !isNonTaskCheckbox({ taskLine: line, statusRegistry })

    if (isCard) cardStartIndices.push(walkIndex)
    walkIndex = findTaskBlockEnd(lines, walkIndex)
  }
  return { cardStartIndices, firstChildStart }
}

/** Body-line index for inserting at position N (1-based) among a lane's
 *  top-level cards (see findLaneCards). An N past the last card lands right
 *  after the last card's block, ahead of any other text that ends the lane. */
const headingInsertIndexAtPosition = ({
  lines,
  heading,
  position,
  statusRegistry,
}: {
  lines: readonly string[]
  heading: HeadingInfo
  position: number
  statusRegistry: ReadonlyMap<string, StatusClassification>
}): number => {
  const { cardStartIndices, firstChildStart } = findLaneCards({ lines, heading, statusRegistry })
  const cardStartIndex = cardStartIndices[position - 1]

  if (cardStartIndex !== undefined) return cardStartIndex

  // An overshoot lands after the last card's block when cards exist, before
  // the first child heading when the lane's own level has none, and at the
  // lane's insert slot otherwise.
  const lastCardStart = cardStartIndices.at(-1)

  if (lastCardStart !== undefined) return findTaskBlockEnd(lines, lastCardStart)
  return firstChildStart ?? taskInsertIndexUnderHeading({ lines, heading })
}

/** 1-based position of a task among its lane's top-level cards (see findLaneCards). */
const positionOfTaskInLane = ({
  lines,
  heading,
  taskLineIndex,
  statusRegistry,
}: {
  lines: readonly string[]
  heading: HeadingInfo
  taskLineIndex: number
  statusRegistry: ReadonlyMap<string, StatusClassification>
}): number => {
  const { cardStartIndices } = findLaneCards({
    lines,
    heading,
    updatedTaskLineIndex: taskLineIndex,
    statusRegistry,
  })
  const cardIndex = cardStartIndices.indexOf(taskLineIndex)

  if (cardIndex === -1) {
    throw new Error(
      `task at body line index ${taskLineIndex} not found in the "${heading.text}" section (${cardStartIndices.length} cards scanned)`,
    )
  }
  return cardIndex + 1
}

const headingInsertIndex = ({
  lines,
  heading,
  position,
  statusRegistry,
}: {
  lines: readonly string[]
  heading: HeadingInfo
  position: "top" | "bottom" | number
  statusRegistry: ReadonlyMap<string, StatusClassification>
}): number => {
  if (typeof position === "number") {
    return headingInsertIndexAtPosition({ lines, heading, position, statusRegistry })
  }
  if (position === "top") {
    return taskInsertIndexUnderHeading({ lines, heading })
  }
  // "bottom" — append after the lane's own content, bounded at the first
  // child heading so the card doesn't land inside a nested section.
  const firstChildStart = findFirstChildHeadingStart({ lines, heading })
  return taskAppendIndexUnderHeading({
    lines,
    heading,
    laneEndLine: firstChildStart ?? heading.bodyEndLine,
  })
}

/** Resolves the effective insertion position for a new task under a heading.
 *  The explicit param wins, then the Kanban setting, then "bottom". */
const resolveCreatePosition = ({
  explicitPosition,
  isKanbanBoard,
  bodyLines,
}: {
  explicitPosition: "top" | "bottom" | undefined
  isKanbanBoard: boolean
  bodyLines: readonly string[]
}): "top" | "bottom" => {
  if (explicitPosition) return explicitPosition
  if (isKanbanBoard) {
    const kanbanMethod = tasks.parseKanbanCardInsertionMethod(bodyLines)

    if (kanbanMethod === "prepend") return "top"
  }
  return "bottom"
}

type NewTaskPlacement = {
  /** Body index the new task line is inserted at. */
  insertAt: number
  /** Leading whitespace for the task line ("" for a top-level task). */
  indent: string
  /** The heading the task lands under, if the note has one there. */
  heading: string | undefined
}

/** The error both task write tools raise for a heading they cannot place a
 *  task under. Their tool descriptions list it by its opening words. */
const headingNotFoundError = ({
  heading,
  availableHeadings,
}: {
  heading: string
  availableHeadings: readonly HeadingInfo[]
}): Error => {
  const headingList = formatHeadingList({
    lead: "available",
    labels: availableHeadings.map((headingInfo) => headingInfo.text),
  })
  return new Error(`heading "${heading}" not found; ${headingList}`)
}

/** Where a created task goes:
 *  - under its parent's block, above an unclosed `%%` note that ends it;
 *  - under a named heading;
 *  - at the end of the body, above a trailing `%%` comment block.
 *  Kanban boards require a heading.
 *  Position is silently ignored for parent and no-heading cases. */
const resolveNewTaskPlacement = ({
  bodyLines,
  bodyStartLine,
  headings,
  parentLocator,
  heading,
  isKanbanBoard,
  position,
  statusRegistry,
}: {
  bodyLines: readonly string[]
  bodyStartLine: number
  headings: readonly HeadingInfo[]
  parentLocator: ParentLocator | undefined
  heading: string | undefined
  isKanbanBoard: boolean
  position: "top" | "bottom" | number | undefined
  statusRegistry: ReadonlyMap<string, StatusClassification>
}): NewTaskPlacement => {
  if (parentLocator) {
    const parentLineIndex = findParentLineIndex({
      locator: parentLocator,
      bodyLines,
      bodyStartLine,
      statusRegistry,
    })
    const nearestHeading = headings.findLast(
      (headingInfo) => headingInfo.startLine < parentLineIndex,
    )
    const indent = subtaskIndentUnder({ lines: bodyLines, parentLineIndex })
    return {
      insertAt: insertIndexOutsideOpenComment({
        lines: bodyLines,
        taskLineIndex: parentLineIndex,
        blockEnd: findTaskBlockEnd(bodyLines, parentLineIndex),
        indent,
      }),
      indent,
      heading: nearestHeading?.text,
    }
  }
  // Presence, not truthiness: an empty-named heading ("## ") is a valid target.
  if (heading !== undefined) {
    const targetHeading = headings.find((headingInfo) => headingInfo.text === heading)

    if (!targetHeading) {
      throw headingNotFoundError({ heading, availableHeadings: headings })
    }
    if (typeof position === "number") {
      const matchCount = headings.filter((headingInfo) => headingInfo.text === heading).length

      if (matchCount > 1) {
        throw new Error(
          `cannot place at position ${position} under "${heading}" — the heading appears ${matchCount} times; rename one section to make it unique`,
        )
      }
    }
    // Integer positions bypass the Kanban default-resolution path
    const resolvedPosition =
      typeof position === "number"
        ? position
        : resolveCreatePosition({
            explicitPosition: position,
            isKanbanBoard,
            bodyLines,
          })
    return {
      insertAt: headingInsertIndex({
        lines: bodyLines,
        heading: targetHeading,
        position: resolvedPosition,
        statusRegistry,
      }),
      indent: "",
      heading,
    }
  }
  if (isKanbanBoard) {
    throw new Error("heading required for Kanban boards (note has kanban-plugin frontmatter)")
  }
  // End of body — under the note's last heading, if any. Below a comment that
  // never closes, the task would be inside the comment, where nothing lists it
  // and a retry with the same block id adds a second copy.
  return {
    insertAt: findEndBeforeTrailingComment(bodyLines),
    indent: "",
    heading: headings.at(-1)?.text,
  }
}

/** One in-line edit to a task line and the `changes` entry that describes it. */
type LineEdit = {
  apply: (taskLine: string) => string
  change: string
}

/** Where a block-id lookup landed, as body-line indices. */
type BlockIdLookup =
  | { status: "found"; index: number }
  | { status: "ambiguous"; indices: readonly number[] }
  | { status: "only_in_fence_or_comment" }
  | { status: "not_found" }

/** Finds the task line ending in ` ^blockId`, skipping the fenced code and
 *  `%% %%` comment lines the task index skips. Only actionable tasks
 *  count toward a match, so an id on two of them is ambiguous. A NON_TASK
 *  checkbox is "found" only when no actionable task carries the id; the
 *  caller then refuses that line through rejectNonTaskCheckbox. */
const findTaskLineByBlockId = ({
  bodyLines,
  blockId,
  statusRegistry,
}: {
  bodyLines: readonly string[]
  blockId: string
  statusRegistry: ReadonlyMap<string, StatusClassification>
}): BlockIdLookup => {
  const suffix = ` ^${blockId}`
  const lineKinds = findLineKinds(bodyLines)
  const fenceOrCommentIndices: number[] = []
  const actionableIndices: number[] = []
  const nonTaskIndices: number[] = []

  for (const [index, lineText] of bodyLines.entries()) {
    if (!lineText.trimEnd().endsWith(suffix) || !tasks.isTaskLine(lineText)) continue

    if (lineKinds[index] !== "text") {
      fenceOrCommentIndices.push(index)
      continue
    }

    if (isNonTaskCheckbox({ taskLine: lineText, statusRegistry })) {
      nonTaskIndices.push(index)
      continue
    }

    actionableIndices.push(index)
  }

  const [firstActionableIndex] = actionableIndices
  const [firstNonTaskIndex] = nonTaskIndices

  if (actionableIndices.length > 1) {
    return { status: "ambiguous", indices: actionableIndices }
  }
  if (firstActionableIndex !== undefined) {
    return { status: "found", index: firstActionableIndex }
  }
  // Any NON_TASK line will do: the caller refuses whichever comes back.
  if (firstNonTaskIndex !== undefined) {
    return { status: "found", index: firstNonTaskIndex }
  }
  return fenceOrCommentIndices.length > 0
    ? { status: "only_in_fence_or_comment" }
    : { status: "not_found" }
}

/** 1-based file lines for body-line indices, joined for an error message.
 *  bodyStartLine counts the lines above the body (the properties block), so
 *  body index i sits on file line bodyStartLine + i + 1. */
const formatFileLines = ({
  indices,
  bodyStartLine,
}: {
  indices: readonly number[]
  bodyStartLine: number
}): string => {
  return indices.map((index) => bodyStartLine + index + 1).join(", ")
}

/** Body index of the task an update names — by block id, or else by 1-based
 *  file line. updateTask has already refused a call naming both or neither.
 *  A block id can resolve to a NON_TASK line, which updateTask refuses next. */
const locateTaskLine = ({
  bodyLines,
  bodyStartLine,
  blockId,
  line,
  path,
  statusRegistry,
}: {
  bodyLines: readonly string[]
  bodyStartLine: number
  blockId: string | undefined
  line: number | undefined
  path: string
  statusRegistry: ReadonlyMap<string, StatusClassification>
}): number => {
  if (blockId) {
    const lookup = findTaskLineByBlockId({ bodyLines, blockId, statusRegistry })

    if (lookup.status === "not_found") {
      throw new Error(`blockId "${blockId}" not found in "${path}"`)
    }
    if (lookup.status === "only_in_fence_or_comment") {
      throw new Error(`blockId "${blockId}" is inside a fenced code block or comment in "${path}"`)
    }
    // Acting on the first match would edit whichever line comes first. On a
    // Kanban board that is the card, since the plugin copies an indented
    // line's id onto its card (see KANBAN_INDENTED_ID_REASON).
    if (lookup.status === "ambiguous") {
      throw new Error(
        `blockId "${blockId}" matches ${lookup.indices.length} task lines (${formatFileLines({ indices: lookup.indices, bodyStartLine })}) in "${path}"`,
      )
    }
    return lookup.index
  }
  // Unreachable after updateTask's identifier check; narrows line to a number.
  if (!line) {
    throw new Error("exactly one of blockId or line is required")
  }
  // 1-based file line → 0-based body index (subtract 1 for 1-based, then
  // subtract the frontmatter lines that precede the body array)
  const taskLineIndex = line - 1 - bodyStartLine
  const taskLineText = bodyLines[taskLineIndex]

  if (taskLineIndex < 0 || !taskLineText || !tasks.isTaskLine(taskLineText)) {
    throw new Error(`no task at line ${line}`)
  }
  if (isInsideFenceOrComment(bodyLines, taskLineIndex)) {
    throw new Error(`line ${line} is inside a fenced code block or comment`)
  }
  return taskLineIndex
}

/** The Tasks plugin's NON_TASK status type marks checkboxes that are
 *  excluded from the task system. The grammar regex still matches them,
 *  so callers guard after locating the line. */
const rejectNonTaskCheckbox = ({
  taskLine,
  statusRegistry,
}: {
  taskLine: string
  statusRegistry: ReadonlyMap<string, StatusClassification>
}): void => {
  if (!isNonTaskCheckbox({ taskLine, statusRegistry })) return

  // The checkbox is read again only to name it in the error.
  const statusChar = CHECKBOX_CHAR_RE.exec(taskLine)?.[1]
  throw new Error(`checkbox "[${statusChar}]" is a NON_TASK status in the Tasks plugin registry`)
}

/** No-op when the task already sits under the target heading and no
 *  explicit position is requested. A move to another lane, or a reorder
 *  within this one, goes through the extract-reinsert cycle:
 *  1. Splice the task and its sub-items out.
 *  2. Re-parse the headings, since every line below the block moved up.
 *  3. Splice the block in at the target slot.
 *  4. Re-parse again to report the card's position in the result. */
const moveTaskBlock = ({
  lines,
  taskLineIndex,
  targetHeading,
  headings,
  position,
  beforePosition,
  statusRegistry,
}: {
  lines: readonly string[]
  taskLineIndex: number
  /** One of `headings`, so a board with repeated lane names moves the card
   *  to the lane chosen, not to the first lane of that name. */
  targetHeading: HeadingInfo
  headings: readonly HeadingInfo[]
  position?: "top" | "bottom" | number
  /** The card's position counted before this update wrote a completed
   *  recurring task's next occurrence, reported as the position's before
   *  value. Set only when a next occurrence was written and the call asked
   *  for a position. */
  beforePosition?: number | undefined
  statusRegistry: ReadonlyMap<string, StatusClassification>
}): {
  lines: readonly string[]
  taskLineIndex: number
  changes: string[]
  /** Lines the move relocated (task + sub-items) — how far the splices
   *  shifted every line between the block's old and new positions. Absent
   *  when the task already sat under the target heading and nothing moved. */
  movedBlockLength?: number
  // eslint-disable-next-line complexity -- this function is over the limit; split it before adding a branch
} => {
  const targetLane = targetHeading.text
  const currentHeading = headings.findLast((heading) => heading.startLine < taskLineIndex)
  const currentLane = currentHeading?.text ?? "(before first heading)"
  // Both headings come from the same parse, so identity tells a card in a
  // later lane of the same name apart from one already in the target lane.
  const isSameLane = currentHeading === targetHeading

  if (isSameLane && !position) return { lines, taskLineIndex, changes: [] }

  const taskBlockEnd = findTaskBlockEnd(lines, taskLineIndex)
  const taskBlock = lines.slice(taskLineIndex, taskBlockEnd)
  const linesWithoutBlock = lines.toSpliced(taskLineIndex, taskBlockEnd - taskLineIndex)

  // Heading positions shift once the block is gone — re-parse before placing
  const headingsAfterRemoval = parseHeadings(linesWithoutBlock)
  const matchingHeadingCount = headingsAfterRemoval.filter((heading) => {
    return heading.text === targetLane
  }).length

  const targetLaneRepeats = matchingHeadingCount > 1

  if (targetLaneRepeats && isSameLane) {
    throw new Error(
      `cannot reorder within "${targetLane}" — the heading appears ${matchingHeadingCount} times; rename one section to make it unique`,
    )
  }
  if (targetLaneRepeats && typeof position === "number") {
    throw new Error(
      `cannot place at position ${position} under "${targetLane}" — the heading appears ${matchingHeadingCount} times; rename one section to make it unique`,
    )
  }

  // Headings inside the block leave the parse with it, so the target is
  // found again by its own line, not by its place in the heading order: a
  // target below the card moves up by the block's length. The target is
  // never inside the block (resolveTargetLane skips those headings).
  const targetStartAfterRemoval =
    targetHeading.startLine > taskLineIndex
      ? targetHeading.startLine - taskBlock.length
      : targetHeading.startLine
  const headingAfterRemoval = headingsAfterRemoval.find((heading) => {
    return heading.startLine === targetStartAfterRemoval
  })

  if (!headingAfterRemoval) {
    throw new Error(`heading "${targetLane}" not found after line removal`)
  }
  const resolvedPosition = position ?? "top"
  const insertAt = headingInsertIndex({
    lines: linesWithoutBlock,
    heading: headingAfterRemoval,
    position: resolvedPosition,
    statusRegistry,
  })

  // Removing the block moves the lines after it up to start at taskLineIndex,
  // so an insert there would put the card back where it already is.
  if (isSameLane && insertAt === taskLineIndex) return { lines, taskLineIndex, changes: [] }

  const resultLines = linesWithoutBlock.toSpliced(insertAt, 0, ...taskBlock)

  // The insertion shifts headings below insertAt — re-parse so
  // positionOfTaskInLane sees the correct bodyEndLine.
  const headingInResult = parseHeadings(resultLines).findLast(
    (heading) => heading.startLine < insertAt,
  )

  // insertAt lies in the target heading's body, so a heading always precedes it
  if (!headingInResult) {
    throw new Error(`heading "${targetLane}" not found after insertion`)
  }

  const movedResult = {
    lines: resultLines,
    taskLineIndex: insertAt,
    movedBlockLength: taskBlock.length,
  }

  if (isSameLane) {
    // Compare the card's position in `lines`, not beforePosition, with the
    // result: a next occurrence written above the card shifts its slot, so
    // comparing beforePosition would report a real move as none.
    const currentSlot = positionOfTaskInLane({
      lines,
      heading: targetHeading,
      taskLineIndex,
      statusRegistry,
    })
    const slotAfterMove = positionOfTaskInLane({
      lines: resultLines,
      heading: headingInResult,
      taskLineIndex: insertAt,
      statusRegistry,
    })

    if (currentSlot === slotAfterMove) return { lines, taskLineIndex, changes: [] }
    return {
      ...movedResult,
      changes: [
        formatChange({
          field: "position",
          before: beforePosition ?? currentSlot,
          after: slotAfterMove,
        }),
      ],
    }
  }

  const headingChange = formatChange({ field: "heading", before: currentLane, after: targetLane })

  if (typeof position !== "number") return { ...movedResult, changes: [headingChange] }

  const positionBefore = currentHeading
    ? (beforePosition ??
      positionOfTaskInLane({
        lines,
        heading: currentHeading,
        taskLineIndex,
        statusRegistry,
      }))
    : null
  const positionAfter = positionOfTaskInLane({
    lines: resultLines,
    heading: headingInResult,
    taskLineIndex: insertAt,
    statusRegistry,
  })
  return {
    ...movedResult,
    changes: [
      headingChange,
      formatChange({ field: "position", before: positionBefore, after: positionAfter }),
    ],
  }
}

/** Appends checklist items under a task, after its existing sub-items and
 *  above an unclosed `%%` note that ends its block. */
const appendSubtasks = ({
  lines,
  taskLineIndex,
  descriptions,
  bodyStartLine,
  statusRegistry,
}: {
  lines: readonly string[]
  taskLineIndex: number
  descriptions: readonly string[]
  bodyStartLine: number
  statusRegistry: ReadonlyMap<string, StatusClassification>
}): {
  lines: readonly string[]
  subtaskPositions: SubtaskPosition[]
  change: string
  /** Where the checklist lines went in, so a line tracked by index past
   *  this append can be shifted (spawnIndexAfterSplices). */
  checklistSplice: { insertIndex: number; lineCount: number }
} => {
  const subtaskIndent = subtaskIndentUnder({
    lines,
    parentLineIndex: taskLineIndex,
  })
  const insertIndex = insertIndexOutsideOpenComment({
    lines,
    taskLineIndex,
    blockEnd: findTaskBlockEnd(lines, taskLineIndex),
    indent: subtaskIndent,
  })
  const todoChar = tasks.charForStatus("todo", statusRegistry)
  const subtaskLines = descriptions.map(
    (subtaskText) => `${subtaskIndent}- [${todoChar}] ${subtaskText}`,
  )
  // The lines are the body alone, so their task lines are numbered from 1,
  // matching taskLineIndex + 1
  const bodyContent = lines.join("\n")
  const taskBodyLine = taskLineIndex + 1
  const existingSubtaskCount = tasks
    .extractTasksFromBody(bodyContent, statusRegistry)
    .filter((extractedTask) => extractedTask.parentLine === taskBodyLine).length
  return {
    lines: lines.toSpliced(insertIndex, 0, ...subtaskLines),
    subtaskPositions: subtaskPositionsFrom({
      bodyStartLine,
      firstBodyIndex: insertIndex,
      descriptions,
    }),
    change: formatChange({
      field: "subtasks",
      before: existingSubtaskCount,
      after: existingSubtaskCount + descriptions.length,
    }),
    checklistSplice: { insertIndex, lineCount: descriptions.length },
  }
}

/** Why an update creates no next occurrence. */
type NoNextOccurrence =
  | { kind: "not-completing" }
  | { kind: "already-done" }
  | { kind: "not-recurring" }
  | { kind: "unreadable-rule"; recurrenceText: string }
  | { kind: "no-next-date"; recurrenceText: string }

/** What an update produces for a recurring task: a spawned next-occurrence
 *  line, or the reason there is none. */
type RecurrenceSpawn =
  { kind: "spawn"; spawnedLine: string; nextDates: NextOccurrenceDates } | NoNextOccurrence

/** The text for an update that creates no next occurrence:
 *  - reason, which a refused nextBlockId quotes;
 *  - advisory, only when the rule itself is the cause, which a completion
 *    without nextBlockId carries. */
const describeNoNextOccurrence = (
  outcome: NoNextOccurrence,
): { reason: string; advisory?: string | undefined } => {
  switch (outcome.kind) {
    case "not-completing":
      return { reason: "the update does not complete the task" }
    case "already-done":
      return { reason: "the task is already done" }
    case "not-recurring":
      return { reason: "the task has no recurrence rule" }
    case "unreadable-rule": {
      const reason = `its recurrence rule "${outcome.recurrenceText}" is not a rule the Tasks plugin recognizes`
      return {
        reason,
        advisory: `The task was completed, but ${reason}, so no next occurrence was created.`,
      }
    }
    case "no-next-date": {
      const reason = `its recurrence rule "${outcome.recurrenceText}" produced no next occurrence`
      return { reason, advisory: `The task was completed, but ${reason}, so none was created.` }
    }
  }
}

/** Resolves the recurrence spawn for an update, mirroring the Tasks plugin:
 *  spawn only on a transition to done from a not-done status (the parser
 *  reads custom DONE-typed checkbox chars from the status registry as done), with
 *  the recurrence rule and dates read from the fully edited task line — so
 *  an update that changes dates or the rule and completes in one call
 *  advances from the edited values. The status edit on that line is
 *  harmless here: the spawned copy strips completion dates and resets the
 *  checkbox itself.
 *
 *  Cancelling never spawns, in the plugin too: its spawn gate is
 *  `Status.isCompleted()`, which is true for the DONE status type only —
 *  not CANCELLED (`Task.isDone` is a different, broader method). */
const resolveRecurrenceSpawn = ({
  status,
  taskBefore,
  editedTaskLine,
  today,
  config,
}: {
  status: TaskStatus | undefined
  taskBefore: ParsedTask
  editedTaskLine: string
  today: string
  config: TaskFormatConfig
}): RecurrenceSpawn => {
  if (status !== "done") return { kind: "not-completing" }

  if (taskBefore.status === "done") {
    return { kind: "already-done" }
  }

  const editedTask = tasks.extractTasksFromBody(editedTaskLine, config.statusRegistry).at(0)

  if (!editedTask?.recurrence) return { kind: "not-recurring" }
  const recurrenceText = editedTask.recurrence

  // assertRecurrenceRuleGrammar already checked a rule submitted as
  // recurrence, so only a rule the call did not submit can fail here.
  if (parseRecurrenceRule(recurrenceText) === null) {
    return { kind: "unreadable-rule", recurrenceText }
  }

  const nextDates = nextOccurrenceDates({
    recurrenceText,
    startDate: editedTask.startDate,
    scheduledDate: editedTask.scheduledDate,
    dueDate: editedTask.dueDate,
    today,
    removeScheduledDateOnRecurrence: config.removeScheduledDateOnRecurrence,
  })

  if (nextDates === null) return { kind: "no-next-date", recurrenceText }

  // The spawned line drops the completed line's block id, so it carries one
  // only when the caller adds nextBlockId to it.
  return {
    kind: "spawn",
    spawnedLine: tasks.buildNextOccurrenceLine({
      taskLine: editedTaskLine,
      nextDates,
      today,
      config,
    }),
    nextDates,
  }
}

/** The spawn with nextBlockId, when the update names one, ending its line. */
const spawnWithNextBlockId = ({
  spawn,
  nextBlockId,
}: {
  spawn: Extract<RecurrenceSpawn, { kind: "spawn" }>
  nextBlockId: string | undefined
}): Extract<RecurrenceSpawn, { kind: "spawn" }> => {
  if (!nextBlockId) return spawn

  return {
    ...spawn,
    spawnedLine: tasks.assignBlockId({ taskLine: spawn.spawnedLine, blockId: nextBlockId }),
  }
}

/** The spawned line's index after every splice that follows its insert:
 *  the lane move (block removal, then reinsertion under the target
 *  heading) and the checklist append. Tracked arithmetically, never by
 *  content search — a vault can hold two byte-identical recurring lines,
 *  and a search would find the wrong one.
 *
 *  Worked examples:
 *  - Spawn written above the task (the default): the spawn sits at 5, and the
 *    completed block [6, 8) moves to a done lane higher in the note, landing
 *    at 2. The removal is below the spawn, so it stays at 5; the two lines
 *    reinserted at 2 push it to 7.
 *  - Spawn written below the task (recurrenceOnNextLine), no move: the
 *    completed line's block ends at the spawn, so a checklist appended under
 *    the card lands at the spawn's index and pushes it down by its length. */
const spawnIndexAfterSplices = ({
  spawnIndex,
  laneMove,
  subtaskAppend,
}: {
  spawnIndex: number
  laneMove?: { moveStart: number; movedBlockLength: number; insertAt: number } | undefined
  subtaskAppend?: { insertIndex: number; lineCount: number } | undefined
}): number => {
  // The spawn is never inside the moved block, so a spawn at or past moveStart
  // sits below the block and moves up by its length when the block leaves. An
  // insert at the spawn's own index pushes it down, so the inserts use `<=`.
  const indexAfterRemoval =
    !laneMove || spawnIndex < laneMove.moveStart
      ? spawnIndex
      : spawnIndex - laneMove.movedBlockLength
  const laneInsertShift =
    laneMove && laneMove.insertAt <= indexAfterRemoval ? laneMove.movedBlockLength : 0
  const indexAfterMove = indexAfterRemoval + laneInsertShift

  const subtaskAppendShift =
    subtaskAppend && subtaskAppend.insertIndex <= indexAfterMove ? subtaskAppend.lineCount : 0
  return indexAfterMove + subtaskAppendShift
}

/** The block id a line ends in, if any. BLOCK_LINK_RE is anchored at the end
 *  of the line, so trailing spaces (a markdown hard break) are trimmed first. */
const trailingBlockIdOf = (line: string): string | undefined => {
  return tasks.BLOCK_LINK_RE.exec(line.trimEnd())?.[1]
}

/** Builds the wire-format position of a spawned next occurrence — shared
 *  by the onCompletion-delete early return and the normal completion path. */
const buildNextOccurrencePosition = ({
  bodyStartLine,
  spawnIndex,
  recurrenceSpawn,
}: {
  bodyStartLine: number
  spawnIndex: number
  recurrenceSpawn: Extract<RecurrenceSpawn, { kind: "spawn" }>
}): NextOccurrencePosition => ({
  line: bodyStartLine + spawnIndex + 1,
  description: tasks.describeTaskLine(recurrenceSpawn.spawnedLine),
  block_id: trailingBlockIdOf(recurrenceSpawn.spawnedLine),
  ...(recurrenceSpawn.nextDates.dueDate ? { due: recurrenceSpawn.nextDates.dueDate } : {}),
  ...(recurrenceSpawn.nextDates.scheduledDate
    ? { scheduled: recurrenceSpawn.nextDates.scheduledDate }
    : {}),
  ...(recurrenceSpawn.nextDates.startDate ? { start: recurrenceSpawn.nextDates.startDate } : {}),
})

/** The `changes` entry that names where the spawned next occurrence landed. */
const nextOccurrenceChange = (nextOccurrence: NextOccurrencePosition): string => {
  return formatChange({
    field: "next_occurrence",
    before: null,
    after: `line ${nextOccurrence.line}`,
  })
}

/** Detects the done lane for auto-completion: checks for **Complete**
 *  markers first, falls back to a heading named "Done". */
const detectDoneLane = (
  bodyLines: readonly string[],
  headings: readonly HeadingInfo[],
): HeadingInfo => {
  const [doneLane, ...otherDoneLanes] = tasks.extractDoneLaneHeadings(bodyLines, headings)

  if (otherDoneLanes.length > 0) {
    throw new Error("multiple done lanes detected")
  }
  if (doneLane) return doneLane

  // No **Complete** marker found — fall back to a heading named "Done"
  const doneHeading = headings.find((heading) => heading.text === "Done")

  if (doneHeading) return doneHeading

  throw new Error("no done lane detected")
}

/** Validates a block_id: grammar check + uniqueness within the note, not
 *  counting the line at excludeLineIndex (the line the id is assigned to). */
const validateBlockId = ({
  blockId,
  bodyLines,
  excludeLineIndex,
}: {
  blockId: string
  bodyLines: readonly string[]
  excludeLineIndex?: number | undefined
}): void => {
  if (!BLOCK_ID_RE.test(blockId)) {
    throw new Error(
      `blockId "${blockId}" contains invalid characters (allowed: letters, digits, hyphens)`,
    )
  }
  // - Every text line counts, not only tasks: Obsidian resolves a block id on
  //   any line outside code and comments, and registers none inside them.
  // - trimEnd, so a hard break's trailing spaces cannot hide an existing id; a
  //   missed duplicate on a task line would make later lookups by it ambiguous.
  const lineKinds = findLineKinds(bodyLines)
  const existingIndex = bodyLines.findIndex((bodyLine, index) => {
    if (index === excludeLineIndex) return false
    if (!bodyLine.trimEnd().endsWith(` ^${blockId}`)) return false
    return lineKinds[index] === "text"
  })

  if (existingIndex !== -1) {
    throw new Error(`blockId "${blockId}" already exists in this note`)
  }
}

/** Why a Kanban board takes no block id on an indented line: the plugin
 *  gives each card the last line-ending id among the card's lines, and its
 *  next save writes that id onto the card in place of the card's own. */
const KANBAN_INDENTED_ID_REASON =
  "the Kanban plugin copies an indented line's block ID onto its card when it saves the board"

/** Refuses checklist text that ends in a block id. Checklist items are always
 *  written indented, so on a Kanban board each would hand its card an id. */
const rejectKanbanChecklistBlockIds = (checklistItemTexts: readonly string[]): void => {
  for (const checklistItemText of checklistItemTexts) {
    // The written line puts a space before the text, so an item made only of
    // "^id" still ends the line in a block id.
    const checklistItemBlockId = trailingBlockIdOf(` ${checklistItemText}`)

    if (checklistItemBlockId) {
      throw new Error(
        `subtask "${checklistItemText}" ends in a block ID (^${checklistItemBlockId}), which is not allowed on an indented line on a Kanban board — ${KANBAN_INDENTED_ID_REASON}`,
      )
    }
  }
}

/** Rejects a task_id or depends_on entry the parser could not read back —
 *  an id outside the plugin's grammar is written as prose, so the call
 *  would report success while the field silently never exists. */
const assertTaskIdGrammar = ({
  taskId,
  dependsOn,
}: {
  taskId: string | null | undefined
  dependsOn: readonly string[] | null | undefined
}): void => {
  if (taskId && !tasks.isTaskId(taskId)) {
    throw new Error(
      `taskId "${taskId}" contains invalid characters (allowed: letters, digits, hyphens, underscores)`,
    )
  }
  const invalidDependency = dependsOn?.find((dependencyId) => !tasks.isTaskId(dependencyId))

  if (invalidDependency !== undefined) {
    throw new Error(
      `dependsOn entry "${invalidDependency}" contains invalid characters (allowed: letters, digits, hyphens, underscores)`,
    )
  }
}

/** Rejects a recurrence rule the plugin's grammar cannot read — written
 *  as-is it would parse as a recurrence that silently never recurs. */
const assertRecurrenceRuleGrammar = (recurrenceText: string | null | undefined): void => {
  if (!recurrenceText) return
  if (parseRecurrenceRule(recurrenceText) === null) {
    throw new Error(
      `unrecognized recurrence rule "${recurrenceText}" (use the Tasks plugin's natural language, e.g. "every week", "every 2 weeks when done")`,
    )
  }
}

/** Matches CR, LF, U+2028 or U+2029, each of which ends the parser's task
 *  line, so task text holding one would not be read back as a task. */
const TASK_TEXT_LINE_BREAK_PATTERN = /[\r\n\u2028\u2029]/u

/** Rejects a task date param that isn't in YYYY-MM-DD form or names a day the
 *  calendar lacks. Both messages open with "invalid date", the label the
 *  vault_create_task and vault_update_task Errors sections use. */
const assertTaskDate = (date: string, fieldName: string): void => {
  const dateClass = classifyIsoDate(date)

  if (dateClass === "calendar-date") return

  if (dateClass === "malformed") {
    throw new Error(`invalid date: ${fieldName} "${date}" (use YYYY-MM-DD)`)
  }
  throw new Error(
    `invalid date: ${fieldName} "${date}" is not a calendar date. Pass a real date in YYYY-MM-DD format.`,
  )
}

type ParentLocator = { kind: "blockId"; blockId: string } | { kind: "line"; line: number }

/** The parent locator a create call named, or undefined for a top-level task.
 *  Callers reject the both-given case before this runs. */
const parentTaskLocatorFrom = ({
  parentBlockId,
  parentLine,
}: {
  parentBlockId: string | undefined
  parentLine: number | undefined
}): ParentLocator | undefined => {
  if (parentBlockId) return { kind: "blockId", blockId: parentBlockId }
  if (parentLine) return { kind: "line", line: parentLine }
  return undefined
}

/** The parent's body-line index; throws when the locator resolves to
 *  nothing, a non-task line, or a NON_TASK-typed checkbox. */
const findParentLineIndex = ({
  locator,
  bodyLines,
  bodyStartLine,
  statusRegistry,
}: {
  locator: ParentLocator
  bodyLines: readonly string[]
  bodyStartLine: number
  statusRegistry: ReadonlyMap<string, StatusClassification>
}): number => {
  if (locator.kind === "blockId") {
    const lookup = findTaskLineByBlockId({
      bodyLines,
      blockId: locator.blockId,
      statusRegistry,
    })

    // The same outcomes locateTaskLine decodes, worded as "parent task ..."
    // errors so a create call's message names the parent it could not use.
    if (lookup.status === "not_found") {
      throw new Error(`parent task not found: blockId "${locator.blockId}"`)
    }
    if (lookup.status === "only_in_fence_or_comment") {
      throw new Error(
        `parent task not found: blockId "${locator.blockId}" is inside a fenced code block or comment`,
      )
    }
    if (lookup.status === "ambiguous") {
      throw new Error(
        `parent task ambiguous: blockId "${locator.blockId}" matches ${lookup.indices.length} task lines (${formatFileLines({ indices: lookup.indices, bodyStartLine })})`,
      )
    }
    const foundParentLine = bodyLines[lookup.index]

    if (!foundParentLine) {
      throw new Error(`parent line index ${lookup.index} out of bounds`)
    }
    rejectNonTaskCheckbox({ taskLine: foundParentLine, statusRegistry })
    return lookup.index
  }
  const parentLineIndex = locator.line - 1 - bodyStartLine
  const parentLineText = bodyLines[parentLineIndex]

  if (parentLineIndex < 0 || !parentLineText || !tasks.isTaskLine(parentLineText)) {
    throw new Error(`parent task not found: line ${locator.line}`)
  }
  if (isInsideFenceOrComment(bodyLines, parentLineIndex)) {
    throw new Error(
      `parent task not found: line ${locator.line} is inside a fenced code block or comment`,
    )
  }
  rejectNonTaskCheckbox({ taskLine: parentLineText, statusRegistry })
  return parentLineIndex
}

// ── Reading and writing the note ────────────────────────────────

/** A note open for a task edit. */
type TaskNote = {
  path: string
  fullPath: string
  /** The note as read, properties block included. */
  fileContent: string
  /** The properties block with its `---` lines, which the edit writes back
   *  without changing it; `""` when the note has none. */
  textBeforeBody: string
  bodyLines: string[]
  isKanbanBoard: boolean
  /** The count of lines above the body, which is also the body's 0-based
   *  start, so body index i sits on file line `readBodyStartLine + i + 1`. */
  readBodyStartLine: number
  /** The same count on the note as written, one more when the closer has text
   *  past its `---`: the write puts that text on its own line. */
  writtenBodyStartLine: number
}

/** Matches a line that starts with `kanban-plugin:`, the property that makes a
 *  note a Kanban board. Used only on a block that is not valid YAML. */
const KANBAN_PLUGIN_LINE = /^kanban-plugin:/m

/** Whether the Kanban rules apply to a note: a required heading, the done lane
 *  and no block ids on indented lines. A board whose block is not valid YAML
 *  keeps them, because the plugin reads the note as a board again once the
 *  block is repaired. */
const isKanbanBoardNote = (textBeforeBody: string): boolean => {
  const { data: properties, unreadableBlockError } =
    parseNoteSkippingUnreadableBlock(textBeforeBody)

  if (unreadableBlockError) return KANBAN_PLUGIN_LINE.test(textBeforeBody)
  return Boolean(properties["kanban-plugin"])
}

/** Reads the note a task edit changes. Callers hold the note's write lock. */
const readNoteForTaskEdit = async (params: {
  vaultPath: string
  path: string
  fullPath: string
}): Promise<TaskNote> => {
  const { vaultPath, path, fullPath } = params
  const fileContent = await readExistingNote({ vaultPath, fullPath, path })
  const { textBeforeBody, body } = splitNoteKeepingBlock(fileContent)
  return {
    path,
    fullPath,
    fileContent,
    textBeforeBody,
    bodyLines: splitIntoLines(body),
    isKanbanBoard: isKanbanBoardNote(textBeforeBody),
    readBodyStartLine: findBodyStartLine(fileContent),
    writtenBodyStartLine: findJoinedBodyStartLine(textBeforeBody),
  }
}

/** The tasks a reply says the note holds after the edit. Their lines are file
 *  lines counted on the note as written. */
type ReportedTasks = Readonly<{
  /** The created or updated task. Absent when the edit removed it. */
  taskLineNumber?: number
  subtasks?: readonly SubtaskPosition[] | undefined
  nextOccurrence?: NextOccurrencePosition | undefined
}>

/** Refuses an edit that would leave a reported task inside a fenced code block.
 *  No tool lists a task there, so the caller could not find it again. The check
 *  reads the lines about to be saved, because a move can put a task below an
 *  open block, or take an open block above the task's next occurrence. Only code
 *  is refused: placement already goes above an open comment wherever it can
 *  (insertIndexOutsideOpenComment, findEndBeforeTrailingComment). */
const assertReportedTasksOutsideCode = ({
  note,
  editedBodyLines,
  reportedTasks,
}: {
  note: TaskNote
  editedBodyLines: readonly string[]
  reportedTasks: ReportedTasks
}): void => {
  const { taskLineNumber, subtasks = [], nextOccurrence } = reportedTasks
  const lineKinds = findLineKinds(editedBodyLines)
  const isCodeLine = (fileLine: number): boolean => {
    const bodyLineIndex = fileLine - note.writtenBodyStartLine - 1
    return lineKinds[bodyLineIndex] === "code"
  }

  if (taskLineNumber && isCodeLine(taskLineNumber)) {
    throw new Error(
      "nothing was written: the task would be inside a code block that is not closed above it",
    )
  }
  if (subtasks.some(({ line }) => isCodeLine(line))) {
    throw new Error(
      "nothing was written: a subtask would be inside a code block that is not closed above it",
    )
  }
  // The next occurrence stays where the task was listed, which is outside code.
  // It ends up inside code only when the task moves above it and takes along a
  // code block without its closing fence.
  if (nextOccurrence && isCodeLine(nextOccurrence.line)) {
    throw new Error(
      "nothing was written: the next occurrence would be inside the code block under the task",
    )
  }
}

/** Writes the edited body back under the note's original properties block,
 *  atomically, unless a task the reply reports would be inside code. */
const writeEditedTaskNote = async (
  params: { note: TaskNote; editedBodyLines: readonly string[]; reportedTasks: ReportedTasks },
  logger: Logger,
): Promise<void> => {
  const { note, editedBodyLines, reportedTasks } = params
  assertReportedTasksOutsideCode({ note, editedBodyLines, reportedTasks })
  const serialized = joinNoteKeepingBlock({
    textBeforeBody: note.textBeforeBody,
    body: editedBodyLines.join("\n"),
  })
  await atomicWriteFile({ filePath: note.fullPath, content: serialized }, logger)
}

// ── createTask ──────────────────────────────────────────────────

/** The field values a create call submitted, for the round-trip check against
 *  what the written line parses back as. An empty value was not submitted. */
const submittedCreateFields = ({
  params,
  today,
}: {
  params: CreateTaskParams
  today: string
}): SubmittedTaskFields => {
  const { priority, recurrence, onCompletion, due, scheduled, start, taskId, dependsOn } = params
  return {
    description: params.description,
    createdDate: today,
    ...(priority && { priority }),
    ...(recurrence && { recurrence }),
    ...(onCompletion && { onCompletion }),
    ...(due && { dueDate: due }),
    ...(scheduled && { scheduledDate: scheduled }),
    ...(start && { startDate: start }),
    ...(taskId && { taskId }),
    ...(dependsOn && { dependsOn }),
  }
}

/** Refuses a create call before the note is read: its text must be single
 *  visible lines, its dates and ids ones the task line grammar can write, and it
 *  must name at most one place for the task. */
const assertCreateTaskParams = (params: CreateTaskParams): void => {
  const {
    description,
    heading,
    parentBlockId,
    parentLine,
    due,
    scheduled,
    start,
    recurrence,
    taskId,
    dependsOn,
    subtasks,
  } = params

  if (!description.trim()) {
    throw new Error("description is empty")
  }
  if (TASK_TEXT_LINE_BREAK_PATTERN.test(description)) {
    throw new Error("description must be a single line")
  }

  if (due) {
    assertTaskDate(due, "due")
  }
  if (scheduled) {
    assertTaskDate(scheduled, "scheduled")
  }
  if (start) {
    assertTaskDate(start, "start")
  }

  if (parentBlockId && parentLine) {
    throw new Error("parentBlockId and parentLine are mutually exclusive")
  }

  // A sub-task lives wherever its parent lives — a heading has nothing to
  // place, so a parent and a heading are exclusive.
  if ((parentBlockId || parentLine) && heading !== undefined) {
    throw new Error("parent and heading are mutually exclusive")
  }
  if (dependsOn?.length === 0) {
    throw new Error("dependsOn cannot be empty")
  }
  assertTaskIdGrammar({ taskId, dependsOn })
  assertRecurrenceRuleGrammar(recurrence)
  if (subtasks?.some((subtaskText) => !subtaskText.trim())) {
    throw new Error("subtasks cannot contain an empty item")
  }
  if (subtasks?.some((subtaskText) => TASK_TEXT_LINE_BREAK_PATTERN.test(subtaskText))) {
    throw new Error("subtasks items must be a single line")
  }
}

/** Adds one task line, and the checklist lines under it, to a note:
 *  1. Refuse bad parameters, then read the note under its write lock.
 *  2. Refuse a block id the note or its Kanban board cannot take.
 *  3. Find the line the task goes at (resolveNewTaskPlacement).
 *  4. Build the lines and save the note, which refuses a task inside code. */
const createTask = async (params: CreateTaskParams, logger: Logger): Promise<CreateTaskResult> => {
  const {
    vaultPath,
    path,
    statusRegistry,
    description,
    blockId,
    heading,
    parentBlockId,
    parentLine,
    position,
    priority,
    recurrence,
    onCompletion,
    due,
    scheduled,
    start,
    taskId,
    dependsOn,
    subtasks,
    format,
  } = params

  assertCreateTaskParams(params)
  const parentLocator = parentTaskLocatorFrom({ parentBlockId, parentLine })
  const fullPath = resolveNotePath({ vaultPath, path })

  return withExclusiveFileLock(fullPath, async () => {
    // A parent named by line is found on the note as read, and reported lines
    // are counted on the note as written.
    const note = await readNoteForTaskEdit({ vaultPath, path, fullPath })
    const { bodyLines, isKanbanBoard, writtenBodyStartLine } = note
    const headings = parseHeadings(bodyLines)

    // The block id rules run here, after the read, because the note's
    // properties say whether it is a Kanban board. A sub-task is always
    // written indented under its parent.
    const isKanbanSubtask = isKanbanBoard && parentLocator !== undefined

    if (blockId && isKanbanSubtask) {
      throw new Error(
        `blockId is not allowed on a sub-task on a Kanban board — ${KANBAN_INDENTED_ID_REASON}`,
      )
    }
    if (!blockId && !isKanbanSubtask) {
      throw new Error("blockId is required")
    }
    if (blockId) {
      validateBlockId({ blockId, bodyLines })
    }
    // A Kanban sub-task's description is not checked for a trailing ` ^id`:
    // buildTaskLine writes ➕ created after it, so the id never ends the
    // line. A checklist line ends in its text, so its id would.
    if (isKanbanBoard && subtasks) {
      rejectKanbanChecklistBlockIds(subtasks)
    }

    const pluginConfig = await readTaskFormatConfig(vaultPath, logger)
    const formatConfig = {
      ...pluginConfig,
      taskFormat: format ?? pluginConfig.taskFormat,
      statusRegistry,
    }

    const today = DateTime.now().toISODate()

    // Every field is new on create, so each entry reads "(none) → value".
    const metadataFields: ReadonlyArray<{
      field: string
      value: string | null | undefined
    }> = [
      { field: "created", value: today },
      { field: "priority", value: priority },
      { field: "recurrence", value: recurrence },
      { field: "on_completion", value: onCompletion },
      { field: "due", value: due },
      { field: "scheduled", value: scheduled },
      { field: "start", value: start },
      { field: "task_id", value: taskId },
      { field: "depends_on", value: formatDependsOnForChange(dependsOn) },
    ]
    const metadataChanges = metadataFields
      .filter(({ value }) => Boolean(value))
      .map(({ field, value }) => formatChange({ field, before: null, after: value }))

    const {
      insertAt,
      indent,
      heading: resolvedHeading,
    } = resolveNewTaskPlacement({
      bodyLines,
      bodyStartLine: note.readBodyStartLine,
      headings,
      parentLocator,
      heading,
      isKanbanBoard,
      position,
      statusRegistry: formatConfig.statusRegistry,
    })

    const taskLine = tasks.buildTaskLine(
      {
        description,
        blockId,
        priority,
        recurrence,
        onCompletion,
        created: today,
        start,
        scheduled,
        due,
        taskId,
        dependsOn,
        indent,
      },
      formatConfig,
    )

    const advisories = [
      ...roundTripAdvisories({
        taskLine,
        priorTaskLine: null,
        submitted: submittedCreateFields({ params, today }),
      }),
      ...subtaskRoundTripAdvisories(subtasks ?? []),
    ]

    // A new task has no children yet, so its checklist takes the task's own
    // prefix plus two spaces — what subtaskIndentUnder gives a childless task.
    const subtaskIndent = `${indent}  `
    const subtaskTodoChar = tasks.charForStatus("todo", formatConfig.statusRegistry)
    const subtaskLines = (subtasks ?? []).map(
      (subtaskText) => `${subtaskIndent}- [${subtaskTodoChar}] ${subtaskText}`,
    )
    const changes =
      subtaskLines.length > 0
        ? [
            ...metadataChanges,
            formatChange({
              field: "subtasks",
              before: 0,
              after: subtaskLines.length,
            }),
          ]
        : metadataChanges

    const resultLines = bodyLines.toSpliced(insertAt, 0, taskLine, ...subtaskLines)

    // Checklist lines follow the card line, so the first one sits at insertAt + 1
    const subtaskPositions = subtasks?.length
      ? subtaskPositionsFrom({
          bodyStartLine: writtenBodyStartLine,
          firstBodyIndex: insertAt + 1,
          descriptions: subtasks,
        })
      : undefined

    const finalLine = writtenBodyStartLine + insertAt + 1

    await writeEditedTaskNote(
      {
        note,
        editedBodyLines: resultLines,
        reportedTasks: { taskLineNumber: finalLine, subtasks: subtaskPositions },
      },
      logger,
    )

    logger.info("task created", {
      path,
      line: finalLine,
      blockId,
      heading: resolvedHeading,
      changes,
    })

    return {
      path,
      line: finalLine,
      description,
      ...(blockId && { block_id: blockId }),
      heading: resolvedHeading,
      subtasks: subtaskPositions,
      changes,
      ...(advisories.length > 0 && { advisories }),
    }
  })
}

// ── updateTask ──────────────────────────────────────────────────

/** The four date fields an update can set (a string) or clear (null), in
 *  the order their `changes` entries are reported. `taskField` names the
 *  field on a parsed task and in the submitted-fields record. */
const dateFieldValues = ({
  due,
  scheduled,
  start,
  created,
}: UpdateTaskParams): ReadonlyArray<{
  field: DateFieldKey
  taskField: "dueDate" | "scheduledDate" | "startDate" | "createdDate"
  value: string | null | undefined
}> => [
  { field: "due", taskField: "dueDate", value: due },
  { field: "scheduled", taskField: "scheduledDate", value: scheduled },
  { field: "start", taskField: "startDate", value: start },
  { field: "created", taskField: "createdDate", value: created },
]

/** The field values an update submitted, for the round-trip check against
 *  what the written line parses back as. A field left undefined was not
 *  submitted; null clears it and is checked as such. */
const submittedUpdateFields = (params: UpdateTaskParams): SubmittedTaskFields => {
  const { description, priority, taskId, dependsOn, recurrence, onCompletion } = params
  const submittedDates = Object.fromEntries(
    dateFieldValues(params)
      .filter(({ value }) => value !== undefined)
      .map(({ taskField, value }) => [taskField, value]),
  )

  return {
    ...(description !== undefined && { description }),
    ...(priority !== undefined && { priority }),
    ...submittedDates,
    ...(taskId !== undefined && { taskId }),
    ...(dependsOn !== undefined && { dependsOn }),
    ...(recurrence !== undefined && { recurrence }),
    ...(onCompletion !== undefined && { onCompletion }),
  }
}

/** Refuses an update before the note is read: it must name exactly one
 *  task, change at least one field, and carry only values the task line
 *  grammar can write. */
const assertUpdateTaskParams = (params: UpdateTaskParams): void => {
  const {
    blockId,
    line,
    status,
    priority,
    recurrence,
    onCompletion,
    heading,
    position,
    description,
    due,
    scheduled,
    start,
    created,
    taskId,
    dependsOn,
    addSubtasks,
    assignBlockId,
  } = params

  const identifierCount = [blockId, line].filter(Boolean).length

  if (identifierCount === 0) {
    throw new Error("exactly one of blockId or line is required")
  }
  if (identifierCount > 1) {
    throw new Error("blockId and line are mutually exclusive")
  }

  // Listed in the order the error message names them. nextBlockId is left
  // out, because it only names the line that a status change creates.
  const mutationParams = {
    status,
    priority,
    recurrence,
    onCompletion,
    heading,
    position,
    description,
    due,
    scheduled,
    start,
    created,
    taskId,
    dependsOn,
    addSubtasks,
    assignBlockId,
  }
  const hasMutation = Object.values(mutationParams).some((value) => value !== undefined)

  if (!hasMutation) {
    const mutationNames = new Intl.ListFormat("en", { type: "disjunction" }).format(
      Object.keys(mutationParams),
    )
    throw new Error(`at least one mutation (${mutationNames}) is required`)
  }

  for (const { field, value } of dateFieldValues(params)) {
    // null clears the date and undefined leaves it as it is; only a string sets one
    if (typeof value === "string") {
      assertTaskDate(value, field)
    }
  }

  if (description !== undefined && !description.trim()) {
    throw new Error("description cannot be empty")
  }
  if (description !== undefined && TASK_TEXT_LINE_BREAK_PATTERN.test(description)) {
    throw new Error("description must be a single line")
  }

  // - Later steps skip an empty assignBlockId as if it were absent, so this
  //   check is what refuses one.
  // - An empty nextBlockId needs no check here. Like any nextBlockId, it is
  //   refused when the update creates no next occurrence, and
  //   validateBlockId's grammar check refuses it otherwise.
  if (assignBlockId === "") {
    throw new Error("assignBlockId cannot be empty (use null to remove the id)")
  }

  if (addSubtasks?.length === 0) {
    throw new Error("addSubtasks cannot be empty")
  }
  if (addSubtasks?.some((subtaskText) => !subtaskText.trim())) {
    throw new Error("addSubtasks cannot contain an empty item")
  }
  if (addSubtasks?.some((subtaskText) => TASK_TEXT_LINE_BREAK_PATTERN.test(subtaskText))) {
    throw new Error("addSubtasks items must be a single line")
  }

  if (dependsOn?.length === 0) {
    throw new Error("dependsOn cannot be empty (use null to clear)")
  }
  assertTaskIdGrammar({ taskId, dependsOn })
  assertRecurrenceRuleGrammar(recurrence)
}

/** The task line after every in-line edit, the `changes` entry for each
 *  edit, and the tags deduplicated between the description and the
 *  metadata tail. */
type EditedTaskLine = {
  mutatedLine: string
  lineChanges: string[]
  deduplicatedTags: readonly string[]
}

/** Applies the field, block-id and description edits to the task line.
 *  The description edit runs last because every field edit splits the
 *  line at the description/metadata boundary, and a field signifier (such
 *  as `📅 2026-05-01`) in the NEW description text would shift that
 *  boundary; with the old description still in place, the boundary stays
 *  put. */
const editTaskLine = ({
  params,
  originalTaskLine,
  taskBefore,
  formatConfig,
  today,
}: {
  params: UpdateTaskParams
  originalTaskLine: string
  taskBefore: ParsedTask
  formatConfig: TaskFormatConfig
  today: string
}): EditedTaskLine => {
  const {
    status,
    priority,
    recurrence,
    onCompletion,
    description: newDescription,
    taskId,
    dependsOn,
    assignBlockId: newBlockId,
  } = params

  // `changes` lists the edits in this order.
  const fieldEdits: LineEdit[] = [
    ...(status
      ? [
          {
            apply: (taskLine: string) => {
              return tasks.updateTaskLineStatus({
                taskLine,
                newStatus: status,
                today,
                config: formatConfig,
              })
            },
            change: formatChange({
              field: "status",
              before: taskBefore.status,
              after: status,
            }),
          },
        ]
      : []),
    ...(priority !== undefined
      ? [
          {
            apply: (taskLine: string) => {
              return tasks.updateTaskLinePriority({
                taskLine,
                newPriority: priority,
                config: formatConfig,
              })
            },
            change: formatChange({
              field: "priority",
              before: taskBefore.priority,
              after: priority,
            }),
          },
        ]
      : []),
    ...dateFieldValues(params).flatMap(({ field, taskField, value }) => {
      if (value === undefined) return []
      return [
        {
          apply: (taskLine: string) => {
            return tasks.updateTaskLineDate({
              taskLine,
              field,
              date: value,
              config: formatConfig,
            })
          },
          change: formatChange({
            field,
            before: taskBefore[taskField],
            after: value,
          }),
        },
      ]
    }),
    ...(recurrence !== undefined
      ? [
          {
            apply: (taskLine: string) => {
              return tasks.updateTaskLineRecurrence({
                taskLine,
                recurrenceText: recurrence,
                config: formatConfig,
              })
            },
            change: formatChange({
              field: "recurrence",
              before: taskBefore.recurrence,
              after: recurrence,
            }),
          },
        ]
      : []),
    ...(onCompletion !== undefined
      ? [
          {
            apply: (taskLine: string) => {
              return tasks.updateTaskLineOnCompletion({
                taskLine,
                onCompletion,
                config: formatConfig,
              })
            },
            change: formatChange({
              field: "on_completion",
              before: taskBefore.onCompletion,
              after: onCompletion,
            }),
          },
        ]
      : []),
    ...(taskId !== undefined
      ? [
          {
            apply: (taskLine: string) => {
              return tasks.updateTaskLineTaskId({
                taskLine,
                taskId,
                config: formatConfig,
              })
            },
            change: formatChange({
              field: "task_id",
              before: taskBefore.taskId,
              after: taskId,
            }),
          },
        ]
      : []),
    ...(dependsOn !== undefined
      ? [
          {
            apply: (taskLine: string) => {
              return tasks.updateTaskLineDependsOn({
                taskLine,
                dependsOn,
                config: formatConfig,
              })
            },
            change: formatChange({
              field: "depends_on",
              before: formatDependsOnForChange(taskBefore.dependsOn),
              after: formatDependsOnForChange(dependsOn),
            }),
          },
        ]
      : []),
    ...(newBlockId
      ? [
          {
            apply: (taskLine: string) => tasks.assignBlockId({ taskLine, blockId: newBlockId }),
            change: formatChange({
              field: "block_id",
              before: taskBefore.blockId,
              after: newBlockId,
            }),
          },
        ]
      : []),
    ...(newBlockId === null
      ? [
          {
            apply: (taskLine: string) => tasks.removeBlockId(taskLine),
            change: formatChange({ field: "block_id", before: taskBefore.blockId, after: null }),
          },
        ]
      : []),
  ]
  const lineWithFieldEdits = fieldEdits.reduce(
    (taskLine, edit) => edit.apply(taskLine),
    originalTaskLine,
  )
  const editedLine =
    newDescription !== undefined
      ? tasks.replaceTaskLineDescription({ taskLine: lineWithFieldEdits, newDescription })
      : lineWithFieldEdits

  // The parser shows tags from the metadata tail at the end of the
  // description, so a description written back from a read repeats them.
  // Remove the tail's copies.
  const tagDedup = tasks.deduplicateDescriptionTags(editedLine)
  const mutatedLine = tagDedup.taskLine
  const fieldChanges = fieldEdits.map((edit) => edit.change)

  if (newDescription === undefined) {
    return { mutatedLine, lineChanges: fieldChanges, deduplicatedTags: tagDedup.deduplicatedTags }
  }

  const descriptionChange = formatChange({
    field: "description",
    before: taskBefore.description,
    after: tasks.describeTaskLine(mutatedLine),
  })

  return {
    mutatedLine,
    lineChanges: [...fieldChanges, descriptionChange],
    deduplicatedTags: tagDedup.deduplicatedTags,
  }
}

/** A spawned next occurrence and where the body holds it. */
type PlacedSpawn = {
  spawn: Extract<RecurrenceSpawn, { kind: "spawn" }>
  /** The spawn's index in the body lines. */
  insertIndex: number
  /** Written on the line below the completed task (the plugin's
   *  recurrenceOnNextLine setting) instead of the line above it. */
  writtenBelow: boolean
}

/** Puts a completed recurring task's next occurrence on the line beside it:
 *  above by default, directly below with the plugin's recurrenceOnNextLine,
 *  matching how the plugin writes the pair. Without a spawn, the lines and the
 *  task's index come back as they were.
 *
 *  A checklist belongs to the task line right above it. So a spawn written below
 *  takes over the completed task's checklist (in Obsidian too), and a later lane
 *  move takes the completed line alone. The spawn never rides that move:
 *  the next instance stays in the source lane. */
const insertNextOccurrence = ({
  lines,
  taskLineIndex,
  recurrenceSpawn,
  nextBlockId,
  writtenBelow,
}: {
  lines: readonly string[]
  taskLineIndex: number
  recurrenceSpawn: RecurrenceSpawn
  nextBlockId: string | undefined
  writtenBelow: boolean
}): {
  lines: readonly string[]
  taskLineIndex: number
  placedSpawn: PlacedSpawn | undefined
} => {
  if (recurrenceSpawn.kind !== "spawn") return { lines, taskLineIndex, placedSpawn: undefined }

  const spawn = spawnWithNextBlockId({ spawn: recurrenceSpawn, nextBlockId })
  const insertIndex = writtenBelow ? taskLineIndex + 1 : taskLineIndex
  return {
    lines: lines.toSpliced(insertIndex, 0, spawn.spawnedLine),
    // A spawn written above the task pushes the task down one line.
    taskLineIndex: writtenBelow ? taskLineIndex : taskLineIndex + 1,
    placedSpawn: { spawn, insertIndex, writtenBelow },
  }
}

/** Removes a task completed under onCompletion "delete", with the lines
 *  nested under it, and writes the note. A spawned next occurrence survives
 *  the removal:
 *  - one written above the task keeps its index;
 *  - one written below takes over the task's nested lines, so only the task
 *    line goes and the spawn moves up by one. */
const deleteTaskOnCompletion = async (
  {
    note,
    lines,
    taskLineIndex,
    placedSpawn,
    recurrenceAdvisory,
    headings,
    lineChanges,
    mutatedLine,
    priorBlockId,
  }: {
    note: TaskNote
    /** The body with the edited task line and any spawn in place. */
    lines: readonly string[]
    /** The completed task's index in `lines`. */
    taskLineIndex: number
    placedSpawn: PlacedSpawn | undefined
    /** Why no next occurrence was written, when the rule gave none. */
    recurrenceAdvisory: string | undefined
    headings: readonly HeadingInfo[]
    lineChanges: readonly string[]
    mutatedLine: string
    priorBlockId: string | null | undefined
  },
  logger: Logger,
): Promise<UpdateTaskResult> => {
  const taskBlockEnd = findTaskBlockEnd(lines, taskLineIndex)
  const deleteCount = taskBlockEnd - taskLineIndex
  const childCount = deleteCount - 1
  const childLabel = childCount === 1 ? "child" : "children"
  const deletionChange =
    childCount > 0
      ? `on_completion: task and ${childCount} ${childLabel} removed (🏁 delete)`
      : "on_completion: task removed (🏁 delete)"

  // A spawn written below the task keeps the task's indentation, so the deleted
  // block is the task line alone, and the spawn moves up by that one line.
  const spawnFinalIndex = (spawn: PlacedSpawn): number => {
    return spawn.writtenBelow ? spawn.insertIndex - deleteCount : spawn.insertIndex
  }

  const nextOccurrence: NextOccurrencePosition | undefined = placedSpawn
    ? buildNextOccurrencePosition({
        bodyStartLine: note.writtenBodyStartLine,
        spawnIndex: spawnFinalIndex(placedSpawn),
        recurrenceSpawn: placedSpawn.spawn,
      })
    : undefined

  const changes = [
    ...lineChanges,
    ...(nextOccurrence ? [nextOccurrenceChange(nextOccurrence)] : []),
    deletionChange,
  ]

  const resultLines = lines.toSpliced(taskLineIndex, deleteCount)

  await writeEditedTaskNote(
    { note, editedBodyLines: resultLines, reportedTasks: { nextOccurrence } },
    logger,
  )

  const headingBefore = headings.findLast((heading) => heading.startLine < taskLineIndex)

  // The task is gone from the written file, so this is the line it held
  // just before removal: counted on the note as read, with a spawn written
  // above the task already counted in taskLineIndex.
  const deletedTaskLine = note.readBodyStartLine + taskLineIndex + 1

  logger.info("task deleted on completion", {
    path: note.path,
    line: deletedTaskLine,
    onCompletion: "delete",
    childrenRemoved: childCount,
  })

  return {
    path: note.path,
    line: deletedTaskLine,
    description: tasks.describeTaskLine(mutatedLine),
    // The line is gone, so block_id is the id it carried before this call.
    block_id: priorBlockId ?? undefined,
    heading: headingBefore?.text,
    next_occurrence: nextOccurrence,
    changes,
    // Every other advisory describes the removed line or checklist items
    // this write never adds, so they are dropped. A recurrence advisory
    // ("rule unreadable, no spawn") stays: the caller needs to know the
    // chain broke.
    ...(recurrenceAdvisory && { advisories: [recurrenceAdvisory] }),
    on_completion_applied: "delete",
  }
}

/** The heading to place the task under, or undefined when the call asks for
 *  no move. Three paths resolve it:
 *   1. Explicit heading param — the first heading with that name. When the
 *      name repeats, moveTaskBlock refuses an integer position and a reorder
 *      within that lane; a move from another lane to its top or bottom
 *      lands under the first heading of that name.
 *   2. Auto-done-lane — completing a top-level Kanban card with no
 *      explicit heading detects the board's done lane.
 *   3. Same-lane reorder — position without a heading or auto-done
 *      resolves the card's current heading so it stays in place.
 *  A heading indented inside the task's own block leaves the note with the
 *  block, so the first two paths never pick one. */
const resolveTargetLane = ({
  targetHeadingParam,
  position,
  status,
  isKanbanBoard,
  isSubtask,
  lines,
  headings,
  taskLineIndex,
}: {
  targetHeadingParam: string | undefined
  position: "top" | "bottom" | number | undefined
  status: TaskStatus | undefined
  isKanbanBoard: boolean
  isSubtask: boolean
  lines: readonly string[]
  headings: readonly HeadingInfo[]
  taskLineIndex: number
}): HeadingInfo | undefined => {
  const taskBlockEnd = findTaskBlockEnd(lines, taskLineIndex)
  const laneHeadings = headings.filter((heading) => {
    return heading.startLine < taskLineIndex || heading.startLine >= taskBlockEnd
  })

  if (targetHeadingParam !== undefined) {
    const namedHeading = laneHeadings.find((heading) => heading.text === targetHeadingParam)

    if (namedHeading) return namedHeading

    throw headingNotFoundError({ heading: targetHeadingParam, availableHeadings: laneHeadings })
  }

  const movesToDoneLane = status === "done" && isKanbanBoard && !isSubtask

  if (movesToDoneLane) return detectDoneLane(lines, laneHeadings)
  if (!position) return undefined

  // Kept as a HeadingInfo (not .text) so an empty-named heading is not
  // misread as "above all headings."
  const currentHeading = laneHeadings.findLast((heading) => heading.startLine < taskLineIndex)

  if (!currentHeading) {
    throw new Error("cannot reorder a task that sits above the first heading — pass a heading")
  }
  return currentHeading
}

/** Edits one task line and places the result. The stages, in order:
 *  1. Refuse bad parameters, then find the task on the note as read.
 *  2. Edit the task line in place (editTaskLine).
 *  3. Put the next occurrence of a completed recurring task beside it
 *     (insertNextOccurrence).
 *  4. Either remove a task completed under onCompletion "delete"
 *     (deleteTaskOnCompletion), or move the task to its lane and append
 *     its checklist items, then write the note.
 *
 *  Line numbers shift in two ways. Each splice (the spawn, the lane move,
 *  the checklist append) shifts the lines after it, and the write can add a
 *  line above the body (TaskNote's writtenBodyStartLine). So the task is
 *  found and its prior values read on the note as read, and lines reported
 *  for tasks that survive the write are counted on the note as written. */
const updateTask = async (params: UpdateTaskParams, logger: Logger): Promise<UpdateTaskResult> => {
  const {
    vaultPath,
    path,
    statusRegistry,
    blockId,
    line,
    expectedDescription,
    status,
    onCompletion,
    heading: targetHeadingParam,
    position,
    format,
    addSubtasks,
    assignBlockId: newBlockId,
    nextBlockId,
  } = params

  assertUpdateTaskParams(params)

  const fullPath = resolveNotePath({ vaultPath, path })

  // eslint-disable-next-line complexity -- this function is over the limit; split it before adding a branch
  return withExclusiveFileLock(fullPath, async () => {
    const note = await readNoteForTaskEdit({ vaultPath, path, fullPath })
    const { bodyLines, isKanbanBoard } = note
    const headings = parseHeadings(bodyLines)

    const taskLineIndex = locateTaskLine({
      bodyLines,
      bodyStartLine: note.readBodyStartLine,
      blockId,
      line,
      path,
      statusRegistry,
    })
    const originalTaskLine = bodyLines[taskLineIndex]

    // Unreachable, since locateTaskLine returns an index inside bodyLines;
    // narrows the line to a string.
    if (!originalTaskLine) {
      throw new Error(`task line index ${taskLineIndex} out of bounds`)
    }
    rejectNonTaskCheckbox({ taskLine: originalTaskLine, statusRegistry })

    const pluginConfig = await readTaskFormatConfig(vaultPath, logger)
    const formatConfig = {
      ...pluginConfig,
      taskFormat: format ?? pluginConfig.taskFormat,
      statusRegistry,
    }

    // Prior field values, so every `changes` entry can state before → after.
    // Parsed from the whole note so `depth` counts task ancestors the way
    // the index does — raw indentation would call a checklist item under a
    // plain bullet a sub-task while the index lists it as top-level.
    // extractTasks numbers lines from the top of the file with the same
    // findBodyStartLine, so its `line` matches taskFileLine.
    const taskFileLine = note.readBodyStartLine + taskLineIndex + 1
    const taskBefore = tasks
      .extractTasks(note.fileContent, statusRegistry)
      .find((task) => task.line === taskFileLine)

    // locateTaskLine and rejectNonTaskCheckbox apply extractTasks' exclusions
    // (fences, comments, NON_TASK checkboxes), so this fires only if the two
    // scans disagree
    if (!taskBefore) {
      throw new Error(`task line index ${taskLineIndex} does not parse as a task`)
    }

    // A line number from an earlier listing can point at a different task
    // once another write shifts the note.
    // - The listing and an update result both take a description from
    //   parseTaskMetadata, which trims its ends.
    // - The caller's value is trimmed the same way and then compared exactly,
    //   so an empty or whitespace-only value matches a task with no text.
    const descriptionDiffers =
      expectedDescription !== undefined && taskBefore.description !== expectedDescription.trim()

    if (descriptionDiffers) {
      throw new Error(`the task at line ${taskFileLine} in "${path}" has a different description`)
    }

    const isSubtask = taskBefore.depth > 0

    // A sub-task's placement is its parent's — neither a heading move
    // nor a position reorder applies.
    if (targetHeadingParam !== undefined && isSubtask) {
      throw new Error(
        "cannot move a sub-task to a heading — the parent's heading determines placement",
      )
    }
    if (position && isSubtask) {
      throw new Error("cannot reposition a sub-task — the parent's position determines placement")
    }
    // Indent, not depth: the Kanban plugin copies an id from any indented line inside
    // a card, including a task under a plain bullet or a NON_TASK card, which
    // the index lists at depth 0.
    const isIndentedKanbanLine = isKanbanBoard && tasks.getStructuralIndent(originalTaskLine) > 0

    if (newBlockId && isIndentedKanbanLine) {
      throw new Error(
        `assignBlockId is not allowed on an indented line on a Kanban board — ${KANBAN_INDENTED_ID_REASON}`,
      )
    }
    if (newBlockId) {
      validateBlockId({ blockId: newBlockId, bodyLines, excludeLineIndex: taskLineIndex })
    }
    // The next occurrence copies the task line's indentation.
    if (nextBlockId !== undefined && isIndentedKanbanLine) {
      throw new Error(
        `nextBlockId is not allowed on an indented line on a Kanban board — ${KANBAN_INDENTED_ID_REASON}`,
      )
    }
    if (isKanbanBoard && addSubtasks) {
      rejectKanbanChecklistBlockIds(addSubtasks)
    }

    const today = DateTime.now().toISODate()
    const { mutatedLine, lineChanges, deduplicatedTags } = editTaskLine({
      params,
      originalTaskLine,
      taskBefore,
      formatConfig,
      today,
    })

    // On an indented board line, description text ending in ` ^id` is
    // refused unless that id is the one the line keeps. There, the kept id
    // depends on assignBlockId:
    // - a string was refused above;
    // - null keeps no id, so text restoring the old one is refused, since
    //   `changes` reports that id removed;
    // - an absent assignBlockId keeps the line's own id.
    const writtenBlockId = trailingBlockIdOf(mutatedLine)
    const keptBlockId = newBlockId === null ? null : taskBefore.blockId
    const addsBlockIdToIndentedKanbanLine =
      isIndentedKanbanLine && writtenBlockId !== undefined && writtenBlockId !== keptBlockId

    if (addsBlockIdToIndentedKanbanLine) {
      throw new Error(
        `description ends in a block ID (^${writtenBlockId}), which is not allowed on an indented line on a Kanban board — ${KANBAN_INDENTED_ID_REASON}`,
      )
    }

    const tagDedupAdvisories = deduplicatedTags.map((tag) => {
      return `tag: "${tag}" appeared in both the description and the metadata tail — deduplicated to one copy`
    })

    const recurrenceSpawn = resolveRecurrenceSpawn({
      status,
      taskBefore,
      editedTaskLine: mutatedLine,
      today,
      config: formatConfig,
    })

    const noNextOccurrenceText =
      recurrenceSpawn.kind === "spawn" ? undefined : describeNoNextOccurrence(recurrenceSpawn)
    const recurrenceAdvisory = noNextOccurrenceText?.advisory

    if (nextBlockId !== undefined && noNextOccurrenceText) {
      throw new Error(
        `nextBlockId was given, but this update creates no next occurrence: ${noNextOccurrenceText.reason}`,
      )
    }

    const linesWithEdits = bodyLines.with(taskLineIndex, mutatedLine)

    // Checked against the note as read, the task's own current id included,
    // so an id this call removes or deletes cannot move to the spawn and
    // retarget existing links. Checked against the edited lines too, so it
    // cannot repeat this call's assignBlockId.
    if (nextBlockId !== undefined) {
      validateBlockId({ blockId: nextBlockId, bodyLines })
      validateBlockId({ blockId: nextBlockId, bodyLines: linesWithEdits })
    }

    const {
      lines: linesWithSpawn,
      taskLineIndex: completedIndexAfterSpawn,
      placedSpawn,
    } = insertNextOccurrence({
      lines: linesWithEdits,
      taskLineIndex,
      recurrenceSpawn,
      nextBlockId,
      writtenBelow: formatConfig.recurrenceOnNextLine,
    })

    // The spawn insert shifts every heading below it by one line — the lane
    // move must see re-parsed positions or it lands on a stale boundary.
    const headingsAfterSpawn = placedSpawn ? parseHeadings(linesWithSpawn) : headings

    // onCompletion "delete": the Tasks plugin removes the completed
    // instance when the field says "delete". Only on a genuine transition
    // to done — not on updates to an already-done task, and not on
    // cancellation. When onCompletion is submitted in the same call, the
    // submitted value takes precedence, a null that clears it included —
    // setting "keep" while completing a "delete" task must not delete the
    // task.
    const effectiveOnCompletion =
      onCompletion !== undefined ? onCompletion : taskBefore.onCompletion
    const shouldDeleteOnCompletion =
      status === "done" &&
      taskBefore.status !== "done" &&
      effectiveOnCompletion?.toLowerCase() === "delete"

    // addSubtasks is not applied, because its checklist would sit under a
    // removed task.
    if (shouldDeleteOnCompletion) {
      return deleteTaskOnCompletion(
        {
          note,
          lines: linesWithSpawn,
          taskLineIndex: completedIndexAfterSpawn,
          placedSpawn,
          recurrenceAdvisory,
          headings: headingsAfterSpawn,
          lineChanges,
          mutatedLine,
          priorBlockId: taskBefore.blockId,
        },
        logger,
      )
    }

    const advisories = [
      ...(recurrenceAdvisory ? [recurrenceAdvisory] : []),
      ...roundTripAdvisories({
        taskLine: mutatedLine,
        priorTaskLine: originalTaskLine,
        submitted: {
          ...submittedUpdateFields(params),
          ...statusImpliedDateFields({ status, config: formatConfig, today }),
        },
      }),
      ...subtaskRoundTripAdvisories(addSubtasks ?? []),
      ...tagDedupAdvisories,
    ]

    const targetHeading = resolveTargetLane({
      targetHeadingParam,
      position,
      status,
      isKanbanBoard,
      isSubtask,
      lines: linesWithSpawn,
      headings: headingsAfterSpawn,
      taskLineIndex: completedIndexAfterSpawn,
    })

    // A spawn can add a card to the task's lane, so the position reported
    // as `before` is counted on the lines before the spawn. That count is
    // taken when a spawn was written and any position is requested, for a
    // task under a heading.
    const preSpawnHeading =
      placedSpawn && position
        ? headings.findLast((heading) => heading.startLine < taskLineIndex)
        : undefined
    const beforePositionInLane = preSpawnHeading
      ? positionOfTaskInLane({
          lines: linesWithEdits,
          heading: preSpawnHeading,
          taskLineIndex,
          statusRegistry,
        })
      : undefined

    const moved = targetHeading
      ? moveTaskBlock({
          lines: linesWithSpawn,
          taskLineIndex: completedIndexAfterSpawn,
          targetHeading,
          headings: headingsAfterSpawn,
          statusRegistry,
          ...(position && { position }),
          ...(beforePositionInLane !== undefined && { beforePosition: beforePositionInLane }),
        })
      : {
          lines: linesWithSpawn,
          taskLineIndex: completedIndexAfterSpawn,
          changes: [],
          movedBlockLength: undefined,
        }

    // Checklist items go after every parent-line edit and the move, so they
    // land under the card's final position.
    const withSubtasks = addSubtasks
      ? appendSubtasks({
          lines: moved.lines,
          taskLineIndex: moved.taskLineIndex,
          descriptions: addSubtasks,
          bodyStartLine: note.writtenBodyStartLine,
          statusRegistry,
        })
      : {
          lines: moved.lines,
          subtaskPositions: undefined,
          change: undefined,
          checklistSplice: undefined,
        }

    const resultLines = withSubtasks.lines
    const finalTaskIndex = moved.taskLineIndex
    const subtaskPositions = withSubtasks.subtaskPositions

    const moveSplice =
      moved.movedBlockLength !== undefined
        ? {
            moveStart: completedIndexAfterSpawn,
            movedBlockLength: moved.movedBlockLength,
            insertAt: moved.taskLineIndex,
          }
        : undefined
    const nextOccurrence: NextOccurrencePosition | undefined = placedSpawn
      ? buildNextOccurrencePosition({
          bodyStartLine: note.writtenBodyStartLine,
          spawnIndex: spawnIndexAfterSplices({
            spawnIndex: placedSpawn.insertIndex,
            laneMove: moveSplice,
            subtaskAppend: withSubtasks.checklistSplice,
          }),
          recurrenceSpawn: placedSpawn.spawn,
        })
      : undefined

    const changes = [
      ...lineChanges,
      ...moved.changes,
      withSubtasks.change,
      ...(nextOccurrence ? [nextOccurrenceChange(nextOccurrence)] : []),
    ].filter((change) => change !== undefined)

    const finalTaskLine = resultLines[finalTaskIndex]

    // Unreachable, since the move reports the task's index in its own lines
    // and the checklist append adds lines only below the task; narrows the
    // line to a string.
    if (!finalTaskLine) {
      throw new Error(`task line index ${finalTaskIndex} out of bounds`)
    }

    const finalLine = note.writtenBodyStartLine + finalTaskIndex + 1

    await writeEditedTaskNote(
      {
        note,
        editedBodyLines: resultLines,
        reportedTasks: { taskLineNumber: finalLine, subtasks: subtaskPositions, nextOccurrence },
      },
      logger,
    )

    const finalBlockId = trailingBlockIdOf(finalTaskLine)
    const finalHeading = parseHeadings(resultLines).findLast(
      (heading) => heading.startLine < finalTaskIndex,
    )

    logger.info("task updated", {
      path,
      line: finalLine,
      changes,
    })

    return {
      path,
      line: finalLine,
      description: tasks.describeTaskLine(finalTaskLine),
      block_id: finalBlockId,
      heading: finalHeading?.text,
      subtasks: subtaskPositions,
      next_occurrence: nextOccurrence,
      changes,
      ...(advisories.length > 0 && { advisories }),
    }
  })
}

// ── Public surface ──────────────────────────────────────────────

export const taskMutations = {
  createTask,
  updateTask,
}
