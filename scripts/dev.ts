#!/usr/bin/env tsx
/**
 * Deployment helper.
 *
 * Subcommands:
 *   docker:build    Build the vault-cortex image locally
 *   docker:push     Push to GHCR
 *   docker:publish  Build + push
 *   lightsail:up    Resolve PUBLIC_URL (explicit value, else CUSTOM_DOMAIN,
 *                   else the API Gateway URL), SCP docker-compose.yml + a
 *                   copy of ~/.config/vault-cortex/.env carrying that value
 *                   to the VM, then `docker compose pull && up -d` over SSH
 *
 * The image is always `ghcr.io/${GHCR_USER}/vault-cortex:remote` — the
 * Dockerfile's remote target, because this script's purpose is the
 * Lightsail deployment and that's the tag its compose file pulls. The
 * Lightsail IP is fetched from AWS (`aws lightsail get-static-ip`)
 * using the stage in `.sst/stage` — it's deliberately not an SST
 * output, so deploys never print it (CI logs are public).
 */

import { execSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { parseEnv } from "node:util"

import { DateTime } from "luxon"

import { describeUnreadLimitLine, findUnreadLimitLine } from "../cli/src/rules/member-access.js"
import { DEPLOYMENT_ENV_PATH, loadDeploymentEnv } from "./deployment-env.js"
import {
  closesPublicPortWithoutOrigin,
  envContentWithPublicUrl,
  gatewayApiEndpointQuery,
  resolvePublicUrl,
  type ResolvedPublicUrl,
} from "./instance-env.js"

const expandHome = (path: string): string => {
  return path.startsWith("~/") ? `${homedir()}${path.slice(1)}` : path
}

const loadEnvForDeploy = ({ requireFile }: { requireFile: boolean }): NodeJS.ProcessEnv => {
  try {
    return loadDeploymentEnv({ requireFile })
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "could not load the deployment environment"
    console.error(`✕ ${message}`)
    process.exit(1)
  }
}

const SUBCOMMANDS = ["docker:build", "docker:push", "docker:publish", "lightsail:up"]
const subcommand = process.argv[2]

// Checked before GHCR_USER, so a mistyped subcommand prints the usage line
// rather than a configuration error.
if (!subcommand || !SUBCOMMANDS.includes(subcommand)) {
  console.error(`Usage: tsx scripts/dev.ts <${SUBCOMMANDS.join("|")}>`)
  process.exit(1)
}

// lightsail:up copies the file to the instance, so the file must exist. The
// docker:* subcommands need only GHCR_USER, which the shell can supply.
const env = loadEnvForDeploy({ requireFile: subcommand === "lightsail:up" })

/** In GitHub Actions, masks a value so it appears as *** in logs. No-op locally. */
const mask = (value: string): void => {
  if (env.CI) console.log(`::add-mask::${value}`)
}

const ghcrUser = env.GHCR_USER

if (!ghcrUser) {
  console.error("✕  GHCR_USER not set. Set it in ~/.config/vault-cortex/.env")
  process.exit(1)
}
const image = `ghcr.io/${ghcrUser}/vault-cortex:remote`

// sst.config.ts deploys to AWS_REGION, else us-east-1. Without the same
// default, the AWS CLI would search its profile's region for the stack.
const awsCliEnv = { ...env, AWS_REGION: env.AWS_REGION ?? "us-east-1" }

const SSH_OPTS = "-o StrictHostKeyChecking=accept-new"

/**
 * Echoes the description, never the command string — the ssh/scp commands
 * carry the instance address and key path, and not printing them at all
 * beats relying on mask() (the same rule as lightsail:up's success line).
 */
const run = ({ cmd, description }: { cmd: string; description: string }): void => {
  console.log(`> ${description}`)
  try {
    execSync(cmd, { stdio: "inherit", env })
  } catch {
    // execSync's error message embeds the full command string, so it must
    // not escape to the uncaught handler — the child's inherited output
    // above already shows the real failure.
    console.error(`✕ ${description} failed`)
    process.exit(1)
  }
}

/**
 * The target host is deliberately absent from both messages — matching the
 * success line at the end of lightsail:up. Tool output (ssh errors, compose
 * logs) can still print the address, so mask() keeps it out of public CI logs.
 */
const waitForDocker = ({
  targetHost,
  sshIdentityOption,
  timeoutSec = 120,
}: {
  targetHost: string
  sshIdentityOption: string
  timeoutSec?: number
}): void => {
  const deadline = DateTime.now().plus({ seconds: timeoutSec })
  console.log(`⏳ Waiting for Docker on the instance (up to ${timeoutSec}s)...`)
  while (DateTime.now() < deadline) {
    try {
      execSync(
        `ssh ${sshIdentityOption} ${SSH_OPTS} ubuntu@${targetHost} 'docker --version' 2>/dev/null`,
        {
          stdio: "pipe",
          env,
        },
      )
      console.log(`✓ Docker is ready`)
      return
    } catch {
      // Expected — Docker isn't ready yet; sleep and retry.
      execSync("sleep 5")
    }
  }
  console.error(
    `✕ Docker not available on the instance after ${timeoutSec}s. Check cloud-init logs.`,
  )
  process.exit(1)
}

const readStage = (): string => {
  if (!existsSync(".sst/stage")) {
    console.error("✕  .sst/stage not found. Run `npm run deploy` first.")
    process.exit(1)
  }
  return readFileSync(".sst/stage", "utf8").trim()
}

const resolveSshHost = (): string => {
  if (env.LIGHTSAIL_SSH_HOST) return env.LIGHTSAIL_SSH_HOST

  const stage = readStage()
  // Fetched from AWS rather than read from SST outputs — the IP is
  // deliberately not an output, so deploys never print it (CI logs are
  // public). The static-ip name matches sst.config.ts
  // (`vault-cortex-ip-${stage}`).
  const staticIpName = `vault-cortex-ip-${stage}`
  const staticIpAddress = execSync(
    `aws lightsail get-static-ip --static-ip-name ${staticIpName} ` +
      `--query staticIp.ipAddress --output text`,
    { env: awsCliEnv },
  )
    .toString()
    .trim()

  if (!staticIpAddress || staticIpAddress === "None") {
    console.error(`✕  Could not resolve ${staticIpName} from AWS.`)
    process.exit(1)
  }
  return staticIpAddress
}

/**
 * Returns `-i <path>` for the SSH identity to use.
 * Defaults to ~/.ssh/vault-cortex (the dedicated deploy key that
 * matches the Lightsail KeyPair in sst.config.ts). Override with
 * LIGHTSAIL_SSH_KEY for a different keypair.
 */
const getSshIdentityOption = (): string => {
  const keyPath = expandHome(env.LIGHTSAIL_SSH_KEY ?? "~/.ssh/vault-cortex")

  if (!existsSync(keyPath)) {
    console.error(
      `✕  SSH key not found: ${keyPath}\n` +
        `  Generate the deploy key:\n` +
        `    ssh-keygen -t ed25519 -f ~/.ssh/vault-cortex -C vault-cortex-deploy`,
    )
    process.exit(1)
  }
  return `-i ${keyPath}`
}

const fetchGatewayUrl = (): string => {
  const stage = readStage()
  return execSync(
    `aws apigatewayv2 get-apis --query "${gatewayApiEndpointQuery(stage)}" --output text`,
    { env: awsCliEnv },
  )
    .toString()
    .trim()
}

const resolvePublicUrlForDeploy = (): ResolvedPublicUrl => {
  try {
    return resolvePublicUrl({
      publicUrl: env.PUBLIC_URL,
      customDomain: env.CUSTOM_DOMAIN,
      queryGatewayUrl: fetchGatewayUrl,
    })
  } catch (error) {
    console.error(`✕  ${error instanceof Error ? error.message : error}`)
    process.exit(1)
  }
}

switch (subcommand) {
  case "docker:build":
    run({
      cmd: `docker build --target remote --platform linux/amd64 -t ${image} .`,
      description: "docker build --target remote --platform linux/amd64",
    })
    break

  case "docker:push":
    run({
      cmd: `docker push ${image}`,
      description: "docker push (remote image to GHCR)",
    })
    break

  case "docker:publish":
    run({
      cmd: `docker build --target remote --platform linux/amd64 -t ${image} .`,
      description: "docker build --target remote --platform linux/amd64",
    })
    run({
      cmd: `docker push ${image}`,
      description: "docker push (remote image to GHCR)",
    })
    break

  case "lightsail:up": {
    // A loopback bind leaves nothing answering on the instance's public port
    // 8000, which the gateway calls while ORIGIN_URL is empty, so refuse
    // before anything reaches the instance. BIND_ADDRESS
    // comes from the env file, not the shell, because the instance's compose
    // file reads only the copy of the env file shipped below.
    const envFileContent = readFileSync(DEPLOYMENT_ENV_PATH, "utf8")
    const bindAddress = parseEnv(envFileContent).BIND_ADDRESS

    if (closesPublicPortWithoutOrigin({ bindAddress, originUrl: env.ORIGIN_URL })) {
      console.error(
        `✕  BIND_ADDRESS=${bindAddress} takes port 8000 off the instance's public address, but ORIGIN_URL is empty, so API Gateway would call that address. Set ORIGIN_URL, or remove BIND_ADDRESS from ~/.config/vault-cortex/.env`,
      )
      process.exit(1)
    }

    // Compose drops such a line without a word, and whoever it names could have full
    // access.
    const unreadLimitLineNumber = findUnreadLimitLine(envFileContent)

    if (unreadLimitLineNumber) {
      console.error(
        `✕  ${describeUnreadLimitLine(unreadLimitLineNumber)}, in ~/.config/vault-cortex/.env`,
      )
      process.exit(1)
    }

    // The instance .env must carry the same PUBLIC_URL the Lambda authorizer
    // derived at `sst deploy` — a mismatch 403s every request at the gateway.
    // Resolved before anything touches the instance, so a failed resolution
    // copies nothing (no partial deploy of new compose + stale .env).
    const { url: resolvedPublicUrl, source: publicUrlSource } = resolvePublicUrlForDeploy()
    mask(resolvedPublicUrl)
    if (publicUrlSource !== "PUBLIC_URL") {
      console.log(`> PUBLIC_URL derived from ${publicUrlSource}`)
    }
    const shippedEnvContent = envContentWithPublicUrl({
      envFileContent,
      publicUrl: resolvedPublicUrl,
    })
    const targetHost = resolveSshHost()
    mask(targetHost)
    const sshIdentityOption = getSshIdentityOption()
    run({
      cmd: `ssh ${sshIdentityOption} ${SSH_OPTS} ubuntu@${targetHost} 'sudo mkdir -p /opt/vault-cortex && sudo chown ubuntu:ubuntu /opt/vault-cortex'`,
      description: "ssh: create /opt/vault-cortex on the instance",
    })
    waitForDocker({ targetHost, sshIdentityOption })
    // A public GHCR image pulls anonymously — GHCR_TOKEN is only needed when
    // the package is private (a fork's first push defaults to private).
    // Without one, clear any stored credential so a stale token can't 401
    // pulls that would succeed anonymously.
    const ghcrToken = env.GHCR_TOKEN

    if (ghcrToken) {
      console.log("> docker login ghcr.io (on the instance)")
      // stdin carries the token, stdout stays quiet on success, stderr is
      // inherited so a failure's cause is visible like every other step.
      try {
        execSync(
          `ssh ${sshIdentityOption} ${SSH_OPTS} ubuntu@${targetHost} 'docker login ghcr.io -u ${ghcrUser} --password-stdin'`,
          {
            input: ghcrToken,
            stdio: ["pipe", "pipe", "inherit"],
            env,
          },
        )
      } catch {
        // Same rule as run(): execSync's error message embeds the full
        // command string, so it must not escape to the uncaught handler.
        console.error("✕ docker login ghcr.io failed on the instance")
        process.exit(1)
      }
    } else {
      console.log(
        "> GHCR_TOKEN not set — clearing any stored GHCR credential on the instance (public images pull anonymously)",
      )
      run({
        cmd: `ssh ${sshIdentityOption} ${SSH_OPTS} ubuntu@${targetHost} 'docker logout ghcr.io || true'`,
        description: "ssh: docker logout ghcr.io on the instance",
      })
    }
    run({
      cmd: `scp ${sshIdentityOption} ${SSH_OPTS} docker-compose.yml ubuntu@${targetHost}:/opt/vault-cortex/`,
      description: "scp docker-compose.yml to the instance",
    })
    // Ship a copy carrying the resolved PUBLIC_URL instead of the local file
    // verbatim, so a laptop deploy can't diverge from what CI would write.
    const shippedEnvDir = mkdtempSync(join(tmpdir(), "vault-cortex-env-"))
    const shippedEnvPath = join(shippedEnvDir, ".env")
    const removeShippedEnvDir = (): void => {
      rmSync(shippedEnvDir, { recursive: true, force: true })
    }

    // The copy holds every secret in the env file. run() calls process.exit
    // when scp fails, which skips finally blocks, so an exit listener removes
    // the copy on that path.
    process.once("exit", removeShippedEnvDir)
    writeFileSync(shippedEnvPath, shippedEnvContent, { mode: 0o600 })
    run({
      cmd: `scp ${sshIdentityOption} ${SSH_OPTS} ${shippedEnvPath} ubuntu@${targetHost}:/opt/vault-cortex/.env`,
      description: "scp .env (with the resolved PUBLIC_URL) to the instance",
    })
    removeShippedEnvDir()
    run({
      cmd: `ssh ${sshIdentityOption} ${SSH_OPTS} ubuntu@${targetHost} 'cd /opt/vault-cortex && docker compose pull && docker compose up -d --remove-orphans --wait --wait-timeout 300 && docker image prune -f'`,
      description: "ssh: docker compose pull && docker compose up -d on the instance",
    })
    // Deliberately no IP in the success line — the instance IP is kept out
    // of logs (public CI) and is masked above, but not printing it at all is
    // the stronger guarantee.
    console.log("✓ vault-cortex deployed (port 8000)")
    break
  }
}
