/** Random task fields for the property tests that write a task line and read it back. */

import * as fc from "fast-check"
import { plainWords } from "./random-markdown.js"

const isoDate = fc
  .date({
    min: new Date("1970-01-01"),
    max: new Date("2999-12-31"),
    noInvalidDate: true,
  })
  .map((date) => date.toISOString().slice(0, "2026-01-02".length))

const taskId = fc.string({
  unit: fc.constantFrom(..."aZ09-_"),
  minLength: 1,
  maxLength: 6,
})

const blockId = fc.string({ unit: fc.constantFrom(..."aZ09-"), minLength: 1, maxLength: 6 })

const optional = <Value>(arbitrary: fc.Arbitrary<Value>): fc.Arbitrary<Value | undefined> => {
  return fc.option(arbitrary, { nil: undefined })
}

/** Every field a new task line can hold. Only the description and the created
 *  date are always present. */
export const taskFields = fc.record({
  description: plainWords,
  created: isoDate,
  priority: optional(fc.constantFrom("highest", "high", "medium", "low", "lowest")),
  recurrence: optional(
    fc.constantFrom("every day", "every 2 weeks when done", "every month on the 3rd"),
  ),
  onCompletion: optional(fc.constantFrom("delete", "keep")),
  start: optional(isoDate),
  scheduled: optional(isoDate),
  due: optional(isoDate),
  taskId: optional(taskId),
  dependsOn: optional(fc.array(taskId, { minLength: 1, maxLength: 3 })),
  blockId: optional(blockId),
})

type TaskFields = typeof taskFields extends fc.Arbitrary<infer Fields> ? Fields : never

/** How the reader lists the fields a new task line was built from. The created
 *  date is left out, because a tool sets it to the current day. */
export const toListedFields = (fields: TaskFields) => {
  return {
    description: fields.description,
    priority: fields.priority ?? null,
    recurrence: fields.recurrence ?? null,
    onCompletion: fields.onCompletion ?? null,
    startDate: fields.start ?? null,
    scheduledDate: fields.scheduled ?? null,
    dueDate: fields.due ?? null,
    taskId: fields.taskId ?? null,
    dependsOn: fields.dependsOn ?? [],
  }
}

export const taskFormat = fc.constantFrom("emoji", "dataview")
