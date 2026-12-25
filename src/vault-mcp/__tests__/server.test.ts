import { describe, it, expect, beforeEach, afterEach, vi, onTestFinished } from "vitest"
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import {
  bootstrapMemoryIfEnabled,
  createShutdownHandler,
  resolveDataPaths,
  startServer,
} from "../server.js"
import { createBodyTagParser } from "../search/body-tag-parser.js"
import { createPdfExtractor } from "../vault-operations/pdf-extractor.js"
import { watchVaultAndBuildIndex } from "../search/file-watcher.js"
import { createSearchModels } from "../search/search-models.js"
import { createSearchRetrievalHost } from "../search/search-retrieval-host.js"
import { WORD_EMBEDDER } from "../search/__tests__/helpers/word-embedder.js"
import { loadConfig } from "../config.js"
import { logger } from "../../logger.js"

vi.mock("../search/body-tag-parser.js", { spy: true })
vi.mock("../vault-operations/pdf-extractor.js", { spy: true })
vi.mock("../search/file-watcher.js", { spy: true })
vi.mock("../search/search-models.js", { spy: true })
vi.mock("../search/search-retrieval-host.js", { spy: true })

describe("startServer", () => {
  const stubStartupEnvironment = async (): Promise<string> => {
    const vaultPath = await mkdtemp(join(tmpdir(), "server-startup-"))
    onTestFinished(async () => {
      vi.unstubAllEnvs()
      vi.restoreAllMocks()
      await rm(vaultPath, { recursive: true, force: true })
    })
    vi.stubEnv("VAULT_PATH", vaultPath)
    vi.stubEnv("MCP_AUTH_TOKEN", "test-startup-token")
    vi.stubEnv("PUBLIC_URL", "http://localhost:8000")
    vi.stubEnv("INDEX_DB_PATH", join(vaultPath, "search.db"))
    vi.stubEnv("EMBEDDING_ENABLED", "false")
    vi.stubEnv("MEMORY_ENABLED", "false")
    return vaultPath
  }

  it("installs the SIGTERM handler before the index rebuild, and a SIGTERM then closes the child and exits 0", async () => {
    await stubStartupEnvironment()
    const pdfClose = vi.fn(async () => undefined)
    const parserClose = vi.fn(async () => undefined)
    vi.mocked(createPdfExtractor).mockReturnValue({
      close: pdfClose,
      extractForIndex: vi.fn(),
      readText: vi.fn(),
      renderPages: vi.fn(),
      fitImage: vi.fn(),
      startIndexing: vi.fn(),
    })
    vi.mocked(createBodyTagParser).mockReturnValue({ close: parserClose, parse: vi.fn() })
    // The rebuild never finishes, so the signal arrives before any HTTP server exists.
    vi.mocked(watchVaultAndBuildIndex).mockReturnValue(new Promise(() => undefined))
    const sigtermHandler = Promise.withResolvers<() => void>()
    const onceSpy = vi.spyOn(process, "once").mockImplementation((event, handler) => {
      if (event === "SIGTERM") sigtermHandler.resolve(() => handler())
      return process
    })
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never)
    vi.spyOn(logger, "info").mockImplementation(() => {})

    void startServer()
    await vi.waitFor(() => expect(watchVaultAndBuildIndex).toHaveBeenCalledTimes(1))

    expect(onceSpy).toHaveBeenCalledExactlyOnceWith("SIGTERM", expect.any(Function))
    expect(onceSpy).toHaveBeenCalledBefore(vi.mocked(watchVaultAndBuildIndex))
    const handleSigterm = await sigtermHandler.promise
    // The handler arms a 10 s force-exit timer that a live process never reaches; here the
    // real process.exit comes back after the test, so the timer is dropped with the fake clock.
    vi.useFakeTimers()
    onTestFinished(() => {
      vi.clearAllTimers()
      vi.useRealTimers()
    })
    handleSigterm()
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledExactlyOnceWith(0))
    expect(pdfClose).toHaveBeenCalledExactlyOnceWith()
    expect(parserClose).toHaveBeenCalledExactlyOnceWith()
  })

  it("rethrows the startup error after logging every failed cleanup with its cause", async () => {
    await stubStartupEnvironment()
    const startupError = new Error("controlled startup failure")
    const pdfClose = vi.fn(async () => {
      throw new Error("PDF close failed", { cause: new Error("PDF termination failed") })
    })
    const parserClose = vi.fn(async () => {
      throw new Error("parser close failed", { cause: new Error("worker termination failed") })
    })
    const searchHostClose = vi.fn(async () => {
      throw new Error("search host close failed", { cause: new Error("search worker is stuck") })
    })
    vi.mocked(createPdfExtractor).mockReturnValue({
      close: pdfClose,
      extractForIndex: vi.fn(),
      readText: vi.fn(),
      renderPages: vi.fn(),
      fitImage: vi.fn(),
      startIndexing: vi.fn(),
    })
    vi.mocked(createBodyTagParser).mockReturnValue({ close: parserClose, parse: vi.fn() })
    vi.mocked(createSearchRetrievalHost).mockReturnValue({
      close: searchHostClose,
      retrieve: vi.fn(),
    })
    vi.mocked(watchVaultAndBuildIndex).mockRejectedValue(startupError)
    vi.spyOn(process, "once").mockReturnValue(process)
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})

    await expect(startServer()).rejects.toBe(startupError)

    expect(watchVaultAndBuildIndex).toHaveBeenCalledTimes(1)
    expect(pdfClose).toHaveBeenCalledExactlyOnceWith()
    expect(parserClose).toHaveBeenCalledExactlyOnceWith()
    expect(searchHostClose).toHaveBeenCalledExactlyOnceWith()
    expect(errorSpy).toHaveBeenCalledTimes(3)
    expect(errorSpy).toHaveBeenNthCalledWith(1, "startup cleanup failed", {
      error: "[Error]: PDF close failed",
      cause: "[Error]: PDF termination failed",
    })
    expect(errorSpy).toHaveBeenNthCalledWith(2, "startup cleanup failed", {
      error: "[Error]: parser close failed",
      cause: "[Error]: worker termination failed",
    })
    expect(errorSpy).toHaveBeenNthCalledWith(3, "startup cleanup failed", {
      error: "[Error]: search host close failed",
      cause: "[Error]: search worker is stuck",
    })
  })

  it.each([
    {
      label: "file tools and an embedding model",
      fileToolsSetting: "true",
      searchModels: { embedder: WORD_EMBEDDER, reranker: undefined },
      expectedSettings: { fileToolsEnabled: true, embeddingEnabled: true },
    },
    {
      label: "neither file tools nor an embedding model",
      fileToolsSetting: "false",
      searchModels: { embedder: undefined, reranker: undefined },
      expectedSettings: { fileToolsEnabled: false, embeddingEnabled: false },
    },
  ])(
    "gives the search worker the index's own settings, with $label",
    async ({ fileToolsSetting, searchModels, expectedSettings }) => {
      const vaultPath = await stubStartupEnvironment()
      vi.stubEnv("FILE_TOOLS_ENABLED", fileToolsSetting)
      vi.mocked(createSearchModels).mockResolvedValue(searchModels)
      const stopStartup = new Error("controlled stop")
      vi.mocked(watchVaultAndBuildIndex).mockRejectedValue(stopStartup)
      vi.spyOn(process, "once").mockReturnValue(process)

      await expect(startServer()).rejects.toBe(stopStartup)

      expect(createSearchRetrievalHost).toHaveBeenCalledExactlyOnceWith({
        indexDbPath: join(vaultPath, "search.db"),
        settings: expectedSettings,
      })
    },
  )

  describe("search model settings", () => {
    /** Starts the server with the given settings and stops it where it builds the search models. */
    const startUntilSearchModels = async (searchModelEnv: {
      EMBEDDING_MODEL: string
      EMBEDDING_DIMENSIONS: string
      EMBEDDING_QUERY_PREFIX: string
      EMBEDDING_PASSAGE_PREFIX: string
      RERANKER_MODEL: string
      RERANKER_DTYPE: string
    }) => {
      const vaultPath = await stubStartupEnvironment()
      for (const [name, value] of Object.entries(searchModelEnv)) vi.stubEnv(name, value)
      const stopStartup = new Error("controlled stop")
      vi.mocked(createSearchModels).mockRejectedValue(stopStartup)
      const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})

      await expect(startServer()).rejects.toBe(stopStartup)

      return { infoSpy, modelCacheDir: join(vaultPath, "models") }
    }

    it("builds the configured search models", async () => {
      const { modelCacheDir } = await startUntilSearchModels({
        EMBEDDING_MODEL: "example/other-model",
        EMBEDDING_DIMENSIONS: "256",
        EMBEDDING_QUERY_PREFIX: "query:",
        EMBEDDING_PASSAGE_PREFIX: "passage:",
        RERANKER_MODEL: "example/other-reranker",
        RERANKER_DTYPE: "fp32",
      })

      expect(createSearchModels).toHaveBeenCalledExactlyOnceWith(
        {
          embeddingEnabled: false,
          embedderSettings: {
            model: "example/other-model",
            dimensions: 256,
            queryPrefix: "query:",
            passagePrefix: "passage:",
          },
          rerankMode: "blended",
          rerankerSettings: { model: "example/other-reranker", dtype: "fp32" },
          modelCacheDir,
        },
        logger,
      )
    })

    it.each([
      {
        label: "its prefixes",
        prefixEnv: { EMBEDDING_QUERY_PREFIX: "query:", EMBEDDING_PASSAGE_PREFIX: "passage:" },
        loggedPrefixes: { embeddingQueryPrefix: "query:", embeddingPassagePrefix: "passage:" },
      },
      {
        label: "empty prefixes as none",
        prefixEnv: { EMBEDDING_QUERY_PREFIX: "", EMBEDDING_PASSAGE_PREFIX: "" },
        loggedPrefixes: { embeddingQueryPrefix: "none", embeddingPassagePrefix: "none" },
      },
    ])(
      "logs the configured models, the embedding model with $label",
      async ({ prefixEnv, loggedPrefixes }) => {
        const { infoSpy } = await startUntilSearchModels({
          EMBEDDING_MODEL: "example/other-model",
          EMBEDDING_DIMENSIONS: "256",
          ...prefixEnv,
          RERANKER_MODEL: "example/other-reranker",
          RERANKER_DTYPE: "fp32",
        })

        expect(infoSpy).toHaveBeenCalledExactlyOnceWith(
          "config loaded",
          // The "config loaded" line holds every feature's settings. This test checks only the
          // search models' settings.
          expect.objectContaining({
            embeddingModel: "example/other-model",
            embeddingDimensions: 256,
            ...loggedPrefixes,
            rerankerModel: "example/other-reranker",
            rerankerDtype: "fp32",
          }),
        )
      },
    )
  })

  describe("sharing settings", () => {
    // Fake fixtures, long enough to pass the length check.
    const OWNER_TOKEN = "owner".repeat(8)
    const ALICE_SECRET = "alice".repeat(8)
    const BOB_SECRET = "bob".repeat(12)

    /** Starts the server with the given settings and stops it where it builds the search models. */
    const startUntilSearchModels = async (sharingEnv: Record<string, string>) => {
      await stubStartupEnvironment()
      vi.stubEnv("MCP_AUTH_TOKEN", OWNER_TOKEN)
      for (const [name, value] of Object.entries(sharingEnv)) vi.stubEnv(name, value)
      const stopStartup = new Error("controlled stop")
      vi.mocked(createSearchModels).mockRejectedValue(stopStartup)
      const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})

      await expect(startServer()).rejects.toBe(stopStartup)

      return { infoSpy }
    }

    it("refuses to start when a member secret is MCP_AUTH_TOKEN", async () => {
      await stubStartupEnvironment()
      vi.stubEnv("MCP_AUTH_TOKEN", OWNER_TOKEN)
      vi.stubEnv("MEMBER_SECRETS", `alice:${OWNER_TOKEN}`)

      await expect(startServer()).rejects.toThrow(
        new Error('env-var: "MEMBER_SECRETS" entry "alice" has the same secret as MCP_AUTH_TOKEN'),
      )
      expect(createSearchModels).not.toHaveBeenCalled()
    })

    it("logs no member secrets and no author property when both are unset", async () => {
      const { infoSpy } = await startUntilSearchModels({})

      expect(infoSpy).toHaveBeenCalledExactlyOnceWith(
        "config loaded",
        // The line also logs every other feature's settings, which are not this test's concern.
        expect.objectContaining({ memberSecretCount: 0, authorProperty: undefined }),
      )
    })

    it("logs how many member secrets are listed and the author property, never a secret", async () => {
      const { infoSpy } = await startUntilSearchModels({
        MEMBER_SECRETS: `alice:${ALICE_SECRET},bob:${BOB_SECRET}`,
        AUTHOR_PROPERTY: "author",
      })

      expect(infoSpy).toHaveBeenCalledExactlyOnceWith(
        "config loaded",
        // The other settings on the line are not this test's concern.
        expect.objectContaining({ memberSecretCount: 2, authorProperty: "author" }),
      )
      const loggedText = JSON.stringify(infoSpy.mock.calls)
      expect([loggedText.includes(ALICE_SECRET), loggedText.includes(BOB_SECRET)]).toEqual([
        false,
        false,
      ])
    })
  })

  it("logs that upload links are on when UPLOAD_LINKS_ENABLED is true", async () => {
    await stubStartupEnvironment()
    vi.stubEnv("UPLOAD_LINKS_ENABLED", "true")
    const stopStartup = new Error("controlled stop")
    vi.mocked(createSearchModels).mockRejectedValue(stopStartup)
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})

    await expect(startServer()).rejects.toBe(stopStartup)

    expect(infoSpy).toHaveBeenCalledExactlyOnceWith(
      "config loaded",
      // The line also logs every other feature's settings, which are not this test's concern.
      expect.objectContaining({ uploadLinksEnabled: true }),
    )
  })

  it.each([
    {
      label: "the Sync direction, and read-only mode on, when Obsidian Sync only pulls",
      syncEnv: { OBSIDIAN_SYNC: "true", SYNC_MODE: "pull-only" },
      loggedSettings: { syncMode: "pull-only", readOnlyMode: true },
    },
    {
      label: "the Sync direction as none without Obsidian Sync",
      syncEnv: { OBSIDIAN_SYNC: "false", SYNC_MODE: "pull-only" },
      loggedSettings: { syncMode: "none", readOnlyMode: false },
    },
  ])("logs $label", async ({ syncEnv, loggedSettings }) => {
    await stubStartupEnvironment()
    for (const [name, value] of Object.entries(syncEnv)) vi.stubEnv(name, value)
    const stopStartup = new Error("controlled stop")
    vi.mocked(createSearchModels).mockRejectedValue(stopStartup)
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})

    await expect(startServer()).rejects.toBe(stopStartup)

    expect(infoSpy).toHaveBeenCalledExactlyOnceWith(
      "config loaded",
      // The line also logs every other feature's settings, which are not this test's concern.
      expect.objectContaining(loggedSettings),
    )
  })

  describe("vault folder", () => {
    it("refuses a VAULT_PATH that does not exist, and creates nothing there", async () => {
      const parentFolder = await stubStartupEnvironment()
      const movedVaultPath = join(parentFolder, "moved-vault")
      vi.stubEnv("VAULT_PATH", movedVaultPath)
      // With memory on, the templates' mkdir would create the folder if the check let startup run.
      vi.stubEnv("MEMORY_ENABLED", "true")

      await expect(startServer()).rejects.toThrow(
        new Error(
          `VAULT_PATH must name an existing folder, but ${movedVaultPath} does not exist. In Docker, mount your vault folder at that path.`,
        ),
      )
      expect(createSearchModels).not.toHaveBeenCalled()
      expect(await readdir(parentFolder)).toEqual([])
    })

    it("refuses a VAULT_PATH that names a file", async () => {
      const parentFolder = await stubStartupEnvironment()
      const notePath = join(parentFolder, "Note.md")
      await writeFile(notePath, "# Note\n")
      vi.stubEnv("VAULT_PATH", notePath)

      await expect(startServer()).rejects.toThrow(
        new Error(`VAULT_PATH must name an existing folder, but ${notePath} is a file.`),
      )
      expect(createSearchModels).not.toHaveBeenCalled()
    })

    it("starts with an empty vault folder, as a new vault or a first sync has", async () => {
      await stubStartupEnvironment()
      const stopStartup = new Error("controlled stop")
      vi.mocked(createSearchModels).mockRejectedValue(stopStartup)
      vi.spyOn(logger, "info").mockImplementation(() => {})

      await expect(startServer()).rejects.toBe(stopStartup)
      expect(createSearchModels).toHaveBeenCalledOnce()
    })
  })
})

describe("createShutdownHandler", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(logger, "info").mockImplementation(() => {})
    vi.spyOn(logger, "warn").mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const createClosingResource = () => ({ close: vi.fn(async () => undefined) })

  it("closes extraction and the server, and exits 0 once both finish", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never)
    onTestFinished(() => exitSpy.mockRestore())
    // close() that immediately invokes its callback = drain completes at once.
    const close = vi.fn((callback: () => void) => callback())
    const bodyTagParser = createClosingResource()
    const extractionClosed = Promise.withResolvers<undefined>()
    onTestFinished(() => extractionClosed.resolve(undefined))
    const pdfExtractor = { close: vi.fn(() => extractionClosed.promise) }

    try {
      createShutdownHandler({
        httpServer: { close },
        bodyTagParser,
        pdfExtractor,
        searchRetrievalHost: createClosingResource(),
      })()
      expect(pdfExtractor.close).toHaveBeenCalledExactlyOnceWith()
      expect(pdfExtractor.close).toHaveBeenCalledBefore(close)
      expect(bodyTagParser.close).toHaveBeenCalledOnce()
      expect(bodyTagParser.close).toHaveBeenCalledBefore(close)
      expect(close).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(0)
      expect(exitSpy).not.toHaveBeenCalled()
      extractionClosed.resolve(undefined)
      await vi.advanceTimersByTimeAsync(0)
      expect(exitSpy).toHaveBeenCalledExactlyOnceWith(0)
    } finally {
      // Settle the mocked shutdown before the shared mock teardown can restore process.exit.
      extractionClosed.resolve(undefined)
      await vi.advanceTimersByTimeAsync(0)
    }
  })

  it("closes the search worker only after the drain, and exits 0 once it has closed", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never)
    onTestFinished(() => exitSpy.mockRestore())
    const drained = Promise.withResolvers<undefined>()
    const searchClosed = Promise.withResolvers<undefined>()
    const searchRetrievalHost = { close: vi.fn(() => searchClosed.promise) }

    try {
      createShutdownHandler({
        httpServer: {
          close: async (callback) => {
            await drained.promise
            callback()
          },
        },
        bodyTagParser: createClosingResource(),
        pdfExtractor: createClosingResource(),
        searchRetrievalHost,
      })()
      await vi.advanceTimersByTimeAsync(0)
      expect(searchRetrievalHost.close).not.toHaveBeenCalled()
      drained.resolve(undefined)
      await vi.advanceTimersByTimeAsync(0)
      expect(searchRetrievalHost.close).toHaveBeenCalledExactlyOnceWith()
      expect(exitSpy).not.toHaveBeenCalled()
      searchClosed.resolve(undefined)
      await vi.advanceTimersByTimeAsync(0)
      expect(exitSpy).toHaveBeenCalledExactlyOnceWith(0)
    } finally {
      // Settle the mocked shutdown before the shared mock teardown can restore process.exit.
      drained.resolve(undefined)
      searchClosed.resolve(undefined)
      await vi.advanceTimersByTimeAsync(0)
    }
  })

  it("forces exit 1 if the drain does not finish within the timeout", () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never)
    onTestFinished(() => exitSpy.mockRestore())
    // close() that never invokes its callback = drain hangs.
    const close = vi.fn()

    // Not the 10-second default, so the test fails if forceExitMs is ignored
    createShutdownHandler({
      httpServer: { close },
      bodyTagParser: createClosingResource(),
      pdfExtractor: createClosingResource(),
      searchRetrievalHost: createClosingResource(),
      forceExitMs: 5_000,
    })()

    vi.advanceTimersByTime(4_999)
    expect(exitSpy).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1)
  })

  it("forces exit 1 after 10 seconds when no timeout is given", () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never)
    onTestFinished(() => exitSpy.mockRestore())
    const close = vi.fn()

    createShutdownHandler({
      httpServer: { close },
      bodyTagParser: createClosingResource(),
      pdfExtractor: createClosingResource(),
      searchRetrievalHost: createClosingResource(),
    })()

    vi.advanceTimersByTime(9_999)
    expect(exitSpy).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1)
  })

  it("waits for extraction and HTTP drain before exiting after a parser cleanup failure", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never)
    onTestFinished(() => exitSpy.mockRestore())
    const extractionClosed = Promise.withResolvers<undefined>()
    const drained = Promise.withResolvers<undefined>()
    const close = vi.fn(async (callback: () => void) => {
      await drained.promise
      callback()
    })
    const bodyTagParser = {
      close: vi.fn(async () => Promise.reject(new Error("terminate failed"))),
    }

    try {
      createShutdownHandler({
        httpServer: { close },
        bodyTagParser,
        pdfExtractor: { close: vi.fn(() => extractionClosed.promise) },
        searchRetrievalHost: createClosingResource(),
      })()
      await vi.advanceTimersByTimeAsync(0)
      expect(exitSpy).not.toHaveBeenCalled()
      extractionClosed.resolve(undefined)
      await vi.advanceTimersByTimeAsync(0)
      expect(exitSpy).not.toHaveBeenCalled()
      drained.resolve(undefined)
      await vi.advanceTimersByTimeAsync(0)

      expect(logger.warn).toHaveBeenCalledExactlyOnceWith("shutdown cleanup failed", {
        error: "[Error]: terminate failed",
      })
      expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1)
    } finally {
      extractionClosed.resolve(undefined)
      drained.resolve(undefined)
      await vi.advanceTimersByTimeAsync(0)
    }
  })

  it("logs every failed cleanup when extraction, the parser and the search worker all fail to close", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never)
    onTestFinished(() => exitSpy.mockRestore())

    createShutdownHandler({
      httpServer: { close: vi.fn((callback: () => void) => callback()) },
      bodyTagParser: { close: vi.fn(async () => Promise.reject(new Error("terminate failed"))) },
      pdfExtractor: { close: vi.fn(async () => Promise.reject(new Error("kill failed"))) },
      searchRetrievalHost: {
        close: vi.fn(async () => Promise.reject(new Error("search terminate failed"))),
      },
    })()
    await vi.advanceTimersByTimeAsync(0)

    expect(logger.warn).toHaveBeenCalledTimes(3)
    expect(logger.warn).toHaveBeenNthCalledWith(1, "shutdown cleanup failed", {
      error: "[Error]: kill failed",
    })
    expect(logger.warn).toHaveBeenNthCalledWith(2, "shutdown cleanup failed", {
      error: "[Error]: terminate failed",
    })
    expect(logger.warn).toHaveBeenNthCalledWith(3, "shutdown cleanup failed", {
      error: "[Error]: search terminate failed",
    })
    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1)
  })
})

describe("bootstrapMemoryIfEnabled", () => {
  const createTempVault = async (): Promise<string> => {
    const vault = await mkdtemp(join(tmpdir(), "server-bootstrap-"))
    onTestFinished(async () => {
      await rm(vault, { recursive: true, force: true })
    })
    return vault
  }

  it("creates the memory folder with template files on a writable server", async () => {
    const vault = await createTempVault()

    await bootstrapMemoryIfEnabled(loadConfig({}), vault)

    const memoryFiles = await readdir(join(vault, "About Me"))
    expect(memoryFiles.toSorted()).toEqual([
      "Agents.md",
      "Me.md",
      "Opinions.md",
      "Principles.md",
      "Routines.md",
    ])
  })

  it.each([
    { label: "in read-only mode", env: { READONLY_MODE: "true" } },
    {
      label: "when Obsidian Sync only pulls",
      env: { OBSIDIAN_SYNC: "true", SYNC_MODE: "pull-only" },
    },
  ])("creates nothing $label — the vault stays untouched", async ({ env }) => {
    const vault = await createTempVault()

    await bootstrapMemoryIfEnabled(loadConfig(env), vault)

    // The writable-server test above proves the same call would otherwise
    // create the folder, so an empty vault here can't be a silent no-op.
    expect(await readdir(vault)).toEqual([])
  })

  it("creates nothing when the memory layer is disabled", async () => {
    const vault = await createTempVault()

    await bootstrapMemoryIfEnabled(loadConfig({ MEMORY_ENABLED: "false" }), vault)

    expect(await readdir(vault)).toEqual([])
  })
})

describe("resolveDataPaths", () => {
  it.each([
    { label: "unset", indexDbPathSetting: undefined },
    { label: "empty", indexDbPathSetting: "" },
  ])("keeps everything in /data when INDEX_DB_PATH is $label", ({ indexDbPathSetting }) => {
    expect(resolveDataPaths(indexDbPathSetting)).toEqual({
      searchDbPath: "/data/search.db",
      oauthDbPath: "/data/oauth.db",
      modelCacheDir: "/data/models",
    })
  })

  it.each([
    {
      label: "an absolute path",
      indexDbPathSetting: "/persist/data/index.db",
      expectedPaths: {
        searchDbPath: "/persist/data/index.db",
        oauthDbPath: "/persist/data/oauth.db",
        modelCacheDir: "/persist/data/models",
      },
    },
    {
      label: "a relative path",
      indexDbPathSetting: ".data/index.db",
      expectedPaths: {
        searchDbPath: ".data/index.db",
        oauthDbPath: ".data/oauth.db",
        modelCacheDir: ".data/models",
      },
    },
    {
      label: "a bare file name",
      indexDbPathSetting: "index.db",
      expectedPaths: {
        searchDbPath: "index.db",
        oauthDbPath: "./oauth.db",
        modelCacheDir: "./models",
      },
    },
  ])(
    "puts the OAuth database and the search models beside INDEX_DB_PATH when it is $label",
    ({ indexDbPathSetting, expectedPaths }) => {
      expect(resolveDataPaths(indexDbPathSetting)).toEqual(expectedPaths)
    },
  )
})
