import { folderHoldsComposeFile } from "../adapters/compose-file.js"
import {
  imageForMode,
  type DaemonStatus,
  type DockerRunner,
  type InstallContainer,
  type Mode,
} from "../adapters/docker.js"
import { envFile } from "../adapters/env-file.js"
import type { Prompts } from "../adapters/prompts.js"
import { generateToken } from "../adapters/token.js"
import { urlNamesLoopbackHost } from "../rules/bind-address.js"
import { entryHoldsComposeSpecialText, findComposeFormProblem } from "../rules/compose-env-form.js"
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
  describeEnvChangedDuringMemberChange,
  describeImageBeforeMemberSecrets,
  describeMemberAlreadyListed,
  describeMemberNotListed,
  describeRemovalOutcome,
  describeStoppedContainerRemovalFailed,
  describeUnknownComposeProject,
  describeUnknownInstallContainer,
  memberOutcomeSucceeded,
  type ComposeEvidence,
  type MemberOutcome,
  type HandOffTiming,
  type UnknownManagerCause,
  type OldContainerState,
} from "../rules/member-messages.js"
import {
  buildDaemonUnavailableMessage,
  buildSetupModeMessage,
  describeEnvFix,
  describeForeignInstanceContainer,
  mcpUrlFor,
  type StartStatus,
} from "../rules/messages.js"
import { isVaultCortexImage } from "../rules/vault-cortex-image.js"
import { containerStart } from "../steps/container-start.js"
import {
  buildDeployment,
  requireInitializedDir,
  type Deployment,
  type InitializedDir,
} from "../steps/deployment.js"

export type MemberFlags = {
  dir?: string
}

export type MemberListDeps = {
  prompts: Prompts
}

export type MemberChangeDeps = {
  prompts: Prompts
  docker: DockerRunner
  /** Passed on to start, whose health wait polls /healthz with it. */
  fetchFn: typeof fetch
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

/**
 * The install the container under its name decides, whatever files the
 * folder holds:
 * - Compose's label means a Compose install;
 * - any other Vault Cortex container means a CLI install;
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
 * Refuses a CLI install's write when no container holds its name and Docker
 * Compose could read the new MEMBER_SECRETS differently: nothing then rules
 * out a Compose project that reads this .env from a Compose file elsewhere.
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

/** Matches a .env value that starts with a quote, as the CLI reads it before stripping quotes. */
const QUOTED_START = /^["']/

/** Whether a server runs in the container, or is about to run again. */
const containerRuns = (container: InstallContainer | undefined): boolean => {
  return Boolean(container && container.state !== "stopped")
}

/**
 * What the change does to the install's container: nothing when there is
 * none, leave or remove a stopped one, or re-create a running one from a
 * deployment.
 */
type ContainerPlan =
  | { kind: "no-container" }
  | { kind: "stopped"; containerId: string }
  | { kind: "restart"; containerId: string; deployment: Deployment }

/**
 * Decides the container plan once, before the write. The deployment to
 * re-create is built here so a .env that cannot start stops the command with
 * nothing written. A Deployment holds no MEMBER_SECRETS, so the write leaves
 * it current. A container that does not run is never started.
 */
const planContainerChange = (
  install: CliInstall,
  prompts: Prompts,
): ContainerPlan | { kind: "refused" } => {
  const { container } = install

  if (!container) return { kind: "no-container" }
  if (!containerRuns(container)) return { kind: "stopped", containerId: container.id }
  const deployment = buildDeployment(install, prompts)

  if (!deployment) return { kind: "refused" }
  return { kind: "restart", containerId: container.id, deployment }
}

/**
 * Writes the new .env text only when the file still holds the text the
 * command started from, which catches a change another writer saved since
 * the command read it. False when the file changed.
 */
const replaceEnvIfUnchanged = (params: {
  envFilePath: string
  oldEnvContent: string
  newEnvContent: string
}): boolean => {
  const { envFilePath, oldEnvContent, newEnvContent } = params

  if (envFile.read(envFilePath) !== oldEnvContent) return false
  envFile.replace(envFilePath, newEnvContent)
  return true
}

/**
 * Writes the member change to .env, or reports that another writer changed
 * the file since the command read it. False when nothing was written.
 */
const writeMemberChange = (
  params: { install: InitializedDir; newEnvContent: string; stoppedContainerRemoved: boolean },
  prompts: Prompts,
): boolean => {
  const { install, newEnvContent, stoppedContainerRemoved } = params
  const written = replaceEnvIfUnchanged({
    envFilePath: install.envFilePath,
    oldEnvContent: install.envContent,
    newEnvContent,
  })

  if (written) return true
  prompts.error(
    describeEnvChangedDuringMemberChange({ targetDir: install.targetDir, stoppedContainerRemoved }),
  )
  return false
}

/**
 * What a second inspect finds of the old container after a start that did not
 * run. Start reports "not-started" both before it removes the old container
 * (a taken port) and after (docker run failed), and the container can change
 * state on its own meanwhile, so only an inspect says whether a server still
 * runs with the old list.
 */
const findOldContainer = (params: {
  instanceName: string
  oldContainerId: string
  docker: DockerRunner
}): OldContainerState => {
  const lookup = params.docker.lookUpInstallContainer(params.instanceName)

  switch (lookup.kind) {
    case "unknown":
      return "unknown"
    case "none":
      return "gone"
    case "found":
      // Another ID under the name is a container docker run created and could not start, so the old one is gone.
      if (lookup.container.id !== params.oldContainerId) return "gone"
      return containerRuns(lookup.container) ? "running" : "stopped"
  }
}

/**
 * Re-creates the install's running container from the new .env, through
 * start with the checked container ID, and reports how that ended.
 */
const restartWithChange = async (
  params: { deployment: Deployment; containerId: string },
  deps: MemberChangeDeps,
): Promise<MemberOutcome> => {
  const { deployment, containerId } = params
  const { prompts, docker } = deps

  // Declared before the try, so the catch encloses the start alone.
  let startStatus: StartStatus

  // A throw (envFile.stripQuotedValues failing to rewrite .env, say) leaves the start's outcome unknown.
  try {
    startStatus = await containerStart.start(
      { deployment, instanceContainer: { kind: "own", containerId } },
      deps,
    )
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    return { kind: "start-failed", errorMessage }
  }

  switch (startStatus) {
    case "running":
    case "starting":
    case "restarting":
      return { kind: startStatus }
    case "setup":
      prompts.warn(
        buildSetupModeMessage({
          publicUrl: deployment.publicUrl,
          targetDir: deployment.targetDir,
        }),
      )
      return { kind: "setup" }
    case "not-started":
      return {
        kind: "not-started",
        oldContainer: findOldContainer({
          instanceName: deployment.instanceName,
          oldContainerId: containerId,
          docker,
        }),
      }
  }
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
 * After the write, re-creates a running container so its server reads the new
 * list. A stopped one, which `add` leaves and `remove` has already removed, is
 * not started.
 */
const applyMemberChange = async (
  containerPlan: ContainerPlan,
  deps: MemberChangeDeps,
): Promise<MemberOutcome> => {
  switch (containerPlan.kind) {
    case "no-container":
      return { kind: "no-container" }
    case "stopped":
      return { kind: "stopped" }
    case "restart":
      return restartWithChange(
        { deployment: containerPlan.deployment, containerId: containerPlan.containerId },
        deps,
      )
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

  // The owner pastes the entry after the listed ones, so a leading quote
  // matters only when the list is empty, or quoted, where it would close the
  // list's quotes.
  const listQuoted = QUOTED_START.test(install.envValues.get("MEMBER_SECRETS") ?? "")
  const entryPosition = listQuoted ? 0 : listedNames.length

  if (entryHoldsComposeSpecialText(memberName, entryPosition)) {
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
  const changeWritten = writeMemberChange(
    { install, newEnvContent: addition.envContent, stoppedContainerRemoved: false },
    prompts,
  )

  if (!changeWritten) return 1
  printHandOff({ shownName: memberName, secret: addition.secret, install, sendWhen: "now" }, deps)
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
  const containerPlan = planContainerChange(install, prompts)

  if (containerPlan.kind === "refused") return 1
  const changeWritten = writeMemberChange(
    { install, newEnvContent: addition.envContent, stoppedContainerRemoved: false },
    prompts,
  )

  if (!changeWritten) return 1
  printHandOff({ shownName: memberName, secret: addition.secret, install, sendWhen: "now" }, deps)
  const outcome = await applyMemberChange(containerPlan, deps)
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
 * After the edit is validated and before the write, `remove` removes a
 * stopped container, so Docker can't resume it with the removed member still
 * listed. Reports a failed removal, after which nothing is written.
 */
const removeStoppedContainer = (
  params: { containerPlan: ContainerPlan; instanceName: string },
  deps: MemberChangeDeps,
): "removed" | "none-stopped" | "failed" => {
  const { containerPlan, instanceName } = params

  if (containerPlan.kind !== "stopped") return "none-stopped"
  if (deps.docker.stopAndRemoveContainer(containerPlan.containerId)) return "removed"
  deps.prompts.error(describeStoppedContainerRemovalFailed(instanceName))
  return "failed"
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
    case "not-listed":
      prompts.error(
        describeMemberNotListed({
          shownName,
          shownListedNames: removal.listedNames.map(showMemberName),
          targetDir: install.targetDir,
        }),
      )
      return 1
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
  const containerPlan = planContainerChange(install, prompts)

  if (containerPlan.kind === "refused") return 1
  const stoppedContainerRemoval = removeStoppedContainer(
    { containerPlan, instanceName: install.instanceName },
    deps,
  )

  if (stoppedContainerRemoval === "failed") return 1
  const changeWritten = writeMemberChange(
    {
      install,
      newEnvContent: removal.envContent,
      stoppedContainerRemoved: stoppedContainerRemoval === "removed",
    },
    prompts,
  )

  if (!changeWritten) return 1
  const outcome = await applyMemberChange(containerPlan, deps)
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
 * refusal when the list is one the server would refuse. It reads only
 * the file, so it needs no Docker and works on any install folder; a server
 * started before a hand edit may not have read the names it prints.
 */
export const runMemberList = async (flags: MemberFlags, deps: MemberListDeps): Promise<number> => {
  const { prompts } = deps

  prompts.intro("vault-cortex member list")
  const initialized = requireInitializedDir(flags.dir, prompts)

  if (!initialized) return 1
  const { targetDir, envValues } = initialized
  const memberSecretsRead = parseMemberSecrets(readMemberSecretInputs(envValues))

  if (memberSecretsRead.kind === "invalid") {
    prompts.error(describeMemberSecretsFix({ problem: memberSecretsRead.message, targetDir }))
    return 1
  }
  const { memberSecrets } = memberSecretsRead

  if (memberSecrets.length === 0) {
    prompts.log(`No members are saved in ${targetDir}/.env.`)
    prompts.outro("Done.")
    return 0
  }
  prompts.log(`Members saved in ${targetDir}/.env:`)
  // print, not log: log puts clack's "│" border before each line, which a copied name would carry.
  prompts.print(memberSecrets.map(({ name }) => showMemberName(name)).join("\n"))
  prompts.outro(memberSecrets.length === 1 ? "1 member." : `${memberSecrets.length} members.`)
  return 0
}
