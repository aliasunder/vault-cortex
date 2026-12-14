import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"

const createTempDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "vault-cortex-dev-script-"))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

const writeDockerStub = (directory: string): void => {
  const dockerPath = join(directory, "docker")
  writeFileSync(dockerPath, '#!/bin/sh\nprintf "%s\\n" "$@" > "$DOCKER_ARGUMENTS_PATH"\n')
  chmodSync(dockerPath, 0o755)
}

/** Writes an executable shell script named `name` into `directory`, which runDev puts first on PATH. */
const writeCommandStub = ({
  directory,
  name,
  script,
}: {
  directory: string
  name: string
  script: string
}): void => {
  const stubPath = join(directory, name)
  writeFileSync(stubPath, `#!/bin/sh\n${script}`)
  chmodSync(stubPath, 0o755)
}

/** PATH starts with homeDirectory, so a Docker stub written there replaces the real docker. */
const runDev = ({
  subcommand,
  homeDirectory,
  additionalEnv = {},
}: {
  subcommand: string
  homeDirectory: string
  additionalEnv?: Readonly<Record<string, string>>
}): ReturnType<typeof spawnSync> => {
  const inheritedPath = process.env.PATH

  if (!inheritedPath) {
    throw new Error("PATH is required to run the deployment helper")
  }

  return spawnSync(
    process.execPath,
    [resolve("node_modules/tsx/dist/cli.mjs"), resolve("scripts/dev.ts"), subcommand],
    {
      encoding: "utf8",
      env: {
        HOME: homeDirectory,
        PATH: [homeDirectory, inheritedPath].join(delimiter),
        ...additionalEnv,
      },
    },
  )
}

describe("dev deployment helper", () => {
  it("runs an image build with shell configuration when the external env file is absent", () => {
    const directory = createTempDirectory()
    const dockerArgumentsPath = join(directory, "docker-arguments.txt")

    writeDockerStub(directory)
    const result = runDev({
      subcommand: "docker:build",
      homeDirectory: directory,
      additionalEnv: {
        DOCKER_ARGUMENTS_PATH: dockerArgumentsPath,
        GHCR_USER: "shell-user",
      },
    })

    expect(result.status).toBe(0)
    expect(readFileSync(dockerArgumentsPath, "utf8")).toBe(
      "build\n--target\nremote\n--platform\nlinux/amd64\n-t\nghcr.io/shell-user/vault-cortex:remote\n.\n",
    )
  })

  it("runs an image build with GHCR_USER from the external env file", () => {
    const directory = createTempDirectory()
    const dockerArgumentsPath = join(directory, "docker-arguments.txt")
    const deploymentEnvDirectory = join(directory, ".config", "vault-cortex")
    mkdirSync(deploymentEnvDirectory, { recursive: true })
    writeFileSync(join(deploymentEnvDirectory, ".env"), "GHCR_USER=file-user\n")

    writeDockerStub(directory)
    const result = runDev({
      subcommand: "docker:build",
      homeDirectory: directory,
      additionalEnv: { DOCKER_ARGUMENTS_PATH: dockerArgumentsPath },
    })

    expect(result.status).toBe(0)
    expect(readFileSync(dockerArgumentsPath, "utf8")).toBe(
      "build\n--target\nremote\n--platform\nlinux/amd64\n-t\nghcr.io/file-user/vault-cortex:remote\n.\n",
    )
  })

  it("prints the usage line for an unknown subcommand before checking GHCR_USER", () => {
    const directory = createTempDirectory()

    const result = runDev({ subcommand: "docker:bild", homeDirectory: directory })

    expect(result.status).toBe(1)
    expect(result.stderr).toBe(
      "Usage: tsx scripts/dev.ts <docker:build|docker:push|docker:publish|lightsail:up>\n",
    )
  })

  it("rejects an image build when neither the external env file nor the shell sets GHCR_USER", () => {
    const directory = createTempDirectory()

    const result = runDev({ subcommand: "docker:build", homeDirectory: directory })

    expect(result.status).toBe(1)
    expect(result.stderr).toBe("✕  GHCR_USER not set. Set it in ~/.config/vault-cortex/.env\n")
  })

  it("rejects lightsail deployment when the external env file is missing", () => {
    const directory = createTempDirectory()
    const deploymentEnvPath = join(directory, ".config", "vault-cortex", ".env")

    const result = runDev({ subcommand: "lightsail:up", homeDirectory: directory })

    expect(result.status).toBe(1)
    expect(result.stderr).toBe(
      `✕ deployment environment file not found at ${deploymentEnvPath}; copy .env.example there and fill in the required values\n`,
    )
  })

  it("rejects lightsail deployment that binds port 8000 off the public address without ORIGIN_URL", () => {
    const directory = createTempDirectory()
    const deploymentEnvDirectory = join(directory, ".config", "vault-cortex")
    mkdirSync(deploymentEnvDirectory, { recursive: true })
    writeFileSync(
      join(deploymentEnvDirectory, ".env"),
      "GHCR_USER=file-user\nPUBLIC_URL=https://mcp.example.com\nBIND_ADDRESS=127.0.0.1\n",
    )

    const result = runDev({ subcommand: "lightsail:up", homeDirectory: directory })

    expect(result.status).toBe(1)
    expect(result.stderr).toBe(
      "✕  BIND_ADDRESS=127.0.0.1 takes port 8000 off the instance's public address, but ORIGIN_URL is empty, so API Gateway would call that address. Set ORIGIN_URL, or remove BIND_ADDRESS from ~/.config/vault-cortex/.env\n",
    )
  })

  it("rejects lightsail deployment on the env file's BIND_ADDRESS even when the shell sets 0.0.0.0", () => {
    const directory = createTempDirectory()
    const deploymentEnvDirectory = join(directory, ".config", "vault-cortex")
    mkdirSync(deploymentEnvDirectory, { recursive: true })
    writeFileSync(
      join(deploymentEnvDirectory, ".env"),
      "GHCR_USER=file-user\nPULUMI_STACK=teststage\nPUBLIC_URL=https://mcp.example.com\nBIND_ADDRESS=127.0.0.1\n",
    )
    // If the bind check read the shell's value, the deployment would pass it
    // and stop at this stubbed instance address lookup instead.
    writeCommandStub({ directory, name: "aws", script: "echo None\n" })

    const result = runDev({
      subcommand: "lightsail:up",
      homeDirectory: directory,
      additionalEnv: { BIND_ADDRESS: "0.0.0.0" },
    })

    expect(result.status).toBe(1)
    expect(result.stderr).toBe(
      "✕  BIND_ADDRESS=127.0.0.1 takes port 8000 off the instance's public address, but ORIGIN_URL is empty, so API Gateway would call that address. Set ORIGIN_URL, or remove BIND_ADDRESS from ~/.config/vault-cortex/.env\n",
    )
  })

  it.each([
    {
      label: "a loopback BIND_ADDRESS when ORIGIN_URL is set",
      bindLines: "BIND_ADDRESS=127.0.0.1\nORIGIN_URL=https://origin.example.com\n",
    },
    {
      label: "BIND_ADDRESS=0.0.0.0 without ORIGIN_URL",
      bindLines: "BIND_ADDRESS=0.0.0.0\n",
    },
  ])("lets lightsail deployment past the bind check with $label", ({ bindLines }) => {
    const directory = createTempDirectory()
    const deploymentEnvDirectory = join(directory, ".config", "vault-cortex")
    mkdirSync(deploymentEnvDirectory, { recursive: true })
    writeFileSync(
      join(deploymentEnvDirectory, ".env"),
      `GHCR_USER=file-user\nPULUMI_STACK=teststage\nPUBLIC_URL=https://mcp.example.com\n${bindLines}`,
    )
    // The instance address lookup runs after the bind check, so its failure
    // shows the check let the deployment through; "None" stops it before ssh.
    writeCommandStub({ directory, name: "aws", script: "echo None\n" })

    const result = runDev({
      subcommand: "lightsail:up",
      homeDirectory: directory,
    })

    expect(result.status).toBe(1)
    expect(result.stderr).toBe("✕  Could not resolve vault-cortex-ip-teststage from AWS.\n")
  })

  it("rejects lightsail deployment when the external env file is unreadable", () => {
    const directory = createTempDirectory()
    const deploymentEnvPath = join(directory, ".config", "vault-cortex", ".env")
    mkdirSync(deploymentEnvPath, { recursive: true })

    const result = runDev({ subcommand: "lightsail:up", homeDirectory: directory })

    expect(result.status).toBe(1)
    expect(result.stderr).toBe(
      `✕ could not read the deployment environment file at ${deploymentEnvPath}\n`,
    )
  })

  it.each([
    {
      label: "us-east-1 when AWS_REGION is unset",
      fileRegionLine: "",
      expectedRegion: "us-east-1",
    },
    {
      label: "AWS_REGION from the external env file",
      fileRegionLine: "AWS_REGION=eu-west-2\n",
      expectedRegion: "eu-west-2",
    },
  ])("looks up the instance address in $label", ({ fileRegionLine, expectedRegion }) => {
    const directory = createTempDirectory()
    const awsRegionPath = join(directory, "aws-region.txt")
    const deploymentEnvDirectory = join(directory, ".config", "vault-cortex")
    mkdirSync(deploymentEnvDirectory, { recursive: true })
    writeFileSync(
      join(deploymentEnvDirectory, ".env"),
      `GHCR_USER=file-user\nPULUMI_STACK=teststage\nPUBLIC_URL=https://mcp.example.com\n${fileRegionLine}`,
    )
    // An empty lookup result ("None") stops the helper before it runs ssh.
    const awsPath = join(directory, "aws")
    writeFileSync(awsPath, '#!/bin/sh\nprintf "%s" "$AWS_REGION" > "$AWS_REGION_PATH"\necho None\n')
    chmodSync(awsPath, 0o755)

    const result = runDev({
      subcommand: "lightsail:up",
      homeDirectory: directory,
      additionalEnv: { AWS_REGION_PATH: awsRegionPath },
    })

    expect(result.status).toBe(1)
    expect(result.stderr).toBe("✕  Could not resolve vault-cortex-ip-teststage from AWS.\n")
    expect(readFileSync(awsRegionPath, "utf8")).toBe(expectedRegion)
  })

  it("removes the temporary .env copy when copying it to the instance fails", () => {
    const directory = createTempDirectory()
    const tempDirectory = join(directory, "tmp")
    mkdirSync(tempDirectory)
    const scpArgumentsPath = join(directory, "scp-arguments.txt")
    const sshKeyPath = join(directory, "deploy-key")
    writeFileSync(sshKeyPath, "fake-key\n")
    const deploymentEnvDirectory = join(directory, ".config", "vault-cortex")
    mkdirSync(deploymentEnvDirectory, { recursive: true })
    writeFileSync(
      join(deploymentEnvDirectory, ".env"),
      "GHCR_USER=file-user\nPUBLIC_URL=https://mcp.example.com\n" +
        `LIGHTSAIL_SSH_HOST=instance.example\nLIGHTSAIL_SSH_KEY=${sshKeyPath}\n`,
    )
    const sshPath = join(directory, "ssh")
    writeFileSync(sshPath, "#!/bin/sh\nexit 0\n")
    chmodSync(sshPath, 0o755)
    // Records each copy's arguments and fails only the .env copy.
    const scpPath = join(directory, "scp")
    writeFileSync(
      scpPath,
      '#!/bin/sh\nprintf "%s\\n" "$@" >> "$SCP_ARGUMENTS_PATH"\n' +
        'case "$*" in *:/opt/vault-cortex/.env) exit 1 ;; esac\nexit 0\n',
    )
    chmodSync(scpPath, 0o755)

    const result = runDev({
      subcommand: "lightsail:up",
      homeDirectory: directory,
      additionalEnv: { SCP_ARGUMENTS_PATH: scpArgumentsPath, TMPDIR: tempDirectory },
    })

    expect(result.status).toBe(1)
    expect(result.stderr).toBe("✕ scp .env (with the resolved PUBLIC_URL) to the instance failed\n")
    const envCopyPath = readFileSync(scpArgumentsPath, "utf8")
      .split("\n")
      .find((argument) => argument.startsWith(join(tempDirectory, "vault-cortex-env-")))
    expect(envCopyPath).toMatch(/\/vault-cortex-env-[^/]+\/\.env$/)
    // tsx keeps its own cache in TMPDIR, so only the helper's directories count.
    const isEnvCopyDirectory = (entry: string): boolean => entry.startsWith("vault-cortex-env-")
    expect(readdirSync(tempDirectory).filter(isEnvCopyDirectory)).toEqual([])
  })

  it("ships the settings file with the resolved PUBLIC_URL and without the deploy's own settings", () => {
    const directory = createTempDirectory()
    const shippedEnvPath = join(directory, "shipped.env")
    const sshKeyPath = join(directory, "deploy-key")
    writeFileSync(sshKeyPath, "fake-key\n")
    const deploymentEnvDirectory = join(directory, ".config", "vault-cortex")
    mkdirSync(deploymentEnvDirectory, { recursive: true })
    writeFileSync(
      join(deploymentEnvDirectory, ".env"),
      "GHCR_USER=file-user\nPULUMI_STACK=teststage\nPULUMI_BACKEND_URL=s3://example-state-bucket\n" +
        "PULUMI_CONFIG_PASSPHRASE=fake-passphrase\nCUSTOM_DOMAIN=mcp.example.com\n" +
        "ORIGIN_ACCESS_CLIENT_ID=fake-client-id\nORIGIN_ACCESS_CLIENT_SECRET=fake-client-secret\n" +
        `LIGHTSAIL_SSH_HOST=instance.example\nLIGHTSAIL_SSH_KEY=${sshKeyPath}\n`,
    )
    writeCommandStub({ directory, name: "ssh", script: "exit 0\n" })
    // The copied file is scp's second-to-last argument.
    writeCommandStub({
      directory,
      name: "scp",
      script:
        'case "$*" in *:/opt/vault-cortex/.env) shift $(($# - 2)); cp "$1" "$SHIPPED_ENV_PATH" ;; esac\n',
    })

    const result = runDev({
      subcommand: "lightsail:up",
      homeDirectory: directory,
      additionalEnv: { SHIPPED_ENV_PATH: shippedEnvPath },
    })

    expect(result.status).toBe(0)
    expect(readFileSync(shippedEnvPath, "utf8")).toBe(
      "GHCR_USER=file-user\nCUSTOM_DOMAIN=mcp.example.com\n" +
        `LIGHTSAIL_SSH_HOST=instance.example\nLIGHTSAIL_SSH_KEY=${sshKeyPath}\n` +
        "PUBLIC_URL=https://mcp.example.com\n",
    )
  })

  it("stops naming PULUMI_STACK when a lookup needs the stage and it is unset", () => {
    const directory = createTempDirectory()
    const deploymentEnvDirectory = join(directory, ".config", "vault-cortex")
    mkdirSync(deploymentEnvDirectory, { recursive: true })
    writeFileSync(join(deploymentEnvDirectory, ".env"), "GHCR_USER=file-user\n")

    const result = runDev({ subcommand: "lightsail:up", homeDirectory: directory })

    expect(result.status).toBe(1)
    expect(result.stderr).toBe("✕  PULUMI_STACK not set. Set it in ~/.config/vault-cortex/.env\n")
  })

  it("stops before touching the instance when the API Gateway lookup fails", () => {
    const directory = createTempDirectory()
    const sshCallsPath = join(directory, "ssh-calls.txt")
    const deploymentEnvDirectory = join(directory, ".config", "vault-cortex")
    mkdirSync(deploymentEnvDirectory, { recursive: true })
    // Without PUBLIC_URL or CUSTOM_DOMAIN, lightsail:up asks API Gateway for the URL.
    writeFileSync(
      join(deploymentEnvDirectory, ".env"),
      "GHCR_USER=file-user\nPULUMI_STACK=teststage\n",
    )
    writeCommandStub({ directory, name: "aws", script: "exit 1\n" })
    writeCommandStub({ directory, name: "ssh", script: 'echo called >> "$SSH_CALLS_PATH"\n' })

    const result = runDev({
      subcommand: "lightsail:up",
      homeDirectory: directory,
      additionalEnv: { SSH_CALLS_PATH: sshCallsPath },
    })

    expect(result.status).toBe(1)
    expect(result.stderr).toBe(
      `✕  Command failed: aws apigatewayv2 get-apis --query "sort_by(Items[?starts_with(Name, 'vault-cortex-teststage-VaultCortexApi')], &CreatedDate)[-1].ApiEndpoint" --output text\n`,
    )
    expect(existsSync(sshCallsPath)).toBe(false)
  })

  it("stops before copying files when logging the instance in to GHCR fails", () => {
    const directory = createTempDirectory()
    const loginInputPath = join(directory, "docker-login-input.txt")
    const scpCallsPath = join(directory, "scp-calls.txt")
    const sshKeyPath = join(directory, "deploy-key")
    writeFileSync(sshKeyPath, "fake-key\n")
    const deploymentEnvDirectory = join(directory, ".config", "vault-cortex")
    mkdirSync(deploymentEnvDirectory, { recursive: true })
    writeFileSync(
      join(deploymentEnvDirectory, ".env"),
      "GHCR_USER=file-user\nGHCR_TOKEN=fake-ghcr-token\nPUBLIC_URL=https://mcp.example.com\n" +
        `LIGHTSAIL_SSH_HOST=instance.example\nLIGHTSAIL_SSH_KEY=${sshKeyPath}\n`,
    )
    // Records what the login reads on stdin, then fails only the login.
    writeCommandStub({
      directory,
      name: "ssh",
      script: 'case "$*" in *"docker login"*) cat > "$LOGIN_INPUT_PATH"; exit 1 ;; esac\nexit 0\n',
    })
    writeCommandStub({ directory, name: "scp", script: 'echo called >> "$SCP_CALLS_PATH"\n' })

    const result = runDev({
      subcommand: "lightsail:up",
      homeDirectory: directory,
      additionalEnv: { LOGIN_INPUT_PATH: loginInputPath, SCP_CALLS_PATH: scpCallsPath },
    })

    expect(result.status).toBe(1)
    expect(result.stderr).toBe("✕ docker login ghcr.io failed on the instance\n")
    expect(readFileSync(loginInputPath, "utf8")).toBe("fake-ghcr-token")
    expect(existsSync(scpCallsPath)).toBe(false)
  })
})
