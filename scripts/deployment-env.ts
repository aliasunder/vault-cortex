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

/** Returns the file's settings, or none when an optional file is missing. */
const readEnvFileSettings = ({
  envFilePath,
  requireFile,
}: {
  envFilePath: string
  requireFile: boolean
}): NodeJS.ProcessEnv => {
  if (existsSync(envFilePath)) return parseEnv(readFileSync(envFilePath, "utf8"))
  if (!requireFile) return {}

  throw new Error(
    `deployment environment file not found at ${envFilePath}; copy .env.example there and fill in the required values`,
  )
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
