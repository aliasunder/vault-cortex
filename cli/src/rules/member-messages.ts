/** Text only the member commands print (their refusals, the Docker Compose
 *  steps, what the owner sends a member and each command's outcome), and the
 *  outcome type whose kind decides the exit code. */

import type { DaemonStatus, Mode } from "../adapters/docker.js"
import type { ComposeFormProblem } from "./compose-env-form.js"
import type { MemberAccess } from "./member-access.js"
import {
  SETUP_GUIDE_URLS,
  buildContainerRemovalFailedMessage,
  describeValue,
  quoteForShell,
  vaultCortexCommand,
  WITH_COMPOSE_OPTIONS,
} from "./messages.js"
import {
  describeCopyFailed,
  describeHiddenSecret,
  describeHiddenSecretReason,
  type HiddenSecretReason,
} from "./secret-visibility.js"

/** Printed in place of a member's name that no single quoting keeps literal in every shell. */
const MEMBER_NAME_PLACEHOLDER = "<name>"

const quoteMemberName = (
  shownName: string,
  platform: NodeJS.Platform = process.platform,
): string => {
  return quoteForShell({ text: shownName, placeholder: MEMBER_NAME_PLACEHOLDER, platform })
}

/** The command that shows a member's saved secret. */
const memberSecretCommand = (params: {
  shownName: string
  targetDir: string
  platform?: NodeJS.Platform
}): string => {
  const { shownName, targetDir, platform } = params
  return vaultCortexCommand(
    `member get-secret ${quoteMemberName(shownName, platform)}`,
    targetDir,
    platform,
  )
}

/** What a command prints in place of a member's saved secret. */
export const describeHiddenMemberSecret = (params: {
  shownName: string
  targetDir: string
  reason: HiddenSecretReason
}): string => {
  const { shownName, targetDir, reason } = params
  return describeHiddenSecret({
    secretName: `${shownName}'s secret`,
    targetDir,
    reason,
    showCommand: memberSecretCommand({ shownName, targetDir }),
  })
}

/** The error of `member get-secret --copy` when no clipboard took the secret. */
export const describeMemberCopyFailed = (params: {
  shownName: string
  targetDir: string
}): string => {
  return describeCopyFailed({
    secretName: `${params.shownName}'s secret`,
    showCommand: memberSecretCommand(params),
  })
}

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
  | { kind: "running" }
  | { kind: "setup" | "starting" | "restarting" }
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

/**
 * The two ways to start an install whose container is not running: the CLI's
 * start, and for a Compose install, whose container the CLI could not see,
 * its guide's commands.
 */
const describeStartWays = (params: { targetDir: string; mode: Mode }): string => {
  const { targetDir, mode } = params
  return (
    `  CLI install:     ${vaultCortexCommand("start", targetDir)}\n` +
    `  Compose install: docker compose up -d in its folder, as its setup guide shows: ${SETUP_GUIDE_URLS[mode]}${RESTART_SECTION}`
  )
}

/**
 * What told the member commands that Docker Compose runs an install: a
 * Compose container (under the install's name, or labelled with its folder),
 * or only a Compose file in the folder, which a CLI install can also hold.
 */
export type ComposeEvidence = "container" | "compose-file"

/** The line a refusal on a Compose install adds when only a Compose file said so. */
const describeCliStartIfOnlyComposeFile = (params: {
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
    describeCliStartIfOnlyComposeFile({ evidence, targetDir })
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
    `"${shownName}" already has an entry in MEMBER_SECRETS in ${targetDir}/.env. To see their secret:\n` +
    `  ${memberSecretCommand({ shownName, targetDir })}\n` +
    `To give them a new one, delete their entry where your Compose project reads it, apply that with docker compose up -d, then run member add again, as the setup guide shows:\n` +
    `  ${SETUP_GUIDE_URLS[mode]}${RESTART_SECTION}` +
    describeCliStartIfOnlyComposeFile({ evidence, targetDir })
  )
}

/**
 * The refusal of `member add` on a Compose install where the new entry may not
 * be shown, before any secret is made: nothing is saved, so it would be lost.
 */
export const describeComposeEntryHidden = (params: {
  shownName: string
  evidence: ComposeEvidence
  targetDir: string
  reason: HiddenSecretReason
}): string => {
  const { shownName, evidence, targetDir, reason } = params
  return (
    "This install is managed by Docker Compose, so member add saves nothing and shows the new entry for the owner to paste. " +
    `It isn't shown here, ${describeHiddenSecretReason(reason)}. A person can run this in a terminal window:\n` +
    `  ${vaultCortexCommand(`member add ${quoteMemberName(shownName)}`, targetDir)}` +
    describeCliStartIfOnlyComposeFile({ evidence, targetDir })
  )
}

/**
 * The entry `member add` makes on a Compose install, and how to apply it.
 * Nothing is saved, because Compose may read another .env, and reads some text
 * differently from the CLI.
 */
export const describeComposeEntry = (params: {
  entry: string
  evidence: ComposeEvidence
  targetDir: string
}): string => {
  const { entry, evidence, targetDir } = params
  return (
    "Nothing was saved, because Docker Compose runs this install.\n" +
    `${describeValue("Add this to MEMBER_SECRETS in the .env your Compose project reads, after a comma if others are listed", entry)}\n` +
    `Then apply it, ${WITH_COMPOSE_OPTIONS}:\n  docker compose up -d` +
    describeCliStartIfOnlyComposeFile({ evidence, targetDir })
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
    "This install is managed by Docker Compose, and the vault-cortex commands can't change a Compose install's server. Nothing was changed. To remove a member, delete their entry from MEMBER_SECRETS, and from MEMBER_ACCESS if they have one there, where your Compose project reads them (its .env in the setup guide). Then apply the change with docker compose up -d, as its setup guide shows:\n" +
    `  ${SETUP_GUIDE_URLS[mode]}${RESTART_SECTION}` +
    describeCliStartIfOnlyComposeFile({ evidence, targetDir })
  )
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

/** The warning of `member list` and `member get-secret` when .env could name members on a line the CLI doesn't read. */
export const describeUnreadMemberLine = (targetDir: string): string => {
  const formProblem = describeComposeFormProblem({ problem: { kind: "other-form" }, targetDir })
  return `${formProblem} The CLI doesn't see a member on that line.`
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
  const nameArgument = quoteMemberName(shownName, platform)
  return (
    `"${shownName}" already has a member secret in ${targetDir}/.env. To see it:\n` +
    `  ${memberSecretCommand({ shownName, targetDir, platform })}\n` +
    "To give them a new one:\n" +
    `  ${vaultCortexCommand(`member remove ${nameArgument}`, targetDir, platform)}\n` +
    `  ${vaultCortexCommand(`member add ${nameArgument}`, targetDir, platform)}`
  )
}

/** The refusal of a name that is not listed, with the names that are. */
export const describeNoSuchMember = (params: {
  shownName: string
  shownListedNames: ReadonlyArray<string>
  targetDir: string
}): string => {
  const { shownName, shownListedNames, targetDir } = params
  const listedLine =
    shownListedNames.length > 0
      ? `Members: ${shownListedNames.join(", ")}.`
      : `No members are saved in ${targetDir}/.env.`
  return `No member named "${shownName}" in ${targetDir}/.env. ${listedLine}`
}

/** The refusal of `member remove` for a name not listed. */
export const describeMemberNotListed = (params: {
  shownName: string
  shownListedNames: ReadonlyArray<string>
  targetDir: string
}): string => {
  return (
    `${describeNoSuchMember(params)}\n` +
    `If an earlier member remove saved this removal but the server wasn't re-created, apply it with:\n` +
    `  ${vaultCortexCommand("restart", params.targetDir)}`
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

/** What the owner sends with the secret. Without a PUBLIC_URL the server accepts, there is no address to print. */
const describeServerAddress = (params: {
  mcpUrl: string | undefined
  targetDir: string
}): string => {
  const { mcpUrl, targetDir } = params
  return mcpUrl ?? `PUBLIC_URL in ${targetDir}/.env, with /mcp at its end`
}

/** What the owner sends a member, each value alone on its line, and what the member does with it. */
export const describeMemberHandOff = (params: {
  shownName: string
  secret: string
  mcpUrl: string | undefined
  targetDir: string
}): string => {
  const { shownName, secret } = params
  return (
    `Send ${shownName} both of these, privately:\n\n` +
    `${describeValue("Address", describeServerAddress(params))}\n` +
    `${describeValue("Secret", secret)}\n\n` +
    `${shownName} adds the address in an app, then pastes the secret on the page that opens.`
  )
}

/** What `member add` says after the hand-off, for an owner who needs the values again. */
export const describeMemberSecretAgain = (params: {
  shownName: string
  targetDir: string
}): string => {
  return `To see this again:\n  ${memberSecretCommand(params)}`
}

/** What `member get-secret --copy` prints. The secret goes first, because copying the address replaces it. */
export const describeMemberSecretCopied = (params: {
  shownName: string
  mcpUrl: string | undefined
  targetDir: string
}): string => {
  const { shownName } = params
  return `${shownName}'s secret copied. Send it to ${shownName} first, then this address: ${describeServerAddress(params)}`
}

/** The note when the hand-off's address names this computer. */
export const buildLoopbackMemberNote = (params: { mcpUrl: string; mode: Mode }): string => {
  const { mcpUrl, mode } = params
  return `${mcpUrl} works only on this computer. For another computer, give the server an https address:\n  ${SETUP_GUIDE_URLS[mode]}${SHARING_SECTION}`
}

/** Why the server doesn't run with a new member yet: how applying the change ended, or no Docker to apply it with. */
type NotReadyCause =
  | Exclude<MemberOutcome, { kind: "running" }>
  | { kind: "docker-unavailable"; daemonStatus: Exclude<DaemonStatus, "running"> }

/** The reason, what makes the server run with the member, and the command for that. */
const chooseNotReadyText = (
  cause: NotReadyCause,
  targetDir: string,
): { reason: string; fix: string; fixCommand?: string } => {
  const startCommand = vaultCortexCommand("start", targetDir)
  const restartCommand = vaultCortexCommand("restart", targetDir)
  const fixAndRestart = { fix: "Fix the problem above and restart", fixCommand: restartCommand }

  switch (cause.kind) {
    case "setup":
      return { reason: "the server waits for your Obsidian sign-in", fix: "Sign in" }
    case "starting":
      return {
        reason: "the server is still starting",
        fix: "Wait until it runs",
        fixCommand: `${vaultCortexCommand("logs", targetDir)} --follow`,
      }
    case "restarting":
      // start's own warning, printed above this text, already gives the restart command.
      return { reason: "the server keeps restarting", fix: "Fix the problem above" }
    case "not-started": {
      const oldServerNote =
        cause.oldContainer === "running" ? ", so the server still runs without them" : ""
      return { reason: `the restart failed${oldServerNote}`, ...fixAndRestart }
    }
    case "start-failed":
      return { reason: `the restart failed: ${cause.errorMessage}`, ...fixAndRestart }
    case "stopped":
      return { reason: "the server isn't running", fix: "Start it", fixCommand: startCommand }
    case "no-container":
      return {
        reason: "the server isn't running",
        fix: "Start it (with Docker Compose, docker compose up -d)",
        fixCommand: startCommand,
      }
    case "docker-unavailable":
      return {
        reason: describeUnavailableDocker(cause.daemonStatus),
        fix: "Once Docker answers, restart the server (upgrade one older than 1.5.0; with Docker Compose, docker compose up -d)",
        fixCommand: restartCommand,
      }
  }
}

/**
 * What `member add` prints when it saved the member but the server doesn't run
 * with them yet. After a start, it prints below start's own output, which "the
 * problem above" means.
 */
export const describeAdditionNotReady = (params: {
  cause: NotReadyCause
  shownName: string
  targetDir: string
}): string => {
  const { cause, shownName, targetDir } = params
  const { reason, fix, fixCommand } = chooseNotReadyText(cause, targetDir)
  const fixLines = fixCommand ? `${fix}:\n  ${fixCommand}` : `${fix}.`
  return `${shownName} is saved, but ${reason}.\n${fixLines}\n${shownName}'s secret works after that.`
}

/**
 * What `member remove` says about an entry it deleted from MEMBER_ACCESS. A
 * member who is added again, for example for a new secret, has no limit.
 */
export const describeRemovedLimit = (params: {
  shownName: string
  /** Undefined when the entry set no valid limit. */
  access: MemberAccess | undefined
}): string => {
  const { shownName, access } = params

  if (!access) {
    return `Removed ${shownName}'s entry from MEMBER_ACCESS. It limited nothing, because the server does not accept it. If you add ${shownName} again, you can limit them with ${shownName}:read-only or ${shownName}:create-only there. Without a limit, they get the same access as your MCP token.`
  }
  const entry = `${shownName}:${access}`
  return `Removed ${entry} from MEMBER_ACCESS. If you add ${shownName} again, put ${entry} back there too. Without it, they get the same access as your MCP token.`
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
      return `${saved}, and removed the stopped container (its docker logs went with it), so Docker can't resume it with the old settings. ${approvedSignInsAtSentenceStart} end when the server next starts:`
    case "no-container":
      return `${saved}. ${approvedSignInsAtSentenceStart} end when the server next starts:`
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
    // Never a Compose container, which member remove refuses first.
    case "stopped":
      return `${lead}\n  ${vaultCortexCommand("start", targetDir)}`
    case "no-container":
      return `${lead}\n${describeStartWays({ targetDir, mode })}`
  }
}
