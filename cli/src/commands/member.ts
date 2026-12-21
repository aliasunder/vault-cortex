import {
  imageForMode,
  type DockerRunner,
  type InstallContainer,
  type Mode,
} from "../adapters/docker.js"
import { envFile } from "../adapters/env-file.js"
import type { Prompts } from "../adapters/prompts.js"
import { generateToken } from "../adapters/token.js"
import { LOOPBACK_PUBLIC_URL_HOSTS } from "../rules/bind-address.js"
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
  describeComposeMemberRefusal,
  describeEnvChangedDuringMemberChange,
  describeEnvFix,
  describeForeignMemberContainer,
  describeImageBeforeMemberSecrets,
  describeMemberAlreadyListed,
  describeMemberNotListed,
  describeMemberOutcome,
  describeStoppedContainerRemovalFailed,
  describeUnknownInstallContainer,
  mcpUrlFor,
  memberOutcomeSucceeded,
  type MemberChange,
  type MemberOutcome,
  type OldContainerState,
  type StartStatus,
} from "../rules/messages.js"
import { containerStart } from "../steps/container-start.js"
import {
  requireDaemonRunning,
  requireInitializedDir,
  resolveDeployment,
  type Deployment,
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
  /** Whether standard output is a terminal; the secret is printed only to one. */
  outputIsTerminal: boolean
}

/** An install that passed the checks add and remove share, with the .env text they edit. */
type CheckedInstall = {
  targetDir: string
  envFilePath: string
  /** The .env text every later step works from, and compares the file with before writing. */
  baseEnvContent: string
  /** The values baseEnvContent sets. */
  envValues: EnvValues
  mode: Mode
  instanceName: string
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
  const { targetDir, envFilePath, envContent, envValues, mode, instanceName } = initialized
  const install = {
    targetDir,
    envFilePath,
    baseEnvContent: envContent,
    envValues,
    mode,
    instanceName,
  }
  const lookup = docker.lookUpInstallContainer(instanceName)

  switch (lookup.kind) {
    case "unknown":
      prompts.error(describeUnknownInstallContainer(instanceName))
      return undefined
    case "none":
      return { ...install, container: undefined }
    case "found": {
      const { container } = lookup

      if (!container.usesVaultCortexImage) {
        prompts.error(describeForeignMemberContainer({ instanceName, envFilePath }))
        return undefined
      }
      if (container.installFolder?.managedBy === "compose") {
        prompts.error(describeComposeMemberRefusal(mode))
        return undefined
      }
      return { ...install, container }
    }
  }
}

/** Container statuses in which a server runs, or is about to run again. */
const RUNNING_STATUSES: ReadonlySet<string> = new Set(["running", "restarting"])

const containerRuns = (container: InstallContainer | undefined): boolean => {
  return Boolean(container && RUNNING_STATUSES.has(container.status))
}

/** Whether the change re-creates the install's container, and from which deployment. */
type ContainerRestart = { kind: "restart"; deployment: Deployment } | { kind: "not-running" }

/**
 * The deployment to re-create, checked before the write so a .env that
 * cannot start stops the command with nothing written. A Deployment holds no
 * MEMBER_SECRETS, so the write leaves it current. "not-running" for an
 * install whose container does not run, which is never started.
 */
const resolveContainerRestart = (
  install: CheckedInstall,
  prompts: Prompts,
): ContainerRestart | { kind: "refused" } => {
  if (!containerRuns(install.container)) return { kind: "not-running" }
  const deployment = resolveDeployment(install.targetDir, prompts)

  if (!deployment) return { kind: "refused" }
  return { kind: "restart", deployment }
}

/**
 * Writes the new .env text only when the file still holds the text the
 * command started from, which catches a change another writer saved since
 * the command read it. False when the file changed.
 */
const replaceEnvIfUnchanged = (params: {
  envFilePath: string
  baseEnvContent: string
  newEnvContent: string
}): boolean => {
  const { envFilePath, baseEnvContent, newEnvContent } = params

  if (envFile.read(envFilePath) !== baseEnvContent) return false
  envFile.replace(envFilePath, newEnvContent)
  return true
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

/** Prints the outcome line and the outro, and returns the exit code. */
const finishMemberChange = (
  params: {
    change: MemberChange
    outcome: MemberOutcome
    shownName: string
    install: CheckedInstall
  },
  prompts: Prompts,
): number => {
  const { change, outcome, shownName, install } = params
  const succeeded = memberOutcomeSucceeded(outcome)
  const outcomeMessage = describeMemberOutcome({
    change,
    outcome,
    shownName,
    targetDir: install.targetDir,
    mode: install.mode,
  })

  if (succeeded) {
    prompts.log(outcomeMessage)
    prompts.outro(change === "add" ? "Member added." : "Member removed.")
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

/** Whether an address names this computer over http, where only this computer reaches it. */
const isLoopbackHttpUrl = (url: string): boolean => {
  const parsedUrl = URL.parse(url)
  return Boolean(
    parsedUrl &&
    parsedUrl.protocol === "http:" &&
    LOOPBACK_PUBLIC_URL_HOSTS.has(parsedUrl.hostname),
  )
}

/** Prints what the owner sends a new member, right after the write. */
const printHandOff = (
  params: { shownName: string; secret: string; install: CheckedInstall },
  deps: MemberChangeDeps,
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

  if (mcpUrl && isLoopbackHttpUrl(mcpUrl)) prompts.warn(buildLoopbackMemberNote(mcpUrl))
}

/** After the write, `add` re-creates a running container and leaves any other as it is. */
const applyAddition = async (
  params: { install: CheckedInstall; containerRestart: ContainerRestart },
  deps: MemberChangeDeps,
): Promise<MemberOutcome> => {
  const { install, containerRestart } = params

  if (!install.container) return { kind: "no-container" }
  if (containerRestart.kind === "not-running") return { kind: "stopped-left" }
  return restartWithChange(
    { deployment: containerRestart.deployment, containerId: install.container.id },
    deps,
  )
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
  deps: MemberChangeDeps,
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
  const addition = addMemberToEnv({ envContent: install.baseEnvContent, memberName, secret })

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
  const containerRestart = resolveContainerRestart(install, prompts)

  if (containerRestart.kind === "refused") return 1
  const written = replaceEnvIfUnchanged({
    envFilePath: install.envFilePath,
    baseEnvContent: install.baseEnvContent,
    newEnvContent: addition.envContent,
  })

  if (!written) {
    prompts.error(
      describeEnvChangedDuringMemberChange({
        targetDir: install.targetDir,
        stoppedContainerRemoved: false,
      }),
    )
    return 1
  }
  printHandOff({ shownName: memberName, secret, install }, deps)
  const outcome = await applyAddition({ install, containerRestart }, deps)
  return finishMemberChange({ change: "add", outcome, shownName: memberName, install }, prompts)
}

/**
 * After the edit is validated and before the write, `remove` removes a
 * stopped container, so Docker can't resume it with the removed member still
 * listed. Reports a failed removal, after which nothing is written.
 */
const removeStoppedContainer = (
  install: CheckedInstall,
  deps: MemberChangeDeps,
): "removed" | "none-stopped" | "failed" => {
  const { container } = install

  if (!container || containerRuns(container)) return "none-stopped"
  if (deps.docker.stopAndRemoveContainer(container.id)) return "removed"
  deps.prompts.error(describeStoppedContainerRemovalFailed(install.instanceName))
  return "failed"
}

/** After the write, `remove` re-creates a running container; a stopped one is already gone. */
const applyRemoval = async (
  params: { install: CheckedInstall; containerRestart: ContainerRestart },
  deps: MemberChangeDeps,
): Promise<MemberOutcome> => {
  const { install, containerRestart } = params

  if (!install.container) return { kind: "no-container" }
  if (containerRestart.kind === "not-running") return { kind: "stopped-removed" }
  return restartWithChange(
    { deployment: containerRestart.deployment, containerId: install.container.id },
    deps,
  )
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
  const removal = removeMemberFromEnv({ envContent: install.baseEnvContent, memberName })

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
  const containerRestart = resolveContainerRestart(install, prompts)

  if (containerRestart.kind === "refused") return 1
  const stoppedContainerRemoval = removeStoppedContainer(install, deps)

  if (stoppedContainerRemoval === "failed") return 1
  const written = replaceEnvIfUnchanged({
    envFilePath: install.envFilePath,
    baseEnvContent: install.baseEnvContent,
    newEnvContent: removal.envContent,
  })

  if (!written) {
    prompts.error(
      describeEnvChangedDuringMemberChange({
        targetDir: install.targetDir,
        stoppedContainerRemoved: stoppedContainerRemoval === "removed",
      }),
    )
    return 1
  }
  const outcome = await applyRemoval({ install, containerRestart }, deps)
  return finishMemberChange({ change: "remove", outcome, shownName, install }, prompts)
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
