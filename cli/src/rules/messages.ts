/** Text the CLI prints: the container-runtime guidance, the command lines it
 *  tells the user to run, the connect messages, and the member commands'
 *  refusals and outcomes. */

import { styleText } from "node:util"

import type { DaemonStatus, InstallFolder, Mode } from "../adapters/docker.js"
import type { ComposeFormProblem } from "./compose-env-form.js"
import { listComposeModes, type ContainerInstall } from "./install-list.js"

/**
 * How a start ended:
 * - "running": the full server answers /healthz;
 * - "setup": the :remote image answers from its Sync sign-in page;
 * - "restarting": the container exited twice during the wait;
 * - "starting": the wait ran out with no answer;
 * - "not-started": a check or `docker run` failed, or no start was made.
 */
export type StartStatus = "running" | "setup" | "restarting" | "starting" | "not-started"

// Connect instructions are printed as plain text (not a clack note box) so the
// terminal soft-wraps long commands instead of hard-wrapping them behind a
// "│ " border. A boxed command can't be copied without dragging in the border
// characters, which then break the paste in a shell. Styling here is
// display-only: ANSI escape codes are never part of a terminal text selection,
// so a colored URL or token still copies clean.
type TextStyle = Parameters<typeof styleText>[0]

// Strip styling when stdout isn't a color TTY (piped output, CI) or NO_COLOR
// is set (any value, including empty — per the NO_COLOR spec) so
// captured/redirected output stays plain — no stray escape codes in copied
// commands or logs.
const paint = (style: TextStyle, text: string): string =>
  process.stdout.isTTY && !("NO_COLOR" in process.env) ? styleText(style, text) : text

// The connect message is framed by a top and a bottom rule only. With no side
// border, every line between them still copies clean. 56 columns keeps a rule
// inside an 80-column terminal.
const RULE_WIDTH = 56

const topRule = (label: string): string => {
  const labelPart = `╭── ${label} `
  const fillWidth = Math.max(0, RULE_WIDTH - labelPart.length - "╮".length)
  return paint("dim", `${labelPart}${"─".repeat(fillWidth)}╮`)
}

const bottomRule = (): string => paint("dim", `╰${"─".repeat(RULE_WIDTH - "╰╯".length)}╯`)

const sectionRule = (label: string): string => {
  const labelPart = `── ${label} `
  const fillWidth = Math.max(0, RULE_WIDTH - labelPart.length)
  return paint("dim", `${labelPart}${"─".repeat(fillWidth)}`)
}

/**
 * Per-platform install pointer — a docs link only, no install method
 * suggestions: the CLI doesn't install anything, so the official docs (which
 * cover every method) are the hand-off. Peers are named in the message above
 * this line.
 */
const dockerInstallLine = (platform: NodeJS.Platform): string => {
  if (platform === "darwin" || platform === "win32") {
    return "Install Docker Desktop: https://docs.docker.com/get-docker/"
  }
  return "Install Docker Engine: https://docs.docker.com/engine/install/"
}

/**
 * The fix for a runtime that refuses this user. Docker Engine on Linux
 * grants access through the docker group, and Docker Desktop on Windows
 * through the docker-users group; other runtimes and platforms differ, so
 * they get the general docs link.
 */
const permissionFixLines = (platform: NodeJS.Platform): string => {
  if (platform === "linux") {
    return (
      "With Docker Engine, add your user to the docker group, then log out and back in:\n" +
      "  sudo usermod -aG docker $USER\n" +
      "Details: https://docs.docker.com/engine/install/linux-postinstall/"
    )
  }
  if (platform === "win32") {
    return (
      "With Docker Desktop, add your user to the docker-users group, then sign out and back in:\n" +
      "  net localgroup docker-users <your user name> /add\n" +
      "Details: https://docs.docker.com/desktop/setup/install/windows-install/"
    )
  }
  return `Check that your user may use your container runtime.\n${dockerInstallLine(platform)}`
}

/**
 * The guidance for a container runtime that is stopped, absent or refusing
 * this user:
 * - a missing runtime gets install guidance rather than an instruction to
 *   start something that isn't installed;
 * - a refusal gets the access fix, since the runtime may well be running;
 * - with a start command, the message ends by telling the user to run it once
 *   the runtime is up; without one, it ends at the guidance;
 * - platform is a defaulted param so each platform's install line is testable.
 */
export const buildDaemonUnavailableMessage = (params: {
  daemonStatus: Exclude<DaemonStatus, "running">
  startCommand?: string
  platform?: NodeJS.Platform
}): string => {
  const { daemonStatus, startCommand, platform = process.platform } = params

  switch (daemonStatus) {
    case "not-installed": {
      const nextStep = startCommand ? `\nThen start the server with:\n  ${startCommand}` : ""
      return (
        "No container runtime found — the server runs in Docker, so you need\n" +
        "Docker or a Docker-compatible runtime (OrbStack, Colima, Podman).\n" +
        `${dockerInstallLine(platform)}${nextStep}`
      )
    }
    case "not-running": {
      const startRuntimeLines =
        "Container runtime not running — start Docker Desktop, Colima,\n" +
        "OrbStack, or another Docker-compatible runtime"

      // On Linux the Docker Engine line comes before the start command, so the
      // command the user runs last is the one the message ends on.
      if (platform === "linux") {
        const thenRunLines = startCommand ? `\nThen run:\n  ${startCommand}` : ""
        return (
          `${startRuntimeLines}.\n` +
          `With Docker Engine on Linux: sudo systemctl start docker${thenRunLines}`
        )
      }
      const nextStep = startCommand ? `, then run:\n  ${startCommand}` : "."
      return `${startRuntimeLines}${nextStep}`
    }
    case "permission-denied": {
      const nextStep = startCommand ? `\nThen start the server with:\n  ${startCommand}` : ""
      return (
        "The container runtime refused access to this user (permission denied).\n" +
        `${permissionFixLines(platform)}${nextStep}`
      )
    }
  }
}

/**
 * The short warning configure gives when its settings are saved but no
 * runtime is up to apply them. The command it points at prints the full
 * install or start guidance when run.
 */
export const buildSettingsSavedWithoutRuntimeMessage = (params: {
  daemonStatus: Exclude<DaemonStatus, "running">
  restartHint: string
}): string => {
  const { daemonStatus, restartHint } = params

  switch (daemonStatus) {
    case "not-installed":
      return `No container runtime found — settings saved.\n${restartHint}`
    case "not-running":
      return `Container runtime not running — settings saved.\n${restartHint}`
    case "permission-denied":
      return `The container runtime refused access to this user — settings saved.\n${restartHint}`
  }
}

type CliCommand =
  | "init"
  | "start"
  | "restart"
  | "configure"
  | "upgrade"
  | "down"
  | "logs"
  | "list"
  | "get-sync-token"
  | `member add ${string}`
  | `member remove ${string}`

/**
 * Matches a folder path or a member's name that stays literal inside quotes in
 * every shell a printed command may be pasted into (sh, bash, zsh, fish, tcsh,
 * PowerShell and cmd.exe): letters, digits, accents, spaces and plain
 * punctuation. Double quotes of any kind, `$`, backticks, `%`, `!` and control
 * characters each change a path's meaning in one of those shells. So do single
 * quotes and backslashes outside the double quotes Windows uses.
 */
const SHELL_SAFE_TEXT = /^[\p{L}\p{N}\p{M} ._,+=@~:/()[\]{}#&-]+$/u

/**
 * SHELL_SAFE_TEXT with the backslash, the separator in Windows paths, and
 * the straight and curly apostrophes, which double quotes keep literal.
 */
const SHELL_SAFE_WINDOWS_TEXT = /^[\p{L}\p{N}\p{M} ._,+=@~:/\\'’()[\]{}#&-]+$/u

/** Printed in place of a folder path that no single quoting keeps literal in every shell. */
const INSTALL_FOLDER_PLACEHOLDER = "<install folder>"

/** Printed in place of a member's name that no single quoting keeps literal in every shell. */
const MEMBER_NAME_PLACEHOLDER = "<name>"

/**
 * Quotes a folder path or a member's name for the shell the user pastes a
 * printed command into: single quotes on macOS and Linux, and double quotes on
 * Windows, the only quoting cmd.exe understands. Text no quoting keeps literal
 * prints as `placeholder`.
 */
const quoteForShell = (params: {
  text: string
  placeholder: string
  platform: NodeJS.Platform
}): string => {
  const { text, placeholder, platform } = params
  const onWindows = platform === "win32"
  const shellSafeText = onWindows ? SHELL_SAFE_WINDOWS_TEXT : SHELL_SAFE_TEXT

  if (!shellSafeText.test(text)) return placeholder
  return onWindows ? `"${text}"` : `'${text}'`
}

/**
 * The command line a message tells the user to run, pinned to the latest
 * release. These lines are meant to be copy-pasted into a shell, so targetDir
 * is quoted for it.
 */
export const vaultCortexCommand = (
  command: CliCommand,
  targetDir?: string,
  platform: NodeJS.Platform = process.platform,
): string => {
  const dirOption = targetDir
    ? ` --dir ${quoteForShell({ text: targetDir, placeholder: INSTALL_FOLDER_PLACEHOLDER, platform })}`
    : ""
  return `npx vault-cortex@latest ${command}${dirOption}`
}

/** Each mode's setup guide, which covers both CLI and Compose installs. */
const SETUP_GUIDE_URLS: Readonly<Record<Mode, string>> = {
  local: "https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md",
  remote: "https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md",
}

/** The guides' Updating section, followed by Restart and Stop: a Compose install's commands. */
const UPDATING_SECTION = "#updating"

/** The guides' Restart section, whose note says how a Compose install applies a changed .env. */
const RESTART_SECTION = "#restart"

/** The guides' section on giving each person their own member secret. */
const SHARING_SECTION = "#sharing-a-vault-with-several-people"

/** The guides' section on what an upload link needs and which files it takes. */
const UPLOAD_LINKS_SECTION = "#upload-links"

const ALL_MODES: ReadonlyArray<Mode> = ["local", "remote"]

/**
 * Said wherever a message names a Compose install. Start, restart and upgrade
 * on a Compose install's folder re-create its container as a CLI one, which
 * `docker compose up` then refuses, so the message links the guide for each
 * mode given, and both guides when a mode is unknown.
 */
export const describeComposeManagement = (
  installModes: ReadonlyArray<ContainerInstall["mode"]>,
): string => {
  const guideModes = installModes.includes("unknown")
    ? ALL_MODES
    : ALL_MODES.filter((mode) => installModes.includes(mode))
  const guideLines = guideModes.map((mode) => {
    const modeLabel = `${mode}:`.padEnd(8)
    return `  ${modeLabel}${SETUP_GUIDE_URLS[mode]}${UPDATING_SECTION}`
  })
  return [
    "The vault-cortex commands can't manage a Compose install. Run docker compose in its folder, as the Updating, Restart and Stop sections of its setup guide show:",
    ...guideLines,
  ].join("\n")
}

/**
 * Printed as soon as the user turns upload links on, because that gives the
 * agent no tool while another setting or an older image hides it.
 * - Disabling vault_write_file hides the link tool too, because an upload goes
 *   through that tool's checks.
 * - The address ends the text so that no punctuation joins the link.
 */
export const buildUploadLinksAdvice = (mode: Mode): string => {
  return `If your agent doesn't get the vault_get_upload_link tool, check that:
  - file tools are on and read-only mode is off
  - DISABLED_TOOLS names neither that tool nor vault_write_file
  - the server is on the latest release
What an upload needs:
  ${SETUP_GUIDE_URLS[mode]}${UPLOAD_LINKS_SECTION}`
}

/**
 * Sends a user who may be in the wrong folder back to their install before a
 * message suggests a new one, which would get a new token and port.
 */
export const OTHER_FOLDER_HINT =
  `If you set up Vault Cortex in another folder, \`${vaultCortexCommand("list")}\` shows each install's folder. Pass that folder with --dir to manage a CLI install.\n` +
  describeComposeManagement(["unknown"])

/** Said when a command finds no .env in its folder. */
export const buildNoEnvFoundMessage = (targetDir: string): string => {
  return (
    `No .env found in ${targetDir}.\n` +
    `${OTHER_FOLDER_HINT}\n` +
    `To set up a new install here, run \`${vaultCortexCommand("init", targetDir)}\`.`
  )
}

export const NO_INSTALLS_FOUND_MESSAGE =
  "No containers from the Vault Cortex image, and no volumes named like an install's data, found on this machine."

export const INSTALL_LIST_FAILED_MESSAGE = "Docker could not list its containers and volumes."

/**
 * Where a CLI install's .env is, for a reader shown an install with no folder.
 * Only the CLI writes it there; a container started with `docker run` by hand
 * has its .env wherever that command ran.
 */
const CLI_DEFAULT_FOLDER_HINT =
  "A CLI install's folder is where its .env is: by default vault-cortex inside the folder you first ran init from."

/**
 * Said under the table when a container carries neither the CLI's folder label
 * nor Compose's: one an older CLI version created, or one started with
 * `docker run` by hand.
 */
export const UNKNOWN_FOLDER_NOTE =
  "Unknown manager and folder: a CLI install records its folder each time start, restart or upgrade re-creates it.\n" +
  CLI_DEFAULT_FOLDER_HINT

/** Said under the table when it shows volumes with no container. */
export const DATA_ONLY_NOTE =
  "Data only: volumes named like an install's data, with no container using them.\n" +
  "Another app's volumes can match, so check them with docker volume inspect before removing any."

/**
 * How to manage an install that `list` or init finds in another folder.
 * Running start, restart, upgrade or configure's restart on a Compose install's
 * folder re-creates its container as a CLI one, which `docker compose up` then
 * refuses, so the two are told apart.
 */
const MANAGE_FROM_FOLDER = "--dir for a CLI install, docker compose there for a Compose install"

export const LIST_OUTRO =
  "Manage an install from its folder: pass the folder as --dir when MANAGED BY says cli, and run docker compose there when it says compose."

/** Which tool manages an install, and from which folder, so the reader knows which way to manage it. */
const describeInstallFolder = (installFolder: InstallFolder): string => {
  switch (installFolder.managedBy) {
    case "cli":
      return `a CLI install in ${installFolder.path}`
    case "compose":
      return `a Compose install in ${installFolder.path}`
  }
}

/**
 * Said by init before it sets up a new install on a machine that already has
 * some, so a user who ran it from the wrong folder can stop and use the one
 * they meant.
 */
export const describeOtherInstalls = (
  containerInstalls: ReadonlyArray<ContainerInstall>,
): string => {
  const installLabels = containerInstalls.map((install) => {
    const installLabel = install.installFolder
      ? describeInstallFolder(install.installFolder)
      : "folder unknown"
    return `${install.instanceName} (${installLabel})`
  })

  // An install shown as "folder unknown" gives the user no folder to pass
  // with --dir, so the message adds where a CLI install's folder usually is.
  const hasInstallWithUnknownFolder = containerInstalls.some((install) => !install.installFolder)
  const composeModes = listComposeModes(containerInstalls)

  return [
    `This machine already has Vault Cortex installs: ${installLabels.join(", ")}.`,
    `To manage one of them instead, press Ctrl-C and use its folder: ${MANAGE_FROM_FOLDER}.`,
    ...(hasInstallWithUnknownFolder ? [CLI_DEFAULT_FOLDER_HINT] : []),
    ...(composeModes.length > 0 ? [describeComposeManagement(composeModes)] : []),
  ].join("\n")
}

/**
 * The question init asks when the name is taken, with how a user who ran init
 * from the wrong folder can stop and use that install instead. It names the
 * existing install's folder and manager when Docker knows them, links the
 * guide when Compose manages it, and otherwise says where a CLI install's
 * folder usually is.
 */
export const buildInUseNameQuestion = (params: {
  requestedName: string
  existingInstall: ContainerInstall | undefined
}): string => {
  const { requestedName, existingInstall } = params
  const installFolder = existingInstall?.installFolder

  if (!existingInstall || !installFolder) {
    return (
      `An install named "${requestedName}" already exists on this machine (its container or data volumes are here).\n` +
      `To use that install instead, press Ctrl-C and use its folder: ${MANAGE_FROM_FOLDER}.\n` +
      `${CLI_DEFAULT_FOLDER_HINT}\n` +
      "What should this install do?"
    )
  }
  const composeLines =
    installFolder.managedBy === "compose" ? [describeComposeManagement([existingInstall.mode])] : []

  return [
    `An install named "${requestedName}" already exists on this machine, as ${describeInstallFolder(installFolder)}.`,
    `To use that install instead, press Ctrl-C and use that folder: ${MANAGE_FROM_FOLDER}.`,
    ...composeLines,
    "What should this install do?",
  ].join("\n")
}

/** A problem in a .env value, with where to fix it. */
export const describeEnvFix = (params: { problem: string; targetDir: string }): string => {
  return `${params.problem} Fix it in ${params.targetDir}/.env.`
}

/**
 * The refusal of a container of another image under the install's name, which
 * no command may stop, remove or stream.
 */
export const describeForeignInstanceContainer = (params: {
  instanceName: string
  image: string
  envFilePath: string
}): string => {
  const { instanceName, image, envFilePath } = params
  return (
    `A container named "${instanceName}" runs ${image}, not Vault Cortex, so this command leaves it alone.\n` +
    `To keep this install's data, rename that container: docker rename ${instanceName} <new-name>\n` +
    `Or change INSTANCE_NAME in ${envFilePath}: the install then starts on new, empty volumes.`
  )
}

export const buildContainerRemovalFailedMessage = (instanceName: string): string => {
  return `Could not remove the container — check: docker rm -f ${instanceName}`
}

/**
 * The refusal when another container or program holds the install's port.
 * It runs before any removal, so the user's current server keeps running.
 */
export const buildPortTakenMessage = (params: {
  port: number
  targetDir: string
  /** The running container that publishes the port, when Docker named one. */
  containerName?: string
}): string => {
  const { port, targetDir, containerName } = params
  const holder = containerName
    ? `the "${containerName}" container publishes it`
    : "another program on this machine holds it"
  const waitLine = containerName
    ? ""
    : "If you just stopped a server, wait a few seconds and run this again.\n"
  return (
    `Port ${port} is in use — ${holder}, so the server can't publish it.\n` +
    "Your current server, if any, is still running.\n" +
    waitLine +
    `Free the port, or choose another with:\n  ${vaultCortexCommand("configure", targetDir)}`
  )
}

/** The error after a failed `docker run`, whose own output is printed above it. */
export const buildDockerRunFailedMessage = (targetDir: string): string => {
  return (
    "docker run failed — see output above.\n" +
    "If it says the port is in use or already allocated, choose another with:\n" +
    `  ${vaultCortexCommand("configure", targetDir)}`
  )
}

// Start guidance prints `start`, not `upgrade` — telling a user who has never
// started anything to run "upgrade" reads as updating something they don't
// have. `start` runs the same re-create cycle and pulls the image on demand.
export const startServerLine = (targetDir: string): string => {
  return `Start the server:\n  ${vaultCortexCommand("start", targetDir)}`
}

const startingInBackgroundLine = (instanceName: string): string =>
  `The server is starting in the background — check progress:\n  docker logs ${instanceName}`

const startStatusLine = (params: {
  startStatus: StartStatus
  instanceName: string
  targetDir: string
}): string => {
  const { startStatus, instanceName, targetDir } = params

  switch (startStatus) {
    case "running":
      return "The server is running."
    case "setup":
      return "The server is running and waiting at its Obsidian Sync sign-in page."
    case "restarting":
      return "The container keeps exiting — the lines above say why."
    case "starting":
      return startingInBackgroundLine(instanceName)
    case "not-started":
      return startServerLine(targetDir)
  }
}

const isHttpsUrl = (url: string): boolean => url.toLowerCase().startsWith("https://")

/**
 * The two ways to sign a container in to Obsidian Sync:
 * - the sign-in page at PUBLIC_URL asks for the MCP auth token and the
 *   Obsidian password, and restarts the container itself when the sign-in
 *   finishes, so it needs no command after it;
 * - get-sync-token signs in from this terminal, writes the token to .env and
 *   prints the command that applies it.
 * Over http the password would cross the network unencrypted, so only the
 * terminal route is offered.
 */
const syncSignInLines = (params: {
  publicUrl: string
  targetDir: string
  /** Where the page's auth token is: "below" in a connect message, the .env otherwise. */
  authTokenWhere: string
}): string => {
  const { publicUrl, targetDir, authTokenWhere } = params
  const waitingLine =
    "Until it's signed in to Obsidian Sync, it shows a sign-in page instead of\nsyncing."
  const tokenCommand = `  ${vaultCortexCommand("get-sync-token", targetDir)}`

  if (isHttpsUrl(publicUrl)) {
    return (
      `${waitingLine} Open the page:\n  ${publicUrl}\n` +
      `It asks for the auth token ${authTokenWhere} and your Obsidian password,\n` +
      "and the server restarts itself when you finish.\n" +
      `Or sign in from this terminal:\n${tokenCommand}`
    )
  }
  return (
    `${waitingLine} Over http your Obsidian password would reach that page\n` +
    `unencrypted, so add a token instead:\n${tokenCommand}`
  )
}

/**
 * Whether the connect message shows the sign-in steps. A detected state
 * decides it; where nothing was detected (a start that did not run or did
 * not finish), the .env's missing Sync token does.
 */
const needsSignInLines = (startStatus: StartStatus, obsidianTokenMissing: boolean): boolean => {
  switch (startStatus) {
    case "setup":
      return true
    case "running":
    case "restarting":
      return false
    case "starting":
    case "not-started":
      return obsidianTokenMissing
  }
}

/** Remote start line: the start's outcome, plus the sign-in steps when the server needs them. */
const remoteStartLine = (params: {
  targetDir: string
  instanceName: string
  publicUrl: string
  startStatus: StartStatus
  obsidianTokenMissing: boolean
}): string => {
  const { targetDir, instanceName, publicUrl, startStatus, obsidianTokenMissing } = params
  const statusLine = startStatusLine({ startStatus, instanceName, targetDir })

  if (!needsSignInLines(startStatus, obsidianTokenMissing)) return statusLine
  return `${statusLine}\n${syncSignInLines({ publicUrl, targetDir, authTokenWhere: "below" })}`
}

/**
 * What start, restart, upgrade and configure print when the server came up
 * in setup mode: the sign-in steps, with the auth token found in the .env.
 */
export const buildSetupModeMessage = (params: { publicUrl: string; targetDir: string }): string => {
  const { publicUrl, targetDir } = params
  const signInLines = syncSignInLines({
    publicUrl,
    targetDir,
    authTokenWhere: "(MCP_AUTH_TOKEN in .env)",
  })
  return (
    "The server is waiting at its Obsidian Sync sign-in page, so no vault tools\n" +
    `work yet.\n${signInLines}`
  )
}

/**
 * The MCP endpoint clients connect to. A local install uses PUBLIC_URL's
 * origin: sign-in works only at PUBLIC_URL, which a kept .env may point at
 * another port or a reverse proxy, and a stray path would break the URL.
 */
export const mcpUrlFor = (params: { mode: Mode; publicUrl: string }): string => {
  const { mode, publicUrl } = params

  if (mode === "remote") return `${publicUrl}/mcp`
  return `${URL.parse(publicUrl)?.origin ?? publicUrl}/mcp`
}

/** What start, restart, upgrade and configure print once the server answers. */
export const buildServerAddressMessage = (params: {
  mode: Mode
  publicUrl: string
  targetDir: string
}): string => {
  const { targetDir } = params
  return `MCP address: ${mcpUrlFor(params)}\n` + `Auth token:  MCP_AUTH_TOKEN in ${targetDir}/.env`
}

/**
 * Auth-token block shared by both modes. tokenWritten distinguishes whether
 * this run's generated token actually landed in .env — when an existing .env
 * was kept, the connect message must point at the token on disk instead of one
 * that was never saved (pasting it would fail auth with no hint why). When the
 * token was written, it goes alone on its own line so selecting that line
 * copies just the token — no "Auth token: " prefix to trim.
 */
const tokenBlock = (params: {
  targetDir: string
  token: string
  tokenWritten: boolean
}): string => {
  const { targetDir, token, tokenWritten } = params
  return tokenWritten
    ? `${paint("dim", "Auth token:")}\n  ${paint("cyan", token)}`
    : `${paint("dim", "Auth token:")} use the existing MCP_AUTH_TOKEN in ${targetDir}/.env`
}

// ── Shared connect-message blocks ───────────────────────────────────────────
// Both modes print the same skeleton; only the URL and the bits the topology
// forces apart (start line, the Claude-apps caveat, optional-settings list,
// docs link) differ. Sharing these blocks keeps the two messages in lockstep.
// `mcpUrl` is the full endpoint (`<base>/mcp`); `healthUrl` is `<base>/healthz`.

const connectUrlBlock = (mcpUrl: string, tokenLine: string): string =>
  `Connect your MCP client:
  ${paint("dim", "URL:")}        ${paint("cyan", mcpUrl)}
  ${tokenLine}`

// OAuth connect instruction + the Claude Code walkthrough — shared by every
// variant. You register the server by its URL however your MCP client allows:
// a CLI (`claude mcp add`, `opencode mcp add`), a connector dialog, or a
// config file — then approve the consent page. Claude Code is the worked
// example. The per-mode caveats (which clients need https, the localhost
// bridge) are appended by the builders. The connector is named after the
// instance, so a second instance gets its own entry instead of replacing the first.
const connectGuidance = (mcpUrl: string, instanceName: string): string =>
  `Add the URL above as a remote MCP server (leave Client ID/Secret empty),
then approve the consent page with the token. For example, Claude Code:
  1. claude mcp add --scope user --transport http ${instanceName} ${mcpUrl}
  2. approve the browser consent page with the token above
  3. done — the client holds auto-refreshing access tokens; the token
     never sits in client config`

const curlGuidance = (mcpUrl: string): string =>
  `Clients without OAuth, scripts, and curl send the token directly:
  curl -H "Authorization: Bearer <token>" ${mcpUrl}`

const smokeTest = (healthUrl: string): string =>
  `Smoke test:
  curl ${healthUrl}`

/**
 * Remote health-check block. Running, in setup mode or still starting: the
 * CLI verified localhost on the VPS (or the container is still coming up),
 * but the public URL is a different check (ingress — DNS, TLS, proxy), so the
 * command stays, reworded as the works-from-any-device check. Not started or
 * exiting: the plain smoke test to run once the server is up.
 */
const remoteHealthCheckBlock = (healthUrl: string, startStatus: StartStatus): string => {
  switch (startStatus) {
    case "running":
    case "setup":
    case "starting":
      return `Health check — works from any device that can reach the URL:
  curl ${healthUrl}`
    case "restarting":
    case "not-started":
      return smokeTest(healthUrl)
  }
}

// The restart command goes on its own line: it quotes targetDir, so wrapping
// it in quotes inside a sentence would break the copy-paste.
const editEnvGuidance = (targetDir: string): string =>
  `Or edit ${targetDir}/.env directly — change a value (uncommenting it
first if needed), then apply it (plain docker restart does not re-read .env):
  ${vaultCortexCommand("restart", targetDir)}`

const updateGuidance = (targetDir: string): string =>
  `Update to the latest release:
  ${vaultCortexCommand("upgrade", targetDir)}`

/** The connect messages' Settings section. The list names what the configure chooser offers in each mode. */
const settingsGuidance = (params: { targetDir: string; mode: Mode }): string => {
  const { targetDir, mode } = params
  const lastSettings = mode === "remote" ? "timezone, sync direction" : "timezone"

  return `Adjust optional settings (memory layer and folder, daily notes
folder and format, file tools, upload links, read-only mode, semantic
search, port, ${lastSettings}):
  ${vaultCortexCommand("configure", targetDir)}

${editEnvGuidance(targetDir)}

${updateGuidance(targetDir)}`
}

// Over https every client converges, including the Claude apps' connector
// dialog, so there is nothing to set up. Shared by both modes: a local install
// behind a reverse proxy is reached the same way as a remote one.
const HTTPS_CLIENTS_CAVEAT = `Reachable over https from any MCP client — Claude Desktop, claude.ai (web
and mobile), opencode, Cursor — from any device.`

/**
 * Local-mode "Connect" message. publicUrl comes from the .env on disk: sign-in
 * works only at PUBLIC_URL, which a kept file may set to another port or a
 * reverse proxy, so the printed URLs use its origin.
 */
export const buildLocalConnectMessage = (params: {
  targetDir: string
  instanceName: string
  token: string
  startStatus: StartStatus
  publicUrl: string
  tokenWritten: boolean
}): string => {
  const { targetDir, instanceName, token, startStatus, publicUrl, tokenWritten } = params

  const parsedPublicUrl = URL.parse(publicUrl)
  const baseUrl = parsedPublicUrl?.origin ?? publicUrl
  const mcpUrl = mcpUrlFor({ mode: "local", publicUrl })

  // validatePublicUrl accepts plain http only at localhost, so over http the
  // address is on this machine, which claude.ai and Claude Mobile can't reach.
  // Claude Desktop's connector dialog rejects http, so it needs the mcp-remote
  // bridge.
  // Flush-left on purpose: this is printed as plain text (see paint), so
  // leading whitespace would render as literal indentation.
  const clientCaveat =
    parsedPublicUrl?.protocol === "https:"
      ? HTTPS_CLIENTS_CAVEAT
      : `Other clients (opencode, Cursor, …) take the URL above too. claude.ai
and Claude Mobile can't reach a localhost address.
Claude Desktop only accepts https URLs in its connector dialog, so bridge
it with mcp-remote:
  "${instanceName}": {
    "command": "npx",
    "args": ["-y", "mcp-remote", "${mcpUrl}",
      "--header", "Authorization: Bearer <token above>"]
  }`

  const startLine = startStatusLine({ startStatus, instanceName, targetDir })

  const tokenLine = tokenBlock({ targetDir, token, tokenWritten })

  // Once the server is confirmed up, the smoke test is dropped — the CLI just
  // verified this exact URL, so re-printing it reads as leftover homework.
  // Assembled as a filtered list so the omission leaves no stray blank line.
  const nonOauthBlocks = [
    curlGuidance(mcpUrl),
    startStatus === "running" ? undefined : smokeTest(`${baseUrl}/healthz`),
  ]
    .filter(Boolean)
    .join("\n\n")

  // Flush-left on purpose: this is printed as plain text (see paint), so
  // leading whitespace would render as literal indentation.
  const connectMessage = `${topRule("Connect")}

${startLine}

${sectionRule("MCP client")}

${connectUrlBlock(mcpUrl, tokenLine)}

${connectGuidance(mcpUrl, instanceName)}

${clientCaveat}

${sectionRule("Non-OAuth")}

${nonOauthBlocks}

${sectionRule("Settings")}

${settingsGuidance({ targetDir, mode: "local" })}

Full docs: https://github.com/aliasunder/vault-cortex

${bottomRule()}`

  return connectMessage
}

/** Remote-mode "Connect" message. See tokenBlock for the tokenWritten rationale. */
export const buildRemoteConnectMessage = (params: {
  targetDir: string
  instanceName: string
  token: string
  publicUrl: string
  startStatus: StartStatus
  obsidianTokenMissing: boolean
  tokenWritten: boolean
}): string => {
  const {
    targetDir,
    instanceName,
    token,
    publicUrl,
    startStatus,
    obsidianTokenMissing,
    tokenWritten,
  } = params

  const startLine = remoteStartLine({
    targetDir,
    instanceName,
    publicUrl,
    startStatus,
    obsidianTokenMissing,
  })

  const tokenLine = tokenBlock({ targetDir, token, tokenWritten })
  const mcpUrl = mcpUrlFor({ mode: "remote", publicUrl })

  // Over https every client converges — nothing to set up. Over http the Claude
  // apps' connector dialog needs TLS, and other clients can sign in only on
  // the machine the server runs on. We already know which case it is, so the
  // http branch states it rather than asking.
  // Case-insensitive: askPublicUrl stores the scheme as typed, so an HTTPS://
  // input is valid and must still route to the https branch.
  const clientCaveat = isHttpsUrl(publicUrl)
    ? HTTPS_CLIENTS_CAVEAT
    : `Over http, these steps work only on the machine the server runs on,
because MCP clients refuse to sign in over http from another computer.
To connect from one, use that machine's address and send the token as
a header:
${SETUP_GUIDE_URLS.remote}#direct-access-testing-only
claude.ai and Claude Desktop only accept https URLs — set up HTTPS for
those clients (see the HTTPS section in the remote guide).`

  // Flush-left on purpose: this is printed as plain text (see paint), so
  // leading whitespace would render as literal indentation.
  const connectMessage = `${topRule("Connect")}

${startLine}

${sectionRule("MCP client")}

${connectUrlBlock(mcpUrl, tokenLine)}

${connectGuidance(mcpUrl, instanceName)}

${clientCaveat}

${sectionRule("Non-OAuth")}

${curlGuidance(mcpUrl)}

${remoteHealthCheckBlock(`${publicUrl}/healthz`, startStatus)}

${sectionRule("Settings")}

${settingsGuidance({ targetDir, mode: "remote" })}

For HTTPS options (API Gateway, Caddy, Cloudflare Tunnel), see:
${SETUP_GUIDE_URLS.remote}#https-access

${bottomRule()}`

  return connectMessage
}

// ── Member commands ─────────────────────────────────────────────────────────

/** What a second inspect finds of the old container after a start that did not run. */
export type OldContainerState = "running" | "stopped" | "gone" | "unknown"

/**
 * How applying a member change to the install's container ended:
 * - one of start's outcomes after a re-creation, and for "not-started" what
 *   a second inspect found of the old container;
 * - "start-failed": the start sequence threw, so its outcome is unknown;
 * - "stopped": the container was stopped, so nothing started;
 * - "no-container": no container held the install's name.
 */
export type MemberOutcome =
  | { kind: "running" | "setup" | "starting" | "restarting" }
  | { kind: "not-started"; oldContainer: OldContainerState }
  | { kind: "start-failed"; errorMessage: string }
  | { kind: "stopped" | "no-container" }

/**
 * Whether a member command that ended with this outcome exits 0. As in
 * recreate, "setup" exits 0 because the next step is the owner's Obsidian Sync
 * sign-in, not a fix; a health wait that ran out ("starting") exits 1.
 */
export const memberOutcomeSucceeded = (outcome: MemberOutcome): boolean => {
  switch (outcome.kind) {
    case "running":
    case "setup":
    case "stopped":
    case "no-container":
      return true
    case "starting":
    case "restarting":
    case "not-started":
    case "start-failed":
      return false
  }
}

/** The line telling a Compose install to apply a member change, which re-creates its container from .env. */
const describeComposeApplyLine = (mode: Mode): string => {
  return `  Compose install: docker compose up -d in its folder, as its setup guide shows: ${SETUP_GUIDE_URLS[mode]}${RESTART_SECTION}`
}

/**
 * The two ways to start an install whose container is not running: the CLI's
 * start, and for a Compose install, whose container the CLI could not see,
 * its guide's commands.
 */
const describeStartWays = (params: { targetDir: string; mode: Mode }): string => {
  const { targetDir, mode } = params
  return (
    `  CLI install:     ${vaultCortexCommand("start", targetDir)}\n` +
    describeComposeApplyLine(mode)
  )
}

/**
 * What told the member commands that Docker Compose runs an install: a
 * Compose container (under the install's name, or labelled with its folder),
 * or only a Compose file in the folder, which a CLI install can also hold.
 */
export type ComposeEvidence = "container" | "compose-file"

/** The line a refusal on a Compose install adds when only a Compose file said so. */
const describeCliStartBeforeMemberChange = (params: {
  evidence: ComposeEvidence
  targetDir: string
}): string => {
  if (params.evidence === "container") return ""
  return `\nIf you run this install with the CLI instead (its folder holds a Compose file), start it, then run this command again:\n  ${vaultCortexCommand("start", params.targetDir)}`
}

/** The refusal of `member add` on a Compose install for a name Compose's .env parser would change. */
export const describeComposeSpecialMemberName = (params: {
  shownName: string
  evidence: ComposeEvidence
  targetDir: string
}): string => {
  const { shownName, evidence, targetDir } = params
  return (
    `Docker Compose reads a $, a # after a space, or a quote at the start of the list in .env differently from the CLI, so it might not read "${shownName}" as written. Choose a name without them.` +
    describeCliStartBeforeMemberChange({ evidence, targetDir })
  )
}

/** The refusal of `member add` on a Compose install for a name its .env already lists, before any secret is made. */
export const describeComposeMemberAlreadyListed = (params: {
  shownName: string
  evidence: ComposeEvidence
  targetDir: string
  mode: Mode
}): string => {
  const { shownName, evidence, targetDir, mode } = params
  return (
    `"${shownName}" already has an entry in MEMBER_SECRETS in ${targetDir}/.env. To give them a new secret, delete their entry where your Compose project reads it, apply that with docker compose up -d, then run member add again, as the setup guide shows:\n` +
    `  ${SETUP_GUIDE_URLS[mode]}${RESTART_SECTION}` +
    describeCliStartBeforeMemberChange({ evidence, targetDir })
  )
}

/** The refusal of `member add` on a Compose install when output isn't a terminal, before any secret is made. */
export const describeComposeMemberNeedsTerminal = (params: {
  evidence: ComposeEvidence
  targetDir: string
  mode: Mode
}): string => {
  const { evidence, targetDir, mode } = params
  return (
    "This install is managed by Docker Compose, so member add saves nothing and shows the new secret for you to paste into its .env. It shows a secret only on a terminal, so run it again in one. The setup guide shows the steps:\n" +
    `  ${SETUP_GUIDE_URLS[mode]}${SHARING_SECTION}` +
    describeCliStartBeforeMemberChange({ evidence, targetDir })
  )
}

/**
 * What `member add` prints on a Compose install after the hand-off: the
 * entry to paste, alone on its own line, and how to apply it. Nothing is
 * saved, because Compose may read another .env, and reads some text
 * differently from the CLI.
 */
export const buildComposeEntryInstructions = (params: {
  entry: string
  /** Whether the hand-off above printed an address, which came from this folder's .env. */
  addressShown: boolean
  evidence: ComposeEvidence
  targetDir: string
  mode: Mode
}): string => {
  const { entry, addressShown, evidence, targetDir, mode } = params
  const addressSource = addressShown ? ` The address above is PUBLIC_URL in ${targetDir}/.env.` : ""
  return (
    `Nothing was saved: this install is managed by Docker Compose.${addressSource} Add this entry to MEMBER_SECRETS where your Compose project reads it (its .env in the setup guide), with a comma before it when the list has entries:\n` +
    `    ${paint("cyan", entry)}\n` +
    "Then apply it with docker compose up -d, run with the same files and options you start it with, as its setup guide shows:\n" +
    `  ${SETUP_GUIDE_URLS[mode]}${RESTART_SECTION}` +
    describeCliStartBeforeMemberChange({ evidence, targetDir })
  )
}

/** The refusal of `member remove` on a Compose install, before anything is written. */
export const describeComposeMemberRemoval = (params: {
  evidence: ComposeEvidence
  targetDir: string
  mode: Mode
}): string => {
  const { evidence, targetDir, mode } = params
  return (
    "This install is managed by Docker Compose, and the vault-cortex commands can't change a Compose install's server. Nothing was changed. To remove a member, delete their entry from MEMBER_SECRETS where your Compose project reads it (its .env in the setup guide), then apply it with docker compose up -d, as its setup guide shows:\n" +
    `  ${SETUP_GUIDE_URLS[mode]}${RESTART_SECTION}` +
    describeCliStartBeforeMemberChange({ evidence, targetDir })
  )
}

/** The refusal when Docker's answer about the Compose projects that could read the install's .env can't be read. */
export const describeUnknownComposeProject = (targetDir: string): string => {
  return `Docker did not say whether a Docker Compose project reads ${targetDir}/.env, so nothing was changed. Check that Docker is working, then run the command again.`
}

/** Why the CLI can't tell whether it or Docker Compose runs the install: Docker is unavailable, or no container holds the install's name. */
export type UnknownManagerCause = "docker-unavailable" | "no-container"

/** What describeComposeFormRefusal names as the problem in .env. */
const describeComposeFormProblem = (params: {
  problem: ComposeFormProblem
  targetDir: string
}): string => {
  const { problem, targetDir } = params

  switch (problem.kind) {
    case "other-form":
      return `A line in ${targetDir}/.env could set MEMBER_SECRETS in a form the CLI doesn't read, and Docker Compose may read that line. The CLI reads only MEMBER_SECRETS= at the very start of a line, with no export, colon or space around the name, no quote before it in a comment, and no carriage return or Unicode line break inside the value.`
    case "special-character": {
      const entrySubject = problem.entryName ? `The entry for "${problem.entryName}"` : "An entry"
      return `${entrySubject} in MEMBER_SECRETS would hold a $, a # after a space, or a quote at the start of the list, which Docker Compose reads differently from the CLI.`
    }
  }
}

/** What describeComposeFormRefusal tells the owner to do, by what kept the CLI from telling which tool runs the install. */
const describeUnknownManagerRemedy = (params: {
  cause: UnknownManagerCause
  targetDir: string
  mode: Mode
}): string => {
  const { cause, targetDir, mode } = params

  switch (cause) {
    case "docker-unavailable":
      return "Run the command again once Docker answers: the CLI can then see whether it or Docker Compose runs this install."
    case "no-container":
      return (
        "If you run this install with the CLI, start it, then run the command again:\n" +
        `  ${vaultCortexCommand("start", targetDir)}\n` +
        "If Docker Compose runs it, edit MEMBER_SECRETS by hand, as its setup guide shows:\n" +
        `  ${SETUP_GUIDE_URLS[mode]}${SHARING_SECTION}`
      )
  }
}

/**
 * The refusal of a member change when the CLI can't tell which tool runs the
 * install and Docker Compose could read the written MEMBER_SECRETS
 * differently from the CLI: Compose may run the install from a Compose file
 * elsewhere.
 */
export const describeComposeFormRefusal = (params: {
  problem: ComposeFormProblem
  cause: UnknownManagerCause
  targetDir: string
  mode: Mode
}): string => {
  const { problem, cause, targetDir, mode } = params
  return `${describeComposeFormProblem({ problem, targetDir })} Nothing was changed.\n${describeUnknownManagerRemedy({ cause, targetDir, mode })}`
}

/** The clause `member add`'s outcome uses to say why Docker is unavailable. */
const describeUnavailableDocker = (daemonStatus: Exclude<DaemonStatus, "running">): string => {
  switch (daemonStatus) {
    case "not-running":
      return "Docker did not answer"
    case "permission-denied":
      return "the container runtime refused access to this user"
    case "not-installed":
      return "no container runtime was found"
  }
}

/**
 * What `member add` prints after saving while Docker was unavailable: the
 * entry takes effect only when the server is re-created from .env, by the
 * CLI or by Docker Compose, which the CLI could not tell apart.
 */
export const describeAdditionWithoutDocker = (params: {
  shownName: string
  targetDir: string
  mode: Mode
  daemonStatus: Exclude<DaemonStatus, "running">
}): string => {
  const { shownName, targetDir, mode, daemonStatus } = params
  return (
    `Added ${shownName} to ${targetDir}/.env, but ${describeUnavailableDocker(daemonStatus)}, so the CLI couldn't check the server. It takes effect when the server is next re-created from .env; a container Docker resumes keeps the old settings, without ${shownName}. Once Docker answers, apply it:\n` +
    `  CLI install:     ${vaultCortexCommand("restart", targetDir)}\n` +
    "                   (or upgrade, when its server is older than 1.5.0)\n" +
    describeComposeApplyLine(mode)
  )
}

/** The refusal when Docker's answer about the install's container can't be read. */
export const describeUnknownInstallContainer = (instanceName: string): string => {
  return `Docker did not say whether a container named "${instanceName}" exists, so nothing was changed. Check that Docker is working, then run the command again.`
}

/** The refusal of `member add` on a server image older than member secrets. */
export const describeImageBeforeMemberSecrets = (params: {
  createdAt: string
  targetDir: string
}): string => {
  const { createdAt, targetDir } = params
  return (
    `This install's server image was built on ${createdAt.slice(0, 10)}, before member secrets (server 1.5.0), so its server would ignore a new member. Nothing was changed. Update it first, then add the member again:\n` +
    `  ${vaultCortexCommand("upgrade", targetDir)}`
  )
}

/**
 * The refusal of `member add` for a name already listed. platform is a
 * defaulted param so each platform's quoting is testable.
 */
export const describeMemberAlreadyListed = (params: {
  shownName: string
  targetDir: string
  platform?: NodeJS.Platform
}): string => {
  const { shownName, targetDir, platform = process.platform } = params
  const nameArgument = quoteForShell({
    text: shownName,
    placeholder: MEMBER_NAME_PLACEHOLDER,
    platform,
  })
  return (
    `"${shownName}" already has a member secret in ${targetDir}/.env. To give them a new one, remove them, then add them again:\n` +
    `  ${vaultCortexCommand(`member remove ${nameArgument}`, targetDir, platform)}\n` +
    `  ${vaultCortexCommand(`member add ${nameArgument}`, targetDir, platform)}`
  )
}

/** The refusal of `member remove` for a name not listed. */
export const describeMemberNotListed = (params: {
  shownName: string
  shownListedNames: ReadonlyArray<string>
  targetDir: string
}): string => {
  const { shownName, shownListedNames, targetDir } = params
  const listedLine =
    shownListedNames.length > 0
      ? `Members: ${shownListedNames.join(", ")}.`
      : `No members are saved in ${targetDir}/.env.`
  return (
    `No member named "${shownName}" in ${targetDir}/.env. ${listedLine}\n` +
    `If an earlier member remove saved this removal but the server wasn't re-created, apply it with:\n` +
    `  ${vaultCortexCommand("restart", targetDir)}`
  )
}

/** The refusal when .env changed between the command's read and its write. */
export const describeEnvChangedDuringMemberChange = (params: {
  targetDir: string
  stoppedContainerRemoved: boolean
}): string => {
  const { targetDir, stoppedContainerRemoved } = params
  const removalLine = stoppedContainerRemoved
    ? " The stopped container was already removed; the next start re-creates it from .env."
    : ""
  return `${targetDir}/.env changed while the command ran, so nothing was written.${removalLine} Run the command again.`
}

/** The refusal of `member remove` when its stopped container could not be removed. */
export const describeStoppedContainerRemovalFailed = (instanceName: string): string => {
  return `${buildContainerRemovalFailedMessage(instanceName)}\nNothing was written, so the member is still listed.`
}

/** When the owner sends the hand-off: now, or once the Compose entry below it is applied. */
export type HandOffTiming = "now" | "once-applied"

/**
 * What `member add` prints for the owner to send, right after the write or,
 * on a Compose install, before the entry to paste:
 * - on a terminal, the address, when there is one, and the secret, alone on
 *   its own line so selecting the line copies only the secret;
 * - otherwise where the secret is saved, so redirected output never holds
 *   it. The Compose path refuses that case first, since it saves nothing.
 */
export const buildMemberHandOff = (params: {
  shownName: string
  secret: string
  mcpUrl: string | undefined
  targetDir: string
  outputIsTerminal: boolean
  sendWhen: HandOffTiming
}): string => {
  const { shownName, secret, mcpUrl, targetDir, outputIsTerminal, sendWhen } = params

  if (!outputIsTerminal) {
    return `${shownName}'s secret is saved on the MEMBER_SECRETS line of ${targetDir}/.env. It isn't shown here because this output isn't a terminal.`
  }
  const addressLine = mcpUrl ? `\n  ${paint("dim", "Address:")} ${paint("cyan", mcpUrl)}` : ""
  // Without a PUBLIC_URL the server accepts, there is no address to print, so
  // the lead says where the address comes from.
  const whatToSend = mcpUrl
    ? "the address and secret below"
    : `the secret below, and the server's address (PUBLIC_URL in ${targetDir}/.env, then /mcp),`
  const sendLead =
    sendWhen === "once-applied"
      ? `Once the entry below is applied, send ${shownName}`
      : `Send ${shownName}`
  return (
    `${sendLead} ${whatToSend} by copy and paste: a retyped ${secret.length}-character secret is easy to get wrong. They paste the secret on the consent page in place of MCP_AUTH_TOKEN.` +
    `${addressLine}\n  ${paint("dim", "Secret:")}\n    ${paint("cyan", secret)}`
  )
}

/** The note when the hand-off's address names this computer. */
export const buildLoopbackMemberNote = (params: { mcpUrl: string; mode: Mode }): string => {
  const { mcpUrl, mode } = params
  return `${mcpUrl} works only on this computer. For a member on another computer, give the server an https address that computer can reach, as the setup guide shows: ${SETUP_GUIDE_URLS[mode]}${SHARING_SECTION}`
}

/**
 * A member outcome's lead followed by the command that applies or retries the
 * change, when one is needed. A stopped container is never a Compose one,
 * which the member commands refuse first, so it gets only the CLI's start.
 */
const appendMemberNextStep = (params: {
  lead: string
  outcome: MemberOutcome
  targetDir: string
  mode: Mode
}): string => {
  const { lead, outcome, targetDir, mode } = params

  switch (outcome.kind) {
    case "running":
    case "setup":
    case "restarting":
      return lead
    case "starting":
      return `${lead}\nWatch it with: ${vaultCortexCommand("logs", targetDir)} --follow`
    case "not-started":
    case "start-failed":
      return `${lead}\nFix the problem above, then apply the change with:\n  ${vaultCortexCommand("restart", targetDir)}`
    case "stopped":
      return `${lead}:\n  ${vaultCortexCommand("start", targetDir)}`
    case "no-container":
      return `${lead}:\n${describeStartWays({ targetDir, mode })}`
  }
}

/** What happened to the old container, for `member add`'s not-started line. */
const describeOldContainerAfterAddition = (oldContainer: OldContainerState): string => {
  switch (oldContainer) {
    case "running":
      return "The old container still runs with the old settings."
    case "stopped":
      return "The old container is stopped with the old settings."
    case "gone":
      return "No server is running."
    case "unknown":
      return "Docker did not say whether the old container is still there."
  }
}

/** The first line of `member add`'s outcome: what was saved and how the start ended. */
const describeAdditionLead = (params: { outcome: MemberOutcome; shownName: string }): string => {
  const { outcome, shownName } = params
  const saved = `Added ${shownName} to .env`

  switch (outcome.kind) {
    case "running":
      return `${saved}, and the server restarted from it with their secret.`
    case "setup":
      return `${saved}. Their secret works once the Obsidian Sync sign-in above is done and the server starts.`
    case "starting":
      return `${saved}, but the health wait ran out; the server may still be starting from it.`
    case "restarting":
      return `${saved}, but the new container kept restarting (see the error above).`
    case "not-started":
      return `${saved}, but the server was not re-created. ${describeOldContainerAfterAddition(outcome.oldContainer)}`
    case "start-failed":
      return `${saved}, but the start did not complete: ${outcome.errorMessage}`
    case "stopped":
      return `${saved}. The server's container is stopped: Docker's own start (docker start, docker unpause or Docker Desktop's Start) resumes it with the old settings, without ${shownName}. Start it with the CLI so it reads .env`
    case "no-container":
      return `${saved}. It applies when you start the server`
  }
}

/**
 * What `member add` prints after applying its change: the lead, then the
 * command that applies or retries it when one is needed. It prints after
 * start's own output, which "the sign-in above" and "the error above" mean.
 */
export const describeAdditionOutcome = (params: {
  outcome: MemberOutcome
  shownName: string
  targetDir: string
  mode: Mode
}): string => {
  const { outcome, shownName, targetDir, mode } = params
  const lead = describeAdditionLead({ outcome, shownName })
  return appendMemberNextStep({ lead, outcome, targetDir, mode })
}

/**
 * What happened to the old container, for `member remove`'s not-started line,
 * which says whether the removed member can still sign in.
 */
const describeOldContainerAfterRemoval = (params: {
  oldContainer: OldContainerState
  shownName: string
}): string => {
  const { oldContainer, shownName } = params

  switch (oldContainer) {
    case "running":
      return `The old container still runs with the old settings, so ${shownName} can still sign in until it is re-created.`
    case "stopped":
      return `The old container is stopped with the old settings, and would let ${shownName} back in if Docker resumed it.`
    case "gone":
      return "No server is running."
    case "unknown":
      return "Docker did not say whether the old container is still there."
  }
}

/** The first line of `member remove`'s outcome: what was saved and how the start ended. */
const describeRemovalLead = (params: { outcome: MemberOutcome; shownName: string }): string => {
  const { outcome, shownName } = params
  const saved = `Removed ${shownName} from .env`
  const approvedSignIns = `the sign-ins approved with ${shownName}'s secret`
  const approvedSignInsAtSentenceStart = `The sign-ins approved with ${shownName}'s secret`

  switch (outcome.kind) {
    case "running":
      return `${saved}, and the server restarted from it: ${approvedSignIns} ended at that start.`
    case "setup":
      return `${saved}. No one can use the vault until the Obsidian Sync sign-in above is done; ${approvedSignIns} end when the server starts after it.`
    case "starting":
      return `${saved}, but the health wait ran out; the server may still be starting from it. If it starts, ${approvedSignIns} end before it accepts any request.`
    case "restarting":
      return `${saved}, but the new container kept restarting (see the error above).`
    case "not-started":
      return `${saved}, but the server was not re-created. ${describeOldContainerAfterRemoval({ oldContainer: outcome.oldContainer, shownName })}`
    case "start-failed":
      return `${saved}, but the start did not complete: ${outcome.errorMessage}`
    case "stopped":
      return `${saved}, and removed the stopped container (its docker logs went with it), so Docker can't resume it with the old settings. ${approvedSignInsAtSentenceStart} end when the server next starts`
    case "no-container":
      return `${saved}. ${approvedSignInsAtSentenceStart} end when the server next starts`
  }
}

/**
 * What `member remove` prints after applying its change: the lead, then the
 * command that applies or retries it when one is needed. It prints after
 * start's own output, which "the sign-in above" and "the error above" mean.
 */
export const describeRemovalOutcome = (params: {
  outcome: MemberOutcome
  shownName: string
  targetDir: string
  mode: Mode
}): string => {
  const { outcome, shownName, targetDir, mode } = params
  const lead = describeRemovalLead({ outcome, shownName })
  return appendMemberNextStep({ lead, outcome, targetDir, mode })
}
