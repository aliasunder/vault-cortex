import { join } from "node:path"

import { instanceVolumeMounts, type DockerRunner } from "../adapters/docker.js"
import { envFile } from "../adapters/env-file.js"
import type { Prompts } from "../adapters/prompts.js"
import { parseEnvValues, readEnvAuthToken, type EnvValues } from "../rules/env-values.js"
import { parseMemberSecrets, readMemberSecretInputs } from "../rules/member-secrets.js"
import {
  AUTH_TOKEN_LABEL,
  describeAuthTokenHandOver,
  describeShownSecret,
  type AuthTokenHandOver,
} from "../rules/messages.js"
import type { Deployment } from "./deployment.js"
import { secretCopy, type AutoCopyFlags, type SecretCopyDeps } from "./secret-copy.js"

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

/**
 * Why start must not put the owner's token on the clipboard, or undefined when
 * it may. Ask before the container starts, because the start creates the volume.
 * - .env must list no member, in a list the server accepts. The owner may have
 *   a member's secret on the clipboard to send, and would send their own token
 *   in its place.
 * - The data volume must not exist yet. It holds the apps' sign-ins, so without
 *   it no app is connected, and the user connects one next. When Docker can't
 *   list its volumes, nothing is copied.
 */
const findStartObstacle = (
  deployment: Deployment,
  deps: SecretCopyDeps & { docker: DockerRunner },
): AuthTokenHandOver | undefined => {
  const { mode, instanceName, targetDir } = deployment
  const members = parseMemberSecrets(readMemberSecretInputs(readEnvValuesOnDisk(targetDir)))
  const listsNoMember = members.kind === "ok" && members.memberSecrets.length === 0

  if (!listsNoMember) {
    // Without a clipboard neither copy command works, so the text names --show.
    return deps.clipboard.hasProgram() ? "members-listed" : "no-clipboard"
  }
  const volumeNames = deps.docker.listVolumeNames()
  const dataVolume = instanceVolumeMounts({ mode, instanceName }).find(
    (volumeMount) => volumeMount.mountPath === SERVER_DATA_PATH,
  )
  const isFirstStart = volumeNames && dataVolume && !volumeNames.includes(dataVolume.name)

  if (isFirstStart) return undefined
  return secretCopy.chooseUncopiedOutcome(deps.clipboard)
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

/** Copies the auth token once init or start has the server up, or shows it after a yes, and says how that ended. */
const copyAfterStart = async (
  params: { targetDir: string; flags: AutoCopyFlags },
  deps: SecretCopyDeps,
): Promise<void> => {
  const { targetDir, flags } = params
  const { prompts, clipboard } = deps
  const secret = readSavedAuthToken(targetDir)

  if (!secret) {
    print({ handOver: secretCopy.chooseUncopiedOutcome(clipboard), targetDir }, prompts)
    return
  }
  const secretLabel = AUTH_TOKEN_LABEL
  const outcome = await secretCopy.copyAtEnd({ secret, secretLabel, flags }, deps)

  if (outcome === "to-show") {
    prompts.print(describeShownSecret({ secretLabel, secret }))
    return
  }
  print({ handOver: outcome, targetDir }, prompts)
}

export const authTokenHandOver = {
  readSavedAuthToken,
  findStartObstacle,
  print,
  copyAfterStart,
}
