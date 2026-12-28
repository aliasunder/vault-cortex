import { join } from "node:path"

import type { Clipboard } from "../adapters/clipboard.js"
import { instanceVolumeMounts, type DockerRunner } from "../adapters/docker.js"
import { envFile } from "../adapters/env-file.js"
import type { Prompts } from "../adapters/prompts.js"
import { parseEnvValues, readEnvAuthToken, type EnvValues } from "../rules/env-values.js"
import { parseMemberSecrets, readMemberSecretInputs } from "../rules/member-secrets.js"
import { describeAuthTokenHandOver, type AuthTokenHandOver } from "../rules/messages.js"
import type { Deployment } from "./deployment.js"

/** The flag of the commands that copy the auth token by themselves. */
export type AutoCopyFlags = {
  /** False with --no-clipboard, which leaves the clipboard as it is. */
  clipboard?: boolean
}

export type HandOverDeps = {
  clipboard: Clipboard
  /** Whether standard output is a terminal, where the user sees what happened to the token. */
  outputIsTerminal: boolean
}

/** Where the server keeps its data, the apps' sign-ins included, in either mode's container. */
const SERVER_DATA_PATH = "/data"

const readEnvValuesOnDisk = (targetDir: string): EnvValues => {
  return parseEnvValues(envFile.read(join(targetDir, ".env")) ?? "")
}

/**
 * The auth token in the .env on disk. A .env that init kept holds another token
 * than the one init generated, and the server reads only the file.
 */
const readSavedAuthToken = (targetDir: string): string | undefined => {
  return readEnvAuthToken(readEnvValuesOnDisk(targetDir))
}

/** Why nothing was copied when the command chose not to: the way to get the token depends on a clipboard. */
const leaveClipboardAlone = (clipboard: Clipboard): AuthTokenHandOver => {
  return clipboard.hasProgram() ? "not-copied" : "no-clipboard"
}

/** Copies the auth token once init or start has the server up, and says how that ended. */
const copyAfterStart = (
  params: { targetDir: string; flags: AutoCopyFlags },
  deps: HandOverDeps,
): AuthTokenHandOver => {
  const { targetDir, flags } = params
  const { clipboard, outputIsTerminal } = deps

  if (flags.clipboard === false) return leaveClipboardAlone(clipboard)
  if (!outputIsTerminal) return "not-a-terminal"
  const authToken = readSavedAuthToken(targetDir)

  if (!authToken) return leaveClipboardAlone(clipboard)
  return clipboard.write(authToken) ? "copied" : "no-clipboard"
}

/**
 * Whether start may put the owner's token on the clipboard. Ask before the
 * container starts, because the start creates the volume.
 * - The data volume must not exist yet. It holds the apps' sign-ins, so without
 *   it an app is connected next. When Docker can't list its volumes, the answer
 *   is no.
 * - .env must list no member, in a list the server accepts. The owner may have a member's secret on the
 *   clipboard to send, and would send their own token in its place.
 */
const mayStartCopy = (deployment: Deployment, docker: DockerRunner): boolean => {
  const { mode, instanceName, targetDir } = deployment
  const members = parseMemberSecrets(readMemberSecretInputs(readEnvValuesOnDisk(targetDir)))
  const listsNoMember = members.kind === "ok" && members.memberSecrets.length === 0

  if (!listsNoMember) return false
  const volumeNames = docker.listVolumeNames()

  if (!volumeNames) return false
  const dataVolume = instanceVolumeMounts({ mode, instanceName }).find(
    (volumeMount) => volumeMount.mountPath === SERVER_DATA_PATH,
  )
  return dataVolume !== undefined && !volumeNames.includes(dataVolume.name)
}

/** Says what happened to the auth token, with the green mark when it was copied. */
const print = (
  params: { handOver: AuthTokenHandOver; targetDir: string },
  prompts: Prompts,
): void => {
  const message = describeAuthTokenHandOver(params)

  if (params.handOver === "copied") {
    prompts.success(message)
    return
  }
  prompts.log(message)
}

export const authTokenHandOver = {
  readSavedAuthToken,
  leaveClipboardAlone,
  copyAfterStart,
  mayStartCopy,
  print,
}
