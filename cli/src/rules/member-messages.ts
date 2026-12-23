/** Text only the member commands print (their refusals, the Docker Compose
 *  instructions, the hand-off a new member is sent and each command's
 *  outcome), and the outcome type whose kind decides the exit code. */

import type { DaemonStatus, InstallVolumeMount, Mode } from "../adapters/docker.js"
import type { ComposeFormProblem } from "./compose-env-form.js"
import {
  SETUP_GUIDE_URLS,
  buildContainerRemovalFailedMessage,
  paint,
  quoteForShell,
  vaultCortexCommand,
} from "./messages.js"

/** Printed in place of a member's name that no single quoting keeps literal in every shell. */
const MEMBER_NAME_PLACEHOLDER = "<name>"

/** The guides' Restart section, whose note says how a Compose install applies a changed .env. */
const RESTART_SECTION = "#restart"

/** The guides' section on giving each person their own member secret. */
const SHARING_SECTION = "#sharing-a-vault-with-several-people"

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

/** What a server re-created on empty CLI volumes loses, by mode: a local install's vault is a host folder, which it keeps. */
const describeDataLostOnEmptyVolumes = (mode: Mode): string => {
  switch (mode) {
    case "local":
      return "the search index would rebuild, and every MCP client would have to sign in again"
    case "remote":
      return "Obsidian Sync would download the vault again, and every MCP client would have to sign in again"
  }
}

/**
 * The refusal of a member change, before anything is written, on a container
 * that keeps its data somewhere other than the named volumes a CLI
 * re-creation would mount, such as the remote guide's single-volume layout.
 */
export const describeOtherStorageMemberChange = (params: {
  instanceName: string
  mode: Mode
  targetDir: string
  installVolumes: ReadonlyArray<InstallVolumeMount>
}): string => {
  const { instanceName, mode, targetDir, installVolumes } = params
  const volumeList = installVolumes
    .map((volumeMount) => `${volumeMount.name} at ${volumeMount.mountPath}`)
    .join(", ")
  return (
    `The container named "${instanceName}" keeps its data somewhere other than the volumes the CLI uses (${volumeList}). Re-creating it on those volumes would start the server without that data, so ${describeDataLostOnEmptyVolumes(mode)}. Nothing was changed. To add or remove the member, edit MEMBER_SECRETS in ${targetDir}/.env yourself, then remove the container and create it again with the command you first used. Don't use the CLI's start, restart or upgrade for this: each re-creates the container on the CLI's volumes. The setup guide shows the entry's form:\n` +
    `  ${SETUP_GUIDE_URLS[mode]}${SHARING_SECTION}`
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
      return `A line in ${targetDir}/.env could set MEMBER_SECRETS in a form the CLI doesn't read, and Docker Compose may read that line. The CLI reads only MEMBER_SECRETS= at the start of a line (spaces or tabs before it are fine), with no export before the name, no space or colon after it, no quote before it in a comment, and no carriage return or Unicode line break inside the value.`
    case "special-character": {
      const entrySubject = problem.entryName ? `The entry for "${problem.entryName}"` : "An entry"
      return `${entrySubject} in MEMBER_SECRETS would hold a $, a # after a space, or a quote at the start of the list, which Docker Compose reads differently from the CLI.`
    }
  }
}

/** The warning of `member list` when .env could name members on a line the CLI doesn't read. */
export const describeUnreadMemberLine = (targetDir: string): string => {
  const formProblem = describeComposeFormProblem({ problem: { kind: "other-form" }, targetDir })
  return `${formProblem} A member on that line may be missing from this list.`
}

/**
 * What describeComposeFormRefusal tells the owner to do about text Compose
 * reads differently, by what kept the CLI from telling which tool runs the
 * install.
 */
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
 * What describeComposeFormRefusal tells the owner to do. A line in another
 * form has to be rewritten whichever tool runs the install: `docker run`
 * refuses a .env with an export or spaced line, and never takes a colon line as
 * this setting, so starting the server first would not apply it.
 */
const describeComposeFormRemedy = (params: {
  problem: ComposeFormProblem
  cause: UnknownManagerCause
  targetDir: string
  mode: Mode
}): string => {
  const { problem, cause, targetDir, mode } = params

  switch (problem.kind) {
    case "other-form":
      return "Rewrite that line to start with MEMBER_SECRETS=, or delete it, then run the command again."
    case "special-character":
      return describeUnknownManagerRemedy({ cause, targetDir, mode })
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
  const { problem, targetDir } = params
  return `${describeComposeFormProblem({ problem, targetDir })} Nothing was changed.\n${describeComposeFormRemedy(params)}`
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

/**
 * The hand-off tells the owner to send it at one of two points:
 * - "once-applied": after the owner applies the Compose entry printed below it;
 * - "once-restarted": once the server runs with the saved entry. A CLI
 *   install's hand-off prints before the restart, so it gets this timing even
 *   when its container was already running.
 */
export type HandOffTiming = "once-applied" | "once-restarted"

/** The hand-off's opening words, which say when to send. */
const describeSendLead = (shownName: string, sendWhen: HandOffTiming): string => {
  switch (sendWhen) {
    case "once-applied":
      return `Once the entry below is applied, send ${shownName}`
    case "once-restarted":
      return `Once the server runs with the new entry (the lines after the secret say when), send ${shownName}`
  }
}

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
  return (
    `${describeSendLead(shownName, sendWhen)} ${whatToSend} by copy and paste: a retyped ${secret.length}-character secret is easy to get wrong. They paste the secret on the consent page in place of MCP_AUTH_TOKEN.` +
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
