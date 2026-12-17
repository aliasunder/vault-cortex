import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"

import { loadDeploymentEnv } from "../deployment-env.js"

const createTempDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "vault-cortex-deployment-env-"))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

const writeEnvFile = (content: string): string => {
  const directory = createTempDirectory()
  const envFilePath = join(directory, ".env")
  writeFileSync(envFilePath, content)
  return envFilePath
}

describe("loadDeploymentEnv", () => {
  it("parses dotenv quoting, comments, and empty values", () => {
    const envFilePath = writeEnvFile(
      [
        "PLAIN=value",
        "SINGLE_QUOTED='two words'",
        'DOUBLE_QUOTED="three words"',
        "EMPTY=",
        "COMMENTED=value # explanation",
      ].join("\n"),
    )

    const env = loadDeploymentEnv({ envFilePath, parentEnv: {} })

    expect(env).toEqual({
      AWS_REGION: "us-east-1",
      COMMENTED: "value",
      DOUBLE_QUOTED: "three words",
      EMPTY: "",
      PLAIN: "value",
      SINGLE_QUOTED: "two words",
    })
  })

  it("uses the last file value for duplicate keys", () => {
    const envFilePath = writeEnvFile("MODE=first\nMODE=second\n")

    const env = loadDeploymentEnv({ envFilePath, parentEnv: {} })

    expect(env).toEqual({ AWS_REGION: "us-east-1", MODE: "second" })
  })

  it("lets the invoking environment override file values, including an empty string", () => {
    const envFilePath = writeEnvFile(
      "MODE=file\nFILE_ONLY=kept\nORIGIN_URL=https://tunnel.example.com\nMCP_PORT_CIDRS=none\n",
    )

    const env = loadDeploymentEnv({
      envFilePath,
      parentEnv: {
        MCP_PORT_CIDRS: "0.0.0.0/0",
        MODE: "shell",
        ORIGIN_URL: "",
        SHELL_ONLY: "kept",
      },
    })

    expect(env).toEqual({
      AWS_REGION: "us-east-1",
      FILE_ONLY: "kept",
      MCP_PORT_CIDRS: "0.0.0.0/0",
      MODE: "shell",
      ORIGIN_URL: "",
      SHELL_ONLY: "kept",
    })
  })

  it.each([
    { label: "the file", fileLine: "AWS_REGION=eu-west-2", parentEnv: {} },
    {
      label: "the invoking environment",
      fileLine: "AWS_REGION=ca-central-1",
      parentEnv: { AWS_REGION: "eu-west-2" },
    },
  ])("takes the region from $label over the us-east-1 default", ({ fileLine, parentEnv }) => {
    const envFilePath = writeEnvFile(`${fileLine}\n`)

    expect(loadDeploymentEnv({ envFilePath, parentEnv })).toEqual({ AWS_REGION: "eu-west-2" })
  })

  it("uses the invoking environment when an optional external file is missing", () => {
    const missingPath = join(createTempDirectory(), ".env")

    const env = loadDeploymentEnv({
      envFilePath: missingPath,
      parentEnv: { SHELL_ONLY: "kept" },
      requireFile: false,
    })

    expect(env).toEqual({ AWS_REGION: "us-east-1", SHELL_ONLY: "kept" })
  })

  it("merges an existing optional external file under the invoking environment", () => {
    const envFilePath = writeEnvFile("MODE=file\nFILE_ONLY=kept\n")

    const env = loadDeploymentEnv({
      envFilePath,
      parentEnv: { MODE: "shell" },
      requireFile: false,
    })

    expect(env).toEqual({ AWS_REGION: "us-east-1", FILE_ONLY: "kept", MODE: "shell" })
  })

  it("rejects a missing external file with setup guidance", () => {
    const missingPath = join(createTempDirectory(), ".env")
    const expectedError = new Error(
      `deployment environment file not found at ${missingPath}; copy .env.example there and fill in the required values`,
    )

    expect(() => loadDeploymentEnv({ envFilePath: missingPath, parentEnv: {} })).toThrowError(
      expectedError,
    )
  })

  it.each([
    { label: "a required", requireFile: true },
    { label: "an optional", requireFile: false },
  ])("stops on $label external file that is there but can't be read", ({ requireFile }) => {
    const envDirectory = createTempDirectory()

    expect(() =>
      loadDeploymentEnv({ envFilePath: envDirectory, parentEnv: {}, requireFile }),
    ).toThrowError(
      Object.assign(new Error("EISDIR: illegal operation on a directory, read"), {
        errno: -21,
        code: "EISDIR",
        syscall: "read",
      }),
    )
  })
})
