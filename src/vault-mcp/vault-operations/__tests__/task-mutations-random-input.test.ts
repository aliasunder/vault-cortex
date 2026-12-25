import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { recordingLogger } from "../../../__tests__/helpers/recording-logger.js"
import {
  DISK_PROPERTY_TIMEOUT_MS,
  fixedRuns,
  lineBreak,
  lineWithTopLevelComment,
  plainWords,
} from "../../obsidian-markdown/__tests__/helpers/random-markdown.js"
import { taskFields, taskFormat } from "../../obsidian-markdown/__tests__/helpers/random-tasks.js"
import { findBodyStartLine, splitPropertiesBlock } from "../../obsidian-markdown/frontmatter.js"
import { findLineKinds, splitIntoLines, type LineKind } from "../../obsidian-markdown/lines.js"
import { DEFAULT_STATUS_REGISTRY, tasks, type ParsedTask } from "../../obsidian-markdown/tasks.js"
import { taskMutations } from "../task-mutations.js"
import { captureRejection } from "./helpers/capture-rejection.js"
import { createTempVault } from "./helpers/create-temp-vault.js"

// ── Random boards ───────────────────────────────────────────────

const LANES = ["Active", "Waiting", "Done"] as const

/** A card, some with a code block under them that nothing closes there. */
const card = fc
  .tuple(
    fc.constantFrom("- [ ] ", "- [/] ", "- [x] ", "  - [ ] "),
    plainWords,
    fc.constantFrom("", " 📅 2026-02-03", " 🔁 every week 📅 2026-02-03"),
    fc.constantFrom("", "", "", "\n  ```"),
  )
  .map((parts) => parts.join(""))

const laneLines = fc.array(fc.oneof(card, lineWithTopLevelComment), { maxLength: 8 })

/** A note with three lanes of cards among other Markdown. Some are Kanban boards. */
const board = fc
  .tuple(
    fc.constantFrom("", "---\nkanban-plugin: board\n---\n"),
    fc.tuple(laneLines, laneLines, laneLines),
    lineBreak,
  )
  .map(([propertiesBlock, linesByLane, noteLineBreak]) => {
    const bodyLines = linesByLane.flatMap((lines, laneIndex) => [
      `## ${LANES[laneIndex]}`,
      ...lines,
    ])
    return `${propertiesBlock}${bodyLines.join("\n")}\n`.replaceAll("\n", noteLineBreak)
  })

const lane = fc.constantFrom(...LANES)
const position = fc.constantFrom<"top" | "bottom" | number>("top", "bottom", 1, 2, 9)
const subtaskTexts = fc.array(plainWords, { minLength: 1, maxLength: 2 })

// ── Reading a board back ────────────────────────────────────────

const readBodyLineKinds = (content: string): LineKind[] => {
  return findLineKinds(splitIntoLines(splitPropertiesBlock(content).body))
}

/** Whether a line of the file is inside a comment, where no reader lists a task. */
const isCommentLine = (content: string, fileLine: number): boolean => {
  return readBodyLineKinds(content)[fileLine - findBodyStartLine(content) - 1] === "comment"
}

/** What identifies a task that a write should have left alone. */
const describeTask = ({ description, status, blockId, dueDate }: ParsedTask): string => {
  return JSON.stringify({ description, status, blockId, dueDate })
}

const pickAt = <Item>(items: readonly Item[], index: number): Item | undefined => {
  return items[index % items.length]
}

/** The refusals these inputs can meet. */
const EXPECTED_REFUSAL =
  /^nothing was written: (?:the task|a subtask|the next occurrence) would be inside (?:a|the) code block|^heading "(?:Active|Waiting|Done)" not found(?:; | after line removal$)|the heading appears \d+ times; rename one section|^no done lane detected$/

const createBoardFile = async () => {
  // Keeps the log lines of every run out of a failure's output
  const logger = recordingLogger([])
  const vaultPath = await createTempVault("task-mutations-random-input-")
  const filePath = join(vaultPath, "Board.md")
  const noteParams = { vaultPath, path: "Board.md", statusRegistry: DEFAULT_STATUS_REGISTRY }

  return {
    logger,
    noteParams,
    write: (content: string) => writeFile(filePath, content),
    read: () => readFile(filePath, "utf8"),
  }
}

// ── createTask ──────────────────────────────────────────────────

describe("createTask on random notes", () => {
  it(
    "adds a task and checklist that the reader lists, or changes nothing and says why",
    { timeout: DISK_PROPERTY_TIMEOUT_MS },
    async () => {
      const { logger, noteParams, write, read } = await createBoardFile()
      const outcomes = new Set<string>()

      const placement = fc.oneof(
        fc.record({ heading: lane, position }),
        fc.record({ parentIndex: fc.nat() }),
      )
      await fc.assert(
        fc.asyncProperty(
          board,
          placement,
          taskFields,
          taskFormat,
          subtaskTexts,
          async (content, place, fields, format, subtasks) => {
            await write(content)
            const tasksBefore = tasks.extractTasks(content)
            const parent =
              "parentIndex" in place ? pickAt(tasksBefore, place.parentIndex) : undefined

            fc.pre("heading" in place || parent !== undefined)

            // A sub-task on a Kanban board takes no block id
            const isKanbanSubtask = parent !== undefined && content.includes("kanban-plugin")
            const { created: _created, blockId: _blockId, ...submittedFields } = fields
            const blockId = isKanbanSubtask ? undefined : "new-card"
            const creation = taskMutations.createTask(
              {
                ...noteParams,
                ...submittedFields,
                blockId,
                format,
                subtasks,
                ...("heading" in place ? place : { parentLine: parent?.line }),
              },
              logger,
            )
            const [settled] = await Promise.allSettled([creation])

            outcomes.add(settled.status)

            if (settled.status === "rejected") {
              expect(await captureRejection(creation)).toMatchObject({
                message: expect.stringMatching(EXPECTED_REFUSAL),
              })
              expect(await read()).toBe(content)
              return
            }

            const { line, subtasks: writtenSubtasks = [] } = settled.value
            const contentAfter = await read()

            if (isCommentLine(contentAfter, line)) return
            const newLines = [line, ...writtenSubtasks.map((subtask) => subtask.line)]
            const tasksAfter = tasks.extractTasks(contentAfter)
            const newTasks = tasksAfter.filter((task) => newLines.includes(task.line))
            const otherTasks = tasksAfter.filter((task) => !newLines.includes(task.line))

            expect(newTasks.map(({ description }) => description)).toEqual([
              fields.description,
              ...subtasks,
            ])
            expect(newTasks[0]).toMatchObject({
              line,
              status: "todo",
              priority: fields.priority ?? null,
              recurrence: fields.recurrence ?? null,
              onCompletion: fields.onCompletion ?? null,
              startDate: fields.start ?? null,
              scheduledDate: fields.scheduled ?? null,
              dueDate: fields.due ?? null,
              taskId: fields.taskId ?? null,
              dependsOn: fields.dependsOn ?? [],
              blockId: blockId ?? null,
            })
            expect(otherTasks.map(describeTask)).toEqual(tasksBefore.map(describeTask))
          },
        ),
        fixedRuns(200),
      )

      // The boards reached both sides of the property
      expect(outcomes).toEqual(new Set(["fulfilled", "rejected"]))
    },
  )
})

// ── updateTask ──────────────────────────────────────────────────

/** The changes one update makes. Each is left out of some updates. */
const anyChanges = fc.record(
  {
    status: fc.constantFrom("todo", "in_progress", "done", "cancelled"),
    description: plainWords,
    due: fc.constantFrom(null, "2026-04-05"),
    addSubtasks: subtaskTexts,
    heading: lane,
    position,
  },
  { requiredKeys: [] },
)

/** Half the updates also complete the card into the first lane, because a
 *  recurring card then leaves its next occurrence behind, below it. */
const taskChanges = fc.tuple(anyChanges, fc.boolean()).map(([changes, completesIntoFirstLane]) => {
  if (!completesIntoFirstLane) return changes
  return { ...changes, status: "done" as const, heading: LANES[0] }
})

describe("updateTask on random notes", () => {
  it(
    "leaves the task and its new lines listed as asked, or changes nothing and says why",
    { timeout: DISK_PROPERTY_TIMEOUT_MS },
    async () => {
      const { logger, noteParams, write, read } = await createBoardFile()
      const outcomes = new Set<string>()

      await fc.assert(
        fc.asyncProperty(board, fc.nat(), taskChanges, async (content, cardIndex, changes) => {
          await write(content)
          const tasksBefore = tasks.extractTasks(content)
          const fileLines = splitIntoLines(content)
          const cards = tasksBefore.filter(({ line }) => fileLines[line - 1]?.startsWith("- ["))
          const updatedCard = pickAt(cards, cardIndex)

          fc.pre(updatedCard !== undefined && Object.keys(changes).length > 0)
          if (!updatedCard) return

          const update = taskMutations.updateTask(
            { ...noteParams, line: updatedCard.line, ...changes },
            logger,
          )
          const [settled] = await Promise.allSettled([update])

          outcomes.add(settled.status)

          if (settled.status === "rejected") {
            expect(await captureRejection(update)).toMatchObject({
              message: expect.stringMatching(EXPECTED_REFUSAL),
            })
            expect(await read()).toBe(content)
            return
          }

          const { line, subtasks = [], next_occurrence: nextOccurrence } = settled.value
          const contentAfter = await read()
          const tasksAfter = tasks.extractTasks(contentAfter)
          const expectListed = (fileLine: number, expected: Partial<ParsedTask>): void => {
            if (isCommentLine(contentAfter, fileLine)) return
            expect(tasksAfter.find((task) => task.line === fileLine)).toMatchObject(expected)
          }

          expectListed(line, {
            description: changes.description ?? updatedCard.description,
            status: changes.status ?? updatedCard.status,
            dueDate: changes.due === undefined ? updatedCard.dueDate : changes.due,
          })
          expect(subtasks.map(({ description }) => description)).toEqual(changes.addSubtasks ?? [])
          for (const subtask of subtasks) {
            expectListed(subtask.line, { description: subtask.description, status: "todo" })
          }
          if (nextOccurrence) {
            outcomes.add("next occurrence")
            expectListed(nextOccurrence.line, {
              description: nextOccurrence.description,
              status: "todo",
            })
          }

          // A moved card takes the lines under it along, and a code block among them
          // changes how the lines around it read
          if (readBodyLineKinds(content).includes("code")) return
          const writtenLines = [
            line,
            nextOccurrence?.line,
            ...subtasks.map((subtask) => subtask.line),
          ]
          const otherTasks = tasksAfter.filter((task) => !writtenLines.includes(task.line))
          const otherTasksBefore = tasksBefore.filter((task) => task !== updatedCard)

          expect(otherTasks.map(describeTask).toSorted()).toEqual(
            otherTasksBefore.map(describeTask).toSorted(),
          )
        }),
        fixedRuns(300),
      )

      // The boards reached every side of the property
      expect(outcomes).toEqual(new Set(["fulfilled", "rejected", "next occurrence"]))
    },
  )
})
