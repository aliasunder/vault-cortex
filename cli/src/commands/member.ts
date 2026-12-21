import {
  imageForMode,
  type DockerRunner,
  type InstallContainer,
  type Mode,
} from "../adapters/docker.js"
import { envFile } from "../adapters/env-file.js"
import type { Prompts } from "../adapters/prompts.js"
import { generateToken } from "../adapters/token.js"
import { urlNamesLoopbackHost } from "../rules/bind-address.js"
import { readEnvPublicUrl, validatePublicUrl, type EnvValues } from "../rules/env-values.js"
import {
  addMemberToEnv,
  describeInvalidMemberName,
  EMPTY_MEMBER_NAME_MESSAGE,
  imagePredatesMemberSecrets,
  parseMemberSecrets,
  readMemberSecretInputs,
  removeMemberFromEnv,
  showMemberName,
} from "../rules/member-secrets.js"
import {
  buildLoopbackMemberNote,
  buildMemberHandOff,
  buildSetupModeMessage,
  describeAdditionOutcome,
  describeComposeMemberRefusal,
  describeEnvChangedDuringMemberChange,
  describeEnvFix,
  describeForeignInstanceContainer,
  describeImageBeforeMemberSecrets,
  describeMemberAlreadyListed,
  describeMemberNotListed,
  describeRemovalOutcome,
  describeStoppedContainerRemovalFailed,
  describeUnknownInstallContainer,
  mcpUrlFor,
  memberOutcomeSucceeded,
  type MemberOutcome,
  type OldContainerState,
  type StartStatus,
} from "../rules/messages.js"
import { isVaultCortexImage } from "../rules/vault-cortex-image.js"
import { containerStart } from "../steps/container-start.js"
import {
  buildDeployment,
  requireDaemonRunning,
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

/**
 * An install that passed the checks add and remove share. Its envContent is
 * the text every later step works from, and compares the file with before
 * writing.
 */
type CheckedInstall = InitializedDir & {
  /** The container holding the install's name; undefined when none does. */
  container: InstallContainer | undefined
}

/**
 * The checks add and remove share, before anything changes: an init'd .env,
 * a running Docker, and a container under the install's name that is absent
 * or a Vault Cortex one the CLI manages. Reports each refusal.
 */
const checkInstall = (flags: MemberFlags, deps: MemberChangeDeps): CheckedInstall | undefined => {
  const { prompts, docker } = deps
  const initialized = requireInitializedDir(flags.dir, prompts)

  if (!initialized) return undefined
  if (!requireDaemonRunning(docker, prompts)) return undefined
  const { envFilePath, mode, instanceName } = initialized
  const lookup = docker.lookUpInstallContainer(instanceName)

  switch (lookup.kind) {
    case "unknown":
      prompts.error(describeUnknownInstallContainer(instanceName))
      return undefined
    case "none":
      return { ...initialized, container: undefined }
    case "found": {
      const { container } = lookup

      if (!isVaultCortexImage(container.image)) {
        prompts.error(
          describeForeignInstanceContainer({ instanceName, image: container.image, envFilePath }),
        )
        return undefined
      }
      if (container.installFolder?.managedBy === "compose") {
        prompts.error(describeComposeMemberRefusal(mode))
        return undefined
      }
      return { ...initialized, container }
    }
  }
}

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
  install: CheckedInstall,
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
  params: { install: CheckedInstall; newEnvContent: string; stoppedContainerRemoved: boolean },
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

/** Prints what the owner sends a new member, right after the write. */
const printHandOff = (
  params: { shownName: string; secret: string; install: CheckedInstall },
  deps: MemberAddDeps,
): void => {
  const { shownName, secret, install } = params
  const { prompts, outputIsTerminal } = deps
  const mcpUrl = readMemberMcpUrl(install.envValues, install.mode)

  prompts.print(
    buildMemberHandOff({
      shownName,
      secret,
      mcpUrl,
      targetDir: install.targetDir,
      outputIsTerminal,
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
 * Adds a member: generates their secret, writes it to MEMBER_SECRETS in the
 * install's .env, prints it for the owner to send, and re-creates a running
 * container so the server reads it. A stopped container is left alone, with a
 * warning that Docker would resume it with the old settings.
 */
export const runMemberAdd = async (
  name: string,
  flags: MemberFlags,
  deps: MemberAddDeps,
): Promise<number> => {
  const { prompts, docker } = deps

  prompts.intro("vault-cortex member add")
  const memberName = name.trim()
  const nameProblem = describeInvalidMemberName(memberName)

  if (nameProblem) {
    prompts.error(nameProblem)
    return 1
  }
  const install = checkInstall(flags, deps)

  if (!install) return 1
  // Every start re-creates the container from the mode's tag, so that image's
  // server is the one that reads the new entry.
  const createdAt = docker.imageCreatedAt(imageForMode(install.mode))

  if (createdAt && imagePredatesMemberSecrets(createdAt)) {
    prompts.error(describeImageBeforeMemberSecrets({ createdAt, targetDir: install.targetDir }))
    return 1
  }
  const secret = generateToken()
  const addition = addMemberToEnv({ envContent: install.envContent, memberName, secret })

  switch (addition.kind) {
    case "listed":
      prompts.error(
        describeMemberAlreadyListed({ shownName: memberName, targetDir: install.targetDir }),
      )
      return 1
    case "invalid":
      prompts.error(
        describeMemberSecretsFix({ problem: addition.message, targetDir: install.targetDir }),
      )
      return 1
    case "ok":
      break
  }
  const containerPlan = planContainerChange(install, prompts)

  if (containerPlan.kind === "refused") return 1
  const changeWritten = writeMemberChange(
    { install, newEnvContent: addition.envContent, stoppedContainerRemoved: false },
    prompts,
  )

  if (!changeWritten) return 1
  printHandOff({ shownName: memberName, secret, install }, deps)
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
 * Removes a member: deletes every MEMBER_SECRETS entry under the name from the
 * install's .env and re-creates a running container, whose server then ends
 * the sign-ins approved with that secret before it accepts any request. A
 * stopped container is removed before the write instead of started.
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
  const install = checkInstall(flags, deps)

  if (!install) return 1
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
