/** Version history over real HTTP: every tool that writes to the vault leaves a
 *  record that brings the earlier bytes back. */

import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import Database from "better-sqlite3"
import { DateTime } from "luxon"
import { z } from "zod"
import type { Client } from "@modelcontextprotocol/client"
import { TOOL_REGISTRY } from "../../vault-mcp/mcp-core/tool-registry.js"
import { ISO_TIMESTAMP_PATTERN } from "../helpers/iso-timestamp-pattern.js"
import { UUID_PATTERN } from "../helpers/uuid-pattern.js"
import { ONE_PIXEL_PNG_BASE64 } from "../helpers/binary-file-fixtures.js"
import { authorize, registerClient } from "./helpers/sign-in.js"
import {
  callTool,
  createTestClient,
  freePort,
  startServer,
  textContent,
  toolNames,
} from "./test-harness.js"
import type { TestProtocolVersion } from "./test-harness.js"

vi.setConfig({ testTimeout: 30_000 })

const APP_NAME = "integration-test"
const MEMBER_SECRET = "alice-secret-of-generated-length-".padEnd(64, "a")
const OWNER_TOKEN = "owner-token-of-generated-length-".padEnd(64, "o")

const versionSchema = z.object({
  operation_id: z.string(),
  changed_at: z.string(),
  tool: z.string(),
  member: z.string().optional(),
  app: z.string().optional(),
  path: z.string().optional(),
  change: z.string(),
  new_path: z.string().optional(),
  earlier_bytes: z.number().optional(),
})
const undoSchema = z.object({
  operation_id: z.string().optional(),
  files_undone: z.number(),
  files_not_undone: z.number(),
  files_unchanged: z.number(),
  not_undone: z.array(z.object({ path: z.string(), reason: z.string() })),
  undone: z.array(
    z.object({ path: z.string(), action: z.string(), new_path: z.string().optional() }),
  ),
})
type Undo = z.output<typeof undoSchema>

const versionListSchema = z.object({ versions: z.array(versionSchema), total: z.number() })
const operationFilesSchema = z.object({
  files: z.array(z.object({ path: z.string(), change: z.string() })),
  total: z.number(),
})
type Version = z.output<typeof versionSchema>

type VaultFiles = Readonly<Record<string, string>>

const writeVaultFiles = async (vaultPath: string, files: VaultFiles): Promise<void> => {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(vaultPath, path)), { recursive: true })
    await writeFile(join(vaultPath, path), content)
  }
}

/** Every file of a vault with its bytes, except the server's trash. */
const readVaultTree = async (vaultPath: string): Promise<Record<string, string>> => {
  const entries = await readdir(vaultPath, { recursive: true, withFileTypes: true })
  const filePaths = entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(vaultPath.length + 1))
    .filter((path) => !path.startsWith(".trash/"))
    .toSorted()
  const contents = await Promise.all(
    filePaths.map(async (path) => [path, await readFile(join(vaultPath, path), "base64")] as const),
  )
  return Object.fromEntries(contents)
}

const callOrThrow = async (
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<string> => {
  const result = await callTool({ client, name, args })
  const text = textContent(result)

  if (result.isError) throw new Error(`${name} failed: ${text}`)
  return text
}

const listVersions = async (client: Client, path: string): Promise<Version[]> => {
  const text = await callOrThrow(client, "vault_list_versions", { path })
  return versionListSchema.parse(JSON.parse(text)).versions
}

const requireNewestVersion = async (client: Client, path: string): Promise<Version> => {
  const [version] = await listVersions(client, path)

  if (!version) throw new Error(`no version of ${path}`)
  return version
}

const undoOperation = async (
  client: Client,
  operationId: string,
  args: Record<string, unknown> = {},
): Promise<Undo> => {
  const text = await callOrThrow(client, "vault_undo_operation", {
    operation_id: operationId,
    ...args,
  })
  return undoSchema.parse(JSON.parse(text))
}

/** The ID in the answer of a tool that returns the operation it made. */
const readOperationId = (answer: string): string => {
  return z.object({ operation_id: z.string() }).parse(JSON.parse(answer)).operation_id
}

const NOTE = "---\r\nstatus: draft\r\n---\r\n# Plan\r\n\r\nBody #history-tag line.\r\n"
const TASK_NOTE = "# Tasks\n\n- [ ] Write the plan ^plan\n"
const MEMORY_FILE = "# Habits\n\n## Style (newest first)\n\n- **2026-05-01**: Be plain\n"

type WriteCase = {
  tool: string
  label: string
  /** The files the call starts from. */
  files: VaultFiles
  args: Record<string, unknown>
  /** The path whose history the call adds to. */
  path: string
  change: "created" | "edited" | "moved" | "deleted"
}

/** At least one call for each tool that writes to the vault. Every case has its
 *  own file, so none reads another's history. */
const WRITE_CASES: readonly WriteCase[] = [
  {
    tool: "vault_write_note",
    label: "overwrites a note",
    files: { "write/Plan.md": NOTE },
    args: { path: "write/Plan.md", body: "New body.", overwrite: true },
    path: "write/Plan.md",
    change: "edited",
  },
  {
    tool: "vault_write_note",
    label: "creates a note",
    files: {},
    args: { path: "create/Plan.md", body: "New body." },
    path: "create/Plan.md",
    change: "created",
  },
  {
    tool: "vault_write_note",
    label: "starts a note from a template",
    files: { "template/Meeting.md": "# {{title}}\n" },
    args: { path: "template/Kickoff.md", template: "template/Meeting.md", body: "" },
    path: "template/Kickoff.md",
    change: "created",
  },
  {
    tool: "vault_patch_note",
    label: "patches a note",
    files: { "patch/Plan.md": NOTE },
    args: { path: "patch/Plan.md", operation: "append", heading: "Plan", content: "More." },
    path: "patch/Plan.md",
    change: "edited",
  },
  {
    tool: "vault_replace_in_note",
    label: "replaces text",
    files: { "replace/Plan.md": NOTE },
    args: { path: "replace/Plan.md", old_text: "Body", new_text: "New" },
    path: "replace/Plan.md",
    change: "edited",
  },
  {
    tool: "vault_replace_span",
    label: "replaces a span",
    files: { "replace-span/Plan.md": NOTE },
    args: { path: "replace-span/Plan.md", start_anchor: "Body", content: "New." },
    path: "replace-span/Plan.md",
    change: "edited",
  },
  {
    tool: "vault_delete_span",
    label: "deletes a span",
    files: { "delete-span/Plan.md": NOTE },
    args: { path: "delete-span/Plan.md", start_anchor: "Body" },
    path: "delete-span/Plan.md",
    change: "edited",
  },
  {
    tool: "vault_insert_at_anchor",
    label: "inserts a line",
    files: { "insert/Plan.md": NOTE },
    args: { path: "insert/Plan.md", anchor: "Body", position: "after", content: "New." },
    path: "insert/Plan.md",
    change: "edited",
  },
  {
    tool: "vault_update_properties",
    label: "merges properties",
    files: { "properties/Plan.md": NOTE },
    args: { path: "properties/Plan.md", properties: { status: "done" } },
    path: "properties/Plan.md",
    change: "edited",
  },
  {
    tool: "vault_update_properties",
    label: "replaces all properties",
    files: { "all-properties/Plan.md": NOTE },
    args: { path: "all-properties/Plan.md", properties: { status: "done" }, replace: true },
    path: "all-properties/Plan.md",
    change: "edited",
  },
  {
    tool: "vault_delete_note",
    label: "deletes a note",
    files: { "delete/Plan.md": NOTE },
    args: { path: "delete/Plan.md" },
    path: "delete/Plan.md",
    change: "deleted",
  },
  {
    tool: "vault_move_note",
    label: "moves a note",
    files: { "move/Plan.md": NOTE },
    args: { old_path: "move/Plan.md", new_path: "move/Roadmap.md" },
    path: "move/Plan.md",
    change: "moved",
  },
  {
    tool: "vault_rename_tag",
    label: "renames a tag",
    files: { "tag/Plan.md": "Body #only-here line.\n" },
    args: { from: "only-here", to: "renamed-here" },
    path: "tag/Plan.md",
    change: "edited",
  },
  {
    tool: "vault_create_task",
    label: "creates a task",
    files: { "create-task/Tasks.md": TASK_NOTE },
    args: { path: "create-task/Tasks.md", description: "Review", block_id: "review" },
    path: "create-task/Tasks.md",
    change: "edited",
  },
  {
    tool: "vault_update_task",
    label: "completes a task",
    files: { "update-task/Tasks.md": TASK_NOTE },
    args: { path: "update-task/Tasks.md", block_id: "plan", status: "done" },
    path: "update-task/Tasks.md",
    change: "edited",
  },
  {
    tool: "vault_update_memory",
    label: "adds a memory entry",
    files: { "About Me/Habits.md": MEMORY_FILE },
    args: { file: "Habits", section: "Style", entry: "Say it once" },
    path: "About Me/Habits.md",
    change: "edited",
  },
  {
    tool: "vault_delete_memory",
    label: "deletes a memory entry",
    files: { "About Me/Rules.md": MEMORY_FILE },
    args: { file: "Rules", section: "Style", date: "2026-05-01", entry: "Be plain" },
    path: "About Me/Rules.md",
    change: "edited",
  },
  {
    tool: "vault_write_file",
    label: "replaces a Canvas",
    files: { "file/Map.canvas": '{"nodes":[]}' },
    args: { path: "file/Map.canvas", content: '{"nodes":[],"edges":[]}', overwrite: true },
    path: "file/Map.canvas",
    change: "edited",
  },
  {
    tool: "vault_delete_file",
    label: "deletes a text file",
    files: { "delete-file/data.csv": "a,b\r\n1,2\r\n" },
    args: { path: "delete-file/data.csv" },
    path: "delete-file/data.csv",
    change: "deleted",
  },
  {
    tool: "vault_move_file",
    label: "moves a text file",
    files: { "move-file/data.csv": "a,b\r\n1,2\r\n" },
    args: { old_path: "move-file/data.csv", new_path: "move-file/moved.csv" },
    path: "move-file/data.csv",
    change: "moved",
  },
]

describe("every tool that writes to the vault", () => {
  let client: Client
  let vaultPath: string
  let cleanup: (() => Promise<void>) | undefined

  beforeAll(async () => {
    const server = await startServer(await freePort(), { UPLOAD_LINKS_ENABLED: "true" })
    vaultPath = server.vaultPath
    cleanup = server.cleanup
    client = await createTestClient(server.port)
  }, 30_000)

  afterAll(async () => {
    try {
      await client.close()
    } finally {
      await cleanup?.()
    }
  })

  it("has a case here, or a test of its own below", () => {
    const writeTools = TOOL_REGISTRY.filter((entry) => !entry.annotations.readOnlyHint).map(
      (entry) => entry.name,
    )
    const toolsWithOwnTest = [
      "vault_get_upload_link",
      "vault_restore_version",
      "vault_undo_operation",
    ]

    expect(
      [...new Set(WRITE_CASES.map(({ tool }) => tool)), ...toolsWithOwnTest].toSorted(),
    ).toEqual(writeTools.toSorted())
  })

  it.each(WRITE_CASES.filter(({ change }) => change !== "created"))(
    "$tool $label and leaves a version to go back to",
    async ({ tool, files, args, path, change }) => {
      await writeVaultFiles(vaultPath, files)
      const earlierContent = files[path] ?? "no file at the path"

      await callOrThrow(client, tool, args)

      expect(await listVersions(client, path)).toEqual([
        {
          operation_id: expect.stringMatching(UUID_PATTERN),
          changed_at: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
          tool,
          app: APP_NAME,
          change,
          ...(change === "moved" && { path, new_path: args.new_path }),
          earlier_bytes: Buffer.byteLength(earlierContent),
        },
      ])
      const { operation_id: operationId } = await requireNewestVersion(client, path)
      expect(
        await callOrThrow(client, "vault_read_version", { path, operation_id: operationId }),
      ).toBe(earlierContent)
      expect(
        await callOrThrow(client, "vault_restore_version", { path, operation_id: operationId }),
      ).toBe(`Restored ${path} (${Buffer.byteLength(earlierContent)} bytes)`)
      expect(await readFile(join(vaultPath, path), "utf8")).toBe(earlierContent)
    },
  )

  it.each(WRITE_CASES.filter(({ change }) => change === "created"))(
    "$tool $label and lists it as created, with no earlier text",
    async ({ tool, files, args, path }) => {
      await writeVaultFiles(vaultPath, files)

      await callOrThrow(client, tool, args)

      expect(await listVersions(client, path)).toEqual([
        {
          operation_id: expect.stringMatching(UUID_PATTERN),
          changed_at: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
          tool,
          app: APP_NAME,
          change: "created",
        },
      ])
    },
  )

  it("reads a version by lines, under the name the vault stores", async () => {
    await writeVaultFiles(vaultPath, { "paged/Plan.md": "one\ntwo\nthree\n" })
    await callOrThrow(client, "vault_delete_note", { path: "paged/Plan.md" })
    const { operation_id: operationId } = await requireNewestVersion(client, "paged/Plan.md")

    expect(
      await callOrThrow(client, "vault_read_version", {
        path: "paged\\Plan.md",
        operation_id: operationId,
        start_line: 2,
        limit: 1,
      }),
    ).toBe("paged/Plan.md — lines 2–2 of 3 (continue with start_line: 3)\ntwo")
  })

  it("records a file sent to an upload link under the tool that made the link", async () => {
    await writeVaultFiles(vaultPath, { "upload/data.csv": "a,b\n" })
    const link = z.object({ url: z.string(), headers: z.record(z.string(), z.string()) }).parse(
      JSON.parse(
        await callOrThrow(client, "vault_get_upload_link", {
          path: "upload/data.csv",
          overwrite: true,
        }),
      ),
    )

    const answer = await fetch(link.url, { method: "PUT", headers: link.headers, body: "c,d\n" })

    expect(answer.status).toBe(200)
    expect(await requireNewestVersion(client, "upload/data.csv")).toEqual({
      operation_id: expect.stringMatching(UUID_PATTERN),
      changed_at: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
      tool: "vault_get_upload_link",
      app: APP_NAME,
      change: "edited",
      earlier_bytes: 4,
    })
  })

  it("lists an image's changes without an earlier text", async () => {
    await callOrThrow(client, "vault_write_file", {
      path: "image/dot.png",
      content: ONE_PIXEL_PNG_BASE64,
    })
    await callOrThrow(client, "vault_delete_file", { path: "image/dot.png" })

    const versions = await listVersions(client, "image/dot.png")

    expect(
      versions.map(({ change, earlier_bytes: earlierBytes }) => ({ change, earlierBytes })),
    ).toEqual([
      { change: "deleted", earlierBytes: undefined },
      { change: "created", earlierBytes: undefined },
    ])
  })

  it("takes a restore back with another restore", async () => {
    await writeVaultFiles(vaultPath, { "restore/Plan.md": "first\n" })
    await callOrThrow(client, "vault_write_note", {
      path: "restore/Plan.md",
      body: "second\n",
      overwrite: true,
    })
    const restoreNewest = async (): Promise<void> => {
      const { operation_id: operationId } = await requireNewestVersion(client, "restore/Plan.md")
      await callOrThrow(client, "vault_restore_version", {
        path: "restore/Plan.md",
        operation_id: operationId,
      })
    }

    await restoreNewest()
    expect(await readFile(join(vaultPath, "restore/Plan.md"), "utf8")).toBe("first\n")
    await restoreNewest()
    expect(await readFile(join(vaultPath, "restore/Plan.md"), "utf8")).toBe("second\n")

    const versions = await listVersions(client, "restore/Plan.md")
    expect(versions.map(({ tool }) => tool)).toEqual([
      "vault_restore_version",
      "vault_restore_version",
      "vault_write_note",
    ])
  })

  it("lists every file of one operation, enough to undo it by hand", async () => {
    // More notes than the 100 that vault_rename_tag's own answer names
    const taggedNotes = Object.fromEntries(
      Array.from({ length: 120 }, (_, index) => [`undo/${index}.md`, `Note ${index} #undo-me\n`]),
    )
    await writeVaultFiles(vaultPath, {
      ...taggedNotes,
      "undo/Moved.md": "Moved [[Moved#Goals]]\n",
      "undo/Home.md": "[[Moved]]\n",
    })
    // The move finds its backlinks through the index
    await vi.waitFor(
      async () => {
        const text = await callOrThrow(client, "vault_get_backlinks", { path: "undo/Moved.md" })
        expect(JSON.parse(text)).toMatchObject({ count: 2 })
      },
      { timeout: 15_000 },
    )
    const treeBefore = await readVaultTree(vaultPath)
    const undoNewestOperation = async (): Promise<number> => {
      const newest = z
        .object({ operations: z.array(z.object({ operation_id: z.string() })) })
        .parse(JSON.parse(await callOrThrow(client, "vault_list_versions", { limit: 1 })))
      const operationId = newest.operations[0]?.operation_id
      const { files, total } = operationFilesSchema.parse(
        JSON.parse(
          await callOrThrow(client, "vault_list_versions", {
            operation_id: operationId,
            limit: 1000,
          }),
        ),
      )
      for (const { path } of files) {
        await callOrThrow(client, "vault_restore_version", { path, operation_id: operationId })
      }
      return total
    }

    await callOrThrow(client, "vault_rename_tag", { from: "undo-me", to: "undone" })
    expect(await readVaultTree(vaultPath)).not.toEqual(treeBefore)
    expect(await undoNewestOperation()).toBe(120)
    expect(await readVaultTree(vaultPath)).toEqual(treeBefore)

    await callOrThrow(client, "vault_move_note", {
      old_path: "undo/Moved.md",
      new_path: "undo/Renamed.md",
    })
    expect(await readVaultTree(vaultPath)).not.toEqual(treeBefore)
    expect(await undoNewestOperation()).toBe(2)
    await callOrThrow(client, "vault_delete_note", { path: "undo/Renamed.md" })
    expect(await readVaultTree(vaultPath)).toEqual(treeBefore)
  })

  it("keeps the versions out of search, listings and the vault folder", async () => {
    await writeVaultFiles(vaultPath, { "hidden/Plan.md": "The word quorvashin was here.\n" })
    await callOrThrow(client, "vault_write_note", {
      path: "hidden/Plan.md",
      body: "Rewritten.\n",
      overwrite: true,
    })

    await vi.waitFor(
      async () => {
        const found = await callOrThrow(client, "vault_search", { query: "Rewritten" })
        expect(found).toContain("hidden/Plan.md")
      },
      { timeout: 15_000 },
    )
    const search = z
      .object({ results: z.array(z.unknown()) })
      .parse(JSON.parse(await callOrThrow(client, "vault_search", { query: "quorvashin" })))
    const files = await callOrThrow(client, "vault_list_files", { limit: 1000 })
    const vaultPaths = Object.keys(await readVaultTree(vaultPath))

    expect(search.results).toEqual([])
    expect(files).not.toContain("history")
    expect(vaultPaths.filter((path) => path.includes("history"))).toEqual([])
  })
})

const PROTOCOLS: readonly { protocolVersion: TestProtocolVersion }[] = [
  { protocolVersion: "2025-11-25" },
  { protocolVersion: "2026-07-28" },
]

/** Two notes of one name, so that a bare link reaches another note when one of them
 *  moves, with every kind of file that a tag merge or a move changes. */
const LINKED_VAULT: VaultFiles = {
  "A/Note.md": "I am [[Note]], tagged #topic/part.\n",
  "C/Note.md": "Another note.\n",
  "Bare.md": "---\r\ntags: [topic, subject]\r\n---\r\nSee [[A/Note]] and [text](A/Note.md).\r\n",
  "A/Near.md": "\u{feff}Near [[Note#Part|alias]] #topic\n",
  "Board.canvas":
    '{"nodes":[{"id":"1","type":"file","file":"A/Note.md","x":0,"y":0,"width":400,"height":400}],"edges":[]}',
  "Other.md": "No tag and no link.\n",
}

/** Waits until the index holds the links to a note, which a move reads. */
const waitForBacklinks = async (client: Client, path: string, count: number): Promise<void> => {
  await vi.waitFor(
    async () => {
      const text = await callOrThrow(client, "vault_get_backlinks", { path })
      expect(JSON.parse(text)).toMatchObject({ count })
    },
    { timeout: 15_000 },
  )
}

describe.each(PROTOCOLS)(
  "an undo of a whole operation under protocol $protocolVersion",
  ({ protocolVersion }) => {
    let client: Client
    let vaultPath: string
    let cleanup: (() => Promise<void>) | undefined

    beforeAll(async () => {
      const server = await startServer(await freePort(), { UPLOAD_LINKS_ENABLED: "true" })
      vaultPath = server.vaultPath
      cleanup = server.cleanup
      client = await createTestClient(server.port, { protocolVersion })
    }, 30_000)

    afterAll(async () => {
      try {
        await client.close()
      } finally {
        await cleanup?.()
      }
    })

    it.each(WRITE_CASES)(
      "gives the vault from before $tool $label",
      async ({ tool, files, args, path }) => {
        await writeVaultFiles(vaultPath, files)
        const treeBefore = await readVaultTree(vaultPath)
        await callOrThrow(client, tool, args)
        const treeAfterCall = await readVaultTree(vaultPath)
        const { operation_id: operationId } = await requireNewestVersion(client, path)

        const { files_undone: filesUndone, not_undone: notUndone } = await undoOperation(
          client,
          operationId,
        )

        expect(treeAfterCall).not.toEqual(treeBefore)
        expect({ filesUndone, notUndone }).toEqual({ filesUndone: 1, notUndone: [] })
        expect(await readVaultTree(vaultPath)).toEqual(treeBefore)
      },
    )

    it("gives the text back that an upload replaced", async () => {
      await writeVaultFiles(vaultPath, { "upload/data.csv": "a,b\n" })
      const link = z.object({ url: z.string(), headers: z.record(z.string(), z.string()) }).parse(
        JSON.parse(
          await callOrThrow(client, "vault_get_upload_link", {
            path: "upload/data.csv",
            overwrite: true,
          }),
        ),
      )
      await fetch(link.url, { method: "PUT", headers: link.headers, body: "c,d\n" })
      const upload = await requireNewestVersion(client, "upload/data.csv")

      await undoOperation(client, upload.operation_id)

      expect(upload.tool).toBe("vault_get_upload_link")
      expect(await readFile(join(vaultPath, "upload/data.csv"), "utf8")).toBe("a,b\n")
    })

    it("previews a tag merge's undo, then makes it, by the ID the merge returned", async () => {
      await writeVaultFiles(vaultPath, LINKED_VAULT)
      const treeBefore = await readVaultTree(vaultPath)
      const mergeId = readOperationId(
        await callOrThrow(client, "vault_rename_tag", {
          from: "topic",
          to: "subject",
          merge: true,
        }),
      )
      const treeAfterMerge = await readVaultTree(vaultPath)

      const preview = await undoOperation(client, mergeId, { dry_run: true })
      const treeAfterPreview = await readVaultTree(vaultPath)
      const undo = await undoOperation(client, mergeId)
      const treeAfterUndo = await readVaultTree(vaultPath)
      const undoId = undo.operation_id ?? "no operation"
      await undoOperation(client, undoId)

      expect(preview).toEqual({
        files_undone: 3,
        files_not_undone: 0,
        files_unchanged: 0,
        not_undone: [],
        undone: [
          { path: "A/Near.md", action: "text_restored" },
          { path: "A/Note.md", action: "text_restored" },
          { path: "Bare.md", action: "text_restored" },
        ],
      })
      expect(undo).toEqual({ ...preview, operation_id: expect.stringMatching(UUID_PATTERN) })
      expect(treeAfterMerge).not.toEqual(treeBefore)
      expect(treeAfterPreview).toEqual(treeAfterMerge)
      expect(treeAfterUndo).toEqual(treeBefore)
      // The undo of the undo gives the merge back
      expect(await readVaultTree(vaultPath)).toEqual(treeAfterMerge)
      await undoOperation(client, mergeId)
      expect(await readVaultTree(vaultPath)).toEqual(treeBefore)
    })

    it("leaves a note alone that was edited since a tag merge, and names it", async () => {
      await writeVaultFiles(vaultPath, {
        "edited/One.md": "One #edited-since\n",
        "edited/Two.md": "Two #edited-since\n",
      })
      const renameId = readOperationId(
        await callOrThrow(client, "vault_rename_tag", { from: "edited-since", to: "renamed" }),
      )
      await writeVaultFiles(vaultPath, { "edited/Two.md": "Two #renamed, and more.\n" })

      const undo = await undoOperation(client, renameId)

      expect(undo).toEqual({
        operation_id: expect.stringMatching(UUID_PATTERN),
        files_undone: 1,
        files_not_undone: 1,
        files_unchanged: 0,
        not_undone: [{ path: "edited/Two.md", reason: "it was changed since" }],
        undone: [{ path: "edited/One.md", action: "text_restored" }],
      })
      expect(await readFile(join(vaultPath, "edited/One.md"), "utf8")).toBe("One #edited-since\n")
      expect(await readFile(join(vaultPath, "edited/Two.md"), "utf8")).toBe(
        "Two #renamed, and more.\n",
      )
    })

    it("moves a note back with its links, and keeps what was written since", async () => {
      await writeVaultFiles(vaultPath, LINKED_VAULT)
      await waitForBacklinks(client, "A/Note.md", 4)
      const treeBefore = await readVaultTree(vaultPath)
      const moveId = readOperationId(
        await callOrThrow(client, "vault_move_note", {
          old_path: "A/Note.md",
          new_path: "Z/Renamed.md",
        }),
      )
      await writeVaultFiles(vaultPath, {
        "Bare.md": "Edited since: [[Z/Renamed]].\n",
        "Since.md": "Written since: [[Z/Renamed|it]].\n",
      })

      const { undone, not_undone: notUndone } = await undoOperation(client, moveId)

      expect(notUndone).toEqual([
        {
          path: "Bare.md",
          reason:
            "it was changed since, so it keeps its text; any link in it to the moved file is updated",
        },
      ])
      expect(undone).toEqual([
        { path: "Z/Renamed.md", action: "moved_back", new_path: "A/Note.md" },
        { path: "A/Near.md", action: "text_restored" },
        { path: "Board.canvas", action: "text_restored" },
        { path: "Since.md", action: "links_updated" },
      ])
      const {
        "Bare.md": bareNote,
        "Since.md": sinceNote,
        ...others
      } = await readVaultTree(vaultPath)
      const { "Bare.md": _bareNoteBefore, ...othersBefore } = treeBefore
      expect(others).toEqual(othersBefore)
      expect(Buffer.from(bareNote ?? "", "base64").toString()).toBe("Edited since: [[A/Note]].\n")
      expect(Buffer.from(sinceNote ?? "", "base64").toString()).toBe(
        "Written since: [[A/Note|it]].\n",
      )
    })
  },
)

it.each(PROTOCOLS)(
  "records the member and the app under protocol $protocolVersion",
  async ({ protocolVersion }) => {
    const port = await freePort()
    const server = await startServer(port, {
      MCP_AUTH_TOKEN: OWNER_TOKEN,
      MEMBER_SECRETS: `alice:${MEMBER_SECRET}`,
    })
    onTestFinished(server.cleanup)
    const tokens = await authorize({
      port,
      client: await registerClient(port),
      authToken: MEMBER_SECRET,
    })
    const client = await createTestClient(port, { bearer: tokens.access_token, protocolVersion })
    onTestFinished(() => client.close())

    await callOrThrow(client, "vault_write_note", { path: "Plan.md", body: "New.\n" })

    expect(await requireNewestVersion(client, "Plan.md")).toEqual({
      operation_id: expect.stringMatching(UUID_PATTERN),
      changed_at: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
      tool: "vault_write_note",
      member: "alice",
      app: APP_NAME,
      change: "created",
    })
  },
)

/** A data folder and a vault that outlive one server. */
const createLastingFolders = async (): Promise<{ vaultPath: string; dataDir: string }> => {
  const rootPath = await mkdtemp(join(tmpdir(), "vc-history-"))
  onTestFinished(() => rm(rootPath, { recursive: true, force: true }))
  const vaultPath = join(rootPath, "vault")
  const dataDir = join(rootPath, "data")
  await mkdir(vaultPath)
  await mkdir(dataDir)
  return { vaultPath, dataDir }
}

/** Runs `work` with a client of a server over the lasting folders, then stops
 *  the server. */
const withServer = async <T>(
  { vaultPath, dataDir }: { vaultPath: string; dataDir: string },
  env: Record<string, string>,
  work: (client: Client) => Promise<T>,
): Promise<T> => {
  const server = await startServer(await freePort(), {
    VAULT_PATH: vaultPath,
    INDEX_DB_PATH: join(dataDir, "search.db"),
    ...env,
  })
  try {
    const client = await createTestClient(server.port)
    try {
      return await work(client)
    } finally {
      await client.close()
    }
  } finally {
    await server.cleanup()
  }
}

describe("across restarts", () => {
  it("keeps the versions, and serves no version tool while the setting is off", async () => {
    const folders = await createLastingFolders()
    await writeVaultFiles(folders.vaultPath, { "Plan.md": "first\n" })
    const overwrite = (client: Client, body: string): Promise<string> => {
      return callOrThrow(client, "vault_write_note", { path: "Plan.md", body, overwrite: true })
    }

    await withServer(folders, {}, (client) => overwrite(client, "second\n"))
    const toolsWhileOff = await withServer(
      folders,
      { VERSION_HISTORY_ENABLED: "false" },
      async (client) => {
        await overwrite(client, "third\n")
        return toolNames(client)
      },
    )
    const versions = await withServer(folders, {}, async (client) => {
      return listVersions(client, "Plan.md")
    })

    expect(toolsWhileOff.filter((name) => /version/.test(name))).toEqual([])
    // The write made while the setting was off has no entry
    expect(versions.map(({ change, earlier_bytes: bytes }) => ({ change, bytes }))).toEqual([
      { change: "edited", bytes: 6 },
    ])
  }, 60_000)

  it("lists and reads versions in read-only mode, with no restore", async () => {
    const folders = await createLastingFolders()
    await writeVaultFiles(folders.vaultPath, { "Plan.md": "first\n" })
    await withServer(folders, {}, (client) => {
      return callOrThrow(client, "vault_delete_note", { path: "Plan.md" })
    })

    const { tools, text } = await withServer(folders, { READONLY_MODE: "true" }, async (client) => {
      const { operation_id: operationId } = await requireNewestVersion(client, "Plan.md")
      return {
        tools: await toolNames(client),
        text: await callOrThrow(client, "vault_read_version", {
          path: "Plan.md",
          operation_id: operationId,
        }),
      }
    })

    expect(tools.filter((name) => /version/.test(name))).toEqual([
      "vault_list_versions",
      "vault_read_version",
    ])
    expect(text).toBe("first\n")
  }, 60_000)

  it("undoes a tag merge and a move of the server that ran before", async () => {
    const folders = await createLastingFolders()
    await writeVaultFiles(folders.vaultPath, LINKED_VAULT)
    const treeBefore = await readVaultTree(folders.vaultPath)
    // The first start would add the memory folder's starter files to the vault
    const env = { MEMORY_ENABLED: "false" }
    await withServer(folders, env, async (client) => {
      await waitForBacklinks(client, "A/Note.md", 4)
      await callOrThrow(client, "vault_rename_tag", { from: "topic", to: "subject", merge: true })
      await callOrThrow(client, "vault_move_note", {
        old_path: "A/Note.md",
        new_path: "Z/Renamed.md",
      })
    })
    const treeAfterCalls = await readVaultTree(folders.vaultPath)

    await withServer(folders, env, async (client) => {
      const listing = z
        .object({ operations: z.array(z.object({ operation_id: z.string(), tool: z.string() })) })
        .parse(JSON.parse(await callOrThrow(client, "vault_list_versions", {})))
      expect(listing.operations.map(({ tool }) => tool)).toEqual([
        "vault_move_note",
        "vault_rename_tag",
      ])

      for (const { operation_id: operationId } of listing.operations) {
        await undoOperation(client, operationId)
      }
    })

    expect(treeAfterCalls).not.toEqual(treeBefore)
    expect(await readVaultTree(folders.vaultPath)).toEqual(treeBefore)
  }, 60_000)

  it("expires old versions at the start, with the setting off too", async () => {
    const folders = await createLastingFolders()
    const historyPath = join(folders.dataDir, "history.db")
    await withServer(folders, {}, (client) => {
      return callOrThrow(client, "vault_write_note", { path: "Plan.md", body: "first\n" })
    })
    const db = new Database(historyPath)
    db.prepare("UPDATE operations SET started_at = ?").run(
      DateTime.now().minus({ days: 31 }).toMillis(),
    )
    db.close()

    await withServer(folders, { VERSION_HISTORY_ENABLED: "false" }, async () => {
      // Once its last version has expired, the file of a history that is off goes
      await vi.waitFor(() => expect(existsSync(historyPath)).toBe(false), { timeout: 15_000 })
    })
  }, 60_000)

  it("starts a new history when the file is damaged, and keeps the old one beside it", async () => {
    const folders = await createLastingFolders()
    await writeVaultFiles(folders.vaultPath, { "Plan.md": "first\n" })
    await writeFile(join(folders.dataDir, "history.db"), "no database")

    const version = await withServer(folders, {}, async (client) => {
      await callOrThrow(client, "vault_delete_note", { path: "Plan.md" })
      return requireNewestVersion(client, "Plan.md")
    })

    expect(version.change).toBe("deleted")
    expect(await readFile(join(folders.dataDir, "history.damaged.db"), "utf8")).toBe("no database")
  }, 60_000)
})

describe("FILE_TOOLS_ENABLED=false", () => {
  it("leaves files that are no notes out of the version tools", async () => {
    const folders = await createLastingFolders()
    await writeVaultFiles(folders.vaultPath, { "Map.canvas": "{}", "Plan.md": "first\n" })
    await withServer(folders, {}, async (client) => {
      await callOrThrow(client, "vault_delete_file", { path: "Map.canvas" })
      await callOrThrow(client, "vault_delete_note", { path: "Plan.md" })
    })

    const { operations, canvasResult } = await withServer(
      folders,
      { FILE_TOOLS_ENABLED: "false" },
      async (client) => ({
        operations: JSON.parse(await callOrThrow(client, "vault_list_versions", {})),
        canvasResult: await callTool({
          client,
          name: "vault_list_versions",
          args: { path: "Map.canvas" },
        }),
      }),
    )

    expect(operations).toEqual({
      operations: [
        {
          operation_id: expect.stringMatching(UUID_PATTERN),
          changed_at: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
          tool: "vault_delete_note",
          app: APP_NAME,
          file_count: 1,
          first_paths: ["Plan.md"],
        },
      ],
      total: 1,
    })
    expect(canvasResult).toEqual({
      content: [{ type: "text", text: '[Error]: path must end in ".md" (received "Map.canvas")' }],
      isError: true,
    })
  }, 60_000)
})
