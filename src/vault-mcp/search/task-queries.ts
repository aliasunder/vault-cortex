// Lists the indexed tasks by structured filters and sort keys, and finds them by their words and
// meaning, behind vault_list_tasks.

import type { Logger } from "../../logger.js"
import { assertPathHasExtension } from "../../utils/assert-path-has-extension.js"
import { embedQueryForKnn } from "./embedder.js"
import {
  folderLikePattern,
  nestedTagLikePattern,
  NESTED_TAG_PREDICATE_SQL,
  rowToTaskEntry,
} from "./search-helpers.js"
import type {
  DateFilter,
  ListTasksResult,
  SearchTasksResult,
  TaskEntry,
  TaskPriorityFilter,
  TaskRow,
  TaskSortKey,
  TaskStatusFilter,
} from "./search-index.js"
import { assertFilterDate, type SearchQueryContext } from "./search-queries.js"
import { rankByText } from "./task-tag-texts.js"

// ── Filters ────────────────────────────────────────────────────

/** The filters a task query takes. They AND-combine, and an absent filter or an empty array keeps
 *  every task. */
type TaskFilters = {
  status?: TaskStatusFilter | TaskStatusFilter[] | undefined
  due?: DateFilter | undefined
  scheduled?: DateFilter | undefined
  start?: DateFilter | undefined
  done?: DateFilter | undefined
  created?: DateFilter | undefined
  cancelled?: DateFilter | undefined
  priority?: TaskPriorityFilter[] | undefined
  folder?: string | undefined
  tag?: string | undefined
  heading?: string | string[] | undefined
  path?: string | undefined
  topLevelOnly?: boolean | undefined
}

/** One condition over the tasks table `t`, with the values it binds. */
type TaskCondition = { sql: string; boundValues: readonly unknown[] }

const CONCRETE_STATUSES = ["todo", "in_progress", "done", "cancelled"] as const

/** The concrete statuses a filter value stands for. */
const expandStatusFilter = (
  status: TaskStatusFilter,
): ReadonlyArray<(typeof CONCRETE_STATUSES)[number]> => {
  if (status === "all") return CONCRETE_STATUSES
  if (status === "not_done") return ["todo", "in_progress"]
  return [status]
}

const buildStatusConditions = (
  status: TaskStatusFilter | readonly TaskStatusFilter[],
): TaskCondition[] => {
  const statusValues = typeof status === "string" ? [status] : status

  // Deduplicated so ["not_done", "todo"] doesn't bind "todo" twice
  const concreteStatuses = [...new Set(statusValues.flatMap(expandStatusFilter))]
  const coversAllStatuses = CONCRETE_STATUSES.every((concreteStatus) => {
    return concreteStatuses.includes(concreteStatus)
  })
  const needsStatusFilter = concreteStatuses.length > 0 && !coversAllStatuses

  if (!needsStatusFilter) return []
  return [
    {
      sql: `t.status IN (${concreteStatuses.map(() => "?").join(", ")})`,
      boundValues: concreteStatuses,
    },
  ]
}

const TASK_DATE_COLUMNS = ["due", "scheduled", "start", "done", "created", "cancelled"] as const

/** A date filter only ever matches tasks that have that date: an SQL comparison with NULL is never
 *  true, so undated tasks drop out. `column` names the SQL column, safe to interpolate because its
 *  type allows only the six names above, and names the filter in assertFilterDate's messages. */
const buildDateConditions = (
  column: (typeof TASK_DATE_COLUMNS)[number],
  filter: DateFilter | undefined,
): TaskCondition[] => {
  const bounds = [
    { name: "on", operator: "=", date: filter?.on },
    { name: "before", operator: "<", date: filter?.before },
    { name: "after", operator: ">", date: filter?.after },
  ]

  return bounds.flatMap(({ name, operator, date }) => {
    if (date === undefined) return []

    assertFilterDate(date, `${column}.${name}`)
    return [{ sql: `t.${column} ${operator} ?`, boundValues: [date] }]
  })
}

/** Priority values OR-combine, since a task has exactly one level. "none" selects tasks with no
 *  priority signifier, stored as NULL. */
const buildPriorityConditions = (priorities: readonly TaskPriorityFilter[]): TaskCondition[] => {
  if (priorities.length === 0) return []

  const namedLevels = priorities.filter((level) => level !== "none")
  const clauses = [
    ...(namedLevels.length > 0 ? [`t.priority IN (${namedLevels.map(() => "?").join(", ")})`] : []),
    ...(priorities.includes("none") ? ["t.priority IS NULL"] : []),
  ]
  return [{ sql: `(${clauses.join(" OR ")})`, boundValues: namedLevels }]
}

const buildHeadingConditions = (heading: string | readonly string[]): TaskCondition[] => {
  const headings = typeof heading === "string" ? [heading] : heading

  if (headings.length === 0) return []
  return [{ sql: `t.heading IN (${headings.map(() => "?").join(", ")})`, boundValues: headings }]
}

const buildPathConditions = (path: string): TaskCondition[] => {
  assertPathHasExtension(path, ".md")
  return [{ sql: "t.note_path = ?", boundValues: [path] }]
}

/** The WHERE clause (empty without a condition) that keeps the tasks every filter matches, over
 *  `tasks t`, with the values it binds. */
const buildTaskFilterSql = (
  filters: Readonly<TaskFilters>,
): { whereClause: string; boundValues: unknown[] } => {
  const { status, priority, folder, tag, heading, path, topLevelOnly } = filters
  const conditions: TaskCondition[] = [
    ...(status === undefined ? [] : buildStatusConditions(status)),
    ...TASK_DATE_COLUMNS.flatMap((column) => buildDateConditions(column, filters[column])),
    ...(priority === undefined ? [] : buildPriorityConditions(priority)),
    ...(folder === undefined
      ? []
      : [{ sql: "t.note_path LIKE ? ESCAPE '\\'", boundValues: [folderLikePattern(folder)] }]),
    // A tag also matches the tags nested under it, in any letter case: "project" matches the stored
    // task tags project and project/vault-cortex (kept without "#")
    ...(tag === undefined
      ? []
      : [
          {
            sql: `EXISTS (SELECT 1 FROM json_each(t.tags) WHERE ${NESTED_TAG_PREDICATE_SQL})`,
            boundValues: [nestedTagLikePattern(tag)],
          },
        ]),
    ...(heading === undefined ? [] : buildHeadingConditions(heading)),
    ...(path === undefined ? [] : buildPathConditions(path)),
    ...(topLevelOnly ? [{ sql: "t.depth = 0", boundValues: [] }] : []),
  ]

  if (conditions.length === 0) return { whereClause: "", boundValues: [] }
  return {
    whereClause: `WHERE ${conditions.map((condition) => condition.sql).join(" AND ")}`,
    boundValues: conditions.flatMap((condition) => condition.boundValues),
  }
}

// ── Sorting ────────────────────────────────────────────────────

/** Date cascade priority — when the primary sort date is NULL, fall through
 *  to the next most-actionable date so dateless tasks still sort meaningfully
 *  instead of landing in arbitrary file-path order. Each date key cascades
 *  through the remaining columns in urgency order (due → scheduled → start →
 *  created), then note mtime as a final recency tiebreaker before file
 *  position. `done` is a terminal-state date that doesn't cascade — it
 *  stands alone with an mtime tiebreaker. */
const DATE_CASCADE: Record<string, readonly string[]> = {
  due: ["scheduled", "start", "created"],
  scheduled: ["due", "start", "created"],
  start: ["due", "scheduled", "created"],
  created: ["due", "scheduled", "start"],
}

/** Sort keys that default to descending — "most recent first" is the natural
 *  view for "what did I start/create/finish lately?". The remaining keys
 *  ("due", "scheduled") default ascending — soonest deadline first (overdue
 *  triage). "priority" also defaults ascending (highest priority first). */
const DESCENDING_BY_DEFAULT: ReadonlySet<string> = new Set(["start", "created", "done"])

const toSqlDirection = (direction: "asc" | "desc" | undefined): "ASC" | "DESC" | undefined => {
  if (direction === undefined) return undefined
  return direction === "desc" ? "DESC" : "ASC"
}

/** Date sorts put NULLs last and cascade through related task dates.
 *  - An explicit direction applies to every task-date column.
 *  - Without one, each task-date column uses its natural default.
 *  - Note mtime stays descending as the final recency tiebreaker. */
const buildDateOrderBy = (
  column: string,
  explicitDirection: "ASC" | "DESC" | undefined,
): string => {
  const directionFor = (dateColumn: string): "ASC" | "DESC" => {
    return explicitDirection ?? (DESCENDING_BY_DEFAULT.has(dateColumn) ? "DESC" : "ASC")
  }

  const cascade = DATE_CASCADE[column]
  const primary = `t.${column} IS NULL, t.${column} ${directionFor(column)}`

  if (cascade === undefined) {
    return `${primary}, n.mtime DESC`
  }
  const fallbacks = cascade
    .map((dateColumn) => `t.${dateColumn} IS NULL, t.${dateColumn} ${directionFor(dateColumn)}`)
    .join(", ")
  return `${primary}, ${fallbacks}, n.mtime DESC`
}

/** ORDER BY fragment per sort key. Values are trusted SQL assembled from the
 *  whitelisted TaskSortKey union — never raw user input. Date keys cascade
 *  through related date columns so dateless tasks sort by the next available
 *  date rather than falling to arbitrary file-path order; when direction is
 *  omitted each cascade column uses its own default so the primary field's
 *  direction doesn't bleed into unrelated fallbacks. Priority maps levels
 *  to the plugin's numeric order (highest=0 … lowest=5, none=3 between medium
 *  and low, the ELSE arm since none is stored as NULL). Position sorts by file
 *  path then line number — the natural order for Kanban boards. */
const TASK_ORDER_BY: Record<
  TaskSortKey,
  (explicitDirection: "ASC" | "DESC" | undefined) => string
> = {
  due: (direction) => buildDateOrderBy("due", direction),
  scheduled: (direction) => buildDateOrderBy("scheduled", direction),
  start: (direction) => buildDateOrderBy("start", direction),
  created: (direction) => buildDateOrderBy("created", direction),
  done: (direction) => buildDateOrderBy("done", direction),
  priority: (direction) =>
    `CASE t.priority WHEN 'highest' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 4 WHEN 'lowest' THEN 5 ELSE 3 END ${direction ?? "ASC"}`,
  note_mtime: (direction) => `n.mtime ${direction ?? "DESC"}`,
  position: (direction) => {
    const sortDirection = direction ?? "ASC"
    return `n.path ${sortDirection}, t.line ${sortDirection}`
  },
}

// ── Queries ────────────────────────────────────────────────────

/** The LIMIT value for a requested limit. SQLite rejects a non-integer LIMIT binding with a cryptic
 *  "datatype mismatch" error, so a fractional limit is floored instead. */
const toSqlLimit = (requestedLimit: number): number => Math.max(0, Math.floor(requestedLimit))

/** Reads the tasks `whereClause` keeps, in `orderBy` order. The clause is over `tasks t`, or empty. */
const readTaskEntries = (
  context: SearchQueryContext,
  params: {
    whereClause: string
    boundValues: readonly unknown[]
    orderBy: string
    limit: number
  },
): TaskEntry[] => {
  // - A note is a Kanban board when its kanban-plugin property is truthy, the plugin's own test, so
  //   false, 0, "" and an empty property are not boards. A board's tasks need lane moves (not
  //   checkbox toggles) to complete.
  // - The children join aggregates each task's DIRECT children over the whole tasks table, outside
  //   the WHERE, so a card's checklist progress is unaffected by the query's filters.
  // - The join's group key (note_path, parent_line) is unique per parent, so it never multiplies
  //   rows.
  const sql = `
    SELECT t.note_path, t.line, t.status_char, t.status, t.description,
           t.created, t.scheduled, t.start, t.due, t.done, t.cancelled,
           t.priority, t.recurrence, t.on_completion, t.task_id, t.depends_on,
           t.tags, t.block_id, t.heading, t.folder,
           t.depth, t.parent_line, t.parent_block_id,
           COALESCE(children.subtask_done, 0) AS subtask_done,
           COALESCE(children.subtask_total, 0) AS subtask_total,
           COALESCE(json_extract(n.properties, '$.kanban-plugin') NOT IN (0, ''), 0) AS is_kanban_task,
           n.kanban_done_lanes
    FROM tasks t
    JOIN notes n ON n.path = t.note_path
    LEFT JOIN (
      SELECT note_path, parent_line,
             SUM(status = 'done') AS subtask_done,
             COUNT(*) AS subtask_total
      FROM tasks
      WHERE parent_line IS NOT NULL
      GROUP BY note_path, parent_line
    ) children ON children.note_path = t.note_path
               AND children.parent_line = t.line
    ${params.whereClause}
    ORDER BY ${params.orderBy}, t.note_path ASC, t.line ASC
    LIMIT ?
  `
  const rows = context.db.prepare<unknown[], TaskRow>(sql).all(...params.boundValues, params.limit)
  return rows.map(rowToTaskEntry)
}

/** Lists indexed tasks with structured filters and sorting. The default view is actionable work
 *  (not_done = todo + in_progress), sorted overdue-first (due ascending, dateless last). Returns
 *  the total match count alongside the limited page so callers can tell "50 of 338" from
 *  "all 50". */
export const listTasks = (
  context: SearchQueryContext,
  params: TaskFilters & {
    limit?: number | undefined
    sortBy?: TaskSortKey | undefined
    sortDirection?: "asc" | "desc" | undefined
  },
  logger: Logger,
): ListTasksResult => {
  const { limit: requestedLimit, sortBy = "due", sortDirection, ...filters } = params
  const status = filters.status ?? "not_done"
  const { whereClause, boundValues } = buildTaskFilterSql({ ...filters, status })
  const limit = toSqlLimit(requestedLimit ?? 50)

  const countRow = context.db
    .prepare<unknown[], { total: number }>(`SELECT COUNT(*) as total FROM tasks t ${whereClause}`)
    .get(...boundValues)

  // An aggregate query with no GROUP BY returns exactly one row, even over an
  // empty table.
  if (!countRow) throw new Error("task count query returned no row")
  const { total } = countRow

  const taskEntries = readTaskEntries(context, {
    whereClause,
    boundValues,
    orderBy: TASK_ORDER_BY[sortBy](toSqlDirection(sortDirection)),
    limit,
  })

  logger.info("list tasks", { status, sortBy, resultCount: taskEntries.length, total })
  return { total, tasks: taskEntries }
}

/** How many tasks a query returns by default, as vault_search does. */
const DEFAULT_TASK_SEARCH_LIMIT = 20

// The next two build one identifier for a task, from its note's path and its line. SQL builds it
// for every candidate and TypeScript for each task read back, so a change to one goes in both.
// - The line is padded, so tasks that match equally well rank in board order.
// - NUL separates the two parts, because it cannot appear in a path.
const TASK_IDENTIFIER_SQL = "t.note_path || char(0) || printf('%09d', t.line)"

const toTaskIdentifier = (task: { path: string; line: number }): string => {
  return `${task.path}\u0000${String(task.line).padStart(9, "0")}`
}

/** Finds the tasks nearest a query, best first, among those the filters keep.
 *  - Every status is searched by default, because a finished task left out without a sign reads as
 *    "no such task".
 *  - `sortBy` orders the tasks `limit` kept. It never chooses them, and `sortDirection` does
 *    nothing without it. */
export const searchTasks = async (
  context: SearchQueryContext,
  params: TaskFilters & {
    query: string
    limit?: number | undefined
    sortBy?: TaskSortKey | undefined
    sortDirection?: "asc" | "desc" | undefined
  },
  logger: Logger,
): Promise<SearchTasksResult> => {
  const { query, limit: requestedLimit, sortBy, sortDirection, ...filters } = params

  // Built before the model runs, so a filter that is refused costs no inference
  const { whereClause, boundValues } = buildTaskFilterSql(filters)
  const limit = toSqlLimit(requestedLimit ?? DEFAULT_TASK_SEARCH_LIMIT)

  // The only await. Ranking and reading the rows then see one state of the index, so a task's line
  // still names it when its row is read.
  const queryEmbedding = await embedQueryForKnn(context.vector.embedder, query, logger)

  const { identifiers, searchMode } = rankByText(context.db, {
    query,
    queryEmbedding,
    candidatesSql: `
      SELECT ${TASK_IDENTIFIER_SQL} AS identifier, t.description AS text
      FROM tasks t ${whereClause}
    `,
    candidatesBoundValues: boundValues,
  })
  const nearestIdentifiers = identifiers.slice(0, limit)

  const nearestTasks = readTaskEntries(context, {
    whereClause: `WHERE ${TASK_IDENTIFIER_SQL} IN (SELECT value FROM json_each(?))`,
    boundValues: [JSON.stringify(nearestIdentifiers)],
    // Without sortBy any order does, because the tasks are put in ranked order below
    orderBy: TASK_ORDER_BY[sortBy ?? "position"](toSqlDirection(sortDirection)),
    limit,
  })
  const taskByIdentifier = new Map(nearestTasks.map((task) => [toTaskIdentifier(task), task]))
  const taskEntries = sortBy
    ? nearestTasks
    : nearestIdentifiers.flatMap((identifier) => taskByIdentifier.get(identifier) ?? [])

  logger.info("search tasks", { query, searchMode, sortBy, resultCount: taskEntries.length })
  return { tasks: taskEntries, search_mode: searchMode }
}
