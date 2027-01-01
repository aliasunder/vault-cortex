/** Setup-mode entry point — what svc-vault-mcp runs instead of server.ts
 *  while the container has no working Obsidian Sync token. Serves /setup
 *  and /healthz only; every other path redirects browsers to /setup or
 *  answers 503 with the setup URL. No index, no watcher, no OAuth: the
 *  page must be up seconds after the deploy, not after a vault download. */

import express from "express"
import type { Request, Response } from "express"
import { join } from "node:path"
import env from "env-var"
import {
  loadConfig,
  parseDashboardPassword,
  parseMemberSecrets,
  parsePublicUrl,
} from "../config.js"
import type { InstallMethod } from "../config.js"
import { logger } from "../../logger.js"
import { createClientIpResolver } from "../http/client-ip.js"
import { KEEP_ALIVE_TIMEOUT_MS } from "../http/keep-alive.js"
import { createErrorHandler } from "../http/middleware/error-handler.js"
import { describeError } from "../../utils/describe-error.js"
import { forbidCachingAndRewriting } from "../http/middleware/forbid-caching-and-rewriting.js"
import { ownerPageHeaders, securityHeaders } from "../http/middleware/security-headers.js"
import { createSetupRoutes } from "./setup-routes.js"
import type { HostingPlatform } from "./pages/setup-page.js"

/** The hosting platform whose dashboard the page can name, or undefined on every
 *  other kind of install. */
const installMethodToHostingPlatform = (
  installMethod: InstallMethod | undefined,
): HostingPlatform | undefined => {
  return installMethod === "render" || installMethod === "railway" ? installMethod : undefined
}

const startSetupServer = (): void => {
  // Validates the rest of the deployment's settings too, so a typo in an
  // optional variable surfaces here rather than after the user's sign-in.
  const config = loadConfig()
  const authToken = env.get("MCP_AUTH_TOKEN").required().asString().trim()
  // Setup mode has no members and no dashboard. Both settings are parsed only because the
  // full server refuses to start on a bad one.
  const memberSecrets = parseMemberSecrets({
    memberSecretsSetting: env.get("MEMBER_SECRETS").asString(),
    authToken,
  })
  parseDashboardPassword({
    dashboardPasswordSetting: env.get("DASHBOARD_PASSWORD").asString(),
    authToken,
    memberSecrets,
  })
  const port = env.get("PORT").default("8000").asPortNumber()
  // The loopback default keeps a run outside Docker reachable from this
  // machine only. The Dockerfile sets HOST=0.0.0.0 for both images.
  const host = env.get("HOST").default("127.0.0.1").asString()
  // Optional here — a template deploy derives it, a plain `docker run` may
  // not have set it yet — where server.ts requires it. A value server.ts would
  // refuse stops the server here, before the user types a password.
  const publicUrlSetting = env.get("PUBLIC_URL").asString()
  const publicUrl = publicUrlSetting ? parsePublicUrl(publicUrlSetting) : undefined
  // The Sync client's credential file. obsidian-headless resolves its config
  // home the same way: XDG_CONFIG_HOME, else $HOME/.config.
  const configHome =
    env.get("XDG_CONFIG_HOME").asString() || join(env.get("HOME").required().asString(), ".config")
  const tokenFilePath = join(configHome, "obsidian-headless", "auth_token")
  // Override exists for the boot tests, which point it at a stub inside the
  // container; the production value is the default.
  const obsidianApiBaseUrl = env
    .get("OBSIDIAN_API_URL")
    .default("https://api.obsidian.md")
    .asUrlString()
  const vaultName = env.get("VAULT_NAME").asString()?.trim() || undefined
  const vaultPassword = env.get("VAULT_PASSWORD").asString() || undefined
  // init-obsidian-login sets this value when the saved login keeps failing.
  const savedLoginFailed = env.get("SETUP_REASON").asString() === "login-failed"
  const hostingPlatform = installMethodToHostingPlatform(config.installMethod)

  // An https address takes a browser that came in over plain http to the
  // encrypted page. A localhost one would send a client on another computer
  // to itself, so there the path alone keeps it on the address it used.
  const setupUrl = publicUrl?.protocol === "https:" ? new URL("/setup", publicUrl).href : "/setup"

  const app = express()
  // First, so a response that later middleware ends early, such as an error
  // or a redirect, carries the headers too.
  app.use(securityHeaders)
  app.disable("x-powered-by")
  // Setup mode serves sign-in forms and their results, so no response may be cached.
  app.use(forbidCachingAndRewriting)
  // These headers would stop apps from signing in, but no app can sign in while setup
  // mode runs, so every response can carry them.
  app.use(ownerPageHeaders)
  // Trust one hop per proxy the deployment controls, never Express's blanket
  // `true`, which would let any client claim any IP through an appended header.
  app.set("trust proxy", config.trustProxyHops)

  const resolveClientIp = createClientIpResolver({
    trustForwardedHops: config.trustForwardedHops,
    trustCdnClientIpHeader: config.trustCdnClientIpHeader,
  })

  // Healthy on purpose: the platform's health check must pass for the
  // setup page to be reachable at all. `mode` tells the last page's
  // poll — and any curious client — that this is not the full server yet.
  app.get("/healthz", (_req: Request, res: Response) => {
    res.json({ ok: true, mode: "setup" })
  })

  app.use(
    createSetupRoutes({
      authToken,
      publicUrl,
      vaultName,
      vaultPassword,
      tokenFilePath,
      obsidianApiBaseUrl,
      savedLoginFailed,
      hostingPlatform,
      resolveClientIp,
      onSetupComplete: () => {
        logger.info("setup server exiting for restart")
        process.exit(0)
      },
      logger,
    }),
  )

  // Browsers visiting the service URL land here and should see the setup
  // page, not a raw JSON error. API clients (Accept: */* from fetch/curl,
  // or application/json) still get the machine-readable 503.
  app.use((req: Request, res: Response) => {
    const acceptHeader = req.headers.accept ?? ""
    const browserGet = req.method === "GET" && /\btext\/html\b/.test(acceptHeader)

    if (browserGet) {
      res.redirect(302, setupUrl)
      return
    }
    res.status(503).json({ error: "setup required", setup_url: setupUrl })
  })

  app.use(createErrorHandler({ resolveClientIp }))

  // Express 5 reports a bind failure (EADDRINUSE, EACCES) through the
  // callback's error argument — it registers the callback as the server's
  // 'error' listener — so an unchecked callback would log "started" and
  // leave a process that serves nothing.
  const httpServer = app.listen(port, host, (listenError?: Error) => {
    if (listenError) {
      logger.error("setup server failed to listen", {
        host,
        port,
        error: describeError(listenError),
      })
      process.exit(1)
    }
    logger.info("setup server started", { host, port, setupUrl })
  })
  httpServer.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS
}

// A config failure (loadConfig, the env reads above) throws before listen;
// log it the way server.ts does so the platform log carries one line the
// operator can search for, not a bare stack.
try {
  startSetupServer()
} catch (error) {
  logger.error("failed to start setup server", { error: describeError(error) })
  process.exit(1)
}
