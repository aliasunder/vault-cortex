import { readFileSync } from "node:fs"
import { describe, it, expect } from "vitest"
import { resolveGatewayDomain } from "../gateway-domain.js"

const CERT_ARN = "arn:aws:acm:us-east-1:123456789012:certificate/example"
const TRUSTSTORE_URI = "s3://example-bucket/mcp-client-ca.pem"

describe("resolveGatewayDomain", () => {
  it.each([
    {
      label: "every setting unset",
      settings: {
        customDomain: undefined,
        customDomainCertArn: undefined,
        customDomainTruststoreUri: undefined,
        disableExecuteApiEndpointSetting: undefined,
      },
    },
    {
      label: "every setting empty, as CI passes an unset secret or Variable",
      settings: {
        customDomain: "",
        customDomainCertArn: "",
        customDomainTruststoreUri: "",
        disableExecuteApiEndpointSetting: "",
      },
    },
    {
      label: "a certificate without a custom domain",
      settings: {
        customDomain: undefined,
        customDomainCertArn: CERT_ARN,
        customDomainTruststoreUri: undefined,
        disableExecuteApiEndpointSetting: undefined,
      },
    },
  ])("keeps the default hostname only with $label", ({ settings }) => {
    expect(resolveGatewayDomain(settings)).toEqual({
      domain: undefined,
      disableExecuteApiEndpoint: false,
      mutualTlsAuthentication: undefined,
    })
  })

  it.each([
    { label: "unset", customDomainTruststoreUri: undefined },
    { label: "empty", customDomainTruststoreUri: "" },
  ])(
    "serves the custom domain to any client when the truststore is $label",
    ({ customDomainTruststoreUri }) => {
      expect(
        resolveGatewayDomain({
          customDomain: "mcp.example.com",
          customDomainCertArn: CERT_ARN,
          customDomainTruststoreUri,
          disableExecuteApiEndpointSetting: undefined,
        }),
      ).toEqual({
        domain: { name: "mcp.example.com", dns: false, cert: CERT_ARN },
        disableExecuteApiEndpoint: false,
        mutualTlsAuthentication: undefined,
      })
    },
  )

  it("requires a client certificate once the default hostname is closed and a truststore is set", () => {
    expect(
      resolveGatewayDomain({
        customDomain: "mcp.example.com",
        customDomainCertArn: CERT_ARN,
        customDomainTruststoreUri: TRUSTSTORE_URI,
        disableExecuteApiEndpointSetting: "true",
      }),
    ).toEqual({
      domain: { name: "mcp.example.com", dns: false, cert: CERT_ARN },
      disableExecuteApiEndpoint: true,
      mutualTlsAuthentication: { truststoreUri: TRUSTSTORE_URI },
    })
  })

  it.each([
    { disableExecuteApiEndpointSetting: "true", closesDefaultHostname: true },
    { disableExecuteApiEndpointSetting: "TRUE", closesDefaultHostname: true },
    { disableExecuteApiEndpointSetting: "false", closesDefaultHostname: false },
    { disableExecuteApiEndpointSetting: "1", closesDefaultHostname: false },
  ])(
    "reads DISABLE_EXECUTE_API_ENDPOINT=$disableExecuteApiEndpointSetting as $closesDefaultHostname",
    ({ disableExecuteApiEndpointSetting, closesDefaultHostname }) => {
      expect(
        resolveGatewayDomain({
          customDomain: "mcp.example.com",
          customDomainCertArn: CERT_ARN,
          customDomainTruststoreUri: undefined,
          disableExecuteApiEndpointSetting,
        }),
      ).toEqual({
        domain: { name: "mcp.example.com", dns: false, cert: CERT_ARN },
        disableExecuteApiEndpoint: closesDefaultHostname,
        mutualTlsAuthentication: undefined,
      })
    },
  )

  it.each([
    { label: "unset", customDomainCertArn: undefined },
    { label: "empty", customDomainCertArn: "" },
  ])("refuses a custom domain whose certificate is $label", ({ customDomainCertArn }) => {
    expect(() => {
      resolveGatewayDomain({
        customDomain: "mcp.example.com",
        customDomainCertArn,
        customDomainTruststoreUri: undefined,
        disableExecuteApiEndpointSetting: "true",
      })
    }).toThrow(
      new Error(
        "CUSTOM_DOMAIN requires CUSTOM_DOMAIN_CERT_ARN — the ARN of an ISSUED ACM certificate (in this API's region) covering that domain.",
      ),
    )
  })

  it("refuses to close the default hostname without a custom domain", () => {
    expect(() => {
      resolveGatewayDomain({
        customDomain: "",
        customDomainCertArn: CERT_ARN,
        customDomainTruststoreUri: undefined,
        disableExecuteApiEndpointSetting: "true",
      })
    }).toThrow(
      new Error(
        "DISABLE_EXECUTE_API_ENDPOINT requires CUSTOM_DOMAIN — without a custom domain the API would have no hostname left.",
      ),
    )
  })

  it.each([
    { label: "unset", disableExecuteApiEndpointSetting: undefined },
    { label: "empty", disableExecuteApiEndpointSetting: "" },
    { label: "false", disableExecuteApiEndpointSetting: "false" },
  ])(
    "refuses a truststore while DISABLE_EXECUTE_API_ENDPOINT is $label",
    ({ disableExecuteApiEndpointSetting }) => {
      expect(() => {
        resolveGatewayDomain({
          customDomain: "mcp.example.com",
          customDomainCertArn: CERT_ARN,
          customDomainTruststoreUri: TRUSTSTORE_URI,
          disableExecuteApiEndpointSetting,
        })
      }).toThrow(
        new Error(
          "CUSTOM_DOMAIN_TRUSTSTORE_URI requires DISABLE_EXECUTE_API_ENDPOINT=true — the default execute-api hostname would still accept clients without a certificate. To reopen that hostname, clear CUSTOM_DOMAIN_TRUSTSTORE_URI as well.",
        ),
      )
    },
  )

  it("refuses a truststore when the custom domain is unset too", () => {
    expect(() => {
      resolveGatewayDomain({
        customDomain: undefined,
        customDomainCertArn: undefined,
        customDomainTruststoreUri: TRUSTSTORE_URI,
        disableExecuteApiEndpointSetting: undefined,
      })
    }).toThrow(
      new Error(
        "CUSTOM_DOMAIN_TRUSTSTORE_URI requires DISABLE_EXECUTE_API_ENDPOINT=true — the default execute-api hostname would still accept clients without a certificate. To reopen that hostname, clear CUSTOM_DOMAIN_TRUSTSTORE_URI as well.",
      ),
    )
  })
})

// sst.config.ts cannot be imported into a test, so its use of
// resolveGatewayDomain is pinned as source. Whole lines are compared, so a
// commented-out line fails.
describe("resolveGatewayDomain in sst.config.ts", () => {
  const sstConfigLines = readFileSync(new URL("../../sst.config.ts", import.meta.url), "utf8")
    .split("\n")
    .map((line) => line.trim())

  it("receives each deploy setting from its own variable", () => {
    const callStart = sstConfigLines.indexOf("const gatewayDomain = resolveGatewayDomain({")

    expect(sstConfigLines).toContain('const customDomain = env("CUSTOM_DOMAIN").asString()')
    expect(sstConfigLines).toContain(
      'const customDomainCertArn = env("CUSTOM_DOMAIN_CERT_ARN").asString()',
    )
    expect(sstConfigLines.slice(callStart, callStart + 6)).toEqual([
      "const gatewayDomain = resolveGatewayDomain({",
      "customDomain,",
      "customDomainCertArn,",
      'customDomainTruststoreUri: env("CUSTOM_DOMAIN_TRUSTSTORE_URI").asString(),',
      'disableExecuteApiEndpointSetting: env("DISABLE_EXECUTE_API_ENDPOINT").asString(),',
      "})",
    ])
  })

  it("runs before any resource, so a refusal changes nothing", () => {
    const callStart = sstConfigLines.indexOf("const gatewayDomain = resolveGatewayDomain({")
    const firstResource = sstConfigLines.findIndex((line) => {
      return line.includes("new sst.") || line.includes("new aws.")
    })

    expect(callStart).toBeGreaterThan(-1)
    expect(callStart).toBeLessThan(firstResource)
  })

  // Without these lines the settings pass every test above and the gateway
  // still accepts any client.
  it("sets the gateway's domain, default hostname and certificate requirement", () => {
    expect(sstConfigLines).toContain("domain: gatewayDomain.domain,")
    expect(sstConfigLines).toContain(
      "api: { disableExecuteApiEndpoint: gatewayDomain.disableExecuteApiEndpoint },",
    )
    expect(sstConfigLines).toContain(
      "domainName: { mutualTlsAuthentication: gatewayDomain.mutualTlsAuthentication },",
    )
  })
})
