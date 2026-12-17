import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseEnv } from "node:util"
import { describe, it, expect, onTestFinished, vi } from "vitest"
import { parse as parseYaml } from "yaml"
import {
  envContentWithPublicUrl,
  gatewayApiEndpointQuery,
  gatewayWouldCallClosedPort,
  removeDeployOnlySettings,
  resolvePublicUrl,
} from "../instance-env.js"

describe("resolvePublicUrl", () => {
  it("returns an explicit PUBLIC_URL without querying the gateway", () => {
    const queryGatewayUrl = vi.fn()

    const resolved = resolvePublicUrl({
      publicUrl: "https://pinned.example.com",
      customDomain: "mcp.example.com",
      queryGatewayUrl,
    })

    expect(resolved).toEqual({
      url: "https://pinned.example.com",
      source: "PUBLIC_URL",
    })
    expect(queryGatewayUrl).toHaveBeenCalledTimes(0)
  })

  it("derives https://<CUSTOM_DOMAIN> when PUBLIC_URL is unset", () => {
    const queryGatewayUrl = vi.fn()

    const resolved = resolvePublicUrl({
      publicUrl: undefined,
      customDomain: "mcp.example.com",
      queryGatewayUrl,
    })

    expect(resolved).toEqual({
      url: "https://mcp.example.com",
      source: "CUSTOM_DOMAIN",
    })
    expect(queryGatewayUrl).toHaveBeenCalledTimes(0)
  })

  it("treats an empty PUBLIC_URL as unset and falls through to CUSTOM_DOMAIN", () => {
    const resolved = resolvePublicUrl({
      publicUrl: "",
      customDomain: "mcp.example.com",
      queryGatewayUrl: vi.fn(),
    })

    expect(resolved).toEqual({
      url: "https://mcp.example.com",
      source: "CUSTOM_DOMAIN",
    })
  })

  it("queries the gateway when neither PUBLIC_URL nor CUSTOM_DOMAIN is set", () => {
    const queryGatewayUrl = vi
      .fn()
      .mockReturnValue("https://abc123.execute-api.us-east-1.amazonaws.com")

    const resolved = resolvePublicUrl({
      publicUrl: undefined,
      customDomain: undefined,
      queryGatewayUrl,
    })

    expect(resolved).toEqual({
      url: "https://abc123.execute-api.us-east-1.amazonaws.com",
      source: "API Gateway",
    })
    expect(queryGatewayUrl).toHaveBeenCalledTimes(1)
  })

  it("treats an empty CUSTOM_DOMAIN as unset and falls through to the gateway", () => {
    const queryGatewayUrl = vi
      .fn()
      .mockReturnValue("https://abc123.execute-api.us-east-1.amazonaws.com")

    const resolved = resolvePublicUrl({
      publicUrl: undefined,
      customDomain: "",
      queryGatewayUrl,
    })

    expect(resolved).toEqual({
      url: "https://abc123.execute-api.us-east-1.amazonaws.com",
      source: "API Gateway",
    })
    expect(queryGatewayUrl).toHaveBeenCalledTimes(1)
  })

  it("throws when the gateway query returns the aws CLI's literal None", () => {
    const queryGatewayUrl = vi.fn().mockReturnValue("None")

    expect(() => {
      resolvePublicUrl({
        publicUrl: undefined,
        customDomain: undefined,
        queryGatewayUrl,
      })
    }).toThrow(
      // Anchored: toThrow(string) substring-matches; the message is a
      // hardcoded literal and must match exactly.
      /^could not resolve the public URL from PUBLIC_URL, CUSTOM_DOMAIN, or the API Gateway$/,
    )
  })

  it("throws when the gateway query returns an empty string", () => {
    const queryGatewayUrl = vi.fn().mockReturnValue("")

    expect(() => {
      resolvePublicUrl({
        publicUrl: undefined,
        customDomain: undefined,
        queryGatewayUrl,
      })
    }).toThrow(
      /^could not resolve the public URL from PUBLIC_URL, CUSTOM_DOMAIN, or the API Gateway$/,
    )
  })
})

describe("envContentWithPublicUrl", () => {
  it("replaces an existing PUBLIC_URL line in place", () => {
    const envFileContent =
      "MCP_AUTH_TOKEN=fake-token\nPUBLIC_URL=https://old.example.com\nVAULT_NAME=My Vault\n"

    const rewritten = envContentWithPublicUrl({
      envFileContent,
      publicUrl: "https://new.example.com",
    })

    expect(rewritten).toBe(
      "MCP_AUTH_TOKEN=fake-token\nPUBLIC_URL=https://new.example.com\nVAULT_NAME=My Vault\n",
    )
  })

  it("fills in an empty PUBLIC_URL= line", () => {
    const envFileContent = "MCP_AUTH_TOKEN=fake-token\nPUBLIC_URL=\n"

    const rewritten = envContentWithPublicUrl({
      envFileContent,
      publicUrl: "https://mcp.example.com",
    })

    expect(rewritten).toBe("MCP_AUTH_TOKEN=fake-token\nPUBLIC_URL=https://mcp.example.com\n")
  })

  it("appends when no PUBLIC_URL line exists", () => {
    const envFileContent = "MCP_AUTH_TOKEN=fake-token\n"

    const rewritten = envContentWithPublicUrl({
      envFileContent,
      publicUrl: "https://mcp.example.com",
    })

    expect(rewritten).toBe("MCP_AUTH_TOKEN=fake-token\nPUBLIC_URL=https://mcp.example.com\n")
  })

  it("appends on its own line when the content lacks a trailing newline", () => {
    const envFileContent = "MCP_AUTH_TOKEN=fake-token"

    const rewritten = envContentWithPublicUrl({
      envFileContent,
      publicUrl: "https://mcp.example.com",
    })

    expect(rewritten).toBe("MCP_AUTH_TOKEN=fake-token\nPUBLIC_URL=https://mcp.example.com\n")
  })

  it("leaves a commented # PUBLIC_URL line alone and appends the real one", () => {
    const envFileContent = "# PUBLIC_URL=https://commented.example.com\n"

    const rewritten = envContentWithPublicUrl({
      envFileContent,
      publicUrl: "https://mcp.example.com",
    })

    expect(rewritten).toBe(
      "# PUBLIC_URL=https://commented.example.com\nPUBLIC_URL=https://mcp.example.com\n",
    )
  })

  it("appends to empty content without a leading blank line", () => {
    const rewritten = envContentWithPublicUrl({
      envFileContent: "",
      publicUrl: "https://mcp.example.com",
    })

    expect(rewritten).toBe("PUBLIC_URL=https://mcp.example.com\n")
  })

  it("appends with CRLF endings when the file uses CRLF", () => {
    const envFileContent = "MCP_AUTH_TOKEN=fake-token\r\n"

    const rewritten = envContentWithPublicUrl({
      envFileContent,
      publicUrl: "https://mcp.example.com",
    })

    expect(rewritten).toBe("MCP_AUTH_TOKEN=fake-token\r\nPUBLIC_URL=https://mcp.example.com\r\n")
  })

  it("keeps CRLF line endings intact when replacing", () => {
    const envFileContent = "MCP_AUTH_TOKEN=fake-token\r\nPUBLIC_URL=https://old.example.com\r\n"

    const rewritten = envContentWithPublicUrl({
      envFileContent,
      publicUrl: "https://new.example.com",
    })

    expect(rewritten).toBe("MCP_AUTH_TOKEN=fake-token\r\nPUBLIC_URL=https://new.example.com\r\n")
  })
})

describe("gatewayApiEndpointQuery", () => {
  // The workflows embed the query with the ${PULUMI_STACK} shell variable where
  // dev.ts interpolates the stage — substituting that literal reproduces the
  // exact string each workflow must carry. toContain is deliberate: the
  // workflow file is the haystack; only the embedded query is under test.
  it.each([
    { label: "deploy.yml", workflowFile: "deploy.yml" },
    { label: "test_deploy.yml", workflowFile: "test_deploy.yml" },
  ])(
    "matches the query $label embeds, so CI and laptop deploys resolve the same gateway",
    ({ workflowFile }) => {
      const workflowContent = readFileSync(
        new URL(`../../.github/workflows/${workflowFile}`, import.meta.url),
        "utf8",
      )

      expect(workflowContent).toContain(gatewayApiEndpointQuery("${PULUMI_STACK}"))
    },
  )
})

describe("gatewayWouldCallClosedPort", () => {
  it.each([
    { label: "BIND_ADDRESS unset", bindAddress: undefined, originUrl: undefined },
    { label: "an empty BIND_ADDRESS (an unset CI Variable)", bindAddress: "", originUrl: "" },
    {
      label: "BIND_ADDRESS=0.0.0.0 without ORIGIN_URL",
      bindAddress: "0.0.0.0",
      originUrl: undefined,
    },
    {
      label: "a loopback BIND_ADDRESS when ORIGIN_URL is set",
      bindAddress: "127.0.0.1",
      originUrl: "https://origin.example.com",
    },
    {
      label: "the instance's private address without ORIGIN_URL",
      bindAddress: "172.26.15.111",
      originUrl: undefined,
    },
    // Not refused because the check covers loopback alone, not because the
    // gateway's path is known to stay open.
    {
      label: "every IPv6 address (::) without ORIGIN_URL",
      bindAddress: "::",
      originUrl: undefined,
    },
  ])("does not refuse $label", ({ bindAddress, originUrl }) => {
    expect(gatewayWouldCallClosedPort({ bindAddress, originUrl })).toBe(false)
  })

  it.each([
    { label: "127.0.0.1 with ORIGIN_URL unset", bindAddress: "127.0.0.1", originUrl: undefined },
    {
      label: "127.0.0.1 with an empty ORIGIN_URL (an unset CI secret)",
      bindAddress: "127.0.0.1",
      originUrl: "",
    },
    { label: "another 127.0.0.0/8 address", bindAddress: "127.0.0.2", originUrl: undefined },
    { label: "the IPv6 loopback ::1", bindAddress: "::1", originUrl: undefined },
    {
      label: "the IPv6 loopback in the bracketed form Docker publishes on, [::1]",
      bindAddress: "[::1]",
      originUrl: undefined,
    },
  ])("refuses $label", ({ bindAddress, originUrl }) => {
    expect(gatewayWouldCallClosedPort({ bindAddress, originUrl })).toBe(true)
  })
})

describe("removeDeployOnlySettings", () => {
  it("drops the Pulumi settings and the service token, and keeps every other line as it is", () => {
    const envFileContent = [
      "# PULUMI_STACK names the stage",
      "MCP_AUTH_TOKEN=fake-token",
      "PULUMI_STACK=teststage",
      "PULUMI_BACKEND_URL=s3://example-state-bucket",
      "PULUMI_CONFIG_PASSPHRASE=fake-passphrase",
      "",
      "ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED=true",
      "ORIGIN_ACCESS_CLIENT_ID=fake-client-id",
      "ORIGIN_ACCESS_CLIENT_SECRET=fake-client-secret",
      "VAULT_NAME=My Vault",
      "",
    ].join("\n")

    expect(removeDeployOnlySettings(envFileContent)).toBe(
      [
        "# PULUMI_STACK names the stage",
        "MCP_AUTH_TOKEN=fake-token",
        "",
        "ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED=true",
        "VAULT_NAME=My Vault",
        "",
      ].join("\n"),
    )
  })

  // parseEnv reads each of these as a setting, so each would otherwise carry
  // its secret to the instance.
  it.each([
    { label: "an export prefix", line: "export PULUMI_CONFIG_PASSPHRASE=fake" },
    { label: "leading spaces", line: "  PULUMI_CONFIG_PASSPHRASE=fake" },
    { label: "spaces around the equals sign", line: "PULUMI_CONFIG_PASSPHRASE = fake" },
    { label: "a Windows line ending", line: "PULUMI_CONFIG_PASSPHRASE=fake\r" },
  ])("drops a line with $label", ({ line }) => {
    expect(parseEnv(line).PULUMI_CONFIG_PASSPHRASE).toBe("fake")
    expect(removeDeployOnlySettings(`${line}\nVAULT_NAME=My Vault\n`)).toBe("VAULT_NAME=My Vault\n")
  })

  // An old value left in the file as a comment is still a secret.
  it.each([
    { label: "a hash", line: "#PULUMI_CONFIG_PASSPHRASE=old-fake" },
    { label: "a hash and a space", line: "  # PULUMI_CONFIG_PASSPHRASE=old-fake" },
  ])("drops a setting commented out with $label", ({ line }) => {
    expect(removeDeployOnlySettings(`${line}\nVAULT_NAME=My Vault\n`)).toBe("VAULT_NAME=My Vault\n")
  })
})

type WorkflowStep = { name?: string; env?: Record<string, string>; run?: string }
type DeployJob = { env: Record<string, string>; steps: WorkflowStep[] }

const readDeployJob = (workflowFile: string): DeployJob => {
  const workflow: { jobs: { deploy: DeployJob } } = parseYaml(
    readFileSync(new URL(`../../.github/workflows/${workflowFile}`, import.meta.url), "utf8"),
  )
  return workflow.jobs.deploy
}

const findDeployStep = ({
  workflowFile,
  stepName,
}: {
  workflowFile: string
  stepName: string
}): WorkflowStep => {
  const step = readDeployJob(workflowFile).steps.find((candidate) => candidate.name === stepName)

  if (!step) {
    throw new Error(`${workflowFile} has no "${stepName}" step`)
  }
  return step
}

describe("deploy workflows", () => {
  // Most of these settings do not stop a deploy that leaves them out. It opens
  // the ports to every address, reopens the default hostname, lets clients in
  // without a certificate, or accepts a closed public port.
  it.each([
    {
      label: "deploy.yml",
      workflowFile: "deploy.yml",
      expectedRun: "npm run pulumi -- up --yes --non-interactive --suppress-outputs",
    },
    {
      label: "test_deploy.yml",
      workflowFile: "test_deploy.yml",
      expectedRun:
        "bash .github/scripts/check-adoption.sh\nnpm run pulumi -- up --yes --non-interactive --suppress-outputs\n",
    },
  ])("$label passes every deploy setting to Pulumi", ({ workflowFile, expectedRun }) => {
    const { env, run } = findDeployStep({ workflowFile, stepName: "Pulumi deploy" })

    expect(run).toBe(expectedRun)
    expect(env).toEqual({
      PULUMI_BACKEND_URL: "${{ secrets.PULUMI_BACKEND_URL }}",
      PULUMI_CONFIG_PASSPHRASE: "${{ secrets.PULUMI_CONFIG_PASSPHRASE }}",
      MCP_AUTH_TOKEN: "${{ secrets.MCP_AUTH_TOKEN }}",
      SSH_PUBKEY: "${{ secrets.SSH_PUBKEY }}",
      SSH_CIDRS: "${{ secrets.SSH_CIDRS }}",
      ORIGIN_URL: "${{ secrets.ORIGIN_URL }}",
      MCP_PORT_CIDRS: "${{ secrets.MCP_PORT_CIDRS }}",
      ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED: "${{ vars.ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED }}",
      ORIGIN_ACCESS_CLIENT_ID: "${{ secrets.ORIGIN_ACCESS_CLIENT_ID }}",
      ORIGIN_ACCESS_CLIENT_SECRET: "${{ secrets.ORIGIN_ACCESS_CLIENT_SECRET }}",
      CUSTOM_DOMAIN: "${{ secrets.CUSTOM_DOMAIN }}",
      CUSTOM_DOMAIN_CERT_ARN: "${{ secrets.CUSTOM_DOMAIN_CERT_ARN }}",
      CUSTOM_DOMAIN_TRUSTSTORE_URI: "${{ secrets.CUSTOM_DOMAIN_TRUSTSTORE_URI }}",
      DISABLE_EXECUTE_API_ENDPOINT: "${{ vars.DISABLE_EXECUTE_API_ENDPOINT }}",
      PUBLIC_URL: "${{ secrets.PUBLIC_URL }}",
      BIND_ADDRESS: "${{ vars.BIND_ADDRESS }}",
    })
  })

  // The wrapper takes both from the job. Without a region it deploys to
  // us-east-1, where a stage in another region has no resources.
  it.each(["deploy.yml", "test_deploy.yml"])(
    "%s gives every step the stage and the region",
    (workflowFile) => {
      const { PULUMI_STACK, AWS_REGION } = readDeployJob(workflowFile).env

      expect({ PULUMI_STACK, AWS_REGION }).toEqual({
        PULUMI_STACK: "${{ secrets.PULUMI_STACK }}",
        AWS_REGION: "${{ secrets.AWS_REGION || 'us-east-1' }}",
      })
    },
  )

  // The same order as resolvePublicUrl above. With another one, the authorizer
  // refuses every token the server mints.
  describe.each(["deploy.yml", "test_deploy.yml"])("%s resolves the public URL", (workflowFile) => {
    it.each([
      {
        label: "from PUBLIC_URL over the custom domain",
        settings: {
          PUBLIC_URL: "https://pinned.example.com",
          CUSTOM_DOMAIN: "mcp.example.com",
        },
        expectedUrl: "https://pinned.example.com",
      },
      {
        label: "from the custom domain when PUBLIC_URL is empty",
        settings: { PUBLIC_URL: "", CUSTOM_DOMAIN: "mcp.example.com" },
        expectedUrl: "https://mcp.example.com",
      },
      {
        label: "from the gateway when both are empty",
        settings: { PUBLIC_URL: "", CUSTOM_DOMAIN: "" },
        expectedUrl: "https://gateway.example.com",
      },
    ])("$label", ({ settings, expectedUrl }) => {
      const { run } = findDeployStep({ workflowFile, stepName: "Resolve public URL" })

      if (!run) throw new Error(`${workflowFile}'s step runs nothing`)
      const directory = mkdtempSync(join(tmpdir(), "vault-cortex-public-url-step-"))
      onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
      writeFileSync(join(directory, "aws"), "#!/bin/sh\necho https://gateway.example.com\n", {
        mode: 0o755,
      })
      const outputPath = join(directory, "github-output")

      // The flags Actions runs a bash step with.
      const step = spawnSync("bash", ["-e", "-c", run], {
        encoding: "utf8",
        env: {
          ...settings,
          PATH: `${directory}:${process.env.PATH}`,
          PULUMI_STACK: "teststage",
          GITHUB_OUTPUT: outputPath,
        },
      })

      expect(step.status).toBe(0)
      expect(readFileSync(outputPath, "utf8")).toBe(`url=${expectedUrl}\n`)
    })
  })

  // The compose file reads the setting from the instance .env; a release that
  // never writes it leaves the server on the gateway's address behind the lock.
  it("writes TRUST_CDN_CLIENT_IP_HEADER to the instance .env from its repo Variable", () => {
    const writeEnvStep = findDeployStep({
      workflowFile: "deploy.yml",
      stepName: "Write Lightsail .env from secrets",
    })

    expect(writeEnvStep.env?.TRUST_CDN_CLIENT_IP_HEADER).toBe(
      "${{ vars.TRUST_CDN_CLIENT_IP_HEADER }}",
    )
    expect(writeEnvStep.run?.split("\n")).toContain(
      'if [ -n "$TRUST_CDN_CLIENT_IP_HEADER" ]; then echo "TRUST_CDN_CLIENT_IP_HEADER=$TRUST_CDN_CLIENT_IP_HEADER" >> "$RUNNER_TEMP/lightsail.env"; fi',
    )
  })

  // Each workflow writes the instance .env itself, so a setting added to only
  // one of them reaches only test deploys or only releases.
  it("write the same instance .env, apart from test_deploy.yml's image tag", () => {
    const stepName = "Write Lightsail .env from secrets"
    const releaseStep = findDeployStep({ workflowFile: "deploy.yml", stepName })
    const testStep = findDeployStep({ workflowFile: "test_deploy.yml", stepName })

    expect(testStep.env).toEqual(releaseStep.env)
    expect(testStep.run?.replace("VAULT_CORTEX_TAG=test\n", "")).toBe(releaseStep.run)
  })

  // The parity test above passes when both workflows drop the same line, so
  // the bind is pinned on its own: without it the instance publishes port
  // 8000 on every address again.
  it("write BIND_ADDRESS into the instance .env when the repo Variable is set", () => {
    const releaseStep = findDeployStep({
      workflowFile: "deploy.yml",
      stepName: "Write Lightsail .env from secrets",
    })
    const bindAddressLine =
      'if [ -n "$BIND_ADDRESS" ]; then echo "BIND_ADDRESS=$BIND_ADDRESS" >> "$RUNNER_TEMP/lightsail.env"; fi'

    expect(releaseStep.env?.BIND_ADDRESS).toBe("${{ vars.BIND_ADDRESS }}")
    expect(releaseStep.run?.split("\n")).toContain(bindAddressLine)
  })
})
