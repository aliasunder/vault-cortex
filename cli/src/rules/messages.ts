/** Text the CLI prints: the container-runtime guidance, the command lines it
 *  tells the user to run, and the connect messages. The member commands' own
 *  text is in member-messages.ts. */

import { styleText } from "node:util"

import type { DaemonStatus, InstallFolder, Mode } from "../adapters/docker.js"
import { readEnvPublicUrl, validatePublicUrl, type EnvValues } from "./env-values.js"
import { listComposeModes, type ContainerInstall } from "./install-list.js"
import { describeHiddenSecret, type HiddenSecretReason } from "./secret-visibility.js"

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
const paint = (style: TextStyle, text: string): string => {
  return process.stdout.isTTY && !("NO_COLOR" in process.env) ? styleText(style, text) : text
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
  | "get-auth-token"
  | `member add ${string}`
  | `member remove ${string}`
  | `member get-secret ${string}`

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

/**
 * Quotes a folder path or a member's name for the shell the user pastes a
 * printed command into: single quotes on macOS and Linux, and double quotes on
 * Windows, the only quoting cmd.exe understands. Text no quoting keeps literal
 * prints as `placeholder`.
 */
export const quoteForShell = (params: {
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

/** How the guides start the CLI. A plain `vault-cortex` is "command not found" for someone who runs it with npx. */
export const CLI_INVOCATION = "npx vault-cortex@latest"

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
  return `${CLI_INVOCATION} ${command}${dirOption}`
}

/** Each mode's setup guide, which covers both CLI and Compose installs. */
export const SETUP_GUIDE_URLS: Readonly<Record<Mode, string>> = {
  local: "https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md",
  remote: "https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md",
}

/** The guides' Updating section, followed by Restart and Stop: a Compose install's commands. */
const UPDATING_SECTION = "#updating"

/** The guides' table of settings, for an owner who edits .env by hand. */
const CONFIGURATION_SECTION = "#configuration"

/** The guides' section on what an upload link needs and which files it takes. */
const UPLOAD_LINKS_SECTION = "#upload-links"

/** The guides' section on what create-only mode does and does not stop. */
const CREATE_ONLY_SECTION = "#create-only-mode"

const ALL_MODES: ReadonlyArray<Mode> = ["local", "remote"]

/**
 * Said wherever a message names a Compose install, with the guide for each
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
    "The start, restart, upgrade and configure commands refuse a Compose install. Run docker compose in its folder, as the Updating, Restart and Stop sections of its setup guide show:",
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
 * Printed as soon as the user turns create-only mode on, because an older image
 * ignores the setting without a message, and its agents can still change notes.
 */
export const buildCreateOnlyAdvice = (mode: Mode): string => {
  return `Once the server runs with create-only mode, ask your agent to use Vault Cortex to create a note, then to replace its text:
  - The note must appear. If it doesn't, the server may be read-only, which wins over create-only mode.
  - Its text must stay the same. If it changes, the server is older than this setting. Upgrade it, then check again.
What the mode does not stop:
  ${SETUP_GUIDE_URLS[mode]}${CREATE_ONLY_SECTION}`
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

/** How to manage an install that init finds in another folder, by the tool that runs it. */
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
 * existing install's folder when Docker knows it, and otherwise says where a
 * CLI install's folder usually is. A Compose container's name gets
 * describeNameHeldElsewhere instead.
 */
export const buildInUseNameQuestion = (params: {
  requestedName: string
  cliInstallFolder: string | undefined
}): string => {
  const { requestedName, cliInstallFolder } = params

  if (!cliInstallFolder) {
    return (
      `An install named "${requestedName}" already exists on this machine (its container or data volumes are here).\n` +
      `To use that install instead, press Ctrl-C and use its folder: ${MANAGE_FROM_FOLDER}.\n` +
      `${CLI_DEFAULT_FOLDER_HINT}\n` +
      "What should this install do?"
    )
  }
  return [
    `An install named "${requestedName}" already exists on this machine, as a CLI install in ${cliInstallFolder}.`,
    "To use that install instead, press Ctrl-C and pass that folder with --dir.",
    "What should this install do?",
  ].join("\n")
}

/**
 * Said by init, before it asks for another name, when Docker Compose runs the
 * container under the requested one, or the container is not on the volumes this
 * setup would use, as when a remote setup meets a local install. The start would
 * refuse to replace either.
 */
export const describeNameHeldElsewhere = (requestedName: string): string => {
  return (
    `An install named "${requestedName}" already exists on this machine, and init can't reuse its data: Docker Compose runs its container, or the container isn't on the volumes this setup would use.\n` +
    "To use that install instead, press Ctrl-C. Otherwise, give this one its own name."
  )
}

/** Printed in place of init's start offer when Docker could not check the install's name. */
export const describeUncheckedNameStart = (params: {
  instanceName: string
  targetDir: string
}): string => {
  const { instanceName, targetDir } = params
  return (
    `Nothing was started, because Docker didn't answer when init checked the name "${instanceName}", and a start replaces a container that already has it.\n` +
    "Check that no other install uses the name, then start the server:\n" +
    `  ${vaultCortexCommand("list")}\n` +
    `  ${vaultCortexCommand("start", targetDir)}`
  )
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

/** The refusal when Docker's answer about the install's container, or about a Compose project that could read its .env, can't be read. */
export const INSTALL_MANAGER_UNREAD_MESSAGE =
  "Docker did not say which tool runs this install, so the server was not changed. Check that Docker is working, then run the command again."

export const buildContainerRemovalFailedMessage = (instanceName: string): string => {
  return `Could not remove the container — check: docker rm -f ${instanceName}`
}

/** The steps from Compose to the CLI. They warn about data a wrong docker compose down would delete or leave behind. */
const COMPOSE_TO_CLI_GUIDE_URL =
  "https://github.com/aliasunder/vault-cortex/blob/main/cli/README.md#compose-installs"

/** Said beside a docker compose command, because one run without the project's own files and options acts on another project. */
export const WITH_COMPOSE_OPTIONS = "with the Compose files and options you started it with"

/**
 * The refusal of a command on an install Docker Compose runs:
 * - start, restart and upgrade would take the install away from Compose;
 * - configure writes values Compose can read differently;
 * - down and logs act on a container under the install's name, so they refuse
 *   only when labels alone tie a project to the folder.
 */
export const describeComposeInstallRefusal = (params: {
  mode: Mode
  targetDir: string
  /**
   * The project's folder, from the label of the Compose container under the
   * install's name; undefined when only labels tie a project to this folder.
   */
  composeFolder: string | undefined
}): string => {
  const { mode, targetDir, composeFolder } = params
  const lead = composeFolder
    ? `Docker Compose runs this install from ${composeFolder}`
    : `A Docker Compose project, which may be stopped, uses ${targetDir} or its .env`

  return [
    `${lead}, so the CLI leaves the server to Compose. Run these ${WITH_COMPOSE_OPTIONS}:`,
    "  docker compose up -d   start the server, or apply a changed .env",
    "  docker compose pull    run this first to upgrade",
    "  docker compose logs    show the server's logs",
    "  docker compose down    stop the server",
    `Setup guide: ${SETUP_GUIDE_URLS[mode]}${UPDATING_SECTION}`,
    `To have the CLI run it instead: ${COMPOSE_TO_CLI_GUIDE_URL}`,
  ].join("\n")
}

/**
 * The refusal of configure on a folder with a Compose file while no container
 * shows that the CLI runs the install. Compose reads some values configure
 * writes differently, such as a # after a space.
 */
export const describeComposeFileConfigureRefusal = (params: {
  mode: Mode
  targetDir: string
}): string => {
  const { mode, targetDir } = params
  return [
    `${targetDir} holds a Docker Compose file, and the CLI sees no container of its own here. Compose reads some .env values differently from the CLI, so nothing was changed.`,
    "Edit .env by hand instead, as the setup guide shows:",
    `  ${SETUP_GUIDE_URLS[mode]}${CONFIGURATION_SECTION}`,
    "Or, if the CLI runs this install, start it, then configure it:",
    `  ${vaultCortexCommand("start", targetDir)}`,
    `  ${vaultCortexCommand("configure", targetDir)}`,
  ].join("\n")
}

/**
 * The warning before a start in a folder that holds a Compose file while no
 * container shows which tool runs the install.
 */
export const describeComposeFileStart = (targetDir: string): string => {
  return (
    `${targetDir} holds a Docker Compose file. Starting here makes the CLI run this install, and docker compose up then fails on the container's name or its port.\n` +
    "To go back to Compose, stop the CLI's container first:\n" +
    `  ${vaultCortexCommand("down", targetDir)}`
  )
}

/**
 * The refusal of a command on a container that keeps its data somewhere other
 * than the named volumes a CLI re-creation would mount, such as the remote
 * guide's single-volume layout.
 */
export const describeOtherStorageRefusal = (params: {
  instanceName: string
  mode: Mode
  targetDir: string
}): string => {
  const { instanceName, mode, targetDir } = params
  return [
    `The container named "${instanceName}" keeps its data somewhere other than the volumes the CLI uses. Re-creating it on those volumes would start the server without that data. The server was not changed.`,
    `To start or restart it as it is, use docker start or docker restart. To change a setting or a member, edit ${targetDir}/.env yourself; to apply that or a new image, remove the container and create it again with the command you first used.`,
    `Setup guide: ${SETUP_GUIDE_URLS[mode]}`,
  ].join("\n")
}

/** Compose's start command, for the line that says how to start a stopped install again. */
export const COMPOSE_START_AGAIN = `docker compose up -d, ${WITH_COMPOSE_OPTIONS}`

/**
 * The refusal when another container or program holds the install's port.
 * It runs before any removal, so the user's current server keeps running. It
 * names the command to finish with, because running the same one again can do
 * nothing: configure and member add have already saved their change.
 */
export const buildPortTakenMessage = (params: {
  port: number
  targetDir: string
  /** The running container that publishes the port, when Docker named one. */
  containerName?: string
  finishCommand: "upgrade" | "restart"
}): string => {
  const { port, targetDir, containerName, finishCommand } = params
  const holder = containerName
    ? `the "${containerName}" container publishes it`
    : "another program on this machine holds it"
  const waitLines = containerName
    ? []
    : ["If you just stopped a server, it can take a few seconds to release the port."]

  return [
    `Port ${port} is in use — ${holder}, so the server can't publish it.`,
    "Your current server, if any, is still running.",
    ...waitLines,
    "Free the port, or choose another with:",
    `  ${vaultCortexCommand("configure", targetDir)}`,
    "Then run:",
    `  ${vaultCortexCommand(finishCommand, targetDir)}`,
  ].join("\n")
}

/**
 * The refusal when Docker's list of published ports can't be read. Another
 * container could then hold the port, and a start would remove the current
 * server before docker run fails on it.
 */
export const buildPortListUnreadMessage = (params: {
  port: number
  targetDir: string
  finishCommand: "upgrade" | "restart"
}): string => {
  const { port, targetDir, finishCommand } = params
  return (
    `Docker did not say which ports its containers publish, so the CLI can't tell whether port ${port} is free.\n` +
    "Your current server, if any, is still running.\n" +
    "Check that Docker is working, then run:\n" +
    `  ${vaultCortexCommand(finishCommand, targetDir)}`
  )
}

/**
 * The error when start cannot rewrite .env without its quotes. The rewrite
 * runs before any removal, so the user's current server keeps running.
 */
export const buildEnvUnquoteFailedMessage = (params: {
  envFilePath: string
  errorMessage: string
  targetDir: string
}): string => {
  const { envFilePath, errorMessage, targetDir } = params
  return (
    `Could not take the quotes off the values in ${envFilePath}: ${errorMessage}\n` +
    "Nothing was stopped or removed, so your current server, if any, is still running.\n" +
    "Fix what the error names (a folder you can't write to, a full disk), then start the server with:\n" +
    `  ${vaultCortexCommand("restart", targetDir)}`
  )
}

/** The error for the .env line that findLineDockerRefuses found. It gives the line's number, because the line can hold a secret. */
export const buildEnvLineRefusedMessage = (params: {
  lineNumber: number
  targetDir: string
}): string => {
  const { lineNumber, targetDir } = params
  return (
    `Line ${lineNumber} of ${targetDir}/.env must be in the form NAME=value, with no space before the =, for the server to read it.\n` +
    "Nothing was stopped or removed, so your current server, if any, is still running.\n" +
    "Fix the line, then start the server with:\n" +
    `  ${vaultCortexCommand("restart", targetDir)}`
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

const startingInBackgroundLine = (instanceName: string): string => {
  return `The server is starting in the background — check progress:\n  docker logs ${instanceName}`
}

/** How init's start offer ended: a start's outcome, or "refused" for an install start would refuse too. */
export type StartOfferStatus = StartStatus | "refused"

const startStatusLine = (params: {
  startStatus: StartOfferStatus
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
    case "refused":
      return "The server was not started — the lines above say how to go on."
  }
}

const isHttpsUrl = (url: string): boolean => URL.parse(url)?.protocol === "https:"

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
const syncSignInLines = (params: { publicUrl: string; targetDir: string }): string => {
  const { publicUrl, targetDir } = params
  const waitingLine =
    "Until it's signed in to Obsidian Sync, it shows a sign-in page instead of\nsyncing."
  const tokenCommand = `  ${vaultCortexCommand("get-sync-token", targetDir)}`

  if (isHttpsUrl(publicUrl)) {
    return (
      `${waitingLine} Open the page:\n  ${publicUrl}\n` +
      "It asks for the auth token (see below) and your Obsidian password,\n" +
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
const needsSignInLines = (startStatus: StartOfferStatus, hasObsidianToken: boolean): boolean => {
  switch (startStatus) {
    case "setup":
      return true
    case "running":
    case "restarting":
      return false
    case "starting":
    case "not-started":
    case "refused":
      return !hasObsidianToken
  }
}

/** Remote start line: the start's outcome, plus the sign-in steps when the server needs them. */
const remoteStartLine = (params: {
  targetDir: string
  instanceName: string
  publicUrl: string
  startStatus: StartOfferStatus
  hasObsidianToken: boolean
}): string => {
  const { targetDir, instanceName, publicUrl, startStatus, hasObsidianToken } = params
  const statusLine = startStatusLine({ startStatus, instanceName, targetDir })

  if (!needsSignInLines(startStatus, hasObsidianToken)) return statusLine
  return `${statusLine}\n${syncSignInLines({ publicUrl, targetDir })}`
}

const describeAuthTokenCommand = (targetDir: string): string => {
  return `To see the auth token:\n  ${vaultCortexCommand("get-auth-token", targetDir)}`
}

/**
 * What start, restart, upgrade, configure, member add and member remove print
 * when the server came up in setup mode: the sign-in steps, then the command
 * that shows the auth token the page asks for.
 */
export const buildSetupModeMessage = (params: { publicUrl: string; targetDir: string }): string => {
  return (
    "The server is waiting at its Obsidian Sync sign-in page, so no vault tools\n" +
    `work yet.\n${syncSignInLines(params)}\n${describeAuthTokenCommand(params.targetDir)}`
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

/** The install's MCP endpoint, when its PUBLIC_URL is one the server accepts. */
export const readEnvMcpUrl = (params: { envValues: EnvValues; mode: Mode }): string | undefined => {
  const publicUrl = readEnvPublicUrl(params.envValues)

  if (!publicUrl || validatePublicUrl(publicUrl).kind === "error") return undefined
  return mcpUrlFor({ mode: params.mode, publicUrl })
}

/** What start, restart, upgrade and configure print once the server answers. */
export const buildServerAddressMessage = (params: {
  mode: Mode
  publicUrl: string
  targetDir: string
}): string => {
  return `Address: ${mcpUrlFor(params)}\n${describeAuthTokenCommand(params.targetDir)}`
}

/** A value to copy, alone on its line, so selecting the line copies just the value. */
export const describeValue = (label: string, value: string): string => {
  return `${label}:\n  ${paint("cyan", value)}`
}

/** The auth token as init may print it. With none in .env, `authToken` holds where it belongs instead. */
export type AuthTokenDisplay =
  { kind: "shown"; authToken: string } | { kind: "hidden"; reason: HiddenSecretReason }

/**
 * The connect message's first part, for the apps that its steps don't fit, and
 * the lead of the steps, which says whom they do fit:
 * - over https every app can use the address;
 * - a local install over http is at localhost (validatePublicUrl accepts no
 *   other http address there). claude.ai and a phone can't reach it, and
 *   Claude Desktop's dialog refuses http;
 * - on a remote install over http, an app on another computer refuses to sign in.
 */
const chooseConnectLead = (params: {
  mode: Mode
  publicUrl: string
}): { otherAppsNote: string | undefined; stepsLead: string } => {
  const { mode, publicUrl } = params

  if (isHttpsUrl(publicUrl)) return { otherAppsNote: undefined, stepsLead: "Connect an app:" }
  if (mode === "remote") {
    return {
      otherAppsNote: `Apps on other computers can't sign in over http. Set up HTTPS first:\n  ${SETUP_GUIDE_URLS.remote}#https-access`,
      stepsLead: "For an app on this computer:",
    }
  }
  return {
    otherAppsNote: `For Claude Desktop, claude.ai or a phone, follow the guide:\n  ${SETUP_GUIDE_URLS.local}#connect-your-mcp-client`,
    stepsLead: "For any other app:",
  }
}

/**
 * Claude Code's commands for step 1 and for opening the page. Each has its own
 * lead, because claude mcp add can read a second command pasted with it as its
 * input. The connector is named after the instance, so a second instance gets
 * its own entry instead of replacing the first.
 */
const claudeCodeSteps = (params: {
  mode: Mode
  publicUrl: string
  instanceName: string
}): string => {
  const { mode, publicUrl, instanceName } = params
  // init --mode remote runs on the server, where Claude Code usually is not.
  const runsElsewhere = mode === "remote" && isHttpsUrl(publicUrl)
  const lead = runsElsewhere ? "With Claude Code, on your own computer," : "With Claude Code,"
  return (
    `${lead} do step 1 with:\n` +
    `  claude mcp add --scope user --transport http ${instanceName} ${mcpUrlFor(params)}\n` +
    `Then open the page with:\n  claude mcp login ${instanceName}`
  )
}

/**
 * The end of init: how to connect an app, with the auth token where the page
 * asks for it. Everything else is in the guides, so the token stays in view.
 * publicUrl comes from the .env on disk: sign-in works only at PUBLIC_URL,
 * which a kept file may set to another port or a reverse proxy.
 */
export const buildConnectMessage = (
  params: {
    targetDir: string
    instanceName: string
    publicUrl: string
    startStatus: StartOfferStatus
    authToken: AuthTokenDisplay
  } & ({ mode: "local" } | { mode: "remote"; hasObsidianToken: boolean }),
): string => {
  const { mode, targetDir, publicUrl, authToken } = params
  const { otherAppsNote, stepsLead } = chooseConnectLead({ mode, publicUrl })
  const appSettings = isHttpsUrl(publicUrl) ? "connector or MCP settings" : "MCP settings"
  const showCommand = vaultCortexCommand("get-auth-token", targetDir)
  const tokenStep =
    authToken.kind === "shown"
      ? `Paste your auth token there:\n       ${paint("cyan", authToken.authToken)}`
      : "It asks for the auth token."
  const authTokenNote =
    authToken.kind === "shown"
      ? `Every app uses this token, like a password. To see it again, with the address:\n  ${showCommand}`
      : describeHiddenSecret({
          secretName: "The auth token",
          targetDir,
          reason: authToken.reason,
          showCommand,
        })
  // The CLI checked the server from this computer, but a remote install's
  // address also depends on DNS, TLS and a proxy. A server in setup mode answers
  // "ok":true too, so the check also works before the Obsidian Sync sign-in.
  const addressCheck =
    mode === "remote" && isHttpsUrl(publicUrl)
      ? `To check that other devices can reach the server, open this page on one of them. It says "ok":true:\n  ${publicUrl}/healthz`
      : undefined

  return [
    params.mode === "remote" ? remoteStartLine(params) : startStatusLine(params),
    otherAppsNote,
    `${stepsLead}
  1. Add this address in the app's ${appSettings}:
       ${paint("cyan", mcpUrlFor({ mode, publicUrl }))}
  2. Sign in from the app, with a button such as "Connect" or "Log in".
     A page opens in your browser. ${tokenStep}`,
    claudeCodeSteps(params),
    addressCheck,
    authTokenNote,
    `To change settings:\n  ${vaultCortexCommand("configure", targetDir)}`,
  ]
    .filter(Boolean)
    .join("\n\n")
}
