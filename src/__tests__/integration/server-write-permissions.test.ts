/** What each write-permission setting leaves on disk: READONLY_MODE,
 *  DISABLED_TOOLS, PROTECTED_PATHS and WRITABLE_FOLDERS. Every write tool is
 *  called on a running server, and the whole vault is compared before and after,
 *  because a list of served tools does not show what happened to the files. */

import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/client"
import type { Client } from "@modelcontextprotocol/client"
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest"
import { z } from "zod"
import { TOOL_REGISTRY } from "../../vault-mcp/mcp-core/tool-registry.js"
import { listChangedPaths, readFolderTree } from "../helpers/folder-tree.js"
import type { FolderTree } from "../helpers/folder-tree.js"
import {
  callTool,
  createTestClient,
  freePort,
  startServer,
  startServerExpectingFailure,
  textContent,
  toolNames,
} from "./test-harness.js"

const NOTE_TEXT = "---\nstatus: open\n---\n## Log\n\n- [ ] First ^first\n\nold text\n"
const ROWS_TEXT = "a,b\n1,2\n"
const FACTS_TEXT = "## Facts (newest first)\n\n- **2026-01-02**: First\n- **2026-01-01**: Second\n"

/** One call of a tool that writes the path it is given. */
type GivenPathCall = Readonly<{
  label: string
  tool: string
  /** The file the call names, in the folder under test. No two calls share one,
   *  so no call depends on what another left. */
  fileName: string
  /** What the file holds before the call. A call without it creates the file. */
  existingText?: string
  args: (path: string) => Record<string, unknown>
  /** What an allowed call does to the file; an upload link writes nothing until
   *  it is used. */
  effect: "writes" | "deletes" | "nothing yet"
}>

const GIVEN_PATH_CALLS: readonly GivenPathCall[] = [
  {
    label: "vault_write_note, a new note",
    tool: "vault_write_note",
    fileName: "new.md",
    args: (path) => ({ path, body: "text" }),
    effect: "writes",
  },
  {
    label: "vault_write_note, an overwrite",
    tool: "vault_write_note",
    fileName: "overwritten.md",
    existingText: NOTE_TEXT,
    args: (path) => ({ path, body: "text", overwrite: true }),
    effect: "writes",
  },
  {
    label: "vault_write_note, from a template",
    tool: "vault_write_note",
    fileName: "from-template.md",
    args: (path) => ({ path, body: "", template: "Templates/Meeting.md" }),
    effect: "writes",
  },
  {
    label: "vault_update_properties, a merge",
    tool: "vault_update_properties",
    fileName: "merged.md",
    existingText: NOTE_TEXT,
    args: (path) => ({ path, properties: { status: "done" } }),
    effect: "writes",
  },
  {
    label: "vault_update_properties, a replacement",
    tool: "vault_update_properties",
    fileName: "replaced.md",
    existingText: NOTE_TEXT,
    args: (path) => ({ path, properties: { status: "done" }, replace: true }),
    effect: "writes",
  },
  {
    label: "vault_patch_note",
    tool: "vault_patch_note",
    fileName: "patched.md",
    existingText: NOTE_TEXT,
    args: (path) => ({ path, operation: "append", content: "more" }),
    effect: "writes",
  },
  {
    label: "vault_replace_in_note",
    tool: "vault_replace_in_note",
    fileName: "reworded.md",
    existingText: NOTE_TEXT,
    args: (path) => ({ path, old_text: "old text", new_text: "new text" }),
    effect: "writes",
  },
  {
    label: "vault_delete_span",
    tool: "vault_delete_span",
    fileName: "shortened.md",
    existingText: NOTE_TEXT,
    args: (path) => ({ path, start_anchor: "old text" }),
    effect: "writes",
  },
  {
    label: "vault_replace_span",
    tool: "vault_replace_span",
    fileName: "respanned.md",
    existingText: NOTE_TEXT,
    args: (path) => ({ path, start_anchor: "old text", content: "new text" }),
    effect: "writes",
  },
  {
    label: "vault_insert_at_anchor",
    tool: "vault_insert_at_anchor",
    fileName: "extended.md",
    existingText: NOTE_TEXT,
    args: (path) => ({ path, anchor: "old text", position: "after", content: "more" }),
    effect: "writes",
  },
  {
    label: "vault_create_task",
    tool: "vault_create_task",
    fileName: "task-added.md",
    existingText: NOTE_TEXT,
    args: (path) => ({ path, description: "Second", block_id: "second" }),
    effect: "writes",
  },
  {
    label: "vault_update_task",
    tool: "vault_update_task",
    fileName: "task-changed.md",
    existingText: NOTE_TEXT,
    args: (path) => ({ path, block_id: "first", description: "Changed" }),
    effect: "writes",
  },
  {
    label: "vault_delete_note",
    tool: "vault_delete_note",
    fileName: "deleted.md",
    existingText: NOTE_TEXT,
    args: (path) => ({ path, prune_empty_folders: true }),
    effect: "deletes",
  },
  {
    label: "vault_write_file",
    tool: "vault_write_file",
    fileName: "written.csv",
    existingText: ROWS_TEXT,
    args: (path) => ({ path, content: "c,d\n", overwrite: true }),
    effect: "writes",
  },
  {
    label: "vault_delete_file",
    tool: "vault_delete_file",
    fileName: "deleted.csv",
    existingText: ROWS_TEXT,
    args: (path) => ({ path, prune_empty_folders: true }),
    effect: "deletes",
  },
  {
    label: "vault_get_upload_link",
    tool: "vault_get_upload_link",
    fileName: "linked.csv",
    args: (path) => ({ path }),
    effect: "nothing yet",
  },
]

const MEMORY_CALLS = [
  {
    tool: "vault_update_memory",
    fileName: "Added.md",
    args: { file: "Added", section: "Facts (newest first)", entry: "Third" },
  },
  {
    tool: "vault_delete_memory",
    fileName: "Removed.md",
    args: {
      file: "Removed",
      section: "Facts (newest first)",
      date: "2026-01-01",
      entry: "Second",
    },
  },
]

/** Each of these changes `Projects/Hub.md`, which links to the moved entries and
 *  holds the tag. */
const OTHER_NOTES_CALLS = [
  {
    tool: "vault_move_note",
    args: { old_path: "Inbox/moved.md", new_path: "Inbox/moved-away.md" },
  },
  {
    tool: "vault_move_file",
    args: { old_path: "Inbox/moved.csv", new_path: "Inbox/moved-away.csv" },
  },
  { tool: "vault_rename_tag", args: { from: "topic", to: "subject" } },
]

const HUB_TEXT = "[[Inbox/moved]] ![[Inbox/moved.csv]] #topic\n"

/** Every write tool with the arguments of one call that would change `Projects`
 *  or the memory folder. */
const CALLS_THAT_CHANGE_THE_VAULT = [
  ...GIVEN_PATH_CALLS.map(({ tool, args, fileName }) => {
    return { tool, args: args(`Projects/${fileName}`) }
  }),
  ...MEMORY_CALLS,
  ...OTHER_NOTES_CALLS,
]

const WRITE_TOOLS = TOOL_REGISTRY.filter((entry) => !entry.annotations.readOnlyHint).map(
  (entry) => entry.name,
)

type PermissionServer = Readonly<{
  client: Client
  port: number
  vaultPath: string
  outsideFolder: string
  /** The vault as it was before the server started. */
  treeBeforeStart: FolderTree
  /** Everything a call could reach: the vault, and the folder outside it that
   *  `Inbox/shared` links to. */
  readTrees: () => Promise<Readonly<{ vault: FolderTree; outside: FolderTree }>>
  cleanup: () => Promise<void>
}>

const writeFiles = async (folder: string, files: Readonly<Record<string, string>>) => {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true })
    await writeFile(join(folder, path), text, "utf8")
  }
}

/** Starts a server on a vault whose `Inbox` and `Projects` hold the same files,
 *  with a link from `Inbox/shared` to a folder outside the vault that holds
 *  them as well. */
const startPermissionServer = async (
  env: Record<string, string>,
  { withMemoryFolder = true }: { withMemoryFolder?: boolean } = {},
): Promise<PermissionServer> => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "write-permissions-"))
  const sourceVault = join(sourceRoot, "vault")
  const outsideFolder = join(sourceRoot, "outside")
  const existingFiles = Object.fromEntries(
    GIVEN_PATH_CALLS.flatMap(({ fileName, existingText }) => {
      return existingText === undefined ? [] : [[fileName, existingText]]
    }),
  )

  await writeFiles(join(sourceVault, "Projects"), { ...existingFiles, "Hub.md": HUB_TEXT })
  await writeFiles(join(sourceVault, "Inbox"), {
    ...existingFiles,
    "moved.md": "moved\n",
    "moved.csv": ROWS_TEXT,
  })
  await writeFiles(outsideFolder, existingFiles)
  await writeFiles(sourceVault, { "Templates/Meeting.md": "# {{title}}\n" })
  if (withMemoryFolder) {
    await writeFiles(join(sourceVault, "About Me"), {
      "Added.md": FACTS_TEXT,
      "Removed.md": FACTS_TEXT,
    })
  }
  await symlink(outsideFolder, join(sourceVault, "Inbox/shared"))

  const treeBeforeStart = await readFolderTree(sourceVault)
  const server = await startServer(await freePort(), env, { fixtureVault: sourceVault })
  const client = await createTestClient(server.port)

  return {
    client,
    port: server.port,
    vaultPath: server.vaultPath,
    outsideFolder,
    treeBeforeStart,
    readTrees: async () => {
      return {
        vault: await readFolderTree(server.vaultPath),
        outside: await readFolderTree(outsideFolder),
      }
    },
    cleanup: async () => {
      try {
        await client.close()
      } finally {
        await server.cleanup()
        await rm(sourceRoot, { recursive: true, force: true })
      }
    },
  }
}

const BOOT_TIMEOUT_MS = 30_000

/** A server that one describe block shares, started before its tests. */
const sharePermissionServer = (
  env: Record<string, string>,
  options?: { withMemoryFolder?: boolean },
): (() => PermissionServer) => {
  // Set once by beforeAll, because a server takes too long to boot per test
  let server: PermissionServer | undefined

  beforeAll(async () => {
    server = await startPermissionServer(env, options)
  }, BOOT_TIMEOUT_MS)

  afterAll(async () => {
    await server?.cleanup()
  })

  return () => {
    if (!server) throw new Error("the server did not start")
    return server
  }
}

const errorText = (message: string): string => `[Error]: ${message}`

it("has a call for every write tool in the registry", () => {
  const calledTools = new Set(CALLS_THAT_CHANGE_THE_VAULT.map(({ tool }) => tool))

  expect([...calledTools].toSorted()).toEqual(WRITE_TOOLS.toSorted())
})

describe.each([
  { label: "READONLY_MODE=true", env: { READONLY_MODE: "true" } },
  {
    label: "every write tool in DISABLED_TOOLS",
    env: { DISABLED_TOOLS: WRITE_TOOLS.join(",") },
  },
])("$label", ({ env }) => {
  const getServer = sharePermissionServer({ UPLOAD_LINKS_ENABLED: "true", ...env })

  it("serves no write tool", async () => {
    const servedNames = await toolNames(getServer().client)

    expect(servedNames.filter((name) => WRITE_TOOLS.some((tool) => tool === name))).toEqual([])
  })

  it("leaves the vault as it was before the start, whatever is called", async () => {
    const { client, readTrees, treeBeforeStart } = getServer()
    const { outside: outsideBefore } = await readTrees()

    for (const { tool, args } of CALLS_THAT_CHANGE_THE_VAULT) {
      await expect(callTool({ client, name: tool, args })).rejects.toThrow(
        new ProtocolError(ProtocolErrorCode.InvalidParams, `Tool ${tool} not found`),
      )
    }

    expect(await readTrees()).toEqual({ vault: treeBeforeStart, outside: outsideBefore })
  })
})

describe("PROTECTED_PATHS=Projects", () => {
  const getServer = sharePermissionServer({ PROTECTED_PATHS: "Projects" })

  it.each([
    {
      tool: "vault_delete_note",
      args: { path: "Projects/deleted.md" },
      message: 'cannot delete protected path "Projects/deleted.md"',
    },
    {
      tool: "vault_delete_file",
      args: { path: "Projects/deleted.csv" },
      message: 'cannot delete protected path "Projects/deleted.csv"',
    },
    {
      tool: "vault_move_note",
      args: { old_path: "Projects/patched.md", new_path: "Inbox/taken.md" },
      message: 'cannot move protected path "Projects/patched.md"',
    },
    {
      tool: "vault_move_file",
      args: { old_path: "Projects/written.csv", new_path: "Inbox/taken.csv" },
      message: 'cannot move protected path "Projects/written.csv"',
    },
  ])("$tool is refused in Projects and changes nothing", async ({ tool, args, message }) => {
    const { client, readTrees } = getServer()
    const treesBefore = await readTrees()

    const result = await callTool({ client, name: tool, args })

    expect({ isError: result.isError, text: textContent(result) }).toEqual({
      isError: true,
      text: errorText(message),
    })
    expect(await readTrees()).toEqual(treesBefore)
  })

  it("an edit in Projects goes ahead and changes its own note alone", async () => {
    const { client, readTrees } = getServer()
    const treesBefore = await readTrees()

    const result = await callTool({
      client,
      name: "vault_patch_note",
      args: { path: "Projects/patched.md", operation: "append", content: "more" },
    })

    const treesAfter = await readTrees()
    expect(result.isError).toBeFalsy()
    expect(listChangedPaths(treesBefore.vault, treesAfter.vault)).toEqual(["Projects/patched.md"])
    expect(treesAfter.outside).toEqual(treesBefore.outside)
  })
})

describe("WRITABLE_FOLDERS=Inbox,About Me", () => {
  const getServer = sharePermissionServer({
    WRITABLE_FOLDERS: "Inbox,About Me",
    UPLOAD_LINKS_ENABLED: "true",
  })

  it("does not serve the tools that write other notes", async () => {
    const servedNames = new Set(await toolNames(getServer().client))

    expect(WRITE_TOOLS.filter((tool) => !servedNames.has(tool)).toSorted()).toEqual(
      OTHER_NOTES_CALLS.map(({ tool }) => tool).toSorted(),
    )
  })

  it.each(GIVEN_PATH_CALLS)(
    "$label is refused outside the list and changes nothing",
    async ({ tool, fileName, args }) => {
      const { client, readTrees } = getServer()
      const path = `Projects/${fileName}`
      const treesBefore = await readTrees()

      const result = await callTool({ client, name: tool, args: args(path) })

      expect({ isError: result.isError, text: textContent(result) }).toEqual({
        isError: true,
        text: errorText(
          `write blocked: "${path}" is outside the folders that can be written ("Inbox", "About Me")`,
        ),
      })
      expect(await readTrees()).toEqual(treesBefore)
    },
  )

  it.each(GIVEN_PATH_CALLS)(
    "$label is refused through a linked folder and changes nothing",
    async ({ tool, fileName, args }) => {
      const { client, readTrees } = getServer()
      const path = `Inbox/shared/${fileName}`
      const treesBefore = await readTrees()

      const result = await callTool({ client, name: tool, args: args(path) })

      expect({ isError: result.isError, text: textContent(result) }).toEqual({
        isError: true,
        text: errorText(`write blocked: "${path}" goes through a symbolic link`),
      })
      expect(await readTrees()).toEqual(treesBefore)
    },
  )

  it.each(GIVEN_PATH_CALLS)(
    "$label works in the listed folder and changes its own path alone",
    async ({ tool, fileName, existingText, args, effect }) => {
      const { client, readTrees } = getServer()
      const path = `Inbox/${fileName}`
      const treesBefore = await readTrees()

      const result = await callTool({ client, name: tool, args: args(path) })

      const treesAfter = await readTrees()
      const changedPaths = listChangedPaths(treesBefore.vault, treesAfter.vault)
      const changedPathsOutsideTrash = changedPaths.filter((changedPath) => {
        return changedPath !== ".trash" && !changedPath.startsWith(".trash/")
      })
      expect(result.isError).toBeFalsy()
      expect(changedPathsOutsideTrash).toEqual(effect === "nothing yet" ? [] : [path])
      expect(treesAfter.vault[`.trash/${path}`]).toBe(
        effect === "deletes" ? `file: ${existingText}` : undefined,
      )
      expect(treesAfter.outside).toEqual(treesBefore.outside)
    },
  )

  it.each(MEMORY_CALLS)(
    "$tool works in the listed memory folder and changes its own file alone",
    async ({ tool, fileName, args }) => {
      const { client, readTrees } = getServer()
      const treesBefore = await readTrees()

      const result = await callTool({ client, name: tool, args })

      const treesAfter = await readTrees()
      expect(result.isError).toBeFalsy()
      expect(listChangedPaths(treesBefore.vault, treesAfter.vault)).toEqual([
        `About Me/${fileName}`,
      ])
      expect(treesAfter.outside).toEqual(treesBefore.outside)
    },
  )

  it("still reads a note outside the listed folders", async () => {
    const result = await callTool({
      client: getServer().client,
      name: "vault_read_note",
      args: { path: "Projects/Hub.md" },
    })

    expect(textContent(result)).toBe(HUB_TEXT)
  })

  it("still finds a note outside the listed folders", async () => {
    const result = await callTool({
      client: getServer().client,
      name: "vault_search",
      args: { query: "topic" },
    })

    const { results } = z
      .object({ results: z.array(z.object({ path: z.string() })) })
      .parse(JSON.parse(textContent(result)))
    expect(results.map(({ path }) => path)).toEqual(["Projects/Hub.md"])
  })

  // The memory folder is protected by default, and listing it must not change that
  it("still refuses to delete a note in a listed folder that is protected", async () => {
    const { client, readTrees } = getServer()
    const treesBefore = await readTrees()

    const result = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "About Me/Added.md" },
    })

    expect({ isError: result.isError, text: textContent(result) }).toEqual({
      isError: true,
      text: errorText('cannot delete protected path "About Me/Added.md"'),
    })
    expect(await readTrees()).toEqual(treesBefore)
  })

  const uploadLinkSchema = z.object({
    url: z.string(),
    headers: z.object({ Authorization: z.string() }),
  })

  /** Sends ROWS_TEXT to a new upload link for the path. `beforeUpload` runs once
   *  the link is made. */
  const uploadRows = async (
    path: string,
    beforeUpload: () => Promise<void> = async () => {},
  ): Promise<{ status: number; text: string }> => {
    const linkResult = await callTool({
      client: getServer().client,
      name: "vault_get_upload_link",
      args: { path },
    })
    const link = uploadLinkSchema.parse(JSON.parse(textContent(linkResult)))
    await beforeUpload()
    const response = await fetch(link.url, {
      method: "PUT",
      headers: link.headers,
      body: ROWS_TEXT,
    })
    return { status: response.status, text: await response.text() }
  }

  it("PUT /upload saves a file in the listed folder and changes its own path alone", async () => {
    const { readTrees } = getServer()
    const treesBefore = await readTrees()

    const answer = await uploadRows("Inbox/uploaded.csv")

    const treesAfter = await readTrees()
    expect(answer).toEqual({ status: 200, text: "Wrote Inbox/uploaded.csv\n" })
    expect(listChangedPaths(treesBefore.vault, treesAfter.vault)).toEqual(["Inbox/uploaded.csv"])
    expect(treesAfter.outside).toEqual(treesBefore.outside)
  })

  it("PUT /upload is refused when the folder became a link after the link was made", async () => {
    const { vaultPath, outsideFolder, readTrees } = getServer()
    const linkedFolder = join(vaultPath, "Inbox/sub")
    onTestFinished(() => rm(linkedFolder, { force: true }))
    const { outside: outsideBefore } = await readTrees()

    const answer = await uploadRows("Inbox/sub/uploaded.csv", async () => {
      await symlink(outsideFolder, linkedFolder)
    })

    expect(answer).toEqual({
      status: 400,
      text: `${errorText('write blocked: "Inbox/sub/uploaded.csv" goes through a symbolic link')}\n`,
    })
    expect((await readTrees()).outside).toEqual(outsideBefore)
  })

  it("leaves everything outside the listed folders as it was before the start", async () => {
    const { client, readTrees, treeBeforeStart } = getServer()

    for (const { tool, args } of OTHER_NOTES_CALLS) {
      await expect(callTool({ client, name: tool, args })).rejects.toThrow(
        new ProtocolError(ProtocolErrorCode.InvalidParams, `Tool ${tool} not found`),
      )
    }

    const changedPaths = listChangedPaths(treeBeforeStart, (await readTrees()).vault)
    const changedPathsElsewhere = changedPaths.filter((path) => {
      return !/^(?:Inbox|About Me|\.trash)(?:\/|$)/.test(path)
    })
    expect(changedPathsElsewhere).toEqual([])
  })
})

describe("WRITABLE_FOLDERS=Inbox on a vault without a memory folder", () => {
  const getServer = sharePermissionServer(
    { WRITABLE_FOLDERS: "Inbox" },
    { withMemoryFolder: false },
  )

  it("starts and creates no memory folder", async () => {
    const { readTrees, treeBeforeStart } = getServer()

    expect((await readTrees()).vault).toEqual(treeBeforeStart)
  })

  it("does not serve the memory write tools", async () => {
    const servedNames = new Set(await toolNames(getServer().client))

    expect(MEMORY_CALLS.filter(({ tool }) => servedNames.has(tool))).toEqual([])
  })
})

describe("a WRITABLE_FOLDERS that names no folder", () => {
  it("stops the start instead of leaving the vault open", async () => {
    const { exitCode, stderr } = await startServerExpectingFailure(await freePort(), {
      WRITABLE_FOLDERS: ",",
    })

    expect(exitCode).toBe(1)
    expect(stderr).toContain(
      'env-var: \\"WRITABLE_FOLDERS\\" names no folder, got \\",\\"; leave it blank to allow writes in every folder',
    )
  }, 15_000)
})
