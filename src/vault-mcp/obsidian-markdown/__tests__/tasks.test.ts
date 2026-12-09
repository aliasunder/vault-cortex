import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { describe, it, expect, vi } from "vitest"
import {
  tasks,
  type ParsedTask,
  type StatusClassification,
  type TaskFormatConfig,
} from "../tasks.js"
import commentVectors from "./fixtures/obsidian-comment-vectors.json" with { type: "json" }

/** Written as a code point so no invisible literal hides in the source. */
const BOM = String.fromCharCode(0xfeff)

const DEFAULT_STATUS_REGISTRY: ReadonlyMap<string, StatusClassification> = new Map([
  [" ", "todo"],
  ["x", "done"],
  ["X", "done"],
  ["/", "in_progress"],
  ["-", "cancelled"],
])

/** Plugin defaults shared by every config literal: recurrence behavior + status registry. */
const DEFAULT_PLUGIN_SETTINGS = {
  setCreatedDate: false,
  recurrenceOnNextLine: false,
  removeScheduledDateOnRecurrence: false,
  statusRegistry: DEFAULT_STATUS_REGISTRY,
} as const

/** Default emoji format config for mutation tests. */
const EMOJI_CONFIG: TaskFormatConfig = {
  taskFormat: "emoji",
  setDoneDate: true,
  setCancelledDate: true,
  ...DEFAULT_PLUGIN_SETTINGS,
}

/** Dataview format config for format-specific tests. */
const DATAVIEW_CONFIG: TaskFormatConfig = {
  taskFormat: "dataview",
  setDoneDate: true,
  setCancelledDate: true,
  ...DEFAULT_PLUGIN_SETTINGS,
}

/** Builds a full ParsedTask from overrides so assertions compare whole
 *  objects — any unexpected field change fails the test. */
const task = (overrides: Partial<ParsedTask>): ParsedTask => ({
  line: 1,
  statusChar: " ",
  status: "todo",
  description: "",
  createdDate: null,
  scheduledDate: null,
  startDate: null,
  dueDate: null,
  doneDate: null,
  cancelledDate: null,
  priority: null,
  recurrence: null,
  onCompletion: null,
  taskId: null,
  dependsOn: [],
  tags: [],
  blockId: null,
  heading: null,
  depth: 0,
  parentLine: null,
  ...overrides,
})

describe("tasks.extractTasks", () => {
  describe("task-line detection", () => {
    const detectedScenarios = [
      { name: "dash list marker", line: "- [ ] Buy milk" },
      { name: "asterisk list marker", line: "* [ ] Buy milk" },
      { name: "plus list marker", line: "+ [ ] Buy milk" },
      { name: "numbered marker with dot", line: "1. [ ] Buy milk" },
      { name: "numbered marker with paren", line: "42) [ ] Buy milk" },
      { name: "indented sub-task (spaces)", line: "    - [ ] Buy milk" },
      { name: "indented sub-task (tab)", line: "\t- [ ] Buy milk" },
      { name: "blockquote prefix", line: "> - [ ] Buy milk" },
      { name: "nested callout prefix", line: "> > - [ ] Buy milk" },
    ]

    it.each(detectedScenarios)("detects a task line with $name", ({ line }) => {
      const extracted = tasks.extractTasks(line)
      expect(extracted).toEqual([task({ description: "Buy milk" })])
    })

    const ignoredScenarios = [
      { name: "a plain list item without a checkbox", line: "- Buy milk" },
      { name: "no space between marker and checkbox", line: "-[ ] Buy milk" },
      { name: "empty brackets (no status character)", line: "- [] Buy milk" },
      { name: "two characters inside the brackets", line: "- [xx] Buy milk" },
      { name: "plain prose", line: "Buy milk [ ] someday" },
      { name: "a heading", line: "## Buy milk" },
    ]

    it.each(ignoredScenarios)("ignores $name", ({ line }) => {
      const extracted = tasks.extractTasks(line)
      expect(extracted).toEqual([])
    })

    it("allows an empty description", () => {
      const extracted = tasks.extractTasks("- [ ] ")
      expect(extracted).toEqual([task({ description: "" })])
    })
  })

  describe("status mapping", () => {
    const statusScenarios = [
      { char: " ", status: "todo" },
      { char: "x", status: "done" },
      { char: "X", status: "done" },
      { char: "/", status: "in_progress" },
      { char: "-", status: "cancelled" },
      // Unknown symbols are TODO — the plugin's unknown-symbol behavior.
      { char: ">", status: "todo" },
      { char: "?", status: "todo" },
      { char: "!", status: "todo" },
    ] as const

    it.each(statusScenarios)("maps status char “$char” to $status", ({ char, status }) => {
      const extracted = tasks.extractTasks(`- [${char}] Task`)
      expect(extracted).toEqual([task({ statusChar: char, status, description: "Task" })])
    })
  })

  describe("status registry classification", () => {
    const customRegistry: ReadonlyMap<string, StatusClassification> = new Map([
      [" ", "todo"],
      ["x", "done"],
      ["/", "in_progress"],
      ["-", "cancelled"],
      ["D", "done"],
      ["?", "in_progress"],
      [">", "non_task"],
    ])

    it("classifies a custom DONE char as done", () => {
      const extracted = tasks.extractTasks("- [D] Deployed task", customRegistry)
      expect(extracted).toEqual([
        task({ statusChar: "D", status: "done", description: "Deployed task" }),
      ])
    })

    it("classifies a custom IN_PROGRESS char as in_progress", () => {
      const extracted = tasks.extractTasks("- [?] Question task", customRegistry)
      expect(extracted).toEqual([
        task({ statusChar: "?", status: "in_progress", description: "Question task" }),
      ])
    })

    it("excludes NON_TASK lines from extraction", () => {
      const extracted = tasks.extractTasks(
        "- [>] Forwarded reference\n- [ ] Real task",
        customRegistry,
      )
      expect(extracted).toEqual([task({ line: 2, description: "Real task" })])
    })

    it("makes children of a NON_TASK line top-level", () => {
      const content = [
        "- [>] Forwarded parent",
        "  - [ ] Nested under non-task",
        "- [ ] Sibling task",
      ].join("\n")
      const extracted = tasks.extractTasks(content, customRegistry)

      expect(extracted).toEqual([
        task({ line: 2, description: "Nested under non-task", depth: 0 }),
        task({ line: 3, description: "Sibling task", depth: 0 }),
      ])
    })

    it("closes a prior task's scope when a NON_TASK line appears at the same indent", () => {
      const content = [
        "- [ ] Parent task ^parent",
        "- [>] Forwarded ref",
        "  - [ ] Child after non-task",
      ].join("\n")
      const extracted = tasks.extractTasks(content, customRegistry)

      expect(extracted).toEqual([
        task({ line: 1, description: "Parent task", blockId: "parent", depth: 0 }),
        task({ line: 3, description: "Child after non-task", depth: 0 }),
      ])
    })

    it("preserves the indent stack when a NON_TASK line is nested under a task", () => {
      const content = [
        "- [ ] Parent ^parent",
        "  - [>] Forwarded child",
        "  - [ ] Real child",
      ].join("\n")
      const extracted = tasks.extractTasks(content, customRegistry)

      expect(extracted).toEqual([
        task({ line: 1, description: "Parent", blockId: "parent", depth: 0 }),
        task({ line: 3, description: "Real child", depth: 1, parentLine: 1 }),
      ])
    })

    it("falls back to todo for chars not in the registry", () => {
      const extracted = tasks.extractTasks("- [!] Unknown char", customRegistry)
      expect(extracted).toEqual([
        task({ statusChar: "!", status: "todo", description: "Unknown char" }),
      ])
    })

    it("uses hardcoded defaults without a registry", () => {
      const extracted = tasks.extractTasks("- [D] Custom char without registry")
      expect(extracted).toEqual([
        task({ statusChar: "D", status: "todo", description: "Custom char without registry" }),
      ])
    })
  })

  describe("statusForChar", () => {
    const registry: ReadonlyMap<string, StatusClassification> = new Map([
      [" ", "todo"],
      ["x", "done"],
      ["D", "done"],
      [">", "non_task"],
    ])

    it("returns the registry classification when present", () => {
      expect(tasks.statusForChar("D", registry)).toBe("done")
      expect(tasks.statusForChar(">", registry)).toBe("non_task")
    })

    it("falls back to todo for chars not in a provided registry", () => {
      expect(tasks.statusForChar("?", registry)).toBe("todo")
    })

    it("uses hardcoded defaults without a registry", () => {
      expect(tasks.statusForChar("x")).toBe("done")
      expect(tasks.statusForChar("X")).toBe("done")
      expect(tasks.statusForChar("-")).toBe("cancelled")
      expect(tasks.statusForChar("/")).toBe("in_progress")
      expect(tasks.statusForChar(" ")).toBe("todo")
      expect(tasks.statusForChar("?")).toBe("todo")
    })
  })

  describe("charForStatus", () => {
    it("returns the registry char when the registry maps one to the target status", () => {
      const registry: ReadonlyMap<string, StatusClassification> = new Map([
        [" ", "non_task"],
        ["!", "todo"],
        ["x", "done"],
      ])

      expect(tasks.charForStatus("todo", registry)).toBe("!")
      expect(tasks.charForStatus("done", registry)).toBe("x")
    })

    it("falls back to the hardcoded char when no registry is provided", () => {
      expect(tasks.charForStatus("todo")).toBe(" ")
      expect(tasks.charForStatus("done")).toBe("x")
      expect(tasks.charForStatus("cancelled")).toBe("-")
      expect(tasks.charForStatus("in_progress")).toBe("/")
    })

    it("throws when the registry has no char for the status and the fallback is retyped", () => {
      const registry: ReadonlyMap<string, StatusClassification> = new Map([
        [" ", "non_task"],
        ["x", "done"],
      ])

      expect(() => tasks.charForStatus("todo", registry)).toThrow(
        new Error(
          'no checkbox symbol for status "todo" in the Tasks plugin registry (the default " " is typed non_task)',
        ),
      )
    })

    it("returns the first matching char when multiple symbols share the same status", () => {
      const registry: ReadonlyMap<string, StatusClassification> = new Map([
        [" ", "in_progress"],
        ["!", "todo"],
        ["?", "todo"],
        ["x", "done"],
      ])

      expect(tasks.charForStatus("todo", registry)).toBe("!")
    })

    it("throws when the fallback char is absent from the registry and status is not todo", () => {
      const registry: ReadonlyMap<string, StatusClassification> = new Map([
        [" ", "todo"],
        ["x", "done"],
      ])

      expect(() => tasks.charForStatus("cancelled", registry)).toThrow(
        new Error(
          'no checkbox symbol for status "cancelled" in the Tasks plugin registry (the default "-" is typed todo)',
        ),
      )
    })

    it("uses the hardcoded fallback when the registry has no char and status is todo", () => {
      const registry: ReadonlyMap<string, StatusClassification> = new Map([
        ["x", "done"],
        ["-", "cancelled"],
      ])

      expect(tasks.charForStatus("todo", registry)).toBe(" ")
    })
  })

  describe("emoji date fields", () => {
    const dateScenarios = [
      {
        name: "created ➕",
        line: "- [ ] T ➕ 2026-07-01",
        field: { createdDate: "2026-07-01" },
      },
      {
        name: "scheduled ⏳",
        line: "- [ ] T ⏳ 2026-07-02",
        field: { scheduledDate: "2026-07-02" },
      },
      {
        name: "scheduled ⌛ variant",
        line: "- [ ] T ⌛ 2026-07-02",
        field: { scheduledDate: "2026-07-02" },
      },
      {
        name: "start 🛫",
        line: "- [ ] T 🛫 2026-07-03",
        field: { startDate: "2026-07-03" },
      },
      {
        name: "due 📅",
        line: "- [ ] T 📅 2026-07-04",
        field: { dueDate: "2026-07-04" },
      },
      {
        name: "due 📆 variant",
        line: "- [ ] T 📆 2026-07-04",
        field: { dueDate: "2026-07-04" },
      },
      {
        name: "due 🗓 variant",
        line: "- [ ] T 🗓 2026-07-04",
        field: { dueDate: "2026-07-04" },
      },
      {
        name: "done ✅",
        line: "- [x] T ✅ 2026-07-05",
        field: {
          statusChar: "x",
          status: "done" as const,
          doneDate: "2026-07-05",
        },
      },
      {
        name: "cancelled ❌",
        line: "- [-] T ❌ 2026-07-06",
        field: {
          statusChar: "-",
          status: "cancelled" as const,
          cancelledDate: "2026-07-06",
        },
      },
    ]

    it.each(dateScenarios)("parses $name", ({ line, field }) => {
      const extracted = tasks.extractTasks(line)
      expect(extracted).toEqual([task({ description: "T", ...field })])
    })

    it("tolerates a variant selector (U+FE0F) after the emoji", () => {
      const extracted = tasks.extractTasks("- [ ] T 🗓️ 2026-07-04")
      expect(extracted).toEqual([task({ description: "T", dueDate: "2026-07-04" })])
    })

    it("parses all six dates on one line regardless of order", () => {
      const extracted = tasks.extractTasks(
        "- [x] T 📅 2026-07-04 ➕ 2026-07-01 ✅ 2026-07-05 🛫 2026-07-03 ❌ 2026-07-06 ⏳ 2026-07-02",
      )
      expect(extracted).toEqual([
        task({
          statusChar: "x",
          status: "done",
          description: "T",
          createdDate: "2026-07-01",
          scheduledDate: "2026-07-02",
          startDate: "2026-07-03",
          dueDate: "2026-07-04",
          doneDate: "2026-07-05",
          cancelledDate: "2026-07-06",
        }),
      ])
    })

    it("does not parse a non-ISO date", () => {
      const extracted = tasks.extractTasks("- [ ] T 📅 01/02/2026")
      expect(extracted).toEqual([task({ description: "T 📅 01/02/2026" })])
    })

    it("strips a calendar-invalid emoji date but parses it as null", () => {
      const extracted = tasks.extractTasks("- [ ] T 📅 2026-99-99")
      expect(extracted).toEqual([task({ description: "T" })])
    })

    it("strips a calendar-invalid dataview date but parses it as null", () => {
      const extracted = tasks.extractTasks("- [ ] T [due:: 2026-02-30]")
      expect(extracted).toEqual([task({ description: "T" })])
    })

    it("keeps a leap-day date that is calendar-valid", () => {
      const extracted = tasks.extractTasks("- [ ] T 📅 2028-02-29")
      expect(extracted).toEqual([task({ description: "T", dueDate: "2028-02-29" })])
    })
  })

  describe("dataview inline fields", () => {
    const dataviewScenarios = [
      {
        name: "created",
        line: "- [ ] T [created:: 2026-07-01]",
        field: { createdDate: "2026-07-01" },
      },
      {
        name: "scheduled",
        line: "- [ ] T [scheduled:: 2026-07-02]",
        field: { scheduledDate: "2026-07-02" },
      },
      {
        name: "start",
        line: "- [ ] T [start:: 2026-07-03]",
        field: { startDate: "2026-07-03" },
      },
      {
        name: "due",
        line: "- [ ] T [due:: 2026-07-04]",
        field: { dueDate: "2026-07-04" },
      },
      {
        name: "completion (not done::)",
        line: "- [x] T [completion:: 2026-07-05]",
        field: {
          statusChar: "x",
          status: "done" as const,
          doneDate: "2026-07-05",
        },
      },
      {
        name: "cancelled",
        line: "- [-] T [cancelled:: 2026-07-06]",
        field: {
          statusChar: "-",
          status: "cancelled" as const,
          cancelledDate: "2026-07-06",
        },
      },
      {
        name: "priority word",
        line: "- [ ] T [priority:: high]",
        field: { priority: "high" as const },
      },
      {
        name: "repeat (not recurrence::)",
        line: "- [ ] T [repeat:: every week]",
        field: { recurrence: "every week" },
      },
      {
        name: "onCompletion",
        line: "- [x] T [onCompletion:: delete]",
        field: {
          statusChar: "x",
          status: "done" as const,
          onCompletion: "delete",
        },
      },
      {
        name: "id",
        line: "- [ ] T [id:: abc-123]",
        field: { taskId: "abc-123" },
      },
      {
        name: "dependsOn",
        line: "- [ ] T [dependsOn:: a1, b2]",
        field: { dependsOn: ["a1", "b2"] },
      },
    ]

    it.each(dataviewScenarios)("parses [$name:: ...]", ({ line, field }) => {
      const extracted = tasks.extractTasks(line)
      expect(extracted).toEqual([task({ description: "T", ...field })])
    })

    it("parses the parenthesized field form (due:: ...)", () => {
      const extracted = tasks.extractTasks("- [ ] T (due:: 2026-07-04)")
      expect(extracted).toEqual([task({ description: "T", dueDate: "2026-07-04" })])
    })

    it("tolerates a trailing comma after a bracketed field", () => {
      const extracted = tasks.extractTasks("- [ ] T [due:: 2026-07-04] [priority:: high],")
      expect(extracted).toEqual([
        task({ description: "T", dueDate: "2026-07-04", priority: "high" }),
      ])
    })

    it("does not parse a capitalized priority word (the plugin is lowercase-only)", () => {
      const extracted = tasks.extractTasks("- [ ] T [priority:: High]")
      expect(extracted).toEqual([task({ description: "T [priority:: High]" })])
    })

    it("does not parse mismatched brackets", () => {
      const extracted = tasks.extractTasks("- [ ] T [due:: 2026-07-04)")
      expect(extracted).toEqual([task({ description: "T [due:: 2026-07-04)" })])
    })

    it("mixes emoji and dataview fields on the same line", () => {
      const extracted = tasks.extractTasks("- [ ] T [due:: 2026-07-04] ➕ 2026-07-01")
      expect(extracted).toEqual([
        task({
          description: "T",
          dueDate: "2026-07-04",
          createdDate: "2026-07-01",
        }),
      ])
    })
  })

  describe("priority", () => {
    const priorityScenarios = [
      { emoji: "🔺", priority: "highest" },
      { emoji: "⏫", priority: "high" },
      { emoji: "🔼", priority: "medium" },
      { emoji: "🔽", priority: "low" },
      { emoji: "⏬", priority: "lowest" },
    ] as const

    it.each(priorityScenarios)("maps $emoji to $priority", ({ emoji, priority }) => {
      const extracted = tasks.extractTasks(`- [ ] T ${emoji}`)
      expect(extracted).toEqual([task({ description: "T", priority })])
    })

    it.each([
      { signifierCount: 21, description: "T" },
      { signifierCount: 22, description: "T ⏫" },
    ])(
      "leaves '$description' after stripping $signifierCount trailing priority signifiers",
      ({ signifierCount, description }) => {
        const extracted = tasks.extractTasks(`- [ ] T${" ⏫".repeat(signifierCount)}`)

        expect(extracted).toEqual([task({ description, priority: "high" })])
      },
    )

    it("leaves priority null when no signifier is present", () => {
      const extracted = tasks.extractTasks("- [ ] T")
      expect(extracted).toEqual([task({ description: "T" })])
    })

    it("parses priority placed before dates (canonical write order)", () => {
      const extracted = tasks.extractTasks("- [ ] T ⏫ ➕ 2026-07-01 📅 2026-07-10")
      expect(extracted).toEqual([
        task({
          description: "T",
          priority: "high",
          createdDate: "2026-07-01",
          dueDate: "2026-07-10",
        }),
      ])
    })
  })

  describe("recurrence, onCompletion, dependencies", () => {
    it("stores the recurrence rule text verbatim, including a 'when done' suffix", () => {
      const extracted = tasks.extractTasks(
        "- [ ] Weekly review 🔁 every week on Friday when done 📅 2026-07-10",
      )
      expect(extracted).toEqual([
        task({
          description: "Weekly review",
          recurrence: "every week on Friday when done",
          dueDate: "2026-07-10",
        }),
      ])
    })

    it("parses 🏁 onCompletion so it does not block fields to its left", () => {
      const extracted = tasks.extractTasks("- [x] T ✅ 2026-07-05 🏁 delete")
      expect(extracted).toEqual([
        task({
          statusChar: "x",
          status: "done",
          description: "T",
          doneDate: "2026-07-05",
          onCompletion: "delete",
        }),
      ])
    })

    /**
     * Each case below is one catastrophic input, not a size series. Its parse
     * takes under 5 ms of CPU time on a development machine. The Tasks plugin's
     * grammar takes 3 s on the long whitespace suffix and grows exponentially
     * in the ID count, past 250 ms at 24 IDs. This ceiling sits far from both.
     */
    const DEPENDENCY_REJECTION_CEILING_MS = 500

    it.each([
      { name: "emoji", field: (value: string) => `⛔ ${value}`, idCount: 60, trailingSpaces: 0 },
      {
        name: "Dataview",
        field: (value: string) => `[dependsOn:: ${value}]`,
        idCount: 60,
        trailingSpaces: 0,
      },
      {
        name: "Dataview with a long whitespace suffix",
        field: (value: string) => `[dependsOn:: ${value}]`,
        idCount: 2,
        // A long run exposes retries between the list and its surrounding field grammar.
        trailingSpaces: 60000,
      },
    ])(
      "rejects an adversarial $name dependency list in under 500 ms of CPU time",
      ({ field, idCount, trailingSpaces }) => {
        const ids = Array.from({ length: idCount }, () => "a").join(" , ")
        const dependencies = `${ids}${" ".repeat(trailingSpaces)}`
        const line = `- [ ] x ${field(`${dependencies}!`)}`
        const parserUrl = new URL("../tasks.ts", import.meta.url).href
        // The child deadline can interrupt a synchronous regex that blocks the event loop.
        const output = execFileSync(
          process.execPath,
          [
            "--import",
            "tsx",
            "--input-type=module",
            "--eval",
            `import { tasks } from ${JSON.stringify(parserUrl)};
           const started = process.threadCpuUsage();
           const extracted = tasks.extractTasks(${JSON.stringify(line)});
           const { user, system } = process.threadCpuUsage(started);
           process.stdout.write(JSON.stringify({ extracted, elapsed: (user + system) / 1000 }));`,
          ],
          { encoding: "utf8", timeout: 10000, killSignal: "SIGKILL" },
        )
        const result = JSON.parse(output)

        expect(result.extracted).toEqual([
          task({ description: `x ${field(`${dependencies}!`)}`, dependsOn: [] }),
        ])
        expect(result.elapsed).toBeLessThan(DEPENDENCY_REJECTION_CEILING_MS)
      },
    )

    it("preserves emoji dependency matches and group 1 across fixed-seed lists and existing fixtures", () => {
      /** The former dependency grammar, retained as the compatibility oracle. */
      const oldSequence = /[a-zA-Z0-9_-]+( *, *[a-zA-Z0-9_-]+ *)*/
      const observedPatterns: RegExp[] = []
      const originalExec = RegExp.prototype.exec
      // A regular function preserves exec's receiver so the real private patterns are compared.
      const execSpy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (
        this: RegExp,
        text,
      ) {
        if (this.source.includes("⛔")) {
          observedPatterns.push(this)
        }
        return originalExec.call(this, text)
      })

      try {
        tasks.extractTasks("- [ ] x [dependsOn:: a]")
      } finally {
        execSpy.mockRestore()
      }

      const dependencyPatterns = [...new Set(observedPatterns)].filter((pattern) =>
        pattern.source.includes("[a-zA-Z0-9_-]+"),
      )
      expect(dependencyPatterns.length).toBe(1)

      // State advances once per draw so this corpus is reproducible.
      let randomState = 0x5eed1234
      const draw = (limit: number): number => {
        randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0
        return randomState % limit
      }
      const ids = ["a", "B2", "db-setup", "cache_setup", "0", "_-", ""]
      const punctuation = ["", "!", ".", ":", ",", "é"]
      // At most five IDs keeps failures of the exponential oracle short.
      const randomLists = Array.from({ length: 1000 }, () => {
        const values = Array.from({ length: 1 + draw(5) }, () => {
          return `${" ".repeat(draw(3))}${ids[draw(ids.length)]}${" ".repeat(draw(3))}`
        })
        return `${values.join(",")}${punctuation[draw(punctuation.length)]}`
      })
      const testSource = readFileSync(new URL("./tasks.test.ts", import.meta.url), "utf8")
      /** Quoted strings containing dependency fields include all existing literal fixtures. */
      const dependencyFixture = /["`]([^"`\n]*(?:⛔|dependsOn::)[^"`\n]*)["`]/gu
      const fixtureLines = Array.from(
        testSource.matchAll(dependencyFixture),
        (match) => match[1] ?? "",
      )
      const generatedLines = randomLists.flatMap((value) => [
        `- [ ] x ⛔ ${value}`,
        `- [ ] x [dependsOn:: ${value}]`,
        `- [ ] x (dependsOn:: ${value}),`,
      ])
      const lines = [...fixtureLines, ...generatedLines]

      for (const pattern of dependencyPatterns) {
        const oldPattern = new RegExp(`⛔\\uFE0F? *(${oldSequence.source})$`)
        expect(oldPattern.source).not.toBe(pattern.source)

        for (const line of lines) {
          const oldMatch = oldPattern.exec(line)
          const newMatch = pattern.exec(line)
          expect({ line, match: newMatch?.[0], group1: newMatch?.[1] }).toEqual({
            line,
            match: oldMatch?.[0],
            group1: oldMatch?.[1],
          })
        }
      }
    })

    it("parses 🆔 id and ⛔ dependsOn with spaces around commas", () => {
      const extracted = tasks.extractTasks("- [ ] Build API ⛔ db-setup , cache-setup 🆔 api-build")
      expect(extracted).toEqual([
        task({
          description: "Build API",
          taskId: "api-build",
          dependsOn: ["db-setup", "cache-setup"],
        }),
      ])
    })
  })

  describe("block IDs", () => {
    it("captures a block ID and strips it from the description", () => {
      const extracted = tasks.extractTasks("- [ ] Fix login ^fix-login")
      expect(extracted).toEqual([task({ description: "Fix login", blockId: "fix-login" })])
    })

    it("parses a block ID placed after emoji metadata (canonical card format)", () => {
      const extracted = tasks.extractTasks(
        "- [x] Ship release ⏫ ➕ 2026-05-04 ✅ 2026-05-08 ^ship-release",
      )
      expect(extracted).toEqual([
        task({
          statusChar: "x",
          status: "done",
          description: "Ship release",
          priority: "high",
          createdDate: "2026-05-04",
          doneDate: "2026-05-08",
          blockId: "ship-release",
        }),
      ])
    })

    it("parses metadata behind a block ID hidden by a trailing hard break", () => {
      // Two trailing spaces form a markdown hard break that once hid the
      // block link — and with it every metadata field after the description.
      const extracted = tasks.extractTasks("- [ ] Habit 🔁 every week 📅 2026-01-05 ^habit  ")
      expect(extracted).toEqual([
        task({
          description: "Habit",
          recurrence: "every week",
          dueDate: "2026-01-05",
          blockId: "habit",
        }),
      ])
    })
  })

  describe("inline tags", () => {
    it("keeps tags interleaved with signifiers in the description and extracts them bare", () => {
      const extracted = tasks.extractTasks("- [ ] Do something #tag1 📅 2026-07-04 #tag2")
      expect(extracted).toEqual([
        task({
          description: "Do something #tag1 #tag2",
          dueDate: "2026-07-04",
          tags: ["tag1", "tag2"],
        }),
      ])
    })

    it("extracts nested tags with their slash segments", () => {
      const extracted = tasks.extractTasks("- [ ] T #project/vault-cortex")
      expect(extracted).toEqual([
        task({
          description: "T #project/vault-cortex",
          tags: ["project/vault-cortex"],
        }),
      ])
    })

    it("deduplicates repeated tags", () => {
      const extracted = tasks.extractTasks("- [ ] T #a mid #a")
      expect(extracted).toEqual([task({ description: "T #a mid #a", tags: ["a"] })])
    })
  })

  describe("backward-scan stop rule", () => {
    it("ignores metadata when unrecognized text follows it", () => {
      const extracted = tasks.extractTasks("- [ ] Fix bug 📅 2026-02-01 some note")
      expect(extracted).toEqual([task({ description: "Fix bug 📅 2026-02-01 some note" })])
    })

    it("leaves a mid-description dataview-looking field in the description", () => {
      const extracted = tasks.extractTasks("- [ ] Try [due:: 2026-07-04] tomorrow")
      expect(extracted).toEqual([task({ description: "Try [due:: 2026-07-04] tomorrow" })])
    })
  })

  describe("code fences and frontmatter", () => {
    it("excludes task lines inside a fenced code block", () => {
      const content = [
        "- [ ] Real task",
        "```",
        "- [ ] Not a task, just example code",
        "```",
        "- [ ] Another real task",
      ].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([
        task({ line: 1, description: "Real task" }),
        task({ line: 5, description: "Another real task" }),
      ])
    })

    it("excludes task lines inside a tilde fence", () => {
      const content = ["- [ ] Before", "~~~", "- [ ] Hidden", "~~~", "- [ ] After"].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([
        task({ line: 1, description: "Before" }),
        task({ line: 5, description: "After" }),
      ])
    })

    it("skips frontmatter and reports file-relative 1-based line numbers", () => {
      const content = ["---", "title: Board", "tags: [kanban]", "---", "", "- [ ] First task"].join(
        "\n",
      )
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([task({ line: 6, description: "First task" })])
    })

    it("does not extract checkbox-shaped lines inside frontmatter", () => {
      const content = ["---", "note: '- [ ] not a task'", "---", "- [ ] Real task"].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([task({ line: 4, description: "Real task" })])
    })

    it("treats an unclosed leading --- as body, not frontmatter", () => {
      const content = ["---", "- [ ] Task under a horizontal rule"].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([task({ line: 2, description: "Task under a horizontal rule" })])
    })

    // Expected values in the tests below come from Obsidian's own metadata
    // cache run on the same notes.

    it("skips a properties block that follows a BOM, so its last line makes no heading", () => {
      const content = `${BOM}---\n# note\na: 1\n---\n- [ ] A`
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([task({ line: 5, description: "A" })])
    })

    it("lists the tasks after a BOM note's properties block that holds a fence", () => {
      const content = `${BOM}---\nd: |\n  \`\`\`\n---\n- [ ] A`
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([task({ line: 5, description: "A" })])
    })

    it("reads a heading on the first line of a BOM note with no properties block", () => {
      const content = `${BOM}# H\n- [ ] A`
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([task({ line: 2, description: "A", heading: "H" })])
    })

    it("ends the properties block at a ---- closer, not at a later --- rule", () => {
      const content = ["---", "a: 1", "----", "- [ ] A", "", "- [ ] B", "---", "- [ ] C"].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([
        task({ line: 4, description: "A" }),
        task({ line: 6, description: "B" }),
        task({ line: 8, description: "C" }),
      ])
    })

    it("scans the lines under a spaced --- opener as body", () => {
      const content = ["--- ", "a: 1", "---", "- [ ] A"].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([task({ line: 4, description: "A", heading: "a: 1" })])
    })

    it("excludes task lines inside a fenced code block within a callout", () => {
      const content = [
        "> [!info] Example",
        "> ```",
        "> - [ ] not really a task",
        "> ```",
        "> - [ ] Real callout task",
      ].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([task({ line: 5, description: "Real callout task" })])
    })

    it("still extracts real tasks inside callouts without fences", () => {
      const content = ["> [!todo] Board", "> - [ ] Buy milk", "> - [x] Walk dog"].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([
        task({ line: 2, description: "Buy milk" }),
        task({
          line: 3,
          statusChar: "x",
          status: "done",
          description: "Walk dog",
        }),
      ])
    })

    it("extracts tasks after a blockquote-scoped fence implicitly closes", () => {
      const content = [
        "> ```",
        "> - [ ] hidden in fence",
        "- [ ] visible after blockquote ends",
      ].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([task({ line: 3, description: "visible after blockquote ends" })])
    })

    it("excludes task lines inside a tilde fenced code block within a callout", () => {
      const content = [
        "> [!info] Example",
        "> ~~~",
        "> - [ ] not really a task",
        "> ~~~",
        "> - [ ] Real tilde callout task",
      ].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([task({ line: 5, description: "Real tilde callout task" })])
    })

    it("excludes task lines inside a depth-2 fence that implicitly closes", () => {
      const content = [
        "> [!info] Example",
        "> > ```",
        "> > - [ ] nested task hidden in fence",
        "> Back to depth 1, fence implicitly closed",
        "> - [ ] Task after nested fence",
      ].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([task({ line: 5, description: "Task after nested fence" })])
    })
  })

  describe("text that is already a body (extractTasksFromBody)", () => {
    it("reads --- lines at the top of a body as rules, not a properties block", () => {
      const body = ["---", "- [ ] P", "- [ ] Q", "---", ""].join("\n")
      const extracted = tasks.extractTasksFromBody(body)
      expect(extracted).toEqual([
        task({ line: 2, description: "P" }),
        task({ line: 3, description: "Q" }),
      ])
    })

    it("lists a body's tasks between a --- line and a ---- line", () => {
      const body = ["---", "- [ ] P", "  - [ ] s1", "----", ""].join("\n")
      const extracted = tasks.extractTasksFromBody(body)
      expect(extracted).toEqual([
        task({ line: 2, description: "P" }),
        task({ line: 3, description: "s1", depth: 1, parentLine: 2 }),
      ])
    })
  })

  describe("comment blocks", () => {
    it("excludes task lines inside a %% %% comment block", () => {
      const content = [
        "- [ ] Visible task",
        "%%",
        "- [ ] Hidden task",
        "%%",
        "- [ ] Another visible task",
      ].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([
        task({ line: 1, description: "Visible task" }),
        task({ line: 5, description: "Another visible task" }),
      ])
    })

    it("excludes a single-line inline comment containing a task", () => {
      const content = ["- [ ] Visible task", "%% - [ ] Hidden inline task %%"].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([task({ line: 1, description: "Visible task" })])
    })

    it("skips all tasks after an unclosed comment running to EOF", () => {
      const content = [
        "- [ ] Visible task",
        "%%",
        "- [ ] Hidden by unclosed comment",
        "- [ ] Also hidden",
      ].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([task({ line: 1, description: "Visible task" })])
    })

    it("does not open a fence inside a comment block", () => {
      const content = [
        "%%",
        "```",
        "- [ ] Hidden inside comment, fence is just text",
        "```",
        "%%",
        "- [ ] Visible after comment closes",
      ].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([task({ line: 6, description: "Visible after comment closes" })])
    })

    it("does not toggle comment state inside a fenced code block", () => {
      const content = [
        "```",
        "%%",
        "- [ ] Inside fence, %% is just text",
        "%%",
        "```",
        "- [ ] Visible after fence closes",
      ].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([task({ line: 6, description: "Visible after fence closes" })])
    })

    it("does not toggle on mid-line %% in card text", () => {
      const content = ["- [ ] Card with 100%% off", "- [ ] Another card"].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([
        task({ line: 1, description: "Card with 100%% off" }),
        task({ line: 2, description: "Another card" }),
      ])
    })

    it.each(commentVectors)("finds the tasks Obsidian finds: $label", ({ input, taskLines }) => {
      const extracted = tasks.extractTasks(input)

      expect(extracted.map((extractedTask) => extractedTask.line)).toEqual(taskLines)
    })

    it("keeps an inline comment in the task's description", () => {
      const extracted = tasks.extractTasks("- [ ] Fix the export %%ask Sam%%\n- [ ] Next\n")

      expect(extracted).toEqual([
        task({ line: 1, description: "Fix the export %%ask Sam%%" }),
        task({ line: 2, description: "Next" }),
      ])
    })

    it("attributes tasks after a comment block to the heading before it", () => {
      const content = [
        "## Active",
        "- [ ] Active task",
        "%%",
        "## Hidden Heading",
        "- [ ] Hidden task",
        "%%",
        "- [ ] Still under Active",
      ].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([
        task({ line: 2, description: "Active task", heading: "Active" }),
        task({ line: 7, description: "Still under Active", heading: "Active" }),
      ])
    })
  })

  describe("heading attribution", () => {
    it("attributes each task to the nearest heading above it", () => {
      const content = [
        "- [ ] Orphan task",
        "",
        "## Active",
        "",
        "- [ ] Card in Active",
        "",
        "## Done",
        "",
        "- [x] Card in Done ✅ 2026-07-01",
      ].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([
        task({ line: 1, description: "Orphan task" }),
        task({ line: 5, description: "Card in Active", heading: "Active" }),
        task({
          line: 9,
          statusChar: "x",
          status: "done",
          description: "Card in Done",
          doneDate: "2026-07-01",
          heading: "Done",
        }),
      ])
    })

    it("uses the nearest heading regardless of level", () => {
      const content = ["## Lane", "### Sub-section", "- [ ] Task"].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([task({ line: 3, description: "Task", heading: "Sub-section" })])
    })

    it("accounts for frontmatter when matching headings to tasks", () => {
      const content = [
        "---",
        "kanban-plugin: board",
        "---",
        "",
        "## Up Next",
        "",
        "- [ ] Card ➕ 2026-07-01 ^card-id",
      ].join("\n")
      const extracted = tasks.extractTasks(content)
      expect(extracted).toEqual([
        task({
          line: 7,
          description: "Card",
          createdDate: "2026-07-01",
          blockId: "card-id",
          heading: "Up Next",
        }),
      ])
    })
  })
})

// ── Task-line mutation tests ────────────────────────────────────

import { parseHeadings } from "../headings.js"

describe("task line mutations", () => {
  describe("charForStatus", () => {
    it("maps todo to space", () => {
      expect(tasks.charForStatus("todo")).toBe(" ")
    })

    it("maps in_progress to slash", () => {
      expect(tasks.charForStatus("in_progress")).toBe("/")
    })

    it("maps done to x", () => {
      expect(tasks.charForStatus("done")).toBe("x")
    })

    it("maps cancelled to dash", () => {
      expect(tasks.charForStatus("cancelled")).toBe("-")
    })
  })

  describe("emojiForPriority", () => {
    it("maps highest to 🔺", () => {
      expect(tasks.emojiForPriority("highest")).toBe("🔺")
    })

    it("maps high to ⏫", () => {
      expect(tasks.emojiForPriority("high")).toBe("⏫")
    })

    it("maps medium to 🔼", () => {
      expect(tasks.emojiForPriority("medium")).toBe("🔼")
    })

    it("maps low to 🔽", () => {
      expect(tasks.emojiForPriority("low")).toBe("🔽")
    })

    it("maps lowest to ⏬", () => {
      expect(tasks.emojiForPriority("lowest")).toBe("⏬")
    })
  })

  describe("isTaskLine", () => {
    it("returns true for a standard task line", () => {
      expect(tasks.isTaskLine("- [ ] Do something")).toBe(true)
    })

    it("returns true for a done task", () => {
      expect(tasks.isTaskLine("- [x] Done thing ✅ 2026-07-12")).toBe(true)
    })

    it("returns false for a plain list item", () => {
      expect(tasks.isTaskLine("- Not a task")).toBe(false)
    })

    it("returns false for a heading", () => {
      expect(tasks.isTaskLine("## Active")).toBe(false)
    })

    it("returns false for an empty string", () => {
      expect(tasks.isTaskLine("")).toBe(false)
    })
  })

  describe("updateTaskLineStatus", () => {
    it("un-completing strips only the real done date, never a date-like phrase in the description", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [x] Shipped ✅ 2026-07-01 in the notes ➕ 2026-07-01 ✅ 2026-07-12",
        newStatus: "todo",
        today: "2026-07-13",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Shipped ✅ 2026-07-01 in the notes ➕ 2026-07-01")
    })

    it("re-stamping done on a line with duplicated done dates strips all copies", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [x] Habit ✅ 2026-01-05 ➕ 2026-01-01 ✅ 2026-01-12",
        newStatus: "done",
        today: "2026-07-12",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [x] Habit ➕ 2026-01-01 ✅ 2026-07-12")
    })

    it("marks a todo task as done with a done date", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [ ] Fix the bug ➕ 2026-07-01",
        newStatus: "done",
        today: "2026-07-12",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [x] Fix the bug ➕ 2026-07-01 ✅ 2026-07-12")
    })

    it("marks a todo task as cancelled with a cancelled date", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [ ] Dropped feature ➕ 2026-07-01",
        newStatus: "cancelled",
        today: "2026-07-12",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [-] Dropped feature ➕ 2026-07-01 ❌ 2026-07-12")
    })

    it("marks an in-progress task as done", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [/] In-progress task ➕ 2026-07-01",
        newStatus: "done",
        today: "2026-07-12",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [x] In-progress task ➕ 2026-07-01 ✅ 2026-07-12")
    })

    it("un-completes a done task by removing the done date", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [x] Was done ➕ 2026-07-01 ✅ 2026-07-10",
        newStatus: "todo",
        today: "2026-07-12",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Was done ➕ 2026-07-01")
    })

    it("switches from done to cancelled: removes done date, adds cancelled date", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [x] Changed my mind ➕ 2026-07-01 ✅ 2026-07-10",
        newStatus: "cancelled",
        today: "2026-07-12",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [-] Changed my mind ➕ 2026-07-01 ❌ 2026-07-12")
    })

    it("switches from cancelled to in_progress: removes cancelled date", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [-] Revived task ➕ 2026-07-01 ❌ 2026-07-10",
        newStatus: "in_progress",
        today: "2026-07-12",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [/] Revived task ➕ 2026-07-01")
    })

    it("re-stamps an existing done date with today", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [x] Old completion ✅ 2026-06-01",
        newStatus: "done",
        today: "2026-07-12",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [x] Old completion ✅ 2026-07-12")
    })

    it("inserts the done date before a block ID", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [ ] Task with ID ➕ 2026-07-01 ^my-task",
        newStatus: "done",
        today: "2026-07-12",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [x] Task with ID ➕ 2026-07-01 ✅ 2026-07-12 ^my-task")
    })

    it("preserves priority and created date when completing", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [ ] Prioritized ⏫ ➕ 2026-07-01 📅 2026-07-20",
        newStatus: "done",
        today: "2026-07-12",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [x] Prioritized ⏫ ➕ 2026-07-01 📅 2026-07-20 ✅ 2026-07-12")
    })

    it("handles a bare task with no metadata", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [ ] Simple task",
        newStatus: "done",
        today: "2026-07-12",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [x] Simple task ✅ 2026-07-12")
    })

    it("strips a Dataview done date when un-completing", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [x] Task [completion:: 2026-07-10]",
        newStatus: "todo",
        today: "2026-07-12",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Task")
    })

    it("strips a Dataview cancelled date when reverting to todo", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [-] Task [cancelled:: 2026-07-10]",
        newStatus: "todo",
        today: "2026-07-12",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Task")
    })

    it("writes done date in Dataview format when configured", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [ ] Task [created:: 2026-07-01]",
        newStatus: "done",
        today: "2026-07-12",
        config: DATAVIEW_CONFIG,
      })
      expect(result).toBe("- [x] Task [created:: 2026-07-01] [completion:: 2026-07-12]")
    })

    it("skips done date when setDoneDate is false", () => {
      const noDoneDateConfig: TaskFormatConfig = {
        taskFormat: "emoji",
        setDoneDate: false,
        setCancelledDate: true,
        ...DEFAULT_PLUGIN_SETTINGS,
      }
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [ ] Task ➕ 2026-07-01",
        newStatus: "done",
        today: "2026-07-12",
        config: noDoneDateConfig,
      })
      expect(result).toBe("- [x] Task ➕ 2026-07-01")
    })

    it("skips cancelled date when setCancelledDate is false", () => {
      const noCancelledDateConfig: TaskFormatConfig = {
        taskFormat: "emoji",
        setDoneDate: true,
        setCancelledDate: false,
        ...DEFAULT_PLUGIN_SETTINGS,
      }
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [ ] Task ➕ 2026-07-01",
        newStatus: "cancelled",
        today: "2026-07-12",
        config: noCancelledDateConfig,
      })
      expect(result).toBe("- [-] Task ➕ 2026-07-01")
    })

    it("removes an existing done date when setDoneDate is false", () => {
      const noDoneDateConfig: TaskFormatConfig = {
        taskFormat: "emoji",
        setDoneDate: false,
        setCancelledDate: true,
        ...DEFAULT_PLUGIN_SETTINGS,
      }
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [x] Task ➕ 2026-07-01 ✅ 2026-07-10",
        newStatus: "done",
        today: "2026-07-12",
        config: noDoneDateConfig,
      })
      expect(result).toBe("- [x] Task ➕ 2026-07-01")
    })

    it("removes an existing cancelled date when setCancelledDate is false", () => {
      const noCancelledDateConfig: TaskFormatConfig = {
        taskFormat: "emoji",
        setDoneDate: true,
        setCancelledDate: false,
        ...DEFAULT_PLUGIN_SETTINGS,
      }
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [-] Task ➕ 2026-07-01 ❌ 2026-07-10",
        newStatus: "cancelled",
        today: "2026-07-12",
        config: noCancelledDateConfig,
      })
      expect(result).toBe("- [-] Task ➕ 2026-07-01")
    })

    it("writes cancelled date in Dataview format when configured", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [ ] Task [created:: 2026-07-01]",
        newStatus: "cancelled",
        today: "2026-07-12",
        config: DATAVIEW_CONFIG,
      })
      expect(result).toBe("- [-] Task [created:: 2026-07-01] [cancelled:: 2026-07-12]")
    })

    it("preserves a hard break through a status change", () => {
      const result = tasks.updateTaskLineStatus({
        taskLine: "- [ ] Task ➕ 2026-07-01 ^my-task  ",
        newStatus: "done",
        today: "2026-07-12",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [x] Task ➕ 2026-07-01 ✅ 2026-07-12 ^my-task  ")
    })
  })

  describe("updateTaskLinePriority", () => {
    it("adds priority to a task with none, before the first date signifier", () => {
      const result = tasks.updateTaskLinePriority({
        taskLine: "- [ ] Task ➕ 2026-07-01",
        newPriority: "high",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Task ⏫ ➕ 2026-07-01")
    })

    it("replaces an existing priority emoji", () => {
      const result = tasks.updateTaskLinePriority({
        taskLine: "- [ ] Task ⏫ ➕ 2026-07-01",
        newPriority: "lowest",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Task ⏬ ➕ 2026-07-01")
    })

    it("clearing a duplicated priority strips all copies", () => {
      const result = tasks.updateTaskLinePriority({
        taskLine: "- [ ] Task ⏫ ➕ 2026-07-01 ⏫",
        newPriority: null,
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Task ➕ 2026-07-01")
    })

    it("inserts a replacement priority before the surviving duplicate", () => {
      const result = tasks.updateTaskLinePriority({
        taskLine: "- [ ] Task ⏫ ➕ 2026-07-01 ⏫",
        newPriority: "highest",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Task 🔺 ⏫ ➕ 2026-07-01")
    })

    it("removes priority when null is passed", () => {
      const result = tasks.updateTaskLinePriority({
        taskLine: "- [ ] Task ⏫ ➕ 2026-07-01",
        newPriority: null,
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Task ➕ 2026-07-01")
    })

    it("replaces the real priority field, not a description emoji the parser read as metadata", () => {
      // The description's trailing 🔼 parses as metadata, so it sits at the
      // front of the tail; the real ⏫ to its right is the field to replace.
      const result = tasks.updateTaskLinePriority({
        taskLine: "- [ ] Deploy 🔼 ⏫ ➕ 2026-09-01 ^x",
        newPriority: "low",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Deploy 🔽 🔼 ➕ 2026-09-01 ^x")
    })

    it("returns the line unchanged when removing priority that does not exist", () => {
      const line = "- [ ] No priority task ➕ 2026-07-01"
      const result = tasks.updateTaskLinePriority({
        taskLine: line,
        newPriority: null,
        config: EMOJI_CONFIG,
      })
      expect(result).toBe(line)
    })

    it("inserts priority before block ID when no date signifiers exist", () => {
      const result = tasks.updateTaskLinePriority({
        taskLine: "- [ ] Just a task ^my-id",
        newPriority: "medium",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Just a task 🔼 ^my-id")
    })

    it("appends priority at end when no date signifiers or block ID", () => {
      const result = tasks.updateTaskLinePriority({
        taskLine: "- [ ] Bare task",
        newPriority: "highest",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Bare task 🔺")
    })

    it("inserts priority after a description that uses a priority emoji as prose", () => {
      const result = tasks.updateTaskLinePriority({
        taskLine: "- [ ] Prefer 🔼 arrows in docs 📅 2026-09-15",
        newPriority: "high",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Prefer 🔼 arrows in docs ⏫ 📅 2026-09-15")
    })

    it("removes only the metadata priority, leaving a prose emoji intact", () => {
      const result = tasks.updateTaskLinePriority({
        taskLine: "- [ ] Prefer 🔼 arrows in docs ⏫ 📅 2026-09-15",
        newPriority: null,
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Prefer 🔼 arrows in docs 📅 2026-09-15")
    })

    it("strips a Dataview priority field", () => {
      const result = tasks.updateTaskLinePriority({
        taskLine: "- [ ] Task [priority:: high] [created:: 2026-07-01]",
        newPriority: null,
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Task [created:: 2026-07-01]")
    })

    it("replaces a Dataview priority with emoji when format is emoji", () => {
      const result = tasks.updateTaskLinePriority({
        taskLine: "- [ ] Task [priority:: high] ➕ 2026-07-01",
        newPriority: "low",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Task 🔽 ➕ 2026-07-01")
    })

    it("writes priority in Dataview format when configured", () => {
      const result = tasks.updateTaskLinePriority({
        taskLine: "- [ ] Task ➕ 2026-07-01",
        newPriority: "high",
        config: DATAVIEW_CONFIG,
      })
      expect(result).toBe("- [ ] Task [priority:: high] ➕ 2026-07-01")
    })
  })

  describe("extractDoneLanes", () => {
    it("detects a lane with a **Complete** marker", () => {
      const bodyLines = [
        "## Active",
        "",
        "- [ ] Task A",
        "",
        "## Done",
        "",
        "**Complete**",
        "- [x] Task B ✅ 2026-07-01",
      ]
      const headings = parseHeadings(bodyLines)
      const result = tasks.extractDoneLanes(bodyLines, headings)
      expect(result).toEqual(["Done"])
    })

    it("returns an empty array when no markers exist", () => {
      const bodyLines = [
        "## Active",
        "",
        "- [ ] Task A",
        "",
        "## Done",
        "",
        "- [x] Task B ✅ 2026-07-01",
      ]
      const headings = parseHeadings(bodyLines)
      const result = tasks.extractDoneLanes(bodyLines, headings)
      expect(result).toEqual([])
    })

    it("detects multiple marked lanes", () => {
      const bodyLines = [
        "## Done",
        "**Complete**",
        "- [x] Task A",
        "",
        "## Cancelled",
        "**Complete**",
        "- [-] Task B",
      ]
      const headings = parseHeadings(bodyLines)
      const result = tasks.extractDoneLanes(bodyLines, headings)
      expect(result).toEqual(["Done", "Cancelled"])
    })

    it("skips blank lines between heading and marker", () => {
      const bodyLines = ["## Done", "", "", "**Complete**", "- [x] Task"]
      const headings = parseHeadings(bodyLines)
      const result = tasks.extractDoneLanes(bodyLines, headings)
      expect(result).toEqual(["Done"])
    })

    it("does not detect a marker that is not the first content after the heading", () => {
      const bodyLines = ["## Done", "- [x] Task comes first", "**Complete**"]
      const headings = parseHeadings(bodyLines)
      const result = tasks.extractDoneLanes(bodyLines, headings)
      expect(result).toEqual([])
    })

    it("does not detect a marker on an empty lane (heading with no body)", () => {
      const bodyLines = ["## Active", "", "## Done"]
      const headings = parseHeadings(bodyLines)
      const result = tasks.extractDoneLanes(bodyLines, headings)
      expect(result).toEqual([])
    })
  })

  // ── getStructuralIndent ───────────────────────────────────────

  describe("getStructuralIndent", () => {
    it("returns 0 for a top-level task", () => {
      expect(tasks.getStructuralIndent("- [ ] Top level")).toBe(0)
    })

    it("returns 2 for a 2-space indented sub-task", () => {
      expect(tasks.getStructuralIndent("  - [ ] Sub-task")).toBe(2)
    })

    it("returns 4 for a 4-space indented sub-task", () => {
      expect(tasks.getStructuralIndent("    - [ ] Deep sub-task")).toBe(4)
    })

    it("returns tab width for tab-indented sub-task", () => {
      expect(tasks.getStructuralIndent("\t- [ ] Tab sub-task")).toBe(1)
    })

    it("strips blockquote markers before measuring", () => {
      expect(tasks.getStructuralIndent("> - [ ] Blockquoted top")).toBe(0)
    })

    it("strips nested blockquote markers", () => {
      expect(tasks.getStructuralIndent("> > - [ ] Nested blockquote")).toBe(0)
    })

    it("measures indent after blockquote markers", () => {
      expect(tasks.getStructuralIndent(">   - [ ] Indented in blockquote")).toBe(2)
    })
  })

  // ── replaceTaskLineDescription ────────────────────────────────

  describe("Dataview fields adjacent to hashtags", () => {
    const fields = [
      { label: "square ID", field: "[id:: a]" },
      { label: "parenthesized ID", field: "(id:: a)" },
      { label: "square due date", field: "[due:: 2026-01-02]" },
      { label: "parenthesized due date", field: "(due:: 2026-01-02)" },
      { label: "square priority", field: "[priority:: high]" },
      { label: "parenthesized priority", field: "(priority:: high)" },
    ]

    it.each(fields)("preserves a $label when replacing the description", ({ field }) => {
      expect(
        tasks.replaceTaskLineDescription({
          taskLine: `- [ ] work #tag${field}`,
          newDescription: "New",
        }),
      ).toBe(`- [ ] New ${field}`)
    })

    it.each(fields.slice(0, 2))("clears a $label after a hashtag", ({ field }) => {
      expect(
        tasks.updateTaskLineTaskId({
          taskLine: `- [ ] work #tag${field}`,
          taskId: null,
          config: DATAVIEW_CONFIG,
        }),
      ).toBe("- [ ] work #tag")
    })

    it.each(fields.slice(2, 4))("clears a $label after a hashtag", ({ field }) => {
      expect(
        tasks.updateTaskLineDate({
          taskLine: `- [ ] work #tag${field}`,
          field: "due",
          date: null,
          config: DATAVIEW_CONFIG,
        }),
      ).toBe("- [ ] work #tag")
    })

    it.each(fields.slice(4))("clears a $label after a hashtag", ({ field }) => {
      expect(
        tasks.updateTaskLinePriority({
          taskLine: `- [ ] work #tag${field}`,
          newPriority: null,
          config: DATAVIEW_CONFIG,
        }),
      ).toBe("- [ ] work #tag")
    })
  })

  describe("replaceTaskLineDescription", () => {
    it("replaces description before metadata signifiers", () => {
      const line = "- [ ] Old description ⏫ ➕ 2026-08-01 ^my-task"
      const result = tasks.replaceTaskLineDescription({
        taskLine: line,
        newDescription: "New description",
      })
      expect(result).toBe("- [ ] New description ⏫ ➕ 2026-08-01 ^my-task")
    })

    it("separates a new description from a bare checkbox with one space", () => {
      expect(tasks.replaceTaskLineDescription({ taskLine: "- [ ]", newDescription: "New" })).toBe(
        "- [ ] New",
      )
    })

    it("keeps the block link and hard break of a task with no description", () => {
      expect(
        tasks.replaceTaskLineDescription({ taskLine: "- [ ] ^my-task  ", newDescription: "New" }),
      ).toBe("- [ ] New ^my-task  ")
    })

    it("keeps text glued to its checkbox as written", () => {
      expect(
        tasks.replaceTaskLineDescription({ taskLine: "- [ ]Old ^my-task", newDescription: "New" }),
      ).toBe("- [ ]New ^my-task")
    })

    it("keeps glued caret text a description when completing the task", () => {
      expect(
        tasks.updateTaskLineStatus({
          taskLine: "- [ ]^card",
          newStatus: "done",
          today: "2026-11-08",
          config: EMOJI_CONFIG,
        }),
      ).toBe("- [x]^card ✅ 2026-11-08")
    })

    it.each([
      { label: "a tab", taskLine: "- [ ]\tOld ^id", expected: "- [x]\tOld ✅ 2026-11-08 ^id" },
      {
        label: "a space and a tab",
        taskLine: "- [ ] \tOld",
        expected: "- [x] \tOld ✅ 2026-11-08",
      },
    ])("keeps $label after the checkbox when completing the task", ({ taskLine, expected }) => {
      expect(
        tasks.updateTaskLineStatus({
          taskLine,
          newStatus: "done",
          today: "2026-11-08",
          config: EMOJI_CONFIG,
        }),
      ).toBe(expected)
    })

    it("leaves no hard break when an emptied task gets a new field", () => {
      const withoutDue = tasks.updateTaskLineDate({
        taskLine: "- [ ]  📅 2026-11-09",
        field: "due",
        date: null,
        config: EMOJI_CONFIG,
      })

      expect(withoutDue).toBe("- [ ]")
      expect(
        tasks.updateTaskLineTaskId({ taskLine: withoutDue, taskId: "new", config: EMOJI_CONFIG }),
      ).toBe("- [ ] 🆔 new")
    })

    it("replaces description when only a block_id follows", () => {
      const line = "- [ ] Old text ^my-task"
      const result = tasks.replaceTaskLineDescription({
        taskLine: line,
        newDescription: "Updated text",
      })
      expect(result).toBe("- [ ] Updated text ^my-task")
    })

    it("replaces description on a bare task (no metadata, no block_id)", () => {
      const line = "- [ ] Just a task"
      const result = tasks.replaceTaskLineDescription({
        taskLine: line,
        newDescription: "New name",
      })
      expect(result).toBe("- [ ] New name")
    })

    it("preserves indentation on sub-tasks", () => {
      const line = "  - [ ] Sub-task description ➕ 2026-08-01"
      const result = tasks.replaceTaskLineDescription({
        taskLine: line,
        newDescription: "Updated sub",
      })
      expect(result).toBe("  - [ ] Updated sub ➕ 2026-08-01")
    })

    it("preserves checkbox status", () => {
      const line = "- [x] Done task ✅ 2026-08-01 ^done"
      const result = tasks.replaceTaskLineDescription({
        taskLine: line,
        newDescription: "Still done",
      })
      expect(result).toBe("- [x] Still done ✅ 2026-08-01 ^done")
    })

    it("treats a signifier emoji inside the description as prose", () => {
      const line = "- [ ] Prefer 🔼 arrows in docs 📅 2026-09-15 ^x"
      const result = tasks.replaceTaskLineDescription({
        taskLine: line,
        newDescription: "Prefers arrows",
      })
      expect(result).toBe("- [ ] Prefers arrows 📅 2026-09-15 ^x")
    })

    it("keeps tags interleaved with metadata in the tail", () => {
      const line = "- [ ] Fix bug 📅 2026-01-01 #urgent"
      const result = tasks.replaceTaskLineDescription({
        taskLine: line,
        newDescription: "Fix crash",
      })
      expect(result).toBe("- [ ] Fix crash 📅 2026-01-01 #urgent")
    })

    it("replaces the whole body when a signifier emoji is followed by prose only", () => {
      const line = "- [ ] Prefer 🔼 arrows"
      const result = tasks.replaceTaskLineDescription({
        taskLine: line,
        newDescription: "Prefers arrows",
      })
      expect(result).toBe("- [ ] Prefers arrows")
    })

    it("preserves a hard break through a description replacement", () => {
      const line = "- [ ] Old text 📅 2026-01-01 ^id  "
      const result = tasks.replaceTaskLineDescription({
        taskLine: line,
        newDescription: "New text",
      })
      expect(result).toBe("- [ ] New text 📅 2026-01-01 ^id  ")
    })

    it("preserves a hard break on a bare task with no metadata", () => {
      const line = "- [ ] Just a task  "
      const result = tasks.replaceTaskLineDescription({
        taskLine: line,
        newDescription: "Updated task",
      })
      expect(result).toBe("- [ ] Updated task  ")
    })

    it("does not add trailing whitespace to a normal line", () => {
      const line = "- [ ] Normal task 📅 2026-01-01 ^id"
      const result = tasks.replaceTaskLineDescription({
        taskLine: line,
        newDescription: "Updated",
      })
      expect(result).toBe("- [ ] Updated 📅 2026-01-01 ^id")
    })
  })

  // ── describeTaskLine ──────────────────────────────────────────

  describe("describeTaskLine", () => {
    it("returns the parser's description with a mid-line emoji intact", () => {
      expect(tasks.describeTaskLine("- [ ] Prefer 🔼 arrows in docs 📅 2026-09-15 ^x")).toBe(
        "Prefer 🔼 arrows in docs",
      )
    })

    it("re-appends tags interleaved with metadata", () => {
      expect(tasks.describeTaskLine("- [ ] Fix bug 📅 2026-01-01 #urgent")).toBe("Fix bug #urgent")
    })

    it("strips a bare block link with no metadata", () => {
      expect(tasks.describeTaskLine("- [ ] Walk the dog ^walk-dog")).toBe("Walk the dog")
    })
  })

  // ── assignBlockId ─────────────────────────────────────────────

  describe("assignBlockId", () => {
    it("adds a block_id to a task without one", () => {
      const line = "- [ ] My task ➕ 2026-08-01"
      expect(tasks.assignBlockId({ taskLine: line, blockId: "my-task" })).toBe(
        "- [ ] My task ➕ 2026-08-01 ^my-task",
      )
    })

    it("replaces an existing block_id", () => {
      const line = "- [ ] My task ➕ 2026-08-01 ^old-id"
      expect(tasks.assignBlockId({ taskLine: line, blockId: "new-id" })).toBe(
        "- [ ] My task ➕ 2026-08-01 ^new-id",
      )
    })

    it("preserves trailing whitespace when replacing a block_id on a hard-break line", () => {
      const line = "- [ ] My task ➕ 2026-08-01 ^old-id  "
      expect(tasks.assignBlockId({ taskLine: line, blockId: "new-id" })).toBe(
        "- [ ] My task ➕ 2026-08-01 ^new-id  ",
      )
    })

    it("preserves trailing whitespace when adding a block_id to a hard-break line", () => {
      const line = "- [ ] My task ➕ 2026-08-01  "
      expect(tasks.assignBlockId({ taskLine: line, blockId: "my-task" })).toBe(
        "- [ ] My task ➕ 2026-08-01 ^my-task  ",
      )
    })
  })

  describe("removeBlockId", () => {
    it("removes a trailing block_id", () => {
      expect(tasks.removeBlockId("\t- [ ] Sub-task ➕ 2026-08-01 ^sub-id")).toBe(
        "\t- [ ] Sub-task ➕ 2026-08-01",
      )
    })

    it("keeps a hard break's trailing whitespace", () => {
      expect(tasks.removeBlockId("- [ ] My task ^my-task  ")).toBe("- [ ] My task  ")
    })

    it("returns a line without a block_id unchanged", () => {
      expect(tasks.removeBlockId("- [ ] My task ➕ 2026-08-01  ")).toBe(
        "- [ ] My task ➕ 2026-08-01  ",
      )
    })
  })

  // ── deduplicateDescriptionTags ──────────────────────────────────

  describe("deduplicateDescriptionTags", () => {
    it("removes a tag from the metadata tail when it matches a trailing description tag", () => {
      const result = tasks.deduplicateDescriptionTags(
        "- [ ] Fix bug #urgent 📅 2026-01-01 #urgent ^x",
      )
      expect(result).toEqual({
        taskLine: "- [ ] Fix bug #urgent 📅 2026-01-01 ^x",
        deduplicatedTags: ["#urgent"],
      })
    })

    it("removes multiple metadata tags that all match trailing description tags", () => {
      const result = tasks.deduplicateDescriptionTags(
        "- [ ] Fix bug #urgent #review 📅 2026-01-01 #urgent #review ^x",
      )
      expect(result).toEqual({
        taskLine: "- [ ] Fix bug #urgent #review 📅 2026-01-01 ^x",
        deduplicatedTags: ["#urgent", "#review"],
      })
    })

    it("preserves non-overlapping tags in both positions", () => {
      const result = tasks.deduplicateDescriptionTags(
        "- [ ] Fix bug #urgent 📅 2026-01-01 #review ^x",
      )
      expect(result).toEqual({
        taskLine: "- [ ] Fix bug #urgent 📅 2026-01-01 #review ^x",
        deduplicatedTags: [],
      })
    })

    it("returns unchanged when the description has no trailing tags", () => {
      const line = "- [ ] Fix bug 📅 2026-01-01 #urgent ^x"
      const result = tasks.deduplicateDescriptionTags(line)
      expect(result).toEqual({
        taskLine: line,
        deduplicatedTags: [],
      })
    })

    it("returns unchanged when the task has no metadata", () => {
      const line = "- [ ] Just a task #tagged"
      const result = tasks.deduplicateDescriptionTags(line)
      expect(result).toEqual({
        taskLine: line,
        deduplicatedTags: [],
      })
    })

    it("preserves a trailing hard break through dedup", () => {
      const result = tasks.deduplicateDescriptionTags(
        "- [ ] Deploy #urgent 📅 2026-09-01 #urgent ^deploy  ",
      )
      expect(result).toEqual({
        taskLine: "- [ ] Deploy #urgent 📅 2026-09-01 ^deploy  ",
        deduplicatedTags: ["#urgent"],
      })
    })

    it("matches a tag holding regex metacharacters literally", () => {
      const result = tasks.deduplicateDescriptionTags("- [ ] Learn #c++ 📅 2026-01-01 #c++ #cc ^x")
      expect(result).toEqual({
        taskLine: "- [ ] Learn #c++ 📅 2026-01-01 #cc ^x",
        deduplicatedTags: ["#c++"],
      })
    })

    it("returns unchanged for a non-task line", () => {
      const line = "not a task line"
      const result = tasks.deduplicateDescriptionTags(line)
      expect(result).toEqual({
        taskLine: line,
        deduplicatedTags: [],
      })
    })
  })

  // ── formatDateField ───────────────────────────────────────────

  describe("formatDateField", () => {
    it("formats created date in emoji format", () => {
      expect(
        tasks.formatDateField({
          field: "created",
          date: "2026-08-25",
          format: "emoji",
        }),
      ).toBe("➕ 2026-08-25")
    })

    it("formats due date in dataview format", () => {
      expect(
        tasks.formatDateField({
          field: "due",
          date: "2026-09-01",
          format: "dataview",
        }),
      ).toBe("[due:: 2026-09-01]")
    })

    it("formats done date in emoji format", () => {
      expect(
        tasks.formatDateField({
          field: "done",
          date: "2026-08-25",
          format: "emoji",
        }),
      ).toBe("✅ 2026-08-25")
    })

    it("formats scheduled in dataview format", () => {
      expect(
        tasks.formatDateField({
          field: "scheduled",
          date: "2026-09-15",
          format: "dataview",
        }),
      ).toBe("[scheduled:: 2026-09-15]")
    })

    it("formats start in emoji format", () => {
      expect(
        tasks.formatDateField({
          field: "start",
          date: "2026-10-01",
          format: "emoji",
        }),
      ).toBe("🛫 2026-10-01")
    })

    it("formats cancelled in dataview format", () => {
      expect(
        tasks.formatDateField({
          field: "cancelled",
          date: "2026-08-25",
          format: "dataview",
        }),
      ).toBe("[cancelled:: 2026-08-25]")
    })
  })

  // ── updateTaskLineDate ────────────────────────────────────────

  describe("updateTaskLineDate", () => {
    it("leaves a date-like phrase in the description alone when setting a due date", () => {
      const line = "- [ ] Trip on 📅 2026-09-15, then relax ➕ 2026-08-01 ^trip"
      const result = tasks.updateTaskLineDate({
        taskLine: line,
        field: "due",
        date: "2026-09-20",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe(
        "- [ ] Trip on 📅 2026-09-15, then relax ➕ 2026-08-01 📅 2026-09-20 ^trip",
      )
    })

    it("clears only the real due date, never a date-like phrase in the description", () => {
      const line = "- [ ] Trip on 📅 2026-09-15, file taxes ➕ 2026-08-01 📅 2026-09-20 ^trip"
      const result = tasks.updateTaskLineDate({
        taskLine: line,
        field: "due",
        date: null,
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Trip on 📅 2026-09-15, file taxes ➕ 2026-08-01 ^trip")
    })

    it("sets a due date on a task without one (emoji)", () => {
      const line = "- [ ] My task ➕ 2026-08-01 ^my-task"
      const result = tasks.updateTaskLineDate({
        taskLine: line,
        field: "due",
        date: "2026-09-15",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 📅 2026-09-15 ^my-task")
    })

    it("replaces an existing due date", () => {
      const line = "- [ ] My task ➕ 2026-08-01 📅 2026-09-01 ^my-task"
      const result = tasks.updateTaskLineDate({
        taskLine: line,
        field: "due",
        date: "2026-10-01",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 📅 2026-10-01 ^my-task")
    })

    it("clears a due date", () => {
      const line = "- [ ] My task ➕ 2026-08-01 📅 2026-09-01 ^my-task"
      const result = tasks.updateTaskLineDate({
        taskLine: line,
        field: "due",
        date: null,
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 ^my-task")
    })

    it("sets a scheduled date in dataview format", () => {
      const line = "- [ ] My task [created:: 2026-08-01] ^my-task"
      const result = tasks.updateTaskLineDate({
        taskLine: line,
        field: "scheduled",
        date: "2026-09-10",
        config: DATAVIEW_CONFIG,
      })
      expect(result).toBe("- [ ] My task [created:: 2026-08-01] [scheduled:: 2026-09-10] ^my-task")
    })

    it("inserts a start date before scheduled when both exist", () => {
      const line = "- [ ] My task ➕ 2026-08-01 ⏳ 2026-09-10 ^my-task"
      const result = tasks.updateTaskLineDate({
        taskLine: line,
        field: "start",
        date: "2026-08-15",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 🛫 2026-08-15 ⏳ 2026-09-10 ^my-task")
    })

    it("clears a created date", () => {
      const line = "- [ ] My task ➕ 2026-08-01 📅 2026-09-01 ^my-task"
      const result = tasks.updateTaskLineDate({
        taskLine: line,
        field: "created",
        date: null,
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task 📅 2026-09-01 ^my-task")
    })
  })

  // ── updateTaskLineTaskId ──────────────────────────────────────

  describe("updateTaskLineTaskId", () => {
    it.each([
      { name: "a newline", lineBreak: "\n" },
      { name: "a carriage return", lineBreak: "\r" },
      { name: "a line separator", lineBreak: "\u2028" },
      { name: "a paragraph separator", lineBreak: "\u2029" },
    ])("does not mutate a body containing $name", ({ lineBreak }) => {
      const taskLine = `- [ ] First${lineBreak}second`

      expect(tasks.isTaskLine(taskLine)).toBe(false)
      expect(tasks.updateTaskLineTaskId({ taskLine, taskId: "abc123", config: EMOJI_CONFIG })).toBe(
        taskLine,
      )
    })

    it.each([
      { name: "without a trailing space", taskLine: "- [ ]", expected: "- [ ] 🆔 abc123" },
      { name: "with a trailing space", taskLine: "- [ ] ", expected: "- [ ] 🆔 abc123 " },
      { name: "ending in a hard break", taskLine: "- [ ]  ", expected: "- [ ] 🆔 abc123  " },
      {
        name: "glued to its text before a block link and hard break",
        taskLine: "- [ ]Old ^my-task  ",
        expected: "- [ ]Old 🆔 abc123 ^my-task  ",
      },
    ])("sets an ID on a task $name", ({ taskLine, expected }) => {
      expect(tasks.isTaskLine(taskLine)).toBe(true)
      expect(tasks.updateTaskLineTaskId({ taskLine, taskId: "abc123", config: EMOJI_CONFIG })).toBe(
        expected,
      )
    })

    it("sets a task ID (emoji format)", () => {
      const line = "- [ ] My task ➕ 2026-08-01 ^my-task"
      const result = tasks.updateTaskLineTaskId({
        taskLine: line,
        taskId: "abc123",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 🆔 abc123 ^my-task")
    })

    it("clears a task ID", () => {
      const line = "- [ ] My task 🆔 abc123 ➕ 2026-08-01 ^my-task"
      const result = tasks.updateTaskLineTaskId({
        taskLine: line,
        taskId: null,
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 ^my-task")
    })

    it("clears a task ID written with underscores and hyphens", () => {
      const line = "- [ ] My task 🆔 build_step-2 ➕ 2026-08-01 ^my-task"
      const result = tasks.updateTaskLineTaskId({
        taskLine: line,
        taskId: null,
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 ^my-task")
    })

    it("inserts a new task ID ahead of an existing depends_on field", () => {
      const line = "- [ ] My task ➕ 2026-08-01 ⛔ dep-a ^my-task"
      const result = tasks.updateTaskLineTaskId({
        taskLine: line,
        taskId: "abc123",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 🆔 abc123 ⛔ dep-a ^my-task")
    })

    it("leaves an id-like phrase in the description alone", () => {
      const line = "- [ ] Ticket 🆔 old-ref in the description ➕ 2026-08-01 ^my-task"
      const result = tasks.updateTaskLineTaskId({
        taskLine: line,
        taskId: "abc123",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe(
        "- [ ] Ticket 🆔 old-ref in the description ➕ 2026-08-01 🆔 abc123 ^my-task",
      )
    })

    it("sets a task ID (dataview format)", () => {
      const line = "- [ ] My task [created:: 2026-08-01] ^my-task"
      const result = tasks.updateTaskLineTaskId({
        taskLine: line,
        taskId: "xyz789",
        config: DATAVIEW_CONFIG,
      })
      expect(result).toBe("- [ ] My task [created:: 2026-08-01] [id:: xyz789] ^my-task")
    })
  })

  // ── updateTaskLineRecurrence ──────────────────────────────────

  describe("updateTaskLineRecurrence", () => {
    it("sets a recurrence rule (emoji format)", () => {
      const line = "- [ ] My task ➕ 2026-08-01 📅 2026-09-01 ^my-task"
      const result = tasks.updateTaskLineRecurrence({
        taskLine: line,
        recurrenceText: "every week",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task 🔁 every week ➕ 2026-08-01 📅 2026-09-01 ^my-task")
    })

    it("sets a recurrence rule (dataview format)", () => {
      const line = "- [ ] My task [created:: 2026-08-01] [due:: 2026-09-01] ^my-task"
      const result = tasks.updateTaskLineRecurrence({
        taskLine: line,
        recurrenceText: "every 2 weeks when done",
        config: DATAVIEW_CONFIG,
      })
      expect(result).toBe(
        "- [ ] My task [repeat:: every 2 weeks when done] [created:: 2026-08-01] [due:: 2026-09-01] ^my-task",
      )
    })

    it("clears a recurrence rule", () => {
      const line = "- [ ] My task 🔁 every week ➕ 2026-08-01 📅 2026-09-01 ^my-task"
      const result = tasks.updateTaskLineRecurrence({
        taskLine: line,
        recurrenceText: null,
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 📅 2026-09-01 ^my-task")
    })

    it("replaces an existing recurrence rule", () => {
      const line = "- [ ] My task 🔁 every week ➕ 2026-08-01 📅 2026-09-01 ^my-task"
      const result = tasks.updateTaskLineRecurrence({
        taskLine: line,
        recurrenceText: "every month when done",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe(
        "- [ ] My task 🔁 every month when done ➕ 2026-08-01 📅 2026-09-01 ^my-task",
      )
    })

    it("clearing a duplicated recurrence strips all copies", () => {
      const line = "- [ ] My task 🔁 every week 🔁 every day ➕ 2026-08-01 ^my-task"
      const result = tasks.updateTaskLineRecurrence({
        taskLine: line,
        recurrenceText: null,
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 ^my-task")
    })

    it("replacing a duplicated recurrence swaps the last and keeps the first", () => {
      const line = "- [ ] My task 🔁 every week 🔁 every day ➕ 2026-08-01 ^my-task"
      const result = tasks.updateTaskLineRecurrence({
        taskLine: line,
        recurrenceText: "every month",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task 🔁 every week 🔁 every month ➕ 2026-08-01 ^my-task")
    })
  })

  // ── updateTaskLineOnCompletion ────────────────────────────────

  describe("updateTaskLineOnCompletion", () => {
    it("sets onCompletion (emoji format)", () => {
      const line = "- [ ] My task ➕ 2026-08-01 📅 2026-09-01 ^my-task"
      const result = tasks.updateTaskLineOnCompletion({
        taskLine: line,
        onCompletion: "delete",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task 🏁 delete ➕ 2026-08-01 📅 2026-09-01 ^my-task")
    })

    it("sets onCompletion (dataview format)", () => {
      const line = "- [ ] My task [created:: 2026-08-01] [due:: 2026-09-01] ^my-task"
      const result = tasks.updateTaskLineOnCompletion({
        taskLine: line,
        onCompletion: "delete",
        config: DATAVIEW_CONFIG,
      })
      expect(result).toBe(
        "- [ ] My task [onCompletion:: delete] [created:: 2026-08-01] [due:: 2026-09-01] ^my-task",
      )
    })

    it("clears onCompletion", () => {
      const line = "- [ ] My task 🏁 delete ➕ 2026-08-01 📅 2026-09-01 ^my-task"
      const result = tasks.updateTaskLineOnCompletion({
        taskLine: line,
        onCompletion: null,
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 📅 2026-09-01 ^my-task")
    })

    it("replaces an existing value", () => {
      const line = "- [ ] My task 🏁 keep ➕ 2026-08-01 📅 2026-09-01 ^my-task"
      const result = tasks.updateTaskLineOnCompletion({
        taskLine: line,
        onCompletion: "delete",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task 🏁 delete ➕ 2026-08-01 📅 2026-09-01 ^my-task")
    })

    it("clearing strips duplicated emoji onCompletion fields", () => {
      const line = "- [ ] My task 🏁 delete 🏁 keep ➕ 2026-08-01 ^my-task"
      const result = tasks.updateTaskLineOnCompletion({
        taskLine: line,
        onCompletion: null,
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 ^my-task")
    })

    it("setting strips all copies before inserting the new value", () => {
      const line = "- [ ] My task 🏁 delete 🏁 keep ➕ 2026-08-01 ^my-task"
      const result = tasks.updateTaskLineOnCompletion({
        taskLine: line,
        onCompletion: "keep",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task 🏁 keep ➕ 2026-08-01 ^my-task")
    })

    it("clears a Dataview-format onCompletion field", () => {
      const line = "- [ ] My task [onCompletion:: delete] [created:: 2026-08-01] ^my-task"
      const result = tasks.updateTaskLineOnCompletion({
        taskLine: line,
        onCompletion: null,
        config: DATAVIEW_CONFIG,
      })
      expect(result).toBe("- [ ] My task [created:: 2026-08-01] ^my-task")
    })

    it("clearing strips duplicated Dataview-format fields", () => {
      const line =
        "- [ ] My task [onCompletion:: delete] [onCompletion:: keep] [created:: 2026-08-01] ^my-task"
      const result = tasks.updateTaskLineOnCompletion({
        taskLine: line,
        onCompletion: null,
        config: DATAVIEW_CONFIG,
      })
      expect(result).toBe("- [ ] My task [created:: 2026-08-01] ^my-task")
    })
  })

  describe("updateTaskLineRecurrence ordering with onCompletion", () => {
    it("inserts recurrence before an existing onCompletion field", () => {
      const line = "- [ ] My task 🏁 delete ➕ 2026-08-01 📅 2026-09-01 ^my-task"
      const result = tasks.updateTaskLineRecurrence({
        taskLine: line,
        recurrenceText: "every week",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe(
        "- [ ] My task 🔁 every week 🏁 delete ➕ 2026-08-01 📅 2026-09-01 ^my-task",
      )
    })
  })

  // ── updateTaskLineDependsOn ───────────────────────────────────

  describe("updateTaskLineDependsOn", () => {
    it("sets depends-on (emoji format)", () => {
      const line = "- [ ] My task ➕ 2026-08-01 ^my-task"
      const result = tasks.updateTaskLineDependsOn({
        taskLine: line,
        dependsOn: ["abc123", "def456"],
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 ⛔ abc123,def456 ^my-task")
    })

    it("clears depends-on", () => {
      const line = "- [ ] My task ⛔ abc123 ➕ 2026-08-01 ^my-task"
      const result = tasks.updateTaskLineDependsOn({
        taskLine: line,
        dependsOn: null,
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 ^my-task")
    })

    it("clears depends-on with empty array", () => {
      const line = "- [ ] My task ⛔ abc123 ➕ 2026-08-01 ^my-task"
      const result = tasks.updateTaskLineDependsOn({
        taskLine: line,
        dependsOn: [],
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 ^my-task")
    })

    // The parser reads `a , b` as two ids, so a write must replace the whole list
    it("replaces a depends-on list typed with spaces around the comma", () => {
      const line = "- [ ] My task ⛔ a , b ➕ 2026-08-01 ^my-task"
      const result = tasks.updateTaskLineDependsOn({
        taskLine: line,
        dependsOn: ["c"],
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 ⛔ c ^my-task")
    })

    it("clears a depends-on list typed with spaces around the comma", () => {
      const line = "- [ ] My task ➕ 2026-08-01 [dependsOn:: a , b] ^my-task"
      const result = tasks.updateTaskLineDependsOn({
        taskLine: line,
        dependsOn: null,
        config: DATAVIEW_CONFIG,
      })
      expect(result).toBe("- [ ] My task ➕ 2026-08-01 ^my-task")
    })
  })

  // ── buildTaskLine + extractTasks round-trip ───────────────────

  describe("buildTaskLine", () => {
    it("builds a minimal task line", () => {
      const line = tasks.buildTaskLine(
        {
          description: "Buy groceries",
          blockId: "buy-groceries",
          created: "2026-08-25",
        },
        EMOJI_CONFIG,
      )
      expect(line).toBe("- [ ] Buy groceries ➕ 2026-08-25 ^buy-groceries")
    })

    it("builds a line with no block link when no block id is given", () => {
      const line = tasks.buildTaskLine(
        {
          description: "Sub-step",
          created: "2026-08-25",
          indent: "\t",
        },
        EMOJI_CONFIG,
      )
      expect(line).toBe("\t- [ ] Sub-step ➕ 2026-08-25")
    })

    it("builds a task with all fields (emoji)", () => {
      const line = tasks.buildTaskLine(
        {
          description: "Ship the feature",
          blockId: "ship-feature",
          priority: "high",
          created: "2026-08-25",
          start: "2026-09-01",
          scheduled: "2026-09-10",
          due: "2026-09-15",
          taskId: "abc123",
          dependsOn: ["dep1", "dep2"],
        },
        EMOJI_CONFIG,
      )
      expect(line).toBe(
        "- [ ] Ship the feature ⏫ ➕ 2026-08-25 🛫 2026-09-01 ⏳ 2026-09-10 📅 2026-09-15 🆔 abc123 ⛔ dep1,dep2 ^ship-feature",
      )
    })

    it("builds a task in dataview format", () => {
      const line = tasks.buildTaskLine(
        {
          description: "Dataview task",
          blockId: "dv-task",
          created: "2026-08-25",
          due: "2026-09-01",
        },
        DATAVIEW_CONFIG,
      )
      expect(line).toBe("- [ ] Dataview task [created:: 2026-08-25] [due:: 2026-09-01] ^dv-task")
    })

    it("places onCompletion between recurrence and created", () => {
      const line = tasks.buildTaskLine(
        {
          description: "Recurring delete task",
          blockId: "rec-del",
          recurrence: "every week",
          onCompletion: "delete",
          created: "2026-08-25",
          due: "2026-09-15",
        },
        EMOJI_CONFIG,
      )
      expect(line).toBe(
        "- [ ] Recurring delete task 🔁 every week 🏁 delete ➕ 2026-08-25 📅 2026-09-15 ^rec-del",
      )
    })

    it("builds an indented sub-task", () => {
      const line = tasks.buildTaskLine(
        {
          description: "Sub-task",
          blockId: "sub",
          created: "2026-08-25",
          indent: "  ",
        },
        EMOJI_CONFIG,
      )
      expect(line).toBe("  - [ ] Sub-task ➕ 2026-08-25 ^sub")
    })

    it("round-trips through extractTasks with all fields intact", () => {
      const params = {
        description: "Round-trip test",
        blockId: "round-trip",
        priority: "highest" as const,
        created: "2026-08-25",
        start: "2026-09-01",
        scheduled: "2026-09-10",
        due: "2026-09-15",
        taskId: "rt-001",
        dependsOn: ["dep-a"],
      }
      const builtLine = tasks.buildTaskLine(params, EMOJI_CONFIG)
      const noteContent = `---\ntitle: Test\n---\n\n${builtLine}\n`
      const parsed = tasks.extractTasks(noteContent)
      expect(parsed).toEqual([
        task({
          line: 5,
          description: "Round-trip test",
          blockId: "round-trip",
          priority: "highest",
          createdDate: "2026-08-25",
          startDate: "2026-09-01",
          scheduledDate: "2026-09-10",
          dueDate: "2026-09-15",
          taskId: "rt-001",
          dependsOn: ["dep-a"],
        }),
      ])
    })

    it("round-trips dataview format", () => {
      const dvConfig = DATAVIEW_CONFIG
      const builtLine = tasks.buildTaskLine(
        {
          description: "DV round-trip",
          blockId: "dv-rt",
          created: "2026-08-25",
          due: "2026-09-01",
          priority: "medium",
        },
        dvConfig,
      )
      const parsed = tasks.extractTasks(`---\ntitle: Test\n---\n\n${builtLine}\n`)
      expect(parsed).toEqual([
        task({
          line: 5,
          description: "DV round-trip",
          dueDate: "2026-09-01",
          createdDate: "2026-08-25",
          priority: "medium",
          blockId: "dv-rt",
        }),
      ])
    })
  })

  // ── buildNextOccurrenceLine ──────────────────────────────────

  describe("buildNextOccurrenceLine", () => {
    it("resets to todo and replaces dates with the next occurrence", () => {
      const result = tasks.buildNextOccurrenceLine({
        taskLine: "- [x] Water plants 🔁 every week 📅 2026-01-05 ✅ 2026-01-05 ^water",
        nextDates: {
          startDate: null,
          scheduledDate: null,
          dueDate: "2026-01-12",
        },
        today: "2026-01-05",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Water plants 🔁 every week 📅 2026-01-12")
    })

    it("keeps the priority and inline tag on the spawn", () => {
      const result = tasks.buildNextOccurrenceLine({
        taskLine: "- [x] Water plants ⏫ 🔁 every week 📅 2026-01-05 #chore ✅ 2026-01-05 ^water",
        nextDates: {
          startDate: null,
          scheduledDate: null,
          dueDate: "2026-01-12",
        },
        today: "2026-01-05",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Water plants ⏫ 🔁 every week #chore 📅 2026-01-12")
    })

    it("strips the block link, task id, and depends-on from the spawn", () => {
      const result = tasks.buildNextOccurrenceLine({
        taskLine: "- [x] Sync 🔁 every month 📅 2026-01-31 🆔 sync1 ⛔ prep1 ✅ 2026-01-31 ^sync",
        nextDates: {
          startDate: null,
          scheduledDate: null,
          dueDate: "2026-02-28",
        },
        today: "2026-01-31",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Sync 🔁 every month 📅 2026-02-28")
    })

    it("stamps a fresh created date when setCreatedDate is on", () => {
      const configWithCreated = {
        ...EMOJI_CONFIG,
        setCreatedDate: true,
      }
      const result = tasks.buildNextOccurrenceLine({
        taskLine: "- [x] Habit 🔁 every week ➕ 2026-01-01 📅 2026-01-05 ✅ 2026-01-05 ^habit",
        nextDates: {
          startDate: null,
          scheduledDate: null,
          dueDate: "2026-01-12",
        },
        today: "2026-01-05",
        config: configWithCreated,
      })
      expect(result).toBe("- [ ] Habit 🔁 every week ➕ 2026-01-05 📅 2026-01-12")
    })

    it("strips the original created date when setCreatedDate is off", () => {
      const result = tasks.buildNextOccurrenceLine({
        taskLine: "- [x] Habit 🔁 every week ➕ 2026-01-01 📅 2026-01-05 ✅ 2026-01-05 ^habit",
        nextDates: {
          startDate: null,
          scheduledDate: null,
          dueDate: "2026-01-12",
        },
        today: "2026-01-05",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Habit 🔁 every week 📅 2026-01-12")
    })

    it("shifts all three dates for the next occurrence", () => {
      const result = tasks.buildNextOccurrenceLine({
        taskLine:
          "- [x] Report 🔁 every week 🛫 2026-01-03 ⏳ 2026-01-08 📅 2026-01-10 ✅ 2026-01-10",
        nextDates: {
          startDate: "2026-01-10",
          scheduledDate: "2026-01-15",
          dueDate: "2026-01-17",
        },
        today: "2026-01-10",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("- [ ] Report 🔁 every week 🛫 2026-01-10 ⏳ 2026-01-15 📅 2026-01-17")
    })

    it("preserves the indentation of the completed line", () => {
      const result = tasks.buildNextOccurrenceLine({
        taskLine: "  - [x] Sub-task 🔁 every day 📅 2026-01-05 ✅ 2026-01-05",
        nextDates: {
          startDate: null,
          scheduledDate: null,
          dueDate: "2026-01-06",
        },
        today: "2026-01-05",
        config: EMOJI_CONFIG,
      })
      expect(result).toBe("  - [ ] Sub-task 🔁 every day 📅 2026-01-06")
    })

    it("produces Dataview-format fields for a Dataview config", () => {
      const result = tasks.buildNextOccurrenceLine({
        taskLine:
          "- [x] DV task [repeat:: every week] [due:: 2026-01-05] [completion:: 2026-01-05] ^dv",
        nextDates: {
          startDate: null,
          scheduledDate: null,
          dueDate: "2026-01-12",
        },
        today: "2026-01-05",
        config: DATAVIEW_CONFIG,
      })
      expect(result).toBe("- [ ] DV task [repeat:: every week] [due:: 2026-01-12]")
    })
  })

  // ── Depth and parent tracking in extractTasks ─────────────────

  describe("depth and parent tracking", () => {
    it("assigns depth 0 and null parent to top-level tasks", () => {
      const content = "---\ntitle: Test\n---\n\n- [ ] Task A ^a\n- [ ] Task B ^b\n"
      const parsed = tasks.extractTasks(content)
      expect(parsed).toEqual([
        task({
          line: 5,
          description: "Task A",
          blockId: "a",
          depth: 0,
          parentLine: null,
        }),
        task({
          line: 6,
          description: "Task B",
          blockId: "b",
          depth: 0,
          parentLine: null,
        }),
      ])
    })

    it("does not attach a task nested under a plain bullet to an earlier task", () => {
      const content =
        [
          "- [ ] Earlier task ^earlier",
          "- Agenda",
          "  - [ ] Call dentist ^call-dentist",
          "  - [ ] Book flights ^book-flights",
        ].join("\n") + "\n"
      const parsed = tasks.extractTasks(content)
      expect(parsed).toEqual([
        task({
          line: 1,
          description: "Earlier task",
          blockId: "earlier",
          depth: 0,
          parentLine: null,
        }),
        task({
          line: 3,
          description: "Call dentist",
          blockId: "call-dentist",
          depth: 0,
          parentLine: null,
        }),
        task({
          line: 4,
          description: "Book flights",
          blockId: "book-flights",
          depth: 0,
          parentLine: null,
        }),
      ])
    })

    it("keeps a task's sub-tasks when a deeper plain bullet sits between them", () => {
      const content =
        ["- [ ] Parent ^parent", "    - note under the parent", "  - [ ] Child ^child"].join("\n") +
        "\n"
      const parsed = tasks.extractTasks(content)
      expect(parsed).toEqual([
        task({
          line: 1,
          description: "Parent",
          blockId: "parent",
          depth: 0,
          parentLine: null,
        }),
        task({
          line: 3,
          description: "Child",
          blockId: "child",
          depth: 1,
          parentLine: 1,
        }),
      ])
    })

    it("assigns depth 1 and parent to indented sub-tasks", () => {
      const content =
        ["---", "title: Test", "---", "", "- [ ] Parent ^parent", "  - [ ] Child ^child"].join(
          "\n",
        ) + "\n"
      const parsed = tasks.extractTasks(content)
      expect(parsed).toEqual([
        task({
          line: 5,
          description: "Parent",
          blockId: "parent",
          depth: 0,
          parentLine: null,
        }),
        task({
          line: 6,
          description: "Child",
          blockId: "child",
          depth: 1,
          parentLine: 5,
        }),
      ])
    })

    it("tracks depth 2 for deeply nested tasks", () => {
      const content =
        [
          "---",
          "title: Test",
          "---",
          "",
          "- [ ] Root ^root",
          "  - [ ] Level 1 ^l1",
          "    - [ ] Level 2 ^l2",
        ].join("\n") + "\n"
      const parsed = tasks.extractTasks(content)
      expect(parsed).toEqual([
        task({
          line: 5,
          description: "Root",
          blockId: "root",
          depth: 0,
          parentLine: null,
        }),
        task({
          line: 6,
          description: "Level 1",
          blockId: "l1",
          depth: 1,
          parentLine: 5,
        }),
        task({
          line: 7,
          description: "Level 2",
          blockId: "l2",
          depth: 2,
          parentLine: 6,
        }),
      ])
    })

    it("correctly pops the stack for sibling tasks after children", () => {
      const content =
        [
          "---",
          "title: Test",
          "---",
          "",
          "- [ ] Parent A ^pa",
          "  - [ ] Child of A ^ca",
          "- [ ] Parent B ^pb",
        ].join("\n") + "\n"
      const parsed = tasks.extractTasks(content)
      expect(parsed).toEqual([
        task({
          line: 5,
          description: "Parent A",
          blockId: "pa",
          depth: 0,
          parentLine: null,
        }),
        task({
          line: 6,
          description: "Child of A",
          blockId: "ca",
          depth: 1,
          parentLine: 5,
        }),
        task({
          line: 7,
          description: "Parent B",
          blockId: "pb",
          depth: 0,
          parentLine: null,
        }),
      ])
    })

    it("attributes top-level tasks to the next heading after a nested list", () => {
      const content =
        [
          "---",
          "title: Test",
          "---",
          "",
          "## Active",
          "- [ ] Task A ^a",
          "  - [ ] Sub A ^sa",
          "## Up Next",
          "  - [ ] Task B ^b",
        ].join("\n") + "\n"
      const parsed = tasks.extractTasks(content)
      expect(parsed).toEqual([
        task({
          line: 6,
          description: "Task A",
          blockId: "a",
          heading: "Active",
          depth: 0,
          parentLine: null,
        }),
        task({
          line: 7,
          description: "Sub A",
          blockId: "sa",
          heading: "Active",
          depth: 1,
          parentLine: 6,
        }),
        task({
          line: 9,
          description: "Task B",
          blockId: "b",
          heading: "Up Next",
          depth: 0,
          parentLine: null,
        }),
      ])
    })

    it("starts an indented task after a heading without a parent from the prior section", () => {
      const content = [
        "## Active",
        "- [ ] Parent ^parent",
        "  - [ ] Child ^child",
        "## Up Next",
        "  - [ ] Independent ^independent",
      ].join("\n")

      expect(tasks.extractTasks(content)).toEqual([
        task({ line: 2, description: "Parent", blockId: "parent", heading: "Active" }),
        task({
          line: 3,
          description: "Child",
          blockId: "child",
          heading: "Active",
          depth: 1,
          parentLine: 2,
        }),
        task({
          line: 5,
          description: "Independent",
          blockId: "independent",
          heading: "Up Next",
        }),
      ])
    })

    it("handles non-task lines between parent and child", () => {
      const content =
        [
          "---",
          "title: Test",
          "---",
          "",
          "- [ ] Parent ^parent",
          "  - Not a task line",
          "  - [ ] Child ^child",
        ].join("\n") + "\n"
      const parsed = tasks.extractTasks(content)
      expect(parsed).toEqual([
        task({
          line: 5,
          description: "Parent",
          blockId: "parent",
          depth: 0,
          parentLine: null,
        }),
        task({
          line: 7,
          description: "Child",
          blockId: "child",
          depth: 1,
          parentLine: 5,
        }),
      ])
    })

    it("handles blockquote-prefixed tasks at depth 0", () => {
      const content =
        ["---", "title: Test", "---", "", "> - [ ] Blockquoted task ^bq"].join("\n") + "\n"
      const parsed = tasks.extractTasks(content)
      expect(parsed).toEqual([
        task({
          line: 5,
          description: "Blockquoted task",
          blockId: "bq",
          depth: 0,
          parentLine: null,
        }),
      ])
    })
  })

  // ── parseKanbanCardInsertionMethod ─────────────────────────────

  describe("parseKanbanCardInsertionMethod", () => {
    it("returns undefined when no kanban:settings block exists", () => {
      const bodyLines = ["## Active", "", "- [ ] Task"]
      expect(tasks.parseKanbanCardInsertionMethod(bodyLines)).toBeUndefined()
    })

    it("returns undefined when the key is absent from the settings JSON", () => {
      const bodyLines = [
        "## Active",
        "",
        "%% kanban:settings",
        "```",
        '{"kanban-plugin":"board"}',
        "```",
        "%%",
      ]
      expect(tasks.parseKanbanCardInsertionMethod(bodyLines)).toBeUndefined()
    })

    it('returns "prepend" when the setting is "prepend"', () => {
      const bodyLines = [
        "## Active",
        "",
        "%% kanban:settings",
        "```",
        '{"kanban-plugin":"board","new-card-insertion-method":"prepend"}',
        "```",
        "%%",
      ]
      expect(tasks.parseKanbanCardInsertionMethod(bodyLines)).toBe("prepend")
    })

    it('returns "append" when the setting is "append"', () => {
      const bodyLines = [
        "## Active",
        "",
        "%% kanban:settings",
        "```",
        '{"kanban-plugin":"board","new-card-insertion-method":"append"}',
        "```",
        "%%",
      ]
      expect(tasks.parseKanbanCardInsertionMethod(bodyLines)).toBe("append")
    })

    it("handles the ```json language tag on the code fence", () => {
      const bodyLines = [
        "%% kanban:settings",
        "```json",
        '{"new-card-insertion-method":"append"}',
        "```",
        "%%",
      ]
      expect(tasks.parseKanbanCardInsertionMethod(bodyLines)).toBe("append")
    })

    it("returns undefined for malformed JSON", () => {
      const bodyLines = ["%% kanban:settings", "```", "{not valid json", "```", "%%"]
      expect(tasks.parseKanbanCardInsertionMethod(bodyLines)).toBeUndefined()
    })

    it("returns undefined for an unrecognized insertion method value", () => {
      const bodyLines = [
        "%% kanban:settings",
        "```",
        '{"new-card-insertion-method":"custom-value"}',
        "```",
        "%%",
      ]
      expect(tasks.parseKanbanCardInsertionMethod(bodyLines)).toBeUndefined()
    })

    it("returns undefined when the settings block has no code fence", () => {
      const bodyLines = ["%% kanban:settings", '{"new-card-insertion-method":"append"}', "%%"]
      expect(tasks.parseKanbanCardInsertionMethod(bodyLines)).toBeUndefined()
    })
  })
})

describe("tasks.diffTaskRoundTrip", () => {
  it("reports no divergence for a clean line matching every submitted field", () => {
    const divergences = tasks.diffTaskRoundTrip({
      taskLine: "- [ ] Fix login ⏫ ➕ 2026-09-11 ^fix-login",
      priorTaskLine: null,
      submitted: {
        description: "Fix login",
        priority: "high",
        createdDate: "2026-09-11",
      },
    })
    expect(divergences).toEqual([])
  })

  it("reports description truncation and the materialized recurrence when prose ends in a parseable recurrence", () => {
    const divergences = tasks.diffTaskRoundTrip({
      taskLine: "- [ ] check 🔁 every week with the team ➕ 2026-09-11 ^t1",
      priorTaskLine: null,
      submitted: {
        description: "check 🔁 every week with the team",
        createdDate: "2026-09-11",
      },
    })
    expect(divergences).toEqual([
      {
        field: "description",
        expected: "check 🔁 every week with the team",
        expectedSource: "submitted",
        storedValue: "check",
        consumedTail: "🔁 every week with the team",
      },
      {
        field: "recurrence",
        expected: null,
        expectedSource: "none",
        storedValue: "every week with the team",
      },
    ])
  })

  it("reports no divergence when a pre-existing recurrence survives an unrelated update", () => {
    const divergences = tasks.diffTaskRoundTrip({
      taskLine: "- [ ] Water plants 🔁 every day ➕ 2026-01-01 📅 2026-09-20 ^water",
      priorTaskLine: "- [ ] Water plants 🔁 every day ➕ 2026-01-01 ^water",
      submitted: { dueDate: "2026-09-20" },
    })
    expect(divergences).toEqual([])
  })

  it("reports no divergence for machine-stamped completion dates declared in the submitted set", () => {
    const divergences = tasks.diffTaskRoundTrip({
      taskLine: "- [x] Ship it ➕ 2026-01-01 ✅ 2026-09-11 ^ship",
      priorTaskLine: "- [ ] Ship it ➕ 2026-01-01 ^ship",
      submitted: { doneDate: "2026-09-11", cancelledDate: null },
    })
    expect(divergences).toEqual([])
  })

  it("reports no divergence for leading or trailing whitespace in the submitted description", () => {
    const divergences = tasks.diffTaskRoundTrip({
      taskLine: "- [ ] Tidy desk ^tidy",
      priorTaskLine: null,
      submitted: { description: "  Tidy desk  " },
    })
    expect(divergences).toEqual([])
  })

  it("reports the truncated description and the overwritten depends_on when prose contains a dependency signifier", () => {
    // The prose after ⛔ must be id-grammar words ([a-zA-Z0-9_-]+) for the
    // parser to read it as a dependency list — ordinary prose with spaces
    // or punctuation after the emoji stays description text.
    const divergences = tasks.diffTaskRoundTrip({
      taskLine: "- [ ] Fix ⛔ prose ➕ 2026-01-01 ⛔ real-dep ^m1",
      priorTaskLine: "- [ ] Old ➕ 2026-01-01 ⛔ old-dep ^m1",
      submitted: { description: "Fix ⛔ prose", dependsOn: ["real-dep"] },
    })
    expect(divergences).toEqual([
      {
        field: "description",
        expected: "Fix ⛔ prose",
        expectedSource: "submitted",
        storedValue: "Fix",
        consumedTail: "⛔ prose",
      },
      {
        field: "depends_on",
        expected: "real-dep",
        expectedSource: "submitted",
        storedValue: "prose",
      },
    ])
  })

  it("reports the Dataview inline-field form the same way as emoji signifiers", () => {
    const divergences = tasks.diffTaskRoundTrip({
      taskLine: "- [ ] Note things [repeat:: every day] ^dv",
      priorTaskLine: null,
      submitted: { description: "Note things [repeat:: every day]" },
    })
    expect(divergences).toEqual([
      {
        field: "description",
        expected: "Note things [repeat:: every day]",
        expectedSource: "submitted",
        storedValue: "Note things",
        consumedTail: "[repeat:: every day]",
      },
      {
        field: "recurrence",
        expected: null,
        expectedSource: "none",
        storedValue: "every day",
      },
    ])
  })

  it("reports an empty stored description when the whole submitted text parses as metadata", () => {
    const divergences = tasks.diffTaskRoundTrip({
      taskLine: "- [ ] 🔁 every day ^all-meta",
      priorTaskLine: null,
      submitted: { description: "🔁 every day" },
    })
    expect(divergences).toEqual([
      {
        field: "description",
        expected: "🔁 every day",
        expectedSource: "submitted",
        storedValue: null,
        consumedTail: "🔁 every day",
      },
      {
        field: "recurrence",
        expected: null,
        expectedSource: "none",
        storedValue: "every day",
      },
    ])
  })

  it("reports a submitted null clear that did not take effect", () => {
    const divergences = tasks.diffTaskRoundTrip({
      taskLine: "- [ ] T 📅 2026-01-01 ^t",
      priorTaskLine: "- [ ] T 📅 2026-01-01 ^t",
      submitted: { dueDate: null },
    })
    expect(divergences).toEqual([
      {
        field: "due",
        expected: null,
        expectedSource: "submitted",
        storedValue: "2026-01-01",
      },
    ])
  })

  it("reports no divergence for a satisfied null clear", () => {
    const divergences = tasks.diffTaskRoundTrip({
      taskLine: "- [ ] T ^t",
      priorTaskLine: "- [ ] T 📅 2026-01-01 ^t",
      submitted: { dueDate: null },
    })
    expect(divergences).toEqual([])
  })

  it("reports a prior-sourced divergence when a field disappears without the call clearing it", () => {
    const divergences = tasks.diffTaskRoundTrip({
      taskLine: "- [ ] T ^t",
      priorTaskLine: "- [ ] T 📅 2026-01-01 ^t",
      submitted: {},
    })
    expect(divergences).toEqual([
      {
        field: "due",
        expected: "2026-01-01",
        expectedSource: "prior",
        storedValue: null,
      },
    ])
  })

  it("returns an empty array for a non-task line", () => {
    const divergences = tasks.diffTaskRoundTrip({
      taskLine: "just a paragraph",
      priorTaskLine: null,
      submitted: { description: "just a paragraph" },
    })
    expect(divergences).toEqual([])
  })

  it("quotes the parser view, tags re-appended, when the submitted description had a tag after a consumed field", () => {
    const divergences = tasks.diffTaskRoundTrip({
      taskLine: "- [ ] Fix login bug 📅 2026-01-01 #urgent ➕ 2026-09-11 ^lb",
      priorTaskLine: null,
      submitted: {
        description: "Fix login bug 📅 2026-01-01 #urgent",
        createdDate: "2026-09-11",
      },
    })
    expect(divergences).toEqual([
      {
        field: "description",
        expected: "Fix login bug 📅 2026-01-01 #urgent",
        expectedSource: "submitted",
        storedValue: "Fix login bug #urgent",
      },
      {
        field: "due",
        expected: null,
        expectedSource: "none",
        storedValue: "2026-01-01",
      },
    ])
  })

  it("reports no divergence when the parser view equals the submitted description exactly", () => {
    // The slot differs (the tag sits in the metadata tail), but the parser
    // re-appends it, so nothing the caller submitted was lost.
    const divergences = tasks.diffTaskRoundTrip({
      taskLine: "- [ ] Fix bug 📅 2026-01-01 #urgent ^x",
      priorTaskLine: "- [ ] Fix bug 📅 2026-01-01 #urgent ^x",
      submitted: { description: "Fix bug #urgent" },
    })
    expect(divergences).toEqual([])
  })

  it("reports an on_completion value materializing from a description tail", () => {
    const divergences = tasks.diffTaskRoundTrip({
      taskLine: "- [ ] archive this 🏁 delete ^oc",
      priorTaskLine: null,
      submitted: { description: "archive this 🏁 delete" },
    })
    expect(divergences).toEqual([
      {
        field: "description",
        expected: "archive this 🏁 delete",
        expectedSource: "submitted",
        storedValue: "archive this",
        consumedTail: "🏁 delete",
      },
      {
        field: "on_completion",
        expected: null,
        expectedSource: "none",
        storedValue: "delete",
      },
    ])
  })

  it("reports no description divergence when a cleared field migrates a trailing tag into the slot", () => {
    // Clearing the only metadata field moves "#project" from the metadata
    // tail into the description slot; the parser's description is identical
    // before and after, so nothing diverged.
    const divergences = tasks.diffTaskRoundTrip({
      taskLine: "- [ ] Deploy #project ^deploy",
      priorTaskLine: "- [ ] Deploy 📅 2026-09-01 #project ^deploy",
      submitted: { dueDate: null },
    })
    expect(divergences).toEqual([])
  })
})
