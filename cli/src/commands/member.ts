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
import {
  addMemberToEnv,
  describeInvalidMemberName,
  EMPTY_MEMBER_NAME_MESSAGE,
  findRepeatedName,
  formatMemberSecrets,
  imagePredatesMemberSecrets,
  parseMemberSecrets,
  readMemberSecretInputs,
  removeMemberFromEnv,
  toShownMemberName,
} from "../rules/member-secrets.js"
import {
  buildLoopbackMemberNote,
  describeAdditionNotReady,
  describeComposeEntry,
  describeComposeEntryHidden,
  describeComposeFormRefusal,
  describeComposeMemberAlreadyListed,
  describeComposeMemberRemoval,
  describeComposeSpecialMemberName,
  describeHiddenMemberSecret,
  describeImageBeforeMemberSecrets,
  describeMemberAlreadyListed,
  describeMemberCopyFailed,
  describeMemberHandOff,
  describeMemberNotListed,
  describeMemberSecretAgain,
  describeMemberSecretCopied,
  describeNoSuchMember,
  describeRemovalOutcome,
  describeRemovedLimit,
  describeUnreadMemberLine,
  memberOutcomeSucceeded,
  type ComposeEvidence,
} from "../rules/member-messages.js"
import {
  buildDaemonUnavailableMessage,
  describeEnvFix,
  describeOtherStorageRefusal,
  readEnvMcpUrl,
} from "../rules/messages.js"
import type { HiddenSecretReason } from "../rules/secret-visibility.js"
import { requireInitializedDir, type InitializedDir } from "../steps/deployment.js"
import { resolveInstallManager } from "../steps/install-manager.js"
import { memberChange, type MemberChangeDeps } from "../steps/member-change.js"

export type MemberFlags = {
  dir?: string
}

export type MemberGetSecretFlags = MemberFlags & {
  /** Puts the secret on the clipboard in place of showing it. */
  copy?: boolean
}

export type MemberListDeps = {
  prompts: Prompts
}

export type MemberAddDeps = MemberChangeDeps & {
  /** Why this run may not show a secret, or undefined when it may. */
  hiddenSecretReason: HiddenSecretReason | undefined
}

export type MemberGetSecretDeps = {
  prompts: Prompts
  clipboard: Clipboard
  hiddenSecretReason: HiddenSecretReason | undefined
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
 * The refusal for a MEMBER_SECRETS or MEMBER_ACCESS problem, with where to fix
 * it. The setting's rule gives the server's message, which ends without a period.
 */
const describeMemberSettingFix = (params: { problem: string; targetDir: string }): string => {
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
        describeMemberAlreadyListed({
          shownName: addition.listedName,
          targetDir: install.targetDir,
        }),
      )
      return undefined
    case "invalid":
      prompts.error(
        describeMemberSettingFix({ problem: addition.message, targetDir: install.targetDir }),
      )
      return undefined
    case "ok":
      return { secret, envContent: addition.envContent }
  }
}

/**
 * Shows what the owner sends a member. The warning about an address that works
 * only on this computer comes first, so what to send is the last thing on the screen.
 */
const showMemberHandOff = (
  params: { memberName: string; secret: string; install: InitializedDir },
  prompts: Prompts,
): void => {
  const { memberName, secret, install } = params
  const { mode, targetDir } = install
  const mcpUrl = readEnvMcpUrl({ envValues: install.envValues, mode })

  warnAboutLoopbackAddress({ mcpUrl, mode }, prompts)
  // print, not log: log puts clack's "│" border before each line, which a copied value would carry.
  prompts.print(
    describeMemberHandOff({ shownName: toShownMemberName(memberName), secret, mcpUrl, targetDir }),
  )
}

/**
 * `member add` on a Docker Compose install: makes the entry and shows it, and
 * saves nothing. Compose may read its list from another .env, and reads some
 * text differently from the CLI, so the owner adds the entry where their
 * project reads it.
 */
const showComposeEntry = (
  params: { memberName: string; install: ComposeInstall },
  deps: MemberAddDeps,
): number => {
  const { memberName, install } = params
  const { prompts, hiddenSecretReason } = deps
  const { evidence, targetDir } = install

  const currentRead = parseMemberSecrets(readMemberSecretInputs(install.envValues))
  const listedNames =
    currentRead.kind === "ok" ? currentRead.memberSecrets.map(({ name }) => name) : []

  const composeReadsNameDifferently = pastedEntryHoldsComposeSpecialText({
    // Only the name is checked, because a generated secret holds only hex digits.
    entryText: memberName,
    listValue: install.envValues.get("MEMBER_SECRETS"),
    listedCount: listedNames.length,
  })

  if (composeReadsNameDifferently) {
    prompts.error(
      describeComposeSpecialMemberName({
        shownName: memberName,
        evidence,
        targetDir,
      }),
    )
    return 1
  }
  const listedName = findRepeatedName(listedNames, memberName)

  if (listedName) {
    prompts.error(
      describeComposeMemberAlreadyListed({
        shownName: listedName,
        evidence,
        targetDir,
        mode: install.mode,
      }),
    )
    return 1
  }
  if (hiddenSecretReason) {
    prompts.error(
      describeComposeEntryHidden({
        shownName: memberName,
        evidence,
        targetDir,
        reason: hiddenSecretReason,
      }),
    )
    return 1
  }
  const addition = prepareAddition({ memberName, install }, prompts)

  if (!addition) return 1
  const { secret } = addition
  const entry = formatMemberSecrets([{ name: memberName, secret }])
  prompts.print(describeComposeEntry({ entry, evidence, targetDir }))
  showMemberHandOff({ memberName, secret, install }, prompts)
  prompts.outro("Nothing saved.")
  return 0
}

/**
 * Ends `member add` once the member is saved: shows what to send them, or,
 * where the secret may not be shown, names the command that shows all of it.
 */
const handOverSavedSecret = (
  params: { memberName: string; secret: string; install: InitializedDir },
  deps: MemberAddDeps,
): void => {
  const { memberName, install } = params
  const { prompts, hiddenSecretReason } = deps
  const { targetDir } = install

  if (hiddenSecretReason) {
    prompts.log(
      describeHiddenMemberSecret({ shownName: memberName, targetDir, reason: hiddenSecretReason }),
    )
    return
  }
  showMemberHandOff(params, prompts)
  prompts.log(describeMemberSecretAgain({ shownName: memberName, targetDir }))
}

/**
 * `member add` while Docker is unavailable: saves the entry, which takes
 * effect when the server is next re-created from .env, as `configure` saves
 * its settings with Docker stopped.
 */
const addMemberWithoutDocker = (
  params: { memberName: string; install: DockerUnavailableInstall },
  deps: MemberAddDeps,
): number => {
  const { memberName, install } = params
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
    describeAdditionNotReady({
      cause: { kind: "docker-unavailable", daemonStatus: install.daemonStatus },
      shownName: memberName,
      targetDir: install.targetDir,
    }),
  )
  handOverSavedSecret({ memberName, secret: addition.secret, install }, deps)
  prompts.outro("Member added.")
  return 0
}

/**
 * `member add` on a CLI install: writes the entry and re-creates a running
 * container so the server reads it. A stopped container is left alone, and the
 * owner gets the command that starts it from the new .env.
 */
const addMemberToCliInstall = async (
  params: { memberName: string; install: CliInstall },
  deps: MemberAddDeps,
): Promise<number> => {
  const { memberName, install } = params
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
  // The restart comes first, so what the owner sends is the last thing on the
  // screen, and works by then if the server runs.
  const outcome = await memberChange.apply(containerPlan, deps)
  const succeeded = memberOutcomeSucceeded(outcome)

  if (outcome.kind === "running") {
    prompts.log(`${memberName}'s secret works now.`)
  } else {
    const notReady = describeAdditionNotReady({
      cause: outcome,
      shownName: memberName,
      targetDir: install.targetDir,
    })

    if (succeeded) prompts.log(notReady)
    else prompts.warn(notReady)
  }
  handOverSavedSecret({ memberName, secret: addition.secret, install }, deps)

  // The member is saved either way. The exit code tells that the restart failed.
  if (!succeeded) return 1
  prompts.outro("Member added.")
  return 0
}

/**
 * Adds a member. It generates their secret, saves it to MEMBER_SECRETS in the
 * install's .env, restarts a running server and shows what to send, or, on a
 * Docker Compose install, shows the entry to paste and saves nothing.
 */
export const runMemberAdd = async (
  name: string,
  flags: MemberFlags,
  deps: MemberAddDeps,
): Promise<number> => {
  const { prompts } = deps

  prompts.intro("vault-cortex member add")
  const memberName = name.trim()
  // This also refuses an invisible character, so the messages below print the
  // name as it is.
  const nameProblem = describeInvalidMemberName(memberName)

  if (nameProblem) {
    prompts.error(nameProblem)
    return 1
  }
  const install = resolveInstall(flags, deps)

  if (!install) return 1

  switch (install.kind) {
    case "compose":
      return showComposeEntry({ memberName, install }, deps)
    case "docker-unavailable":
      return addMemberWithoutDocker({ memberName, install }, deps)
    case "cli":
      return addMemberToCliInstall({ memberName, install }, deps)
  }
}

/**
 * `member remove` on a CLI install: deletes every MEMBER_SECRETS and
 * MEMBER_ACCESS entry under the name.
 * - A running container is re-created, and its server ends the sign-ins approved
 *   with that secret before it accepts any request.
 * - A stopped container is removed before the write instead of started.
 */
const removeMemberFromCliInstall = async (
  params: { memberName: string; install: CliInstall },
  deps: MemberChangeDeps,
): Promise<number> => {
  const { memberName, install } = params
  const { prompts } = deps
  const shownName = toShownMemberName(memberName)
  const removal = removeMemberFromEnv({ envContent: install.envContent, memberName })

  switch (removal.kind) {
    case "not-listed": {
      // The member can still be on a line only Docker Compose reads, and "not
      // listed" would then tell the owner that person has no access.
      if (holdsUnreadMemberLine(install.envContent)) {
        const composeFormRefused = refuseComposeFormProblem(
          { newEnvContent: install.envContent, install },
          prompts,
        )

        if (composeFormRefused) return 1
      }
      prompts.error(
        describeMemberNotListed({
          shownName,
          shownListedNames: removal.listedNames.map(toShownMemberName),
          targetDir: install.targetDir,
        }),
      )
      return 1
    }
    case "invalid":
      prompts.error(
        describeMemberSettingFix({ problem: removal.message, targetDir: install.targetDir }),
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

  const { removedAccessEntry } = removal

  if (removedAccessEntry) {
    prompts.log(describeRemovedLimit({ shownName, access: removedAccessEntry.access }))
  }

  const outcome = await memberChange.apply(containerPlan, deps)
  const outcomeMessage = describeRemovalOutcome({
    outcome,
    shownName,
    targetDir: install.targetDir,
    mode: install.mode,
  })

  if (!memberOutcomeSucceeded(outcome)) {
    prompts.warn(outcomeMessage)
    return 1
  }
  prompts.log(outcomeMessage)
  prompts.outro("Member removed.")
  return 0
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
 * refusal when the list is one the server would refuse.
 * - It warns when another line could name members the CLI doesn't read.
 * - It reads only the file, so it needs no Docker and works on any install
 *   folder. A server started before a hand edit may not have read the names it
 *   prints.
 */
export const runMemberList = async (flags: MemberFlags, deps: MemberListDeps): Promise<number> => {
  const { prompts } = deps

  prompts.intro("vault-cortex member list")
  const initialized = requireInitializedDir(flags.dir, prompts)

  if (!initialized) return 1
  const { targetDir, envContent, envValues } = initialized
  const memberSecretsRead = parseMemberSecrets(readMemberSecretInputs(envValues))

  if (memberSecretsRead.kind === "invalid") {
    prompts.error(describeMemberSettingFix({ problem: memberSecretsRead.message, targetDir }))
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
  prompts.print(memberSecrets.map(({ name }) => toShownMemberName(name)).join("\n"))
  prompts.outro(memberSecrets.length === 1 ? "1 member." : `${memberSecrets.length} members.`)
  return 0
}

/**
 * Shows a member's saved secret with the address to send, or copies it with
 * --copy, which an AI agent can run for the owner. It reads only the file, so
 * it needs no Docker.
 */
export const runMemberGetSecret = async (
  name: string,
  flags: MemberGetSecretFlags,
  deps: MemberGetSecretDeps,
): Promise<number> => {
  const { prompts, clipboard, hiddenSecretReason } = deps

  prompts.intro("vault-cortex member get-secret")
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
    prompts.error(describeMemberSettingFix({ problem: memberSecretsRead.message, targetDir }))
    return 1
  }
  const { memberSecrets } = memberSecretsRead
  const shownName = toShownMemberName(memberName)
  const member = memberSecrets.find((entry) => entry.name === memberName)

  if (!member) {
    if (holdsUnreadMemberLine(envContent)) prompts.warn(describeUnreadMemberLine(targetDir))
    prompts.error(
      describeNoSuchMember({
        shownName,
        shownListedNames: memberSecrets.map((entry) => toShownMemberName(entry.name)),
        targetDir,
      }),
    )
    return 1
  }
  const { secret } = member

  if (!flags.copy && hiddenSecretReason) {
    prompts.error(describeHiddenMemberSecret({ shownName, targetDir, reason: hiddenSecretReason }))
    return 1
  }
  if (flags.copy) {
    if (!clipboard.write(secret)) {
      prompts.error(describeMemberCopyFailed({ shownName, targetDir }))
      return 1
    }
    const mcpUrl = readEnvMcpUrl({ envValues, mode })
    prompts.log(describeMemberSecretCopied({ shownName, mcpUrl, targetDir }))
    warnAboutLoopbackAddress({ mcpUrl, mode }, prompts)
  } else {
    showMemberHandOff({ memberName, secret, install: initialized }, prompts)
  }
  prompts.outro("Done.")
  return 0
}
