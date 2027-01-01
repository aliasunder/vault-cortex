/** What create-only mode, and a member's limit in MEMBER_ACCESS, leave on disk.
 *  Every write tool is called on a running server, and the whole vault is compared
 *  before and after, because a list of served tools does not show what happened to
 *  the files. The same calls also run with no permission setting, where each one
 *  has to change its file, so a call that does nothing cannot pass as a refusal. */

import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { ProtocolError } from "@modelcontextprotocol/client"
import type { Client } from "@modelcontextprotocol/client"
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest"
import { TOOL_REGISTRY } from "../../vault-mcp/mcp-core/tool-registry.js"
import { ONE_PIXEL_PNG_BASE64 } from "../helpers/binary-file-fixtures.js"
import { listChangedPaths, readFolderTree } from "../helpers/folder-tree.js"
import type { FolderTree } from "../helpers/folder-tree.js"
import { authorize, registerClient } from "./helpers/sign-in.js"
import {
  callTool,
  createTestClient,
  freePort,
  promptNames,
  startServer,
  textContent,
  toolNames,
  uploadLinkSchema,
} from "./test-harness.js"
import type { TestProtocolVersion } from "./test-harness.js"

const NOTE_TEXT = "---\nstatus: open\n---\n## Log\n\n- [ ] First ^first\n\nold text\n"
const ROWS_TEXT = "a,b\n1,2\n"
const FACTS_TEXT = "## Facts (newest first)\n\n- **2026-01-02**: First\n- **2026-01-01**: Second\n"

/** One call of a tool that changes the file it is given. */
type GivenPathCall = Readonly<{
  label: string
  tool: string
  /** The file the call names, in `Projects`. No two calls share one, so no call
   *  depends on what another left. */
  fileName: string
  /** What the file holds before the call. */
  existingText: string
  args: (path: string) => Record<string, unknown>
  /** What an allowed call does to the file. */
  effect: "writes" | "deletes"
}>

const GIVEN_PATH_CALLS: readonly GivenPathCall[] = [
  {
    label: "vault_write_note",
    tool: "vault_write_note",
    fileName: "overwritten.md",
    existingText: NOTE_TEXT,
    args: (path) => ({ path, body: "text", overwrite: true }),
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
    fileName: "uploaded-over.csv",
    existingText: ROWS_TEXT,
    args: (path) => ({ path, overwrite: true }),
    effect: "writes",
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

/** Every write tool with one call that changes something that exists: in
 *  `Projects`, or in the memory folder. */
const CHANGING_CALLS = [
  ...GIVEN_PATH_CALLS.map(({ label, tool, args, fileName, effect }) => {
    const changedPath = `Projects/${fileName}`
    return { label, tool, args: args(changedPath), changedPath, deletesFile: effect === "deletes" }
  }),
  ...MEMORY_CALLS.map(({ tool, args, fileName }) => {
    return { label: tool, tool, args, changedPath: `About Me/${fileName}`, deletesFile: false }
  }),
  ...OTHER_NOTES_CALLS.map(({ tool, args }) => {
    return { label: tool, tool, args, changedPath: "Projects/Hub.md", deletesFile: false }
  }),
]

const WRITE_TOOLS = TOOL_REGISTRY.filter((entry) => !entry.annotations.readOnlyHint).map(
  (entry) => entry.name,
)

type PermissionServer = Readonly<{
  port: number
  /** Signed in with MCP_AUTH_TOKEN. */
  client: Client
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

/** Starts a server on a vault that holds a file for every call, with a link from
 *  `Inbox/shared` to a folder outside the vault that holds the files of
 *  `Projects` as well. */
const startPermissionServer = async (env: Record<string, string>): Promise<PermissionServer> => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "write-permissions-"))
  const sourceVault = join(sourceRoot, "vault")
  const outsideFolder = join(sourceRoot, "outside")
  const existingFiles = Object.fromEntries(
    GIVEN_PATH_CALLS.map(({ fileName, existingText }) => [fileName, existingText]),
  )

  await writeFiles(join(sourceVault, "Projects"), { ...existingFiles, "Hub.md": HUB_TEXT })
  await writeFiles(join(sourceVault, "Inbox"), {
    "moved.md": "moved\n",
    "moved.csv": ROWS_TEXT,
  })
  await writeFiles(outsideFolder, existingFiles)
  await writeFiles(sourceVault, {
    "Templates/Meeting.md": "# {{title}}\n",
    "Templates/Scripted.md": "<% tp.date.now() %>\n",
  })
  await writeFiles(join(sourceVault, "About Me"), {
    "Added.md": FACTS_TEXT,
    "Removed.md": FACTS_TEXT,
  })
  await symlink(outsideFolder, join(sourceVault, "Inbox/shared"))

  const treeBeforeStart = await readFolderTree(sourceVault)
  const server = await startServer(await freePort(), env, { fixtureVault: sourceVault })
  const client = await createTestClient(server.port)

  return {
    port: server.port,
    client,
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
const sharePermissionServer = (env: Record<string, string>): (() => PermissionServer) => {
  // Set once by beforeAll, because a server takes too long to boot per test
  let server: PermissionServer | undefined

  beforeAll(async () => {
    server = await startPermissionServer(env)
  }, BOOT_TIMEOUT_MS)

  afterAll(async () => {
    await server?.cleanup()
  })

  return () => {
    if (!server) throw new Error("the server did not start")
    return server
  }
}

const PNG_BYTES = Buffer.from(ONE_PIXEL_PNG_BASE64, "base64")
const ONE_PIXEL_PNG_ANSWER = `Wrote Inbox/added.png (${PNG_BYTES.length} bytes, SHA-256 ${createHash("sha256").update(PNG_BYTES).digest("hex")})`

const UPLOADED_TEXT = "e,f\n5,6\n"

/** Calls a write tool and returns the text it answers with. An upload link writes
 *  nothing by itself, so its file is sent too, and the answer is the upload's. */
const write = async ({
  client,
  tool,
  args,
}: {
  client: Client
  tool: string
  args: Record<string, unknown>
}): Promise<string> => {
  try {
    const result = await callTool({ client, name: tool, args })

    if (tool !== "vault_get_upload_link" || result.isError) return textContent(result)

    const link = uploadLinkSchema.parse(JSON.parse(textContent(result)))
    const response = await fetch(link.url, {
      method: "PUT",
      headers: link.headers,
      body: UPLOADED_TEXT,
    })
    return `${response.status} ${await response.text()}`
  } catch (error) {
    // The client throws for a tool the server does not serve
    if (error instanceof ProtocolError) return error.message
    throw error
  }
}

it("has a call that changes something for every write tool in the registry", () => {
  const calledTools = new Set(CHANGING_CALLS.map(({ tool }) => tool))

  expect([...calledTools].toSorted()).toEqual(WRITE_TOOLS.toSorted())
})

describe("no permission setting", () => {
  const getServer = sharePermissionServer({ UPLOAD_LINKS_ENABLED: "true" })

  it.each(CHANGING_CALLS)(
    "$label changes what exists",
    async ({ tool, args, changedPath, deletesFile }) => {
      const { client, readTrees } = getServer()
      const { vault: vaultBefore } = await readTrees()

      await write({ client, tool, args })

      const { vault: vaultAfter } = await readTrees()
      expect(vaultBefore[changedPath]).toMatch(/^file: /)
      expect(vaultAfter[changedPath]).not.toBe(vaultBefore[changedPath])
      expect(vaultAfter[changedPath] === undefined).toBe(deletesFile)
    },
  )
})

const refuseOverwriteInput = (tool: string, acceptedInputs: string): string => {
  return `Input validation error: Invalid arguments for tool ${tool}: unrecognized key "overwrite" (accepted: ${acceptedInputs})`
}

/** What a tool that creates answers to a call with an `overwrite` input. */
const OVERWRITE_REFUSALS: ReadonlyMap<string, string> = new Map([
  [
    "vault_write_note",
    refuseOverwriteInput("vault_write_note", "path, body, properties, template"),
  ],
  ["vault_write_file", refuseOverwriteInput("vault_write_file", "path, content")],
  ["vault_get_upload_link", refuseOverwriteInput("vault_get_upload_link", "path")],
])

/** Calls at paths that exist, each with the refusal it gets. The folder
 *  `Inbox/shared` is a link to a folder outside the vault. */
const CREATES_OVER_EXISTING = [
  {
    tool: "vault_write_note",
    args: { path: "Projects/patched.md", body: "text" },
    answer: '[Error]: note already exists: "Projects/patched.md"',
  },
  {
    tool: "vault_write_note",
    args: { path: "Projects/patched.md", body: "", template: "Templates/Meeting.md" },
    answer: '[Error]: note already exists: "Projects/patched.md"',
  },
  {
    tool: "vault_write_note",
    args: { path: "Inbox/shared/patched.md", body: "text" },
    answer: '[Error]: note already exists: "Inbox/shared/patched.md"',
  },
  {
    tool: "vault_write_file",
    args: { path: "Projects/written.csv", content: "c,d\n" },
    answer: '[Error]: file already exists: "Projects/written.csv"',
  },
  {
    tool: "vault_get_upload_link",
    args: { path: "Projects/written.csv" },
    answer: '400 [Error]: file already exists: "Projects/written.csv"\n',
  },
]

/** Every call that create-only mode refuses, with the answer it gets. */
const CREATE_ONLY_REFUSED_CALLS = [
  ...CHANGING_CALLS.map(({ tool, args }) => {
    return { tool, args, answer: OVERWRITE_REFUSALS.get(tool) ?? `Tool ${tool} not found` }
  }),
  {
    tool: "vault_write_note",
    args: { path: "Inbox/unwritten.md", body: "text", overwrite: false },
    answer: OVERWRITE_REFUSALS.get("vault_write_note"),
  },
  ...CREATES_OVER_EXISTING,
]

/** Makes the calls one at a time, so that none is refused for another one's file
 *  lock, and returns their answers. */
const callInTurn = async (
  client: Client,
  calls: ReadonlyArray<{ tool: string; args: Record<string, unknown> }>,
): Promise<string[]> => {
  const answers: string[] = []
  for (const { tool, args } of calls) answers.push(await write({ client, tool, args }))
  return answers
}

describe("CREATE_ONLY_MODE=true", () => {
  const getServer = sharePermissionServer({
    CREATE_ONLY_MODE: "true",
    UPLOAD_LINKS_ENABLED: "true",
  })

  it("serves the read tools, the three tools that create, and no memory-review", async () => {
    const { client } = getServer()
    const readTools = TOOL_REGISTRY.filter((entry) => entry.annotations.readOnlyHint).map(
      (entry) => entry.name,
    )

    expect(await toolNames(client)).toEqual(
      [...readTools, "vault_get_upload_link", "vault_write_file", "vault_write_note"].toSorted(),
    )
    expect(await promptNames(client)).toEqual(["daily-review", "vault-orientation"])
  })

  // Runs before the tests that create, because they add files to the same vault
  it("leaves the vault as it was before the start, whatever is called", async () => {
    const { client, readTrees, treeBeforeStart } = getServer()
    const { outside: outsideBefore } = await readTrees()

    const answers = await callInTurn(client, CREATE_ONLY_REFUSED_CALLS)

    expect(answers).toEqual(CREATE_ONLY_REFUSED_CALLS.map(({ answer }) => answer))
    expect(await readTrees()).toEqual({ vault: treeBeforeStart, outside: outsideBefore })
  })

  it.each([
    {
      label: "a note",
      tool: "vault_write_note",
      args: { path: "Inbox/added.md", body: "text" },
      answer: "Wrote Inbox/added.md",
      fileText: "text\n",
    },
    {
      label: "a note from a template",
      tool: "vault_write_note",
      args: { path: "Inbox/from-template.md", body: "", template: "Templates/Meeting.md" },
      answer: "Wrote Inbox/from-template.md",
      fileText: "# from-template\n",
    },
    {
      label: "a note that holds its template's Templater commands",
      tool: "vault_write_note",
      args: { path: "Inbox/scripted.md", body: "", template: "Templates/Scripted.md" },
      answer:
        "Wrote Inbox/scripted.md. The template's Templater commands (<% %>) were written as they are, because the server does not run them. They still have to be replaced in the new note.",
      fileText: "<% tp.date.now() %>\n",
    },
    {
      label: "a text file",
      tool: "vault_write_file",
      args: { path: "Inbox/added.csv", content: ROWS_TEXT },
      answer: "Wrote Inbox/added.csv",
      fileText: ROWS_TEXT,
    },
    {
      label: "an image",
      tool: "vault_write_file",
      args: { path: "Inbox/added.png", content: ONE_PIXEL_PNG_BASE64 },
      answer: ONE_PIXEL_PNG_ANSWER,
      fileText: PNG_BYTES.toString("latin1"),
    },
    {
      label: "an uploaded file",
      tool: "vault_get_upload_link",
      args: { path: "Inbox/uploaded.csv" },
      answer: "200 Wrote Inbox/uploaded.csv\n",
      fileText: UPLOADED_TEXT,
    },
  ])("creates $label and changes nothing else", async ({ tool, args, answer, fileText }) => {
    const { client, readTrees } = getServer()
    const treesBefore = await readTrees()

    const receivedAnswer = await write({ client, tool, args })

    const treesAfter = await readTrees()
    expect(receivedAnswer).toBe(answer)
    expect(listChangedPaths(treesBefore.vault, treesAfter.vault)).toEqual([args.path])
    expect(treesAfter.vault[args.path]).toBe(`file: ${fileText}`)
    expect(treesAfter.outside).toEqual(treesBefore.outside)
  })
})

describe("MEMBER_ACCESS", () => {
  // Fake fixtures, long enough to pass the length check
  const READER_SECRET = "reader".repeat(6)
  const ADDER_SECRET = "adder".repeat(7)
  const WRITER_SECRET = "writer".repeat(6)
  const getServer = sharePermissionServer({
    MEMBER_SECRETS: `reader:${READER_SECRET},adder:${ADDER_SECRET},writer:${WRITER_SECRET}`,
    MEMBER_ACCESS: "reader:read-only,adder:create-only",
    UPLOAD_LINKS_ENABLED: "true",
  })

  /** A client of the app that was approved with the secret. */
  const connectWithSecret = async (
    secret: string,
    protocolVersion: TestProtocolVersion = "2025-11-25",
  ): Promise<Client> => {
    const { port } = getServer()
    const registeredClient = await registerClient(port)
    const tokens = await authorize({ port, client: registeredClient, authToken: secret })
    const client = await createTestClient(port, { bearer: tokens.access_token, protocolVersion })
    onTestFinished(() => client.close())
    return client
  }

  // The refusals come first, because the tests after them change the same vault
  it.each([{ protocolVersion: "2025-11-25" }, { protocolVersion: "2026-07-28" }] as const)(
    "leaves the vault as it was, whatever a read-only member calls on protocol $protocolVersion",
    async ({ protocolVersion }) => {
      const { readTrees, treeBeforeStart } = getServer()
      const { outside: outsideBefore } = await readTrees()
      const reader = await connectWithSecret(READER_SECRET, protocolVersion)
      const newNoteCall = { tool: "vault_write_note", args: { path: "Inbox/new.md", body: "text" } }
      const refusedCalls = [...CHANGING_CALLS, newNoteCall]

      const answers = await callInTurn(reader, refusedCalls)

      expect(answers).toEqual(refusedCalls.map(({ tool }) => `Tool ${tool} not found`))
      expect(await readTrees()).toEqual({ vault: treeBeforeStart, outside: outsideBefore })
    },
  )

  it("refuses every call of a create-only member that changes what exists", async () => {
    const { readTrees, treeBeforeStart } = getServer()
    const { outside: outsideBefore } = await readTrees()
    const adder = await connectWithSecret(ADDER_SECRET)

    const answers = await callInTurn(adder, CREATE_ONLY_REFUSED_CALLS)

    expect(answers).toEqual(CREATE_ONLY_REFUSED_CALLS.map(({ answer }) => answer))
    expect(await readTrees()).toEqual({ vault: treeBeforeStart, outside: outsideBefore })
  })

  it("lets a create-only member add a note", async () => {
    const { readTrees } = getServer()
    const adder = await connectWithSecret(ADDER_SECRET)
    const { vault: vaultBefore } = await readTrees()

    const answer = await write({
      client: adder,
      tool: "vault_write_note",
      args: { path: "Inbox/by-adder.md", body: "text" },
    })

    const { vault: vaultAfter } = await readTrees()
    expect(answer).toBe("Wrote Inbox/by-adder.md")
    expect(listChangedPaths(vaultBefore, vaultAfter)).toEqual(["Inbox/by-adder.md"])
  })

  it.each([
    {
      label: "a member it does not name",
      connect: () => connectWithSecret(WRITER_SECRET),
      path: "Projects/overwritten.md",
    },
    {
      label: "MCP_AUTH_TOKEN",
      connect: async () => getServer().client,
      path: "Projects/patched.md",
    },
  ])("does not limit $label", async ({ connect, path }) => {
    const { readTrees } = getServer()
    const client = await connect()
    const { vault: vaultBefore } = await readTrees()

    const answer = await write({
      client,
      tool: "vault_write_note",
      args: { path, body: "replaced", overwrite: true },
    })

    const { vault: vaultAfter } = await readTrees()
    expect(answer).toBe(`Wrote ${path}`)
    expect(listChangedPaths(vaultBefore, vaultAfter)).toEqual([path])
  })
})
