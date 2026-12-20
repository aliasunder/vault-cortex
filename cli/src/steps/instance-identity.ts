import { basename, join } from "node:path"

import {
  instanceVolumeNames,
  isVaultCortexImage,
  type DockerRunner,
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
import { buildInstallList, describeOtherInstalls, type InstallRow } from "../rules/install-list.js"
import { describeEnvFix, vaultCortexCommand } from "../rules/messages.js"
import {
  DEFAULT_PORT,
  buildPortsInUse,
  isValidPort,
  portsOfOtherContainers,
  VALID_PORT_RANGE,
  type PortRequest,
  type PortsInUse,
} from "../rules/ports.js"
import { askFreePort, choosePort } from "./port-prompt.js"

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

/** A leftover volume counts as in use, because a new install with that name would mount the old data. */
const hasInstanceVolumes = (
  params: { mode: Mode; instanceName: string },
  docker: DockerRunner,
): boolean => {
  return instanceVolumeNames(params).some((volumeName) => docker.volumeExists(volumeName))
}

/** Whether another install already uses this name on the machine: its container or one of its volumes exists. */
const isInstanceNameInUse = (
  params: { mode: Mode; instanceName: string },
  docker: DockerRunner,
): boolean => {
  return Boolean(docker.findContainer(params.instanceName)) || hasInstanceVolumes(params, docker)
}

/** The Vault Cortex installs Docker shows; none when Docker isn't running or can't list them. */
const readInstallRows = (docker: DockerRunner): InstallRow[] => {
  const installSources = docker.listInstallSources()
  return installSources ? buildInstallList(installSources) : []
}

/**
 * Before a new install is set up, names the installs already on the machine,
 * since a user in the wrong folder reaches this point without being asked
 * anything when their install has its own name.
 * - With Docker not answering, it reads nothing: a daemon that timed out on
 *   `docker info` could leave the listing waiting with no end.
 * - Data-only rows are left out, since they have no folder to go back to.
 */
const noteOtherInstalls = (
  params: { daemonRunning: boolean },
  deps: { prompts: Prompts; docker: DockerRunner },
): void => {
  if (!params.daemonRunning) return
  const containerRows = readInstallRows(deps.docker).filter((row) => row.state !== "data only")

  if (containerRows.length > 0) deps.prompts.log(describeOtherInstalls(containerRows))
}

const findInstallDir = (instanceName: string, docker: DockerRunner): string | undefined => {
  return readInstallRows(docker).find((row) => row.instanceName === instanceName)?.installDir
}

/** The host ports containers publish, where a runtime that can't list them counts as publishing none. */
const readPublishedPorts = (docker: DockerRunner): ReadonlyArray<PublishedPort> => {
  return docker.publishedHostPorts() ?? []
}

const EXAMPLE_INSTANCE_NAME = "work"

/** Re-prompts until the answer is a valid name no other install on the machine uses. */
const askFreeInstanceName = async (
  params: { mode: Mode; suggestedName: string | undefined },
  deps: { prompts: Prompts; docker: DockerRunner },
): Promise<string> => {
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
  if (isInstanceNameInUse({ mode, instanceName: answer }, docker)) {
    prompts.error(`"${answer}" is already in use on this machine — pick another name.`)
    return askFreeInstanceName(params, deps)
  }
  return answer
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
  if (isInstanceNameInUse({ mode: params.mode, instanceName: folderName }, docker)) return undefined
  return folderName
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
    `Docker isn't running, so init can't check whether another install on this machine already uses the name "${instanceName}".\n` +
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
    `Re-run with --instance-name <name> (and --port <port> if ${instanceName}'s port is taken) to give this install its own name,\n` +
    `or with --instance-name ${instanceName} (and --port <port> unless that install uses ${DEFAULT_PORT}) to reuse its data for the same vault.`
  )
}

/**
 * The question init asks when the name is taken. When Docker knows the
 * existing install's folder, it names it, so a user who ran init from the
 * wrong folder can stop and use that install.
 */
const inUseNameQuestion = (params: {
  requestedName: string
  existingInstallDir: string | undefined
}): string => {
  const { requestedName, existingInstallDir } = params

  if (!existingInstallDir) {
    return `An install named "${requestedName}" already exists on this machine (its container or data volumes are here). What should this install do?`
  }
  return (
    `An install named "${requestedName}" already exists on this machine, in ${existingInstallDir}.\n` +
    "To use that install instead, press Ctrl-C and use that folder: --dir for a CLI install, docker compose there for a Compose install.\n" +
    "What should this install do?"
  )
}

/**
 * How a new install goes on when its name is already in use:
 * - --instance-name names the install whose data to reuse;
 * - another app's container holds no install's data, so the install takes its own name;
 * - otherwise the user picks.
 */
const chooseInUseNameAction = async (
  params: {
    requestedName: string
    instanceNameFlagged: boolean
    otherAppImage: string | undefined
  },
  deps: { prompts: Prompts; docker: DockerRunner },
): Promise<"reuse" | "own-name"> => {
  const { requestedName, instanceNameFlagged, otherAppImage } = params
  const { prompts, docker } = deps

  if (instanceNameFlagged) {
    prompts.log(`Reusing the data of the existing "${requestedName}" install.`)
    return "reuse"
  }
  if (otherAppImage) return "own-name"
  const existingInstallDir = findInstallDir(requestedName, docker)

  return prompts.select(
    inUseNameQuestion({ requestedName, existingInstallDir }),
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
  const daemonRunning = docker.daemonStatus() === "running"
  const publishedPorts = daemonRunning ? readPublishedPorts(docker) : []
  const portsInUse = portsOfOtherContainers(publishedPorts, carriedName)

  // A kept port is the install's own; only a new --port can collide.
  const portSetting = flags.port
    ? await choosePort(
        { request: { kind: "flag", port: flags.port }, portsInUse, interactive: !flags.yes },
        prompts,
      )
    : { kind: "ok" as const, settings: {} }

  if (portSetting.kind === "exit") return { kind: "exit" }
  const chosen = { ...flagOverrides, ...portSetting.settings }
  return { kind: "ok", identity: { carried, chosen }, portsInUse }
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
 * The checks need a running Docker daemon; without one a new install's checks
 * are skipped with a warning, and a re-run's --port is not checked.
 */
export const resolveInstanceIdentity = async (
  params: { mode: Mode; targetDir: string; flags: InstanceIdentityFlags },
  deps: { prompts: Prompts; docker: DockerRunner },
  // eslint-disable-next-line complexity -- this function is over the limit; split it before adding a branch
): Promise<InstanceIdentityResult> => {
  const { mode, targetDir, flags } = params
  const { prompts, docker } = deps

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

  const requestedName = flags.instanceName ?? DEFAULT_INSTANCE_NAME
  const daemonRunning = docker.daemonStatus() === "running"

  // Without Docker the check can't see another install's container or
  // volumes, and a shared name would only surface when start replaces them.
  if (!daemonRunning) prompts.warn(nameCheckSkippedMessage(requestedName))
  // This repeats isInstanceNameInUse inline because the other-app check below
  // needs the same image, and Docker is asked for it only once.
  const requestedNameContainer = daemonRunning ? docker.findContainer(requestedName) : undefined
  const requestedNameInUse =
    daemonRunning &&
    (Boolean(requestedNameContainer) ||
      hasInstanceVolumes({ mode, instanceName: requestedName }, docker))
  const publishedPorts = daemonRunning ? readPublishedPorts(docker) : []
  // A new install has no container yet, so every published port is taken.
  const portsInUse = buildPortsInUse(publishedPorts)
  // A new folder's .env starts from the template's device name, so a name
  // given by --instance-name sets it too, whether the name is new or reused.
  const flagSettings = {
    ...flagOverrides,
    ...(flags.instanceName ? buildDeviceNameSetting(mode, flags.instanceName) : {}),
  }

  // A name not in use, or one Docker could not check, starts a new install.
  if (!requestedNameInUse) {
    noteOtherInstalls({ daemonRunning }, deps)
    const portSetting = await choosePort(
      { request: requestNewInstallPort(flags), portsInUse, interactive: !flags.yes },
      prompts,
    )

    if (portSetting.kind === "exit") return { kind: "exit" }
    const chosen = { ...flagSettings, ...portSetting.settings }
    return { kind: "ok", identity: { carried: {}, chosen }, portsInUse }
  }
  // Another app's container holds no install's data, so its name can't be
  // reused: --yes and --instance-name stop, and the prompt asks for a new name.
  const otherAppImage =
    requestedNameContainer && !isVaultCortexImage(requestedNameContainer.image)
      ? requestedNameContainer.image
      : undefined

  if (otherAppImage) {
    const nameTakenMessage = `A container named "${requestedName}" runs ${otherAppImage}, not Vault Cortex, so this install needs another name.`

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
  const choice = await chooseInUseNameAction(
    { requestedName, instanceNameFlagged: Boolean(flags.instanceName), otherAppImage },
    deps,
  )

  if (choice === "reuse") {
    const portsOutsideReusedInstall = portsOfOtherContainers(publishedPorts, requestedName)
    const reusedPort = await choosePort(
      {
        request: requestReusedInstallPort(flags),
        portsInUse: portsOutsideReusedInstall,
        interactive: !flags.yes,
      },
      prompts,
    )

    if (reusedPort.kind === "exit") return { kind: "exit" }
    const chosen = { ...flagSettings, ...reusedPort.settings }
    return { kind: "ok", identity: { carried: {}, chosen }, portsInUse: portsOutsideReusedInstall }
  }
  const suggestedName = suggestInstanceName({ mode, targetDir }, docker)
  const instanceName = await askFreeInstanceName({ mode, suggestedName }, deps)
  const port = await askFreePort({ suggestedPort: flags.port, portsInUse }, prompts)
  const chosen = {
    INSTANCE_NAME: instanceName,
    PORT: port,
    ...buildDeviceNameSetting(mode, instanceName),
  }
  return { kind: "ok", identity: { carried: {}, chosen }, portsInUse }
}
