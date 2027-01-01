/** End-to-end integration tests — every tool and prompt called over real
 *  HTTP transport against a real server with a real vault on disk.
 *
 *  Assertion style:
 *  - Listings without a filter, search results and prompt output drawn from the
 *    shared fixture vault are checked with `toContain`. The fixture grows whenever a tool or
 *    scenario is added, so a whole-output assertion would fail on every
 *    addition without a wiring bug. Exact output is pinned by the unit tests
 *    beside each module.
 *  - A listing with a filter is compared whole, because an answer that ignores
 *    the filter still contains the expected note. Paths come from the vault on
 *    disk where the filter is a folder.
 *  - One note's content, and output a test controls end to end (a note it
 *    wrote, an error message), are asserted exactly. */

import { describe, it, expect, beforeAll, afterAll, onTestFinished, vi } from "vitest"
import { DateTime } from "luxon"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { Agent as HttpAgent, request as httpRequest } from "node:http"
import type { IncomingMessage } from "node:http"
import { connect as connectTcp } from "node:net"
import Database from "better-sqlite3"
import { z } from "zod"
import { statOrNull } from "../../utils/fs.js"
import {
  ProtocolError,
  ProtocolErrorCode,
  SdkErrorCode,
  SdkHttpError,
} from "@modelcontextprotocol/client"
import type { CallToolResult, Client } from "@modelcontextprotocol/client"
import {
  startServer,
  startServerExpectingFailure,
  stopChild,
  createTestClient,
  toolNames,
  promptNames,
  freePort,
  mcpInitStatus,
  callTool,
  textContent,
  uploadLinkSchema,
  readSecurityHeaders,
  EXPECTED_OWNER_PAGE_HEADERS,
  EXPECTED_SECURITY_HEADERS,
} from "./test-harness.js"
import type { TestProtocolVersion } from "./test-harness.js"
import { createSyncClientDb } from "../helpers/sync-client-db.js"
import { MINIMAL_PDF_TEXT, ONE_PIXEL_PNG_BASE64 } from "../helpers/binary-file-fixtures.js"
import { ISO_TIMESTAMP_PATTERN } from "../helpers/iso-timestamp-pattern.js"
import { deviceAdvisory, linkAdvisory } from "../helpers/new-name-messages.js"
import { buildMinimalPdf } from "../../vault-mcp/obsidian-markdown/__tests__/pdf-fixture.js"
import { renderSetupPage } from "../../vault-mcp/setup/pages/setup-page.js"
import { SLOW_NOTE, SLOW_SEARCH } from "../../vault-mcp/search/__tests__/helpers/slow-search.js"
import packageJson from "../../../package.json" with { type: "json" }

vi.setConfig({ testTimeout: 15_000 })

// Background work in a spawned server (the body-tag pass, the trash sweep) can
// take longer than vi.waitFor's default one second on a loaded runner
const SPAWNED_SERVER_WAIT = { timeout: 10_000 }

it("keeps text behind a refused link out of HTTP search results", async () => {
  const root = await mkdtemp(join(tmpdir(), "http-server-folders-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const fixtureVault = join(root, "fixture")
  const data = join(root, "data")
  await mkdir(fixtureVault)
  await mkdir(data)
  await writeFile(join(data, "state.md"), "serverquartz")
  await writeFile(join(fixtureVault, "ordinary.md"), "ordinaryopal")
  await symlink(join(data, "state.md"), join(fixtureVault, "linked.md"))
  const server = await startServer(
    await freePort(),
    { INDEX_DB_PATH: join(data, "index.db"), MEMORY_ENABLED: "false", WINDOWS_MODE: "true" },
    { fixtureVault },
  )
  onTestFinished(server.cleanup)
  const client = await createTestClient(server.port)
  onTestFinished(() => client.close())
  const refused = await callTool({ client, name: "vault_search", args: { query: "serverquartz" } })
  expect(refused.isError).toBeUndefined()
  const parsedRefused = z
    .object({ results: z.array(z.unknown()) })
    .parse(JSON.parse(textContent(refused)))
  expect(parsedRefused.results).toEqual([])
  const ordinary = await callTool({ client, name: "vault_search", args: { query: "ordinaryopal" } })
  const parsedOrdinary = z
    .object({ results: z.array(z.object({ path: z.string() })) })
    .parse(JSON.parse(textContent(ordinary)))
  expect(parsedOrdinary.results.map((entry) => entry.path)).toEqual(["ordinary.md"])
  expect(server.stdout()).toContain('"message":"symlink target refused, skipping"')
  await writeFile(join(data, "live.md"), "livequartz")
  await symlink(join(data, "live.md"), join(server.vaultPath, "aaa-linked.md"))
  await writeFile(join(server.vaultPath, "zzz-ordinary.md"), "liveopal")
  await vi.waitFor(async () => {
    const result = await callTool({ client, name: "vault_search", args: { query: "liveopal" } })
    const parsed = z
      .object({ results: z.array(z.object({ path: z.string() })) })
      .parse(JSON.parse(textContent(result)))
    expect(parsed.results.map((entry) => entry.path)).toEqual(["zzz-ordinary.md"])
  }, SPAWNED_SERVER_WAIT)
  const liveRefused = await callTool({
    client,
    name: "vault_search",
    args: { query: "livequartz" },
  })
  const parsedLiveRefused = z
    .object({ results: z.array(z.unknown()) })
    .parse(JSON.parse(textContent(liveRefused)))
  expect(parsedLiveRefused.results).toEqual([])
})

it("indexes newly bootstrapped memory templates before accepting requests", async () => {
  const server = await startServer(await freePort(), { MEMORY_DIR: "Fresh Memory" })
  onTestFinished(server.cleanup)
  const client = await createTestClient(server.port)
  onTestFinished(() => client.close())
  const database = new Database(join(server.dataDir, "search.db"), { readonly: true })
  onTestFinished(() => {
    database.close()
  })

  expect((await readdir(join(server.vaultPath, "Fresh Memory"))).toSorted()).toEqual([
    "Agents.md",
    "Me.md",
    "Opinions.md",
    "Principles.md",
    "Routines.md",
  ])
  const result = await callTool({
    client,
    name: "vault_search",
    args: { query: '"subject of every entry"', filters: { folder: "Fresh Memory" } },
  })
  const parsedResult = JSON.parse(textContent(result))

  expect(parsedResult.results.map((entry: { path: string }) => entry.path)).toEqual([
    "Fresh Memory/Agents.md",
  ])
  expect(
    database.prepare("SELECT path FROM notes WHERE path LIKE 'Fresh Memory/%' ORDER BY path").all(),
  ).toEqual([
    { path: "Fresh Memory/Agents.md" },
    { path: "Fresh Memory/Me.md" },
    { path: "Fresh Memory/Opinions.md" },
    { path: "Fresh Memory/Principles.md" },
    { path: "Fresh Memory/Routines.md" },
  ])
  const expectedPreferences = await readFile(
    join(import.meta.dirname, "fixtures/vault/About Me/Preferences.md"),
    "utf8",
  )
  expect(await readFile(join(server.vaultPath, "About Me/Preferences.md"), "utf8")).toBe(
    expectedPreferences,
  )
})

// Startup holds file-watcher events until its index batch ends, so a server
// that never stopped holding would never index this note.
it("indexes a note written after startup once the file watcher reports it", async () => {
  // On macOS, native file events come from fseventsd, which on a busy machine
  // delivers a write 10 seconds or more late, or never. CHOKIDAR_USEPOLLING is
  // the watcher library's own switch to poll instead. Linux CI keeps native
  // inotify events.
  const pollingEnv: Record<string, string> =
    process.platform === "darwin" ? { CHOKIDAR_USEPOLLING: "true" } : {}
  const server = await startServer(await freePort(), pollingEnv)
  onTestFinished(server.cleanup)
  const client = await createTestClient(server.port)
  onTestFinished(() => client.close())

  const writeResult = await callTool({
    client,
    name: "vault_write_note",
    args: { path: "watcher-smoke.md", body: "watchersmokeopal\n" },
  })
  expect(writeResult.isError).not.toBe(true)

  // Polls without throwing, so a server that never indexes the note fails on
  // the exact assertion below rather than on a timeout.
  const pollDeadline = DateTime.now().plus({ seconds: 10 })
  const searchUntilFound = async (): Promise<string[]> => {
    const searchResult = await callTool({
      client,
      name: "vault_search",
      args: { query: "watchersmokeopal" },
    })
    const foundPaths = JSON.parse(textContent(searchResult)).results.map(
      (entry: { path: string }) => entry.path,
    )

    if (foundPaths.length > 0 || DateTime.now() > pollDeadline) return foundPaths
    await new Promise((resolve) => setTimeout(resolve, 250))
    return searchUntilFound()
  }
  expect(await searchUntilFound()).toEqual(["watcher-smoke.md"])
}, 30_000)

/** The entries of the fixture memory file's first section, as the memory tools return them. */
const EDITOR_SETTINGS_ENTRIES = `- **2026-01-12**: Prefers dark mode in all editors
- **2026-01-08**: Uses Vim keybindings in VS Code
- **2026-01-01**: Font size 14px for coding`

/** The fixture memory file without its properties, as vault_get_memory returns it. */
const PREFERENCES_BODY = `> [!info] Scope of this file
> Test memory file for integration testing.

# Preferences

## Editor settings (newest first)

${EDITOR_SETTINGS_ENTRIES}

## Workflow settings (newest first)

- **2026-01-10**: Enables format on save
- **2026-01-02**: Uses 2-space indentation`

/** The notes of the vault's Projects folder on disk, in the order the server lists paths. */
const listProjectNotes = async (vaultPath: string): Promise<string[]> => {
  const fileNames = await readdir(join(vaultPath, "Projects"))
  return fileNames
    .filter((fileName) => fileName.endsWith(".md"))
    .map((fileName) => `Projects/${fileName}`)
    .toSorted()
}

/** The paths of a JSON array of notes, sorted, because the tools order them by modified time. */
const readSortedPaths = (result: CallToolResult): string[] => {
  return z
    .array(z.object({ path: z.string() }))
    .parse(JSON.parse(textContent(result)))
    .map((note) => note.path)
    .toSorted()
}

/** The paths vault_search returned, best match first. */
const readFoundPaths = (result: CallToolResult): string[] => {
  return z
    .object({ results: z.array(z.object({ path: z.string() })) })
    .parse(JSON.parse(textContent(result)))
    .results.map((found) => found.path)
}

/** The block IDs of the cards that stand directly in a board lane, in their order. */
const listCardBlockIds = (result: CallToolResult): Array<string | undefined> => {
  return textContent(result)
    .split("\n")
    .filter((line) => line.startsWith("- ["))
    .map((cardLine) => cardLine.split(" ^").at(-1))
}

/** The line of a note's text that ends in the given block ID. */
const findTaskLine = (result: CallToolResult, blockId: string): string | undefined => {
  return textContent(result)
    .split("\n")
    .find((line) => line.endsWith(` ^${blockId}`))
}

/** Extract joined text from a prompt result's messages. */
const promptText = (result: Awaited<ReturnType<Client["getPrompt"]>>): string => {
  return result.messages
    .map((message) => (message.content.type === "text" ? message.content.text : ""))
    .join("\n")
}

/** The tools a server registers under the default config, sorted as toolNames returns them. */
const DEFAULT_TOOL_NAMES = [
  "vault_create_task",
  "vault_delete_file",
  "vault_delete_memory",
  "vault_delete_note",
  "vault_delete_span",
  "vault_find_orphans",
  "vault_get_backlinks",
  "vault_get_daily_note",
  "vault_get_memory",
  "vault_get_outgoing_links",
  "vault_insert_at_anchor",
  "vault_list_files",
  "vault_list_memory_files",
  "vault_list_notes",
  "vault_list_property_keys",
  "vault_list_property_values",
  "vault_list_tags",
  "vault_list_tasks",
  "vault_memory_recall",
  "vault_move_file",
  "vault_move_note",
  "vault_patch_note",
  "vault_read_file",
  "vault_read_note",
  "vault_recent_notes",
  "vault_rename_tag",
  "vault_replace_in_note",
  "vault_replace_span",
  "vault_search",
  "vault_search_by_folder",
  "vault_search_by_property",
  "vault_search_by_tag",
  "vault_update_memory",
  "vault_update_properties",
  "vault_update_task",
  "vault_write_file",
  "vault_write_note",
]

/** The paths a vault_search returned, best first. */
const readResultPaths = (result: CallToolResult): string[] => {
  const { results } = z
    .object({ results: z.array(z.object({ path: z.string() })) })
    .parse(JSON.parse(textContent(result)))
  return results.map(({ path }) => path)
}

const defaultToolNamesWithout = (hiddenToolNames: ReadonlyArray<string>): string[] => {
  return DEFAULT_TOOL_NAMES.filter((toolName) => !hiddenToolNames.includes(toolName))
}

/** What the SDK adds to each result of a 2026-07-28 request, where no
 *  handshake has told the client which server it talks to. */
const SERVER_INFO_META = {
  _meta: {
    "io.modelcontextprotocol/serverInfo": {
      name: "vault-cortex",
      title: "Vault Cortex",
      version: packageJson.version,
      description:
        "Read, write, and search an Obsidian vault. Provides full-text search, tag queries, and a structured memory layer (About Me/) for personalization across conversations.",
      icons: [
        {
          src: "https://raw.githubusercontent.com/aliasunder/vault-cortex/main/assets/icon-400.png",
          mimeType: "image/png",
          sizes: ["400x400"],
        },
      ],
      websiteUrl: "https://github.com/aliasunder/vault-cortex",
    },
  },
}

// ── Default config (37 tools, 3 prompts), on both protocols ───

describe.each([
  { protocolVersion: "2025-11-25", resultMeta: {} },
  { protocolVersion: "2026-07-28", resultMeta: SERVER_INFO_META },
] as const)("default config on protocol $protocolVersion", ({ protocolVersion, resultMeta }) => {
  let client: Client
  let cleanup: (() => Promise<void>) | undefined
  let port: number
  let vaultPath: string

  beforeAll(async () => {
    port = await freePort()
    const server = await startServer(port)
    cleanup = server.cleanup
    vaultPath = server.vaultPath
    client = await createTestClient(server.port, { protocolVersion })
  }, 30_000)

  afterAll(async () => {
    try {
      if (client) await client.close()
    } finally {
      if (cleanup) await cleanup()
    }
  })

  describe("surface", () => {
    it("lists 37 tools", async () => {
      const names = await toolNames(client)
      expect(names).toEqual(DEFAULT_TOOL_NAMES)
    })

    it("advertises tools, prompts and completions, and promises no list-change notices", () => {
      expect(client.getServerCapabilities()).toEqual({
        tools: { listChanged: false },
        prompts: { listChanged: false },
        completions: {},
      })
    })

    it("negotiates the protocol the client asks for", () => {
      expect(client.getNegotiatedProtocolVersion()).toBe(protocolVersion)
    })

    it("lists 3 prompts", async () => {
      const names = await promptNames(client)
      expect(names).toEqual(["daily-review", "memory-review", "vault-orientation"])
    })
  })

  describe("vault-crud read tools", () => {
    it("vault_read_note — full content", async () => {
      const result = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Projects/alpha.md" },
      })
      expect(result.isError).not.toBe(true)
      expect(textContent(result)).toBe(
        '---\ntitle: Project Alpha\ntype: project\ntags:\n  - project\n  - active\nstatus: active\nrelated:\n  - "[[Projects/beta]]"\ncreated: 2026-01-10T10:00:00-05:00\n---\n\n# Project Alpha\n\nThis is a test project for integration testing.\n\n## Tasks\n\n- [ ] First task for Alpha ➕ 2026-01-10 📅 2026-02-20 ^alpha-task-1\n- [x] Completed task ➕ 2026-01-05 ✅ 2026-01-08 ^alpha-done-1\n- [ ] Second task ⏫ ➕ 2026-01-12 ^alpha-task-2\n\n## Notes\n\nSome notes about the project. Links to [[Projects/beta]] and [[About Me/Preferences]].\n',
      )
    })

    it("vault_read_note — outline mode", async () => {
      const result = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Projects/alpha.md", outline: true },
      })
      expect(result.isError).not.toBe(true)
      const outline = JSON.parse(textContent(result))

      if (typeof outline.modified !== "string") {
        throw new Error("outline modified timestamp is missing")
      }
      expect(outline.modified).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:Z|[+-]\d{2}:\d{2})$/,
      )
      const fixtureStats = await stat(join(vaultPath, "Projects/alpha.md"))
      expect(DateTime.fromISO(outline.modified).toMillis()).toBe(Math.round(fixtureStats.mtimeMs))
      expect(outline).toEqual({
        bytes: 518,
        modified: outline.modified,
        max_heading_level: 2,
        headings: [
          { level: 1, text: "Project Alpha", bytes: 362 },
          { level: 2, text: "Tasks", bytes: 198 },
          { level: 2, text: "Notes", bytes: 97 },
        ],
      })
    })

    it.each([
      {
        label: "heading_depth",
        filter: { heading_depth: 1 },
        listedHeading: { level: 1, text: "Project Alpha", bytes: 362 },
      },
      {
        label: "heading_prefix",
        filter: { heading_prefix: "tas" },
        listedHeading: { level: 2, text: "Tasks", bytes: 198 },
      },
    ])("vault_read_note — outline narrowed by $label", async ({ filter, listedHeading }) => {
      const result = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Projects/alpha.md", outline: true, ...filter },
      })
      expect(result.isError).not.toBe(true)
      const fixtureStats = await stat(join(vaultPath, "Projects/alpha.md"))
      const outline = JSON.parse(textContent(result))
      // Compared as an instant, because the server's time zone can differ from the test's
      expect({ ...outline, modified: DateTime.fromISO(outline.modified).toMillis() }).toEqual({
        bytes: 518,
        modified: Math.round(fixtureStats.mtimeMs),
        max_heading_level: 2,
        headings_omitted: 2,
        headings: [listedHeading],
      })
    })

    it("vault_read_note — heading mode", async () => {
      const result = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Projects/alpha.md", heading: "Tasks" },
      })
      expect(result.isError).not.toBe(true)
      expect(textContent(result)).toBe(
        "## Tasks\n\n- [ ] First task for Alpha ➕ 2026-01-10 📅 2026-02-20 ^alpha-task-1\n- [x] Completed task ➕ 2026-01-05 ✅ 2026-01-08 ^alpha-done-1\n- [ ] Second task ⏫ ➕ 2026-01-12 ^alpha-task-2\n",
      )
    })

    it("vault_read_note — properties_only", async () => {
      const result = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Projects/alpha.md", properties_only: true },
      })
      expect(result.isError).not.toBe(true)
      expect(JSON.parse(textContent(result))).toEqual({
        title: "Project Alpha",
        type: "project",
        tags: ["project", "active"],
        status: "active",
        related: ["[[Projects/beta]]"],
        created: "2026-01-10T10:00:00-05:00",
      })
    })

    it("vault_list_notes", async () => {
      const result = await callTool({ client, name: "vault_list_notes" })
      expect(result.isError).not.toBe(true)
      const text = textContent(result)
      expect(text).toContain("Projects/alpha.md")
      expect(text).toContain("Projects/beta.md")
      expect(text).toContain("Orphan Note.md")
      // The Multi Column fixture opens with `--- start-multi-column:` —
      // its presence proves the server booted without crashing on a note
      // whose first line gray-matter alone would reject
      expect(text).toContain("Multi Column Template.md")
    })

    it("vault_list_notes — folder filter", async () => {
      const result = await callTool({
        client,
        name: "vault_list_notes",
        args: { folder: "Projects" },
      })
      expect(result.isError).not.toBe(true)
      expect(JSON.parse(textContent(result))).toEqual(await listProjectNotes(vaultPath))
    })

    it("vault_list_notes — glob is relative to the folder", async () => {
      const result = await callTool({
        client,
        name: "vault_list_notes",
        args: { folder: "Projects", glob: "a*.md" },
      })
      expect(result.isError).not.toBe(true)
      expect(JSON.parse(textContent(result))).toEqual(["Projects/alpha.md"])
    })
  })

  describe("search tools", () => {
    it("vault_search", async () => {
      const result = await callTool({
        client,
        name: "vault_search",
        args: { query: "integration testing" },
      })
      expect(result.isError).not.toBe(true)
      const foundPaths = readFoundPaths(result)
      expect(foundPaths).toContain("Projects/alpha.md")
      expect(foundPaths).not.toContain("Orphan Note.md")
    })

    it("vault_search_by_tag", async () => {
      const result = await callTool({
        client,
        name: "vault_search_by_tag",
        args: { tag: "project" },
      })
      expect(result.isError).not.toBe(true)
      expect(readSortedPaths(result)).toEqual([
        "Projects/alpha.md",
        "Projects/beta.md",
        "Projects/board.md",
      ])
    })

    // The startup update fills body tags in the background, so the two tests
    // below retry until that pass has reached the fixture note

    it("vault_search_by_tag finds a tag written in a note's body and returns it in body_tags", async () => {
      await vi.waitFor(async () => {
        const result = await callTool({
          client,
          name: "vault_search_by_tag",
          args: { tag: "fixture-heading" },
        })
        expect(result.isError).not.toBe(true)
        const notes: Array<{ path: string; tags: string[]; body_tags?: string[] }> = JSON.parse(
          textContent(result),
        )
        expect(notes.map(({ path, tags, body_tags }) => ({ path, tags, body_tags }))).toEqual([
          {
            path: "Projects/body-tags.md",
            tags: [],
            body_tags: ["fixture-body", "fixture-heading", "fixture-comment"],
          },
        ])
      }, SPAWNED_SERVER_WAIT)
    })

    it("vault_list_tags counts tags written in note bodies, and not one inside code", async () => {
      await vi.waitFor(async () => {
        const result = await callTool({ client, name: "vault_list_tags" })
        expect(result.isError).not.toBe(true)
        const tagCounts: Array<{ tag: string; count: number }> = JSON.parse(textContent(result))
        // Only the fixture's tags are under test; the rest of the vault's tags vary with its notes
        const fixtureTagCounts = tagCounts.filter(({ tag }) => tag.startsWith("fixture-"))
        expect(fixtureTagCounts).toEqual([
          { tag: "fixture-body", count: 1 },
          { tag: "fixture-comment", count: 1 },
          { tag: "fixture-heading", count: 1 },
        ])
      }, SPAWNED_SERVER_WAIT)
    })

    it("vault_list_tags", async () => {
      const result = await callTool({ client, name: "vault_list_tags" })
      expect(result.isError).not.toBe(true)
      const text = textContent(result)
      expect(text).toContain("project")
      expect(text).toContain("active")
      expect(text).toContain("test")
    })

    it("vault_list_tags — query returns only the tags that share its words", async () => {
      await vi.waitFor(async () => {
        const result = await callTool({
          client,
          name: "vault_list_tags",
          args: { query: "body headings" },
        })
        expect(result.isError).not.toBe(true)
        expect(JSON.parse(textContent(result))).toEqual([
          { tag: "fixture-body", count: 1 },
          { tag: "fixture-heading", count: 1 },
        ])
      }, SPAWNED_SERVER_WAIT)
    })

    it("vault_recent_notes", async () => {
      const result = await callTool({ client, name: "vault_recent_notes" })
      expect(result.isError).not.toBe(true)
      expect(textContent(result)).toContain("Projects/alpha.md")
    })

    it("vault_search_by_folder", async () => {
      const result = await callTool({
        client,
        name: "vault_search_by_folder",
        args: { folder: "Projects" },
      })
      expect(result.isError).not.toBe(true)
      expect(readSortedPaths(result)).toEqual(await listProjectNotes(vaultPath))
    })

    it("vault_list_property_keys", async () => {
      const result = await callTool({
        client,
        name: "vault_list_property_keys",
      })
      expect(result.isError).not.toBe(true)
      const text = textContent(result)
      expect(text).toContain("status")
      expect(text).toContain("type")
      expect(text).toContain("tags")
    })

    it("vault_list_property_values", async () => {
      const result = await callTool({
        client,
        name: "vault_list_property_values",
        args: { key: "status" },
      })
      expect(result.isError).not.toBe(true)
      expect(JSON.parse(textContent(result))).toEqual([
        { value: "active", count: 1 },
        { value: "planning", count: 1 },
      ])
    })

    it("vault_search_by_property", async () => {
      const result = await callTool({
        client,
        name: "vault_search_by_property",
        args: { key: "status", value: "active" },
      })
      expect(result.isError).not.toBe(true)
      expect(readSortedPaths(result)).toEqual(["Projects/alpha.md"])
    })

    it("vault_get_backlinks", async () => {
      const result = await callTool({
        client,
        name: "vault_get_backlinks",
        args: { path: "Projects/beta.md" },
      })
      expect(result.isError).not.toBe(true)
      const linkingNote = await stat(join(vaultPath, "Projects/alpha.md"))
      expect(JSON.parse(textContent(result))).toEqual({
        path: "Projects/beta.md",
        backlinks: [{ path: "Projects/alpha.md", title: "Project Alpha", bytes: linkingNote.size }],
        count: 1,
      })
    })

    it("vault_get_backlinks lists the note that embeds an image", async () => {
      const embeddingNotePath = "Orphan Note.md"
      const embeddingNote = await stat(join(vaultPath, embeddingNotePath))

      const result = await callTool({
        client,
        name: "vault_get_backlinks",
        args: { path: "Attachments/site photo.png" },
      })

      const expectedBacklinks = {
        path: "Attachments/site photo.png",
        backlinks: [{ path: embeddingNotePath, title: "Orphan Note", bytes: embeddingNote.size }],
        count: 1,
      }
      expect(result).toEqual({
        content: [{ type: "text", text: JSON.stringify(expectedBacklinks) }],
        ...resultMeta,
      })
    })

    it("vault_get_outgoing_links", async () => {
      const result = await callTool({
        client,
        name: "vault_get_outgoing_links",
        args: { path: "Projects/alpha.md" },
      })
      expect(result.isError).not.toBe(true)
      const memoryFile = await stat(join(vaultPath, "About Me/Preferences.md"))
      const linkedProject = await stat(join(vaultPath, "Projects/beta.md"))
      expect(JSON.parse(textContent(result))).toEqual({
        path: "Projects/alpha.md",
        outgoing_links: [
          {
            path: "About Me/Preferences.md",
            title: "Preferences",
            exists: true,
            kind: "note",
            bytes: memoryFile.size,
            daily_note_forward_ref: false,
          },
          {
            path: "Projects/beta.md",
            title: "Project Beta",
            exists: true,
            kind: "note",
            bytes: linkedProject.size,
            daily_note_forward_ref: false,
          },
        ],
        count: 2,
      })
    })

    it("vault_find_orphans", async () => {
      const result = await callTool({ client, name: "vault_find_orphans" })
      expect(result.isError).not.toBe(true)
      const orphanPaths = readSortedPaths(result)
      expect(orphanPaths).toContain("Orphan Note.md")
      expect(orphanPaths).not.toContain("Projects/beta.md")
    })
  })

  describe("memory tools", () => {
    it("vault_list_memory_files", async () => {
      const result = await callTool({
        client,
        name: "vault_list_memory_files",
      })
      expect(result.isError).not.toBe(true)
      expect(textContent(result)).toContain("Preferences")
    })

    it("vault_get_memory — all", async () => {
      const result = await callTool({ client, name: "vault_get_memory" })
      expect(result.isError).not.toBe(true)
      expect(textContent(result)).toContain(PREFERENCES_BODY)
    })

    it("vault_get_memory — file + section", async () => {
      const result = await callTool({
        client,
        name: "vault_get_memory",
        args: { file: "Preferences", section: "Editor settings" },
      })
      expect(result.isError).not.toBe(true)
      expect(textContent(result)).toBe(EDITOR_SETTINGS_ENTRIES)
    })

    it("vault_get_memory — on_or_after returns structured entries", async () => {
      const result = await callTool({
        client,
        name: "vault_get_memory",
        args: {
          file: "Preferences",
          section: "Editor settings",
          on_or_after: "2026-01-08",
        },
      })
      expect(result.isError).not.toBe(true)
      const parsed = JSON.parse(textContent(result))
      expect(parsed).toEqual({
        on_or_after: "2026-01-08",
        total: 2,
        entries: [
          {
            file: "Preferences",
            section: "Editor settings (newest first)",
            date: "2026-01-12",
            text: "- **2026-01-12**: Prefers dark mode in all editors",
          },
          {
            file: "Preferences",
            section: "Editor settings (newest first)",
            date: "2026-01-08",
            text: "- **2026-01-08**: Uses Vim keybindings in VS Code",
          },
        ],
      })
    })

    it("vault_get_memory — on_or_after without section reads every section in document order", async () => {
      const result = await callTool({
        client,
        name: "vault_get_memory",
        args: { file: "Preferences", on_or_after: "2026-01-08" },
      })
      expect(result.isError).not.toBe(true)
      const parsed = JSON.parse(textContent(result))
      // Dates run 12 → 08 → 10, so a global date sort would reorder them.
      expect(parsed).toEqual({
        on_or_after: "2026-01-08",
        total: 3,
        entries: [
          {
            file: "Preferences",
            section: "Editor settings (newest first)",
            date: "2026-01-12",
            text: "- **2026-01-12**: Prefers dark mode in all editors",
          },
          {
            file: "Preferences",
            section: "Editor settings (newest first)",
            date: "2026-01-08",
            text: "- **2026-01-08**: Uses Vim keybindings in VS Code",
          },
          {
            file: "Preferences",
            section: "Workflow settings (newest first)",
            date: "2026-01-10",
            text: "- **2026-01-10**: Enables format on save",
          },
        ],
      })
    })

    it("vault_memory_recall", async () => {
      const result = await callTool({
        client,
        name: "vault_memory_recall",
        args: { query: "dark mode" },
      })
      expect(result.isError).not.toBe(true)
      expect(JSON.parse(textContent(result))).toEqual({
        entries: [
          {
            file: "Preferences",
            section: "Editor settings (newest first)",
            date: "2026-01-12",
            text: "- **2026-01-12**: Prefers dark mode in all editors",
          },
        ],
        total: 1,
        truncated: false,
        search_mode: "fts",
        reranked: false,
      })
    })

    it("vault_update_memory + vault_delete_memory cycle", async () => {
      const testDate = "2026-01-15"
      const updateResult = await callTool({
        client,
        name: "vault_update_memory",
        args: {
          file: "Preferences",
          section: "Editor settings",
          entry: "Integration test entry — SDK Client",
          options: { date: testDate },
        },
      })
      expect(updateResult.isError).not.toBe(true)

      // Verify the entry was added
      const verifyResult = await callTool({
        client,
        name: "vault_get_memory",
        args: { file: "Preferences", section: "Editor settings" },
      })
      expect(textContent(verifyResult)).toBe(
        `- **${testDate}**: Integration test entry — SDK Client\n${EDITOR_SETTINGS_ENTRIES}`,
      )

      const deleteResult = await callTool({
        client,
        name: "vault_delete_memory",
        args: {
          file: "Preferences",
          section: "Editor settings",
          date: testDate,
          entry: "Integration test entry — SDK Client",
        },
      })
      expect(deleteResult.isError).not.toBe(true)

      // Verify the entry was removed
      const afterDelete = await callTool({
        client,
        name: "vault_get_memory",
        args: { file: "Preferences", section: "Editor settings" },
      })
      expect(textContent(afterDelete)).toBe(EDITOR_SETTINGS_ENTRIES)
    })
  })

  describe("task tools", () => {
    it("vault_list_tasks", async () => {
      const result = await callTool({ client, name: "vault_list_tasks" })
      expect(result.isError).not.toBe(true)
      const text = textContent(result)
      expect(text).toContain("alpha-task-1")
      expect(text).toContain("alpha-task-2")
    })

    it("vault_list_tasks — query finds a finished task by any of its words, with no total", async () => {
      const result = await callTool({
        client,
        name: "vault_list_tasks",
        args: { query: "shipping parcels" },
      })

      expect(result.isError).not.toBe(true)
      expect(JSON.parse(textContent(result))).toEqual({
        tasks: [
          {
            path: "Projects/board.md",
            line: 21,
            status: "done",
            status_char: "x",
            description: "Shipped item",
            heading: "Done",
            folder: "Projects",
            created: "2026-01-01",
            done: "2026-01-14",
            depends_on: [],
            tags: [],
            block_id: "board-done-1",
            depth: 0,
            is_kanban_task: true,
          },
        ],
        search_mode: "fts",
      })
    })

    it("vault_list_tasks — query combines with an explicit status filter", async () => {
      const result = await callTool({
        client,
        name: "vault_list_tasks",
        args: { query: "shipping parcels", status: "not_done" },
      })

      expect(result.isError).not.toBe(true)
      expect(JSON.parse(textContent(result))).toEqual({ tasks: [], search_mode: "fts" })
    })

    it("vault_list_tasks — boot-time status registry excludes NON_TASK checkboxes", async () => {
      const result = await callTool({
        client,
        name: "vault_list_tasks",
        args: {
          path: "Projects/status-registry.md",
          status: "all",
          sort_by: "position",
        },
      })
      expect(result.isError).not.toBe(true)
      const json = JSON.parse(textContent(result))
      expect(json).toEqual({
        total: 1,
        tasks: [
          {
            path: "Projects/status-registry.md",
            line: 12,
            status: "todo",
            status_char: " ",
            description: "Normal task",
            heading: "Tasks",
            folder: "Projects",
            depends_on: [],
            tags: [],
            block_id: "normal-task",
            depth: 0,
            is_kanban_task: false,
          },
        ],
      })
    })

    it("vault_create_task — creates a card and verifies via readback", async () => {
      const dateBeforeWrite = DateTime.now().toISODate()
      const createResult = await callTool({
        client,
        name: "vault_create_task",
        args: {
          path: "Projects/alpha.md",
          description: "Integration test task",
          block_id: "integ-test-task",
          heading: "Tasks",
          priority: "medium",
        },
      })
      const dateAfterWrite = DateTime.now().toISODate()
      expect(createResult.isError).not.toBe(true)
      // The server stamps its own date, so the test may cross midnight around the call
      const possibleDates = [dateBeforeWrite, dateAfterWrite]
      // Non-Kanban note: default position is bottom of the Tasks section
      const possibleResults = possibleDates.map((date) => ({
        path: "Projects/alpha.md",
        line: 22,
        description: "Integration test task",
        block_id: "integ-test-task",
        heading: "Tasks",
        changes: [`created: (none) → ${date}`, "priority: (none) → medium"],
      }))
      expect(possibleResults).toContainEqual(JSON.parse(textContent(createResult)))

      // Verify the created task is in the file via vault_read_note
      const readback = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Projects/alpha.md", heading: "Tasks" },
      })
      const possibleTaskLines = possibleDates.map(
        (date) => `- [ ] Integration test task 🔼 ➕ ${date} ^integ-test-task`,
      )
      expect(possibleTaskLines).toContain(findTaskLine(readback, "integ-test-task"))
    })

    it("vault_list_tasks — top_level_only excludes sub-tasks", async () => {
      const allResult = await callTool({
        client,
        name: "vault_list_tasks",
        args: {
          path: "Projects/board.md",
          status: "all",
          sort_by: "position",
        },
      })
      const allJson = JSON.parse(textContent(allResult))
      // board.md fixture: 3 cards + 2 checklist items under the in-progress card
      expect(allJson.total).toBe(5)

      const topOnlyResult = await callTool({
        client,
        name: "vault_list_tasks",
        args: {
          path: "Projects/board.md",
          status: "all",
          sort_by: "position",
          top_level_only: true,
        },
      })
      const topOnlyJson = JSON.parse(textContent(topOnlyResult))

      expect(topOnlyJson.total).toBe(3)
      expect(
        topOnlyJson.tasks.map(
          (task: { description: string; depth: number; is_kanban_task: boolean }) => ({
            description: task.description,
            depth: task.depth,
            is_kanban_task: task.is_kanban_task,
          }),
        ),
      ).toEqual([
        { description: "In-progress feature", depth: 0, is_kanban_task: true },
        { description: "Planned work", depth: 0, is_kanban_task: true },
        { description: "Shipped item", depth: 0, is_kanban_task: true },
      ])
    })

    it("vault_list_tasks — subtask_progress reports checklist progress on every entry", async () => {
      const result = await callTool({
        client,
        name: "vault_list_tasks",
        args: {
          path: "Projects/board.md",
          status: "all",
          sort_by: "position",
          top_level_only: true,
        },
      })
      expect(result.isError).not.toBe(true)
      const json = JSON.parse(textContent(result))

      // board.md fixture: the in-progress card has one done + one todo
      // checklist item; the other cards have no checklist, so the
      // serialized entries carry no subtask_progress key at all.
      expect(
        json.tasks.map((task: { block_id: string; subtask_progress: unknown }) => ({
          block_id: task.block_id,
          ...("subtask_progress" in task ? { subtask_progress: task.subtask_progress } : {}),
        })),
      ).toEqual([
        {
          block_id: "board-active-1",
          subtask_progress: { done: 1, total: 2 },
        },
        { block_id: "board-next-1" },
        { block_id: "board-done-1" },
      ])
    })

    it("vault_update_task — description edit preserves metadata", async () => {
      const result = await callTool({
        client,
        name: "vault_update_task",
        args: {
          path: "Projects/alpha.md",
          block_id: "alpha-task-2",
          description: "Renamed second task",
        },
      })
      expect(result.isError).not.toBe(true)
      const json = JSON.parse(textContent(result))
      // Line 21: the vault_create_task case above appended to the bottom
      // of the Tasks section, so this task's line is unchanged.
      expect(json).toEqual({
        path: "Projects/alpha.md",
        line: 21,
        description: "Renamed second task",
        block_id: "alpha-task-2",
        heading: "Tasks",
        changes: ["description: Second task → Renamed second task"],
      })
    })

    it("vault_update_task — an empty expected_description matches a task with no text", async () => {
      await callTool({
        client,
        name: "vault_write_note",
        args: { path: "Projects/textless-task.md", body: "- [ ] ➕ 2026-07-01\n" },
      })
      const result = await callTool({
        client,
        name: "vault_update_task",
        args: {
          path: "Projects/textless-task.md",
          line: 1,
          expected_description: "",
          status: "in_progress",
        },
      })
      expect(result.isError).not.toBe(true)
      expect(JSON.parse(textContent(result))).toEqual({
        path: "Projects/textless-task.md",
        line: 1,
        description: "",
        changes: ["status: todo → in_progress"],
      })
    })

    it("vault_update_task — verify priority applied", async () => {
      const result = await callTool({
        client,
        name: "vault_update_task",
        args: {
          path: "Projects/alpha.md",
          block_id: "alpha-task-1",
          priority: "high",
        },
      })
      expect(result.isError).not.toBe(true)

      // Re-read the task section and verify the priority landed on the right line
      const readback = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Projects/alpha.md", heading: "Tasks" },
      })
      expect(findTaskLine(readback, "alpha-task-1")).toBe(
        "- [ ] First task for Alpha ⏫ ➕ 2026-01-10 📅 2026-02-20 ^alpha-task-1",
      )
    })

    it("vault_update_task — completing a recurring task spawns the next occurrence", async () => {
      // The server stamps ✅ with its own clock; bracketing the write pins
      // the stamp to the write's day even across a midnight boundary.
      const dateBeforeWrite = DateTime.now().toISODate()
      const result = await callTool({
        client,
        name: "vault_update_task",
        args: {
          path: "Projects/recurring.md",
          block_id: "water-plants",
          status: "done",
        },
      })
      const dateAfterWrite = DateTime.now().toISODate()
      expect(result.isError).not.toBe(true)
      const json = JSON.parse(textContent(result))
      expect(json).toEqual({
        path: "Projects/recurring.md",
        line: 8,
        description: "Water plants",
        block_id: "water-plants",
        heading: "Habits",
        next_occurrence: {
          line: 7,
          description: "Water plants",
          due: "2026-01-12",
        },
        changes: ["status: todo → done", "next_occurrence: (none) → line 7"],
      })

      const readback = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Projects/recurring.md", heading: "Habits" },
      })
      // The ✅ date the server stamped, captured from the readback.
      const STAMPED_DONE_DATE_RE = /✅ (\d{4}-\d{2}-\d{2})/
      const completionDate = STAMPED_DONE_DATE_RE.exec(textContent(readback))?.[1]
      expect([dateBeforeWrite, dateAfterWrite]).toContain(completionDate)
      expect(textContent(readback)).toBe(
        `## Habits\n\n- [ ] Water plants 🔁 every week 📅 2026-01-12\n- [x] Water plants 🔁 every week 📅 2026-01-05 ✅ ${completionDate} ^water-plants\n- [ ] Temp task 🏁 delete ➕ 2026-01-01 ^temp-task\n`,
      )
    })

    it("vault_update_task — set on_completion and verify it persists", async () => {
      const setResult = await callTool({
        client,
        name: "vault_update_task",
        args: {
          path: "Projects/recurring.md",
          block_id: "temp-task",
          on_completion: "keep",
        },
      })
      expect(setResult.isError).not.toBe(true)
      const setJson = JSON.parse(textContent(setResult))
      expect(setJson).toEqual({
        path: "Projects/recurring.md",
        line: 9,
        description: "Temp task",
        block_id: "temp-task",
        heading: "Habits",
        changes: ["on_completion: delete → keep"],
      })

      const setReadback = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Projects/recurring.md", heading: "Habits" },
      })
      expect(findTaskLine(setReadback, "temp-task")).toBe(
        "- [ ] Temp task 🏁 keep ➕ 2026-01-01 ^temp-task",
      )

      const clearResult = await callTool({
        client,
        name: "vault_update_task",
        args: {
          path: "Projects/recurring.md",
          block_id: "temp-task",
          on_completion: null,
        },
      })
      expect(clearResult.isError).not.toBe(true)
      const clearJson = JSON.parse(textContent(clearResult))
      expect(clearJson).toEqual({
        path: "Projects/recurring.md",
        line: 9,
        description: "Temp task",
        block_id: "temp-task",
        heading: "Habits",
        changes: ["on_completion: keep → (none)"],
      })
    })

    it("vault_create_task — on_completion appears in the created line", async () => {
      const todayDate = DateTime.now().toISODate()
      const result = await callTool({
        client,
        name: "vault_create_task",
        args: {
          path: "Projects/recurring.md",
          description: "Disposable task",
          block_id: "disposable",
          heading: "Habits",
          on_completion: "delete",
        },
      })
      expect(result.isError).not.toBe(true)
      const json = JSON.parse(textContent(result))
      expect(json).toEqual({
        path: "Projects/recurring.md",
        line: 10,
        description: "Disposable task",
        block_id: "disposable",
        heading: "Habits",
        changes: [`created: (none) → ${todayDate}`, "on_completion: (none) → delete"],
      })

      const readback = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Projects/recurring.md", heading: "Habits" },
      })
      // The section carries tasks mutated by prior integration tests in
      // the same server boot (the ✅ date from the recurrence test is not
      // available here), so only the created task's line is asserted.
      expect(findTaskLine(readback, "disposable")).toBe(
        `- [ ] Disposable task 🏁 delete ➕ ${todayDate} ^disposable`,
      )
    })

    it("vault_create_task — integer position inserts at the specified slot", async () => {
      const createResult = await callTool({
        client,
        name: "vault_create_task",
        args: {
          path: "Projects/board.md",
          description: "Position test card",
          block_id: "pos-test",
          heading: "Active",
          position: 1,
        },
      })
      expect(createResult.isError).not.toBe(true)
      const createJson = JSON.parse(textContent(createResult))
      expect(createJson.heading).toBe("Active")

      const readback = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Projects/board.md", heading: "Active" },
      })
      expect(listCardBlockIds(readback)).toEqual(["pos-test", "board-active-1"])
    })

    it("vault_update_task — same-lane reorder via position", async () => {
      const setupResult = await callTool({
        client,
        name: "vault_create_task",
        args: {
          path: "Projects/board.md",
          description: "Reorder test card",
          block_id: "reorder-test",
          heading: "Active",
          position: 1,
        },
      })
      expect(setupResult.isError).not.toBe(true)

      const reorderResult = await callTool({
        client,
        name: "vault_update_task",
        args: {
          path: "Projects/board.md",
          block_id: "reorder-test",
          position: 2,
        },
      })
      expect(reorderResult.isError).not.toBe(true)
      const reorderJson = JSON.parse(textContent(reorderResult))
      expect(reorderJson.changes).toEqual(["position: 1 → 2"])

      const readback = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Projects/board.md", heading: "Active" },
      })
      // "pos-test" is the card the test above created in this lane
      expect(listCardBlockIds(readback)).toEqual(["pos-test", "reorder-test", "board-active-1"])
    })

    it("vault_create_task — a Kanban sub-task is written without a block id", async () => {
      const todayDate = DateTime.now().toISODate()
      const setupResult = await callTool({
        client,
        name: "vault_write_note",
        args: {
          path: "Projects/kb-subtask.md",
          properties: { "kanban-plugin": "board" },
          body: "## Active\n\n- [ ] Card ^kb-card\n\t- [ ] Existing item\n",
        },
      })
      onTestFinished(async () => {
        await callTool({
          client,
          name: "vault_delete_note",
          args: { path: "Projects/kb-subtask.md" },
        })
      })
      expect(setupResult.isError).not.toBe(true)

      const createResult = await callTool({
        client,
        name: "vault_create_task",
        args: {
          path: "Projects/kb-subtask.md",
          description: "Write the tests",
          parent_block_id: "kb-card",
          due: "2026-11-02",
        },
      })
      expect(createResult.isError).not.toBe(true)
      expect(JSON.parse(textContent(createResult))).toEqual({
        path: "Projects/kb-subtask.md",
        line: 8,
        description: "Write the tests",
        heading: "Active",
        changes: [`created: (none) → ${todayDate}`, "due: (none) → 2026-11-02"],
      })

      const readback = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Projects/kb-subtask.md", heading: "Active" },
      })
      expect(textContent(readback)).toBe(
        `## Active\n\n- [ ] Card ^kb-card\n\t- [ ] Existing item\n\t- [ ] Write the tests ➕ ${todayDate} 📅 2026-11-02\n`,
      )
    })

    it("vault_update_task — assign_block_id null removes the block id", async () => {
      const setupResult = await callTool({
        client,
        name: "vault_write_note",
        args: {
          path: "Projects/remove-block-id.md",
          body: "## Tasks\n\n- [ ] Keep the text 📅 2026-11-02 ^old-id\n",
        },
      })
      onTestFinished(async () => {
        await callTool({
          client,
          name: "vault_delete_note",
          args: { path: "Projects/remove-block-id.md" },
        })
      })
      expect(setupResult.isError).not.toBe(true)

      const updateResult = await callTool({
        client,
        name: "vault_update_task",
        args: { path: "Projects/remove-block-id.md", block_id: "old-id", assign_block_id: null },
      })
      expect(updateResult.isError).not.toBe(true)
      expect(JSON.parse(textContent(updateResult))).toEqual({
        path: "Projects/remove-block-id.md",
        line: 3,
        description: "Keep the text",
        heading: "Tasks",
        changes: ["block_id: old-id → (none)"],
      })

      const readback = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Projects/remove-block-id.md" },
      })
      expect(textContent(readback)).toBe("## Tasks\n\n- [ ] Keep the text 📅 2026-11-02\n")
    })

    it("vault_update_task — next_block_id names the next occurrence, which a later call targets by it", async () => {
      const setupResult = await callTool({
        client,
        name: "vault_write_note",
        args: {
          path: "Projects/recurring-next-id.md",
          body: "## Habits\n\n- [ ] Stretch 🔁 every week 📅 2026-02-02 ^stretch\n",
        },
      })
      onTestFinished(async () => {
        await callTool({
          client,
          name: "vault_delete_note",
          args: { path: "Projects/recurring-next-id.md" },
        })
      })
      expect(setupResult.isError).not.toBe(true)

      const completeResult = await callTool({
        client,
        name: "vault_update_task",
        args: {
          path: "Projects/recurring-next-id.md",
          block_id: "stretch",
          status: "done",
          next_block_id: "stretch-2026-02-09",
        },
      })
      expect(completeResult.isError).not.toBe(true)
      expect(JSON.parse(textContent(completeResult))).toEqual({
        path: "Projects/recurring-next-id.md",
        line: 4,
        description: "Stretch",
        block_id: "stretch",
        heading: "Habits",
        next_occurrence: {
          line: 3,
          description: "Stretch",
          block_id: "stretch-2026-02-09",
          due: "2026-02-09",
        },
        changes: ["status: todo → done", "next_occurrence: (none) → line 3"],
      })

      const priorityResult = await callTool({
        client,
        name: "vault_update_task",
        args: {
          path: "Projects/recurring-next-id.md",
          block_id: "stretch-2026-02-09",
          priority: "high",
        },
      })
      expect(priorityResult.isError).not.toBe(true)
      expect(JSON.parse(textContent(priorityResult))).toEqual({
        path: "Projects/recurring-next-id.md",
        line: 3,
        description: "Stretch",
        block_id: "stretch-2026-02-09",
        heading: "Habits",
        changes: ["priority: (none) → high"],
      })
    })
  })

  describe("daily note tool", () => {
    it("vault_get_daily_note", async () => {
      const result = await callTool({
        client,
        name: "vault_get_daily_note",
        args: { date: "2026-01-15" },
      })
      expect(result.isError).not.toBe(true)
      expect(JSON.parse(textContent(result))).toEqual({
        path: "Daily Notes/2026-01-15.md",
        content: await readFile(join(vaultPath, "Daily Notes/2026-01-15.md"), "utf8"),
        exists: true,
      })
    })
  })

  describe("write chain", () => {
    it("writes a 1 MB note through the authenticated MCP SDK client", async () => {
      const body = "a".repeat(1024 * 1024) + "\n"
      const path = "Scratch/large-write.md"
      onTestFinished(() => rm(join(vaultPath, path), { force: true }))
      const result = await callTool({ client, name: "vault_write_note", args: { path, body } })

      expect(result).toEqual({
        content: [{ type: "text", text: `Wrote ${path}` }],
        ...resultMeta,
      })
      expect(await readFile(join(vaultPath, path), "utf8")).toBe(body)
    })

    it("renames a tag in properties and text, as a dry run of the same call says", async () => {
      const folderPath = join(vaultPath, "Scratch/Tags")
      onTestFinished(() => rm(folderPath, { recursive: true, force: true }))
      await mkdir(folderPath, { recursive: true })
      const plan = "---\nid: 007\ntags: [renametest/a, kept]\n---\n#RenameTest and `#renametest`\n"
      await writeFile(join(folderPath, "Plan.md"), plan, "utf8")
      await writeFile(join(folderPath, "Log.md"), "- done #renametest/b\n", "utf8")
      const args = { from: "#renametest", to: "area/renamed" }

      const dryRun = await callTool({
        client,
        name: "vault_rename_tag",
        args: { ...args, dry_run: true },
      })
      const planAfterDryRun = await readFile(join(folderPath, "Plan.md"), "utf8")
      const renamed = await callTool({ client, name: "vault_rename_tag", args })

      const expectedResult = {
        notes_changed: 2,
        occurrences: 3,
        renamed_tags: [
          { from: "RenameTest", to: "area/renamed" },
          { from: "renametest/a", to: "area/renamed/a" },
          { from: "renametest/b", to: "area/renamed/b" },
        ],
        notes: ["Scratch/Tags/Log.md", "Scratch/Tags/Plan.md"],
      }
      expect(JSON.parse(textContent(dryRun))).toEqual({ dry_run: true, ...expectedResult })
      expect(planAfterDryRun).toBe(plan)
      expect(JSON.parse(textContent(renamed))).toEqual(expectedResult)
      expect(await readFile(join(folderPath, "Plan.md"), "utf8")).toBe(
        "---\nid: 007\ntags:\n  - area/renamed/a\n  - kept\n---\n#area/renamed and `#renametest`\n",
      )
      expect(await readFile(join(folderPath, "Log.md"), "utf8")).toBe("- done #area/renamed/b\n")
    })

    it("tells the caller what the characters in a new name limit, on a write and on a move", async () => {
      const folderPath = join(vaultPath, "Scratch/Limits")
      onTestFinished(() => rm(folderPath, { recursive: true, force: true }))
      await mkdir(folderPath, { recursive: true })

      const written = await callTool({
        client,
        name: "vault_write_note",
        args: { path: "Scratch/Limits/C# notes.md", body: "text" },
      })
      const moved = await callTool({
        client,
        name: "vault_move_note",
        args: {
          old_path: "Scratch/Limits/C# notes.md",
          new_path: "Scratch/Limits/What is it?.md",
        },
      })

      expect(written).toEqual({
        content: [
          {
            type: "text",
            text: `Wrote Scratch/Limits/C# notes.md. ${linkAdvisory({ quotedCharacter: '"#"', addedPath: "C# notes.md" })}`,
          },
        ],
        ...resultMeta,
      })
      expect(JSON.parse(textContent(moved))).toEqual({
        moved_to: "Scratch/Limits/What is it?.md",
        links_updated: 0,
        updated_notes: [],
        pruned_empty_folders: 0,
        advisories: [deviceAdvisory({ quotedCharacter: '"?"', addedPath: "What is it?.md" })],
      })
      expect(await readdir(folderPath)).toEqual(["What is it?.md"])
    })

    it("lists, reads, moves and deletes a note whose stored name holds a colon", async () => {
      const folderPath = join(vaultPath, "Scratch/Stored")
      onTestFinished(() => rm(folderPath, { recursive: true, force: true }))
      await mkdir(folderPath, { recursive: true })
      await writeFile(join(folderPath, "Standup 10:30.md"), "the note\n", "utf8")

      const listed = await callTool({
        client,
        name: "vault_list_notes",
        args: { folder: "Scratch/Stored" },
      })
      const read = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Scratch/Stored/Standup 10:30.md" },
      })
      const moved = await callTool({
        client,
        name: "vault_move_note",
        args: {
          old_path: "Scratch/Stored/Standup 10:30.md",
          new_path: "Scratch/Stored/Old/Standup 10:30.md",
        },
      })
      const movedText = await readFile(join(folderPath, "Old/Standup 10:30.md"), "utf8")
      const deleted = await callTool({
        client,
        name: "vault_delete_note",
        args: { path: "Scratch/Stored/Old/Standup 10:30.md" },
      })

      expect(JSON.parse(textContent(listed))).toEqual(["Scratch/Stored/Standup 10:30.md"])
      expect(textContent(read)).toBe("the note\n")
      expect(JSON.parse(textContent(moved))).toEqual({
        moved_to: "Scratch/Stored/Old/Standup 10:30.md",
        links_updated: 0,
        updated_notes: [],
        pruned_empty_folders: 0,
      })
      expect(movedText).toBe("the note\n")
      expect(deleted).toEqual({
        content: [
          {
            type: "text",
            text: "Moved Scratch/Stored/Old/Standup 10:30.md to trash (.trash/Scratch/Stored/Old/Standup 10:30.md)",
          },
        ],
        ...resultMeta,
      })
      expect(await readdir(join(folderPath, "Old"))).toEqual([])
    })

    it("keeps a hand-written properties block through a property merge and a task completion", async () => {
      const path = "Scratch/hand-written-block.md"
      const buildNote = (status: string, task: string): string => {
        return `---\n# review states\nstatus: ${status}  # draft | done\nid: 12345678901234567890\nlead: 007\n---\n${task}\n`
      }
      onTestFinished(() => rm(join(vaultPath, path), { force: true }))
      await writeFile(join(vaultPath, path), buildNote("draft", "- [ ] Ship it ^ship"), "utf8")

      const merged = await callTool({
        client,
        name: "vault_update_properties",
        args: { path, properties: { status: "done" } },
      })
      const dateBeforeWrite = DateTime.now().toISODate()
      const completed = await callTool({
        client,
        name: "vault_update_task",
        args: { path, block_id: "ship", status: "done" },
      })
      const dateAfterWrite = DateTime.now().toISODate()

      expect(merged).toEqual({
        content: [{ type: "text", text: `Updated properties on ${path}` }],
        ...resultMeta,
      })
      expect(completed.isError).not.toBe(true)

      // The server stamps its own date, so the test may cross midnight around the call
      const possibleNotes = [dateBeforeWrite, dateAfterWrite].map((date) => {
        return buildNote("done", `- [x] Ship it ✅ ${date} ^ship`)
      })
      expect(possibleNotes).toContain(await readFile(join(vaultPath, path), "utf8"))
    })

    it("write → patch → replace → delete_span → replace_span → insert_at_anchor → update_properties → move → delete", async () => {
      // write
      const writeResult = await callTool({
        client,
        name: "vault_write_note",
        args: {
          path: "Scratch/test-write.md",
          body: "# Test Write\n\nCreated by integration test.\n\nRemovable line.",
        },
      })
      expect(writeResult.isError).not.toBe(true)
      const afterWrite = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Scratch/test-write.md" },
      })
      expect(textContent(afterWrite)).toBe(
        "# Test Write\n\nCreated by integration test.\n\nRemovable line.\n",
      )

      // patch
      const patchResult = await callTool({
        client,
        name: "vault_patch_note",
        args: {
          path: "Scratch/test-write.md",
          operation: "append",
          content: "\nAppended line.",
        },
      })
      expect(patchResult.isError).not.toBe(true)
      const afterPatch = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Scratch/test-write.md" },
      })
      expect(textContent(afterPatch)).toBe(
        "# Test Write\n\nCreated by integration test.\n\nRemovable line.\n\nAppended line.\n",
      )

      // replace — verify the replacement happened
      const replaceResult = await callTool({
        client,
        name: "vault_replace_in_note",
        args: {
          path: "Scratch/test-write.md",
          old_text: "Appended line.",
          new_text: "Replaced line.",
        },
      })
      expect(replaceResult.isError).not.toBe(true)
      const afterReplace = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Scratch/test-write.md" },
      })
      expect(textContent(afterReplace)).toBe(
        "# Test Write\n\nCreated by integration test.\n\nRemovable line.\n\nReplaced line.\n",
      )

      // delete_span — verify the line was removed
      const deleteSpanResult = await callTool({
        client,
        name: "vault_delete_span",
        args: {
          path: "Scratch/test-write.md",
          start_anchor: "Removable line",
        },
      })
      expect(deleteSpanResult.isError).not.toBe(true)
      const afterSpan = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Scratch/test-write.md" },
      })
      expect(textContent(afterSpan)).toBe(
        "# Test Write\n\nCreated by integration test.\n\nReplaced line.\n",
      )

      // replace_span — verify anchor-based replacement
      const replaceSpanResult = await callTool({
        client,
        name: "vault_replace_span",
        args: {
          path: "Scratch/test-write.md",
          start_anchor: "Replaced line",
          content: "Span-replaced line.",
        },
      })
      expect(replaceSpanResult.isError).not.toBe(true)
      const afterReplaceSpan = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Scratch/test-write.md" },
      })
      expect(textContent(afterReplaceSpan)).toBe(
        "# Test Write\n\nCreated by integration test.\n\nSpan-replaced line.\n",
      )

      // insert_at_anchor — verify anchor-based insertion
      const insertResult = await callTool({
        client,
        name: "vault_insert_at_anchor",
        args: {
          path: "Scratch/test-write.md",
          anchor: "Span-replaced line",
          position: "after",
          content: "Inserted line.",
        },
      })
      expect(insertResult.isError).not.toBe(true)
      const afterInsert = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Scratch/test-write.md" },
      })
      expect(textContent(afterInsert)).toBe(
        "# Test Write\n\nCreated by integration test.\n\nSpan-replaced line.\nInserted line.\n",
      )

      // update_properties — verify frontmatter merged
      const propsResult = await callTool({
        client,
        name: "vault_update_properties",
        args: {
          path: "Scratch/test-write.md",
          properties: { tags: ["test"], type: "scratch" },
        },
      })
      expect(propsResult.isError).not.toBe(true)
      const afterProps = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Scratch/test-write.md", properties_only: true },
      })
      expect(JSON.parse(textContent(afterProps))).toEqual({ tags: ["test"], type: "scratch" })

      // move
      const moveResult = await callTool({
        client,
        name: "vault_move_note",
        args: {
          old_path: "Scratch/test-write.md",
          new_path: "Scratch/test-moved.md",
        },
      })
      expect(moveResult.isError).not.toBe(true)
      const afterMoveOld = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Scratch/test-write.md" },
      })
      expect(afterMoveOld.isError).toBe(true)
      const afterMoveNew = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Scratch/test-moved.md" },
      })
      expect(textContent(afterMoveNew)).toBe(
        "---\ntags:\n  - test\ntype: scratch\n---\n# Test Write\n\nCreated by integration test.\n\nSpan-replaced line.\nInserted line.\n",
      )

      // delete — the fixture vault sets trashOption "local", so the note
      // moves to .trash/ rather than being unlinked; assert that outcome
      // so the read failure below can't come from anything else
      const deleteResult = await callTool({
        client,
        name: "vault_delete_note",
        args: { path: "Scratch/test-moved.md" },
      })
      expect(deleteResult.isError).not.toBe(true)
      expect(textContent(deleteResult)).toBe(
        "Moved Scratch/test-moved.md to trash (.trash/Scratch/test-moved.md)",
      )
      const afterDelete = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Scratch/test-moved.md" },
      })
      expect(afterDelete.isError).toBe(true)
    })
  })

  describe("trash on delete", () => {
    it("moves to .trash/ when trashOption is local and reports the trash location", async () => {
      await callTool({
        client,
        name: "vault_write_note",
        args: { path: "Scratch/trash-test.md", body: "trash me" },
      })

      const deleteResult = await callTool({
        client,
        name: "vault_delete_note",
        args: { path: "Scratch/trash-test.md" },
      })

      expect(deleteResult.isError).not.toBe(true)
      expect(textContent(deleteResult)).toBe(
        "Moved Scratch/trash-test.md to trash (.trash/Scratch/trash-test.md)",
      )

      const afterDelete = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Scratch/trash-test.md" },
      })
      expect(afterDelete.isError).toBe(true)
    })
  })

  describe("a backslash in a note path", () => {
    it("reads and deletes the note the separator spelling names", async () => {
      const writeResult = await callTool({
        client,
        name: "vault_write_note",
        args: { path: "Scratch/backslash-test.md", body: "Written with slashes." },
      })
      onTestFinished(async () => {
        await callTool({
          client,
          name: "vault_delete_note",
          args: { path: "Scratch/backslash-test.md" },
        })
      })
      expect(writeResult.isError).not.toBe(true)

      const readResult = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Scratch\\backslash-test.md" },
      })
      expect(readResult.isError).not.toBe(true)
      expect(textContent(readResult)).toBe("Written with slashes.\n")

      const deleteResult = await callTool({
        client,
        name: "vault_delete_note",
        args: { path: "Scratch\\backslash-test.md" },
      })
      expect(deleteResult.isError).not.toBe(true)
      // The message quotes the path as sent; the trash location is the note's own
      expect(textContent(deleteResult)).toBe(
        "Moved Scratch\\backslash-test.md to trash (.trash/Scratch/backslash-test.md)",
      )

      const afterDelete = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Scratch/backslash-test.md" },
      })
      expect(afterDelete.isError).toBe(true)
      expect(textContent(afterDelete)).toBe('[Error]: note not found: "Scratch/backslash-test.md"')
    })
  })

  describe("asset tools", () => {
    it("vault_list_files", async () => {
      const result = await callTool({ client, name: "vault_list_files" })
      expect(result.isError).not.toBe(true)
      const text = textContent(result)
      expect(text).toContain("test-data.txt")
      expect(text).toContain("Boards/test.canvas")
    })

    it("vault_list_files keeps only the files a glob inside the folder matches", async () => {
      // The fixture's Boards folder holds only the canvas the glob keeps, so
      // this file gives the glob something to drop
      const decoyPath = join(vaultPath, "Boards", "sketch.png")
      await writeFile(decoyPath, "not an image")
      onTestFinished(() => rm(decoyPath, { force: true }))

      const result = await callTool({
        client,
        name: "vault_list_files",
        args: { folder: "Boards", glob: "*.canvas" },
      })

      expect(result.isError).not.toBe(true)
      const canvas = await stat(join(vaultPath, "Boards/test.canvas"))
      expect(JSON.parse(textContent(result))).toEqual({
        files: [{ path: "Boards/test.canvas", extension: ".canvas", bytes: canvas.size }],
        extension_counts: { ".canvas": 1 },
        total: 1,
        truncated: false,
      })
    })

    it("vault_read_file — text", async () => {
      const result = await callTool({
        client,
        name: "vault_read_file",
        args: { path: "test-data.txt" },
      })
      expect(result.isError).not.toBe(true)
      expect(textContent(result)).toBe(
        "This is a plain text file for testing vault_read_file.\nLine 2 of the test data.\nLine 3 of the test data.\n",
      )
    })

    it("vault_read_file — canvas", async () => {
      const result = await callTool({
        client,
        name: "vault_read_file",
        args: { path: "Boards/test.canvas" },
      })
      expect(result.isError).not.toBe(true)
      expect(textContent(result)).toBe(
        "# Canvas: 2 nodes, 1 edge\n\n[text]\nNode A\n\n[text]\nNode B\n\n## Connections\n\nNode A → Node B (connects to)",
      )
    })

    it("vault_read_file — canvas raw mode", async () => {
      const result = await callTool({
        client,
        name: "vault_read_file",
        args: { path: "Boards/test.canvas", raw: true },
      })
      expect(result.isError).not.toBe(true)
      expect(textContent(result)).toBe(
        await readFile(join(vaultPath, "Boards/test.canvas"), "utf8"),
      )
    })

    it("vault_write_file — creates a canvas, then replaces it, as vault_read_file returns it", async () => {
      const canvasPath = "Scratch/written.canvas"
      onTestFinished(() => rm(join(vaultPath, canvasPath), { force: true }))
      const firstCanvas = '{"nodes":[],"edges":[]}'
      const secondCanvas =
        '{"nodes":[{"id":"n1","type":"text","text":"Zebra card","x":0,"y":0,"width":200,"height":80}],"edges":[]}'

      const created = await callTool({
        client,
        name: "vault_write_file",
        args: { path: canvasPath, content: firstCanvas },
      })
      const createdReadback = await callTool({
        client,
        name: "vault_read_file",
        args: { path: canvasPath, raw: true },
      })
      const replaced = await callTool({
        client,
        name: "vault_write_file",
        args: { path: canvasPath, content: secondCanvas, overwrite: true },
      })
      const readback = await callTool({
        client,
        name: "vault_read_file",
        args: { path: canvasPath, raw: true },
      })

      expect(textContent(created)).toBe(`Wrote ${canvasPath}`)
      expect(textContent(createdReadback)).toBe(firstCanvas)
      expect(textContent(replaced)).toBe(`Wrote ${canvasPath}`)
      expect(textContent(readback)).toBe(secondCanvas)
    })

    it.each([
      {
        label: "a PNG",
        path: "Scratch/written.png",
        base64: ONE_PIXEL_PNG_BASE64,
      },
      {
        label: "a PDF",
        path: "Scratch/written.pdf",
        base64: Buffer.from(MINIMAL_PDF_TEXT, "latin1").toString("base64"),
      },
    ])(
      "vault_write_file — saves $label from base64 byte for byte and reports its SHA-256",
      async ({ path, base64 }) => {
        onTestFinished(() => rm(join(vaultPath, path), { force: true }))
        const bytes = Buffer.from(base64, "base64")
        const sha256 = createHash("sha256").update(bytes).digest("hex")

        const written = await callTool({
          client,
          name: "vault_write_file",
          args: { path, content: base64 },
        })

        expect(textContent(written)).toBe(
          `Wrote ${path} (${bytes.length} bytes, SHA-256 ${sha256})`,
        )
        await expect(readFile(join(vaultPath, path))).resolves.toEqual(bytes)
      },
    )

    it("serves no upload route while upload links are off", async () => {
      const response = await fetch(`http://127.0.0.1:${port}/upload`, {
        method: "PUT",
        headers: { Authorization: "Bearer made-up-code" },
        body: "text",
      })

      expect(response.status).toBe(404)
      // Express's own 404 page, not the upload route's answer: its HTML
      // wrapper is Express's to change, so only the line it names is pinned.
      expect(await response.text()).toContain("Cannot PUT /upload")
    })

    it("vault_delete_file — moves a written canvas to .trash/ and prunes its emptied folder", async () => {
      // The fixture vault's app.json sets "Move to Obsidian trash", so the file
      // lands in .trash/ with no retention record, as the note deletes do here
      const canvasPath = "Disposable/scratch.canvas"
      onTestFinished(() => rm(join(vaultPath, ".trash", canvasPath), { force: true }))
      await callTool({
        client,
        name: "vault_write_file",
        args: { path: canvasPath, content: '{"nodes":[],"edges":[]}' },
      })

      const deleted = await callTool({
        client,
        name: "vault_delete_file",
        args: { path: canvasPath, prune_empty_folders: true },
      })
      const readback = await callTool({
        client,
        name: "vault_read_file",
        args: { path: canvasPath },
      })

      expect(textContent(deleted)).toBe(
        `Moved ${canvasPath} to trash (.trash/${canvasPath}) (removed 1 empty folder)`,
      )
      expect(readback).toEqual({
        content: [{ type: "text", text: `[Error]: file not found: "${canvasPath}"` }],
        isError: true,
        ...resultMeta,
      })
      await expect(readFile(join(vaultPath, ".trash", canvasPath), "utf8")).resolves.toBe(
        '{"nodes":[],"edges":[]}',
      )
      await expect(statOrNull(join(vaultPath, "Disposable"))).resolves.toBeNull()
    })

    it("vault_move_file — renames a written canvas into a subfolder and rewrites the note that links it", async () => {
      const folder = "Movable"
      onTestFinished(() => rm(join(vaultPath, folder), { recursive: true, force: true }))
      await callTool({
        client,
        name: "vault_write_file",
        args: { path: `${folder}/board.canvas`, content: '{"nodes":[],"edges":[]}' },
      })
      await callTool({
        client,
        name: "vault_write_note",
        args: {
          path: `${folder}/Hub.md`,
          body: `Path [[${folder}/board.canvas]] and markdown [board](board.canvas).`,
        },
      })

      const moved = await callTool({
        client,
        name: "vault_move_file",
        args: { old_path: `${folder}/board.canvas`, new_path: `${folder}/sub/roadmap.canvas` },
      })
      const hubAfter = await callTool({
        client,
        name: "vault_read_note",
        args: { path: `${folder}/Hub.md` },
      })
      const movedFile = await callTool({
        client,
        name: "vault_read_file",
        args: { path: `${folder}/sub/roadmap.canvas`, raw: true },
      })
      const oldPath = await callTool({
        client,
        name: "vault_read_file",
        args: { path: `${folder}/board.canvas` },
      })

      expect(JSON.parse(textContent(moved))).toEqual({
        moved_to: `${folder}/sub/roadmap.canvas`,
        links_updated: 2,
        updated_notes: [`${folder}/Hub.md`],
        pruned_empty_folders: 0,
      })
      expect(textContent(hubAfter)).toBe(
        `Path [[${folder}/sub/roadmap.canvas]] and markdown [board](sub/roadmap.canvas).\n`,
      )
      expect(textContent(movedFile)).toBe('{"nodes":[],"edges":[]}')
      expect(oldPath).toEqual({
        content: [{ type: "text", text: `[Error]: file not found: "${folder}/board.canvas"` }],
        isError: true,
        ...resultMeta,
      })
    })

    it("vault_move_note — rewrites a link that the moved note would take from another note", async () => {
      const folder = "Shared Names"
      onTestFinished(() => rm(join(vaultPath, folder), { recursive: true, force: true }))
      const notes = [
        { path: `${folder}/m/agenda.md`, body: "# Linked" },
        { path: `${folder}/drafts/2026/agenda.md`, body: "# Moved" },
        { path: `${folder}/trip/plan.md`, body: "See [[agenda]]." },
      ]
      for (const { path, body } of notes) {
        await callTool({ client, name: "vault_write_note", args: { path, body } })
      }
      // The move learns about the link from the index, which reads a saved note
      // a moment later.
      await expect
        .poll(
          async () => {
            const backlinks = await callTool({
              client,
              name: "vault_get_backlinks",
              args: { path: `${folder}/m/agenda.md` },
            })
            return JSON.parse(textContent(backlinks)).count
          },
          { timeout: 15_000 },
        )
        .toBe(1)

      const moved = await callTool({
        client,
        name: "vault_move_note",
        args: {
          old_path: `${folder}/drafts/2026/agenda.md`,
          new_path: `${folder}/trip/2026/agenda.md`,
        },
      })
      const planAfter = await callTool({
        client,
        name: "vault_read_note",
        args: { path: `${folder}/trip/plan.md` },
      })

      expect(JSON.parse(textContent(moved))).toEqual({
        moved_to: `${folder}/trip/2026/agenda.md`,
        links_updated: 1,
        updated_notes: [`${folder}/trip/plan.md`],
        pruned_empty_folders: 0,
      })
      expect(textContent(planAfter)).toBe(`See [[${folder}/m/agenda]].\n`)
    })

    it("vault_read_file — text with line paging", async () => {
      const result = await callTool({
        client,
        name: "vault_read_file",
        args: { path: "test-data.txt", start_line: 2, limit: 1 },
      })
      expect(result).toEqual({
        content: [
          { type: "text", text: "test-data.txt — lines 2–2 of 3 (continue with start_line: 3)" },
          { type: "text", text: "Line 2 of the test data." },
        ],
        ...resultMeta,
      })
    })
  })

  describe("prompts", () => {
    it("vault-orientation — assembles live vault data", async () => {
      const result = await client.getPrompt({ name: "vault-orientation" })
      expect(promptText(result)).toContain("Projects/alpha.md")
    })

    it("memory-review — includes memory content", async () => {
      const result = await client.getPrompt({
        name: "memory-review",
        arguments: {},
      })
      expect(promptText(result)).toContain("Preferences")
    })

    it("daily-review — includes daily note content", async () => {
      const result = await client.getPrompt({
        name: "daily-review",
        arguments: { date: "2026-01-15" },
      })
      expect(promptText(result)).toContain("integration test results")
    })

    it.each([
      { label: "every memory file for empty text", typedText: "", expected: ["Preferences"] },
      { label: "a name that starts with the text", typedText: "pref", expected: ["Preferences"] },
      { label: "nothing when no name starts with it", typedText: "refer", expected: [] },
    ])("memory-review — completes the file argument with $label", async (completionCase) => {
      const { completion } = await client.complete({
        ref: { type: "ref/prompt", name: "memory-review" },
        argument: { name: "file", value: completionCase.typedText },
      })
      expect(completion.values).toEqual(completionCase.expected)
    })
  })

  describe("auth", () => {
    it("missing Authorization header is rejected", async () => {
      const status = await mcpInitStatus(port)
      expect(status).toBe(401)
    })

    it("invalid token is rejected", async () => {
      const status = await mcpInitStatus(port, "Bearer wrong-token")
      expect(status).toBe(401)
    })
  })

  describe("/setup route", () => {
    // The page's own test reads its text. Here it has to arrive as it is for every
    // install, because anyone can open it.
    it("serves the already-configured page, which names nothing of this server", async () => {
      const response = await fetch(`http://127.0.0.1:${port}/setup`)

      expect(response.status).toBe(200)
      expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8")
      expect(await response.text()).toBe(renderSetupPage({ kind: "configured" }))
    })

    // Safari sends the setup's last form again on a reload, and that form can hold the
    // Obsidian password. The rest of this form never arrives, so an answer means that
    // the server does not wait for it.
    it("leads a sign-in form to that page without reading the form", async () => {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const request = httpRequest(`http://127.0.0.1:${port}/setup`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "content-length": "1000",
          },
        })
        onTestFinished(() => {
          request.destroy()
        })
        request.on("response", resolve)
        request.on("error", reject)
        request.write("password=")
      })

      expect({
        status: response.statusCode,
        location: response.headers.location,
        cacheControl: response.headers["cache-control"],
      }).toEqual({ status: 303, location: "/setup", cacheControl: "no-store, no-transform" })
    })

    it("opens that page in a browser that sends the form again", async () => {
      const response = await fetch(`http://127.0.0.1:${port}/setup`, {
        method: "POST",
        body: new URLSearchParams({ token: "a token", email: "a@example.com", password: "pw" }),
      })

      expect([response.status, response.url]).toEqual([200, `http://127.0.0.1:${port}/setup`])
      expect(await response.text()).toBe(renderSetupPage({ kind: "configured" }))
    })

    it("marks the already-configured page as not cacheable", async () => {
      const response = await fetch(`http://127.0.0.1:${port}/setup`)

      expect(response.status).toBe(200)
      expect(response.headers.get("cache-control")).toBe("no-store, no-transform")
    })

    it("does not redirect a browser GET on the root once configured — that behavior belongs to setup mode only", async () => {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        headers: { accept: "text/html,application/xhtml+xml" },
        redirect: "manual",
      })

      expect(response.status).toBe(404)
    })
  })

  describe("security headers", () => {
    it("forbids framing Express's 404 page, without X-Powered-By", async () => {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        headers: { accept: "text/html,application/xhtml+xml" },
      })

      expect(response.status).toBe(404)
      // Express's 404 page replaces Content-Security-Policy with a policy of
      // its own, so X-Frame-Options alone forbids framing it.
      expect({
        frameOptions: response.headers.get("x-frame-options"),
        poweredBy: response.headers.get("x-powered-by"),
      }).toEqual({ frameOptions: "DENY", poweredBy: null })
    })

    it.each([
      {
        label: "/healthz",
        path: "/healthz",
        init: {},
        expectedStatus: 200,
        expectedHeaders: EXPECTED_SECURITY_HEADERS,
      },
      {
        label: "an unauthenticated /mcp request",
        path: "/mcp",
        init: {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", id: 1, params: {} }),
        },
        expectedStatus: 401,
        expectedHeaders: EXPECTED_SECURITY_HEADERS,
      },
      {
        label: "the setup page",
        path: "/setup",
        init: {},
        expectedStatus: 200,
        expectedHeaders: EXPECTED_OWNER_PAGE_HEADERS,
      },
      {
        label: "the redirect after a setup form",
        path: "/setup",
        init: { method: "POST", body: new URLSearchParams({ token: "a token" }) },
        expectedStatus: 303,
        expectedHeaders: EXPECTED_OWNER_PAGE_HEADERS,
      },
    ])(
      "sets them on $label, without X-Powered-By",
      async ({ path, init, expectedStatus, expectedHeaders }) => {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          ...init,
          redirect: "manual",
        })

        expect({
          status: response.status,
          headers: readSecurityHeaders(response),
        }).toEqual({ status: expectedStatus, headers: expectedHeaders })
      },
    )
  })

  // Node writes the header from the server's keepAliveTimeout setting.
  it("keeps an idle connection open for 130 seconds, longer than common proxies do", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`)

    expect(response.headers.get("keep-alive")).toBe("timeout=130")
  })

  describe("OAuth rate limiting", () => {
    const register = (forwardedIp: string) => {
      return fetch(`http://127.0.0.1:${port}/register`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          forwarded: `for=${forwardedIp}`,
        },
        body: JSON.stringify({
          client_name: "integration-test",
          redirect_uris: ["http://127.0.0.1/callback"],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      })
    }

    // With the Forwarded header untrusted (the default), a distinct spoofed
    // value per request must NOT mint a fresh rate-limit bucket — all six
    // share the socket peer's bucket.
    it("spoofed Forwarded headers do not bypass the /register rate limit", async () => {
      for (let lastOctet = 1; lastOctet <= 5; lastOctet++) {
        const response = await register(`198.51.100.${lastOctet}`)
        expect(response.status).toBe(201)
      }
      const sixth = await register("198.51.100.6")
      expect(sixth.status).toBe(429)
    })
  })
})

// ── X-Forwarded-For rate limiting (default proxy trust) ────────

describe("X-Forwarded-For rate limiting (default proxy trust)", () => {
  let cleanup: (() => Promise<void>) | undefined
  let port: number

  beforeAll(async () => {
    port = await freePort()
    // Dedicated default-config server: the limiter's in-memory store is
    // per-process and blocked hits count, so the default-config describe's
    // Forwarded test leaves its shared 5-req bucket exhausted inside the
    // 60s window — running this test there would 429 on the first request.
    const server = await startServer(port)
    cleanup = server.cleanup
  }, 30_000)

  afterAll(async () => {
    if (cleanup) await cleanup()
  })

  const register = (xffIp: string) => {
    return fetch(`http://127.0.0.1:${port}/register`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": xffIp,
      },
      body: JSON.stringify({
        client_name: "integration-test",
        redirect_uris: ["http://127.0.0.1/callback"],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    })
  }

  // X-Forwarded-For is the other spoofable channel: with TRUST_PROXY_HOPS=0
  // (the default), a client-supplied X-Forwarded-For must not shift the
  // bucket either — re-raising the hop count would reopen the bypass
  // silently.
  it("spoofed X-Forwarded-For headers do not bypass the /register rate limit", async () => {
    for (let lastOctet = 1; lastOctet <= 5; lastOctet++) {
      const response = await register(`198.51.100.${lastOctet}`)
      expect(response.status).toBe(201)
    }
    const sixth = await register("198.51.100.6")
    expect(sixth.status).toBe(429)
  })
})

// ── HOST default ───────────────────────────────────────────────

describe("HOST unset", () => {
  // The default decides what a bare run exposes, so the test boots without
  // the harness's own HOST and reads the address the server reports, which
  // is the value listen() received.
  it("listens on loopback only", async () => {
    const port = await freePort()
    const server = await startServer(port, { HOST: undefined })
    onTestFinished(server.cleanup)

    const startedLine = server
      .stdout()
      .split("\n")
      .find((line) => line.includes('"message":"server started"'))
    const startedLog: unknown = JSON.parse(startedLine ?? "{}")

    expect(startedLog).toEqual({
      timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
      level: "info",
      name: "vault-cortex",
      message: "server started",
      source: expect.stringMatching(/^server\.ts:\d+$/),
      host: "127.0.0.1",
      port,
    })
  }, 30_000)
})

// ── SIGTERM during a request ───────────────────────────────────

describe("SIGTERM during a request", () => {
  // A connection left open after the answer would hold the shutdown until the
  // forced exit, which ends the process with code 1 after 10 seconds.
  it("answers the request, then exits 0 while the client still holds the connection open", async () => {
    const authToken = "shutdown-integration-token".padEnd(64, "x")
    const server = await startServer(await freePort(), { MCP_AUTH_TOKEN: authToken })
    onTestFinished(server.cleanup)
    const exitCode = new Promise<number | null>((resolveExitCode) => {
      server.child.once("close", resolveExitCode)
    })
    const keepAliveAgent = new HttpAgent({ keepAlive: true })
    onTestFinished(() => keepAliveAgent.destroy())
    const requestBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "shutdown-test", version: "1.0.0" },
      },
    })
    const answer = Promise.withResolvers<{ status: number | undefined; body: string }>()
    const headersReceived = Promise.withResolvers<undefined>()
    const clientRequest = httpRequest(
      {
        host: "127.0.0.1",
        port: server.port,
        path: "/mcp",
        method: "POST",
        agent: keepAliveAgent,
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "content-length": Buffer.byteLength(requestBody),
          // The server answers 100 Continue once it has the headers, so the
          // test knows the request is running before it sends the signal.
          expect: "100-continue",
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () => {
          answer.resolve({
            status: response.statusCode,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        })
      },
    )
    clientRequest.on("continue", () => headersReceived.resolve(undefined))
    clientRequest.on("error", answer.reject)
    clientRequest.flushHeaders()
    await Promise.race([headersReceived.promise, answer.promise])

    server.child.kill("SIGTERM")
    await vi.waitFor(
      () => expect(server.stdout()).toContain('"message":"SIGTERM received, draining"'),
      SPAWNED_SERVER_WAIT,
    )
    clientRequest.end(requestBody)

    const { status, body } = await answer.promise
    expect(status).toBe(200)
    expect(body).toContain('"serverInfo":{"name":"vault-cortex"')
    expect(await exitCode).toBe(0)
  }, 30_000)
})

// ── Searches in the search worker ──────────────────────────────

describe("a restart on the same index", () => {
  it("keeps the stored rows, then reads the unchanged notes again once it listens", async () => {
    const firstServer = await startServer(await freePort())
    onTestFinished(firstServer.cleanup)
    await stopChild(firstServer.child)
    const indexDbPath = join(firstServer.dataDir, "search.db")
    // A row that no longer matches its unchanged note, as after an upgrade that reads notes in
    // another way
    const database = new Database(indexDbPath)
    database
      .prepare("UPDATE notes SET title = ? WHERE path = ?")
      .run("Old reading", "Orphan Note.md")
    database.close()

    const secondServer = await startServer(await freePort(), {
      VAULT_PATH: firstServer.vaultPath,
      INDEX_DB_PATH: indexDbPath,
    })
    onTestFinished(secondServer.cleanup)
    const client = await createTestClient(secondServer.port)
    onTestFinished(() => client.close())

    const readLogLine = (message: string): Record<string, unknown> | undefined => {
      const completeLines = secondServer.stdout().split("\n").slice(0, -1)
      return completeLines
        .map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(line)))
        .find((line) => line.message === message)
    }
    await vi.waitFor(() => {
      expect(readLogLine("vault re-read pass complete")).toMatchObject({
        leftToWatcher: 0,
        failed: 0,
      })
    }, SPAWNED_SERVER_WAIT)
    const vaultEntries = await readdir(firstServer.vaultPath, {
      recursive: true,
      withFileTypes: true,
    })
    const visibleFiles = vaultEntries
      .filter((entry) => entry.isFile())
      .map((entry) => relative(firstServer.vaultPath, join(entry.parentPath, entry.name)))
      .filter((path) => !path.split("/").some((segment) => segment.startsWith(".")))
    const memoryFiles = visibleFiles.filter((path) => path.startsWith("About Me/"))
    // Only the memory folder's notes are read before the server listens
    expect(readLogLine("updated index")).toMatchObject({
      notesRead: memoryFiles.length,
      filesRead: memoryFiles.length,
      filesKept: visibleFiles.length - memoryFiles.length,
      pathsRemoved: 0,
    })
    const result = await callTool({
      client,
      name: "vault_recent_notes",
      args: { limit: 100 },
    })
    const titles = z
      .array(z.object({ path: z.string(), title: z.string() }))
      .parse(JSON.parse(textContent(result)))
    expect(titles.find((note) => note.path === "Orphan Note.md")?.title).toBe("Orphan Note")
  }, 30_000)
})

describe("a slow search", () => {
  /** A server over a vault that holds SLOW_NOTE, whose search worker has already started, so a slow
   *  search spends its time reading. */
  const startServerWithSlowNote = async () => {
    const slowVault = await mkdtemp(join(tmpdir(), "vc-integ-slow-vault-"))
    onTestFinished(() => rm(slowVault, { recursive: true, force: true }))
    await writeFile(join(slowVault, SLOW_NOTE.path), SLOW_NOTE.content)
    const server = await startServer(await freePort(), {}, { fixtureVault: slowVault })
    onTestFinished(server.cleanup)
    const client = await createTestClient(server.port)
    onTestFinished(() => client.close())
    await callTool({ client, name: "vault_search", args: { query: SLOW_SEARCH.query } })

    /** Each line the server has logged so far. */
    const readLogLines = (): Record<string, unknown>[] => {
      const completeLines = server.stdout().split("\n").slice(0, -1)
      return completeLines.map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(line)))
    }

    /** Starts the slow search and returns once the server has begun it. */
    const beginSlowSearch = async (): Promise<{ search: Promise<CallToolResult> }> => {
      const search = callTool({ client, name: "vault_search", args: SLOW_SEARCH })
      await vi.waitFor(() => {
        const searchCalls = readLogLines().filter((line) => line.message === "tool_call")
        expect(searchCalls.at(-1)?.filters).toEqual(SLOW_SEARCH.filters)
      }, SPAWNED_SERVER_WAIT)
      return { search }
    }
    return { server, readLogLines, beginSlowSearch }
  }

  it("leaves the server answering other requests until it is done", async () => {
    const { server, beginSlowSearch } = await startServerWithSlowNote()
    const { search } = await beginSlowSearch()
    const handleSearchAnswer = vi.fn()
    void search.then(handleSearchAnswer)

    // One after another, so a server that the search blocks answers the first only after it
    for (let requestNumber = 1; requestNumber <= 10; requestNumber++) {
      const response = await fetch(`http://127.0.0.1:${server.port}/healthz`)
      expect(response.status).toBe(200)
    }

    expect(handleSearchAnswer).not.toHaveBeenCalled()
    expect(readResultPaths(await search)).toEqual([SLOW_NOTE.path])
  }, 30_000)

  it("is answered when SIGTERM arrives while it runs", async () => {
    const { server, readLogLines, beginSlowSearch } = await startServerWithSlowNote()
    const exitCode = new Promise<number | null>((resolveExitCode) => {
      server.child.once("close", resolveExitCode)
    })
    const { search } = await beginSlowSearch()

    server.child.kill("SIGTERM")

    expect(readResultPaths(await search)).toEqual([SLOW_NOTE.path])
    expect(await exitCode).toBe(0)
    const shutdownMessages = ["SIGTERM received, draining", "hybrid search", "drained, exiting"]
    const searchAndShutdownMessages = readLogLines()
      .map((line) => line.message)
      .filter((message) => shutdownMessages.some((shutdownMessage) => shutdownMessage === message))
    // The first "hybrid search" is the one that started the worker
    expect(searchAndShutdownMessages).toEqual(["hybrid search", ...shutdownMessages])
  }, 30_000)

  it("logs which stage took the time", async () => {
    const { readLogLines, beginSlowSearch } = await startServerWithSlowNote()
    const { search } = await beginSlowSearch()
    await search

    const slowSearchLine = readLogLines().findLast((line) => line.message === "hybrid search")
    const stageDurations = z
      .object({
        embedMs: z.number(),
        queueMs: z.number(),
        noteKeywordMs: z.number(),
        fileKeywordMs: z.number(),
        noteVectorMs: z.number(),
        fileVectorMs: z.number(),
        fusionMs: z.number(),
        rerankTextMs: z.number(),
        rerankMs: z.number(),
      })
      .parse(slowSearchLine)
    const [slowestStage] = Object.entries(stageDurations).toSorted(
      ([, durationA], [, durationB]) => durationB - durationA,
    )
    // The slow filter runs in the note keyword query, and this server has no embedding model
    expect(slowestStage?.[0]).toBe("noteKeywordMs")
  }, 30_000)
})

// ── TRUST_PROXY_HOPS=1 ─────────────────────────────────────────

describe("TRUST_PROXY_HOPS=1", () => {
  let cleanup: (() => Promise<void>) | undefined
  let port: number

  beforeAll(async () => {
    port = await freePort()
    const server = await startServer(port, { TRUST_PROXY_HOPS: "1" })
    cleanup = server.cleanup
  }, 30_000)

  afterAll(async () => {
    if (cleanup) await cleanup()
  })

  const register = (xffIp: string) => {
    return fetch(`http://127.0.0.1:${port}/register`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": xffIp,
      },
      body: JSON.stringify({
        client_name: "integration-test",
        redirect_uris: ["http://127.0.0.1/callback"],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    })
  }

  // Positive wiring proof for `app.set("trust proxy", config.trustProxyHops)`:
  // with one trusted hop the XFF-derived IP is the bucket key, so exhausting
  // one client's bucket must leave another client's bucket fresh. If the
  // config value never reached Express, every request would share the socket
  // peer's bucket and the second client's request would 429.
  it("buckets the /register rate limit by the X-Forwarded-For client IP", async () => {
    for (let i = 1; i <= 5; i++) {
      const response = await register("203.0.113.50")
      expect(response.status).toBe(201)
    }
    const sixth = await register("203.0.113.50")
    expect(sixth.status).toBe(429)
    const otherClient = await register("203.0.113.51")
    expect(otherClient.status).toBe(201)
  })
})

// ── TRUST_FORWARDED_HOPS=1 ─────────────────────────────────────

describe("TRUST_FORWARDED_HOPS=1", () => {
  let cleanup: (() => Promise<void>) | undefined
  let port: number

  beforeAll(async () => {
    port = await freePort()
    const server = await startServer(port, { TRUST_FORWARDED_HOPS: "1" })
    cleanup = server.cleanup
  }, 30_000)

  afterAll(async () => {
    if (cleanup) await cleanup()
  })

  const register = (forwardedIp: string, extraHeaders: Record<string, string> = {}) => {
    return fetch(`http://127.0.0.1:${port}/register`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        forwarded: `for=${forwardedIp}`,
        ...extraHeaders,
      },
      body: JSON.stringify({
        client_name: "integration-test",
        redirect_uris: ["http://127.0.0.1/callback"],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    })
  }

  it("buckets the /register rate limit by the Forwarded client IP", async () => {
    for (let i = 0; i < 5; i++) {
      const response = await register("198.51.100.1")
      expect(response.status).toBe(201)
    }
    const sixthSameClient = await register("198.51.100.1")
    expect(sixthSameClient.status).toBe(429)
    const firstOtherClient = await register("198.51.100.2")
    expect(firstOtherClient.status).toBe(201)
  })

  // An edge proxy that appends (as API Gateway does) leaves any
  // client-supplied prefix ahead of its own claim — the bucket key must be
  // the LAST for= element, never the first.
  it("buckets by the last for= element, not a client-supplied prefix", async () => {
    for (let i = 0; i < 5; i++) {
      const response = await fetch(`http://127.0.0.1:${port}/register`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          forwarded: "for=203.0.113.99, for=198.51.100.4",
        },
        body: JSON.stringify({
          client_name: "integration-test",
          redirect_uris: ["http://127.0.0.1/callback"],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      })
      expect(response.status).toBe(201)
    }
    // If the prefix (203.0.113.99) were the key, this plain request would
    // open a fresh bucket instead of joining 198.51.100.4's exhausted one.
    const sixth = await register("198.51.100.4")
    expect(sixth.status).toBe(429)
  })

  // TRUST_CDN_CLIENT_IP_HEADER is unset here, so a client that names a new
  // CDN-Client-IP address on every request still uses its Forwarded bucket.
  it("ignores the CDN-Client-IP header while TRUST_CDN_CLIENT_IP_HEADER is unset", async () => {
    const statuses: number[] = []
    for (let attempt = 1; attempt <= 6; attempt++) {
      const response = await register("198.51.100.5", { "cdn-client-ip": `192.0.2.${attempt}` })
      statuses.push(response.status)
    }

    expect(statuses).toEqual([201, 201, 201, 201, 201, 429])
  })
})

// ── TRUST_FORWARDED_HOPS=2 ─────────────────────────────────────

// A CDN in front of the header-writing proxy makes the last for= the
// CDN's address; the client is the element before it.
describe("TRUST_FORWARDED_HOPS=2", () => {
  let cleanup: (() => Promise<void>) | undefined
  let port: number

  beforeAll(async () => {
    port = await freePort()
    const server = await startServer(port, {
      TRUST_FORWARDED_HOPS: "2",
    })
    cleanup = server.cleanup
  }, 30_000)

  afterAll(async () => {
    if (cleanup) await cleanup()
  })

  const register = (forwarded: string) => {
    return fetch(`http://127.0.0.1:${port}/register`, {
      method: "POST",
      headers: { "content-type": "application/json", forwarded },
      body: JSON.stringify({
        client_name: "integration-test",
        redirect_uris: ["http://127.0.0.1/callback"],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    })
  }

  it("buckets the /register rate limit by the for= element before the last", async () => {
    for (let i = 0; i < 5; i++) {
      const response = await register("for=198.51.100.1, for=172.69.0.1")
      expect(response.status).toBe(201)
    }
    // Same client behind a different CDN edge — same bucket.
    const sixthSameClient = await register("for=198.51.100.1, for=172.69.0.2")
    expect(sixthSameClient.status).toBe(429)
    // Different client behind the same CDN edge — fresh bucket.
    const firstOtherClient = await register("for=198.51.100.2, for=172.69.0.1")
    expect(firstOtherClient.status).toBe(201)
  })

  it("ignores a client-supplied prefix ahead of the two trusted elements", async () => {
    for (let i = 0; i < 5; i++) {
      const response = await register("for=203.0.113.99, for=198.51.100.4, for=172.69.0.1")
      expect(response.status).toBe(201)
    }
    // The exhausted bucket is keyed on 198.51.100.4 alone: neither the
    // prefix (203.0.113.99) nor the CDN element (172.69.0.1) is part of
    // the key, so a different prefix and a different CDN edge both land
    // in it.
    const sixth = await register("for=198.51.100.4, for=172.69.0.1")
    expect(sixth.status).toBe(429)
    const otherPrefixAndEdge = await register("for=203.0.113.77, for=198.51.100.4, for=172.69.0.2")
    expect(otherPrefixAndEdge.status).toBe(429)
    const prefixAsClient = await register("for=203.0.113.99, for=172.69.0.1")
    expect(prefixAsClient.status).toBe(201)
  })
})

// ── TRUST_CDN_CLIENT_IP_HEADER=true ────────────────────────────

// A CDN that overwrites CDN-Client-IP names the visitor directly; the header
// outranks the Forwarded header, which this server also trusts.
describe("TRUST_CDN_CLIENT_IP_HEADER=true", () => {
  // One server for the block: each boot takes seconds.
  let cleanup: (() => Promise<void>) | undefined
  let port: number

  beforeAll(async () => {
    port = await freePort()
    const server = await startServer(port, {
      TRUST_CDN_CLIENT_IP_HEADER: "true",
      TRUST_FORWARDED_HOPS: "1",
    })
    cleanup = server.cleanup
  }, 30_000)

  afterAll(async () => {
    if (cleanup) await cleanup()
  })

  // Every request carries the same Forwarded claim, so only the
  // CDN-Client-IP header can tell two clients apart.
  const register = (cdnClientIp: string) => {
    return fetch(`http://127.0.0.1:${port}/register`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        forwarded: "for=172.69.0.1",
        "cdn-client-ip": cdnClientIp,
      },
      body: JSON.stringify({
        client_name: "integration-test",
        redirect_uris: ["http://127.0.0.1/callback"],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    })
  }

  it("buckets the /register rate limit by the CDN-Client-IP header", async () => {
    for (let attempt = 1; attempt <= 5; attempt++) {
      const response = await register("198.51.100.1")
      expect(response.status).toBe(201)
    }
    const sixthSameClient = await register("198.51.100.1")
    expect(sixthSameClient.status).toBe(429)
    const firstOtherClient = await register("198.51.100.2")
    expect(firstOtherClient.status).toBe(201)
  })

  // fetch merges a repeated header into one line, so node:http sends the raw
  // header list to put CDN-Client-IP on two lines. Node adds no Host or
  // Content-Length header to a raw list, so the list carries both.
  const registerWithRawHeaders = (rawHeaders: ReadonlyArray<string>): Promise<number> => {
    const body = JSON.stringify({
      client_name: "integration-test",
      redirect_uris: ["http://127.0.0.1/callback"],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    })
    return new Promise((resolve, reject) => {
      const clientRequest = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/register",
          method: "POST",
          headers: [
            ...rawHeaders,
            "host",
            `127.0.0.1:${port}`,
            "content-type",
            "application/json",
            "content-length",
            String(Buffer.byteLength(body)),
          ],
        },
        (response) => {
          response.resume()
          resolve(response.statusCode ?? 0)
        },
      )
      clientRequest.on("error", reject)
      clientRequest.end(body)
    })
  }

  // Each request names two new addresses, so trusting either line would give
  // every request a fresh bucket. Node joins the lines into one value that is
  // not an address, and all six requests share the Forwarded claim's bucket.
  it("falls back to the Forwarded header when CDN-Client-IP arrives on two lines", async () => {
    const statuses: number[] = []
    for (let attempt = 1; attempt <= 6; attempt++) {
      statuses.push(
        await registerWithRawHeaders([
          "forwarded",
          "for=172.69.0.9",
          "cdn-client-ip",
          `192.0.2.${attempt}`,
          "cdn-client-ip",
          `192.0.2.${attempt + 10}`,
        ]),
      )
    }

    expect(statuses).toEqual([201, 201, 201, 201, 201, 429])
  })
})

// ── Read-only mode (20 tools, 2 prompts) ──────────────────────

/** Every setting that makes the server read-only. The one-way Sync modes carry
 *  the READONLY_MODE=false that the deploy compose files write by default. */
const READ_ONLY_SETTINGS = [
  { label: "READONLY_MODE=true", env: { READONLY_MODE: "true" } },
  {
    label: "Obsidian Sync with SYNC_MODE=pull-only",
    env: { OBSIDIAN_SYNC: "true", SYNC_MODE: "pull-only", READONLY_MODE: "false" },
  },
  {
    label: "Obsidian Sync with SYNC_MODE=mirror-remote",
    env: { OBSIDIAN_SYNC: "true", SYNC_MODE: "mirror-remote", READONLY_MODE: "false" },
  },
]

describe.each(READ_ONLY_SETTINGS)("$label", ({ env }) => {
  let client: Client
  let cleanup: (() => Promise<void>) | undefined
  let vaultPath: string
  let port: number

  beforeAll(async () => {
    const server = await startServer(await freePort(), {
      ...env,
      // On as well, so these tests show read-only mode hides the link tool and
      // mounts no upload route even when upload links are turned on.
      UPLOAD_LINKS_ENABLED: "true",
    })
    cleanup = server.cleanup
    vaultPath = server.vaultPath
    port = server.port
    client = await createTestClient(server.port)
  }, 30_000)

  afterAll(async () => {
    try {
      if (client) await client.close()
    } finally {
      if (cleanup) await cleanup()
    }
  })

  it("lists 20 tools", async () => {
    expect(await toolNames(client)).toEqual([
      "vault_find_orphans",
      "vault_get_backlinks",
      "vault_get_daily_note",
      "vault_get_memory",
      "vault_get_outgoing_links",
      "vault_list_files",
      "vault_list_memory_files",
      "vault_list_notes",
      "vault_list_property_keys",
      "vault_list_property_values",
      "vault_list_tags",
      "vault_list_tasks",
      "vault_memory_recall",
      "vault_read_file",
      "vault_read_note",
      "vault_recent_notes",
      "vault_search",
      "vault_search_by_folder",
      "vault_search_by_property",
      "vault_search_by_tag",
    ])
  })

  it("lists 2 prompts — no memory-review", async () => {
    const names = await promptNames(client)
    expect(names).toEqual(["daily-review", "vault-orientation"])
  })

  it("serves no upload route, though upload links are on", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/upload`, {
      method: "PUT",
      headers: { Authorization: "Bearer made-up-code" },
      body: "text",
    })

    expect(response.status).toBe(404)
    // Express's own 404 page, not the upload route's answer: its HTML wrapper
    // is Express's to change, so only the line it names is pinned.
    expect(await response.text()).toContain("Cannot PUT /upload")
  })

  it("read tools work", async () => {
    const result = await callTool({
      client,
      name: "vault_read_note",
      args: { path: "Projects/alpha.md" },
    })
    expect(result.isError).not.toBe(true)
    expect(textContent(result)).toBe(await readFile(join(vaultPath, "Projects/alpha.md"), "utf8"))
  })

  it("search works", async () => {
    const result = await callTool({
      client,
      name: "vault_search",
      args: { query: "project" },
    })
    expect(result.isError).not.toBe(true)
    expect(textContent(result)).toContain("Projects/alpha.md")
  })

  it("points an unreadable properties block at Obsidian, since no repair tool is served", async () => {
    const notePath = "Broken Properties.md"
    await writeFile(join(vaultPath, notePath), "---\ntitle: [unclosed\n---\nBody line\n")
    onTestFinished(() => rm(join(vaultPath, notePath)))

    const result = await callTool({
      client,
      name: "vault_read_note",
      args: { path: notePath, properties_only: true },
    })

    expect(result.isError).toBe(true)
    expect(textContent(result)).toBe(
      "[Error]: properties block is not valid YAML at line 2, column 17: Flow sequence in block collection must be sufficiently indented and end with a ]. Fix the properties block in Obsidian.",
    )
  })
})

// ── DISABLED_TOOLS (selective, 34 tools) ──────────────────────

describe("DISABLED_TOOLS=vault_delete_note,vault_move_note,vault_delete_memory", () => {
  let client: Client
  let cleanup: (() => Promise<void>) | undefined

  beforeAll(async () => {
    const server = await startServer(await freePort(), {
      DISABLED_TOOLS: "vault_delete_note,vault_move_note,vault_delete_memory",
    })
    cleanup = server.cleanup
    client = await createTestClient(server.port)
  }, 30_000)

  afterAll(async () => {
    try {
      if (client) await client.close()
    } finally {
      if (cleanup) await cleanup()
    }
  })

  it("lists 34 tools with expected survivors", async () => {
    expect(await toolNames(client)).toEqual(
      defaultToolNamesWithout(["vault_delete_note", "vault_move_note", "vault_delete_memory"]),
    )
  })

  it("answers a call to a disabled tool as if the tool did not exist", async () => {
    await expect(
      callTool({ client, name: "vault_delete_note", args: { path: "Projects/alpha.md" } }),
    ).rejects.toThrow(
      new ProtocolError(ProtocolErrorCode.InvalidParams, "Tool vault_delete_note not found"),
    )
  })

  it("all 3 prompts present", async () => {
    const names = await promptNames(client)
    expect(names).toEqual(["daily-review", "memory-review", "vault-orientation"])
  })

  it("surviving write tools work", async () => {
    const result = await callTool({
      client,
      name: "vault_write_note",
      args: {
        path: "Scratch/disabled-test.md",
        body: "# Test\n\nWritten during DISABLED_TOOLS test.",
      },
    })
    expect(result.isError).not.toBe(true)

    // Verify the write took effect
    const readback = await callTool({
      client,
      name: "vault_read_note",
      args: { path: "Scratch/disabled-test.md" },
    })
    expect(textContent(readback)).toBe("# Test\n\nWritten during DISABLED_TOOLS test.\n")
  })
})

// ── DISABLED_TOOLS=vault_update_memory (prompt dependency) ────

describe("DISABLED_TOOLS=vault_update_memory", () => {
  let client: Client
  let cleanup: (() => Promise<void>) | undefined

  beforeAll(async () => {
    const server = await startServer(await freePort(), {
      DISABLED_TOOLS: "vault_update_memory",
    })
    cleanup = server.cleanup
    client = await createTestClient(server.port)
  }, 30_000)

  afterAll(async () => {
    try {
      if (client) await client.close()
    } finally {
      if (cleanup) await cleanup()
    }
  })

  it("lists 36 tools", async () => {
    expect(await toolNames(client)).toEqual(defaultToolNamesWithout(["vault_update_memory"]))
  })

  it("memory-review prompt hidden", async () => {
    const names = await promptNames(client)
    expect(names).toEqual(["daily-review", "vault-orientation"])
  })
})

// ── MEMBER_SECRETS + AUTHOR_PROPERTY (37 tools, no gating) ──

describe("MEMBER_SECRETS and AUTHOR_PROPERTY", () => {
  // One server for the combo, booted once and shared by its tests.
  let client: Client
  let cleanup: (() => Promise<void>) | undefined
  let vaultPath: string

  beforeAll(async () => {
    const server = await startServer(await freePort(), {
      // A fake fixture, long enough to pass the length check.
      MEMBER_SECRETS: `alice:${"alice".repeat(8)}`,
      AUTHOR_PROPERTY: "author",
    })
    cleanup = server.cleanup
    vaultPath = server.vaultPath
    client = await createTestClient(server.port)
  }, 30_000)

  afterAll(async () => {
    try {
      if (client) await client.close()
    } finally {
      if (cleanup) await cleanup()
    }
  })

  it("lists the default config's 37 tools, since neither setting gates a tool", async () => {
    expect(await toolNames(client)).toEqual(DEFAULT_TOOL_NAMES)
  })

  it("adds no author to a note the static bearer's session creates", async () => {
    const result = await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Scratch/static-bearer.md", body: "Body\n", properties: { title: "Static" } },
    })

    expect(textContent(result)).toBe("Wrote Scratch/static-bearer.md")
    expect(await readFile(join(vaultPath, "Scratch/static-bearer.md"), "utf8")).toBe(
      "---\ntitle: Static\n---\nBody\n",
    )
  })
})

// ── MEMORY_ENABLED=false (32 tools, 2 prompts) ───────────────

describe("MEMORY_ENABLED=false", () => {
  let client: Client
  let cleanup: (() => Promise<void>) | undefined

  beforeAll(async () => {
    const server = await startServer(await freePort(), {
      MEMORY_ENABLED: "false",
    })
    cleanup = server.cleanup
    client = await createTestClient(server.port)
  }, 30_000)

  afterAll(async () => {
    try {
      if (client) await client.close()
    } finally {
      if (cleanup) await cleanup()
    }
  })

  it("lists 32 tools — no memory group", async () => {
    expect(await toolNames(client)).toEqual(
      defaultToolNamesWithout([
        "vault_get_memory",
        "vault_list_memory_files",
        "vault_memory_recall",
        "vault_update_memory",
        "vault_delete_memory",
      ]),
    )
  })

  it("memory-review prompt hidden", async () => {
    const names = await promptNames(client)
    expect(names).toEqual(["daily-review", "vault-orientation"])
  })
})

// ── FILE_TOOLS_ENABLED=false (32 tools) ──────────────────────

describe("FILE_TOOLS_ENABLED=false", () => {
  let client: Client
  let cleanup: (() => Promise<void>) | undefined

  beforeAll(async () => {
    const server = await startServer(await freePort(), {
      FILE_TOOLS_ENABLED: "false",
    })
    cleanup = server.cleanup
    client = await createTestClient(server.port)
  }, 30_000)

  afterAll(async () => {
    try {
      if (client) await client.close()
    } finally {
      if (cleanup) await cleanup()
    }
  })

  it("lists 32 tools — no asset tools", async () => {
    expect(await toolNames(client)).toEqual(
      defaultToolNamesWithout([
        "vault_read_file",
        "vault_list_files",
        "vault_write_file",
        "vault_delete_file",
        "vault_move_file",
      ]),
    )
  })

  it("vault_search finds notes, and not a text file that also matches", async () => {
    const result = await callTool({ client, name: "vault_search", args: { query: "text" } })

    expect(readResultPaths(result)).toEqual(["Ambiguous Headings.md", "Multi Column Template.md"])
  })

  it("all 3 prompts present", async () => {
    const names = await promptNames(client)
    expect(names).toEqual(["daily-review", "memory-review", "vault-orientation"])
  })
})

describe("UPLOAD_LINKS_ENABLED=true", () => {
  let client: Client
  let cleanup: (() => Promise<void>) | undefined
  let vaultPath: string

  beforeAll(async () => {
    const server = await startServer(await freePort(), { UPLOAD_LINKS_ENABLED: "true" })
    cleanup = server.cleanup
    vaultPath = server.vaultPath
    client = await createTestClient(server.port)
  }, 30_000)

  afterAll(async () => {
    try {
      if (client) await client.close()
    } finally {
      if (cleanup) await cleanup()
    }
  })

  it("lists the default tools and vault_get_upload_link", async () => {
    expect(await toolNames(client)).toEqual(
      [...DEFAULT_TOOL_NAMES, "vault_get_upload_link"].toSorted(),
    )
  })

  it("writes a PNG sent to the link vault_get_upload_link returns, byte for byte, once", async () => {
    const path = "Scratch/uploaded.png"
    onTestFinished(() => rm(join(vaultPath, path), { force: true }))
    const pngBytes = Buffer.from(ONE_PIXEL_PNG_BASE64, "base64")
    const sha256 = createHash("sha256").update(pngBytes).digest("hex")

    const linkResult = await callTool({ client, name: "vault_get_upload_link", args: { path } })
    const link = uploadLinkSchema.parse(JSON.parse(textContent(linkResult)))
    const sendUpload = (): Promise<Response> => {
      return fetch(link.url, { method: "PUT", headers: link.headers, body: pngBytes })
    }
    const uploaded = await sendUpload()
    const uploadedText = await uploaded.text()
    const reused = await sendUpload()

    expect({ status: uploaded.status, text: uploadedText }).toEqual({
      status: 200,
      text: `Wrote ${path} (${pngBytes.length} bytes, SHA-256 ${sha256})\n`,
    })
    expect(reused.status).toBe(404)
    await expect(readFile(join(vaultPath, path))).resolves.toEqual(pngBytes)
  })
})

// The limit is under the size of every file these tests send or read, so each
// one shows whether that limit reaches its path.
describe("PROXY_MAX_BODY_BYTES with upload links on", () => {
  const PROXY_BODY_LIMIT_BYTES = 64
  let client: Client
  let cleanup: (() => Promise<void>) | undefined
  let vaultPath: string

  beforeAll(async () => {
    const server = await startServer(await freePort(), {
      UPLOAD_LINKS_ENABLED: "true",
      PROXY_MAX_BODY_BYTES: String(PROXY_BODY_LIMIT_BYTES),
      // macOS can deliver a file event too late for the search test.
      ...(process.platform === "darwin" && { CHOKIDAR_USEPOLLING: "true" }),
    })
    cleanup = server.cleanup
    vaultPath = server.vaultPath
    client = await createTestClient(server.port)
  }, 30_000)

  afterAll(async () => {
    try {
      if (client) await client.close()
    } finally {
      if (cleanup) await cleanup()
    }
  })

  const linkWithMaxBytesSchema = uploadLinkSchema.extend({ max_bytes: z.number() })

  it("gives an image link the proxy's limit and refuses a larger image", async () => {
    const path = "Scratch/too-large.png"
    onTestFinished(() => rm(join(vaultPath, path), { force: true }))

    const linkResult = await callTool({ client, name: "vault_get_upload_link", args: { path } })
    const link = linkWithMaxBytesSchema.parse(JSON.parse(textContent(linkResult)))
    const uploaded = await fetch(link.url, {
      method: "PUT",
      headers: link.headers,
      body: Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"),
    })

    expect(link.max_bytes).toBe(PROXY_BODY_LIMIT_BYTES)
    expect({ status: uploaded.status, text: await uploaded.text() }).toEqual({
      status: 413,
      text: `the file is larger than this link's limit of ${PROXY_BODY_LIMIT_BYTES} bytes\n`,
    })
    expect(await statOrNull(join(vaultPath, path))).toBeNull()
  })

  it("leaves base64 writes and image reads above the proxy's limit working", async () => {
    const path = "Scratch/above-proxy-limit.png"
    onTestFinished(() => rm(join(vaultPath, path), { force: true }))
    const pngBytes = Buffer.from(ONE_PIXEL_PNG_BASE64, "base64")
    const sha256 = createHash("sha256").update(pngBytes).digest("hex")

    const written = await callTool({
      client,
      name: "vault_write_file",
      args: { path, content: ONE_PIXEL_PNG_BASE64 },
    })
    const read = await callTool({ client, name: "vault_read_file", args: { path } })

    expect(textContent(written)).toBe(`Wrote ${path} (${pngBytes.length} bytes, SHA-256 ${sha256})`)
    expect(read.content).toEqual([
      { type: "image", mimeType: "image/png", data: ONE_PIXEL_PNG_BASE64 },
      {
        type: "text",
        text: `${path} — image/png, 1×1, ${pngBytes.length} bytes (original file, not recompressed)`,
      },
    ])
  })

  it("leaves text reads above the proxy's limit working", async () => {
    const fixtureText = await readFile(join(vaultPath, "test-data.txt"), "utf8")
    const read = await callTool({
      client,
      name: "vault_read_file",
      args: { path: "test-data.txt" },
    })

    expect(Buffer.byteLength(fixtureText)).toBeGreaterThan(PROXY_BODY_LIMIT_BYTES)
    expect(textContent(read)).toBe(fixtureText)
  })

  it("finds a PDF above the proxy's limit by its text", async () => {
    const path = "Scratch/above-proxy-limit.pdf"
    onTestFinished(() => rm(join(vaultPath, path), { force: true }))
    await callTool({
      client,
      name: "vault_write_file",
      args: { path, content: buildMinimalPdf().toString("base64") },
    })

    await vi.waitFor(async () => {
      const found = await callTool({
        client,
        name: "vault_search",
        args: { query: '"Hello PDF"' },
      })
      const results: Array<{ path: string }> = JSON.parse(textContent(found)).results
      expect(results.map((result) => result.path)).toEqual([path])
    }, SPAWNED_SERVER_WAIT)
  })
})

// ── Daily-note formats ───────────────────────────────────────

describe("DAILY_NOTES_FORMAT with an ordinal day", () => {
  let client: Client
  let cleanup: (() => Promise<void>) | undefined

  beforeAll(async () => {
    const port = await freePort()
    const server = await startServer(port, {
      DAILY_NOTES_FORMAT: "MMMM Do, YYYY",
    })
    cleanup = server.cleanup
    client = await createTestClient(server.port)
  }, 30_000)

  afterAll(async () => {
    try {
      if (client) await client.close()
    } finally {
      if (cleanup) await cleanup()
    }
  })

  it("vault_get_daily_note finds the path Obsidian gives the day", async () => {
    const result = await callTool({
      client,
      name: "vault_get_daily_note",
      args: { date: "2026-01-15" },
    })
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(textContent(result))).toEqual({
      path: "Daily Notes/January 15th, 2026.md",
      content: null,
      exists: false,
    })
  })
})

// ── Boot rejection ───────────────────────────────────────────

describe("boot rejection", () => {
  it("unknown DISABLED_TOOLS name exits with error", async () => {
    const { exitCode, stderr } = await startServerExpectingFailure(await freePort(), {
      DISABLED_TOOLS: "vault_fake_tool",
    })
    expect(exitCode).toBe(1)
    expect(stderr).toContain("vault_fake_tool")
  }, 15_000)

  it.each(["/vault*path", "/vault?path", "/vault[path]"])(
    "VAULT_PATH=%s with glob characters exits with error",
    async (vaultPath) => {
      const { exitCode, stderr } = await startServerExpectingFailure(await freePort(), {
        VAULT_PATH: vaultPath,
      })
      expect(exitCode).toBe(1)
      expect(stderr).toContain("VAULT_PATH must not contain glob characters (*, ?, [)")
    },
    15_000,
  )

  it("PUBLIC_URL with embedded credentials exits with error", async () => {
    const { exitCode, stderr } = await startServerExpectingFailure(await freePort(), {
      PUBLIC_URL: "https://user:fake-secret@127.0.0.1",
    })
    expect(exitCode).toBe(1)
    expect(stderr).toContain("PUBLIC_URL must not contain credentials (user:password@)")
  }, 15_000)

  // The harness pins HOST to the server's default address, so the HOST unset
  // test proves the default only while an undefined override removes the
  // harness's value. This boot fails only when it does.
  it("exits with error when PUBLIC_URL is unset", async () => {
    const { exitCode, stderr } = await startServerExpectingFailure(await freePort(), {
      PUBLIC_URL: undefined,
    })
    const errorLog: unknown = JSON.parse(stderr.trim().split("\n").at(-1) ?? "{}")

    expect(exitCode).toBe(1)
    expect(errorLog).toEqual({
      timestamp: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
      level: "error",
      name: "vault-cortex",
      message: "failed to start server",
      source: expect.stringMatching(/^server\.ts:\d+$/),
      error: '[EnvVarError]: env-var: "PUBLIC_URL" is a required variable, but it was not set',
    })
  }, 15_000)

  // Express 5 hands bind failures to the listen callback instead of
  // throwing; without the check the second server would log "server
  // started" and idle while the first one keeps answering the port.
  it("exits with error when the port is already in use", async () => {
    const port = await freePort()
    const occupant = await startServer(port)
    onTestFinished(() => occupant.cleanup())

    const { exitCode, stderr } = await startServerExpectingFailure(port, {})
    expect(exitCode).toBe(1)
    expect(stderr).toContain('"message":"server failed to listen"')
    expect(stderr).toContain("EADDRINUSE")
  }, 30_000)
})

// ── Trash retention: the system default, the local option, and sync ───
//
// Each scenario boots its own server because each needs a different
// starting config: a blank app.json for the system default, the fixture's
// "local", a written "none" that the setting-change scenario switches to
// "local" mid-test, or the Sync environment.

/** Every trash_entries row in a server's index DB, read directly from the
 *  data dir the harness created (WAL mode allows a concurrent reader). */
const readTrashEntryRows = (dataDir: string): string[] => {
  const db = new Database(join(dataDir, "search.db"), { readonly: true })
  try {
    return db
      .prepare<[], { trash_path: string }>(
        "SELECT trash_path FROM trash_entries ORDER BY trash_path",
      )
      .all()
      .map((row) => row.trash_path)
  } finally {
    db.close()
  }
}

describe("trash retention over real HTTP", () => {
  it("a delete under the system default lands in .trash/ and records a trash entry", async () => {
    const server = await startServer(await freePort())
    onTestFinished(() => server.cleanup())
    // The shared fixture pins trashOption "local"; blanking the config makes
    // the absent key read as "system" (Obsidian's default).
    await writeFile(join(server.vaultPath, ".obsidian", "app.json"), "{}", "utf8")
    const client = await createTestClient(server.port)
    onTestFinished(() => client.close())

    await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Scratch/system-trash.md", body: "kept for 30 days" },
    })
    const deleteResult = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "Scratch/system-trash.md" },
    })

    expect(deleteResult.isError).not.toBe(true)
    expect(textContent(deleteResult)).toBe(
      "Moved Scratch/system-trash.md to trash (.trash/Scratch/system-trash.md)",
    )
    expect(readTrashEntryRows(server.dataDir)).toEqual([".trash/Scratch/system-trash.md"])
  }, 30_000)

  it("a delete under the explicit local option records no trash entry", async () => {
    // "local" means Obsidian's own keep-forever trash — the retention sweep
    // must never learn about these moves.
    const server = await startServer(await freePort())
    onTestFinished(() => server.cleanup())
    const client = await createTestClient(server.port)
    onTestFinished(() => client.close())

    await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Scratch/local-trash.md", body: "kept forever" },
    })
    const deleteResult = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "Scratch/local-trash.md" },
    })

    expect(deleteResult.isError).not.toBe(true)
    expect(textContent(deleteResult)).toBe(
      "Moved Scratch/local-trash.md to trash (.trash/Scratch/local-trash.md)",
    )
    expect(readTrashEntryRows(server.dataDir)).toEqual([])
  }, 30_000)

  it("a sync-mode delete permanently removes the note and records no trash entry", async () => {
    // The sync bypass maps to "none" — a server-side .trash/ would never
    // sync back to the user, and the sweep never runs on sync deploys.
    const server = await startServer(await freePort(), {
      OBSIDIAN_SYNC: "true",
    })
    onTestFinished(() => server.cleanup())
    const client = await createTestClient(server.port)
    onTestFinished(() => client.close())

    await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Scratch/sync-delete.md", body: "gone for good" },
    })
    const deleteResult = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "Scratch/sync-delete.md" },
    })

    expect(deleteResult.isError).not.toBe(true)
    expect(textContent(deleteResult)).toBe("Deleted Scratch/sync-delete.md")
    expect(readTrashEntryRows(server.dataDir)).toEqual([])
  }, 30_000)

  it("a sync-mode delete succeeds with an unreadable Deleted files setting and a blocked .trash", async () => {
    // vault_delete_note's description leaves its trash errors out under Sync.
    // Without Sync, the first condition fails the delete with "cannot read
    // trash config" and the second with "cannot move to trash".
    const server = await startServer(await freePort(), {
      OBSIDIAN_SYNC: "true",
    })
    onTestFinished(() => server.cleanup())
    await writeFile(join(server.vaultPath, ".obsidian", "app.json"), "{ not json", "utf8")
    await writeFile(join(server.vaultPath, ".trash"), "a file where the trash folder goes", "utf8")
    const client = await createTestClient(server.port)
    onTestFinished(() => client.close())

    await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Scratch/sync-blocked-trash.md", body: "gone for good" },
    })
    const deleteResult = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "Scratch/sync-blocked-trash.md" },
    })

    expect(deleteResult.isError).not.toBe(true)
    expect(textContent(deleteResult)).toBe("Deleted Scratch/sync-blocked-trash.md")
    await expect(
      statOrNull(join(server.vaultPath, "Scratch", "sync-blocked-trash.md")),
    ).resolves.toBeNull()
  }, 30_000)

  it("a Deleted files setting changed between two deletes is followed without a restart", async () => {
    const server = await startServer(await freePort())
    onTestFinished(() => server.cleanup())
    const appConfigPath = join(server.vaultPath, ".obsidian", "app.json")
    await writeFile(appConfigPath, JSON.stringify({ trashOption: "none" }), "utf8")
    const client = await createTestClient(server.port)
    onTestFinished(() => client.close())

    await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Scratch/before-switch.md", body: "gone for good" },
    })
    const permanentResult = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "Scratch/before-switch.md" },
    })
    expect(textContent(permanentResult)).toBe("Deleted Scratch/before-switch.md")

    // The user switches Obsidian to "Move to Obsidian trash" while the
    // server keeps running.
    await writeFile(appConfigPath, JSON.stringify({ trashOption: "local" }), "utf8")
    await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Scratch/after-switch.md", body: "kept forever" },
    })
    const trashedResult = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "Scratch/after-switch.md" },
    })

    expect(trashedResult.isError).not.toBe(true)
    expect(textContent(trashedResult)).toBe(
      "Moved Scratch/after-switch.md to trash (.trash/Scratch/after-switch.md)",
    )
    await expect(
      readFile(join(server.vaultPath, ".trash", "Scratch", "after-switch.md"), "utf8"),
    ).resolves.toBe("kept forever\n")
    await expect(
      statOrNull(join(server.vaultPath, "Scratch", "after-switch.md")),
    ).resolves.toBeNull()
    expect(readTrashEntryRows(server.dataDir)).toEqual([])
  }, 30_000)
})

// ── Renames that change only letter case ───────────────────────

describe("case-only renames", () => {
  it("vault_move_note respells a note and the links to it", async () => {
    const server = await startServer(await freePort())
    onTestFinished(() => server.cleanup())
    const client = await createTestClient(server.port)
    onTestFinished(() => client.close())
    for (const { path, body } of [
      { path: "Cased/Spec.md", body: "The spec." },
      { path: "Cased/Hub.md", body: "See [[Spec]] and [the spec](Spec.md)." },
    ]) {
      await callTool({ client, name: "vault_write_note", args: { path, body } })
    }

    const renamed = await callTool({
      client,
      name: "vault_move_note",
      args: { old_path: "Cased/Spec.md", new_path: "Cased/spec.md" },
    })

    expect(JSON.parse(textContent(renamed))).toEqual({
      moved_to: "Cased/spec.md",
      links_updated: 2,
      updated_notes: ["Cased/Hub.md"],
      pruned_empty_folders: 0,
    })
    const folderPath = join(server.vaultPath, "Cased")
    expect((await readdir(folderPath)).toSorted()).toEqual(["Hub.md", "spec.md"])
    await expect(readFile(join(folderPath, "spec.md"), "utf8")).resolves.toBe("The spec.\n")
    await expect(readFile(join(folderPath, "Hub.md"), "utf8")).resolves.toBe(
      "See [[spec]] and [the spec](spec.md).\n",
    )
  }, 30_000)

  it("vault_move_file creates the new spelling once the Sync client has dropped the old one", async () => {
    const { stateDbPath, dropPath } = createSyncClientDb(["Cased/Data.CSV"])
    const server = await startServer(await freePort(), {
      OBSIDIAN_SYNC: "true",
      SYNC_STATE_DB_PATH: stateDbPath,
    })
    onTestFinished(() => server.cleanup())
    const client = await createTestClient(server.port)
    onTestFinished(() => client.close())
    await callTool({
      client,
      name: "vault_write_file",
      args: { path: "Cased/Data.CSV", content: "the file" },
    })
    const folderPath = join(server.vaultPath, "Cased")

    const renaming = callTool({
      client,
      name: "vault_move_file",
      args: { old_path: "Cased/Data.CSV", new_path: "Cased/data.csv" },
    })
    // Neither spelling is there while the client still lists the old one
    await vi.waitFor(async () => {
      expect(await readdir(folderPath)).toEqual([])
    }, SPAWNED_SERVER_WAIT)
    dropPath("Cased/Data.CSV")
    const renamed = await renaming

    expect(JSON.parse(textContent(renamed))).toEqual({
      moved_to: "Cased/data.csv",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(await readdir(folderPath)).toEqual(["data.csv"])
    await expect(readFile(join(folderPath, "data.csv"), "utf8")).resolves.toBe("the file")
  }, 30_000)
})

// ── Trash retention sweep gating ───────────────────────────────
//
// The sweep schedule runs its first sweep at boot and logs a completion
// line even with no recorded entries, so that log line is the observable
// for whether the schedule started. The first test pins the line under
// the default config; the absence assertions below are meaningful only
// because that positive control would fail if the line ever changed.

/** The startup sweep's completion log, as it appears in the server's
 *  structured stdout stream. */
const SWEEP_LOG_MARKER = '"message":"trash retention sweep complete"'

// ── Notes from the vault's templates ─────────────────────────

describe("notes from the vault's templates", () => {
  it("creates a day's daily note from the template the daily-note tool names", async () => {
    const server = await startServer(await freePort())
    onTestFinished(() => server.cleanup())
    const client = await createTestClient(server.port)
    onTestFinished(() => client.close())
    // The Templates plugin's own format must not reach a daily note
    const obsidianFiles = {
      "daily-notes.json": { folder: "Journal", format: "YYYY/MMMM Do", template: "Meta/Daily" },
      "templates.json": { folder: "Meta", dateFormat: "DD.MM.YYYY" },
    }
    for (const [fileName, settings] of Object.entries(obsidianFiles)) {
      await writeFile(
        join(server.vaultPath, ".obsidian", fileName),
        JSON.stringify(settings),
        "utf8",
      )
    }
    await mkdir(join(server.vaultPath, "Meta"))
    await writeFile(
      join(server.vaultPath, "Meta", "Daily.md"),
      "---\ntags: [daily]\n---\n# {{title}}\nWritten {{date}}",
      "utf8",
    )
    // The server's own clock decides the date in the note, so the test reads the
    // date once before the write and once after it
    const dateBeforeWrite = DateTime.now().toISODate()
    const dailyNoteResult = await callTool({
      client,
      name: "vault_get_daily_note",
      args: { date: "2026-03-05" },
    })
    const missingDailyNote = JSON.parse(textContent(dailyNoteResult))
    expect(missingDailyNote).toEqual({
      path: "Journal/2026/March 5th.md",
      content: null,
      exists: false,
      template: "Meta/Daily.md",
    })

    const written = await callTool({
      client,
      name: "vault_write_note",
      args: {
        path: missingDailyNote.path,
        template: missingDailyNote.template,
        body: "- first entry\n",
        properties: { mood: "calm" },
      },
    })
    const dateAfterWrite = DateTime.now().toISODate()

    expect(textContent(written)).toBe("Wrote Journal/2026/March 5th.md")
    const expectedNotes = [dateBeforeWrite, dateAfterWrite].map((date) => {
      return `---\ntags: [daily]\nmood: calm\n---\n# 2026/March 5th\nWritten ${date}\n- first entry\n`
    })
    expect(expectedNotes).toContain(
      await readFile(join(server.vaultPath, "Journal/2026/March 5th.md"), "utf8"),
    )
  }, 30_000)

  it("says that Templater commands were written as they are", async () => {
    const server = await startServer(await freePort())
    onTestFinished(() => server.cleanup())
    const client = await createTestClient(server.port)
    onTestFinished(() => client.close())
    await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Templates/Meeting.md", body: "# {{title}}\n<% tp.date.now() %>\n" },
    })

    const written = await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Work/Kickoff.md", template: "Templates/Meeting.md", body: "" },
    })

    expect(textContent(written)).toBe(
      "Wrote Work/Kickoff.md. The template's Templater commands (<% %>) were written as they are, because the server does not run them. They still have to be replaced in the new note.",
    )
    expect(await readFile(join(server.vaultPath, "Work/Kickoff.md"), "utf8")).toBe(
      "# Kickoff\n<% tp.date.now() %>\n",
    )
  }, 30_000)
})

// ── Settings read on every call ───────────────────────────────
//
// Each scenario boots its own server and rewrites a .obsidian settings file
// while it runs. The fixture vault has no daily-notes.json, and its Tasks
// plugin config sets only the status registry.

describe("daily notes folder read on every call", () => {
  it("delete, move and the daily-note tool follow a daily-notes.json folder change", async () => {
    const server = await startServer(await freePort())
    onTestFinished(() => server.cleanup())
    const client = await createTestClient(server.port)
    onTestFinished(() => client.close())
    const dailyNotesConfigPath = join(server.vaultPath, ".obsidian", "daily-notes.json")
    await writeFile(dailyNotesConfigPath, JSON.stringify({ folder: "Journal" }), "utf8")
    for (const path of ["Journal/entry.md", "Diary/entry.md"]) {
      await callTool({ client, name: "vault_write_note", args: { path, body: "kept" } })
    }

    const refusedWhileJournal = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "Journal/entry.md" },
    })
    const dailyNoteWhileJournal = await callTool({
      client,
      name: "vault_get_daily_note",
      args: { date: "2026-01-15" },
    })

    expect(refusedWhileJournal.isError).toBe(true)
    expect(textContent(refusedWhileJournal)).toBe(
      '[Error]: cannot delete protected path "Journal/entry.md"',
    )
    expect(JSON.parse(textContent(dailyNoteWhileJournal))).toEqual({
      path: "Journal/2026-01-15.md",
      content: null,
      exists: false,
    })

    await writeFile(dailyNotesConfigPath, JSON.stringify({ folder: "Diary" }), "utf8")

    const deletedAfterChange = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "Journal/entry.md" },
    })
    const refusedAfterChange = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "Diary/entry.md" },
    })
    const moveRefusedAfterChange = await callTool({
      client,
      name: "vault_move_note",
      args: { old_path: "Diary/entry.md", new_path: "Scratch/entry.md" },
    })
    const dailyNoteAfterChange = await callTool({
      client,
      name: "vault_get_daily_note",
      args: { date: "2026-01-15" },
    })

    expect(deletedAfterChange.isError).not.toBe(true)
    expect(textContent(deletedAfterChange)).toBe(
      "Moved Journal/entry.md to trash (.trash/Journal/entry.md)",
    )
    expect(refusedAfterChange.isError).toBe(true)
    expect(textContent(refusedAfterChange)).toBe(
      '[Error]: cannot delete protected path "Diary/entry.md"',
    )
    expect(moveRefusedAfterChange.isError).toBe(true)
    expect(textContent(moveRefusedAfterChange)).toBe(
      '[Error]: cannot move protected path "Diary/entry.md"',
    )
    expect(JSON.parse(textContent(dailyNoteAfterChange))).toEqual({
      path: "Diary/2026-01-15.md",
      content: null,
      exists: false,
    })
  }, 30_000)
})

describe("Tasks plugin settings read on every task write", () => {
  it("a format change reaches the next write while the boot-time status registry stays", async () => {
    const server = await startServer(await freePort())
    onTestFinished(() => server.cleanup())
    const client = await createTestClient(server.port)
    onTestFinished(() => client.close())
    const pluginConfigPath = join(
      server.vaultPath,
      ".obsidian",
      "plugins",
      "obsidian-tasks-plugin",
      "data.json",
    )
    const createTask = (blockId: string): Promise<CallToolResult> => {
      return callTool({
        client,
        name: "vault_create_task",
        args: {
          path: "Projects/alpha.md",
          description: `Format probe ${blockId}`,
          block_id: blockId,
          heading: "Tasks",
          due: "2026-08-01",
        },
      })
    }
    // The section also holds the fixture's own tasks, so each written line
    // is checked as a fragment.
    const readTasksSection = async (): Promise<string> => {
      const readback = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "Projects/alpha.md", heading: "Tasks" },
      })
      return textContent(readback)
    }

    const emojiCreate = await createTask("format-emoji")

    expect(emojiCreate.isError).not.toBe(true)
    expect(await readTasksSection()).toContain(
      `- [ ] Format probe format-emoji ➕ ${DateTime.now().toISODate()} 📅 2026-08-01 ^format-emoji`,
    )

    // The status registry the fixture ships is rewritten so ">" is a plain
    // TODO, alongside the format switch.
    await writeFile(
      pluginConfigPath,
      JSON.stringify({
        taskFormat: "dataview",
        statusSettings: {
          coreStatuses: [
            { symbol: " ", name: "Todo", nextStatusSymbol: "x", type: "TODO" },
            { symbol: "x", name: "Done", nextStatusSymbol: " ", type: "DONE" },
          ],
          customStatuses: [{ symbol: ">", name: "Forwarded", nextStatusSymbol: " ", type: "TODO" }],
        },
      }),
      "utf8",
    )

    const dataviewCreate = await createTask("format-dataview")
    const nonTaskUpdate = await callTool({
      client,
      name: "vault_update_task",
      args: { path: "Projects/status-registry.md", block_id: "forwarded-ref", status: "done" },
    })

    expect(dataviewCreate.isError).not.toBe(true)
    expect(await readTasksSection()).toContain(
      `- [ ] Format probe format-dataview [created:: ${DateTime.now().toISODate()}] [due:: 2026-08-01] ^format-dataview`,
    )
    // Writes classify with the registry the index was built with, so the
    // retyped file changes nothing until a restart.
    expect(nonTaskUpdate.isError).toBe(true)
    expect(textContent(nonTaskUpdate)).toBe(
      '[Error]: checkbox "[>]" is a NON_TASK status in the Tasks plugin registry',
    )
  }, 30_000)
})

describe("trash retention sweep gating", () => {
  it("the startup sweep runs under the default config", async () => {
    const server = await startServer(await freePort())
    onTestFinished(() => server.cleanup())

    await vi.waitFor(() => {
      expect(server.stdout()).toContain(SWEEP_LOG_MARKER)
    }, SPAWNED_SERVER_WAIT)
  }, 30_000)

  it.each([
    { label: "READONLY_MODE=true", envOverrides: { READONLY_MODE: "true" } },
    { label: "CREATE_ONLY_MODE=true", envOverrides: { CREATE_ONLY_MODE: "true" } },
    { label: "OBSIDIAN_SYNC=true", envOverrides: { OBSIDIAN_SYNC: "true" } },
    { label: "TRASH_RETENTION_DAYS=none", envOverrides: { TRASH_RETENTION_DAYS: "none" } },
  ])(
    "the sweep never starts under $label",
    async ({ envOverrides }) => {
      const server = await startServer(await freePort(), envOverrides)
      onTestFinished(() => server.cleanup())
      const client = await createTestClient(server.port)
      onTestFinished(() => client.close())

      // A full HTTP round-trip proves the boot sequence — where an enabled
      // sweep logs its completion line — has long since finished.
      await toolNames(client)
      expect(server.stdout()).not.toContain(SWEEP_LOG_MARKER)
    },
    30_000,
  )
})

// ── Both protocols on one server ──────────────────────────────

describe("both protocols on one server", () => {
  // The raw requests below send this token themselves. A generated token's
  // length keeps the failed sign-in limiter off.
  const TWO_PROTOCOLS_TOKEN = "two-protocols-integration-token".padEnd(64, "x")

  const startSharedServer = async () => {
    const server = await startServer(await freePort(), { MCP_AUTH_TOKEN: TWO_PROTOCOLS_TOKEN })
    onTestFinished(server.cleanup)
    return server
  }

  const connect = async (port: number, protocolVersion: TestProtocolVersion): Promise<Client> => {
    const client = await createTestClient(port, { bearer: TWO_PROTOCOLS_TOKEN, protocolVersion })
    onTestFinished(() => client.close())
    return client
  }

  /** The body and headers of a 2026-07-28 request, as a client without the SDK
   *  would send them. */
  const buildSessionlessRequest = ({
    method,
    params = {},
    nameHeader,
    protocolVersion = "2026-07-28",
  }: {
    method: string
    params?: Record<string, unknown>
    nameHeader?: string
    protocolVersion?: string
  }): { headers: Record<string, string>; body: string } => {
    return {
      headers: {
        Authorization: `Bearer ${TWO_PROTOCOLS_TOKEN}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": protocolVersion,
        "Mcp-Method": method,
        ...(nameHeader ? { "Mcp-Name": nameHeader } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": protocolVersion,
            "io.modelcontextprotocol/clientInfo": { name: "raw-client", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }
  }

  it("serves a client of each the same tools, prompts, instructions and identity", async () => {
    const server = await startSharedServer()
    const sessionClient = await connect(server.port, "2025-11-25")
    const sessionlessClient = await connect(server.port, "2026-07-28")

    const { tools: sessionTools } = await sessionClient.listTools()
    const { tools: sessionlessTools } = await sessionlessClient.listTools()
    const { prompts: sessionPrompts } = await sessionClient.listPrompts()
    const { prompts: sessionlessPrompts } = await sessionlessClient.listPrompts()

    expect(sessionTools.map((tool) => tool.name).toSorted()).toEqual(DEFAULT_TOOL_NAMES)
    expect(sessionlessTools).toEqual(sessionTools)
    expect(sessionlessPrompts).toEqual(sessionPrompts)
    expect(sessionlessClient.getInstructions()).toBe(sessionClient.getInstructions())
    expect(sessionlessClient.getServerVersion()).toEqual(sessionClient.getServerVersion())
  })

  it("keeps serving a session while requests without one come in between", async () => {
    const server = await startSharedServer()
    const sessionClient = await connect(server.port, "2025-11-25")
    const sessionlessClient = await connect(server.port, "2026-07-28")
    const path = "Scratch/passed-between-protocols.md"

    await callTool({
      client: sessionClient,
      name: "vault_write_note",
      args: { path, body: "from the session\n" },
    })
    await callTool({
      client: sessionlessClient,
      name: "vault_patch_note",
      args: { path, operation: "append", content: "from a request without one" },
    })
    const readback = await callTool({
      client: sessionClient,
      name: "vault_read_note",
      args: { path },
    })

    expect(textContent(readback)).toBe("from the session\nfrom a request without one\n")
  })

  it("answers server/discover with the protocol, the capabilities and the instructions", async () => {
    const server = await startSharedServer()
    const sessionClient = await connect(server.port, "2025-11-25")

    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      ...buildSessionlessRequest({ method: "server/discover" }),
    })
    const eventText = await response.text()

    expect(response.status).toBe(200)
    expect(JSON.parse(eventText.replace("event: message\ndata: ", ""))).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        resultType: "complete",
        supportedVersions: ["2026-07-28"],
        capabilities: {
          tools: { listChanged: false },
          prompts: { listChanged: false },
          completions: {},
        },
        instructions: sessionClient.getInstructions(),
        ttlMs: 0,
        cacheScope: "private",
        ...SERVER_INFO_META,
      },
    })
  })

  it("closes a subscriptions/listen stream at once, since no list it names can change", async () => {
    const server = await startSharedServer()

    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      ...buildSessionlessRequest({
        method: "subscriptions/listen",
        params: { notifications: { toolsListChanged: true, promptsListChanged: true } },
      }),
    })
    // text() returns only once the server has closed the stream.
    const eventTexts = (await response.text()).split("\n\n").filter(Boolean)

    expect(response.status).toBe(200)
    expect(
      eventTexts.map((eventText) => JSON.parse(eventText.replace("event: message\ndata: ", ""))),
    ).toEqual([
      {
        jsonrpc: "2.0",
        method: "notifications/subscriptions/acknowledged",
        params: {
          notifications: {},
          _meta: { "io.modelcontextprotocol/subscriptionId": 1 },
        },
      },
      {
        jsonrpc: "2.0",
        id: 1,
        result: {
          resultType: "complete",
          _meta: { "io.modelcontextprotocol/subscriptionId": 1, ...SERVER_INFO_META._meta },
        },
      },
    ])
  })

  it("refuses a protocol version it does not know and names the one it offers", async () => {
    const server = await startSharedServer()

    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      ...buildSessionlessRequest({ method: "server/discover", protocolVersion: "2027-03-30" }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: -32022,
        message: "Unsupported protocol version: 2027-03-30",
        data: { requested: "2027-03-30", supported: ["2026-07-28"] },
      },
    })
  })

  it("runs no tool when the Mcp-Name header names another one than the body", async () => {
    const server = await startSharedServer()
    const path = "Scratch/refused.md"

    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      ...buildSessionlessRequest({
        method: "tools/call",
        params: { name: "vault_write_note", arguments: { path, body: "never written\n" } },
        nameHeader: "vault_read_note",
      }),
    })
    const { error } = JSON.parse(await response.text())

    expect({ status: response.status, code: error.code }).toEqual({ status: 400, code: -32020 })
    await expect(statOrNull(join(server.vaultPath, path))).resolves.toBeNull()
  })

  it.each([{ protocolVersion: "2025-11-25" }, { protocolVersion: "2026-07-28" }] as const)(
    "writes a note larger than the SDK's own 4 MiB body limit on protocol $protocolVersion",
    async ({ protocolVersion }) => {
      const server = await startSharedServer()
      const client = await connect(server.port, protocolVersion)
      const path = "Scratch/over-four-mebibytes.md"
      const body = "a".repeat(4.5 * 1024 * 1024) + "\n"

      const written = await callTool({ client, name: "vault_write_note", args: { path, body } })

      expect(textContent(written)).toBe(`Wrote ${path}`)
      expect(await readFile(join(server.vaultPath, path), "utf8")).toBe(body)
    },
    30_000,
  )

  it("finishes a write whose client hangs up before the answer", async () => {
    const server = await startSharedServer()
    const path = "Scratch/abandoned.md"
    const noteBody = "a line of the note\n".repeat(50_000)
    const { headers, body } = buildSessionlessRequest({
      method: "tools/call",
      params: { name: "vault_write_note", arguments: { path, body: noteBody } },
      nameHeader: "vault_write_note",
    })

    const headerLines = Object.entries({
      Host: `127.0.0.1:${server.port}`,
      ...headers,
      "Content-Length": String(Buffer.byteLength(body)),
    }).map(([name, value]) => `${name}: ${value}`)

    // end() closes the client's side right after the request's last byte, so
    // the whole request arrives and the client is gone before the write is done.
    const receivedByClient = await new Promise<string>((resolveClosed, reject) => {
      const chunks: string[] = []
      const socket = connectTcp(server.port, "127.0.0.1")
      socket.on("data", (chunk) => chunks.push(chunk.toString()))
      socket.once("error", reject)
      socket.once("close", () => resolveClosed(chunks.join("")))
      socket.end(`POST /mcp HTTP/1.1\r\n${headerLines.join("\r\n")}\r\n\r\n${body}`)
    })

    expect(receivedByClient).toBe("")
    await vi.waitFor(async () => {
      expect(await statOrNull(join(server.vaultPath, path))).not.toBeNull()
    }, SPAWNED_SERVER_WAIT)
    expect(await readFile(join(server.vaultPath, path), "utf8")).toBe(noteBody)
  })
})

// ── Session limit ─────────────────────────────────────────────

describe("session limit", () => {
  // The raw initialize requests below send this token themselves, so the test
  // boots the server with one it knows. A generated token's length keeps the
  // failed sign-in limiter off.
  const SESSION_LIMIT_TOKEN = "session-limit-integration-token".padEnd(64, "x")
  const SESSION_LIMIT = 300
  // Concurrent initializes per batch: enough to overlap admissions without
  // opening hundreds of sockets at once.
  const INITIALIZE_BATCH_SIZE = 50

  const initializeRawSession = async (
    port: number,
  ): Promise<{ status: number; sessionId: string | null }> => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SESSION_LIMIT_TOKEN}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "session-filler", version: "1.0.0" },
        },
      }),
    })
    // Drained, so the server finishes the response and frees the socket.
    await response.text()
    return { status: response.status, sessionId: response.headers.get("mcp-session-id") }
  }

  it("closes the least recently used session at the limit, and its client starts a new one", async () => {
    const server = await startServer(await freePort(), { MCP_AUTH_TOKEN: SESSION_LIMIT_TOKEN })
    onTestFinished(server.cleanup)
    const connectClient = async (): Promise<Client> => {
      const client = await createTestClient(server.port, { bearer: SESSION_LIMIT_TOKEN })
      onTestFinished(() => client.close())
      return client
    }
    const evictedClient = await connectClient()
    const evictedClientToolNames = await toolNames(evictedClient)

    const fillerSessions: { status: number; sessionId: string | null }[] = []
    while (fillerSessions.length < SESSION_LIMIT) {
      const batch = await Promise.all(
        Array.from({ length: INITIALIZE_BATCH_SIZE }, () => initializeRawSession(server.port)),
      )
      fillerSessions.push(...batch)
    }

    expect({
      statuses: new Set(fillerSessions.map((filler) => filler.status)),
      distinctSessionIds: new Set(fillerSessions.map((filler) => filler.sessionId)).size,
    }).toEqual({ statuses: new Set([200]), distinctSessionIds: SESSION_LIMIT })
    await expect(evictedClient.listTools()).rejects.toEqual(
      // The client uses this code for every failed POST except sign-in failures,
      // so the status is what identifies an unknown session.
      new SdkHttpError(
        SdkErrorCode.ClientHttpNotImplemented,
        'Error POSTing to endpoint: {"error":"session not found"}',
        { status: 404, statusText: "Not Found", text: '{"error":"session not found"}' },
      ),
    )
    const freshClient = await connectClient()
    expect(await toolNames(freshClient)).toEqual(evictedClientToolNames)
  }, 60_000)
})
