import { join, resolve } from "node:path"

import {
  isVaultCortexImage,
  type DockerRunner,
  type DockerRunParams,
  type Mode,
} from "../adapters/docker.js"
import { envFile } from "../adapters/env-file.js"
import type { Prompts } from "../adapters/prompts.js"
import { expandTilde, toAbsoluteVaultPath, validateVaultFolder } from "../adapters/vault.js"
import { describeUnreachableLoopbackPublicUrl } from "../rules/bind-address.js"
import {
  detectMode,
  parseEnvValues,
  readEnvBindAddress,
  readEnvInstanceName,
  readEnvPort,
  readEnvPublicUrl,
  readEnvVaultPath,
  validatePublicUrl,
  type EnvValues,
} from "../rules/env-values.js"
import {
  describeUnprintableInstallFolder,
  describeUntrustedInstallFolder,
} from "../rules/install-folder.js"
import {
  buildDaemonUnavailableMessage,
  buildNoEnvFoundMessage,
  describeEnvFix,
} from "../rules/messages.js"

/**
 * An init'd deployment on disk, reconstructed from its .env file: the
 * container it runs, plus where it lives and the address clients reach.
 */
export type Deployment = DockerRunParams & {
  targetDir: string
  /** PUBLIC_URL without trailing slashes, so a path appends to it directly. */
  publicUrl: string
}

/** Where init puts an install, and where every other command looks for one, without --dir. */
export const DEFAULT_TARGET_DIR = "./vault-cortex"

/**
 * The absolute install folder for a --dir value. expandTilde runs first because
 * resolve() treats a leading `~` as a literal path segment, so a quoted
 * "~/path" would create a directory named "~".
 */
export const resolveTargetDir = (requestedDir: string = DEFAULT_TARGET_DIR): string => {
  return resolve(expandTilde(requestedDir))
}

/**
 * Why an install folder can't be used, or undefined when it can. Every
 * command checks this before it reads or writes the folder's .env.
 */
export const describeInstallFolderProblem = (targetDir: string): string | undefined => {
  return (
    describeUnprintableInstallFolder(targetDir) ??
    describeUntrustedInstallFolder({
      targetDir,
      folder: envFile.folderOwnership(targetDir),
      trustedOwnerIds: envFile.trustedOwnerIds(),
    })
  )
}

/** An install folder with an init'd .env, as read once for every check that follows. */
export type InitializedDir = {
  targetDir: string
  envFilePath: string
  /** The .env's text as read, for a caller that rewrites the file. */
  envContent: string
  /** The .env's values, parsed once for every check that follows. */
  envValues: EnvValues
  mode: Mode
  instanceName: string
}

/**
 * Light gate for commands that use an existing deployment without starting a container:
 * - resolves --dir and confirms an init'd .env exists;
 * - reads INSTANCE_NAME, so an invalid name stops every command before it touches Docker.
 * Full start-readiness validation lives in buildDeployment.
 */
export const requireInitializedDir = (
  requestedDir: string | undefined,
  prompts: Prompts,
): InitializedDir | undefined => {
  const targetDir = resolveTargetDir(requestedDir)
  const installFolderProblem = describeInstallFolderProblem(targetDir)

  if (installFolderProblem) {
    prompts.error(installFolderProblem)
    return undefined
  }
  const envFilePath = join(targetDir, ".env")
  const envContent = envFile.read(envFilePath)

  // Only a missing file stops here: an empty .env reads as a local install.
  if (envContent === undefined) {
    prompts.error(buildNoEnvFoundMessage(targetDir))
    return undefined
  }
  const envValues = parseEnvValues(envContent)
  const instanceNameRead = readEnvInstanceName(envValues)

  if (instanceNameRead.kind === "invalid") {
    prompts.error(describeEnvFix({ problem: instanceNameRead.message, targetDir }))
    return undefined
  }
  return {
    targetDir,
    envFilePath,
    envContent,
    envValues,
    mode: detectMode(envValues),
    instanceName: instanceNameRead.instanceName,
  }
}

/** A local PUBLIC_URL is this machine's own address; a remote one is the user's domain. */
const missingPublicUrlFix = (mode: Mode, port: number): string => {
  if (mode === "local") return `Set this line:\n  PUBLIC_URL=http://localhost:${port}`
  return "Set it to the address your MCP clients reach this server at, for example:\n  PUBLIC_URL=https://vault.example.com"
}

type LocalVaultPathRead = { kind: "ok"; vaultPath: string } | { kind: "invalid"; message: string }

/**
 * The vault folder a local install mounts: VAULT_PATH resolved to an absolute
 * path, or why it can't be mounted.
 * - A missing path or a file is refused here, before any command stops the
 *   old container, with a message that names VAULT_PATH and the .env to fix;
 *   Docker's own refusal of a missing source names only the path.
 * - Init's rules on typed text (line breaks, glob characters) are left out,
 *   because start writes no .env line and the container sees the vault only
 *   as /vault.
 */
const readLocalVaultPath = (envValues: EnvValues): LocalVaultPathRead => {
  const envVaultPath = readEnvVaultPath(envValues)

  if (!envVaultPath) {
    return {
      kind: "invalid",
      message: "VAULT_PATH is empty or missing — the container cannot start without it.",
    }
  }
  const folderValidation = validateVaultFolder(toAbsoluteVaultPath(envVaultPath))

  if (folderValidation.kind === "error") {
    return { kind: "invalid", message: `VAULT_PATH can't be used: ${folderValidation.message}` }
  }
  // A folder without .obsidian was accepted at init, so it starts unannounced.
  return { kind: "ok", vaultPath: folderValidation.path }
}

/**
 * The deployment an init'd .env describes, validated for a container start:
 * PORT, BIND_ADDRESS, VAULT_PATH (local: a folder that exists), and PUBLIC_URL
 * (present, and one the server accepts). Reports each failure via
 * prompts.error and returns undefined, and warns when BIND_ADDRESS leaves a
 * loopback PUBLIC_URL unreachable.
 */
export const buildDeployment = (
  initialized: InitializedDir,
  prompts: Prompts,
): Deployment | undefined => {
  const { targetDir, envFilePath, envValues, mode, instanceName } = initialized

  const portRead = readEnvPort(envValues)

  if (portRead.kind === "invalid") {
    prompts.error(describeEnvFix({ problem: portRead.message, targetDir }))
    return undefined
  }
  const { port } = portRead
  const bindAddressRead = readEnvBindAddress(envValues, mode)

  if (bindAddressRead.kind === "invalid") {
    prompts.error(describeEnvFix({ problem: bindAddressRead.message, targetDir }))
    return undefined
  }
  const { bindAddress } = bindAddressRead
  const localVaultPathRead = mode === "local" ? readLocalVaultPath(envValues) : undefined

  if (localVaultPathRead?.kind === "invalid") {
    prompts.error(describeEnvFix({ problem: localVaultPathRead.message, targetDir }))
    return undefined
  }
  const publicUrl = readEnvPublicUrl(envValues)

  if (!publicUrl) {
    const envFix = describeEnvFix({
      problem: "PUBLIC_URL is empty or missing — the server requires it.",
      targetDir,
    })
    prompts.error(`${envFix}\n${missingPublicUrlFix(mode, port)}`)
    return undefined
  }
  // The server refuses to boot on most of what validatePublicUrl refuses, so a
  // container started with such a value restarts until the health poll gives up.
  const publicUrlValidation = validatePublicUrl(publicUrl)

  if (publicUrlValidation.kind === "error") {
    prompts.error(describeEnvFix({ problem: publicUrlValidation.message, targetDir }))
    return undefined
  }
  const unreachablePublicUrlWarning = describeUnreachableLoopbackPublicUrl({
    targetDir,
    port,
    bindAddress,
    publicUrl,
  })

  if (unreachablePublicUrlWarning) prompts.warn(unreachablePublicUrlWarning)
  const settings = { instanceName, targetDir, envFilePath, port, bindAddress, publicUrl }

  // localVaultPathRead exists exactly when the mode is local.
  if (localVaultPathRead) {
    return { ...settings, mode: "local", vaultPath: localVaultPathRead.vaultPath }
  }
  return { ...settings, mode: "remote" }
}

/**
 * Resolves --dir to the on-disk deployment. Shared by init, start, restart,
 * upgrade and configure so their precondition checks can't drift.
 */
export const resolveDeployment = (
  requestedDir: string | undefined,
  prompts: Prompts,
): Deployment | undefined => {
  const initialized = requireInitializedDir(requestedDir, prompts)

  if (!initialized) return undefined
  return buildDeployment(initialized, prompts)
}

/**
 * Verifies the container runtime is reachable, reporting the shared error
 * message when it isn't. Callers early-return on false.
 */
export const requireDaemonRunning = (docker: DockerRunner, prompts: Prompts): boolean => {
  const daemonStatus = docker.daemonStatus()

  if (daemonStatus === "running") return true
  prompts.error(buildDaemonUnavailableMessage({ daemonStatus }))
  return false
}

/**
 * Who holds the install's container name: nobody, a Vault Cortex container
 * (with its ID, so a later removal targets the container that was checked),
 * or another app.
 */
export type InstanceContainer =
  { kind: "none" } | { kind: "own"; containerId: string } | { kind: "foreign" }

/**
 * Looks up the container that holds the install's name. One running another
 * image is someone else's, so no command may stop, remove or stream it: this
 * reports the refusal, and callers stop on a foreign one.
 */
export const classifyInstanceContainer = (
  params: { instanceName: string; envFilePath: string },
  deps: { prompts: Prompts; docker: DockerRunner },
): InstanceContainer => {
  const { instanceName, envFilePath } = params
  const foundContainer = deps.docker.findContainer(instanceName)

  if (!foundContainer) return { kind: "none" }
  const { id: containerId, image } = foundContainer

  if (isVaultCortexImage(image)) return { kind: "own", containerId }
  deps.prompts.error(
    `A container named "${instanceName}" runs ${image}, not Vault Cortex, so this command leaves it alone.\n` +
      `To keep this install's data, rename that container: docker rename ${instanceName} <new-name>\n` +
      `Or change INSTANCE_NAME in ${envFilePath}: the install then starts on new, empty volumes.`,
  )
  return { kind: "foreign" }
}

/**
 * The gates for a command that acts on an existing container without
 * starting one: an init'd .env, a running daemon, and a container name that
 * is free or holds Vault Cortex. Reports each failure and returns undefined.
 */
export const resolveInstanceContainer = (
  requestedDir: string | undefined,
  deps: { prompts: Prompts; docker: DockerRunner },
):
  | {
      initialized: InitializedDir
      instanceContainer: Exclude<InstanceContainer, { kind: "foreign" }>
    }
  | undefined => {
  const { prompts, docker } = deps
  const initialized = requireInitializedDir(requestedDir, prompts)

  if (!initialized) return undefined
  if (!requireDaemonRunning(docker, prompts)) return undefined
  const { instanceName, envFilePath } = initialized
  const instanceContainer = classifyInstanceContainer({ instanceName, envFilePath }, deps)

  if (instanceContainer.kind === "foreign") return undefined
  return { initialized, instanceContainer }
}
