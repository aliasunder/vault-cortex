import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { DEFAULT_STATUS_REGISTRY, tasks } from "../tasks.js"
import { fixedRuns } from "./helpers/property-test-settings.js"
import { taskFields, taskFormat } from "./helpers/random-tasks.js"

describe("buildTaskLine on random fields", () => {
  it("writes a line that lists as a task with the same fields", async () => {
    await fc.assert(
      fc.property(taskFields, taskFormat, (fields, format) => {
        const taskLine = tasks.buildTaskLine(fields, {
          taskFormat: format,
          setDoneDate: true,
          setCancelledDate: true,
          setCreatedDate: true,
          recurrenceOnNextLine: false,
          removeScheduledDateOnRecurrence: false,
          statusRegistry: DEFAULT_STATUS_REGISTRY,
        })

        expect(tasks.extractTasksFromBody(taskLine)).toEqual([
          {
            line: 1,
            statusChar: " ",
            status: "todo",
            description: fields.description,
            createdDate: fields.created,
            scheduledDate: fields.scheduled ?? null,
            startDate: fields.start ?? null,
            dueDate: fields.due ?? null,
            doneDate: null,
            cancelledDate: null,
            priority: fields.priority ?? null,
            recurrence: fields.recurrence ?? null,
            onCompletion: fields.onCompletion ?? null,
            taskId: fields.taskId ?? null,
            dependsOn: fields.dependsOn ?? [],
            tags: [],
            blockId: fields.blockId ?? null,
            heading: null,
            depth: 0,
            parentLine: null,
          },
        ])
      }),
      fixedRuns(300),
    )
  })
})
