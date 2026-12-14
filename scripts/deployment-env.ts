import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { parseEnv } from "node:util"

export const DEPLOYMENT_ENV_PATH = join(homedir(), ".config", "vault-cortex", ".env")

type LoadDeploymentEnvParams = {
  envFilePath?: string
  parentEnv?: Readonly<NodeJS.ProcessEnv>
  requireFile?: boolean
}

const readEnvFileOrNull = (envFilePath: string): string | null => {
  try {
    return readFileSync(envFilePath, "utf8")
  } catch {
    // Callers report the file path instead: the raw read error adds nothing
    // a user can act on.
    return null
  }
}

/** Returns the file's settings, or none when an optional file is missing or unreadable. */
const readEnvFileSettings = ({
  envFilePath,
  requireFile,
}: {
  envFilePath: string
  requireFile: boolean
}): NodeJS.ProcessEnv => {
  if (!existsSync(envFilePath)) {
    if (!requireFile) return {}

    throw new Error(
      `deployment environment file not found at ${envFilePath}; copy .env.example there and fill in the required values`,
    )
  }

  const fileContent = readEnvFileOrNull(envFilePath)

  if (fileContent === null) {
    // An optional file only supplies defaults, so the invoking environment is
    // still a usable configuration without it.
    if (!requireFile) {
      console.warn(`⚠ could not read ${envFilePath}; using shell variables only`)
      return {}
    }

    throw new Error(`could not read the deployment environment file at ${envFilePath}`)
  }

  return parseEnv(fileContent)
}

/**
 * Merges the deployment env file with the invoking environment. A variable
 * set in the invoking environment wins over the file, even when it is empty.
 */
export const loadDeploymentEnv = ({
  envFilePath = DEPLOYMENT_ENV_PATH,
  parentEnv = process.env,
  requireFile = true,
}: LoadDeploymentEnvParams = {}): NodeJS.ProcessEnv => {
  return {
    // The deploy and the AWS CLI lookups must name one region. Without a
    // default, each would search the AWS profile for its own.
    AWS_REGION: "us-east-1",
    ...readEnvFileSettings({ envFilePath, requireFile }),
    // Shell values override the file so CI and one-off deploys can vary
    // configuration without rewriting the file.
    ...parentEnv,
  }
}
