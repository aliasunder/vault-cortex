import { describe, it, expect, beforeEach, afterEach, vi, onTestFinished } from "vitest"
import {
  mkdtemp,
  rm,
  writeFile,
  stat,
  mkdir,
  rename,
  unlink,
  symlink,
  utimes,
  readFile,
  readdir,
} from "node:fs/promises"
import { once } from "node:events"
import { realpathSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { watch, FSWatcher } from "chokidar"
import Database from "better-sqlite3"
import { DateTime } from "luxon"
import * as sqliteVec from "sqlite-vec"
import { createSearchIndex } from "../search-index.js"
import { extractPdfText } from "../../obsidian-markdown/pdf.js"
import { readDescendantEntriesOrNull, readFileTextPrefix, statOrNull } from "../../../utils/fs.js"
import type { SearchIndex } from "../search-index.js"
import { watchVaultAndUpdateIndex as startVaultWatcher } from "../file-watcher.js"
import type { PdfExtractor, PdfIndexExtraction } from "../../vault-operations/pdf-extractor.js"
import {
  createHeldPdfExtractor,
  createInProcessPdfExtractor,
  unusedPdfExtractor,
  createTestPdfExtractor,
} from "../../../__tests__/helpers/pdf-extractor.js"
import { atomicWriteFile } from "../../vault-operations/__tests__/helpers/writes-with-test-defaults.js"
import { leadsToServerFolder } from "../../vault-operations/server-folders.js"
import { logger } from "../../../logger.js"
import { inProcessBodyTagParser, withBodyTags } from "./body-tag-test-helpers.js"
import { DEFAULT_MODEL_STUB } from "./helpers/default-model-stub.js"
import { fileKeywordPaths, hybridSearchPaths } from "./helpers/search-result-paths.js"
import type { BodyTagParser } from "../body-tag-parser.js"

// Auto-spy chokidar: spy: true keeps the real implementation, so the
// integration tests below watch real temp dirs, while the "watch options" suite
// overrides watch() per-test to inspect the options object passed to chokidar —
// without starting a real watcher — then restores the real one.
vi.mock("chokidar", { spy: true })
vi.mock("node:fs", { spy: true })
// Auto-spy the fs utils (real implementation kept): readDescendantEntriesOrNull is the
// rescan's synchronous first call, so the delay-default test can observe the
// timer firing without waiting on real filesystem I/O.
vi.mock("../../../utils/fs.js", { spy: true })
vi.mock("node:fs/promises", { spy: true })
vi.mock("../../obsidian-markdown/pdf.js", { spy: true })

type WatcherParams = Parameters<typeof startVaultWatcher>[0]
const watchVaultAndUpdateIndex = (
  params: Omit<WatcherParams, "pdfExtractor" | "maxFileBytes" | "leadsToServerFolder"> &
    Partial<Pick<WatcherParams, "pdfExtractor" | "maxFileBytes" | "leadsToServerFolder">>,
  watcherLogger: Parameters<typeof startVaultWatcher>[1],
) =>
  startVaultWatcher(
    {
      ...params,
      pdfExtractor: params.pdfExtractor ?? createInProcessPdfExtractor(params.vaultPath),
      maxFileBytes: params.maxFileBytes ?? 10_485_760,
      leadsToServerFolder: params.leadsToServerFolder ?? (() => false),
    },
    watcherLogger,
  )

let vault: string
let index: SearchIndex

type WatcherOptions = NonNullable<Parameters<typeof watchVaultAndUpdateIndex>[0]["watcherOptions"]>

/** Obsidian's default daily-note format; no link in these tests is a bare date. */
const DEFAULT_DAILY_NOTES_FORMAT = "YYYY-MM-DD"

/** The totals of a start that embeds no file. */
const NOTHING_EMBEDDED = { notes: 0, chunksEmbedded: 0, entriesEmbedded: 0, embedErrors: 0 }

/** Starts the watcher with the startup update stubbed to find nothing, so the
 *  only indexing a test sees comes from the watcher's own events and rescans,
 *  including for files the test wrote before starting it. */
const startWatcherWithStubbedUpdate = async (
  target: Readonly<{
    vaultPath: string
    search: SearchIndex
    maxFileBytes?: number
    pdfExtractor?: PdfExtractor
  }>,
  watcherOptions?: WatcherOptions,
  bodyTagParser: BodyTagParser = inProcessBodyTagParser,
): Promise<void> => {
  vi.spyOn(target.search, "updateFromVault").mockResolvedValue({
    count: 0,
    embedding: Promise.resolve(NOTHING_EMBEDDED),
    bodyTags: Promise.resolve(),
    pdfPass: Promise.resolve(),
    rereadStoredFiles: () => Promise.resolve(),
  })
  const startup = await watchVaultAndUpdateIndex(
    { ...target, ...(watcherOptions ? { watcherOptions } : {}), bodyTagParser },
    logger,
  )
  await startup.pdfPass
}

/** A body-tag parser that holds its first request until `releaseFirstParse()`,
 *  standing in for a note that parses slowly, and answers later requests at
 *  once. `firstParseSignal` resolves with that request's abort signal once it
 *  arrives. */
const createParserHoldingFirstRequest = () => {
  const { promise: firstParseHeld, resolve: resolveFirstParse } = Promise.withResolvers<undefined>()
  const releaseFirstParse = (): void => resolveFirstParse(undefined)
  const { promise: firstParseSignal, resolve: reportFirstParse } = Promise.withResolvers<
    AbortSignal | undefined
  >()
  // Flips once, when the first request arrives
  let firstRequestSeen = false

  const bodyTagParser: BodyTagParser = {
    parse: async (params, parseLogger) => {
      if (firstRequestSeen) return inProcessBodyTagParser.parse(params, parseLogger)

      firstRequestSeen = true
      reportFirstParse(params.signal)
      await firstParseHeld
      return inProcessBodyTagParser.parse(params, parseLogger)
    },
    close: async () => undefined,
  }
  return { bodyTagParser, releaseFirstParse, firstParseSignal }
}

/** Poll until a condition is met, with timeout. */
const waitFor = async (check: () => boolean, timeoutMs = 8000, intervalMs = 100): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

/** Whether the suites that watch real temp dirs poll instead of using native
 *  events. On macOS, native events come from fseventsd, which on a busy
 *  machine delivers a write 10 seconds or more late, or never. Polling is the
 *  mode the server's watcher uses under WINDOWS_MODE. Linux, where CI and
 *  every deployment run, keeps native inotify events. */
const REAL_WATCHERS_USE_POLLING = process.platform === "darwin"

const REAL_WATCHER_OPTIONS = {
  stabilityThreshold: 200,
  pollInterval: 50,
  usePolling: REAL_WATCHERS_USE_POLLING,
}

// watchVaultAndUpdateIndex returns no handle to close its watcher, so each test
// closes the watchers it started, found through the spied chokidar.watch.
// Left open, they keep watching temp vaults the tests have already deleted.
afterEach(async () => {
  const startedWatchers = vi
    .mocked(watch)
    .mock.results.map((result) => result.value)
    .filter((value) => value instanceof FSWatcher)
  vi.mocked(watch).mockClear()
  await Promise.all(startedWatchers.map((watcher) => watcher.close()))
})

/** Makes chokidar.watch return a watcher that watches no path. It reports ready
 *  in a microtask, because the code under test attaches its handlers only after
 *  watch returns. */
const installIdleChokidar = (): FSWatcher => {
  const watcher = new FSWatcher()
  const watchMock = vi.mocked(watch).mockImplementation(() => {
    queueMicrotask(() => watcher.emit("ready"))
    return watcher
  })
  onTestFinished(() => watchMock.mockRestore())
  return watcher
}

const registerSharedVaultHooks = (): void => {
  beforeEach(async () => {
    vault = await mkdtemp(join(tmpdir(), "watcher-test-"))
    index = createSearchIndex(":memory:")
  })

  afterEach(async () => {
    await rm(vault, { recursive: true })
  })
}

describe("file-watcher", () => {
  registerSharedVaultHooks()

  it("indexes a new .md file", { timeout: 15000 }, async () => {
    await startWatcherWithStubbedUpdate({ vaultPath: vault, search: index }, REAL_WATCHER_OPTIONS)

    await writeFile(join(vault, "test.md"), "---\ntitle: Test\n---\n\nHello watcher\n", "utf8")

    await waitFor(() => index.fullTextSearch({ query: "watcher" }, logger).length > 0)
    const results = index.fullTextSearch({ query: "watcher" }, logger)
    expect(results.map((result) => result.path)).toEqual(["test.md"])
  })

  // The server saves through a hidden temp file, which the watcher ignores,
  // so only the rename onto the note can report it
  it(
    "indexes a note the server saves through its hidden temp file",
    { timeout: 15000 },
    async () => {
      await startWatcherWithStubbedUpdate({ vaultPath: vault, search: index }, REAL_WATCHER_OPTIONS)

      await atomicWriteFile({ filePath: join(vault, "saved.md"), content: "savedopal\n" }, logger)

      await waitFor(() => index.fullTextSearch({ query: "savedopal" }, logger).length > 0)
      const results = index.fullTextSearch({ query: "savedopal" }, logger)
      expect(results.map((result) => result.path)).toEqual(["saved.md"])
    },
  )

  it(
    "leaves no row for a note deleted while its body tags were parsing",
    { timeout: 15000 },
    async () => {
      const { bodyTagParser, releaseFirstParse, firstParseSignal } =
        createParserHoldingFirstRequest()
      await startWatcherWithStubbedUpdate(
        { vaultPath: vault, search: index },
        REAL_WATCHER_OPTIONS,
        bodyTagParser,
      )

      await writeFile(join(vault, "race.md"), "racing content #race\n", "utf8")
      const heldParseSignal = await firstParseSignal
      await unlink(join(vault, "race.md"))
      // The removal aborts the held parse, which shows the delete was handled
      // while the parse was still pending
      await waitFor(() => heldParseSignal?.aborted === true)
      releaseFirstParse()
      await new Promise((resolve) => setTimeout(resolve, 300))

      expect(index.fullTextSearch({ query: "racing" }, logger)).toEqual([])
      expect(index.searchByTag({ tag: "race" }, logger)).toEqual([])
    },
  )

  it(
    "keeps a newer edit when an older read's body tags finish parsing later",
    { timeout: 15000 },
    async () => {
      const { bodyTagParser, releaseFirstParse, firstParseSignal } =
        createParserHoldingFirstRequest()
      await startWatcherWithStubbedUpdate(
        { vaultPath: vault, search: index },
        REAL_WATCHER_OPTIONS,
        bodyTagParser,
      )

      await writeFile(join(vault, "edit.md"), "firstversion #one\n", "utf8")
      const heldParseSignal = await firstParseSignal
      await writeFile(join(vault, "edit.md"), "secondversion #two\n", "utf8")
      await waitFor(() => index.fullTextSearch({ query: "secondversion" }, logger).length > 0)
      releaseFirstParse()
      await new Promise((resolve) => setTimeout(resolve, 300))

      expect(heldParseSignal?.aborted).toBe(true)
      expect(index.fullTextSearch({ query: "firstversion" }, logger)).toEqual([])
      expect(
        index
          .searchByTag({ tag: "two" }, logger)
          .map(({ path, body_tags }) => ({ path, body_tags })),
      ).toEqual([{ path: "edit.md", body_tags: ["two"] }])
    },
  )

  it.each([
    { outcome: "closed", label: "the server's shutdown closed the parser" },
    { outcome: "unavailable", label: "the body-tag worker cannot start" },
  ] as const)(
    "indexes an edit and keeps the note's stored body tags when $label",
    { timeout: 15000 },
    async ({ outcome }) => {
      // Flips once, after the first version is indexed with its tags
      let parserStopped = false
      const bodyTagParser: BodyTagParser = {
        parse: async (params, parseLogger) => {
          if (parserStopped) return { outcome }
          return inProcessBodyTagParser.parse(params, parseLogger)
        },
        close: async () => undefined,
      }
      await startWatcherWithStubbedUpdate(
        { vaultPath: vault, search: index },
        REAL_WATCHER_OPTIONS,
        bodyTagParser,
      )

      await writeFile(join(vault, "stopped.md"), "firstversion #kept\n", "utf8")
      await waitFor(() => index.searchByTag({ tag: "kept" }, logger).length > 0)
      parserStopped = true
      // A tag candidate, so the real parser would hand this edit to the worker
      // instead of answering "no-candidate" itself
      await writeFile(join(vault, "stopped.md"), "secondversion #changed\n", "utf8")
      await waitFor(() => index.fullTextSearch({ query: "secondversion" }, logger).length > 0)

      expect(
        index
          .searchByTag({ tag: "kept" }, logger)
          .map(({ path, body_tags }) => ({ path, body_tags })),
      ).toEqual([{ path: "stopped.md", body_tags: ["kept"] }])
    },
  )

  it("re-indexes a modified file", { timeout: 15000 }, async () => {
    await startWatcherWithStubbedUpdate({ vaultPath: vault, search: index }, REAL_WATCHER_OPTIONS)

    await writeFile(join(vault, "modify.md"), "original content\n", "utf8")
    await waitFor(() => index.fullTextSearch({ query: "original" }, logger).length > 0)

    await writeFile(join(vault, "modify.md"), "updated content\n", "utf8")
    await waitFor(() => index.fullTextSearch({ query: "updated" }, logger).length > 0)

    const results = index.fullTextSearch({ query: "updated" }, logger)
    expect(results.map((result) => result.path)).toEqual(["modify.md"])
  })

  it("removes a deleted file from index", { timeout: 15000 }, async () => {
    await startWatcherWithStubbedUpdate({ vaultPath: vault, search: index }, REAL_WATCHER_OPTIONS)

    await writeFile(join(vault, "delete-me.md"), "ephemeral\n", "utf8")
    await waitFor(() => index.fullTextSearch({ query: "ephemeral" }, logger).length > 0)

    await unlink(join(vault, "delete-me.md"))
    await waitFor(() => index.fullTextSearch({ query: "ephemeral" }, logger).length === 0)

    const results = index.fullTextSearch({ query: "ephemeral" }, logger)
    expect(results).toEqual([])
  })

  it("ignores non-.md files", { timeout: 15000 }, async () => {
    await startWatcherWithStubbedUpdate({ vaultPath: vault, search: index }, REAL_WATCHER_OPTIONS)

    await writeFile(join(vault, "data.json"), '{"key": "value"}', "utf8")
    await writeFile(join(vault, "check.md"), "check file\n", "utf8")

    await waitFor(() => index.fullTextSearch({ query: "check" }, logger).length > 0)

    const jsonResults = index.fullTextSearch({ query: "value" }, logger)
    expect(jsonResults).toEqual([])
  })

  it("skips a non-md file that vanishes before its stat", { timeout: 15000 }, async () => {
    const upsertNonMdFileSpy = vi.spyOn(index, "upsertNonMdFile")
    // Force the stat miss by path — a deterministic stand-in for the file
    // being deleted between the watcher event and the handler's stat.
    const actualFsUtils =
      await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
    vi.mocked(statOrNull).mockImplementation(async (statPath) =>
      statPath.endsWith("vanished.png") ? null : actualFsUtils.statOrNull(statPath),
    )
    onTestFinished(() => {
      vi.mocked(statOrNull).mockRestore()
    })

    await startWatcherWithStubbedUpdate({ vaultPath: vault, search: index }, REAL_WATCHER_OPTIONS)

    await writeFile(join(vault, "vanished.png"), "gone", "utf8")
    await writeFile(join(vault, "kept.png"), "here", "utf8")

    // Both non-md events have been processed once each file's stat ran.
    await waitFor(() =>
      ["vanished.png", "kept.png"].every((fileName) =>
        vi.mocked(statOrNull).mock.calls.some(([statPath]) => statPath.endsWith(fileName)),
      ),
    )

    // Only the surviving file is indexed — the vanished one's early return
    // must not upsert (without the guard, reading .size off null would throw
    // inside the watcher callback).
    await waitFor(() => upsertNonMdFileSpy.mock.calls.length > 0)
    expect(upsertNonMdFileSpy).toHaveBeenCalledExactlyOnceWith(
      "kept.png",
      Buffer.byteLength("here"),
    )
  })

  it("ignores hidden directories", { timeout: 15000 }, async () => {
    await mkdir(join(vault, ".obsidian"), { recursive: true })

    await startWatcherWithStubbedUpdate({ vaultPath: vault, search: index }, REAL_WATCHER_OPTIONS)

    await writeFile(join(vault, ".obsidian/workspace.md"), "hidden content\n", "utf8")
    await writeFile(join(vault, "visible.md"), "visible content\n", "utf8")

    await waitFor(() => index.fullTextSearch({ query: "visible" }, logger).length > 0)

    const hiddenResults = index.fullTextSearch({ query: "hidden" }, logger)
    expect(hiddenResults).toEqual([])
  })

  it("indexes a symlinked .md file", { timeout: 15000 }, async () => {
    await writeFile(join(vault, "real.md"), "symlink watcher target\n", "utf8")

    await startWatcherWithStubbedUpdate({ vaultPath: vault, search: index }, REAL_WATCHER_OPTIONS)

    await symlink("real.md", join(vault, "linked.md"))

    await waitFor(() =>
      index
        .fullTextSearch({ query: "symlink watcher" }, logger)
        .some((result) => result.path === "linked.md"),
    )
    const paths = index
      .fullTextSearch({ query: "symlink watcher" }, logger)
      .map((result) => result.path)
    // real.md was written before the watcher started and the update is
    // stubbed, so only the link's own event can index anything
    expect(paths).toEqual(["linked.md"])
  })

  it("calls embedNote when indexing a .md file", { timeout: 15000 }, async () => {
    const embedNoteSpy = vi.spyOn(index, "embedNote")
    const capturedVersion = Promise.withResolvers<symbol>()
    const realUpsert = index.upsertNote
    vi.spyOn(index, "upsertNote").mockImplementation((params, requestLogger) => {
      const sourceVersion = realUpsert(params, requestLogger)
      capturedVersion.resolve(sourceVersion)
      return sourceVersion
    })
    await startWatcherWithStubbedUpdate({ vaultPath: vault, search: index }, REAL_WATCHER_OPTIONS)

    await writeFile(
      join(vault, "embed-test.md"),
      "---\ntitle: Embed\n---\n\nEmbed this content\n",
      "utf8",
    )

    await waitFor(() => embedNoteSpy.mock.calls.length > 0)
    const sourceVersion = await capturedVersion.promise
    expect(embedNoteSpy).toHaveBeenCalledExactlyOnceWith(
      {
        notePath: "embed-test.md",
        sourceVersion,
      },
      logger,
    )
  })

  it(
    "indexes a note atomically written into a brand-new directory",
    { timeout: 15000 },
    async () => {
      await startWatcherWithStubbedUpdate(
        { vaultPath: vault, search: index },
        {
          ...REAL_WATCHER_OPTIONS,
          newDirectoryRescanDelay: 500,
        },
      )

      // vault_write_note's sequence — mkdir -p, stage a temp file, rename over
      // the target — is the pattern that races chokidar's new-directory scan.
      const newDirectory = join(vault, "brand-new/nested")
      await mkdir(newDirectory, { recursive: true })
      const notePath = join(newDirectory, "note.md")
      await writeFile(`${notePath}.tmp`, "raced into a new folder\n", "utf8")
      await rename(`${notePath}.tmp`, notePath)

      await waitFor(() => index.fullTextSearch({ query: "raced" }, logger).length > 0)
      const results = index.fullTextSearch({ query: "raced" }, logger)
      expect(results.map((result) => result.path)).toEqual(["brand-new/nested/note.md"])
    },
  )

  // Polling is the Windows-mode path (inotify doesn't cross the Docker Desktop ↔
  // WSL2 bridge). On Linux, where the other tests here use native events, this
  // is the one test that indexes through chokidar's polling backend. The
  // "chokidar watch options" tests check that usePolling reaches chokidar.
  it("indexes a new .md file when polling", { timeout: 15000 }, async () => {
    await startWatcherWithStubbedUpdate(
      { vaultPath: vault, search: index },
      {
        stabilityThreshold: 200,
        pollInterval: 50,
        usePolling: true,
      },
    )

    await writeFile(join(vault, "polled.md"), "polled content\n", "utf8")

    await waitFor(() => index.fullTextSearch({ query: "polled" }, logger).length > 0)
    const results = index.fullTextSearch({ query: "polled" }, logger)
    expect(results.map((result) => result.path)).toEqual(["polled.md"])
  })
})

describe("watching links to server folders", () => {
  const createGuardedVault = async () => {
    const root = await mkdtemp(join(tmpdir(), "watch-server-folders-"))
    const vaultPath = join(root, "vault")
    const data = join(root, "data")
    const outside = join(root, "outside")
    await mkdir(vaultPath)
    await mkdir(data)
    await mkdir(outside)
    vi.stubEnv("VAULT_PATH", vaultPath)
    vi.stubEnv("INDEX_DB_PATH", join(data, "index.db"))
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const search = createSearchIndex(":memory:")
    const update = vi.spyOn(search, "updateFromVault").mockResolvedValue({
      count: 0,
      embedding: Promise.resolve(NOTHING_EMBEDDED),
      bodyTags: Promise.resolve(),
      pdfPass: Promise.resolve(),
      rereadStoredFiles: () => Promise.resolve(),
    })
    onTestFinished(() => update.mockRestore())
    onTestFinished(async () => {
      const watchers = vi
        .mocked(watch)
        .mock.results.map((result) => result.value)
        .filter((value) => value instanceof FSWatcher)
      await Promise.all(watchers.map((watcher) => watcher.close()))
      await rm(root, { recursive: true, force: true })
    })
    return { vaultPath, data, outside, search }
  }

  const watcherModes = [
    { label: "native events", usePolling: false },
    { label: "polling", usePolling: true },
  ].filter(({ usePolling }) => usePolling || !REAL_WATCHERS_USE_POLLING)

  it.each(watcherModes)(
    "refuses folder links before walking them and watches ordinary folders with $label",
    { timeout: 20000 },
    async ({ usePolling }) => {
      const { vaultPath, data, outside, search } = await createGuardedVault()
      await writeFile(join(data, "state.md"), "serverquartz")
      await symlink(data, join(vaultPath, "blocked"))
      await symlink(join(vaultPath, ".."), join(vaultPath, "blocked-parent"))
      await symlink(outside, join(vaultPath, "allowed"))
      const update = await watchVaultAndUpdateIndex(
        {
          vaultPath,
          search,
          bodyTagParser: inProcessBodyTagParser,
          leadsToServerFolder,
          watcherOptions: { stabilityThreshold: 50, pollInterval: 10, usePolling },
        },
        logger,
      )
      await update.bodyTags
      const watcher = vi.mocked(watch).mock.results.at(-1)?.value

      if (!(watcher instanceof FSWatcher)) throw new Error("expected a real watcher")

      await writeFile(join(outside, "ordinary.md"), "ordinaryopal")
      await writeFile(join(vaultPath, "local.md"), "localamber")
      await waitFor(
        () => search.fullTextSearch({ query: "ordinaryopal" }, logger).length > 0,
        15000,
      )
      await waitFor(() => search.fullTextSearch({ query: "localamber" }, logger).length > 0, 15000)
      expect(
        search.fullTextSearch({ query: "ordinaryopal" }, logger).map((entry) => entry.path),
      ).toEqual(["allowed/ordinary.md"])
      expect(
        search.fullTextSearch({ query: "localamber" }, logger).map((entry) => entry.path),
      ).toEqual(["local.md"])
      expect(search.fullTextSearch({ query: "serverquartz" }, logger)).toEqual([])
      const watchedFolders = watcher.getWatched()

      expect(watchedFolders[vaultPath]?.toSorted()).toEqual(["allowed", "local.md"])
      expect(watchedFolders[join(vaultPath, "blocked")]).toBeUndefined()
      expect(watchedFolders[join(vaultPath, "blocked-parent")]).toBeUndefined()
    },
  )

  it.each(watcherModes)(
    "refuses a queued change after a followed link leads to the data folder with $label",
    { timeout: 20000 },
    async ({ usePolling }) => {
      const { vaultPath, data, outside, search } = await createGuardedVault()
      await writeFile(join(outside, "note.md"), "ordinaryopal")
      await writeFile(join(data, "note.md"), "serverquartz")
      const linkPath = join(vaultPath, "linked")
      await symlink(outside, linkPath)
      await watchVaultAndUpdateIndex(
        {
          vaultPath,
          search,
          bodyTagParser: inProcessBodyTagParser,
          leadsToServerFolder,
          watcherOptions: { stabilityThreshold: 50, pollInterval: 10, usePolling },
        },
        logger,
      )
      const watcher = vi.mocked(watch).mock.results.at(-1)?.value

      if (!(watcher instanceof FSWatcher)) throw new Error("expected a real watcher")

      await unlink(linkPath)
      await symlink(data, linkPath)
      const warn = vi.spyOn(logger, "warn")
      onTestFinished(() => warn.mockRestore())
      // A queued event keeps its logical path after the link changes.
      watcher.emit("change", join(linkPath, "note.md"))
      await vi.waitFor(() => {
        return expect(warn).toHaveBeenCalledWith("file in server folder, skipping", {
          path: "linked/note.md",
        })
      })
      expect(search.fullTextSearch({ query: "serverquartz" }, logger)).toEqual([])
    },
  )

  it("skips a refused link during a new folder's rescan", async () => {
    const { vaultPath, data, search } = await createGuardedVault()
    const watcher = installIdleChokidar()
    await watchVaultAndUpdateIndex(
      {
        vaultPath,
        search,
        bodyTagParser: inProcessBodyTagParser,
        leadsToServerFolder,
        watcherOptions: { stabilityThreshold: 1, newDirectoryRescanDelay: 10 },
      },
      logger,
    )
    const newFolder = join(vaultPath, "new")
    await mkdir(newFolder)
    await writeFile(join(newFolder, "ordinary.md"), "ordinaryopal")
    await writeFile(join(data, "state.md"), "serverquartz")
    await symlink(data, join(newFolder, "blocked"))
    await symlink(join(vaultPath, ".."), join(newFolder, "blocked-parent"))
    watcher.emit("addDir", newFolder)
    await waitFor(() => search.fullTextSearch({ query: "ordinaryopal" }, logger).length > 0)
    expect(readDescendantEntriesOrNull).not.toHaveBeenCalledWith(join(newFolder, "blocked"))
    expect(readDescendantEntriesOrNull).not.toHaveBeenCalledWith(join(newFolder, "blocked-parent"))
    expect(search.fullTextSearch({ query: "serverquartz" }, logger)).toEqual([])
    expect(
      search.fullTextSearch({ query: "ordinaryopal" }, logger).map((entry) => entry.path),
    ).toEqual(["new/ordinary.md"])
  })

  it("refuses a queued folder rescan after its link leads to the data folder", async () => {
    const { vaultPath, data, outside, search } = await createGuardedVault()
    const watcher = installIdleChokidar()
    await watchVaultAndUpdateIndex(
      {
        vaultPath,
        search,
        bodyTagParser: inProcessBodyTagParser,
        leadsToServerFolder,
        watcherOptions: { stabilityThreshold: 1, newDirectoryRescanDelay: 10 },
      },
      logger,
    )
    const linkPath = join(vaultPath, "linked")
    const newFolder = join(vaultPath, "new")
    await symlink(outside, linkPath)
    await mkdir(newFolder)
    await writeFile(join(newFolder, "ordinary.md"), "ordinaryopal")
    const debug = vi.spyOn(logger, "debug")
    onTestFinished(() => debug.mockRestore())
    // Keep the queued rescan pending until the link has changed its target.
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    watcher.emit("addDir", linkPath)
    await unlink(linkPath)
    await symlink(data, linkPath)
    watcher.emit("addDir", newFolder)
    await vi.advanceTimersByTimeAsync(10)
    vi.useRealTimers()

    await waitFor(() => search.fullTextSearch({ query: "ordinaryopal" }, logger).length > 0)
    expect(debug).toHaveBeenCalledWith("rescan skipped, link to a server folder", {
      path: "linked",
    })
    expect(readDescendantEntriesOrNull).not.toHaveBeenCalledWith(linkPath)
    expect(
      search.fullTextSearch({ query: "ordinaryopal" }, logger).map((entry) => entry.path),
    ).toEqual(["new/ordinary.md"])
  })

  it("refuses a queued change below a link to a containing folder", async () => {
    const { vaultPath, outside, search } = await createGuardedVault()
    const watcher = installIdleChokidar()
    await watchVaultAndUpdateIndex(
      { vaultPath, search, bodyTagParser: inProcessBodyTagParser, leadsToServerFolder },
      logger,
    )
    const linkPath = join(vaultPath, "linked")
    await symlink(outside, linkPath)
    await unlink(linkPath)
    await symlink(join(vaultPath, ".."), linkPath)
    await writeFile(join(vaultPath, "../note.md"), "containingquartz")
    const warn = vi.spyOn(logger, "warn")
    onTestFinished(() => warn.mockRestore())
    watcher.emit("change", join(linkPath, "note.md"))
    await vi.waitFor(() => {
      return expect(warn).toHaveBeenCalledWith("file in server folder, skipping", {
        path: "linked/note.md",
      })
    })
    expect(search.fullTextSearch({ query: "containingquartz" }, logger)).toEqual([])
  })

  it("refuses a queued rescan of a link to a containing folder", async () => {
    const { vaultPath, outside, search } = await createGuardedVault()
    const watcher = installIdleChokidar()
    await watchVaultAndUpdateIndex(
      {
        vaultPath,
        search,
        bodyTagParser: inProcessBodyTagParser,
        leadsToServerFolder,
        watcherOptions: { stabilityThreshold: 1, newDirectoryRescanDelay: 10 },
      },
      logger,
    )
    const linkPath = join(vaultPath, "linked")
    await symlink(outside, linkPath)
    const safe = join(vaultPath, "safe")
    await mkdir(safe)
    await writeFile(join(safe, "note.md"), "safesignal")
    const debug = vi.spyOn(logger, "debug")
    onTestFinished(() => debug.mockRestore())
    // Keep the queued rescan pending until the link has changed its target.
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    watcher.emit("addDir", linkPath)
    await unlink(linkPath)
    await symlink(join(vaultPath, ".."), linkPath)
    watcher.emit("addDir", safe)
    await vi.advanceTimersByTimeAsync(10)
    vi.useRealTimers()

    await waitFor(() => search.fullTextSearch({ query: "safesignal" }, logger).length > 0)
    expect(debug).toHaveBeenCalledWith("rescan skipped, link to a server folder", {
      path: "linked",
    })
    expect(readDescendantEntriesOrNull).not.toHaveBeenCalledWith(linkPath)
    expect(
      search.fullTextSearch({ query: "safesignal" }, logger).map((entry) => entry.path),
    ).toEqual(["safe/note.md"])
  })

  it("refuses a containing link reported as a directory", async () => {
    const { vaultPath, search } = await createGuardedVault()
    installIdleChokidar()
    await watchVaultAndUpdateIndex(
      { vaultPath, search, bodyTagParser: inProcessBodyTagParser, leadsToServerFolder },
      logger,
    )
    const ignored = vi.mocked(watch).mock.calls.at(-1)?.[1]?.ignored

    if (typeof ignored !== "function") throw new Error("expected an ignore predicate")
    const path = join(vaultPath, "linked")
    await symlink("/", path)
    const directoryStats = await stat(vaultPath)
    expect(ignored(path, directoryStats)).toBe(true)
    expect(ignored(vaultPath, directoryStats)).toBe(false)
    expect(ignored(path)).toBe(false)
  })

  it("refuses a directory when its server folder check throws", async () => {
    const { vaultPath, search } = await createGuardedVault()
    installIdleChokidar()
    const throwingCheck = (): boolean => {
      throw new Error("cannot check folder")
    }
    await watchVaultAndUpdateIndex(
      {
        vaultPath,
        search,
        bodyTagParser: inProcessBodyTagParser,
        leadsToServerFolder: throwingCheck,
      },
      logger,
    )
    const ignored = vi.mocked(watch).mock.calls.at(-1)?.[1]?.ignored

    if (typeof ignored !== "function") throw new Error("expected an ignore predicate")
    expect(ignored(join(vaultPath, "folder"), await stat(vaultPath))).toBe(true)
  })
})

describe("file-watcher — file content indexing", () => {
  registerSharedVaultHooks()

  it("skips a failed database lookup at startup and recovers on the next start", async () => {
    await mkdir(join(vault, "data"))
    const badFolder = join(vault, "uncheckable")
    await mkdir(badFolder)
    await writeFile(join(badFolder, "index.db"), "ordinary decoy")
    await writeFile(join(vault, "control.md"), "healthyquartz")
    const databasePath = join(vault, "data", "index.db")
    const search = createSearchIndex(databasePath, undefined, undefined, { fileToolsEnabled: true })
    const inspect = new Database(databasePath, { readonly: true })
    onTestFinished(() => {
      inspect.close()
    })
    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs")
    vi.mocked(realpathSync).mockImplementation((path, options) => {
      if (String(path) === badFolder) {
        throw Object.assign(new Error("injected database lookup failure"), { code: "EIO" })
      }
      return actualFs.realpathSync(path, options)
    })
    const warning = vi.spyOn(logger, "warn")
    onTestFinished(() => {
      vi.mocked(realpathSync).mockRestore()
      warning.mockRestore()
    })
    installIdleChokidar()
    await watchVaultAndUpdateIndex(
      { vaultPath: vault, search, bodyTagParser: inProcessBodyTagParser },
      logger,
    )

    expect(
      search.fullTextSearch({ query: "healthyquartz" }, logger).map((entry) => entry.path),
    ).toEqual(["control.md"])
    expect(inspect.prepare("SELECT path FROM non_md_files ORDER BY path").all()).toEqual([])
    expect(warning).toHaveBeenCalledExactlyOnceWith("cannot check index database file, skipping", {
      path: "uncheckable/index.db",
      error: "[Error]: injected database lookup failure",
    })
    vi.mocked(realpathSync).mockRestore()
    await search.updateFromVault(
      {
        vaultPath: vault,
        leadsToServerFolder: () => false,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: unusedPdfExtractor,
        maxFileBytes: 10_485_760,
      },
      logger,
    )
    expect(inspect.prepare("SELECT path FROM non_md_files ORDER BY path").all()).toEqual([
      { path: "uncheckable/index.db" },
    ])
  })

  it("excludes the configured database link and SQLite's target-named journals", async () => {
    await mkdir(join(vault, "configured"))
    await mkdir(join(vault, "actual"))
    const actualPath = join(vault, "actual", "state.db")
    const initialDatabase = new Database(actualPath)
    initialDatabase.close()
    const configuredPath = join(vault, "configured", "index.db")
    await symlink(actualPath, configuredPath)
    await writeFile(join(vault, "configured", "state.db"), "ordinary decoy")
    await writeFile(join(vault, "actual", "index.db"), "ordinary decoy")
    const search = createSearchIndex(configuredPath, undefined, undefined, {
      fileToolsEnabled: true,
    })
    const inspect = new Database(actualPath, { readonly: true })
    onTestFinished(() => {
      inspect.close()
    })

    expect((await readdir(join(vault, "actual"))).toSorted()).toEqual([
      "index.db",
      "state.db",
      "state.db-shm",
      "state.db-wal",
    ])
    const databasePaths = [
      configuredPath,
      actualPath,
      `${actualPath}-wal`,
      `${actualPath}-shm`,
      `${actualPath}-journal`,
    ]
    expect(databasePaths.map((path) => search.isDatabaseFile(path))).toEqual([
      true,
      true,
      true,
      true,
      true,
    ])
    await search.updateFromVault(
      {
        vaultPath: vault,
        leadsToServerFolder: () => false,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor: unusedPdfExtractor,
        maxFileBytes: 10_485_760,
      },
      logger,
    )
    expect(inspect.prepare("SELECT path FROM non_md_files ORDER BY path").all()).toEqual([
      { path: "actual/index.db" },
      { path: "configured/state.db" },
    ])
  })

  it("logs database-check errors and keeps the live listener from rejecting", async () => {
    await mkdir(join(vault, "data"))
    const search = createSearchIndex(join(vault, "data", "index.db"))
    const watcher = installIdleChokidar()
    await startWatcherWithStubbedUpdate({ vaultPath: vault, search })
    const badPath = join(vault, "index.db")
    const matcher = vi.spyOn(search, "isDatabaseFile").mockImplementation(() => {
      throw new Error("injected database lookup failure")
    })
    const warning = vi.spyOn(logger, "warn")
    onTestFinished(() => {
      matcher.mockRestore()
      warning.mockRestore()
    })
    const ignored = vi.mocked(watch).mock.calls.at(-1)?.[1]?.ignored

    if (typeof ignored !== "function") throw new Error("expected an ignore predicate")
    expect(ignored(badPath)).toBe(true)
    const changeHandler = watcher.listeners("change")[0]

    if (!changeHandler) throw new Error("expected a change handler")
    await changeHandler(badPath)
    expect(warning).toHaveBeenCalledTimes(2)
    expect(warning).toHaveBeenCalledWith("cannot check index database file, skipping", {
      path: "index.db",
      error: "[Error]: injected database lookup failure",
    })
  })

  it(
    "skips its database and journals while indexing and watching files beside them",
    { timeout: 15000 },
    async () => {
      await mkdir(join(vault, "data"))
      await mkdir(join(vault, "other"))
      await writeFile(join(vault, "data", "owner.txt"), "ordinary owner text")
      const databasePath = join(vault, "data", "index.db")
      const search = createSearchIndex(databasePath, undefined, undefined, {
        fileToolsEnabled: true,
      })
      const database = new Database(databasePath, { readonly: true })
      onTestFinished(() => {
        database.close()
      })
      const indexedPaths = (): unknown[] => {
        return database.prepare("SELECT path FROM non_md_files ORDER BY path").all()
      }
      const upsert = vi.spyOn(search, "upsertNonMdFile")
      onTestFinished(() => upsert.mockRestore())
      await watchVaultAndUpdateIndex(
        {
          vaultPath: vault,
          search,
          bodyTagParser: inProcessBodyTagParser,
          watcherOptions: REAL_WATCHER_OPTIONS,
        },
        logger,
      )

      expect(indexedPaths()).toEqual([{ path: "data/owner.txt" }])
      const watcher = vi.mocked(watch).mock.results.at(-1)?.value

      if (!(watcher instanceof FSWatcher)) throw new Error("expected a real watcher")
      const ignored = vi.mocked(watch).mock.calls.at(-1)?.[1]?.ignored

      if (typeof ignored !== "function") throw new Error("expected an ignore predicate")
      const databaseNames = ["index.db", "index.db-wal", "index.db-shm", "index.db-journal"]

      expect(databaseNames.map((name) => ignored(join(vault, "data", name)))).toEqual([
        true,
        true,
        true,
        true,
      ])
      await symlink(join(vault, "data"), join(vault, "alias"))
      expect(
        databaseNames.map((name) => search.isDatabaseFile(join(vault, "alias", name))),
      ).toEqual([true, true, true, true])
      expect(search.isDatabaseFile(join(vault, "missing", "index.db"))).toBe(false)
      const changeHandler = watcher.listeners("change")[0]

      if (!changeHandler) throw new Error("expected a change handler")
      for (const name of databaseNames) await changeHandler(join(vault, "data", name))
      await writeFile(join(vault, "other", "index.db-wal"), "ordinary decoy")
      await vi.waitFor(() => expect(upsert).toHaveBeenCalledTimes(2), {
        timeout: 10000,
      })
      expect(upsert).toHaveBeenCalledWith("other/index.db-wal", 14)
      expect(upsert).toHaveBeenCalledWith("alias/owner.txt", 19)
      expect(indexedPaths()).toEqual([
        { path: "alias/owner.txt" },
        { path: "data/owner.txt" },
        { path: "other/index.db-wal" },
      ])
    },
  )

  it("indexes a text file into file content FTS", { timeout: 15000 }, async () => {
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })
    const upsertSpy = vi.spyOn(fileIndex, "upsertFileContent")

    await startWatcherWithStubbedUpdate(
      { vaultPath: vault, search: fileIndex },
      REAL_WATCHER_OPTIONS,
    )

    await writeFile(join(vault, "notes.txt"), "deployment checklist for production release", "utf8")

    await waitFor(() => upsertSpy.mock.calls.length > 0)

    const { results } = await fileIndex.hybridSearch({ query: "deployment checklist" }, logger)
    expect(results.map(({ path, kind, extension }) => ({ path, kind, extension }))).toEqual([
      { path: "notes.txt", kind: "file", extension: ".txt" },
    ])
  })

  it("removes text file content on delete", { timeout: 15000 }, async () => {
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })
    const upsertSpy = vi.spyOn(fileIndex, "upsertFileContent")
    const removeSpy = vi.spyOn(fileIndex, "removeFileContent")

    await startWatcherWithStubbedUpdate(
      { vaultPath: vault, search: fileIndex },
      REAL_WATCHER_OPTIONS,
    )

    await writeFile(join(vault, "temp.csv"), "id,name\n1,ephemeral-data-row", "utf8")
    await waitFor(() => upsertSpy.mock.calls.length > 0)

    await unlink(join(vault, "temp.csv"))
    await waitFor(() => removeSpy.mock.calls.length > 0)

    const { results } = await fileIndex.hybridSearch({ query: "ephemeral-data-row" }, logger)
    expect(results).toEqual([])
  })

  it(
    "replaces a changed SVG's label text, never indexing its markup",
    { timeout: 15000 },
    async () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      const upsertSpy = vi.spyOn(fileIndex, "upsertFileContent")
      const svgPath = join(vault, "diagram.svg")

      await startWatcherWithStubbedUpdate(
        { vaultPath: vault, search: fileIndex },
        REAL_WATCHER_OPTIONS,
      )

      await writeFile(svgPath, '<svg><rect fill="#f0f6fc"/><text>firstlabel</text></svg>', "utf8")
      await waitFor(() => upsertSpy.mock.calls.length > 0)

      expect(await hybridSearchPaths(fileIndex, "firstlabel")).toEqual(["diagram.svg"])

      await writeFile(svgPath, '<svg><rect fill="#f0f6fc"/><text>secondlabel</text></svg>', "utf8")
      await waitFor(() => upsertSpy.mock.calls.length > 1)

      const queries = ["firstlabel", "secondlabel", "f0f6fc"]
      const queryPaths = await Promise.all(
        queries.map((query) => hybridSearchPaths(fileIndex, query)),
      )
      expect(queryPaths).toEqual([[], ["diagram.svg"], []])
    },
  )

  it("indexes a PDF file via extractPdfText", { timeout: 15000 }, async () => {
    const { buildMinimalPdf } = await import("../../obsidian-markdown/__tests__/pdf-fixture.js")
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })
    const upsertSpy = vi.spyOn(fileIndex, "upsertFileContent")

    await startWatcherWithStubbedUpdate(
      { vaultPath: vault, search: fileIndex },
      REAL_WATCHER_OPTIONS,
    )

    await writeFile(join(vault, "doc.pdf"), buildMinimalPdf())
    await vi.waitFor(() => expect(upsertSpy).toHaveBeenCalledTimes(1), { timeout: 8000 })

    const { results } = await fileIndex.hybridSearch({ query: "Hello PDF" }, logger)
    expect(results.map(({ path, kind, extension }) => ({ path, kind, extension }))).toEqual([
      { path: "doc.pdf", kind: "file", extension: ".pdf" },
    ])
  })

  it.each([
    {
      label: ".TXT",
      fileName: "upper.TXT",
      content: "crimson memo\n",
      query: "crimson",
      extension: ".txt",
    },
    {
      label: ".CSV",
      fileName: "Prices.CSV",
      content: "id,item\n1,saffron\n",
      query: "saffron",
      extension: ".csv",
    },
  ])(
    "indexes a file with an uppercase $label extension and removes it on delete",
    { timeout: 15000 },
    async ({ fileName, content, query, extension }) => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      const upsertSpy = vi.spyOn(fileIndex, "upsertFileContent")
      const removeSpy = vi.spyOn(fileIndex, "removeFileContent")

      await startWatcherWithStubbedUpdate(
        { vaultPath: vault, search: fileIndex },
        REAL_WATCHER_OPTIONS,
      )
      await writeFile(join(vault, fileName), content, "utf8")
      await waitFor(() => upsertSpy.mock.calls.length > 0)

      const indexed = await fileIndex.hybridSearch({ query }, logger)
      expect(
        indexed.results.map((result) => ({ path: result.path, extension: result.extension })),
      ).toEqual([{ path: fileName, extension }])

      await unlink(join(vault, fileName))
      await waitFor(() => removeSpy.mock.calls.length > 0)

      const removed = await fileIndex.hybridSearch({ query }, logger)
      expect(removed.results).toEqual([])
    },
  )

  it(
    "indexes a PDF with an uppercase extension and removes it on delete",
    { timeout: 15000 },
    async () => {
      const { buildMinimalPdf } = await import("../../obsidian-markdown/__tests__/pdf-fixture.js")
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      const upsertSpy = vi.spyOn(fileIndex, "upsertFileContent")
      const removeSpy = vi.spyOn(fileIndex, "removeFileContent")

      await startWatcherWithStubbedUpdate(
        { vaultPath: vault, search: fileIndex },
        REAL_WATCHER_OPTIONS,
      )
      await writeFile(join(vault, "Report.PDF"), buildMinimalPdf())
      await vi.waitFor(() => expect(upsertSpy).toHaveBeenCalledTimes(1), { timeout: 8000 })

      const indexed = await fileIndex.hybridSearch({ query: "Hello PDF" }, logger)
      expect(
        indexed.results.map((result) => ({ path: result.path, extension: result.extension })),
      ).toEqual([{ path: "Report.PDF", extension: ".pdf" }])

      await unlink(join(vault, "Report.PDF"))
      await vi.waitFor(() => expect(removeSpy).toHaveBeenCalledTimes(1), { timeout: 8000 })

      const removed = await fileIndex.hybridSearch({ query: "Hello PDF" }, logger)
      expect(removed.results).toEqual([])
    },
  )

  it(
    "links the file cards of a canvas with an uppercase extension and drops them on delete",
    { timeout: 15000 },
    async () => {
      const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
        fileToolsEnabled: true,
      })
      const upsertSpy = vi.spyOn(fileIndex, "upsertFileContent")
      const removeSpy = vi.spyOn(fileIndex, "removeFileContent")
      const canvasSource = JSON.stringify({
        nodes: [{ id: "f1", type: "file", x: 0, y: 0, width: 200, height: 100, file: "Plan.md" }],
        edges: [],
      })

      await startWatcherWithStubbedUpdate(
        { vaultPath: vault, search: fileIndex },
        REAL_WATCHER_OPTIONS,
      )
      await writeFile(join(vault, "Board.Canvas"), canvasSource, "utf8")
      await waitFor(() => upsertSpy.mock.calls.length > 0)

      // Plan.md is never written, so the card is a link to a missing note
      expect(
        fileIndex.getOutgoingLinks(
          { path: "Board.Canvas", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        ),
      ).toEqual([
        {
          path: "Plan.md",
          title: null,
          exists: false,
          kind: "note",
          bytes: null,
          daily_note_forward_ref: false,
        },
      ])

      await unlink(join(vault, "Board.Canvas"))
      await waitFor(() => removeSpy.mock.calls.length > 0)

      expect(
        fileIndex.getOutgoingLinks(
          { path: "Board.Canvas", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        ),
      ).toEqual([])
    },
  )

  it("calls embedFileContent when indexing a non-md file", { timeout: 15000 }, async () => {
    const fileIndex = createSearchIndex(":memory:", undefined, undefined, {
      fileToolsEnabled: true,
    })
    const embedFileSpy = vi.spyOn(fileIndex, "embedFileContent")
    const capturedVersion = Promise.withResolvers<symbol>()
    const realUpsert = fileIndex.upsertFileContent
    vi.spyOn(fileIndex, "upsertFileContent").mockImplementation((params, requestLogger) => {
      const sourceVersion = realUpsert(params, requestLogger)
      capturedVersion.resolve(sourceVersion)
      return sourceVersion
    })

    await startWatcherWithStubbedUpdate(
      { vaultPath: vault, search: fileIndex },
      REAL_WATCHER_OPTIONS,
    )

    await writeFile(join(vault, "data.csv"), "id,name,value\n1,deploy,active\n", "utf8")

    await waitFor(() => embedFileSpy.mock.calls.length > 0)
    const sourceVersion = await capturedVersion.promise
    expect(embedFileSpy).toHaveBeenCalledExactlyOnceWith(
      { filePath: "data.csv", sourceVersion },
      logger,
    )
  })
})

describe("file watcher — obsolete events and embedding queues", () => {
  const createControlledWatcher = async (
    embedder?: Parameters<typeof createSearchIndex>[1],
    options?: { maxFileBytes?: number; pdfExtractor?: PdfExtractor; fileToolsEnabled?: boolean },
  ) => {
    const { fileToolsEnabled = true, ...watchOptions } = options ?? {}
    const testVault = await mkdtemp(join(tmpdir(), "watcher-events-"))
    onTestFinished(() => rm(testVault, { recursive: true }))
    const databasePath = join(testVault, "index.db")
    const search = createSearchIndex(databasePath, embedder, undefined, { fileToolsEnabled })
    const database = new Database(databasePath, { readonly: true })
    sqliteVec.load(database)
    onTestFinished(() => {
      database.close()
    })
    const watcher = installIdleChokidar()
    await startWatcherWithStubbedUpdate({ vaultPath: testVault, search, ...watchOptions })

    const fire = async (event: "add" | "change" | "unlink", fileName: string): Promise<void> => {
      const handler = watcher.listeners(event)[0]

      if (!handler) throw new Error(`${event} handler was not registered`)
      // EventEmitter types listeners as void, but the change handler returns
      // its actual promise, so awaiting it observes the keyword write; a note's
      // or non-PDF file's embedding keeps running after it resolves.
      await handler(join(testVault, fileName))
    }
    return { testVault, search, database, fire }
  }

  it("re-indexes a changed note whose block is not valid YAML from its body, with no error", async () => {
    const { testVault, search, fire } = await createControlledWatcher()
    await writeFile(join(testVault, "note.md"), "---\ntags: [plan]\n---\nolder amber text\n")
    await fire("add", "note.md")
    expect(search.fullTextSearch({ query: "amber" }, logger).map((hit) => hit.path)).toEqual([
      "note.md",
    ])
    const errorSpy = vi.spyOn(logger, "error")
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => {
      errorSpy.mockRestore()
      warnSpy.mockRestore()
    })

    await writeFile(
      join(testVault, "note.md"),
      "---\ntitle: Meeting: Q3 plan\n---\nnewer opal text\n",
    )
    await fire("change", "note.md")

    expect(errorSpy).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      "indexed note without its unreadable properties block",
      {
        path: "note.md",
        error:
          "[Error]: properties block is not valid YAML at line 2, column 8: Nested mappings are not allowed in compact mappings",
      },
    )
    expect(search.fullTextSearch({ query: "amber" }, logger)).toEqual([])
    expect(search.fullTextSearch({ query: "opal" }, logger).map((hit) => hit.path)).toEqual([
      "note.md",
    ])
    expect(search.searchByTag({ tag: "plan" }, logger)).toEqual([])
  })

  it("stores the time a note had before its read, so a write during the read is seen at the next start", async () => {
    const { testVault, database, fire } = await createControlledWatcher()
    const notePath = join(testVault, "note.md")
    const timeBeforeRead = new Date("2026-01-05T10:00:00Z")
    const timeDuringRead = new Date("2026-01-05T10:00:05Z")
    await writeFile(notePath, "older amber text")
    await utimes(notePath, timeBeforeRead, timeBeforeRead)
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    const recordSourceStep = vi.fn<(step: "stat" | "read") => void>()
    vi.mocked(stat).mockImplementation(async (path, options) => {
      const fileStat = await actualFs.stat(path, options)

      if (path === notePath) recordSourceStep("stat")
      return fileStat
    })
    onTestFinished(() => vi.mocked(stat).mockRestore())
    vi.mocked(readFile).mockImplementation(async (path, options) => {
      if (path === notePath) recordSourceStep("read")
      const content = await actualFs.readFile(path, options)

      if (path === notePath) {
        await writeFile(notePath, "newer amber text")
        await utimes(notePath, timeDuringRead, timeDuringRead)
      }
      return content
    })
    onTestFinished(() => {
      vi.mocked(readFile).mockRestore()
    })

    await fire("add", "note.md")

    expect(recordSourceStep).toHaveBeenCalledTimes(2)
    expect(recordSourceStep).toHaveBeenNthCalledWith(1, "stat")
    expect(recordSourceStep).toHaveBeenNthCalledWith(2, "read")
    expect(database.prepare("SELECT content, mtime FROM notes").all()).toEqual([
      { content: "older amber text", mtime: timeBeforeRead.getTime() },
    ])
    expect((await stat(notePath)).mtimeMs).toBe(timeDuringRead.getTime())
  })

  it.each([{ event: "add" }, { event: "change" }] as const)(
    "contains a non-markdown stat failure during $event and recovers",
    async ({ event }) => {
      const { testVault, database, fire } = await createControlledWatcher()
      const filePath = join(testVault, "image.png")
      await writeFile(filePath, "image data")
      const actualFs =
        await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
      const failedPaths = new Set([filePath])
      const statSpy = vi.mocked(statOrNull).mockImplementation(async (requestedPath) => {
        if (failedPaths.has(requestedPath)) throw new Error("controlled stat failure")
        return actualFs.statOrNull(requestedPath)
      })
      const errorSpy = vi.spyOn(logger, "error")
      onTestFinished(() => {
        statSpy.mockRestore()
        errorSpy.mockRestore()
      })

      await expect(fire(event, "image.png")).resolves.toBeUndefined()
      expect(statSpy).toHaveBeenCalledWith(filePath)
      expect(errorSpy).toHaveBeenCalledExactlyOnceWith("failed to stat non-md file", {
        path: "image.png",
        error: "[Error]: controlled stat failure",
      })
      expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([])
      failedPaths.delete(filePath)
      await fire(event, "image.png")
      expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([
        { path: "image.png" },
      ])
      expect(errorSpy).toHaveBeenCalledTimes(1)
    },
  )

  it.each([{ event: "add" }, { event: "change" }] as const)(
    "contains an asset metadata upsert failure during $event and recovers",
    async ({ event }) => {
      const { testVault, search, database, fire } = await createControlledWatcher()
      const filePath = join(testVault, "content.txt")
      await writeFile(filePath, "currentopal")
      const realUpsert = search.upsertNonMdFile
      const failedPaths = new Set(["content.txt"])
      const upsertSpy = vi
        .spyOn(search, "upsertNonMdFile")
        .mockImplementation((requestedPath, bytes) => {
          if (failedPaths.has(requestedPath)) throw new Error("controlled asset upsert failure")
          realUpsert(requestedPath, bytes)
        })
      const contentUpsertSpy = vi.spyOn(search, "upsertFileContent")
      const errorSpy = vi.spyOn(logger, "error")
      onTestFinished(() => errorSpy.mockRestore())

      await expect(fire(event, "content.txt")).resolves.toBeUndefined()
      expect(upsertSpy).toHaveBeenCalledExactlyOnceWith(
        "content.txt",
        Buffer.byteLength("currentopal"),
      )
      expect(contentUpsertSpy).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledExactlyOnceWith("failed to index non-md file metadata", {
        path: "content.txt",
        error: "[Error]: controlled asset upsert failure",
      })
      expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([])
      failedPaths.delete("content.txt")
      await fire(event, "content.txt")
      expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([
        { path: "content.txt" },
      ])
      expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
        { path: "content.txt", content: "currentopal" },
      ])
      expect(errorSpy).toHaveBeenCalledTimes(1)
    },
  )

  it("removes independent file content after a metadata removal failure and retries metadata later", async () => {
    const { testVault, search, database, fire } = await createControlledWatcher()
    const filePath = join(testVault, "content.txt")
    await writeFile(filePath, "currentopal")
    await fire("add", "content.txt")
    await unlink(filePath)
    const realRemove = search.removeNonMdFile
    const removeSpy = vi.spyOn(search, "removeNonMdFile").mockImplementation((requestedPath) => {
      if (requestedPath === "content.txt") throw new Error("controlled asset removal failure")
      realRemove(requestedPath)
    })
    const contentRemoveSpy = vi.spyOn(search, "removeFileContent")
    const errorSpy = vi.spyOn(logger, "error")
    onTestFinished(() => errorSpy.mockRestore())

    await expect(fire("unlink", "content.txt")).resolves.toBeUndefined()
    expect(removeSpy).toHaveBeenCalledExactlyOnceWith("content.txt")
    expect(contentRemoveSpy).toHaveBeenCalledExactlyOnceWith({ filePath: "content.txt" }, logger)
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith("failed to remove non-md file metadata", {
      path: "content.txt",
      error: "[Error]: controlled asset removal failure",
    })
    expect(await statOrNull(filePath)).toBeNull()
    expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([
      { path: "content.txt" },
    ])
    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([])
    removeSpy.mockRestore()
    await fire("unlink", "content.txt")
    expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([])
    expect(database.prepare("SELECT path FROM file_content").all()).toEqual([])
    expect(errorSpy).toHaveBeenCalledTimes(1)
  })

  it.each([
    { label: "an attachment", fileName: "B.png", fileContent: "png", linkLine: "![[B.png]]" },
    {
      label: "a canvas",
      fileName: "Board.canvas",
      fileContent: JSON.stringify({ nodes: [], edges: [] }),
      linkLine: "[[Board]]",
    },
  ])(
    "moves a link off $label it removes to the remaining file with that name",
    async ({ fileName, fileContent, linkLine }) => {
      const { testVault, search, fire } = await createControlledWatcher()
      // The link resolves to the shorter path while both files exist.
      const shorterPath = `a/${fileName}`
      const longerPath = `zzzz-long/${fileName}`
      await mkdir(join(testVault, "a"))
      await mkdir(join(testVault, "zzzz-long"))
      await writeFile(join(testVault, shorterPath), fileContent)
      await writeFile(join(testVault, longerPath), fileContent)
      await writeFile(join(testVault, "source.md"), `# Source\n\n${linkLine}\n`)
      for (const filePath of [shorterPath, longerPath, "source.md"]) {
        await fire("add", filePath)
      }
      const linkFromSource = () => {
        const outgoingLinks = search.getOutgoingLinks(
          { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        )
        return outgoingLinks.map((link) => ({ path: link.path, exists: link.exists }))
      }
      const linkBeforeRemoval = linkFromSource()

      await unlink(join(testVault, shorterPath))
      await fire("unlink", shorterPath)

      expect(linkBeforeRemoval).toEqual([{ path: shorterPath, exists: true }])
      expect(linkFromSource()).toEqual([{ path: longerPath, exists: true }])
    },
  )

  it("indexes a canvas that starts with a byte-order mark on an add event", async () => {
    const { testVault, search, fire } = await createControlledWatcher()
    await writeFile(join(testVault, "target.md"), "# Target\n")
    await fire("add", "target.md")
    // U+FEFF first, as a Windows editor can save it; the card text holds a
    // word no other file has, so a search hit can only come from this canvas.
    const canvasWithMark = `\uFEFF${JSON.stringify({
      nodes: [
        { id: "text", type: "text", x: 0, y: 0, width: 100, height: 100, text: "quartzite" },
        { id: "file", type: "file", x: 0, y: 200, width: 100, height: 100, file: "target.md" },
      ],
      edges: [],
    })}`
    await writeFile(join(testVault, "board.canvas"), canvasWithMark)

    await fire("add", "board.canvas")

    expect(search.getBacklinks({ path: "target.md" }, logger).map((link) => link.path)).toEqual([
      "board.canvas",
    ])
    expect(
      (await search.hybridSearch({ query: "quartzite" }, logger)).results.map(
        (result) => result.path,
      ),
    ).toEqual(["board.canvas"])
  })

  it("reports both independent unlink failures and recovers on a later event", async () => {
    const { testVault, search, database, fire } = await createControlledWatcher()
    await writeFile(join(testVault, "content.txt"), "currentopal")
    await fire("add", "content.txt")
    await unlink(join(testVault, "content.txt"))
    const metadataSpy = vi.spyOn(search, "removeNonMdFile").mockImplementationOnce(() => {
      throw new Error("metadata removal failed")
    })
    const contentSpy = vi.spyOn(search, "removeFileContent").mockImplementationOnce(() => {
      throw new Error("content removal failed")
    })
    const errorSpy = vi.spyOn(logger, "error")
    onTestFinished(() => errorSpy.mockRestore())

    await fire("unlink", "content.txt")

    expect(metadataSpy).toHaveBeenCalledExactlyOnceWith("content.txt")
    expect(contentSpy).toHaveBeenCalledExactlyOnceWith({ filePath: "content.txt" }, logger)
    expect(errorSpy).toHaveBeenCalledTimes(2)
    expect(errorSpy).toHaveBeenCalledWith("failed to remove non-md file metadata", {
      path: "content.txt",
      error: "[Error]: metadata removal failed",
    })
    expect(errorSpy).toHaveBeenCalledWith("failed to remove file content", {
      path: "content.txt",
      error: "[Error]: content removal failed",
    })
    expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([
      { path: "content.txt" },
    ])
    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
      { path: "content.txt", content: "currentopal" },
    ])
    await fire("unlink", "content.txt")
    expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([])
    expect(database.prepare("SELECT path FROM file_content").all()).toEqual([])
    expect(errorSpy).toHaveBeenCalledTimes(2)
  })

  it("cleans canvas links and vectors and rejects its held model after metadata removal fails", async () => {
    const vector = new Float32Array(384).fill(0.1)
    const modelEntered = Promise.withResolvers<undefined>()
    const releaseModel = Promise.withResolvers<Float32Array>()
    const modelFinished = Promise.withResolvers<undefined>()
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi
        .fn()
        .mockResolvedValueOnce(vector)
        .mockImplementationOnce(() => {
          modelEntered.resolve(undefined)
          return releaseModel.promise
        }),
      embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => vector)),
    }
    const { testVault, search, database, fire } = await createControlledWatcher(embedder)
    const canvasContent = (text: string): string =>
      JSON.stringify({
        nodes: [
          { id: "text", type: "text", x: 0, y: 0, width: 100, height: 100, text },
          { id: "file", type: "file", x: 0, y: 200, width: 100, height: 100, file: "target.md" },
        ],
        edges: [],
      })
    search.upsertNote(
      withBodyTags({
        filePath: "target.md",
        rawContent: "targetamber",
        fileStat: { mtimeMs: 1000, size: 11 },
      }),
      logger,
    )
    search.upsertNonMdFile("board.canvas", 100)
    const initialVersion = search.upsertFileContent(
      {
        filePath: "board.canvas",
        rawContent: canvasContent("oldquartz"),
        fileStat: { mtimeMs: 1000, size: 100 },
      },
      logger,
    )
    await search.embedFileContent(
      { filePath: "board.canvas", sourceVersion: initialVersion },
      logger,
    )
    expect(database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()).toEqual({
      count: 1,
    })
    expect(search.getBacklinks({ path: "target.md" }, logger).map((link) => link.path)).toEqual([
      "board.canvas",
    ])
    const realEmbed = search.embedFileContent
    const pendingJobs: Promise<void>[] = []
    vi.spyOn(search, "embedFileContent").mockImplementation((params, requestLogger) => {
      const modelJob = realEmbed(params, requestLogger)
      pendingJobs.push(modelJob)
      // The detached job must settle before the fixture is removed.
      return modelJob.finally(() => modelFinished.resolve(undefined))
    })
    onTestFinished(async () => {
      releaseModel.resolve(vector)
      await Promise.allSettled(pendingJobs)
    })
    await writeFile(join(testVault, "board.canvas"), canvasContent("newopal"))
    await fire("change", "board.canvas")
    await modelEntered.promise
    await unlink(join(testVault, "board.canvas"))
    const metadataSpy = vi.spyOn(search, "removeNonMdFile").mockImplementationOnce(() => {
      throw new Error("metadata removal failed")
    })
    const errorSpy = vi.spyOn(logger, "error")
    onTestFinished(() => errorSpy.mockRestore())

    await fire("unlink", "board.canvas")

    expect(errorSpy).toHaveBeenCalledExactlyOnceWith("failed to remove non-md file metadata", {
      path: "board.canvas",
      error: "[Error]: metadata removal failed",
    })
    expect(
      database.prepare("SELECT path FROM non_md_files WHERE path = 'board.canvas'").all(),
    ).toEqual([{ path: "board.canvas" }])
    expect(database.prepare("SELECT path FROM file_content").all()).toEqual([])
    expect(database.prepare("SELECT file_path FROM file_content_chunks").all()).toEqual([])
    expect(database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()).toEqual({
      count: 0,
    })
    expect(search.getBacklinks({ path: "target.md" }, logger)).toEqual([])
    releaseModel.resolve(vector)
    await modelFinished.promise
    expect(database.prepare("SELECT file_path FROM file_content_chunks").all()).toEqual([])
    expect(database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()).toEqual({
      count: 0,
    })
    await fire("unlink", "board.canvas")
    expect(
      database.prepare("SELECT path FROM non_md_files WHERE path = 'board.canvas'").all(),
    ).toEqual([])
    expect(metadataSpy).toHaveBeenCalledTimes(2)
  })

  it.each([{ event: "add" }, { event: "change" }] as const)(
    "contains a non-markdown read failure during $event and recovers",
    async ({ event }) => {
      const { testVault, search, database, fire } = await createControlledWatcher()
      const filePath = join(testVault, "content.txt")
      await writeFile(filePath, "currentopal")
      const actualFsUtils =
        await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
      const readSpy = vi.mocked(readFileTextPrefix).mockImplementation(async (params) => {
        if (params.path === filePath) throw new Error("controlled content read failure")
        return actualFsUtils.readFileTextPrefix(params)
      })
      const contentSpy = vi.spyOn(search, "upsertFileContent")
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => {
        readSpy.mockRestore()
        warnSpy.mockRestore()
      })

      await expect(fire(event, "content.txt")).resolves.toBeUndefined()
      expect(readSpy).toHaveBeenCalledWith({ path: filePath, maxBytes: 4_194_304 })
      expect(warnSpy).toHaveBeenCalledExactlyOnceWith("file content indexing failed", {
        path: "content.txt",
        error: "[Error]: controlled content read failure",
      })
      expect(contentSpy).not.toHaveBeenCalled()
      expect(database.prepare("SELECT path, bytes FROM non_md_files").all()).toEqual([
        { path: "content.txt", bytes: Buffer.byteLength("currentopal") },
      ])
      expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([])
      readSpy.mockRestore()
      await fire(event, "content.txt")
      expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
        { path: "content.txt", content: "currentopal" },
      ])
      expect(warnSpy).toHaveBeenCalledTimes(1)
    },
  )

  it.each([{ event: "add" }, { event: "change" }] as const)(
    "contains a PDF extraction failure during $event and recovers",
    async ({ event }) => {
      const { testVault, search, database, fire } = await createControlledWatcher()
      await writeFile(join(testVault, "doc.pdf"), "controlled PDF bytes")
      // A wrapped error, so the log must carry the cause as well as the wrapper
      const extractSpy = vi
        .mocked(extractPdfText)
        .mockRejectedValueOnce(
          new Error("PDF reader could not start", {
            cause: new Error("controlled PDF engine failure"),
          }),
        )
        .mockResolvedValueOnce({ text: "recoveredopal", totalPages: 1 })
      const nameOnlySpy = vi.spyOn(search, "upsertFileNameOnly")
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => {
        extractSpy.mockRestore()
        warnSpy.mockRestore()
      })

      await expect(fire(event, "doc.pdf")).resolves.toBeUndefined()
      expect(extractSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledExactlyOnceWith("file content indexing failed", {
        path: "doc.pdf",
        error: "[Error]: PDF reader could not start",
        cause: "[Error]: controlled PDF engine failure",
      })
      expect(nameOnlySpy).toHaveBeenCalledExactlyOnceWith(
        {
          filePath: "doc.pdf",
          fileStat: { mtimeMs: (await stat(join(testVault, "doc.pdf"))).mtimeMs, size: 20 },
        },
        logger,
      )
      expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([{ path: "doc.pdf" }])
      expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
        { path: "doc.pdf", content: "" },
      ])
      await fire(event, "doc.pdf")
      expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
        { path: "doc.pdf", content: "recoveredopal" },
      ])
      expect(extractSpy).toHaveBeenCalledTimes(2)
      expect(warnSpy).toHaveBeenCalledTimes(1)
    },
  )

  it("contains a file content removal failure during unlink and allows a later unlink", async () => {
    const { testVault, search, database, fire } = await createControlledWatcher()
    const filePath = join(testVault, "content.txt")
    await writeFile(filePath, "currentopal")
    await fire("add", "content.txt")
    await unlink(filePath)
    const realRemove = search.removeFileContent
    const removeSpy = vi
      .spyOn(search, "removeFileContent")
      .mockImplementation((params, requestLogger) => {
        if (params.filePath === "content.txt") throw new Error("controlled content removal failure")
        realRemove(params, requestLogger)
      })
    const errorSpy = vi.spyOn(logger, "error")
    onTestFinished(() => errorSpy.mockRestore())

    await expect(fire("unlink", "content.txt")).resolves.toBeUndefined()
    expect(removeSpy).toHaveBeenCalledExactlyOnceWith({ filePath: "content.txt" }, logger)
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith("failed to remove file content", {
      path: "content.txt",
      error: "[Error]: controlled content removal failure",
    })
    expect(await statOrNull(filePath)).toBeNull()
    expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([])
    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
      { path: "content.txt", content: "currentopal" },
    ])
    removeSpy.mockRestore()
    await fire("unlink", "content.txt")
    expect(database.prepare("SELECT path FROM file_content").all()).toEqual([])
    expect(errorSpy).toHaveBeenCalledTimes(1)
  })

  it("contains a note removal failure during unlink and allows a later unlink", async () => {
    const { testVault, search, database, fire } = await createControlledWatcher()
    const filePath = join(testVault, "note.md")
    await writeFile(filePath, "currentopal")
    await fire("add", "note.md")
    await unlink(filePath)
    const realRemove = search.removeNote
    const removeSpy = vi.spyOn(search, "removeNote").mockImplementation((requestedPath) => {
      if (requestedPath === "note.md") throw new Error("controlled note removal failure")
      realRemove(requestedPath)
    })
    const errorSpy = vi.spyOn(logger, "error")
    onTestFinished(() => errorSpy.mockRestore())

    await expect(fire("unlink", "note.md")).resolves.toBeUndefined()
    expect(removeSpy).toHaveBeenCalledExactlyOnceWith("note.md")
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith("failed to remove note from index", {
      path: "note.md",
      error: "[Error]: controlled note removal failure",
    })
    expect(await statOrNull(filePath)).toBeNull()
    expect(database.prepare("SELECT path, content FROM notes").all()).toEqual([
      { path: "note.md", content: "currentopal" },
    ])
    removeSpy.mockRestore()
    await fire("unlink", "note.md")
    expect(database.prepare("SELECT path FROM notes").all()).toEqual([])
    expect(errorSpy).toHaveBeenCalledTimes(1)
  })

  it.each([{ operation: "read" }, { operation: "stat" }] as const)(
    "treats a note disappearing during its $operation as a benign source race",
    async ({ operation }) => {
      const { testVault, search, database, fire } = await createControlledWatcher()
      const filePath = join(testVault, "note.md")
      await writeFile(filePath, "committedamber")
      await fire("add", "note.md")
      const missingSource = Object.assign(new Error("controlled missing source"), {
        code: "ENOENT",
      })
      const sourceSpy = operation === "read" ? vi.mocked(readFile) : vi.mocked(stat)
      sourceSpy.mockRejectedValueOnce(missingSource)
      const upsertSpy = vi.spyOn(search, "upsertNote")
      const embedSpy = vi.spyOn(search, "embedNote")
      const debugSpy = vi.spyOn(logger, "debug")
      const errorSpy = vi.spyOn(logger, "error")
      onTestFinished(() => {
        sourceSpy.mockRestore()
        debugSpy.mockRestore()
        errorSpy.mockRestore()
      })

      await expect(fire("change", "note.md")).resolves.toBeUndefined()

      expect(debugSpy).toHaveBeenCalledExactlyOnceWith("change event skipped, file vanished", {
        path: "note.md",
      })
      expect(errorSpy).not.toHaveBeenCalled()
      expect(upsertSpy).not.toHaveBeenCalled()
      expect(embedSpy).not.toHaveBeenCalled()
      expect(database.prepare("SELECT path, content FROM notes").all()).toEqual([
        { path: "note.md", content: "committedamber" },
      ])
      await unlink(filePath)
      await fire("unlink", "note.md")
      expect(database.prepare("SELECT path, content FROM notes").all()).toEqual([])
      await writeFile(filePath, "recoveredopal")
      await fire("add", "note.md")
      expect(database.prepare("SELECT path, content FROM notes").all()).toEqual([
        { path: "note.md", content: "recoveredopal" },
      ])
      expect(upsertSpy).toHaveBeenCalledTimes(1)
    },
  )

  it.each([
    { operation: "read", code: "EACCES" },
    { operation: "stat", code: "EIO" },
    { operation: "upsert", code: "ENOENT" },
    { operation: "embed", code: "ENOENT" },
  ] as const)("keeps $operation $code failures at error level", async ({ operation, code }) => {
    const { testVault, search, fire } = await createControlledWatcher()
    await writeFile(join(testVault, "note.md"), "currentamber")
    const failure = Object.assign(new Error("controlled operation failure"), { code })
    const errorSpy = vi.spyOn(logger, "error")
    const debugSpy = vi.spyOn(logger, "debug")
    const restoreOperations: Array<() => void> = []
    onTestFinished(() => {
      restoreOperations.forEach((restore) => restore())
      errorSpy.mockRestore()
      debugSpy.mockRestore()
    })
    if (operation === "read") {
      vi.mocked(readFile).mockRejectedValueOnce(failure)
      restoreOperations.push(() => vi.mocked(readFile).mockRestore())
    }
    if (operation === "stat") {
      vi.mocked(stat).mockRejectedValueOnce(failure)
      restoreOperations.push(() => vi.mocked(stat).mockRestore())
    }
    if (operation === "upsert") {
      const upsertSpy = vi.spyOn(search, "upsertNote").mockImplementationOnce(() => {
        throw failure
      })
      restoreOperations.push(() => upsertSpy.mockRestore())
    }
    if (operation === "embed") {
      const embedSpy = vi.spyOn(search, "embedNote").mockRejectedValueOnce(failure)
      restoreOperations.push(() => embedSpy.mockRestore())
    }

    await expect(fire("add", "note.md")).resolves.toBeUndefined()

    expect(errorSpy).toHaveBeenCalledExactlyOnceWith("failed to process file change", {
      path: "note.md",
      error: "[Error]: controlled operation failure",
    })
    expect(debugSpy).not.toHaveBeenCalledWith("change event skipped, file vanished", {
      path: "note.md",
    })
  })

  /** Holds the first read of filePath open until release() runs. A note is
   *  read whole and a text file through the prefix reader, so both are held. */
  const delayFirstRead = async (filePath: string) => {
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    const actualFsUtils =
      await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const delayedPaths = new Set<string>()
    const holdFirstRead = async (requestedPath: unknown): Promise<void> => {
      if (requestedPath !== filePath || delayedPaths.has(filePath)) return

      delayedPaths.add(filePath)
      entered.resolve(undefined)
      await release.promise
    }
    vi.mocked(readFile).mockImplementation(async (requestedPath, options) => {
      const content = await actualFs.readFile(requestedPath, options)
      await holdFirstRead(requestedPath)
      return content
    })
    vi.mocked(readFileTextPrefix).mockImplementation(async (params) => {
      const content = await actualFsUtils.readFileTextPrefix(params)
      await holdFirstRead(params.path)
      return content
    })
    onTestFinished(() => {
      vi.mocked(readFile).mockRestore()
      vi.mocked(readFileTextPrefix).mockRestore()
    })
    return { entered: entered.promise, release: () => release.resolve(undefined) }
  }

  it.each([
    { fileName: "note.md", sourceTable: "notes" },
    { fileName: "content.txt", sourceTable: "file_content" },
  ])("rejects a delayed $fileName read after unlink", async ({ fileName, sourceTable }) => {
    const { testVault, database, fire } = await createControlledWatcher()
    const filePath = join(testVault, fileName)
    await writeFile(filePath, "oldquartz")
    await fire("change", fileName)
    const delayedRead = await delayFirstRead(filePath)
    const lateChange = fire("change", fileName)
    await delayedRead.entered
    await unlink(filePath)
    await fire("unlink", fileName)

    expect(database.prepare(`SELECT path FROM ${sourceTable}`).all()).toEqual([])
    delayedRead.release()
    await lateChange
    expect(database.prepare(`SELECT path FROM ${sourceTable}`).all()).toEqual([])
    expect(database.prepare("SELECT path FROM notes").all()).toEqual([])
    expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([])
  })

  it.each([
    { fileName: "note.md", sourceTable: "notes" },
    { fileName: "content.txt", sourceTable: "file_content" },
  ])(
    "rejects an older $fileName read after the newer handler finishes",
    async ({ fileName, sourceTable }) => {
      const { testVault, database, fire } = await createControlledWatcher()
      const filePath = join(testVault, fileName)
      await writeFile(filePath, "oldquartz")
      const delayedRead = await delayFirstRead(filePath)
      const olderChange = fire("change", fileName)
      await delayedRead.entered
      await writeFile(filePath, "newopal")
      await fire("change", fileName)

      expect(database.prepare(`SELECT path, content FROM ${sourceTable}`).all()).toEqual([
        { path: fileName, content: "newopal" },
      ])
      delayedRead.release()
      await olderChange
      expect(database.prepare(`SELECT path, content FROM ${sourceTable}`).all()).toEqual([
        { path: fileName, content: "newopal" },
      ])
    },
  )

  it("parses no body tags for a note read that a newer change superseded", async () => {
    const { testVault, fire } = await createControlledWatcher()
    const filePath = join(testVault, "note.md")
    await writeFile(filePath, "oldquartz #old")
    const parseSpy = vi.spyOn(inProcessBodyTagParser, "parse")
    onTestFinished(() => parseSpy.mockRestore())
    const delayedRead = await delayFirstRead(filePath)
    const olderChange = fire("change", "note.md")
    await delayedRead.entered
    await writeFile(filePath, "newopal #new")
    await fire("change", "note.md")
    delayedRead.release()
    await olderChange

    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(parseSpy).toHaveBeenCalledWith(
      { notePath: "note.md", body: "newopal #new", signal: expect.any(AbortSignal) },
      logger,
    )
  })

  it.each([
    { outcome: "over-limit", label: "passes the limit" },
    { outcome: "failed", label: "fails" },
  ] as const)(
    "indexes a changed note without its stored body tags when its body-tag parse $label",
    async ({ outcome }) => {
      const { testVault, search, fire } = await createControlledWatcher()
      await writeFile(join(testVault, "note.md"), "firstversion #stored")
      await fire("add", "note.md")
      expect(search.searchByTag({ tag: "stored" }, logger).map((note) => note.path)).toEqual([
        "note.md",
      ])
      await writeFile(join(testVault, "note.md"), "slowjasper #slow")
      const parseSpy = vi.spyOn(inProcessBodyTagParser, "parse").mockResolvedValueOnce({ outcome })
      onTestFinished(() => parseSpy.mockRestore())

      await fire("change", "note.md")

      expect(parseSpy).toHaveBeenCalledExactlyOnceWith(
        { notePath: "note.md", body: "slowjasper #slow", signal: expect.any(AbortSignal) },
        logger,
      )
      expect(
        search
          .fullTextSearch({ query: "slowjasper" }, logger)
          .map(({ path, body_tags }) => ({ path, body_tags })),
      ).toEqual([{ path: "note.md", body_tags: undefined }])
    },
  )

  it("keeps the newer event active when an older handler finishes first", async () => {
    const { testVault, database, fire } = await createControlledWatcher()
    const filePath = join(testVault, "note.md")
    await writeFile(filePath, "oldquartz")
    const olderRead = await delayFirstRead(filePath)
    const olderChange = fire("change", "note.md")
    await olderRead.entered
    await writeFile(filePath, "newopal")
    const newerRead = await delayFirstRead(filePath)
    const newerChange = fire("change", "note.md")
    await newerRead.entered
    olderRead.release()
    await olderChange
    expect(database.prepare("SELECT path FROM notes").all()).toEqual([])
    newerRead.release()
    await newerChange
    expect(database.prepare("SELECT path, content FROM notes").all()).toEqual([
      { path: "note.md", content: "newopal" },
    ])
  })

  it("keeps the committed note when a newer read fails and an older read finishes late", async () => {
    const { testVault, database, fire } = await createControlledWatcher()
    const filePath = join(testVault, "note.md")
    await writeFile(filePath, "committedamber")
    await fire("change", "note.md")
    await writeFile(filePath, "oldquartz")
    const delayedRead = await delayFirstRead(filePath)
    const olderChange = fire("change", "note.md")
    await delayedRead.entered
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(readFile).mockImplementation(async (requestedPath, options) => {
      if (requestedPath === filePath) throw new Error("controlled read failure")
      return actualFs.readFile(requestedPath, options)
    })
    const errorSpy = vi.spyOn(logger, "error")
    onTestFinished(() => errorSpy.mockRestore())
    await fire("change", "note.md")
    delayedRead.release()
    await olderChange

    expect(errorSpy).toHaveBeenCalledWith("failed to process file change", {
      path: "note.md",
      error: "[Error]: controlled read failure",
    })
    expect(database.prepare("SELECT path, content FROM notes").all()).toEqual([
      { path: "note.md", content: "committedamber" },
    ])
  })

  it("rejects non-markdown metadata after unlink during stat", async () => {
    const { testVault, database, fire } = await createControlledWatcher()
    const filePath = join(testVault, "image.png")
    await writeFile(filePath, "image data")
    await fire("change", "image.png")
    const actualFs =
      await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
    const statEntered = Promise.withResolvers<undefined>()
    const releaseStat = Promise.withResolvers<undefined>()
    vi.mocked(statOrNull).mockImplementation(async (requestedPath) => {
      const fileStat = await actualFs.statOrNull(requestedPath)

      if (requestedPath === filePath) {
        statEntered.resolve(undefined)
        await releaseStat.promise
      }
      return fileStat
    })
    onTestFinished(() => vi.mocked(statOrNull).mockRestore())
    const lateChange = fire("change", "image.png")
    await statEntered.promise
    await unlink(filePath)
    await fire("unlink", "image.png")
    expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([])
    releaseStat.resolve(undefined)
    await lateChange
    expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([])
  })

  it("rejects a PDF extraction that finishes after unlink", async () => {
    const { testVault, database, fire } = await createControlledWatcher()
    const { buildMinimalPdf } = await import("../../obsidian-markdown/__tests__/pdf-fixture.js")
    const filePath = join(testVault, "doc.pdf")
    await writeFile(filePath, buildMinimalPdf())
    const extractionEntered = Promise.withResolvers<undefined>()
    const releaseExtraction = Promise.withResolvers<undefined>()
    const actualPdf = await vi.importActual<typeof import("../../obsidian-markdown/pdf.js")>(
      "../../obsidian-markdown/pdf.js",
    )
    const extractionSpy = vi.mocked(extractPdfText).mockImplementation(async (pdfData) => {
      const extracted = await actualPdf.extractPdfText(pdfData)
      extractionEntered.resolve(undefined)
      await releaseExtraction.promise
      return extracted
    })
    onTestFinished(() => extractionSpy.mockRestore())
    const lateChange = fire("change", "doc.pdf")
    await extractionEntered.promise
    await unlink(filePath)
    await fire("unlink", "doc.pdf")
    expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([])
    releaseExtraction.resolve(undefined)
    await lateChange
    expect(database.prepare("SELECT path FROM file_content").all()).toEqual([])
    expect(extractionSpy).toHaveBeenCalledTimes(1)
  })

  it.each([
    {
      label: "finishes with stale text",
      olderResult: { status: "extracted", result: { text: "oldamber", totalPages: 1 } },
    },
    { label: "is cancelled while queued", olderResult: { status: "cancelled" } },
  ] satisfies ReadonlyArray<{ label: string; olderResult: PdfIndexExtraction }>)(
    "retains the latest PDF edit after an older extraction $label",
    async ({ olderResult }) => {
      const olderRequested = Promise.withResolvers<undefined>()
      const newerRequested = Promise.withResolvers<undefined>()
      const olderExtraction = Promise.withResolvers<PdfIndexExtraction>()
      const releaseNewer = Promise.withResolvers<undefined>()
      // The real extractor runs one job at a time, so the newer job waits for the older one.
      const extractForIndex = vi
        .fn<PdfExtractor["extractForIndex"]>()
        .mockImplementationOnce(async () => {
          olderRequested.resolve(undefined)
          return olderExtraction.promise
        })
        .mockImplementationOnce(async () => {
          newerRequested.resolve(undefined)
          await olderExtraction.promise
          await releaseNewer.promise
          return { status: "extracted", result: { text: "newopal", totalPages: 1 } }
        })
      const pdfExtractor: PdfExtractor = { ...unusedPdfExtractor, extractForIndex }
      const { testVault, database, fire } = await createControlledWatcher(undefined, {
        pdfExtractor,
      })
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => {
        warnSpy.mockRestore()
        olderExtraction.resolve({ status: "cancelled" })
        releaseNewer.resolve(undefined)
      })
      const filePath = join(testVault, "edited.pdf")
      await writeFile(filePath, "old PDF")
      const olderChange = fire("add", "edited.pdf")
      await olderRequested.promise
      await writeFile(filePath, "new PDF content")
      const newerChange = fire("change", "edited.pdf")
      await newerRequested.promise
      olderExtraction.resolve(olderResult)
      await olderChange

      expect(database.prepare("SELECT path, content, bytes FROM file_content").all()).toEqual([
        { path: "edited.pdf", content: "", bytes: 15 },
      ])
      releaseNewer.resolve(undefined)
      await newerChange
      expect(database.prepare("SELECT path, content, bytes FROM file_content").all()).toEqual([
        { path: "edited.pdf", content: "newopal", bytes: 15 },
      ])
      expect(extractForIndex).toHaveBeenCalledTimes(2)
      expect(extractForIndex).toHaveBeenNthCalledWith(
        1,
        { path: "edited.pdf", firstPage: 1, coalesce: true },
        logger,
      )
      expect(extractForIndex).toHaveBeenNthCalledWith(
        2,
        { path: "edited.pdf", firstPage: 1, coalesce: true },
        logger,
      )
      expect(warnSpy).not.toHaveBeenCalled()
    },
  )

  /** A controlled watcher whose PDFs go through the real extractor and its child. Returns the reads
   *  finished so far, in order. */
  const createWatcherWithRealExtractor = async (onRequest?: (request: string) => void) => {
    const finishedReads: string[] = []
    // The extractor needs the vault the watcher creates; no read is requested before both exist
    let realExtractor: PdfExtractor = unusedPdfExtractor
    const controlledWatcher = await createControlledWatcher(undefined, {
      pdfExtractor: {
        ...unusedPdfExtractor,
        extractForIndex: async (params, requestLogger) => {
          const reading = realExtractor.extractForIndex(params, requestLogger)
          const request = `${params.path} from ${params.firstPage}`
          onRequest?.(request)
          const extraction = await reading
          finishedReads.push(request)
          return extraction
        },
      },
    })
    realExtractor = createTestPdfExtractor(controlledWatcher.testVault)
    return { ...controlledWatcher, finishedReads }
  }

  it(
    "finds a phrase late in a long PDF added while the server runs, through the real child",
    { timeout: 20_000 },
    async () => {
      const { buildLongTextPdf } = await import("../../obsidian-markdown/__tests__/pdf-fixture.js")
      const { testVault, search, database, fire } = await createWatcherWithRealExtractor()
      // Pages 1 to 13 fill the 100 KiB search row; the marker is on page 28 of 30
      const lastLines = Array.from({ length: 30 }, (_, pageIndex) => {
        return pageIndex === 27 ? "lateamethyst marker" : `end of page ${pageIndex + 1}`
      })
      await writeFile(join(testVault, "Manual.pdf"), buildLongTextPdf(lastLines))

      await fire("add", "Manual.pdf")
      await vi.waitFor(async () => {
        expect(await hybridSearchPaths(search, "lateamethyst marker")).toEqual(["Manual.pdf"])
      }, 10_000)

      const [searchRow] = database
        .prepare<[], { content: string }>("SELECT content FROM file_content")
        .all()
      expect(Buffer.byteLength(searchRow?.content ?? "")).toBe(102_400)
      expect(searchRow?.content).not.toContain("lateamethyst")
    },
  )

  it(
    "serves a new PDF's first read before waiting later pages, which long PDFs read in turn",
    { timeout: 20_000 },
    async () => {
      const { buildLongTextPdf, buildMinimalPdf } =
        await import("../../obsidian-markdown/__tests__/pdf-fixture.js")
      // Each add starts when the request beside it is made: B.pdf's first read then waits behind
      // A.pdf's, and Short.pdf's goes ahead of B.pdf's later pages
      const addOnRequest = new Map([
        ["A.pdf from 1", "B.pdf"],
        ["B.pdf from 14", "Short.pdf"],
      ])
      const { testVault, fire, finishedReads } = await createWatcherWithRealExtractor((request) => {
        const nextPdf = addOnRequest.get(request)

        if (nextPdf) void fire("add", nextPdf)
      })
      const lastLines = Array.from({ length: 30 }, (_, pageIndex) => `end of ${pageIndex + 1}`)
      await writeFile(join(testVault, "A.pdf"), buildLongTextPdf(lastLines))
      await writeFile(join(testVault, "B.pdf"), buildLongTextPdf(lastLines))
      await writeFile(join(testVault, "Short.pdf"), buildMinimalPdf())

      await fire("add", "A.pdf")
      await vi.waitFor(() => expect(finishedReads).toHaveLength(7), 15_000)

      const isLongPdfRead = (read: string): boolean => read !== "Short.pdf from 1"
      expect(finishedReads.filter(isLongPdfRead)).toEqual([
        "A.pdf from 1",
        "B.pdf from 1",
        "A.pdf from 14",
        "B.pdf from 14",
        "A.pdf from 27",
        "B.pdf from 27",
      ])
      // Short.pdf's read is requested after B.pdf's later one. Whether A.pdf's has started by then
      // depends on timing, so its place against that read is left open.
      expect(finishedReads.indexOf("Short.pdf from 1")).toBeLessThan(
        finishedReads.indexOf("B.pdf from 14"),
      )
    },
  )

  it("indexes the next new file while a long PDF's later pages are still being read", async () => {
    const laterRead = Promise.withResolvers<PdfIndexExtraction>()
    const extractForIndex = vi.fn<PdfExtractor["extractForIndex"]>(async ({ firstPage }) => {
      if (firstPage > 1) return laterRead.promise
      return { status: "extracted", result: { text: "first pages", totalPages: 60, nextPage: 20 } }
    })
    const { testVault, search, database, fire } = await createControlledWatcher(undefined, {
      pdfExtractor: { ...unusedPdfExtractor, extractForIndex },
    })
    const deepTexts = () => database.prepare("SELECT content FROM file_content_deep_fts").all()
    await writeFile(join(testVault, "Long.pdf"), "controlled PDF bytes")
    await writeFile(join(testVault, "note.md"), "amber note\n")

    await fire("add", "Long.pdf")
    await fire("add", "note.md")
    expect(search.fullTextSearch({ query: "amber" }, logger).map((hit) => hit.path)).toEqual([
      "note.md",
    ])
    await vi.waitFor(() => expect(extractForIndex).toHaveBeenCalledTimes(2))
    expect(deepTexts()).toEqual([])

    laterRead.resolve({ status: "extracted", result: { text: "later pages", totalPages: 60 } })
    await vi.waitFor(() => expect(deepTexts()).toEqual([{ content: "later pages" }]))
  })

  it("asks for no later page when a new PDF's first read alone fills 4 MiB", async () => {
    // Exactly 4 MiB, the most one read returns: about a third of that counted in characters
    const firstRead = `${"•".repeat(1_398_101)}!`
    const extractForIndex = vi.fn<PdfExtractor["extractForIndex"]>(async () => {
      return { status: "extracted", result: { text: firstRead, totalPages: 60, nextPage: 2 } }
    })
    const debugSpy = vi.spyOn(logger, "debug")
    onTestFinished(() => debugSpy.mockRestore())
    const { testVault, fire } = await createControlledWatcher(undefined, {
      pdfExtractor: { ...unusedPdfExtractor, extractForIndex },
    })
    await writeFile(join(testVault, "Huge page.pdf"), "controlled PDF bytes")

    await fire("add", "Huge page.pdf")
    // Logged once reading on in the PDF ends, which no caller waits for
    await vi.waitFor(() => {
      expect(debugSpy).toHaveBeenCalledWith("read a PDF's later pages", {
        path: "Huge page.pdf",
        textBytes: 4_194_304,
      })
    })

    expect(extractForIndex).toHaveBeenCalledExactlyOnceWith(
      { path: "Huge page.pdf", firstPage: 1, coalesce: true },
      logger,
    )
  })

  it("drops a long PDF's later text once the PDF is replaced by a short one", async () => {
    const extractForIndex = vi
      .fn<PdfExtractor["extractForIndex"]>()
      .mockResolvedValueOnce({
        status: "extracted",
        result: { text: "long first pages", totalPages: 60, nextPage: 20 },
      })
      .mockResolvedValueOnce({
        status: "extracted",
        result: { text: "long later pages", totalPages: 60 },
      })
      .mockResolvedValueOnce({ status: "extracted", result: { text: "short", totalPages: 1 } })
    const { testVault, database, fire } = await createControlledWatcher(undefined, {
      pdfExtractor: { ...unusedPdfExtractor, extractForIndex },
    })
    const deepTexts = () => database.prepare("SELECT content FROM file_content_deep_fts").all()
    await writeFile(join(testVault, "Report.pdf"), "long PDF bytes")
    await fire("add", "Report.pdf")
    await vi.waitFor(() => expect(deepTexts()).toEqual([{ content: "long later pages" }]))

    await writeFile(join(testVault, "Report.pdf"), "short PDF")
    await fire("change", "Report.pdf")

    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
      { path: "Report.pdf", content: "short" },
    ])
    expect(deepTexts()).toEqual([])
    expect(extractForIndex).toHaveBeenCalledTimes(3)
  })

  it("keeps a watched PDF whose extraction was cancelled filename-only without warning", async () => {
    const extractForIndex = vi
      .fn<PdfExtractor["extractForIndex"]>()
      .mockResolvedValue({ status: "cancelled" })
    const pdfExtractor: PdfExtractor = { ...unusedPdfExtractor, extractForIndex }
    const { testVault, database, fire } = await createControlledWatcher(undefined, {
      pdfExtractor,
    })
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => warnSpy.mockRestore())
    await writeFile(join(testVault, "cancelled.pdf"), "PDF bytes")

    await fire("change", "cancelled.pdf")

    expect(extractForIndex).toHaveBeenCalledExactlyOnceWith(
      { path: "cancelled.pdf", firstPage: 1, coalesce: true },
      logger,
    )
    expect(warnSpy).not.toHaveBeenCalled()
    expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([
      { path: "cancelled.pdf" },
    ])
    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
      { path: "cancelled.pdf", content: "" },
    ])
  })

  it("reads a PDF at the byte cap and clears its old text and vectors one byte above it", async () => {
    const vector = new Float32Array(384).fill(0.1)
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn(async () => vector),
      embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => vector)),
    }
    const extractForIndex = vi.fn<PdfExtractor["extractForIndex"]>(async () => ({
      status: "extracted",
      result: { text: "oldquartz", totalPages: 1 },
    }))
    const pdfExtractor: PdfExtractor = { ...unusedPdfExtractor, extractForIndex }
    const { testVault, search, database, fire } = await createControlledWatcher(embedder, {
      maxFileBytes: 20,
      pdfExtractor,
    })
    const filePath = join(testVault, "bounded.PDF")
    await writeFile(filePath, "x".repeat(20))
    await fire("add", "bounded.PDF")

    expect(extractForIndex).toHaveBeenCalledExactlyOnceWith(
      { path: "bounded.PDF", firstPage: 1, coalesce: true },
      logger,
    )
    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
      { path: "bounded.PDF", content: "oldquartz" },
    ])
    expect(database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()).toEqual({
      count: 1,
    })

    await writeFile(filePath, "x".repeat(21))
    await fire("change", "bounded.PDF")

    expect(extractForIndex).toHaveBeenCalledTimes(1)
    expect(database.prepare("SELECT path, content, bytes FROM file_content").all()).toEqual([
      { path: "bounded.PDF", content: "", bytes: 21 },
    ])
    expect(
      database
        .prepare("SELECT path FROM file_content_fts WHERE file_content_fts MATCH 'oldquartz'")
        .all(),
    ).toEqual([])
    expect(database.prepare("SELECT file_path FROM file_content_chunks").all()).toEqual([])
    expect(database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()).toEqual({
      count: 0,
    })
    const names = await search.hybridSearch({ query: "bounded" }, logger)
    expect(names.results.map((result) => result.path)).toEqual(["bounded.PDF"])
  })

  it.each([{ code: "pdf-resource" }, { code: "pdf-start" }])(
    "clears obsolete PDF text and vectors while extraction is pending and after $code",
    async ({ code }) => {
      const vector = new Float32Array(384).fill(0.1)
      const embedder = {
        ...DEFAULT_MODEL_STUB,
        embedPassage: vi.fn(async () => vector),
        embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => vector)),
      }
      const extractionEntered = Promise.withResolvers<undefined>()
      const finishExtraction = Promise.withResolvers<undefined>()
      const extractForIndex = vi.fn<PdfExtractor["extractForIndex"]>(async () => ({
        status: "extracted",
        result: { text: "oldquartz", totalPages: 1 },
      }))
      const pdfExtractor: PdfExtractor = { ...unusedPdfExtractor, extractForIndex }
      const { testVault, database, fire } = await createControlledWatcher(embedder, {
        pdfExtractor,
      })
      const warnSpy = vi.spyOn(logger, "warn")
      onTestFinished(() => warnSpy.mockRestore())
      const filePath = join(testVault, "resource.pdf")
      await writeFile(filePath, "old PDF")
      await fire("add", "resource.pdf")
      expect(database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()).toEqual({
        count: 1,
      })
      extractForIndex.mockImplementationOnce(async () => {
        extractionEntered.resolve(undefined)
        await finishExtraction.promise
        throw Object.assign(new Error("controlled PDF failure"), { pdfFailure: code })
      })
      onTestFinished(() => finishExtraction.resolve(undefined))
      await writeFile(filePath, "changed PDF")
      const changed = fire("change", "resource.pdf")
      await extractionEntered.promise

      expect(database.prepare("SELECT path, content, bytes FROM file_content").all()).toEqual([
        { path: "resource.pdf", content: "", bytes: 11 },
      ])
      expect(
        database
          .prepare("SELECT path FROM file_content_fts WHERE file_content_fts MATCH 'oldquartz'")
          .all(),
      ).toEqual([])
      expect(database.prepare("SELECT file_path FROM file_content_chunks").all()).toEqual([])
      expect(database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()).toEqual({
        count: 0,
      })
      finishExtraction.resolve(undefined)
      await changed
      expect(warnSpy).toHaveBeenCalledExactlyOnceWith("file content indexing failed", {
        path: "resource.pdf",
        error: "[Error]: controlled PDF failure",
      })
      expect(database.prepare("SELECT path, content, bytes FROM file_content").all()).toEqual([
        { path: "resource.pdf", content: "", bytes: 11 },
      ])
      expect(extractForIndex).toHaveBeenCalledTimes(2)
    },
  )

  it.each([
    {
      fileName: "note.md",
      chunkTable: "note_chunks",
      vectorTable: "note_vectors",
      pathColumn: "note_path",
      prefix: "note",
    },
    {
      fileName: "content.txt",
      chunkTable: "file_content_chunks",
      vectorTable: "file_content_vectors",
      pathColumn: "file_path",
      prefix: "content",
    },
  ])(
    "skips obsolete queued $fileName jobs and retains the latest queue tail",
    async ({ fileName, chunkTable, vectorTable, pathColumn, prefix }) => {
      const firstEntered = Promise.withResolvers<undefined>()
      const releaseFirst = Promise.withResolvers<Float32Array>()
      const replacementEntered = Promise.withResolvers<undefined>()
      const releaseReplacement = Promise.withResolvers<Float32Array>()
      const finalEntered = Promise.withResolvers<undefined>()
      const releaseFinal = Promise.withResolvers<Float32Array>()
      const vector = new Float32Array(384).fill(0.1)
      const embedder = {
        ...DEFAULT_MODEL_STUB,
        embedPassage: vi.fn(async (text: string) => {
          if (text === `${prefix}\n\noldquartz`) {
            firstEntered.resolve(undefined)
            return releaseFirst.promise
          }
          if (text === `${prefix}\n\nnewopal`) {
            replacementEntered.resolve(undefined)
            return releaseReplacement.promise
          }
          if (text === `${prefix}\n\nfinalamber`) {
            finalEntered.resolve(undefined)
            return releaseFinal.promise
          }
          return vector
        }),
        embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => vector)),
      }
      const { testVault, database, search, fire } = await createControlledWatcher(embedder)
      const filePath = join(testVault, fileName)
      const sourceWritten = Promise.withResolvers<undefined>()
      const replacementSourceWritten = Promise.withResolvers<undefined>()
      const realUpsert = fileName.endsWith(".md") ? search.upsertNote : search.upsertFileContent
      const upsertName = fileName.endsWith(".md") ? "upsertNote" : "upsertFileContent"
      vi.spyOn(search, upsertName).mockImplementation(
        (
          params: Parameters<typeof realUpsert>[0],
          requestLogger: Parameters<typeof realUpsert>[1],
        ) => {
          const sourceVersion = realUpsert(params, requestLogger)

          if (params.rawContent === "queuedberyl") sourceWritten.resolve(undefined)
          if (params.rawContent === "newopal") replacementSourceWritten.resolve(undefined)
          return sourceVersion
        },
      )
      await writeFile(filePath, "oldquartz")
      const firstChange = fire("change", fileName)
      await firstEntered.promise
      await writeFile(filePath, "queuedberyl")
      const queuedChange = fire("change", fileName)
      await sourceWritten.promise
      await unlink(filePath)
      await fire("unlink", fileName)
      expect(
        database
          .prepare(`SELECT path FROM ${fileName.endsWith(".md") ? "notes" : "file_content"}`)
          .all(),
      ).toEqual([])
      await writeFile(filePath, "newopal")
      const replacementChange = fire("change", fileName)
      await replacementSourceWritten.promise
      releaseFirst.resolve(vector)
      await firstChange
      await queuedChange
      await replacementEntered.promise

      expect(embedder.embedPassage).toHaveBeenCalledTimes(2)
      expect(embedder.embedPassage).toHaveBeenNthCalledWith(1, `${prefix}\n\noldquartz`)
      expect(embedder.embedPassage).toHaveBeenNthCalledWith(2, `${prefix}\n\nnewopal`)
      expect(database.prepare(`SELECT chunk_text FROM ${chunkTable}`).all()).toEqual([])
      expect(database.prepare(`SELECT COUNT(*) AS count FROM ${vectorTable}`).get()).toEqual({
        count: 0,
      })

      const finalSourceWritten = Promise.withResolvers<undefined>()
      vi.spyOn(search, upsertName).mockImplementation(
        (
          params: Parameters<typeof realUpsert>[0],
          requestLogger: Parameters<typeof realUpsert>[1],
        ) => {
          const sourceVersion = realUpsert(params, requestLogger)
          finalSourceWritten.resolve(undefined)
          return sourceVersion
        },
      )
      const finalEmbedFinished = Promise.withResolvers<undefined>()
      const independentEmbedFinished = Promise.withResolvers<undefined>()
      const independentFileName = fileName.endsWith(".md") ? "sentry.md" : "sentry.txt"
      // The listener resolves before the embedding, so each path's embed signals its end
      const markEmbedFinished = (embeddedPath: string): void => {
        if (embeddedPath === fileName) finalEmbedFinished.resolve(undefined)
        if (embeddedPath === independentFileName) independentEmbedFinished.resolve(undefined)
      }
      const realNoteEmbed = search.embedNote
      vi.spyOn(search, "embedNote").mockImplementation(async (params, requestLogger) => {
        await realNoteEmbed(params, requestLogger)
        markEmbedFinished(params.notePath)
      })
      const realFileEmbed = search.embedFileContent
      vi.spyOn(search, "embedFileContent").mockImplementation(async (params, requestLogger) => {
        await realFileEmbed(params, requestLogger)
        markEmbedFinished(params.filePath)
      })
      await writeFile(filePath, "finalamber")
      const finalChange = fire("change", fileName)
      await finalSourceWritten.promise
      // A different path is indexed while the replacement stays held.
      // Embedding jobs take turns, so neither the final job nor the other
      // path's job reaches its model call yet.
      await writeFile(join(testVault, independentFileName), "independentjade")
      await fire("change", independentFileName)
      await new Promise((resolve) => setImmediate(resolve))
      await new Promise((resolve) => setImmediate(resolve))
      expect(embedder.embedPassage).toHaveBeenCalledTimes(2)
      releaseReplacement.resolve(vector)
      await finalEntered.promise
      // The final job waits for this path's replacement job to settle, so the
      // other path's job, queued while the replacement was held, runs first.
      expect(embedder.embedPassage).toHaveBeenNthCalledWith(3, "sentry\n\nindependentjade")
      await independentEmbedFinished.promise
      await replacementChange
      expect(
        database
          .prepare(`SELECT chunk_text FROM ${chunkTable} WHERE ${pathColumn} = ?`)
          .all(fileName),
      ).toEqual([])
      releaseFinal.resolve(vector)
      await finalChange
      await finalEmbedFinished.promise
      const storedChunks = database
        .prepare(
          `SELECT ${pathColumn} AS path, chunk_text FROM ${chunkTable} WHERE ${pathColumn} = ?`,
        )
        .all(fileName)
      expect(storedChunks).toEqual([{ path: fileName, chunk_text: `${prefix}\n\nfinalamber` }])
      expect(database.prepare(`SELECT COUNT(*) AS count FROM ${vectorTable}`).get()).toEqual({
        count: 2,
      })
      expect(embedder.embedPassage).toHaveBeenCalledTimes(4)
    },
  )

  it("embeds only a note's newest content when its edits wait behind another note's held job", async () => {
    const vector = new Float32Array(384).fill(0.1)
    const blockerEntered = Promise.withResolvers<undefined>()
    const releaseBlocker = Promise.withResolvers<Float32Array>()
    onTestFinished(() => releaseBlocker.resolve(vector))
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn(async (text: string) => {
        if (text === "blocker\n\nheldtopaz") {
          blockerEntered.resolve(undefined)
          return releaseBlocker.promise
        }
        return vector
      }),
      embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => vector)),
    }
    const { testVault, database, fire } = await createControlledWatcher(embedder)
    const readNoteChunks = () => {
      return database
        .prepare("SELECT chunk_text FROM note_chunks WHERE note_path = 'note.md'")
        .all()
    }
    const errorSpy = vi.spyOn(logger, "error")
    onTestFinished(() => errorSpy.mockRestore())

    await writeFile(join(testVault, "blocker.md"), "heldtopaz")
    await fire("change", "blocker.md")
    await blockerEntered.promise

    // The first edit's job starts at once and waits in the index's queue
    // behind the held job; the next two wait behind it on the note's own chain
    for (const editContent of ["firstedit", "secondedit", "thirdedit"]) {
      await writeFile(join(testVault, "note.md"), editContent)
      await fire("change", "note.md")
    }
    releaseBlocker.resolve(vector)
    await vi.waitFor(() => {
      expect(readNoteChunks()).toEqual([{ chunk_text: "note\n\nthirdedit" }])
    })

    await writeFile(join(testVault, "note.md"), "fourthedit")
    await fire("change", "note.md")
    await vi.waitFor(() => {
      expect(readNoteChunks()).toEqual([{ chunk_text: "note\n\nfourthedit" }])
    })

    expect(embedder.embedPassage).toHaveBeenCalledTimes(3)
    expect(embedder.embedPassage).toHaveBeenNthCalledWith(2, "note\n\nthirdedit")
    expect(embedder.embedPassage).toHaveBeenNthCalledWith(3, "note\n\nfourthedit")
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it("embeds nothing of a deleted note whose edits wait for their turn", async () => {
    const vector = new Float32Array(384).fill(0.1)
    const blockerEntered = Promise.withResolvers<undefined>()
    const releaseBlocker = Promise.withResolvers<Float32Array>()
    onTestFinished(() => releaseBlocker.resolve(vector))
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn(async (text: string) => {
        if (text === "blocker\n\nheldtopaz") {
          blockerEntered.resolve(undefined)
          return releaseBlocker.promise
        }
        return vector
      }),
      embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => vector)),
    }
    const { testVault, database, search, fire } = await createControlledWatcher(embedder)
    await writeFile(join(testVault, "blocker.md"), "heldtopaz")
    await fire("change", "blocker.md")
    await blockerEntered.promise

    // The first edit's job waits behind the held job, and the second edit's behind the first's
    for (const editContent of ["firstedit", "secondedit"]) {
      await writeFile(join(testVault, "note.md"), editContent)
      await fire("change", "note.md")
    }
    expect(
      search.fullTextSearch({ query: "secondedit" }, logger).map((result) => result.path),
    ).toEqual(["note.md"])
    await rm(join(testVault, "note.md"))
    await fire("unlink", "note.md")
    expect(search.fullTextSearch({ query: "secondedit" }, logger)).toEqual([])
    releaseBlocker.resolve(vector)

    // Re-creating the note queues a job behind the second edit's, so once the new job has embedded,
    // both edits' jobs have run
    await writeFile(join(testVault, "note.md"), "recreated")
    await fire("add", "note.md")
    await vi.waitFor(() => {
      expect(
        database.prepare("SELECT chunk_text FROM note_chunks WHERE note_path = 'note.md'").all(),
      ).toEqual([{ chunk_text: "note\n\nrecreated" }])
    })

    expect(embedder.embedPassage).toHaveBeenCalledTimes(2)
    expect(embedder.embedPassage).toHaveBeenNthCalledWith(1, "blocker\n\nheldtopaz")
    expect(embedder.embedPassage).toHaveBeenNthCalledWith(2, "note\n\nrecreated")
    expect(
      database.prepare("SELECT note_path, chunk_text FROM note_chunks ORDER BY note_path").all(),
    ).toEqual([
      { note_path: "blocker.md", chunk_text: "blocker\n\nheldtopaz" },
      { note_path: "note.md", chunk_text: "note\n\nrecreated" },
    ])
  })

  it.each([{ fileName: "page.html" }, { fileName: "page.htm" }])(
    "indexes the visible text of $fileName and replaces it when the page changes",
    async ({ fileName }) => {
      const { testVault, search, fire } = await createControlledWatcher()

      await writeFile(
        join(testVault, fileName),
        "<p>oldquartz</p><script>scriptonlyword()</script>",
        "utf8",
      )
      await fire("add", fileName)

      expect(await hybridSearchPaths(search, "oldquartz")).toEqual([fileName])
      expect(await hybridSearchPaths(search, "scriptonlyword")).toEqual([])

      await writeFile(join(testVault, fileName), "<p>newopal</p>", "utf8")
      await fire("change", fileName)

      expect(await hybridSearchPaths(search, "newopal")).toEqual([fileName])
      expect(await hybridSearchPaths(search, "oldquartz")).toEqual([])
    },
  )

  it("finds a page over 16 MiB by its name without reading it", async () => {
    const { testVault, search, fire } = await createControlledWatcher()
    const filler = "<p>filler</p>".repeat(Math.ceil((16 * 1024 * 1024) / 13) + 1)
    const pagePath = join(testVault, "giganticpage.html")
    await writeFile(pagePath, `<p>buriedcobalt</p>${filler}`, "utf8")

    await fire("add", "giganticpage.html")

    expect(await hybridSearchPaths(search, "giganticpage")).toEqual(["giganticpage.html"])
    expect(await hybridSearchPaths(search, "buriedcobalt")).toEqual([])
    // These two cover a read as a buffer and a read given an encoding or options
    expect(vi.mocked(readFile)).not.toHaveBeenCalledWith(pagePath)
    expect(vi.mocked(readFile)).not.toHaveBeenCalledWith(pagePath, expect.anything())
  })

  it("finds a script over 16 MiB by its name without reading it", async () => {
    const { testVault, search, fire } = await createControlledWatcher()
    const filler = "# filler\n".repeat(Math.ceil((16 * 1024 * 1024) / 9) + 1)
    const scriptPath = join(testVault, "giganticscript.py")
    await writeFile(scriptPath, `buriedjasper = 1\n${filler}`, "utf8")

    await fire("add", "giganticscript.py")

    expect(await hybridSearchPaths(search, "giganticscript")).toEqual(["giganticscript.py"])
    expect(await hybridSearchPaths(search, "buriedjasper")).toEqual([])
    // These two cover a read as a buffer and a read given an encoding or options
    expect(vi.mocked(readFile)).not.toHaveBeenCalledWith(scriptPath)
    expect(vi.mocked(readFile)).not.toHaveBeenCalledWith(scriptPath, expect.anything())
  })

  it("reads only the first 4 MiB of a changed text file, all the text keyword search keeps", async () => {
    const { testVault, search, fire } = await createControlledWatcher()
    const logPath = join(testVault, "prefixread.log")
    // The opening word sits in the search row, the middle word 3 MiB in, and the closing word
    // past 4 MiB
    const filler = "x ".repeat(1_572_864)
    await writeFile(
      logPath,
      `openingtopaz\n${filler}\nmiddletopaz\n${filler.slice(0, 1_048_576)}\nclosingtopaz\n`,
      "utf8",
    )

    await fire("add", "prefixread.log")

    expect(await hybridSearchPaths(search, "openingtopaz")).toEqual(["prefixread.log"])
    expect(await hybridSearchPaths(search, "middletopaz")).toEqual(["prefixread.log"])
    expect(await hybridSearchPaths(search, "closingtopaz")).toEqual([])
    expect(vi.mocked(readFileTextPrefix)).toHaveBeenCalledWith({
      path: logPath,
      maxBytes: 4_194_304,
    })
    // These two cover a read as a buffer and a read given an encoding or options
    expect(vi.mocked(readFile)).not.toHaveBeenCalledWith(logPath)
    expect(vi.mocked(readFile)).not.toHaveBeenCalledWith(logPath, expect.anything())
  })

  it("indexes a page that is not UTF-8 by its name only, leaving its text out of search", async () => {
    const { testVault, database, fire } = await createControlledWatcher()
    // 0xE9 is "é" in Latin-1 and never a complete UTF-8 sequence
    const latin1Page = Buffer.concat([
      Buffer.from("<p>caf"),
      Buffer.from([0xe9]),
      Buffer.from(" latinword</p>"),
    ])
    await writeFile(join(testVault, "latin1.html"), latin1Page)
    await writeFile(join(testVault, "plain.html"), "<p>plainword</p>", "utf8")

    await fire("add", "latin1.html")
    await fire("add", "plain.html")

    expect(
      database.prepare("SELECT path, title, content FROM file_content ORDER BY path").all(),
    ).toEqual([
      { path: "latin1.html", title: "latin1", content: "" },
      { path: "plain.html", title: "plain", content: "plainword" },
    ])
    expect(database.prepare("SELECT path FROM non_md_files ORDER BY path").all()).toEqual([
      { path: "latin1.html" },
      { path: "plain.html" },
    ])
  })

  it("keeps an image's name row current through an add, a change, a rename and a delete", async () => {
    const { testVault, database, search, fire } = await createControlledWatcher()
    const storedRows = () => {
      return database
        .prepare("SELECT path, title, content, bytes FROM file_content ORDER BY path")
        .all()
    }

    await writeFile(join(testVault, "consent-page.png"), "png1")
    await fire("add", "consent-page.png")

    expect(storedRows()).toEqual([
      { path: "consent-page.png", title: "consent-page", content: "", bytes: 4 },
    ])

    const { results: addedResults } = await search.hybridSearch({ query: "consent page" }, logger)
    const addedMtimeMs = (await stat(join(testVault, "consent-page.png"))).mtimeMs
    expect(addedResults).toEqual([
      {
        path: "consent-page.png",
        title: "consent-page",
        snippet: "",
        score: 0.0332,
        tags: [],
        folder: "",
        type: null,
        kind: "file",
        extension: ".png",
        modified: DateTime.fromMillis(Math.round(addedMtimeMs)).toISO(),
        bytes: 4,
      },
    ])

    await writeFile(join(testVault, "consent-page.png"), "png-longer")
    await fire("change", "consent-page.png")

    expect(storedRows()).toEqual([
      { path: "consent-page.png", title: "consent-page", content: "", bytes: 10 },
    ])

    await rename(join(testVault, "consent-page.png"), join(testVault, "signin-screen.png"))
    await fire("unlink", "consent-page.png")
    await fire("add", "signin-screen.png")

    expect(storedRows()).toEqual([
      { path: "signin-screen.png", title: "signin-screen", content: "", bytes: 10 },
    ])
    expect(await hybridSearchPaths(search, "consent page")).toEqual([])
    expect(await hybridSearchPaths(search, "signin screen")).toEqual(["signin-screen.png"])

    await unlink(join(testVault, "signin-screen.png"))
    await fire("unlink", "signin-screen.png")

    expect(storedRows()).toEqual([])
  })

  it("logs an image whose name row fails to write, keeps its file row, and recovers on the next change", async () => {
    const { testVault, database, search, fire } = await createControlledWatcher()
    const nameOnlySpy = vi.spyOn(search, "upsertFileNameOnly").mockImplementationOnce(() => {
      throw new Error("controlled name write failure")
    })
    const warnSpy = vi.spyOn(logger, "warn")
    onTestFinished(() => {
      nameOnlySpy.mockRestore()
      warnSpy.mockRestore()
    })
    await writeFile(join(testVault, "shot.png"), "png")

    await expect(fire("add", "shot.png")).resolves.toBeUndefined()

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("file content indexing failed", {
      path: "shot.png",
      error: "[Error]: controlled name write failure",
    })
    expect(database.prepare("SELECT path, bytes FROM non_md_files").all()).toEqual([
      { path: "shot.png", bytes: 3 },
    ])
    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([])

    await fire("change", "shot.png")

    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
      { path: "shot.png", content: "" },
    ])
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })

  it("indexes a file of an unmapped extension by its name only, without reading it", async () => {
    const { testVault, database, fire } = await createControlledWatcher()
    const documentPath = join(testVault, "quarterly-report.docx")
    await writeFile(documentPath, "docxbodyword")

    await fire("add", "quarterly-report.docx")

    expect(database.prepare("SELECT path, title, content, bytes FROM file_content").all()).toEqual([
      { path: "quarterly-report.docx", title: "quarterly-report", content: "", bytes: 12 },
    ])
    // These two cover a read as a buffer and a read given an encoding or options
    expect(vi.mocked(readFile)).not.toHaveBeenCalledWith(documentPath)
    expect(vi.mocked(readFile)).not.toHaveBeenCalledWith(documentPath, expect.anything())
  })

  it("with file content indexing off, links a canvas's cards and writes no search row for any other kind", async () => {
    const { testVault, database, search, fire } = await createControlledWatcher(undefined, {
      fileToolsEnabled: false,
    })
    const contentSpy = vi.spyOn(search, "upsertFileContent")
    const nameOnlySpy = vi.spyOn(search, "upsertFileNameOnly")
    onTestFinished(() => {
      contentSpy.mockRestore()
      nameOnlySpy.mockRestore()
    })
    const canvasSource = JSON.stringify({
      nodes: [{ id: "f1", type: "file", x: 0, y: 0, width: 200, height: 100, file: "Plan.md" }],
      edges: [],
    })
    // One file of every other kind: text, SVG, HTML, script, PDF, image and an unmapped extension
    const otherFiles = {
      "notes.txt": "textword",
      "diagram.svg": "<svg><text>labelword</text></svg>",
      "page.html": "<p>pageword</p>",
      "tool.py": "scriptword = 1\n",
      "doc.pdf": "controlled PDF bytes",
      "shot.png": "png",
      "report.docx": "docx",
    }
    for (const [fileName, content] of Object.entries(otherFiles)) {
      await writeFile(join(testVault, fileName), content)
    }
    await writeFile(join(testVault, "board.canvas"), canvasSource)

    for (const fileName of [...Object.keys(otherFiles), "board.canvas"]) {
      await fire("add", fileName)
    }

    expect(database.prepare("SELECT path FROM non_md_files ORDER BY path").all()).toEqual([
      { path: "board.canvas" },
      { path: "diagram.svg" },
      { path: "doc.pdf" },
      { path: "notes.txt" },
      { path: "page.html" },
      { path: "report.docx" },
      { path: "shot.png" },
      { path: "tool.py" },
    ])
    expect(contentSpy).toHaveBeenCalledExactlyOnceWith(
      {
        filePath: "board.canvas",
        rawContent: canvasSource,
        fileStat: {
          mtimeMs: (await stat(join(testVault, "board.canvas"))).mtimeMs,
          size: Buffer.byteLength(canvasSource),
        },
      },
      logger,
    )
    expect(nameOnlySpy).not.toHaveBeenCalled()
    expect(database.prepare("SELECT source, target FROM links").all()).toEqual([
      { source: "board.canvas", target: "Plan.md" },
    ])
  })

  it("with file content indexing off, drops a deleted canvas's card links", async () => {
    const { testVault, database, fire } = await createControlledWatcher(undefined, {
      fileToolsEnabled: false,
    })
    await writeFile(
      join(testVault, "board.canvas"),
      JSON.stringify({
        nodes: [{ id: "f1", type: "file", x: 0, y: 0, width: 200, height: 100, file: "Plan.md" }],
        edges: [],
      }),
    )
    await fire("add", "board.canvas")
    expect(database.prepare("SELECT source, target FROM links").all()).toEqual([
      { source: "board.canvas", target: "Plan.md" },
    ])
    expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([
      { path: "board.canvas" },
    ])

    await unlink(join(testVault, "board.canvas"))
    await fire("unlink", "board.canvas")

    expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([])
    expect(database.prepare("SELECT source, target FROM links").all()).toEqual([])
  })

  it("indexes a page over 16 MiB added through the watcher by its name only, with no vectors", async () => {
    const vector = new Float32Array(384).fill(0.1)
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn().mockResolvedValue(vector),
      embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => vector)),
    }
    const { testVault, database, search, fire } = await createControlledWatcher(embedder)
    const settledEmbeds: string[] = []
    const realFileEmbed = search.embedFileContent
    vi.spyOn(search, "embedFileContent").mockImplementation(async (params, requestLogger) => {
      await realFileEmbed(params, requestLogger)
      settledEmbeds.push(params.filePath)
    })
    const filler = "<p>filler</p>".repeat(Math.ceil((16 * 1024 * 1024) / 13) + 1)
    await writeFile(join(testVault, "giganticpage.html"), `<p>buriedcobalt</p>${filler}`, "utf8")
    await writeFile(join(testVault, "control.txt"), "plain text control\n", "utf8")

    await fire("add", "giganticpage.html")
    await fire("add", "control.txt")
    await vi.waitFor(() => expect(settledEmbeds).toEqual(["control.txt"]))

    expect(database.prepare("SELECT path, content FROM file_content ORDER BY path").all()).toEqual([
      { path: "control.txt", content: "plain text control\n" },
      { path: "giganticpage.html", content: "" },
    ])
    expect(database.prepare("SELECT DISTINCT file_path FROM file_content_chunks").all()).toEqual([
      { file_path: "control.txt" },
    ])
    expect(embedder.embedPassage).toHaveBeenCalledExactlyOnceWith("control\n\nplain text control")
  })

  it("finds a script by keyword through an add, a change and a delete, never embedding it", async () => {
    const vector = new Float32Array(384).fill(0.1)
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn().mockResolvedValue(vector),
      embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => vector)),
    }
    const { testVault, database, search, fire } = await createControlledWatcher(embedder)
    const settledEmbeds: string[] = []
    const realFileEmbed = search.embedFileContent
    vi.spyOn(search, "embedFileContent").mockImplementation(async (params, requestLogger) => {
      await realFileEmbed(params, requestLogger)
      settledEmbeds.push(params.filePath)
    })
    const storedChunkPaths = () => {
      return database.prepare("SELECT DISTINCT file_path FROM file_content_chunks").all()
    }

    await writeFile(join(testVault, "report.py"), "def get_user_name():\n    pass\n", "utf8")
    await writeFile(join(testVault, "control.txt"), "plain text control\n", "utf8")
    await fire("add", "report.py")
    await fire("add", "control.txt")
    await vi.waitFor(() => expect(settledEmbeds.toSorted()).toEqual(["control.txt", "report.py"]))

    expect(fileKeywordPaths(database, "get user name")).toEqual(["report.py"])
    expect(storedChunkPaths()).toEqual([{ file_path: "control.txt" }])

    await writeFile(join(testVault, "report.py"), "def get_order_total():\n    pass\n", "utf8")
    await fire("change", "report.py")
    await vi.waitFor(() => {
      expect(settledEmbeds.toSorted()).toEqual(["control.txt", "report.py", "report.py"])
    })

    expect(fileKeywordPaths(database, "get order total")).toEqual(["report.py"])
    expect(fileKeywordPaths(database, "get user name")).toEqual([])
    expect(storedChunkPaths()).toEqual([{ file_path: "control.txt" }])

    await unlink(join(testVault, "report.py"))
    await fire("unlink", "report.py")

    expect(fileKeywordPaths(database, "get order total")).toEqual([])
    expect(database.prepare("SELECT path FROM file_content").all()).toEqual([
      { path: "control.txt" },
    ])
    expect(embedder.embedPassage).toHaveBeenCalledExactlyOnceWith("control\n\nplain text control")
  })

  it("drops a page's text from search while it holds a NUL byte, keeping its name, and a held embedding cannot restore the text", async () => {
    const firstEntered = Promise.withResolvers<undefined>()
    const releaseFirst = Promise.withResolvers<Float32Array>()
    const vector = new Float32Array(384).fill(0.1)
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn(async (text: string) => {
        if (text === "page\n\nfirstgarnet") {
          firstEntered.resolve(undefined)
          return releaseFirst.promise
        }
        return vector
      }),
      embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => vector)),
    }
    const { testVault, database, search, fire } = await createControlledWatcher(embedder)
    // Records each finished file embed, so the test waits for the held one to settle
    const settledEmbeds: string[] = []
    const realFileEmbed = search.embedFileContent
    vi.spyOn(search, "embedFileContent").mockImplementation(async (params, requestLogger) => {
      await realFileEmbed(params, requestLogger)
      settledEmbeds.push(params.filePath)
    })
    const pagePath = join(testVault, "page.html")
    const storedContent = () => database.prepare("SELECT path, content FROM file_content").all()
    const storedChunks = () => database.prepare("SELECT file_path FROM file_content_chunks").all()
    const storedVectorCount = () => {
      return database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()
    }

    await writeFile(pagePath, "<p>firstgarnet</p>", "utf8")
    const firstChange = fire("change", "page.html")
    await firstEntered.promise
    expect(storedContent()).toEqual([{ path: "page.html", content: "firstgarnet" }])

    const withNulByte = Buffer.concat([
      Buffer.from("<p>nulgarnet"),
      Buffer.from([0]),
      Buffer.from("</p>"),
    ])
    await writeFile(pagePath, withNulByte)
    await fire("change", "page.html")
    expect(storedContent()).toEqual([{ path: "page.html", content: "" }])

    releaseFirst.resolve(vector)
    await firstChange
    await vi.waitFor(() => expect(settledEmbeds).toEqual(["page.html"]))
    expect(storedContent()).toEqual([{ path: "page.html", content: "" }])
    expect(storedChunks()).toEqual([])
    expect(storedVectorCount()).toEqual({ count: 0 })
    expect(await hybridSearchPaths(search, "firstgarnet")).toEqual([])
    expect(await hybridSearchPaths(search, "page")).toEqual(["page.html"])

    await writeFile(pagePath, "<p>secondgarnet</p>", "utf8")
    await fire("change", "page.html")
    expect(storedContent()).toEqual([{ path: "page.html", content: "secondgarnet" }])
  })

  it("reports a detached file embedding failure and runs its queued replacement", async () => {
    const failingEntered = Promise.withResolvers<undefined>()
    const releaseFailure = Promise.withResolvers<Float32Array>()
    const recoveredEntered = Promise.withResolvers<undefined>()
    const releaseRecovered = Promise.withResolvers<Float32Array>()
    const recoveredFinished = Promise.withResolvers<undefined>()
    const failureLogged = Promise.withResolvers<undefined>()
    const vector = new Float32Array(384).fill(0.1)
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn(async (text: string) => {
        if (text === "content\n\noldquartz") {
          failingEntered.resolve(undefined)
          return releaseFailure.promise
        }
        if (text === "content\n\nnewopal") {
          recoveredEntered.resolve(undefined)
          return releaseRecovered.promise
        }
        return vector
      }),
      embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => vector)),
    }
    const { testVault, database, search, fire } = await createControlledWatcher(embedder)
    const realEmbed = search.embedFileContent
    vi.spyOn(search, "embedFileContent").mockImplementation(async (params, requestLogger) => {
      await realEmbed(params, requestLogger)
      recoveredFinished.resolve(undefined)
    })
    const errorSpy = vi.spyOn(logger, "error").mockImplementation((message) => {
      if (message === "file content embedding failed") failureLogged.resolve(undefined)
    })
    const debugSpy = vi.spyOn(logger, "debug")
    onTestFinished(() => {
      errorSpy.mockRestore()
      debugSpy.mockRestore()
    })
    const filePath = join(testVault, "content.txt")
    await writeFile(filePath, "oldquartz")
    await fire("change", "content.txt")
    await failingEntered.promise
    await writeFile(filePath, "newopal")
    await fire("change", "content.txt")
    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
      { path: "content.txt", content: "newopal" },
    ])

    releaseFailure.reject(new Error("controlled file model failure"))
    await failureLogged.promise
    await recoveredEntered.promise
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith("file content embedding failed", {
      path: "content.txt",
      error: "[Error]: controlled file model failure",
    })
    expect(debugSpy).toHaveBeenCalledWith("previous file embed failed, proceeding with current", {
      path: "content.txt",
      error: "[Error]: controlled file model failure",
    })
    expect(database.prepare("SELECT chunk_text FROM file_content_chunks").all()).toEqual([])
    releaseRecovered.resolve(vector)
    await recoveredFinished.promise
    expect(database.prepare("SELECT file_path, chunk_text FROM file_content_chunks").all()).toEqual(
      [{ file_path: "content.txt", chunk_text: "content\n\nnewopal" }],
    )
    expect(database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()).toEqual({
      count: 1,
    })
    expect(embedder.embedPassage).toHaveBeenCalledTimes(2)
  })

  it("recovers after a rejected job, and another path's job runs once it settles", async () => {
    const failingEntered = Promise.withResolvers<undefined>()
    const releaseFailure = Promise.withResolvers<Float32Array>()
    const recoveredEntered = Promise.withResolvers<undefined>()
    const releaseRecovered = Promise.withResolvers<Float32Array>()
    const vector = new Float32Array(384).fill(0.1)
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn(async (text: string) => {
        if (text === "note\n\noldquartz") {
          failingEntered.resolve(undefined)
          return releaseFailure.promise
        }
        if (text === "note\n\nnewopal") {
          recoveredEntered.resolve(undefined)
          return releaseRecovered.promise
        }
        return vector
      }),
      embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => vector)),
    }
    const { testVault, database, search, fire } = await createControlledWatcher(embedder)
    const sourceWritten = Promise.withResolvers<undefined>()
    const realUpsert = search.upsertNote
    vi.spyOn(search, "upsertNote").mockImplementation((params, requestLogger) => {
      const sourceVersion = realUpsert(params, requestLogger)

      if (params.rawContent === "newopal") sourceWritten.resolve(undefined)
      return sourceVersion
    })
    // The listener resolves before the embedding, so each job signals its own end
    const independentEmbedFinished = Promise.withResolvers<undefined>()
    const recoveredEmbedFinished = Promise.withResolvers<undefined>()
    const failureLogged = Promise.withResolvers<undefined>()
    const realEmbed = search.embedNote
    vi.spyOn(search, "embedNote").mockImplementation(async (params, requestLogger) => {
      await realEmbed(params, requestLogger)
      if (params.notePath === "other.md") independentEmbedFinished.resolve(undefined)
      // The first edit's job rejects above, so this is the second edit's
      if (params.notePath === "note.md") recoveredEmbedFinished.resolve(undefined)
    })
    const errorSpy = vi.spyOn(logger, "error").mockImplementation((message) => {
      if (message === "failed to process file change") failureLogged.resolve(undefined)
    })
    const debugSpy = vi.spyOn(logger, "debug")
    onTestFinished(() => {
      errorSpy.mockRestore()
      debugSpy.mockRestore()
    })
    await writeFile(join(testVault, "note.md"), "oldquartz")
    await fire("change", "note.md")
    await failingEntered.promise
    await writeFile(join(testVault, "note.md"), "newopal")
    await fire("change", "note.md")
    await sourceWritten.promise
    await writeFile(join(testVault, "other.md"), "independentjade")
    await fire("change", "other.md")
    await new Promise((resolve) => setImmediate(resolve))
    // Embedding jobs take turns, so the other path's job waits behind the held one
    expect(embedder.embedPassage).toHaveBeenCalledTimes(1)
    releaseFailure.reject(new Error("controlled model failure"))
    await failureLogged.promise
    await recoveredEntered.promise
    // The recovered job waits for this path's failed job to settle, so the
    // other path's job, queued while the failing one was held, runs first
    expect(embedder.embedPassage).toHaveBeenNthCalledWith(2, "other\n\nindependentjade")
    await independentEmbedFinished.promise
    expect(database.prepare("SELECT note_path, chunk_text FROM note_chunks").all()).toEqual([
      { note_path: "other.md", chunk_text: "other\n\nindependentjade" },
    ])
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith("failed to process file change", {
      path: "note.md",
      error: "[Error]: controlled model failure",
    })
    expect(debugSpy).toHaveBeenCalledWith("previous embed failed, proceeding with current", {
      path: "note.md",
      error: "[Error]: controlled model failure",
    })
    releaseRecovered.resolve(vector)
    await recoveredEmbedFinished.promise
    expect(
      database.prepare("SELECT note_path, chunk_text FROM note_chunks ORDER BY note_path").all(),
    ).toEqual([
      { note_path: "note.md", chunk_text: "note\n\nnewopal" },
      { note_path: "other.md", chunk_text: "other\n\nindependentjade" },
    ])
    expect(embedder.embedPassage).toHaveBeenCalledTimes(3)
  })
})

/** Pauses the first readFile of one path. "before-disk" waits before reading,
 *  so the read sees the disk as it is on release; "after-disk" reads first and
 *  waits before returning what it read. */
const gateFirstRead = async (filePath: string, placement: "before-disk" | "after-disk") => {
  const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  const reached = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const gatedPaths = new Set<string>()
  vi.mocked(readFile).mockImplementation(async (requestedPath, options) => {
    const isGatedRead = requestedPath === filePath && !gatedPaths.has(filePath)

    if (!isGatedRead) return actualFs.readFile(requestedPath, options)
    gatedPaths.add(filePath)
    if (placement === "before-disk") {
      reached.resolve(undefined)
      await release.promise
      return actualFs.readFile(requestedPath, options)
    }
    const content = await actualFs.readFile(requestedPath, options)
    reached.resolve(undefined)
    await release.promise
    return content
  })
  onTestFinished(() => vi.mocked(readFile).mockRestore())
  return { reached: reached.promise, release: () => release.resolve(undefined) }
}

/** Pauses the first readdir of the vault root after it has read the folder,
 *  so the startup batch's presence checks use names from before whatever the
 *  test does while the listing waits. */
const gateRootListing = async (testVault: string) => {
  const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  const reached = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const gateState = { used: false }
  vi.mocked(readdir).mockImplementation(async (requestedPath, options) => {
    const isGatedListing = requestedPath === testVault && !gateState.used

    if (!isGatedListing) return actualFs.readdir(requestedPath, options)
    gateState.used = true
    const names = await actualFs.readdir(requestedPath, options)
    reached.resolve(undefined)
    await release.promise
    return names
  })
  onTestFinished(() => vi.mocked(readdir).mockRestore())
  return { reached: reached.promise, release: () => release.resolve(undefined) }
}

// These tests write and read up to 40 real files. In a full parallel run on
// macOS the largest batch takes over 4 seconds, close to vitest's 5-second default.
const HELD_BATCH_TIMEOUT = { timeout: 15000 }

describe("watchVaultAndUpdateIndex — changes during startup", HELD_BATCH_TIMEOUT, () => {
  /** A controlled watcher whose startup update waits for finishUpdate, unless
   *  update is "real". The database lives outside the vault, so its own files
   *  never appear among the held changes. */
  const createControlledStartup = async (setup?: {
    embedder?: Parameters<typeof createSearchIndex>[1]
    heldChangesDeadline?: number
    newDirectoryRescanDelay?: number
    update?: "stubbed" | "real"
    seedNotes?: Readonly<Record<string, string>>
    /** Runs against the empty vault before the watcher starts, e.g. to write
     *  files the real update reads or to gate one of those reads. */
    beforeStart?: (testVault: string) => Promise<void>
    /** "held" gives the in-process extractor the real one's hold, so index requests wait
     *  for `pdfExtractor.startIndexing()`; by default they are served at once. */
    pdfExtractor?: "held"
    leadsToServerFolder?: (path: string) => boolean
  }) => {
    const testVault = await mkdtemp(join(tmpdir(), "watcher-startup-vault-"))
    const dataDirectory = await mkdtemp(join(tmpdir(), "watcher-startup-data-"))
    onTestFinished(async () => {
      await rm(testVault, { recursive: true })
      await rm(dataDirectory, { recursive: true })
    })
    const databasePath = join(dataDirectory, "index.db")
    const search = createSearchIndex(databasePath, setup?.embedder, undefined, {
      fileToolsEnabled: true,
    })
    const database = new Database(databasePath, { readonly: true })
    sqliteVec.load(database)
    onTestFinished(() => {
      database.close()
    })
    for (const [fileName, content] of Object.entries(setup?.seedNotes ?? {})) {
      search.upsertNote(
        withBodyTags({
          filePath: fileName,
          rawContent: content,
          fileStat: { mtimeMs: 0, size: content.length },
        }),
        logger,
      )
    }
    const updateGate = Promise.withResolvers<undefined>()

    if (setup?.update !== "real") {
      vi.spyOn(search, "updateFromVault").mockImplementation(async () => {
        await updateGate.promise
        return {
          count: 0,
          embedding: Promise.resolve(NOTHING_EMBEDDED),
          bodyTags: Promise.resolve(),
          pdfPass: Promise.resolve(),
          rereadStoredFiles: () => Promise.resolve(),
        }
      })
    }
    await setup?.beforeStart?.(testVault)
    const watcher = installIdleChokidar()
    const heldChangesDeadline = setup?.heldChangesDeadline
    const newDirectoryRescanDelay = setup?.newDirectoryRescanDelay
    const watcherOptions = {
      ...(heldChangesDeadline ? { heldChangesDeadline } : {}),
      ...(newDirectoryRescanDelay ? { newDirectoryRescanDelay } : {}),
    }
    const pdfExtractor =
      setup?.pdfExtractor === "held"
        ? createHeldPdfExtractor(testVault)
        : createInProcessPdfExtractor(testVault)
    const startup = watchVaultAndUpdateIndex(
      {
        vaultPath: testVault,
        search,
        watcherOptions,
        bodyTagParser: inProcessBodyTagParser,
        pdfExtractor,
        leadsToServerFolder: setup?.leadsToServerFolder ?? (() => false),
      },
      logger,
    )
    // The update starts on ready, so a test's first event must land while it runs.
    await once(watcher, "ready")

    const fire = async (
      event: "add" | "change" | "unlink" | "addDir",
      fileName: string,
    ): Promise<void> => {
      const handler = watcher.listeners(event)[0]

      if (!handler) throw new Error(`${event} handler was not registered`)
      await handler(join(testVault, fileName))
    }
    const notePaths = (): unknown[] => {
      return database.prepare("SELECT path FROM notes ORDER BY path").all()
    }
    return {
      testVault,
      search,
      database,
      pdfExtractor,
      watcher,
      fire,
      notePaths,
      startup,
      finishUpdate: () => updateGate.resolve(undefined),
      failUpdate: (error: Error) => updateGate.reject(error),
    }
  }

  const spyOnLogger = (level: "debug" | "info" | "warn" | "error") => {
    const levelSpy = vi.spyOn(logger, level)
    onTestFinished(() => levelSpy.mockRestore())
    return levelSpy
  }

  it("indexes a change held during the startup update once the update returns", async () => {
    const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup()
    const debugSpy = spyOnLogger("debug")
    const infoSpy = spyOnLogger("info")
    await writeFile(join(testVault, "note.md"), "heldamber text\n")

    await fire("add", "note.md")

    expect(debugSpy).toHaveBeenCalledWith("held a change until startup indexing ends", {
      path: "note.md",
    })
    expect(search.fullTextSearch({ query: "heldamber" }, logger)).toEqual([])
    finishUpdate()
    await startup
    expect(search.fullTextSearch({ query: "heldamber" }, logger).map((hit) => hit.path)).toEqual([
      "note.md",
    ])
    expect(infoSpy).toHaveBeenCalledWith("applied the changes held during startup indexing", {
      heldPaths: 1,
    })
  })

  it("indexes an image held during the startup update by its name once the update returns", async () => {
    const { testVault, database, fire, startup, finishUpdate } = await createControlledStartup()
    const storedRows = () => database.prepare("SELECT path, content FROM file_content").all()
    await writeFile(join(testVault, "held-shot.png"), "png")

    await fire("add", "held-shot.png")

    expect(storedRows()).toEqual([])
    finishUpdate()
    await startup
    expect(storedRows()).toEqual([{ path: "held-shot.png", content: "" }])
  })

  it("removes a held deletion's rows even when a change for the path arrives after it", async () => {
    const { search, database, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "gone.md": "ghostquartz text links [[other]]\n\n- [ ] ghost task\n" },
    })
    const debugSpy = spyOnLogger("debug")
    const linkRows = () => database.prepare("SELECT source, target FROM links").all()
    const taskRows = () => {
      return database.prepare("SELECT note_path FROM tasks").all()
    }
    expect(search.fullTextSearch({ query: "ghostquartz" }, logger).map((hit) => hit.path)).toEqual([
      "gone.md",
    ])
    expect(linkRows()).toEqual([{ source: "gone.md", target: "other" }])
    expect(taskRows()).toEqual([{ note_path: "gone.md" }])

    await fire("unlink", "gone.md")
    await fire("change", "gone.md")

    expect(debugSpy).toHaveBeenCalledWith("held a deletion until startup indexing ends", {
      path: "gone.md",
    })
    expect(search.fullTextSearch({ query: "ghostquartz" }, logger).map((hit) => hit.path)).toEqual([
      "gone.md",
    ])
    finishUpdate()
    await startup
    expect(search.fullTextSearch({ query: "ghostquartz" }, logger)).toEqual([])
    expect(database.prepare("SELECT path FROM notes").all()).toEqual([])
    expect(linkRows()).toEqual([])
    expect(taskRows()).toEqual([])
  })

  it("reads a held path whose last event was an unlink but which exists again", async () => {
    const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "back.md": "oldtext\n" },
    })
    await writeFile(join(testVault, "back.md"), "returnedopal\n")
    expect(search.fullTextSearch({ query: "oldtext" }, logger).map((hit) => hit.path)).toEqual([
      "back.md",
    ])

    await fire("change", "back.md")
    await fire("unlink", "back.md")
    finishUpdate()
    await startup

    expect(search.fullTextSearch({ query: "returnedopal" }, logger).map((hit) => hit.path)).toEqual(
      ["back.md"],
    )
    expect(search.fullTextSearch({ query: "oldtext" }, logger)).toEqual([])
  })

  it("neither lists nor stats a held path whose folder became a link to a server folder", async () => {
    const { testVault, notePaths, fire, startup, finishUpdate } = await createControlledStartup({
      leadsToServerFolder: (path) => basename(dirname(path)) === "replaced",
    })
    const warnSpy = spyOnLogger("warn")
    for (const folder of ["replaced", "ordinary"]) {
      await mkdir(join(testVault, folder))
      await writeFile(join(testVault, folder, "note.md"), "heldamber\n")
      await fire("add", `${folder}/note.md`)
    }
    vi.mocked(readdir).mockClear()
    vi.mocked(stat).mockClear()

    finishUpdate()
    await startup

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("file in server folder, skipping", {
      path: "replaced/note.md",
    })
    // The ordinary folder shows that both calls go through the spies
    expect(readdir).toHaveBeenCalledWith(join(testVault, "ordinary"))
    expect(stat).toHaveBeenCalledWith(join(testVault, "ordinary", "note.md"))
    expect(readdir).not.toHaveBeenCalledWith(join(testVault, "replaced"))
    expect(stat).not.toHaveBeenCalledWith(join(testVault, "replaced", "note.md"))
    expect(notePaths()).toEqual([{ path: "ordinary/note.md" }])
  })

  // chokidar sends an unlink for every file it tracks, so the batch leaves a
  // path that vanished by its read to that live event.
  it("removes a held path deleted between its check and its read when its unlink arrives during the read", async () => {
    const { testVault, notePaths, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "late.md": "oldtext\n" },
    })
    const notePath = join(testVault, "late.md")
    await writeFile(notePath, "newer text\n")
    const readGate = await gateFirstRead(notePath, "before-disk")
    expect(notePaths()).toEqual([{ path: "late.md" }])

    await fire("change", "late.md")
    finishUpdate()
    await readGate.reached
    await unlink(notePath)
    await fire("unlink", "late.md")
    readGate.release()
    await startup

    expect(notePaths()).toEqual([])
  })

  it("leaves a held path deleted between its check and its read to its unlink after startup", async () => {
    const { testVault, notePaths, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "late.md": "oldtext\n" },
    })
    const notePath = join(testVault, "late.md")
    await writeFile(notePath, "newer text\n")
    const readGate = await gateFirstRead(notePath, "before-disk")
    const infoSpy = spyOnLogger("info")
    expect(notePaths()).toEqual([{ path: "late.md" }])

    await fire("change", "late.md")
    finishUpdate()
    await readGate.reached
    await unlink(notePath)
    readGate.release()
    await startup
    // The batch's read found the file gone and changed nothing, and the batch
    // still completed.
    expect(notePaths()).toEqual([{ path: "late.md" }])
    expect(infoSpy).toHaveBeenCalledWith("applied the changes held during startup indexing", {
      heldPaths: 1,
    })
    await fire("unlink", "late.md")

    expect(notePaths()).toEqual([])
  })

  it("points incoming links at a renamed note whose add and deletion were held", async () => {
    const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "B.md": "old home\n", "source.md": "points at [[B]]\n" },
    })
    await mkdir(join(testVault, "folder"))
    await writeFile(join(testVault, "folder", "B.md"), "new home\n")
    await writeFile(join(testVault, "source.md"), "points at [[B]]\n")
    const linkFromSource = () => {
      const outgoingLinks = search.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      )
      return outgoingLinks.map((link) => ({ path: link.path, exists: link.exists }))
    }
    expect(linkFromSource()).toEqual([{ path: "B.md", exists: true }])

    await fire("add", "folder/B.md")
    await fire("unlink", "B.md")
    finishUpdate()
    await startup

    expect(linkFromSource()).toEqual([{ path: "folder/B.md", exists: true }])
  })

  it("removes a renamed note's old path whose latest held event is a change, so incoming links follow", async () => {
    const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "B.md": "old home\n", "source.md": "points at [[B]]\n" },
    })
    await mkdir(join(testVault, "folder"))
    await writeFile(join(testVault, "folder", "B.md"), "new home\n")
    await writeFile(join(testVault, "source.md"), "points at [[B]]\n")
    const linkFromSource = () => {
      const outgoingLinks = search.getOutgoingLinks(
        { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
        logger,
      )
      return outgoingLinks.map((link) => ({ path: link.path, exists: link.exists }))
    }
    expect(linkFromSource()).toEqual([{ path: "B.md", exists: true }])

    // The held change makes B.md's latest event a change, so going live does
    // not remove it; the batch's removal step does, before the reads.
    await fire("unlink", "B.md")
    await fire("change", "B.md")
    await fire("add", "folder/B.md")
    finishUpdate()
    await startup

    expect(linkFromSource()).toEqual([{ path: "folder/B.md", exists: true }])
  })

  // A path's latest held event decides what going live does, so a change held
  // before B.md's deletion must not keep B.md indexed.
  it.each([
    { label: "its deletion", heldEvents: ["unlink"] },
    { label: "a change then its deletion", heldEvents: ["change", "unlink"] },
  ] as const)(
    "points incoming links at a renamed note whose new path arrives live during the batch, after $label was held",
    async ({ heldEvents }) => {
      const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup({
        seedNotes: { "B.md": "old home\n", "source.md": "points at [[B]]\n" },
      })
      await writeFile(join(testVault, "source.md"), "points at [[B]]\n")
      const listingGate = await gateRootListing(testVault)
      const linkFromSource = () => {
        const outgoingLinks = search.getOutgoingLinks(
          { path: "source.md", dailyNotesFormat: DEFAULT_DAILY_NOTES_FORMAT },
          logger,
        )
        return outgoingLinks.map((link) => ({ path: link.path, exists: link.exists }))
      }
      expect(linkFromSource()).toEqual([{ path: "B.md", exists: true }])

      for (const heldEvent of heldEvents) {
        await fire(heldEvent, "B.md")
      }
      finishUpdate()
      await listingGate.reached
      await mkdir(join(testVault, "folder"))
      await writeFile(join(testVault, "folder", "B.md"), "new home\n")
      await fire("add", "folder/B.md")
      listingGate.release()
      await startup

      expect(linkFromSource()).toEqual([{ path: "folder/B.md", exists: true }])
    },
  )

  it("keeps a note that a live add indexed while the batch checked its held deletion", async () => {
    const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "P.md": "oldtext\n" },
    })
    const listingGate = await gateRootListing(testVault)
    const pathsFor = (query: string) => {
      return search.fullTextSearch({ query }, logger).map((hit) => hit.path)
    }
    expect(pathsFor("oldtext")).toEqual(["P.md"])

    await fire("unlink", "P.md")
    finishUpdate()
    // The root listing was read before P.md came back, so P.md's check finds it missing.
    await listingGate.reached
    await writeFile(join(testVault, "P.md"), "liveopal\n")
    await fire("add", "P.md")
    expect(pathsFor("liveopal")).toEqual(["P.md"])
    listingGate.release()
    await startup

    expect(pathsFor("liveopal")).toEqual(["P.md"])
  })

  it("keeps a live add for a held path whose check waits behind 16 others", async () => {
    const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "P.md": "oldtext\n" },
    })
    const blockerNames = Array.from(
      { length: 16 },
      (_unused, blockerIndex) => `blocker-${blockerIndex}.md`,
    )
    for (const blockerName of blockerNames) {
      await writeFile(join(testVault, blockerName), "blockertext\n")
    }
    // The 16 blocker checks fill the batch's first group and wait at their stat,
    // so P.md's check starts only after its live add. The root listing those
    // checks shared was read before P.md came back.
    const actualFsUtils =
      await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
    const statGate = Promise.withResolvers<undefined>()
    const blockerStats = { started: 0 }
    const blockerPathPrefix = join(testVault, "blocker-")
    vi.mocked(statOrNull).mockImplementation(async (requestedPath) => {
      const isBlockerCheck =
        requestedPath.startsWith(blockerPathPrefix) && blockerStats.started < 16

      if (isBlockerCheck) {
        blockerStats.started += 1
        await statGate.promise
      }
      return actualFsUtils.statOrNull(requestedPath)
    })
    onTestFinished(() => vi.mocked(statOrNull).mockRestore())
    for (const blockerName of blockerNames) {
      await fire("change", blockerName)
    }
    await fire("unlink", "P.md")

    finishUpdate()
    await vi.waitFor(() => {
      expect(blockerStats.started).toBe(16)
    })
    await writeFile(join(testVault, "P.md"), "liveopal\n")
    await fire("add", "P.md")
    statGate.resolve(undefined)
    await startup

    expect(search.fullTextSearch({ query: "liveopal" }, logger).map((hit) => hit.path)).toEqual([
      "P.md",
    ])
  })

  it("removes a held deletion of a re-created note when going live, then reads it again", async () => {
    const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "back.md": "oldtext\n" },
    })
    const debugSpy = spyOnLogger("debug")
    await writeFile(join(testVault, "back.md"), "returnedopal\n")

    await fire("unlink", "back.md")
    finishUpdate()
    await startup

    expect(debugSpy).toHaveBeenCalledWith("removed from index", { path: "back.md" })
    expect(search.fullTextSearch({ query: "returnedopal" }, logger).map((hit) => hit.path)).toEqual(
      ["back.md"],
    )
    expect(search.fullTextSearch({ query: "oldtext" }, logger)).toEqual([])
  })

  it("applies live events from during the batch, so the latest state on disk wins", async () => {
    const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "P.md": "oldamber\n", "Q.md": "quartzrow\n" },
    })
    const infoSpy = spyOnLogger("info")
    const pPath = join(testVault, "P.md")
    await writeFile(pPath, "oldamber\n")
    await writeFile(join(testVault, "Q.md"), "quartzrow\n")
    const readGate = await gateFirstRead(pPath, "after-disk")
    const pathsFor = (query: string) => {
      return search.fullTextSearch({ query }, logger).map((hit) => hit.path)
    }
    expect(pathsFor("oldamber")).toEqual(["P.md"])
    expect(pathsFor("quartzrow")).toEqual(["Q.md"])

    await fire("change", "P.md")
    finishUpdate()
    await readGate.reached
    await writeFile(pPath, "newopal\n")
    await fire("change", "P.md")
    await unlink(join(testVault, "Q.md"))
    await fire("unlink", "Q.md")
    await fire("change", "Q.md")
    await writeFile(join(testVault, "R.md"), "replayjade\n")
    await fire("change", "R.md")
    readGate.release()
    await startup

    expect(infoSpy).toHaveBeenCalledWith("applied the changes held during startup indexing", {
      heldPaths: 1,
    })
    expect(pathsFor("newopal")).toEqual(["P.md"])
    expect(pathsFor("oldamber")).toEqual([])
    expect(pathsFor("quartzrow")).toEqual([])
    expect(pathsFor("replayjade")).toEqual(["R.md"])
  })

  it("contains a failed read and keeps applying the other held paths", async () => {
    const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup()
    const errorSpy = spyOnLogger("error")
    const failingPath = join(testVault, "locked.md")
    await writeFile(failingPath, "lockedtext\n")
    await writeFile(join(testVault, "fine.md"), "finetext\n")
    const accessFailure = Object.assign(new Error("controlled access failure"), { code: "EACCES" })
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(readFile).mockImplementation(async (requestedPath, options) => {
      if (requestedPath === failingPath) throw accessFailure
      return actualFs.readFile(requestedPath, options)
    })
    onTestFinished(() => vi.mocked(readFile).mockRestore())

    await fire("change", "locked.md")
    await fire("change", "fine.md")
    finishUpdate()
    await expect(startup).resolves.toEqual({
      count: 0,
      embedding: expect.any(Promise),
      bodyTags: expect.any(Promise),
      pdfPass: expect.any(Promise),
      rereadStoredFiles: expect.any(Function),
    })

    expect(errorSpy).toHaveBeenCalledExactlyOnceWith("failed to process file change", {
      path: "locked.md",
      error: "[Error]: controlled access failure",
    })
    expect(search.fullTextSearch({ query: "finetext" }, logger).map((hit) => hit.path)).toEqual([
      "fine.md",
    ])
  })

  it("leaves a path whose check fails to its read, which reports the failure", async () => {
    const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup()
    const errorSpy = spyOnLogger("error")
    const failingPath = join(testVault, "locked.md")
    await writeFile(failingPath, "lockedtext\n")
    await writeFile(join(testVault, "fine.md"), "finetext\n")
    const accessFailure = Object.assign(new Error("controlled stat failure"), { code: "EACCES" })
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    vi.mocked(stat).mockImplementation(async (requestedPath, options) => {
      if (requestedPath === failingPath) throw accessFailure
      return actualFs.stat(requestedPath, options)
    })
    onTestFinished(() => vi.mocked(stat).mockRestore())

    await fire("change", "locked.md")
    await fire("change", "fine.md")
    finishUpdate()
    await startup

    expect(errorSpy).toHaveBeenCalledExactlyOnceWith("failed to process file change", {
      path: "locked.md",
      error: "[Error]: controlled stat failure",
    })
    expect(search.fullTextSearch({ query: "finetext" }, logger).map((hit) => hit.path)).toEqual([
      "fine.md",
    ])
  })

  it("goes live and resolves startup when the batch throws unexpectedly", async () => {
    const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "gone.md": "ghostquartz text\n" },
    })
    const errorSpy = spyOnLogger("error")
    // No batch step catches its own debug line, so a throw here escapes the batch.
    spyOnLogger("debug").mockImplementation((message) => {
      if (message === "removing a held path that is gone from disk") {
        throw new Error("controlled batch failure")
      }
    })

    await fire("unlink", "gone.md")
    finishUpdate()
    await expect(startup).resolves.toEqual({
      count: 0,
      embedding: expect.any(Promise),
      bodyTags: expect.any(Promise),
      pdfPass: expect.any(Promise),
      rereadStoredFiles: expect.any(Function),
    })
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      "failed to apply the changes held during startup",
      { error: "[Error]: controlled batch failure" },
    )

    await writeFile(join(testVault, "live.md"), "livetopaz\n")
    await fire("add", "live.md")
    expect(search.fullTextSearch({ query: "livetopaz" }, logger).map((hit) => hit.path)).toEqual([
      "live.md",
    ])
  })

  it("reports a note embedding that fails during the batch once, with no unhandled rejection", async () => {
    const vector = new Float32Array(384).fill(0.1)
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn(async (text: string) => {
        if (text === "failing\n\nfailingtext") throw new Error("controlled model failure")
        return vector
      }),
      embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => vector)),
    }
    const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup({
      embedder,
    })
    const errorSpy = spyOnLogger("error")
    const slowPath = join(testVault, "slow.md")
    await writeFile(join(testVault, "failing.md"), "failingtext\n")
    await writeFile(slowPath, "slowtext\n")
    const readGate = await gateFirstRead(slowPath, "before-disk")

    await fire("change", "failing.md")
    await fire("change", "slow.md")
    finishUpdate()
    await readGate.reached
    await vi.waitFor(() => {
      expect(embedder.embedPassage).toHaveBeenCalledWith("failing\n\nfailingtext")
    })
    // One macrotask lets Node report the rejection as unhandled if nothing
    // caught it while the other path's read is still held open.
    await new Promise((resolve) => setImmediate(resolve))
    readGate.release()
    await startup

    expect(errorSpy).toHaveBeenCalledExactlyOnceWith("failed to process file change", {
      path: "failing.md",
      error: "[Error]: controlled model failure",
    })
    expect(search.fullTextSearch({ query: "slowtext" }, logger).map((hit) => hit.path)).toEqual([
      "slow.md",
    ])
  })

  it("lets startup finish while held paths' embeddings are still running", async () => {
    const vector = new Float32Array(384).fill(0.1)
    const modelReady = Promise.withResolvers<undefined>()
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn(async () => {
        await modelReady.promise
        return vector
      }),
      embedPassages: vi.fn(async (texts: readonly string[]) => {
        await modelReady.promise
        return texts.map(() => vector)
      }),
    }
    const { testVault, search, database, fire, startup, finishUpdate } =
      await createControlledStartup({ embedder })
    await writeFile(join(testVault, "note.md"), "pendingopal\n")
    await writeFile(join(testVault, "content.txt"), "pendingjade")

    await fire("change", "note.md")
    await fire("change", "content.txt")
    finishUpdate()
    const waitForStartup = async (): Promise<string> => {
      await startup
      return "resolved"
    }
    const startupOutcome = await Promise.race([
      waitForStartup(),
      new Promise((resolve) => setTimeout(() => resolve("still waiting"), 1000)),
    ])

    expect(startupOutcome).toBe("resolved")
    expect(search.fullTextSearch({ query: "pendingopal" }, logger).map((hit) => hit.path)).toEqual([
      "note.md",
    ])
    expect(database.prepare("SELECT path FROM file_content").all()).toEqual([
      { path: "content.txt" },
    ])
    expect(database.prepare("SELECT note_path FROM note_chunks").all()).toEqual([])
    modelReady.resolve(undefined)
    await vi.waitFor(() => {
      expect(database.prepare("SELECT note_path, chunk_text FROM note_chunks").all()).toEqual([
        { note_path: "note.md", chunk_text: "note\n\npendingopal" },
      ])
    })
  })

  it("reads at most 16 held files at once", async () => {
    const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup()
    const fileNames = Array.from({ length: 40 }, (_unused, noteIndex) => `bulk-${noteIndex}.md`)
    for (const fileName of fileNames) {
      await writeFile(join(testVault, fileName), "bulktopaz\n")
    }
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    const readCounts = { inFlight: 0, peak: 0 }
    vi.mocked(readFile).mockImplementation(async (requestedPath, options) => {
      readCounts.inFlight += 1
      readCounts.peak = Math.max(readCounts.peak, readCounts.inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      try {
        return await actualFs.readFile(requestedPath, options)
      } finally {
        readCounts.inFlight -= 1
      }
    })
    onTestFinished(() => vi.mocked(readFile).mockRestore())

    for (const fileName of fileNames) {
      await fire("add", fileName)
    }
    finishUpdate()
    await startup

    expect(readCounts.peak).toBe(16)
    const indexedPaths = search
      .fullTextSearch({ query: "bulktopaz", limit: 50 }, logger)
      .map((hit) => hit.path)
    expect(indexedPaths.toSorted()).toEqual(fileNames.toSorted())
  })

  it("indexes a change that follows a deletion of the same path during the batch", async () => {
    const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "note.md": "oldtext\n" },
    })
    const batchPath = join(testVault, "batch.md")
    await writeFile(batchPath, "batchonyx\n")
    const readGate = await gateFirstRead(batchPath, "before-disk")
    const pathsFor = (query: string) => {
      return search.fullTextSearch({ query }, logger).map((hit) => hit.path)
    }

    await fire("add", "batch.md")
    finishUpdate()
    await readGate.reached
    await writeFile(join(testVault, "note.md"), "newopal\n")
    await fire("unlink", "note.md")
    await fire("change", "note.md")
    readGate.release()
    await startup

    expect(pathsFor("newopal")).toEqual(["note.md"])
    expect(pathsFor("oldtext")).toEqual([])
  })

  it("drops a queued read of the old spelling when a case-only rename lands during the batch", async () => {
    const { testVault, notePaths, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "note.md": "caseopal\n" },
    })
    const oldPath = join(testVault, "note.md")
    const renamedPath = join(testVault, "Note.md")
    await writeFile(oldPath, "caseopal\n")
    const blockerNames = Array.from(
      { length: 16 },
      (_unused, blockerIndex) => `blocker-${blockerIndex}.md`,
    )
    for (const blockerName of blockerNames) {
      await writeFile(join(testVault, blockerName), "blockertext\n")
    }
    // The 16 blocker reads fill the batch's first group and wait for
    // blockerGate, so note.md's read stays queued after its check saw it on
    // disk. Once renamed, a case-insensitive filesystem still answers for the
    // old spelling, so reading it would index note.md again.
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    const blockerGate = Promise.withResolvers<undefined>()
    const blockerReads = { started: 0 }
    const renameState = { renamed: false }
    const blockerPathPrefix = join(testVault, "blocker-")
    const asFoundOnDisk = <RequestedPath>(requestedPath: RequestedPath): RequestedPath | string => {
      return renameState.renamed && requestedPath === oldPath ? renamedPath : requestedPath
    }
    vi.mocked(stat).mockImplementation(async (requestedPath, options) => {
      return actualFs.stat(asFoundOnDisk(requestedPath), options)
    })
    vi.mocked(readFile).mockImplementation(async (requestedPath, options) => {
      const isBlockerRead =
        typeof requestedPath === "string" && requestedPath.startsWith(blockerPathPrefix)

      if (isBlockerRead) {
        blockerReads.started += 1
        await blockerGate.promise
      }
      return actualFs.readFile(asFoundOnDisk(requestedPath), options)
    })
    onTestFinished(() => {
      vi.mocked(stat).mockRestore()
      vi.mocked(readFile).mockRestore()
    })
    for (const blockerName of blockerNames) {
      await fire("change", blockerName)
    }
    await fire("change", "note.md")

    finishUpdate()
    await vi.waitFor(() => {
      expect(blockerReads.started).toBe(16)
    })
    await rename(oldPath, renamedPath)
    renameState.renamed = true
    await fire("unlink", "note.md")
    await fire("add", "Note.md")
    blockerGate.resolve(undefined)
    await startup

    const expectedPaths = ["Note.md", ...blockerNames].toSorted()
    expect(notePaths()).toEqual(expectedPaths.map((path) => ({ path })))
  })

  it("skips a folder rescan that was scheduled before a failed update closed the watcher", async () => {
    const { testVault, watcher, fire, startup, failUpdate } = await createControlledStartup({
      newDirectoryRescanDelay: 50,
    })
    const debugSpy = spyOnLogger("debug")
    const freshFolder = join(testVault, "fresh")
    await mkdir(freshFolder)
    await writeFile(join(freshFolder, "note.md"), "freshtext\n")
    const addSpy = vi.spyOn(watcher, "add")

    await fire("addDir", "fresh")
    failUpdate(new Error("controlled update failure"))
    await expect(startup).rejects.toThrow(new Error("controlled update failure"))
    await vi.waitFor(() => {
      expect(debugSpy).toHaveBeenCalledWith("rescan skipped, watcher closed", { path: "fresh" })
    })

    expect(vi.mocked(readDescendantEntriesOrNull)).not.toHaveBeenCalledWith(freshFolder)
    expect(addSpy).not.toHaveBeenCalled()
    expect(watcher.closed).toBe(true)
  })

  it("indexes and watches nothing from a rescan that was running when the watcher closed", async () => {
    const { testVault, watcher, fire, startup, failUpdate } = await createControlledStartup({
      newDirectoryRescanDelay: 20,
    })
    const debugSpy = spyOnLogger("debug")
    const freshNote = join(testVault, "fresh", "note.md")
    await mkdir(join(testVault, "fresh"))
    await writeFile(freshNote, "freshtext\n")
    // Older than the stability window, so the rescan watches and indexes it at once.
    const settledSeconds = DateTime.now().minus({ minutes: 10 }).toUnixInteger()
    await utimes(freshNote, settledSeconds, settledSeconds)
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    const statReached = Promise.withResolvers<undefined>()
    const statRelease = Promise.withResolvers<undefined>()
    // Holds the rescan's stat of the note until the watcher has closed.
    vi.mocked(stat).mockImplementation(async (requestedPath, options) => {
      if (requestedPath === freshNote) {
        statReached.resolve(undefined)
        await statRelease.promise
      }
      return actualFs.stat(requestedPath, options)
    })
    onTestFinished(() => vi.mocked(stat).mockRestore())
    const addSpy = vi.spyOn(watcher, "add")

    await fire("addDir", "fresh")
    await statReached.promise
    failUpdate(new Error("controlled update failure"))
    await expect(startup).rejects.toThrow(new Error("controlled update failure"))
    statRelease.resolve(undefined)
    await vi.waitFor(() => {
      expect(debugSpy).toHaveBeenCalledWith("rescan indexing missed file", {
        path: join("fresh", "note.md"),
      })
    })

    // The rescan logs just before handleChange, which would read the note
    // before its first await.
    expect(vi.mocked(readFile)).not.toHaveBeenCalledWith(freshNote, "utf8")
    expect(addSpy).not.toHaveBeenCalled()
    expect(watcher.closed).toBe(true)
  })

  it("returns 10 seconds after the update by default while held changes are still applied", async () => {
    const { testVault, fire, startup, finishUpdate } = await createControlledStartup()
    const infoSpy = spyOnLogger("info")
    const slowPath = join(testVault, "slow.md")
    await writeFile(slowPath, "slowtext\n")
    const readGate = await gateFirstRead(slowPath, "before-disk")
    onTestFinished(() => readGate.release())
    // Fake only setTimeout, so the batch's real filesystem work still runs.
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    onTestFinished(() => {
      vi.useRealTimers()
    })

    await fire("change", "slow.md")
    finishUpdate()
    await readGate.reached
    await vi.advanceTimersByTimeAsync(9_999)

    expect(infoSpy).not.toHaveBeenCalledWith(
      "startup continues while the changes held during it are still applied",
      { heldPaths: 1, heldChangesDeadline: 10_000 },
    )
    await vi.advanceTimersByTimeAsync(1)
    expect(infoSpy).toHaveBeenCalledWith(
      "startup continues while the changes held during it are still applied",
      { heldPaths: 1, heldChangesDeadline: 10_000 },
    )
    await startup
  })

  it("logs the PDF pass failure and the startup PDF failure once each when a startup PDF's embedding rejects", async () => {
    const embeddingError = new Error("controlled PDF embedding failure")
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn(async (): Promise<Float32Array> => {
        throw embeddingError
      }),
      embedPassages: vi.fn(async (): Promise<Float32Array[]> => []),
    }
    const errorSpy = spyOnLogger("error")
    const extractionSpy = vi
      .mocked(extractPdfText)
      .mockResolvedValue({ text: "pdftopaz", totalPages: 1 })
    onTestFinished(() => extractionSpy.mockRestore())
    const { startup } = await createControlledStartup({
      update: "real",
      embedder,
      beforeStart: async (testVault) => {
        await writeFile(join(testVault, "report.pdf"), "controlled PDF bytes")
      },
    })
    const update = await startup
    await update.embedding
    const failure = new AggregateError([embeddingError], "PDF embedding pass failed")
    await expect(update.pdfPass).rejects.toThrow(failure)

    expect(extractionSpy).toHaveBeenCalledExactlyOnceWith(
      new Uint8Array(Buffer.from("controlled PDF bytes")),
    )
    expect(embedder.embedPassage).toHaveBeenCalledExactlyOnceWith("report\n\npdftopaz")
    expect(errorSpy).toHaveBeenCalledTimes(3)
    expect(errorSpy).toHaveBeenNthCalledWith(1, "PDF embedding failed", {
      path: "report.pdf",
      error: "[Error]: controlled PDF embedding failure",
    })
    expect(errorSpy).toHaveBeenNthCalledWith(2, "PDF content pass failed", {
      error: "[AggregateError]: PDF embedding pass failed",
    })
    expect(errorSpy).toHaveBeenNthCalledWith(3, "startup PDF work failed", {
      error: "[AggregateError]: PDF embedding pass failed",
    })
  })

  it("defers held PDF extraction until the extractor starts indexing", async () => {
    const { testVault, database, fire, startup, finishUpdate, pdfExtractor } =
      await createControlledStartup({ pdfExtractor: "held" })
    const fileNames = Array.from({ length: 10 }, (_unused, pdfIndex) => `doc-${pdfIndex}.pdf`)
    // Extraction is stubbed, so the bytes only need to exist.
    for (const fileName of fileNames) {
      await writeFile(join(testVault, fileName), "controlled PDF bytes")
    }
    const extractionSpy = vi.mocked(extractPdfText).mockImplementation(async () => {
      return { text: "pdftopaz", totalPages: 1 }
    })
    onTestFinished(() => extractionSpy.mockRestore())

    for (const fileName of fileNames) {
      await fire("add", fileName)
    }
    finishUpdate()
    const update = await startup
    expect(extractionSpy).not.toHaveBeenCalled()
    pdfExtractor.startIndexing()
    await update.pdfPass

    expect(extractionSpy).toHaveBeenCalledTimes(10)
    expect(database.prepare("SELECT path, content FROM file_content ORDER BY path").all()).toEqual(
      fileNames.toSorted().map((path) => ({ path, content: "pdftopaz" })),
    )
  })

  it("keeps held and pre-listen live PDFs name-only and dispatches only the latest surviving event", async () => {
    const { testVault, database, fire, startup, finishUpdate, pdfExtractor } =
      await createControlledStartup({ pdfExtractor: "held" })
    const extractionSpy = vi
      .mocked(extractPdfText)
      .mockResolvedValue({ text: "latestopal", totalPages: 1 })
    onTestFinished(() => extractionSpy.mockRestore())
    await writeFile(join(testVault, "changed.PDF"), "held version")
    await writeFile(join(testVault, "deleted.pdf"), "held deletion")
    await fire("add", "changed.PDF")
    await fire("add", "deleted.pdf")
    finishUpdate()
    const update = await startup
    await vi.waitFor(() => {
      expect(
        database.prepare("SELECT path, content FROM file_content ORDER BY path").all(),
      ).toEqual([
        { path: "changed.PDF", content: "" },
        { path: "deleted.pdf", content: "" },
      ])
    })
    expect(extractionSpy).not.toHaveBeenCalled()

    await writeFile(join(testVault, "changed.PDF"), "latest version bytes")
    const latestChange = fire("change", "changed.PDF")
    await unlink(join(testVault, "deleted.pdf"))
    await fire("unlink", "deleted.pdf")
    await vi.waitFor(() => {
      expect(database.prepare("SELECT path, content, bytes FROM file_content").all()).toEqual([
        { path: "changed.PDF", content: "", bytes: 20 },
      ])
    })
    expect(extractionSpy).not.toHaveBeenCalled()
    pdfExtractor.startIndexing()
    await update.pdfPass
    await latestChange

    expect(extractionSpy).toHaveBeenCalledExactlyOnceWith(
      new Uint8Array(Buffer.from("latest version bytes")),
    )
    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
      { path: "changed.PDF", content: "latestopal" },
    ])
  })

  it("keeps the held PDF pass pending until its content embedding commits", async () => {
    const modelEntered = Promise.withResolvers<undefined>()
    const finishModel = Promise.withResolvers<Float32Array>()
    const vector = new Float32Array(384).fill(0.1)
    const embedder = {
      ...DEFAULT_MODEL_STUB,
      embedPassage: vi.fn(async () => {
        modelEntered.resolve(undefined)
        return finishModel.promise
      }),
      embedPassages: vi.fn(async (texts: readonly string[]) => texts.map(() => vector)),
    }
    const { testVault, database, fire, startup, finishUpdate } = await createControlledStartup({
      embedder,
    })
    const extractionSpy = vi
      .mocked(extractPdfText)
      .mockResolvedValue({ text: "embeddedopal", totalPages: 1 })
    onTestFinished(() => {
      extractionSpy.mockRestore()
      finishModel.resolve(vector)
    })
    await writeFile(join(testVault, "model.pdf"), "controlled PDF bytes")
    await fire("add", "model.pdf")
    finishUpdate()
    const update = await startup
    const finished = vi.fn()
    const pdfs = update.pdfPass
    // The completion observer distinguishes extraction from the later model commit.
    void pdfs.then(finished)
    await modelEntered.promise
    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
      { path: "model.pdf", content: "embeddedopal" },
    ])
    expect(database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()).toEqual({
      count: 0,
    })
    expect(finished).not.toHaveBeenCalled()

    finishModel.resolve(vector)
    await pdfs
    expect(finished).toHaveBeenCalledTimes(1)
    expect(database.prepare("SELECT COUNT(*) AS count FROM file_content_vectors").get()).toEqual({
      count: 1,
    })
  })

  it("returns at the deadline and finishes the held changes in the background", async () => {
    const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup({
      heldChangesDeadline: 50,
    })
    const infoSpy = spyOnLogger("info")
    const debugSpy = spyOnLogger("debug")
    const slowPath = join(testVault, "slow.md")
    await writeFile(slowPath, "slowtext\n")
    const readGate = await gateFirstRead(slowPath, "before-disk")
    const pathsFor = (query: string) => {
      return search.fullTextSearch({ query }, logger).map((hit) => hit.path)
    }

    await fire("change", "slow.md")
    finishUpdate()
    const waitForStartup = async (): Promise<string> => {
      await startup
      return "resolved"
    }
    const startupOutcome = await Promise.race([
      waitForStartup(),
      new Promise((resolve) => setTimeout(() => resolve("still waiting"), 1000)),
    ])

    expect(startupOutcome).toBe("resolved")
    expect(infoSpy).toHaveBeenCalledWith(
      "startup continues while the changes held during it are still applied",
      { heldPaths: 1, heldChangesDeadline: 50 },
    )
    expect(pathsFor("slowtext")).toEqual([])
    // The watcher went live before the batch started, so a change while the
    // batch's read is still gated is indexed at once.
    await writeFile(join(testVault, "S.md"), "aftertext\n")
    await fire("change", "S.md")
    expect(pathsFor("aftertext")).toEqual(["S.md"])
    expect(debugSpy).not.toHaveBeenCalledWith("held a change until startup indexing ends", {
      path: "S.md",
    })
    readGate.release()
    await vi.waitFor(() => {
      expect(pathsFor("slowtext")).toEqual(["slow.md"])
    })
  })

  it("keeps the startup PDF pass pending until a held PDF queued after the deadline is indexed", async () => {
    const { testVault, database, fire, startup, finishUpdate } = await createControlledStartup({
      heldChangesDeadline: 50,
    })
    const infoSpy = spyOnLogger("info")
    const extractionSpy = vi
      .mocked(extractPdfText)
      .mockResolvedValue({ text: "lateopal", totalPages: 1 })
    onTestFinished(() => extractionSpy.mockRestore())
    const slowPath = join(testVault, "slow.md")
    await writeFile(slowPath, "slowtext\n")
    await writeFile(join(testVault, "late.pdf"), "controlled PDF bytes")
    // The batch reads held notes before it queues held PDFs, so the gated note keeps the PDF
    // unqueued past the deadline.
    const readGate = await gateFirstRead(slowPath, "before-disk")
    onTestFinished(() => readGate.release())

    await fire("change", "slow.md")
    await fire("add", "late.pdf")
    finishUpdate()
    const update = await startup
    await readGate.reached
    expect(infoSpy).toHaveBeenCalledWith(
      "startup continues while the changes held during it are still applied",
      { heldPaths: 2, heldChangesDeadline: 50 },
    )
    expect(database.prepare("SELECT path FROM file_content").all()).toEqual([])
    readGate.release()
    await update.pdfPass

    expect(database.prepare("SELECT path, content FROM file_content").all()).toEqual([
      { path: "late.pdf", content: "lateopal" },
    ])
  })

  it("does not index the old name again after a case-only rename", async () => {
    const { testVault, notePaths, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "note.md": "caseopal\n" },
    })
    const renamedPath = join(testVault, "Note.md")
    const oldPath = join(testVault, "note.md")
    await writeFile(renamedPath, "caseopal\n")
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    // A case-insensitive filesystem answers for the old spelling too; the
    // folder listing still holds only the new one.
    const asFoundOnDisk = <RequestedPath>(requestedPath: RequestedPath): RequestedPath | string => {
      return requestedPath === oldPath ? renamedPath : requestedPath
    }
    vi.mocked(stat).mockImplementation(async (requestedPath, options) => {
      return actualFs.stat(asFoundOnDisk(requestedPath), options)
    })
    vi.mocked(readFile).mockImplementation(async (requestedPath, options) => {
      return actualFs.readFile(asFoundOnDisk(requestedPath), options)
    })
    onTestFinished(() => {
      vi.mocked(stat).mockRestore()
      vi.mocked(readFile).mockRestore()
    })

    await fire("unlink", "note.md")
    await fire("add", "Note.md")
    finishUpdate()
    await startup

    expect(notePaths()).toEqual([{ path: "Note.md" }])
  })

  it("does not index the old path again after a case-only rename of its folder", async () => {
    const { testVault, notePaths, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "notes/x.md": "folderjade\n" },
    })
    const oldFolder = join(testVault, "notes")
    const renamedFolder = join(testVault, "Notes")
    await mkdir(renamedFolder)
    await writeFile(join(renamedFolder, "x.md"), "folderjade\n")
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    // A case-insensitive filesystem answers for the old folder spelling too;
    // only the vault root's listing holds the new one.
    const asFoundOnDisk = <RequestedPath>(requestedPath: RequestedPath): RequestedPath | string => {
      if (typeof requestedPath !== "string") return requestedPath
      if (requestedPath !== oldFolder && !requestedPath.startsWith(`${oldFolder}/`)) {
        return requestedPath
      }
      return `${renamedFolder}${requestedPath.slice(oldFolder.length)}`
    }
    vi.mocked(readdir).mockImplementation(async (requestedPath, options) => {
      return actualFs.readdir(asFoundOnDisk(requestedPath), options)
    })
    vi.mocked(stat).mockImplementation(async (requestedPath, options) => {
      return actualFs.stat(asFoundOnDisk(requestedPath), options)
    })
    vi.mocked(readFile).mockImplementation(async (requestedPath, options) => {
      return actualFs.readFile(asFoundOnDisk(requestedPath), options)
    })
    onTestFinished(() => {
      vi.mocked(readdir).mockRestore()
      vi.mocked(stat).mockRestore()
      vi.mocked(readFile).mockRestore()
    })
    expect(notePaths()).toEqual([{ path: "notes/x.md" }])

    // On macOS, chokidar reports a case-only folder rename as a change to the
    // old path, never an unlink.
    await fire("change", "notes/x.md")
    await fire("add", "Notes/x.md")
    finishUpdate()
    await startup

    expect(notePaths()).toEqual([{ path: "Notes/x.md" }])
  })

  it("removes a held note whose path is now a folder", async () => {
    const { testVault, notePaths, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "shape.md": "shapeopal\n" },
    })
    const errorSpy = spyOnLogger("error")
    await mkdir(join(testVault, "shape.md"))
    expect(notePaths()).toEqual([{ path: "shape.md" }])

    await fire("change", "shape.md")
    finishUpdate()
    await startup

    expect(notePaths()).toEqual([])
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it("removes a held note whose folder is gone, with no listing warning", async () => {
    const { notePaths, fire, startup, finishUpdate } = await createControlledStartup({
      seedNotes: { "gone-folder/note.md": "folderopal\n" },
    })
    const warnSpy = spyOnLogger("warn")
    expect(notePaths()).toEqual([{ path: "gone-folder/note.md" }])

    await fire("unlink", "gone-folder/note.md")
    finishUpdate()
    await startup

    expect(notePaths()).toEqual([])
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("reads a held note whose folder cannot be listed", async () => {
    const { testVault, search, fire, startup, finishUpdate } = await createControlledStartup()
    const warnSpy = spyOnLogger("warn")
    const lockedFolder = join(testVault, "locked")
    await mkdir(lockedFolder)
    await writeFile(join(lockedFolder, "note.md"), "listedopal\n")
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
    const listingFailure = Object.assign(new Error("controlled listing failure"), {
      code: "EACCES",
    })
    vi.mocked(readdir).mockImplementation(async (requestedPath, options) => {
      if (requestedPath === lockedFolder) throw listingFailure
      return actualFs.readdir(requestedPath, options)
    })
    onTestFinished(() => vi.mocked(readdir).mockRestore())

    await fire("change", "locked/note.md")
    finishUpdate()
    await startup

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      "could not list a folder of held changes, so stat checks its files",
      { path: "locked", error: "[Error]: controlled listing failure" },
    )
    expect(search.fullTextSearch({ query: "listedopal" }, logger).map((hit) => hit.path)).toEqual([
      "locked/note.md",
    ])
  })

  it("keeps a held file's rows when its stat fails during the batch", async () => {
    const { testVault, search, database, fire, startup, finishUpdate } =
      await createControlledStartup()
    const errorSpy = spyOnLogger("error")
    const imagePath = join(testVault, "image.png")
    await writeFile(imagePath, "image data")
    await writeFile(join(testVault, "fine.md"), "finetext\n")
    search.upsertNonMdFile("image.png", 10)
    const assetPaths = () => database.prepare("SELECT path FROM non_md_files").all()
    expect(assetPaths()).toEqual([{ path: "image.png" }])
    const actualFsUtils =
      await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
    const statFailure = Object.assign(new Error("controlled stat failure"), { code: "EACCES" })
    vi.mocked(statOrNull).mockImplementation(async (requestedPath) => {
      if (requestedPath === imagePath) throw statFailure
      return actualFsUtils.statOrNull(requestedPath)
    })
    onTestFinished(() => vi.mocked(statOrNull).mockRestore())

    await fire("change", "image.png")
    await fire("change", "fine.md")
    finishUpdate()
    await startup

    expect(errorSpy).toHaveBeenCalledExactlyOnceWith("failed to stat non-md file", {
      path: "image.png",
      error: "[Error]: controlled stat failure",
    })
    expect(assetPaths()).toEqual([{ path: "image.png" }])
    expect(search.fullTextSearch({ query: "finetext" }, logger).map((hit) => hit.path)).toEqual([
      "fine.md",
    ])
  })

  it("removes a held file's rows when it is deleted between its check and its read and its unlink arrives", async () => {
    const { testVault, search, database, fire, startup, finishUpdate } =
      await createControlledStartup()
    const contentPath = join(testVault, "content.txt")
    await writeFile(contentPath, "vanishjade")
    search.upsertNonMdFile("content.txt", 10)
    search.upsertFileContent(
      { filePath: "content.txt", rawContent: "vanishjade", fileStat: { mtimeMs: 0, size: 10 } },
      logger,
    )
    const fileRows = () => ({
      assets: database.prepare("SELECT path FROM non_md_files").all(),
      contents: database.prepare("SELECT path FROM file_content").all(),
    })
    expect(fileRows()).toEqual({
      assets: [{ path: "content.txt" }],
      contents: [{ path: "content.txt" }],
    })
    // The batch's check sees the file, which is deleted before the check
    // returns, so only the read that follows can find it gone.
    const actualFsUtils =
      await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
    const checkedPaths = new Set<string>()
    vi.mocked(statOrNull).mockImplementation(async (requestedPath) => {
      const fileStat = await actualFsUtils.statOrNull(requestedPath)

      if (requestedPath === contentPath && !checkedPaths.has(contentPath)) {
        checkedPaths.add(contentPath)
        await unlink(contentPath)
      }
      return fileStat
    })
    onTestFinished(() => vi.mocked(statOrNull).mockRestore())
    const infoSpy = spyOnLogger("info")

    await fire("change", "content.txt")
    finishUpdate()
    await startup
    // The batch's read finds the file gone and leaves it to the unlink
    // chokidar sends for it, and the batch still completes.
    expect(checkedPaths).toEqual(new Set([contentPath]))
    expect(fileRows()).toEqual({
      assets: [{ path: "content.txt" }],
      contents: [{ path: "content.txt" }],
    })
    expect(infoSpy).toHaveBeenCalledWith("applied the changes held during startup indexing", {
      heldPaths: 1,
    })
    await fire("unlink", "content.txt")

    expect(fileRows()).toEqual({ assets: [], contents: [] })
  })

  it("closes the watcher and rejects with the update's error when the update fails", async () => {
    const { watcher, startup, failUpdate } = await createControlledStartup()
    expect(watcher.closed).toBe(false)

    failUpdate(new Error("controlled update failure"))

    await expect(startup).rejects.toThrow(new Error("controlled update failure"))
    expect(watcher.closed).toBe(true)
  })

  it("keeps the update's error when closing the watcher also fails", async () => {
    const { watcher, startup, failUpdate } = await createControlledStartup()
    const errorSpy = spyOnLogger("error")
    vi.spyOn(watcher, "close").mockRejectedValueOnce(new Error("controlled close failure"))

    failUpdate(new Error("controlled update failure"))

    await expect(startup).rejects.toThrow(new Error("controlled update failure"))
    expect(errorSpy).toHaveBeenCalledWith("failed to close the file watcher", {
      error: "[Error]: controlled close failure",
    })
  })

  it("lets a held change win over the update's older read of the same note", async () => {
    const readGates: Array<Awaited<ReturnType<typeof gateFirstRead>>> = []
    const { testVault, search, fire, startup } = await createControlledStartup({
      update: "real",
      beforeStart: async (emptyVault) => {
        await writeFile(join(emptyVault, "note.md"), "oldquartz\n")
        readGates.push(await gateFirstRead(join(emptyVault, "note.md"), "after-disk"))
      },
    })
    const [readGate] = readGates
    const notePath = join(testVault, "note.md")
    const pathsFor = (query: string) => {
      return search.fullTextSearch({ query }, logger).map((hit) => hit.path)
    }

    if (!readGate) throw new Error("the update's read gate was not installed")
    await readGate.reached
    await writeFile(notePath, "newopal\n")
    await fire("change", "note.md")
    readGate.release()
    await startup

    expect(pathsFor("newopal")).toEqual(["note.md"])
    expect(pathsFor("oldquartz")).toEqual([])
  })
})

describe("watchVaultAndUpdateIndex — startup through real chokidar", () => {
  it(
    "indexes edits, creations and deletions that land while the update reads the vault",
    { timeout: 20000 },
    async () => {
      const testVault = await mkdtemp(join(tmpdir(), "watcher-startup-real-"))
      const dataDirectory = await mkdtemp(join(tmpdir(), "watcher-startup-real-data-"))
      onTestFinished(async () => {
        await rm(testVault, { recursive: true })
        await rm(dataDirectory, { recursive: true })
      })
      const databasePath = join(dataDirectory, "index.db")
      const search = createSearchIndex(databasePath, undefined, undefined, {
        fileToolsEnabled: true,
      })
      const database = new Database(databasePath, { readonly: true })
      onTestFinished(() => {
        database.close()
      })
      const modifiedPath = join(testVault, "modified.md")
      const deletedPath = join(testVault, "deleted.md")
      const deletedTextPath = join(testVault, "deleted.txt")
      await writeFile(deletedPath, "ghostquartz links [[modified]]\n")
      await writeFile(modifiedPath, "oldtext\n")
      await writeFile(deletedTextPath, "ghostquartz")
      const { mtime: modifiedTimeTheUpdateSaw } = await stat(modifiedPath)

      // The update's read of modified.md is held after it read "oldtext";
      // deleted.md's read is only observed, so the test deletes the file
      // after the update has read it.
      const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
      const modifiedReadReached = Promise.withResolvers<undefined>()
      const releaseModifiedRead = Promise.withResolvers<undefined>()
      const deletedNoteRead = Promise.withResolvers<undefined>()
      const gatedPaths = new Set<string>()
      vi.mocked(readFile).mockImplementation(async (requestedPath, options) => {
        const content = await actualFs.readFile(requestedPath, options)

        if (requestedPath === deletedPath) deletedNoteRead.resolve(undefined)
        if (requestedPath === modifiedPath && !gatedPaths.has(modifiedPath)) {
          gatedPaths.add(modifiedPath)
          modifiedReadReached.resolve(undefined)
          await releaseModifiedRead.promise
        }
        return content
      })
      onTestFinished(() => vi.mocked(readFile).mockRestore())

      // A path counts as delivered once the watcher either holds its event
      // (the intended path) or writes it to the index at once (a broken hold),
      // so the state assertions below decide which happened.
      const deliveredPaths = new Set<string>()
      const debugSpy = vi.spyOn(logger, "debug").mockImplementation((message, fields) => {
        const isHeldLine = message.startsWith("held a ")
        const heldPath = fields?.path

        if (isHeldLine && typeof heldPath === "string") deliveredPaths.add(heldPath)
      })
      const infoSpy = vi.spyOn(logger, "info")
      onTestFinished(() => {
        debugSpy.mockRestore()
        infoSpy.mockRestore()
      })
      const recordDeliveredPath = <Arguments extends unknown[], Result>(
        operation: (...operationArguments: Arguments) => Result,
        pathOf: (...operationArguments: Arguments) => string,
      ) => {
        return (...operationArguments: Arguments): Result => {
          deliveredPaths.add(pathOf(...operationArguments))
          return operation(...operationArguments)
        }
      }
      // The real functions are captured before spying, because inside
      // mockImplementation's argument the property already holds the spy,
      // and wrapping the spy would recurse.
      const { upsertNote, upsertNonMdFile, removeNote, removeNonMdFile } = search
      vi.spyOn(search, "upsertNote").mockImplementation(
        recordDeliveredPath(upsertNote, (params) => params.filePath),
      )
      vi.spyOn(search, "upsertNonMdFile").mockImplementation(
        recordDeliveredPath(upsertNonMdFile, (filePath) => filePath),
      )
      vi.spyOn(search, "removeNote").mockImplementation(
        recordDeliveredPath(removeNote, (filePath) => filePath),
      )
      vi.spyOn(search, "removeNonMdFile").mockImplementation(
        recordDeliveredPath(removeNonMdFile, (filePath) => filePath),
      )

      const startup = watchVaultAndUpdateIndex(
        {
          vaultPath: testVault,
          search,
          watcherOptions: {
            stabilityThreshold: 100,
            pollInterval: 25,
            usePolling: REAL_WATCHERS_USE_POLLING,
          },
          bodyTagParser: inProcessBodyTagParser,
        },
        logger,
      )
      await modifiedReadReached.promise
      await deletedNoteRead.promise
      await writeFile(modifiedPath, "newopal is longer than the old text\n")
      // Sync writes with equal access and modification times; the old
      // modification time shows the outcome does not depend on it changing.
      await utimes(modifiedPath, modifiedTimeTheUpdateSaw, modifiedTimeTheUpdateSaw)
      await unlink(deletedPath)
      await unlink(deletedTextPath)
      await writeFile(join(testVault, "created.md"), "newjade\n")
      await vi.waitFor(
        () => {
          expect([...deliveredPaths].toSorted()).toEqual([
            "created.md",
            "deleted.md",
            "deleted.txt",
            "modified.md",
          ])
        },
        { timeout: 8000 },
      )
      releaseModifiedRead.resolve(undefined)
      await startup

      const pathsFor = (query: string) => {
        return search.fullTextSearch({ query }, logger).map((hit) => hit.path)
      }
      expect(pathsFor("newopal")).toEqual(["modified.md"])
      expect(pathsFor("oldtext")).toEqual([])
      expect(pathsFor("newjade")).toEqual(["created.md"])
      expect(pathsFor("ghostquartz")).toEqual([])
      expect(
        database.prepare("SELECT source FROM links WHERE source = 'deleted.md'").all(),
      ).toEqual([])
      expect(database.prepare("SELECT path FROM non_md_files").all()).toEqual([])
      expect(database.prepare("SELECT path FROM file_content").all()).toEqual([])
      expect(infoSpy).toHaveBeenCalledWith("applied the changes held during startup indexing", {
        heldPaths: 4,
      })
    },
  )
})

describe("file watcher — chokidar watch options", () => {
  registerSharedVaultHooks()

  it("rejects a missing server folder policy before creating a watcher", async () => {
    installIdleChokidar()
    vi.mocked(watch).mockClear()
    const update = vi.spyOn(index, "updateFromVault")
    onTestFinished(() => update.mockRestore())
    const paramsWithoutPolicy = {
      vaultPath: vault,
      search: index,
      bodyTagParser: inProcessBodyTagParser,
      pdfExtractor: unusedPdfExtractor,
      maxFileBytes: 10_485_760,
    }

    const startup = Reflect.apply(startVaultWatcher, undefined, [paramsWithoutPolicy, logger])

    await expect(startup).rejects.toThrow(TypeError)
    await expect(startup).rejects.toThrow(new TypeError("leadsToServerFolder must be a function"))
    expect(watch).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })

  /** Starts the watcher with the given FileWatcherOptions, with chokidar.watch
   *  stubbed for this one test (see installIdleChokidar). */
  const startWatcherWithStubbedChokidar = async (
    watcherOptions?: WatcherOptions,
  ): Promise<void> => {
    installIdleChokidar()
    await startWatcherWithStubbedUpdate({ vaultPath: "/vault", search: index }, watcherOptions)
  }

  // The options every watcher passes chokidar. The whole object is asserted,
  // so an interval key passed without polling fails the match.
  const sharedChokidarOptions = {
    ignored: expect.any(Function),
    persistent: true,
    ignoreInitial: true,
  }
  const defaultWriteFinish = { stabilityThreshold: 2000, pollInterval: 100 }

  it("defaults to native events (usePolling false) with no interval when unset", async () => {
    await startWatcherWithStubbedChokidar()

    expect(vi.mocked(watch)).toHaveBeenCalledExactlyOnceWith("/vault", {
      ...sharedChokidarOptions,
      usePolling: false,
      awaitWriteFinish: defaultWriteFinish,
    })
  })

  it("omits interval when usePolling is false", async () => {
    await startWatcherWithStubbedChokidar({ usePolling: false })

    expect(vi.mocked(watch)).toHaveBeenCalledExactlyOnceWith("/vault", {
      ...sharedChokidarOptions,
      usePolling: false,
      awaitWriteFinish: defaultWriteFinish,
    })
  })

  it("passes interval (300ms) only when usePolling is true", async () => {
    await startWatcherWithStubbedChokidar({ usePolling: true })

    expect(vi.mocked(watch)).toHaveBeenCalledExactlyOnceWith("/vault", {
      ...sharedChokidarOptions,
      usePolling: true,
      interval: 300,
      awaitWriteFinish: defaultWriteFinish,
    })
  })

  it("defaults awaitWriteFinish to 2000ms stability and 100ms poll interval", async () => {
    await startWatcherWithStubbedChokidar()

    expect(vi.mocked(watch)).toHaveBeenCalledExactlyOnceWith("/vault", {
      ...sharedChokidarOptions,
      usePolling: false,
      awaitWriteFinish: { stabilityThreshold: 2000, pollInterval: 100 },
    })
  })
})

// The chokidar race the rescan closes (a file landing between the
// new-directory scan and its watch registration) can't be forced from the
// outside, so these tests drive the reconciliation directly: an idle watcher
// emits addDir when a test asks, reports test-controlled tracking through
// getWatched(), and records add() calls — against a real temp vault and index.
describe("file watcher — new-directory rescan", () => {
  registerSharedVaultHooks()

  const RESCAN_TEST_OPTIONS = {
    stabilityThreshold: 200,
    pollInterval: 50,
    newDirectoryRescanDelay: 50,
  }

  type RescanFakeWatcher = {
    fireAddDir: (dirPath: string) => void
    addedPaths: string[]
  }

  /** Stubs chokidar.watch with an idle watcher (see installIdleChokidar) whose
   *  getWatched() reports `watchedChildren` and whose add() only records. */
  const installFakeChokidar = (watchedChildren: Record<string, string[]>): RescanFakeWatcher => {
    const addedPaths: string[] = []
    const watcher = installIdleChokidar()
    vi.spyOn(watcher, "getWatched").mockReturnValue(watchedChildren)
    vi.spyOn(watcher, "add").mockImplementation((paths) => {
      addedPaths.push(...[paths].flat())
      return watcher
    })

    const fireAddDir = (dirPath: string): void => {
      const addDirHandled = watcher.emit("addDir", dirPath)

      if (!addDirHandled) throw new Error("addDir handler was not registered")
    }
    return { fireAddDir, addedPaths }
  }

  /** Starts the file watcher against a fake chokidar (see installFakeChokidar). */
  const startWatcherWithFakeChokidar = async (
    watchedChildren: Record<string, string[]>,
    watcherOptions: WatcherOptions,
  ): Promise<RescanFakeWatcher> => {
    const fakeChokidar = installFakeChokidar(watchedChildren)
    await startWatcherWithStubbedUpdate({ vaultPath: vault, search: index }, watcherOptions)
    return fakeChokidar
  }

  /** Backdates a file's mtime (10 minutes) so the rescan's "still being
   *  written" guard sees it as settled. */
  const backdateMtime = async (filePath: string): Promise<void> => {
    const backdated = new Date(Date.now() - 600_000)
    await utimes(filePath, backdated, backdated)
  }

  it("indexes a file on disk that chokidar does not track", { timeout: 15000 }, async () => {
    const newDirectory = join(vault, "new-folder")
    await mkdir(newDirectory)
    const missedPath = join(newDirectory, "missed.md")
    await writeFile(missedPath, "missed by the scan\n", "utf8")
    await backdateMtime(missedPath)

    const { fireAddDir, addedPaths } = await startWatcherWithFakeChokidar({}, RESCAN_TEST_OPTIONS)
    fireAddDir(newDirectory)

    await waitFor(() => index.fullTextSearch({ query: "missed" }, logger).length > 0)
    const results = index.fullTextSearch({ query: "missed" }, logger)
    expect(results.map((result) => result.path)).toEqual(["new-folder/missed.md"])
    // The file must also be registered with chokidar — indexed but
    // untracked, its later deletion would emit no unlink (ghost entry).
    expect(addedPaths).toEqual([missedPath])
  })

  it("holds a rescan's indexing until the startup update returns", { timeout: 15000 }, async () => {
    const newDirectory = join(vault, "new-folder")
    await mkdir(newDirectory)
    const missedPath = join(newDirectory, "missed.md")
    await writeFile(missedPath, "missed during startup\n", "utf8")
    await backdateMtime(missedPath)
    const updateGate = Promise.withResolvers<undefined>()
    vi.spyOn(index, "updateFromVault").mockImplementation(async () => {
      await updateGate.promise
      return {
        count: 0,
        embedding: Promise.resolve(NOTHING_EMBEDDED),
        bodyTags: Promise.resolve(),
        pdfPass: Promise.resolve(),
        rereadStoredFiles: () => Promise.resolve(),
      }
    })
    // Resolves when the rescan reaches the missed file, whether it holds the
    // change (the intended path) or indexes it at once (a broken hold), so the
    // state assertion below decides which happened.
    const missedFileReached = Promise.withResolvers<undefined>()
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation((message, fields) => {
      const isMissedFileHeld =
        message === "held a change until startup indexing ends" &&
        fields?.path === "new-folder/missed.md"

      if (isMissedFileHeld) missedFileReached.resolve(undefined)
    })
    const realUpsertNote = index.upsertNote
    vi.spyOn(index, "upsertNote").mockImplementation((params, requestLogger) => {
      missedFileReached.resolve(undefined)
      return realUpsertNote(params, requestLogger)
    })
    const infoSpy = vi.spyOn(logger, "info")
    onTestFinished(() => {
      debugSpy.mockRestore()
      infoSpy.mockRestore()
    })
    const { fireAddDir } = installFakeChokidar({})
    const startup = watchVaultAndUpdateIndex(
      {
        vaultPath: vault,
        search: index,
        watcherOptions: RESCAN_TEST_OPTIONS,
        bodyTagParser: inProcessBodyTagParser,
      },
      logger,
    )
    await vi.waitFor(() => {
      expect(index.updateFromVault).toHaveBeenCalledTimes(1)
    })

    fireAddDir(newDirectory)
    await missedFileReached.promise

    expect(index.fullTextSearch({ query: "missed" }, logger)).toEqual([])
    updateGate.resolve(undefined)
    await startup
    expect(index.fullTextSearch({ query: "missed" }, logger).map((hit) => hit.path)).toEqual([
      "new-folder/missed.md",
    ])
    expect(infoSpy).toHaveBeenCalledWith("applied the changes held during startup indexing", {
      heldPaths: 1,
    })
  })

  it(
    "indexes every missed note's keywords while an earlier note's embedding is still running",
    { timeout: 15000 },
    async () => {
      const newDirectory = join(vault, "new-folder")
      await mkdir(newDirectory)
      for (const missedNote of [
        { name: "first.md", text: "first missedalpha note\n" },
        { name: "second.md", text: "second missedbeta note\n" },
      ]) {
        const missedPath = join(newDirectory, missedNote.name)
        await writeFile(missedPath, missedNote.text, "utf8")
        await backdateMtime(missedPath)
      }
      const heldEmbedding = Promise.withResolvers<undefined>()
      const embedNoteSpy = vi
        .spyOn(index, "embedNote")
        .mockImplementationOnce(async () => heldEmbedding.promise)
      onTestFinished(() => heldEmbedding.resolve(undefined))

      const { fireAddDir } = await startWatcherWithFakeChokidar({}, RESCAN_TEST_OPTIONS)
      fireAddDir(newDirectory)

      await waitFor(() => index.fullTextSearch({ query: "missedbeta" }, logger).length > 0)
      expect(index.fullTextSearch({ query: "missedalpha" }, logger).map((hit) => hit.path)).toEqual(
        ["new-folder/first.md"],
      )
      expect(index.fullTextSearch({ query: "missedbeta" }, logger).map((hit) => hit.path)).toEqual([
        "new-folder/second.md",
      ])
      expect(embedNoteSpy).toHaveBeenCalledTimes(2)
    },
  )

  it("does not re-index a file chokidar already tracks", { timeout: 15000 }, async () => {
    const newDirectory = join(vault, "new-folder")
    await mkdir(newDirectory)
    const trackedPath = join(newDirectory, "tracked.md")
    const missedPath = join(newDirectory, "missed.md")
    await writeFile(trackedPath, "already tracked note\n", "utf8")
    await writeFile(missedPath, "missed sibling note #found\n", "utf8")
    await backdateMtime(trackedPath)
    await backdateMtime(missedPath)

    const upsertNoteSpy = vi.spyOn(index, "upsertNote")
    const { fireAddDir, addedPaths } = await startWatcherWithFakeChokidar(
      { [resolve(newDirectory)]: ["tracked.md"] },
      RESCAN_TEST_OPTIONS,
    )
    fireAddDir(newDirectory)

    // The untracked sibling getting indexed proves the rescan ran — the
    // tracked file being skipped can't be a silent no-op.
    await waitFor(() => index.fullTextSearch({ query: "sibling" }, logger).length > 0)
    expect(upsertNoteSpy).toHaveBeenCalledExactlyOnceWith(
      {
        filePath: "new-folder/missed.md",
        rawContent: "missed sibling note #found\n",
        fileStat: { mtimeMs: expect.any(Number), size: 27 },
        bodyTags: ["found"],
      },
      logger,
    )
    // Only the missed file is registered — the tracked one is not re-added.
    expect(addedPaths).toEqual([missedPath])
  })

  it(
    "skips an untracked file modified within the stability window",
    { timeout: 15000 },
    async () => {
      const newDirectory = join(vault, "new-folder")
      await mkdir(newDirectory)
      const settledPath = join(newDirectory, "settled.md")
      const freshPath = join(newDirectory, "fresh.md")
      await writeFile(settledPath, "settled note\n", "utf8")
      await writeFile(freshPath, "fresh note\n", "utf8")
      // settled.md is backdated; fresh.md keeps its just-written mtime, which
      // a 60s stability threshold treats as still being written.
      await backdateMtime(settledPath)

      const { fireAddDir, addedPaths } = await startWatcherWithFakeChokidar(
        {},
        { ...RESCAN_TEST_OPTIONS, stabilityThreshold: 60_000 },
      )
      fireAddDir(newDirectory)

      // The settled sibling proves the rescan ran; the fresh file is skipped
      // at rescan time (its 60s retry timer never fires within this test).
      await waitFor(() => index.fullTextSearch({ query: "settled" }, logger).length > 0)
      const freshResults = index.fullTextSearch({ query: "fresh" }, logger)
      expect(freshResults).toEqual([])
      // Skipping must not register the fresh file yet — only the settled file
      // is handed to watcher.add() during the rescan pass.
      expect(addedPaths).toEqual([settledPath])
    },
  )

  it("registers a missed subdirectory and indexes its contents", { timeout: 15000 }, async () => {
    const newDirectory = join(vault, "new-folder")
    const missedSubdirectory = join(newDirectory, "missed-subdir")
    await mkdir(missedSubdirectory, { recursive: true })
    const nestedPath = join(missedSubdirectory, "nested.md")
    await writeFile(nestedPath, "nested in a missed subdir\n", "utf8")
    await backdateMtime(nestedPath)

    const { fireAddDir, addedPaths } = await startWatcherWithFakeChokidar({}, RESCAN_TEST_OPTIONS)
    fireAddDir(newDirectory)

    await waitFor(() => index.fullTextSearch({ query: "nested" }, logger).length > 0)
    const results = index.fullTextSearch({ query: "nested" }, logger)
    expect(results.map((result) => result.path)).toEqual(["new-folder/missed-subdir/nested.md"])
    // The subdirectory and the missed file are both handed back to chokidar
    // so they gain watches and future events (unlink included) fire.
    expect(addedPaths).toEqual([missedSubdirectory, nestedPath])
  })

  it("ignores dot-directories during the rescan", { timeout: 15000 }, async () => {
    const newDirectory = join(vault, "new-folder")
    const hiddenDirectory = join(newDirectory, ".trash")
    await mkdir(hiddenDirectory, { recursive: true })
    const hiddenPath = join(hiddenDirectory, "hidden.md")
    const visiblePath = join(newDirectory, "visible.md")
    await writeFile(hiddenPath, "hidden rescan note\n", "utf8")
    await writeFile(visiblePath, "visible rescan note\n", "utf8")
    await backdateMtime(hiddenPath)
    await backdateMtime(visiblePath)

    const { fireAddDir, addedPaths } = await startWatcherWithFakeChokidar({}, RESCAN_TEST_OPTIONS)
    fireAddDir(newDirectory)

    await waitFor(() => index.fullTextSearch({ query: "visible" }, logger).length > 0)
    const hiddenResults = index.fullTextSearch({ query: "hidden" }, logger)
    expect(hiddenResults).toEqual([])
    // The dot-directory must not be registered with chokidar — only the
    // visible missed file is.
    expect(addedPaths).toEqual([visiblePath])
  })

  it("indexes settled files inside a missed symlinked directory", { timeout: 15000 }, async () => {
    // The recursive listing never enters a symlink, so a symlinked
    // directory's contents need their own reconciliation pass.
    const targetDirectory = join(vault, "target-dir")
    await mkdir(targetDirectory)
    const insidePath = join(targetDirectory, "inside.md")
    await writeFile(insidePath, "inside a symlinked folder\n", "utf8")
    await backdateMtime(insidePath)
    const newDirectory = join(vault, "new-folder")
    await mkdir(newDirectory)
    const linkedDirectory = join(newDirectory, "linked-dir")
    await symlink(targetDirectory, linkedDirectory)

    const { fireAddDir, addedPaths } = await startWatcherWithFakeChokidar({}, RESCAN_TEST_OPTIONS)
    fireAddDir(newDirectory)

    await waitFor(() => index.fullTextSearch({ query: "symlinked" }, logger).length > 0)
    const results = index.fullTextSearch({ query: "symlinked" }, logger)
    // Indexed under the link path, matching chokidar's followSymlinks view.
    expect(results.map((result) => result.path)).toEqual(["new-folder/linked-dir/inside.md"])
    // The inner file registers during the recursion, then the link itself.
    expect(addedPaths).toEqual([join(linkedDirectory, "inside.md"), linkedDirectory])
  })

  it(
    "logs a missed note's failed embedding instead of leaving the rejection unhandled",
    { timeout: 15000 },
    async () => {
      const newDirectory = join(vault, "new-folder")
      await mkdir(newDirectory)
      const missedPath = join(newDirectory, "missed.md")
      await writeFile(missedPath, "missed failingzeta note\n", "utf8")
      await backdateMtime(missedPath)
      vi.spyOn(index, "embedNote").mockRejectedValueOnce(new Error("model unavailable"))
      const errorSpy = vi.spyOn(logger, "error")
      onTestFinished(() => errorSpy.mockRestore())

      const { fireAddDir } = await startWatcherWithFakeChokidar({}, RESCAN_TEST_OPTIONS)
      fireAddDir(newDirectory)

      await vi.waitFor(() => {
        expect(errorSpy).toHaveBeenCalledWith("failed to process file change", {
          path: "new-folder/missed.md",
          error: "[Error]: model unavailable",
        })
      })
      expect(index.fullTextSearch({ query: "failingzeta" }, logger).map((hit) => hit.path)).toEqual(
        ["new-folder/missed.md"],
      )
    },
  )

  it(
    "indexes a missed note after a symlinked directory while that directory's note is still embedding",
    { timeout: 15000 },
    async () => {
      const targetDirectory = join(vault, "target-dir")
      await mkdir(targetDirectory)
      const insidePath = join(targetDirectory, "inside.md")
      await writeFile(insidePath, "inside symlinkedgamma note\n", "utf8")
      await backdateMtime(insidePath)
      const newDirectory = join(vault, "new-folder")
      await mkdir(newDirectory)
      await symlink(targetDirectory, join(newDirectory, "linked-dir"))
      // The recursive listing reaches a subfolder's files after every
      // top-level entry, so this note comes after the symlinked directory.
      await mkdir(join(newDirectory, "sub"))
      const laterPath = join(newDirectory, "sub", "later.md")
      await writeFile(laterPath, "later missedepsilon note\n", "utf8")
      await backdateMtime(laterPath)
      const heldEmbedding = Promise.withResolvers<undefined>()
      const embedNoteSpy = vi
        .spyOn(index, "embedNote")
        .mockImplementationOnce(async () => heldEmbedding.promise)
      onTestFinished(() => heldEmbedding.resolve(undefined))

      const { fireAddDir } = await startWatcherWithFakeChokidar({}, RESCAN_TEST_OPTIONS)
      fireAddDir(newDirectory)

      await waitFor(() => index.fullTextSearch({ query: "missedepsilon" }, logger).length > 0)
      expect(
        index.fullTextSearch({ query: "missedepsilon" }, logger).map((hit) => hit.path),
      ).toEqual(["new-folder/sub/later.md"])
      expect(embedNoteSpy).toHaveBeenNthCalledWith(
        1,
        {
          notePath: "new-folder/linked-dir/inside.md",
          sourceVersion: expect.any(Symbol),
        },
        logger,
      )
      expect(embedNoteSpy).toHaveBeenCalledTimes(2)
    },
  )

  it(
    "retries and indexes a still-being-written file inside a missed symlinked directory",
    { timeout: 15000 },
    async () => {
      // A file mid-write inside a directory chokidar never watched gets no
      // replay event once watcher.add() registers the directory silently —
      // the rescan must retry after the write settles instead of skipping
      // it forever.
      const targetDirectory = join(vault, "target-dir")
      await mkdir(targetDirectory)
      const insidePath = join(targetDirectory, "inside.md")
      await writeFile(insidePath, "inside a symlinked folder\n", "utf8")
      const newDirectory = join(vault, "new-folder")
      await mkdir(newDirectory)
      const linkedDirectory = join(newDirectory, "linked-dir")
      await symlink(targetDirectory, linkedDirectory)

      const { fireAddDir, addedPaths } = await startWatcherWithFakeChokidar(
        {},
        // 1s stability window: the fresh mtime is inside it when the rescan
        // fires (~50ms), forcing the retry path; the retry lands ~1s later.
        { ...RESCAN_TEST_OPTIONS, stabilityThreshold: 1000 },
      )
      // Re-touch right before the addDir so a slow test runner can't let the
      // file settle before the rescan fires — the retry must be the only path.
      const now = new Date()
      await utimes(insidePath, now, now)
      fireAddDir(newDirectory)

      await waitFor(() => index.fullTextSearch({ query: "symlinked" }, logger).length > 0)
      const results = index.fullTextSearch({ query: "symlinked" }, logger)
      expect(results.map((result) => result.path)).toEqual(["new-folder/linked-dir/inside.md"])
      // Registration order proves the retry ran: the symlinked directory
      // registered during the rescan; the file only after its retry settled.
      expect(addedPaths).toEqual([linkedDirectory, join(linkedDirectory, "inside.md")])
    },
  )

  it(
    "indexes a cycling symlinked directory's sibling exactly once",
    { timeout: 15000 },
    async () => {
      // A symlink pointing back at its own ancestor must not recurse — without
      // the realpath cycle guard the rescan would descend loop/loop/loop/…,
      // indexing ghost duplicates under each cycle path until ELOOP.
      const newDirectory = join(vault, "new-folder")
      await mkdir(newDirectory)
      const settledPath = join(newDirectory, "settled.md")
      await writeFile(settledPath, "settled beside a cycle\n", "utf8")
      await backdateMtime(settledPath)
      const loopLink = join(newDirectory, "loop")
      await symlink(newDirectory, loopLink)

      const upsertNoteSpy = vi.spyOn(index, "upsertNote")
      const { fireAddDir, addedPaths } = await startWatcherWithFakeChokidar({}, RESCAN_TEST_OPTIONS)
      fireAddDir(newDirectory)

      await waitFor(() => upsertNoteSpy.mock.calls.length > 0)
      // Give a (broken) unbounded recursion time to produce extra upserts
      // before asserting the exact count.
      await new Promise((finished) => setTimeout(finished, 300))
      expect(upsertNoteSpy).toHaveBeenCalledExactlyOnceWith(
        {
          filePath: "new-folder/settled.md",
          rawContent: "settled beside a cycle\n",
          fileStat: { mtimeMs: expect.any(Number), size: 23 },
          bodyTags: [],
        },
        logger,
      )
      // readdir order isn't guaranteed, so compare sorted ("loop" < "settled.md").
      expect([...addedPaths].toSorted()).toEqual([loopLink, settledPath])
    },
  )

  it("skips a broken symlink and still indexes its sibling", { timeout: 15000 }, async () => {
    const newDirectory = join(vault, "new-folder")
    await mkdir(newDirectory)
    const settledPath = join(newDirectory, "settled.md")
    await writeFile(settledPath, "settled beside a broken link\n", "utf8")
    await backdateMtime(settledPath)
    // A dangling .md symlink: readdir lists it, stat() throws ENOENT — the
    // rescan must swallow that and keep processing the rest of the listing.
    const danglingLink = join(newDirectory, "dangling.md")
    await symlink(join(newDirectory, "no-such-target.md"), danglingLink)

    const upsertNoteSpy = vi.spyOn(index, "upsertNote")
    // logger is module-shared — restore so the spy doesn't leak across tests.
    const debugSpy = vi.spyOn(logger, "debug")
    onTestFinished(() => debugSpy.mockRestore())
    const { fireAddDir, addedPaths } = await startWatcherWithFakeChokidar({}, RESCAN_TEST_OPTIONS)
    fireAddDir(newDirectory)

    await waitFor(() => index.fullTextSearch({ query: "settled" }, logger).length > 0)
    // The skip log proves the broken link was actually encountered and
    // swallowed — not merely absent from the listing.
    expect(debugSpy).toHaveBeenCalledWith("rescan skipped unreadable entry", {
      path: "new-folder/dangling.md",
      error: `[Error]: ENOENT: no such file or directory, stat '${danglingLink}'`,
    })
    expect(upsertNoteSpy).toHaveBeenCalledExactlyOnceWith(
      {
        filePath: "new-folder/settled.md",
        rawContent: "settled beside a broken link\n",
        fileStat: { mtimeMs: expect.any(Number), size: 29 },
        bodyTags: [],
      },
      logger,
    )
    expect(addedPaths).toEqual([settledPath])
  })

  it("defaults the rescan delay to twice the stability threshold", { timeout: 15000 }, async () => {
    const newDirectory = join(vault, "new-folder")
    await mkdir(newDirectory)
    const missedPath = join(newDirectory, "missed.md")
    await writeFile(missedPath, "missed by the scan\n", "utf8")
    await backdateMtime(missedPath)

    // Fake only setTimeout: queueMicrotask (the fake watcher's "ready") and
    // Date (waitFor's deadline, the mtime guard) must stay real.
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    onTestFinished(() => {
      vi.useRealTimers()
    })

    // readDescendantEntriesOrNull is the rescan's synchronous first call — it registers
    // the moment the timer fires, unlike upsertNote, which sits behind real
    // filesystem I/O that fake-timer advancement doesn't wait for.
    const readdirSpy = vi.mocked(readDescendantEntriesOrNull)
    readdirSpy.mockClear()
    const { fireAddDir } = await startWatcherWithFakeChokidar(
      {},
      // No newDirectoryRescanDelay — expected default: 2 × 200ms = 400ms.
      { stabilityThreshold: 200, pollInterval: 50 },
    )
    fireAddDir(newDirectory)

    // One tick short of 2 × stabilityThreshold the rescan must not have
    // fired. The post-400ms half below proves the machinery is live, so
    // this half can't pass vacuously.
    await vi.advanceTimersByTimeAsync(399)
    expect(readdirSpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(readdirSpy).toHaveBeenCalledWith(newDirectory)

    // The timer has fired; hand the event loop back to real timers so the
    // rescan's real-fs work (and waitFor's polling) can proceed, proving
    // the delayed rescan carries through to indexing.
    vi.useRealTimers()
    await waitFor(() => index.fullTextSearch({ query: "missed" }, logger).length > 0)
  })

  it(
    "skips the rescan when the directory was deleted before it fires",
    { timeout: 15000 },
    async () => {
      const upsertNoteSpy = vi.spyOn(index, "upsertNote")
      // logger is module-shared — restore so spies don't leak across tests.
      const debugSpy = vi.spyOn(logger, "debug")
      const errorSpy = vi.spyOn(logger, "error")
      onTestFinished(() => {
        debugSpy.mockRestore()
        errorSpy.mockRestore()
      })
      const { fireAddDir } = await startWatcherWithFakeChokidar({}, RESCAN_TEST_OPTIONS)
      fireAddDir(join(vault, "never-created"))

      // The vanished-dir debug log is the side effect unique to the graceful
      // early-return — "no upserts" alone would also pass if the timer never
      // fired, or if the rescan crashed into the error handler instead.
      await waitFor(() =>
        debugSpy.mock.calls.some(([message]) => message === "rescan skipped, directory vanished"),
      )
      expect(debugSpy).toHaveBeenCalledWith("rescan skipped, directory vanished", {
        path: "never-created",
      })
      expect(upsertNoteSpy).not.toHaveBeenCalled()
      expect(errorSpy).not.toHaveBeenCalledWith("failed to rescan new directory", expect.anything())
    },
  )

  it(
    "logs the vanish at debug when the directory disappears after its listing",
    { timeout: 15000 },
    async () => {
      // Forces the narrower race: the listing succeeds (mocked) but the
      // directory is gone by the realpath call. That's the same benign
      // vanish as an ENOENT listing — it must not surface as an error.
      const readdirSpy = vi.mocked(readDescendantEntriesOrNull)
      readdirSpy.mockResolvedValueOnce([])
      // logger is module-shared — restore so spies don't leak across tests.
      const debugSpy = vi.spyOn(logger, "debug")
      const errorSpy = vi.spyOn(logger, "error")
      onTestFinished(() => {
        debugSpy.mockRestore()
        errorSpy.mockRestore()
      })
      const { fireAddDir } = await startWatcherWithFakeChokidar({}, RESCAN_TEST_OPTIONS)
      fireAddDir(join(vault, "vanished-mid-rescan"))

      // The mocked listing skips the null branch, so this debug log can only
      // come from the realpath vanish handling.
      await waitFor(() =>
        debugSpy.mock.calls.some(([message]) => message === "rescan skipped, directory vanished"),
      )
      expect(debugSpy).toHaveBeenCalledWith("rescan skipped, directory vanished", {
        path: "vanished-mid-rescan",
      })
      expect(errorSpy).not.toHaveBeenCalledWith("failed to rescan new directory", expect.anything())
    },
  )

  it(
    "indexes a file whose mtime is in the future instead of skipping it forever",
    { timeout: 15000 },
    async () => {
      // Clock skew across a Docker bind mount can stamp files with future
      // mtimes. A negative file age must count as settled — treating it as
      // "still being written" would skip the note on every pass.
      const newDirectory = join(vault, "new-folder")
      await mkdir(newDirectory)
      const skewedPath = join(newDirectory, "skewed.md")
      await writeFile(skewedPath, "future mtime clock skew\n", "utf8")
      const futureDate = new Date(Date.now() + 3_600_000)
      await utimes(skewedPath, futureDate, futureDate)

      const { fireAddDir, addedPaths } = await startWatcherWithFakeChokidar({}, RESCAN_TEST_OPTIONS)
      fireAddDir(newDirectory)

      await waitFor(() => index.fullTextSearch({ query: "skew" }, logger).length > 0)
      const results = index.fullTextSearch({ query: "skew" }, logger)
      expect(results.map((result) => result.path)).toEqual(["new-folder/skewed.md"])
      expect(addedPaths).toEqual([skewedPath])
    },
  )
})
