/** Shared test utilities for prompt group tests — types, fixtures, and
 *  harnesses used across vault-orientation, memory-review, and daily-review. */

import { vi, onTestFinished } from "vitest"
import { DateTime } from "luxon"
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { z } from "zod"
import { registerPrompts } from "../../prompt-definitions.js"
import { loadConfig } from "../../../config.js"
import { createSearchIndex, type SearchIndex } from "../../../search/search-index.js"
import { McpServer } from "@modelcontextprotocol/server"
import { logger, type Logger } from "../../../../logger.js"
import { withBodyTags } from "../../../search/__tests__/body-tag-test-helpers.js"
import {
  isRegistrationCall,
  type RegistrationCall,
} from "../../__tests__/helpers/registration-call.js"
import { stubSearchIndex } from "../../__tests__/helpers/stub-search-index.js"

// ── Types ───────────────────────────────────────────────────────

// A captured registerPrompt(name, config, handler) call. The handler arity
// varies: vault-orientation is (requestContext) =>, the others are
// (args, requestContext) =>.
type PromptConfig = {
  title?: string
  description?: string
  argsSchema?: z.ZodObject
}
type RegisterPromptCall = [name: string, config: PromptConfig, handler: RegistrationCall[2]]
export type PromptRequestContext = { mcpReq: { id: string } }

export const fakeRequestContext: PromptRequestContext = { mcpReq: { id: "1" } }

// ── Recording logger ────────────────────────────────────────────

// A logger that records every call into a sink, merging child props the way the
// real logger does — so tests can assert on emitted events and their level.
export type LogCall = {
  level: "debug" | "info" | "warn" | "error"
  message: string
  data: Record<string, unknown>
}
export const recordingLogger = (sink: LogCall[]): Logger => {
  const make = (props: Record<string, unknown>): Logger => ({
    debug: (message, data = {}) =>
      sink.push({ level: "debug", message, data: { ...props, ...data } }),
    info: (message, data = {}) =>
      sink.push({ level: "info", message, data: { ...props, ...data } }),
    warn: (message, data = {}) =>
      sink.push({ level: "warn", message, data: { ...props, ...data } }),
    error: (message, data = {}) =>
      sink.push({ level: "error", message, data: { ...props, ...data } }),
    child: (childProps) => make({ ...props, ...childProps }),
  })
  return make({})
}

// ── Fixtures ────────────────────────────────────────────────────

// Self-documenting epoch ms for daily-review tests — midday on 2026-06-16
// in the system timezone, matching the modifiedOnDate TZ-aware behavior.
export const JUNE_16_MIDDAY_MS = DateTime.fromISO("2026-06-16T12:00:00").toMillis()

// Indexed notes in distinct folders so folder derivation, tags, property
// keys, and recent-notes all have something to surface.
const FIXTURE_NOTES: ReadonlyArray<{
  path: string
  content: string
  mtime: number
}> = [
  {
    path: "Projects/alpha.md",
    content: `---\ntitle: Alpha\ntype: project\ntags:\n  - project\nstatus: active\n---\n# Alpha\n\nProject alpha notes.\n`,
    mtime: 3000,
  },
  {
    path: "Reference/bravo.md",
    content: `---\ntitle: Bravo\ntype: reference\ntags:\n  - reference\n---\n# Bravo\n\nReference bravo notes.\n`,
    mtime: 2000,
  },
]

const PRINCIPLES_MD = `---\ntitle: Principles\ntype: profile\ntags:\n  - memory\n  - principles\n---\n\n# Principles\n\n## Decision heuristics (newest first)\n- **2026-05-06**: Secrets invisible at every layer\n- **2026-04-22**: Earlier heuristic worth keeping\n`

const OPINIONS_MD = `---\ntitle: Opinions\ntype: profile\ntags:\n  - memory\n  - opinions\n---\n\n# Opinions\n\n## Tools and workflows (newest first)\n- **2026-05-07**: Research current docs before configuring\n`

// ── Harnesses ───────────────────────────────────────────────────

const hasZodArgsSchema = (config: {
  argsSchema?: unknown
}): config is Pick<PromptConfig, "argsSchema"> => {
  return config.argsSchema === undefined || config.argsSchema instanceof z.ZodObject
}

/** Registers every prompt on a real SDK server and returns the registerPrompt
 *  calls it received, so a test reads each prompt's config and handler. */
const registerPromptsCaptured = (
  params: Omit<Parameters<typeof registerPrompts>[0], "server">,
): RegisterPromptCall[] => {
  const server = new McpServer({ name: "prompt-definitions-test", version: "0.0.0" })
  const registerPromptSpy = vi.spyOn(server, "registerPrompt")
  registerPrompts({ ...params, server })

  return registerPromptSpy.mock.calls.map((call) => {
    if (!isRegistrationCall(call)) {
      throw new Error("registerPrompt was called with an unexpected shape")
    }
    const [name, config, handler] = call

    if (!hasZodArgsSchema(config)) throw new Error(`prompt ${name} has a schema that is not Zod's`)
    return [name, config, handler]
  })
}

/** Registers the prompts with dummy context, capturing the calls.
 *  No vault or index access happens at registration time, so dummies suffice. */
export const captureRegistration = (config = loadConfig({})): RegisterPromptCall[] => {
  return registerPromptsCaptured({
    vaultPath: "/test-vault",
    search: stubSearchIndex(),
    logger,
    config,
  })
}

/** Builds a temp vault with fixture notes + memory files, a real in-memory
 *  search index populated from the same notes, and the captured prompt calls. */
export const setupVault = async (
  options: {
    config?: ReturnType<typeof loadConfig>
    indexNotes?: boolean
    memoryFiles?: boolean
    logger?: Logger
  } = {},
): Promise<{
  vault: string
  search: SearchIndex
  calls: RegisterPromptCall[]
}> => {
  const config = options.config ?? loadConfig({})
  const indexNotes = options.indexNotes ?? true
  const memoryFiles = options.memoryFiles ?? true
  const log = options.logger ?? logger

  const vault = await mkdtemp(join(tmpdir(), "prompt-test-"))
  onTestFinished(async () => {
    await rm(vault, { recursive: true, force: true })
  })

  const search = createSearchIndex(":memory:")

  if (indexNotes) {
    for (const note of FIXTURE_NOTES) {
      const fullPath = join(vault, note.path)
      await mkdir(dirname(fullPath), { recursive: true })
      await writeFile(fullPath, note.content, "utf8")
      search.upsertNote(
        withBodyTags({
          filePath: note.path,
          rawContent: note.content,
          fileStat: {
            mtimeMs: note.mtime,
            size: Buffer.byteLength(note.content, "utf8"),
          },
        }),
        log,
      )
    }
  }

  if (memoryFiles) {
    const memoryDirPath = join(vault, config.memoryDir)
    await mkdir(memoryDirPath, { recursive: true })
    await writeFile(join(memoryDirPath, "Principles.md"), PRINCIPLES_MD, "utf8")
    await writeFile(join(memoryDirPath, "Opinions.md"), OPINIONS_MD, "utf8")
  }

  const calls = registerPromptsCaptured({ vaultPath: vault, search, logger: log, config })

  return { vault, search, calls }
}

/** Creates a temp vault with a daily note and optional extra notes, all
 *  indexed in an in-memory search index. Use for daily-review tests that
 *  need task or link data beyond the default fixtures. */
export const setupDailyReviewVault = async (options: {
  date: string
  dailyContent?: string
  config?: ReturnType<typeof loadConfig>
  extraNotes?: ReadonlyArray<{
    path: string
    content: string
    mtimeMs?: number
  }>
}): Promise<{
  vault: string
  search: SearchIndex
  calls: RegisterPromptCall[]
}> => {
  const vault = await mkdtemp(join(tmpdir(), "prompt-daily-review-"))
  onTestFinished(async () => {
    await rm(vault, { recursive: true, force: true })
  })
  await mkdir(join(vault, "Daily Notes"), { recursive: true })
  await mkdir(join(vault, "About Me"), { recursive: true })

  const dailyPath = `Daily Notes/${options.date}.md`
  const dailyContent = options.dailyContent ?? `# ${options.date}\n\nJournal.\n`
  await writeFile(join(vault, dailyPath), dailyContent, "utf8")

  const search = createSearchIndex(":memory:")
  search.upsertNote(
    withBodyTags({
      filePath: dailyPath,
      rawContent: dailyContent,
      fileStat: {
        mtimeMs: JUNE_16_MIDDAY_MS,
        size: Buffer.byteLength(dailyContent, "utf8"),
      },
    }),
    logger,
  )

  for (const note of options.extraNotes ?? []) {
    const fullPath = join(vault, note.path)
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, note.content, "utf8")
    search.upsertNote(
      withBodyTags({
        filePath: note.path,
        rawContent: note.content,
        fileStat: {
          mtimeMs: note.mtimeMs ?? JUNE_16_MIDDAY_MS,
          size: Buffer.byteLength(note.content, "utf8"),
        },
      }),
      logger,
    )
  }

  const calls = registerWithSearch(vault, search, logger, options.config)
  return { vault, search, calls }
}

/** Registers the prompts against a real vault path and a caller-supplied
 *  search (used to inject failures), capturing the calls. */
export const registerWithSearch = (
  vaultPath: string,
  search: SearchIndex,
  log: Logger = logger,
  config: ReturnType<typeof loadConfig> = loadConfig({}),
): RegisterPromptCall[] => {
  return registerPromptsCaptured({ vaultPath, search, logger: log, config })
}

export const findCall = (calls: RegisterPromptCall[], name: string): RegisterPromptCall =>
  calls.find((call) => call[0] === name) ??
  (() => {
    throw new Error(`prompt not registered: ${name}`)
  })()

/** The part of a prompt result that textOf reads. */
const promptTextSchema = z.object({
  messages: z.array(z.object({ content: z.object({ text: z.string() }) })),
})

export const textOf = (result: unknown): string => {
  const first = promptTextSchema.parse(result).messages[0]

  if (!first) throw new Error("prompt returned no messages")
  return first.content.text
}

// Re-export dependencies that per-prompt test files need without adding
// their own import of these modules.
export { PROMPT_NAMES } from "../../prompt-definitions.js"
export { loadConfig } from "../../../config.js"
export { createSearchIndex, type SearchIndex } from "../../../search/search-index.js"
export { logger } from "../../../../logger.js"
export { stubSearchIndex } from "../../__tests__/helpers/stub-search-index.js"
