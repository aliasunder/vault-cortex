import { basename, join } from "node:path"

import {
  instanceVolumeNames,
  type DockerRunner,
  type InstallContainer,
  type Mode,
  type PublishedPort,
} from "../adapters/docker.js"
import { envFile } from "../adapters/env-file.js"
import type { Prompts } from "../adapters/prompts.js"
import {
  DEFAULT_INSTANCE_NAME,
  describeInvalidInstanceName,
  parseEnvValues,
  readEnvBindAddress,
  readEnvInstanceName,
  readEnvPort,
  readEnvValue,
  validatePublicUrl,
  type EnvValues,
} from "../rules/env-values.js"
import { withPublicUrlOverride, type InstanceIdentity } from "../rules/env-edits.js"
import { buildContainerInstalls } from "../rules/install-list.js"
import {
  buildInUseNameQuestion,
  describeComposeHeldName,
  describeEnvFix,
  describeOtherInstalls,
  describeOtherStorageHeldName,
  OTHER_FOLDER_HINT,
  vaultCortexCommand,
} from "../rules/messages.js"
import {
  DEFAULT_PORT,
  buildPortsInUse,
  isValidPort,
  portsOfOtherContainers,
  VALID_PORT_RANGE,
  type PortRequest,
  type PortsInUse,
} from "../rules/ports.js"
import { isVaultCortexImage } from "../rules/vault-cortex-image.js"
import { keepsDataOnInstallVolumes } from "./install-manager.js"
import { askFreePort, choosePort, readPortsOfOtherContainers } from "./port-prompt.js"

export type InstanceIdentityFlags = {
  instanceName?: string
  port?: string
  yes?: boolean
}

type InstanceIdentityResult =
  | {
      kind: "ok"
      identity: InstanceIdentity
      /** Ports other containers publish, which the optional settings' port prompt refuses. */
      portsInUse: PortsInUse
      /**
       * False when Docker could not say whether another install uses the name.
       * init then saves the name but starts nothing, because a start would
       * replace a container init never showed.
       */
      nameChecked: boolean
    }
  | { kind: "exit" }

/**
 * Identity lines an existing install keeps through a re-run of init. A local
 * PUBLIC_URL is the OAuth issuer and follows its port; a remote one is asked
 * again in the same run, so it is not carried. BIND_ADDRESS is kept too,
 * because a reset could cut off other computers that connect to this one, or
 * publish the server wider than the user chose.
 */
const CARRIED_SETTINGS: Readonly<Record<Mode, ReadonlyArray<string>>> = {
  local: ["INSTANCE_NAME", "PORT", "BIND_ADDRESS", "PUBLIC_URL"],
  remote: ["INSTANCE_NAME", "PORT", "BIND_ADDRESS", "DEVICE_NAME"],
}

const readCarriedIdentity = (envValues: EnvValues, mode: Mode): Record<string, string> => {
  const carriedEntries = CARRIED_SETTINGS[mode].flatMap((name) => {
    const currentValue = readEnvValue(envValues, name)
    return currentValue ? [[name, currentValue] as const] : []
  })
  return Object.fromEntries(carriedEntries)
}

/**
 * Whether an install name is taken on this machine. "unknown" is an answer
 * from Docker that is missing or can't be read. A name in use has no container
 * when only its volumes are left.
 */
type NameUse =
  | { kind: "free" }
  | { kind: "in-use"; container: InstallContainer | undefined }
  | { kind: "unknown" }

/**
 * Reads whether a container or a data volume holds an install name. A leftover
 * volume counts, because a new install with that name would mount the old data.
 */
const readNameUse = (
  params: { mode: Mode; instanceName: string },
  docker: DockerRunner,
): NameUse => {
  const lookup = docker.lookUpInstallContainer(params.instanceName)

  switch (lookup.kind) {
    case "unknown":
      return { kind: "unknown" }
    case "found":
      return { kind: "in-use", container: lookup.container }
    case "none": {
      const volumeNames = docker.listVolumeNames()

      if (!volumeNames) return { kind: "unknown" }
      const hasInstanceVolumes = instanceVolumeNames(params).some((volumeName) => {
        return volumeNames.includes(volumeName)
      })
      return hasInstanceVolumes ? { kind: "in-use", container: undefined } : { kind: "free" }
    }
  }
}

/**
 * Before a new install is set up, names the installs already on the machine,
 * since a user in the wrong folder reaches this point without being asked
 * anything when their install has its own name. Leftover data volumes are not
 * named, because Docker records no folder for them.
 */
const noteOtherInstalls = (deps: { prompts: Prompts; docker: DockerRunner }): void => {
  const containerInstalls = buildContainerInstalls(deps.docker.listContainers() ?? [])

  if (containerInstalls.length > 0) deps.prompts.log(describeOtherInstalls(containerInstalls))
}

const EXAMPLE_INSTANCE_NAME = "work"

/**
 * Re-prompts until the answer is a valid name no other install on the machine
 * uses. A name Docker could not check is accepted with a warning.
 */
const askFreeInstanceName = async (
  params: { mode: Mode; suggestedName: string | undefined },
  deps: { prompts: Prompts; docker: DockerRunner },
): Promise<{ instanceName: string; nameChecked: boolean }> => {
  const { mode, suggestedName } = params
  const { prompts, docker } = deps
  const answer = (
    await prompts.text("Name for this install (lowercase letters, digits, - and _):", {
      defaultValue: suggestedName,
      placeholder: suggestedName ?? EXAMPLE_INSTANCE_NAME,
    })
  ).trim()
  const invalidReason = describeInvalidInstanceName(answer)

  if (invalidReason) {
    prompts.error(invalidReason)
    return askFreeInstanceName(params, deps)
  }
  const nameUse = readNameUse({ mode, instanceName: answer }, docker)

  switch (nameUse.kind) {
    case "in-use":
      prompts.error(`"${answer}" is already in use on this machine — pick another name.`)
      return askFreeInstanceName(params, deps)
    case "unknown":
      prompts.warn(nameCheckSkippedMessage(answer))
      return { instanceName: answer, nameChecked: false }
    case "free":
      return { instanceName: answer, nameChecked: true }
  }
}

/**
 * The target folder's name, offered as the new install's name when it is a
 * valid name nobody uses yet (a `--dir ./work` install suggests `work`).
 */
const suggestInstanceName = (
  params: { mode: Mode; targetDir: string },
  docker: DockerRunner,
): string | undefined => {
  const folderName = basename(params.targetDir).toLowerCase()
  const invalidNameReason = describeInvalidInstanceName(folderName)

  if (invalidNameReason) return undefined
  const nameUse = readNameUse({ mode: params.mode, instanceName: folderName }, docker)
  return nameUse.kind === "free" ? folderName : undefined
}

/** Labels a new remote install's changes in its vault's sync log with the install's name. */
const buildDeviceNameSetting = (mode: Mode, instanceName: string): Record<string, string> => {
  return mode === "remote" ? { DEVICE_NAME: instanceName } : {}
}

const renameOnRerunMessage = (params: { carriedName: string; targetDir: string }): string => {
  const { carriedName, targetDir } = params
  return (
    `--instance-name: the install in ${targetDir} is named "${carriedName}", and init keeps that name.\n` +
    `To rename it, stop it first (${vaultCortexCommand("down", targetDir)}), then change INSTANCE_NAME in its .env\n` +
    `to a name no other install uses: it starts on new, empty volumes under the new name.`
  )
}

// The message offers no "run init again" fix: once this run writes .env, a
// re-run keeps its name and skips the check.
const nameCheckSkippedMessage = (instanceName: string): string => {
  return (
    `Docker didn't answer, so init couldn't check whether another install on this machine already uses the name "${instanceName}".\n` +
    `If one does, give this install its own INSTANCE_NAME and PORT in its .env before you start it.`
  )
}

/** The port a new install publishes: --port, or the default. */
const requestNewInstallPort = (flags: InstanceIdentityFlags): PortRequest => {
  return flags.port ? { kind: "flag", port: flags.port } : { kind: "default" }
}

/**
 * A reused install's .env is in another folder, so its port is asked for
 * rather than assumed to be the default; --yes cannot ask and keeps --port
 * or the default.
 */
const requestReusedInstallPort = (flags: InstanceIdentityFlags): PortRequest => {
  if (flags.port || flags.yes) return requestNewInstallPort(flags)
  return { kind: "unknown" }
}

const nameInUseWithYesFlagMessage = (instanceName: string): string => {
  return (
    `An install named "${instanceName}" already exists on this machine (its container or data volumes are here).\n` +
    `${OTHER_FOLDER_HINT}\n` +
    `Otherwise, re-run with --instance-name <name> (and --port <port> if ${instanceName}'s port is taken) to give this install its own name,\n` +
    `or with --instance-name ${instanceName} (and --port <port> unless that install uses ${DEFAULT_PORT}) to reuse its data for the same vault.`
  )
}

/**
 * How a new install goes on when its name is already in use:
 * - --instance-name names the install whose data to reuse;
 * - another app's container holds no install's data, so the install takes its own name;
 * - so does one whose name a Compose container holds, until its project is stopped,
 *   and one whose name a container on other storage holds, because start refuses both;
 * - otherwise the user picks.
 */
const chooseInUseNameAction = async (
  params: {
    mode: Mode
    requestedName: string
    instanceNameFlagged: boolean
    /** The container that holds the name; undefined when only its volumes are left. */
    container: InstallContainer | undefined
  },
  prompts: Prompts,
): Promise<"reuse" | "own-name"> => {
  const { mode, requestedName, instanceNameFlagged, container } = params

  if (instanceNameFlagged) {
    prompts.log(`Reusing the data of the existing "${requestedName}" install.`)
    return "reuse"
  }
  if (container && !isVaultCortexImage(container.image)) return "own-name"
  const existingInstall = buildContainerInstalls(container ? [container] : []).at(0)
  const existingFolder = existingInstall?.installFolder

  if (existingInstall && existingFolder?.managedBy === "compose") {
    prompts.warn(
      describeComposeHeldName({
        requestedName,
        composeFolder: existingFolder.path,
        mode: existingInstall.mode,
      }),
    )
    return "own-name"
  }
  const dataIsElsewhere =
    container &&
    !keepsDataOnInstallVolumes({ mode, instanceName: requestedName, mounts: container.mounts })

  if (dataIsElsewhere) {
    prompts.warn(describeOtherStorageHeldName({ requestedName, mode }))
    return "own-name"
  }

  return prompts.select(
    buildInUseNameQuestion({ requestedName, existingInstall }),
    [
      {
        value: "own-name",
        label: "Give this install its own name",
        hint: "a second vault, with its own container, data and port",
      },
      {
        value: "reuse",
        label: "Reuse the existing data — this is the same vault set up again",
        hint: `replaces the "${requestedName}" container`,
      },
    ],
    "own-name",
  )
}

/**
 * Decides the identity of a re-run over an existing .env: it keeps the
 * install's name, port, BIND_ADDRESS and a local PUBLIC_URL or remote
 * DEVICE_NAME, and exits when one of them is invalid or --instance-name asks
 * for another name.
 */
const resolveRerunIdentity = async (
  params: {
    mode: Mode
    targetDir: string
    flags: InstanceIdentityFlags
    flagOverrides: Record<string, string>
    existingEnvContent: string
  },
  deps: { prompts: Prompts; docker: DockerRunner },
): Promise<InstanceIdentityResult> => {
  const { mode, targetDir, flags, flagOverrides, existingEnvContent } = params
  const { prompts, docker } = deps

  const existingEnvValues = parseEnvValues(existingEnvContent)
  const carried = readCarriedIdentity(existingEnvValues, mode)
  const carriedNameRead = readEnvInstanceName(existingEnvValues)

  // An invalid kept name gets the error every other command gives it before
  // init asks anything more, since the re-run would carry it into the new .env.
  if (carriedNameRead.kind === "invalid") {
    prompts.error(describeEnvFix({ problem: carriedNameRead.message, targetDir }))
    return { kind: "exit" }
  }
  const carriedName = carriedNameRead.instanceName
  // The same holds for a kept port, unless --port replaces it.
  const carriedPortRead = readEnvPort(existingEnvValues)

  if (carriedPortRead.kind === "invalid" && !flags.port) {
    prompts.error(describeEnvFix({ problem: carriedPortRead.message, targetDir }))
    return { kind: "exit" }
  }
  // The same holds for a kept bind address, which no flag replaces. Without
  // this check, start refuses it only after the overwrite has already
  // replaced the old .env and its token.
  const carriedBindAddressRead = readEnvBindAddress(existingEnvValues, mode)

  if (carriedBindAddressRead.kind === "invalid") {
    prompts.error(describeEnvFix({ problem: carriedBindAddressRead.message, targetDir }))
    return { kind: "exit" }
  }
  // The same holds for a kept local PUBLIC_URL that --port does not rewrite,
  // because the server refuses to boot on a malformed one or on plain http at
  // another address. withPublicUrlOverride rewrites a localhost URL that names
  // the kept port, even http://localhost:80a beside PORT=80a.
  const publicUrlFollowsFlagPort = Boolean(
    withPublicUrlOverride({ overrides: flagOverrides, envContent: existingEnvContent }).PUBLIC_URL,
  )
  const carriedPublicUrlValidation =
    carried.PUBLIC_URL && !publicUrlFollowsFlagPort
      ? validatePublicUrl(carried.PUBLIC_URL)
      : undefined

  if (carriedPublicUrlValidation?.kind === "error") {
    prompts.error(describeEnvFix({ problem: carriedPublicUrlValidation.message, targetDir }))
    return { kind: "exit" }
  }
  // Renaming here would leave the old container running and could point
  // the folder at another install's volumes, so the name stays.
  if (flags.instanceName && flags.instanceName !== carriedName) {
    prompts.error(renameOnRerunMessage({ carriedName, targetDir }))
    return { kind: "exit" }
  }
  const portsInUse = readPortsOfOtherContainers(
    { instanceName: carriedName, dockerAnswers: docker.daemonStatus() === "running" },
    docker,
  )

  // A kept port is the install's own; only a new --port can collide.
  const portSetting = flags.port
    ? await choosePort(
        { request: { kind: "flag", port: flags.port }, portsInUse, interactive: !flags.yes },
        prompts,
      )
    : { kind: "ok" as const, settings: {} }

  if (portSetting.kind === "exit") return { kind: "exit" }
  const chosen = { ...flagOverrides, ...portSetting.settings }
  // The name is this install's own, so no check applies to it.
  return { kind: "ok", identity: { carried, chosen }, portsInUse, nameChecked: true }
}

/** What a new install's identity is decided from, besides the name and its use. */
type NewInstallContext = {
  mode: Mode
  targetDir: string
  flags: InstanceIdentityFlags
  /** The .env settings the flags give. */
  flagSettings: Record<string, string>
  publishedPorts: ReadonlyArray<PublishedPort>
}

/** The identity of a new install under the requested name: only its port is left to choose. */
const useRequestedName = async (
  params: { context: NewInstallContext; nameChecked: boolean },
  prompts: Prompts,
): Promise<InstanceIdentityResult> => {
  const { context, nameChecked } = params
  const { flags, flagSettings, publishedPorts } = context
  // A new install has no container yet, so every published port is taken.
  const portsInUse = buildPortsInUse(publishedPorts)
  const portSetting = await choosePort(
    { request: requestNewInstallPort(flags), portsInUse, interactive: !flags.yes },
    prompts,
  )

  if (portSetting.kind === "exit") return { kind: "exit" }
  const chosen = { ...flagSettings, ...portSetting.settings }
  return { kind: "ok", identity: { carried: {}, chosen }, portsInUse, nameChecked }
}

/** The identity of an install that reuses the data of the one under the requested name. */
const reuseExistingInstall = async (
  params: { context: NewInstallContext; requestedName: string },
  prompts: Prompts,
): Promise<InstanceIdentityResult> => {
  const { context, requestedName } = params
  const { flags, flagSettings, publishedPorts } = context
  const portsInUse = portsOfOtherContainers(publishedPorts, requestedName)
  const portSetting = await choosePort(
    { request: requestReusedInstallPort(flags), portsInUse, interactive: !flags.yes },
    prompts,
  )

  if (portSetting.kind === "exit") return { kind: "exit" }
  const chosen = { ...flagSettings, ...portSetting.settings }
  return { kind: "ok", identity: { carried: {}, chosen }, portsInUse, nameChecked: true }
}

/** The identity of an install that takes a name and port of its own. */
const askOwnIdentity = async (
  context: NewInstallContext,
  deps: { prompts: Prompts; docker: DockerRunner },
): Promise<InstanceIdentityResult> => {
  const { mode, targetDir, flags, publishedPorts } = context
  const portsInUse = buildPortsInUse(publishedPorts)
  const suggestedName = suggestInstanceName({ mode, targetDir }, deps.docker)
  const { instanceName, nameChecked } = await askFreeInstanceName({ mode, suggestedName }, deps)
  const port = await askFreePort({ suggestedPort: flags.port, portsInUse }, deps.prompts)
  const chosen = {
    INSTANCE_NAME: instanceName,
    PORT: port,
    ...buildDeviceNameSetting(mode, instanceName),
  }
  return { kind: "ok", identity: { carried: {}, chosen }, portsInUse, nameChecked }
}

/**
 * Decides the identity when a container or a volume holds the requested name.
 * Another app's container holds no install's data, so its name can't be
 * reused: --yes and --instance-name stop, and the prompt asks for a new name.
 */
const resolveTakenName = async (
  params: {
    context: NewInstallContext
    requestedName: string
    container: InstallContainer | undefined
  },
  deps: { prompts: Prompts; docker: DockerRunner },
): Promise<InstanceIdentityResult> => {
  const { context, requestedName, container } = params
  const { mode, flags } = context
  const { prompts } = deps

  if (container && !isVaultCortexImage(container.image)) {
    const nameTakenMessage = `A container named "${requestedName}" runs ${container.image}, not Vault Cortex, so this install needs another name.`

    if (flags.instanceName || flags.yes) {
      prompts.error(
        `${nameTakenMessage} Re-run with --instance-name and a name no other container uses.`,
      )
      return { kind: "exit" }
    }
    prompts.warn(nameTakenMessage)
  }
  if (flags.yes && !flags.instanceName) {
    prompts.error(nameInUseWithYesFlagMessage(requestedName))
    return { kind: "exit" }
  }
  const nameAction = await chooseInUseNameAction(
    { mode, requestedName, instanceNameFlagged: Boolean(flags.instanceName), container },
    prompts,
  )

  switch (nameAction) {
    case "reuse":
      return reuseExistingInstall({ context, requestedName }, prompts)
    case "own-name":
      return askOwnIdentity(context, deps)
  }
}

/** Decides the identity of an install in a folder with no .env. */
const resolveNewInstallIdentity = async (
  params: {
    mode: Mode
    targetDir: string
    flags: InstanceIdentityFlags
    flagOverrides: Record<string, string>
  },
  deps: { prompts: Prompts; docker: DockerRunner },
): Promise<InstanceIdentityResult> => {
  const { mode, targetDir, flags, flagOverrides } = params
  const { prompts, docker } = deps
  const requestedName = flags.instanceName ?? DEFAULT_INSTANCE_NAME
  const dockerAnswers = docker.daemonStatus() === "running"
  const nameUse: NameUse = dockerAnswers
    ? readNameUse({ mode, instanceName: requestedName }, docker)
    : { kind: "unknown" }
  const context: NewInstallContext = {
    mode,
    targetDir,
    flags,
    // A new folder's .env starts from the template's device name, so a name
    // given by --instance-name sets it too, whether the name is new or reused.
    flagSettings: {
      ...flagOverrides,
      ...(flags.instanceName ? buildDeviceNameSetting(mode, flags.instanceName) : {}),
    },
    publishedPorts: dockerAnswers ? (docker.publishedHostPorts() ?? []) : [],
  }

  switch (nameUse.kind) {
    case "unknown":
      // The check can't see another install's container or volumes, and a
      // shared name would only surface when a start replaces them.
      prompts.warn(nameCheckSkippedMessage(requestedName))
      return useRequestedName({ context, nameChecked: false }, prompts)
    case "free":
      noteOtherInstalls(deps)
      return useRequestedName({ context, nameChecked: true }, prompts)
    case "in-use":
      return resolveTakenName({ context, requestedName, container: nameUse.container }, deps)
  }
}

/**
 * Decides this install's name and port before init writes .env:
 * - a re-run over an existing .env keeps its name, port and BIND_ADDRESS, plus
 *   a local PUBLIC_URL or a remote DEVICE_NAME (`carried`), and exits when the
 *   name, port, BIND_ADDRESS or PUBLIC_URL is invalid (--port replaces the
 *   port) or --instance-name gives a different name;
 * - --instance-name and --port set them directly;
 * - a new install whose name is already in use on the machine asks for its own
 *   name and port, or confirms reuse of the existing data for the same vault.
 *   --yes cannot ask, so it exits unless --instance-name settles it;
 * - a new install's port, and a re-run's --port, must not be one another
 *   container publishes.
 * The checks need Docker's answers. Without them a new install's name is kept
 * with a warning, and no port counts as taken.
 */
export const resolveInstanceIdentity = async (
  params: { mode: Mode; targetDir: string; flags: InstanceIdentityFlags },
  deps: { prompts: Prompts; docker: DockerRunner },
): Promise<InstanceIdentityResult> => {
  const { mode, targetDir, flags } = params
  const { prompts } = deps

  // Compared with undefined so an empty flag is an error: an empty
  // --instance-name would skip the default name's in-use check, and an empty
  // --port would silently become the default port.
  const flagNameError =
    flags.instanceName === undefined ? undefined : describeInvalidInstanceName(flags.instanceName)

  if (flagNameError) {
    prompts.error(`--instance-name: ${flagNameError}`)
    return { kind: "exit" }
  }
  if (flags.port !== undefined && !isValidPort(flags.port)) {
    prompts.error(`--port must be ${VALID_PORT_RANGE}.`)
    return { kind: "exit" }
  }
  const flagOverrides = {
    ...(flags.instanceName ? { INSTANCE_NAME: flags.instanceName } : {}),
    ...(flags.port ? { PORT: flags.port } : {}),
  }

  const existingEnvContent = envFile.read(join(targetDir, ".env"))

  // An existing .env, even an empty one, makes this folder an install already,
  // and its own container and volumes would always count as in use, so a
  // re-run skips the name check.
  if (existingEnvContent !== undefined) {
    return resolveRerunIdentity({ mode, targetDir, flags, flagOverrides, existingEnvContent }, deps)
  }
  return resolveNewInstallIdentity({ mode, targetDir, flags, flagOverrides }, deps)
}
