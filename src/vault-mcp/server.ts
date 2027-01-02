/** MCP server entry point — config, mount routes, listen. */

import express, { type Request, type Response } from "express"
import type { Server } from "node:http"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createSearchIndex } from "./search/search-index.js"
import {
  BODY_TAG_PARSE_TIMEOUT_MS,
  createBodyTagParser,
  type BodyTagParser,
} from "./search/body-tag-parser.js"
import { createSearchModels } from "./search/search-models.js"
import { createSearchRetrievalHost } from "./search/search-retrieval-host.js"
import { guardImageVaultFolder } from "./vault-operations/image-vault-folder.js"
import { createMemoryStore } from "./vault-operations/memory-store.js"
import { leadsToServerFolder, resolveDataFolder } from "./vault-operations/server-folders.js"
import { createPdfExtractor, type PdfExtractor } from "./vault-operations/pdf-extractor.js"
import { readTaskFormatConfig } from "./vault-operations/task-format-config.js"
import { trashSweeper } from "./vault-operations/trash-sweeper.js"
import { watchVaultAndUpdateIndex } from "./search/file-watcher.js"
import { createOAuthProvider, type OAuthProvider } from "./oauth/oauth-provider.js"
import { createOAuthRoutes } from "./oauth/oauth-routes.js"
import { createSignInsSection } from "./oauth/sign-ins-section.js"
import { createDashboardRoutes } from "./dashboard/dashboard-routes.js"
import type { DashboardSection } from "./dashboard/dashboard-section.js"
import { createMcpRoutes, MCP_JSON_BODY_LIMIT_BYTES } from "./mcp-core/mcp-routes.js"
import { computeEnabledToolNames } from "./mcp-core/tool-definitions.js"
import { TOOL_NAMES } from "./mcp-core/tool-registry.js"
import { createUploadLinks } from "./uploads/upload-links.js"
import { createSwitchedOffHistory } from "./vault-operations/version-history/switched-off-history.js"
import { createVersionHistory } from "./vault-operations/version-history/version-history.js"
import { createUploadRoutes, UPLOAD_ROUTE_PATH } from "./uploads/upload-routes.js"
import { renderSetupPage } from "./setup/pages/setup-page.js"
import {
  isGuessableToken,
  loadConfig,
  loadSignInSecrets,
  MIN_UNGUESSABLE_TOKEN_LENGTH,
  parsePublicUrl,
  type VaultConfig,
} from "./config.js"
import { logger } from "../logger.js"
import { createClientIpResolver } from "./http/client-ip.js"
import { KEEP_ALIVE_TIMEOUT_MS } from "./http/keep-alive.js"
import { createErrorHandler } from "./http/middleware/error-handler.js"
import { forbidCachingAndRewriting } from "./http/middleware/forbid-caching-and-rewriting.js"
import { describeError, describeErrorForLog } from "../utils/describe-error.js"
import { statOrNull } from "../utils/fs.js"
import { ownerPageHeaders, securityHeaders } from "./http/middleware/security-headers.js"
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
 * - `httpServer.close()` stops accepting new connections and waits for every
 *   open one to end.
 * - The process exits once all three finish: with 0 when each succeeded, and
 *   with 1 after any failure.
 * - The fallback forces exit if a connection hangs the drain longer than
 *   `forceExitMs`.
 */
export const createShutdownHandler = ({
  httpServer,
  bodyTagParser,
  pdfExtractor,
  forceExitMs = 10_000,
}: ShutdownResources): (() => void) => {
  return (): void => {
    logger.info("SIGTERM received, draining")

    // Both close before HTTP drains, so a PDF read or a tag rename that waits on one gets its
    // error at once and does not hold up the drain.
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
}

/**
 * Runs the memory template bootstrap unless config forbids it — memory
 * disabled, or read-only mode (a read-only server never writes to the vault,
 * even without a client's request).
 */
export const bootstrapMemoryIfEnabled = async (
  config: VaultConfig,
  vaultPath: string,
): Promise<void> => {
  if (!config.memoryEnabled || config.readOnlyMode) return
  const memoryStore = createMemoryStore({ memoryDir: config.memoryDir })
  await memoryStore.bootstrapMemoryDir({ vaultPath }, logger)
}

type DataPaths = {
  searchDbPath: string
  oauthDbPath: string
  historyDbPath: string
  modelCacheDir: string
}

/** Where the server keeps its state: beside INDEX_DB_PATH, or in /data when it is unset. */
export const resolveDataPaths = (indexDbPathSetting: string | undefined): DataPaths => {
  // An empty INDEX_DB_PATH counts as unset, as it does in the :remote init scripts.
  const indexDbPath = indexDbPathSetting || undefined
  // /data is the Docker volume where the container persists its databases, models and logs
  const dataDir = resolveDataFolder(indexDbPath)

  return {
    searchDbPath: indexDbPath ?? `${dataDir}/search.db`,
    oauthDbPath: `${dataDir}/oauth.db`,
    historyDbPath: `${dataDir}/history.db`,
    // transformers.js's default model folder, under /app, is lost whenever the container is
    // re-created, and a server run with a PUID other than 1000 can't write it.
    modelCacheDir: `${dataDir}/models`,
  }
}

/** Matches `*`, `?`, or `[`, which the `:remote` init scripts' `find -path` reads as wildcards. */
const GLOB_CHARS = /[*?[]/

/**
 * Refuses a VAULT_PATH that is missing or names a file, before anything
 * writes to the vault. Without this check, a run outside Docker with a wrong
 * path creates the folder when it writes the memory templates
 * (`bootstrapMemoryIfEnabled`), and serves an empty vault.
 *
 * An empty folder passes here, because a new vault and the `:remote` image's
 * first sync both start empty. `guardImageVaultFolder` refuses the image's own
 * folder when nothing is mounted at or below it, because its notes would be lost
 * with the container.
 */
const assertVaultFolder = async (vaultPath: string): Promise<void> => {
  const vaultStats = await statOrNull(vaultPath)

  if (!vaultStats) {
    throw new Error(
      `VAULT_PATH must name an existing folder, but ${vaultPath} does not exist. In Docker, mount your vault folder at that path.`,
    )
  }
  if (!vaultStats.isDirectory()) {
    throw new Error(`VAULT_PATH must name an existing folder, but ${vaultPath} is a file.`)
  }
}

/** The sections of the owner's dashboard in the order of its header, the ones that are
 *  turned off included. */
const createDashboardSections = ({
  config,
  serverUrl,
  oauthProvider,
}: {
  config: VaultConfig
  serverUrl: URL
  oauthProvider: OAuthProvider
}): DashboardSection[] => {
  const signInsSection = createSignInsSection({
    isOn: config.signInsPageEnabled,
    serverUrl,
    installMethod: config.installMethod,
    oauthProvider,
  })
  return [signInsSection]
}

/** The shortest keep-alive timeout Node accepts, because zero turns the timeout off. */
const SHORTEST_KEEP_ALIVE_TIMEOUT_MS = 1

/** Exported for the startup-failure tests; the entry-point guard below keeps a test import from starting it. */
export const startServer = async (): Promise<void> => {
  const config = loadConfig()
  const { authToken, memberSecrets, dashboardPassword } = loadSignInSecrets()
  const vaultPath = env.get("VAULT_PATH").required().asString()

  if (GLOB_CHARS.test(vaultPath)) {
    throw new Error("VAULT_PATH must not contain glob characters (*, ?, [)")
  }
  await assertVaultFolder(vaultPath)
  await guardImageVaultFolder(
    // The Dockerfile's `local` target sets IMAGE_VAULT_FOLDER, and an image built from
    // it can empty it. It is not a user setting.
    { vaultPath, imageVaultFolder: env.get("IMAGE_VAULT_FOLDER").asString() },
    logger,
  )

  const serverUrl = parsePublicUrl(env.get("PUBLIC_URL").required().asString())
  const { searchDbPath, oauthDbPath, historyDbPath, modelCacheDir } = resolveDataPaths(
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
    syncMode: config.syncMode ?? "none",
    cimdEnabled: config.cimdEnabled,
    signInsPageEnabled: config.signInsPageEnabled,
    installMethod: config.installMethod ?? "unknown",
    uploadLinksEnabled: config.uploadLinksEnabled,
    disabledTools: config.disabledTools.size > 0 ? [...config.disabledTools] : "none",
    memoryDir: config.memoryDir,
    embeddingEnabled: config.embeddingEnabled,
    embeddingModel: config.embedderSettings.model,
    embeddingDimensions: config.embedderSettings.dimensions,
    embeddingQueryPrefix: config.embedderSettings.queryPrefix || "none",
    embeddingPassagePrefix: config.embedderSettings.passagePrefix || "none",
    rerankMode: config.rerankMode,
    rerankerModel: config.rerankerSettings.model,
    rerankerDtype: config.rerankerSettings.dtype,
    windowsBindMount: config.windowsBindMount,
    trustProxyHops: config.trustProxyHops,
    trustForwardedHops: config.trustForwardedHops,
    trustCdnClientIpHeader: config.trustCdnClientIpHeader,
    trashRetentionDays: config.trashRetentionDays ?? "none",
    versionHistoryEnabled: config.versionHistoryEnabled,
    versionHistoryRetentionDays: config.versionHistoryRetentionDays,
    versionHistoryMaxBytes: config.versionHistoryMaxBytes,
    // The count stands in for the list, whose entries hold secrets.
    memberSecretCount: memberSecrets.length,
    dashboardPasswordIsSet: dashboardPassword !== undefined,
    authorProperty: config.authorProperty,
  })

  const { embedder, reranker } = await createSearchModels(
    {
      embeddingEnabled: config.embeddingEnabled,
      embedderSettings: config.embedderSettings,
      rerankMode: config.rerankMode,
      rerankerSettings: config.rerankerSettings,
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
    createRetrieve: (settings) => {
      return createSearchRetrievalHost({ indexDbPath: searchDbPath, settings }).retrieve
    },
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
  let listeningServer: Pick<Server, "close" | "keepAliveTimeout"> | undefined
  process.once(
    "SIGTERM",
    createShutdownHandler({
      httpServer: {
        close: (callback) => {
          if (!listeningServer) {
            callback()
            return
          }
          // close() waits for every connection but ends only the ones idle now:
          // - One whose request is still running would stay open for
          //   KEEP_ALIVE_TIMEOUT_MS after the answer and hold the drain until
          //   the forced exit.
          // - Node reads the timeout as each answer finishes, so lowering it
          //   here reaches connections already open. Its docs say only new ones:
          //   https://nodejs.org/api/http.html#serverkeepalivetimeout
          // - Node adds a one-second buffer, so the connection ends a second
          //   after its answer.
          listeningServer.keepAliveTimeout = SHORTEST_KEEP_ALIVE_TIMEOUT_MS
          listeningServer.close(callback)
        },
      },
      bodyTagParser,
      pdfExtractor,
    }),
  )

  try {
    // Startup leaves its background passes running, so the server takes requests while they run;
    // each pass logs its own failure.
    const { count, rereadStoredFiles } = await watchVaultAndUpdateIndex(
      {
        vaultPath,
        search,
        bodyTagParser,
        pdfExtractor,
        maxFileBytes: config.maxFileBytes,
        watcherOptions: { usePolling: config.windowsBindMount },
        leadsToServerFolder,
      },
      logger,
    )
    logger.info("index updated at startup", { notesReadAtStartup: count })

    const oauthProvider = createOAuthProvider({
      authToken,
      memberSecrets,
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

    // The setup's last page takes an answer without a `mode` as this server being
    // ready (setup/pages/setup-page.ts).
    app.get("/healthz", (_req: Request, res: Response) => {
      res.json({ ok: true })
    })

    // While the :remote image has no working token, setup/setup-server.ts runs in place
    // of this server and serves the Sync sign-in page at this address. Once configured,
    // the same address says so instead of 404ing on a link from that flow or a guide.
    //
    // Not cached, so the address shows setup mode's page again if the
    // container returns to setup mode.
    app.use("/setup", forbidCachingAndRewriting, ownerPageHeaders)
    app.get("/setup", (_req: Request, res: Response) => {
      res.type("html").send(renderSetupPage({ kind: "configured" }))
    })

    // A browser that reloads the last page of the setup can send its form here, and
    // Safari always does. The form can hold the Obsidian password, so it is never read.
    app.post("/setup", (_req: Request, res: Response) => {
      res.redirect(303, "/setup")
    })

    app.use(
      createOAuthRoutes({
        serverUrl,
        oauthProvider,
        serviceDocumentationUrl: config.serviceDocumentationUrl,
        cimdEnabled: config.cimdEnabled,
        resolveClientIp,
        logger,
      }),
    )
    app.use(
      createDashboardRoutes({
        sections: createDashboardSections({ config, serverUrl, oauthProvider }),
        serverUrl,
        authToken,
        dashboardPassword,
        // The dashboard's sessions are in oauth.db, which only the OAuth provider opens.
        sessionsStore: oauthProvider.dashboardSessionsStore,
        resolveClientIp,
        logger,
      }),
    )
    // A generated token (every documented install path makes one) cannot be
    // guessed, and a limiter that refuses requests before checking the token
    // lets anyone sharing the owner's client IP lock the owner's clients out.
    // So /mcp rate-limits failed sign-in attempts only for a token short enough
    // to guess, where the lockout cost is worth paying. Length stands in for
    // randomness, since the server cannot measure randomness. Member secrets
    // never reach this check, because /mcp accepts none of them as a
    // bearer and parseMemberSecrets refuses one shorter than this.
    const failedAuthLimiterEnabled = isGuessableToken(authToken)

    if (failedAuthLimiterEnabled) {
      logger.warn(
        `MCP_AUTH_TOKEN is shorter than ${MIN_UNGUESSABLE_TOKEN_LENGTH} characters, so failed sign-in attempts on /mcp are rate-limited; a generated token needs no limiter`,
      )
    }
    // Built even when the tool is not served, because every tool context
    // carries the store; it then stays empty.
    const uploadLinks = createUploadLinks({
      vaultPath,
      uploadUrl: `${serverUrl.origin}${UPLOAD_ROUTE_PATH}`,
      maxFileBytes: config.maxFileBytes,
      proxyMaxBodyBytes: config.proxyMaxBodyBytes,
      mcpJsonBodyLimitBytes: MCP_JSON_BODY_LIMIT_BYTES,
    })

    const historySettings = {
      dbPath: historyDbPath,
      retentionDays: config.versionHistoryRetentionDays,
      maxBytes: config.versionHistoryMaxBytes,
    }
    const versionHistory = config.versionHistoryEnabled
      ? createVersionHistory({ ...historySettings, vaultPath }, logger)
      : createSwitchedOffHistory(historySettings, logger)

    // Mounted only when the link tool is served, so with links off, in
    // read-only mode or with vault_write_file disabled, PUT /upload is a 404
    // like any unknown address.
    if (computeEnabledToolNames(config).has(TOOL_NAMES.VAULT_GET_UPLOAD_LINK)) {
      app.use(
        createUploadRoutes({
          vaultPath,
          windowsBindMount: config.windowsBindMount,
          uploadLinks,
          versionHistory,
          resolveClientIp,
          logger,
        }),
      )
    }
    app.use(
      createMcpRoutes({
        vaultPath,
        search,
        pdfExtractor,
        bodyTagParser,
        uploadLinks,
        versionHistory,
        serverUrl,
        tokenVerifier: oauthProvider,
        resolveApprovedBy: oauthProvider.resolveApprovedBy,
        config,
        resolveClientIp,
        failedAuthLimiterEnabled,
      }),
    )

    app.use(createErrorHandler({ resolveClientIp }))

    // Express 5 reports a bind failure (EADDRINUSE, EACCES) through the
    // callback's error argument instead of throwing, so an unchecked callback
    // would log "server started" and leave a process that serves nothing.
    listeningServer = app.listen(port, host, (listenError?: Error) => {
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
      // PDF text extraction for startup and for held and live watcher changes waits for
      // this call, so it never delays listening.
      pdfExtractor.startIndexing()
      // Reads the rest of the large text files this start indexed, then the files that did not change
      // since the last start, so what this release makes of them replaces what an earlier one stored.
      // A failure is already logged.
      void rereadStoredFiles()
    })
    listeningServer.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS

    // Runs in read-only mode and with version history off too, because versions kept before still
    // have to expire. Started after listen, so a long expiry never delays the server's start.
    versionHistory.startExpirySchedule(logger)

    // Started after listen so a large trash backlog (unlinks at bind-mount
    // latency) can never stall /healthz past container health-check budgets.
    // Sync deploys never trash (their deletes skip .trash/) and a read-only server
    // never modifies the vault, so neither runs.
    const trashBookkeepingEnabled = !config.readOnlyMode && !config.obsidianSyncEnabled

    // The orphan purge drops rows whose .trash/ entry is gone. It runs once at
    // boot, whatever TRASH_RETENTION_DAYS says.
    if (trashBookkeepingEnabled) {
      try {
        await trashSweeper.purgeOrphanedTrashEntries({ vaultPath, trashEntryStore: search }, logger)
      } catch (error) {
        logger.error("orphaned trash entry purge failed", {
          error: describeError(error),
        })
      }
    }

    // The retention sweep unlinks expired files on a daily schedule.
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
  startServer().catch((error) => {
    logger.error("failed to start server", describeErrorForLog(error))
    process.exit(1)
  })
}
