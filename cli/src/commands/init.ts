import { join } from "node:path"

import type { DockerRunner, Mode } from "../adapters/docker.js"
import { envFile, type EnvWriteStatus } from "../adapters/env-file.js"
import type { Prompts } from "../adapters/prompts.js"
import { generateToken } from "../adapters/token.js"
import { validateVaultPath } from "../adapters/vault.js"
import { applyInstanceIdentity, applyPickedSettings } from "../rules/env-edits.js"
import { buildLocalEnv, buildRemoteEnv } from "../rules/env-templates.js"
import {
  detectMode,
  parseEnvValues,
  readEnvObsidianToken,
  validatePublicUrl,
  type EnvValues,
} from "../rules/env-values.js"
import {
  buildDaemonUnavailableMessage,
  buildLocalConnectMessage,
  buildRemoteConnectMessage,
  describeAuthTokenCopiedAfterStart,
  describeComposeFileStart,
  describeUncheckedNameStart,
  vaultCortexCommand,
  type AuthTokenDisplay,
  type StartOfferStatus,
} from "../rules/messages.js"
import { authTokenCopy, type AutoCopyDeps, type AutoCopyFlags } from "../steps/auth-token-copy.js"
import { containerStart } from "../steps/container-start.js"
import {
  DEFAULT_TARGET_DIR,
  describeInstallFolderProblem,
  resolveDeployment,
  resolveTargetDir,
  type Deployment,
} from "../steps/deployment.js"
import { resolveInstanceIdentity } from "../steps/instance-identity.js"
import { captureObsidianToken } from "../steps/obsidian-sign-in.js"
import { askOptionalSettings } from "../steps/optional-settings.js"
import { chooseVault } from "../steps/vault-choice.js"

export type InitFlags = AutoCopyFlags & {
  mode?: string
  vaultPath?: string
  dir?: string
  /** INSTANCE_NAME for this install, skipping the name-in-use prompt. */
  instanceName?: string
  /** Host PORT for this install. */
  port?: string
  yes?: boolean
}

export type InitDeps = AutoCopyDeps & {
  prompts: Prompts
  docker: DockerRunner
  fetchFn: typeof fetch
  /** The platform init runs on. Defaults to this process's platform. */
  platform?: NodeJS.Platform
}

const isMode = (value: string): value is Mode => value === "local" || value === "remote"

const askMode = (prompts: Prompts): Promise<Mode> => {
  return prompts.select(
    "How do you want to run Vault Cortex?",
    [
      {
        value: "local",
        label: "Local",
        hint: "Docker on this machine, bind-mounted vault",
      },
      {
        value: "remote",
        label: "Remote",
        hint: "VPS + Obsidian Sync, access from anywhere",
      },
    ],
    "local",
  )
}

/**
 * Offers to sign in to the Obsidian account and capture the Sync token.
 * Returns the captured token string, or undefined when the user declines
 * or the capture fails (the caller falls back to any token already in the
 * on-disk .env, or shows get-sync-token guidance).
 */
const offerSyncTokenCapture = async (
  prompts: Prompts,
  fetchFn: typeof fetch,
): Promise<string | undefined> => {
  prompts.log(
    "Your server needs an Obsidian Sync token to access your vault.\n" +
      "You can sign in to your Obsidian account now to generate one.",
  )
  const runNow = await prompts.confirm("Generate the token now?", true)

  if (!runNow) return undefined
  return captureObsidianToken({ prompts, fetchFn })
}

/**
 * Asks for the vault path, recursing to re-prompt until it gets a usable
 * answer. A path that doesn't exist is a hard error (likely a typo); a
 * directory without .obsidian/ is only a soft warning, because vault-cortex
 * works on any folder of Markdown files — the confirm (defaulting to yes)
 * exists to catch mistyped paths, not to block non-Obsidian folders.
 */
const askVaultPath = async (prompts: Prompts, platform: NodeJS.Platform): Promise<string> => {
  const answer = await prompts.text("Path to your Obsidian vault:", {
    placeholder:
      platform === "win32" ? "C:\\Users\\you\\Documents\\MyVault" : "/Users/you/Documents/MyVault",
  })
  const validation = validateVaultPath(answer, platform)

  if (validation.kind === "error") {
    prompts.error(validation.message)
    return askVaultPath(prompts, platform)
  }
  if (validation.kind === "warn") {
    const useAnyway = await prompts.confirm(`${validation.message} Use it anyway?`, true)

    if (!useAnyway) return askVaultPath(prompts, platform)
  }
  return validation.path
}

/**
 * The vault path from --vault-path, or from the prompt when the flag is
 * missing or unusable. Undefined when --yes got an unusable path: there is no
 * prompt to fall back to, so the run stops on the reported error. runInit has
 * already refused --yes without --vault-path.
 */
const resolveVaultPath = async (
  flags: InitFlags,
  context: { prompts: Prompts; platform: NodeJS.Platform },
): Promise<string | undefined> => {
  const { prompts, platform } = context

  if (flags.vaultPath === undefined) return askVaultPath(prompts, platform)
  const validation = validateVaultPath(flags.vaultPath, platform)

  // A warn-level flag path (no .obsidian/) is accepted without the confirm a
  // prompted path gets — passing the flag is already an explicit choice.
  if (validation.kind !== "error") return validation.path
  if (flags.yes) {
    prompts.error(validation.message)
    return undefined
  }

  // Reported before the prompt, or the flag would look silently ignored.
  prompts.error(`--vault-path: ${validation.message}`)
  return askVaultPath(prompts, platform)
}

const askTargetDir = async (prompts: Prompts): Promise<string> => {
  return await prompts.text("Where should I put the config files?", {
    defaultValue: DEFAULT_TARGET_DIR,
    placeholder: DEFAULT_TARGET_DIR,
  })
}

/** Re-prompts until the answer is a PUBLIC_URL the server accepts. */
const askPublicUrl = async (prompts: Prompts): Promise<string> => {
  const answer = await prompts.text(
    "Public base URL clients will use to reach this server (no /mcp — it's added for you):",
    {
      placeholder: "https://vault.example.com",
    },
  )
  const result = validatePublicUrl(answer)

  if (result.kind === "error") {
    prompts.error(result.message)
    return askPublicUrl(prompts)
  }
  return result.url
}

/** Non-interactive conflict policy: always keep the existing file. */
const neverOverwrite = async (): Promise<boolean> => false

/** Interactive conflict policy: ask about a differing .env, defaulting to keep. */
const confirmOverwrite = (prompts: Prompts): (() => Promise<boolean>) => {
  return () => prompts.confirm(".env already exists and differs — overwrite?", false)
}

/** The target folder's .env values, or undefined when it has no .env yet. */
const readTargetEnvValues = (targetDir: string): EnvValues | undefined => {
  const envContent = envFile.read(join(targetDir, ".env"))
  return envContent === undefined ? undefined : parseEnvValues(envContent)
}

const readTargetObsidianToken = (targetDir: string): string | undefined => {
  const envValues = readTargetEnvValues(targetDir)
  return envValues && readEnvObsidianToken(envValues)
}

/**
 * The refusal for a folder whose .env belongs to the other mode's install:
 * start, restart and upgrade read the mode from that file, so a re-run must
 * not write the other mode's settings over it or start the other image.
 */
const describeModeMismatch = (params: { targetDir: string; mode: Mode }): string | undefined => {
  const { targetDir, mode } = params
  const envValues = readTargetEnvValues(targetDir)

  if (!envValues) return undefined
  const existingMode = detectMode(envValues)

  if (existingMode === mode) return undefined
  // detectMode reads any .env without a Sync token as local, but only a file
  // init wrote has MCP_AUTH_TOKEN; another app's .env gets the usual re-run question.
  const writtenByInit = envValues.has("MCP_AUTH_TOKEN")

  if (!writtenByInit) return undefined
  return (
    `${targetDir} holds a ${existingMode} install, and this run sets up a ${mode} one.\n` +
    `To start the existing install: ${vaultCortexCommand("start", targetDir)}\n` +
    `To set up a ${mode} install, run init again with another --dir.`
  )
}

/**
 * The absolute install folder, from --dir or the prompt, or undefined after
 * reporting why init can't use it.
 */
const resolveInitTarget = async (
  params: { requestedDir: string | undefined; mode: Mode },
  prompts: Prompts,
): Promise<string | undefined> => {
  const { requestedDir, mode } = params
  const targetDir = resolveTargetDir(requestedDir ?? (await askTargetDir(prompts)))
  const targetDirProblem =
    describeInstallFolderProblem(targetDir) ?? describeModeMismatch({ targetDir, mode })

  if (!targetDirProblem) return targetDir
  prompts.error(targetDirProblem)
  return undefined
}

/**
 * Re-init guard, fired the moment the target dir is known (prompt answer or
 * --dir flag): an existing .env there means a live deployment, so the flow
 * checks intent before any further questions are spent — re-running init over
 * a deployment is usually an accident, and settings changes belong to
 * `configure`. Declining (the default) backs out with pointers; accepting
 * continues, still protected by the overwrite confirm at write time.
 */
const confirmReinitOverExistingEnv = async (
  targetDir: string,
  prompts: Prompts,
): Promise<boolean> => {
  if (envFile.read(join(targetDir, ".env")) === undefined) return true
  prompts.log(`Found an existing deployment in ${targetDir}.`)
  const reinitAnyway = await prompts.confirm("Re-run setup for this directory anyway?", false)

  if (reinitAnyway) return true
  // No outro here, because declining exits 0 and runInit prints the closing
  // outro.
  prompts.log(
    `Nothing changed. To adjust settings instead: ${vaultCortexCommand("configure", targetDir)}`,
  )
  return false
}

const ENV_WRITE_VERBS: Readonly<Record<EnvWriteStatus, string>> = {
  created: "created",
  overwritten: "overwritten",
  kept: "kept existing file (new content NOT written)",
}

/**
 * Writes this run's .env and reports what happened. Returns false when an
 * existing .env was kept: this run's generated token was not saved, and the
 * server reads only that file, so a client given the token would fail auth.
 */
const writeGeneratedEnv = async (
  params: {
    targetDir: string
    envContent: string
    publicUrlWarning: string | undefined
    resolveConflict: () => Promise<boolean>
  },
  prompts: Prompts,
): Promise<boolean> => {
  const { targetDir, envContent, publicUrlWarning, resolveConflict } = params
  const writeStatus = await envFile.write({ targetDir, envContent }, resolveConflict)
  prompts.log(`${targetDir}/.env — ${ENV_WRITE_VERBS[writeStatus]}`)

  // The warning is about the text this run generated, so a kept .env gets none.
  if (writeStatus === "kept") return false
  prompts.log("Generated MCP auth token (saved to .env).")

  if (publicUrlWarning) prompts.warn(publicUrlWarning)
  return true
}

/**
 * The start offer's question. docker run refuses a name an existing container
 * already holds, so a yes replaces that container the way `start` does, and
 * the question says so.
 */
const buildStartQuestion = (params: {
  instanceName: string
  hasContainer: boolean
  besideComposeFile: boolean
}): string => {
  const { instanceName, hasContainer, besideComposeFile } = params

  if (besideComposeFile) return "Start the server now with the CLI?"
  if (!hasContainer) return "Start the server now?"
  return `Start the server now? This stops and replaces the existing "${instanceName}" container. Its data volumes are kept.`
}

/**
 * Offers to start the container when these checks pass, in this order. A
 * failed one prints what to do next, and init still exits 0:
 * 1. Docker is running, asked here so the message can name the start command;
 * 2. the name was checked for another install;
 * 3. the CLI may run the install.
 * It calls start, not recreate, because init prints the outcome in its connect
 * message, setup mode included. Returns the start sequence's outcome,
 * "not-started" when it never ran, or "refused" for an install start would
 * refuse too.
 */
const offerDockerRun = async (
  params: { deployment: Deployment; nameChecked: boolean },
  deps: InitDeps,
): Promise<StartOfferStatus> => {
  const { deployment, nameChecked } = params
  const { targetDir, instanceName } = deployment
  const { prompts, docker } = deps
  const daemonStatus = docker.daemonStatus()

  if (daemonStatus !== "running") {
    prompts.warn(
      buildDaemonUnavailableMessage({
        daemonStatus,
        startCommand: vaultCortexCommand("start", targetDir),
      }),
    )
    return "not-started"
  }
  // Docker can answer by now, but the question below would then offer to
  // replace a container init never showed, and enter accepts it.
  if (!nameChecked) {
    prompts.warn(describeUncheckedNameStart({ instanceName, targetDir }))
    return "not-started"
  }
  const manager = containerStart.resolveStartableManager(deployment, deps)

  // resolveStartableManager has already printed the refusal.
  if (!manager) return "refused"
  const { container } = manager
  const besideComposeFile = manager.kind === "compose-file"

  if (besideComposeFile) prompts.warn(describeComposeFileStart(targetDir))
  // Beside a Compose file, enter keeps Compose in charge: the warning above
  // the question would not stop someone who presses enter without reading it.
  const startNow = await prompts.confirm(
    buildStartQuestion({ instanceName, hasContainer: Boolean(container), besideComposeFile }),
    !besideComposeFile,
  )

  if (!startNow) return "not-started"
  return containerStart.start(
    {
      deployment,
      container,
      healthWaitLabel: "Waiting for the server to come up (first run may take a moment)",
    },
    deps,
  )
}

/**
 * How the connect message gives the user the auth token. An AI agent that runs
 * init keeps what it prints, so the token itself is shown only when all three
 * hold:
 * - this run saved the token; a kept .env holds a different one;
 * - no clipboard program is found, as on a server over SSH, so copy-auth-token
 *   would have nothing to try;
 * - someone answered the questions at a terminal. An agent usually runs --yes
 *   or reads the output from a pipe.
 */
const chooseAuthTokenDisplay = (
  params: { token: string; envWritten: boolean; tokenCopied: boolean; flags: InitFlags },
  deps: InitDeps,
): AuthTokenDisplay => {
  const { token, envWritten, tokenCopied, flags } = params
  const kind = envWritten ? "saved" : "kept"

  if (tokenCopied) return { kind, clipboard: "token-copied" }
  if (deps.clipboard.hasProgram()) return { kind, clipboard: "found" }
  const answeredAtTerminal = deps.outputIsTerminal && !flags.yes

  if (envWritten && answeredAtTerminal) return { kind: "shown", token }
  return { kind, clipboard: "not-found" }
}

/**
 * Ends either flow: copies the auth token when the server is running, prints
 * the connect message, and says last that the token was copied, so the user
 * sees it below the long message.
 */
const copyTokenAndPrintConnectMessage = (
  params: {
    targetDir: string
    startStatus: StartOfferStatus
    token: string
    envWritten: boolean
    flags: InitFlags
    buildMessage: (authToken: AuthTokenDisplay) => string
  },
  deps: InitDeps,
): void => {
  const { targetDir, startStatus, token, envWritten, flags, buildMessage } = params
  const { prompts } = deps
  const tokenCopied =
    startStatus === "running" && authTokenCopy.copyAfterStart({ targetDir, flags }, deps)
  prompts.print(
    buildMessage(chooseAuthTokenDisplay({ token, envWritten, tokenCopied, flags }, deps)),
  )

  if (tokenCopied) prompts.success(describeAuthTokenCopiedAfterStart(targetDir))
}

// Local flow: resolve vault path → resolve target dir → generate token →
// write .env → optionally start the container → print connect instructions.
// Returns a process exit code.
const runLocalInit = async (flags: InitFlags, deps: InitDeps): Promise<number> => {
  const { prompts } = deps
  const platform = deps.platform ?? process.platform
  const vaultPath = await resolveVaultPath(flags, { prompts, platform })

  if (!vaultPath) return 1
  const requestedDir = flags.dir ?? (flags.yes ? DEFAULT_TARGET_DIR : undefined)
  const targetDir = await resolveInitTarget({ requestedDir, mode: "local" }, prompts)

  if (!targetDir) return 1

  // --yes skips the guard: it's non-interactive by contract, and its own
  // conflict policy (refuse to overwrite, exit 1) already protects the dir.
  if (!flags.yes) {
    const continueReinit = await confirmReinitOverExistingEnv(targetDir, prompts)

    if (!continueReinit) return 0
  }

  const identityResult = await resolveInstanceIdentity({ mode: "local", targetDir, flags }, deps)

  if (identityResult.kind === "exit") return 1

  const mcpAuthToken = generateToken()
  // A vault on a Windows drive needs WINDOWS_MODE for re-indexing and for
  // creating and moving files through Docker Desktop.
  // Under WSL, Node reports linux, so a WSL user sets it by hand.
  const windowsMode = platform === "win32"
  const identityEnv = applyInstanceIdentity(
    buildLocalEnv({ mcpAuthToken, vaultPath, windowsMode }),
    identityResult.identity,
  )

  // Guided optional settings: the chooser reads current values from the
  // generated defaults; enter with nothing picked keeps them all. --yes
  // skips the chooser (non-interactive by contract). An existing .env does
  // NOT skip it: every interactive path here passed the re-init guard, so the
  // user asked for a full re-run — the answers land in the regenerated file
  // when they overwrite at the conflict prompt (keeping it discards them,
  // which the write report states). In-place edits stay configure's job.
  const pickedSettings: Record<string, string> = flags.yes
    ? {}
    : await askOptionalSettings(
        {
          mode: "local",
          envContent: identityEnv.envContent,
          portsInUse: identityResult.portsInUse,
        },
        prompts,
      )
  const { envContent, publicUrlWarning } = applyPickedSettings(identityEnv, pickedSettings)

  // Conflict policy: an existing .env prompts (default keep). --yes never
  // overwrites — an existing .env becomes an exit-1 below, leaving it untouched.
  const resolveConflict = flags.yes ? neverOverwrite : confirmOverwrite(prompts)
  const envWritten = await writeGeneratedEnv(
    { targetDir, envContent, publicUrlWarning, resolveConflict },
    prompts,
  )

  if (flags.yes && !envWritten) {
    prompts.error("The existing .env differs — refusing to overwrite in --yes mode.")
    return 1
  }
  // A kept .env holds its own WINDOWS_MODE, so only a written one is reported.
  if (windowsMode && envWritten) {
    prompts.log(
      "Wrote WINDOWS_MODE=true to .env, because init is running on Windows: a vault on a C: drive needs it for file watching and moves through Docker Desktop.",
    )
  }

  // The .env on disk decides what starts, with start's own checks: a kept
  // file may hold another name, port, vault folder or PUBLIC_URL than this run's.
  const deployment = resolveDeployment(targetDir, prompts)

  if (!deployment) return 1
  const { instanceName, publicUrl } = deployment

  // --yes is for scripts/CI, so it never starts Docker.
  const startStatus: StartOfferStatus = flags.yes
    ? "not-started"
    : await offerDockerRun({ deployment, nameChecked: identityResult.nameChecked }, deps)
  copyTokenAndPrintConnectMessage(
    {
      targetDir,
      startStatus,
      token: mcpAuthToken,
      envWritten,
      flags,
      buildMessage: (authToken) =>
        buildLocalConnectMessage({ targetDir, instanceName, authToken, startStatus, publicUrl }),
    },
    deps,
  )
  return 0
}

// Remote flow (VPS + Obsidian Sync): resolve target dir → PUBLIC_URL →
// Obsidian Sync token (sign in via the Obsidian API) → VAULT_NAME and any
// E2E vault password, picked from the account's vaults when a token is at
// hand → generate token → write .env → optionally start → print connect
// instructions. Always interactive — the sync-token step can't be defaulted.
const runRemoteInit = async (flags: InitFlags, deps: InitDeps): Promise<number> => {
  const { prompts, fetchFn } = deps

  const targetDir = await resolveInitTarget({ requestedDir: flags.dir, mode: "remote" }, prompts)

  if (!targetDir) return 1

  const continueReinit = await confirmReinitOverExistingEnv(targetDir, prompts)

  if (!continueReinit) return 0

  // Before the public URL prompt, so a second install's port is chosen before
  // the user types the URL that reaches it.
  const identityResult = await resolveInstanceIdentity({ mode: "remote", targetDir, flags }, deps)

  if (identityResult.kind === "exit") return 1

  const publicUrl = await askPublicUrl(prompts)

  // Sign in to Obsidian and capture the Sync token directly via the API.
  // When the user declines or capture fails, fall back to any token already
  // in the on-disk .env (a re-init over an existing deployment). Only show
  // the sign-in guidance when neither source has a token.
  const capturedToken = await offerSyncTokenCapture(prompts, fetchFn)
  const syncToken = capturedToken ?? readTargetObsidianToken(targetDir)

  if (!syncToken) {
    prompts.log(
      "No Sync token to save in .env — if the server asks for a sign-in, the steps printed at the end say how, or add a token with:\n" +
        `  ${vaultCortexCommand("get-sync-token", targetDir)}`,
    )
  }

  // syncToken, from this sign-in or the existing .env, is the token the
  // generated .env holds, so the list shows the vaults the server can sync.
  const { vaultName, vaultPassword } = await chooseVault({ syncToken }, { prompts, fetchFn })

  const mcpAuthToken = generateToken()
  const identityEnv = applyInstanceIdentity(
    buildRemoteEnv({
      mcpAuthToken,
      publicUrl,
      obsidianAuthToken: syncToken,
      vaultName,
      vaultPassword,
    }),
    identityResult.identity,
  )

  // Guided optional settings, mirroring the local flow — remote also offers
  // SYNC_MODE. Remote init is always interactive (no --yes), and any existing
  // .env passed the re-init guard — a consented re-run gets the full setup,
  // chooser included (see the local flow's comment for the overwrite/keep
  // semantics).
  const pickedSettings = await askOptionalSettings(
    {
      mode: "remote",
      envContent: identityEnv.envContent,
      portsInUse: identityResult.portsInUse,
    },
    prompts,
  )
  const { envContent, publicUrlWarning } = applyPickedSettings(identityEnv, pickedSettings)
  const envWritten = await writeGeneratedEnv(
    { targetDir, envContent, publicUrlWarning, resolveConflict: confirmOverwrite(prompts) },
    prompts,
  )

  if (capturedToken && !envWritten) {
    prompts.warn(
      `The Sync token from this sign-in wasn't saved, because ${targetDir}/.env was kept. To add it, run:\n` +
        `  ${vaultCortexCommand("get-sync-token", targetDir)}`,
    )
  }
  // Same on-disk checks as the local flow; the server reads only the file,
  // so a kept file's PUBLIC_URL wins over this run's prompt.
  const deployment = resolveDeployment(targetDir, prompts)

  if (!deployment) return 1
  const { instanceName, publicUrl: effectivePublicUrl } = deployment

  // Started without a Sync token in .env, the container keeps a login saved
  // on its volume, or serves its sign-in page; the closing message covers both.
  const startStatus = await offerDockerRun(
    { deployment, nameChecked: identityResult.nameChecked },
    deps,
  )
  // From the file, like PUBLIC_URL: a token captured this run is not in a kept .env.
  const hasObsidianToken = Boolean(readTargetObsidianToken(targetDir))
  copyTokenAndPrintConnectMessage(
    {
      targetDir,
      startStatus,
      token: mcpAuthToken,
      envWritten,
      flags,
      buildMessage: (authToken) =>
        buildRemoteConnectMessage({
          targetDir,
          instanceName,
          authToken,
          publicUrl: effectivePublicUrl,
          startStatus,
          hasObsidianToken,
        }),
    },
    deps,
  )
  return 0
}

export const runInit = async (flags: InitFlags, deps: InitDeps): Promise<number> => {
  const { prompts } = deps

  if (flags.mode !== undefined && !isMode(flags.mode)) {
    prompts.error(`Unknown mode "${flags.mode}" — expected "local" or "remote".`)
    return 1
  }
  if (flags.yes && flags.mode === "remote") {
    prompts.error("--yes only supports local mode — remote setup needs interactive token prompts.")
    return 1
  }
  if (flags.yes && flags.vaultPath === undefined) {
    prompts.error("--yes requires --vault-path.")
    return 1
  }

  prompts.intro("vault-cortex init")

  // Mode resolution: explicit --mode wins; --yes implies local; otherwise
  // ask, defaulting to local — it's the simpler activation path.
  const mode: Mode = flags.mode ?? (flags.yes ? "local" : await askMode(prompts))

  const exitCode =
    mode === "local" ? await runLocalInit(flags, deps) : await runRemoteInit(flags, deps)

  if (exitCode === 0) prompts.outro("Done.")
  return exitCode
}
