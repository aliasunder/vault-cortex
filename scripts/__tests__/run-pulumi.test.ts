import { spawn, type SpawnSyncReturns, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"

/** Where the script keeps the pinned Pulumi CLI under XDG_CACHE_HOME. */
const CACHED_PULUMI_PATH = join("vault-cortex", "pulumi-3.280.0", "pulumi")

const SETTINGS_FILE = [
  "PULUMI_STACK=teststage",
  "PULUMI_BACKEND_URL=s3://example-state-bucket",
  "PULUMI_CONFIG_PASSPHRASE=fake-passphrase",
]

type Deployer = {
  homeDirectory: string
  /** What the Pulumi stand-in was run with, one per line; absent until it runs. */
  callLog: string
  env: Record<string, string>
}

/**
 * A home folder with a settings file, and a stand-in for Pulumi in the place a
 * finished download leaves the real one. The stand-in records its folder and
 * arguments, then runs `pulumiBody`.
 */
const createDeployer = ({
  settingsFileLines = SETTINGS_FILE,
  pulumiBody = "exit 0",
}: {
  settingsFileLines?: readonly string[] | undefined
  pulumiBody?: string
} = {}): Deployer => {
  const homeDirectory = mkdtempSync(join(tmpdir(), "vault-cortex-run-pulumi-"))
  onTestFinished(() => rmSync(homeDirectory, { recursive: true, force: true }))
  const settingsDirectory = join(homeDirectory, ".config", "vault-cortex")
  mkdirSync(settingsDirectory, { recursive: true })
  writeFileSync(join(settingsDirectory, ".env"), `${settingsFileLines.join("\n")}\n`)

  const callLog = join(homeDirectory, "pulumi-calls.log")
  const cacheHome = join(homeDirectory, "cache")
  const pulumiPath = join(cacheHome, CACHED_PULUMI_PATH)
  mkdirSync(join(pulumiPath, ".."), { recursive: true })
  writeFileSync(
    pulumiPath,
    `#!/bin/sh\npwd > '${callLog}'\nprintf '%s\\n' "$@" >> '${callLog}'\n${pulumiBody}\n`,
  )
  chmodSync(pulumiPath, 0o755)

  const inheritedPath = process.env.PATH

  if (!inheritedPath) throw new Error("PATH is required to run the wrapper")

  return {
    homeDirectory,
    callLog,
    env: { HOME: homeDirectory, XDG_CACHE_HOME: cacheHome, PATH: inheritedPath },
  }
}

const WRAPPER_COMMAND = ["--import", "tsx", "scripts/run-pulumi.ts"]

const runWrapper = ({
  deployer,
  args,
  env = {},
}: {
  deployer: Deployer
  args: readonly string[]
  env?: Readonly<Record<string, string>>
}): SpawnSyncReturns<string> => {
  return spawnSync(process.execPath, [...WRAPPER_COMMAND, ...args], {
    encoding: "utf8",
    env: { ...deployer.env, ...env },
  })
}

/** The folder and arguments Pulumi was run with, or null when it was not run. */
const readPulumiCall = ({ callLog }: Deployer): string[] | null => {
  if (!existsSync(callLog)) return null
  return readFileSync(callLog, "utf8").trimEnd().split("\n")
}

describe("run-pulumi", () => {
  it.each(["up", "preview", "refresh", "cancel", "stack", "state", "import"])(
    "runs pulumi %s with its flags in the infra folder",
    (command) => {
      const deployer = createDeployer()

      const run = runWrapper({ deployer, args: [command, "--yes", "--color", "never"] })

      expect({ status: run.status, pulumiCall: readPulumiCall(deployer) }).toEqual({
        status: 0,
        pulumiCall: [resolve("infra"), command, "--yes", "--color", "never"],
      })
    },
  )

  it("gives Pulumi the settings file, with the shell's values over it", () => {
    const deployer = createDeployer({
      settingsFileLines: [
        ...SETTINGS_FILE,
        "ORIGIN_URL=https://file.example.com",
        "SSH_CIDRS=none",
      ],
      pulumiBody:
        'echo "$PULUMI_STACK $PULUMI_BACKEND_URL $PULUMI_CONFIG_PASSPHRASE $ORIGIN_URL $SSH_CIDRS $AWS_REGION"',
    })

    const run = runWrapper({
      deployer,
      args: ["up"],
      env: { ORIGIN_URL: "https://shell.example.com" },
    })

    expect(run.stdout).toBe(
      "teststage s3://example-state-bucket fake-passphrase https://shell.example.com none us-east-1\n",
    )
  })

  it.each([
    { label: "no command", args: [] },
    { label: "destroy", args: ["destroy", "--yes"] },
    { label: "destroy's alias down", args: ["down"] },
    { label: "destroy's alias dn", args: ["dn"] },
    { label: "do, which deletes a resource directly", args: ["do", "aws:lightsail:Instance"] },
    { label: "a flag before the command", args: ["--non-interactive", "destroy"] },
  ])("refuses $label", ({ args }) => {
    const deployer = createDeployer()

    const run = runWrapper({ deployer, args })

    expect(run.status).toBe(1)
    expect(run.stderr).toContain(
      "Error: the first argument must be one of: up, preview, refresh, cancel, stack, state, import\n",
    )
    expect(readPulumiCall(deployer)).toBeNull()
  })

  it.each(["--ignore-protect", "--ignore-protect=true"])("refuses %s", (flag) => {
    const deployer = createDeployer()

    const run = runWrapper({ deployer, args: ["up", "--yes", flag] })

    expect(run.status).toBe(1)
    expect(run.stderr).toContain(
      "Error: --ignore-protect would let Pulumi delete the instance and the other protected resources; DEPLOY.md, Tearing down, clears the protection instead\n",
    )
    expect(readPulumiCall(deployer)).toBeNull()
  })

  describe("remove", () => {
    it("destroys the stage it names, with no flags", () => {
      const deployer = createDeployer()

      const run = runWrapper({ deployer, args: ["remove", "teststage"] })

      expect({ status: run.status, pulumiCall: readPulumiCall(deployer) }).toEqual({
        status: 0,
        pulumiCall: [resolve("infra"), "destroy"],
      })
    })

    it.each([
      { label: "no stage name", args: [] },
      { label: "another stage's name", args: ["production"] },
      { label: "a flag after the name", args: ["teststage", "--yes"] },
      { label: "a flag before the name", args: ["--exclude-protected", "teststage"] },
    ])("refuses $label", ({ args }) => {
      const deployer = createDeployer()

      const run = runWrapper({ deployer, args: ["remove", ...args] })

      expect(run.status).toBe(1)
      expect(run.stderr).toContain(
        "Error: remove takes one argument, the stage name in PULUMI_STACK, and no flags\n",
      )
      expect(readPulumiCall(deployer)).toBeNull()
    })
  })

  describe("settings", () => {
    it.each(["PULUMI_STACK", "PULUMI_BACKEND_URL", "PULUMI_CONFIG_PASSPHRASE"])(
      "stops without %s, or when it is empty",
      (name) => {
        const deployer = createDeployer({
          settingsFileLines: SETTINGS_FILE.filter((line) => !line.startsWith(`${name}=`)),
        })

        const runWithoutIt = runWrapper({ deployer, args: ["up"] })
        const runWithItEmpty = runWrapper({ deployer, args: ["up"], env: { [name]: "" } })

        expect([runWithoutIt.status, runWithItEmpty.status]).toEqual([1, 1])
        expect(runWithoutIt.stderr).toContain(
          `env-var: "${name}" is a required variable, but it was not set\n`,
        )
        expect(runWithItEmpty.stderr).toContain(
          `env-var: "${name}" is a required variable, but its value was empty\n`,
        )
        expect(readPulumiCall(deployer)).toBeNull()
      },
    )

    it("stops on a laptop without the settings file", () => {
      const deployer = createDeployer()
      const settingsPath = join(deployer.homeDirectory, ".config", "vault-cortex", ".env")
      rmSync(settingsPath)

      const run = runWrapper({ deployer, args: ["up"] })

      expect(run.status).toBe(1)
      expect(run.stderr).toContain(
        `Error: deployment environment file not found at ${settingsPath}; copy .env.example there and fill in the required values\n`,
      )
      expect(readPulumiCall(deployer)).toBeNull()
    })

    it("needs no settings file in CI, where the workflow passes the settings", () => {
      const deployer = createDeployer()
      rmSync(join(deployer.homeDirectory, ".config"), { recursive: true })

      const run = runWrapper({
        deployer,
        args: ["up"],
        env: {
          CI: "true",
          PULUMI_STACK: "teststage",
          PULUMI_BACKEND_URL: "s3://example-state-bucket",
          PULUMI_CONFIG_PASSPHRASE: "fake-passphrase",
        },
      })

      expect({ status: run.status, pulumiCall: readPulumiCall(deployer) }).toEqual({
        status: 0,
        pulumiCall: [resolve("infra"), "up"],
      })
    })
  })

  it.each([
    { label: "Pulumi's own exit status", pulumiBody: "exit 7", expectedStatus: 7 },
    { label: "1 when a signal ends Pulumi", pulumiBody: "kill -KILL $$", expectedStatus: 1 },
  ])("exits with $label", ({ pulumiBody, expectedStatus }) => {
    const deployer = createDeployer({ pulumiBody })

    const run = runWrapper({ deployer, args: ["up"] })

    expect({ status: run.status, pulumiCall: readPulumiCall(deployer) }).toEqual({
      status: expectedStatus,
      pulumiCall: [resolve("infra"), "up"],
    })
  })

  it("stops when the pinned Pulumi cannot be downloaded", () => {
    const deployer = createDeployer()
    rmSync(join(deployer.homeDirectory, "cache"), { recursive: true })
    const binDirectory = join(deployer.homeDirectory, "bin")
    mkdirSync(binDirectory)
    // 22 is curl's status for an HTTP error.
    writeFileSync(join(binDirectory, "curl"), "#!/bin/sh\nexit 22\n", { mode: 0o755 })

    const run = runWrapper({
      deployer,
      args: ["up"],
      env: { PATH: `${binDirectory}:${deployer.env.PATH}` },
    })

    expect(run.status).toBe(1)
    expect(run.stderr).toContain(
      `Error: could not get Pulumi: could not download https://github.com/pulumi/pulumi/releases/download/v3.280.0/pulumi-v3.280.0-${process.platform}-${process.arch}.tar.gz\n`,
    )
  })

  it("fails when the cached Pulumi cannot be started", () => {
    const deployer = createDeployer()
    const pulumiPath = join(deployer.homeDirectory, "cache", CACHED_PULUMI_PATH)
    chmodSync(pulumiPath, 0o644)

    const run = runWrapper({ deployer, args: ["up"] })

    expect(run.status).toBe(1)
    expect(run.stderr).toContain(`Error: spawnSync ${pulumiPath} EACCES\n`)
    expect(readPulumiCall(deployer)).toBeNull()
  })

  // Pulumi holds a lock on the state while it deploys. If the wrapper ended
  // first, the prompt would return before the lock is gone.
  it("stays running through Ctrl-C until Pulumi has stopped", async () => {
    const deployer = createDeployer({
      pulumiBody:
        "trap 'sleep 0.3; echo stopped; exit 3' INT\necho ready\nwhile :; do sleep 0.05; done",
    })
    // Leading its own process group lets a group signal reach the wrapper and
    // the stand-in together, as Ctrl-C does.
    const wrapper = spawn(process.execPath, [...WRAPPER_COMMAND, "up"], {
      detached: true,
      env: deployer.env,
      stdio: ["ignore", "pipe", "inherit"],
    })
    const processGroupId = wrapper.pid

    if (!processGroupId) throw new Error("the wrapper did not start")

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveExit) => {
        wrapper.once("close", (code, signal) => resolveExit({ code, signal }))
      },
    )
    onTestFinished(async () => {
      const stillRunning = wrapper.exitCode === null && wrapper.signalCode === null

      if (stillRunning) process.kill(-processGroupId, "SIGKILL")
      await exited
    })
    const outputChunks: string[] = []
    await new Promise<void>((resolveReady) => {
      wrapper.stdout.on("data", (chunk: Buffer) => {
        outputChunks.push(chunk.toString())

        if (outputChunks.join("").includes("ready")) resolveReady()
      })
    })

    process.kill(-processGroupId, "SIGINT")

    expect(await exited).toEqual({ code: 3, signal: null })
    expect(outputChunks.join("")).toBe("ready\nstopped\n")
  })

  // The CLI runs the program through the package, and Pulumi releases the two
  // as one version.
  it("pins the CLI to the version of the @pulumi/pulumi package", () => {
    const packageJson: { devDependencies: Record<string, string> } = JSON.parse(
      readFileSync("package.json", "utf8"),
    )

    expect(packageJson.devDependencies["@pulumi/pulumi"]).toBe("3.280.0")
  })
})
