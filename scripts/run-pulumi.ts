/**
 * Runs the Pulumi CLI on the AWS reference deployment (infra/), with
 * ~/.config/vault-cortex/.env merged into its environment.
 *
 *   npm run pulumi -- <command> [flags]   one of PULUMI_COMMANDS below
 *   npm run remove -- <stage>             deletes the stage's AWS resources
 *
 * - It runs the CLI release pinned below, so a laptop and CI deploy with the
 *   same version.
 * - package.json starts this file with `node --import tsx`, not the tsx CLI,
 *   so the wrapper stays a single Node process whose SIGINT listener (below)
 *   decides when it exits.
 */

import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import envVar from "env-var"

import { loadDeploymentEnv } from "./deployment-env.js"
import { getPinnedProgram, type PinnedProgram } from "./pinned-program.js"

const PULUMI_VERSION = "3.280.0"

const pulumiArchiveUrl = (platform: string): string => {
  return `https://github.com/pulumi/pulumi/releases/download/v${PULUMI_VERSION}/pulumi-v${PULUMI_VERSION}-${platform}.tar.gz`
}

/** A version bump replaces every hash, from the release's checksums file, and
 *  moves @pulumi/pulumi in package.json to the same version. */
const PULUMI: PinnedProgram = {
  displayName: "Pulumi",
  fileName: "pulumi",
  version: PULUMI_VERSION,
  archiveFolder: "pulumi",
  archives: new Map([
    [
      "darwin-arm64",
      {
        url: pulumiArchiveUrl("darwin-arm64"),
        sha256: "2c030e91da7ca666ba636063ec7f8bc7ad2d43281e4ed5594dc8609a54ad24a7",
      },
    ],
    [
      "darwin-x64",
      {
        url: pulumiArchiveUrl("darwin-x64"),
        sha256: "de55ebcf5943dd406b7f6cc88f686d108ac586dafda96fecdb1508a1bda4f4eb",
      },
    ],
    [
      "linux-arm64",
      {
        url: pulumiArchiveUrl("linux-arm64"),
        sha256: "8fb82055a68840ff14fa65360817a5b68985bec4c3b0019c1a2cacd0963141d9",
      },
    ],
    [
      "linux-x64",
      {
        url: pulumiArchiveUrl("linux-x64"),
        sha256: "f964ca7f939b6a991ed69708f8635b873bcebdef5b0e4d01f7fcf50a87d89642",
      },
    ],
  ]),
}

/** The commands the docs use. `destroy` with its aliases and `do`, which can
 *  delete a resource directly, are left out, so `npm run remove` is the only way
 *  to delete a deployment. `stack rm` and `state delete` remove Pulumi's records
 *  and leave AWS as it is. */
const PULUMI_COMMANDS = ["up", "preview", "refresh", "cancel", "stack", "state", "import"]

// In CI the workflow passes every setting, and there is no file.
const env = loadDeploymentEnv({ requireFile: !process.env.CI })

const settings = envVar.from(env)
const PULUMI_STACK = settings.get("PULUMI_STACK").required().asString()

// Pulumi reads these two itself, as it reads PULUMI_STACK. They are checked here
// because it doesn't stop when one is missing: without the first it signs in to Pulumi Cloud, and with an empty
// second it encrypts a new stack's secrets with an empty passphrase.
settings.get("PULUMI_BACKEND_URL").required().asString()
settings.get("PULUMI_CONFIG_PASSPHRASE").required().asString()

/** Throws unless the command is allowed, and returns what Pulumi is run with. */
const toPulumiArgs = ([command, ...commandArgs]: readonly string[]): string[] => {
  if (command === "remove") {
    // The name is asked for again because a PULUMI_STACK left over in the shell
    // overrides the file's.
    if (commandArgs.length !== 1 || commandArgs[0] !== PULUMI_STACK) {
      throw new Error("remove takes one argument, the stage name in PULUMI_STACK, and no flags")
    }
    return ["destroy"]
  }

  if (!command || !PULUMI_COMMANDS.includes(command)) {
    throw new Error(`the first argument must be one of: ${PULUMI_COMMANDS.join(", ")}`)
  }

  if (commandArgs.some((argument) => argument.startsWith("--ignore-protect"))) {
    throw new Error(
      "--ignore-protect would let Pulumi delete the instance and the other protected resources; DEPLOY.md, Tearing down, clears the protection instead",
    )
  }
  return [command, ...commandArgs]
}

const pulumiArgs = toPulumiArgs(process.argv.slice(2))
const pulumi = getPinnedProgram(PULUMI)

if (pulumi.status === "unavailable") throw new Error(`could not get Pulumi: ${pulumi.reason}`)

// Ctrl-C already reaches Pulumi through the terminal's process group. A
// listener, even an empty one, stops Node from exiting on it, so the wrapper,
// and npm above it, keep running until Pulumi has stopped the deploy and
// released its lock on the state.
process.on("SIGINT", () => undefined)

const result = spawnSync(pulumi.programPath, pulumiArgs, {
  cwd: fileURLToPath(new URL("../infra", import.meta.url)),
  // The version is pinned, so Pulumi's notice about a newer one is noise.
  env: { ...env, PULUMI_SKIP_UPDATE_CHECK: "true" },
  stdio: "inherit",
})

// spawnSync reports a program it could not start in result.error.
if (result.error) throw result.error

// status is null when a signal ended Pulumi; report that as a failure.
process.exitCode = result.status ?? 1
