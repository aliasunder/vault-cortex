import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EnvVarError } from "env-var"
import { describe, expect, it, onTestFinished, vi } from "vitest"

import { loadDeploymentSettings } from "../settings.js"

/** What a deploy needs at the least. */
const REQUIRED_SETTINGS = {
  AWS_REGION: "eu-west-2",
  MCP_AUTH_TOKEN: "fake-server-token",
  SSH_PUBKEY: "ssh-ed25519 AAAAfake ci",
}

const createTempDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "vault-cortex-infra-settings-"))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

describe("loadDeploymentSettings", () => {
  it("takes the defaults when only the required settings are set", () => {
    expect(loadDeploymentSettings(REQUIRED_SETTINGS)).toEqual({
      awsRegion: "eu-west-2",
      serverToken: "fake-server-token",
      sshPublicKey: "ssh-ed25519 AAAAfake ci",
      sshCidrs: ["0.0.0.0/0"],
      mcpPortCidrs: ["0.0.0.0/0"],
      originUrl: undefined,
      originAccess: undefined,
      gatewayDomain: {
        domain: undefined,
        disableExecuteApiEndpoint: false,
        mutualTlsAuthentication: undefined,
        requestParameters: { "remove:header.CDN-Client-IP": "''" },
      },
      publicUrl: undefined,
    })
  })

  it("reads every setting from its own variable", () => {
    const settings = loadDeploymentSettings({
      ...REQUIRED_SETTINGS,
      SSH_CIDRS: "198.51.100.0/24, 203.0.113.7/32",
      MCP_PORT_CIDRS: "none",
      BIND_ADDRESS: "127.0.0.1",
      ORIGIN_URL: "https://origin.example.com",
      ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED: "true",
      ORIGIN_ACCESS_CLIENT_ID: "fake-client-id",
      ORIGIN_ACCESS_CLIENT_SECRET: "fake-client-secret",
      CUSTOM_DOMAIN: "mcp.example.com",
      CUSTOM_DOMAIN_CERT_ARN: "arn:aws:acm:eu-west-2:123456789012:certificate/example",
      CUSTOM_DOMAIN_TRUSTSTORE_URI: "s3://example-bucket/mcp-client-ca.pem",
      DISABLE_EXECUTE_API_ENDPOINT: "true",
      PUBLIC_URL: "https://pinned.example.com",
    })

    expect(settings).toEqual({
      awsRegion: "eu-west-2",
      serverToken: "fake-server-token",
      sshPublicKey: "ssh-ed25519 AAAAfake ci",
      sshCidrs: ["198.51.100.0/24", "203.0.113.7/32"],
      mcpPortCidrs: ["192.0.2.1/32"],
      originUrl: "https://origin.example.com",
      originAccess: { clientId: "fake-client-id", clientSecret: "fake-client-secret" },
      gatewayDomain: {
        domain: {
          name: "mcp.example.com",
          certificateArn: "arn:aws:acm:eu-west-2:123456789012:certificate/example",
        },
        disableExecuteApiEndpoint: true,
        mutualTlsAuthentication: { truststoreUri: "s3://example-bucket/mcp-client-ca.pem" },
        requestParameters: {},
      },
      publicUrl: "https://pinned.example.com",
    })
  })

  it("closes a port whose setting is written None", () => {
    const { sshCidrs } = loadDeploymentSettings({ ...REQUIRED_SETTINGS, SSH_CIDRS: "None" })

    expect(sshCidrs).toEqual(["192.0.2.1/32"])
  })

  // CI passes an unset repo secret or Variable as an empty string.
  it("takes the defaults when every optional setting is empty", () => {
    const emptySettings = {
      SSH_PUBKEY_PATH: "",
      SSH_CIDRS: "",
      MCP_PORT_CIDRS: "",
      BIND_ADDRESS: "",
      ORIGIN_URL: "",
      ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED: "",
      ORIGIN_ACCESS_CLIENT_ID: "",
      ORIGIN_ACCESS_CLIENT_SECRET: "",
      CUSTOM_DOMAIN: "",
      CUSTOM_DOMAIN_CERT_ARN: "",
      CUSTOM_DOMAIN_TRUSTSTORE_URI: "",
      DISABLE_EXECUTE_API_ENDPOINT: "",
      PUBLIC_URL: "",
    }

    expect(loadDeploymentSettings({ ...REQUIRED_SETTINGS, ...emptySettings })).toEqual(
      loadDeploymentSettings(REQUIRED_SETTINGS),
    )
  })

  it.each([
    { name: "AWS_REGION", value: undefined, reason: "it was not set" },
    { name: "AWS_REGION", value: "", reason: "its value was empty" },
    { name: "MCP_AUTH_TOKEN", value: undefined, reason: "it was not set" },
    { name: "MCP_AUTH_TOKEN", value: "", reason: "its value was empty" },
  ])("refuses a deploy without $name because $reason", ({ name, value, reason }) => {
    expect(() => loadDeploymentSettings({ ...REQUIRED_SETTINGS, [name]: value })).toThrow(
      new EnvVarError(`"${name}" is a required variable, but ${reason}`),
    )
  })

  describe("SSH public key", () => {
    it("comes from the file at SSH_PUBKEY_PATH, without its last newline", () => {
      const keyPath = join(createTempDirectory(), "deploy.pub")
      writeFileSync(keyPath, "ssh-ed25519 AAAAfile laptop\n")

      const { sshPublicKey } = loadDeploymentSettings({
        ...REQUIRED_SETTINGS,
        SSH_PUBKEY: "",
        SSH_PUBKEY_PATH: keyPath,
      })

      expect(sshPublicKey).toBe("ssh-ed25519 AAAAfile laptop")
    })

    it("comes from ~/.ssh/vault-cortex.pub when neither setting names one", () => {
      const homeDirectory = createTempDirectory()
      mkdirSync(join(homeDirectory, ".ssh"))
      writeFileSync(
        join(homeDirectory, ".ssh", "vault-cortex.pub"),
        "ssh-ed25519 AAAAhome laptop\n",
      )
      vi.stubEnv("HOME", homeDirectory)
      onTestFinished(() => {
        vi.unstubAllEnvs()
      })

      const { sshPublicKey } = loadDeploymentSettings({ ...REQUIRED_SETTINGS, SSH_PUBKEY: "" })

      expect(sshPublicKey).toBe("ssh-ed25519 AAAAhome laptop")
    })

    it("stops the deploy when its file is missing", () => {
      const missingPath = join(createTempDirectory(), "missing.pub")

      expect(() => {
        loadDeploymentSettings({
          ...REQUIRED_SETTINGS,
          SSH_PUBKEY: "",
          SSH_PUBKEY_PATH: missingPath,
        })
      }).toThrow(
        Object.assign(new Error(`ENOENT: no such file or directory, open '${missingPath}'`), {
          errno: -2,
          code: "ENOENT",
          syscall: "open",
          path: missingPath,
        }),
      )
    })
  })

  it.each([
    {
      label: "a loopback BIND_ADDRESS without ORIGIN_URL",
      settings: { BIND_ADDRESS: "127.0.0.1" },
      message:
        "BIND_ADDRESS=127.0.0.1 takes port 8000 off the instance's public address, but ORIGIN_URL is empty, so API Gateway would call that address. Set ORIGIN_URL, or first remove BIND_ADDRESS and redeploy the instance (DEPLOY.md, Port 8000 Hardening, Rollback).",
    },
    {
      label: "a custom domain without its certificate",
      settings: { CUSTOM_DOMAIN: "mcp.example.com" },
      message:
        "CUSTOM_DOMAIN requires CUSTOM_DOMAIN_CERT_ARN — the ARN of an ISSUED ACM certificate (in this API's region) covering that domain.",
    },
    {
      label: "a PUBLIC_URL that the server would refuse to start with",
      settings: { PUBLIC_URL: "https://mcp.example.com/vault" },
      message:
        "PUBLIC_URL must be a bare origin — path prefixes are not supported (e.g. https://vault.example.com)",
    },
  ])("refuses $label", ({ settings, message }) => {
    expect(() => loadDeploymentSettings({ ...REQUIRED_SETTINGS, ...settings })).toThrow(
      new Error(message),
    )
  })

  describe("DISABLE_EXECUTE_API_ENDPOINT", () => {
    const DOMAIN_SETTINGS = {
      ...REQUIRED_SETTINGS,
      CUSTOM_DOMAIN: "mcp.example.com",
      CUSTOM_DOMAIN_CERT_ARN: "arn:aws:acm:eu-west-2:123456789012:certificate/example",
    }

    it.each([
      { value: "true", closesDefaultHostname: true },
      { value: "TRUE", closesDefaultHostname: true },
      { value: "false", closesDefaultHostname: false },
    ])("reads $value as $closesDefaultHostname", ({ value, closesDefaultHostname }) => {
      const { gatewayDomain } = loadDeploymentSettings({
        ...DOMAIN_SETTINGS,
        DISABLE_EXECUTE_API_ENDPOINT: value,
      })

      expect(gatewayDomain.disableExecuteApiEndpoint).toBe(closesDefaultHostname)
    })

    // Read as off, either would leave the hostname open that the deployer meant to close.
    it.each([{ value: "1" }, { value: "yes" }])("refuses $value", ({ value }) => {
      expect(() => {
        loadDeploymentSettings({ ...DOMAIN_SETTINGS, DISABLE_EXECUTE_API_ENDPOINT: value })
      }).toThrow(new Error("DISABLE_EXECUTE_API_ENDPOINT must be true or false"))
    })
  })

  it("drops the whitespace a pasted PUBLIC_URL carries", () => {
    const { publicUrl } = loadDeploymentSettings({
      ...REQUIRED_SETTINGS,
      PUBLIC_URL: " https://mcp.example.com ",
    })

    expect(publicUrl).toBe("https://mcp.example.com")
  })

  describe("Cloudflare Access service token", () => {
    it.each([
      { name: "ORIGIN_ACCESS_CLIENT_ID", otherSetting: { ORIGIN_ACCESS_CLIENT_SECRET: "fake" } },
      { name: "ORIGIN_ACCESS_CLIENT_SECRET", otherSetting: { ORIGIN_ACCESS_CLIENT_ID: "fake" } },
    ])("is refused without $name", ({ name, otherSetting }) => {
      expect(() => {
        loadDeploymentSettings({
          ...REQUIRED_SETTINGS,
          ORIGIN_URL: "https://origin.example.com",
          ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED: "true",
          ...otherSetting,
        })
      }).toThrow(new EnvVarError(`"${name}" is a required variable, but it was not set`))
    })

    it.each([
      {
        label: "without ORIGIN_URL, so a rollback can clear that setting alone",
        settings: { ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED: "true" },
      },
      {
        label: "while its flag is off",
        settings: {
          ORIGIN_URL: "https://origin.example.com",
          ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED: "false",
        },
      },
    ])("is left out $label", ({ settings }) => {
      const { originAccess } = loadDeploymentSettings({
        ...REQUIRED_SETTINGS,
        ...settings,
        ORIGIN_ACCESS_CLIENT_ID: "fake-client-id",
        ORIGIN_ACCESS_CLIENT_SECRET: "fake-client-secret",
      })

      expect(originAccess).toBeUndefined()
    })

    it("is refused with a plain http ORIGIN_URL", () => {
      expect(() => {
        loadDeploymentSettings({
          ...REQUIRED_SETTINGS,
          ORIGIN_URL: "http://origin.example.com",
          ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED: "true",
          ORIGIN_ACCESS_CLIENT_ID: "fake-client-id",
          ORIGIN_ACCESS_CLIENT_SECRET: "fake-client-secret",
        })
      }).toThrow(
        new Error(
          "ORIGIN_URL must start with https:// while ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED=true, or the gateway sends the service token unencrypted.",
        ),
      )
    })

    it("is presented when the flag is written TRUE", () => {
      const { originAccess } = loadDeploymentSettings({
        ...REQUIRED_SETTINGS,
        ORIGIN_URL: "https://origin.example.com",
        ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED: "TRUE",
        ORIGIN_ACCESS_CLIENT_ID: "fake-client-id",
        ORIGIN_ACCESS_CLIENT_SECRET: "fake-client-secret",
      })

      expect(originAccess).toEqual({
        clientId: "fake-client-id",
        clientSecret: "fake-client-secret",
      })
    })
  })
})
