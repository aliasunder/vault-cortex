import {
  imageForMode,
  type DaemonStatus,
  type InstallContainer,
  type Mode,
} from "../adapters/docker.js"
import type { Clipboard } from "../adapters/clipboard.js"
import type { Prompts } from "../adapters/prompts.js"
import { generateToken } from "../adapters/token.js"
import { urlNamesLoopbackHost } from "../rules/bind-address.js"
import {
  findComposeFormProblem,
  pastedEntryHoldsComposeSpecialText,
} from "../rules/compose-env-form.js"
import { readEnvPublicUrl, validatePublicUrl, type EnvValues } from "../rules/env-values.js"
import {
  addMemberToEnv,
  describeInvalidMemberName,
  EMPTY_MEMBER_NAME_MESSAGE,
  formatMemberSecrets,
  imagePredatesMemberSecrets,
  parseMemberSecrets,
  readMemberSecretInputs,
  removeMemberFromEnv,
  showMemberName,
} from "../rules/member-secrets.js"
import {
  buildLoopbackMemberNote,
  composeEntryShowCommand,
  describeAdditionNotReady,
  describeAdditionWithoutDocker,
  describeComposeEntrySteps,
  describeComposeFormRefusal,
  describeComposeMemberAlreadyListed,
  describeComposeMemberRemoval,
  describeComposeNeedsShow,
  describeComposeSpecialMemberName,
  describeEntryLabel,
  describeImageBeforeMemberSecrets,
  describeMemberAlreadyListed,
  describeMemberNotListed,
  describeMemberSecretCopied,
  describeMemberSecretHandOver,
  describeNoSuchMember,
  describeRemovalOutcome,
  describeShownMemberSecret,
  describeUnreadMemberLine,
  memberOutcomeSucceeded,
  type ComposeEvidence,
  type MemberOutcome,
} from "../rules/member-messages.js"
import {
  buildDaemonUnavailableMessage,
  describeEnvFix,
  describeOtherStorageRefusal,
  describeSecretCopied,
  describeShownSecret,
  mcpUrlFor,
  SHOW_NEEDS_TERMINAL,
} from "../rules/messages.js"
import { requireInitializedDir, type InitializedDir } from "../steps/deployment.js"
import { resolveInstallManager } from "../steps/install-manager.js"
import { memberChange, type MemberChangeDeps } from "../steps/member-change.js"
import { secretCopy, type AutoCopyFlags, type SecretCopyDeps } from "../steps/secret-copy.js"
import { unsavedSecret } from "../steps/unsaved-secret.js"

export type MemberFlags = {
  dir?: string
}

export type MemberAddFlags = MemberFlags &
  AutoCopyFlags & {
    /** Prints the secret in place of copying it. */
    show?: boolean
  }

export type MemberGetSecretFlags = MemberFlags & {
  /** Prints the secret in place of copying it. */
  show?: boolean
}

export type MemberListDeps = {
  prompts: Prompts
}

export type MemberAddDeps = MemberChangeDeps & SecretCopyDeps

export type MemberGetSecretDeps = {
  prompts: Prompts
  clipboard: Clipboard
  outputIsTerminal: boolean
}

/** A CLI install, with the container holding its name when one does. */
type CliInstall = InitializedDir & { kind: "cli"; container: InstallContainer | undefined }

/** A Docker Compose install, whose .env the member commands never write. */
type ComposeInstall = InitializedDir & { kind: "compose"; evidence: ComposeEvidence }

/** An install whose Docker is not running, refuses this user or is not installed, so no container could be read. */
type DockerUnavailableInstall = InitializedDir & {
  kind: "docker-unavailable"
  daemonStatus: Exclude<DaemonStatus, "running">
}

/** Each kind's envContent is the text every later step works from, and the text a write compares the file with first. */
type ResolvedInstall = CliInstall | ComposeInstall | DockerUnavailableInstall

/**
 * The install in the folder, with the tool that runs it, or undefined after
 * reporting why no member can be changed:
 * - with Docker unavailable, a Compose file in the folder means Compose,
 *   because nothing then shows that the CLI runs the install;
 * - a container that keeps its data on other storage is refused. A member
 *   change re-creates a running container on the CLI's volumes, and its outcome
 *   tells a stopped one's owner to start it, which does the same.
 */
const resolveInstall = (
  flags: MemberFlags,
  deps: MemberChangeDeps,
): ResolvedInstall | undefined => {
  const { prompts } = deps
  const initialized = requireInitializedDir(flags.dir, prompts)

  if (!initialized) return undefined
  const manager = resolveInstallManager(initialized, deps)

  if (!manager) return undefined

  switch (manager.kind) {
    case "cli":
      return { ...initialized, kind: "cli", container: manager.container }
    case "compose":
    case "compose-labels":
      return { ...initialized, kind: "compose", evidence: "container" }
    case "compose-file":
      return { ...initialized, kind: "compose", evidence: "compose-file" }
    case "docker-unavailable":
      if (manager.folderHoldsComposeFile) {
        return { ...initialized, kind: "compose", evidence: "compose-file" }
      }
      return {
        ...initialized,
        kind: "docker-unavailable",
        daemonStatus: manager.daemonStatus,
      }
    case "other-storage":
      prompts.error(
        describeOtherStorageRefusal({
          instanceName: initialized.instanceName,
          mode: initialized.mode,
          targetDir: initialized.targetDir,
        }),
      )
      return undefined
  }
}

/**
 * Refuses a member change when no container shows that the CLI runs the
 * install and Docker Compose could read the MEMBER_SECRETS in newEnvContent
 * differently: nothing then rules out a Compose project that reads this .env
 * from a Compose file elsewhere. `member remove` also passes the unchanged
 * .env, for a name it doesn't find.
 * True when it refused.
 */
const refuseComposeFormProblem = (
  params: { newEnvContent: string; install: CliInstall | DockerUnavailableInstall },
  prompts: Prompts,
): boolean => {
  const { newEnvContent, install } = params

  if (install.kind === "cli" && install.container) return false
  const problem = findComposeFormProblem(newEnvContent)

  if (!problem) return false
  prompts.error(
    describeComposeFormRefusal({
      problem,
      cause: install.kind === "cli" ? "no-container" : install.kind,
      targetDir: install.targetDir,
      mode: install.mode,
    }),
  )
  return true
}

/** Whether .env could set MEMBER_SECRETS on a line the CLI doesn't read and Docker Compose may. */
const holdsUnreadMemberLine = (envContent: string): boolean => {
  return findComposeFormProblem(envContent)?.kind === "other-form"
}

/**
 * Prints the command's outcome text, as a log when the outcome succeeded and
 * a warning otherwise, then the outro on success. Returns the exit code.
 */
const finishMemberChange = (
  params: { outcome: MemberOutcome; outcomeMessage: string; successOutro: string },
  prompts: Prompts,
): number => {
  const { outcome, outcomeMessage, successOutro } = params

  if (memberOutcomeSucceeded(outcome)) {
    prompts.log(outcomeMessage)
    prompts.outro(successOutro)
    return 0
  }
  prompts.warn(outcomeMessage)
  return 1
}

/** The address to send with a new member's secret, when PUBLIC_URL is one the server accepts. */
const readMemberMcpUrl = (envValues: EnvValues, mode: Mode): string | undefined => {
  const publicUrl = readEnvPublicUrl(envValues)

  if (!publicUrl || validatePublicUrl(publicUrl).kind === "error") return undefined
  return mcpUrlFor({ mode, publicUrl })
}

/** Warns that the address to send works only on this computer, when it does. */
const warnAboutLoopbackAddress = (
  params: { mcpUrl: string | undefined; mode: Mode },
  prompts: Prompts,
): void => {
  const { mcpUrl, mode } = params

  if (mcpUrl && urlNamesLoopbackHost(mcpUrl)) {
    prompts.warn(buildLoopbackMemberNote({ mcpUrl, mode }))
  }
}

/**
 * The refusal for a MEMBER_SECRETS problem, with where to fix it. The
 * member-secrets rule gives the server's message, which ends without a period.
 */
const describeMemberSecretsFix = (params: { problem: string; targetDir: string }): string => {
  return describeEnvFix({ problem: `${params.problem}.`, targetDir: params.targetDir })
}

/**
 * Makes the new member's secret and the .env text with their entry added, or
 * reports why not: the name is already listed, or the list is one the server
 * would refuse.
 */
const prepareAddition = (
  params: { memberName: string; install: InitializedDir },
  prompts: Prompts,
): { secret: string; envContent: string } | undefined => {
  const { memberName, install } = params
  const secret = generateToken()
  const addition = addMemberToEnv({ envContent: install.envContent, memberName, secret })

  switch (addition.kind) {
    case "listed":
      prompts.error(
        describeMemberAlreadyListed({ shownName: memberName, targetDir: install.targetDir }),
      )
      return undefined
    case "invalid":
      prompts.error(
        describeMemberSecretsFix({ problem: addition.message, targetDir: install.targetDir }),
      )
      return undefined
    case "ok":
      return { secret, envContent: addition.envContent }
  }
}

/**
 * `member add` on a Docker Compose install: makes the entry, copies or shows
 * it, and saves nothing. Compose may read its list from another .env, and
 * reads some text differently from the CLI, so the owner adds the entry where
 * their project reads it.
 */
const handOverComposeEntry = async (
  params: { memberName: string; install: ComposeInstall; flags: MemberAddFlags },
  deps: MemberAddDeps,
): Promise<number> => {
  const { memberName, install, flags } = params
  const { prompts } = deps
  const { evidence, targetDir } = install

  const currentRead = parseMemberSecrets(readMemberSecretInputs(install.envValues))
  const listedNames =
    currentRead.kind === "ok" ? currentRead.memberSecrets.map(({ name }) => name) : []

  const composeReadsNameDifferently = pastedEntryHoldsComposeSpecialText({
    entryText: memberName,
    listValue: install.envValues.get("MEMBER_SECRETS"),
    listedCount: listedNames.length,
  })

  if (composeReadsNameDifferently) {
    prompts.error(
      describeComposeSpecialMemberName({
        shownName: memberName,
        evidence: install.evidence,
        targetDir: install.targetDir,
      }),
    )
    return 1
  }
  if (listedNames.includes(memberName)) {
    prompts.error(
      describeComposeMemberAlreadyListed({
        shownName: memberName,
        evidence: install.evidence,
        targetDir: install.targetDir,
        mode: install.mode,
      }),
    )
    return 1
  }
  const show = Boolean(flags.show)

  if (flags.clipboard === false && !show) {
    prompts.error(describeComposeNeedsShow({ shownName: memberName, targetDir }))
    return 1
  }
  const labels = {
    secretLabel: describeEntryLabel(memberName),
    showCommand: composeEntryShowCommand({ shownName: memberName, targetDir }),
  }
  const delivery = await unsavedSecret.chooseDelivery({ ...labels, show }, deps)

  if (delivery === "none") return 1
  const addition = prepareAddition({ memberName, install }, prompts)

  if (!addition) return 1
  const entry = formatMemberSecrets([{ name: memberName, secret: addition.secret }])
  const delivered = await unsavedSecret.deliver({ ...labels, delivery, secret: entry }, deps)

  switch (delivered) {
    case "none":
      return 1
    case "copied":
      prompts.success(`${describeSecretCopied(labels.secretLabel)} It isn't saved anywhere.`)
      break
    case "show":
      prompts.print(describeShownSecret({ secretLabel: labels.secretLabel, secret: entry }))
      break
  }
  prompts.log(describeComposeEntrySteps({ shownName: memberName, evidence, targetDir }))
  prompts.outro("Nothing saved.")
  return 0
}

/** Prints a member's secret for --show, with the address to send. */
const showMemberSecret = (
  params: { memberName: string; secret: string; install: InitializedDir },
  prompts: Prompts,
): void => {
  const { memberName, secret, install } = params
  const { mode, targetDir } = install
  const mcpUrl = readMemberMcpUrl(install.envValues, mode)

  prompts.print(
    describeShownMemberSecret({
      shownName: showMemberName(memberName),
      secret,
      mcpUrl,
      targetDir,
    }),
  )
  warnAboutLoopbackAddress({ mcpUrl, mode }, prompts)
}

/** Copies a new member's secret once the server runs with it, and says how that ended. */
const copyNewMemberSecret = (
  params: { memberName: string; secret: string; install: InitializedDir; flags: MemberAddFlags },
  deps: MemberAddDeps,
): void => {
  const { memberName, secret, install, flags } = params
  const { prompts } = deps
  const { mode, targetDir } = install
  const mcpUrl = readMemberMcpUrl(install.envValues, mode)
  const outcome = secretCopy.copyAtEnd({ secret, flags }, deps)
  const message = describeMemberSecretHandOver({
    outcome,
    shownName: memberName,
    mcpUrl,
    targetDir,
  })

  if (outcome !== "copied") {
    prompts.log(message)
    return
  }
  prompts.success(message)
  warnAboutLoopbackAddress({ mcpUrl, mode }, prompts)
}

/**
 * Ends `member add` on a CLI install: what is left to do when the server
 * doesn't run with the new member yet, then the secret with --show, or its copy
 * once the server runs. Returns the exit code of the restart, because the
 * member is saved however the secret reaches the owner.
 */
const finishAddition = (
  params: {
    outcome: MemberOutcome
    memberName: string
    secret: string
    install: InitializedDir
    flags: MemberAddFlags
  },
  deps: MemberAddDeps,
): number => {
  const { outcome, memberName, secret, install, flags } = params
  const { prompts } = deps
  const secretShown = Boolean(flags.show)
  const succeeded = memberOutcomeSucceeded(outcome)

  if (outcome.kind !== "running") {
    const notReady = describeAdditionNotReady({
      outcome,
      shownName: memberName,
      targetDir: install.targetDir,
      secretShown,
    })

    if (succeeded) prompts.log(notReady)
    else prompts.warn(notReady)
  }
  if (secretShown) showMemberSecret({ memberName, secret, install }, prompts)
  else if (outcome.kind === "running") {
    copyNewMemberSecret({ memberName, secret, install, flags }, deps)
  }
  if (!succeeded) return 1
  prompts.outro("Member added.")
  return 0
}

/**
 * `member add` while Docker is unavailable: saves the entry, which takes
 * effect when the server is next re-created from .env, as `configure` saves
 * its settings with Docker stopped.
 */
const addMemberWithoutDocker = (
  params: { memberName: string; install: DockerUnavailableInstall; flags: MemberAddFlags },
  deps: MemberAddDeps,
): number => {
  const { memberName, install, flags } = params
  const { prompts } = deps
  const addition = prepareAddition({ memberName, install }, prompts)

  if (!addition) return 1
  const composeFormRefused = refuseComposeFormProblem(
    { newEnvContent: addition.envContent, install },
    prompts,
  )

  if (composeFormRefused) return 1
  const changeWritten = memberChange.write(
    { install, newEnvContent: addition.envContent, stoppedContainerRemoved: false },
    prompts,
  )

  if (!changeWritten) return 1
  prompts.warn(
    describeAdditionWithoutDocker({
      shownName: memberName,
      targetDir: install.targetDir,
      daemonStatus: install.daemonStatus,
      secretShown: Boolean(flags.show),
    }),
  )

  if (flags.show) showMemberSecret({ memberName, secret: addition.secret, install }, prompts)
  prompts.outro("Member added.")
  return 0
}

/**
 * `member add` on a CLI install: writes the entry and re-creates a running
 * container so the server reads it. A stopped container is left alone, with a
 * warning that Docker would resume it with the old settings.
 */
const addMemberToCliInstall = async (
  params: { memberName: string; install: CliInstall; flags: MemberAddFlags },
  deps: MemberAddDeps,
): Promise<number> => {
  const { memberName, install, flags } = params
  const { prompts, docker } = deps
  // Every start re-creates the container from the mode's tag, so that image's
  // server is the one that reads the new entry.
  const createdAt = docker.imageCreatedAt(imageForMode(install.mode))

  if (createdAt && imagePredatesMemberSecrets(createdAt)) {
    prompts.error(describeImageBeforeMemberSecrets({ createdAt, targetDir: install.targetDir }))
    return 1
  }
  const addition = prepareAddition({ memberName, install }, prompts)

  if (!addition) return 1
  const composeFormRefused = refuseComposeFormProblem(
    { newEnvContent: addition.envContent, install },
    prompts,
  )

  if (composeFormRefused) return 1
  const containerPlan = memberChange.planContainerChange(install, prompts)

  if (containerPlan.kind === "refused") return 1
  const changeWritten = memberChange.write(
    { install, newEnvContent: addition.envContent, stoppedContainerRemoved: false },
    prompts,
  )

  if (!changeWritten) return 1
  // The secret works only once the server runs with it, so it is handed over
  // after the restart.
  const outcome = await memberChange.apply(containerPlan, deps)

  return finishAddition({ outcome, memberName, secret: addition.secret, install, flags }, deps)
}

/**
 * Adds a member. It generates their secret, saves it to MEMBER_SECRETS in the
 * install's .env and copies it for the owner to send once the server runs with
 * it, or, on a Docker Compose install, copies the entry to paste and saves
 * nothing. --show prints the secret or the entry instead.
 */
export const runMemberAdd = async (
  name: string,
  flags: MemberAddFlags,
  deps: MemberAddDeps,
): Promise<number> => {
  const { prompts, outputIsTerminal } = deps

  prompts.intro("vault-cortex member add")
  if (flags.show && !outputIsTerminal) {
    prompts.error(SHOW_NEEDS_TERMINAL)
    return 1
  }
  const memberName = name.trim()
  const nameProblem = describeInvalidMemberName(memberName)

  if (nameProblem) {
    prompts.error(nameProblem)
    return 1
  }
  const install = resolveInstall(flags, deps)

  if (!install) return 1

  switch (install.kind) {
    case "compose":
      return handOverComposeEntry({ memberName, install, flags }, deps)
    case "docker-unavailable":
      return addMemberWithoutDocker({ memberName, install, flags }, deps)
    case "cli":
      return addMemberToCliInstall({ memberName, install, flags }, deps)
  }
}

/**
 * `member remove` on a CLI install: deletes every MEMBER_SECRETS entry under
 * the name and re-creates a running container, whose server then ends the
 * sign-ins approved with that secret before it accepts any request. A stopped
 * container is removed before the write instead of started.
 */
const removeMemberFromCliInstall = async (
  params: { memberName: string; install: CliInstall },
  deps: MemberChangeDeps,
): Promise<number> => {
  const { memberName, install } = params
  const { prompts } = deps
  const shownName = showMemberName(memberName)
  const removal = removeMemberFromEnv({ envContent: install.envContent, memberName })

  switch (removal.kind) {
    case "not-listed": {
      // The member can still be on a line only Docker Compose reads, and "not
      // listed" would then tell the owner that person has no access.
      const unreadLineRefused =
        holdsUnreadMemberLine(install.envContent) &&
        refuseComposeFormProblem({ newEnvContent: install.envContent, install }, prompts)

      if (unreadLineRefused) return 1
      prompts.error(
        describeMemberNotListed({
          shownName,
          shownListedNames: removal.listedNames.map(showMemberName),
          targetDir: install.targetDir,
        }),
      )
      return 1
    }
    case "invalid":
      prompts.error(
        describeMemberSecretsFix({ problem: removal.message, targetDir: install.targetDir }),
      )
      return 1
    case "ok":
      break
  }
  const composeFormRefused = refuseComposeFormProblem(
    { newEnvContent: removal.envContent, install },
    prompts,
  )

  if (composeFormRefused) return 1
  const containerPlan = memberChange.planContainerChange(install, prompts)

  if (containerPlan.kind === "refused") return 1
  const stoppedContainerRemoval = memberChange.removeStoppedContainer(
    { containerPlan, instanceName: install.instanceName },
    deps,
  )

  if (stoppedContainerRemoval === "failed") return 1
  const changeWritten = memberChange.write(
    {
      install,
      newEnvContent: removal.envContent,
      stoppedContainerRemoved: stoppedContainerRemoval === "removed",
    },
    prompts,
  )

  if (!changeWritten) return 1
  const outcome = await memberChange.apply(containerPlan, deps)
  const outcomeMessage = describeRemovalOutcome({
    outcome,
    shownName,
    targetDir: install.targetDir,
    mode: install.mode,
  })
  return finishMemberChange({ outcome, outcomeMessage, successOutro: "Member removed." }, prompts)
}

/**
 * Removes a member from a CLI install, whose server then ends the sign-ins
 * approved with their secret. It refuses a Docker Compose install. It also
 * refuses an install whose Docker is unavailable, because a stopped container
 * it can't remove then would resume with the old list when Docker starts
 * again.
 */
export const runMemberRemove = async (
  name: string,
  flags: MemberFlags,
  deps: MemberChangeDeps,
): Promise<number> => {
  const { prompts } = deps

  prompts.intro("vault-cortex member remove")
  const memberName = name.trim()

  if (!memberName) {
    prompts.error(EMPTY_MEMBER_NAME_MESSAGE)
    return 1
  }
  const install = resolveInstall(flags, deps)

  if (!install) return 1

  switch (install.kind) {
    case "compose":
      prompts.error(
        describeComposeMemberRemoval({
          evidence: install.evidence,
          targetDir: install.targetDir,
          mode: install.mode,
        }),
      )
      return 1
    case "docker-unavailable":
      prompts.error(buildDaemonUnavailableMessage({ daemonStatus: install.daemonStatus }))
      return 1
    case "cli":
      return removeMemberFromCliInstall({ memberName, install }, deps)
  }
}

/**
 * Prints the names MEMBER_SECRETS holds in the install's .env, or the server's
 * refusal when the list is one the server would refuse. It warns when another
 * line could name members the CLI doesn't read. It reads only the file, so it needs no Docker and works on any install folder; a server
 * started before a hand edit may not have read the names it prints.
 */
export const runMemberList = async (flags: MemberFlags, deps: MemberListDeps): Promise<number> => {
  const { prompts } = deps

  prompts.intro("vault-cortex member list")
  const initialized = requireInitializedDir(flags.dir, prompts)

  if (!initialized) return 1
  const { targetDir, envContent, envValues } = initialized
  const memberSecretsRead = parseMemberSecrets(readMemberSecretInputs(envValues))

  if (memberSecretsRead.kind === "invalid") {
    prompts.error(describeMemberSecretsFix({ problem: memberSecretsRead.message, targetDir }))
    return 1
  }
  const { memberSecrets } = memberSecretsRead
  const memberLineUnread = holdsUnreadMemberLine(envContent)

  if (memberLineUnread) prompts.warn(describeUnreadMemberLine(targetDir))
  if (memberSecrets.length === 0) {
    if (!memberLineUnread) prompts.log(`No members are saved in ${targetDir}/.env.`)
    prompts.outro("Done.")
    return 0
  }
  prompts.log(`Members saved in ${targetDir}/.env:`)
  // print, not log: log puts clack's "│" border before each line, which a copied name would carry.
  prompts.print(memberSecrets.map(({ name }) => showMemberName(name)).join("\n"))
  prompts.outro(memberSecrets.length === 1 ? "1 member." : `${memberSecrets.length} members.`)
  return 0
}

/**
 * Copies a member's saved secret, or prints it with --show, with the address to
 * send. Without the flag it never prints the secret, so an AI agent can run it
 * for the owner. It reads only the file, so it needs no Docker.
 */
export const runMemberGetSecret = async (
  name: string,
  flags: MemberGetSecretFlags,
  deps: MemberGetSecretDeps,
): Promise<number> => {
  const { prompts, clipboard, outputIsTerminal } = deps

  prompts.intro("vault-cortex member get-secret")
  if (flags.show && !outputIsTerminal) {
    prompts.error(SHOW_NEEDS_TERMINAL)
    return 1
  }
  const memberName = name.trim()

  if (!memberName) {
    prompts.error(EMPTY_MEMBER_NAME_MESSAGE)
    return 1
  }
  const initialized = requireInitializedDir(flags.dir, prompts)

  if (!initialized) return 1
  const { targetDir, envContent, envValues, mode } = initialized
  const memberSecretsRead = parseMemberSecrets(readMemberSecretInputs(envValues))

  if (memberSecretsRead.kind === "invalid") {
    prompts.error(describeMemberSecretsFix({ problem: memberSecretsRead.message, targetDir }))
    return 1
  }
  const { memberSecrets } = memberSecretsRead
  const shownName = showMemberName(memberName)
  // A name with an invisible character can be typed only as it is shown.
  const member = memberSecrets.find((entry) => {
    return entry.name === memberName || showMemberName(entry.name) === memberName
  })

  if (!member) {
    if (holdsUnreadMemberLine(envContent)) prompts.warn(describeUnreadMemberLine(targetDir))
    prompts.error(
      describeNoSuchMember({
        shownName,
        shownListedNames: memberSecrets.map((entry) => showMemberName(entry.name)),
        targetDir,
      }),
    )
    return 1
  }
  if (flags.show) {
    showMemberSecret({ memberName, secret: member.secret, install: initialized }, prompts)
    prompts.outro("Done.")
    return 0
  }
  const mcpUrl = readMemberMcpUrl(envValues, mode)
  const copied = clipboard.write(member.secret)

  if (!copied) {
    prompts.error(
      describeMemberSecretHandOver({ outcome: "no-clipboard", shownName, mcpUrl, targetDir }),
    )
    return 1
  }
  prompts.success(describeMemberSecretCopied({ shownName, mcpUrl, targetDir }))
  warnAboutLoopbackAddress({ mcpUrl, mode }, prompts)
  prompts.outro("Done.")
  return 0
}
