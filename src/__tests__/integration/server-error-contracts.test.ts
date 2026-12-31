/** Error contract integration tests — every tool's documented error paths
 *  verified over real HTTP transport against a real server. */

import { describe, it, expect, beforeAll, afterAll, onTestFinished, vi } from "vitest"
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { z } from "zod"
import Database from "better-sqlite3"
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/client"
import type { CallToolResult, Client } from "@modelcontextprotocol/client"
import {
  startServer,
  startServerExpectingFailure,
  createTestClient,
  freePort,
  callTool,
  textContent,
} from "./test-harness.js"
import {
  buildEmptyStreamPdf,
  buildPasswordProtectedPdf,
  buildMinimalPdf,
  buildZeroPagePdf,
} from "../../vault-mcp/obsidian-markdown/__tests__/pdf-fixture.js"
import { tempDiskIgnoresLetterCase } from "../helpers/temp-disk-ignores-letter-case.js"
import { createSyncClientDb } from "../helpers/sync-client-db.js"
import { jsonParseFailureMessage } from "../helpers/json-parse-failure-message.js"
import { colonNameMessage, controlCharacterNameMessage } from "../helpers/new-name-messages.js"
import { ISO_TIMESTAMP_PATTERN } from "../helpers/iso-timestamp-pattern.js"
import { UUID_PATTERN } from "../helpers/uuid-pattern.js"
import { runsAsRoot } from "../runs-as-root.js"
import { MALFORMED_GIF_BYTES, ONE_PIXEL_PNG_BASE64 } from "../helpers/binary-file-fixtures.js"

vi.setConfig({ testTimeout: 15_000 })

// A spawned server's log line can land well after the tool result on a loaded
// runner, so waits on it get more than vi.waitFor's default one second
const SERVER_LOG_WAIT = { timeout: 10_000 }

const expectToolError = (result: CallToolResult, expectedSubstring: string): void => {
  expect(result.isError).toBe(true)
  expect(textContent(result)).toContain(expectedSubstring)
}

/** The whole result of a failed call: one text block holding the message. */
const toolErrorResult = (text: string): CallToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
})

/** The error of a call that had already changed files: its own message, then how to
 *  take the changes back. */
const errorAfterChanges = (message: string): unknown => {
  const undoSentence =
    / This call had already changed files; to take that back, use vault_undo_operation with operation_id "[0-9a-f-]{36}"\.$/
  const text: unknown = expect.stringMatching(
    new RegExp(`^${RegExp.escape(message)}${undoSentence.source}`),
  )
  return { content: [{ type: "text", text }], isError: true }
}

// ── Single server boot for all error contract tests ──────────

let client: Client
let cleanup: (() => Promise<void>) | undefined
// The server's on-disk vault root, so a test can address a note by its
// absolute container path — the input form the absolute-path tests pin.
let serverVaultPath: string
let serverDataDir: string
// The shared server is booted once for all contracts, including log assertions.
let serverStdout: () => string
// The shared server's port, for a test that calls its HTTP endpoints directly
let serverPort: number

/** Plants a note straight on disk, as a hand edit or a sync would, and
 *  removes it when the test ends. */
const plantNote = async (notePath: string, content: string): Promise<string> => {
  const fullPath = join(serverVaultPath, notePath)
  await writeFile(fullPath, content)
  onTestFinished(() => rm(fullPath, { force: true }))
  return fullPath
}

beforeAll(async () => {
  const port = await freePort()
  const server = await startServer(port)
  cleanup = server.cleanup
  serverVaultPath = server.vaultPath
  serverDataDir = server.dataDir
  serverStdout = server.stdout
  serverPort = server.port
  client = await createTestClient(server.port)
}, 30_000)

afterAll(async () => {
  try {
    if (client) await client.close()
  } finally {
    if (cleanup) await cleanup()
  }
})

it("refuses a note that links to the data folder over HTTP", async () => {
  const target = join(serverDataDir, "state.md")
  const linkPath = join(serverVaultPath, "linked-state.md")
  await writeFile(target, "serverquartz")
  await symlink(target, linkPath)
  onTestFinished(async () => {
    await rm(linkPath, { force: true })
    await rm(target, { force: true })
  })
  expect(
    await callTool({ client, name: "vault_read_note", args: { path: "linked-state.md" } }),
  ).toEqual(
    toolErrorResult(
      '[Error]: path traversal blocked: "linked-state.md" follows a link to the server\'s own files',
    ),
  )
})

// ── Orphan exclusion query capacity ──────────────────────────

describe("orphan exclusion query capacity", () => {
  it("returns a structured tool error when the exclusion list exceeds query capacity", async () => {
    const result = await callTool({
      client,
      name: "vault_find_orphans",
      args: {
        exclude_folders: Array.from({ length: 1000 }, (_, index) => `Folder${index}`),
      },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: "[Error]: too many excluded folders",
        },
      ],
      isError: true,
    })
  })
})

// ── Protected paths ──────────────────────────────────────────

describe("protected path refusals", () => {
  it("vault_delete_note refuses a note under a protected folder", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "About Me/Preferences.md" },
    })
    expectToolError(result, 'cannot delete protected path "About Me/Preferences.md"')
  })

  it("vault_move_note refuses a source under a protected folder", async () => {
    const result = await callTool({
      client,
      name: "vault_move_note",
      args: { old_path: "About Me/Preferences.md", new_path: "Elsewhere.md" },
    })
    expectToolError(result, 'cannot move protected path "About Me/Preferences.md"')
  })

  it("vault_delete_file refuses a file under a protected folder", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_file",
      args: { path: "About Me/avatar.png" },
    })
    expect(result).toEqual({
      content: [
        { type: "text", text: '[Error]: cannot delete protected path "About Me/avatar.png"' },
      ],
      isError: true,
    })
  })

  it("vault_delete_note refuses a note under a daily notes folder configured as ./Daily Notes", async () => {
    const server = await startServer(await freePort(), { DAILY_NOTES_FOLDER: "./Daily Notes" })
    onTestFinished(server.cleanup)
    const ownClient = await createTestClient(server.port)
    onTestFinished(() => ownClient.close())

    const result = await callTool({
      client: ownClient,
      name: "vault_delete_note",
      args: { path: "Daily Notes/2026-01-15.md" },
    })

    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: '[Error]: cannot delete protected path "Daily Notes/2026-01-15.md"',
        },
      ],
      isError: true,
    })
    const fixtureNote = await readFile(
      join(import.meta.dirname, "fixtures/vault/Daily Notes/2026-01-15.md"),
      "utf8",
    )
    expect(await readFile(join(server.vaultPath, "Daily Notes/2026-01-15.md"), "utf8")).toBe(
      fixtureNote,
    )
  })
})

// ── Markdown notes refused by the file tools ─────────────────

describe("vault_delete_file refuses a markdown note", () => {
  it.each([
    { label: "as written", path: "Projects/alpha.md" },
    { label: "with a trailing backslash", path: "Projects/alpha.md\\" },
    { label: "in upper case", path: "Projects/Alpha.MD" },
  ])("spelled $label, and leaves the note unchanged", async ({ path }) => {
    const notePath = join(serverVaultPath, "Projects/alpha.md")
    const noteBefore = await readFile(notePath, "utf8")

    const result = await callTool({ client, name: "vault_delete_file", args: { path } })

    expect(result).toEqual({
      content: [{ type: "text", text: `[Error]: not a file: "${path}" is a markdown note` }],
      isError: true,
    })
    await expect(readFile(notePath, "utf8")).resolves.toBe(noteBefore)
  })
})

// ── Absolute paths ───────────────────────────────────────────

describe("absolute path blocked", () => {
  it.each([
    { label: "text", raw: false },
    { label: "raw", raw: true },
  ])("vault_read_file preserves the rejected absolute PDF path in $label mode", async ({ raw }) => {
    const path = `${serverVaultPath}/absolute.pdf`
    const result = await callTool({ client, name: "vault_read_file", args: { path, raw } })
    expect(result).toEqual({
      content: [
        { type: "text", text: `[Error]: absolute path blocked: "${path}" must be vault-relative` },
      ],
      isError: true,
    })
  })
  it("vault_read_note rejects an absolute container path", async () => {
    const result = await callTool({
      client,
      name: "vault_read_note",
      args: { path: `${serverVaultPath}/Projects/alpha.md` },
    })
    expectToolError(
      result,
      `absolute path blocked: "${serverVaultPath}/Projects/alpha.md" must be vault-relative`,
    )
  })

  it("vault_write_note rejects an absolute container path", async () => {
    const result = await callTool({
      client,
      name: "vault_write_note",
      args: { path: `${serverVaultPath}/injected.md`, body: "content" },
    })
    expectToolError(
      result,
      `absolute path blocked: "${serverVaultPath}/injected.md" must be vault-relative`,
    )
  })

  it("vault_patch_note rejects an absolute container path", async () => {
    const result = await callTool({
      client,
      name: "vault_patch_note",
      args: {
        path: `${serverVaultPath}/Projects/alpha.md`,
        operation: "append",
        content: "injected",
      },
    })
    expectToolError(
      result,
      `absolute path blocked: "${serverVaultPath}/Projects/alpha.md" must be vault-relative`,
    )
  })

  it("vault_delete_note rejects an absolute container path", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: `${serverVaultPath}/About Me/Preferences.md` },
    })
    expectToolError(
      result,
      `absolute path blocked: "${serverVaultPath}/About Me/Preferences.md" must be vault-relative`,
    )
  })

  it("vault_delete_file rejects an absolute container path", async () => {
    const path = `${serverVaultPath}/test-data.txt`
    const result = await callTool({ client, name: "vault_delete_file", args: { path } })
    expect(result).toEqual({
      content: [
        { type: "text", text: `[Error]: absolute path blocked: "${path}" must be vault-relative` },
      ],
      isError: true,
    })
  })

  it("vault_replace_in_note rejects an absolute container path", async () => {
    const result = await callTool({
      client,
      name: "vault_replace_in_note",
      args: {
        path: `${serverVaultPath}/Projects/alpha.md`,
        old_text: "old",
        new_text: "new",
      },
    })
    expectToolError(
      result,
      `absolute path blocked: "${serverVaultPath}/Projects/alpha.md" must be vault-relative`,
    )
  })

  it("vault_delete_span rejects an absolute container path", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_span",
      args: {
        path: `${serverVaultPath}/Projects/alpha.md`,
        start_anchor: "anything",
      },
    })
    expectToolError(
      result,
      `absolute path blocked: "${serverVaultPath}/Projects/alpha.md" must be vault-relative`,
    )
  })

  it("vault_replace_span rejects an absolute container path", async () => {
    const result = await callTool({
      client,
      name: "vault_replace_span",
      args: {
        path: `${serverVaultPath}/Projects/alpha.md`,
        start_anchor: "anything",
        content: "replaced",
      },
    })
    expectToolError(
      result,
      `absolute path blocked: "${serverVaultPath}/Projects/alpha.md" must be vault-relative`,
    )
  })

  it("vault_insert_at_anchor rejects an absolute container path", async () => {
    const result = await callTool({
      client,
      name: "vault_insert_at_anchor",
      args: {
        path: `${serverVaultPath}/Projects/alpha.md`,
        anchor: "anything",
        position: "after",
        content: "inserted",
      },
    })
    expectToolError(
      result,
      `absolute path blocked: "${serverVaultPath}/Projects/alpha.md" must be vault-relative`,
    )
  })

  it("vault_update_properties rejects an absolute container path", async () => {
    const result = await callTool({
      client,
      name: "vault_update_properties",
      args: {
        path: `${serverVaultPath}/Projects/alpha.md`,
        properties: { status: "active" },
      },
    })
    expectToolError(
      result,
      `absolute path blocked: "${serverVaultPath}/Projects/alpha.md" must be vault-relative`,
    )
  })

  it("vault_move_note rejects an absolute container path as old_path", async () => {
    const result = await callTool({
      client,
      name: "vault_move_note",
      args: {
        old_path: `${serverVaultPath}/Projects/alpha.md`,
        new_path: "safe.md",
      },
    })
    expectToolError(
      result,
      `absolute path blocked: "${serverVaultPath}/Projects/alpha.md" must be vault-relative`,
    )
  })

  it("vault_move_note rejects an absolute container path as new_path", async () => {
    const result = await callTool({
      client,
      name: "vault_move_note",
      args: {
        old_path: "Projects/alpha.md",
        new_path: `${serverVaultPath}/moved.md`,
      },
    })
    expectToolError(
      result,
      `absolute path blocked: "${serverVaultPath}/moved.md" must be vault-relative`,
    )
  })

  it("vault_list_notes rejects an absolute container path as folder", async () => {
    const result = await callTool({
      client,
      name: "vault_list_notes",
      args: { folder: `${serverVaultPath}/Projects` },
    })
    expectToolError(
      result,
      `absolute path blocked: "${serverVaultPath}/Projects" must be vault-relative`,
    )
  })

  it("vault_list_files rejects an absolute container path as folder", async () => {
    const result = await callTool({
      client,
      name: "vault_list_files",
      args: { folder: `${serverVaultPath}/Projects` },
    })
    expectToolError(
      result,
      `absolute path blocked: "${serverVaultPath}/Projects" must be vault-relative`,
    )
  })
})

// ── Path traversal ───────────────────────────────────────────

describe("path traversal blocked", () => {
  it("vault_read_note rejects paths escaping the vault root", async () => {
    const result = await callTool({
      client,
      name: "vault_read_note",
      args: { path: "../escape.md" },
    })
    expectToolError(result, "path traversal blocked")
  })

  it("vault_write_note rejects path traversal", async () => {
    const result = await callTool({
      client,
      name: "vault_write_note",
      args: { path: "../../escape.md", body: "malicious" },
    })
    expectToolError(result, "path traversal blocked")
  })

  it("vault_patch_note rejects path traversal", async () => {
    const result = await callTool({
      client,
      name: "vault_patch_note",
      args: {
        path: "../outside.md",
        operation: "append",
        content: "injected",
      },
    })
    expectToolError(result, "path traversal blocked")
  })

  it("vault_delete_note rejects path traversal", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "../escape.md" },
    })
    expectToolError(result, "path traversal blocked")
  })

  it("vault_delete_file rejects path traversal", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_file",
      args: { path: "../escape.png" },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: '[Error]: path traversal blocked: "../escape.png" escapes vault root',
        },
      ],
      isError: true,
    })
  })

  it("vault_replace_in_note rejects path traversal", async () => {
    const result = await callTool({
      client,
      name: "vault_replace_in_note",
      args: { path: "../outside.md", old_text: "old", new_text: "new" },
    })
    expectToolError(result, "path traversal blocked")
  })

  it("vault_delete_span rejects path traversal", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_span",
      args: { path: "../outside.md", start_anchor: "anything" },
    })
    expectToolError(result, "path traversal blocked")
  })

  it("vault_replace_span rejects path traversal", async () => {
    const result = await callTool({
      client,
      name: "vault_replace_span",
      args: {
        path: "../outside.md",
        start_anchor: "anything",
        content: "replaced",
      },
    })
    expectToolError(result, "path traversal blocked")
  })

  it("vault_insert_at_anchor rejects path traversal", async () => {
    const result = await callTool({
      client,
      name: "vault_insert_at_anchor",
      args: {
        path: "../outside.md",
        anchor: "anything",
        position: "after",
        content: "inserted",
      },
    })
    expectToolError(result, "path traversal blocked")
  })

  it("vault_update_properties rejects path traversal", async () => {
    const result = await callTool({
      client,
      name: "vault_update_properties",
      args: { path: "../outside.md", properties: { status: "active" } },
    })
    expectToolError(result, "path traversal blocked")
  })

  it("vault_move_note rejects path traversal on old_path", async () => {
    const result = await callTool({
      client,
      name: "vault_move_note",
      args: { old_path: "../escape.md", new_path: "safe.md" },
    })
    expectToolError(result, "path traversal blocked")
  })

  it("vault_move_note rejects path traversal on new_path", async () => {
    const result = await callTool({
      client,
      name: "vault_move_note",
      args: { old_path: "Projects/alpha.md", new_path: "../escape.md" },
    })
    expectToolError(result, "path traversal blocked")
  })

  it("vault_list_notes rejects a folder escaping the vault root", async () => {
    const result = await callTool({
      client,
      name: "vault_list_notes",
      args: { folder: "../outside" },
    })
    expectToolError(result, 'path traversal blocked: "../outside" escapes vault root')
  })

  it("vault_list_notes rejects a folder naming the vault root", async () => {
    const result = await callTool({
      client,
      name: "vault_list_notes",
      args: { folder: "." },
    })
    expectToolError(result, 'path traversal blocked: "." resolves to the vault root')
  })

  it("vault_list_files rejects a folder escaping the vault root", async () => {
    const result = await callTool({
      client,
      name: "vault_list_files",
      args: { folder: "../outside" },
    })
    expectToolError(result, 'path traversal blocked: "../outside" escapes vault root')
  })

  it("vault_list_files rejects a folder naming the vault root", async () => {
    const result = await callTool({
      client,
      name: "vault_list_files",
      args: { folder: "." },
    })
    expectToolError(result, 'path traversal blocked: "." resolves to the vault root')
  })
})

// ── Hidden paths ─────────────────────────────────────────────

describe("hidden path blocked", () => {
  it("vault_read_note rejects dot-prefixed paths", async () => {
    const result = await callTool({
      client,
      name: "vault_read_note",
      args: { path: ".obsidian/plugins.md" },
    })
    expectToolError(result, "hidden path blocked")
  })

  it("vault_write_note rejects hidden paths", async () => {
    const result = await callTool({
      client,
      name: "vault_write_note",
      args: { path: ".hidden/secret.md", body: "hidden content" },
    })
    expectToolError(result, "hidden path blocked")
  })

  it("vault_patch_note rejects hidden paths", async () => {
    const result = await callTool({
      client,
      name: "vault_patch_note",
      args: {
        path: ".hidden/note.md",
        operation: "append",
        content: "injected",
      },
    })
    expectToolError(result, "hidden path blocked")
  })

  it("vault_replace_in_note rejects hidden paths", async () => {
    const result = await callTool({
      client,
      name: "vault_replace_in_note",
      args: { path: ".hidden/note.md", old_text: "old", new_text: "new" },
    })
    expectToolError(result, "hidden path blocked")
  })

  it("vault_delete_note rejects hidden paths", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: ".obsidian/config.md" },
    })
    expectToolError(result, "hidden path blocked")
  })

  it("vault_delete_file rejects hidden paths, so the trash setting itself cannot be deleted", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_file",
      args: { path: ".obsidian/app.json" },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: '[Error]: hidden path blocked: ".obsidian/app.json" targets a hidden file or folder',
        },
      ],
      isError: true,
    })
  })

  it("vault_delete_span rejects hidden paths", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_span",
      args: { path: ".hidden/note.md", start_anchor: "anything" },
    })
    expectToolError(result, "hidden path blocked")
  })

  it("vault_replace_span rejects hidden paths", async () => {
    const result = await callTool({
      client,
      name: "vault_replace_span",
      args: {
        path: ".hidden/note.md",
        start_anchor: "anything",
        content: "replaced",
      },
    })
    expectToolError(result, "hidden path blocked")
  })

  it("vault_insert_at_anchor rejects hidden paths", async () => {
    const result = await callTool({
      client,
      name: "vault_insert_at_anchor",
      args: {
        path: ".hidden/note.md",
        anchor: "anything",
        position: "after",
        content: "inserted",
      },
    })
    expectToolError(result, "hidden path blocked")
  })

  it("vault_update_properties rejects hidden paths", async () => {
    const result = await callTool({
      client,
      name: "vault_update_properties",
      args: { path: ".hidden/note.md", properties: { status: "active" } },
    })
    expectToolError(result, "hidden path blocked")
  })

  it("vault_move_note rejects hidden old_path", async () => {
    const result = await callTool({
      client,
      name: "vault_move_note",
      args: { old_path: ".hidden/note.md", new_path: "visible.md" },
    })
    expectToolError(result, "hidden path blocked")
  })

  it("vault_move_note rejects hidden new_path", async () => {
    const result = await callTool({
      client,
      name: "vault_move_note",
      args: { old_path: "Projects/alpha.md", new_path: ".hidden/moved.md" },
    })
    expectToolError(result, "hidden path blocked")
  })

  it("vault_list_notes rejects a hidden folder", async () => {
    const result = await callTool({
      client,
      name: "vault_list_notes",
      args: { folder: ".obsidian" },
    })
    expectToolError(result, 'hidden path blocked: ".obsidian" targets a hidden file or folder')
  })

  it("vault_list_files rejects a hidden folder", async () => {
    const result = await callTool({
      client,
      name: "vault_list_files",
      args: { folder: ".obsidian" },
    })
    expectToolError(result, 'hidden path blocked: ".obsidian" targets a hidden file or folder')
  })
})

// ── Note not found ───────────────────────────────────────────

describe("note not found", () => {
  it("vault_read_note for a nonexistent path", async () => {
    const result = await callTool({
      client,
      name: "vault_read_note",
      args: { path: "does-not-exist.md" },
    })
    expectToolError(result, 'note not found: "does-not-exist.md"')
  })

  it("vault_patch_note for a nonexistent path", async () => {
    const result = await callTool({
      client,
      name: "vault_patch_note",
      args: {
        path: "ghost.md",
        operation: "append",
        content: "appended",
      },
    })
    expectToolError(result, 'note not found: "ghost.md"')
  })

  it("vault_replace_in_note for a nonexistent path", async () => {
    const result = await callTool({
      client,
      name: "vault_replace_in_note",
      args: {
        path: "missing.md",
        old_text: "old",
        new_text: "new",
      },
    })
    expectToolError(result, 'note not found: "missing.md"')
  })

  it("vault_delete_note for a nonexistent path", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "nonexistent.md" },
    })
    expectToolError(result, 'note not found: "nonexistent.md"')
  })

  it("vault_update_properties for a nonexistent path", async () => {
    const result = await callTool({
      client,
      name: "vault_update_properties",
      args: { path: "nope.md", properties: { status: "active" } },
    })
    expectToolError(result, 'note not found: "nope.md"')
  })

  it("vault_delete_span for a nonexistent path", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_span",
      args: { path: "gone.md", start_anchor: "anything" },
    })
    expectToolError(result, 'note not found: "gone.md"')
  })

  it("vault_replace_span for a nonexistent path", async () => {
    const result = await callTool({
      client,
      name: "vault_replace_span",
      args: {
        path: "vanished.md",
        start_anchor: "anything",
        content: "replacement",
      },
    })
    expectToolError(result, 'note not found: "vanished.md"')
  })

  it("vault_insert_at_anchor for a nonexistent path", async () => {
    const result = await callTool({
      client,
      name: "vault_insert_at_anchor",
      args: {
        path: "nowhere.md",
        anchor: "anything",
        position: "after",
        content: "inserted",
      },
    })
    expectToolError(result, 'note not found: "nowhere.md"')
  })
})

// ── File not found ───────────────────────────────────────────

describe("file not found", () => {
  it.each([
    { label: "a missing path", path: "media/ghost.png" },
    { label: "a folder", path: "Boards" },
  ])("vault_delete_file for $label", async ({ path }) => {
    const result = await callTool({ client, name: "vault_delete_file", args: { path } })
    expect(result).toEqual({
      content: [{ type: "text", text: `[Error]: file not found: "${path}"` }],
      isError: true,
    })
  })
})

// ── Note already exists ──────────────────────────────────────

describe("note already exists", () => {
  it("vault_write_note without overwrite rejects existing path", async () => {
    const result = await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Projects/alpha.md", body: "overwrite attempt" },
    })
    expectToolError(result, 'note already exists: "Projects/alpha.md"')
  })

  it("vault_write_note with a template never replaces a note, even with overwrite", async () => {
    const notePath = join(serverVaultPath, "Projects/alpha.md")
    const contentBefore = await readFile(notePath, "utf8")

    const result = await callTool({
      client,
      name: "vault_write_note",
      args: {
        path: "Projects/alpha.md",
        template: "Projects/beta.md",
        body: "",
        overwrite: true,
      },
    })

    expect(result).toEqual(toolErrorResult('[Error]: note already exists: "Projects/alpha.md"'))
    expect(await readFile(notePath, "utf8")).toBe(contentBefore)
  })
})

// ── Template refusals ────────────────────────────────────────

describe("template refusals", () => {
  it("vault_write_note names the template that does not exist", async () => {
    const result = await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Scratch/from-template.md", template: "Templates/None.md", body: "" },
    })

    expect(result).toEqual(toolErrorResult('[Error]: template not found: "Templates/None.md"'))
  })

  it("vault_write_note names the template that holds a control character", async () => {
    const templatePath = join(serverVaultPath, "control-template.md")
    onTestFinished(() => rm(templatePath, { force: true }))
    await writeFile(templatePath, "a\u0007b\n", "utf8")

    const result = await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Scratch/from-template.md", template: "control-template.md", body: "" },
    })

    expect(result).toEqual(
      toolErrorResult(
        '[Error]: template "control-template.md" contains a control character (U+0007 at position 1) — control characters other than tab, LF, and CR are not allowed',
      ),
    )
  })

  it("vault_write_note refuses a template whose properties block is not valid YAML", async () => {
    const templatePath = join(serverVaultPath, "broken-template.md")
    onTestFinished(() => rm(templatePath, { force: true }))
    await writeFile(templatePath, "---\ntitle: <% a %>: <% b %>\n---\n", "utf8")

    const result = await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Scratch/from-template.md", template: "broken-template.md", body: "" },
    })

    expect(result).toEqual(
      toolErrorResult(
        '[Error]: template "broken-template.md" cannot start a note: the note would open with a properties block the server cannot keep: properties block is not valid YAML at line 2, column 8: Nested mappings are not allowed in compact mappings. Write the note with body and properties instead, and leave the template as it is.',
      ),
    )
  })
})

// ── Path is not a file ───────────────────────────────────────

describe("path is not a file", () => {
  it("vault_write_note refuses a path that a folder occupies", async () => {
    const folderPath = "Folder Named Like A Note.md"
    const folderFullPath = join(serverVaultPath, folderPath)
    await mkdir(folderFullPath)
    onTestFinished(() => rm(folderFullPath, { recursive: true }))

    const result = await callTool({
      client,
      name: "vault_write_note",
      args: { path: folderPath, body: "refused" },
    })
    expectToolError(result, `cannot write note "${folderPath}": that path is not a file`)
  })

  it("vault_write_note refuses a path that a broken symlink occupies", async () => {
    const linkPath = "Broken Link Named Like A Note.md"
    const linkFullPath = join(serverVaultPath, linkPath)
    await symlink(join(serverVaultPath, "Missing Note Target.md"), linkFullPath)
    onTestFinished(() => rm(linkFullPath))

    const result = await callTool({
      client,
      name: "vault_write_note",
      args: { path: linkPath, body: "refused", overwrite: true },
    })
    expectToolError(result, `cannot write note "${linkPath}": that path is not a file`)
  })
})

// ── Filesystem errors ────────────────────────────────────────

// The remedy sentences the server appends to a raw filesystem error, owned
// by the test so a change to them fails here
const PERMISSIONS_REMEDY = "Ask the vault's owner to fix the file's or folder's permissions."
const FOLDER_IS_FILE_REMEDY =
  "A folder in the path is an existing file; choose a path whose folders are folders."
const PATH_TOO_LONG_REMEDY =
  "The path is too long for the filesystem, so nothing can exist at it; check the path, or shorten it for a new file."
const LINK_LOOP_REMEDY =
  "The path goes through a symbolic-link loop; ask the vault's owner to fix the link."

describe("filesystem errors name the path vault-relative and carry their remedy", () => {
  const plantFileWithMode = async (params: { filePath: string; mode: number }): Promise<void> => {
    const fullPath = join(serverVaultPath, params.filePath)
    await writeFile(fullPath, "line one\n- [ ] a task\n")
    await chmod(fullPath, params.mode)
    onTestFinished(async () => {
      // Read-write again first, or the removal fails on the locked mode
      await chmod(fullPath, 0o644)
      await rm(fullPath)
    })
  }

  const plantFolderWithMode = async (params: {
    folderPath: string
    mode: number
  }): Promise<void> => {
    const fullPath = join(serverVaultPath, params.folderPath)
    await mkdir(fullPath)
    await chmod(fullPath, params.mode)
    onTestFinished(async () => {
      // Read-write again first, or the removal fails on the locked mode
      await chmod(fullPath, 0o755)
      await rm(fullPath, { recursive: true })
    })
  }

  it.skipIf(runsAsRoot).each([
    { name: "vault_read_note", args: {} },
    { name: "vault_update_properties", args: { properties: { status: "draft" } } },
    { name: "vault_patch_note", args: { operation: "append", content: "added" } },
    { name: "vault_update_task", args: { line: 2, status: "done" } },
    { name: "vault_replace_in_note", args: { old_text: "line one", new_text: "line 1" } },
    { name: "vault_delete_span", args: { start_anchor: "line one" } },
    { name: "vault_replace_span", args: { start_anchor: "line one", content: "line 1" } },
  ])("$name on a note it cannot open names the note vault-relative", async ({ name, args }) => {
    await plantFileWithMode({ filePath: "Locked.md", mode: 0o000 })

    const result = await callTool({ client, name, args: { path: "Locked.md", ...args } })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: EACCES: permission denied, open 'Locked.md'. ${PERMISSIONS_REMEDY}`,
        },
      ],
      isError: true,
    })
  })

  it.skipIf(runsAsRoot)(
    "vault_read_file on a file it cannot open names the file vault-relative",
    async () => {
      await plantFileWithMode({ filePath: "Locked.png", mode: 0o000 })

      const result = await callTool({
        client,
        name: "vault_read_file",
        args: { path: "Locked.png" },
      })
      expect(result).toEqual({
        content: [
          {
            type: "text",
            text: `[Error]: EACCES: permission denied, open 'Locked.png'. ${PERMISSIONS_REMEDY}`,
          },
        ],
        isError: true,
      })
    },
  )

  it.skipIf(runsAsRoot).each([
    { label: "text", raw: false },
    { label: "raw", raw: true },
  ])("vault_read_file preserves the permissions remedy for a PDF $label read", async ({ raw }) => {
    await plantFileWithMode({ filePath: "Locked.pdf", mode: 0o000 })
    const result = await callTool({
      client,
      name: "vault_read_file",
      args: { path: "Locked.pdf", raw },
    })

    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: EACCES: permission denied, open 'Locked.pdf'. ${PERMISSIONS_REMEDY}`,
        },
      ],
      isError: true,
    })
  })

  it.skipIf(runsAsRoot)(
    "vault_get_daily_note on a daily note it cannot open names the note vault-relative",
    async () => {
      await plantFileWithMode({ filePath: "Daily Notes/2026-03-01.md", mode: 0o000 })

      const result = await callTool({
        client,
        name: "vault_get_daily_note",
        args: { date: "2026-03-01" },
      })
      expect(result).toEqual({
        content: [
          {
            type: "text",
            text: `[Error]: EACCES: permission denied, open 'Daily Notes/2026-03-01.md'. ${PERMISSIONS_REMEDY}`,
          },
        ],
        isError: true,
      })
    },
  )

  it.skipIf(runsAsRoot).each([
    { name: "vault_write_note", args: { path: "Sealed/new.md", body: "refused" } },
    { name: "vault_write_file", args: { path: "Sealed/new.canvas", content: "{}" } },
  ])("$name into a read-only folder names the temp file vault-relative", async ({ name, args }) => {
    await plantFolderWithMode({ folderPath: "Sealed", mode: 0o555 })

    const result = await callTool({ client, name, args })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          // The temp file's hidden name is a random UUID
          text: expect.stringMatching(
            new RegExp(
              `^\\[Error\\]: EACCES: permission denied, open 'Sealed/\\.[0-9a-f-]{36}\\.tmp'\\. ${RegExp.escape(PERMISSIONS_REMEDY)}$`,
            ),
          ),
        },
      ],
      isError: true,
    })
  })

  it("vault_write_note through a note names the note vault-relative", async () => {
    const result = await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Projects/alpha.md/child.md", body: "refused" },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: EEXIST: file already exists, mkdir 'Projects/alpha.md'. ${FOLDER_IS_FILE_REMEDY}`,
        },
      ],
      isError: true,
    })
  })

  it("vault_write_file through a note names the note vault-relative", async () => {
    const result = await callTool({
      client,
      name: "vault_write_file",
      args: { path: "Projects/alpha.md/child.json", content: "{}" },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: EEXIST: file already exists, mkdir 'Projects/alpha.md'. ${FOLDER_IS_FILE_REMEDY}`,
        },
      ],
      isError: true,
    })
  })

  it("vault_move_note to a path through a note names the note vault-relative", async () => {
    const sourcePath = join(serverVaultPath, "Orphan Note.md")
    const sourceContentBefore = await readFile(sourcePath, "utf8")

    const result = await callTool({
      client,
      name: "vault_move_note",
      args: { old_path: "Orphan Note.md", new_path: "Projects/alpha.md/Orphan Note.md" },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: EEXIST: file already exists, mkdir 'Projects/alpha.md'. ${FOLDER_IS_FILE_REMEDY}`,
        },
      ],
      isError: true,
    })
    // The move stopped before writing anything, so the note is unchanged
    await expect(readFile(sourcePath, "utf8")).resolves.toBe(sourceContentBefore)
  })

  it("vault_move_file to a path through a note names the note vault-relative", async () => {
    const sourcePath = join(serverVaultPath, "test-data.txt")
    const sourceContentBefore = await readFile(sourcePath, "utf8")

    const result = await callTool({
      client,
      name: "vault_move_file",
      args: { old_path: "test-data.txt", new_path: "Projects/alpha.md/test-data.txt" },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: EEXIST: file already exists, mkdir 'Projects/alpha.md'. ${FOLDER_IS_FILE_REMEDY}`,
        },
      ],
      isError: true,
    })
    // The move stopped before writing anything, so the file is unchanged
    await expect(readFile(sourcePath, "utf8")).resolves.toBe(sourceContentBefore)
  })

  it("vault_update_memory when a file sits where the memory folder belongs", async () => {
    const memoryFolder = join(serverVaultPath, "About Me")
    const movedAside = join(serverVaultPath, "About Me (moved aside)")
    await rename(memoryFolder, movedAside)
    await writeFile(memoryFolder, "not a folder")
    onTestFinished(async () => {
      await rm(memoryFolder)
      await rename(movedAside, memoryFolder)
    })

    const result = await callTool({
      client,
      name: "vault_update_memory",
      args: { file: "Preferences", section: "Notes (newest first)", entry: "refused" },
    })
    // The folder is server configuration, so the store wraps the raw mkdir
    // error instead of letting the boundary tell the caller to choose a path
    expect(result).toEqual({
      content: [{ type: "text", text: '[Error]: cannot create memory folder "About Me"' }],
      isError: true,
    })
  })

  const longNoteName = `${"a".repeat(300)}.md`

  it.each([
    { name: "vault_read_note", args: {} },
    { name: "vault_patch_note", args: { operation: "append", content: "added" } },
    { name: "vault_update_task", args: { line: 1, status: "done" } },
    { name: "vault_replace_in_note", args: { old_text: "old", new_text: "new" } },
    { name: "vault_delete_span", args: { start_anchor: "old" } },
    { name: "vault_replace_span", args: { start_anchor: "old", content: "new" } },
  ])("$name on a note name too long for the filesystem", async ({ name, args }) => {
    const result = await callTool({ client, name, args: { path: longNoteName, ...args } })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: ENAMETOOLONG: name too long, open '${longNoteName}'. ${PATH_TOO_LONG_REMEDY}`,
        },
      ],
      isError: true,
    })
  })

  // 4,096 bytes, one more than the longest path Linux accepts (PATH_MAX less
  // its terminating NUL), so the server refuses it before any filesystem call
  const pathOverLimit = `${"a".repeat(4096 - 3)}.md`
  // "About Me/" (9 bytes) + name + ".md" (3 bytes) makes 4,096 bytes
  const memoryNameOverLimit = "a".repeat(4096 - 12)

  it("vault_write_note on a path longer than any filesystem accepts", async () => {
    const result = await callTool({
      client,
      name: "vault_write_note",
      args: { path: pathOverLimit, body: "body" },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: ENAMETOOLONG: name too long, '${pathOverLimit}'. ${PATH_TOO_LONG_REMEDY}`,
        },
      ],
      isError: true,
    })
  })

  it("vault_delete_note on a padded path longer than any filesystem accepts, quoted as sent", async () => {
    // 4,108 bytes that normalize to "x.md"
    const paddedPath = `${"a".repeat(100)}${"/b/..".repeat(800)}/../x.md`

    const result = await callTool({ client, name: "vault_delete_note", args: { path: paddedPath } })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: ENAMETOOLONG: name too long, '${paddedPath}'. ${PATH_TOO_LONG_REMEDY}`,
        },
      ],
      isError: true,
    })
  })

  it("vault_update_memory on a file name whose memory path is longer than any filesystem accepts", async () => {
    const result = await callTool({
      client,
      name: "vault_update_memory",
      args: { file: memoryNameOverLimit, section: "Notes (newest first)", entry: "refused" },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: ENAMETOOLONG: name too long, 'About Me/${memoryNameOverLimit}.md'. ${PATH_TOO_LONG_REMEDY}`,
        },
      ],
      isError: true,
    })
  })

  it("vault_delete_memory on a file name whose memory path is longer than any filesystem accepts", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_memory",
      args: { file: memoryNameOverLimit, section: "Notes", date: "2026-01-01", entry: "refused" },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: ENAMETOOLONG: name too long, 'About Me/${memoryNameOverLimit}.md'. ${PATH_TOO_LONG_REMEDY}`,
        },
      ],
      isError: true,
    })
  })

  it.each([
    {
      label: "an old_path",
      args: { old_path: pathOverLimit, new_path: "Moved.md" },
    },
    {
      label: "a new_path",
      args: { old_path: "Orphan Note.md", new_path: pathOverLimit },
    },
  ])("vault_move_note on $label longer than any filesystem accepts", async ({ args }) => {
    const result = await callTool({ client, name: "vault_move_note", args })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: ENAMETOOLONG: name too long, '${pathOverLimit}'. ${PATH_TOO_LONG_REMEDY}`,
        },
      ],
      isError: true,
    })
  })

  it("vault_delete_file on a file name too long for the filesystem", async () => {
    const longFileName = `${"a".repeat(300)}.png`

    const result = await callTool({
      client,
      name: "vault_delete_file",
      args: { path: longFileName },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: ENAMETOOLONG: name too long, stat '${longFileName}'. ${PATH_TOO_LONG_REMEDY}`,
        },
      ],
      isError: true,
    })
  })

  it("vault_write_file on a file name too long for the filesystem", async () => {
    const longFileName = `${"a".repeat(300)}.json`

    const result = await callTool({
      client,
      name: "vault_write_file",
      args: { path: longFileName, content: "{}" },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: ENAMETOOLONG: name too long, stat '${longFileName}'. ${PATH_TOO_LONG_REMEDY}`,
        },
      ],
      isError: true,
    })
  })

  it("vault_read_file on a file name too long for the filesystem", async () => {
    const longFileName = `${"a".repeat(300)}.png`

    const result = await callTool({ client, name: "vault_read_file", args: { path: longFileName } })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: ENAMETOOLONG: name too long, stat '${longFileName}'. ${PATH_TOO_LONG_REMEDY}`,
        },
      ],
      isError: true,
    })
  })

  /** The response a path holding a NUL character gets: the path quoted, with
   *  no remedy appended, since the message says what to fix. */
  const nulPathRefusal = (path: string): CallToolResult => {
    return {
      content: [
        { type: "text", text: `[Error]: EINVAL: a path cannot contain a NUL character, '${path}'` },
      ],
      isError: true,
    }
  }

  it("vault_patch_note on a path holding a NUL character", async () => {
    const result = await callTool({
      client,
      name: "vault_patch_note",
      args: { path: "Bad\u0000Name.md", operation: "append", content: "added" },
    })
    expect(result).toEqual(nulPathRefusal("Bad\u0000Name.md"))
  })

  it("vault_read_note on a path holding a NUL character", async () => {
    const result = await callTool({
      client,
      name: "vault_read_note",
      args: { path: "Bad\u0000Name.md" },
    })
    expect(result).toEqual(nulPathRefusal("Bad\u0000Name.md"))
  })

  it("vault_list_notes on a folder holding a NUL character", async () => {
    const result = await callTool({
      client,
      name: "vault_list_notes",
      args: { folder: "Bad\u0000Folder" },
    })
    expect(result).toEqual(nulPathRefusal("Bad\u0000Folder"))
  })

  it("vault_move_note on an old_path holding a NUL character, quoted as sent", async () => {
    const result = await callTool({
      client,
      name: "vault_move_note",
      args: { old_path: "./Bad\u0000Name.md", new_path: "Moved.md" },
    })
    expect(result).toEqual(nulPathRefusal("./Bad\u0000Name.md"))
  })

  it("vault_delete_note on a path holding a NUL character", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "Bad\u0000Name.md" },
    })
    expect(result).toEqual(nulPathRefusal("Bad\u0000Name.md"))
  })

  // Normalizing drops a segment that ".." cancels, so this path would name
  // Missing.md if only the normalized form were checked.
  it("vault_delete_note on a path whose NUL sits in a segment '..' cancels", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "Bad\u0000/../Missing.md" },
    })
    expect(result).toEqual(nulPathRefusal("Bad\u0000/../Missing.md"))
  })

  it("vault_read_file on a PDF path holding a NUL character", async () => {
    const result = await callTool({
      client,
      name: "vault_read_file",
      args: { path: "Bad\u0000Name.pdf" },
    })
    expect(result).toEqual(nulPathRefusal("Bad\u0000Name.pdf"))
  })

  it("vault_update_memory on a file name holding a NUL character", async () => {
    const result = await callTool({
      client,
      name: "vault_update_memory",
      args: { file: "Bad\u0000Name", section: "Notes (newest first)", entry: "refused" },
    })
    expect(result).toEqual({
      content: [
        { type: "text", text: '[Error]: cannot read memory file "About Me/Bad\u0000Name.md"' },
      ],
      isError: true,
    })
  })

  it("vault_delete_memory on a file name holding a NUL character", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_memory",
      args: { file: "Bad\u0000Name", section: "Notes", date: "2026-01-01", entry: "refused" },
    })
    expect(result).toEqual({
      content: [
        { type: "text", text: '[Error]: cannot read memory file "About Me/Bad\u0000Name.md"' },
      ],
      isError: true,
    })
  })

  it("vault_read_note on a symbolic link that points to itself", async () => {
    const loopPath = join(serverVaultPath, "Loop.md")
    await symlink("Loop.md", loopPath)
    onTestFinished(() => rm(loopPath))

    const result = await callTool({ client, name: "vault_read_note", args: { path: "Loop.md" } })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: ELOOP: too many symbolic links encountered, open 'Loop.md'. ${LINK_LOOP_REMEDY}`,
        },
      ],
      isError: true,
    })
  })

  it.skipIf(runsAsRoot).each([
    { name: "vault_list_notes", args: {} },
    { name: "vault_list_files", args: {} },
    { name: "vault_rename_tag", args: { from: "active", to: "renamed" } },
  ])(
    "$name on a vault holding a folder it cannot open names the folder",
    async ({ name, args }) => {
      await plantFolderWithMode({ folderPath: "Sealed Folder", mode: 0o000 })

      const result = await callTool({ client, name, args })
      expect(result).toEqual({
        content: [
          {
            type: "text",
            text: `[Error]: EACCES: permission denied, scandir 'Sealed Folder'. ${PERMISSIONS_REMEDY}`,
          },
        ],
        isError: true,
      })
    },
  )

  it("vault_move_note into a folder path that is a file names that file", async () => {
    await plantFileWithMode({ filePath: "Reports", mode: 0o644 })
    await plantFileWithMode({ filePath: "Source.md", mode: 0o644 })

    const result = await callTool({
      client,
      name: "vault_move_note",
      args: { old_path: "Source.md", new_path: "Reports/Summary.md" },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: EEXIST: file already exists, mkdir 'Reports'. ${FOLDER_IS_FILE_REMEDY}`,
        },
      ],
      isError: true,
    })
  })

  it.skipIf(runsAsRoot).each([
    { name: "vault_get_memory", args: {} },
    { name: "vault_update_memory", args: { section: "Notes", entry: "an entry" } },
    { name: "vault_delete_memory", args: { section: "Notes", date: "2026-01-01", entry: "x" } },
  ])("$name on a memory file it cannot open names the file", async ({ name, args }) => {
    await plantFileWithMode({ filePath: "About Me/Locked.md", mode: 0o000 })

    const result = await callTool({ client, name, args: { file: "Locked", ...args } })
    expect(result).toEqual({
      content: [{ type: "text", text: '[Error]: cannot read memory file "About Me/Locked.md"' }],
      isError: true,
    })
  })

  it.skipIf(runsAsRoot)(
    "vault_list_memory_files fails the whole listing on a memory file it cannot open",
    async () => {
      await plantFileWithMode({ filePath: "About Me/Locked.md", mode: 0o000 })

      const result = await callTool({ client, name: "vault_list_memory_files", args: {} })
      expect(result).toEqual({
        content: [{ type: "text", text: '[Error]: cannot read memory file "About Me/Locked.md"' }],
        isError: true,
      })
    },
  )

  it.skipIf(runsAsRoot)(
    "vault_get_memory on a memory folder it cannot open names the folder",
    async () => {
      const memoryFolder = join(serverVaultPath, "About Me")
      await chmod(memoryFolder, 0o000)
      onTestFinished(async () => {
        await chmod(memoryFolder, 0o755)
      })

      const result = await callTool({ client, name: "vault_get_memory", args: {} })
      expect(result).toEqual({
        content: [{ type: "text", text: '[Error]: cannot list memory folder "About Me"' }],
        isError: true,
      })
    },
  )
})

// ── Unreadable properties blocks ─────────────────────────────

const UNCLOSED_BLOCK_NOTE = "---\ntitle: [unclosed\n---\nBody line\n"

const UNCLOSED_BLOCK_MESSAGE =
  "properties block is not valid YAML at line 2, column 17: Flow sequence in block collection must be sufficiently indented and end with a ]"

const CARRY_TEXT_REPAIR_STEPS =
  "To repair it: 1. read the note in full with vault_read_note; 2. copy any text between the --- lines that is not a property; 3. call vault_update_properties with replace: true and the complete corrected properties (leave out a key to remove it; null keeps it with an empty value); 4. add the copied text back to the body with vault_patch_note, without the --- lines."

const OVERWRITE_REPAIR_STEPS =
  "To overwrite it, read the note in full with vault_read_note, call vault_update_properties with replace: true and the properties to keep ({} for none), then run this write again."

const OPENING_BLOCK_STEP =
  "To write it, give the note at least one property, put a line of text above the --- lines, or remove those lines."

const TAG_REPAIR_STEPS =
  "To change it, remove the property that has the tag by setting it to null with vault_update_properties, then make this call again with the value that property should have."

const TWO_SPELLINGS_ERROR =
  '[Error]: note spells one property in more than one way ("Tags", "tags"), and only "Tags" is read. Make this call again and name every spelling: a value for each one to keep, and null for each one to remove.'

describe("unreadable properties blocks", () => {
  /** The refusal of a write that would leave the unclosed block at the top of a note. */
  const UNCLOSED_OPENING_BLOCK_MESSAGE = `the note would open with a properties block the server cannot keep: ${UNCLOSED_BLOCK_MESSAGE}`
  const UNCLOSED_OPENING_BLOCK_ERROR = `[Error]: ${UNCLOSED_OPENING_BLOCK_MESSAGE}. ${OPENING_BLOCK_STEP}`

  it("returns the planted text from a full read, so an agent can see the broken block", async () => {
    await plantNote("Broken Properties.md", UNCLOSED_BLOCK_NOTE)

    const result = await callTool({
      client,
      name: "vault_read_note",
      args: { path: "Broken Properties.md" },
    })

    expect(result.isError).not.toBe(true)
    expect(textContent(result)).toBe(UNCLOSED_BLOCK_NOTE)
  })

  it("refuses a merge with the server's message and the repair steps", async () => {
    const fullPath = await plantNote("Broken Properties.md", UNCLOSED_BLOCK_NOTE)

    const result = await callTool({
      client,
      name: "vault_update_properties",
      args: { path: "Broken Properties.md", properties: { status: "done" } },
    })

    expect(result).toEqual(
      toolErrorResult(`[Error]: ${UNCLOSED_BLOCK_MESSAGE}. ${CARRY_TEXT_REPAIR_STEPS}`),
    )
    expect(await readFile(fullPath, "utf8")).toBe(UNCLOSED_BLOCK_NOTE)
  })

  it("refuses a new value for a property with a YAML type tag, and the steps it names let the call through", async () => {
    const taggedNote = "---\nlead: 007 # kept\ncreated: !!timestamp 2026-01-01\n---\nBody line\n"
    const fullPath = await plantNote("Tagged Properties.md", taggedNote)
    const refusedCall = {
      client,
      name: "vault_update_properties",
      args: { path: "Tagged Properties.md", properties: { created: "2026-02-02" } },
    }

    expect(await callTool(refusedCall)).toEqual(
      toolErrorResult(
        `[Error]: properties block uses the YAML tag !!timestamp, which rewriting the note would drop. ${TAG_REPAIR_STEPS}`,
      ),
    )
    expect(await readFile(fullPath, "utf8")).toBe(taggedNote)

    await callTool({
      client,
      name: "vault_update_properties",
      args: { path: "Tagged Properties.md", properties: { created: null } },
    })
    const repeated = await callTool(refusedCall)

    expect(repeated).toEqual({
      content: [{ type: "text", text: "Updated properties on Tagged Properties.md" }],
    })
    expect(await readFile(fullPath, "utf8")).toBe(
      "---\nlead: 007 # kept\ncreated: 2026-02-02\n---\nBody line\n",
    )
  })

  it("refuses to remove one of two spellings of tags, and the step it names lets the call through", async () => {
    const twoSpellingsNote = "---\nTags: [rules] # kept\ntags: [stray]\n---\nBody line\n"
    const fullPath = await plantNote("Two Spellings.md", twoSpellingsNote)

    const refused = await callTool({
      client,
      name: "vault_update_properties",
      args: { path: "Two Spellings.md", properties: { tags: null } },
    })

    expect(refused).toEqual(toolErrorResult(TWO_SPELLINGS_ERROR))
    expect(await readFile(fullPath, "utf8")).toBe(twoSpellingsNote)

    const repaired = await callTool({
      client,
      name: "vault_update_properties",
      args: { path: "Two Spellings.md", properties: { Tags: ["rules"], tags: null } },
    })

    expect(repaired).toEqual({
      content: [{ type: "text", text: "Updated properties on Two Spellings.md" }],
    })
    expect(await readFile(fullPath, "utf8")).toBe("---\nTags: [rules] # kept\n---\nBody line\n")
  })

  it("repairs the block with replace: true, after which a merge keeps, overwrites and deletes keys", async () => {
    const fullPath = await plantNote("Broken Properties.md", UNCLOSED_BLOCK_NOTE)

    const replaced = await callTool({
      client,
      name: "vault_update_properties",
      args: {
        path: "Broken Properties.md",
        properties: { title: "Fixed", draft: true, keep: 1 },
        replace: true,
      },
    })

    expect(replaced.isError).not.toBe(true)
    expect(textContent(replaced)).toBe("Replaced properties on Broken Properties.md")
    expect(await readFile(fullPath, "utf8")).toBe(
      "---\ntitle: Fixed\ndraft: true\nkeep: 1\n---\nBody line\n",
    )

    const merged = await callTool({
      client,
      name: "vault_update_properties",
      args: { path: "Broken Properties.md", properties: { title: "Final", draft: null } },
    })

    expect(merged.isError).not.toBe(true)
    expect(await readFile(fullPath, "utf8")).toBe("---\ntitle: Final\nkeep: 1\n---\nBody line\n")
  })

  it.each([
    {
      label: "a prose block that fails as invalid YAML",
      content: "---\n[[Some Link]] is related\n---\nBody line\n",
      prose: "[[Some Link]] is related\n",
    },
    {
      label: "a single-value prose block",
      content: "---\nJust a paragraph.\n---\nBody line\n",
      prose: "Just a paragraph.\n",
    },
  ])("repairs $label by replacing it and putting the prose back", async ({ content, prose }) => {
    const fullPath = await plantNote("Prose Block.md", content)

    const replaced = await callTool({
      client,
      name: "vault_update_properties",
      args: { path: "Prose Block.md", properties: {}, replace: true },
    })
    const prepended = await callTool({
      client,
      name: "vault_patch_note",
      args: { path: "Prose Block.md", operation: "prepend", content: prose },
    })

    expect(replaced.isError).not.toBe(true)
    expect(prepended.isError).not.toBe(true)
    // A no-heading prepend leaves one blank line before the old body
    expect(await readFile(fullPath, "utf8")).toBe(`${prose}\nBody line\n`)
  })

  it("repairs a list block by replacing it with properties that keep the items", async () => {
    const fullPath = await plantNote("List Block.md", "---\n- alpha\n- beta\n---\nBody line\n")

    const result = await callTool({
      client,
      name: "vault_update_properties",
      args: { path: "List Block.md", properties: { items: ["alpha", "beta"] }, replace: true },
    })

    expect(result.isError).not.toBe(true)
    expect(await readFile(fullPath, "utf8")).toBe(
      "---\nitems:\n  - alpha\n  - beta\n---\nBody line\n",
    )
  })

  it("refuses a vault_write_note body that would open the note with a broken block", async () => {
    const fullPath = join(serverVaultPath, "New Broken.md")
    onTestFinished(() => rm(fullPath, { force: true }))

    const result = await callTool({
      client,
      name: "vault_write_note",
      args: { path: "New Broken.md", body: "---\ntitle: [unclosed\n---\nBody\n" },
    })

    expect(result).toEqual(toolErrorResult(UNCLOSED_OPENING_BLOCK_ERROR))
    await expect(readFile(fullPath, "utf8")).rejects.toThrow("ENOENT")
  })

  it("refuses a body edit that would leave a note without properties opening with a broken block", async () => {
    const original = "Intro paragraph\n---\ntitle: [unclosed\n---\nrest\n"
    const fullPath = await plantNote("Rule Then Block.md", original)

    const result = await callTool({
      client,
      name: "vault_delete_span",
      args: { path: "Rule Then Block.md", start_anchor: "Intro paragraph" },
    })

    expect(result).toEqual(toolErrorResult(UNCLOSED_OPENING_BLOCK_ERROR))
    expect(await readFile(fullPath, "utf8")).toBe(original)
  })

  it("refuses a vault_replace_in_note deletion that would leave a note opening with a broken block", async () => {
    const original = "Intro paragraph\n---\ntitle: [unclosed\n---\nrest\n"
    const fullPath = await plantNote("Replace Then Block.md", original)

    const result = await callTool({
      client,
      name: "vault_replace_in_note",
      args: { path: "Replace Then Block.md", old_text: "Intro paragraph\n", new_text: "" },
    })

    expect(result).toEqual(toolErrorResult(UNCLOSED_OPENING_BLOCK_ERROR))
    expect(await readFile(fullPath, "utf8")).toBe(original)
  })

  it("refuses a vault_replace_span that would open a note with a broken block", async () => {
    const original = "Intro paragraph\nrest\n"
    const fullPath = await plantNote("Span To Block.md", original)

    const result = await callTool({
      client,
      name: "vault_replace_span",
      args: {
        path: "Span To Block.md",
        start_anchor: "Intro paragraph",
        content: "---\ntitle: [unclosed\n---",
      },
    })

    expect(result).toEqual(toolErrorResult(UNCLOSED_OPENING_BLOCK_ERROR))
    expect(await readFile(fullPath, "utf8")).toBe(original)
  })

  it("refuses a vault_insert_at_anchor that would open a note with a broken block", async () => {
    const original = "Intro paragraph\nrest\n"
    const fullPath = await plantNote("Insert Block.md", original)

    const result = await callTool({
      client,
      name: "vault_insert_at_anchor",
      args: {
        path: "Insert Block.md",
        anchor: "Intro paragraph",
        position: "before",
        content: "---\ntitle: [unclosed\n---",
      },
    })

    expect(result).toEqual(toolErrorResult(UNCLOSED_OPENING_BLOCK_ERROR))
    expect(await readFile(fullPath, "utf8")).toBe(original)
  })

  it("refuses a vault_write_note overwrite with properties on a broken note", async () => {
    const fullPath = await plantNote("Broken Properties.md", UNCLOSED_BLOCK_NOTE)

    const result = await callTool({
      client,
      name: "vault_write_note",
      args: {
        path: "Broken Properties.md",
        body: "New body\n",
        overwrite: true,
        properties: { title: "Fixed" },
      },
    })

    expect(result).toEqual(
      toolErrorResult(`[Error]: ${UNCLOSED_BLOCK_MESSAGE}. ${OVERWRITE_REPAIR_STEPS}`),
    )
    expect(await readFile(fullPath, "utf8")).toBe(UNCLOSED_BLOCK_NOTE)
  })

  it("refuses a vault_write_note overwrite that names one of two spellings of tags, and the step it names lets the call through", async () => {
    const twoSpellingsNote = "---\nTags: [rules]\ntags: [stray]\n---\nBody line\n"
    const fullPath = await plantNote("Two Spellings.md", twoSpellingsNote)

    const refused = await callTool({
      client,
      name: "vault_write_note",
      args: {
        path: "Two Spellings.md",
        body: "New body\n",
        overwrite: true,
        properties: { tags: ["rules", "new"] },
      },
    })

    expect(refused).toEqual(toolErrorResult(TWO_SPELLINGS_ERROR))
    expect(await readFile(fullPath, "utf8")).toBe(twoSpellingsNote)

    const repaired = await callTool({
      client,
      name: "vault_write_note",
      args: {
        path: "Two Spellings.md",
        body: "New body\n",
        overwrite: true,
        properties: { Tags: ["rules", "new"], tags: null },
      },
    })

    expect(repaired).toEqual({
      content: [{ type: "text", text: "Wrote Two Spellings.md" }],
    })
    expect(await readFile(fullPath, "utf8")).toBe("---\nTags:\n  - rules\n  - new\n---\nNew body\n")
  })

  it("refuses tags for a template that spells the key two ways, and the step it names lets the call through", async () => {
    await plantNote(
      "Two Spellings Template.md",
      "---\nTags: [rules]\ntags: [stray]\n---\n# Rules\n",
    )
    const newNotePath = join(serverVaultPath, "From Two Spellings.md")
    onTestFinished(() => rm(newNotePath, { force: true }))
    const newNote = {
      path: "From Two Spellings.md",
      template: "Two Spellings Template.md",
      body: "",
    }

    const refused = await callTool({
      client,
      name: "vault_write_note",
      args: { ...newNote, properties: { tags: ["new"] } },
    })

    expect(refused).toEqual(toolErrorResult(TWO_SPELLINGS_ERROR))

    const repaired = await callTool({
      client,
      name: "vault_write_note",
      args: { ...newNote, properties: { Tags: ["new"], tags: null } },
    })

    expect(repaired).toEqual({
      content: [{ type: "text", text: "Wrote From Two Spellings.md" }],
    })
    expect(await readFile(newNotePath, "utf8")).toBe("---\nTags:\n  - new\n---\n# Rules\n")
  })

  /** The refusal of a write that would leave a single-value block at the top of a note. */
  const SINGLE_VALUE_OPENING_BLOCK_MESSAGE =
    "the note would open with a properties block the server cannot keep: properties block holds a single value, not key-value pairs (a --- line at the top and a later --- line make a properties block), so rewriting the note would delete it"
  const SINGLE_VALUE_OPENING_BLOCK_ERROR = `[Error]: ${SINGLE_VALUE_OPENING_BLOCK_MESSAGE}. ${OPENING_BLOCK_STEP}`

  it("refuses removing every property with replace: true when the body opens with --- lines", async () => {
    const original = "---\nold: 1\n---\n---\nJust a paragraph.\n---\nBody line\n"
    const fullPath = await plantNote("Stacked Blocks.md", original)

    const result = await callTool({
      client,
      name: "vault_update_properties",
      args: { path: "Stacked Blocks.md", properties: {}, replace: true },
    })

    expect(result).toEqual(toolErrorResult(SINGLE_VALUE_OPENING_BLOCK_ERROR))
    expect(await readFile(fullPath, "utf8")).toBe(original)
  })

  // The file has no properties block as written; the save drops one of its
  // two BOMs, so its opening lines would become a block the server cannot keep
  it("refuses a vault_update_memory write that would open the file with a properties block", async () => {
    const original =
      "\uFEFF\uFEFF---\ntitle: [unclosed\n---\n## Notes (newest first)\n- **2026-05-05**: kept entry\n"
    const fullPath = await plantNote("About Me/Two BOMs.md", original)

    const result = await callTool({
      client,
      name: "vault_update_memory",
      args: {
        file: "Two BOMs",
        section: "Notes (newest first)",
        entry: "new entry",
        options: { date: "2026-05-06" },
      },
    })

    expect(result).toEqual(
      toolErrorResult(
        `[Error]: memory file "About Me/Two BOMs.md": ${UNCLOSED_OPENING_BLOCK_MESSAGE}. ${OPENING_BLOCK_STEP}`,
      ),
    )
    expect(await readFile(fullPath, "utf8")).toBe(original)
  })

  // The note has no properties block as written; the save drops one of its two
  // BOMs, so its opening lines would become a block the server cannot keep
  it("refuses a vault_create_task write that would open the note with --- lines", async () => {
    const original = "\uFEFF\uFEFF---\nJust a paragraph.\n---\n- [ ] Kept task\n"
    const fullPath = await plantNote("Two BOM Tasks.md", original)

    const result = await callTool({
      client,
      name: "vault_create_task",
      args: { path: "Two BOM Tasks.md", description: "New task", block_id: "new-task" },
    })

    expect(result).toEqual(toolErrorResult(SINGLE_VALUE_OPENING_BLOCK_ERROR))
    expect(await readFile(fullPath, "utf8")).toBe(original)
  })

  it("refuses a vault_update_task delete that would open the note with --- lines", async () => {
    const original = "- [ ] Gone 🏁 delete ^gone\n---\nJust a paragraph.\n---\nBody line\n"
    const fullPath = await plantNote("Task Above Rule.md", original)

    const result = await callTool({
      client,
      name: "vault_update_task",
      args: { path: "Task Above Rule.md", block_id: "gone", status: "done" },
    })

    expect(result).toEqual(toolErrorResult(SINGLE_VALUE_OPENING_BLOCK_ERROR))
    expect(await readFile(fullPath, "utf8")).toBe(original)
  })

  it("refuses a vault_read_note properties_only read of invalid YAML with the repair steps", async () => {
    await plantNote("Broken Properties.md", UNCLOSED_BLOCK_NOTE)

    const result = await callTool({
      client,
      name: "vault_read_note",
      args: { path: "Broken Properties.md", properties_only: true },
    })

    expect(result).toEqual(
      toolErrorResult(`[Error]: ${UNCLOSED_BLOCK_MESSAGE}. ${CARRY_TEXT_REPAIR_STEPS}`),
    )
  })

  it("aborts a vault_move_note whose backlink source would open with --- lines once saved", async () => {
    const targetContent = "Target body\n"
    const sourceContent = "\uFEFF\uFEFF---\nJust a paragraph.\n---\nSee [[Contract Target]]\n"
    const targetPath = await plantNote("Contract Target.md", targetContent)
    const sourcePath = await plantNote("Contract Two BOMs.md", sourceContent)
    const destinationPath = join(serverVaultPath, "Moved Contract Target.md")
    onTestFinished(() => rm(destinationPath, { force: true }))

    const result = await callTool({
      client,
      name: "vault_move_note",
      args: { old_path: "Contract Target.md", new_path: "Moved Contract Target.md" },
    })

    expect(result).toEqual(
      toolErrorResult(
        `[Error]: move aborted: could not rewrite backlink source "Contract Two BOMs.md": ${SINGLE_VALUE_OPENING_BLOCK_MESSAGE}. Nothing was written. ${OPENING_BLOCK_STEP}`,
      ),
    )
    expect({
      target: await readFile(targetPath, "utf8"),
      source: await readFile(sourcePath, "utf8"),
    }).toEqual({ target: targetContent, source: sourceContent })
    await expect(readFile(destinationPath, "utf8")).rejects.toThrow("ENOENT")
  })
})

// ── Writes inside a code block ───────────────────────────────

describe("writes that would be inside a code block", () => {
  it("vault_update_memory below a code block that is not closed", async () => {
    const original = "## Notes (newest first)\n- **2026-05-05**: kept entry\n```\ncode\n"
    const fullPath = await plantNote("About Me/Open Block.md", original)

    const result = await callTool({
      client,
      name: "vault_update_memory",
      args: {
        file: "Open Block",
        section: "Notes",
        entry: "new entry",
        options: { date: "2026-05-06", position: "bottom" },
      },
    })

    expect(result).toEqual(
      toolErrorResult(
        '[Error]: entry not added: in "About Me/Open Block.md" it would be inside a code block that is not closed above it',
      ),
    )
    expect(await readFile(fullPath, "utf8")).toBe(original)
  })

  it.each([
    {
      name: "vault_create_task",
      args: { description: "New task", block_id: "new-task", heading: "Active" },
      refusedTask: "the task",
    },
    {
      name: "vault_update_task",
      args: { block_id: "holds-block", add_subtasks: ["Stage 1"] },
      refusedTask: "a subtask",
    },
  ])("$name below a code block that is not closed", async ({ name, args, refusedTask }) => {
    const original = "## Active\n- [ ] Kept task ^holds-block\n  ```\n  code\n"
    const fullPath = await plantNote("Open Block Tasks.md", original)

    const result = await callTool({
      client,
      name,
      args: { path: "Open Block Tasks.md", ...args },
    })

    expect(result).toEqual(
      toolErrorResult(
        `[Error]: nothing was written: ${refusedTask} would be inside a code block that is not closed above it`,
      ),
    )
    expect(await readFile(fullPath, "utf8")).toBe(original)
  })
})

// ── What ends a section below an edit ────────────────────────

describe("a section edit that leaves a code block open", () => {
  it.each([
    {
      label: "a later heading",
      original: "## Log\nold\n\n## Next\nkeep\n",
      lostEnd: 'the heading "## Next"',
    },
    {
      label: "the comment that ends the note",
      original: "## Log\nold\n\n%% private %%\n",
      lostEnd: "the comment that ends the note",
    },
  ])("vault_patch_note above $label", async ({ original, lostEnd }) => {
    const fullPath = await plantNote("Open Block Section.md", original)

    const result = await callTool({
      client,
      name: "vault_patch_note",
      args: {
        path: "Open Block Section.md",
        operation: "replace",
        heading: "Log",
        content: "```sh\nnpm ci\n",
      },
    })

    expect(result).toEqual(
      toolErrorResult(
        `[Error]: nothing was written: with this content, ${lostEnd} would no longer be read as one. In the content, close every code block, %% comment and properties block (a --- line at the top of the note opens one, and the next --- line closes it), move a code fence that shares a line with a list marker onto the line below it, and put a longer fence around a code block that contains a fence line. If the content already does this, or the result named above is intended, make the same edit with vault_insert_at_anchor or vault_replace_in_note.`,
      ),
    )
    expect(await readFile(fullPath, "utf8")).toBe(original)
  })
})

// ── Heading not found ────────────────────────────────────────

describe("heading not found", () => {
  it("vault_read_note with a nonexistent heading", async () => {
    const result = await callTool({
      client,
      name: "vault_read_note",
      args: { path: "Projects/alpha.md", heading: "Nonexistent Section" },
    })
    expectToolError(result, 'heading not found: "Nonexistent Section"')
  })

  it("vault_patch_note replace with a nonexistent heading", async () => {
    const result = await callTool({
      client,
      name: "vault_patch_note",
      args: {
        path: "Projects/alpha.md",
        operation: "replace",
        heading: "No Such Heading",
        content: "replaced content",
      },
    })
    expectToolError(result, 'heading not found: "No Such Heading"')
  })

  describe("in a note with 40 headings", () => {
    const laneNames = Array.from({ length: 40 }, (_, index) => `Lane ${index + 1}`)
    const firstThirtyLaneNames = laneNames.slice(0, 30)

    /** Writes a note of 40 H2 headings, the first holding one task, and
     *  removes it when the test ends. */
    const writeLongNote = async (notePath: string): Promise<void> => {
      const content = laneNames
        .map((laneName, index) => {
          return index === 0
            ? `## ${laneName}\n\n- [ ] Probe task ^probe-task\n`
            : `## ${laneName}\n`
        })
        .join("\n")
      const fullPath = join(serverVaultPath, notePath)
      await writeFile(fullPath, content)
      onTestFinished(async () => {
        await rm(fullPath, { force: true })
      })
    }

    it("vault_read_note lists the first 30 headings and the total", async () => {
      await writeLongNote("long-headings-read.md")

      const result = await callTool({
        client,
        name: "vault_read_note",
        args: { path: "long-headings-read.md", heading: "Missing" },
      })

      const listedHeadings = firstThirtyLaneNames.map((laneName) => `## ${laneName}`).join(", ")
      expect(result).toEqual({
        content: [
          {
            type: "text",
            text: `[Error]: heading not found: "Missing". Available headings (first 30 of 40): ${listedHeadings}`,
          },
        ],
        isError: true,
      })
    })

    it("vault_create_task lists the first 30 headings and the total", async () => {
      await writeLongNote("long-headings-create.md")

      const result = await callTool({
        client,
        name: "vault_create_task",
        args: {
          path: "long-headings-create.md",
          description: "New task",
          block_id: "new-probe-task",
          heading: "Missing",
        },
      })

      expect(result).toEqual({
        content: [
          {
            type: "text",
            text: `[Error]: heading "Missing" not found; available (first 30 of 40): ${firstThirtyLaneNames.join(", ")}`,
          },
        ],
        isError: true,
      })
    })

    it("vault_update_task lists the first 30 headings and the total", async () => {
      await writeLongNote("long-headings-update.md")

      const result = await callTool({
        client,
        name: "vault_update_task",
        args: { path: "long-headings-update.md", block_id: "probe-task", heading: "Missing" },
      })

      expect(result).toEqual({
        content: [
          {
            type: "text",
            text: `[Error]: heading "Missing" not found; available (first 30 of 40): ${firstThirtyLaneNames.join(", ")}`,
          },
        ],
        isError: true,
      })
    })
  })
})

// ── Ambiguous heading ────────────────────────────────────────

describe("ambiguous heading", () => {
  it("vault_read_note with a heading that matches multiple sections", async () => {
    const result = await callTool({
      client,
      name: "vault_read_note",
      args: { path: "Ambiguous Headings.md", heading: "Details" },
    })
    expectToolError(result, 'ambiguous heading: "Details"')
  })

  it("vault_patch_note with an ambiguous heading", async () => {
    const result = await callTool({
      client,
      name: "vault_patch_note",
      args: {
        path: "Ambiguous Headings.md",
        operation: "append",
        heading: "Details",
        content: "which one?",
      },
    })
    expectToolError(result, 'ambiguous heading: "Details"')
  })
})

// ── Text not found ───────────────────────────────────────────

describe("text not found", () => {
  it("vault_replace_in_note with text that does not appear in the note", async () => {
    const result = await callTool({
      client,
      name: "vault_replace_in_note",
      args: {
        path: "Projects/alpha.md",
        old_text: "this text does not exist in the note",
        new_text: "replacement",
      },
    })
    expectToolError(
      result,
      'text not found in "Projects/alpha.md": "this text does not exist in the note"',
    )
  })
})

// ── Anchor not found / ambiguous ─────────────────────────────

describe("anchor errors", () => {
  it("vault_delete_span with a nonexistent anchor", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_span",
      args: {
        path: "Projects/alpha.md",
        start_anchor: "this anchor does not exist anywhere in the file",
      },
    })
    expectToolError(
      result,
      'start anchor not found in "Projects/alpha.md": "this anchor does not exist anywhere in the file"',
    )
  })

  it("vault_replace_span with a nonexistent anchor", async () => {
    const result = await callTool({
      client,
      name: "vault_replace_span",
      args: {
        path: "Projects/alpha.md",
        start_anchor: "this anchor does not exist anywhere in the file",
        content: "replacement content",
      },
    })
    expectToolError(
      result,
      'start anchor not found in "Projects/alpha.md": "this anchor does not exist anywhere in the file"',
    )
  })

  it("vault_insert_at_anchor with a nonexistent anchor", async () => {
    const result = await callTool({
      client,
      name: "vault_insert_at_anchor",
      args: {
        path: "Projects/alpha.md",
        anchor: "this anchor does not exist anywhere in the file",
        position: "after",
        content: "inserted content",
      },
    })
    expectToolError(
      result,
      'anchor not found in "Projects/alpha.md": "this anchor does not exist anywhere in the file"',
    )
  })

  it("vault_delete_span with an end anchor that no line at or after the start holds", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_span",
      args: {
        path: "Projects/alpha.md",
        start_anchor: "First task for Alpha",
        end_anchor: "This is a test project",
      },
    })
    expectToolError(
      result,
      'end anchor not found in "Projects/alpha.md" at or after the start anchor: "This is a test project"',
    )
  })

  /** A note whose two TODO lines make a short anchor match twice. */
  const plantAmbiguousAnchorNote = async (noteName: string): Promise<void> => {
    const fullPath = join(serverVaultPath, noteName)
    await writeFile(fullPath, "Intro line\n- TODO first\n- TODO second\n- keep\n")
    onTestFinished(() => rm(fullPath, { force: true }))
  }

  it("vault_delete_span with a start anchor that matches two lines", async () => {
    await plantAmbiguousAnchorNote("Ambiguous Start.md")

    const result = await callTool({
      client,
      name: "vault_delete_span",
      args: { path: "Ambiguous Start.md", start_anchor: "TODO" },
    })
    expectToolError(
      result,
      'ambiguous start anchor in "Ambiguous Start.md": "TODO" matches 2 lines',
    )
  })

  it("vault_replace_span with an end anchor that matches two lines after the start", async () => {
    await plantAmbiguousAnchorNote("Ambiguous End.md")

    const result = await callTool({
      client,
      name: "vault_replace_span",
      args: {
        path: "Ambiguous End.md",
        start_anchor: "Intro line",
        end_anchor: "TODO",
        content: "replacement",
      },
    })
    expectToolError(
      result,
      'ambiguous end anchor in "Ambiguous End.md": "TODO" matches 2 lines at or after the start anchor',
    )
  })
})

// ── Memory errors ────────────────────────────────────────────

describe("memory errors", () => {
  it("vault_get_memory with a nonexistent file", async () => {
    const result = await callTool({
      client,
      name: "vault_get_memory",
      args: { file: "Nonexistent" },
    })
    expectToolError(result, 'memory file not found: "About Me/Nonexistent.md"')
  })

  it("vault_get_memory with a nonexistent section", async () => {
    const result = await callTool({
      client,
      name: "vault_get_memory",
      args: { file: "Preferences", section: "No Such Section" },
    })
    expectToolError(result, 'section not found: "No Such Section" in About Me/Preferences.md')
  })

  it("vault_get_memory with section but no file", async () => {
    const result = await callTool({
      client,
      name: "vault_get_memory",
      args: { section: "Editor settings" },
    })
    expectToolError(result, "section requires a file")
  })

  it("vault_get_memory on_or_after without file", async () => {
    const result = await callTool({
      client,
      name: "vault_get_memory",
      args: { on_or_after: "2026-01-01" },
    })
    expectToolError(result, "on_or_after requires a file")
  })

  it("vault_get_memory on_or_after with section but no file", async () => {
    const result = await callTool({
      client,
      name: "vault_get_memory",
      args: { section: "Editor settings", on_or_after: "2026-01-01" },
    })
    expectToolError(result, "on_or_after requires a file")
  })

  it("vault_get_memory on_or_after with invalid date", async () => {
    const result = await callTool({
      client,
      name: "vault_get_memory",
      args: {
        file: "Preferences",
        section: "Editor settings",
        on_or_after: "not-a-date",
      },
    })
    expectToolError(result, "date must be a real ISO calendar date")
  })

  it("vault_update_memory rejects multi-line entries", async () => {
    const result = await callTool({
      client,
      name: "vault_update_memory",
      args: {
        file: "Preferences",
        section: "Editor settings",
        entry: "line one\nline two",
      },
    })
    expectToolError(result, "entry must be a single line")
  })

  it("vault_update_memory rejects a multi-line section name", async () => {
    const result = await callTool({
      client,
      name: "vault_update_memory",
      args: {
        file: "Preferences",
        section: "Editor\nsettings",
        entry: "Use two-space indentation",
      },
    })
    expectToolError(result, "section must be a single line")
  })

  it("vault_update_memory refuses a section name that is a near miss of an existing heading", async () => {
    const result = await callTool({
      client,
      name: "vault_update_memory",
      args: {
        file: "Preferences",
        section: "Editor setings",
        entry: "Use two-space indentation",
      },
    })
    expectToolError(
      result,
      'section not created: "Editor setings" is nearly identical to existing section "Editor settings (newest first)"',
    )
  })

  it("vault_delete_memory with a nonexistent section", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_memory",
      args: {
        file: "Preferences",
        section: "Missing Section",
        date: "2026-01-01",
        entry: "anything",
      },
    })
    expectToolError(result, 'section not found: "Missing Section" in About Me/Preferences.md')
  })

  it("vault_delete_memory with a nonexistent file", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_memory",
      args: {
        file: "Nonexistent",
        section: "Editor settings",
        date: "2026-01-01",
        entry: "anything",
      },
    })
    expectToolError(result, 'memory file not found: "About Me/Nonexistent.md"')
  })

  it("vault_get_memory with a folder in the file name", async () => {
    const result = await callTool({
      client,
      name: "vault_get_memory",
      args: { file: "Nested/Preferences" },
    })
    expectToolError(
      result,
      'memory file must be a bare name without path separators: "Nested/Preferences"',
    )
  })

  it("vault_update_memory with a folder in the file name", async () => {
    const result = await callTool({
      client,
      name: "vault_update_memory",
      args: { file: "Nested/Preferences", section: "Editor settings", entry: "never written" },
    })
    expectToolError(
      result,
      'memory file must be a bare name without path separators: "Nested/Preferences"',
    )
  })

  it("vault_update_memory with a control character in the entry", async () => {
    const result = await callTool({
      client,
      name: "vault_update_memory",
      args: { file: "Preferences", section: "Editor settings", entry: "bell\u0007inside" },
    })
    expectToolError(result, "entry contains a control character (U+0007 at position 4)")
  })

  it("vault_update_memory with a control character in the section", async () => {
    const result = await callTool({
      client,
      name: "vault_update_memory",
      args: { file: "Preferences", section: "Editor\u0007settings", entry: "never written" },
    })
    expectToolError(result, "section contains a control character (U+0007 at position 6)")
  })

  it("vault_delete_memory with a folder in the file name", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_memory",
      args: {
        file: "Nested/Preferences",
        section: "Editor settings",
        date: "2026-01-01",
        entry: "anything",
      },
    })
    expectToolError(
      result,
      'memory file must be a bare name without path separators: "Nested/Preferences"',
    )
  })

  it.each([
    { name: "vault_get_memory", args: {} },
    { name: "vault_update_memory", args: { section: "Editor settings", entry: "never written" } },
    {
      name: "vault_delete_memory",
      args: { section: "Editor settings", date: "2026-01-01", entry: "anything" },
    },
  ])("$name with .md in the file name", async ({ name, args }) => {
    const result = await callTool({ client, name, args: { file: "Preferences.md", ...args } })
    expectToolError(result, 'memory file must be named without .md: "Preferences.md"')
  })

  it("vault_delete_memory with no entry matching the date and text", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_memory",
      args: {
        file: "Preferences",
        section: "Editor settings",
        date: "2026-01-12",
        entry: "Prefers light mode",
      },
    })
    expectToolError(
      result,
      '[Error]: no entry matching (2026-01-12, "Prefers light mode") under ## Editor settings (newest first) in About Me/Preferences.md',
    )
  })

  const plantMemoryFile = async (fileName: string, entries: string): Promise<string> => {
    const memoryFile = join(serverVaultPath, "About Me", `${fileName}.md`)
    const content = `---\ntitle: ${fileName}\n---\n\n# ${fileName}\n\n## Notes (newest first)\n\n${entries}`
    await writeFile(memoryFile, content)
    onTestFinished(() => rm(memoryFile, { force: true }))
    return content
  }

  it("vault_delete_memory with two identical entries", async () => {
    await plantMemoryFile(
      "Duplicates",
      "- **2026-01-01**: same text\n- **2026-01-01**: same text\n",
    )

    const result = await callTool({
      client,
      name: "vault_delete_memory",
      args: { file: "Duplicates", section: "Notes", date: "2026-01-01", entry: "same text" },
    })
    expectToolError(
      result,
      '[Error]: ambiguous: 2 entries match (2026-01-01, "same text") under ## Notes (newest first) in About Me/Duplicates.md',
    )
  })

  it("vault_delete_memory of an entry that is most of the file", async () => {
    const bulkEntry = "x".repeat(1400)
    const plantedContent = await plantMemoryFile("Bulk", `- **2026-01-01**: ${bulkEntry}\n`)

    const result = await callTool({
      client,
      name: "vault_delete_memory",
      args: { file: "Bulk", section: "Notes", date: "2026-01-01", entry: bulkEntry },
    })
    expectToolError(
      result,
      "[Error]: refusing memory write: deleting memory entry would shrink content from",
    )
    await expect(readFile(join(serverVaultPath, "About Me", "Bulk.md"), "utf8")).resolves.toBe(
      plantedContent,
    )
  })

  it("vault_delete_memory of an entry whose comment holds another entry", async () => {
    const plantedContent = await plantMemoryFile(
      "Hidden",
      "- **2026-01-02**: newer\n%%\n- **2026-01-01**: hidden\n%%\n- **2025-12-31**: older\n",
    )

    const result = await callTool({
      client,
      name: "vault_delete_memory",
      args: { file: "Hidden", section: "Notes", date: "2026-01-02", entry: "newer" },
    })
    expect(result).toEqual(
      toolErrorResult(
        "[Error]: nothing was deleted: code or a comment in the entry holds another entry or section, at line 3 of the entry",
      ),
    )
    await expect(readFile(join(serverVaultPath, "About Me", "Hidden.md"), "utf8")).resolves.toBe(
      plantedContent,
    )
  })

  const plantHeadingWithoutSuffix = async (fileName: string): Promise<void> => {
    const memoryFile = join(serverVaultPath, "About Me", `${fileName}.md`)
    await writeFile(memoryFile, `# ${fileName}\n\n## Tax\n- **2026-01-01**: Hand-written\n`)
    onTestFinished(() => rm(memoryFile, { force: true }))
  }

  it("vault_get_memory names a section heading that lacks the suffix", async () => {
    await plantHeadingWithoutSuffix("Unsuffixed read")

    const result = await callTool({
      client,
      name: "vault_get_memory",
      args: { file: "Unsuffixed read", section: "Tax" },
    })
    expectToolError(
      result,
      '[Error]: section not found: "Tax" in About Me/Unsuffixed read.md. The heading "Tax" has no "(newest first)" suffix',
    )
  })

  it("vault_delete_memory names a section heading that lacks the suffix", async () => {
    await plantHeadingWithoutSuffix("Unsuffixed delete")

    const result = await callTool({
      client,
      name: "vault_delete_memory",
      args: {
        file: "Unsuffixed delete",
        section: "Tax",
        date: "2026-01-01",
        entry: "Hand-written",
      },
    })
    expectToolError(
      result,
      '[Error]: section not found: "Tax" in About Me/Unsuffixed delete.md. The heading "Tax" has no "(newest first)" suffix',
    )
  })

  it("vault_update_memory names a section heading that lacks the suffix", async () => {
    await plantHeadingWithoutSuffix("Unsuffixed update")

    const result = await callTool({
      client,
      name: "vault_update_memory",
      args: { file: "Unsuffixed update", section: "Tax", entry: "never written" },
    })
    expectToolError(
      result,
      '[Error]: section not created: "Tax" names an existing section. The heading "Tax" has no "(newest first)" suffix',
    )
  })

  it("vault_update_memory when a folder sits at the memory file's path", async () => {
    const folderAtFilePath = join(serverVaultPath, "About Me", "Folderish.md")
    await mkdir(folderAtFilePath)
    onTestFinished(() => rm(folderAtFilePath, { recursive: true, force: true }))

    const result = await callTool({
      client,
      name: "vault_update_memory",
      args: { file: "Folderish", section: "Notes", entry: "never written" },
    })
    expectToolError(
      result,
      '[Error]: cannot write memory file "About Me/Folderish.md": that path is not a file',
    )
  })

  it("vault_delete_memory with a date that is not YYYY-MM-DD", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_memory",
      args: {
        file: "Preferences",
        section: "Editor settings",
        date: "2026-1-1",
        entry: "anything",
      },
    })
    expectToolError(result, "date must be YYYY-MM-DD (e.g. 2026-07-02)")
  })
})

// ── Parameter combinations ───────────────────────────────────

describe("parameter combinations", () => {
  it("vault_read_note with heading_level but no heading", async () => {
    const result = await callTool({
      client,
      name: "vault_read_note",
      args: { path: "Projects/alpha.md", heading_level: 2 },
    })
    expectToolError(result, "heading_level requires a heading")
  })

  it("vault_read_note with heading_depth but no outline", async () => {
    const result = await callTool({
      client,
      name: "vault_read_note",
      args: { path: "Projects/alpha.md", heading_depth: 2 },
    })
    expectToolError(result, "heading_depth and heading_prefix require outline")
  })

  it("vault_read_note with a whitespace-only heading", async () => {
    const result = await callTool({
      client,
      name: "vault_read_note",
      args: { path: "Projects/alpha.md", heading: "   " },
    })
    expectToolError(result, "heading cannot be empty")
  })

  it("vault_patch_note with a whitespace-only heading", async () => {
    const result = await callTool({
      client,
      name: "vault_patch_note",
      args: { path: "Projects/alpha.md", operation: "append", heading: "   ", content: "refused" },
    })
    expectToolError(result, "heading cannot be empty")
  })

  it("vault_get_daily_note with a date not in YYYY-MM-DD form", async () => {
    const result = await callTool({
      client,
      name: "vault_get_daily_note",
      args: { date: "not-a-date" },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: '[Error]: invalid date "not-a-date" — use YYYY-MM-DD format (e.g. "2026-05-13")',
        },
      ],
      isError: true,
    })
  })

  it("vault_get_daily_note with a date the calendar lacks", async () => {
    const result = await callTool({
      client,
      name: "vault_get_daily_note",
      args: { date: "2026-02-30" },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: '[Error]: "2026-02-30" is not a calendar date. Pass a real date in YYYY-MM-DD format.',
        },
      ],
      isError: true,
    })
  })

  it("vault_move_note onto its own path", async () => {
    const result = await callTool({
      client,
      name: "vault_move_note",
      args: { old_path: "Projects/alpha.md", new_path: "Projects/alpha.md" },
    })
    expectToolError(result, "source and destination are the same path")
  })
})

// ── Concurrent writes ────────────────────────────────────────

describe("concurrent write in progress", () => {
  // The tests share one server, because a refused write changes nothing and so
  // cannot affect another test.
  let lockedClient: Client
  let lockedVaultPath: string
  let stopLockedServer: (() => Promise<void>) | undefined

  beforeAll(async () => {
    const preloadUrl = new URL("./helpers/hold-write-locks.ts", import.meta.url)
    const port = await freePort()
    const server = await startServer(port, {
      // tsx comes first, because without it the preload cannot import
      // file-write-lock.ts. The server loads that same module, and the locks
      // live in its memory, so the server sees the ones the preload took.
      NODE_OPTIONS: `--import=tsx --import=${preloadUrl.href}`,
    })
    stopLockedServer = server.cleanup
    lockedVaultPath = server.vaultPath
    lockedClient = await createTestClient(port)
  }, 30_000)

  afterAll(async () => {
    try {
      if (lockedClient) await lockedClient.close()
    } finally {
      if (stopLockedServer) await stopLockedServer()
    }
  })

  // These are the two paths that hold-write-locks.ts keeps locked.
  const lockedNote = "Projects/alpha.md"
  const lockedFile = "test-data.txt"

  // Without the lock, each of these calls but the restore would succeed on the
  // fixture vault, so the lock is the only reason for its refusal. The restore
  // names an operation the server never recorded, and takes its lock before it
  // looks the operation up.
  const refusedWrites: { toolName: string; args: Record<string, unknown> }[] = [
    {
      toolName: "vault_write_note",
      args: { path: lockedNote, body: "# Replaced", overwrite: true },
    },
    {
      toolName: "vault_patch_note",
      args: { path: lockedNote, operation: "append", heading: "Notes", content: "More." },
    },
    {
      toolName: "vault_replace_in_note",
      args: { path: lockedNote, old_text: "Some notes", new_text: "Other notes" },
    },
    {
      toolName: "vault_replace_span",
      args: { path: lockedNote, start_anchor: "Some notes", content: "Other notes." },
    },
    {
      toolName: "vault_restore_version",
      args: { path: lockedNote, operation_id: "never-recorded" },
    },
    {
      toolName: "vault_insert_at_anchor",
      args: { path: lockedNote, anchor: "Some notes", position: "after", content: "More." },
    },
    {
      toolName: "vault_delete_span",
      args: { path: lockedNote, start_anchor: "Some notes" },
    },
    {
      toolName: "vault_update_properties",
      args: { path: lockedNote, properties: { status: "paused" } },
    },
    { toolName: "vault_rename_tag", args: { from: "active", to: "renamed" } },
    { toolName: "vault_delete_note", args: { path: lockedNote } },
    {
      toolName: "vault_move_note",
      args: { old_path: lockedNote, new_path: "Projects/alpha-moved.md" },
    },
    {
      toolName: "vault_create_task",
      args: {
        path: lockedNote,
        description: "Third task",
        block_id: "alpha-task-3",
        heading: "Tasks",
      },
    },
    {
      toolName: "vault_update_task",
      args: { path: lockedNote, block_id: "alpha-task-1", status: "done" },
    },
    {
      toolName: "vault_write_file",
      args: { path: lockedFile, content: "Replaced.", overwrite: true },
    },
    { toolName: "vault_delete_file", args: { path: lockedFile } },
    {
      toolName: "vault_move_file",
      args: { old_path: lockedFile, new_path: "test-data-moved.txt" },
    },
  ]

  it.each(refusedWrites)(
    "$toolName refuses a path another write holds",
    async ({ toolName, args }) => {
      const result = await callTool({ client: lockedClient, name: toolName, args })
      expect(result).toEqual({
        content: [{ type: "text", text: "[Error]: concurrent write in progress" }],
        isError: true,
      })
    },
  )

  it("vault_undo_operation refuses a move back that has to update a note another write holds", async () => {
    const callLockedTool = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const result = await callTool({ client: lockedClient, name, args })

      if (result.isError) throw new Error(textContent(result))
      return textContent(result)
    }
    await callLockedTool("vault_write_note", { path: "undo-locked.md", body: "Body." })
    const { operation_id: moveId } = z.object({ operation_id: z.string() }).parse(
      JSON.parse(
        await callLockedTool("vault_move_note", {
          old_path: "undo-locked.md",
          new_path: "undo-locked-moved.md",
        }),
      ),
    )
    const lockedNotePath = join(lockedVaultPath, lockedNote)
    const lockedNoteText = await readFile(lockedNotePath, "utf8")
    await writeFile(lockedNotePath, `${lockedNoteText}\n[[undo-locked-moved]]\n`)
    onTestFinished(() => writeFile(lockedNotePath, lockedNoteText))

    const result = await callTool({
      client: lockedClient,
      name: "vault_undo_operation",
      args: { operation_id: moveId },
    })

    expect(result).toEqual(toolErrorResult("[Error]: concurrent write in progress"))
  })

  // replace: true saves through a different function than the merge tested
  // above, and that function takes its own lock.
  it("vault_update_properties with replace: true refuses a path another write holds", async () => {
    const result = await callTool({
      client: lockedClient,
      name: "vault_update_properties",
      args: { path: lockedNote, properties: { status: "paused" }, replace: true },
    })
    expect(result).toEqual({
      content: [{ type: "text", text: "[Error]: concurrent write in progress" }],
      isError: true,
    })
  })

  it("the tools tested above are exactly those whose description lists the concurrent-write error", async () => {
    const errorLabel = "concurrent write in progress"
    const { tools } = await lockedClient.listTools()
    const toolsListingTheError = tools.filter((tool) => {
      return tool.description?.includes(errorLabel)
    })
    expect(toolsListingTheError.map((tool) => tool.name).toSorted()).toEqual(
      [...refusedWrites.map(({ toolName }) => toolName), "vault_undo_operation"].toSorted(),
    )
  })
})

// ── Move aborts ──────────────────────────────────────────────

describe("move aborts", () => {
  const readProjectNote = (name: string): Promise<string> => {
    return readFile(join(serverVaultPath, "Projects", name), "utf8")
  }

  it("vault_move_note onto an existing note", async () => {
    const sourceBefore = await readProjectNote("beta.md")

    const result = await callTool({
      client,
      name: "vault_move_note",
      args: { old_path: "Projects/beta.md", new_path: "Projects/alpha.md" },
    })
    expectToolError(result, '[Error]: destination exists: "Projects/alpha.md"')
    await expect(readProjectNote("beta.md")).resolves.toBe(sourceBefore)
  })

  it.skipIf(runsAsRoot)(
    "vault_move_note whose backlink source it cannot read aborts before writing",
    async () => {
      const sourceBefore = await readProjectNote("alpha.md")
      const linkingNote = join(serverVaultPath, "Projects", "beta.md")
      await chmod(linkingNote, 0o000)
      onTestFinished(() => chmod(linkingNote, 0o644))

      const result = await callTool({
        client,
        name: "vault_move_note",
        args: { old_path: "Projects/alpha.md", new_path: "Projects/alpha-moved.md" },
      })
      expectToolError(
        result,
        '[Error]: move aborted: could not read backlink source "Projects/beta.md". Nothing was written.',
      )
      await expect(readProjectNote("alpha.md")).resolves.toBe(sourceBefore)
    },
  )

  it.skipIf(runsAsRoot)(
    "vault_move_note into a folder it cannot write to aborts before writing",
    async () => {
      const sourceBefore = await readProjectNote("alpha.md")
      const lockedFolder = join(serverVaultPath, "Locked")
      await mkdir(lockedFolder, { mode: 0o555 })
      onTestFinished(async () => {
        await chmod(lockedFolder, 0o755)
        await rm(lockedFolder, { recursive: true })
      })

      const result = await callTool({
        client,
        name: "vault_move_note",
        args: { old_path: "Projects/alpha.md", new_path: "Locked/alpha.md" },
      })
      expectToolError(
        result,
        '[Error]: move aborted: could not write to "Locked/alpha.md". Nothing was written.',
      )
      await expect(readProjectNote("alpha.md")).resolves.toBe(sourceBefore)
    },
  )
})

// ── Tag renames ──────────────────────────────────────────────

describe("vault_rename_tag refusals", () => {
  const renameTag = (args: Record<string, unknown>): Promise<CallToolResult> => {
    return callTool({ client, name: "vault_rename_tag", args })
  }

  it("a tag no note has", async () => {
    expect(await renameTag({ from: "renamegone", to: "renamed" })).toEqual(
      toolErrorResult('[Error]: no note has the tag "renamegone"'),
    )
  })

  it("a new name that is in use, unless merge is true", async () => {
    const notePath = await plantNote("rename-in-use.md", "#renameold #renameused/x\n")

    const refused = await renameTag({ from: "renameold", to: "renameused" })
    const textAfterRefusal = await readFile(notePath, "utf8")
    const merged = await renameTag({ from: "renameold", to: "renameused", merge: true })

    expect(refused).toEqual(
      toolErrorResult(
        '[Error]: new tag name "renameused" is already in use, and no other rename can take merged tags apart; nothing was written. Tags in use: #renameused/x',
      ),
    )
    expect(textAfterRefusal).toBe("#renameold #renameused/x\n")
    expect(JSON.parse(textContent(merged))).toEqual({
      operation_id: expect.stringMatching(UUID_PATTERN),
      notes_changed: 1,
      occurrences: 1,
      renamed_tags: [{ from: "renameold", to: "renameused" }],
      notes: ["rename-in-use.md"],
    })
    expect(await readFile(notePath, "utf8")).toBe("#renameused #renameused/x\n")
  })

  it("an old name that is no tag name", async () => {
    expect(await renameTag({ from: "two words", to: "renamed" })).toEqual(
      toolErrorResult(
        '[Error]: invalid tag name "two words": a tag name has no spaces, no punctuation but _ - and /, and at least one character that is not a digit',
      ),
    )
  })

  it("a new name that is no tag name", async () => {
    expect(await renameTag({ from: "renameold", to: "2026/" })).toEqual(
      toolErrorResult(
        '[Error]: invalid new tag name "2026/": a tag name has no spaces, no punctuation but _ - and /, at least one character that is not a digit, and text on both sides of each /',
      ),
    )
  })

  it("a new name with a control character", async () => {
    expect(await renameTag({ from: "renameold", to: "new\u0001name" })).toEqual(
      toolErrorResult(
        "[Error]: to contains a control character (U+0001 at position 3) — control characters other than tab, LF, and CR are not allowed",
      ),
    )
  })

  it("a new name nested under the old one", async () => {
    expect(await renameTag({ from: "renameold", to: "renameold/new" })).toEqual(
      toolErrorResult('[Error]: cannot move tag "renameold" inside itself: "renameold/new"'),
    )
  })

  it("a note whose tags cannot be edited safely, with nothing written", async () => {
    const editablePath = await plantNote("rename-editable.md", "#renametagged\n")
    await plantNote("rename-tagged.md", "---\ntags: !!seq [renametagged]\n---\n")

    expect(await renameTag({ from: "renametagged", to: "renamed" })).toEqual(
      toolErrorResult(
        '[Error]: tag rename aborted, nothing was written. Notes that could not be handled: "rename-tagged.md": properties block uses the YAML tag !!seq, which rewriting the note would drop',
      ),
    )
    expect(await readFile(editablePath, "utf8")).toBe("#renametagged\n")
  })

  it.skipIf(runsAsRoot)(
    "a note in a folder it cannot write to, with the rest written",
    async () => {
      const writablePath = await plantNote("rename-writable.md", "#renamehalf\n")
      const lockedFolder = join(serverVaultPath, "Rename Locked")
      await mkdir(lockedFolder)
      await writeFile(join(lockedFolder, "note.md"), "#renamehalf\n")
      await chmod(lockedFolder, 0o555)
      onTestFinished(async () => {
        await chmod(lockedFolder, 0o755)
        await rm(lockedFolder, { recursive: true })
      })

      expect(await renameTag({ from: "renamehalf", to: "renamed" })).toEqual(
        errorAfterChanges(
          '[Error]: tag rename incomplete: 1 of 2 notes were written. To finish, make the same call again with merge set to true. Notes that still have the old tag: "Rename Locked/note.md": it could not be written (EACCES).',
        ),
      )
      expect(await readFile(writablePath, "utf8")).toBe("#renamed\n")
    },
  )
})

// ── vault_move_file ──────────────────────────────────────────

describe("vault_move_file error contracts", () => {
  /** Writes a text file through the tool and removes it when the test ends. */
  const plantFile = async (path: string, content: string): Promise<void> => {
    onTestFinished(() => rm(join(serverVaultPath, path), { force: true }))
    const written = await callTool({ client, name: "vault_write_file", args: { path, content } })
    expect(written.isError).toBeUndefined()
  }

  const readVaultFile = (path: string): Promise<string> => {
    return readFile(join(serverVaultPath, path), "utf8")
  }

  it("refuses a source under a protected folder", async () => {
    const result = await callTool({
      client,
      name: "vault_move_file",
      args: { old_path: "About Me/avatar.png", new_path: "avatar.png" },
    })
    expect(result).toEqual(
      toolErrorResult('[Error]: cannot move protected path "About Me/avatar.png"'),
    )
  })

  it("refuses a destination under a protected folder and leaves the file in place", async () => {
    const fileBefore = await readVaultFile("test-data.txt")

    const result = await callTool({
      client,
      name: "vault_move_file",
      args: { old_path: "test-data.txt", new_path: "About Me/test-data.txt" },
    })

    expect(result).toEqual(
      toolErrorResult('[Error]: cannot move into protected path "About Me/test-data.txt"'),
    )
    await expect(readVaultFile("test-data.txt")).resolves.toBe(fileBefore)
  })

  it.each([
    { label: "old_path", args: { old_path: "ABSOLUTE", new_path: "Scratch/moved.txt" } },
    { label: "new_path", args: { old_path: "test-data.txt", new_path: "ABSOLUTE" } },
  ])("rejects an absolute container path as $label", async ({ args }) => {
    const absolutePath = `${serverVaultPath}/test-data.txt`
    const result = await callTool({
      client,
      name: "vault_move_file",
      args: {
        old_path: args.old_path === "ABSOLUTE" ? absolutePath : args.old_path,
        new_path: args.new_path === "ABSOLUTE" ? absolutePath : args.new_path,
      },
    })
    expect(result).toEqual(
      toolErrorResult(`[Error]: absolute path blocked: "${absolutePath}" must be vault-relative`),
    )
  })

  it("rejects path traversal on new_path", async () => {
    const result = await callTool({
      client,
      name: "vault_move_file",
      args: { old_path: "test-data.txt", new_path: "../escape.txt" },
    })
    expect(result).toEqual(
      toolErrorResult('[Error]: path traversal blocked: "../escape.txt" escapes vault root'),
    )
  })

  it("rejects a hidden new_path", async () => {
    const result = await callTool({
      client,
      name: "vault_move_file",
      args: { old_path: "test-data.txt", new_path: ".obsidian/test-data.txt" },
    })
    expect(result).toEqual(
      toolErrorResult(
        '[Error]: hidden path blocked: ".obsidian/test-data.txt" targets a hidden file or folder',
      ),
    )
  })

  it.each([
    { label: "as written", oldPath: "Projects/alpha.md", newPath: "Scratch/moved.txt" },
    {
      label: "with a trailing backslash",
      oldPath: "Projects/alpha.md\\",
      newPath: "Scratch/moved.txt",
    },
    { label: "in upper case", oldPath: "Projects/Alpha.MD", newPath: "Scratch/moved.txt" },
    { label: "as the destination", oldPath: "test-data.txt", newPath: "Scratch/moved.md" },
  ])("refuses a markdown note spelled $label, and moves nothing", async ({ oldPath, newPath }) => {
    const noteBefore = await readVaultFile("Projects/alpha.md")
    const quoted = newPath.endsWith(".md") ? newPath : oldPath

    const result = await callTool({
      client,
      name: "vault_move_file",
      args: { old_path: oldPath, new_path: newPath },
    })

    expect(result).toEqual(toolErrorResult(`[Error]: not a file: "${quoted}" is a markdown note`))
    await expect(readVaultFile("Projects/alpha.md")).resolves.toBe(noteBefore)
    await expect(readFile(join(serverVaultPath, newPath), "utf8")).rejects.toThrow("ENOENT")
  })

  it("refuses to carry a symlink with a relative target into another folder", async () => {
    const linkPath = join(serverVaultPath, "Scratch", "linked-data.txt")
    const destinationPath = join(serverVaultPath, "linked-data.txt")
    onTestFinished(() => rm(linkPath, { force: true }))
    onTestFinished(() => rm(destinationPath, { force: true }))
    await mkdir(join(serverVaultPath, "Scratch"), { recursive: true })
    await symlink("../test-data.txt", linkPath)

    const result = await callTool({
      client,
      name: "vault_move_file",
      args: { old_path: "Scratch/linked-data.txt", new_path: "linked-data.txt" },
    })

    expect(result).toEqual(
      toolErrorResult(
        '[Error]: cannot move symlinked file "Scratch/linked-data.txt" to another folder: its link target is relative to that folder; rename it in place, or ask the vault\'s owner to move it',
      ),
    )
    // lstat, because a carried link would dangle and a read would miss it.
    await expect(lstat(destinationPath)).rejects.toThrow("ENOENT")
    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true)
  })

  it("refuses a destination name FAT and exFAT drives would store as a note", async () => {
    const fileBefore = await readVaultFile("test-data.txt")

    const result = await callTool({
      client,
      name: "vault_move_file",
      args: { old_path: "test-data.txt", new_path: "Scratch/data.md." },
    })

    expect(result).toEqual(
      toolErrorResult(
        '[Error]: EINVAL: "Scratch/data.md." would be saved as a note on FAT and exFAT drives; name the file without .md',
      ),
    )
    await expect(readVaultFile("test-data.txt")).resolves.toBe(fileBefore)
  })

  it("refuses an existing destination and keeps both files", async () => {
    await plantFile("Scratch/first.txt", "first\n")
    await plantFile("Scratch/second.txt", "second\n")

    const result = await callTool({
      client,
      name: "vault_move_file",
      args: { old_path: "Scratch/first.txt", new_path: "Scratch/second.txt" },
    })

    expect(result).toEqual(toolErrorResult('[Error]: destination exists: "Scratch/second.txt"'))
    await expect(readVaultFile("Scratch/first.txt")).resolves.toBe("first\n")
    await expect(readVaultFile("Scratch/second.txt")).resolves.toBe("second\n")
  })

  it("refuses a move onto the same path", async () => {
    const result = await callTool({
      client,
      name: "vault_move_file",
      args: { old_path: "test-data.txt", new_path: "./test-data.txt" },
    })
    expect(result).toEqual(toolErrorResult("[Error]: source and destination are the same path"))
  })

  it("reports a missing source as a file not found", async () => {
    const result = await callTool({
      client,
      name: "vault_move_file",
      args: { old_path: "Scratch/missing.png", new_path: "Scratch/moved.png" },
    })
    expect(result).toEqual(toolErrorResult('[Error]: file not found: "Scratch/missing.png"'))
  })

  it.skipIf(runsAsRoot)("aborts before writing when a backlink source cannot be read", async () => {
    await plantFile("Scratch/linked.txt", "linked\n")
    const linkingNotePath = "Scratch/Links Linked.md"
    onTestFinished(async () => {
      await chmod(join(serverVaultPath, linkingNotePath), 0o644)
      await rm(join(serverVaultPath, linkingNotePath), { force: true })
    })
    await callTool({
      client,
      name: "vault_write_note",
      args: { path: linkingNotePath, body: "See [[linked.txt]].\n" },
    })
    // The move takes its backlink sources from the index, and the filesystem
    // scan skips a file it cannot read, so the note must be indexed before it
    // is made unreadable.
    await vi.waitFor(async () => {
      const outgoing = await callTool({
        client,
        name: "vault_get_outgoing_links",
        args: { path: linkingNotePath },
      })
      expect(textContent(outgoing)).toContain(
        '"path":"Scratch/linked.txt","title":null,"exists":true',
      )
    }, SERVER_LOG_WAIT)
    await chmod(join(serverVaultPath, linkingNotePath), 0o000)

    const result = await callTool({
      client,
      name: "vault_move_file",
      args: { old_path: "Scratch/linked.txt", new_path: "Scratch/moved.txt" },
    })

    expect(result).toEqual(
      toolErrorResult(
        `[Error]: move aborted: could not read backlink source "${linkingNotePath}". Nothing was written.`,
      ),
    )
    await expect(readVaultFile("Scratch/linked.txt")).resolves.toBe("linked\n")
    await expect(readVaultFile("Scratch/moved.txt")).rejects.toThrow("ENOENT")
  })

  it.skipIf(runsAsRoot)(
    "aborts before writing when the destination folder cannot be written",
    async () => {
      await plantFile("Scratch/locked-bound.txt", "bound\n")
      const lockedFolder = join(serverVaultPath, "LockedFiles")
      await mkdir(lockedFolder, { mode: 0o555 })
      onTestFinished(async () => {
        await chmod(lockedFolder, 0o755)
        await rm(lockedFolder, { recursive: true })
      })

      const result = await callTool({
        client,
        name: "vault_move_file",
        args: { old_path: "Scratch/locked-bound.txt", new_path: "LockedFiles/bound.txt" },
      })

      expect(result).toEqual(
        toolErrorResult(
          '[Error]: move aborted: could not write to "LockedFiles/bound.txt". Nothing was written.',
        ),
      )
      await expect(readVaultFile("Scratch/locked-bound.txt")).resolves.toBe("bound\n")
    },
  )

  it("aborts when a backlink source would open with --- lines once saved", async () => {
    await plantFile("Scratch/Linked Target.canvas", '{"nodes":[],"edges":[]}')
    const sourcePath = "Scratch/Two BOMs Source.md"
    const sourceContent = "\uFEFF\uFEFF---\nJust a paragraph.\n---\nSee [[Linked Target.canvas]]\n"
    onTestFinished(() => rm(join(serverVaultPath, sourcePath), { force: true }))
    await writeFile(join(serverVaultPath, sourcePath), sourceContent, "utf8")

    const result = await callTool({
      client,
      name: "vault_move_file",
      args: {
        old_path: "Scratch/Linked Target.canvas",
        new_path: "Scratch/Moved Linked Target.canvas",
      },
    })

    expect(result).toEqual(
      toolErrorResult(
        `[Error]: move aborted: could not rewrite backlink source "${sourcePath}": the note would open with a properties block the server cannot keep: properties block holds a single value, not key-value pairs (a --- line at the top and a later --- line make a properties block), so rewriting the note would delete it. Nothing was written. ${OPENING_BLOCK_STEP}`,
      ),
    )
    await expect(readVaultFile("Scratch/Linked Target.canvas")).resolves.toBe(
      '{"nodes":[],"edges":[]}',
    )
    await expect(readVaultFile(sourcePath)).resolves.toBe(sourceContent)
    await expect(readVaultFile("Scratch/Moved Linked Target.canvas")).rejects.toThrow("ENOENT")
  })

  it.skipIf(runsAsRoot)("names both copies when the original cannot be removed", async () => {
    const sourceFolder = join(serverVaultPath, "Scratch", "sealed")
    await mkdir(sourceFolder, { recursive: true })
    await writeFile(join(sourceFolder, "kept.txt"), "kept\n", "utf8")
    await chmod(sourceFolder, 0o555)
    onTestFinished(async () => {
      await chmod(sourceFolder, 0o755)
      await rm(sourceFolder, { recursive: true, force: true })
      await rm(join(serverVaultPath, "Scratch", "escaped.txt"), { force: true })
    })

    const result = await callTool({
      client,
      name: "vault_move_file",
      args: { old_path: "Scratch/sealed/kept.txt", new_path: "Scratch/escaped.txt" },
    })

    expect(result).toEqual(
      errorAfterChanges(
        '[Error]: move incomplete: "Scratch/escaped.txt" written but could not delete "Scratch/sealed/kept.txt". Delete "Scratch/sealed/kept.txt" manually to finish.',
      ),
    )
    await expect(readVaultFile("Scratch/sealed/kept.txt")).resolves.toBe("kept\n")
    await expect(readVaultFile("Scratch/escaped.txt")).resolves.toBe("kept\n")
  })
})

// ── The letter case and the characters of a new name ─────────

describe("new-name error contracts", () => {
  /** Writes a note and a file into a new folder of a server's vault. Returns a
   *  reader of what the folder then holds, by name. */
  const plantCaseFolder = async (vaultPath: string) => {
    const folderPath = join(vaultPath, "Cased")
    await mkdir(folderPath)
    onTestFinished(() => rm(folderPath, { recursive: true, force: true }))
    await writeFile(join(folderPath, "Spec.md"), "the note\n")
    await writeFile(join(folderPath, "Data.csv"), "the file\n")

    const readFolder = async (): Promise<Record<string, string>> => {
      const names = await readdir(folderPath)
      const namedTexts = await Promise.all(
        names.map(async (name) => [name, await readFile(join(folderPath, name), "utf8")] as const),
      )
      return Object.fromEntries(namedTexts)
    }
    return { folderPath, readFolder }
  }

  const PLANTED_FILES = { "Spec.md": "the note\n", "Data.csv": "the file\n" }

  const CASE_ONLY_RENAMES = [
    { name: "vault_move_note", kind: "note", oldPath: "Cased/Spec.md", newPath: "Cased/spec.md" },
    { name: "vault_move_file", kind: "file", oldPath: "Cased/Data.csv", newPath: "Cased/data.csv" },
  ]

  it.each([
    { name: "vault_move_note", oldPath: "Cased/Spec.md", newPath: "cased/Spec.md" },
    { name: "vault_move_file", oldPath: "Cased/Data.csv", newPath: "cased/data.csv" },
  ])("$name refuses to change a folder's letter case", async ({ name, oldPath, newPath }) => {
    const { readFolder } = await plantCaseFolder(serverVaultPath)

    const result = await callTool({
      client,
      name,
      args: { old_path: oldPath, new_path: newPath },
    })

    expect(result).toEqual(
      toolErrorResult(
        '[Error]: cannot change only the letter case of the folder "Cased": a synced device that ignores letter case can\'t keep the two spellings apart; keep "Cased", or move to a folder with a different name',
      ),
    )
    await expect(readFolder()).resolves.toEqual(PLANTED_FILES)
    const rootNames = await readdir(serverVaultPath)
    expect(rootNames.filter((rootName) => rootName.toLowerCase() === "cased")).toEqual(["Cased"])
  })

  it.each([
    {
      name: "vault_write_note",
      args: { path: "Cased/Standup 10:30.md", body: "refused" },
      message: colonNameMessage("Standup 10:30.md"),
    },
    {
      name: "vault_write_file",
      args: { path: "Cased/one\ntwo.txt", content: "refused" },
      message: controlCharacterNameMessage("U+000A"),
    },
    {
      name: "vault_move_note",
      args: { old_path: "Cased/Spec.md", new_path: "Cased/Spec 10:30.md" },
      message: colonNameMessage("Spec 10:30.md"),
    },
    {
      name: "vault_move_file",
      args: { old_path: "Cased/Data.csv", new_path: "Cased/At 10:30/Data.csv" },
      message: colonNameMessage("At 10:30/Data.csv"),
    },
  ])(
    "$name refuses a colon or a control character in a new name and changes nothing",
    async ({ name, args, message }) => {
      const { readFolder } = await plantCaseFolder(serverVaultPath)

      const result = await callTool({ client, name, args })

      expect(result).toEqual(toolErrorResult(`[Error]: ${message}`))
      await expect(readFolder()).resolves.toEqual(PLANTED_FILES)
    },
  )

  it("vault_update_memory refuses a new file name holding a colon", async () => {
    const memoryFolder = join(serverVaultPath, "About Me")
    const namesBefore = await readdir(memoryFolder)

    const result = await callTool({
      client,
      name: "vault_update_memory",
      args: { file: "Q3: goals", section: "Goals", entry: "refused" },
    })

    expect(result).toEqual(toolErrorResult(`[Error]: ${colonNameMessage("Q3: goals.md")}`))
    await expect(readdir(memoryFolder)).resolves.toEqual(namesBefore)
  })

  it.skipIf(tempDiskIgnoresLetterCase).each([
    {
      name: "vault_write_note",
      args: { path: "Projects/Alpha.md", body: "second" },
      newPath: "Projects/Alpha.md",
      existingPath: "Projects/alpha.md",
    },
    {
      name: "vault_write_file",
      args: { path: "Test-Data.txt", content: "second" },
      newPath: "Test-Data.txt",
      existingPath: "test-data.txt",
    },
    {
      name: "vault_update_memory",
      args: { file: "preferences", section: "Notes", entry: "second" },
      newPath: "About Me/preferences.md",
      existingPath: "About Me/Preferences.md",
    },
  ])(
    "$name refuses to create a second spelling of an existing name",
    async ({ name, args, newPath, existingPath }) => {
      onTestFinished(() => rm(join(serverVaultPath, newPath), { force: true }))

      const result = await callTool({ client, name, args })

      expect(result).toEqual(
        toolErrorResult(
          `[Error]: EEXIST: a device that ignores letter case can't keep "${newPath}" apart from the existing "${existingPath}"; use that spelling, or a name that differs in more than letter case`,
        ),
      )
      await expect(lstat(join(serverVaultPath, newPath))).rejects.toThrow("ENOENT")
    },
  )

  it.skipIf(tempDiskIgnoresLetterCase)(
    "vault_update_memory refuses to create the memory folder beside another letter case of it",
    async () => {
      const memoryFolder = join(serverVaultPath, "About Me")
      const respelledFolder = join(serverVaultPath, "About me")
      await rename(memoryFolder, respelledFolder)
      onTestFinished(() => rename(respelledFolder, memoryFolder))

      const result = await callTool({
        client,
        name: "vault_update_memory",
        args: { file: "Preferences", section: "Notes (newest first)", entry: "refused" },
      })

      expect(result).toEqual(
        toolErrorResult(
          '[Error]: cannot create memory folder "About Me": the vault already has "About me"',
        ),
      )
      await expect(lstat(memoryFolder)).rejects.toThrow("ENOENT")
    },
  )

  it.skipIf(runsAsRoot).each(CASE_ONLY_RENAMES)(
    "$name aborts a case-only rename in a folder it cannot change",
    async ({ name, kind, oldPath, newPath }) => {
      const { folderPath, readFolder } = await plantCaseFolder(serverVaultPath)
      await chmod(folderPath, 0o555)
      onTestFinished(() => chmod(folderPath, 0o755))

      const result = await callTool({
        client,
        name,
        args: { old_path: oldPath, new_path: newPath },
      })

      expect(result).toEqual(
        toolErrorResult(
          `[Error]: move aborted: could not rename to "${newPath}", because the ${kind} could not be moved into .vault-cortex-tmp/ first. Nothing was written.`,
        ),
      )
      await expect(readFolder()).resolves.toEqual(PLANTED_FILES)
    },
  )

  it("both move tools refuse a case-only rename when the Sync client's record cannot be read", async () => {
    // The container's startup did not say where the record is
    const server = await startServer(await freePort(), { OBSIDIAN_SYNC: "true" })
    onTestFinished(() => server.cleanup())
    const syncClient = await createTestClient(server.port)
    onTestFinished(() => syncClient.close())
    const { readFolder } = await plantCaseFolder(server.vaultPath)

    for (const { name, oldPath, newPath } of CASE_ONLY_RENAMES) {
      const result = await callTool({
        client: syncClient,
        name,
        args: { old_path: oldPath, new_path: newPath },
      })
      expect(result).toEqual(
        toolErrorResult(
          `[Error]: move aborted: cannot read Obsidian Sync's record of the vault, which shows when a letter-case rename of "${oldPath}" is safe. Nothing was written. Ask the server's operator to restart the server.`,
        ),
      )
    }
    await expect(readFolder()).resolves.toEqual(PLANTED_FILES)
  }, 30_000)

  it("both move tools put the old name back when the Sync client never notices it left", async () => {
    const { stateDbPath } = createSyncClientDb(CASE_ONLY_RENAMES.map(({ oldPath }) => oldPath))

    const server = await startServer(await freePort(), {
      OBSIDIAN_SYNC: "true",
      SYNC_STATE_DB_PATH: stateDbPath,
    })
    onTestFinished(() => server.cleanup())
    const syncClient = await createTestClient(server.port)
    onTestFinished(() => syncClient.close())
    const { readFolder } = await plantCaseFolder(server.vaultPath)

    for (const { name, kind, oldPath, newPath } of CASE_ONLY_RENAMES) {
      const result = await callTool({
        client: syncClient,
        name,
        args: { old_path: oldPath, new_path: newPath },
      })
      expect(result).toEqual(
        toolErrorResult(
          `[Error]: move aborted: Obsidian Sync has not noticed that "${oldPath}" left, so the ${kind} is back under that name. Retry in a minute.`,
        ),
      )
    }
    await expect(readFolder()).resolves.toEqual(PLANTED_FILES)
    // Each call waits 6 seconds for the client
  }, 40_000)

  it("refuses another move while a case-only rename waits, and the retry updates the renamed note", async () => {
    const { folderPath } = await plantCaseFolder(serverVaultPath)
    await writeFile(join(folderPath, "Spec.md"), "Links [[Cased/Data.csv]].\n")
    const moveData = (): Promise<CallToolResult> => {
      return callTool({
        client,
        name: "vault_move_file",
        args: { old_path: "Cased/Data.csv", new_path: "Cased/table.csv" },
      })
    }

    const renaming = callTool({
      client,
      name: "vault_move_note",
      args: { old_path: "Cased/Spec.md", new_path: "Cased/spec.md" },
    })
    await vi.waitFor(async () => {
      expect(await readdir(folderPath)).toEqual(["Data.csv"])
    }, SERVER_LOG_WAIT)
    const refusedMove = await moveData()
    const renamed = await renaming
    const retriedMove = await moveData()

    expect(refusedMove).toEqual(toolErrorResult("[Error]: concurrent write in progress"))
    expect(JSON.parse(textContent(renamed))).toEqual({
      operation_id: expect.stringMatching(UUID_PATTERN),
      moved_to: "Cased/spec.md",
      links_updated: 0,
      updated_notes: [],
      pruned_empty_folders: 0,
    })
    expect(JSON.parse(textContent(retriedMove))).toEqual({
      operation_id: expect.stringMatching(UUID_PATTERN),
      moved_to: "Cased/table.csv",
      links_updated: 1,
      updated_notes: ["Cased/spec.md"],
      pruned_empty_folders: 0,
    })
    await expect(readFile(join(folderPath, "spec.md"), "utf8")).resolves.toBe(
      "Links [[Cased/table.csv]].\n",
    )
  }, 30_000)
})

// ── Trash collisions ─────────────────────────────────────────

describe("trash collisions", () => {
  it("vault_delete_note when .trash/ already holds the name and 100 numbered copies", async () => {
    const trashFolder = join(serverVaultPath, ".trash")
    await mkdir(trashFolder, { recursive: true })
    const crowdedNames = [
      "Crowded.md",
      ...Array.from({ length: 100 }, (_, index) => `Crowded ${index + 1}.md`),
    ]
    await Promise.all(crowdedNames.map((name) => writeFile(join(trashFolder, name), "trashed\n")))
    await writeFile(join(serverVaultPath, "Crowded.md"), "to trash\n")
    onTestFinished(async () => {
      await rm(join(serverVaultPath, "Crowded.md"), { force: true })
      await Promise.all(crowdedNames.map((name) => rm(join(trashFolder, name), { force: true })))
    })

    const result = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "Crowded.md" },
    })
    expectToolError(
      result,
      '[Error]: cannot move to trash "Crowded.md" — 100 collisions in .trash/',
    )
    await expect(readFile(join(serverVaultPath, "Crowded.md"), "utf8")).resolves.toBe("to trash\n")
  })

  it("vault_delete_file when .trash/ already holds the name and 100 numbered copies", async () => {
    const trashFolder = join(serverVaultPath, ".trash")
    await mkdir(trashFolder, { recursive: true })
    const crowdedNames = [
      "crowded.png",
      ...Array.from({ length: 100 }, (_, index) => `crowded ${index + 1}.png`),
    ]
    await Promise.all(crowdedNames.map((name) => writeFile(join(trashFolder, name), "trashed\n")))
    await writeFile(join(serverVaultPath, "crowded.png"), "to trash\n")
    onTestFinished(async () => {
      await rm(join(serverVaultPath, "crowded.png"), { force: true })
      await Promise.all(crowdedNames.map((name) => rm(join(trashFolder, name), { force: true })))
    })

    const result = await callTool({
      client,
      name: "vault_delete_file",
      args: { path: "crowded.png" },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: '[Error]: cannot move to trash "crowded.png" — 100 collisions in .trash/',
        },
      ],
      isError: true,
    })
    await expect(readFile(join(serverVaultPath, "crowded.png"), "utf8")).resolves.toBe("to trash\n")
  })

  it("vault_delete_file when a plain file blocks the .trash/ folder", async () => {
    // Its own server: the shared vault's .trash/ folder serves the other tests
    const server = await startServer(await freePort())
    onTestFinished(() => server.cleanup())
    await writeFile(join(server.vaultPath, ".trash"), "a file where the trash folder goes", "utf8")
    await writeFile(join(server.vaultPath, "blocked.png"), "stays\n")
    const ownClient = await createTestClient(server.port)
    onTestFinished(() => ownClient.close())

    const result = await callTool({
      client: ownClient,
      name: "vault_delete_file",
      args: { path: "blocked.png" },
    })
    expect(result).toEqual({
      content: [{ type: "text", text: '[Error]: cannot move to trash "blocked.png"' }],
      isError: true,
    })
    await expect(readFile(join(server.vaultPath, "blocked.png"), "utf8")).resolves.toBe("stays\n")
  }, 30_000)

  it.skipIf(runsAsRoot)(
    "vault_delete_file under Permanently delete when the folder forbids the unlink",
    async () => {
      // Its own server: the vault's trash setting is read per call from app.json
      const server = await startServer(await freePort())
      onTestFinished(() => server.cleanup())
      await writeFile(
        join(server.vaultPath, ".obsidian", "app.json"),
        JSON.stringify({ trashOption: "none" }),
        "utf8",
      )
      const sealedFolder = join(server.vaultPath, "Sealed")
      await mkdir(sealedFolder)
      await writeFile(join(sealedFolder, "kept.png"), "stays\n")
      await chmod(sealedFolder, 0o555)
      onTestFinished(() => chmod(sealedFolder, 0o755))
      const ownClient = await createTestClient(server.port)
      onTestFinished(() => ownClient.close())

      const result = await callTool({
        client: ownClient,
        name: "vault_delete_file",
        args: { path: "Sealed/kept.png" },
      })
      expect(result).toEqual({
        content: [{ type: "text", text: '[Error]: cannot delete "Sealed/kept.png"' }],
        isError: true,
      })
      await expect(readFile(join(sealedFolder, "kept.png"), "utf8")).resolves.toBe("stays\n")
    },
    30_000,
  )
})

// ── Control characters in body edits ─────────────────────────

describe("control characters in body edits", () => {
  it("vault_patch_note with a control character in content", async () => {
    const result = await callTool({
      client,
      name: "vault_patch_note",
      args: { path: "Projects/alpha.md", operation: "append", content: "line\u0007bell" },
    })
    expectToolError(result, "content contains a control character (U+0007 at position 4)")
  })

  it("vault_write_note with a control character in body", async () => {
    const result = await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Scratch/control.md", body: "a\u0000b" },
    })
    expectToolError(result, "body contains a control character (U+0000 at position 1)")
  })
})

// ── Glob matching deadline ───────────────────────────────────

describe("glob matching deadline", () => {
  it("vault_list_notes stops a glob still matching after 2 seconds, and the server answers meanwhile", async () => {
    // Matching the glob below against this note's name outlasts the 2-second
    // limit. The name has no "b", so the glob never matches it
    const slowNotePath = join(serverVaultPath, `${"a".repeat(160)}.md`)
    await writeFile(slowNotePath, "# Slow glob target\n")
    onTestFinished(() => rm(slowNotePath))

    const pendingResult = callTool({
      client,
      name: "vault_list_notes",
      args: { glob: "**/*a*a*a*a*a*b.md" },
    })
    // Gives the call time to reach the matcher before the health check
    await delay(200)
    const healthResponse = await fetch(`http://127.0.0.1:${serverPort}/healthz`, {
      signal: AbortSignal.timeout(1_000),
    })

    expect(healthResponse.status).toBe(200)
    expect(await pendingResult).toEqual({
      content: [{ type: "text", text: "[Error]: glob matching timed out after 2000 ms" }],
      isError: true,
    })
  })

  it("vault_list_files stops a glob still matching after 2 seconds, and the server answers meanwhile", async () => {
    // The same pattern against a file name of the same shape outlasts the
    // limit; the name has no "b", so the glob never matches it
    const slowFilePath = join(serverVaultPath, `${"a".repeat(160)}.png`)
    await writeFile(slowFilePath, "not an image")
    onTestFinished(() => rm(slowFilePath))

    const pendingResult = callTool({
      client,
      name: "vault_list_files",
      args: { glob: "**/*a*a*a*a*a*b.png" },
    })
    // Gives the call time to reach the matcher before the health check
    await delay(200)
    const healthResponse = await fetch(`http://127.0.0.1:${serverPort}/healthz`, {
      signal: AbortSignal.timeout(1_000),
    })

    expect(healthResponse.status).toBe(200)
    expect(await pendingResult).toEqual({
      content: [{ type: "text", text: "[Error]: glob matching timed out after 2000 ms" }],
      isError: true,
    })
  })
})

// ── Unknown tools ────────────────────────────────────────────

describe("unknown tools", () => {
  it("answers a call to a tool it does not have with a protocol error", async () => {
    await expect(callTool({ client, name: "vault_nope" })).rejects.toThrow(
      new ProtocolError(ProtocolErrorCode.InvalidParams, "Tool vault_nope not found"),
    )
  })
})

// ── Unknown parameters ───────────────────────────────────────

describe("unknown parameters", () => {
  it("rejects a misspelled top-level parameter instead of ignoring it", async () => {
    const result = await callTool({
      client,
      name: "vault_list_notes",
      args: { folder: "Projects", globb: "nomatch-*.md" },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: 'Input validation error: Invalid arguments for tool vault_list_notes: unrecognized key "globb" (accepted: folder, glob)',
        },
      ],
      isError: true,
    })
  })

  it("rejects a glob over the length cap before the matcher sees it", async () => {
    const result = await callTool({
      client,
      name: "vault_list_notes",
      args: { glob: "a".repeat(1025) },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: "Input validation error: Invalid arguments for tool vault_list_notes: glob: Too big: expected string to have <=1024 characters",
        },
      ],
      isError: true,
    })
  })

  it("rejects a misspelled key inside a nested filter", async () => {
    const result = await callTool({
      client,
      name: "vault_list_tasks",
      args: { created: { befor: "2000-01-01" } },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: 'Input validation error: Invalid arguments for tool vault_list_tasks: created: unrecognized key "befor" (accepted: before, on, after)',
        },
      ],
      isError: true,
    })
  })

  it("serves a tool with no parameters when the call carries a placeholder argument", async () => {
    const resultWithoutArgs = await callTool({ client, name: "vault_list_memory_files", args: {} })
    const result = await callTool({
      client,
      name: "vault_list_memory_files",
      args: { random_string: "placeholder" },
    })
    expect(resultWithoutArgs.isError).toBeUndefined()
    expect(result).toEqual(resultWithoutArgs)
  })

  it("leaves the note unchanged when a write carries a misspelled option", async () => {
    const notePath = join(serverVaultPath, "unknown-param-write.md")
    const noteContent = "first second first\n"
    await writeFile(notePath, noteContent)
    onTestFinished(() => rm(notePath, { force: true }))

    const result = await callTool({
      client,
      name: "vault_replace_in_note",
      args: {
        path: "unknown-param-write.md",
        old_text: "first",
        new_text: "third",
        replace_all: true,
      },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: 'Input validation error: Invalid arguments for tool vault_replace_in_note: unrecognized key "replace_all" (accepted: path, old_text, new_text, replace_all_occurrences)',
        },
      ],
      isError: true,
    })
    expect(await readFile(notePath, "utf8")).toBe(noteContent)
  })
})

// ── Prompt arguments ─────────────────────────────────────────

describe("prompt arguments", () => {
  it("refuses a daily-review date in another format with a protocol error that names the field", async () => {
    await expect(
      client.getPrompt({ name: "daily-review", arguments: { date: "15/01/2026" } }),
    ).rejects.toThrow(
      new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        "Invalid arguments for prompt daily-review: date: use YYYY-MM-DD",
      ),
    )
  })
})

// ── Task tool path guards ────────────────────────────────────

describe("task tool path guards", () => {
  const blockedPathCases = [
    { label: "an absolute path", path: "/TASKS.md", message: "absolute path blocked" },
    { label: "a path outside the vault", path: "../TASKS.md", message: "path traversal blocked" },
    { label: "a hidden path", path: ".obsidian/TASKS.md", message: "hidden path blocked" },
  ]

  it.each(blockedPathCases)("vault_create_task rejects $label", async ({ path, message }) => {
    const result = await callTool({
      client,
      name: "vault_create_task",
      args: { path, description: "never written", block_id: "never-written" },
    })
    expectToolError(result, message)
  })

  it.each(blockedPathCases)("vault_update_task rejects $label", async ({ path, message }) => {
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: { path, block_id: "never-read", status: "done" },
    })
    expectToolError(result, message)
  })
})

// ── Malformed canvas ─────────────────────────────────────────

describe("malformed canvas", () => {
  it("vault_read_file on a .canvas that is not valid JSON", async () => {
    const canvasPath = "Not A Canvas.canvas"
    const canvasFullPath = join(serverVaultPath, canvasPath)
    await writeFile(canvasFullPath, "{ not json", "utf8")
    onTestFinished(() => rm(canvasFullPath))

    const result = await callTool({ client, name: "vault_read_file", args: { path: canvasPath } })
    expectToolError(result, "invalid .canvas JSON")
  })
})

// ── Binary file ──────────────────────────────────────────────

describe("binary file", () => {
  it("vault_read_file on a file holding a NUL byte", async () => {
    const filePath = "Archive.zip"
    const fileFullPath = join(serverVaultPath, filePath)
    // A ZIP local file header, whose version and flag fields hold NUL bytes
    await writeFile(fileFullPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]))
    onTestFinished(() => rm(fileFullPath))

    const result = await callTool({ client, name: "vault_read_file", args: { path: filePath } })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: '[Error]: unsupported file type ".zip": "Archive.zip" exists (8 bytes) and holds a NUL byte in its first 8,000 bytes (binary data or UTF-16 text). Readable types: images (.png/.jpg/.jpeg/.gif/.webp), .canvas, .pdf, and UTF-8 text files',
        },
      ],
      isError: true,
    })
  })

  it("vault_read_file on a file whose bytes are not UTF-8", async () => {
    const filePath = "Latin1.html"
    const fileFullPath = join(serverVaultPath, filePath)
    // 0xE9 is "é" in Latin-1 and never a complete UTF-8 sequence
    await writeFile(fileFullPath, Buffer.from([0x3c, 0x70, 0x3e, 0xe9]))
    onTestFinished(() => rm(fileFullPath))

    const result = await callTool({ client, name: "vault_read_file", args: { path: filePath } })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: '[Error]: not valid UTF-8: "Latin1.html" cannot be returned as text',
        },
      ],
      isError: true,
    })
  })
})

// ── vault_write_file refusals ────────────────────────────────

describe("vault_write_file refusals", () => {
  /** The whole error result the transport returns for `message`. */
  const toolError = (message: string): CallToolResult => ({
    content: [{ type: "text", text: `[Error]: ${message}` }],
    isError: true,
  })

  it("refuses an existing file without overwrite", async () => {
    const result = await callTool({
      client,
      name: "vault_write_file",
      args: { path: "test-data.txt", content: "replacement" },
    })
    expect(result).toEqual(toolError('file already exists: "test-data.txt"'))
  })

  it("refuses a markdown note", async () => {
    const result = await callTool({
      client,
      name: "vault_write_file",
      args: { path: "Projects/alpha.md", content: "# Replaced" },
    })
    expect(result).toEqual(toolError('not a file: "Projects/alpha.md" is a markdown note'))
  })

  const onePixelPng = Buffer.from(ONE_PIXEL_PNG_BASE64, "base64")

  it.each([
    {
      label: "text sent for an image",
      path: "diagram.png",
      content: "<svg/>",
      message: 'content for "diagram.png" is not valid base64',
    },
    {
      label: "a PNG sent for a .jpg path",
      path: "photo.jpg",
      content: onePixelPng.toString("base64"),
      message: 'content for "photo.jpg" is not a JPEG file: it is a PNG file',
    },
    {
      label: "a PNG missing its end",
      path: "cut.png",
      content: onePixelPng.subarray(0, onePixelPng.length - 12).toString("base64"),
      message: '"cut.png" ends early: the PNG data stops before its end',
    },
    {
      label: "a GIF with an unknown block",
      path: "broken.gif",
      content: MALFORMED_GIF_BYTES.toString("base64"),
      message: 'content for "broken.gif" is not a valid GIF file',
    },
  ])("refuses $label", async ({ path, content, message }) => {
    const result = await callTool({ client, name: "vault_write_file", args: { path, content } })

    expect(result).toEqual(toolError(message))
    await expect(lstat(join(serverVaultPath, path))).rejects.toThrow(/ENOENT/)
  })

  it("refuses a path that a folder occupies", async () => {
    const folderPath = "Folder Named Like A File.json"
    const folderFullPath = join(serverVaultPath, folderPath)
    await mkdir(folderFullPath)
    onTestFinished(() => rm(folderFullPath, { recursive: true }))

    const result = await callTool({
      client,
      name: "vault_write_file",
      args: { path: folderPath, content: "{}", overwrite: true },
    })
    expect(result).toEqual(toolError(`cannot write file "${folderPath}": that path is not a file`))
  })

  it("refuses a path that a broken symlink occupies", async () => {
    const linkPath = "Broken Link.json"
    const linkFullPath = join(serverVaultPath, linkPath)
    await symlink(join(serverVaultPath, "Missing Link Target.json"), linkFullPath)
    onTestFinished(() => rm(linkFullPath))

    const result = await callTool({
      client,
      name: "vault_write_file",
      args: { path: linkPath, content: "{}", overwrite: true },
    })
    expect(result).toEqual(toolError(`cannot write file "${linkPath}": that path is not a file`))
  })

  it.each([
    {
      label: "an absolute container path",
      path: () => `${serverVaultPath}/injected.canvas`,
      message: (path: string) => `absolute path blocked: "${path}" must be vault-relative`,
    },
    {
      label: "a path that escapes the vault",
      path: () => "../outside.canvas",
      message: (path: string) => `path traversal blocked: "${path}" escapes vault root`,
    },
    {
      label: "a hidden path",
      path: () => ".obsidian/app.json",
      message: (path: string) => `hidden path blocked: "${path}" targets a hidden file or folder`,
    },
  ])("refuses $label", async ({ path, message }) => {
    const filePath = path()

    const result = await callTool({
      client,
      name: "vault_write_file",
      args: { path: filePath, content: "{}" },
    })
    expect(result).toEqual(toolError(message(filePath)))
  })

  it("refuses content holding a control character", async () => {
    const result = await callTool({
      client,
      name: "vault_write_file",
      args: { path: "Scratch/bell.txt", content: "a\u0007b" },
    })
    expect(result).toEqual(
      toolError(
        "content contains a control character (U+0007 at position 1) — control characters other than tab, LF, and CR are not allowed",
      ),
    )
  })

  it.each([
    {
      label: "a canvas whose top level is an array",
      path: "Scratch/list.canvas",
      content: "[]",
      message: () => "invalid .canvas JSON: the top level must be an object",
    },
    {
      label: "a .json file that is not JSON",
      path: "Scratch/broken.json",
      content: "{",
      // The server runs on the same Node as the test process, so both get the
      // same wording from JSON.parse
      message: () => `invalid JSON: ${jsonParseFailureMessage("{")}`,
    },
    {
      label: "a Base whose top level is a list",
      path: "Scratch/list.base",
      content: "- a\n- b\n",
      message: () => "invalid .base YAML: the top level must be a mapping",
    },
  ])("refuses $label", async ({ path, content, message }) => {
    const result = await callTool({ client, name: "vault_write_file", args: { path, content } })
    expect(result).toEqual(toolError(message()))
  })

  it("refuses to replace a file holding binary data", async () => {
    const filePath = "Archive.bin"
    const fileFullPath = join(serverVaultPath, filePath)
    const binaryBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])
    await writeFile(fileFullPath, binaryBytes)
    onTestFinished(() => rm(fileFullPath))

    const result = await callTool({
      client,
      name: "vault_write_file",
      args: { path: filePath, content: "text", overwrite: true },
    })
    expect(result).toEqual(
      toolError(
        `cannot overwrite "${filePath}": it holds binary data (a NUL byte in its first 8,000 bytes). Replace or remove it outside the server, or write to another path`,
      ),
    )
    expect(await readFile(fileFullPath)).toEqual(binaryBytes)
  })
})

// ── Whitespace-only task text ────────────────────────────────

describe("whitespace-only task text", () => {
  it("vault_create_task with a whitespace-only description", async () => {
    const result = await callTool({
      client,
      name: "vault_create_task",
      args: { path: "Projects/alpha.md", description: "   ", block_id: "blank-description" },
    })
    expectToolError(result, "description is empty")
  })

  it("vault_create_task with a whitespace-only checklist item", async () => {
    const result = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "Projects/alpha.md",
        description: "Card with a blank checklist item",
        block_id: "blank-checklist-item",
        subtasks: ["   "],
      },
    })
    expectToolError(result, "subtasks cannot contain an empty item")
  })

  it("vault_update_task with a whitespace-only description", async () => {
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: { path: "Projects/alpha.md", block_id: "alpha-task-1", description: "   " },
    })
    expectToolError(result, "description cannot be empty")
  })

  it("vault_update_task with a whitespace-only checklist item", async () => {
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: { path: "Projects/alpha.md", block_id: "alpha-task-1", add_subtasks: ["   "] },
    })
    expectToolError(result, "addSubtasks cannot contain an empty item")
  })
})

// ── Undecodable image ────────────────────────────────────────

describe("undecodable image", () => {
  it("vault_read_file on a .png that holds no image data", async () => {
    const imagePath = "Not Really An Image.png"
    const imageFullPath = join(serverVaultPath, imagePath)
    await writeFile(imageFullPath, "plain text, not image bytes", "utf8")
    onTestFinished(() => rm(imageFullPath))

    const result = await callTool({ client, name: "vault_read_file", args: { path: imagePath } })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: "[Error]: could not decode image (the file is empty, damaged, not a JPEG, PNG, GIF or WebP image, or over about 268 million pixels)",
        },
      ],
      isError: true,
    })
  })
})

// ── Refusals that need no file ──────────────────────────────

describe("image and raw-page read refusals", () => {
  it.each([
    {
      label: "raw on an image",
      args: { path: "Missing.png", raw: true },
      text: '[Error]: raw source is not available for images: "Missing.png" is binary — its image block is the delivered form',
    },
    {
      label: "a line range on an image",
      args: { path: "Missing.png", limit: 10 },
      text: '[Error]: line range is not available for images: "Missing.png" is binary — its image block is the delivered form',
    },
    {
      label: "a line range on a raw PDF read",
      args: { path: "Missing.pdf", raw: true, start_line: 2 },
      text: '[Error]: line range is not available for rendered PDF pages: "Missing.pdf" delivers page images, not text',
    },
  ])(
    "vault_read_file refuses $label before reading, so a missing file reports the refusal",
    async ({ args, text }) => {
      const result = await callTool({ client, name: "vault_read_file", args })

      expect(result).toEqual({ content: [{ type: "text", text }], isError: true })
    },
  )
})

// ── Unreadable PDF ───────────────────────────────────────────

describe("unreadable PDF", () => {
  const plantPdf = async (params: { pdfPath: string; content: Buffer }): Promise<void> => {
    const fullPath = join(serverVaultPath, params.pdfPath)
    await writeFile(fullPath, params.content)
    onTestFinished(() => rm(fullPath))
  }

  it.each([{ raw: false }, { raw: true }])(
    "vault_read_file on a password-protected PDF with raw: $raw",
    async ({ raw }) => {
      const pdfContent = buildPasswordProtectedPdf()
      await plantPdf({ pdfPath: "Locked.pdf", content: pdfContent })

      const result = await callTool({
        client,
        name: "vault_read_file",
        args: { path: "Locked.pdf", raw },
      })
      expect(result).toEqual({
        content: [
          {
            type: "text",
            text: `[Error]: PDF is password-protected: "Locked.pdf" exists (${pdfContent.length} bytes) but cannot be opened without its password`,
          },
        ],
        isError: true,
      })
    },
  )

  it("vault_read_file on a PDF with no extractable text", async () => {
    const pdfContent = buildEmptyStreamPdf()
    await plantPdf({ pdfPath: "Scanned.pdf", content: pdfContent })

    const result = await callTool({
      client,
      name: "vault_read_file",
      args: { path: "Scanned.pdf" },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: PDF has no extractable text: "Scanned.pdf" exists (${pdfContent.length} bytes, 1 pages) but contains no text content — it may be a scanned document or image-only PDF`,
        },
      ],
      isError: true,
    })
  })

  it.each([{ raw: false }, { raw: true }])(
    "vault_read_file on a .pdf that holds no PDF with raw: $raw",
    async ({ raw }) => {
      const pdfContent = Buffer.from("plain text, not a PDF")
      await plantPdf({ pdfPath: "Not Really A PDF.pdf", content: pdfContent })

      const result = await callTool({
        client,
        name: "vault_read_file",
        args: { path: "Not Really A PDF.pdf", raw },
      })
      expect(result).toEqual({
        content: [
          {
            type: "text",
            text: `[Error]: PDF is damaged or not a PDF: "Not Really A PDF.pdf" exists (${pdfContent.length} bytes) but cannot be parsed`,
          },
        ],
        isError: true,
      })

      if (!raw) {
        await vi.waitFor(() => {
          const failures = parseLogEntries(serverStdout()).filter(
            (entry) =>
              entry.message === "tool_error" &&
              entry.error ===
                `[Error]: PDF is damaged or not a PDF: "Not Really A PDF.pdf" exists (${pdfContent.length} bytes) but cannot be parsed`,
          )
          expect(failures.map(({ error, cause }) => ({ error, cause }))).toEqual([
            {
              error: `[Error]: PDF is damaged or not a PDF: "Not Really A PDF.pdf" exists (${pdfContent.length} bytes) but cannot be parsed`,
              cause: "[InvalidPDFException]: Invalid PDF structure.",
            },
          ])
        }, SERVER_LOG_WAIT)
      }
    },
  )

  it("vault_read_file with raw: true on a PDF that has no pages", async () => {
    const pdfContent = buildZeroPagePdf()
    await plantPdf({ pdfPath: "No Pages.pdf", content: pdfContent })

    const result = await callTool({
      client,
      name: "vault_read_file",
      args: { path: "No Pages.pdf", raw: true },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: PDF page rendering failed: "No Pages.pdf" exists (${pdfContent.length} bytes) but has 0 pages`,
        },
      ],
      isError: true,
    })
  })
})

// ── Isolated PDF extraction failures ─────────────────────────

const execFileAsync = promisify(execFile)
const extractionLogSchema = z.object({
  message: z.string(),
  path: z.string().optional(),
  kind: z.string().optional(),
  extractionRequestId: z.number().optional(),
  childPid: z.number().optional(),
  dataUseKiB: z.number().optional(),
  retireAboveKiB: z.number().optional(),
  reason: z.string().optional(),
  signal: z.string().nullable().optional(),
})
type ExtractionLog = z.infer<typeof extractionLogSchema>

const readExtractionLogs = (stdout: () => string): ExtractionLog[] => {
  // The last chunk may stop inside JSON; only newline-terminated records are complete.
  const completeLines = stdout().split("\n").slice(0, -1).filter(Boolean)
  return completeLines.map((line) => extractionLogSchema.parse(JSON.parse(line)))
}

const waitForExtractionLog = async (params: {
  stdout: () => string
  matches: (entry: ExtractionLog) => boolean
  timeoutMs?: number
}): Promise<ExtractionLog> => {
  return vi.waitFor(
    () => {
      const matched = readExtractionLogs(params.stdout).find(params.matches)

      if (!matched) {
        const recentLogs = readExtractionLogs(params.stdout).slice(-10)
        throw new Error(
          `expected PDF extraction lifecycle event has not arrived: ${JSON.stringify(recentLogs)}`,
        )
      }
      return matched
    },
    { timeout: params.timeoutMs ?? 10_000, interval: 20 },
  )
}

const findPdfChildren = async (serverPid: number): Promise<number[]> => {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,command="])
  // Whitespace varies with each numeric column's width; the command can itself contain spaces.
  const processPattern = /^\s*(?<pid>\d+)\s+(?<parentPid>\d+)\s+(?<command>.+)$/
  return stdout.split("\n").flatMap((line) => {
    const fields = processPattern.exec(line)?.groups

    if (!fields || Number(fields.parentPid) !== serverPid) return []
    if (!fields.command?.includes("pdf-extraction-child")) return []
    return [Number(fields.pid)]
  })
}

const signalPdfChild = (pid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(pid, signal)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return
    throw error
  }
}

const expectedPdfRead = {
  content: [{ type: "text", text: "Title: (untitled) | Pages: 1\n\nHello PDF" }],
}

const expectedStoppedExtraction = (params: {
  path: string
  remedy: "split" | "retry"
}): CallToolResult => {
  const remedy =
    params.remedy === "split" ? "split or re-export the PDF, or provide a text copy" : "retry later"
  return {
    content: [
      {
        type: "text",
        text: `[Error]: PDF text extraction stopped: "${params.path}" could not be completed; ${remedy}`,
      },
    ],
    isError: true,
  }
}

// A child whose data use is over the retire limit after a read is replaced on the next request.
// Under tsx a fresh child's first PDF read comes close to that limit, so a warm-up read can retire
// its child, and the next attempt warms the replacement.
const WARM_READ_ATTEMPTS = 3

const isWarmReadDispatch = (entry: ExtractionLog): boolean =>
  entry.message === "PDF extraction dispatched" &&
  entry.path === "Recovery.pdf" &&
  entry.kind === "read"

/** Reads Recovery.pdf until a child keeps running after the read, and returns that child's PID. */
const warmPdfChild = async (params: {
  stdout: () => string
  client: Client
  attemptsLeft: number
}): Promise<number> => {
  const earlierReadIds = new Set(
    readExtractionLogs(params.stdout)
      .filter(isWarmReadDispatch)
      .map((entry) => entry.extractionRequestId),
  )
  expect(
    await callTool({
      client: params.client,
      name: "vault_read_file",
      args: { path: "Recovery.pdf" },
    }),
  ).toEqual(expectedPdfRead)
  const { extractionRequestId, childPid } = await waitForExtractionLog({
    stdout: params.stdout,
    matches: (entry) => isWarmReadDispatch(entry) && !earlierReadIds.has(entry.extractionRequestId),
  })

  if (extractionRequestId === undefined || !childPid) {
    throw new Error("warm read's dispatch has no request ID or child PID")
  }
  // Only Linux applies the data limit and reports whether it retires this child.
  if (process.platform !== "linux") return childPid

  const { dataUseKiB, retireAboveKiB } = await waitForExtractionLog({
    stdout: params.stdout,
    matches: (entry) =>
      entry.message === "PDF child data use" && entry.extractionRequestId === extractionRequestId,
  })
  const isKept =
    dataUseKiB !== undefined && retireAboveKiB !== undefined && dataUseKiB <= retireAboveKiB

  if (isKept) return childPid
  if (params.attemptsLeft <= 1) throw new Error("no PDF child kept running after its warm read")
  return warmPdfChild({ ...params, attemptsLeft: params.attemptsLeft - 1 })
}

const startPdfFailureServer = async (
  paths: readonly string[],
  envOverrides: Record<string, string> = {},
) => {
  const port = await freePort()
  // The replacement-stopping preloads act only once this file exists; armReplacements creates it.
  const markerFolder = await mkdtemp(join(tmpdir(), "probe-pdf-replacements-"))
  onTestFinished(() => rm(markerFolder, { recursive: true, force: true }))
  const armedMarkerPath = join(markerFolder, "armed")
  const server = await startServer(port, {
    LOG_LEVEL: "debug",
    LOG_DIR: "none",
    CHOKIDAR_USEPOLLING: "true",
    PDF_REPLACEMENTS_ARMED_MARKER: armedMarkerPath,
    ...envOverrides,
  })
  onTestFinished(server.cleanup)
  const ownClient = await createTestClient(port)
  onTestFinished(() => ownClient.close())
  const serverPid = server.child.pid

  if (!serverPid) throw new Error("integration server has no PID")
  // Every PID is independently discovered as a direct child before it can be stopped.
  const controlledPids = new Set<number>()
  onTestFinished(() => {
    for (const pid of controlledPids) signalPdfChild(pid, "SIGKILL")
  })
  for (const path of ["Recovery.pdf", ...paths]) {
    await writeFile(join(server.vaultPath, path), buildMinimalPdf())
    await waitForExtractionLog({
      stdout: server.stdout,
      matches: (entry) => entry.message === "indexed non-md file" && entry.path === path,
    })
  }
  const childPid = await warmPdfChild({
    stdout: server.stdout,
    client: ownClient,
    attemptsLeft: WARM_READ_ATTEMPTS,
  })
  expect(await findPdfChildren(serverPid)).toEqual([childPid])
  controlledPids.add(childPid)
  const armReplacements = (): Promise<void> => writeFile(armedMarkerPath, "")
  const assertRecovery = async (): Promise<void> => {
    expect(server.child.pid).toBe(serverPid)
    expect(server.child.exitCode).toBeNull()
    expect(server.child.signalCode).toBeNull()
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200)
    expect(
      await callTool({
        client: ownClient,
        name: "vault_read_file",
        args: { path: "Recovery.pdf" },
      }),
    ).toEqual(expectedPdfRead)
    expect((await findPdfChildren(serverPid)).includes(childPid)).toBe(false)
  }
  return { server, ownClient, serverPid, childPid, armReplacements, assertRecovery }
}

describe("isolated PDF extraction error contracts", () => {
  it("returns the stopped error after a real dispatched child is killed and recovers", async () => {
    const { server, ownClient, childPid, assertRecovery } = await startPdfFailureServer([
      "Stopped.pdf",
    ])
    signalPdfChild(childPid, "SIGSTOP")
    const pending = callTool({
      client: ownClient,
      name: "vault_read_file",
      args: { path: "Stopped.pdf" },
    })
    const dispatched = await waitForExtractionLog({
      stdout: server.stdout,
      matches: (entry) =>
        entry.message === "PDF extraction dispatched" &&
        entry.path === "Stopped.pdf" &&
        entry.kind === "read",
    })
    expect(dispatched.childPid).toBe(childPid)
    signalPdfChild(childPid, "SIGKILL")
    expect(await pending).toEqual(
      expectedStoppedExtraction({ path: "Stopped.pdf", remedy: "split" }),
    )
    await waitForExtractionLog({
      stdout: server.stdout,
      matches: (entry) =>
        entry.message === "PDF extraction reader discarded" &&
        entry.extractionRequestId === dispatched.extractionRequestId &&
        entry.signal === "SIGKILL",
    })
    await assertRecovery()
  }, 45_000)

  it("returns the split remedy when a dispatched child reaches the real twenty-second deadline", async () => {
    const { server, ownClient, childPid, assertRecovery } = await startPdfFailureServer([
      "Deadline.pdf",
    ])
    signalPdfChild(childPid, "SIGSTOP")
    const pending = callTool({
      client: ownClient,
      name: "vault_read_file",
      args: { path: "Deadline.pdf" },
      timeoutMs: 45_000,
    })
    const dispatched = await waitForExtractionLog({
      stdout: server.stdout,
      matches: (entry) =>
        entry.message === "PDF extraction dispatched" &&
        entry.path === "Deadline.pdf" &&
        entry.kind === "read",
    })
    expect(dispatched.childPid).toBe(childPid)
    expect(await pending).toEqual(
      expectedStoppedExtraction({ path: "Deadline.pdf", remedy: "split" }),
    )
    await waitForExtractionLog({
      stdout: server.stdout,
      matches: (entry) =>
        entry.message === "PDF extraction deadline exceeded" &&
        entry.extractionRequestId === dispatched.extractionRequestId,
    })
    await waitForExtractionLog({
      stdout: server.stdout,
      matches: (entry) =>
        entry.message === "PDF extraction reader discarded" &&
        entry.extractionRequestId === dispatched.extractionRequestId &&
        entry.signal === "SIGKILL",
    })
    await assertRecovery()
  }, 60_000)

  it("returns the start failure when a replacement child dies before it is ready, then recovers", async () => {
    const preloadUrl = new URL("./helpers/kill-first-pdf-replacement.ts", import.meta.url)
    const { server, ownClient, childPid, armReplacements, assertRecovery } =
      await startPdfFailureServer(["Stopped.pdf", "Start.pdf"], {
        NODE_OPTIONS: `--import=${preloadUrl.href}`,
      })
    // The warmed child is reaped under an active read, so the next read must start a replacement.
    await armReplacements()
    signalPdfChild(childPid, "SIGSTOP")
    const stopped = callTool({
      client: ownClient,
      name: "vault_read_file",
      args: { path: "Stopped.pdf" },
    })
    const dispatched = await waitForExtractionLog({
      stdout: server.stdout,
      matches: (entry) =>
        entry.message === "PDF extraction dispatched" &&
        entry.path === "Stopped.pdf" &&
        entry.kind === "read",
    })
    signalPdfChild(childPid, "SIGKILL")
    expect(await stopped).toEqual(
      expectedStoppedExtraction({ path: "Stopped.pdf", remedy: "split" }),
    )
    await waitForExtractionLog({
      stdout: server.stdout,
      matches: (entry) =>
        entry.message === "PDF extraction reader discarded" &&
        entry.extractionRequestId === dispatched.extractionRequestId &&
        entry.signal === "SIGKILL",
    })

    expect(
      await callTool({ client: ownClient, name: "vault_read_file", args: { path: "Start.pdf" } }),
    ).toEqual({
      content: [
        { type: "text", text: '[Error]: PDF reader could not start: "Start.pdf"; retry later' },
      ],
      isError: true,
    })
    await waitForExtractionLog({
      stdout: server.stdout,
      matches: (entry) =>
        entry.message === "PDF extraction reader discarded" &&
        entry.path === "Start.pdf" &&
        entry.signal === "SIGKILL",
    })
    // The watcher's index job for the same file ran on the warmed child; the read never dispatched.
    expect(
      readExtractionLogs(server.stdout).filter(
        (entry) =>
          entry.message === "PDF extraction dispatched" &&
          entry.path === "Start.pdf" &&
          entry.kind === "read",
      ),
    ).toEqual([])
    await assertRecovery()
  }, 45_000)

  it("returns retry later for a read that spends sixty seconds queued", async () => {
    const paths = ["Blocker1.pdf", "Blocker2.pdf", "Blocker3.pdf", "Blocker4.pdf", "Expired.pdf"]
    const preloadUrl = new URL("./helpers/stop-ready-pdf-replacements.ts", import.meta.url)
    const { server, ownClient, childPid, armReplacements, assertRecovery } =
      await startPdfFailureServer(paths, {
        NODE_OPTIONS: `--import=${preloadUrl.href}`,
      })
    await armReplacements()
    signalPdfChild(childPid, "SIGSTOP")
    const blockers: Promise<CallToolResult>[] = []
    // Observe each enqueue before sending the next HTTP call, so blocker order is fixed.
    for (const path of paths.slice(0, -1)) {
      blockers.push(
        callTool({
          client: ownClient,
          name: "vault_read_file",
          args: { path },
          timeoutMs: 100_000,
        }),
      )
      await waitForExtractionLog({
        stdout: server.stdout,
        matches: (entry) =>
          entry.message === "PDF extraction queued" && entry.path === path && entry.kind === "read",
      })
    }
    const pending = callTool({
      client: ownClient,
      name: "vault_read_file",
      args: { path: "Expired.pdf" },
      timeoutMs: 100_000,
    })
    const queued = await waitForExtractionLog({
      stdout: server.stdout,
      matches: (entry) =>
        entry.message === "PDF extraction queued" &&
        entry.path === "Expired.pdf" &&
        entry.kind === "read",
    })
    // The three replacement deadlines then span seconds 5–65, keeping the sixty-second read queued.
    await delay(5_000)
    signalPdfChild(childPid, "SIGKILL")
    expect(await pending).toEqual(
      expectedStoppedExtraction({ path: "Expired.pdf", remedy: "retry" }),
    )
    await waitForExtractionLog({
      stdout: server.stdout,
      matches: (entry) =>
        entry.message === "PDF extraction queue wait expired" &&
        entry.extractionRequestId === queued.extractionRequestId,
    })
    expect(
      readExtractionLogs(server.stdout).filter(
        (entry) =>
          entry.message === "PDF extraction dispatched" &&
          entry.extractionRequestId === queued.extractionRequestId,
      ),
    ).toEqual([])
    const blockerResults = await Promise.all(blockers)
    expect(blockerResults).toEqual(
      paths.slice(0, -1).map((path) => expectedStoppedExtraction({ path, remedy: "split" })),
    )
    await assertRecovery()
  }, 120_000)

  it("returns retry later to active and queued HTTP reads while shutdown closes extraction", async () => {
    const { server, ownClient, childPid } = await startPdfFailureServer([
      "Active.pdf",
      "Queued.pdf",
    ])
    signalPdfChild(childPid, "SIGSTOP")
    const active = callTool({
      client: ownClient,
      name: "vault_read_file",
      args: { path: "Active.pdf" },
    })
    // Observe settlement immediately, including cleanup after an assertion failure.
    const activeResult = Promise.allSettled([active])
    const dispatched = await waitForExtractionLog({
      stdout: server.stdout,
      matches: (entry) =>
        entry.message === "PDF extraction dispatched" &&
        entry.path === "Active.pdf" &&
        entry.kind === "read",
    })
    expect(dispatched.childPid).toBe(childPid)
    const queued = callTool({
      client: ownClient,
      name: "vault_read_file",
      args: { path: "Queued.pdf" },
    })
    const queuedResult = Promise.allSettled([queued])
    await waitForExtractionLog({
      stdout: server.stdout,
      matches: (entry) =>
        entry.message === "PDF extraction queued" &&
        entry.path === "Queued.pdf" &&
        entry.kind === "read",
    })
    expect(
      readExtractionLogs(server.stdout).filter(
        (entry) =>
          entry.message === "PDF extraction dispatched" &&
          entry.path === "Queued.pdf" &&
          entry.kind === "read",
      ),
    ).toEqual([])
    server.child.kill("SIGTERM")
    expect(await activeResult).toEqual([
      {
        status: "fulfilled",
        value: expectedStoppedExtraction({ path: "Active.pdf", remedy: "retry" }),
      },
    ])
    expect(await queuedResult).toEqual([
      {
        status: "fulfilled",
        value: expectedStoppedExtraction({ path: "Queued.pdf", remedy: "retry" }),
      },
    ])
    await waitForExtractionLog({
      stdout: server.stdout,
      matches: (entry) => entry.message === "SIGTERM received, draining",
    })
  }, 45_000)
})

// A 1×1 PNG, so an image read reaches the child with a file that decodes.
const ONE_PIXEL_PNG = Buffer.from(ONE_PIXEL_PNG_BASE64, "base64")

describe("isolated image decoding and page rendering error contracts", () => {
  it.each([
    {
      label: "an image read",
      path: "Stopped.png",
      args: { path: "Stopped.png" },
      kind: "image",
      text: '[Error]: image decoding stopped: "Stopped.png" could not be completed; provide a smaller copy of the image',
    },
    {
      label: "a raw PDF read",
      path: "Stopped.pdf",
      args: { path: "Stopped.pdf", raw: true },
      kind: "pages",
      text: '[Error]: PDF page rendering stopped: "Stopped.pdf" could not be completed; split or re-export the PDF',
    },
  ])(
    "returns the stopped error for $label after its dispatched child is killed, and recovers",
    async ({ path, args, kind, text }) => {
      const pdfPaths = path.endsWith(".pdf") ? [path] : []
      const { server, ownClient, childPid, assertRecovery } = await startPdfFailureServer(pdfPaths)

      if (!path.endsWith(".pdf")) await writeFile(join(server.vaultPath, path), ONE_PIXEL_PNG)
      signalPdfChild(childPid, "SIGSTOP")
      const pending = callTool({ client: ownClient, name: "vault_read_file", args })
      const dispatched = await waitForExtractionLog({
        stdout: server.stdout,
        matches: (entry) =>
          entry.message === "PDF extraction dispatched" &&
          entry.path === path &&
          entry.kind === kind,
      })
      expect(dispatched.childPid).toBe(childPid)
      signalPdfChild(childPid, "SIGKILL")
      expect(await pending).toEqual({ content: [{ type: "text", text }], isError: true })
      await waitForExtractionLog({
        stdout: server.stdout,
        matches: (entry) =>
          entry.message === "PDF extraction reader discarded" &&
          entry.extractionRequestId === dispatched.extractionRequestId &&
          entry.kind === kind &&
          entry.signal === "SIGKILL",
      })
      await assertRecovery()
    },
    45_000,
  )

  it("returns the image start failure when a replacement child dies before it is ready, then recovers", async () => {
    const preloadUrl = new URL("./helpers/kill-first-pdf-replacement.ts", import.meta.url)
    const { server, ownClient, childPid, armReplacements, assertRecovery } =
      await startPdfFailureServer(["Stopped.pdf"], { NODE_OPTIONS: `--import=${preloadUrl.href}` })
    await writeFile(join(server.vaultPath, "Start.png"), ONE_PIXEL_PNG)
    // The warmed child is reaped under an active read, so the next read must start a replacement.
    await armReplacements()
    signalPdfChild(childPid, "SIGSTOP")
    const stopped = callTool({
      client: ownClient,
      name: "vault_read_file",
      args: { path: "Stopped.pdf" },
    })
    const dispatched = await waitForExtractionLog({
      stdout: server.stdout,
      matches: (entry) =>
        entry.message === "PDF extraction dispatched" &&
        entry.path === "Stopped.pdf" &&
        entry.kind === "read",
    })
    signalPdfChild(childPid, "SIGKILL")
    expect(await stopped).toEqual(
      expectedStoppedExtraction({ path: "Stopped.pdf", remedy: "split" }),
    )
    await waitForExtractionLog({
      stdout: server.stdout,
      matches: (entry) =>
        entry.message === "PDF extraction reader discarded" &&
        entry.extractionRequestId === dispatched.extractionRequestId &&
        entry.signal === "SIGKILL",
    })

    expect(
      await callTool({ client: ownClient, name: "vault_read_file", args: { path: "Start.png" } }),
    ).toEqual({
      content: [
        { type: "text", text: '[Error]: image reader could not start: "Start.png"; retry later' },
      ],
      isError: true,
    })
    await assertRecovery()
  }, 45_000)
})

// ── Task errors ──────────────────────────────────────────────

describe("task errors", () => {
  it("vault_update_task done on a board with two Complete-marked lanes and no heading", async () => {
    await callTool({
      client,
      name: "vault_write_note",
      args: {
        path: "Projects/two-done-lanes.md",
        properties: { "kanban-plugin": "board" },
        body: "## Active\n\n- [ ] Task A ^two-done-a\n\n## Done\n\n**Complete**\n\n## Archived\n\n**Complete**\n",
      },
    })
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "Projects/two-done-lanes.md",
        block_id: "two-done-a",
        status: "done",
      },
    })
    expectToolError(result, "multiple done lanes detected")
  })

  it("vault_update_task done on a board with no Complete marker and no Done heading", async () => {
    await callTool({
      client,
      name: "vault_write_note",
      args: {
        path: "Projects/no-done-lane.md",
        properties: { "kanban-plugin": "board" },
        body: "## Active\n\n- [ ] Task A ^no-done-a\n\n## Backlog\n\n- [ ] Task B\n",
      },
    })
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "Projects/no-done-lane.md",
        block_id: "no-done-a",
        status: "done",
      },
    })
    expectToolError(result, "no done lane detected")
  })

  it("vault_update_task with an unrecognized recurrence rule", async () => {
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "Projects/alpha.md",
        block_id: "alpha-task-1",
        recurrence: "whenever I remember",
      },
    })
    expectToolError(
      result,
      'unrecognized recurrence rule "whenever I remember" (use the Tasks plugin\'s natural language, e.g. "every week", "every 2 weeks when done")',
    )
  })

  it("vault_update_task with next_block_id and a status other than done", async () => {
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "Projects/alpha.md",
        block_id: "alpha-task-1",
        status: "in_progress",
        next_block_id: "alpha-next",
      },
    })
    expectToolError(
      result,
      "nextBlockId was given, but this update creates no next occurrence: the update does not complete the task",
    )
  })

  it("vault_update_task with next_block_id on a task that is not recurring", async () => {
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "Projects/alpha.md",
        block_id: "alpha-task-1",
        status: "done",
        next_block_id: "alpha-next",
      },
    })
    expectToolError(
      result,
      "nextBlockId was given, but this update creates no next occurrence: the task has no recurrence rule",
    )
  })

  describe("next_block_id checked like assign_block_id", () => {
    const writeRecurringNote = async (path: string): Promise<void> => {
      const setupResult = await callTool({
        client,
        name: "vault_write_note",
        args: {
          path,
          body: "## Habits\n\n- [ ] Stretch 🔁 every week 📅 2026-02-02 ^stretch\n- [ ] Other task ^taken\n",
        },
      })
      onTestFinished(async () => {
        await callTool({ client, name: "vault_delete_note", args: { path } })
      })
      expect(setupResult.isError).not.toBe(true)
    }

    it("vault_update_task with a next_block_id the note already holds", async () => {
      await writeRecurringNote("Projects/next-id-duplicate.md")

      const result = await callTool({
        client,
        name: "vault_update_task",
        args: {
          path: "Projects/next-id-duplicate.md",
          block_id: "stretch",
          status: "done",
          next_block_id: "taken",
        },
      })
      expectToolError(result, 'blockId "taken" already exists in this note')
    })

    it("vault_update_task with invalid next_block_id characters", async () => {
      await writeRecurringNote("Projects/next-id-characters.md")

      const result = await callTool({
        client,
        name: "vault_update_task",
        args: {
          path: "Projects/next-id-characters.md",
          block_id: "stretch",
          status: "done",
          next_block_id: "bad id!",
        },
      })
      expectToolError(
        result,
        'blockId "bad id!" contains invalid characters (allowed: letters, digits, hyphens)',
      )
    })
  })

  it("vault_update_task with a nonexistent block_id", async () => {
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "Projects/alpha.md",
        block_id: "nonexistent-block-id",
        status: "done",
      },
    })
    expectToolError(result, 'blockId "nonexistent-block-id" not found')
  })

  it("vault_update_task by a stale line whose expected_description names another task", async () => {
    await callTool({
      client,
      name: "vault_write_note",
      args: {
        path: "Projects/stale-line.md",
        body: "- [ ] First task\n- [ ] Second task\n",
      },
    })
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "Projects/stale-line.md",
        line: 2,
        expected_description: "First task",
        status: "done",
      },
    })
    expectToolError(
      result,
      'the task at line 2 in "Projects/stale-line.md" has a different description',
    )
  })

  it("vault_update_task with an empty expected_description for a task with text", async () => {
    await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Projects/empty-expected.md", body: "- [ ] Has text\n" },
    })
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "Projects/empty-expected.md",
        line: 1,
        expected_description: "",
        status: "done",
      },
    })
    expectToolError(
      result,
      'the task at line 1 in "Projects/empty-expected.md" has a different description',
    )
  })

  it("vault_create_task with duplicate block_id", async () => {
    const result = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "Projects/alpha.md",
        description: "Duplicate",
        block_id: "alpha-task-1",
        heading: "Tasks",
      },
    })
    expectToolError(result, 'blockId "alpha-task-1" already exists')
  })

  it("vault_create_task with invalid block_id characters", async () => {
    const result = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "Projects/alpha.md",
        description: "Bad id",
        block_id: "bad id!",
      },
    })
    expectToolError(result, "contains invalid characters")
  })

  it("vault_create_task on nonexistent note", async () => {
    const result = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "nonexistent.md",
        description: "Ghost",
        block_id: "ghost",
      },
    })
    expectToolError(result, "note not found")
  })

  it("vault_create_task on Kanban board without heading", async () => {
    const result = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "Projects/board.md",
        description: "No heading",
        block_id: "no-heading",
      },
    })
    expectToolError(result, "heading required for Kanban boards")
  })

  it("vault_create_task with an unrecognized recurrence rule", async () => {
    const result = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "Projects/alpha.md",
        description: "Bad rule",
        block_id: "bad-rule",
        recurrence: "whenever I remember",
      },
    })
    expectToolError(
      result,
      'unrecognized recurrence rule "whenever I remember" (use the Tasks plugin\'s natural language, e.g. "every week", "every 2 weeks when done")',
    )
  })

  it("vault_create_task with a date the calendar lacks", async () => {
    const result = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "Projects/alpha.md",
        description: "Bad date",
        block_id: "bad-date",
        due: "2026-02-30",
      },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: '[Error]: invalid date: due "2026-02-30" is not a calendar date. Pass a real date in YYYY-MM-DD format.',
        },
      ],
      isError: true,
    })
  })

  it("vault_update_task with a malformed date", async () => {
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "Projects/alpha.md",
        block_id: "alpha-task-1",
        due: "not-a-date",
      },
    })
    expect(result).toEqual({
      content: [{ type: "text", text: '[Error]: invalid date: due "not-a-date" (use YYYY-MM-DD)' }],
      isError: true,
    })
  })

  it("vault_update_task — cannot move a sub-task to a heading", async () => {
    // A sub-task on a board carries no block_id, so it is targeted by line
    const createResult = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "Projects/board.md",
        description: "Sub for error test",
        parent_block_id: "board-active-1",
      },
    })
    expect(createResult.isError).not.toBe(true)
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "Projects/board.md",
        line: JSON.parse(textContent(createResult)).line,
        heading: "Done",
      },
    })
    expectToolError(result, "cannot move a sub-task to a heading")
  })

  it("vault_update_task — cannot reposition a sub-task", async () => {
    const createResult = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "Projects/board.md",
        description: "Sub for position test",
        parent_block_id: "board-active-1",
      },
    })
    expect(createResult.isError).not.toBe(true)
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "Projects/board.md",
        line: JSON.parse(textContent(createResult)).line,
        position: 1,
      },
    })
    expectToolError(result, "cannot reposition a sub-task")
  })

  it("vault_update_task — cannot reorder above the first heading", async () => {
    const setupResult = await callTool({
      client,
      name: "vault_write_note",
      args: {
        path: "error-test-above-heading.md",
        body: "- [ ] Orphan task ^orphan-above\n\n## Later\n\n- [ ] Under a heading ^under-heading\n",
        properties: { title: "Above heading test" },
      },
    })
    onTestFinished(async () => {
      await callTool({
        client,
        name: "vault_delete_note",
        args: { path: "error-test-above-heading.md" },
      })
    })
    expect(setupResult.isError).not.toBe(true)

    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "error-test-above-heading.md",
        block_id: "orphan-above",
        position: 2,
      },
    })
    expectToolError(result, "cannot reorder a task that sits above the first heading")
  })

  it("vault_update_task — cannot reorder within an ambiguous heading", async () => {
    const setupResult = await callTool({
      client,
      name: "vault_write_note",
      args: {
        path: "error-test-dup-heading.md",
        body: "## Tasks\n\n- [ ] First ^dup-first\n\n## Tasks\n\n- [ ] Second ^dup-second\n",
        properties: { title: "Dup heading test" },
      },
    })
    onTestFinished(async () => {
      await callTool({
        client,
        name: "vault_delete_note",
        args: { path: "error-test-dup-heading.md" },
      })
    })
    expect(setupResult.isError).not.toBe(true)

    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "error-test-dup-heading.md",
        block_id: "dup-first",
        position: 2,
      },
    })
    expectToolError(result, 'cannot reorder within "Tasks"')
  })

  it("vault_create_task — description must be a single line", async () => {
    const result = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "Projects/board.md",
        description: "Line one\nLine two",
        block_id: "two-line-card",
        heading: "Active",
      },
    })
    expectToolError(result, "description must be a single line")
  })

  it("vault_update_task — add_subtasks items must be a single line", async () => {
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "Projects/board.md",
        block_id: "board-active-1",
        add_subtasks: ["Design", "Implement\nTest"],
      },
    })
    expectToolError(result, "addSubtasks items must be a single line")
  })

  it("vault_create_task with both parent_block_id and parent_line", async () => {
    const result = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "Projects/board.md",
        description: "Two parent locators",
        block_id: "two-parent-locators",
        parent_block_id: "board-active-1",
        parent_line: 11,
      },
    })
    expectToolError(result, "parentBlockId and parentLine are mutually exclusive")
  })

  it("vault_create_task with a parent_line and a heading", async () => {
    const result = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "Projects/board.md",
        description: "Conflicting locators",
        block_id: "conflicting-locators",
        parent_line: 11,
        heading: "Up Next",
      },
    })
    expectToolError(result, "parent and heading are mutually exclusive")
  })

  it("vault_update_task with neither block_id nor line", async () => {
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: { path: "Projects/alpha.md", status: "done" },
    })
    expectToolError(result, "exactly one of blockId or line is required")
  })

  it("vault_update_task with both block_id and line", async () => {
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "Projects/alpha.md",
        block_id: "alpha-task-1",
        line: 19,
        status: "done",
      },
    })
    expectToolError(result, "blockId and line are mutually exclusive")
  })

  it("vault_update_task rejects a NON_TASK checkbox", async () => {
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "Projects/status-registry.md",
        block_id: "forwarded-ref",
        status: "done",
      },
    })
    expectToolError(result, 'checkbox "[>]" is a NON_TASK status')
  })

  it("vault_update_task rejects a block_id inside a fenced code block", async () => {
    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "Projects/status-registry.md",
        block_id: "fenced-example",
        status: "done",
      },
    })
    expectToolError(result, "is inside a fenced code block or comment")
  })

  it("vault_create_task rejects a NON_TASK parent", async () => {
    const result = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "Projects/status-registry.md",
        description: "Child",
        block_id: "child-of-nontask",
        parent_block_id: "forwarded-ref",
      },
    })
    expectToolError(result, 'checkbox "[>]" is a NON_TASK status')
  })

  it("vault_create_task rejects a parent inside a fenced code block", async () => {
    const result = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "Projects/status-registry.md",
        description: "Child",
        block_id: "child-of-fenced",
        parent_block_id: "fenced-example",
      },
    })
    expectToolError(result, "is inside a fenced code block or comment")
  })
})

describe("block ids on Kanban sub-tasks", () => {
  const KANBAN_REASON =
    "the Kanban plugin copies an indented line's block ID onto its card when it saves the board"

  // Lines 6-9 of the written note: a card with a checklist item, then a card
  // whose own block id was copied onto its sub-task.
  const writeBoard = async (path: string): Promise<void> => {
    const setupResult = await callTool({
      client,
      name: "vault_write_note",
      args: {
        path,
        properties: { "kanban-plugin": "board" },
        body: "## Active\n\n- [ ] Card ^kb-card\n\t- [ ] Checklist item\n- [ ] Copied card ^kb-copied\n\t- [ ] Copied sub-task ^kb-copied\n",
      },
    })
    onTestFinished(async () => {
      await callTool({ client, name: "vault_delete_note", args: { path } })
    })
    expect(setupResult.isError).not.toBe(true)
  }

  it("vault_create_task without block_id on a top-level card", async () => {
    await writeBoard("Projects/kb-required.md")

    const result = await callTool({
      client,
      name: "vault_create_task",
      args: { path: "Projects/kb-required.md", description: "No id", heading: "Active" },
    })
    expectToolError(result, "blockId is required")
  })

  it("vault_create_task with block_id on a Kanban sub-task", async () => {
    await writeBoard("Projects/kb-create-sub.md")

    const result = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "Projects/kb-create-sub.md",
        description: "Sub",
        block_id: "kb-sub",
        parent_block_id: "kb-card",
      },
    })
    expectToolError(
      result,
      `blockId is not allowed on a sub-task on a Kanban board — ${KANBAN_REASON}`,
    )
  })

  it("vault_create_task with a checklist item ending in a block id on a Kanban board", async () => {
    await writeBoard("Projects/kb-create-checklist.md")

    const result = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "Projects/kb-create-checklist.md",
        description: "New card",
        block_id: "kb-new",
        heading: "Active",
        subtasks: ["Design ^kb-design"],
      },
    })
    expectToolError(
      result,
      `subtask "Design ^kb-design" ends in a block ID (^kb-design), which is not allowed on an indented line on a Kanban board — ${KANBAN_REASON}`,
    )
  })

  it("vault_create_task under a parent block id that ends two task lines", async () => {
    await writeBoard("Projects/kb-parent-ambiguous.md")

    const result = await callTool({
      client,
      name: "vault_create_task",
      args: {
        path: "Projects/kb-parent-ambiguous.md",
        description: "Sub",
        parent_block_id: "kb-copied",
      },
    })
    expectToolError(
      result,
      'parent task ambiguous: blockId "kb-copied" matches 2 task lines (8, 9)',
    )
  })

  it("vault_update_task with a block id that ends two task lines", async () => {
    await writeBoard("Projects/kb-update-ambiguous.md")

    const result = await callTool({
      client,
      name: "vault_update_task",
      args: { path: "Projects/kb-update-ambiguous.md", block_id: "kb-copied", status: "done" },
    })
    expectToolError(
      result,
      'blockId "kb-copied" matches 2 task lines (8, 9) in "Projects/kb-update-ambiguous.md"',
    )
  })

  it("vault_update_task assigning a block id to a Kanban sub-task", async () => {
    await writeBoard("Projects/kb-assign.md")

    const result = await callTool({
      client,
      name: "vault_update_task",
      args: { path: "Projects/kb-assign.md", line: 7, assign_block_id: "kb-item" },
    })
    expectToolError(
      result,
      `assignBlockId is not allowed on an indented line on a Kanban board — ${KANBAN_REASON}`,
    )
  })

  it("vault_update_task naming a next occurrence's block id from a Kanban sub-task", async () => {
    await writeBoard("Projects/kb-next-id.md")

    const result = await callTool({
      client,
      name: "vault_update_task",
      args: { path: "Projects/kb-next-id.md", line: 7, status: "done", next_block_id: "kb-next" },
    })
    expectToolError(
      result,
      `nextBlockId is not allowed on an indented line on a Kanban board — ${KANBAN_REASON}`,
    )
  })

  it("vault_update_task with a Kanban sub-task description ending in a block id", async () => {
    await writeBoard("Projects/kb-description.md")

    const result = await callTool({
      client,
      name: "vault_update_task",
      args: { path: "Projects/kb-description.md", line: 7, description: "Renamed ^kb-renamed" },
    })
    expectToolError(
      result,
      `description ends in a block ID (^kb-renamed), which is not allowed on an indented line on a Kanban board — ${KANBAN_REASON}`,
    )
  })

  it("vault_update_task adding a checklist item ending in a block id on a Kanban board", async () => {
    await writeBoard("Projects/kb-add-checklist.md")

    const result = await callTool({
      client,
      name: "vault_update_task",
      args: {
        path: "Projects/kb-add-checklist.md",
        block_id: "kb-card",
        add_subtasks: ["Test ^kb-test"],
      },
    })
    expectToolError(
      result,
      `subtask "Test ^kb-test" ends in a block ID (^kb-test), which is not allowed on an indented line on a Kanban board — ${KANBAN_REASON}`,
    )
  })
})

// ── Path extension errors ────────────────────────────────────

describe("path extension errors", () => {
  it("vault_read_note rejects paths without .md extension", async () => {
    const result = await callTool({
      client,
      name: "vault_read_note",
      args: { path: "Projects/alpha" },
    })
    expectToolError(result, 'path must end in ".md" (received "Projects/alpha")')
  })

  it("vault_write_note rejects paths without .md extension", async () => {
    const result = await callTool({
      client,
      name: "vault_write_note",
      args: { path: "Projects/plan", body: "content" },
    })
    expectToolError(result, 'path must end in ".md" (received "Projects/plan")')
  })

  it("vault_move_note rejects new_path without .md extension", async () => {
    const result = await callTool({
      client,
      name: "vault_move_note",
      args: { old_path: "Projects/alpha.md", new_path: "Projects/moved" },
    })
    expectToolError(result, 'path must end in ".md" (received "Projects/moved")')
  })

  it("vault_patch_note rejects paths without .md extension", async () => {
    const result = await callTool({
      client,
      name: "vault_patch_note",
      args: { path: "Projects/alpha", operation: "append", content: "text" },
    })
    expectToolError(result, 'path must end in ".md" (received "Projects/alpha")')
  })

  it("vault_replace_in_note rejects paths without .md extension", async () => {
    const result = await callTool({
      client,
      name: "vault_replace_in_note",
      args: { path: "Projects/alpha", old_text: "old", new_text: "new" },
    })
    expectToolError(result, 'path must end in ".md" (received "Projects/alpha")')
  })

  it("vault_delete_note rejects paths without .md extension", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "Projects/alpha" },
    })
    expectToolError(result, 'path must end in ".md" (received "Projects/alpha")')
  })

  it("vault_delete_span rejects paths without .md extension", async () => {
    const result = await callTool({
      client,
      name: "vault_delete_span",
      args: { path: "Projects/alpha", start_anchor: "anything" },
    })
    expectToolError(result, 'path must end in ".md" (received "Projects/alpha")')
  })

  it("vault_replace_span rejects paths without .md extension", async () => {
    const result = await callTool({
      client,
      name: "vault_replace_span",
      args: {
        path: "Projects/alpha",
        start_anchor: "anything",
        content: "replaced",
      },
    })
    expectToolError(result, 'path must end in ".md" (received "Projects/alpha")')
  })

  it("vault_insert_at_anchor rejects paths without .md extension", async () => {
    const result = await callTool({
      client,
      name: "vault_insert_at_anchor",
      args: {
        path: "Projects/alpha",
        anchor: "anything",
        position: "after",
        content: "inserted",
      },
    })
    expectToolError(result, 'path must end in ".md" (received "Projects/alpha")')
  })

  it("vault_update_properties rejects paths without .md extension", async () => {
    const result = await callTool({
      client,
      name: "vault_update_properties",
      args: { path: "Projects/alpha", properties: { status: "active" } },
    })
    expectToolError(result, 'path must end in ".md" (received "Projects/alpha")')
  })

  it("vault_move_note rejects old_path without extension", async () => {
    const result = await callTool({
      client,
      name: "vault_move_note",
      args: { old_path: "Projects/alpha", new_path: "Projects/moved.md" },
    })
    expectToolError(result, 'path must end in ".md" (received "Projects/alpha")')
  })

  it("vault_get_backlinks rejects a path without an extension", async () => {
    const result = await callTool({
      client,
      name: "vault_get_backlinks",
      args: { path: "Projects/alpha" },
    })
    expectToolError(
      result,
      'path must end in a file extension, such as ".md" (received "Projects/alpha")',
    )
  })

  it("vault_get_outgoing_links rejects paths without .md or .canvas extension", async () => {
    const result = await callTool({
      client,
      name: "vault_get_outgoing_links",
      args: { path: "Projects/alpha" },
    })
    expectToolError(result, 'path must end in ".md" or ".canvas" (received "Projects/alpha")')
  })

  it("vault_get_backlinks accepts .canvas paths", async () => {
    const result = await callTool({
      client,
      name: "vault_get_backlinks",
      args: { path: "Boards/test.canvas" },
    })
    expect(result.isError).not.toBe(true)
    expect(JSON.parse(textContent(result))).toEqual({
      path: "Boards/test.canvas",
      backlinks: [],
      count: 0,
    })
  })

  it("vault_get_outgoing_links accepts .canvas paths", async () => {
    const result = await callTool({
      client,
      name: "vault_get_outgoing_links",
      args: { path: "Boards/test.canvas" },
    })
    expect(result.isError).not.toBe(true)
    expect(JSON.parse(textContent(result))).toEqual({
      path: "Boards/test.canvas",
      outgoing_links: [],
      count: 0,
    })
  })
})

// ── Startup validation ─────────────────────────────────────

describe("startup validation", () => {
  it("rejects a path-prefixed PUBLIC_URL at boot", async () => {
    const port = await freePort()
    const { exitCode, stderr } = await startServerExpectingFailure(port, {
      PUBLIC_URL: `http://127.0.0.1:${port}/vault/`,
    })
    expect(exitCode).toBe(1)
    expect(stderr).toContain("PUBLIC_URL must be a bare origin — path prefixes are not supported")
  }, 15_000)

  it("rejects a non-http(s) PUBLIC_URL at boot", async () => {
    const port = await freePort()
    const { exitCode, stderr } = await startServerExpectingFailure(port, {
      PUBLIC_URL: `htps://127.0.0.1:${port}`,
    })
    expect(exitCode).toBe(1)
    expect(stderr).toContain("PUBLIC_URL must be an http:// or https:// URL")
  }, 15_000)

  it("rejects a plain http PUBLIC_URL that names another machine at boot", async () => {
    const port = await freePort()
    const { exitCode, stderr } = await startServerExpectingFailure(port, {
      PUBLIC_URL: `http://192.168.1.20:${port}`,
    })
    expect(exitCode).toBe(1)
    expect(stderr).toContain("PUBLIC_URL must be https, or http://localhost with your port")
  }, 15_000)

  it("rejects a PUBLIC_URL with a query string at boot", async () => {
    const port = await freePort()
    const { exitCode, stderr } = await startServerExpectingFailure(port, {
      PUBLIC_URL: `http://127.0.0.1:${port}?debug=1`,
    })
    expect(exitCode).toBe(1)
    expect(stderr).toContain("PUBLIC_URL must be a bare origin — no query string or fragment")
  }, 15_000)
})

// ── Trash config read failure ────────────────────────────────
//
// Boots its own server, because a malformed app.json would change the
// outcome of every delete on the shared one.

/** A server's structured stdout log, one parsed entry per line. */
const parseLogEntries = (stdout: string): Record<string, unknown>[] => {
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line): Record<string, unknown> => JSON.parse(line))
}

describe("cannot read trash config", () => {
  it("a malformed app.json refuses the delete and logs the cause with the request's context", async () => {
    const server = await startServer(await freePort())
    onTestFinished(() => server.cleanup())
    const malformedAppConfig = "not valid json{{{"
    await writeFile(join(server.vaultPath, ".obsidian", "app.json"), malformedAppConfig, "utf8")
    const ownClient = await createTestClient(server.port)
    onTestFinished(() => ownClient.close())

    await callTool({
      client: ownClient,
      name: "vault_write_note",
      args: { path: "Scratch/malformed-config.md", body: "still here" },
    })
    const canvasContentBefore = '{"nodes":[],"edges":[]}'
    await callTool({
      client: ownClient,
      name: "vault_write_file",
      args: { path: "Scratch/malformed-config.canvas", content: canvasContentBefore },
    })
    const deleteResult = await callTool({
      client: ownClient,
      name: "vault_delete_note",
      args: { path: "Scratch/malformed-config.md" },
    })
    const deleteFileResult = await callTool({
      client: ownClient,
      name: "vault_delete_file",
      args: { path: "Scratch/malformed-config.canvas" },
    })

    // Asserting the whole result keeps the cause out of every part of it: the
    // text, any further content block, and any other field.
    expect(deleteResult).toEqual({
      content: [
        { type: "text", text: "[Error]: cannot read trash config from .obsidian/app.json" },
      ],
      isError: true,
    })
    expect(deleteFileResult).toEqual(deleteResult)
    await expect(
      readFile(join(server.vaultPath, "Scratch", "malformed-config.md"), "utf8"),
    ).resolves.toBe("still here\n")
    await expect(
      readFile(join(server.vaultPath, "Scratch", "malformed-config.canvas"), "utf8"),
    ).resolves.toBe(canvasContentBefore)

    // The server's stdout arrives through a pipe, so the log line can land
    // after the tool result; a half-received line fails to parse and retries.
    const { deleteCallLog, readFailureLog } = await vi.waitFor(() => {
      const logEntries = parseLogEntries(server.stdout())
      const loggedReadFailure = logEntries.find(
        (logEntry) => logEntry.message === "cannot read trash config",
      )

      if (!loggedReadFailure) {
        throw new Error("the read failure is not logged yet")
      }

      return {
        deleteCallLog: logEntries.find(
          (logEntry) => logEntry.message === "tool_call" && logEntry.tool === "vault_delete_note",
        ),
        readFailureLog: loggedReadFailure,
      }
    }, SERVER_LOG_WAIT)

    // The delete's own tool_call line carries the context the warning must
    // share. The type checks keep that comparison from passing on undefined.
    expect(typeof deleteCallLog?.requestId).toBe("number")
    expect(typeof deleteCallLog?.sessionId).toBe("string")
    expect({
      error: readFailureLog.error,
      tool: readFailureLog.tool,
      requestId: readFailureLog.requestId,
      sessionId: readFailureLog.sessionId,
    }).toEqual({
      error: `[SyntaxError]: ${jsonParseFailureMessage(malformedAppConfig)}`,
      tool: "vault_delete_note",
      requestId: deleteCallLog?.requestId,
      sessionId: deleteCallLog?.sessionId,
    })
  }, 30_000)
})

describe("cannot read daily notes config", () => {
  it("an unreadable daily-notes.json refuses delete, move and the undo of a move until it is repaired", async () => {
    const server = await startServer(await freePort())
    onTestFinished(() => server.cleanup())
    const dailyNotesConfigPath = join(server.vaultPath, ".obsidian", "daily-notes.json")
    await writeFile(dailyNotesConfigPath, JSON.stringify({ folder: "Journal" }), "utf8")
    const ownClient = await createTestClient(server.port)
    onTestFinished(() => ownClient.close())
    for (const path of ["Journal/entry.md", "Scratch/keep.md"]) {
      await callTool({ client: ownClient, name: "vault_write_note", args: { path, body: "kept" } })
    }
    await callTool({
      client: ownClient,
      name: "vault_write_file",
      args: { path: "Scratch/keep.canvas", content: "{}" },
    })
    await callTool({
      client: ownClient,
      name: "vault_write_note",
      args: { path: "Scratch/before.md", body: "kept" },
    })
    const moved = await callTool({
      client: ownClient,
      name: "vault_move_note",
      args: { old_path: "Scratch/before.md", new_path: "Scratch/after.md" },
    })
    const { operation_id: moveId } = JSON.parse(textContent(moved))

    // A refused delete while the file is valid: the folder has been read once.
    const refusedWhileValid = await callTool({
      client: ownClient,
      name: "vault_delete_note",
      args: { path: "Journal/entry.md" },
    })
    expect(textContent(refusedWhileValid)).toBe(
      '[Error]: cannot delete protected path "Journal/entry.md"',
    )

    await writeFile(dailyNotesConfigPath, "", "utf8")

    const deleteWhileUnreadable = await callTool({
      client: ownClient,
      name: "vault_delete_note",
      args: { path: "Scratch/keep.md" },
    })
    const moveWhileUnreadable = await callTool({
      client: ownClient,
      name: "vault_move_note",
      args: { old_path: "Scratch/keep.md", new_path: "Scratch/moved.md" },
    })
    const deleteFileWhileUnreadable = await callTool({
      client: ownClient,
      name: "vault_delete_file",
      args: { path: "Scratch/keep.canvas" },
    })
    const moveFileWhileUnreadable = await callTool({
      client: ownClient,
      name: "vault_move_file",
      args: { old_path: "Scratch/keep.canvas", new_path: "Scratch/moved.canvas" },
    })
    const undoMoveWhileUnreadable = await callTool({
      client: ownClient,
      name: "vault_undo_operation",
      args: { operation_id: moveId },
    })

    // Asserting the whole result keeps the cause out of every part of it.
    expect(deleteWhileUnreadable).toEqual({
      content: [
        {
          type: "text",
          text: "[Error]: cannot read daily notes config from .obsidian/daily-notes.json",
        },
      ],
      isError: true,
    })
    expect(moveWhileUnreadable).toEqual(deleteWhileUnreadable)
    expect(deleteFileWhileUnreadable).toEqual(deleteWhileUnreadable)
    expect(moveFileWhileUnreadable).toEqual(deleteWhileUnreadable)
    expect(undoMoveWhileUnreadable).toEqual(deleteWhileUnreadable)
    await expect(readFile(join(server.vaultPath, "Scratch", "after.md"), "utf8")).resolves.toBe(
      "kept\n",
    )
    await expect(readFile(join(server.vaultPath, "Scratch", "keep.canvas"), "utf8")).resolves.toBe(
      "{}",
    )
    await expect(readFile(join(server.vaultPath, "Scratch", "keep.md"), "utf8")).resolves.toBe(
      "kept\n",
    )
    await expect(readFile(join(server.vaultPath, "Journal", "entry.md"), "utf8")).resolves.toBe(
      "kept\n",
    )
    await expect(readFile(join(server.vaultPath, "Scratch", "moved.md"), "utf8")).rejects.toThrow(
      "ENOENT",
    )

    await writeFile(dailyNotesConfigPath, JSON.stringify({ folder: "Journal" }), "utf8")

    const deleteAfterRepair = await callTool({
      client: ownClient,
      name: "vault_delete_note",
      args: { path: "Scratch/keep.md" },
    })

    expect(deleteAfterRepair.isError).not.toBe(true)
    expect(textContent(deleteAfterRepair)).toBe(
      "Moved Scratch/keep.md to trash (.trash/Scratch/keep.md)",
    )

    const undoMoveAfterRepair = await callTool({
      client: ownClient,
      name: "vault_undo_operation",
      args: { operation_id: moveId },
    })

    expect(JSON.parse(textContent(undoMoveAfterRepair))).toEqual({
      operation_id: expect.stringMatching(UUID_PATTERN),
      undone_operation: {
        operation_id: moveId,
        changed_at: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
        tool: "vault_move_note",
        app: "integration-test",
      },
      files_undone: 1,
      files_not_undone: 0,
      files_unchanged: 0,
      not_undone: [],
      undone: [{ path: "Scratch/after.md", action: "moved_back", new_path: "Scratch/before.md" }],
    })

    // The warning carries the delete's request context, as the trash reader's does.
    const { deleteCallLog, readFailureLog } = await vi.waitFor(() => {
      const logEntries = parseLogEntries(server.stdout())
      const loggedReadFailure = logEntries.find(
        (logEntry) => logEntry.message === "cannot read daily notes config",
      )

      if (!loggedReadFailure) {
        throw new Error("the read failure is not logged yet")
      }

      return {
        deleteCallLog: logEntries.find(
          (logEntry) =>
            logEntry.message === "tool_call" &&
            logEntry.tool === "vault_delete_note" &&
            logEntry.path === "Scratch/keep.md",
        ),
        readFailureLog: loggedReadFailure,
      }
    }, SERVER_LOG_WAIT)

    expect(typeof deleteCallLog?.requestId).toBe("number")
    expect({
      error: readFailureLog.error,
      tool: readFailureLog.tool,
      requestId: readFailureLog.requestId,
    }).toEqual({
      error: `[SyntaxError]: ${jsonParseFailureMessage("")}`,
      tool: "vault_delete_note",
      requestId: deleteCallLog?.requestId,
    })
  }, 30_000)
})

// ── Empty tag inputs ─────────────────────────────────────────

describe("tag must not be empty", () => {
  const EMPTY_TAG_MESSAGE = '[Error]: tag must not be empty after its leading "#"'

  it("vault_search_by_tag rejects a tag that is only a #", async () => {
    const result = await callTool({ client, name: "vault_search_by_tag", args: { tag: "#" } })
    expect(result).toEqual({
      content: [{ type: "text", text: EMPTY_TAG_MESSAGE }],
      isError: true,
    })
  })

  it("vault_search rejects a tags filter entry that is only a #", async () => {
    const result = await callTool({
      client,
      name: "vault_search",
      args: { query: "note", filters: { tags: ["#"] } },
    })
    expect(result).toEqual({
      content: [{ type: "text", text: EMPTY_TAG_MESSAGE }],
      isError: true,
    })
  })

  it("vault_list_tasks rejects a tag that is only a #", async () => {
    const result = await callTool({ client, name: "vault_list_tasks", args: { tag: "#" } })
    expect(result).toEqual({
      content: [{ type: "text", text: EMPTY_TAG_MESSAGE }],
      isError: true,
    })
  })
})

// ── Date filter values ───────────────────────────────────────

describe("date filter values", () => {
  it("vault_search rejects a date filter not in YYYY-MM-DD form", async () => {
    const result = await callTool({
      client,
      name: "vault_search",
      args: { query: "note", filters: { modified: { after: "yesterday" } } },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: '[Error]: invalid modified.after date: "yesterday". Use YYYY-MM-DD (e.g. 2026-07-03).',
        },
      ],
      isError: true,
    })
  })

  it("vault_search rejects a date filter naming a day the calendar lacks", async () => {
    const result = await callTool({
      client,
      name: "vault_search",
      args: { query: "note", filters: { created: { on: "2026-02-30" } } },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: '[Error]: created.on date "2026-02-30" is not a calendar date. Pass a real date in YYYY-MM-DD format.',
        },
      ],
      isError: true,
    })
  })

  it("vault_list_tasks rejects a date filter not in YYYY-MM-DD form", async () => {
    const result = await callTool({
      client,
      name: "vault_list_tasks",
      args: { due: { before: "July 3rd" } },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: '[Error]: invalid due.before date: "July 3rd". Use YYYY-MM-DD (e.g. 2026-07-03).',
        },
      ],
      isError: true,
    })
  })

  it("vault_list_tasks rejects a date filter naming a day the calendar lacks", async () => {
    const result = await callTool({
      client,
      name: "vault_list_tasks",
      args: { done: { after: "2026-04-31" } },
    })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: '[Error]: done.after date "2026-04-31" is not a calendar date. Pass a real date in YYYY-MM-DD format.',
        },
      ],
      isError: true,
    })
  })
})

// ── Damaged index rows ───────────────────────────────────────

const INDEX_REMEDY =
  "The server's search index could not be read; the call was not at fault. Retry once; if it fails again, tell the server's owner."

// Which layer reports a damaged tags column depends on who reads it first:
// - a tag filter (vault_search's tags filter, vault_search_by_tag) reads the
//   column in SQL, where SQLite's JSON functions reject '{' (not JSON) with a
//   SqliteError and the fold_tag function rejects the 42 in '[42]' with an
//   IndexIntegrityError;
// - the JavaScript row parsers, which vault_list_tags also runs over every
//   stored tags column, reject '{', '{}' and '[42]' with an IndexIntegrityError.
describe("a damaged index row carries the index remedy", () => {
  /** A server of this block's own, so corrupting its index never reaches the
   *  shared server; the index file is opened from the test through a second
   *  connection, the way an outside process would damage it. */
  const startServerWithOpenIndex = async (): Promise<{
    ownClient: Client
    index: InstanceType<typeof Database>
  }> => {
    const port = await freePort()
    const server = await startServer(port)
    const ownClient = await createTestClient(port)
    const index = new Database(join(server.dataDir, "search.db"))
    index.pragma("busy_timeout = 5000")
    onTestFinished(async () => {
      index.close()
      await ownClient.close()
      await server.cleanup()
    })
    return { ownClient, index }
  }

  it("vault_list_tags on a tags column that is not JSON returns the integrity error with the remedy", async () => {
    const { ownClient, index } = await startServerWithOpenIndex()
    // The same call works before the row is damaged, so the failure below
    // comes from the damage and not from the call
    const before = await callTool({ client: ownClient, name: "vault_list_tags", args: {} })
    expect(before.isError).toBeUndefined()

    index.prepare("UPDATE notes SET tags = '{' WHERE path = ?").run("Orphan Note.md")

    const result = await callTool({ client: ownClient, name: "vault_list_tags", args: {} })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[IndexIntegrityError]: JSON column is not JSON: {. ${INDEX_REMEDY}`,
        },
      ],
      isError: true,
    })
  }, 30_000)

  it("vault_recent_notes on a tags column of the wrong shape returns the integrity error with the remedy", async () => {
    const { ownClient, index } = await startServerWithOpenIndex()
    const before = await callTool({ client: ownClient, name: "vault_recent_notes", args: {} })
    expect(before.isError).toBeUndefined()

    index.prepare("UPDATE notes SET tags = '{}' WHERE path = ?").run("Orphan Note.md")

    const result = await callTool({ client: ownClient, name: "vault_recent_notes", args: {} })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[IndexIntegrityError]: expected string[] from JSON column, got: {}. ${INDEX_REMEDY}`,
        },
      ],
      isError: true,
    })
  }, 30_000)

  it("vault_list_tags on a tags column holding a number returns the integrity error with the remedy", async () => {
    const { ownClient, index } = await startServerWithOpenIndex()
    const before = await callTool({ client: ownClient, name: "vault_list_tags", args: {} })
    expect(before.isError).toBeUndefined()

    index.prepare("UPDATE notes SET tags = '[42]' WHERE path = ?").run("Orphan Note.md")

    const result = await callTool({ client: ownClient, name: "vault_list_tags", args: {} })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[IndexIntegrityError]: expected string[] from JSON column, got: [42]. ${INDEX_REMEDY}`,
        },
      ],
      isError: true,
    })
  }, 30_000)

  it("vault_search with a tags filter over a tags column that is not JSON returns the SQLite error with the remedy", async () => {
    const { ownClient, index } = await startServerWithOpenIndex()
    const searchArgs = { query: "incoming links", filters: { tags: ["test"] } }
    const before = await callTool({ client: ownClient, name: "vault_search", args: searchArgs })
    expect(before.isError).toBeUndefined()

    index.prepare("UPDATE notes SET tags = '{' WHERE path = ?").run("Orphan Note.md")

    const result = await callTool({ client: ownClient, name: "vault_search", args: searchArgs })
    expect(result).toEqual({
      content: [{ type: "text", text: `[SqliteError]: malformed JSON. ${INDEX_REMEDY}` }],
      isError: true,
    })
  }, 30_000)

  it("vault_move_file whose backlinks query finds no links table returns the SQLite error with the remedy and moves nothing", async () => {
    const { ownClient, index } = await startServerWithOpenIndex()
    const moveArgs = { old_path: "test-data.txt", new_path: "Scratch/moved-data.txt" }

    index.exec("DROP TABLE links")

    const result = await callTool({ client: ownClient, name: "vault_move_file", args: moveArgs })
    expect(result).toEqual({
      content: [{ type: "text", text: `[SqliteError]: no such table: links. ${INDEX_REMEDY}` }],
      isError: true,
    })
    const sourceAfter = await callTool({
      client: ownClient,
      name: "vault_read_file",
      args: { path: "test-data.txt", start_line: 1, limit: 1 },
    })
    expect(sourceAfter.isError).toBeUndefined()
  }, 30_000)

  it("vault_search_by_tag over a tags column that is not JSON returns the SQLite error with the remedy", async () => {
    const { ownClient, index } = await startServerWithOpenIndex()
    const tagArgs = { tag: "test" }
    const before = await callTool({ client: ownClient, name: "vault_search_by_tag", args: tagArgs })
    expect(before.isError).toBeUndefined()

    index.prepare("UPDATE notes SET tags = '{' WHERE path = ?").run("Orphan Note.md")

    const result = await callTool({ client: ownClient, name: "vault_search_by_tag", args: tagArgs })
    expect(result).toEqual({
      content: [{ type: "text", text: `[SqliteError]: malformed JSON. ${INDEX_REMEDY}` }],
      isError: true,
    })
  }, 30_000)

  it("vault_search with a tags filter over a tags column holding a number returns the integrity error with the remedy", async () => {
    const { ownClient, index } = await startServerWithOpenIndex()
    const searchArgs = { query: "incoming links", filters: { tags: ["test"] } }
    const before = await callTool({ client: ownClient, name: "vault_search", args: searchArgs })
    expect(before.isError).toBeUndefined()

    index.prepare("UPDATE notes SET tags = '[42]' WHERE path = ?").run("Orphan Note.md")

    const result = await callTool({ client: ownClient, name: "vault_search", args: searchArgs })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[IndexIntegrityError]: expected a string tag, got: 42. ${INDEX_REMEDY}`,
        },
      ],
      isError: true,
    })
  }, 30_000)

  // Embeddings are off in this server, so only the keyword leg reads the
  // note's row, and no other leg can raise the error.
  it("vault_search matching a note whose tags column has the wrong shape returns the integrity error with the remedy", async () => {
    const { ownClient, index } = await startServerWithOpenIndex()
    const searchArgs = { query: "incoming links" }
    const before = await callTool({ client: ownClient, name: "vault_search", args: searchArgs })
    expect(before.isError).toBeUndefined()

    index.prepare("UPDATE notes SET tags = '{}' WHERE path = ?").run("Orphan Note.md")

    const result = await callTool({ client: ownClient, name: "vault_search", args: searchArgs })
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[IndexIntegrityError]: expected string[] from JSON column, got: {}. ${INDEX_REMEDY}`,
        },
      ],
      isError: true,
    })
  }, 30_000)
})

// ── Upload links ─────────────────────────────────────────────

// It runs on its own server: a refused upload leaves its link open, and the
// tests below count the open links.
it("answers an upload to a new name holding a colon with the refusal", async () => {
  const server = await startServer(await freePort(), { UPLOAD_LINKS_ENABLED: "true" })
  onTestFinished(() => server.cleanup())
  const client = await createTestClient(server.port)
  onTestFinished(() => client.close())
  const namesBefore = await readdir(server.vaultPath)
  const linkResult = await callTool({
    client,
    name: "vault_get_upload_link",
    args: { path: "Uploads/scan 10:30.csv" },
  })
  const link = z
    .object({ url: z.string(), headers: z.object({ Authorization: z.string() }) })
    .parse(JSON.parse(textContent(linkResult)))

  const answer = await fetch(link.url, { method: "PUT", headers: link.headers, body: "a,b\n" })

  expect({ status: answer.status, text: await answer.text() }).toEqual({
    status: 400,
    text: `[Error]: ${colonNameMessage("Uploads/scan 10:30.csv")}\n`,
  })
  await expect(readdir(server.vaultPath)).resolves.toEqual(namesBefore)
}, 30_000)

describe("refusals on a server that serves upload links", () => {
  let linkClient: Client
  let linkCleanup: (() => Promise<void>) | undefined
  let linkVaultPath: string

  beforeAll(async () => {
    const server = await startServer(await freePort(), { UPLOAD_LINKS_ENABLED: "true" })
    linkCleanup = server.cleanup
    linkVaultPath = server.vaultPath
    linkClient = await createTestClient(server.port)
  }, 30_000)

  afterAll(async () => {
    try {
      if (linkClient) await linkClient.close()
    } finally {
      if (linkCleanup) await linkCleanup()
    }
  })

  const requestLink = (path: string): Promise<CallToolResult> => {
    return callTool({ client: linkClient, name: "vault_get_upload_link", args: { path } })
  }

  it.each([
    {
      label: "a markdown note",
      path: () => "Projects/alpha.MD",
      text: () => '[Error]: not a file: "Projects/alpha.MD" is a markdown note',
    },
    {
      label: "an absolute path",
      path: () => `${linkVaultPath}/scan.pdf`,
      text: () =>
        `[Error]: absolute path blocked: "${linkVaultPath}/scan.pdf" must be vault-relative`,
    },
    {
      label: "a path outside the vault",
      path: () => "../scan.pdf",
      text: () => '[Error]: path traversal blocked: "../scan.pdf" escapes vault root',
    },
    {
      label: "a hidden path",
      path: () => ".obsidian/scan.pdf",
      text: () =>
        '[Error]: hidden path blocked: ".obsidian/scan.pdf" targets a hidden file or folder',
    },
  ])("refuses $label", async ({ path, text }) => {
    const result = await requestLink(path())

    expect(result).toEqual({ content: [{ type: "text", text: text() }], isError: true })
  })

  it("refuses a path longer than any filesystem accepts", async () => {
    // 4,096 bytes, one more than the longest path Linux accepts
    const pathOverLimit = `${"a".repeat(4096 - 4)}.pdf`

    const result = await requestLink(pathOverLimit)

    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: ENAMETOOLONG: name too long, '${pathOverLimit}'. ${PATH_TOO_LONG_REMEDY}`,
        },
      ],
      isError: true,
    })
  })

  it("refuses an 11th link while 10 are open", async () => {
    for (let linkIndex = 0; linkIndex < 10; linkIndex += 1) {
      const result = await requestLink(`Scratch/upload-${linkIndex}.png`)

      if (result.isError) throw new Error(`link ${linkIndex} was refused: ${textContent(result)}`)
    }

    const result = await requestLink("Scratch/one-too-many.png")

    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: "[Error]: 10 upload links are already waiting or being uploaded; use one, or wait for one to expire",
        },
      ],
      isError: true,
    })
  }, 30_000)

  it("refuses a move that gives an image over the text-write limit another kind", async () => {
    // One byte over 5 MiB, the largest file a client can write as text
    const imageBytes = Buffer.alloc(5 * 1024 * 1024 + 1)
    await writeFile(join(linkVaultPath, "large-photo.png"), imageBytes)

    const result = await callTool({
      client: linkClient,
      name: "vault_move_file",
      args: { old_path: "large-photo.png", new_path: "large-photo.txt" },
    })

    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: '[Error]: cannot move "large-photo.png" to "large-photo.txt": it is 5242881 bytes, and an image or PDF over 5242880 bytes keeps an image or PDF extension',
        },
      ],
      isError: true,
    })
  })
})

// ── Version history ──────────────────────────────────────────

describe("version history refusals", () => {
  const UNKNOWN_OPERATION = "0b6f0c0e-5d0a-4c55-9d1e-3f1f6a1c2b7d"
  const VERSION_TOOLS = ["vault_list_versions", "vault_read_version", "vault_restore_version"]

  /** Runs a tool that changes a file and returns the operation it recorded. */
  const changeFile = async (
    tool: string,
    args: Record<string, unknown>,
    path: string,
  ): Promise<string> => {
    const changed = await callTool({ client, name: tool, args })

    if (changed.isError) throw new Error(textContent(changed))
    const listing = await callTool({ client, name: "vault_list_versions", args: { path } })
    const { versions } = z
      .object({ versions: z.array(z.object({ operation_id: z.string() })) })
      .parse(JSON.parse(textContent(listing)))
    const [newestVersion] = versions

    if (!newestVersion) throw new Error(`no version of ${path}`)
    return newestVersion.operation_id
  }

  /** Overwrites a note planted with `text`, so that `text` is a version of it. */
  const overwritePlantedNote = async (path: string, text: string): Promise<string> => {
    await plantNote(path, text)
    return changeFile("vault_write_note", { path, body: "new\n", overwrite: true }, path)
  }

  it.each(VERSION_TOOLS)("%s refuses an absolute, a traversing and a hidden path", async (name) => {
    const callWith = (path: string): Promise<CallToolResult> => {
      return callTool({ client, name, args: { path, operation_id: UNKNOWN_OPERATION } })
    }

    expect(await callWith("/etc/plan.md")).toEqual(
      toolErrorResult('[Error]: absolute path blocked: "/etc/plan.md" must be vault-relative'),
    )
    expect(await callWith("../plan.md")).toEqual(
      toolErrorResult('[Error]: path traversal blocked: "../plan.md" escapes vault root'),
    )
    expect(await callWith(".trash/plan.md")).toEqual(
      toolErrorResult(
        '[Error]: hidden path blocked: ".trash/plan.md" targets a hidden file or folder',
      ),
    )
  })

  it.each(VERSION_TOOLS)("%s gives a filesystem error with its code and remedy", async (name) => {
    const pathOverLimit = `${"a/".repeat(2_100)}plan.md`

    expect(
      await callTool({
        client,
        name,
        args: { path: pathOverLimit, operation_id: UNKNOWN_OPERATION },
      }),
    ).toEqual(
      toolErrorResult(
        `[Error]: ENAMETOOLONG: name too long, '${pathOverLimit}'. ${PATH_TOO_LONG_REMEDY}`,
      ),
    )
  })

  it.each(["vault_read_version", "vault_restore_version"])(
    "%s refuses an operation that is not in the path's history",
    async (name) => {
      expect(
        await callTool({
          client,
          name,
          args: { path: "Projects/alpha.md", operation_id: UNKNOWN_OPERATION },
        }),
      ).toEqual(
        toolErrorResult(
          `[Error]: no such version: operation "${UNKNOWN_OPERATION}" is not in the history of "Projects/alpha.md"`,
        ),
      )
    },
  )

  it.each(["vault_read_version", "vault_restore_version"])(
    "%s refuses the operation that created a file, and one on an image",
    async (name) => {
      const notePath = `versions-created-${name}.md`
      const imagePath = `versions-image-${name}.png`
      onTestFinished(() => rm(join(serverVaultPath, notePath), { force: true }))
      const createOperation = await changeFile(
        "vault_write_note",
        { path: notePath, body: "new\n" },
        notePath,
      )
      await writeFile(join(serverVaultPath, imagePath), Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"))
      const deleteOperation = await changeFile("vault_delete_file", { path: imagePath }, imagePath)

      expect(
        await callTool({
          client,
          name,
          args: { path: notePath, operation_id: createOperation },
        }),
      ).toEqual(
        toolErrorResult(
          `[Error]: no earlier text: operation "${createOperation}" created "${notePath}"`,
        ),
      )
      expect(
        await callTool({
          client,
          name,
          args: { path: imagePath, operation_id: deleteOperation },
        }),
      ).toEqual(
        toolErrorResult(
          `[Error]: no earlier text: "${imagePath}" was an image, a PDF, another file that is not UTF-8 text, or larger than 5 MiB, and no version of those is kept`,
        ),
      )
    },
  )

  it("vault_read_version refuses a whole version over 100 KiB, and a start line past its end", async () => {
    const path = "versions-large.md"
    const operationId = await overwritePlantedNote(path, `${"a".repeat(99)}\n`.repeat(1_100))
    const readVersion = (args: Record<string, unknown>): Promise<CallToolResult> => {
      return callTool({
        client,
        name: "vault_read_version",
        args: { path, operation_id: operationId, ...args },
      })
    }

    expect(await readVersion({})).toEqual(
      toolErrorResult(
        `[Error]: text output too large: "${path}" renders to 110000 bytes (cap 102400 bytes)`,
      ),
    )
    expect(await readVersion({ start_line: 1_101 })).toEqual(
      toolErrorResult(`[Error]: start line past the end: "${path}" renders to 1100 lines`),
    )
  })

  it("vault_restore_version refuses a file changed outside the server until overwrite is set", async () => {
    const path = "versions-changed.md"
    const operationId = await overwritePlantedNote(path, "first\n")
    await writeFile(join(serverVaultPath, path), "from Obsidian\n")
    const restore = (args: Record<string, unknown>): Promise<CallToolResult> => {
      return callTool({
        client,
        name: "vault_restore_version",
        args: { path, operation_id: operationId, ...args },
      })
    }

    expect(await restore({})).toEqual(
      toolErrorResult(
        `[Error]: changed since the last recorded change: "${path}" is not as this server left it, so somebody changed it in Obsidian or another program`,
      ),
    )
    expect(await restore({ overwrite: true })).toEqual({
      content: [{ type: "text", text: `Restored ${path} (6 bytes)` }],
    })
  })

  it("vault_restore_version refuses a file whose content it could not keep, a folder and a broken link", async () => {
    const plantFile = async (path: string, content: string | Buffer): Promise<void> => {
      await writeFile(join(serverVaultPath, path), content)
      onTestFinished(() => rm(join(serverVaultPath, path), { recursive: true, force: true }))
    }
    const deletePlantedFile = async (path: string): Promise<string> => {
      await plantFile(path, "a,b\n")
      return changeFile("vault_delete_file", { path }, path)
    }
    const restore = (path: string, operationId: string): Promise<CallToolResult> => {
      return callTool({
        client,
        name: "vault_restore_version",
        args: { path, operation_id: operationId, overwrite: true },
      })
    }
    const binaryOperation = await deletePlantedFile("versions-binary.csv")
    const folderOperation = await deletePlantedFile("versions-folder.csv")
    const linkOperation = await deletePlantedFile("versions-link.csv")
    await writeFile(join(serverVaultPath, "versions-binary.csv"), Buffer.from([0, 1, 2]))
    await mkdir(join(serverVaultPath, "versions-folder.csv"))
    await symlink("missing.csv", join(serverVaultPath, "versions-link.csv"))

    expect(await restore("versions-binary.csv", binaryOperation)).toEqual(
      toolErrorResult(
        '[Error]: cannot restore "versions-binary.csv": what is there now is a folder, is not UTF-8 text or is larger than 5 MiB, so no version of it could be kept',
      ),
    )
    expect(await restore("versions-folder.csv", folderOperation)).toEqual(
      toolErrorResult(
        '[Error]: cannot restore "versions-folder.csv": what is there now is a folder, is not UTF-8 text or is larger than 5 MiB, so no version of it could be kept',
      ),
    )
    expect(await restore("versions-link.csv", linkOperation)).toEqual(
      toolErrorResult('[Error]: not a file: "versions-link.csv" is a link that leads nowhere'),
    )
  })

  const undoOperation = (operationId: string): Promise<CallToolResult> => {
    const args = { operation_id: operationId }
    return callTool({ client, name: "vault_undo_operation", args })
  }

  /** Moves a planted note and returns the operation of the move. */
  const movePlantedNote = async (oldPath: string, newPath: string): Promise<string> => {
    await plantNote(oldPath, "Body.\n")
    onTestFinished(() => rm(join(serverVaultPath, newPath), { force: true }))
    return changeFile("vault_move_note", { old_path: oldPath, new_path: newPath }, newPath)
  }

  it("vault_undo_operation refuses an operation the history does not hold", async () => {
    expect(await undoOperation(UNKNOWN_OPERATION)).toEqual(
      toolErrorResult(`[Error]: no such operation: "${UNKNOWN_OPERATION}"`),
    )
  })

  it("vault_undo_operation refuses an operation that is being undone", async () => {
    // Enough notes that the first undo still runs when the second call arrives
    const notePaths = Array.from({ length: 300 }, (_unused, index) => `undo-busy/${index}.md`)
    await mkdir(join(serverVaultPath, "undo-busy"))
    onTestFinished(() => rm(join(serverVaultPath, "undo-busy"), { recursive: true }))
    await Promise.all(
      notePaths.map((path) => writeFile(join(serverVaultPath, path), "Body #undo-busy\n")),
    )
    const renameId = await changeFile(
      "vault_rename_tag",
      { from: "undo-busy", to: "undo-busy-renamed" },
      "undo-busy/0.md",
    )

    const results = await Promise.all([undoOperation(renameId), undoOperation(renameId)])

    expect(results.filter((result) => result.isError)).toEqual([
      toolErrorResult(`[Error]: operation "${renameId}" is still running or being undone`),
    ])
  })

  it("vault_undo_operation refuses a move while both files exist, and says which to delete", async () => {
    const [oldPath, newPath] = ["undo-both-old.md", "undo-both-new.md"]
    const moveId = await movePlantedNote(oldPath, newPath)
    await plantNote(oldPath, "Body.\n")

    expect(await undoOperation(moveId)).toEqual(
      toolErrorResult(
        `[Error]: cannot undo the move, nothing was changed: "${oldPath}" and "${newPath}" both exist; "${oldPath}" has the content from before the move, and "${newPath}" is as the move left it; delete "${newPath}", then undo the operation again`,
      ),
    )
  })

  it.skipIf(runsAsRoot)(
    "vault_undo_operation passes on why the move back was aborted",
    async () => {
      const moveId = await movePlantedNote("undo-abort-old.md", "undo-abort-new.md")
      const linkingPath = await plantNote("undo-abort-link.md", "[[undo-abort-new]]\n")
      // The mover has to read the notes that the index lists as linking
      await vi.waitFor(
        async () => {
          const args = { path: "undo-abort-new.md" }
          const backlinks = await callTool({ client, name: "vault_get_backlinks", args })
          expect(JSON.parse(textContent(backlinks))).toMatchObject({ count: 1 })
        },
        { timeout: 15_000 },
      )
      await chmod(linkingPath, 0o000)
      onTestFinished(() => chmod(linkingPath, 0o644))

      const result = await undoOperation(moveId)

      expectToolError(
        result,
        '[Error]: move aborted: could not read backlink source "undo-abort-link.md". Nothing was written.',
      )
    },
  )

  it.skipIf(runsAsRoot)(
    "vault_undo_operation passes on the error code of a folder it cannot open",
    async () => {
      const sealedFolder = join(serverVaultPath, "undo-sealed")
      await mkdir(sealedFolder)
      onTestFinished(async () => {
        await rm(sealedFolder, { recursive: true })
      })
      const moveId = await movePlantedNote("undo-sealed-old.md", "undo-sealed/new.md")
      await chmod(sealedFolder, 0o000)
      onTestFinished(() => chmod(sealedFolder, 0o755))

      expect(await undoOperation(moveId)).toEqual(
        toolErrorResult(
          `[Error]: EACCES: permission denied, lstat 'undo-sealed/new.md'. ${PERMISSIONS_REMEDY}`,
        ),
      )
    },
  )

  it("the version tools refuse a file that is no note while FILE_TOOLS_ENABLED is false", async () => {
    const server = await startServer(await freePort(), { FILE_TOOLS_ENABLED: "false" })
    onTestFinished(server.cleanup)
    const notesClient = await createTestClient(server.port)
    onTestFinished(() => notesClient.close())

    for (const name of VERSION_TOOLS) {
      expect(
        await callTool({
          client: notesClient,
          name,
          args: { path: "Boards/test.canvas", operation_id: UNKNOWN_OPERATION },
        }),
      ).toEqual(toolErrorResult('[Error]: path must end in ".md" (received "Boards/test.canvas")'))
    }
  })
})
