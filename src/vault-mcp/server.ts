/** MCP server entry point — config, mount routes, listen. */

import express, { type Request, type Response } from "express"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createSearchIndex } from "./search/search-index.js"
import {
  BODY_TAG_PARSE_TIMEOUT_MS,
  createBodyTagParser,
  type BodyTagParser,
} from "./search/body-tag-parser.js"
import { createSearchModels } from "./search/search-models.js"
import { createMemoryStore } from "./vault-operations/memory-store.js"
import { createPdfExtractor, type PdfExtractor } from "./vault-operations/pdf-extractor.js"
import { readTaskFormatConfig } from "./vault-operations/task-format-config.js"
import { trashSweeper } from "./vault-operations/trash-sweeper.js"
import { watchVaultAndBuildIndex } from "./search/file-watcher.js"
import { createOAuthProvider } from "./oauth/oauth-provider.js"
import { createOAuthRoutes } from "./oauth/oauth-routes.js"
import { createMcpRouter } from "./mcp-core/mcp-router.js"
import { renderSetupPage } from "./setup/setup-page.js"
import {
  loadConfig,
  MIN_UNGUESSABLE_TOKEN_LENGTH,
  parseNamedConsentTokens,
  type NamedConsentToken,
  type VaultConfig,
} from "./config.js"
import { logger } from "../logger.js"
import { createClientIpResolver } from "../auth.js"
import { createErrorMiddleware } from "../http-error-middleware.js"
import { describeError, describeErrorForLog } from "../utils/describe-error.js"
import { urlHasCredentials } from "../utils/url-has-credentials.js"
import { securityHeaders } from "../utils/security-headers.js"
import { stripTrailingSlashes } from "../utils/strip-trailing-slashes.js"
import env from "env-var"

type ShutdownResources = {
  httpServer: { close: (callback: () => void) => void }
  bodyTagParser: Pick<BodyTagParser, "close">
  pdfExtractor: Pick<PdfExtractor, "close">
  forceExitMs?: number
}

/**
 * SIGTERM handler that drains in-flight requests before exiting, so a write
 * can't be interrupted mid-flight.
 * - The PDF extractor and the body-tag parser close as the drain starts.
 * - `httpServer.close()` stops accepting new connections and waits for active
 *   requests to finish.
 * - The process exits once all three finish: with 0 when each succeeded, and
 *   with 1 after any failure.
 * - The fallback forces exit if a connection hangs the drain longer than
 *   `forceExitMs`.
 */
export const createShutdownHandler =
  ({
    httpServer,
    bodyTagParser,
    pdfExtractor,
    forceExitMs = 10_000,
  }: ShutdownResources): (() => void) =>
  (): void => {
    logger.info("SIGTERM received, draining")

    // Close extraction before draining HTTP so active reads get a defined error immediately.
    const extractionClosed = pdfExtractor.close()
    const parserClosed = bodyTagParser.close()
    const drained = new Promise<void>((resolveDrain) => httpServer.close(resolveDrain))
    const finishShutdown = async (): Promise<void> => {
      const cleanupResults = await Promise.allSettled([extractionClosed, parserClosed, drained])
      const failedCleanups = cleanupResults.filter((result) => result.status === "rejected")

      for (const failedCleanup of failedCleanups) {
        logger.warn("shutdown cleanup failed", { error: describeError(failedCleanup.reason) })
      }

      const cleanupSucceeded = failedCleanups.length === 0

      if (cleanupSucceeded) logger.info("drained, exiting")
      process.exit(cleanupSucceeded ? 0 : 1)
    }
    void finishShutdown()
    setTimeout(() => {
      logger.warn("drain timed out, forcing exit")
      process.exit(1)
    }, forceExitMs).unref()
  }

/**
 * Runs the memory template bootstrap unless config forbids it — memory
 * disabled, or read-only mode (a read-only server never writes to the vault,
 * and this is the one server-initiated vault write).
 */
export const bootstrapMemoryIfEnabled = async (
  config: VaultConfig,
  vaultPath: string,
): Promise<void> => {
  if (!config.memoryEnabled || config.readOnlyMode) return
  const memoryStore = createMemoryStore({ memoryDir: config.memoryDir })
  await memoryStore.bootstrapMemoryDir({ vaultPath }, logger)
}

type DataPaths = { searchDbPath: string; oauthDbPath: string; modelCacheDir: string }

/** Where the server keeps its state: beside INDEX_DB_PATH, or in /data when it is unset. */
export const resolveDataPaths = (indexDbPathSetting: string | undefined): DataPaths => {
  // An empty INDEX_DB_PATH counts as unset, as it does in the :remote init scripts.
  const indexDbPath = indexDbPathSetting || undefined
  // /data is the Docker volume where the container persists its databases, models and logs
  const dataDir = indexDbPath ? dirname(indexDbPath) : "/data"

  return {
    searchDbPath: indexDbPath ?? `${dataDir}/search.db`,
    oauthDbPath: `${dataDir}/oauth.db`,
    // transformers.js's default model folder, under /app, is lost whenever the container is
    // re-created, and a server run with a PUID other than 1000 can't write it.
    modelCacheDir: `${dataDir}/models`,
  }
}

/** Matches `*`, `?`, or `[`, which the `:remote` init scripts' `find -path` reads as wildcards. */
const GLOB_CHARS = /[*?[]/

/** The `config loaded` fields for the settings that let several people share
 *  the server. The count stands in for the list, whose entries hold secrets. */
const sharingSettingsLogFields = (
  namedConsentTokens: ReadonlyArray<NamedConsentToken>,
  authorProperty: string | undefined,
): { namedTokenCount: number; authorProperty: string } => {
  return { namedTokenCount: namedConsentTokens.length, authorProperty: authorProperty ?? "none" }
}

/** Exported for the startup-failure tests; the entry-point guard below keeps a test import from starting it. */
export const startServer = async (): Promise<void> => {
  const config = loadConfig()
  // Trim so a stray trailing space or newline on MCP_AUTH_TOKEN in .env
  // can't silently break every auth attempt — a valid token has no
  // surrounding whitespace.
  const authToken = env.get("MCP_AUTH_TOKEN").required().asString().trim()
  // Read here, not in loadConfig, because each secret is checked against
  // MCP_AUTH_TOKEN; neither secret enters VaultConfig, which every tool group
  // receives.
  const namedConsentTokens = parseNamedConsentTokens(
    env.get("MCP_AUTH_TOKENS").default("").asString(),
    authToken,
  )
  const vaultPath = env.get("VAULT_PATH").required().asString()

  if (GLOB_CHARS.test(vaultPath)) {
    throw new Error("VAULT_PATH must not contain glob characters (*, ?, [)")
  }

  const publicUrl = env.get("PUBLIC_URL").required().asString()
  const serverUrl = new URL(publicUrl)

  if (serverUrl.protocol !== "http:" && serverUrl.protocol !== "https:") {
    throw new Error(
      "PUBLIC_URL must be an http:// or https:// URL (e.g. https://vault.example.com)",
    )
  }

  // Credentials in the URL would be minted into every token's `iss`
  // claim and served by the discovery documents — refuse to start.
  if (urlHasCredentials(serverUrl)) {
    throw new Error("PUBLIC_URL must not contain credentials (user:password@)")
  }

  // A bare trailing ? or # parses to an empty search or hash, so check the raw string.
  if (publicUrl.includes("?") || publicUrl.includes("#")) {
    throw new Error("PUBLIC_URL must be a bare origin — no query string or fragment")
  }

  if (stripTrailingSlashes(serverUrl.pathname) !== "") {
    throw new Error(
      "PUBLIC_URL must be a bare origin — path prefixes are not supported (e.g. https://vault.example.com)",
    )
  }

  const { searchDbPath, oauthDbPath, modelCacheDir } = resolveDataPaths(
    env.get("INDEX_DB_PATH").asString(),
  )
  const port = env.get("PORT").default("8000").asPortNumber()
  // The loopback default keeps a run outside Docker reachable from this
  // machine only. The Dockerfile sets HOST=0.0.0.0 for both images.
  const host = env.get("HOST").default("127.0.0.1").asString()

  logger.info("config loaded", {
    memoryEnabled: config.memoryEnabled,
    fileToolsEnabled: config.fileToolsEnabled,
    readOnlyMode: config.readOnlyMode,
    disabledTools: config.disabledTools.size > 0 ? [...config.disabledTools] : "none",
    memoryDir: config.memoryDir,
    embeddingEnabled: config.embeddingEnabled,
    embeddingModel: config.embedderSettings.model,
    embeddingDimensions: config.embedderSettings.dimensions,
    embeddingQueryPrefix: config.embedderSettings.queryPrefix || "none",
    embeddingPassagePrefix: config.embedderSettings.passagePrefix || "none",
    rerankMode: config.rerankMode,
    windowsBindMount: config.windowsBindMount,
    trustProxyHops: config.trustProxyHops,
    trustForwardedHops: config.trustForwardedHops,
    trustCdnClientIpHeader: config.trustCdnClientIpHeader,
    trashRetentionDays: config.trashRetentionDays ?? "none",
    ...sharingSettingsLogFields(namedConsentTokens, config.authorProperty),
  })

  const { embedder, reranker } = await createSearchModels(
    {
      embeddingEnabled: config.embeddingEnabled,
      embedderSettings: config.embedderSettings,
      rerankMode: config.rerankMode,
      modelCacheDir,
    },
    logger,
  )

  // The status registry is captured at boot so listings and writes classify
  // with one map; format and date toggles are read live per task write.
  const { statusRegistry } = await readTaskFormatConfig(vaultPath, logger)
  const search = createSearchIndex(searchDbPath, embedder, reranker, {
    memoryDir: config.memoryEnabled ? config.memoryDir : undefined,
    fileToolsEnabled: config.fileToolsEnabled,
    statusRegistry,
  })

  // Before the watcher starts, so its template writes are not held and re-read.
  await bootstrapMemoryIfEnabled(config, vaultPath)

  // Both live until SIGTERM, when the shutdown handler closes them
  const bodyTagParser = createBodyTagParser({ timeoutMs: BODY_TAG_PARSE_TIMEOUT_MS })
  const pdfExtractor = createPdfExtractor({ vaultPath, maxFileBytes: config.maxFileBytes })

  // Startup failure and a bind failure both leave the PDF child process and the body-tag worker
  // thread to close.
  const closeStartupResources = async (): Promise<void> => {
    const cleanupResults = await Promise.allSettled([pdfExtractor.close(), bodyTagParser.close()])

    for (const cleanupResult of cleanupResults) {
      if (cleanupResult.status === "rejected") {
        logger.error("startup cleanup failed", describeErrorForLog(cleanupResult.reason))
      }
    }
  }

  // The startup batch over held changes (reconcileHeldPaths in file-watcher.ts) queues PDF
  // extractions before the server listens, so the handler registers now: a SIGTERM during that
  // batch then closes the extractor and those requests reject instead of hanging the drain. A
  // SIGTERM before listen has no requests to drain.
  let listeningServer: { close: (callback: () => void) => void } | undefined
  process.once(
    "SIGTERM",
    createShutdownHandler({
      httpServer: {
        close: (callback) => {
          if (listeningServer) listeningServer.close(callback)
          else callback()
        },
      },
      bodyTagParser,
      pdfExtractor,
    }),
  )

  try {
    // Startup takes only the note count and leaves the rebuild's embedding, body-tag and PDF
    // passes running, so the server takes requests while they run; each pass logs its own
    // failure.
    const { count } = await watchVaultAndBuildIndex(
      {
        vaultPath,
        search,
        bodyTagParser,
        pdfExtractor,
        maxFileBytes: config.maxFileBytes,
        watcherOptions: { usePolling: config.windowsBindMount },
      },
      logger,
    )
    logger.info("initial index built", { notesIndexedByRebuild: count })

    const oauthProvider = createOAuthProvider({
      authToken,
      namedConsentTokens,
      dbPath: oauthDbPath,
      serverUrl,
      logger,
    })

    const app = express()
    // First, so a response that later middleware ends early, such as an error
    // or a redirect, carries the headers too.
    app.use(securityHeaders)
    app.disable("x-powered-by")
    // Proxy trust is deployment-explicit: TRUST_PROXY_HOPS grants one
    // X-Forwarded-For hop per proxy the deployment controls. With the
    // default 0, req.ip — the OAuth rate limiter's fallback bucket key —
    // is the socket peer, and an injected header can't shift it. Never
    // widen this to Express's blanket `true`: trusting the whole chain
    // lets any client claim any IP via appended headers.
    app.set("trust proxy", config.trustProxyHops)

    const resolveClientIp = createClientIpResolver({
      trustForwardedHops: config.trustForwardedHops,
      trustCdnClientIpHeader: config.trustCdnClientIpHeader,
    })

    app.get("/healthz", (_req: Request, res: Response) => {
      res.json({ ok: true })
    })

    // The :remote image serves the Sync sign-in page here while it has no
    // token (setup/setup-server.ts); once configured, the same address says so
    // instead of 404ing on a link from that flow or a guide.
    app.get("/setup", (_req: Request, res: Response) => {
      // Not cached, so the address shows setup mode's page again if the
      // container returns to setup mode.
      res
        .set("Cache-Control", "no-store")
        .type("html")
        .send(renderSetupPage({ kind: "configured" }))
    })

    app.use(
      createOAuthRoutes({
        authToken,
        namedConsentTokens,
        serverUrl,
        oauthProvider,
        serviceDocumentationUrl: config.serviceDocumentationUrl,
        resolveClientIp,
        logger,
      }),
    )
    // A generated token (every documented install path makes one) cannot be
    // guessed, and a limiter that refuses requests before checking the token
    // lets anyone sharing the owner's client IP lock the owner's clients out.
    // So /mcp rate-limits failed sign-in attempts only for a token short enough
    // to guess, where the lockout cost is worth paying. Length stands in for
    // randomness, since the server cannot measure randomness. MCP_AUTH_TOKENS
    // secrets never reach this check, because /mcp accepts none of them as a
    // bearer and parseNamedConsentTokens refuses one shorter than this.
    const failedAuthLimiterEnabled = authToken.length < MIN_UNGUESSABLE_TOKEN_LENGTH

    if (failedAuthLimiterEnabled) {
      logger.warn(
        `MCP_AUTH_TOKEN is shorter than ${MIN_UNGUESSABLE_TOKEN_LENGTH} characters, so failed sign-in attempts on /mcp are rate-limited; a generated token needs no limiter`,
      )
    }
    app.use(
      createMcpRouter({
        vaultPath,
        search,
        pdfExtractor,
        serverUrl,
        provider: oauthProvider.provider,
        resolveApprovedBy: oauthProvider.resolveApprovedBy,
        config,
        resolveClientIp,
        failedAuthLimiterEnabled,
      }),
    )

    app.use(createErrorMiddleware({ resolveClientIp }))

    // Express 5 reports a bind failure (EADDRINUSE, EACCES) through the
    // callback's error argument instead of throwing, so an unchecked callback
    // would log "server started" and leave a process that serves nothing.
    const httpServer = app.listen(port, host, (listenError?: Error) => {
      if (listenError) {
        logger.error("server failed to listen", {
          host,
          port,
          error: describeError(listenError),
        })
        void closeStartupResources().finally(() => process.exit(1))
        return
      }
      logger.info("server started", { host, port })
      // PDF text extraction for the rebuild and for held and live watcher changes waits for
      // this call, so it never delays listening.
      pdfExtractor.startIndexing()
    })
    listeningServer = httpServer

    // Started after listen so a large trash backlog (unlinks at bind-mount
    // latency) can never stall /healthz past container health-check budgets.
    // Sync deploys never trash (their deletes skip .trash/ and remove the note
    // for good) and a read-only server never modifies the vault, so neither runs.
    const trashBookkeepingEnabled = !config.readOnlyMode && !config.obsidianSyncEnabled

    // Orphan purge: drops rows whose .trash/ entry is gone — runs once at
    // boot regardless of TRASH_RETENTION_DAYS.
    if (trashBookkeepingEnabled) {
      try {
        await trashSweeper.purgeOrphanedTrashEntries({ vaultPath, trashEntryStore: search }, logger)
      } catch (error) {
        logger.error("orphaned trash entry purge failed", {
          error: describeError(error),
        })
      }
    }

    // Retention sweep: unlinks expired files on a daily schedule.
    const { trashRetentionDays } = config

    if (trashBookkeepingEnabled && trashRetentionDays !== null) {
      trashSweeper.startTrashSweepSchedule(
        {
          vaultPath,
          retentionDays: trashRetentionDays,
          trashEntryStore: search,
        },
        logger,
      )
    }
  } catch (error) {
    await closeStartupResources()
    throw error
  }
}

// Node ESM has no `require.main` — compare argv[1] to this module's path
// to avoid running the server when imported by tests
const isEntryPoint = resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)

if (isEntryPoint) {
  startServer().catch((err) => {
    logger.error("failed to start server", {
      error: describeError(err),
    })
    process.exit(1)
  })
}
