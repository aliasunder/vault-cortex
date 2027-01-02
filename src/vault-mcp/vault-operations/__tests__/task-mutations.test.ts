import { describe, it, expect, onTestFinished, vi } from "vitest"
import { writeFile, readFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { DateTime } from "luxon"

// Pass-through spies, so a test can stub the identity reads the path walk
// makes (helpers/stub-entry-identity.ts) and see which files were read
vi.mock("node:fs/promises", { spy: true })
import { taskMutations as recordedTaskMutations } from "../task-mutations.js"
import { createTestHistory } from "../version-history/__tests__/helpers/create-test-history.js"
import { taskMutations } from "./helpers/writes-with-test-defaults.js"
import { captureRejection } from "./helpers/capture-rejection.js"
import { createTempVault } from "./helpers/create-temp-vault.js"
import { stubLstatAliases } from "./helpers/stub-entry-identity.js"
import { writeTasksPluginConfig } from "./helpers/write-tasks-plugin-config.js"
import * as lineParsers from "../../obsidian-markdown/lines.js"
import {
  DEFAULT_STATUS_REGISTRY,
  type StatusClassification,
} from "../../obsidian-markdown/tasks.js"
import { UnkeepableOpeningBlockError } from "../../obsidian-markdown/frontmatter.js"
import { logger } from "../../../logger.js"

// ── Helpers ─────────────────────────────────────────────────────

const createVault = (): Promise<string> => createTempVault("task-mutations-test-")

const writeTestNote = async (
  vaultPath: string,
  notePath: string,
  content: string,
): Promise<void> => {
  const dir = join(vaultPath, ...notePath.split("/").slice(0, -1))

  if (dir !== vaultPath) await mkdir(dir, { recursive: true })
  await writeFile(join(vaultPath, notePath), content, "utf8")
}

const readTestNote = async (vaultPath: string, notePath: string): Promise<string> =>
  readFile(join(vaultPath, notePath), "utf8")

const today = (): string => DateTime.now().toISODate()

// Registries passed as `statusRegistry`, the way the tool layer passes the
// index's boot-time map. A write never takes its registry from the plugin
// file, so a test that needs a custom status supplies the map directly.

/** The defaults plus a NON_TASK "Forwarded" checkbox. */
const NON_TASK_REGISTRY: ReadonlyMap<string, StatusClassification> = new Map([
  ...DEFAULT_STATUS_REGISTRY,
  [">", "non_task"],
])

/** The defaults plus a DONE-typed "Deployed" checkbox. */
const DEPLOYED_DONE_REGISTRY: ReadonlyMap<string, StatusClassification> = new Map([
  ...DEFAULT_STATUS_REGISTRY,
  ["D", "done"],
])

// ── Fixtures ────────────────────────────────────────────────────

const SIMPLE_NOTE = `---
title: Tasks
---

- [ ] Buy groceries ➕ 2026-07-01
- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog
- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10
`

const KANBAN_BOARD = `---
title: Board
kanban-plugin: board
---

## Active

- [/] In-progress task ➕ 2026-07-01 ^active-task
- [ ] Second task ➕ 2026-07-02

## Up Next

- [ ] Planned task ⏫ ➕ 2026-07-03 ^planned-task

## Done

- [x] Completed ➕ 2026-06-01 ✅ 2026-06-15

%% kanban:settings
\`\`\`
{"kanban-plugin":"board"}
\`\`\`
%%
`

const KANBAN_WITH_COMPLETE_MARKER = `---
kanban-plugin: board
---

## Active

- [ ] Task A ➕ 2026-07-01 ^task-a

## Archive

**Complete**
- [x] Old task ➕ 2026-06-01 ✅ 2026-06-10
`

const KANBAN_NO_DONE_LANE = `---
kanban-plugin: board
---

## Active

- [ ] Task A ➕ 2026-07-01 ^task-a

## Backlog

- [ ] Task B ➕ 2026-07-02
`

const KANBAN_MULTIPLE_DONE_LANES = `---
kanban-plugin: board
---

## Active

- [ ] Task A ➕ 2026-07-01 ^task-a

## Done

**Complete**
- [x] Done 1

## Archived

**Complete**
- [x] Done 2
`

const KANBAN_WITH_SUBITEMS = `---
kanban-plugin: board
---

## Active

- [ ] Parent task ➕ 2026-07-01 ^parent
  - Sub-item 1
  - Sub-item 2

## Done

- [x] Old done
`

/** A card inside a blockquote with a quoted checklist item — the parser
 *  strips `>` before measuring depth, so Stage 1 is the card's child. */
const QUOTED_BOARD = `---
kanban-plugin: board
---

## Active

> - [ ] Quoted parent ➕ 2026-07-01 ^quoted-parent
>   - [ ] Stage 1

## Done
`

/** A checklist item indented under a non-task bullet, with a task above the
 *  bullet: raw indent says sub-task, the parser says top-level — the plain
 *  bullet closes the earlier task's scope. */
const TASK_UNDER_PLAIN_BULLET = `## Active

- [ ] Earlier task ^earlier
- Agenda
  - [ ] Call dentist ^call-dentist

## Done
`

const PRIORITY_NOTE = `---
title: Priority
---

- [ ] No priority task ➕ 2026-07-01 ^no-pri
- [ ] Has priority ⏫ ➕ 2026-07-02 ^has-pri
- [ ] Plain task without dates ^plain-task
`

/** Lane names "Lane 1" through "Lane <count>", for notes with many headings. */
const numberedLaneNames = (count: number): string[] => {
  return Array.from({ length: count }, (_, index) => `Lane ${index + 1}`)
}

// ── Status changes ──────────────────────────────────────────────

describe("task-mutations", () => {
  describe("a backslash in the path", () => {
    it("updates the task in the note the separator spelling names", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "Projects/tasks.md", SIMPLE_NOTE)
      // A root-level file whose name holds the backslash, which a literal read would update
      await writeTestNote(vault, "Projects\\tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "Projects\\tasks.md",
          line: 5,
          status: "in_progress",
        },
        logger,
      )

      expect(result).toEqual({
        path: "Projects\\tasks.md",
        line: 5,
        description: "Buy groceries",
        changes: ["status: todo → in_progress"],
      })
      expect(await readTestNote(vault, "Projects/tasks.md")).toBe(
        SIMPLE_NOTE.replace("- [ ] Buy groceries", "- [/] Buy groceries"),
      )
      expect(await readTestNote(vault, "Projects\\tasks.md")).toBe(SIMPLE_NOTE)
    })
  })

  describe("status changes", () => {
    it("completes a simple non-Kanban task — checkbox and done date", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          line: 5,
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Buy groceries",
        changes: ["status: todo → done"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [x] Buy groceries ➕ 2026-07-01 ✅ ${today()}\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n`,
      )
    })

    it("keeps a last line that holds only a carriage return", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", "---\ntitle: Tasks\n---\n- [ ] Buy groceries\n\r")

      await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          line: 4,
          status: "in_progress",
        },
        logger,
      )

      expect(await readTestNote(vault, "tasks.md")).toBe(
        "---\ntitle: Tasks\n---\n- [/] Buy groceries\n\n",
      )
    })

    it("sets a task to in_progress", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          line: 5,
          status: "in_progress",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Buy groceries",
        changes: ["status: todo → in_progress"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [/] Buy groceries ➕ 2026-07-01\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n",
      )
    })

    it("un-completes a done task — removes done date", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          line: 7,
          status: "todo",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 7,
        description: "Done task",
        changes: ["status: done → todo"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n- [ ] Done task ➕ 2026-07-01\n",
      )
    })

    it("cancels a task — checkbox and cancelled date", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          line: 5,
          status: "cancelled",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Buy groceries",
        changes: ["status: todo → cancelled"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [-] Buy groceries ➕ 2026-07-01 ❌ ${today()}\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n`,
      )
    })

    it("identifies a task by block_id", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "walk-dog",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "walk-dog",
        path: "tasks.md",
        line: 6,
        description: "Walk the dog",
        changes: ["status: todo → done"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [x] Walk the dog ➕ 2026-07-02 ✅ ${today()} ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n`,
      )
    })

    it("identifies a task by line number", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          line: 6,
          status: "in_progress",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "walk-dog",
        path: "tasks.md",
        line: 6,
        description: "Walk the dog",
        changes: ["status: todo → in_progress"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [/] Walk the dog ➕ 2026-07-02 ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n",
      )
    })
  })

  // ── Priority changes ────────────────────────────────────────────

  describe("priority changes", () => {
    it("adds priority to a task with none", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", PRIORITY_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "no-pri",
          priority: "high",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "no-pri",
        path: "tasks.md",
        line: 5,
        description: "No priority task",
        changes: ["priority: (none) → high"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Priority\n---\n\n- [ ] No priority task ⏫ ➕ 2026-07-01 ^no-pri\n- [ ] Has priority ⏫ ➕ 2026-07-02 ^has-pri\n- [ ] Plain task without dates ^plain-task\n",
      )
    })

    it("changes an existing priority", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", PRIORITY_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "has-pri",
          priority: "highest",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "has-pri",
        path: "tasks.md",
        line: 6,
        description: "Has priority",
        changes: ["priority: high → highest"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Priority\n---\n\n- [ ] No priority task ➕ 2026-07-01 ^no-pri\n- [ ] Has priority 🔺 ➕ 2026-07-02 ^has-pri\n- [ ] Plain task without dates ^plain-task\n",
      )
    })

    it("removes priority with null", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", PRIORITY_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "has-pri",
          priority: null,
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "has-pri",
        path: "tasks.md",
        line: 6,
        description: "Has priority",
        changes: ["priority: high → (none)"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Priority\n---\n\n- [ ] No priority task ➕ 2026-07-01 ^no-pri\n- [ ] Has priority ➕ 2026-07-02 ^has-pri\n- [ ] Plain task without dates ^plain-task\n",
      )
    })

    it("inserts priority before block_id when no date signifiers", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", PRIORITY_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "plain-task",
          priority: "low",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "plain-task",
        path: "tasks.md",
        line: 7,
        description: "Plain task without dates",
        changes: ["priority: (none) → low"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Priority\n---\n\n- [ ] No priority task ➕ 2026-07-01 ^no-pri\n- [ ] Has priority ⏫ ➕ 2026-07-02 ^has-pri\n- [ ] Plain task without dates 🔽 ^plain-task\n",
      )
    })
  })

  // ── Heading moves ─────────────────────────────────────────────

  describe("heading moves", () => {
    it("moves a task between Kanban headings", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_BOARD)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "planned-task",
          heading: "Active",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "planned-task",
        heading: "Active",
        path: "board.md",
        line: 7,
        description: "Planned task",
        changes: ["heading: Up Next → Active"],
      })
      const content = await readTestNote(vault, "board.md")
      const activeSection = content.split("## Active")[1]?.split("## ")[0] ?? ""
      expect(activeSection).toBe(
        "\n- [ ] Planned task ⏫ ➕ 2026-07-03 ^planned-task\n\n- [/] In-progress task ➕ 2026-07-01 ^active-task\n- [ ] Second task ➕ 2026-07-02\n\n",
      )
    })

    it("returns the block_id when the moved line ends with a hard break", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "board.md",
        "## Active\n\n- [ ] Walk the dog ➕ 2026-07-01 ^walk  \n\n## Done\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "walk",
          heading: "Done",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "walk",
        heading: "Done",
        path: "board.md",
        line: 5,
        description: "Walk the dog",
        changes: ["heading: Active → Done"],
      })
      const content = await readTestNote(vault, "board.md")
      // The raw line moves untouched — trailing hard break included.
      expect(content).toBe("## Active\n\n\n## Done\n- [ ] Walk the dog ➕ 2026-07-01 ^walk  \n")
    })

    it("moves a task to a heading whose text is empty when that heading is given", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "board.md",
        "---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Task A ➕ 2026-07-01 ^task-a\n- [ ] Task B ➕ 2026-07-02 ^task-b\n\n## \n\n- [ ] Unnamed ➕ 2026-06-01 ^unnamed\n\n## Done\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "task-a",
          heading: "",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "task-a",
        heading: "",
        path: "board.md",
        line: 10,
        description: "Task A",
        changes: ["heading: Active → "],
      })
      const content = await readTestNote(vault, "board.md")
      expect(content).toBe(
        "---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Task B ➕ 2026-07-02 ^task-b\n\n## \n- [ ] Task A ➕ 2026-07-01 ^task-a\n\n- [ ] Unnamed ➕ 2026-06-01 ^unnamed\n\n## Done\n",
      )
    })

    it("moves a task out of a later lane with the target's name into the first one", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "board.md",
        "## Done\n\n- [ ] First ➕ 2026-07-01 ^first\n\n## Active\n\n## Done\n\n- [ ] Second ➕ 2026-07-02 ^second\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "second",
          heading: "Done",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "second",
        heading: "Done",
        path: "board.md",
        line: 2,
        description: "Second",
        changes: ["heading: Done → Done"],
      })
      const content = await readTestNote(vault, "board.md")
      expect(content).toBe(
        "## Done\n- [ ] Second ➕ 2026-07-02 ^second\n\n- [ ] First ➕ 2026-07-01 ^first\n\n## Active\n\n## Done\n\n",
      )
    })

    it("completes a task in a later lane named Done into the first one when no lane carries the marker", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "board.md",
        "---\nkanban-plugin: board\n---\n\n## Done\n\n- [x] First ➕ 2026-07-01 ^first\n\n## Active\n\n## Done\n\n- [ ] Second ➕ 2026-07-02 ^second\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "second",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "second",
        heading: "Done",
        path: "board.md",
        line: 6,
        description: "Second",
        changes: ["status: todo → done", "heading: Done → Done"],
      })
      const content = await readTestNote(vault, "board.md")
      expect(content).toBe(
        `---\nkanban-plugin: board\n---\n\n## Done\n- [x] Second ➕ 2026-07-02 ✅ ${today()} ^second\n\n- [x] First ➕ 2026-07-01 ^first\n\n## Active\n\n## Done\n\n`,
      )
    })

    it("moves a task out of a later lane with the target's name to the bottom of the first one", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "board.md",
        "## Done\n\n- [ ] First ➕ 2026-07-01 ^first\n\n## Active\n\n## Done\n\n- [ ] Second ➕ 2026-07-02 ^second\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "second",
          heading: "Done",
          position: "bottom",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "second",
        heading: "Done",
        path: "board.md",
        line: 4,
        description: "Second",
        changes: ["heading: Done → Done"],
      })
      const content = await readTestNote(vault, "board.md")
      expect(content).toBe(
        "## Done\n\n- [ ] First ➕ 2026-07-01 ^first\n- [ ] Second ➕ 2026-07-02 ^second\n\n## Active\n\n## Done\n\n",
      )
    })

    it("moves a task whose block holds an indented heading to the lane given", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "notes.md",
        "## Active\n\n- [ ] Task A ➕ 2026-07-01 ^task-a\n  ### Notes\n  - a sub-item\n\n## Done\n\n## Later\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "notes.md",
          blockId: "task-a",
          heading: "Done",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "task-a",
        heading: "Done",
        path: "notes.md",
        line: 5,
        description: "Task A",
        changes: ["heading: Active → Done"],
      })
      const content = await readTestNote(vault, "notes.md")
      expect(content).toBe(
        "## Active\n\n\n## Done\n- [ ] Task A ➕ 2026-07-01 ^task-a\n  ### Notes\n  - a sub-item\n\n## Later\n",
      )
    })

    it("moves a task to the heading given, not to a heading of that name inside its own block", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "notes.md",
        "## Active\n\n- [ ] Task A ➕ 2026-07-01 ^task-a\n  ### Notes\n  - a sub-item\n\n## Notes\n\n- [ ] Task B ➕ 2026-07-02 ^task-b\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "notes.md",
          blockId: "task-a",
          heading: "Notes",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "task-a",
        heading: "Notes",
        path: "notes.md",
        line: 5,
        description: "Task A",
        changes: ["heading: Active → Notes"],
      })
      const content = await readTestNote(vault, "notes.md")
      expect(content).toBe(
        "## Active\n\n\n## Notes\n- [ ] Task A ➕ 2026-07-01 ^task-a\n  ### Notes\n  - a sub-item\n\n- [ ] Task B ➕ 2026-07-02 ^task-b\n",
      )
    })

    it("reports a heading found only inside the task's own block as not found", async () => {
      const vault = await createVault()
      const content =
        "## Active\n\n- [ ] Task A ➕ 2026-07-01 ^task-a\n  ### Notes\n  - a sub-item\n"
      await writeTestNote(vault, "notes.md", content)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "notes.md",
            blockId: "task-a",
            heading: "Notes",
          },
          logger,
        ),
      ).rejects.toThrow(new Error('heading "Notes" not found; available: Active'))
      expect(await readTestNote(vault, "notes.md")).toBe(content)
    })

    it("reports no done lane when the only Done heading sits inside the completing card's block", async () => {
      const vault = await createVault()
      const content =
        "---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Task A ➕ 2026-07-01 ^task-a\n  ### Done\n  - [x] Step 1\n"
      await writeTestNote(vault, "board.md", content)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "task-a",
            status: "done",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("no done lane detected"))
      expect(await readTestNote(vault, "board.md")).toBe(content)
    })

    it("moves a task with sub-items", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_WITH_SUBITEMS)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "parent",
          heading: "Done",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "parent",
        heading: "Done",
        path: "board.md",
        line: 9,
        description: "Parent task",
        changes: ["heading: Active → Done"],
      })
      const content = await readTestNote(vault, "board.md")
      const doneSection = content.split("## Done")[1] ?? ""
      expect(doneSection).toBe(
        "\n- [ ] Parent task ➕ 2026-07-01 ^parent\n  - Sub-item 1\n  - Sub-item 2\n\n- [x] Old done\n",
      )
    })

    it("auto-completes to **Complete** marker lane", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_WITH_COMPLETE_MARKER)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "task-a",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "task-a",
        heading: "Archive",
        path: "board.md",
        line: 11,
        description: "Task A",
        changes: ["status: todo → done", "heading: Active → Archive"],
      })
      const content = await readTestNote(vault, "board.md")
      expect(content).toBe(
        `---\nkanban-plugin: board\n---\n\n## Active\n\n\n## Archive\n\n**Complete**\n- [x] Task A ➕ 2026-07-01 ✅ ${today()} ^task-a\n- [x] Old task ➕ 2026-06-01 ✅ 2026-06-10\n`,
      )
    })

    it("auto-completes to a **Complete** marker lane whose heading has no text", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "board.md",
        "---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Task A ➕ 2026-07-01 ^task-a\n\n## \n\n**Complete**\n- [x] Old task ➕ 2026-06-01 ✅ 2026-06-10\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "task-a",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "task-a",
        heading: "",
        path: "board.md",
        line: 11,
        description: "Task A",
        changes: ["status: todo → done", "heading: Active → "],
      })
      const content = await readTestNote(vault, "board.md")
      expect(content).toBe(
        `---\nkanban-plugin: board\n---\n\n## Active\n\n\n## \n\n**Complete**\n- [x] Task A ➕ 2026-07-01 ✅ ${today()} ^task-a\n- [x] Old task ➕ 2026-06-01 ✅ 2026-06-10\n`,
      )
    })

    it("auto-completes to the **Complete** lane, not an earlier lane with the same empty name", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "board.md",
        "---\nkanban-plugin: board\n---\n\n## \n\n- [ ] Unnamed ➕ 2026-06-01 ^unnamed\n\n## Active\n\n- [ ] Task A ➕ 2026-07-01 ^task-a\n\n## \n\n**Complete**\n- [x] Old task ➕ 2026-06-01 ✅ 2026-06-10\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "task-a",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "task-a",
        heading: "",
        path: "board.md",
        line: 15,
        description: "Task A",
        changes: ["status: todo → done", "heading: Active → "],
      })
      const content = await readTestNote(vault, "board.md")
      expect(content).toBe(
        `---\nkanban-plugin: board\n---\n\n## \n\n- [ ] Unnamed ➕ 2026-06-01 ^unnamed\n\n## Active\n\n\n## \n\n**Complete**\n- [x] Task A ➕ 2026-07-01 ✅ ${today()} ^task-a\n- [x] Old task ➕ 2026-06-01 ✅ 2026-06-10\n`,
      )
    })

    it("auto-completes to the **Complete** lane, not an earlier lane with the same name", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "board.md",
        "---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Task A ➕ 2026-07-01 ^task-a\n\n## Done\n\n- [ ] Not finished ➕ 2026-06-01 ^not-finished\n\n## Done\n\n**Complete**\n- [x] Old task ➕ 2026-06-01 ✅ 2026-06-10\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "task-a",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "task-a",
        heading: "Done",
        path: "board.md",
        line: 15,
        description: "Task A",
        changes: ["status: todo → done", "heading: Active → Done"],
      })
      const content = await readTestNote(vault, "board.md")
      expect(content).toBe(
        `---\nkanban-plugin: board\n---\n\n## Active\n\n\n## Done\n\n- [ ] Not finished ➕ 2026-06-01 ^not-finished\n\n## Done\n\n**Complete**\n- [x] Task A ➕ 2026-07-01 ✅ ${today()} ^task-a\n- [x] Old task ➕ 2026-06-01 ✅ 2026-06-10\n`,
      )
    })

    it("auto-completes to 'Done' heading as fallback", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_BOARD)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "active-task",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "active-task",
        heading: "Done",
        path: "board.md",
        line: 15,
        description: "In-progress task",
        changes: ["status: in_progress → done", "heading: Active → Done"],
      })
      const content = await readTestNote(vault, "board.md")
      const doneSection = content.split("## Done")[1]?.split("%%")[0] ?? ""
      expect(doneSection).toBe(
        `\n- [x] In-progress task ➕ 2026-07-01 ✅ ${today()} ^active-task\n\n- [x] Completed ➕ 2026-06-01 ✅ 2026-06-15\n\n`,
      )
    })

    it("auto-completes to the 'Done' lane, not a 'Done' heading inside the card", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "board.md",
        "---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Task A ➕ 2026-07-01 ^task-a\n  ### Done\n  - [x] Step 1\n\n## Done\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "task-a",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "task-a",
        heading: "Done",
        path: "board.md",
        line: 9,
        description: "Task A",
        changes: ["status: todo → done", "heading: Active → Done"],
      })
      const content = await readTestNote(vault, "board.md")
      expect(content).toBe(
        `---\nkanban-plugin: board\n---\n\n## Active\n\n\n## Done\n- [x] Task A ➕ 2026-07-01 ✅ ${today()} ^task-a\n  ### Done\n  - [x] Step 1\n`,
      )
    })

    it("moves a task between headings in a non-Kanban note", async () => {
      const vault = await createVault()
      const noteWithHeadings = `---
title: Tasks
---

## TODO

- [ ] Task to move ➕ 2026-07-01 ^move-me

## Done

- [x] Already done ➕ 2026-06-01 ✅ 2026-06-15
`
      await writeTestNote(vault, "tasks.md", noteWithHeadings)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "move-me",
          heading: "Done",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "move-me",
        heading: "Done",
        path: "tasks.md",
        line: 9,
        description: "Task to move",
        changes: ["heading: TODO → Done"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n## TODO\n\n\n## Done\n- [ ] Task to move ➕ 2026-07-01 ^move-me\n\n- [x] Already done ➕ 2026-06-01 ✅ 2026-06-15\n",
      )
    })
  })

  // ── Composed operations ─────────────────────────────────────────

  describe("composed operations", () => {
    it("completes and moves in one call", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_BOARD)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "planned-task",
          status: "done",
          heading: "Done",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "planned-task",
        heading: "Done",
        path: "board.md",
        line: 15,
        description: "Planned task",
        changes: ["status: todo → done", "heading: Up Next → Done"],
      })
      const content = await readTestNote(vault, "board.md")
      const doneSection = content.split("## Done")[1]?.split("%%")[0] ?? ""
      expect(doneSection).toBe(
        `\n- [x] Planned task ⏫ ➕ 2026-07-03 ✅ ${today()} ^planned-task\n\n- [x] Completed ➕ 2026-06-01 ✅ 2026-06-15\n\n`,
      )
    })

    it("changes status and priority in one call", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "walk-dog",
          status: "in_progress",
          priority: "highest",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "walk-dog",
        path: "tasks.md",
        line: 6,
        description: "Walk the dog",
        changes: ["status: todo → in_progress", "priority: (none) → highest"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [/] Walk the dog 🔺 ➕ 2026-07-02 ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n",
      )
    })
  })

  // ── Error cases ───────────────────────────────────────────────

  describe("error cases", () => {
    it("throws when note not found", async () => {
      const vault = await createVault()

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "missing.md",
            line: 1,
            status: "done",
          },
          logger,
        ),
      ).rejects.toThrow(new Error('note not found: "missing.md"'))
    })

    it("reports a path through a file as not found, never the server's path", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md/child.md",
            line: 1,
            status: "done",
          },
          logger,
        ),
      ).rejects.toThrow(new Error('note not found: "tasks.md/child.md"'))
    })

    it("throws when block_id not found", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "nonexistent",
            status: "done",
          },
          logger,
        ),
      ).rejects.toThrow(new Error('blockId "nonexistent" not found in "tasks.md"'))
    })

    it("throws when line does not contain a task", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            line: 1,
            status: "done",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("no task at line 1"))
    })

    it("throws when no mutations specified", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.updateTask(
          { statusRegistry: DEFAULT_STATUS_REGISTRY, vaultPath: vault, path: "tasks.md", line: 5 },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          "at least one mutation (status, priority, recurrence, onCompletion, heading, position, description, due, scheduled, start, created, taskId, dependsOn, addSubtasks, or assignBlockId) is required",
        ),
      )
    })

    it("throws when target heading not found", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_BOARD)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "active-task",
            heading: "Nonexistent",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error('heading "Nonexistent" not found; available: Active, Up Next, Done'),
      )
    })

    it("lists the first 30 lanes and the total when the target heading is missing from a note with 31", async () => {
      const vault = await createVault()
      const laneNames = numberedLaneNames(31)
      const content = laneNames
        .map((laneName, index) => {
          return index === 0 ? `## ${laneName}\n\n- [ ] Task A ^task-a\n` : `## ${laneName}\n`
        })
        .join("\n")
      await writeTestNote(vault, "board.md", content)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "task-a",
            heading: "Missing",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          `heading "Missing" not found; available (first 30 of 31): ${laneNames.slice(0, 30).join(", ")}`,
        ),
      )
      expect(await readTestNote(vault, "board.md")).toBe(content)
    })

    it("says (none) when the target heading is missing from a note with no headings", async () => {
      const vault = await createVault()
      const content = "- [ ] Task A ^task-a\n"
      await writeTestNote(vault, "tasks.md", content)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "task-a",
            heading: "Missing",
          },
          logger,
        ),
      ).rejects.toThrow(new Error('heading "Missing" not found; available: (none)'))
      expect(await readTestNote(vault, "tasks.md")).toBe(content)
    })

    it("throws when multiple done lanes and no explicit heading", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_MULTIPLE_DONE_LANES)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "task-a",
            status: "done",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("multiple done lanes detected"))
    })

    it("both identifiers provided is rejected", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            line: 5,
            blockId: "walk-dog",
            status: "done",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("blockId and line are mutually exclusive"))
    })

    it("no identifier provided is rejected", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            status: "done",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("exactly one of blockId or line is required"))
    })

    it("throws when no done lane exists for auto-completion", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_NO_DONE_LANE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "task-a",
            status: "done",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("no done lane detected"))
    })
  })

  // ── No-op and override ──────────────────────────────────────────

  describe("edge cases", () => {
    it("no-op when task is already in the target heading", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_BOARD)
      const contentBefore = await readTestNote(vault, "board.md")

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "active-task",
          heading: "Active",
        },
        logger,
      )

      const contentAfter = await readTestNote(vault, "board.md")
      expect(contentAfter).toBe(contentBefore)
      expect(result).toEqual({
        path: "board.md",
        line: 8,
        description: "In-progress task",
        block_id: "active-task",
        heading: "Active",
        changes: [],
      })
    })

    it("format override writes done date in Dataview format", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          line: 5,
          status: "done",
          format: "dataview",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Buy groceries",
        changes: ["status: todo → done"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [x] Buy groceries ➕ 2026-07-01 [completion:: ${today()}]\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n`,
      )
    })
  })

  describe("hidden paths", () => {
    it("rejects a task note inside a hidden folder and leaves it unchanged", async () => {
      const vault = await createVault()
      // The note exists on disk so a removed guard would let the update
      // succeed — the test then fails on the mutation, not a missing file.
      await writeTestNote(vault, ".trash/tasks.md", SIMPLE_NOTE)
      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: ".trash/tasks.md",
            line: 5,
            status: "done",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error('hidden path blocked: ".trash/tasks.md" targets a hidden file or folder'),
      )
      expect(await readTestNote(vault, ".trash/tasks.md")).toBe(SIMPLE_NOTE)
    })

    // "alias-of-trash" is a spelling no folder lists, whose lstat the stub
    // answers with .trash/'s identity, as a mount that opens one folder under
    // two spellings would. Nothing exists at it for any other call.
    it("updateTask refuses an alias of a hidden folder before reading", async () => {
      const vault = await createVault()
      await writeTestNote(vault, ".trash/tasks.md", SIMPLE_NOTE)
      stubLstatAliases(new Map([[join(vault, "alias-of-trash"), join(vault, ".trash")]]))

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "alias-of-trash/tasks.md",
            line: 5,
            status: "done",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error('hidden path blocked: "alias-of-trash/tasks.md" targets a hidden file or folder'),
      )
      expect(readFile).not.toHaveBeenCalledWith(join(vault, "alias-of-trash/tasks.md"), "utf8")
    })

    it("createTask refuses an alias of a hidden folder before reading", async () => {
      const vault = await createVault()
      await writeTestNote(vault, ".trash/tasks.md", SIMPLE_NOTE)
      stubLstatAliases(new Map([[join(vault, "alias-of-trash"), join(vault, ".trash")]]))

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "alias-of-trash/tasks.md",
            description: "New task",
            blockId: "new-task",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error('hidden path blocked: "alias-of-trash/tasks.md" targets a hidden file or folder'),
      )
      expect(readFile).not.toHaveBeenCalledWith(join(vault, "alias-of-trash/tasks.md"), "utf8")
    })
  })

  // ── createTask ─────────────────────────────────────────────────

  describe("createTask", () => {
    it("creates a simple task appended to end of body", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "New task",
          blockId: "new-task",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 9,
        description: "New task",
        block_id: "new-task",
        changes: [`created: (none) → ${today()}`],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n\n- [ ] New task ➕ ${today()} ^new-task\n`,
      )
    })

    it("creates a task under a heading whose text is empty", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "notes.md",
        "## Ideas\n\n- [ ] First idea\n\n## \n\n- [ ] Unnamed\n",
      )

      const result = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "notes.md",
          description: "Under the empty heading",
          blockId: "unnamed-lane",
          heading: "",
        },
        logger,
      )

      expect(result).toEqual({
        path: "notes.md",
        line: 8,
        description: "Under the empty heading",
        block_id: "unnamed-lane",
        heading: "",
        changes: [`created: (none) → ${today()}`],
      })
      const content = await readTestNote(vault, "notes.md")
      expect(content).toBe(
        `## Ideas\n\n- [ ] First idea\n\n## \n\n- [ ] Unnamed\n- [ ] Under the empty heading ➕ ${today()} ^unnamed-lane\n`,
      )
    })

    it("reports the last heading when appending to a note that has headings", async () => {
      const vault = await createVault()
      const noteWithHeadings = `---\ntitle: Notes\n---\n\n## Ideas\n\n- [ ] First idea\n\n## Later\n\n- [ ] Someday\n`
      await writeTestNote(vault, "notes.md", noteWithHeadings)

      const result = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "notes.md",
          description: "Appended",
          blockId: "appended",
        },
        logger,
      )

      expect(result).toEqual({
        path: "notes.md",
        line: 13,
        description: "Appended",
        block_id: "appended",
        heading: "Later",
        changes: [`created: (none) → ${today()}`],
      })
    })

    it("creates a task under a specific heading on a Kanban board", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_BOARD)

      const result = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          description: "Board task",
          blockId: "board-task",
          heading: "Up Next",
        },
        logger,
      )

      expect(result).toEqual({
        path: "board.md",
        line: 14,
        description: "Board task",
        block_id: "board-task",
        heading: "Up Next",
        changes: [`created: (none) → ${today()}`],
      })
      const content = await readTestNote(vault, "board.md")
      // No setting → plugin default is append (bottom of lane)
      expect(content).toBe(`---
title: Board
kanban-plugin: board
---

## Active

- [/] In-progress task ➕ 2026-07-01 ^active-task
- [ ] Second task ➕ 2026-07-02

## Up Next

- [ ] Planned task ⏫ ➕ 2026-07-03 ^planned-task
- [ ] Board task ➕ ${today()} ^board-task

## Done

- [x] Completed ➕ 2026-06-01 ✅ 2026-06-15

%% kanban:settings
\`\`\`
{"kanban-plugin":"board"}
\`\`\`
%%
`)
    })

    it("creates a task with priority and dates", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "Dated task",
          blockId: "dated",
          priority: "high",
          due: "2026-09-15",
          scheduled: "2026-09-10",
          start: "2026-09-01",
        },
        logger,
      )

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n\n- [ ] Dated task ⏫ ➕ ${today()} 🛫 2026-09-01 ⏳ 2026-09-10 📅 2026-09-15 ^dated\n`,
      )
    })

    it("creates a Kanban sub-task again when the same block_id-less call repeats", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_BOARD)
      const repeatedCreate = {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "board.md",
        description: "Child task",
        parentBlockId: "active-task",
      }

      await taskMutations.createTask(repeatedCreate, logger)
      await taskMutations.createTask(repeatedCreate, logger)

      const content = await readTestNote(vault, "board.md")
      expect(content).toBe(
        KANBAN_BOARD.replace(
          "^active-task\n",
          `^active-task\n  - [ ] Child task ➕ ${today()}\n  - [ ] Child task ➕ ${today()}\n`,
        ),
      )
    })

    it("creates a sub-task under a parent identified by block_id", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "Child task",
          blockId: "child",
          parentBlockId: "walk-dog",
        },
        logger,
      )

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n  - [ ] Child task ➕ ${today()} ^child\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n`,
      )
    })

    it("creates a task with subtask checklist items", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "Multi-stage task",
          blockId: "multi-stage",
          subtasks: ["Stage 1", "Stage 2", "Stage 3"],
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 9,
        description: "Multi-stage task",
        block_id: "multi-stage",
        subtasks: [
          { line: 10, description: "Stage 1" },
          { line: 11, description: "Stage 2" },
          { line: 12, description: "Stage 3" },
        ],
        changes: [`created: (none) → ${today()}`, "subtasks: 0 → 3"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n\n- [ ] Multi-stage task ➕ ${today()} ^multi-stage\n  - [ ] Stage 1\n  - [ ] Stage 2\n  - [ ] Stage 3\n`,
      )
    })

    it("errors on duplicate block_id", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Duplicate",
            blockId: "walk-dog",
          },
          logger,
        ),
      ).rejects.toThrow(new Error('blockId "walk-dog" already exists in this note'))
    })

    it("errors on invalid block_id characters", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Bad id",
            blockId: "bad id!",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          'blockId "bad id!" contains invalid characters (allowed: letters, digits, hyphens)',
        ),
      )
    })

    it("errors when heading is missing on a Kanban board", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_BOARD)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "No heading",
            blockId: "no-heading",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error("heading required for Kanban boards (note has kanban-plugin frontmatter)"),
      )
    })

    it("says (none) when the heading is missing from a note with no headings", async () => {
      const vault = await createVault()
      const content = "- [ ] Existing task ^existing\n"
      await writeTestNote(vault, "tasks.md", content)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "New task",
            blockId: "new-task",
            heading: "Missing",
          },
          logger,
        ),
      ).rejects.toThrow(new Error('heading "Missing" not found; available: (none)'))
      expect(await readTestNote(vault, "tasks.md")).toBe(content)
    })

    it("lists the first 30 headings and the total when the heading is missing from a note with 31", async () => {
      const vault = await createVault()
      const laneNames = numberedLaneNames(31)
      const content = laneNames.map((laneName) => `## ${laneName}\n`).join("\n")
      await writeTestNote(vault, "tasks.md", content)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "New task",
            blockId: "new-task",
            heading: "Missing",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          `heading "Missing" not found; available (first 30 of 31): ${laneNames.slice(0, 30).join(", ")}`,
        ),
      )
      expect(await readTestNote(vault, "tasks.md")).toBe(content)
    })

    it("errors on a malformed date", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Bad date",
            blockId: "bad-date",
            due: "2026-2-3",
          },
          logger,
        ),
      ).rejects.toThrow(new Error('invalid date: due "2026-2-3" (use YYYY-MM-DD)'))
    })

    it("errors on a date the calendar lacks, saying so rather than naming the format", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Bad date",
            blockId: "bad-date",
            due: "2026-02-30",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          'invalid date: due "2026-02-30" is not a calendar date. Pass a real date in YYYY-MM-DD format.',
        ),
      )
    })

    it.each([
      {
        field: "scheduled",
        dateParams: { scheduled: "2026-02-30" },
        expectedMessage:
          'invalid date: scheduled "2026-02-30" is not a calendar date. Pass a real date in YYYY-MM-DD format.',
      },
      {
        field: "start",
        dateParams: { start: "2026-04-31" },
        expectedMessage:
          'invalid date: start "2026-04-31" is not a calendar date. Pass a real date in YYYY-MM-DD format.',
      },
    ])(
      "errors on a $field date the calendar lacks, naming the field",
      async ({ dateParams, expectedMessage }) => {
        const vault = await createVault()
        await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

        await expect(
          taskMutations.createTask(
            {
              statusRegistry: DEFAULT_STATUS_REGISTRY,
              vaultPath: vault,
              path: "tasks.md",
              description: "Bad date",
              blockId: "bad-date",
              ...dateParams,
            },
            logger,
          ),
        ).rejects.toThrow(new Error(expectedMessage))
      },
    )

    it("errors when parent not found", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Orphan",
            blockId: "orphan",
            parentBlockId: "nonexistent",
          },
          logger,
        ),
      ).rejects.toThrow(new Error('parent task not found: blockId "nonexistent"'))
    })

    it("creates a sub-task under a parent identified by line number", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "Line child",
          blockId: "line-child",
          parentLine: 6,
        },
        logger,
      )

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n  - [ ] Line child ➕ ${today()} ^line-child\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n`,
      )
    })

    it("rejects a whitespace-only depends_on entry on create", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Blocked task",
            blockId: "blocked",
            dependsOn: ["dep-a", " "],
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          'dependsOn entry " " contains invalid characters (allowed: letters, digits, hyphens, underscores)',
        ),
      )
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(SIMPLE_NOTE)
    })

    it("rejects a task_id outside the plugin's id grammar on create", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Keyed task",
            blockId: "keyed",
            taskId: "has space",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          'taskId "has space" contains invalid characters (allowed: letters, digits, hyphens, underscores)',
        ),
      )
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(SIMPLE_NOTE)
    })

    it("errors when parentBlockId and parentLine are both provided", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Two locators",
            blockId: "two-locators",
            parentBlockId: "walk-dog",
            parentLine: 6,
          },
          logger,
        ),
      ).rejects.toThrow(new Error("parentBlockId and parentLine are mutually exclusive"))
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(SIMPLE_NOTE)
    })

    it("errors when parent block_id and heading are both provided", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_BOARD)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "Conflicting",
            blockId: "conflicting",
            parentBlockId: "active-task",
            heading: "Up Next",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("parent and heading are mutually exclusive"))
    })

    it("errors when parent line number and heading are both provided", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_BOARD)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "Conflicting",
            blockId: "conflicting",
            parentLine: 7,
            heading: "Up Next",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("parent and heading are mutually exclusive"))
      const content = await readTestNote(vault, "board.md")
      expect(content).toBe(KANBAN_BOARD)
    })

    it("errors when a parent and a heading whose text is empty are both provided", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_BOARD)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "Conflicting",
            blockId: "conflicting",
            parentBlockId: "active-task",
            heading: "",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("parent and heading are mutually exclusive"))
      const content = await readTestNote(vault, "board.md")
      expect(content).toBe(KANBAN_BOARD)
    })

    it("errors when a subtasks item is whitespace-only", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Ship",
            blockId: "ship",
            subtasks: ["Design", "   "],
          },
          logger,
        ),
      ).rejects.toThrow(new Error("subtasks cannot contain an empty item"))
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(SIMPLE_NOTE)
    })

    it("errors when the description contains a line break", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Line one\nLine two",
            blockId: "two-lines",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("description must be a single line"))
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(SIMPLE_NOTE)
    })

    it("errors when the description contains a Unicode line separator", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Line one\u2028Line two",
            blockId: "two-lines",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("description must be a single line"))
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(SIMPLE_NOTE)
    })

    it("errors when a subtasks item contains a line break", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Ship",
            blockId: "ship",
            subtasks: ["Design", "Implement\r\nTest"],
          },
          logger,
        ),
      ).rejects.toThrow(new Error("subtasks items must be a single line"))
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(SIMPLE_NOTE)
    })

    it("errors when depends_on is an empty array", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "No deps",
            blockId: "no-deps",
            dependsOn: [],
          },
          logger,
        ),
      ).rejects.toThrow(new Error("dependsOn cannot be empty"))
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(SIMPLE_NOTE)
    })

    it("errors when parent line number does not point to a task", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Bad line parent",
            blockId: "bad-line",
            parentLine: 1,
          },
          logger,
        ),
      ).rejects.toThrow(new Error("parent task not found: line 1"))
    })

    it("errors on empty description", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "   ",
            blockId: "empty-desc",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("description is empty"))
    })

    it("skips past **Complete** marker when inserting under a heading", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_WITH_COMPLETE_MARKER)

      await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          description: "Archived card",
          blockId: "archived-card",
          heading: "Archive",
        },
        logger,
      )

      const content = await readTestNote(vault, "board.md")
      // New card should appear after **Complete**, not before it
      expect(content).toBe(
        `---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Task A ➕ 2026-07-01 ^task-a\n\n## Archive\n\n**Complete**\n- [x] Old task ➕ 2026-06-01 ✅ 2026-06-10\n- [ ] Archived card ➕ ${today()} ^archived-card\n`,
      )
    })
  })

  // ── updateTask expansion ──────────────────────────────────────

  describe("updateTask expansion", () => {
    it("replaces a task description preserving metadata", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "walk-dog",
          description: "Walk the cat",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "walk-dog",
        path: "tasks.md",
        line: 6,
        description: "Walk the cat",
        changes: ["description: Walk the dog → Walk the cat"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [ ] Walk the cat ➕ 2026-07-02 ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n",
      )
    })

    it("sets a due date on a task", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "walk-dog",
          due: "2026-09-15",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "walk-dog",
        path: "tasks.md",
        line: 6,
        description: "Walk the dog",
        changes: ["due: (none) → 2026-09-15"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [ ] Walk the dog ➕ 2026-07-02 📅 2026-09-15 ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n",
      )
    })

    it("clears a date field with null", async () => {
      const vault = await createVault()
      const noteWithDue = `---\ntitle: Tasks\n---\n\n- [ ] Task ➕ 2026-07-01 📅 2026-09-01 ^my-task\n`
      await writeTestNote(vault, "tasks.md", noteWithDue)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "my-task",
          due: null,
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Task",
        block_id: "my-task",
        changes: ["due: 2026-09-01 → (none)"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe("---\ntitle: Tasks\n---\n\n- [ ] Task ➕ 2026-07-01 ^my-task\n")
    })

    it("sets created with a corrected date", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n- [ ] Task ➕ 2026-07-01 ^my-task\n`,
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "my-task",
          created: "2026-06-15",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Task",
        block_id: "my-task",
        changes: ["created: 2026-07-01 → 2026-06-15"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe("---\ntitle: Tasks\n---\n\n- [ ] Task ➕ 2026-06-15 ^my-task\n")
    })

    it("clears created with null", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n- [ ] Task ➕ 2026-07-01 ^my-task\n`,
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "my-task",
          created: null,
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Task",
        block_id: "my-task",
        changes: ["created: 2026-07-01 → (none)"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe("---\ntitle: Tasks\n---\n\n- [ ] Task ^my-task\n")
    })

    it("sets task_id after the dates", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n- [ ] Task ➕ 2026-07-01 ^my-task\n`,
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "my-task",
          taskId: "abc123",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Task",
        block_id: "my-task",
        changes: ["task_id: (none) → abc123"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Task ➕ 2026-07-01 🆔 abc123 ^my-task\n",
      )
    })

    it("clears task_id with null", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n- [ ] Task ➕ 2026-07-01 🆔 abc123 ⛔ dep-a,dep-b ^my-task\n`,
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "my-task",
          taskId: null,
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Task",
        block_id: "my-task",
        changes: ["task_id: abc123 → (none)"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Task ➕ 2026-07-01 ⛔ dep-a,dep-b ^my-task\n",
      )
    })

    it("sets depends_on as a comma-joined id list", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n- [ ] Task ➕ 2026-07-01 ^my-task\n`,
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "my-task",
          dependsOn: ["dep-a", "dep-b"],
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Task",
        block_id: "my-task",
        changes: ["depends_on: (none) → dep-a,dep-b"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Task ➕ 2026-07-01 ⛔ dep-a,dep-b ^my-task\n",
      )
    })

    it("clears depends_on with null", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n- [ ] Task ➕ 2026-07-01 🆔 abc123 ⛔ dep-a,dep-b ^my-task\n`,
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "my-task",
          dependsOn: null,
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Task",
        block_id: "my-task",
        changes: ["depends_on: dep-a,dep-b → (none)"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Task ➕ 2026-07-01 🆔 abc123 ^my-task\n",
      )
    })

    it("adds the checklist items again when an add_subtasks call repeats", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)
      const repeatedUpdate = {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "walk-dog",
        addSubtasks: ["Bring treats"],
      }

      await taskMutations.updateTask(repeatedUpdate, logger)
      await taskMutations.updateTask(repeatedUpdate, logger)

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n  - [ ] Bring treats\n  - [ ] Bring treats\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n",
      )
    })

    it("adds a subtask to a parent task", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "walk-dog",
          addSubtasks: ["Bring treats"],
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "walk-dog",
        path: "tasks.md",
        line: 6,
        description: "Walk the dog",
        subtasks: [{ line: 7, description: "Bring treats" }],
        changes: ["subtasks: 0 → 1"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n  - [ ] Bring treats\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n",
      )
    })

    it("composes add_subtasks with status change", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "walk-dog",
          status: "in_progress",
          addSubtasks: ["First stage", "Second stage"],
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "walk-dog",
        path: "tasks.md",
        line: 6,
        description: "Walk the dog",
        subtasks: [
          { line: 7, description: "First stage" },
          { line: 8, description: "Second stage" },
        ],
        changes: ["status: todo → in_progress", "subtasks: 0 → 2"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [/] Walk the dog ➕ 2026-07-02 ^walk-dog\n  - [ ] First stage\n  - [ ] Second stage\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n",
      )
    })

    it("reports both sides of a description change with the line's tags, matching the result description", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Fix bug 📅 2026-01-01 #urgent ^fix-bug\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "fix-bug",
          description: "Fix crash",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "fix-bug",
        path: "tasks.md",
        line: 5,
        description: "Fix crash #urgent",
        changes: ["description: Fix bug #urgent → Fix crash #urgent"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Fix crash 📅 2026-01-01 #urgent ^fix-bug\n",
      )
    })

    it("rejects a whitespace-only depends_on entry on update", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "walk-dog",
            dependsOn: [" "],
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          'dependsOn entry " " contains invalid characters (allowed: letters, digits, hyphens, underscores)',
        ),
      )
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(SIMPLE_NOTE)
    })

    it("moves a task with existing checklist items to a heading and appends add_subtasks under it in the same call", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "board.md",
        "---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Parent task ➕ 2026-07-01 ^parent\n  - [x] First stage\n  - [ ] Second stage\n\n## Done\n\n- [x] Old done\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "parent",
          heading: "Done",
          addSubtasks: ["Third stage"],
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "parent",
        path: "board.md",
        line: 9,
        description: "Parent task",
        heading: "Done",
        subtasks: [{ line: 12, description: "Third stage" }],
        changes: ["heading: Active → Done", "subtasks: 2 → 3"],
      })
      const content = await readTestNote(vault, "board.md")
      expect(content).toBe(
        "---\nkanban-plugin: board\n---\n\n## Active\n\n\n## Done\n- [ ] Parent task ➕ 2026-07-01 ^parent\n  - [x] First stage\n  - [ ] Second stage\n  - [ ] Third stage\n\n- [x] Old done\n",
      )
    })

    it("appends add_subtasks after existing checklist items and reports the count before → after", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n  - [x] Find the leash\n  - [ ] Bring treats\n- [ ] Buy groceries ➕ 2026-07-01\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "walk-dog",
          addSubtasks: ["Lock the door"],
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "walk-dog",
        path: "tasks.md",
        line: 5,
        description: "Walk the dog",
        subtasks: [{ line: 8, description: "Lock the door" }],
        changes: ["subtasks: 2 → 3"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n  - [x] Find the leash\n  - [ ] Bring treats\n  - [ ] Lock the door\n- [ ] Buy groceries ➕ 2026-07-01\n",
      )
    })

    it("indents add_subtasks like the first checklist item when a blank line sits above it", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n\n    - [x] Find the leash\n- [ ] Buy groceries ➕ 2026-07-01\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "walk-dog",
          addSubtasks: ["Lock the door"],
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "walk-dog",
        path: "tasks.md",
        line: 5,
        description: "Walk the dog",
        subtasks: [{ line: 8, description: "Lock the door" }],
        changes: ["subtasks: 1 → 2"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n\n    - [x] Find the leash\n    - [ ] Lock the door\n- [ ] Buy groceries ➕ 2026-07-01\n",
      )
    })

    it("assigns a block_id to a task without one", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          line: 5,
          assignBlockId: "buy-groceries",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Buy groceries",
        block_id: "buy-groceries",
        changes: ["block_id: (none) → buy-groceries"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01 ^buy-groceries\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n",
      )
    })

    it("omits heading from the result when the task sits above any heading", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "walk-dog",
          priority: "low",
        },
        logger,
      )

      expect(JSON.parse(JSON.stringify(result))).toEqual({
        path: "tasks.md",
        line: 6,
        description: "Walk the dog",
        block_id: "walk-dog",
        changes: ["priority: (none) → low"],
      })
    })

    it("rejects an empty depends_on array (null is the clear idiom)", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "walk-dog",
            dependsOn: [],
          },
          logger,
        ),
      ).rejects.toThrow(new Error("dependsOn cannot be empty (use null to clear)"))
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(SIMPLE_NOTE)
    })

    it("rejects assigning a block_id that exists behind a trailing hard break", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "- [ ] Task A ➕ 2026-01-01 ^dup  \n- [ ] Task B ➕ 2026-01-02 ^other\n",
      )

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "other",
            assignBlockId: "dup",
          },
          logger,
        ),
      ).rejects.toThrow(new Error('blockId "dup" already exists in this note'))
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe("- [ ] Task A ➕ 2026-01-01 ^dup  \n- [ ] Task B ➕ 2026-01-02 ^other\n")
    })

    it("rejects an empty assignBlockId instead of rewriting the note unchanged", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "walk-dog",
            assignBlockId: "",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("assignBlockId cannot be empty (use null to remove the id)"))
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(SIMPLE_NOTE)
    })

    it("reports a description ending in a block-id lookalike as the written line parses it", async () => {
      const vault = await createVault()
      // The task line has nothing after its description, so the new
      // description placed on it alone would end in "^c1" as a block id.
      await writeTestNote(vault, "tasks.md", "---\ntitle: Tasks\n---\n\n- [ ] Bare task\n")

      // The priority edit appends metadata after the new description, so the
      // written line holds "^c1" mid-line as text, not as a trailing block id.
      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          line: 5,
          description: "Renamed ^c1",
          priority: "high",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Renamed ^c1",
        changes: ["priority: (none) → high", "description: Bare task → Renamed ^c1"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe("---\ntitle: Tasks\n---\n\n- [ ] Renamed ^c1 ⏫\n")
    })

    it("replaces an existing block_id", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "walk-dog",
          assignBlockId: "walk-cat",
        },
        logger,
      )

      expect(result).toEqual({
        block_id: "walk-cat",
        path: "tasks.md",
        line: 6,
        description: "Walk the dog",
        changes: ["block_id: walk-dog → walk-cat"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-cat\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n",
      )
    })

    it("completes a sub-task in place without heading-moving", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_WITH_SUBITEMS)

      // Create a sub-task first so we have one to complete. A Kanban
      // sub-task carries no block id, so its line is the handle.
      const created = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          description: "Sub-stage",
          parentBlockId: "parent",
        },
        logger,
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          line: created.line,
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "board.md",
        line: 10,
        description: "Sub-stage",
        heading: "Active",
        changes: ["status: todo → done"],
      })
      // Sub-task completed in place under Active, not moved to Done
      expect(await readTestNote(vault, "board.md")).toBe(
        KANBAN_WITH_SUBITEMS.replace(
          "  - Sub-item 2\n",
          `  - Sub-item 2\n  - [x] Sub-stage ➕ ${today()} ✅ ${today()}\n`,
        ),
      )
    })

    it("errors when explicit heading is set on a sub-task", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_WITH_SUBITEMS)

      const created = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          description: "Sub for heading test",
          parentBlockId: "parent",
        },
        logger,
      )

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            line: created.line,
            heading: "Done",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          "cannot move a sub-task to a heading — the parent's heading determines placement",
        ),
      )
    })

    it("errors when a heading whose text is empty is set on a sub-task", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", KANBAN_WITH_SUBITEMS)

      const created = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          description: "Sub for empty heading test",
          parentBlockId: "parent",
        },
        logger,
      )
      const contentBefore = await readTestNote(vault, "board.md")

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            line: created.line,
            heading: "",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          "cannot move a sub-task to a heading — the parent's heading determines placement",
        ),
      )
      const contentAfter = await readTestNote(vault, "board.md")
      expect(contentAfter).toBe(contentBefore)
    })

    it("errors on a malformed date in update", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "walk-dog",
            due: "not-a-date",
          },
          logger,
        ),
      ).rejects.toThrow(new Error('invalid date: due "not-a-date" (use YYYY-MM-DD)'))
    })

    it("errors on a date the calendar lacks in update, saying so rather than naming the format", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "walk-dog",
            created: "2026-13-01",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          'invalid date: created "2026-13-01" is not a calendar date. Pass a real date in YYYY-MM-DD format.',
        ),
      )
    })

    it.each([
      {
        field: "scheduled",
        dateParams: { scheduled: "2026-02-30" },
        expectedMessage:
          'invalid date: scheduled "2026-02-30" is not a calendar date. Pass a real date in YYYY-MM-DD format.',
      },
      {
        field: "start",
        dateParams: { start: "2026-04-31" },
        expectedMessage:
          'invalid date: start "2026-04-31" is not a calendar date. Pass a real date in YYYY-MM-DD format.',
      },
    ])(
      "errors on a $field date the calendar lacks in update, naming the field",
      async ({ dateParams, expectedMessage }) => {
        const vault = await createVault()
        await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

        await expect(
          taskMutations.updateTask(
            {
              statusRegistry: DEFAULT_STATUS_REGISTRY,
              vaultPath: vault,
              path: "tasks.md",
              blockId: "walk-dog",
              ...dateParams,
            },
            logger,
          ),
        ).rejects.toThrow(new Error(expectedMessage))
      },
    )

    it("errors on empty description in update", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "walk-dog",
            description: "   ",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("description cannot be empty"))
    })

    it("errors on a whitespace-only add_subtasks item", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "walk-dog",
            addSubtasks: ["Real stage", "   "],
          },
          logger,
        ),
      ).rejects.toThrow(new Error("addSubtasks cannot contain an empty item"))
    })

    it("errors when the new description contains a line break", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "walk-dog",
            description: "Walk the dog\nthen feed it",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("description must be a single line"))
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(SIMPLE_NOTE)
    })

    it("errors when the new description contains a Unicode paragraph separator", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "walk-dog",
            description: "Walk the dog\u2029then feed it",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("description must be a single line"))
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(SIMPLE_NOTE)
    })

    it("errors when an add_subtasks item contains a line break", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "walk-dog",
            addSubtasks: ["Real stage", "Split\nstage"],
          },
          logger,
        ),
      ).rejects.toThrow(new Error("addSubtasks items must be a single line"))
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(SIMPLE_NOTE)
    })

    it("moves a task nested under a plain bullet — top-level to the parser — to a heading", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "agenda.md", TASK_UNDER_PLAIN_BULLET)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "agenda.md",
          blockId: "call-dentist",
          heading: "Done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "agenda.md",
        line: 7,
        description: "Call dentist",
        block_id: "call-dentist",
        heading: "Done",
        changes: ["heading: Active → Done"],
      })
      const content = await readTestNote(vault, "agenda.md")
      expect(content).toBe(`## Active

- [ ] Earlier task ^earlier
- Agenda

## Done
  - [ ] Call dentist ^call-dentist
`)
    })

    it("moves a blockquoted card together with its quoted checklist", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", QUOTED_BOARD)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "quoted-parent",
          heading: "Done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "board.md",
        line: 9,
        description: "Quoted parent",
        block_id: "quoted-parent",
        heading: "Done",
        changes: ["heading: Active → Done"],
      })
      const content = await readTestNote(vault, "board.md")
      expect(content).toBe(`---
kanban-plugin: board
---

## Active


## Done
> - [ ] Quoted parent ➕ 2026-07-01 ^quoted-parent
>   - [ ] Stage 1
`)
    })

    it("writes an added checklist item inside the card's blockquote", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "board.md", QUOTED_BOARD)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "quoted-parent",
          addSubtasks: ["Stage 2"],
        },
        logger,
      )

      expect(result).toEqual({
        path: "board.md",
        line: 7,
        description: "Quoted parent",
        block_id: "quoted-parent",
        heading: "Active",
        subtasks: [{ line: 9, description: "Stage 2" }],
        changes: ["subtasks: 1 → 2"],
      })
      const content = await readTestNote(vault, "board.md")
      expect(content).toBe(`---
kanban-plugin: board
---

## Active

> - [ ] Quoted parent ➕ 2026-07-01 ^quoted-parent
>   - [ ] Stage 1
>   - [ ] Stage 2

## Done
`)
    })

    it("writes an added checklist item below a quote under the card, not inside it", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "notes.md",
        "- [ ] Card ^card\n  > [!note] Why\n  > Because\n- [ ] Next ^next\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "notes.md",
          blockId: "card",
          addSubtasks: ["Stage 1"],
        },
        logger,
      )

      expect(result).toEqual({
        path: "notes.md",
        line: 1,
        description: "Card",
        block_id: "card",
        subtasks: [{ line: 4, description: "Stage 1" }],
        changes: ["subtasks: 0 → 1"],
      })
      expect(await readTestNote(vault, "notes.md")).toBe(
        "- [ ] Card ^card\n  > [!note] Why\n  > Because\n  - [ ] Stage 1\n- [ ] Next ^next\n",
      )
    })

    it("indents an added checklist item like the card's first child outside a quote", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "notes.md", "- [ ] Card ^card\n    > Quote\n    - [ ] Stage 1\n")

      await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "notes.md",
          blockId: "card",
          addSubtasks: ["Stage 2"],
        },
        logger,
      )

      expect(await readTestNote(vault, "notes.md")).toBe(
        "- [ ] Card ^card\n    > Quote\n    - [ ] Stage 1\n    - [ ] Stage 2\n",
      )
    })

    // Below the note, the item would be comment text that no listing shows
    // and that an update by its reported line refuses.
    it("writes an added checklist item above a note under the card whose comment never closes", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "notes.md",
        "- [ ] Card ^card\n  %% ask Sam\n  more\n- [ ] Next ^next\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "notes.md",
          blockId: "card",
          addSubtasks: ["Stage 1"],
        },
        logger,
      )

      expect(result).toEqual({
        path: "notes.md",
        line: 1,
        description: "Card",
        block_id: "card",
        subtasks: [{ line: 2, description: "Stage 1" }],
        changes: ["subtasks: 0 → 1"],
      })
      expect(await readTestNote(vault, "notes.md")).toBe(
        "- [ ] Card ^card\n  - [ ] Stage 1\n  %% ask Sam\n  more\n- [ ] Next ^next\n",
      )
      await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "notes.md",
          line: 2,
          expectedDescription: "Stage 1",
          status: "done",
        },
        logger,
      )
      expect(await readTestNote(vault, "notes.md")).toBe(
        `- [ ] Card ^card\n  - [x] Stage 1 ✅ ${today()}\n  %% ask Sam\n  more\n- [ ] Next ^next\n`,
      )
    })

    it("writes an added checklist item below a note under the card whose comment closes", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "notes.md",
        "- [ ] Card ^card\n  %% ask Sam\n  more %%\n- [ ] Next ^next\n",
      )

      await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "notes.md",
          blockId: "card",
          addSubtasks: ["Stage 1"],
        },
        logger,
      )

      expect(await readTestNote(vault, "notes.md")).toBe(
        "- [ ] Card ^card\n  %% ask Sam\n  more %%\n  - [ ] Stage 1\n- [ ] Next ^next\n",
      )
    })

    // Each placement is the one Obsidian 1.15.1 lists the new item at while
    // every commented-out line stays hidden.
    it.each([
      {
        label: "above a later open note, not inside an earlier closed one",
        note: "- [ ] Card ^card\n  - %% Old note\n    - [ ] Retired task\n    close %%\n  %% Current note\n",
        written:
          "- [ ] Card ^card\n  - %% Old note\n    - [ ] Retired task\n    close %%\n  - [ ] Stage 1\n  %% Current note\n",
      },
      {
        label: "above an item whose own text opens the note",
        note: "- [ ] Card ^card\n    - [ ] first\n  - %% note\n    hidden\n",
        written: "- [ ] Card ^card\n    - [ ] first\n    - [ ] Stage 1\n  - %% note\n    hidden\n",
      },
      {
        label: "above both notes when the later one ends the earlier",
        note: "- [ ] Card ^card\n    %% first %%\n  - %% item\n    hidden\n  %% outer\n  more\n",
        written:
          "- [ ] Card ^card\n    %% first %%\n    - [ ] Stage 1\n  - %% item\n    hidden\n  %% outer\n  more\n",
      },
      {
        label: "at the end of the block when a sub-item's marker closes the card's note",
        note: "- [ ] Card ^card\n    %% deep\n    more\n  - %% item\n    after\n",
        written:
          "- [ ] Card ^card\n    %% deep\n    more\n  - %% item\n    after\n    - [ ] Stage 1\n",
      },
      {
        label: "above a note that a lazy line continues",
        note: "- [ ] Card ^card\n    %% Notes\n    hidden\nlazy continuation\n    - [ ] Hidden task\n",
        written:
          "- [ ] Card ^card\n    - [ ] Stage 1\n    %% Notes\n    hidden\nlazy continuation\n    - [ ] Hidden task\n",
      },
      {
        label: "beside the first child, past an indented code sample",
        note: "- [ ] Card ^card\n  Notes:\n\n      - sample\n  - [ ] Existing child\n",
        written:
          "- [ ] Card ^card\n  Notes:\n\n      - sample\n  - [ ] Existing child\n  - [ ] Stage 1\n",
      },
      {
        label: "at a numbered card's text indent, taken from its wrapped line",
        note: "1. [ ] Card ^card\n   Wrapped description\n",
        written: "1. [ ] Card ^card\n   Wrapped description\n   - [ ] Stage 1\n",
      },
      {
        label: "at a numbered card's text indent when nothing is under it",
        note: "Plan\n\n1. [ ] Card ^card\n2. [ ] Next\n",
        written: "Plan\n\n1. [ ] Card ^card\n   - [ ] Stage 1\n2. [ ] Next\n",
      },
      {
        label: "at the card's text indent below a line four columns past that text",
        note: "- [ ] Card ^card\n      - sample\n- [ ] Next ^next\n",
        written: "- [ ] Card ^card\n      - sample\n  - [ ] Stage 1\n- [ ] Next ^next\n",
      },
      {
        label: "at the card's text indent below a line indented by two tabs",
        note: "- [ ] Card ^card\n\t\tmore\n- [ ] Next ^next\n",
        written: "- [ ] Card ^card\n\t\tmore\n  - [ ] Stage 1\n- [ ] Next ^next\n",
      },
      {
        label: "beside a first child indented by one tab",
        note: "- [ ] Card ^card\n\t- [ ] child\n- [ ] Next ^next\n",
        written: "- [ ] Card ^card\n\t- [ ] child\n\t- [ ] Stage 1\n- [ ] Next ^next\n",
      },
      {
        label: "at a quoted card's text indent when no space follows its quote marker",
        note: ">- [ ] Card ^card\n",
        written: ">- [ ] Card ^card\n>   - [ ] Stage 1\n",
      },
      {
        label: "above a note that closes and reopens on one line",
        note: "- [ ] Card ^card\n  %% first\n  x %% %% second\n  y\n",
        written: "- [ ] Card ^card\n  - [ ] Stage 1\n  %% first\n  x %% %% second\n  y\n",
      },
      {
        label: "at the end of the block when the card's own text opens the note",
        note: "Plan\n\n- [ ] %% draft ^card\n  child\n",
        written: "Plan\n\n- [ ] %% draft ^card\n  child\n  - [ ] Stage 1\n",
      },
    ])("writes an added checklist item $label", async ({ note, written }) => {
      const vault = await createVault()
      await writeTestNote(vault, "notes.md", note)

      await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "notes.md",
          blockId: "card",
          addSubtasks: ["Stage 1"],
        },
        logger,
      )

      expect(await readTestNote(vault, "notes.md")).toBe(written)
    })
  })

  // ── position param ──────────────────────────────────────────────

  describe("position param", () => {
    // ── createTask + position ───────────────────────────────────

    describe("createTask position", () => {
      it("non-Kanban + heading + no position → bottom (appends after existing tasks)", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n## Ideas\n\n- [ ] First ^first\n- [ ] Second ^second\n`
        await writeTestNote(vault, "notes.md", note)

        const result = await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "notes.md",
            description: "Third",
            blockId: "third",
            heading: "Ideas",
          },
          logger,
        )

        expect(result).toEqual({
          path: "notes.md",
          line: 9,
          description: "Third",
          block_id: "third",
          heading: "Ideas",
          changes: [`created: (none) → ${today()}`],
        })
        const content = await readTestNote(vault, "notes.md")
        expect(content).toBe(
          `---\ntitle: Notes\n---\n\n## Ideas\n\n- [ ] First ^first\n- [ ] Second ^second\n- [ ] Third ➕ ${today()} ^third\n`,
        )
      })

      it("non-Kanban + heading + position=top → inserts before existing tasks", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n## Ideas\n\n- [ ] First ^first\n`
        await writeTestNote(vault, "notes.md", note)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "notes.md",
            description: "Prepended",
            blockId: "prepended",
            heading: "Ideas",
            position: "top",
          },
          logger,
        )

        const content = await readTestNote(vault, "notes.md")
        expect(content).toBe(
          `---\ntitle: Notes\n---\n\n## Ideas\n- [ ] Prepended ➕ ${today()} ^prepended\n\n- [ ] First ^first\n`,
        )
      })

      it("Kanban + heading + no position + no setting → bottom (plugin default is append)", async () => {
        const vault = await createVault()
        await writeTestNote(vault, "board.md", KANBAN_BOARD)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "New card",
            blockId: "new-card",
            heading: "Up Next",
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(`---
title: Board
kanban-plugin: board
---

## Active

- [/] In-progress task ➕ 2026-07-01 ^active-task
- [ ] Second task ➕ 2026-07-02

## Up Next

- [ ] Planned task ⏫ ➕ 2026-07-03 ^planned-task
- [ ] New card ➕ ${today()} ^new-card

## Done

- [x] Completed ➕ 2026-06-01 ✅ 2026-06-15

%% kanban:settings
\`\`\`
{"kanban-plugin":"board"}
\`\`\`
%%
`)
      })

      it("Kanban + heading + no position + setting=append → bottom", async () => {
        const vault = await createVault()
        const board = `---
kanban-plugin: board
---

## Active

- [ ] Existing task ➕ 2026-07-01 ^existing

## Done

%% kanban:settings
\`\`\`
{"kanban-plugin":"board","new-card-insertion-method":"append"}
\`\`\`
%%
`
        await writeTestNote(vault, "board.md", board)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "Appended card",
            blockId: "appended-card",
            heading: "Active",
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(`---
kanban-plugin: board
---

## Active

- [ ] Existing task ➕ 2026-07-01 ^existing
- [ ] Appended card ➕ ${today()} ^appended-card

## Done

%% kanban:settings
\`\`\`
{"kanban-plugin":"board","new-card-insertion-method":"append"}
\`\`\`
%%
`)
      })

      it("Kanban + heading + no position + setting=prepend → top", async () => {
        const vault = await createVault()
        const board = `---
kanban-plugin: board
---

## Active

- [ ] Existing task ➕ 2026-07-01 ^existing

%% kanban:settings
\`\`\`
{"kanban-plugin":"board","new-card-insertion-method":"prepend"}
\`\`\`
%%
`
        await writeTestNote(vault, "board.md", board)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "Prepended card",
            blockId: "prepended-card",
            heading: "Active",
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(`---
kanban-plugin: board
---

## Active
- [ ] Prepended card ➕ ${today()} ^prepended-card

- [ ] Existing task ➕ 2026-07-01 ^existing

%% kanban:settings
\`\`\`
{"kanban-plugin":"board","new-card-insertion-method":"prepend"}
\`\`\`
%%
`)
      })

      it("Kanban + heading + explicit position=top overrides setting=append", async () => {
        const vault = await createVault()
        const board = `---
kanban-plugin: board
---

## Active

- [ ] Existing task ➕ 2026-07-01 ^existing

%% kanban:settings
\`\`\`
{"kanban-plugin":"board","new-card-insertion-method":"append"}
\`\`\`
%%
`
        await writeTestNote(vault, "board.md", board)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "Top card",
            blockId: "top-card",
            heading: "Active",
            position: "top",
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(`---
kanban-plugin: board
---

## Active
- [ ] Top card ➕ ${today()} ^top-card

- [ ] Existing task ➕ 2026-07-01 ^existing

%% kanban:settings
\`\`\`
{"kanban-plugin":"board","new-card-insertion-method":"append"}
\`\`\`
%%
`)
      })

      it("position is silently ignored when a parent locator is present", async () => {
        const vault = await createVault()
        await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

        const result = await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Child task",
            blockId: "child",
            parentBlockId: "walk-dog",
            position: "top",
          },
          logger,
        )

        expect(result).toEqual({
          path: "tasks.md",
          line: 7,
          description: "Child task",
          block_id: "child",
          changes: [`created: (none) → ${today()}`],
        })
        const content = await readTestNote(vault, "tasks.md")
        expect(content).toBe(
          `---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n  - [ ] Child task ➕ ${today()} ^child\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n`,
        )
      })

      it("position is silently ignored when no heading on a non-Kanban note", async () => {
        const vault = await createVault()
        await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

        const result = await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "End task",
            blockId: "end-task",
            position: "top",
          },
          logger,
        )

        expect(result).toEqual({
          path: "tasks.md",
          line: 9,
          description: "End task",
          block_id: "end-task",
          changes: [`created: (none) → ${today()}`],
        })
        const content = await readTestNote(vault, "tasks.md")
        expect(content).toBe(
          `---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n\n- [ ] End task ➕ ${today()} ^end-task\n`,
        )
      })

      it("bottom insertion into an empty section works", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n## Done\n`
        await writeTestNote(vault, "board.md", note)

        const result = await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "First card",
            blockId: "first-card",
            heading: "Active",
            position: "bottom",
          },
          logger,
        )

        expect(result).toEqual({
          path: "board.md",
          line: 7,
          description: "First card",
          block_id: "first-card",
          heading: "Active",
          changes: [`created: (none) → ${today()}`],
        })
        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(
          `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n- [ ] First card ➕ ${today()} ^first-card\n\n## Done\n`,
        )
      })

      it("bottom insertion lands after last task in a Complete-marked lane", async () => {
        const vault = await createVault()
        await writeTestNote(vault, "board.md", KANBAN_WITH_COMPLETE_MARKER)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "New done task",
            blockId: "new-done",
            heading: "Archive",
            position: "bottom",
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(`---
kanban-plugin: board
---

## Active

- [ ] Task A ➕ 2026-07-01 ^task-a

## Archive

**Complete**
- [x] Old task ➕ 2026-06-01 ✅ 2026-06-10
- [ ] New done task ➕ ${today()} ^new-done
`)
      })

      it("bottom insertion into the last lane of a board with kanban:settings stays before the settings block", async () => {
        const vault = await createVault()
        const board = `---
kanban-plugin: board
---

## Done

- [x] Old task ➕ 2026-06-01 ✅ 2026-06-10

%% kanban:settings
\`\`\`
{"kanban-plugin":"board","new-card-insertion-method":"append"}
\`\`\`
%%
`
        await writeTestNote(vault, "board.md", board)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "New card",
            blockId: "new-card",
            heading: "Done",
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(`---
kanban-plugin: board
---

## Done

- [x] Old task ➕ 2026-06-01 ✅ 2026-06-10
- [ ] New card ➕ ${today()} ^new-card

%% kanban:settings
\`\`\`
{"kanban-plugin":"board","new-card-insertion-method":"append"}
\`\`\`
%%
`)
      })

      // ── integer position ──────────────────────────────────────

      // The lane holds a comment with a card in it, so the positions below count
      // only the card that ends in `%%`, First and Second.
      const BOARD_WITH_COMMENTED_CARD =
        "## Active\n- [ ] Save 100%%\n%%\n- [ ] Commented ^commented\n%%\n- [ ] First ^first\n- [ ] Second ^second\n"

      it("inserts at position 3, counting a card that ends in %% and not one inside a comment", async () => {
        const vault = await createVault()
        await writeTestNote(vault, "board.md", BOARD_WITH_COMMENTED_CARD)

        const created = await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "Inserted",
            blockId: "inserted",
            heading: "Active",
            position: 3,
          },
          logger,
        )

        expect(created).toEqual({
          path: "board.md",
          line: 7,
          description: "Inserted",
          block_id: "inserted",
          heading: "Active",
          changes: [`created: (none) → ${today()}`],
        })
        expect(await readTestNote(vault, "board.md")).toBe(
          `## Active\n- [ ] Save 100%%\n%%\n- [ ] Commented ^commented\n%%\n- [ ] First ^first\n- [ ] Inserted ➕ ${today()} ^inserted\n- [ ] Second ^second\n`,
        )
      })

      it("reorders to position 2, counting a card that ends in %% and not one inside a comment", async () => {
        const vault = await createVault()
        await writeTestNote(vault, "board.md", BOARD_WITH_COMMENTED_CARD)

        const moved = await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "second",
            position: 2,
          },
          logger,
        )

        expect(moved).toEqual({
          path: "board.md",
          line: 6,
          description: "Second",
          block_id: "second",
          heading: "Active",
          changes: ["position: 3 → 2"],
        })
        expect(await readTestNote(vault, "board.md")).toBe(
          "## Active\n- [ ] Save 100%%\n%%\n- [ ] Commented ^commented\n%%\n- [ ] Second ^second\n- [ ] First ^first\n",
        )
      })

      it("adds a card above the Kanban settings when a card's own comment never closes", async () => {
        const vault = await createVault()
        const settings = '%% kanban:settings\n```\n{"kanban-plugin":"board"}\n```\n%%\n'
        const board = `---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] First ^first\n  %% ask Sam\n- [ ] Second ^second\n\n`
        await writeTestNote(vault, "board.md", `${board}${settings}`)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "Third",
            blockId: "third",
            heading: "Active",
            position: "bottom",
          },
          logger,
        )

        expect(await readTestNote(vault, "board.md")).toBe(
          `${board.trimEnd()}\n- [ ] Third ➕ ${today()} ^third\n\n${settings}`,
        )
      })

      // The updated task's own line counts as a card wherever it lands, because
      // it was a card when the call found it.
      it("reorders a quoted task to the bottom of a lane that ends in an open comment in the same quote", async () => {
        const vault = await createVault()
        await writeTestNote(
          vault,
          "board.md",
          "## Active\n> - [ ] First ^first\n> - [ ] Second ^second\n>\n> %% ask Sam\n",
        )

        const moved = await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "first",
            position: "bottom",
          },
          logger,
        )

        expect(moved).toEqual({
          path: "board.md",
          line: 5,
          description: "First",
          block_id: "first",
          heading: "Active",
          changes: ["position: 1 → 2"],
        })
        expect(await readTestNote(vault, "board.md")).toBe(
          "## Active\n> - [ ] Second ^second\n>\n> %% ask Sam\n> - [ ] First ^first\n",
        )
      })

      it("reorders a task whose new description ends in an inline comment", async () => {
        const vault = await createVault()
        await writeTestNote(
          vault,
          "board.md",
          "## Active\n- [ ] First ^first\n- [ ] Second\n- [ ] Third ^third\n",
        )

        const moved = await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            line: 3,
            description: "Call Bob %%private%%",
            position: 1,
          },
          logger,
        )

        expect(moved).toEqual({
          path: "board.md",
          line: 2,
          description: "Call Bob %%private%%",
          heading: "Active",
          changes: ["description: Second → Call Bob %%private%%", "position: 2 → 1"],
        })
        expect(await readTestNote(vault, "board.md")).toBe(
          "## Active\n- [ ] Call Bob %%private%%\n- [ ] First ^first\n- [ ] Third ^third\n",
        )
      })

      it("moves a task whose new description ends in an inline comment to a position in another lane", async () => {
        const vault = await createVault()
        await writeTestNote(
          vault,
          "board.md",
          "## Active\n- [ ] First ^first\n- [ ] Second\n## Up Next\n- [ ] Later ^later\n- [ ] Last ^last\n",
        )

        const moved = await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            line: 3,
            description: "Call Bob %%private%%",
            heading: "Up Next",
            position: 2,
          },
          logger,
        )

        expect(moved).toEqual({
          path: "board.md",
          line: 5,
          description: "Call Bob %%private%%",
          heading: "Up Next",
          changes: [
            "description: Second → Call Bob %%private%%",
            "heading: Active → Up Next",
            "position: 2 → 2",
          ],
        })
        expect(await readTestNote(vault, "board.md")).toBe(
          "## Active\n- [ ] First ^first\n## Up Next\n- [ ] Later ^later\n- [ ] Call Bob %%private%%\n- [ ] Last ^last\n",
        )
      })

      it("classifies each line a bounded number of times during large lane insertions and reorders", async () => {
        const vault = await createVault()
        const cards = Array.from(
          { length: 1000 },
          (_, index) => `- [ ] Card ${index} ^card-${index}`,
        )
        const commentedCards = Array.from({ length: 1000 }, () => "- [ ] Commented ^hidden").join(
          "\n",
        )
        const hiddenCards = `\`\`\`\n- [ ] Fenced ^hidden\n\`\`\`\n%%\n${commentedCards}\n%%\n- [>] Non-task\n`
        const prefix = `---\nkanban-plugin: board\n---\n## Active\n${hiddenCards}`
        const original = `${prefix}${cards.join("\n")}\n`
        await writeTestNote(vault, "board.md", original)
        const originalAdvanceLineState = lineParsers.advanceLineState
        const originalFindLineKinds = lineParsers.findLineKinds
        // Count actual parser work across the whole mutation, including its heading scans.
        // The insertion makes about 6 passes over the note and the reorder about 21; a pass
        // per card would make 1,000.
        const maxLineVisits = 40 * original.split("\n").length
        let lineVisits = 0
        // Sees only the calls from other modules, such as the trailing-comment scan.
        // The calls findLineKinds makes itself are counted by its own spy below.
        const lineStateSpy = vi
          .spyOn(lineParsers, "advanceLineState")
          .mockImplementation((line, state) => {
            lineVisits += 1
            return originalAdvanceLineState(line, state)
          })
        const lineKindsSpy = vi.spyOn(lineParsers, "findLineKinds").mockImplementation((lines) => {
          lineVisits += lines.length
          return originalFindLineKinds(lines)
        })
        onTestFinished(() => {
          lineStateSpy.mockRestore()
          lineKindsSpy.mockRestore()
        })

        const created = await taskMutations.createTask(
          {
            statusRegistry: NON_TASK_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "Inserted",
            blockId: "hidden",
            heading: "Active",
            position: 2,
          },
          logger,
        )
        const inserted = `- [ ] Inserted ➕ ${today()} ^hidden`
        const afterInsertion = `${prefix}${cards.toSpliced(1, 0, inserted).join("\n")}\n`

        expect(created).toEqual({
          path: "board.md",
          line: prefix.split("\n").length + 1,
          description: "Inserted",
          block_id: "hidden",
          heading: "Active",
          changes: [`created: (none) → ${today()}`],
        })
        expect(await readTestNote(vault, "board.md")).toBe(afterInsertion)
        expect(lineStateSpy).toHaveBeenCalled()
        expect(lineKindsSpy).toHaveBeenCalled()
        expect(lineVisits).toBeLessThan(maxLineVisits)
        lineVisits = 0
        lineStateSpy.mockClear()
        lineKindsSpy.mockClear()
        const moved = await taskMutations.updateTask(
          {
            statusRegistry: NON_TASK_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "card-999",
            position: 2,
          },
          logger,
        )
        const remainingCards = cards.slice(0, -1)
        const afterMove = remainingCards.toSpliced(1, 0, cards.at(-1) ?? "", inserted)

        expect(moved).toEqual({
          path: "board.md",
          line: prefix.split("\n").length + 1,
          description: "Card 999",
          block_id: "card-999",
          heading: "Active",
          changes: ["position: 1001 → 2"],
        })
        expect(await readTestNote(vault, "board.md")).toBe(`${prefix}${afterMove.join("\n")}\n`)
        expect(lineStateSpy).toHaveBeenCalled()
        expect(lineKindsSpy).toHaveBeenCalled()
        expect(lineVisits).toBeLessThan(maxLineVisits)
      })

      it("position=2 inserts the card as the 2nd top-level card", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] First ^first\n- [ ] Second ^second\n- [ ] Third ^third\n`
        await writeTestNote(vault, "board.md", note)

        const result = await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "Inserted",
            blockId: "inserted",
            heading: "Active",
            position: 2,
          },
          logger,
        )

        expect(result).toEqual({
          path: "board.md",
          line: 9,
          description: "Inserted",
          block_id: "inserted",
          heading: "Active",
          changes: [`created: (none) → ${today()}`],
        })
        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(
          `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] First ^first\n- [ ] Inserted ➕ ${today()} ^inserted\n- [ ] Second ^second\n- [ ] Third ^third\n`,
        )
      })

      it("position past the card count clamps to the bottom", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n## Ideas\n\n- [ ] Only card ^only\n`
        await writeTestNote(vault, "notes.md", note)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "notes.md",
            description: "Clamped",
            blockId: "clamped",
            heading: "Ideas",
            position: 10,
          },
          logger,
        )

        const content = await readTestNote(vault, "notes.md")
        expect(content).toBe(
          `---\ntitle: Notes\n---\n\n## Ideas\n\n- [ ] Only card ^only\n- [ ] Clamped ➕ ${today()} ^clamped\n`,
        )
      })

      it("position=1 on an empty lane inserts the card as the only entry", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n## Done\n`
        await writeTestNote(vault, "board.md", note)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "Solo",
            blockId: "solo",
            heading: "Active",
            position: 1,
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(
          `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n- [ ] Solo ➕ ${today()} ^solo\n\n## Done\n`,
        )
      })

      it("position=2 skips sub-items when counting top-level cards", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Card A ^card-a\n  - [ ] Sub-item 1\n  - [ ] Sub-item 2\n- [ ] Card B ^card-b\n`
        await writeTestNote(vault, "board.md", note)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "Between",
            blockId: "between",
            heading: "Active",
            position: 2,
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(
          `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Card A ^card-a\n  - [ ] Sub-item 1\n  - [ ] Sub-item 2\n- [ ] Between ➕ ${today()} ^between\n- [ ] Card B ^card-b\n`,
        )
      })

      it("bottom insertion into a section ending with prose appends after the prose", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n## Tasks\n\n- [ ] First ^first\n\nSome notes about the tasks.\n\n## Other\n`
        await writeTestNote(vault, "notes.md", note)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "notes.md",
            description: "After prose",
            blockId: "after-prose",
            heading: "Tasks",
          },
          logger,
        )

        const content = await readTestNote(vault, "notes.md")
        expect(content).toBe(
          `---\ntitle: Notes\n---\n\n## Tasks\n\n- [ ] First ^first\n\nSome notes about the tasks.\n- [ ] After prose ➕ ${today()} ^after-prose\n\n## Other\n`,
        )
      })

      it("bottom insertion into a lane with a child heading stays above the child", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n\n### Sub\n\n- [ ] Beta ^beta\n`
        await writeTestNote(vault, "notes.md", note)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "notes.md",
            description: "Appended",
            blockId: "appended",
            heading: "Active",
          },
          logger,
        )

        const content = await readTestNote(vault, "notes.md")
        expect(content).toBe(
          `---\ntitle: Notes\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n- [ ] Appended ➕ ${today()} ^appended\n\n### Sub\n\n- [ ] Beta ^beta\n`,
        )
      })
    })

    // ── updateTask + position ───────────────────────────────────

    describe("updateTask position", () => {
      it("heading move + no position → top (default preserved)", async () => {
        const vault = await createVault()
        await writeTestNote(vault, "board.md", KANBAN_BOARD)

        await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "planned-task",
            heading: "Active",
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(`---
title: Board
kanban-plugin: board
---

## Active
- [ ] Planned task ⏫ ➕ 2026-07-03 ^planned-task

- [/] In-progress task ➕ 2026-07-01 ^active-task
- [ ] Second task ➕ 2026-07-02

## Up Next


## Done

- [x] Completed ➕ 2026-06-01 ✅ 2026-06-15

%% kanban:settings
\`\`\`
{"kanban-plugin":"board"}
\`\`\`
%%
`)
      })

      it("heading move + position=bottom → appends after existing tasks", async () => {
        const vault = await createVault()
        await writeTestNote(vault, "board.md", KANBAN_BOARD)

        await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "planned-task",
            heading: "Active",
            position: "bottom",
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(`---
title: Board
kanban-plugin: board
---

## Active

- [/] In-progress task ➕ 2026-07-01 ^active-task
- [ ] Second task ➕ 2026-07-02
- [ ] Planned task ⏫ ➕ 2026-07-03 ^planned-task

## Up Next


## Done

- [x] Completed ➕ 2026-06-01 ✅ 2026-06-15

%% kanban:settings
\`\`\`
{"kanban-plugin":"board"}
\`\`\`
%%
`)
      })

      it("status=done auto-move + no position → top of done lane", async () => {
        const vault = await createVault()
        await writeTestNote(vault, "board.md", KANBAN_BOARD)

        await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "active-task",
            status: "done",
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(`---
title: Board
kanban-plugin: board
---

## Active

- [ ] Second task ➕ 2026-07-02

## Up Next

- [ ] Planned task ⏫ ➕ 2026-07-03 ^planned-task

## Done
- [x] In-progress task ➕ 2026-07-01 ✅ ${today()} ^active-task

- [x] Completed ➕ 2026-06-01 ✅ 2026-06-15

%% kanban:settings
\`\`\`
{"kanban-plugin":"board"}
\`\`\`
%%
`)
      })

      // ── integer position ──────────────────────────────────────

      it("same-lane reorder from position 1 to 3", async () => {
        const vault = await createVault()
        const board = `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n- [ ] Bravo ^bravo\n- [ ] Charlie ^charlie\n- [ ] Delta ^delta\n\n## Done\n`
        await writeTestNote(vault, "board.md", board)

        const result = await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "alpha",
            position: 3,
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(
          `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Bravo ^bravo\n- [ ] Charlie ^charlie\n- [ ] Alpha ^alpha\n- [ ] Delta ^delta\n\n## Done\n`,
        )
        expect(result).toEqual({
          path: "board.md",
          line: 10,
          description: "Alpha",
          block_id: "alpha",
          heading: "Active",
          changes: ["position: 1 → 3"],
        })
      })

      it("same-lane reorder is a no-op when already at the target position", async () => {
        const vault = await createVault()
        const board = `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n- [ ] Bravo ^bravo\n\n## Done\n`
        await writeTestNote(vault, "board.md", board)

        const contentBefore = await readTestNote(vault, "board.md")
        const result = await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "alpha",
            position: 1,
          },
          logger,
        )

        const contentAfter = await readTestNote(vault, "board.md")
        expect(contentAfter).toBe(contentBefore)
        expect(result).toEqual({
          path: "board.md",
          line: 8,
          description: "Alpha",
          block_id: "alpha",
          heading: "Active",
          changes: [],
        })
      })

      it("same-lane position=top is a no-op for the first card below a blank line", async () => {
        // The top slot is the blank line above Alpha, so the raw insert index
        // differs from Alpha's while its card position does not
        const vault = await createVault()
        const board = `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n- [ ] Bravo ^bravo\n\n## Done\n`
        await writeTestNote(vault, "board.md", board)

        const result = await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "alpha",
            position: "top",
          },
          logger,
        )

        expect(result).toEqual({
          path: "board.md",
          line: 8,
          description: "Alpha",
          block_id: "alpha",
          heading: "Active",
          changes: [],
        })
        expect(await readTestNote(vault, "board.md")).toBe(board)
      })

      it("cross-lane move with position=2 lands at the 2nd card in the target lane", async () => {
        const vault = await createVault()
        const board = `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n- [ ] Bravo ^bravo\n\n## Up Next\n\n- [ ] Charlie ^charlie\n- [ ] Delta ^delta\n`
        await writeTestNote(vault, "board.md", board)

        const result = await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "alpha",
            heading: "Up Next",
            position: 2,
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(
          `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Bravo ^bravo\n\n## Up Next\n\n- [ ] Charlie ^charlie\n- [ ] Alpha ^alpha\n- [ ] Delta ^delta\n`,
        )
        expect(result).toEqual({
          path: "board.md",
          line: 13,
          description: "Alpha",
          block_id: "alpha",
          heading: "Up Next",
          changes: ["heading: Active → Up Next", "position: 1 → 2"],
        })
      })

      it("position-only call without heading or status succeeds", async () => {
        const vault = await createVault()
        const board = `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n- [ ] Bravo ^bravo\n\n## Done\n`
        await writeTestNote(vault, "board.md", board)

        const result = await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "bravo",
            position: 1,
          },
          logger,
        )

        expect(result).toEqual({
          path: "board.md",
          line: 8,
          description: "Bravo",
          block_id: "bravo",
          heading: "Active",
          changes: ["position: 2 → 1"],
        })
        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(
          `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Bravo ^bravo\n- [ ] Alpha ^alpha\n\n## Done\n`,
        )
      })

      it("same-lane reorder preserves sub-items attached to their parent", async () => {
        const vault = await createVault()
        const board = `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n  - [ ] Sub-A1\n  - [ ] Sub-A2\n- [ ] Bravo ^bravo\n  - [ ] Sub-B1\n- [ ] Charlie ^charlie\n\n## Done\n`
        await writeTestNote(vault, "board.md", board)

        const result = await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "bravo",
            position: 1,
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(
          `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Bravo ^bravo\n  - [ ] Sub-B1\n- [ ] Alpha ^alpha\n  - [ ] Sub-A1\n  - [ ] Sub-A2\n- [ ] Charlie ^charlie\n\n## Done\n`,
        )
        expect(result).toEqual({
          path: "board.md",
          line: 8,
          description: "Bravo",
          block_id: "bravo",
          heading: "Active",
          changes: ["position: 2 → 1"],
        })
      })

      it("rejects position on a sub-task", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n- [ ] Parent ^parent\n  - [ ] Child ^child\n`
        await writeTestNote(vault, "notes.md", note)

        await expect(
          taskMutations.updateTask(
            {
              statusRegistry: DEFAULT_STATUS_REGISTRY,
              vaultPath: vault,
              path: "notes.md",
              blockId: "child",
              position: 1,
            },
            logger,
          ),
        ).rejects.toThrow(
          new Error("cannot reposition a sub-task — the parent's position determines placement"),
        )
      })

      it("same-lane reorder with position past card count clamps to bottom", async () => {
        const vault = await createVault()
        const board = `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n- [ ] Bravo ^bravo\n- [ ] Charlie ^charlie\n\n## Done\n`
        await writeTestNote(vault, "board.md", board)

        const result = await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "alpha",
            position: 99,
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(
          `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Bravo ^bravo\n- [ ] Charlie ^charlie\n- [ ] Alpha ^alpha\n\n## Done\n`,
        )
        expect(result).toEqual({
          path: "board.md",
          line: 10,
          description: "Alpha",
          block_id: "alpha",
          heading: "Active",
          changes: ["position: 1 → 3"],
        })
      })

      it("same-lane reorder works in a lane whose heading has no text", async () => {
        const vault = await createVault()
        const board = `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n\n## \n\n- [ ] Bravo ^bravo\n- [ ] Charlie ^charlie\n\n## Done\n`
        await writeTestNote(vault, "board.md", board)

        const result = await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "charlie",
            position: 1,
          },
          logger,
        )

        expect(result).toEqual({
          path: "board.md",
          line: 12,
          description: "Charlie",
          block_id: "charlie",
          heading: "",
          changes: ["position: 2 → 1"],
        })
        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(
          `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n\n## \n\n- [ ] Charlie ^charlie\n- [ ] Bravo ^bravo\n\n## Done\n`,
        )
      })

      it("same-lane reorder skips NON_TASK checkboxes in position count", async () => {
        const vault = await createVault()
        const board = [
          "---",
          "title: Board",
          "kanban-plugin: board",
          "---",
          "",
          "## Active",
          "",
          "- [ ] Alpha ^alpha",
          "- [>] Forwarded ref",
          "- [ ] Bravo ^bravo",
          "- [ ] Charlie ^charlie",
          "",
          "## Done",
          "",
        ].join("\n")
        await writeTestNote(vault, "board.md", board)

        const result = await taskMutations.updateTask(
          {
            statusRegistry: NON_TASK_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "charlie",
            position: 1,
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(
          [
            "---",
            "title: Board",
            "kanban-plugin: board",
            "---",
            "",
            "## Active",
            "",
            "- [ ] Charlie ^charlie",
            "- [ ] Alpha ^alpha",
            "- [>] Forwarded ref",
            "- [ ] Bravo ^bravo",
            "",
            "## Done",
            "",
          ].join("\n"),
        )
        expect(result).toEqual({
          path: "board.md",
          line: 8,
          description: "Charlie",
          block_id: "charlie",
          heading: "Active",
          changes: ["position: 3 → 1"],
        })
      })

      it("rejects position-only reorder on a task above all headings", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n- [ ] Alpha ^alpha\n- [ ] Bravo ^bravo\n\n## Later\n\n- [ ] Charlie ^charlie\n`
        await writeTestNote(vault, "notes.md", note)

        await expect(
          taskMutations.updateTask(
            {
              statusRegistry: DEFAULT_STATUS_REGISTRY,
              vaultPath: vault,
              path: "notes.md",
              blockId: "alpha",
              position: 2,
            },
            logger,
          ),
        ).rejects.toThrow(
          new Error("cannot reorder a task that sits above the first heading — pass a heading"),
        )
      })

      it("rejects same-lane reorder when the heading name is ambiguous", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n## Tasks\n\n- [ ] Alpha ^alpha\n\n## Tasks\n\n- [ ] Bravo ^bravo\n`
        await writeTestNote(vault, "notes.md", note)

        await expect(
          taskMutations.updateTask(
            {
              statusRegistry: DEFAULT_STATUS_REGISTRY,
              vaultPath: vault,
              path: "notes.md",
              blockId: "alpha",
              position: 2,
            },
            logger,
          ),
        ).rejects.toThrow(
          new Error(
            `cannot reorder within "Tasks" — the heading appears 2 times; rename one section to make it unique`,
          ),
        )
      })

      it("rejects same-lane reorder to the top when the heading name is ambiguous", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n## Tasks\n\n- [ ] Alpha ^alpha\n\n## Tasks\n\n- [ ] Bravo ^bravo\n- [ ] Charlie ^charlie\n`
        await writeTestNote(vault, "notes.md", note)

        await expect(
          taskMutations.updateTask(
            {
              statusRegistry: DEFAULT_STATUS_REGISTRY,
              vaultPath: vault,
              path: "notes.md",
              blockId: "charlie",
              position: "top",
            },
            logger,
          ),
        ).rejects.toThrow(
          new Error(
            `cannot reorder within "Tasks" — the heading appears 2 times; rename one section to make it unique`,
          ),
        )
        expect(await readTestNote(vault, "notes.md")).toBe(note)
      })

      it("rejects cross-lane move with integer position when the target heading is ambiguous", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n\n## Done\n\n## Done\n`
        await writeTestNote(vault, "notes.md", note)

        await expect(
          taskMutations.updateTask(
            {
              statusRegistry: DEFAULT_STATUS_REGISTRY,
              vaultPath: vault,
              path: "notes.md",
              blockId: "alpha",
              heading: "Done",
              position: 1,
            },
            logger,
          ),
        ).rejects.toThrow(
          new Error(
            `cannot place at position 1 under "Done" — the heading appears 2 times; rename one section to make it unique`,
          ),
        )
      })

      it("integer overshoot clamps to after last card, not trailing prose", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n- [ ] Bravo ^bravo\n\nSome trailing notes about the lane.\n\n## Done\n`
        await writeTestNote(vault, "notes.md", note)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "notes.md",
            description: "Charlie",
            blockId: "charlie",
            heading: "Active",
            position: 99,
          },
          logger,
        )

        const content = await readTestNote(vault, "notes.md")
        expect(content).toBe(
          `---\ntitle: Notes\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n- [ ] Bravo ^bravo\n- [ ] Charlie ➕ ${today()} ^charlie\n\nSome trailing notes about the lane.\n\n## Done\n`,
        )
      })

      it("integer overshoot lands after the last card's sub-items", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n- [ ] Bravo ^bravo\n  - [ ] Bravo step\n\nSome trailing notes about the lane.\n\n## Done\n`
        await writeTestNote(vault, "notes.md", note)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "notes.md",
            description: "Charlie",
            blockId: "charlie",
            heading: "Active",
            position: 99,
          },
          logger,
        )

        const content = await readTestNote(vault, "notes.md")
        expect(content).toBe(
          `---\ntitle: Notes\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n- [ ] Bravo ^bravo\n  - [ ] Bravo step\n- [ ] Charlie ➕ ${today()} ^charlie\n\nSome trailing notes about the lane.\n\n## Done\n`,
        )
      })

      it("rejects integer position when heading name is duplicated (create)", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n## Tasks\n\n- [ ] Alpha ^alpha\n\n## Tasks\n\n- [ ] Bravo ^bravo\n`
        await writeTestNote(vault, "notes.md", note)

        await expect(
          taskMutations.createTask(
            {
              statusRegistry: DEFAULT_STATUS_REGISTRY,
              vaultPath: vault,
              path: "notes.md",
              description: "Charlie",
              blockId: "charlie",
              heading: "Tasks",
              position: 2,
            },
            logger,
          ),
        ).rejects.toThrow(
          new Error(
            `cannot place at position 2 under "Tasks" — the heading appears 2 times; rename one section to make it unique`,
          ),
        )
      })

      it("integer position stops at an ATX child heading", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n\n### In Progress\n\n- [ ] Beta ^beta\n`
        await writeTestNote(vault, "notes.md", note)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "notes.md",
            description: "Charlie",
            blockId: "charlie",
            heading: "Active",
            position: 2,
          },
          logger,
        )

        const content = await readTestNote(vault, "notes.md")
        expect(content).toBe(
          `---\ntitle: Notes\n---\n\n## Active\n\n- [ ] Alpha ^alpha\n- [ ] Charlie ➕ ${today()} ^charlie\n\n### In Progress\n\n- [ ] Beta ^beta\n`,
        )
      })

      it("integer position stops at a setext child heading", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n# Active\n\n- [ ] Alpha ^alpha\n\nSub\n---\n\n- [ ] Beta ^beta\n`
        await writeTestNote(vault, "notes.md", note)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "notes.md",
            description: "Charlie",
            blockId: "charlie",
            heading: "Active",
            position: 2,
          },
          logger,
        )

        const content = await readTestNote(vault, "notes.md")
        expect(content).toBe(
          `---\ntitle: Notes\n---\n\n# Active\n\n- [ ] Alpha ^alpha\n- [ ] Charlie ➕ ${today()} ^charlie\n\nSub\n---\n\n- [ ] Beta ^beta\n`,
        )
      })

      it("integer overshoot in a lane with no cards of its own lands above the child heading", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n## Active\n\nLane notes.\n\n### Sub\n\n- [ ] Beta ^beta\n`
        await writeTestNote(vault, "notes.md", note)

        const result = await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "notes.md",
            description: "Charlie",
            blockId: "charlie",
            heading: "Active",
            position: 5,
          },
          logger,
        )

        expect(result).toEqual({
          path: "notes.md",
          line: 9,
          description: "Charlie",
          block_id: "charlie",
          heading: "Active",
          changes: [`created: (none) → ${today()}`],
        })
        expect(await readTestNote(vault, "notes.md")).toBe(
          `---\ntitle: Notes\n---\n\n## Active\n\nLane notes.\n\n- [ ] Charlie ➕ ${today()} ^charlie\n### Sub\n\n- [ ] Beta ^beta\n`,
        )
      })

      it("integer position in a Complete-marked lane inserts after the marker", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Archive\n\n**Complete**\n- [x] Old task ^old\n- [x] Older task ^older\n\n## Active\n\n- [ ] New task ^new\n`
        await writeTestNote(vault, "board.md", note)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "Archived item",
            blockId: "archived",
            heading: "Archive",
            position: 1,
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(
          `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Archive\n\n**Complete**\n- [ ] Archived item ➕ ${today()} ^archived\n- [x] Old task ^old\n- [x] Older task ^older\n\n## Active\n\n- [ ] New task ^new\n`,
        )
      })

      it("integer position skips fenced task-looking lines", async () => {
        const vault = await createVault()
        const note = [
          "---",
          "title: Board",
          "kanban-plugin: board",
          "---",
          "",
          "## Active",
          "",
          "- [ ] Card A ^card-a",
          "```md",
          "- [ ] Fenced example",
          "```",
          "- [ ] Card B ^card-b",
          "",
        ].join("\n")
        await writeTestNote(vault, "board.md", note)

        await taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "Inserted",
            blockId: "inserted",
            heading: "Active",
            position: 2,
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(
          [
            "---",
            "title: Board",
            "kanban-plugin: board",
            "---",
            "",
            "## Active",
            "",
            "- [ ] Card A ^card-a",
            "```md",
            "- [ ] Fenced example",
            "```",
            `- [ ] Inserted ➕ ${today()} ^inserted`,
            "- [ ] Card B ^card-b",
            "",
          ].join("\n"),
        )
      })

      it("integer position skips NON_TASK checkboxes", async () => {
        const vault = await createVault()
        const note = [
          "---",
          "title: Board",
          "kanban-plugin: board",
          "---",
          "",
          "## Active",
          "",
          "- [ ] Card A ^card-a",
          "- [>] Forwarded ref",
          "  - [ ] Sub-item of forwarded",
          "- [ ] Card B ^card-b",
          "",
        ].join("\n")
        await writeTestNote(vault, "board.md", note)

        await taskMutations.createTask(
          {
            statusRegistry: NON_TASK_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            description: "Inserted",
            blockId: "inserted",
            heading: "Active",
            position: 2,
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(
          [
            "---",
            "title: Board",
            "kanban-plugin: board",
            "---",
            "",
            "## Active",
            "",
            "- [ ] Card A ^card-a",
            "- [>] Forwarded ref",
            "  - [ ] Sub-item of forwarded",
            `- [ ] Inserted ➕ ${today()} ^inserted`,
            "- [ ] Card B ^card-b",
            "",
          ].join("\n"),
        )
      })

      it("spawn + position reports pre-spawn before-position", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n## Habits\n\n- [ ] Water plants 🔁 every week 📅 2026-01-05 ^water\n- [ ] Read for 30 min ^read\n\n## Done\n`
        await writeTestNote(vault, "notes.md", note)

        const result = await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "notes.md",
            blockId: "water",
            status: "done",
            position: 3,
          },
          logger,
        )

        // The spawn inserts a new occurrence above the completed task,
        // pushing it from position 1 → 2 in the post-spawn lane.
        // before-position 1 proves the count comes from the pre-spawn lane
        // (2 cards); linesWithSpawn would report 2.
        expect(result).toEqual({
          path: "notes.md",
          line: 9,
          description: "Water plants",
          block_id: "water",
          heading: "Habits",
          next_occurrence: { line: 7, description: "Water plants", due: "2026-01-12" },
          changes: ["status: todo → done", "position: 1 → 3", "next_occurrence: (none) → line 7"],
        })
        const content = await readTestNote(vault, "notes.md")
        expect(content).toBe(
          `---\ntitle: Notes\n---\n\n## Habits\n\n- [ ] Water plants 🔁 every week 📅 2026-01-12\n- [ ] Read for 30 min ^read\n- [x] Water plants 🔁 every week 📅 2026-01-05 ✅ ${today()} ^water\n\n## Done\n`,
        )
      })

      it("spawn + cross-lane position reports the pre-spawn before-position", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n\n## Habits\n\n- [ ] Water plants 🔁 every week 📅 2026-01-05 ^water\n- [ ] Read for 30 min ^read\n\n## Done\n\n- [x] Old ^old\n`
        await writeTestNote(vault, "notes.md", note)

        const result = await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "notes.md",
            blockId: "water",
            status: "done",
            heading: "Done",
            position: 1,
          },
          logger,
        )

        // The spawn written above the card makes it the 2nd card in Habits;
        // the before-position is its slot before the spawn
        expect(result).toEqual({
          path: "notes.md",
          line: 12,
          description: "Water plants",
          block_id: "water",
          heading: "Done",
          next_occurrence: { line: 7, description: "Water plants", due: "2026-01-12" },
          changes: [
            "status: todo → done",
            "heading: Habits → Done",
            "position: 1 → 1",
            "next_occurrence: (none) → line 7",
          ],
        })
        expect(await readTestNote(vault, "notes.md")).toBe(
          `---\ntitle: Notes\n---\n\n## Habits\n\n- [ ] Water plants 🔁 every week 📅 2026-01-12\n- [ ] Read for 30 min ^read\n\n## Done\n\n- [x] Water plants 🔁 every week 📅 2026-01-05 ✅ ${today()} ^water\n- [x] Old ^old\n`,
        )
      })

      it("reports no before-position when moving a task from above the first heading", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n- [ ] Loose ^loose\n\n## Active\n\n- [ ] Alpha ^alpha\n`
        await writeTestNote(vault, "notes.md", note)

        const result = await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "notes.md",
            blockId: "loose",
            heading: "Active",
            position: 1,
          },
          logger,
        )

        expect(result).toEqual({
          path: "notes.md",
          line: 7,
          description: "Loose",
          block_id: "loose",
          heading: "Active",
          changes: ["heading: (before first heading) → Active", "position: (none) → 1"],
        })
        expect(await readTestNote(vault, "notes.md")).toBe(
          `---\ntitle: Notes\n---\n\n## Active\n\n- [ ] Loose ^loose\n- [ ] Alpha ^alpha\n`,
        )
      })

      it("moves a task from above the first heading to a heading whose text is the no-heading placeholder", async () => {
        const vault = await createVault()
        const note = `---\ntitle: Notes\n---\n- [ ] Loose ^loose\n\n## (before first heading)\n\n- [ ] Alpha ^alpha\n`
        await writeTestNote(vault, "notes.md", note)

        const result = await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "notes.md",
            blockId: "loose",
            heading: "(before first heading)",
          },
          logger,
        )

        expect(result).toEqual({
          path: "notes.md",
          line: 6,
          description: "Loose",
          block_id: "loose",
          heading: "(before first heading)",
          changes: ["heading: (before first heading) → (before first heading)"],
        })
        expect(await readTestNote(vault, "notes.md")).toBe(
          `---\ntitle: Notes\n---\n\n## (before first heading)\n- [ ] Loose ^loose\n\n- [ ] Alpha ^alpha\n`,
        )
      })

      it("status=done auto-move + position=bottom → bottom of done lane", async () => {
        const vault = await createVault()
        await writeTestNote(vault, "board.md", KANBAN_BOARD)

        await taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "board.md",
            blockId: "active-task",
            status: "done",
            position: "bottom",
          },
          logger,
        )

        const content = await readTestNote(vault, "board.md")
        expect(content).toBe(`---
title: Board
kanban-plugin: board
---

## Active

- [ ] Second task ➕ 2026-07-02

## Up Next

- [ ] Planned task ⏫ ➕ 2026-07-03 ^planned-task

## Done

- [x] Completed ➕ 2026-06-01 ✅ 2026-06-15
- [x] In-progress task ➕ 2026-07-01 ✅ ${today()} ^active-task

%% kanban:settings
\`\`\`
{"kanban-plugin":"board"}
\`\`\`
%%
`)
      })
    })
  })
})

// ── Recurring-task completion ───────────────────────────────────

const RECURRING_NOTE = `---
title: Tasks
---

- [ ] Water plants 🔁 every week 📅 2026-01-05 ➕ 2026-01-01 ^water-plants
`

describe("recurring-task completion", () => {
  it("spawns the next occurrence above the completed task", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "tasks.md", RECURRING_NOTE)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "water-plants",
        status: "done",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 6,
      description: "Water plants",
      block_id: "water-plants",
      next_occurrence: {
        line: 5,
        description: "Water plants",
        due: "2026-01-12",
      },
      changes: ["status: todo → done", "next_occurrence: (none) → line 5"],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Water plants 🔁 every week 📅 2026-01-12\n- [x] Water plants 🔁 every week 📅 2026-01-05 ➕ 2026-01-01 ✅ ${today()} ^water-plants\n`,
    )
  })

  it("spawns the next occurrence for an in-progress task completed to done", async () => {
    const vault = await createVault()
    const inProgressNote = `---
title: Tasks
---

- [/] Water plants 🔁 every week 📅 2026-01-05 ➕ 2026-01-01 ^water-plants
`
    await writeTestNote(vault, "tasks.md", inProgressNote)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "water-plants",
        status: "done",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 6,
      description: "Water plants",
      block_id: "water-plants",
      next_occurrence: {
        line: 5,
        description: "Water plants",
        due: "2026-01-12",
      },
      changes: ["status: in_progress → done", "next_occurrence: (none) → line 5"],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Water plants 🔁 every week 📅 2026-01-12\n- [x] Water plants 🔁 every week 📅 2026-01-05 ➕ 2026-01-01 ✅ ${today()} ^water-plants\n`,
    )
  })

  it("spawns below the completed task with recurrenceOnNextLine", async () => {
    const vault = await createVault()
    await writeTasksPluginConfig(vault, { recurrenceOnNextLine: true })
    await writeTestNote(vault, "tasks.md", RECURRING_NOTE)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "water-plants",
        status: "done",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "Water plants",
      block_id: "water-plants",
      next_occurrence: { line: 6, description: "Water plants", due: "2026-01-12" },
      changes: ["status: todo → done", "next_occurrence: (none) → line 6"],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [x] Water plants 🔁 every week 📅 2026-01-05 ➕ 2026-01-01 ✅ ${today()} ^water-plants\n- [ ] Water plants 🔁 every week 📅 2026-01-12\n`,
    )
  })

  it("keeps id and dependencies on the completed task and drops them from the spawn", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Sync backups 🔁 every month 📅 2026-01-31 🆔 sync1 ⛔ prep1 ^sync-task\n",
    )

    await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "sync-task",
        status: "done",
      },
      logger,
    )

    // The monthly rule also exercises the Jan 31 → Feb 28 walk-back clamp.
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Sync backups 🔁 every month 📅 2026-02-28\n- [x] Sync backups 🔁 every month 📅 2026-01-31 🆔 sync1 ⛔ prep1 ✅ ${today()} ^sync-task\n`,
    )
  })

  it("strips every copy of a duplicated field from the spawn", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Dup 🔁 every week 🆔 a1 📅 2026-01-05 🆔 a2 ^dup-task\n",
    )

    await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "dup-task",
        status: "done",
      },
      logger,
    )

    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Dup 🔁 every week 📅 2026-01-12\n- [x] Dup 🔁 every week 🆔 a1 📅 2026-01-05 🆔 a2 ✅ ${today()} ^dup-task\n`,
    )
  })

  it("stamps a fresh created date on the spawn under setCreatedDate", async () => {
    const vault = await createVault()
    await writeTasksPluginConfig(vault, { setCreatedDate: true })
    await writeTestNote(vault, "tasks.md", RECURRING_NOTE)

    await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "water-plants",
        status: "done",
      },
      logger,
    )

    // The original ➕ is never carried forward — replaced with today.
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Water plants 🔁 every week ➕ ${today()} 📅 2026-01-12\n- [x] Water plants 🔁 every week 📅 2026-01-05 ➕ 2026-01-01 ✅ ${today()} ^water-plants\n`,
    )
  })

  it("spawns for a task line ending in a markdown hard break", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Habit 🔁 every week 📅 2026-01-05 ^habit  \n",
    )

    // Two trailing spaces once hid the block link — and with it every
    // metadata field — from the parser; the spawn depends on the fix.
    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "habit",
        status: "done",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 6,
      description: "Habit",
      block_id: "habit",
      next_occurrence: { line: 5, description: "Habit", due: "2026-01-12" },
      changes: ["status: todo → done", "next_occurrence: (none) → line 5"],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Habit 🔁 every week 📅 2026-01-12\n- [x] Habit 🔁 every week 📅 2026-01-05 ✅ ${today()} ^habit  \n`,
    )
  })

  it("advances from the new due date when a due edit and completion combine", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Report 🔁 every week 📅 2026-01-27 ^report\n",
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "report",
        status: "done",
        due: "2026-02-03",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 6,
      description: "Report",
      block_id: "report",
      next_occurrence: { line: 5, description: "Report", due: "2026-02-10" },
      changes: [
        "status: todo → done",
        "due: 2026-01-27 → 2026-02-03",
        "next_occurrence: (none) → line 5",
      ],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Report 🔁 every week 📅 2026-02-10\n- [x] Report 🔁 every week 📅 2026-02-03 ✅ ${today()} ^report\n`,
    )
  })

  it("spawns on a cancelled → done transition and strips the cancelled date everywhere", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [-] Stretch 🔁 every week 📅 2026-01-05 ❌ 2026-01-06 ^stretch\n",
    )

    await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "stretch",
        status: "done",
      },
      logger,
    )

    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Stretch 🔁 every week 📅 2026-01-12\n- [x] Stretch 🔁 every week 📅 2026-01-05 ✅ ${today()} ^stretch\n`,
    )
  })

  it("does not spawn when the task's custom checkbox char is DONE-typed in the status registry", async () => {
    const vault = await createVault()
    // The plugin file has no "D" typing; the supplied registry decides.
    await writeTasksPluginConfig(vault, {})
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [D] Deploy check 🔁 every week 📅 2026-01-05 ^deploy\n",
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEPLOYED_DONE_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "deploy",
        status: "done",
      },
      logger,
    )

    // The plugin treats a DONE-typed char as already done — no re-spawn.
    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "Deploy check",
      block_id: "deploy",
      changes: ["status: done → done"],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [x] Deploy check 🔁 every week 📅 2026-01-05 ✅ ${today()} ^deploy\n`,
    )
  })

  it("spawns for an unknown custom char when the registry has no DONE typing for it", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [?] Odd habit 🔁 every week 📅 2026-01-05 ^odd\n",
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "odd",
        status: "done",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 6,
      description: "Odd habit",
      block_id: "odd",
      next_occurrence: { line: 5, description: "Odd habit", due: "2026-01-12" },
      changes: ["status: todo → done", "next_occurrence: (none) → line 5"],
    })
  })

  it("keeps the spawn in the source lane while the completed card moves to Done", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "board.md",
      `---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Weekly review 🔁 every week 📅 2026-01-05 ^weekly\n- [ ] Other task ➕ 2026-07-01\n\n## Done\n\n- [x] Old ➕ 2026-06-01 ✅ 2026-06-15\n`,
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "board.md",
        blockId: "weekly",
        status: "done",
      },
      logger,
    )

    expect(result).toEqual({
      path: "board.md",
      line: 11,
      description: "Weekly review",
      block_id: "weekly",
      heading: "Done",
      next_occurrence: { line: 7, description: "Weekly review", due: "2026-01-12" },
      changes: [
        "status: todo → done",
        "heading: Active → Done",
        "next_occurrence: (none) → line 7",
      ],
    })
    const content = await readTestNote(vault, "board.md")
    expect(content).toBe(
      `---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Weekly review 🔁 every week 📅 2026-01-12\n- [ ] Other task ➕ 2026-07-01\n\n## Done\n- [x] Weekly review 🔁 every week 📅 2026-01-05 ✅ ${today()} ^weekly\n\n- [x] Old ➕ 2026-06-01 ✅ 2026-06-15\n`,
    )
  })

  it("completes into a Complete-marked lane below the spawn insertion", async () => {
    const vault = await createVault()
    // The done lane is detected by its **Complete** marker, whose position
    // is read from heading spans — the spawn insert shifts every line below
    // it, so the spans must be re-parsed after the insert.
    await writeTestNote(
      vault,
      "board.md",
      `---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Weekly review 🔁 every week 📅 2026-01-05 ^weekly\n\n## Archive\n\n**Complete**\n\n- [x] Old ➕ 2026-06-01 ✅ 2026-06-15\n`,
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "board.md",
        blockId: "weekly",
        status: "done",
      },
      logger,
    )

    expect(result).toEqual({
      path: "board.md",
      line: 12,
      description: "Weekly review",
      block_id: "weekly",
      heading: "Archive",
      next_occurrence: { line: 7, description: "Weekly review", due: "2026-01-12" },
      changes: [
        "status: todo → done",
        "heading: Active → Archive",
        "next_occurrence: (none) → line 7",
      ],
    })
    const content = await readTestNote(vault, "board.md")
    expect(content).toBe(
      `---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Weekly review 🔁 every week 📅 2026-01-12\n\n## Archive\n\n**Complete**\n- [x] Weekly review 🔁 every week 📅 2026-01-05 ✅ ${today()} ^weekly\n\n- [x] Old ➕ 2026-06-01 ✅ 2026-06-15\n`,
    )
  })

  it("reports the spawned line past a checklist added in the same completing call", async () => {
    const vault = await createVault()
    await writeTasksPluginConfig(vault, { recurrenceOnNextLine: true })
    // Below-placement puts the spawn directly after the completed line, and
    // add_subtasks appends at the completed task's block end — the same
    // index — so the checklist insert shifts the spawn and the reported
    // line must account for it.
    await writeTestNote(vault, "tasks.md", RECURRING_NOTE)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "water-plants",
        status: "done",
        addSubtasks: ["Refill the can", "Check the fern"],
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "Water plants",
      block_id: "water-plants",
      subtasks: [
        { line: 6, description: "Refill the can" },
        { line: 7, description: "Check the fern" },
      ],
      next_occurrence: { line: 8, description: "Water plants", due: "2026-01-12" },
      changes: ["status: todo → done", "subtasks: 0 → 2", "next_occurrence: (none) → line 8"],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [x] Water plants 🔁 every week 📅 2026-01-05 ➕ 2026-01-01 ✅ ${today()} ^water-plants\n  - [ ] Refill the can\n  - [ ] Check the fern\n- [ ] Water plants 🔁 every week 📅 2026-01-12\n`,
    )
  })

  it("moves the completed line alone under recurrenceOnNextLine, leaving its checklist with the spawn", async () => {
    const vault = await createVault()
    await writeTasksPluginConfig(vault, { recurrenceOnNextLine: true })
    // Plugin parity: with recurrenceOnNextLine the pair is completed-then-
    // spawn as adjacent lines, so the checklist sits structurally under the
    // spawn — the done-lane move takes the completed line alone, and the
    // next occurrence inherits the checklist in the source lane.
    await writeTestNote(
      vault,
      "board.md",
      `---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Weekly review 🔁 every week 📅 2026-01-05 ^weekly\n  - [ ] Prep notes\n\n## Done\n\n- [x] Old ➕ 2026-06-01 ✅ 2026-06-15\n`,
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "board.md",
        blockId: "weekly",
        status: "done",
      },
      logger,
    )

    expect(result).toEqual({
      path: "board.md",
      line: 11,
      description: "Weekly review",
      block_id: "weekly",
      heading: "Done",
      next_occurrence: { line: 7, description: "Weekly review", due: "2026-01-12" },
      changes: [
        "status: todo → done",
        "heading: Active → Done",
        "next_occurrence: (none) → line 7",
      ],
    })
    const content = await readTestNote(vault, "board.md")
    expect(content).toBe(
      `---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Weekly review 🔁 every week 📅 2026-01-12\n  - [ ] Prep notes\n\n## Done\n- [x] Weekly review 🔁 every week 📅 2026-01-05 ✅ ${today()} ^weekly\n\n- [x] Old ➕ 2026-06-01 ✅ 2026-06-15\n`,
    )
  })

  it("tracks the spawn line through on-next-line placement, a done-lane move, and add_subtasks", async () => {
    const vault = await createVault()
    await writeTasksPluginConfig(vault, { recurrenceOnNextLine: true })
    await writeTestNote(
      vault,
      "board.md",
      `---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Deploy 🔁 every week 📅 2026-01-05 ^deploy\n\n## Done\n\n- [x] Old ➕ 2026-06-01 ✅ 2026-06-15\n`,
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "board.md",
        blockId: "deploy",
        status: "done",
        addSubtasks: ["Smoke test"],
      },
      logger,
    )

    // The subtask appends to the completed task, and the done-lane move
    // takes the entire completed block (task + subtask) to Done. The spawn
    // stays alone in Active at line 7.
    expect(result).toEqual({
      path: "board.md",
      line: 10,
      description: "Deploy",
      block_id: "deploy",
      heading: "Done",
      subtasks: [{ line: 11, description: "Smoke test" }],
      next_occurrence: { line: 7, description: "Deploy", due: "2026-01-12" },
      changes: [
        "status: todo → done",
        "heading: Active → Done",
        "subtasks: 0 → 1",
        "next_occurrence: (none) → line 7",
      ],
    })
    const content = await readTestNote(vault, "board.md")
    expect(content).toBe(
      `---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Deploy 🔁 every week 📅 2026-01-12\n\n## Done\n- [x] Deploy 🔁 every week 📅 2026-01-05 ✅ ${today()} ^deploy\n  - [ ] Smoke test\n\n- [x] Old ➕ 2026-06-01 ✅ 2026-06-15\n`,
    )
  })

  it("reports the spawned line correctly when the Done lane sits before the source lane", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "board.md",
      `---\nkanban-plugin: board\n---\n\n## Done\n\n- [x] Old ➕ 2026-06-01 ✅ 2026-06-15\n\n## Active\n\n- [ ] Weekly review 🔁 every week 📅 2026-01-05 ^weekly\n`,
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "board.md",
        blockId: "weekly",
        status: "done",
      },
      logger,
    )

    // The completed card's reinsertion under Done sits above the spawn and
    // shifts it by one line — the reported line must account for that.
    expect(result).toEqual({
      path: "board.md",
      line: 6,
      description: "Weekly review",
      block_id: "weekly",
      heading: "Done",
      next_occurrence: { line: 12, description: "Weekly review", due: "2026-01-12" },
      changes: [
        "status: todo → done",
        "heading: Active → Done",
        "next_occurrence: (none) → line 12",
      ],
    })
    const content = await readTestNote(vault, "board.md")
    expect(content).toBe(
      `---\nkanban-plugin: board\n---\n\n## Done\n- [x] Weekly review 🔁 every week 📅 2026-01-05 ✅ ${today()} ^weekly\n\n- [x] Old ➕ 2026-06-01 ✅ 2026-06-15\n\n## Active\n\n- [ ] Weekly review 🔁 every week 📅 2026-01-12\n`,
    )
  })

  it("reports the spawned line through a done-lane move above the source combined with add_subtasks", async () => {
    const vault = await createVault()
    // Both splices shift the spawn: the completed card's reinsertion under
    // the Done lane above lands before the spawn, and the checklist append
    // under the moved card lands before it again.
    await writeTestNote(
      vault,
      "board.md",
      `---\nkanban-plugin: board\n---\n\n## Done\n\n- [x] Old ➕ 2026-06-01 ✅ 2026-06-15\n\n## Active\n\n- [ ] Weekly review 🔁 every week 📅 2026-01-05 ^weekly\n`,
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "board.md",
        blockId: "weekly",
        status: "done",
        addSubtasks: ["Prep notes"],
      },
      logger,
    )

    expect(result).toEqual({
      path: "board.md",
      line: 6,
      description: "Weekly review",
      block_id: "weekly",
      heading: "Done",
      subtasks: [{ line: 7, description: "Prep notes" }],
      next_occurrence: { line: 13, description: "Weekly review", due: "2026-01-12" },
      changes: [
        "status: todo → done",
        "heading: Active → Done",
        "subtasks: 0 → 1",
        "next_occurrence: (none) → line 13",
      ],
    })
    const content = await readTestNote(vault, "board.md")
    expect(content).toBe(
      `---\nkanban-plugin: board\n---\n\n## Done\n- [x] Weekly review 🔁 every week 📅 2026-01-05 ✅ ${today()} ^weekly\n  - [ ] Prep notes\n\n- [x] Old ➕ 2026-06-01 ✅ 2026-06-15\n\n## Active\n\n- [ ] Weekly review 🔁 every week 📅 2026-01-12\n`,
    )
  })

  it("reports the spawned line, not an identical earlier line", async () => {
    const vault = await createVault()
    // The first line is byte-identical to what the spawn will produce — a
    // content search would find it instead of the real spawn.
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Daily standup 🔁 every day 📅 2026-01-06\n- [ ] Daily standup 🔁 every day 📅 2026-01-05\n",
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        line: 6,
        status: "done",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 7,
      description: "Daily standup",
      next_occurrence: { line: 6, description: "Daily standup", due: "2026-01-06" },
      changes: ["status: todo → done", "next_occurrence: (none) → line 6"],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Daily standup 🔁 every day 📅 2026-01-06\n- [ ] Daily standup 🔁 every day 📅 2026-01-06\n- [x] Daily standup 🔁 every day 📅 2026-01-05 ✅ ${today()}\n`,
    )
  })

  it("advances the series twice when a line-addressed completion is retried", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Daily log 🔁 every day 📅 2026-01-05\n",
    )

    await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        line: 5,
        status: "done",
      },
      logger,
    )
    // The spawn now occupies line 5, so a blind retry completes the NEW
    // occurrence — the documented non-idempotence of line addressing.
    await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        line: 5,
        status: "done",
      },
      logger,
    )

    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Daily log 🔁 every day 📅 2026-01-07\n- [x] Daily log 🔁 every day 📅 2026-01-06 ✅ ${today()}\n- [x] Daily log 🔁 every day 📅 2026-01-05 ✅ ${today()}\n`,
    )
  })

  it("spawns a recurring sub-task in place at its own indent", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Parent card ➕ 2026-07-01 ^parent\n  - [ ] Daily child 🔁 every day 📅 2026-01-05\n",
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        line: 6,
        status: "done",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 7,
      description: "Daily child",
      next_occurrence: { line: 6, description: "Daily child", due: "2026-01-06" },
      changes: ["status: todo → done", "next_occurrence: (none) → line 6"],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Parent card ➕ 2026-07-01 ^parent\n  - [ ] Daily child 🔁 every day 📅 2026-01-06\n  - [x] Daily child 🔁 every day 📅 2026-01-05 ✅ ${today()}\n`,
    )
  })

  it("completes with an advisory and no spawn for an unrecognized rule", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Fuzzy habit 🔁 whenever 📅 2026-01-05 ^fuzzy\n",
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "fuzzy",
        status: "done",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "Fuzzy habit",
      block_id: "fuzzy",
      changes: ["status: todo → done"],
      advisories: [
        'The task was completed, but its recurrence rule "whenever" is not a rule the Tasks plugin recognizes, so no next occurrence was created.',
      ],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [x] Fuzzy habit 🔁 whenever 📅 2026-01-05 ✅ ${today()} ^fuzzy\n`,
    )
  })

  it("includes both recurrence and round-trip advisories when both fire", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Fuzzy habit 🔁 whenever 📅 2026-01-05 ^fuzzy\n",
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "fuzzy",
        status: "done",
        description: "Fuzzy habit ✅ 2026-01-01",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "Fuzzy habit",
      block_id: "fuzzy",
      changes: ["status: todo → done", "description: Fuzzy habit → Fuzzy habit"],
      advisories: [
        'The task was completed, but its recurrence rule "whenever" is not a rule the Tasks plugin recognizes, so no next occurrence was created.',
        'description: the line was written as submitted, but the stored description parses back as "Fuzzy habit" — the trailing "✅ 2026-01-01" was read as task metadata',
        `done: submitted "${today()}" but the stored line parses back "2026-01-01"`,
      ],
    })
  })

  it("completes with an advisory when a finite rule is exhausted", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] One-shot 🔁 every day for 1 times 📅 2026-01-05 ^one-shot\n",
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "one-shot",
        status: "done",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "One-shot",
      block_id: "one-shot",
      changes: ["status: todo → done"],
      advisories: [
        'The task was completed, but its recurrence rule "every day for 1 times" produced no next occurrence, so none was created.',
      ],
    })
  })

  it("does not spawn or advise when an already-done task is set to done again", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [x] Done habit 🔁 every week 📅 2026-01-05 ✅ 2026-01-05 ^done-habit\n",
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "done-habit",
        status: "done",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "Done habit",
      block_id: "done-habit",
      changes: ["status: done → done"],
    })
  })

  it("moves the done date to today when an already-done task is set to done again", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [x] Shipped ➕ 2026-01-01 ✅ 2026-01-05 ^shipped\n",
    )

    await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "shipped",
        status: "done",
      },
      logger,
    )

    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [x] Shipped ➕ 2026-01-01 ✅ ${today()} ^shipped\n`,
    )
  })

  it("moves the cancelled date to today when an already-cancelled task is cancelled again", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [-] Dropped ➕ 2026-01-01 ❌ 2026-01-05 ^dropped\n",
    )

    await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "dropped",
        status: "cancelled",
      },
      logger,
    )

    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [-] Dropped ➕ 2026-01-01 ❌ ${today()} ^dropped\n`,
    )
  })

  it("does not spawn or advise when a recurring task is cancelled", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "tasks.md", RECURRING_NOTE)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "water-plants",
        status: "cancelled",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "Water plants",
      block_id: "water-plants",
      changes: ["status: todo → cancelled"],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [-] Water plants 🔁 every week 📅 2026-01-05 ➕ 2026-01-01 ❌ ${today()} ^water-plants\n`,
    )
  })

  it("spawns Dataview-format fields for a Dataview-format task", async () => {
    const vault = await createVault()
    await writeTasksPluginConfig(vault, { taskFormat: "dataview" })
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] DV habit [repeat:: every week] [due:: 2026-01-05] ^dv\n",
    )

    await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "dv",
        status: "done",
      },
      logger,
    )

    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] DV habit [repeat:: every week] [due:: 2026-01-12]\n- [x] DV habit [repeat:: every week] [due:: 2026-01-05] [completion:: ${today()}] ^dv\n`,
    )
  })

  it("keeps a signifier-shaped description byte-intact through a combined field edit", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Old text ➕ 2026-01-01 ^prose\n",
    )

    // The new description ends in text the parser reads as a done date. The
    // due edit applies BEFORE the description edit, so no metadata edit can
    // rewrite the typed prose — the description lands byte-intact.
    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "prose",
        description: "Ship it ✅ 2026-01-01",
        due: "2026-05-01",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "Ship it",
      block_id: "prose",
      changes: ["due: (none) → 2026-05-01", "description: Old text → Ship it"],
      advisories: [
        'description: the line was written as submitted, but the stored description parses back as "Ship it" — the trailing "✅ 2026-01-01" was read as task metadata',
        'done: the stored line parses back "2026-01-01" although nothing set it — description text was read as this field',
      ],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      "---\ntitle: Tasks\n---\n\n- [ ] Ship it ✅ 2026-01-01 ➕ 2026-01-01 📅 2026-05-01 ^prose\n",
    )
  })

  it("sets a recurrence rule on an existing task", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Chore ➕ 2026-01-01 📅 2026-01-05 ^chore\n",
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "chore",
        recurrence: "every week",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "Chore",
      block_id: "chore",
      changes: ["recurrence: (none) → every week"],
    })
    // The rule lands before the dates, matching the create-path field order.
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      "---\ntitle: Tasks\n---\n\n- [ ] Chore 🔁 every week ➕ 2026-01-01 📅 2026-01-05 ^chore\n",
    )
  })

  it("clears a recurrence rule with null", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "tasks.md", RECURRING_NOTE)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "water-plants",
        recurrence: null,
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "Water plants",
      block_id: "water-plants",
      changes: ["recurrence: every week → (none)"],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      "---\ntitle: Tasks\n---\n\n- [ ] Water plants 📅 2026-01-05 ➕ 2026-01-01 ^water-plants\n",
    )
  })

  it("rejects a recurrence rule the plugin's grammar cannot read", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "tasks.md", RECURRING_NOTE)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "water-plants",
          recurrence: "whenever I remember",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'unrecognized recurrence rule "whenever I remember" (use the Tasks plugin\'s natural language, e.g. "every week", "every 2 weeks when done")',
      ),
    )
  })

  it("completes without spawning when the same call clears the recurrence", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "tasks.md", RECURRING_NOTE)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "water-plants",
        status: "done",
        recurrence: null,
      },
      logger,
    )

    // The spawn reads post-edit state: the rule is gone before completion.
    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "Water plants",
      block_id: "water-plants",
      changes: ["status: todo → done", "recurrence: every week → (none)"],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [x] Water plants 📅 2026-01-05 ➕ 2026-01-01 ✅ ${today()} ^water-plants\n`,
    )
  })

  it("spawns when the same call sets a recurrence and completes", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Chore 📅 2026-01-05 ^chore\n",
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "chore",
        status: "done",
        recurrence: "every week",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 6,
      description: "Chore",
      block_id: "chore",
      next_occurrence: { line: 5, description: "Chore", due: "2026-01-12" },
      changes: [
        "status: todo → done",
        "recurrence: (none) → every week",
        "next_occurrence: (none) → line 5",
      ],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Chore 🔁 every week 📅 2026-01-12\n- [x] Chore 🔁 every week 📅 2026-01-05 ✅ ${today()} ^chore\n`,
    )
  })

  it("creates a task with a recurrence rule in canonical field order", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Existing ➕ 2026-01-01\n",
    )

    const result = await taskMutations.createTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        description: "Weekly chore",
        blockId: "weekly-chore",
        recurrence: "every week",
        due: "2026-01-05",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 7,
      description: "Weekly chore",
      block_id: "weekly-chore",
      changes: [
        `created: (none) → ${today()}`,
        "recurrence: (none) → every week",
        "due: (none) → 2026-01-05",
      ],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Existing ➕ 2026-01-01\n\n- [ ] Weekly chore 🔁 every week ➕ ${today()} 📅 2026-01-05 ^weekly-chore\n`,
    )
  })

  it("creates a task with on_completion in canonical field order", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Existing ➕ 2026-01-01\n",
    )

    const result = await taskMutations.createTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        description: "Auto-clean task",
        blockId: "auto-clean",
        recurrence: "every week",
        onCompletion: "delete",
        due: "2026-01-05",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 7,
      description: "Auto-clean task",
      block_id: "auto-clean",
      changes: [
        `created: (none) → ${today()}`,
        "recurrence: (none) → every week",
        "on_completion: (none) → delete",
        "due: (none) → 2026-01-05",
      ],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Existing ➕ 2026-01-01\n\n- [ ] Auto-clean task 🔁 every week 🏁 delete ➕ ${today()} 📅 2026-01-05 ^auto-clean\n`,
    )
  })

  it("rejects an unreadable recurrence rule at creation", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Existing ➕ 2026-01-01\n",
    )

    await expect(
      taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "Bad rule",
          blockId: "bad-rule",
          recurrence: "sometimes",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'unrecognized recurrence rule "sometimes" (use the Tasks plugin\'s natural language, e.g. "every week", "every 2 weeks when done")',
      ),
    )
  })

  it("bases the recurrence on the next-priority date when the due date is calendar-invalid", async () => {
    const vault = await createVault()
    // Parse-layer divergence from the plugin, pinned deliberately: our
    // parser nulls a calendar-invalid date at read time, so the recurrence
    // falls through to the scheduled date; the plugin would drop the
    // recurrence entirely when its highest-priority date is invalid.
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Odd dates 🔁 every week 📅 2026-02-30 ⏳ 2026-01-05 ^odd-dates\n",
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "odd-dates",
        status: "done",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 6,
      description: "Odd dates",
      block_id: "odd-dates",
      next_occurrence: { line: 5, description: "Odd dates", scheduled: "2026-01-12" },
      changes: ["status: todo → done", "next_occurrence: (none) → line 5"],
    })
    const content = await readTestNote(vault, "tasks.md")
    expect(content).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Odd dates 🔁 every week ⏳ 2026-01-12\n- [x] Odd dates 🔁 every week 📅 2026-02-30 ⏳ 2026-01-05 ✅ ${today()} ^odd-dates\n`,
    )
  })
})

describe("naming the next occurrence's block id", () => {
  it("writes the named id on a next occurrence spawned above the completed task", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "tasks.md", RECURRING_NOTE)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "water-plants",
        status: "done",
        nextBlockId: "water-plants-2",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 6,
      description: "Water plants",
      block_id: "water-plants",
      next_occurrence: {
        line: 5,
        description: "Water plants",
        block_id: "water-plants-2",
        due: "2026-01-12",
      },
      changes: ["status: todo → done", "next_occurrence: (none) → line 5"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Water plants 🔁 every week 📅 2026-01-12 ^water-plants-2\n- [x] Water plants 🔁 every week 📅 2026-01-05 ➕ 2026-01-01 ✅ ${today()} ^water-plants\n`,
    )
  })

  it("writes the named id on a next occurrence spawned below with recurrenceOnNextLine", async () => {
    const vault = await createVault()
    await writeTasksPluginConfig(vault, { recurrenceOnNextLine: true })
    await writeTestNote(vault, "tasks.md", RECURRING_NOTE)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "water-plants",
        status: "done",
        nextBlockId: "water-plants-2",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "Water plants",
      block_id: "water-plants",
      next_occurrence: {
        line: 6,
        description: "Water plants",
        block_id: "water-plants-2",
        due: "2026-01-12",
      },
      changes: ["status: todo → done", "next_occurrence: (none) → line 6"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `---\ntitle: Tasks\n---\n\n- [x] Water plants 🔁 every week 📅 2026-01-05 ➕ 2026-01-01 ✅ ${today()} ^water-plants\n- [ ] Water plants 🔁 every week 📅 2026-01-12 ^water-plants-2\n`,
    )
  })

  it("keeps the named next occurrence in the source lane while the completed card moves to Done", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "board.md",
      `---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Weekly review 🔁 every week 📅 2026-01-05 ^weekly\n- [ ] Other task ➕ 2026-07-01\n\n## Done\n\n- [x] Old ➕ 2026-06-01 ✅ 2026-06-15\n`,
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "board.md",
        blockId: "weekly",
        status: "done",
        nextBlockId: "weekly-2",
      },
      logger,
    )

    expect(result).toEqual({
      path: "board.md",
      line: 11,
      description: "Weekly review",
      block_id: "weekly",
      heading: "Done",
      next_occurrence: {
        line: 7,
        description: "Weekly review",
        block_id: "weekly-2",
        due: "2026-01-12",
      },
      changes: [
        "status: todo → done",
        "heading: Active → Done",
        "next_occurrence: (none) → line 7",
      ],
    })
    expect(await readTestNote(vault, "board.md")).toBe(
      `---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Weekly review 🔁 every week 📅 2026-01-12 ^weekly-2\n- [ ] Other task ➕ 2026-07-01\n\n## Done\n- [x] Weekly review 🔁 every week 📅 2026-01-05 ✅ ${today()} ^weekly\n\n- [x] Old ➕ 2026-06-01 ✅ 2026-06-15\n`,
    )
  })

  it("writes the named id on the next occurrence of a task deleted on completion", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      `---\ntitle: Tasks\n---\n\n## Active\n\n- [ ] Water plants 🔁 every week 🏁 delete 📅 2026-07-07 ^water\n- [ ] Other task ➕ 2026-07-01 ^other\n`,
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "water",
        status: "done",
        nextBlockId: "water-next",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 8,
      description: "Water plants",
      block_id: "water",
      heading: "Active",
      next_occurrence: {
        line: 7,
        description: "Water plants",
        block_id: "water-next",
        due: "2026-07-14",
      },
      changes: [
        "status: todo → done",
        "next_occurrence: (none) → line 7",
        "on_completion: task removed (🏁 delete)",
      ],
      on_completion_applied: "delete",
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `---\ntitle: Tasks\n---\n\n## Active\n\n- [ ] Water plants 🔁 every week 🏁 delete 📅 2026-07-14 ^water-next\n- [ ] Other task ➕ 2026-07-01 ^other\n`,
    )
  })

  it("writes the named id on a Dataview-format next occurrence", async () => {
    const vault = await createVault()
    await writeTasksPluginConfig(vault, { taskFormat: "dataview" })
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] DV habit [repeat:: every week] [due:: 2026-01-05] ^dv\n",
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "dv",
        status: "done",
        nextBlockId: "dv-2",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 6,
      description: "DV habit",
      block_id: "dv",
      next_occurrence: {
        line: 5,
        description: "DV habit",
        block_id: "dv-2",
        due: "2026-01-12",
      },
      changes: ["status: todo → done", "next_occurrence: (none) → line 5"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] DV habit [repeat:: every week] [due:: 2026-01-12] ^dv-2\n- [x] DV habit [repeat:: every week] [due:: 2026-01-05] [completion:: ${today()}] ^dv\n`,
    )
  })

  // Every refusal fires before the write, so the note keeps its exact bytes.
  it.each([
    {
      label: "a status other than done",
      note: RECURRING_NOTE,
      update: { blockId: "water-plants", status: "in_progress", nextBlockId: "next" },
      message:
        "nextBlockId was given, but this update creates no next occurrence: the update does not complete the task",
    },
    {
      label: "an edit that leaves the status as it is",
      note: RECURRING_NOTE,
      update: { blockId: "water-plants", description: "Water the ferns", nextBlockId: "next" },
      message:
        "nextBlockId was given, but this update creates no next occurrence: the update does not complete the task",
    },
    {
      label: "a task that is already done",
      note: "---\ntitle: Tasks\n---\n\n- [x] Water plants 🔁 every week 📅 2026-01-05 ✅ 2026-01-06 ^water-plants\n",
      update: { blockId: "water-plants", status: "done", nextBlockId: "next" },
      message:
        "nextBlockId was given, but this update creates no next occurrence: the task is already done",
    },
    {
      label: "a task with no recurrence rule",
      note: "---\ntitle: Tasks\n---\n\n- [ ] Plain task ➕ 2026-01-01 ^plain\n",
      update: { blockId: "plain", status: "done", nextBlockId: "next" },
      message:
        "nextBlockId was given, but this update creates no next occurrence: the task has no recurrence rule",
    },
    {
      label: "an unreadable recurrence rule",
      note: "---\ntitle: Tasks\n---\n\n- [ ] Fuzzy habit 🔁 whenever 📅 2026-01-05 ^fuzzy\n",
      update: { blockId: "fuzzy", status: "done", nextBlockId: "next" },
      message:
        'nextBlockId was given, but this update creates no next occurrence: its recurrence rule "whenever" is not a rule the Tasks plugin recognizes',
    },
    {
      label: "a finite rule with no occurrences left",
      note: "---\ntitle: Tasks\n---\n\n- [ ] One-shot 🔁 every day for 1 times 📅 2026-01-05 ^one-shot\n",
      update: { blockId: "one-shot", status: "done", nextBlockId: "next" },
      message:
        'nextBlockId was given, but this update creates no next occurrence: its recurrence rule "every day for 1 times" produced no next occurrence',
    },
    {
      label: "an id another line holds",
      note: `${RECURRING_NOTE}- [ ] Other task ^taken\n`,
      update: { blockId: "water-plants", status: "done", nextBlockId: "taken" },
      message: 'blockId "taken" already exists in this note',
    },
    {
      label: "the completed task's own id",
      note: RECURRING_NOTE,
      update: { blockId: "water-plants", status: "done", nextBlockId: "water-plants" },
      message: 'blockId "water-plants" already exists in this note',
    },
    {
      label: "an id the same call removes with assignBlockId",
      note: RECURRING_NOTE,
      update: {
        blockId: "water-plants",
        status: "done",
        assignBlockId: "water-plants-old",
        nextBlockId: "water-plants",
      },
      message: 'blockId "water-plants" already exists in this note',
    },
    {
      label: "the id of a task deleted on completion",
      note: "---\ntitle: Tasks\n---\n\n- [ ] Water plants 🔁 every week 🏁 delete 📅 2026-07-07 ^water\n",
      update: { blockId: "water", status: "done", nextBlockId: "water" },
      message: 'blockId "water" already exists in this note',
    },
    {
      label: "the same call's assignBlockId",
      note: RECURRING_NOTE,
      update: {
        blockId: "water-plants",
        status: "done",
        assignBlockId: "fresh-id",
        nextBlockId: "fresh-id",
      },
      message: 'blockId "fresh-id" already exists in this note',
    },
    {
      label: "an id with invalid characters",
      note: RECURRING_NOTE,
      update: { blockId: "water-plants", status: "done", nextBlockId: "bad id" },
      message: 'blockId "bad id" contains invalid characters (allowed: letters, digits, hyphens)',
    },
    {
      label: "an empty id",
      note: RECURRING_NOTE,
      update: { blockId: "water-plants", status: "done", nextBlockId: "" },
      message: 'blockId "" contains invalid characters (allowed: letters, digits, hyphens)',
    },
    {
      label: "an indented line on a Kanban board",
      note: "---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Card ^card\n  - [ ] Water 🔁 every week 📅 2026-01-05\n",
      update: { line: 8, status: "done", nextBlockId: "next" },
      message:
        "nextBlockId is not allowed on an indented line on a Kanban board — the Kanban plugin copies an indented line's block ID onto its card when it saves the board",
    },
  ] as const)(
    "refuses nextBlockId for $label and leaves the note unchanged",
    async ({ note, update, message }) => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", note)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            ...update,
          },
          logger,
        ),
      ).rejects.toThrow(new Error(message))
      expect(await readTestNote(vault, "tasks.md")).toBe(note)
    },
  )
})

describe("round-trip advisories", () => {
  describe("createTask", () => {
    it("writes the line verbatim and reports the recurrence consumption when the description ends in a parseable recurrence", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "check 🔁 every week with the team",
          blockId: "check-in",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 9,
        description: "check 🔁 every week with the team",
        block_id: "check-in",
        changes: [`created: (none) → ${today()}`],
        advisories: [
          'description: the line was written as submitted, but the stored description parses back as "check" — the trailing "🔁 every week with the team" was read as task metadata',
          'recurrence: the stored line parses back "every week with the team" although nothing set it — description text was read as this field',
        ],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n\n- [ ] check 🔁 every week with the team ➕ ${today()} ^check-in\n`,
      )
    })

    it("omits advisories entirely for a clean description", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "Plain task with no signifiers",
          blockId: "plain",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 9,
        description: "Plain task with no signifiers",
        block_id: "plain",
        changes: [`created: (none) → ${today()}`],
      })
    })

    it("reports a Dataview inline field consuming the description tail under dataview format", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "check [repeat:: every week]",
          blockId: "dv-check",
          format: "dataview",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 9,
        description: "check [repeat:: every week]",
        block_id: "dv-check",
        changes: [`created: (none) → ${today()}`],
        advisories: [
          'description: the line was written as submitted, but the stored description parses back as "check" — the trailing "[repeat:: every week]" was read as task metadata',
          'recurrence: the stored line parses back "every week" although nothing set it — description text was read as this field',
        ],
      })
    })

    it("says the stored description parses back empty when the whole submitted text is consumed", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "🔁 every day",
          blockId: "all-meta",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 9,
        description: "🔁 every day",
        block_id: "all-meta",
        changes: [`created: (none) → ${today()}`],
        advisories: [
          'description: the line was written as submitted, but the stored description parses back empty — the trailing "🔁 every day" was read as task metadata',
          'recurrence: the stored line parses back "every day" although nothing set it — description text was read as this field',
        ],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n\n- [ ] 🔁 every day ➕ ${today()} ^all-meta\n`,
      )
    })

    it("omits recurrence advisory when the recurrence param is set on create", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "Water plants",
          blockId: "water",
          recurrence: "every week",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 9,
        description: "Water plants",
        block_id: "water",
        changes: [`created: (none) → ${today()}`, "recurrence: (none) → every week"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [ ] Walk the dog ➕ 2026-07-02 ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n\n- [ ] Water plants 🔁 every week ➕ ${today()} ^water\n`,
      )
    })

    it("reports no advisory when every field is set on create", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", "## Active\n- [ ] First ^first\n")

      const result = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "Water plants",
          blockId: "water",
          heading: "Active",
          priority: "high",
          recurrence: "every week",
          onCompletion: "keep",
          start: "2026-05-13",
          scheduled: "2026-05-14",
          due: "2026-05-15",
          taskId: "water-1",
          dependsOn: ["dep-a", "dep-b"],
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 3,
        description: "Water plants",
        block_id: "water",
        heading: "Active",
        changes: [
          `created: (none) → ${today()}`,
          "priority: (none) → high",
          "recurrence: (none) → every week",
          "on_completion: (none) → keep",
          "due: (none) → 2026-05-15",
          "scheduled: (none) → 2026-05-14",
          "start: (none) → 2026-05-13",
          "task_id: (none) → water-1",
          "depends_on: (none) → dep-a,dep-b",
        ],
      })
      expect(await readTestNote(vault, "tasks.md")).toBe(
        `## Active\n- [ ] First ^first\n- [ ] Water plants ⏫ 🔁 every week 🏁 keep ➕ ${today()} 🛫 2026-05-13 ⏳ 2026-05-14 📅 2026-05-15 🆔 water-1 ⛔ dep-a,dep-b ^water\n`,
      )
    })

    it("names the subtask whose text truncates and stays silent on clean subtasks", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "Ship the feature",
          blockId: "ship",
          subtasks: ["Design", "check 🔁 every week"],
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 9,
        description: "Ship the feature",
        block_id: "ship",
        subtasks: [
          { line: 10, description: "Design" },
          { line: 11, description: "check 🔁 every week" },
        ],
        changes: [`created: (none) → ${today()}`, "subtasks: 0 → 2"],
        advisories: [
          'subtask "check 🔁 every week": written as submitted, but its stored text parses back as "check" — the trailing "🔁 every week" was read as task metadata',
        ],
      })
    })
  })

  describe("updateTask", () => {
    it("serializes exactly one depends_on field, preserves the prose, and reports the parse-back divergence", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Old desc ➕ 2026-09-01 ⛔ old-dep ^my-task\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "my-task",
          description: "Fix ⛔ prose",
          dependsOn: ["real-dep"],
        },
        logger,
      )

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Fix ⛔ prose ➕ 2026-09-01 ⛔ real-dep ^my-task\n",
      )
      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Fix",
        block_id: "my-task",
        changes: ["depends_on: old-dep → real-dep", "description: Old desc → Fix"],
        advisories: [
          'description: the line was written as submitted, but the stored description parses back as "Fix" — the trailing "⛔ prose" was read as task metadata',
          'depends_on: submitted "real-dep" but the stored line parses back "prose"',
        ],
      })
    })

    it("serializes exactly one task_id field when the new description contains an id signifier", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Old ➕ 2026-09-01 🆔 old-id ^t1\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "t1",
          description: "Fix 🆔 prose",
          taskId: "new-id",
        },
        logger,
      )

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Fix 🆔 prose ➕ 2026-09-01 🆔 new-id ^t1\n",
      )
      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Fix",
        block_id: "t1",
        changes: ["task_id: old-id → new-id", "description: Old → Fix"],
        advisories: [
          'description: the line was written as submitted, but the stored description parses back as "Fix" — the trailing "🆔 prose" was read as task metadata',
          'task_id: submitted "new-id" but the stored line parses back "prose"',
        ],
      })
    })

    it("serializes exactly one due-date field when the new description contains a date signifier", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Old ➕ 2026-09-01 📅 2026-09-15 ^t2\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "t2",
          description: "Fix 📅 2026-12-31",
          due: "2026-10-01",
        },
        logger,
      )

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Fix 📅 2026-12-31 ➕ 2026-09-01 📅 2026-10-01 ^t2\n",
      )
      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Fix",
        block_id: "t2",
        changes: ["due: 2026-09-15 → 2026-10-01", "description: Old → Fix"],
        advisories: [
          'description: the line was written as submitted, but the stored description parses back as "Fix" — the trailing "📅 2026-12-31" was read as task metadata',
          'due: submitted "2026-10-01" but the stored line parses back "2026-12-31"',
        ],
      })
    })

    it("omits advisories when a clean description update leaves a pre-existing recurrence in place", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Water plants 🔁 every day ➕ 2026-01-01 ^water\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "water",
          description: "Water all plants",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Water all plants",
        block_id: "water",
        changes: ["description: Water plants → Water all plants"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Water all plants 🔁 every day ➕ 2026-01-01 ^water\n",
      )
    })

    it("reports a prior-sourced advisory when a description signifier overwrites a pre-existing field", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Old ➕ 2026-09-01 📅 2026-01-01 ^t1\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "t1",
          description: "Fix 📅 2026-12-31",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Fix",
        block_id: "t1",
        changes: ["description: Old → Fix"],
        advisories: [
          'description: the line was written as submitted, but the stored description parses back as "Fix" — the trailing "📅 2026-12-31" was read as task metadata',
          'due: previously "2026-01-01", but the stored line now parses back "2026-12-31" — this call\'s edits changed what the line parses as this field',
        ],
      })
    })

    it("omits advisories when clearing the last metadata field migrates a trailing tag into the description slot", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Deploy 📅 2026-09-01 #project ^deploy\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "deploy",
          due: null,
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Deploy #project",
        block_id: "deploy",
        changes: ["due: 2026-09-01 → (none)"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe("---\ntitle: Tasks\n---\n\n- [ ] Deploy #project ^deploy\n")
    })

    it("replaces the real dependency field, not a description signifier the parser read as metadata", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Fix ⛔ prose ➕ 2026-09-01 ⛔ old-dep ^t1\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "t1",
          dependsOn: ["new-dep"],
        },
        logger,
      )

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Fix ⛔ prose ➕ 2026-09-01 ⛔ new-dep ^t1\n",
      )
      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Fix",
        block_id: "t1",
        changes: ["depends_on: prose → new-dep"],
        advisories: ['depends_on: submitted "new-dep" but the stored line parses back "prose"'],
      })
    })

    it("restamps the real completion date, not a description date the parser read as metadata, and restamps stably", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Finish ✅ 2026-05-05 ➕ 2026-07-01 ^fin\n",
      )

      await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "fin",
          status: "done",
        },
        logger,
      )
      const contentAfterFirstStamp = await readTestNote(vault, "tasks.md")
      expect(contentAfterFirstStamp).toBe(
        `---\ntitle: Tasks\n---\n\n- [x] Finish ➕ 2026-07-01 ✅ ${today()} ^fin\n`,
      )

      const secondResult = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "fin",
          status: "done",
        },
        logger,
      )
      const contentAfterSecondStamp = await readTestNote(vault, "tasks.md")
      expect(contentAfterSecondStamp).toBe(contentAfterFirstStamp)
      expect(secondResult).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Finish",
        block_id: "fin",
        changes: ["status: done → done"],
      })
    })

    it("deduplicates a tag that appears in both the submitted description and the metadata tail", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Fix bug 📅 2026-01-01 #urgent ^x\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "x",
          description: "Fix bug #urgent",
        },
        logger,
      )

      // The parser counts a trailing tag as description, so #urgent is already
      // in the before-value. The after-value comes from the written line,
      // which holds one copy of it.
      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Fix bug #urgent",
        block_id: "x",
        changes: ["description: Fix bug #urgent → Fix bug #urgent"],
        advisories: [
          'tag: "#urgent" appeared in both the description and the metadata tail — deduplicated to one copy',
        ],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe("---\ntitle: Tasks\n---\n\n- [ ] Fix bug #urgent 📅 2026-01-01 ^x\n")
    })

    it("deduplicates multiple trailing tags that all match the metadata tail", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Fix bug 📅 2026-01-01 #urgent #review ^x\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "x",
          description: "Fix bug #urgent #review",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Fix bug #urgent #review",
        block_id: "x",
        changes: ["description: Fix bug #urgent #review → Fix bug #urgent #review"],
        advisories: [
          'tag: "#urgent" appeared in both the description and the metadata tail — deduplicated to one copy',
          'tag: "#review" appeared in both the description and the metadata tail — deduplicated to one copy',
        ],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Fix bug #urgent #review 📅 2026-01-01 ^x\n",
      )
    })

    it("preserves non-overlapping tags in both positions", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Fix bug 📅 2026-01-01 #review ^x\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "x",
          description: "Fix bug #urgent",
        },
        logger,
      )

      // #urgent is in the description only, #review is in the metadata tail
      // only — neither is duplicated, no dedup advisory fires.
      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Fix bug #urgent #review",
        block_id: "x",
        changes: ["description: Fix bug #review → Fix bug #urgent #review"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Fix bug #urgent 📅 2026-01-01 #review ^x\n",
      )
    })

    it("fires no dedup advisory when the description has no trailing tags", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Fix bug 📅 2026-01-01 #urgent ^x\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "x",
          description: "Fix crash",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Fix crash #urgent",
        block_id: "x",
        changes: ["description: Fix bug #urgent → Fix crash #urgent"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe("---\ntitle: Tasks\n---\n\n- [ ] Fix crash 📅 2026-01-01 #urgent ^x\n")
    })

    it("preserves a description date signifier through a combined status change and reports both divergences", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Old ➕ 2026-07-01 ^t\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "t",
          description: "Finish ✅ 2026-05-05",
          status: "done",
        },
        logger,
      )

      // The caller's prose date stays on the line (never auto-corrected);
      // the parse-back hijack it causes is reported, never silent.
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [x] Finish ✅ 2026-05-05 ➕ 2026-07-01 ✅ ${today()} ^t\n`,
      )
      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Finish",
        block_id: "t",
        changes: ["status: todo → done", "description: Old → Finish"],
        advisories: [
          'description: the line was written as submitted, but the stored description parses back as "Finish" — the trailing "✅ 2026-05-05" was read as task metadata',
          `done: submitted "${today()}" but the stored line parses back "2026-05-05"`,
        ],
      })
    })

    it("preserves a description cancelled-date signifier through a combined status change and reports both divergences", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Old ➕ 2026-07-01 ^t\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "t",
          description: "Archive ❌ 2026-05-04",
          status: "cancelled",
        },
        logger,
      )

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [-] Archive ❌ 2026-05-04 ➕ 2026-07-01 ❌ ${today()} ^t\n`,
      )
      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Archive",
        block_id: "t",
        changes: ["status: todo → cancelled", "description: Old → Archive"],
        advisories: [
          'description: the line was written as submitted, but the stored description parses back as "Archive" — the trailing "❌ 2026-05-04" was read as task metadata',
          `cancelled: submitted "${today()}" but the stored line parses back "2026-05-04"`,
        ],
      })
    })

    it("omits recurrence advisory when recurrence is set via the param", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Water plants ➕ 2026-01-01 ^water\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "water",
          recurrence: "every week",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Water plants",
        block_id: "water",
        changes: ["recurrence: (none) → every week"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        "---\ntitle: Tasks\n---\n\n- [ ] Water plants 🔁 every week ➕ 2026-01-01 ^water\n",
      )
    })

    it("omits recurrence advisory when recurrence is cleared via the param", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        "---\ntitle: Tasks\n---\n\n- [ ] Water plants 🔁 every week ➕ 2026-01-01 ^water\n",
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "water",
          recurrence: null,
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Water plants",
        block_id: "water",
        changes: ["recurrence: every week → (none)"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe("---\ntitle: Tasks\n---\n\n- [ ] Water plants ➕ 2026-01-01 ^water\n")
    })

    it("names a truncating add_subtasks item in the advisories", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "walk-dog",
          addSubtasks: ["check 🔁 every week"],
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 6,
        description: "Walk the dog",
        block_id: "walk-dog",
        subtasks: [{ line: 7, description: "check 🔁 every week" }],
        changes: ["subtasks: 0 → 1"],
        advisories: [
          'subtask "check 🔁 every week": written as submitted, but its stored text parses back as "check" — the trailing "🔁 every week" was read as task metadata',
        ],
      })
    })
  })

  describe("on_completion settable", () => {
    const SETTABLE_NOTE = `---
title: Tasks
---

## Active

- [ ] Plain task ➕ 2026-07-01 ^plain-task
- [ ] Has delete 🏁 delete ➕ 2026-07-02 ^has-delete
- [ ] Has keep 🏁 keep ➕ 2026-07-03 ^has-keep
`

    it("sets on_completion on a task that has none", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SETTABLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "plain-task",
          onCompletion: "delete",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 7,
        description: "Plain task",
        block_id: "plain-task",
        heading: "Active",
        changes: ["on_completion: (none) → delete"],
      })
      expect(await readTestNote(vault, "tasks.md")).toBe(`---
title: Tasks
---

## Active

- [ ] Plain task 🏁 delete ➕ 2026-07-01 ^plain-task
- [ ] Has delete 🏁 delete ➕ 2026-07-02 ^has-delete
- [ ] Has keep 🏁 keep ➕ 2026-07-03 ^has-keep
`)
    })

    it("clears on_completion from a task", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SETTABLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "has-delete",
          onCompletion: null,
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 8,
        description: "Has delete",
        block_id: "has-delete",
        heading: "Active",
        changes: ["on_completion: delete → (none)"],
      })
      expect(await readTestNote(vault, "tasks.md")).toBe(`---
title: Tasks
---

## Active

- [ ] Plain task ➕ 2026-07-01 ^plain-task
- [ ] Has delete ➕ 2026-07-02 ^has-delete
- [ ] Has keep 🏁 keep ➕ 2026-07-03 ^has-keep
`)
    })

    it("changes on_completion from delete to keep", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SETTABLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "has-delete",
          onCompletion: "keep",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 8,
        description: "Has delete",
        block_id: "has-delete",
        heading: "Active",
        changes: ["on_completion: delete → keep"],
      })
      expect(await readTestNote(vault, "tasks.md")).toBe(`---
title: Tasks
---

## Active

- [ ] Plain task ➕ 2026-07-01 ^plain-task
- [ ] Has delete 🏁 keep ➕ 2026-07-02 ^has-delete
- [ ] Has keep 🏁 keep ➕ 2026-07-03 ^has-keep
`)
    })

    it("same-call set delete + done deletes the task", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SETTABLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "plain-task",
          onCompletion: "delete",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 7,
        description: "Plain task",
        block_id: "plain-task",
        heading: "Active",
        changes: [
          "status: todo → done",
          "on_completion: (none) → delete",
          "on_completion: task removed (🏁 delete)",
        ],
        on_completion_applied: "delete",
      })
      expect(await readTestNote(vault, "tasks.md")).toBe(`---
title: Tasks
---

## Active

- [ ] Has delete 🏁 delete ➕ 2026-07-02 ^has-delete
- [ ] Has keep 🏁 keep ➕ 2026-07-03 ^has-keep
`)
    })

    it("same-call set keep + done on a delete task does not delete", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SETTABLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "has-delete",
          onCompletion: "keep",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 8,
        description: "Has delete",
        block_id: "has-delete",
        heading: "Active",
        changes: ["status: todo → done", "on_completion: delete → keep"],
      })
      expect(await readTestNote(vault, "tasks.md")).toBe(`---
title: Tasks
---

## Active

- [ ] Plain task ➕ 2026-07-01 ^plain-task
- [x] Has delete 🏁 keep ➕ 2026-07-02 ✅ ${today()} ^has-delete
- [ ] Has keep 🏁 keep ➕ 2026-07-03 ^has-keep
`)
    })

    it("same-call clear + done on a delete task does not delete", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", SETTABLE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "has-delete",
          onCompletion: null,
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 8,
        description: "Has delete",
        block_id: "has-delete",
        heading: "Active",
        changes: ["status: todo → done", "on_completion: delete → (none)"],
      })
      expect(await readTestNote(vault, "tasks.md")).toBe(`---
title: Tasks
---

## Active

- [ ] Plain task ➕ 2026-07-01 ^plain-task
- [x] Has delete ➕ 2026-07-02 ✅ ${today()} ^has-delete
- [ ] Has keep 🏁 keep ➕ 2026-07-03 ^has-keep
`)
    })
  })

  describe("onCompletion delete", () => {
    const ON_COMPLETION_NOTE = `---
title: Tasks
---

## Active

- [ ] Keep this task ➕ 2026-07-01 ^keep-task
- [ ] Delete on done 🏁 delete ➕ 2026-07-02 ^delete-task
- [ ] Keep explicitly 🏁 keep ➕ 2026-07-03 ^keep-explicit
- [ ] No completion field ➕ 2026-07-04 ^no-field

## Done

- [x] Already done 🏁 delete ➕ 2026-06-01 ✅ 2026-06-10 ^already-done
`

    const ON_COMPLETION_WITH_CHILDREN = `---
title: Tasks
---

## Active

- [ ] Parent with children 🏁 delete ➕ 2026-07-01 ^parent-delete
  - [ ] Child one
  - [ ] Child two
  - [x] Child three
- [ ] Next task ➕ 2026-07-02 ^next-task
`

    const ON_COMPLETION_SUBTASK = `---
title: Tasks
---

## Active

- [ ] Parent task ➕ 2026-07-01 ^parent
  - [ ] Sub-task with delete 🏁 delete ^sub-delete
  - [ ] Another sub-task ^sub-keep
`

    it("removes the task line when completing a task with 🏁 delete", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", ON_COMPLETION_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "delete-task",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 8,
        description: "Delete on done",
        block_id: "delete-task",
        heading: "Active",
        changes: ["status: todo → done", "on_completion: task removed (🏁 delete)"],
        on_completion_applied: "delete",
      })

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(`---
title: Tasks
---

## Active

- [ ] Keep this task ➕ 2026-07-01 ^keep-task
- [ ] Keep explicitly 🏁 keep ➕ 2026-07-03 ^keep-explicit
- [ ] No completion field ➕ 2026-07-04 ^no-field

## Done

- [x] Already done 🏁 delete ➕ 2026-06-01 ✅ 2026-06-10 ^already-done
`)
    })

    it("keeps the task line when completing a task with 🏁 keep", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", ON_COMPLETION_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "keep-explicit",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 9,
        description: "Keep explicitly",
        block_id: "keep-explicit",
        heading: "Active",
        changes: ["status: todo → done"],
      })

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(`---
title: Tasks
---

## Active

- [ ] Keep this task ➕ 2026-07-01 ^keep-task
- [ ] Delete on done 🏁 delete ➕ 2026-07-02 ^delete-task
- [x] Keep explicitly 🏁 keep ➕ 2026-07-03 ✅ ${today()} ^keep-explicit
- [ ] No completion field ➕ 2026-07-04 ^no-field

## Done

- [x] Already done 🏁 delete ➕ 2026-06-01 ✅ 2026-06-10 ^already-done
`)
    })

    it("keeps the task line when completing a task with no onCompletion field", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", ON_COMPLETION_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "no-field",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 10,
        description: "No completion field",
        block_id: "no-field",
        heading: "Active",
        changes: ["status: todo → done"],
      })

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(`---
title: Tasks
---

## Active

- [ ] Keep this task ➕ 2026-07-01 ^keep-task
- [ ] Delete on done 🏁 delete ➕ 2026-07-02 ^delete-task
- [ ] Keep explicitly 🏁 keep ➕ 2026-07-03 ^keep-explicit
- [x] No completion field ➕ 2026-07-04 ✅ ${today()} ^no-field

## Done

- [x] Already done 🏁 delete ➕ 2026-06-01 ✅ 2026-06-10 ^already-done
`)
    })

    it("does not delete when transitioning to in_progress on a 🏁 delete task", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", ON_COMPLETION_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "delete-task",
          status: "in_progress",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 8,
        description: "Delete on done",
        block_id: "delete-task",
        heading: "Active",
        changes: ["status: todo → in_progress"],
      })

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(`---
title: Tasks
---

## Active

- [ ] Keep this task ➕ 2026-07-01 ^keep-task
- [/] Delete on done 🏁 delete ➕ 2026-07-02 ^delete-task
- [ ] Keep explicitly 🏁 keep ➕ 2026-07-03 ^keep-explicit
- [ ] No completion field ➕ 2026-07-04 ^no-field

## Done

- [x] Already done 🏁 delete ➕ 2026-06-01 ✅ 2026-06-10 ^already-done
`)
    })

    it("does not delete when setting done on an already-done task with 🏁 delete", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", ON_COMPLETION_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "already-done",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 14,
        description: "Already done",
        block_id: "already-done",
        heading: "Done",
        changes: ["status: done → done"],
      })

      // updateTaskLineStatus re-stamps the done date to today even on an
      // already-done task — the transition guard prevents deletion, but the
      // status edit still runs.
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(`---
title: Tasks
---

## Active

- [ ] Keep this task ➕ 2026-07-01 ^keep-task
- [ ] Delete on done 🏁 delete ➕ 2026-07-02 ^delete-task
- [ ] Keep explicitly 🏁 keep ➕ 2026-07-03 ^keep-explicit
- [ ] No completion field ➕ 2026-07-04 ^no-field

## Done

- [x] Already done 🏁 delete ➕ 2026-06-01 ✅ ${today()} ^already-done
`)
    })

    it("removes the task and its children when completing a 🏁 delete task with subtasks", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", ON_COMPLETION_WITH_CHILDREN)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "parent-delete",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 7,
        description: "Parent with children",
        block_id: "parent-delete",
        heading: "Active",
        changes: ["status: todo → done", "on_completion: task and 3 children removed (🏁 delete)"],
        on_completion_applied: "delete",
      })

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(`---
title: Tasks
---

## Active

- [ ] Next task ➕ 2026-07-02 ^next-task
`)
    })

    it("removes a sub-task when completing it with 🏁 delete", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", ON_COMPLETION_SUBTASK)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "sub-delete",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 8,
        description: "Sub-task with delete",
        block_id: "sub-delete",
        heading: "Active",
        changes: ["status: todo → done", "on_completion: task removed (🏁 delete)"],
        on_completion_applied: "delete",
      })

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(`---
title: Tasks
---

## Active

- [ ] Parent task ➕ 2026-07-01 ^parent
  - [ ] Another sub-task ^sub-keep
`)
    })

    it("does not delete when cancelling a task with 🏁 delete", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", ON_COMPLETION_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "delete-task",
          status: "cancelled",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 8,
        description: "Delete on done",
        block_id: "delete-task",
        heading: "Active",
        changes: ["status: todo → cancelled"],
      })

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(`---
title: Tasks
---

## Active

- [ ] Keep this task ➕ 2026-07-01 ^keep-task
- [-] Delete on done 🏁 delete ➕ 2026-07-02 ❌ ${today()} ^delete-task
- [ ] Keep explicitly 🏁 keep ➕ 2026-07-03 ^keep-explicit
- [ ] No completion field ➕ 2026-07-04 ^no-field

## Done

- [x] Already done 🏁 delete ➕ 2026-06-01 ✅ 2026-06-10 ^already-done
`)
    })

    it("uses singular 'child' in the changes message when removing 1 child", async () => {
      const ONE_CHILD_NOTE = `---
title: Tasks
---

## Active

- [ ] Parent one child 🏁 delete ➕ 2026-07-01 ^one-child
  - [ ] Only child
- [ ] Next task ➕ 2026-07-02 ^next-task
`
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", ONE_CHILD_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "one-child",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 7,
        description: "Parent one child",
        block_id: "one-child",
        heading: "Active",
        changes: ["status: todo → done", "on_completion: task and 1 child removed (🏁 delete)"],
        on_completion_applied: "delete",
      })

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(`---
title: Tasks
---

## Active

- [ ] Next task ➕ 2026-07-02 ^next-task
`)
    })

    it("spawns the next occurrence then deletes the completed line for a recurring task with 🏁 delete", async () => {
      const RECURRING_DELETE_NOTE = `---
title: Tasks
---

## Active

- [ ] Water plants 🔁 every week 🏁 delete 📅 2026-07-07 ^water
- [ ] Other task ➕ 2026-07-01 ^other
`
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", RECURRING_DELETE_NOTE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "water",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 8,
        description: "Water plants",
        block_id: "water",
        heading: "Active",
        next_occurrence: {
          line: 7,
          description: "Water plants",
          due: "2026-07-14",
        },
        changes: [
          "status: todo → done",
          "next_occurrence: (none) → line 7",
          "on_completion: task removed (🏁 delete)",
        ],
        on_completion_applied: "delete",
      })

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(`---
title: Tasks
---

## Active

- [ ] Water plants 🔁 every week 🏁 delete 📅 2026-07-14
- [ ] Other task ➕ 2026-07-01 ^other
`)
    })

    it("spawns then deletes a recurring task with children — spawn survives, children removed", async () => {
      const RECURRING_DELETE_CHILDREN = `---
title: Tasks
---

## Active

- [ ] Weekly review 🔁 every week 🏁 delete 📅 2026-07-07 ^review
  - [ ] Check email
  - [ ] Update board
- [ ] Other task ➕ 2026-07-01 ^other
`
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", RECURRING_DELETE_CHILDREN)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "review",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 8,
        description: "Weekly review",
        block_id: "review",
        heading: "Active",
        next_occurrence: {
          line: 7,
          description: "Weekly review",
          due: "2026-07-14",
        },
        changes: [
          "status: todo → done",
          "next_occurrence: (none) → line 7",
          "on_completion: task and 2 children removed (🏁 delete)",
        ],
        on_completion_applied: "delete",
      })

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(`---
title: Tasks
---

## Active

- [ ] Weekly review 🔁 every week 🏁 delete 📅 2026-07-14
- [ ] Other task ➕ 2026-07-01 ^other
`)
    })

    it("spawns below then deletes the completed line with recurrenceOnNextLine", async () => {
      const RECURRING_DELETE_NEXT_LINE = `---
title: Tasks
---

## Active

- [ ] Water plants 🔁 every week 🏁 delete 📅 2026-07-07 ^water
- [ ] Other task ➕ 2026-07-01 ^other
`
      const vault = await createVault()
      await writeTasksPluginConfig(vault, { recurrenceOnNextLine: true })
      await writeTestNote(vault, "tasks.md", RECURRING_DELETE_NEXT_LINE)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "water",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 7,
        description: "Water plants",
        block_id: "water",
        heading: "Active",
        next_occurrence: {
          line: 7,
          description: "Water plants",
          due: "2026-07-14",
        },
        changes: [
          "status: todo → done",
          "next_occurrence: (none) → line 7",
          "on_completion: task removed (🏁 delete)",
        ],
        on_completion_applied: "delete",
      })

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(`---
title: Tasks
---

## Active

- [ ] Water plants 🔁 every week 🏁 delete 📅 2026-07-14
- [ ] Other task ➕ 2026-07-01 ^other
`)
    })

    it("spawns below then deletes the completed line with recurrenceOnNextLine — children transfer to spawn", async () => {
      const RECURRING_DELETE_NEXT_LINE_CHILDREN = `---
title: Tasks
---

## Active

- [ ] Weekly review 🔁 every week 🏁 delete 📅 2026-07-07 ^review
  - [ ] Check email
  - [ ] Update board
- [ ] Other task ➕ 2026-07-01 ^other
`
      const vault = await createVault()
      await writeTasksPluginConfig(vault, { recurrenceOnNextLine: true })
      await writeTestNote(vault, "tasks.md", RECURRING_DELETE_NEXT_LINE_CHILDREN)

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "review",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 7,
        description: "Weekly review",
        block_id: "review",
        heading: "Active",
        next_occurrence: {
          line: 7,
          description: "Weekly review",
          due: "2026-07-14",
        },
        changes: [
          "status: todo → done",
          "next_occurrence: (none) → line 7",
          "on_completion: task removed (🏁 delete)",
        ],
        on_completion_applied: "delete",
      })

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(`---
title: Tasks
---

## Active

- [ ] Weekly review 🔁 every week 🏁 delete 📅 2026-07-14
  - [ ] Check email
  - [ ] Update board
- [ ] Other task ➕ 2026-07-01 ^other
`)
    })

    it("does not delete when the task's custom checkbox char is DONE-typed in the status registry", async () => {
      const vault = await createVault()
      // The plugin file has no "D" typing; the supplied registry decides.
      await writeTasksPluginConfig(vault, {})
      await writeTestNote(
        vault,
        "tasks.md",
        `---
title: Tasks
---

## Active

- [D] Deploy and clean up 🏁 delete ➕ 2026-07-01 ^deploy-cleanup
- [ ] Other task ➕ 2026-07-02 ^other
`,
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEPLOYED_DONE_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "deploy-cleanup",
          status: "done",
        },
        logger,
      )

      // The plugin treats "D" as already done via the status registry —
      // the statusRegistry guard prevents deletion.
      expect(result).toEqual({
        path: "tasks.md",
        line: 7,
        description: "Deploy and clean up",
        block_id: "deploy-cleanup",
        heading: "Active",
        changes: ["status: done → done"],
      })

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(`---
title: Tasks
---

## Active

- [x] Deploy and clean up 🏁 delete ➕ 2026-07-01 ✅ ${today()} ^deploy-cleanup
- [ ] Other task ➕ 2026-07-02 ^other
`)
    })

    it("returns the recurrence advisory when a delete task's rule is unreadable", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n## Active\n\n- [ ] Fuzzy habit 🔁 whenever 🏁 delete 📅 2026-01-05 ^fuzzy\n- [ ] Other task ➕ 2026-07-02 ^other\n`,
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "fuzzy",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 7,
        description: "Fuzzy habit",
        block_id: "fuzzy",
        heading: "Active",
        changes: ["status: todo → done", "on_completion: task removed (🏁 delete)"],
        advisories: [
          'The task was completed, but its recurrence rule "whenever" is not a rule the Tasks plugin recognizes, so no next occurrence was created.',
        ],
        on_completion_applied: "delete",
      })

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n## Active\n\n- [ ] Other task ➕ 2026-07-02 ^other\n`,
      )
    })
  })

  describe("NON_TASK guard", () => {
    it("updateTask rejects a NON_TASK checkbox by block_id", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n- [>] Forwarded ref ➕ 2026-07-01 ^fwd\n- [ ] Normal task ➕ 2026-07-02 ^normal\n`,
      )

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: NON_TASK_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "fwd",
            heading: "Done",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error('checkbox "[>]" is a NON_TASK status in the Tasks plugin registry'),
      )
    })

    it("updateTask rejects a NON_TASK checkbox by line number", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n- [>] Forwarded ref ➕ 2026-07-01 ^fwd\n- [ ] Normal task ➕ 2026-07-02 ^normal\n`,
      )

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: NON_TASK_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            line: 5,
            status: "done",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error('checkbox "[>]" is a NON_TASK status in the Tasks plugin registry'),
      )
    })

    it("createTask rejects a NON_TASK parent by block_id", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n- [>] Forwarded ref ➕ 2026-07-01 ^fwd\n- [ ] Normal task ➕ 2026-07-02 ^normal\n`,
      )

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: NON_TASK_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Sub-task",
            blockId: "sub",
            parentBlockId: "fwd",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error('checkbox "[>]" is a NON_TASK status in the Tasks plugin registry'),
      )
    })

    it("createTask rejects a NON_TASK parent by line number", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n- [>] Forwarded ref ➕ 2026-07-01 ^fwd\n- [ ] Normal task ➕ 2026-07-02 ^normal\n`,
      )

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: NON_TASK_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Sub-task",
            blockId: "sub",
            parentLine: 5,
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error('checkbox "[>]" is a NON_TASK status in the Tasks plugin registry'),
      )
    })

    it("allows updating a normal task when NON_TASK statuses exist", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n- [>] Forwarded ref ➕ 2026-07-01 ^fwd\n- [ ] Normal task ➕ 2026-07-02 ^normal\n`,
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: NON_TASK_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "normal",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 6,
        description: "Normal task",
        block_id: "normal",
        changes: ["status: todo → done"],
      })

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [>] Forwarded ref ➕ 2026-07-01 ^fwd\n- [x] Normal task ➕ 2026-07-02 ✅ ${today()} ^normal\n`,
      )
    })

    it("appendSubtasks excludes NON_TASK children from the count", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n- [ ] Card ^card\n  - [>] Forwarded child\n  - [ ] Real child ^real\n`,
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: NON_TASK_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "card",
          addSubtasks: ["New stage"],
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Card",
        block_id: "card",
        subtasks: [{ line: 8, description: "New stage" }],
        changes: ["subtasks: 1 → 2"],
      })

      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [ ] Card ^card\n  - [>] Forwarded child\n  - [ ] Real child ^real\n  - [ ] New stage\n`,
      )
    })
  })

  describe("charForStatus throw at mutation boundary", () => {
    /** The defaults with "-" retyped as a plain TODO, so no char is cancelled. */
    const PENDING_DASH_REGISTRY: ReadonlyMap<string, StatusClassification> = new Map([
      ...DEFAULT_STATUS_REGISTRY,
      ["-", "todo"],
    ])

    it("updateTask rejects status change when the fallback char is retyped", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n- [ ] Task ➕ 2026-07-01 ^task\n`,
      )

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: PENDING_DASH_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "task",
            status: "cancelled",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          'no checkbox symbol for status "cancelled" in the Tasks plugin registry (the default "-" is typed todo)',
        ),
      )
    })
  })

  describe("supplied registry over the plugin file's", () => {
    const PENDING_DASH_PLUGIN_CONFIG = {
      statusSettings: {
        coreStatuses: [
          { symbol: " ", name: "Todo", nextStatusSymbol: "x", type: "TODO" },
          { symbol: "x", name: "Done", nextStatusSymbol: " ", type: "DONE" },
          { symbol: "-", name: "Pending", nextStatusSymbol: " ", type: "TODO" },
        ],
        customStatuses: [
          { symbol: ">", name: "Forwarded", nextStatusSymbol: " ", type: "NON_TASK" },
        ],
      },
    }

    it("updateTask writes the cancelled char the supplied registry has, though the file retypes it", async () => {
      const vault = await createVault()
      await writeTasksPluginConfig(vault, PENDING_DASH_PLUGIN_CONFIG)
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n- [ ] Task ➕ 2026-07-01 ^task\n`,
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "task",
          status: "cancelled",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 5,
        description: "Task",
        block_id: "task",
        changes: ["status: todo → cancelled"],
      })
      const content = await readTestNote(vault, "tasks.md")
      expect(content).toBe(
        `---\ntitle: Tasks\n---\n\n- [-] Task ➕ 2026-07-01 ❌ ${today()} ^task\n`,
      )
    })

    it("createTask counts a checkbox the file types NON_TASK as a card when the supplied registry does not", async () => {
      const vault = await createVault()
      await writeTasksPluginConfig(vault, PENDING_DASH_PLUGIN_CONFIG)
      await writeTestNote(
        vault,
        "board.md",
        `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Card A ^card-a\n- [>] Forwarded ref\n- [ ] Card B ^card-b\n`,
      )

      const result = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          description: "Inserted",
          blockId: "inserted",
          heading: "Active",
          position: 2,
        },
        logger,
      )

      // Position 2 lands above the [>] line, which the supplied registry
      // reads as an ordinary todo card.
      expect(result).toEqual({
        path: "board.md",
        line: 9,
        description: "Inserted",
        block_id: "inserted",
        heading: "Active",
        changes: [`created: (none) → ${today()}`],
      })
      const content = await readTestNote(vault, "board.md")
      expect(content).toBe(
        `---\ntitle: Board\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Card A ^card-a\n- [ ] Inserted ➕ ${today()} ^inserted\n- [>] Forwarded ref\n- [ ] Card B ^card-b\n`,
      )
    })
  })

  describe("fenced/comment task guard", () => {
    it("updateTask rejects a task inside a fenced code block", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n\`\`\`markdown\n- [ ] Example task ^example\n\`\`\`\n\n- [ ] Real task ➕ 2026-07-01 ^real\n`,
      )

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "example",
            status: "done",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error('blockId "example" is inside a fenced code block or comment in "tasks.md"'),
      )
    })

    it("createTask rejects a parent inside a fenced code block", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n\`\`\`markdown\n- [ ] Fenced parent ^fenced\n\`\`\`\n\n- [ ] Real task ➕ 2026-07-01 ^real\n`,
      )

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Child",
            blockId: "child",
            parentBlockId: "fenced",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          'parent task not found: blockId "fenced" is inside a fenced code block or comment',
        ),
      )
    })

    it("allows updating a task outside the fence", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n\`\`\`markdown\n- [ ] Example ^example\n\`\`\`\n\n- [ ] Real task ➕ 2026-07-01 ^real\n`,
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "real",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 9,
        description: "Real task",
        block_id: "real",
        changes: ["status: todo → done"],
      })
    })

    it("skips a fenced match and finds the real task with the same block-id", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n\`\`\`markdown\n- [ ] Fenced example ^shared-id\n\`\`\`\n\n- [ ] Real task ➕ 2026-07-01 ^shared-id\n`,
      )

      const result = await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "shared-id",
          status: "done",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 9,
        description: "Real task",
        block_id: "shared-id",
        changes: ["status: todo → done"],
      })
    })

    it("skips a fenced match and finds the real parent with the same block-id", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n\`\`\`markdown\n- [ ] Fenced parent ^shared-parent\n\`\`\`\n\n- [ ] Real parent ➕ 2026-07-01 ^shared-parent\n`,
      )

      const result = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "Child task",
          blockId: "child-of-shared",
          parentBlockId: "shared-parent",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 10,
        description: "Child task",
        block_id: "child-of-shared",
        changes: [`created: (none) → ${today()}`],
      })
    })

    it("createTask succeeds when the block-id exists only inside a fenced block", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n\`\`\`markdown\n- [ ] Example ^taken\n\`\`\`\n\n- [ ] Existing task ➕ 2026-07-01 ^real\n`,
      )

      const result = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "New task",
          blockId: "taken",
        },
        logger,
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: 11,
        description: "New task",
        block_id: "taken",
        changes: [`created: (none) → ${today()}`],
      })
    })

    it("updateTask rejects a line-addressed task inside a fenced code block", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n\`\`\`markdown\n- [ ] Fenced example\n\`\`\`\n\n- [ ] Real task ➕ 2026-07-01 ^real\n`,
      )

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            line: 6,
            status: "done",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("line 6 is inside a fenced code block or comment"))
    })

    it("createTask rejects a line-addressed parent inside a fenced code block", async () => {
      const vault = await createVault()
      await writeTestNote(
        vault,
        "tasks.md",
        `---\ntitle: Tasks\n---\n\n\`\`\`markdown\n- [ ] Fenced parent\n\`\`\`\n\n- [ ] Real task ➕ 2026-07-01 ^real\n`,
      )

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Child",
            blockId: "child",
            parentLine: 6,
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error("parent task not found: line 6 is inside a fenced code block or comment"),
      )
    })

    const COMMENTED_TASK_NOTE = `---\ntitle: Tasks\n---\n\n%%\n- [ ] Commented task ^commented\n%%\n\n- [ ] Real task ➕ 2026-07-01 ^real\n`

    it("updateTask rejects a block id that is only inside a comment", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", COMMENTED_TASK_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            blockId: "commented",
            status: "done",
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error('blockId "commented" is inside a fenced code block or comment in "tasks.md"'),
      )
      expect(await readTestNote(vault, "tasks.md")).toBe(COMMENTED_TASK_NOTE)
    })

    it("updateTask rejects a line-addressed task inside a comment", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", COMMENTED_TASK_NOTE)

      await expect(
        taskMutations.updateTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            line: 6,
            status: "done",
          },
          logger,
        ),
      ).rejects.toThrow(new Error("line 6 is inside a fenced code block or comment"))
      expect(await readTestNote(vault, "tasks.md")).toBe(COMMENTED_TASK_NOTE)
    })

    it("createTask rejects a line-addressed parent inside a comment", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", COMMENTED_TASK_NOTE)

      await expect(
        taskMutations.createTask(
          {
            statusRegistry: DEFAULT_STATUS_REGISTRY,
            vaultPath: vault,
            path: "tasks.md",
            description: "Child",
            blockId: "child",
            parentLine: 6,
          },
          logger,
        ),
      ).rejects.toThrow(
        new Error("parent task not found: line 6 is inside a fenced code block or comment"),
      )
      expect(await readTestNote(vault, "tasks.md")).toBe(COMMENTED_TASK_NOTE)
    })

    // Obsidian reads a `%%` at the end of a task as text, so a call can name the
    // task by its line.
    const TASK_ENDING_IN_DELIMITER_NOTE = `---\ntitle: Tasks\n---\n\n- [ ] Save 100%%\n- [ ] Real task ➕ 2026-07-01 ^real\n`

    it("updateTask completes a line-addressed task that ends in %%", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", TASK_ENDING_IN_DELIMITER_NOTE)

      await taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          line: 5,
          status: "done",
        },
        logger,
      )

      expect(await readTestNote(vault, "tasks.md")).toBe(
        TASK_ENDING_IN_DELIMITER_NOTE.replace("- [ ] Save 100%%", `- [x] Save 100%% ✅ ${today()}`),
      )
    })

    it("createTask adds a sub-task under a line-addressed parent that ends in %%", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "tasks.md", TASK_ENDING_IN_DELIMITER_NOTE)

      await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "Child",
          blockId: "child",
          parentLine: 5,
        },
        logger,
      )

      expect(await readTestNote(vault, "tasks.md")).toBe(
        TASK_ENDING_IN_DELIMITER_NOTE.replace(
          "- [ ] Save 100%%\n",
          `- [ ] Save 100%%\n  - [ ] Child ➕ ${today()} ^child\n`,
        ),
      )
    })

    it("createTask adds a task above a comment that never closes, where a retry finds its block id", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "notes.md", "- [ ] First ^first\n\n%% draft\nhidden\n")
      const params = {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "notes.md",
        description: "New task",
        blockId: "new-task",
      }

      const created = await taskMutations.createTask(params, logger)

      expect(created).toEqual({
        path: "notes.md",
        line: 2,
        description: "New task",
        block_id: "new-task",
        changes: [`created: (none) → ${today()}`],
      })
      const written = await readTestNote(vault, "notes.md")
      expect(written).toBe(
        `- [ ] First ^first\n- [ ] New task ➕ ${today()} ^new-task\n\n%% draft\nhidden\n`,
      )
      await expect(taskMutations.createTask(params, logger)).rejects.toThrow(
        new Error('blockId "new-task" already exists in this note'),
      )
      expect(await readTestNote(vault, "notes.md")).toBe(written)
    })

    it("createTask adds a task right below a list item's open comment, which the task ends", async () => {
      const vault = await createVault()
      const note = "- [ ] First ^first\n  %% private\nwrapped"
      await writeTestNote(vault, "notes.md", note)
      const params = {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "notes.md",
        description: "New task",
        blockId: "new-task",
      }

      const created = await taskMutations.createTask(params, logger)

      expect(created).toEqual({
        path: "notes.md",
        line: 4,
        description: "New task",
        block_id: "new-task",
        changes: [`created: (none) → ${today()}`],
      })
      const written = await readTestNote(vault, "notes.md")
      expect(written).toBe(`${note}\n- [ ] New task ➕ ${today()} ^new-task\n`)
      await expect(taskMutations.createTask(params, logger)).rejects.toThrow(
        new Error('blockId "new-task" already exists in this note'),
      )
      expect(await readTestNote(vault, "notes.md")).toBe(written)
    })

    it("createTask adds a sub-task above its parent's note whose comment never closes, where a retry finds its block id", async () => {
      const vault = await createVault()
      await writeTestNote(vault, "notes.md", "- [ ] Card ^card\n  %% ask Sam\n  more\n")
      const params = {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "notes.md",
        description: "Child",
        blockId: "child",
        parentBlockId: "card",
      }

      const created = await taskMutations.createTask(params, logger)

      expect(created).toEqual({
        path: "notes.md",
        line: 2,
        description: "Child",
        block_id: "child",
        changes: [`created: (none) → ${today()}`],
      })
      const written = await readTestNote(vault, "notes.md")
      expect(written).toBe(
        `- [ ] Card ^card\n  - [ ] Child ➕ ${today()} ^child\n  %% ask Sam\n  more\n`,
      )
      await expect(taskMutations.createTask(params, logger)).rejects.toThrow(
        new Error('blockId "child" already exists in this note'),
      )
      expect(await readTestNote(vault, "notes.md")).toBe(written)
    })

    // Inside the earlier note, the sub-task would end it early and show the
    // task it hides.
    it("createTask adds a sub-task above its parent's open note, not inside an earlier closed one", async () => {
      const vault = await createVault()
      const notes = "  - %% Old note\n    - [ ] Retired task\n    close %%\n"
      await writeTestNote(vault, "notes.md", `- [ ] Card ^card\n${notes}  %% Current note\n`)

      const created = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "notes.md",
          description: "Child",
          blockId: "child",
          parentBlockId: "card",
        },
        logger,
      )

      expect(created).toEqual({
        path: "notes.md",
        line: 5,
        description: "Child",
        block_id: "child",
        changes: [`created: (none) → ${today()}`],
      })
      expect(await readTestNote(vault, "notes.md")).toBe(
        `- [ ] Card ^card\n${notes}  - [ ] Child ➕ ${today()} ^child\n  %% Current note\n`,
      )
    })

    // Obsidian registers no block id on a line that opens a comment, so a new
    // task can take it.
    it("createTask takes a block id that ends a line opening a comment", async () => {
      const vault = await createVault()
      const note = `---\ntitle: Tasks\n---\n\n%% note ^free\n%%\n\n- [ ] Real task ➕ 2026-07-01 ^real\n`
      await writeTestNote(vault, "tasks.md", note)

      const created = await taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "New task",
          blockId: "free",
        },
        logger,
      )

      expect(created).toEqual({
        path: "tasks.md",
        line: 10,
        description: "New task",
        block_id: "free",
        changes: [`created: (none) → ${today()}`],
      })
      expect(await readTestNote(vault, "tasks.md")).toBe(
        `${note}\n- [ ] New task ➕ ${today()} ^free\n`,
      )
    })
  })
})

describe("a task that would be inside a code block", () => {
  const TASK_REFUSAL =
    "nothing was written: the task would be inside a code block that is not closed above it"
  const SUBTASK_REFUSAL =
    "nothing was written: a subtask would be inside a code block that is not closed above it"
  const SETTINGS_BLOCK = '\n%% kanban:settings\n```\n{"kanban-plugin":"board"}\n```\n%%\n'

  const createPlacements: ReadonlyArray<{
    label: string
    /** The note up to the open block's last code line. */
    noteAbove: string
    closingFence: string
    noteBelow: string
    placement: { heading?: string; parentBlockId?: string; position?: number }
    /** What stands between the closed block and the new task's marker: the
     *  sub-task's indent, or the empty line kept at the end of a plain note. */
    textBeforeTask: string
    lineWhenClosed: number
  }> = [
    {
      label: "under the last heading",
      noteAbove: "## Active\n- [ ] First ^first\n```\ncode\n",
      closingFence: "```\n",
      noteBelow: "",
      placement: { heading: "Active" },
      textBeforeTask: "",
      lineWhenClosed: 6,
    },
    {
      label: "at the end of a note with no headings",
      noteAbove: "- [ ] First ^first\n```\ncode\n",
      closingFence: "```\n",
      noteBelow: "",
      placement: {},
      textBeforeTask: "\n",
      lineWhenClosed: 6,
    },
    {
      label: "under a parent that holds the block",
      noteAbove: "- [ ] First ^first\n  ```\n  code\n",
      closingFence: "  ```\n",
      noteBelow: "- [ ] Second ^second\n",
      placement: { parentBlockId: "first" },
      textBeforeTask: "  ",
      lineWhenClosed: 5,
    },
    {
      label: "at a position past the last card, which holds the block",
      noteAbove: "## Active\n- [ ] First ^first\n  ```\n  code\n",
      closingFence: "  ```\n",
      noteBelow: "",
      placement: { heading: "Active", position: 5 },
      textBeforeTask: "",
      lineWhenClosed: 6,
    },
    {
      label: "on a Kanban board, above its settings block",
      noteAbove: "---\nkanban-plugin: board\n---\n## Active\n- [ ] First ^first\n```\ncode\n",
      closingFence: "```\n",
      noteBelow: SETTINGS_BLOCK,
      placement: { heading: "Active" },
      textBeforeTask: "",
      lineWhenClosed: 9,
    },
  ]

  it.each(createPlacements)(
    "createTask refuses a task $label, on a repeat too",
    async ({ noteAbove, noteBelow, placement }) => {
      const vault = await createVault()
      const note = `${noteAbove}${noteBelow}`
      await writeTestNote(vault, "notes.md", note)
      const params = {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "notes.md",
        description: "New task",
        blockId: "new-task",
        ...placement,
      }

      await expect(taskMutations.createTask(params, logger)).rejects.toThrow(
        new Error(TASK_REFUSAL),
      )
      await expect(taskMutations.createTask(params, logger)).rejects.toThrow(
        new Error(TASK_REFUSAL),
      )
      expect(await readTestNote(vault, "notes.md")).toBe(note)
    },
  )

  it.each(createPlacements)(
    "createTask writes a task $label once the block is closed, and a repeat finds its block id",
    async ({ noteAbove, closingFence, noteBelow, placement, textBeforeTask, lineWhenClosed }) => {
      const vault = await createVault()
      const note = `${noteAbove}${closingFence}${noteBelow}`
      await writeTestNote(vault, "notes.md", note)
      const params = {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "notes.md",
        description: "New task",
        blockId: "new-task",
        ...placement,
      }

      const created = await taskMutations.createTask(params, logger)

      expect(created).toEqual({
        path: "notes.md",
        line: lineWhenClosed,
        description: "New task",
        block_id: "new-task",
        ...(placement.heading && { heading: placement.heading }),
        changes: [`created: (none) → ${today()}`],
      })
      const written = `${noteAbove}${closingFence}${textBeforeTask}- [ ] New task ➕ ${today()} ^new-task\n${noteBelow}`
      expect(await readTestNote(vault, "notes.md")).toBe(written)
      await expect(taskMutations.createTask(params, logger)).rejects.toThrow(
        new Error('blockId "new-task" already exists in this note'),
      )
      expect(await readTestNote(vault, "notes.md")).toBe(written)
    },
  )

  it.each([
    {
      label: "add_subtasks under a task that holds an open block",
      note: "- [ ] First ^first\n  ```\n  code\n- [ ] Second ^second\n",
      update: { addSubtasks: ["Stage 1"] },
      refusal: SUBTASK_REFUSAL,
    },
    {
      label: "a move to the bottom of a lane that ends in an open block",
      note: "## Next\n- [ ] First ^first\n\n## Active\n- [ ] Second ^second\n```\ncode\n",
      update: { heading: "Active", position: "bottom" as const },
      refusal: TASK_REFUSAL,
    },
    {
      label: "a reorder to the bottom of a lane that ends in an open block",
      note: "## Active\n- [ ] First ^first\n- [ ] Second ^second\n```\ncode\n",
      update: { position: "bottom" as const },
      refusal: TASK_REFUSAL,
    },
    {
      label: "a status change in a reorder to the bottom of a lane that ends in an open block",
      note: "## Active\n- [ ] First ^first\n- [ ] Second ^second\n```\ncode\n",
      update: { position: "bottom" as const, status: "in_progress" as const },
      refusal: TASK_REFUSAL,
    },
    {
      // Its block goes with it, above the next occurrence written in its place.
      label: "completing a recurring task that holds an open block into a lane above",
      note: "## Done\n\n## Active\n- [ ] First 🔁 every day 📅 2026-05-15 ^first\n  ```\n  code\n",
      update: { status: "done" as const, heading: "Done" },
      refusal:
        "nothing was written: the next occurrence would be inside the code block under the task",
    },
    {
      // The unindented closing fence is not part of the task, so it stays behind.
      label:
        "completing a recurring task whose block's closing fence is not indented into a lane above",
      note: "## Done\n\n## Active\n- [ ] First 🔁 every day 📅 2026-05-15 ^first\n  ```\n  code\n```\n",
      update: { status: "done" as const, heading: "Done" },
      refusal:
        "nothing was written: the next occurrence would be inside the code block under the task",
    },
  ])("updateTask refuses $label, on a repeat too", async ({ note, update, refusal }) => {
    const vault = await createVault()
    await writeTestNote(vault, "notes.md", note)
    const params = {
      statusRegistry: DEFAULT_STATUS_REGISTRY,
      vaultPath: vault,
      path: "notes.md",
      blockId: "first",
      ...update,
    }

    await expect(taskMutations.updateTask(params, logger)).rejects.toThrow(new Error(refusal))
    await expect(taskMutations.updateTask(params, logger)).rejects.toThrow(new Error(refusal))
    expect(await readTestNote(vault, "notes.md")).toBe(note)
  })

  it.each([
    {
      label: "adds subtasks under a task whose block is closed",
      note: "- [ ] First ^first\n  ```\n  code\n  ```\n- [ ] Second ^second\n",
      update: { addSubtasks: ["Stage 1"] },
      written: "- [ ] First ^first\n  ```\n  code\n  ```\n  - [ ] Stage 1\n- [ ] Second ^second\n",
    },
    {
      label: "moves a task to the bottom of a lane that ends in a closed block",
      note: "## Next\n- [ ] First ^first\n\n## Active\n- [ ] Second ^second\n```\ncode\n```\n",
      update: { heading: "Active", position: "bottom" as const },
      written: "## Next\n\n## Active\n- [ ] Second ^second\n```\ncode\n```\n- [ ] First ^first\n",
    },
    {
      label: "keeps the last card where it is and changes its status, above an open block",
      note: "## Active\n- [ ] Second ^second\n- [ ] First ^first\n\n```\ncode\n",
      update: { position: "bottom" as const, status: "in_progress" as const },
      written: "## Active\n- [ ] Second ^second\n- [/] First ^first\n\n```\ncode\n",
    },
    {
      label: "keeps the only card where it is and changes its status, above its unindented code",
      note: "## Active\n- [ ] First ^first\n  ```\ncode\n```\n",
      update: { position: "bottom" as const, status: "in_progress" as const },
      written: "## Active\n- [/] First ^first\n  ```\ncode\n```\n",
    },
    {
      label: "deletes a completed task that has a code block right below it",
      note: "- [ ] First 🏁 delete ^first\n```\ncode\n```\n- [ ] Second ^second\n",
      update: { status: "done" as const },
      written: "```\ncode\n```\n- [ ] Second ^second\n",
    },
  ])("updateTask $label", async ({ note, update, written }) => {
    const vault = await createVault()
    await writeTestNote(vault, "notes.md", note)

    await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "notes.md",
        blockId: "first",
        ...update,
      },
      logger,
    )

    expect(await readTestNote(vault, "notes.md")).toBe(written)
  })

  it("updateTask completes a recurring task into a lane above once its block is closed with the task", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "notes.md",
      "## Done\n\n## Active\n- [ ] First 🔁 every day 📅 2026-05-15 ^first\n  ```\n  code\n  ```\n",
    )

    const completed = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "notes.md",
        blockId: "first",
        status: "done",
        heading: "Done",
      },
      logger,
    )

    expect(completed).toEqual({
      path: "notes.md",
      line: 2,
      description: "First",
      block_id: "first",
      heading: "Done",
      changes: [
        "status: todo → done",
        "heading: Active → Done",
        "next_occurrence: (none) → line 8",
      ],
      next_occurrence: { line: 8, description: "First", due: "2026-05-16" },
    })
    expect(await readTestNote(vault, "notes.md")).toBe(
      `## Done\n- [x] First 🔁 every day 📅 2026-05-15 ✅ ${today()} ^first\n  \`\`\`\n  code\n  \`\`\`\n\n## Active\n- [ ] First 🔁 every day 📅 2026-05-16\n`,
    )
  })
})

describe("block ids on more than one task line", () => {
  // Line numbers in the expected messages are counted by hand: the properties
  // block takes lines 1-3, so the card is line 7 and its sub-task line 8.
  const BOARD_WITH_COPIED_ID = `---
kanban-plugin: board
---

## Active

- [ ] Card ➕ 2026-07-01 ^copied
\t- [ ] Sub-task ^copied
- [ ] Other card ^other
`

  it("refuses an update by an id two task lines carry, naming both file lines", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "board.md", BOARD_WITH_COPIED_ID)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "copied",
          priority: "high",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('blockId "copied" matches 2 task lines (7, 8) in "board.md"'))
    expect(await readTestNote(vault, "board.md")).toBe(BOARD_WITH_COPIED_ID)
  })

  it("refuses a create whose parent id two task lines carry", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "board.md", BOARD_WITH_COPIED_ID)

    await expect(
      taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          description: "Another sub-task",
          parentBlockId: "copied",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error('parent task ambiguous: blockId "copied" matches 2 task lines (7, 8)'),
    )
    expect(await readTestNote(vault, "board.md")).toBe(BOARD_WITH_COPIED_ID)
  })

  it("resolves an id shared with a NON_TASK checkbox to the one actionable task", async () => {
    const vault = await createVault()
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [>] Forwarded elsewhere ^shared\n- [ ] Real task ^shared\n",
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: NON_TASK_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        blockId: "shared",
        priority: "high",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 6,
      description: "Real task",
      block_id: "shared",
      changes: ["priority: (none) → high"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      "---\ntitle: Tasks\n---\n\n- [>] Forwarded elsewhere ^shared\n- [ ] Real task ⏫ ^shared\n",
    )
  })

  it("keeps the NON_TASK refusal when only NON_TASK checkboxes carry the id", async () => {
    const vault = await createVault()
    const content =
      "---\ntitle: Tasks\n---\n\n- [>] Forwarded once ^forwarded\n- [>] Forwarded twice ^forwarded\n"
    await writeTestNote(vault, "tasks.md", content)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: NON_TASK_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "forwarded",
          priority: "high",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('checkbox "[>]" is a NON_TASK status in the Tasks plugin registry'))
    expect(await readTestNote(vault, "tasks.md")).toBe(content)
  })
})

describe("block ids on indented Kanban lines", () => {
  const KANBAN_REASON =
    "the Kanban plugin copies an indented line's block ID onto its card when it saves the board"

  // Lines counted by hand: card 7, its sub-task 8, the NON_TASK card 9 and
  // the task under it 10, the other card 11.
  const BOARD = `---
kanban-plugin: board
---

## Active

- [ ] Card ➕ 2026-07-01 ^card
\t- [ ] Existing sub-task
- [>] Forwarded card ^forwarded
\t- [ ] Under a NON_TASK card
- [ ] Other card ^other

## Done

**Complete**
`

  const PLAIN_NOTE = `---
title: Plan
---

- [ ] Parent ➕ 2026-07-01 ^parent
  - [ ] Child
`

  it("writes a Kanban sub-task without an id and omits block_id from the result", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "board.md", BOARD)

    const result = await taskMutations.createTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "board.md",
        description: "New sub-task",
        parentBlockId: "card",
      },
      logger,
    )

    expect(result).toEqual({
      path: "board.md",
      line: 9,
      description: "New sub-task",
      heading: "Active",
      changes: [`created: (none) → ${today()}`],
    })
    expect(await readTestNote(vault, "board.md")).toBe(
      BOARD.replace(
        "\t- [ ] Existing sub-task\n",
        `\t- [ ] Existing sub-task\n\t- [ ] New sub-task ➕ ${today()}\n`,
      ),
    )
  })

  it("writes a Kanban sub-task under a parent named by line without an id", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "board.md", BOARD)

    const result = await taskMutations.createTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "board.md",
        description: "New sub-task",
        parentLine: 7,
      },
      logger,
    )

    expect(result).toEqual({
      path: "board.md",
      line: 9,
      description: "New sub-task",
      heading: "Active",
      changes: [`created: (none) → ${today()}`],
    })
    expect(await readTestNote(vault, "board.md")).toBe(
      BOARD.replace(
        "\t- [ ] Existing sub-task\n",
        `\t- [ ] Existing sub-task\n\t- [ ] New sub-task ➕ ${today()}\n`,
      ),
    )
  })

  it("refuses a Kanban sub-task given a block id and leaves the board unchanged", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "board.md", BOARD)

    await expect(
      taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          description: "New sub-task",
          blockId: "new-sub",
          parentBlockId: "card",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(`blockId is not allowed on a sub-task on a Kanban board — ${KANBAN_REASON}`),
    )
    expect(await readTestNote(vault, "board.md")).toBe(BOARD)
  })

  it("requires a block id on a sub-task in a plain note", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "plan.md", PLAIN_NOTE)

    await expect(
      taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "plan.md",
          description: "Another child",
          parentBlockId: "parent",
        },
        logger,
      ),
    ).rejects.toThrow(new Error("blockId is required"))
    expect(await readTestNote(vault, "plan.md")).toBe(PLAIN_NOTE)
  })

  it("requires a block id on a top-level card on a Kanban board", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "board.md", BOARD)

    await expect(
      taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          description: "New card",
          heading: "Active",
        },
        logger,
      ),
    ).rejects.toThrow(new Error("blockId is required"))
    expect(await readTestNote(vault, "board.md")).toBe(BOARD)
  })

  it("refuses assignBlockId on an indented Kanban line", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "board.md", BOARD)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          line: 8,
          assignBlockId: "sub-id",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        `assignBlockId is not allowed on an indented line on a Kanban board — ${KANBAN_REASON}`,
      ),
    )
    expect(await readTestNote(vault, "board.md")).toBe(BOARD)
  })

  it("refuses assignBlockId on a task indented under a NON_TASK card", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "board.md", BOARD)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: NON_TASK_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          line: 10,
          assignBlockId: "under-forwarded",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        `assignBlockId is not allowed on an indented line on a Kanban board — ${KANBAN_REASON}`,
      ),
    )
    expect(await readTestNote(vault, "board.md")).toBe(BOARD)
  })

  it("still assigns a block id to a Kanban card", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "board.md", BOARD)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "board.md",
        blockId: "other",
        assignBlockId: "other-card",
      },
      logger,
    )

    expect(result).toEqual({
      path: "board.md",
      line: 11,
      description: "Other card",
      block_id: "other-card",
      heading: "Active",
      changes: ["block_id: other → other-card"],
    })
    expect(await readTestNote(vault, "board.md")).toBe(
      BOARD.replace("- [ ] Other card ^other\n", "- [ ] Other card ^other-card\n"),
    )
  })

  it("still assigns a block id to a sub-task in a plain note", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "plan.md", PLAIN_NOTE)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "plan.md",
        line: 6,
        assignBlockId: "child",
      },
      logger,
    )

    expect(result).toEqual({
      path: "plan.md",
      line: 6,
      description: "Child",
      block_id: "child",
      changes: ["block_id: (none) → child"],
    })
    expect(await readTestNote(vault, "plan.md")).toBe(
      PLAIN_NOTE.replace("  - [ ] Child\n", "  - [ ] Child ^child\n"),
    )
  })

  it("removes a Kanban sub-task's id with assignBlockId null, keeping a hard break", async () => {
    const vault = await createVault()
    const board = BOARD.replace(
      "\t- [ ] Existing sub-task\n",
      "\t- [ ] Existing sub-task ^copied  \n",
    )
    await writeTestNote(vault, "board.md", board)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "board.md",
        line: 8,
        assignBlockId: null,
      },
      logger,
    )

    // No block_id key: the line no longer carries an id.
    expect(result).toEqual({
      path: "board.md",
      line: 8,
      description: "Existing sub-task",
      heading: "Active",
      changes: ["block_id: copied → (none)"],
    })
    expect(await readTestNote(vault, "board.md")).toBe(
      BOARD.replace("\t- [ ] Existing sub-task\n", "\t- [ ] Existing sub-task  \n"),
    )
  })

  it("records (none) → (none) when assignBlockId null meets a line without an id", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "board.md", BOARD)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "board.md",
        line: 8,
        assignBlockId: null,
      },
      logger,
    )

    expect(result).toEqual({
      path: "board.md",
      line: 8,
      description: "Existing sub-task",
      heading: "Active",
      changes: ["block_id: (none) → (none)"],
    })
    expect(await readTestNote(vault, "board.md")).toBe(BOARD)
  })

  it("refuses addSubtasks text ending in a block id on a Kanban board", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "board.md", BOARD)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "card",
          addSubtasks: ["Plain step", "Step ^step-id"],
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        `subtask "Step ^step-id" ends in a block ID (^step-id), which is not allowed on an indented line on a Kanban board — ${KANBAN_REASON}`,
      ),
    )
    expect(await readTestNote(vault, "board.md")).toBe(BOARD)
  })

  it("refuses a checklist item made only of a block id on a Kanban board", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "board.md", BOARD)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          blockId: "card",
          addSubtasks: ["^bare"],
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        `subtask "^bare" ends in a block ID (^bare), which is not allowed on an indented line on a Kanban board — ${KANBAN_REASON}`,
      ),
    )
    expect(await readTestNote(vault, "board.md")).toBe(BOARD)
  })

  it("refuses create's subtasks text ending in a block id on a Kanban board", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "board.md", BOARD)

    await expect(
      taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          description: "New card",
          blockId: "new-card",
          heading: "Active",
          subtasks: ["Step ^step-id"],
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        `subtask "Step ^step-id" ends in a block ID (^step-id), which is not allowed on an indented line on a Kanban board — ${KANBAN_REASON}`,
      ),
    )
    expect(await readTestNote(vault, "board.md")).toBe(BOARD)
  })

  it("keeps only an advisory for addSubtasks text ending in a block id on a plain note", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "plan.md", PLAIN_NOTE)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "plan.md",
        blockId: "parent",
        addSubtasks: ["Step ^step-id"],
      },
      logger,
    )

    expect(result).toEqual({
      path: "plan.md",
      line: 5,
      description: "Parent",
      block_id: "parent",
      subtasks: [{ line: 7, description: "Step ^step-id" }],
      changes: ["subtasks: 1 → 2"],
      advisories: [
        'subtask "Step ^step-id": written as submitted, but its stored text parses back as "Step" — the trailing "^step-id" was read as task metadata',
      ],
    })
    expect(await readTestNote(vault, "plan.md")).toBe(
      PLAIN_NOTE.replace("  - [ ] Child\n", "  - [ ] Child\n  - [ ] Step ^step-id\n"),
    )
  })

  it("keeps only an advisory for create's subtasks text ending in a block id on a plain note", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "plan.md", PLAIN_NOTE)

    const result = await taskMutations.createTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "plan.md",
        description: "New task",
        blockId: "new-task",
        subtasks: ["Step ^step-id"],
      },
      logger,
    )

    expect(result).toEqual({
      path: "plan.md",
      line: 8,
      description: "New task",
      block_id: "new-task",
      subtasks: [{ line: 9, description: "Step ^step-id" }],
      changes: [`created: (none) → ${today()}`, "subtasks: 0 → 1"],
      advisories: [
        'subtask "Step ^step-id": written as submitted, but its stored text parses back as "Step" — the trailing "^step-id" was read as task metadata',
      ],
    })
    expect(await readTestNote(vault, "plan.md")).toBe(
      `${PLAIN_NOTE}\n- [ ] New task ➕ ${today()} ^new-task\n  - [ ] Step ^step-id\n`,
    )
  })

  it("refuses a description ending in a block id on an indented Kanban line", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "board.md", BOARD)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          line: 8,
          description: "Renamed sub-task ^renamed",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        `description ends in a block ID (^renamed), which is not allowed on an indented line on a Kanban board — ${KANBAN_REASON}`,
      ),
    )
    expect(await readTestNote(vault, "board.md")).toBe(BOARD)
  })

  it("refuses a description that restores the id assignBlockId null removes on an indented Kanban line", async () => {
    const vault = await createVault()
    const board = BOARD.replace(
      "\t- [ ] Existing sub-task\n",
      "\t- [ ] Existing sub-task ^copied\n",
    )
    await writeTestNote(vault, "board.md", board)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          line: 8,
          assignBlockId: null,
          description: "Renamed sub-task ^copied",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        `description ends in a block ID (^copied), which is not allowed on an indented line on a Kanban board — ${KANBAN_REASON}`,
      ),
    )
    expect(await readTestNote(vault, "board.md")).toBe(board)
  })

  it("still edits an indented Kanban line that already ends in a block id, keeping the id", async () => {
    const vault = await createVault()
    const board = BOARD.replace(
      "\t- [ ] Existing sub-task\n",
      "\t- [ ] Existing sub-task ^legacy\n",
    )
    await writeTestNote(vault, "board.md", board)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "board.md",
        line: 8,
        description: "Renamed sub-task",
      },
      logger,
    )

    expect(result).toEqual({
      path: "board.md",
      line: 8,
      description: "Renamed sub-task",
      block_id: "legacy",
      heading: "Active",
      changes: ["description: Existing sub-task → Renamed sub-task"],
    })
    expect(await readTestNote(vault, "board.md")).toBe(
      board.replace("\t- [ ] Existing sub-task ^legacy\n", "\t- [ ] Renamed sub-task ^legacy\n"),
    )
  })

  it("does not refuse a card description ending in a block id, and keeps the card's own id", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "board.md", BOARD)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "board.md",
        blockId: "other",
        description: "Other card renamed ^typed",
      },
      logger,
    )

    expect(result).toEqual({
      path: "board.md",
      line: 11,
      description: "Other card renamed ^typed",
      block_id: "other",
      heading: "Active",
      changes: ["description: Other card → Other card renamed ^typed"],
    })
    expect(await readTestNote(vault, "board.md")).toBe(
      BOARD.replace("- [ ] Other card ^other\n", "- [ ] Other card renamed ^typed ^other\n"),
    )
  })
})

/** Written as a code point so no invisible literal hides in the source. */
const BOM = String.fromCharCode(0xfeff)

type UpdateInNote = Omit<
  Parameters<typeof taskMutations.updateTask>[0],
  "vaultPath" | "path" | "statusRegistry"
>
type CreateInNote = Omit<
  Parameters<typeof taskMutations.createTask>[0],
  "vaultPath" | "path" | "statusRegistry"
>

/** Writes `content` to tasks.md in a new vault and runs one update on it. */
const updateTaskInNote = async (
  content: string,
  update: UpdateInNote,
): Promise<{ vault: string; result: Awaited<ReturnType<typeof taskMutations.updateTask>> }> => {
  const vault = await createVault()
  await writeTestNote(vault, "tasks.md", content)
  const result = await taskMutations.updateTask(
    { statusRegistry: DEFAULT_STATUS_REGISTRY, vaultPath: vault, path: "tasks.md", ...update },
    logger,
  )
  return { vault, result }
}

/** Writes `content` to tasks.md in a new vault and creates one task in it. */
const createTaskInNote = async (
  content: string,
  create: CreateInNote,
): Promise<{ vault: string; result: Awaited<ReturnType<typeof taskMutations.createTask>> }> => {
  const vault = await createVault()
  await writeTestNote(vault, "tasks.md", content)
  const result = await taskMutations.createTask(
    { statusRegistry: DEFAULT_STATUS_REGISTRY, vaultPath: vault, path: "tasks.md", ...create },
    logger,
  )
  return { vault, result }
}

describe("properties blocks a task write keeps as written", () => {
  /** Everything a rebuild from parsed values would change: comments, number
   *  forms, a 20-digit ID, a flow list, quotes, an anchor and its alias, a
   *  folded value, and blank lines that end the last value. */
  const HAND_WRITTEN_BLOCK = [
    "---",
    "# review states",
    "status: draft  # draft | review | done",
    "id: 12345678901234567890",
    "lead: 007",
    "ver: 1.0",
    "hex: 0x1F",
    "tags: [a, b]",
    "title: 'Quoted'",
    "base: &b [x]",
    "copy: *b",
    "folded: >",
    "  one",
    "  two",
    "kept: |+",
    "  A",
    "",
    "",
    "---",
    "",
  ].join("\n")

  const KEPT_BLOCKS = [
    { label: "a hand-written block", block: HAND_WRITTEN_BLOCK },
    { label: "a block that is not valid YAML", block: "---\ntitle: [unclosed\n---\n" },
    { label: "a list block", block: "---\n- a\n- b\n---\n" },
    { label: "a single-value block", block: "---\nJust a paragraph.\n---\n" },
    { label: "an explicitly tagged block", block: "---\nstatus: !done\n---\n" },
    { label: "a comment-only block", block: "---\n# kept for later\n---\n" },
    // The empty block stays above the body's own --- lines, so they never
    // become the note's first block
    {
      label: "an empty block above body --- lines",
      block: "---\n---\n---\nJust a paragraph.\n---\n",
    },
  ].map((keptBlock) => ({ ...keptBlock, blockLineCount: keptBlock.block.split("\n").length - 1 }))

  it.each(KEPT_BLOCKS)(
    "updateTask completes a task below $label",
    async ({ block, blockLineCount }) => {
      const { vault, result } = await updateTaskInNote(
        `${block}## Active\n- [ ] A ^aa\n- [ ] B ^bb\n`,
        { blockId: "bb", status: "done" },
      )

      expect(result).toEqual({
        path: "tasks.md",
        line: blockLineCount + 3,
        description: "B",
        block_id: "bb",
        heading: "Active",
        changes: ["status: todo → done"],
      })
      expect(await readTestNote(vault, "tasks.md")).toBe(
        `${block}## Active\n- [ ] A ^aa\n- [x] B ✅ ${today()} ^bb\n`,
      )
    },
  )

  it.each(KEPT_BLOCKS)("createTask adds a task below $label", async ({ block, blockLineCount }) => {
    const { vault, result } = await createTaskInNote(`${block}## Active\n- [ ] A ^aa\n`, {
      description: "B",
      blockId: "bb",
      heading: "Active",
    })

    expect(result).toEqual({
      path: "tasks.md",
      line: blockLineCount + 3,
      description: "B",
      block_id: "bb",
      heading: "Active",
      changes: [`created: (none) → ${today()}`],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `${block}## Active\n- [ ] A ^aa\n- [ ] B ➕ ${today()} ^bb\n`,
    )
  })

  it("updateTask deletes a completed task below a hand-written block", async () => {
    const { vault, result } = await updateTaskInNote(
      `${HAND_WRITTEN_BLOCK}- [ ] A 🏁 delete ^aa\n- [ ] B ^bb\n`,
      { blockId: "aa", status: "done" },
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: HAND_WRITTEN_BLOCK.split("\n").length,
      description: "A",
      block_id: "aa",
      changes: ["status: todo → done", "on_completion: task removed (🏁 delete)"],
      on_completion_applied: "delete",
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(`${HAND_WRITTEN_BLOCK}- [ ] B ^bb\n`)
  })

  it("keeps the blank lines the Kanban plugin writes in a new board's block", async () => {
    const pluginBlock = "---\n\nkanban-plugin: board\n\n---\n\n"
    const { vault, result } = await updateTaskInNote(
      `${pluginBlock}## Active\n\n- [ ] A ^aa\n\n## Done\n`,
      { blockId: "aa", status: "done" },
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 11,
      description: "A",
      block_id: "aa",
      heading: "Done",
      changes: ["status: todo → done", "heading: Active → Done"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `${pluginBlock}## Active\n\n\n## Done\n- [x] A ✅ ${today()} ^aa\n`,
    )
  })

  it("treats a note whose kanban-plugin property has no value as a regular note", async () => {
    const block = "---\nkanban-plugin:\n---\n"
    const { vault, result } = await updateTaskInNote(
      `${block}## Active\n- [ ] A ^aa\n\n## Done\n`,
      { blockId: "aa", status: "done" },
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "A",
      block_id: "aa",
      heading: "Active",
      changes: ["status: todo → done"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `${block}## Active\n- [x] A ✅ ${today()} ^aa\n\n## Done\n`,
    )
  })

  it("updateTask refuses a delete that would leave --- lines it cannot keep at the top of the note", async () => {
    const vault = await createVault()
    const note = "- [ ] Gone 🏁 delete ^gone\n---\nJust a paragraph.\n---\nbody\n"
    await writeTestNote(vault, "tasks.md", note)

    const refusal = await captureRejection(
      taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "gone",
          status: "done",
        },
        logger,
      ),
    )

    expect(refusal).toBeInstanceOf(UnkeepableOpeningBlockError)
    expect(refusal).toEqual(
      new UnkeepableOpeningBlockError(
        "the note would open with a properties block the server cannot keep: properties block holds a single value, not key-value pairs (a --- line at the top and a later --- line make a properties block), so rewriting the note would delete it",
      ),
    )
    expect(await readTestNote(vault, "tasks.md")).toBe(note)
  })

  it("createTask refuses a note whose --- lines would become a block it cannot keep", async () => {
    const vault = await createVault()
    // The note has no block as written; the save drops one of its two BOMs,
    // so its opening --- lines would become one
    const note = `${BOM}${BOM}---\ntitle: [unclosed\n---\n- [ ] Kept task ^kept-task\n`
    await writeTestNote(vault, "tasks.md", note)

    const refusal = await captureRejection(
      taskMutations.createTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          description: "New task",
          blockId: "new-task",
        },
        logger,
      ),
    )

    expect(refusal).toBeInstanceOf(UnkeepableOpeningBlockError)
    expect(refusal).toEqual(
      new UnkeepableOpeningBlockError(
        "the note would open with a properties block the server cannot keep: properties block is not valid YAML at line 2, column 17: Flow sequence in block collection must be sufficiently indented and end with a ]",
      ),
    )
    expect(await readTestNote(vault, "tasks.md")).toBe(note)
  })
})

describe("a Kanban board whose properties block is not valid YAML", () => {
  const BROKEN_BOARD_BLOCK = "---\nkanban-plugin: board\ntitle: [unclosed\n---\n"
  const BROKEN_BOARD = `${BROKEN_BOARD_BLOCK}## Active\n- [ ] A ^aa\n\n## Done\n`

  it("moves a completed card to the done lane", async () => {
    const { vault, result } = await updateTaskInNote(BROKEN_BOARD, {
      blockId: "aa",
      status: "done",
    })

    expect(result).toEqual({
      path: "tasks.md",
      line: 8,
      description: "A",
      block_id: "aa",
      heading: "Done",
      changes: ["status: todo → done", "heading: Active → Done"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `${BROKEN_BOARD_BLOCK}## Active\n\n## Done\n- [x] A ✅ ${today()} ^aa\n`,
    )
  })

  it("refuses a new card without a heading", async () => {
    await expect(
      createTaskInNote(BROKEN_BOARD, { description: "B", blockId: "bb" }),
    ).rejects.toThrow(
      new Error("heading required for Kanban boards (note has kanban-plugin frontmatter)"),
    )
  })

  it("refuses a block id on a sub-task", async () => {
    await expect(
      createTaskInNote(BROKEN_BOARD, { description: "S", blockId: "ss", parentBlockId: "aa" }),
    ).rejects.toThrow(
      new Error(
        "blockId is not allowed on a sub-task on a Kanban board — the Kanban plugin copies an indented line's block ID onto its card when it saves the board",
      ),
    )
  })

  it("treats a broken block without a kanban-plugin line as a regular note's", async () => {
    const block = "---\ntitle: [unclosed\nnote: not a kanban-plugin: board\n---\n"
    const { vault, result } = await createTaskInNote(`${block}## Active\n- [ ] A ^aa\n`, {
      description: "B",
      blockId: "bb",
    })

    expect(result).toEqual({
      path: "tasks.md",
      line: 8,
      description: "B",
      block_id: "bb",
      heading: "Active",
      changes: [`created: (none) → ${today()}`],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `${block}## Active\n- [ ] A ^aa\n\n- [ ] B ➕ ${today()} ^bb\n`,
    )
  })
})

// ── Where the body starts, and the lines a write reports ─────────

/** Two tasks whose values differ, so a write that reads the wrong one shows it. */
const TWO_TASK_SECTION = "## Active\n- [ ] A ⏫ 🏁 delete ^aa\n\n\n- [ ] B ^bb\n"

/**
 * Notes whose properties block does not open or close on an exact `---` line.
 * B sits on line 8 of each. `prefixAfter` is what a task write leaves above
 * `## Active`, and `lineOfB` is B's line after the write.
 */
const ODD_BOUNDARY_NOTES = [
  {
    label: "a BOM before the opener",
    prefix: `${BOM}---\na: 1\n---\n`,
    prefixAfter: "---\na: 1\n---\n",
    lineOfB: 8,
  },
  {
    label: "a spaced opener, which starts no block",
    prefix: "--- \na: 1\n---\n",
    prefixAfter: "--- \na: 1\n---\n",
    lineOfB: 8,
  },
  {
    label: "a ---- closer",
    prefix: "---\na: 1\n----\n",
    prefixAfter: "---\na: 1\n---\n-\n",
    lineOfB: 9,
  },
  {
    label: "a closer with a trailing space",
    prefix: "---\na: 1\n--- \n",
    prefixAfter: "---\na: 1\n---\n \n",
    lineOfB: 9,
  },
]

describe("properties blocks that open or close on an odd line", () => {
  it.each(ODD_BOUNDARY_NOTES)(
    "completes B by block id on a note with $label",
    async ({ prefix, prefixAfter, lineOfB }) => {
      const { vault, result } = await updateTaskInNote(prefix + TWO_TASK_SECTION, {
        blockId: "bb",
        status: "done",
      })

      expect(result).toEqual({
        path: "tasks.md",
        line: lineOfB,
        description: "B",
        block_id: "bb",
        heading: "Active",
        changes: ["status: todo → done"],
      })
      expect(await readTestNote(vault, "tasks.md")).toBe(
        `${prefixAfter}## Active\n- [ ] A ⏫ 🏁 delete ^aa\n\n\n- [x] B ✅ ${today()} ^bb\n`,
      )
    },
  )

  it.each(ODD_BOUNDARY_NOTES)(
    "completes B by its line on a note with $label",
    async ({ prefix, prefixAfter, lineOfB }) => {
      const { vault, result } = await updateTaskInNote(prefix + TWO_TASK_SECTION, {
        line: 8,
        status: "done",
      })

      expect(result).toEqual({
        path: "tasks.md",
        line: lineOfB,
        description: "B",
        block_id: "bb",
        heading: "Active",
        changes: ["status: todo → done"],
      })
      expect(await readTestNote(vault, "tasks.md")).toBe(
        `${prefixAfter}## Active\n- [ ] A ⏫ 🏁 delete ^aa\n\n\n- [x] B ✅ ${today()} ^bb\n`,
      )
    },
  )

  it.each(ODD_BOUNDARY_NOTES)(
    "reports B's own prior priority on a note with $label",
    async ({ prefix, prefixAfter, lineOfB }) => {
      const { vault, result } = await updateTaskInNote(prefix + TWO_TASK_SECTION, {
        blockId: "bb",
        priority: "medium",
      })

      expect(result).toEqual({
        path: "tasks.md",
        line: lineOfB,
        description: "B",
        block_id: "bb",
        heading: "Active",
        changes: ["priority: (none) → medium"],
      })
      expect(await readTestNote(vault, "tasks.md")).toBe(
        `${prefixAfter}## Active\n- [ ] A ⏫ 🏁 delete ^aa\n\n\n- [ ] B 🔼 ^bb\n`,
      )
    },
  )

  it.each(ODD_BOUNDARY_NOTES)(
    "reports the line a created task lands on, on a note with $label",
    async ({ prefix, prefixAfter, lineOfB }) => {
      const { vault, result } = await createTaskInNote(prefix + TWO_TASK_SECTION, {
        description: "C",
        blockId: "cc",
        heading: "Active",
      })

      expect(result).toEqual({
        path: "tasks.md",
        line: lineOfB + 1,
        description: "C",
        block_id: "cc",
        heading: "Active",
        changes: [`created: (none) → ${today()}`],
      })
      expect(await readTestNote(vault, "tasks.md")).toBe(
        `${prefixAfter}## Active\n- [ ] A ⏫ 🏁 delete ^aa\n\n\n- [ ] B ^bb\n- [ ] C ➕ ${today()} ^cc\n`,
      )
    },
  )

  it("does not run A's recurrence rule when completing B on a BOM note", async () => {
    const { vault, result } = await updateTaskInNote(
      `${BOM}---\na: 1\n---\n## Active\n- [ ] A 🔁 every day 📅 2026-01-05 ^aa\n\n\n- [ ] B ^bb\n`,
      { blockId: "bb", status: "done" },
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 8,
      description: "B",
      block_id: "bb",
      heading: "Active",
      changes: ["status: todo → done"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `---\na: 1\n---\n## Active\n- [ ] A 🔁 every day 📅 2026-01-05 ^aa\n\n\n- [x] B ✅ ${today()} ^bb\n`,
    )
  })

  it("moves a completed card to the done lane when a sub-task sits three lines above it on a BOM board", async () => {
    // The properties block is three lines, so a body offset that ignores
    // the BOM reads the sub-task's values in place of B's
    const { vault, result } = await updateTaskInNote(
      `${BOM}---\nkanban-plugin: board\n---\n## Active\n- [ ] P ^pp\n  - [ ] child\n\n\n- [ ] B ^bb\n\n## Done\n`,
      { blockId: "bb", status: "done" },
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 11,
      description: "B",
      block_id: "bb",
      heading: "Done",
      changes: ["status: todo → done", "heading: Active → Done"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `---\nkanban-plugin: board\n---\n## Active\n- [ ] P ^pp\n  - [ ] child\n\n\n\n## Done\n- [x] B ✅ ${today()} ^bb\n`,
    )
  })
})

/** The write puts the closer's text past `---` on its own line, so every line
 *  of the body sits one lower on the note as written than on the note as read. */
const LOOSE_CLOSER_BLOCK = "---\na: 1\n----\n"
const LOOSE_CLOSER_BLOCK_AFTER_WRITE = "---\na: 1\n---\n-\n"

describe("lines reported when the write adds a line above the body", () => {
  it("reports a created task's line and its checklist lines in the written file", async () => {
    const { vault, result } = await createTaskInNote(
      `${LOOSE_CLOSER_BLOCK}## Active\n- [ ] A ^aa\n- [ ] B ^bb\n`,
      { description: "C", blockId: "cc", heading: "Active", subtasks: ["s1"] },
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 8,
      description: "C",
      block_id: "cc",
      heading: "Active",
      subtasks: [{ line: 9, description: "s1" }],
      changes: [`created: (none) → ${today()}`, "subtasks: 0 → 1"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `${LOOSE_CLOSER_BLOCK_AFTER_WRITE}## Active\n- [ ] A ^aa\n- [ ] B ^bb\n- [ ] C ➕ ${today()} ^cc\n  - [ ] s1\n`,
    )
  })

  it("reports added checklist lines in the written file", async () => {
    const { vault, result } = await updateTaskInNote(
      `${LOOSE_CLOSER_BLOCK}## Active\n- [ ] A ^aa\n- [ ] B ^bb\n`,
      { blockId: "bb", addSubtasks: ["s1"] },
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 7,
      description: "B",
      block_id: "bb",
      heading: "Active",
      subtasks: [{ line: 8, description: "s1" }],
      changes: ["subtasks: 0 → 1"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `${LOOSE_CLOSER_BLOCK_AFTER_WRITE}## Active\n- [ ] A ^aa\n- [ ] B ^bb\n  - [ ] s1\n`,
    )
  })

  it("reports a recurring task's next occurrence in the written file", async () => {
    const { vault, result } = await updateTaskInNote(
      `${LOOSE_CLOSER_BLOCK}- [ ] R 🔁 every week 📅 2026-01-05 ^rr\n`,
      { blockId: "rr", status: "done" },
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 6,
      description: "R",
      block_id: "rr",
      next_occurrence: { line: 5, description: "R", due: "2026-01-12" },
      changes: ["status: todo → done", "next_occurrence: (none) → line 5"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `${LOOSE_CLOSER_BLOCK_AFTER_WRITE}- [ ] R 🔁 every week 📅 2026-01-12\n- [x] R 🔁 every week 📅 2026-01-05 ✅ ${today()} ^rr\n`,
    )
  })

  it("reports every line when one call completes a recurring card, moves it to Done and adds a checklist", async () => {
    const { vault, result } = await updateTaskInNote(
      "---\nkanban-plugin: board\n----\n## Active\n- [ ] R 🔁 every week 📅 2026-01-05 ^rr\n\n## Done\n",
      { blockId: "rr", status: "done", addSubtasks: ["s1"] },
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 9,
      description: "R",
      block_id: "rr",
      heading: "Done",
      subtasks: [{ line: 10, description: "s1" }],
      next_occurrence: { line: 6, description: "R", due: "2026-01-12" },
      changes: [
        "status: todo → done",
        "heading: Active → Done",
        "subtasks: 0 → 1",
        "next_occurrence: (none) → line 6",
      ],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `---\nkanban-plugin: board\n---\n-\n## Active\n- [ ] R 🔁 every week 📅 2026-01-12\n\n## Done\n- [x] R 🔁 every week 📅 2026-01-05 ✅ ${today()} ^rr\n  - [ ] s1\n`,
    )
  })

  it("reports the next occurrence's line when a checklist is added in the same call", async () => {
    // The checklist lands below the spawn, so the spawn keeps its line, and
    // every reported line counts from the top of the note as written
    const { vault, result } = await updateTaskInNote(
      `${LOOSE_CLOSER_BLOCK}- [ ] R 🔁 every week 📅 2026-01-05 ^rr\n`,
      { blockId: "rr", status: "done", addSubtasks: ["s1"] },
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 6,
      description: "R",
      block_id: "rr",
      subtasks: [{ line: 7, description: "s1" }],
      next_occurrence: { line: 5, description: "R", due: "2026-01-12" },
      changes: ["status: todo → done", "subtasks: 0 → 1", "next_occurrence: (none) → line 5"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `${LOOSE_CLOSER_BLOCK_AFTER_WRITE}- [ ] R 🔁 every week 📅 2026-01-12\n- [x] R 🔁 every week 📅 2026-01-05 ✅ ${today()} ^rr\n  - [ ] s1\n`,
    )
  })

  it("reports a deleted recurring task's line below its spawn on the read offset, and the spawn's line in the written file", async () => {
    const { vault, result } = await updateTaskInNote(
      `${LOOSE_CLOSER_BLOCK}## Active\n- [ ] A 🔁 every week 📅 2026-01-05 🏁 delete ^aa\n- [ ] B ^bb\n`,
      { blockId: "aa", status: "done" },
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 6,
      description: "A",
      block_id: "aa",
      heading: "Active",
      next_occurrence: { line: 6, description: "A", due: "2026-01-12" },
      changes: [
        "status: todo → done",
        "next_occurrence: (none) → line 6",
        "on_completion: task removed (🏁 delete)",
      ],
      on_completion_applied: "delete",
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `${LOOSE_CLOSER_BLOCK_AFTER_WRITE}## Active\n- [ ] A 🔁 every week 🏁 delete 📅 2026-01-12\n- [ ] B ^bb\n`,
    )
  })

  it("reports a deleted task's line on the note as read", async () => {
    const { vault, result } = await updateTaskInNote(
      `${LOOSE_CLOSER_BLOCK}## Active\n- [ ] A 🏁 delete ^aa\n- [ ] B ^bb\n`,
      { blockId: "aa", status: "done" },
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "A",
      block_id: "aa",
      heading: "Active",
      changes: ["status: todo → done", "on_completion: task removed (🏁 delete)"],
      on_completion_applied: "delete",
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `${LOOSE_CLOSER_BLOCK_AFTER_WRITE}## Active\n- [ ] B ^bb\n`,
    )
  })

  it("finds a parent by its line on the note as read and reports the sub-task on the note as written", async () => {
    const { vault, result } = await createTaskInNote(
      `${LOOSE_CLOSER_BLOCK}## Active\n- [ ] P ^pp\n`,
      { description: "S", blockId: "ss", parentLine: 5 },
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 7,
      description: "S",
      block_id: "ss",
      heading: "Active",
      changes: [`created: (none) → ${today()}`],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `${LOOSE_CLOSER_BLOCK_AFTER_WRITE}## Active\n- [ ] P ^pp\n  - [ ] S ➕ ${today()} ^ss\n`,
    )
  })

  it("names a duplicate block id's lines on the note as read", async () => {
    const vault = await createVault()
    const note = `${LOOSE_CLOSER_BLOCK}- [ ] A ^dup\n- [ ] B ^dup\n`
    await writeTestNote(vault, "tasks.md", note)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "dup",
          status: "done",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('blockId "dup" matches 2 task lines (4, 5) in "tasks.md"'))
    expect(await readTestNote(vault, "tasks.md")).toBe(note)
  })
})

describe("a body that opens with --- lines below a properties block", () => {
  it("counts existing checklist items when the body opens with a pair of --- rules", async () => {
    // In the body, the --- lines are rules, not a second properties block
    const { vault, result } = await updateTaskInNote(
      "---\na: 1\n---\n---\n- [ ] P ^pp\n  - [ ] s1\n---\n",
      { blockId: "pp", addSubtasks: ["s2"] },
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "P",
      block_id: "pp",
      subtasks: [{ line: 7, description: "s2" }],
      changes: ["subtasks: 1 → 2"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      "---\na: 1\n---\n---\n- [ ] P ^pp\n  - [ ] s1\n  - [ ] s2\n---\n",
    )
  })

  it("counts existing checklist items when the body opens with --- and ends with ----", async () => {
    const { vault, result } = await updateTaskInNote(
      "---\na: 1\n---\n---\n- [ ] P ^pp\n  - [ ] s1\n----\n",
      { blockId: "pp", addSubtasks: ["s2"] },
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "P",
      block_id: "pp",
      subtasks: [{ line: 7, description: "s2" }],
      changes: ["subtasks: 1 → 2"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      "---\na: 1\n---\n---\n- [ ] P ^pp\n  - [ ] s1\n  - [ ] s2\n----\n",
    )
  })
})

describe("expected description", () => {
  it("refuses a stale line whose expected description belongs to the task one line below", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          line: 5,
          expectedDescription: "Walk the dog",
          status: "done",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('the task at line 5 in "tasks.md" has a different description'))
    expect(await readTestNote(vault, "tasks.md")).toBe(SIMPLE_NOTE)
  })

  it("applies the update when the trimmed expected description matches", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        line: 6,
        expectedDescription: "  Walk the dog \n",
        status: "done",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 6,
      description: "Walk the dog",
      block_id: "walk-dog",
      changes: ["status: todo → done"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      `---\ntitle: Tasks\n---\n\n- [ ] Buy groceries ➕ 2026-07-01\n- [x] Walk the dog ➕ 2026-07-02 ✅ ${today()} ^walk-dog\n- [x] Done task ➕ 2026-07-01 ✅ 2026-07-10\n`,
    )
  })

  it("compares against the description before a rename in the same call", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        line: 6,
        expectedDescription: "Walk the dog",
        description: "Walk the cat",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 6,
      description: "Walk the cat",
      block_id: "walk-dog",
      changes: ["description: Walk the dog → Walk the cat"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      SIMPLE_NOTE.replace("- [ ] Walk the dog ", "- [ ] Walk the cat "),
    )
  })

  it("matches a whitespace-only expected description against a task with no text", async () => {
    const vault = await createVault()
    const noTextNote = "---\ntitle: Tasks\n---\n\n- [ ] ➕ 2026-07-01 ^no-text\n"
    await writeTestNote(vault, "tasks.md", noTextNote)

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        line: 5,
        expectedDescription: "  ",
        priority: "high",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "",
      block_id: "no-text",
      changes: ["priority: (none) → high"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      "---\ntitle: Tasks\n---\n\n- [ ] ⏫ ➕ 2026-07-01 ^no-text\n",
    )
  })

  it("refuses a whitespace-only expected description for a task with text", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          line: 5,
          expectedDescription: "  ",
          status: "done",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('the task at line 5 in "tasks.md" has a different description'))
    expect(await readTestNote(vault, "tasks.md")).toBe(SIMPLE_NOTE)
  })

  it("refuses a blockId update whose task text no longer matches", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          blockId: "walk-dog",
          expectedDescription: "Walk the cat",
          priority: "high",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('the task at line 6 in "tasks.md" has a different description'))
    expect(await readTestNote(vault, "tasks.md")).toBe(SIMPLE_NOTE)
  })

  it("refuses a stale-line completion on a board before the lane move and checklist append", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "board.md", KANBAN_BOARD)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "board.md",
          line: 9,
          expectedDescription: "In-progress task",
          status: "done",
          heading: "Done",
          addSubtasks: ["Write the release notes"],
        },
        logger,
      ),
    ).rejects.toThrow(new Error('the task at line 9 in "board.md" has a different description'))
    expect(await readTestNote(vault, "board.md")).toBe(KANBAN_BOARD)
  })

  it("writes no next occurrence when a recurring task's line is stale", async () => {
    const vault = await createVault()
    const recurringBelowNote = `---
title: Tasks
---

- [ ] Feed the cat ➕ 2026-01-01
- [ ] Water plants 🔁 every week 📅 2026-01-05 ➕ 2026-01-01
`
    await writeTestNote(vault, "tasks.md", recurringBelowNote)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          line: 6,
          expectedDescription: "Feed the cat",
          status: "done",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('the task at line 6 in "tasks.md" has a different description'))
    expect(await readTestNote(vault, "tasks.md")).toBe(recurringBelowNote)
  })

  it("deletes nothing when a stale line points at a delete-on-completion task", async () => {
    const vault = await createVault()
    const deleteOnDoneNote = `---
title: Tasks
---

- [ ] Keep this task ➕ 2026-07-01
- [ ] Delete on done 🏁 delete ➕ 2026-07-02
`
    await writeTestNote(vault, "tasks.md", deleteOnDoneNote)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          line: 6,
          expectedDescription: "Keep this task",
          status: "done",
        },
        logger,
      ),
    ).rejects.toThrow(new Error('the task at line 6 in "tasks.md" has a different description'))
    expect(await readTestNote(vault, "tasks.md")).toBe(deleteOnDoneNote)
  })

  it("matches a Dataview task's parsed description, which keeps a mid-line completion field", async () => {
    const vault = await createVault()
    await writeTasksPluginConfig(vault, { taskFormat: "dataview" })
    await writeTestNote(
      vault,
      "tasks.md",
      "---\ntitle: Tasks\n---\n\n- [ ] Review [completion:: 2026-01-01] the draft [due:: 2026-02-01] ^review\n",
    )

    const result = await taskMutations.updateTask(
      {
        statusRegistry: DEFAULT_STATUS_REGISTRY,
        vaultPath: vault,
        path: "tasks.md",
        line: 5,
        expectedDescription: "Review [completion:: 2026-01-01] the draft",
        due: "2026-03-01",
      },
      logger,
    )

    expect(result).toEqual({
      path: "tasks.md",
      line: 5,
      description: "Review [completion:: 2026-01-01] the draft",
      block_id: "review",
      changes: ["due: 2026-02-01 → 2026-03-01"],
    })
    expect(await readTestNote(vault, "tasks.md")).toBe(
      "---\ntitle: Tasks\n---\n\n- [ ] Review [completion:: 2026-01-01] the draft [due:: 2026-03-01] ^review\n",
    )
  })

  it("does not count the expected description as a mutation", async () => {
    const vault = await createVault()
    await writeTestNote(vault, "tasks.md", SIMPLE_NOTE)

    await expect(
      taskMutations.updateTask(
        {
          statusRegistry: DEFAULT_STATUS_REGISTRY,
          vaultPath: vault,
          path: "tasks.md",
          line: 5,
          expectedDescription: "Buy groceries",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        "at least one mutation (status, priority, recurrence, onCompletion, heading, position, description, due, scheduled, start, created, taskId, dependsOn, addSubtasks, or assignBlockId) is required",
      ),
    )
    expect(await readTestNote(vault, "tasks.md")).toBe(SIMPLE_NOTE)
  })
})

describe("version history", () => {
  const BOARD = "# Tasks\n\n- [ ] Write the plan 🏁 delete ^plan\n"
  const statusRegistry = DEFAULT_STATUS_REGISTRY

  it("keeps the note's earlier text when a task is created", async () => {
    const {
      describeHistory,
      isUnchangedSinceLastRecord,
      startCall,
      vaultPath,
      writeOutsideServer,
    } = await createTestHistory()
    await writeOutsideServer("TASKS.md", BOARD)

    await recordedTaskMutations.createTask(
      {
        vaultPath,
        path: "TASKS.md",
        statusRegistry,
        description: "Review the plan",
        blockId: "review",
        changeRecorder: startCall("vault_create_task"),
      },
      logger,
    )

    expect(describeHistory("TASKS.md")).toEqual([
      { changeKind: "edited", path: "TASKS.md", tool: "vault_create_task", earlierText: BOARD },
    ])
    expect(await isUnchangedSinceLastRecord("TASKS.md")).toBe(true)
  })

  it.each([
    { label: "edited", update: { description: "Write the whole plan" } },
    { label: "deleted on completion", update: { status: "done" as const } },
  ])("keeps the note's earlier text when a task is $label", async ({ update }) => {
    const {
      describeHistory,
      isUnchangedSinceLastRecord,
      startCall,
      vaultPath,
      writeOutsideServer,
    } = await createTestHistory()
    await writeOutsideServer("TASKS.md", BOARD)

    await recordedTaskMutations.updateTask(
      {
        vaultPath,
        path: "TASKS.md",
        statusRegistry,
        blockId: "plan",
        ...update,
        changeRecorder: startCall("vault_update_task"),
      },
      logger,
    )

    expect(describeHistory("TASKS.md")).toEqual([
      { changeKind: "edited", path: "TASKS.md", tool: "vault_update_task", earlierText: BOARD },
    ])
    expect(await isUnchangedSinceLastRecord("TASKS.md")).toBe(true)
  })
})
