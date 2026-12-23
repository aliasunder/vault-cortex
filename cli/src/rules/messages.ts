/** Text the CLI prints: the container-runtime guidance, the command lines it
 *  tells the user to run, and the connect messages. The member commands' own
 *  text is in member-messages.ts. */

import { styleText } from "node:util"

import type { DaemonStatus, InstallFolder, InstallVolumeMount, Mode } from "../adapters/docker.js"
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
export const paint = (style: TextStyle, text: string): string => {
  return process.stdout.isTTY && !("NO_COLOR" in process.env) ? styleText(style, text) : text
}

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
export const SETUP_GUIDE_URLS: Readonly<Record<Mode, string>> = {
  local: "https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md",
  remote: "https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md",
}

/** The guides' Updating section, followed by Restart and Stop: a Compose install's commands. */
const UPDATING_SECTION = "#updating"

/** The guides' section on giving each person their own member secret. */
export const SHARING_SECTION = "#sharing-a-vault-with-several-people"

/** The guides' table of settings, for an owner who edits .env by hand. */
const CONFIGURATION_SECTION = "#configuration"

/** The guides' section on what an upload link needs and which files it takes. */
const UPLOAD_LINKS_SECTION = "#upload-links"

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
 * describeComposeHeldName instead.
 */
export const buildInUseNameQuestion = (params: {
  requestedName: string
  existingInstall: ContainerInstall | undefined
}): string => {
  const { requestedName, existingInstall } = params
  const installFolder = existingInstall?.installFolder

  if (!installFolder) {
    return (
      `An install named "${requestedName}" already exists on this machine (its container or data volumes are here).\n` +
      `To use that install instead, press Ctrl-C and use its folder: ${MANAGE_FROM_FOLDER}.\n` +
      `${CLI_DEFAULT_FOLDER_HINT}\n` +
      "What should this install do?"
    )
  }
  return [
    `An install named "${requestedName}" already exists on this machine, as ${describeInstallFolder(installFolder)}.`,
    "To use that install instead, press Ctrl-C and pass that folder with --dir.",
    "What should this install do?",
  ].join("\n")
}

/**
 * Said by init when a Compose container holds the name, before it asks for
 * another one: how to use that install, or its data, instead.
 */
export const describeComposeHeldName = (params: {
  requestedName: string
  composeFolder: string
  mode: ContainerInstall["mode"]
}): string => {
  const { requestedName, composeFolder, mode } = params
  return [
    `An install named "${requestedName}" already exists on this machine, as a Compose install in ${composeFolder}, so this install needs another name.`,
    "To use that install instead, press Ctrl-C.",
    describeComposeManagement([mode]),
    "To set up the same vault with the CLI and reuse its data, press Ctrl-C, stop that project with docker compose down, then run init again.",
  ].join("\n")
}

/**
 * Said by init when a container that is not on the volumes this install would
 * mount holds the name, before it asks for another one.
 */
export const describeOtherStorageHeldName = (params: {
  requestedName: string
  mode: Mode
}): string => {
  const { requestedName, mode } = params
  return (
    `An install named "${requestedName}" already exists on this machine, and its container doesn't keep its data on the volumes a ${mode} CLI install uses, so init can't reuse that data. This install needs another name.\n` +
    "To use that install instead, press Ctrl-C."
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

/**
 * What told a command that Docker Compose runs an install: a Compose container
 * (under the install's name, or labelled with its folder), or only a Compose
 * file in the folder, which a CLI install can also hold.
 */
export type ComposeEvidence = "container" | "compose-file"

/**
 * What a command had already done when a check refused to go on: nothing;
 * downloaded the new image (upgrade); or saved .env (configure).
 */
export type DoneBeforeRefusal = "nothing" | "pulled" | "saved"

/**
 * The end of a refusal over a Docker answer that can't be read: what was and
 * was not done, then how to go on once Docker answers.
 */
const describeUnreadAnswerOutcome = (params: {
  targetDir: string
  done: DoneBeforeRefusal
}): string => {
  const { targetDir, done } = params

  switch (done) {
    case "nothing":
      return "so nothing was changed. Check that Docker is working, then run the command again."
    case "pulled":
      return "so the server was not re-created. The new image is downloaded. Check that Docker is working, then run the command again."
    case "saved":
      return (
        "so the server was not restarted. Your settings are saved in .env. Check that Docker is working, then apply them with:\n" +
        `  ${vaultCortexCommand("restart", targetDir)}`
      )
  }
}

/** The refusal when Docker's answer about the install's container can't be read. */
export const describeUnknownInstallContainer = (params: {
  instanceName: string
  targetDir: string
  done: DoneBeforeRefusal
}): string => {
  const { instanceName, targetDir, done } = params
  return `Docker did not say whether a container named "${instanceName}" exists, ${describeUnreadAnswerOutcome({ targetDir, done })}`
}

/** The refusal when Docker's answer about the Compose projects that could read the install's .env can't be read. */
export const describeUnknownComposeProject = (params: {
  targetDir: string
  done: DoneBeforeRefusal
}): string => {
  const { targetDir } = params
  return `Docker did not say whether a Docker Compose project reads ${targetDir}/.env, ${describeUnreadAnswerOutcome(params)}`
}

export const buildContainerRemovalFailedMessage = (instanceName: string): string => {
  return `Could not remove the container — check: docker rm -f ${instanceName}`
}

/** What a refusal says the command had already done. */
const describeDoneBeforeRefusal = (done: DoneBeforeRefusal): string => {
  switch (done) {
    case "nothing":
      return "Nothing was changed."
    case "pulled":
      return "The new image is downloaded, and nothing else was changed."
    case "saved":
      return "Your settings are saved in .env, and the server was not restarted."
  }
}

/** A command that re-creates the install's container. Configure's own restart counts as "restart". */
export type RecreateCommand = "start" | "restart" | "upgrade"

/** Said beside a docker compose command, because one run without the project's own files and options acts on another project. */
const WITH_COMPOSE_OPTIONS = "with the Compose files and options you started it with"

/** Compose's own commands for what the user asked the CLI to do, one per line. */
const describeComposeWay = (command: RecreateCommand | "configure"): string => {
  switch (command) {
    case "start":
    case "restart":
      return `To ${command} the server, run this ${WITH_COMPOSE_OPTIONS}:\n  docker compose up -d`
    case "upgrade":
      return `To upgrade the server, run these ${WITH_COMPOSE_OPTIONS}:\n  docker compose pull\n  docker compose up -d`
    case "configure":
      return `To change its settings, edit the .env your Compose project reads, as the setup guide shows, then run this ${WITH_COMPOSE_OPTIONS}:\n  docker compose up -d`
  }
}

/** The CLI commands that finish what the user asked for once the Compose project is stopped. */
const listCliCommandsAfterCompose = (
  command: RecreateCommand | "configure",
  targetDir: string,
): string[] => {
  // configure still refuses while the folder holds only a Compose file, so a
  // CLI container has to run first.
  if (command === "configure") {
    return [vaultCortexCommand("start", targetDir), vaultCortexCommand("configure", targetDir)]
  }
  return [vaultCortexCommand(command, targetDir)]
}

/**
 * The refusal of a command on an install a Docker Compose container runs, or
 * a Compose project reads: re-creating its container would take the install
 * away from Compose, and configure writes values Compose can read differently.
 */
export const describeComposeInstallRefusal = (params: {
  command: RecreateCommand | "configure"
  mode: Mode
  targetDir: string
  /**
   * The project's folder, from the label of the Compose container under the
   * install's name; undefined when only labels tie a project to this folder.
   */
  composeFolder: string | undefined
  done: DoneBeforeRefusal
}): string => {
  const { command, mode, targetDir, composeFolder, done } = params
  // The project's folder is named only when it is not the folder the user gave.
  const fromFolder = composeFolder === targetDir ? "" : ` from ${composeFolder}`
  const lead =
    composeFolder === undefined
      ? `A Docker Compose project uses ${targetDir} or its .env (the project may be stopped), so the CLI leaves this install alone.`
      : `Docker Compose runs this install${fromFolder}, so the CLI leaves it alone.`
  const guideSection = command === "configure" ? CONFIGURATION_SECTION : UPDATING_SECTION
  const cliCommandLines = listCliCommandsAfterCompose(command, targetDir)
    .map((commandLine) => `  ${commandLine}`)
    .join("\n")

  return [
    `${lead} ${describeDoneBeforeRefusal(done)}`,
    describeComposeWay(command),
    `Setup guide: ${SETUP_GUIDE_URLS[mode]}${guideSection}`,
    "To have the CLI run it instead, stop the project with docker compose down and the same files and options, then run:",
    cliCommandLines,
  ].join("\n")
}

/**
 * The refusal of configure on a folder with a Compose file and no container
 * that shows the CLI runs the install. Compose reads some values configure
 * writes differently, such as a # after a space.
 */
export const describeComposeFileConfigureRefusal = (params: {
  mode: Mode
  targetDir: string
  /** Why Docker could not show a container, when it was unavailable. */
  daemonStatus: Exclude<DaemonStatus, "running"> | undefined
}): string => {
  const { mode, targetDir, daemonStatus } = params
  const cause = daemonStatus
    ? `${targetDir} holds a Docker Compose file, and ${describeUnavailableDocker(daemonStatus)}, so the CLI can't tell whether it or Compose runs this install.`
    : `${targetDir} holds a Docker Compose file, and no container shows that the CLI runs this install.`
  const cliSteps = daemonStatus
    ? "If the CLI runs it, run configure again once Docker answers."
    : "If the CLI runs it, start it, then configure it:\n" +
      `  ${vaultCortexCommand("start", targetDir)}\n` +
      `  ${vaultCortexCommand("configure", targetDir)}`

  return [
    `${cause} Compose reads some .env values differently from the CLI, so nothing was changed.`,
    `If Compose runs it, edit .env as the setup guide shows, then run docker compose up -d ${WITH_COMPOSE_OPTIONS}:`,
    `  ${SETUP_GUIDE_URLS[mode]}${CONFIGURATION_SECTION}`,
    cliSteps,
  ].join("\n")
}

/**
 * The warning before a start in a folder that holds a Compose file while no
 * container exists, which both a stopped Compose project and a stopped CLI
 * install leave behind.
 */
export const describeComposeFileStart = (targetDir: string): string => {
  return (
    `${targetDir} holds a Docker Compose file. Starting here makes the CLI run this install, and docker compose up then fails on the container's name or its port.\n` +
    "To go back to Compose, stop the CLI's container first:\n" +
    `  ${vaultCortexCommand("down", targetDir)}`
  )
}

/** The clause that says why Docker is unavailable. */
export const describeUnavailableDocker = (
  daemonStatus: Exclude<DaemonStatus, "running">,
): string => {
  switch (daemonStatus) {
    case "not-running":
      return "Docker did not answer"
    case "permission-denied":
      return "the container runtime refused access to this user"
    case "not-installed":
      return "no container runtime was found"
  }
}

/** What a server re-created on empty CLI volumes loses, by mode: a local install's vault is a host folder, which it keeps. */
const describeDataLostOnEmptyVolumes = (mode: Mode): string => {
  switch (mode) {
    case "local":
      return "the search index would rebuild, and every MCP client would have to sign in again"
    case "remote":
      return "Obsidian Sync would download the vault again, and every MCP client would have to sign in again"
  }
}

/** How the owner of a container on other storage does what the command would have done. */
const describeOtherStorageRemedy = (params: {
  command: RecreateCommand | "configure" | "member"
  instanceName: string
  mode: Mode
  targetDir: string
}): string => {
  const { command, instanceName, mode, targetDir } = params
  const recreateByHand = "remove the container and create it again with the command you first used"
  // Only the remote guide has docker run commands; the local one covers the CLI and Compose.
  const recreateGuide =
    mode === "remote"
      ? ` The setup guide shows the commands:\n  ${SETUP_GUIDE_URLS.remote}${UPDATING_SECTION}`
      : ""

  switch (command) {
    case "start":
    case "restart":
      return `To ${command} it with the settings it has:\n  docker ${command} ${instanceName}\nTo apply changes in .env, ${recreateByHand}.${recreateGuide}`
    case "upgrade":
      return `To upgrade it, pull the new image, then ${recreateByHand}.${recreateGuide}`
    case "configure":
      return `To change its settings, edit ${targetDir}/.env yourself, then ${recreateByHand}. The setup guide lists the settings:\n  ${SETUP_GUIDE_URLS[mode]}${CONFIGURATION_SECTION}`
    case "member":
      return `To add or remove the member, edit MEMBER_SECRETS in ${targetDir}/.env yourself, then ${recreateByHand}. The setup guide shows the entry's form:\n  ${SETUP_GUIDE_URLS[mode]}${SHARING_SECTION}`
  }
}

/**
 * The refusal of a command on a container that keeps its data somewhere other
 * than the named volumes a CLI re-creation would mount, such as the remote
 * guide's single-volume layout.
 */
export const describeOtherStorageRefusal = (params: {
  /** "member" stands for member add and member remove. */
  command: RecreateCommand | "configure" | "member"
  instanceName: string
  mode: Mode
  targetDir: string
  installVolumes: ReadonlyArray<InstallVolumeMount>
  done: DoneBeforeRefusal
}): string => {
  const { command, instanceName, mode, targetDir, installVolumes, done } = params
  const volumeList = installVolumes
    .map((volumeMount) => `${volumeMount.name} at ${volumeMount.mountPath}`)
    .join(", ")
  return (
    `The container named "${instanceName}" keeps its data somewhere other than the volumes the CLI uses (${volumeList}). Re-creating it on those volumes would start the server without that data, so ${describeDataLostOnEmptyVolumes(mode)}. ${describeDoneBeforeRefusal(done)}\n` +
    describeOtherStorageRemedy({ command, instanceName, mode, targetDir })
  )
}

/**
 * The refusal of down and logs when no container holds the install's name but
 * a Compose project's labels name its folder: labels alone don't say which of
 * the project's containers is the server.
 */
export const describeComposeProjectWithoutContainer = (params: {
  command: "down" | "logs"
  instanceName: string
  mode: Mode
  targetDir: string
}): string => {
  const { command, instanceName, mode, targetDir } = params
  return (
    `No container is named "${instanceName}", but a Docker Compose project uses ${targetDir} or its .env (the project may be stopped). Run this ${WITH_COMPOSE_OPTIONS}:\n` +
    `  docker compose ${command}\n` +
    `Setup guide: ${SETUP_GUIDE_URLS[mode]}${UPDATING_SECTION}`
  )
}

/** Compose's start command, for the line that says how to start a stopped install again. */
export const COMPOSE_START_AGAIN = `docker compose up -d, ${WITH_COMPOSE_OPTIONS}`

/** The CLI command that finishes the user's operation once a port problem is fixed. */
type PortFixCommand = "upgrade" | "restart"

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
  finishCommand: PortFixCommand
}): string => {
  const { port, targetDir, containerName, finishCommand } = params
  const holder = containerName
    ? `the "${containerName}" container publishes it`
    : "another program on this machine holds it"
  const freeStep = containerName
    ? "Free the port, then run:"
    : "Free the port (a server you just stopped can take a few seconds to release it), then run:"
  const finishLine = `  ${vaultCortexCommand(finishCommand, targetDir)}`
  // configure restarts the server itself, which an upgrade still has to follow.
  const anotherPortLines =
    finishCommand === "upgrade"
      ? [
          "Or choose another port with configure, then upgrade:",
          `  ${vaultCortexCommand("configure", targetDir)}`,
          finishLine,
        ]
      : ["Or choose another port with:", `  ${vaultCortexCommand("configure", targetDir)}`]

  return [
    `Port ${port} is in use — ${holder}, so the server can't publish it.`,
    "Your current server, if any, is still running.",
    freeStep,
    finishLine,
    ...anotherPortLines,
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
  finishCommand: PortFixCommand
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

/**
 * How init's start offer ended: a start's outcome, or a refusal that start
 * would repeat, so the connect message must not name start as the next step.
 */
export type StartOfferStatus = StartStatus | "compose-install" | "other-storage"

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
    case "compose-install":
      return `Start the server with Docker Compose, as the lines above show:\n  docker compose up -d`
    case "other-storage":
      return "Start the server as the lines above show."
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
const needsSignInLines = (
  startStatus: StartOfferStatus,
  obsidianTokenMissing: boolean,
): boolean => {
  switch (startStatus) {
    case "setup":
      return true
    case "running":
    case "restarting":
      return false
    case "starting":
    case "not-started":
    case "compose-install":
    case "other-storage":
      return obsidianTokenMissing
  }
}

/** Remote start line: the start's outcome, plus the sign-in steps when the server needs them. */
const remoteStartLine = (params: {
  targetDir: string
  instanceName: string
  publicUrl: string
  startStatus: StartOfferStatus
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

const connectUrlBlock = (mcpUrl: string, tokenLine: string): string => {
  return `Connect your MCP client:
  ${paint("dim", "URL:")}        ${paint("cyan", mcpUrl)}
  ${tokenLine}`
}

// OAuth connect instruction + the Claude Code walkthrough — shared by every
// variant. You register the server by its URL however your MCP client allows:
// a CLI (`claude mcp add`, `opencode mcp add`), a connector dialog, or a
// config file — then approve the consent page. Claude Code is the worked
// example. The per-mode caveats (which clients need https, the localhost
// bridge) are appended by the builders. The connector is named after the
// instance, so a second instance gets its own entry instead of replacing the first.
const connectGuidance = (mcpUrl: string, instanceName: string): string => {
  return `Add the URL above as a remote MCP server (leave Client ID/Secret empty),
then approve the consent page with the token. For example, Claude Code:
  1. claude mcp add --scope user --transport http ${instanceName} ${mcpUrl}
  2. approve the browser consent page with the token above
  3. done — the client holds auto-refreshing access tokens; the token
     never sits in client config`
}

const curlGuidance = (mcpUrl: string): string => {
  return `Clients without OAuth, scripts, and curl send the token directly:
  curl -H "Authorization: Bearer <token>" ${mcpUrl}`
}

const smokeTest = (healthUrl: string): string => {
  return `Smoke test:
  curl ${healthUrl}`
}

/**
 * Remote health-check block. Running, in setup mode or still starting: the
 * CLI verified localhost on the VPS (or the container is still coming up),
 * but the public URL is a different check (ingress — DNS, TLS, proxy), so the
 * command stays, reworded as the works-from-any-device check. Not started or
 * exiting: the plain smoke test to run once the server is up.
 */
const remoteHealthCheckBlock = (healthUrl: string, startStatus: StartOfferStatus): string => {
  switch (startStatus) {
    case "running":
    case "setup":
    case "starting":
      return `Health check — works from any device that can reach the URL:
  curl ${healthUrl}`
    case "restarting":
    case "not-started":
    case "compose-install":
    case "other-storage":
      return smokeTest(healthUrl)
  }
}

// The restart command goes on its own line: it quotes targetDir, so wrapping
// it in quotes inside a sentence would break the copy-paste.
const editEnvGuidance = (targetDir: string): string => {
  return `Or edit ${targetDir}/.env directly — change a value (uncommenting it
first if needed), then apply it (plain docker restart does not re-read .env):
  ${vaultCortexCommand("restart", targetDir)}`
}

const updateGuidance = (targetDir: string): string => {
  return `Update to the latest release:
  ${vaultCortexCommand("upgrade", targetDir)}`
}

/**
 * The connect messages' Settings section. The list names what the configure
 * chooser offers in each mode. An install the CLI's start refused gets the
 * guide instead, because configure, restart and upgrade refuse it too.
 */
const settingsGuidance = (params: {
  targetDir: string
  mode: Mode
  startStatus: StartOfferStatus
}): string => {
  const { targetDir, mode, startStatus } = params

  if (startStatus === "compose-install" || startStatus === "other-storage") {
    return `Change settings and update the server as the setup guide shows:
  ${SETUP_GUIDE_URLS[mode]}${CONFIGURATION_SECTION}
  ${SETUP_GUIDE_URLS[mode]}${UPDATING_SECTION}`
  }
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
  startStatus: StartOfferStatus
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

${settingsGuidance({ targetDir, mode: "local", startStatus })}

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
  startStatus: StartOfferStatus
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

${settingsGuidance({ targetDir, mode: "remote", startStatus })}

For HTTPS options (API Gateway, Caddy, Cloudflare Tunnel), see:
${SETUP_GUIDE_URLS.remote}#https-access

${bottomRule()}`

  return connectMessage
}
