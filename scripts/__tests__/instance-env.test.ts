import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, expect, onTestFinished, vi } from "vitest"
import { parse as parseYaml } from "yaml"
import {
  closesPublicPortWithoutOrigin,
  envContentWithPublicUrl,
  gatewayApiEndpointQuery,
  resolvePublicUrl,
} from "../instance-env.js"
import { findFirstResourceLine, readSstConfigLines } from "./helpers/sst-config-lines.js"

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
      new Error(
        "could not resolve the public URL from PUBLIC_URL, CUSTOM_DOMAIN, or the API Gateway",
      ),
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
      new Error(
        "could not resolve the public URL from PUBLIC_URL, CUSTOM_DOMAIN, or the API Gateway",
      ),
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
  // The workflows embed the query with the ${SST_STAGE} shell variable where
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

      expect(workflowContent).toContain(gatewayApiEndpointQuery("${SST_STAGE}"))
    },
  )

  // sst.config.ts carries the chain in source (its gateway fallback is the
  // deployed API's own URL, so it embeds no JMESPath) — pin its three steps
  // as source fragments so an edit to the Lambda's derivation fails here
  // instead of shipping a silent PUBLIC_URL mismatch that 403s every request.
  it("matches the resolution chain sst.config.ts applies for the Lambda", () => {
    const sstConfigLines = readSstConfigLines()

    const publicUrlClause = "if (publicUrlOverride) return $output(publicUrlOverride)"
    const customDomainClause = "if (customDomain) return $output(`https://${customDomain}`)"
    const gatewayClause = "return api.url"

    expect(sstConfigLines).toContain(publicUrlClause)
    expect(sstConfigLines).toContain(customDomainClause)
    expect(sstConfigLines).toContain(gatewayClause)

    // The order is the contract: an explicit PUBLIC_URL must win over
    // CUSTOM_DOMAIN, which must win over the gateway fallback — swapped
    // clauses would pass the existence checks while inverting precedence.
    const publicUrlClausePosition = sstConfigLines.indexOf(publicUrlClause)
    const customDomainClausePosition = sstConfigLines.indexOf(customDomainClause)
    const gatewayClausePosition = sstConfigLines.indexOf(gatewayClause)
    expect(publicUrlClausePosition).toBeLessThan(customDomainClausePosition)
    expect(customDomainClausePosition).toBeLessThan(gatewayClausePosition)
  })
})

describe("closesPublicPortWithoutOrigin", () => {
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
    expect(closesPublicPortWithoutOrigin({ bindAddress, originUrl })).toBe(false)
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
  ])("refuses $label", ({ bindAddress, originUrl }) => {
    expect(closesPublicPortWithoutOrigin({ bindAddress, originUrl })).toBe(true)
  })

  // sst.config.ts cannot be imported into a test (its globals come from SST),
  // so pin its call as source: deleting the check, or calling it with the
  // wrong values, would otherwise pass every test. The check must also come
  // before the first resource, so a refusal changes nothing.
  it("is checked at the top of sst.config.ts's run(), before any resource", () => {
    const sstConfigLines = readSstConfigLines()

    const originUrlRead = 'const originUrl = env("ORIGIN_URL").asString()'
    const bindAddressRead = 'const bindAddress = env("BIND_ADDRESS").asString()'
    const checkCall = "if (closesPublicPortWithoutOrigin({ bindAddress, originUrl })) {"

    expect(sstConfigLines).toContain(originUrlRead)
    expect(sstConfigLines).toContain(bindAddressRead)
    expect(sstConfigLines).toContain(checkCall)
    expect(sstConfigLines.indexOf(bindAddressRead)).toBeLessThan(sstConfigLines.indexOf(checkCall))
    expect(sstConfigLines.indexOf(checkCall)).toBeLessThan(findFirstResourceLine(sstConfigLines))
  })
})

type WorkflowStep = { name?: string; env?: Record<string, string>; run?: string }

const findDeployStep = ({
  workflowFile,
  stepName,
}: {
  workflowFile: string
  stepName: string
}): WorkflowStep => {
  const workflow: { jobs: { deploy: { steps: WorkflowStep[] } } } = parseYaml(
    readFileSync(new URL(`../../.github/workflows/${workflowFile}`, import.meta.url), "utf8"),
  )
  const step = workflow.jobs.deploy.steps.find((candidate) => candidate.name === stepName)

  if (!step) {
    throw new Error(`${workflowFile} has no "${stepName}" step`)
  }
  return step
}

describe("deploy workflows", () => {
  // sst.config.ts refuses a closed public port only with the values the step
  // passes; without BIND_ADDRESS every bind would pass in CI.
  it.each([
    { label: "deploy.yml", workflowFile: "deploy.yml" },
    { label: "test_deploy.yml", workflowFile: "test_deploy.yml" },
  ])(
    "$label passes the BIND_ADDRESS Variable and the ORIGIN_URL secret to SST deploy",
    ({ workflowFile }) => {
      const sstDeployEnv = findDeployStep({ workflowFile, stepName: "SST deploy" }).env

      expect({
        BIND_ADDRESS: sstDeployEnv?.BIND_ADDRESS,
        ORIGIN_URL: sstDeployEnv?.ORIGIN_URL,
      }).toEqual({
        BIND_ADDRESS: "${{ vars.BIND_ADDRESS }}",
        ORIGIN_URL: "${{ secrets.ORIGIN_URL }}",
      })
    },
  )

  // A deploy without these values does not fail. It opens the ports to every
  // address, reopens the default hostname and lets clients without a
  // certificate in again.
  it.each([
    { label: "deploy.yml", workflowFile: "deploy.yml" },
    { label: "test_deploy.yml", workflowFile: "test_deploy.yml" },
  ])("$label passes the settings that restrict access to SST deploy", ({ workflowFile }) => {
    const sstDeployEnv = findDeployStep({ workflowFile, stepName: "SST deploy" }).env

    expect({
      SSH_CIDRS: sstDeployEnv?.SSH_CIDRS,
      MCP_PORT_CIDRS: sstDeployEnv?.MCP_PORT_CIDRS,
      CUSTOM_DOMAIN_TRUSTSTORE_URI: sstDeployEnv?.CUSTOM_DOMAIN_TRUSTSTORE_URI,
      DISABLE_EXECUTE_API_ENDPOINT: sstDeployEnv?.DISABLE_EXECUTE_API_ENDPOINT,
    }).toEqual({
      SSH_CIDRS: "${{ secrets.SSH_CIDRS }}",
      MCP_PORT_CIDRS: "${{ secrets.MCP_PORT_CIDRS }}",
      CUSTOM_DOMAIN_TRUSTSTORE_URI: "${{ secrets.CUSTOM_DOMAIN_TRUSTSTORE_URI }}",
      DISABLE_EXECUTE_API_ENDPOINT: "${{ vars.DISABLE_EXECUTE_API_ENDPOINT }}",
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

  // Pinned on its own too: without the line, every limited member has full
  // access and nothing says so. A Variable would show the names in the logs.
  it("write MEMBER_ACCESS into the instance .env from its repo Secret", () => {
    const releaseStep = findDeployStep({
      workflowFile: "deploy.yml",
      stepName: "Write Lightsail .env from secrets",
    })

    expect(releaseStep.env?.MEMBER_ACCESS).toBe("${{ secrets.MEMBER_ACCESS }}")
    expect(releaseStep.run?.split("\n")).toContain(
      'if [ -n "$MEMBER_ACCESS" ]; then echo "MEMBER_ACCESS=$MEMBER_ACCESS" >> "$RUNNER_TEMP/lightsail.env"; fi',
    )
  })

  /** Runs the whole step as Actions does, with one setting set, and returns the
   *  exit code, what it printed and the setting's lines in the instance .env,
   *  which a refusal never writes. */
  const runWriteStep = ({ setting, value }: { setting: string; value: string }) => {
    const releaseStep = findDeployStep({
      workflowFile: "deploy.yml",
      stepName: "Write Lightsail .env from secrets",
    })
    const runnerTemp = mkdtempSync(join(tmpdir(), "write-env-step-"))
    onTestFinished(() => rmSync(runnerTemp, { recursive: true, force: true }))
    const { status, stdout, stderr } = spawnSync("bash", ["-e", "-c", releaseStep.run ?? ""], {
      env: { PATH: process.env.PATH, RUNNER_TEMP: runnerTemp, [setting]: value },
      encoding: "utf8",
    })
    const envFilePath = join(runnerTemp, "lightsail.env")
    const envContent = existsSync(envFilePath) ? readFileSync(envFilePath, "utf8") : ""
    const settingLines = envContent.split("\n").filter((line) => line.startsWith(`${setting}=`))
    return { status, stdout, stderr, settingLines }
  }

  // One bash process for each of about 50 settings can pass Vitest's 5 seconds on
  // a busy machine.
  it("refuse every setting with one entry per line", { timeout: 30_000 }, () => {
    const { env = {} } = findDeployStep({
      workflowFile: "deploy.yml",
      stepName: "Write Lightsail .env from secrets",
    })
    const settings = Object.keys(env)
    expect(settings).toContain("MEMBER_ACCESS")

    const outcomes = settings.map((setting) => {
      return runWriteStep({ setting, value: "first entry,\nsecond entry" })
    })

    expect(outcomes).toEqual(
      settings.map((setting) => {
        return {
          status: 1,
          stdout: `::error::${setting} must be one line\n`,
          stderr: "",
          settingLines: [],
        }
      }),
    )
  })

  // The logs of a public repository are public, so the refusal prints no part of
  // the value.
  it("refuse a second line that looks like a setting, and name only the real one", () => {
    const value = "kid:first-secret\nLOG=LEVEL:second-secret\nimporter:third-secret"

    expect(runWriteStep({ setting: "MEMBER_SECRETS", value })).toEqual({
      status: 1,
      stdout: "::error::MEMBER_SECRETS must be one line\n",
      stderr: "",
      settingLines: [],
    })
  })

  it("refuse a later entry that is indented below an empty line", () => {
    const value = "kid:read-only,\n\n  importer:create-only"

    expect(runWriteStep({ setting: "MEMBER_ACCESS", value })).toEqual({
      status: 1,
      stdout: "::error::MEMBER_ACCESS must be one line\n",
      stderr: "",
      settingLines: [],
    })
  })

  // Compose reads on past the setting's line until it finds the closing quote, drops
  // a comment after it, and prints any other text after it in the public log.
  it.each([
    { label: "a single quote that never closes", value: "'my laptop" },
    { label: "a double quote that never closes", value: '"my laptop' },
    { label: "a space and a quote that never closes", value: ' "my laptop' },
    { label: "a quote alone", value: '"' },
    { label: "a quoted part and a comment", value: '"Journal" #1,Archive' },
    { label: "a quoted part, a comment and a last quote", value: '"Journal" #1,"Archive"' },
    { label: "two quoted parts", value: '"Journal","Archive"' },
  ])("refuse a value that starts with $label", ({ value }) => {
    expect(runWriteStep({ setting: "DEVICE_NAME", value })).toEqual({
      status: 1,
      stdout:
        "::error::DEVICE_NAME starts with a quote that does not close at the end of the value. Put the whole value in one pair of quotes, of the kind it does not contain\n",
      stderr: "",
      settingLines: [],
    })
  })

  // Compose reads the rest as a comment, so the second limit would be lost.
  it("refuse a # after a space outside quotes", () => {
    const value = "kid:read-only #tablet,importer:create-only"

    expect(runWriteStep({ setting: "MEMBER_ACCESS", value })).toEqual({
      status: 1,
      stdout:
        "::error::MEMBER_ACCESS holds a # after a space, which Compose reads as a comment. Delete it and the text after it, or put the whole value in quotes\n",
      stderr: "",
      settingLines: [],
    })
  })

  it.each([
    { label: "a # after a space inside quotes", value: "'Work #1,Archive'" },
    { label: "an escaped quote inside quotes", value: '"Sam\\"s notes"' },
    { label: "spaces after the closing quote", value: "'Journal'  " },
    { label: "a # with no space before it", value: "Work#1,Archive" },
    { label: "a quote inside the value", value: "Sam's notes" },
  ])("write a value with $label as it is", ({ value }) => {
    expect(runWriteStep({ setting: "PROTECTED_PATHS", value })).toEqual({
      status: 0,
      stdout: "",
      stderr: "",
      settingLines: [`PROTECTED_PATHS=${value}`],
    })
  })

  it("write a setting whose Secret ends in lines without text", () => {
    const oneLine = "kid:read-only,importer:create-only"

    expect(runWriteStep({ setting: "MEMBER_ACCESS", value: `${oneLine}\n  \n` })).toEqual({
      status: 0,
      stdout: "",
      stderr: "",
      settingLines: [`MEMBER_ACCESS=${oneLine}`],
    })
  })
})
