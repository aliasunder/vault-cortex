import { folderHoldsComposeFile } from "../adapters/compose-file.js"
import {
  imageForMode,
  instanceVolumeMounts,
  type DaemonStatus,
  type InspectedMount,
  type InstallContainer,
  type InstallVolumeMount,
  type Mode,
} from "../adapters/docker.js"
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
  buildComposeEntryInstructions,
  buildLoopbackMemberNote,
  buildMemberHandOff,
  describeAdditionOutcome,
  describeAdditionWithoutDocker,
  describeComposeFormRefusal,
  describeComposeMemberAlreadyListed,
  describeComposeMemberNeedsTerminal,
  describeComposeMemberRemoval,
  describeComposeSpecialMemberName,
  describeImageBeforeMemberSecrets,
  describeMemberAlreadyListed,
  describeMemberNotListed,
  describeOtherStorageMemberChange,
  describeRemovalOutcome,
  describeUnknownComposeProject,
  describeUnknownInstallContainer,
  describeUnreadMemberLine,
  memberOutcomeSucceeded,
  type ComposeEvidence,
  type MemberOutcome,
  type HandOffTiming,
  type UnknownManagerCause,
} from "../rules/member-messages.js"
import {
  buildDaemonUnavailableMessage,
  describeEnvFix,
  describeForeignInstanceContainer,
  mcpUrlFor,
} from "../rules/messages.js"
import { isVaultCortexImage } from "../rules/vault-cortex-image.js"
import { requireInitializedDir, type InitializedDir } from "../steps/deployment.js"
import { memberChange, type MemberChangeDeps } from "../steps/member-change.js"

export type MemberFlags = {
  dir?: string
}

export type MemberListDeps = {
  prompts: Prompts
}

export type MemberAddDeps = MemberChangeDeps & {
  /** Whether standard output is a terminal; the secret is printed only to one. */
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

/** True when the mounts hold this named volume at its path, the way a CLI run mounts it. */
const holdsInstallVolume = (
  mounts: ReadonlyArray<InspectedMount>,
  installVolume: InstallVolumeMount,
): boolean => {
  return mounts.some((mount) => {
    return (
      mount.type === "volume" &&
      mount.name === installVolume.name &&
      mount.destination === installVolume.mountPath
    )
  })
}

/**
 * The install the container under its name decides, whatever files the
 * folder holds:
 * - Compose's label means a Compose install;
 * - a Vault Cortex container on every named volume a CLI run would mount
 *   means a CLI install;
 * - any other Vault Cortex container is a refusal;
 * - any other image is a refusal.
 */
const resolveInstallFromContainer = (
  params: { initialized: InitializedDir; container: InstallContainer },
  prompts: Prompts,
): ResolvedInstall | undefined => {
  const { initialized, container } = params

  if (!isVaultCortexImage(container.image)) {
    prompts.error(
      describeForeignInstanceContainer({
        instanceName: initialized.instanceName,
        image: container.image,
        envFilePath: initialized.envFilePath,
      }),
    )
    return undefined
  }
  if (container.installFolder?.managedBy === "compose") {
    return { ...initialized, kind: "compose", evidence: "container" }
  }
  const installVolumes = instanceVolumeMounts({
    mode: initialized.mode,
    instanceName: initialized.instanceName,
  })
  const keepsDataOnInstallVolumes = installVolumes.every((installVolume) => {
    return holdsInstallVolume(container.mounts, installVolume)
  })

  // A member change re-creates a running container on these volumes, and its
  // outcome tells a stopped one's owner to start it, which does the same. A
  // container that keeps its data elsewhere (one volume, other volume names, a
  // host folder) would then come back without it.
  if (!keepsDataOnInstallVolumes) {
    prompts.error(
      describeOtherStorageMemberChange({
        instanceName: initialized.instanceName,
        mode: initialized.mode,
        targetDir: initialized.targetDir,
        installVolumes,
      }),
    )
    return undefined
  }
  return { ...initialized, kind: "cli", container }
}

/**
 * The install when no container holds its name:
 * - a Compose container whose labels name this folder or its .env, under
 *   another container name, means Compose;
 * - with none, a Compose file in the folder means Compose;
 * - otherwise it is a CLI install.
 */
const resolveInstallWithoutContainer = (
  initialized: InitializedDir,
  deps: MemberChangeDeps,
): ResolvedInstall | undefined => {
  const { prompts, docker } = deps
  const composeLookup = docker.lookUpComposeProjectReading(initialized.targetDir)

  switch (composeLookup) {
    case "unknown":
      prompts.error(describeUnknownComposeProject(initialized.targetDir))
      return undefined
    case "found":
      return { ...initialized, kind: "compose", evidence: "container" }
    case "none":
      if (folderHoldsComposeFile(initialized.targetDir)) {
        return { ...initialized, kind: "compose", evidence: "compose-file" }
      }
      return { ...initialized, kind: "cli", container: undefined }
  }
}

/**
 * Works out which tool runs the install, before anything changes, and
 * reports each refusal:
 * 1. When Docker is unavailable, a Compose file in the folder means Compose,
 *    and otherwise no container can be read ("docker-unavailable").
 * 2. When a container holds the install's name, resolveInstallFromContainer
 *    decides.
 * 3. When none does, resolveInstallWithoutContainer decides.
 */
const resolveInstall = (
  flags: MemberFlags,
  deps: MemberChangeDeps,
): ResolvedInstall | undefined => {
  const { prompts, docker } = deps
  const initialized = requireInitializedDir(flags.dir, prompts)

  if (!initialized) return undefined
  const daemonStatus = docker.daemonStatus()

  if (daemonStatus !== "running") {
    if (folderHoldsComposeFile(initialized.targetDir)) {
      return { ...initialized, kind: "compose", evidence: "compose-file" }
    }
    return { ...initialized, kind: "docker-unavailable", daemonStatus }
  }
  const lookup = docker.lookUpInstallContainer(initialized.instanceName)

  switch (lookup.kind) {
    case "unknown":
      prompts.error(describeUnknownInstallContainer(initialized.instanceName))
      return undefined
    case "none":
      return resolveInstallWithoutContainer(initialized, deps)
    case "found":
      return resolveInstallFromContainer({ initialized, container: lookup.container }, prompts)
  }
}

/**
 * Refuses the write when Docker Compose could read the new MEMBER_SECRETS
 * differently from the CLI. Callers use it when no CLI container shows that
 * the CLI runs the install, since Compose may then run it from a Compose file
 * elsewhere. True when it refused.
 */
const refuseComposeFormProblem = (
  params: { newEnvContent: string; cause: UnknownManagerCause; install: InitializedDir },
  prompts: Prompts,
): boolean => {
  const { newEnvContent, cause, install } = params
  const problem = findComposeFormProblem(newEnvContent)

  if (!problem) return false
  prompts.error(
    describeComposeFormRefusal({
      problem,
      cause,
      targetDir: install.targetDir,
      mode: install.mode,
    }),
  )
  return true
}

/**
 * Refuses a CLI install's member change when no container holds its name and
 * Docker Compose could read the MEMBER_SECRETS in newEnvContent differently:
 * nothing then rules out a Compose project that reads this .env from a Compose
 * file elsewhere. `member remove` also passes the unchanged .env, for a name
 * it doesn't find.
 * True when it refused.
 */
const refuseComposeFormProblemWithoutContainer = (
  params: { newEnvContent: string; install: CliInstall },
  prompts: Prompts,
): boolean => {
  const { newEnvContent, install } = params

  if (install.container) return false
  return refuseComposeFormProblem({ newEnvContent, cause: "no-container", install }, prompts)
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

/** Prints what the owner sends a new member: right after the write, or, on a Compose install, before the entry to paste. */
const printHandOff = (
  params: {
    shownName: string
    secret: string
    install: InitializedDir
    sendWhen: HandOffTiming
  },
  deps: MemberAddDeps,
): void => {
  const { shownName, secret, install, sendWhen } = params
  const { prompts, outputIsTerminal } = deps
  const mcpUrl = readMemberMcpUrl(install.envValues, install.mode)

  prompts.print(
    buildMemberHandOff({
      shownName,
      secret,
      mcpUrl,
      targetDir: install.targetDir,
      outputIsTerminal,
      sendWhen,
    }),
  )

  if (mcpUrl && urlNamesLoopbackHost(mcpUrl)) {
    prompts.warn(buildLoopbackMemberNote({ mcpUrl, mode: install.mode }))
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
 * `member add` on a Docker Compose install: makes the secret and prints it
 * with the entry to paste, and saves nothing. Compose may read its list from
 * another .env, and reads some text differently from the CLI, so the owner
 * adds the entry where their project reads it.
 */
const showComposeMemberEntry = (
  params: { memberName: string; install: ComposeInstall },
  deps: MemberAddDeps,
): number => {
  const { memberName, install } = params
  const { prompts, outputIsTerminal } = deps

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
  // Nothing is saved, so redirected output would leave the secret nowhere.
  if (!outputIsTerminal) {
    prompts.error(
      describeComposeMemberNeedsTerminal({
        evidence: install.evidence,
        targetDir: install.targetDir,
        mode: install.mode,
      }),
    )
    return 1
  }
  const addition = prepareAddition({ memberName, install }, prompts)

  if (!addition) return 1
  printHandOff(
    { shownName: memberName, secret: addition.secret, install, sendWhen: "once-applied" },
    deps,
  )
  prompts.print(
    buildComposeEntryInstructions({
      entry: formatMemberSecrets([{ name: memberName, secret: addition.secret }]),
      addressShown: Boolean(readMemberMcpUrl(install.envValues, install.mode)),
      evidence: install.evidence,
      targetDir: install.targetDir,
      mode: install.mode,
    }),
  )
  prompts.outro("Nothing saved.")
  return 0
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
    { newEnvContent: addition.envContent, cause: "docker-unavailable", install },
    prompts,
  )

  if (composeFormRefused) return 1
  const changeWritten = memberChange.write(
    { install, newEnvContent: addition.envContent, stoppedContainerRemoved: false },
    prompts,
  )

  if (!changeWritten) return 1
  printHandOff(
    { shownName: memberName, secret: addition.secret, install, sendWhen: "once-restarted" },
    deps,
  )
  prompts.warn(
    describeAdditionWithoutDocker({
      shownName: memberName,
      targetDir: install.targetDir,
      mode: install.mode,
      daemonStatus: install.daemonStatus,
    }),
  )
  prompts.outro("Member added.")
  return 0
}

/**
 * `member add` on a CLI install: writes the entry and re-creates a running
 * container so the server reads it. A stopped container is left alone, with a
 * warning that Docker would resume it with the old settings.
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
  const composeFormRefused = refuseComposeFormProblemWithoutContainer(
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
  printHandOff(
    {
      shownName: memberName,
      secret: addition.secret,
      install,
      // The restart runs after this, and can end with the server not running.
      sendWhen: "once-restarted",
    },
    deps,
  )
  const outcome = await memberChange.apply(containerPlan, deps)
  const outcomeMessage = describeAdditionOutcome({
    outcome,
    shownName: memberName,
    targetDir: install.targetDir,
    mode: install.mode,
  })
  return finishMemberChange({ outcome, outcomeMessage, successOutro: "Member added." }, prompts)
}

/**
 * Adds a member. It generates their secret, then saves it to MEMBER_SECRETS
 * in the install's .env and prints it for the owner to send, or, on a Docker
 * Compose install, prints the entry to paste and saves nothing.
 */
export const runMemberAdd = async (
  name: string,
  flags: MemberFlags,
  deps: MemberAddDeps,
): Promise<number> => {
  const { prompts } = deps

  prompts.intro("vault-cortex member add")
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
      return showComposeMemberEntry({ memberName, install }, deps)
    case "docker-unavailable":
      return addMemberWithoutDocker({ memberName, install }, deps)
    case "cli":
      return addMemberToCliInstall({ memberName, install }, deps)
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
        refuseComposeFormProblemWithoutContainer(
          { newEnvContent: install.envContent, install },
          prompts,
        )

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
  const composeFormRefused = refuseComposeFormProblemWithoutContainer(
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
