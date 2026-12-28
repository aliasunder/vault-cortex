/** Text only the member commands print (their refusals, the Docker Compose
 *  steps, what happened to a member's secret and each command's outcome), and the outcome type whose kind decides the exit code. */

import type { DaemonStatus, Mode } from "../adapters/docker.js"
import type { ComposeFormProblem } from "./compose-env-form.js"
import {
  SETUP_GUIDE_URLS,
  buildContainerRemovalFailedMessage,
  describeSecretCopied,
  describeSecretNotCopied,
  describeShownSecret,
  quoteForShell,
  vaultCortexCommand,
  type SecretCopyOutcome,
} from "./messages.js"

/** Printed in place of a member's name that no single quoting keeps literal in every shell. */
const MEMBER_NAME_PLACEHOLDER = "<name>"

const quoteMemberName = (
  shownName: string,
  platform: NodeJS.Platform = process.platform,
): string => {
  return quoteForShell({ text: shownName, placeholder: MEMBER_NAME_PLACEHOLDER, platform })
}

/** The command that copies a member's saved secret. */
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

const memberSecretLabel = (shownName: string): string => `${shownName}'s secret`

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

/** What the Compose texts call the MEMBER_SECRETS entry, which holds the name and the secret. */
export const describeEntryLabel = (shownName: string): string => `${shownName}'s entry`

/** The refusal of --no-clipboard on a Compose install, before any secret is made. */
export const describeComposeNeedsShow = (params: {
  shownName: string
  targetDir: string
}): string => {
  return (
    "This install is managed by Docker Compose, so member add saves nothing. To see the new entry instead of copying it, run:\n" +
    `  ${composeEntryShowCommand(params)}`
  )
}

/** The command that shows a new entry on a Compose install. */
export const composeEntryShowCommand = (params: {
  shownName: string
  targetDir: string
}): string => {
  const { shownName, targetDir } = params
  return vaultCortexCommand(`member add ${quoteMemberName(shownName)} --show`, targetDir)
}

/**
 * What `member add` prints on a Compose install once the user has the entry.
 * Nothing is saved, because Compose may read another .env, and reads some text
 * differently from the CLI.
 */
export const describeComposeEntrySteps = (params: {
  shownName: string
  evidence: ComposeEvidence
  targetDir: string
}): string => {
  const { shownName, evidence, targetDir } = params
  return (
    "Add it to MEMBER_SECRETS in the .env your Compose project reads, after a comma if others are listed. Then:\n" +
    "  docker compose up -d\n" +
    `  ${memberSecretCommand({ shownName, targetDir })}` +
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
  daemonStatus: Exclude<DaemonStatus, "running">
  secretShown: boolean
}): string => {
  const { shownName, targetDir, daemonStatus, secretShown } = params
  return describeSavedNotReady({
    shownName,
    targetDir,
    secretShown,
    reason: describeUnavailableDocker(daemonStatus),
    fix: "Once Docker answers, restart the server (upgrade one older than 1.5.0; with Docker Compose, docker compose up -d)",
    fixCommands: [vaultCortexCommand("restart", targetDir)],
  })
}

/**
 * `member add` saved the member, but the server doesn't run with them yet: why,
 * then what makes it run, then the command for the secret, unless --show
 * prints the secret below.
 */
const describeSavedNotReady = (params: {
  shownName: string
  targetDir: string
  secretShown: boolean
  reason: string
  fix: string
  fixCommands: ReadonlyArray<string>
}): string => {
  const { shownName, targetDir, secretShown, reason, fix, fixCommands } = params
  const status = secretShown
    ? `${shownName} is saved, but`
    : `${shownName} is saved. Nothing copied:`
  const lead = secretShown
    ? `${fix}. The secret works after that.`
    : `${fix}, then copy ${memberSecretLabel(shownName)}:`
  const commands = secretShown
    ? fixCommands
    : [...fixCommands, memberSecretCommand({ shownName, targetDir })]
  return [`${status} ${reason}.`, lead, ...commands.map((command) => `  ${command}`)].join("\n")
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
    `"${shownName}" already has a member secret in ${targetDir}/.env. To copy it:\n` +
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

/**
 * A member's secret on the clipboard, and what to send. The secret goes first,
 * because copying the address replaces it.
 */
export const describeMemberSecretCopied = (params: {
  shownName: string
  mcpUrl: string | undefined
  targetDir: string
}): string => {
  return (
    `${describeSecretCopied(memberSecretLabel(params.shownName))}\n` +
    `Send it to ${params.shownName} first, then this address: ${describeServerAddress(params)}`
  )
}

/** What `member add` did with the secret once the server ran with it. */
export const describeMemberSecretHandOver = (params: {
  outcome: SecretCopyOutcome
  shownName: string
  mcpUrl: string | undefined
  targetDir: string
}): string => {
  const { outcome, shownName, targetDir } = params
  const secretLabel = memberSecretLabel(shownName)
  const copyCommand = memberSecretCommand({ shownName, targetDir })

  switch (outcome) {
    case "copied":
      return `${describeMemberSecretCopied(params)}\nTo copy the secret again:\n  ${copyCommand}`
    case "not-copied":
    case "not-a-terminal":
      return describeSecretNotCopied({ outcome, secretLabel, copyCommand })
    case "no-clipboard":
      return describeSecretNotCopied({
        outcome,
        secretLabel,
        showCommand: vaultCortexCommand(
          `member get-secret ${quoteMemberName(shownName)} --show`,
          targetDir,
        ),
      })
  }
}

/** A member's secret for --show, with the address to send. */
export const describeShownMemberSecret = (params: {
  shownName: string
  secret: string
  mcpUrl: string | undefined
  targetDir: string
}): string => {
  const { shownName, secret } = params
  return (
    `${describeShownSecret({ secretLabel: memberSecretLabel(shownName), secret })}\n` +
    `Send it to ${shownName} with this address: ${describeServerAddress(params)}`
  )
}

/** The note when the hand-off's address names this computer. */
export const buildLoopbackMemberNote = (params: { mcpUrl: string; mode: Mode }): string => {
  const { mcpUrl, mode } = params
  return `${mcpUrl} works only on this computer. For another computer, give the server an https address:\n  ${SETUP_GUIDE_URLS[mode]}${SHARING_SECTION}`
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

/** How a start that did not end in a running server is told to the owner of a new member. */
type NotReadyOutcome = Exclude<MemberOutcome, { kind: "running" }>

/** Why the server doesn't run with the new member yet. */
const describeNotReadyReason = (outcome: NotReadyOutcome): string => {
  switch (outcome.kind) {
    case "setup":
      return "the server waits for your Obsidian sign-in"
    case "starting":
      return "the server is still starting"
    case "restarting":
      return "the server keeps restarting"
    case "not-started":
      return outcome.oldContainer === "running"
        ? "the restart failed, so the server still runs without them"
        : "the restart failed"
    case "start-failed":
      return `the restart failed: ${outcome.errorMessage}`
    case "stopped":
    case "no-container":
      return "the server isn't running"
  }
}

/** What makes the server run with the new member, and the commands for it. */
const chooseNotReadyFix = (
  outcome: NotReadyOutcome,
  targetDir: string,
): { fix: string; fixCommands: ReadonlyArray<string> } => {
  switch (outcome.kind) {
    case "setup":
      return { fix: "Sign in", fixCommands: [] }
    case "starting":
      return {
        fix: "Wait until it runs",
        fixCommands: [`${vaultCortexCommand("logs", targetDir)} --follow`],
      }
    case "restarting":
    case "not-started":
    case "start-failed":
      return {
        fix: "Fix the problem above and restart",
        fixCommands: [vaultCortexCommand("restart", targetDir)],
      }
    case "stopped":
      return { fix: "Start it", fixCommands: [vaultCortexCommand("start", targetDir)] }
    case "no-container":
      return {
        fix: "Start it (with Docker Compose, docker compose up -d)",
        fixCommands: [vaultCortexCommand("start", targetDir)],
      }
  }
}

/**
 * What `member add` prints when the server doesn't run with the new member
 * yet. It prints after start's own output, which "the problem above" means.
 */
export const describeAdditionNotReady = (params: {
  outcome: NotReadyOutcome
  shownName: string
  targetDir: string
  secretShown: boolean
}): string => {
  const { outcome, shownName, targetDir, secretShown } = params
  return describeSavedNotReady({
    shownName,
    targetDir,
    secretShown,
    reason: describeNotReadyReason(outcome),
    ...chooseNotReadyFix(outcome, targetDir),
  })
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
