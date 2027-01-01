import { describe, it, expect } from "vitest"
import { createClientIpResolver } from "../../src/vault-mcp/http/client-ip.js"
import { resolveGatewayDomain } from "../gateway-domain.js"
import { findFirstResourceLine, readSstConfigLines } from "./helpers/sst-config-lines.js"

const CERT_ARN = "arn:aws:acm:us-east-1:123456789012:certificate/example"
const TRUSTSTORE_URI = "s3://example-bucket/mcp-client-ca.pem"

// The value is the two-character string '': API Gateway reads "" in an
// update as deleting the mapping.
const STRIPS_CDN_CLIENT_IP = { "remove:header.CDN-Client-IP": "''" }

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
      requestParameters: STRIPS_CDN_CLIENT_IP,
    })
  })

  it.each([
    { label: "unset", customDomainTruststoreUri: undefined },
    { label: "empty", customDomainTruststoreUri: "" },
  ])(
    "serves the custom domain to any client, stripping the CDN's visitor header, when the truststore is $label",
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
        requestParameters: STRIPS_CDN_CLIENT_IP,
      })
    },
  )

  it("requires a client certificate and passes the CDN's visitor header once the default hostname is closed and a truststore is set", () => {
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
      requestParameters: {},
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
        requestParameters: STRIPS_CDN_CLIENT_IP,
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

  // The strip protects the server's header trust only while both name the
  // same header: a rename on one side leaves a client's own copy trusted.
  it("removes the header the server's client-IP resolver reads", () => {
    const { requestParameters } = resolveGatewayDomain({
      customDomain: undefined,
      customDomainCertArn: undefined,
      customDomainTruststoreUri: undefined,
      disableExecuteApiEndpointSetting: undefined,
    })
    const removedHeaders = Object.keys(requestParameters).map((mappingKey) => {
      return mappingKey.replace("remove:header.", "")
    })
    const resolveClientIp = createClientIpResolver({
      trustForwardedHops: 0,
      trustCdnClientIpHeader: true,
    })

    // Node delivers header names in lower case.
    const headers = Object.fromEntries(
      removedHeaders.map((headerName) => [headerName.toLowerCase(), "198.51.100.9"]),
    )

    expect(resolveClientIp({ headers, ip: "10.0.0.1" })).toBe("198.51.100.9")
  })
})

describe("the dashboard's routes in sst.config.ts", () => {
  // A route without `auth` is open. Without these two, the protected catch-all covers the
  // dashboard's addresses, and no browser gets to the sign-in page.
  it.each([
    { path: "/dashboard", targetPath: "/dashboard" },
    { path: "/dashboard/{proxy+}", targetPath: "/dashboard/{proxy}" },
  ])("opens $path to browsers", ({ path, targetPath }) => {
    const sstConfigLines = readSstConfigLines()
    const routeLine = `api.routeUrl("ANY ${path}", target("${targetPath}"), {`
    const routeStart = sstConfigLines.indexOf(routeLine)

    expect(routeStart).toBeGreaterThan(-1)
    expect(sstConfigLines.slice(routeStart, routeStart + 3)).toEqual([
      routeLine,
      "transform: routeTransform,",
      "})",
    ])
  })
})

describe("resolveGatewayDomain in sst.config.ts", () => {
  const sstConfigLines = readSstConfigLines()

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

    expect(callStart).toBeGreaterThan(-1)
    expect(callStart).toBeLessThan(findFirstResourceLine(sstConfigLines))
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

  // Without these lines an unlocked gateway passes a client's own
  // CDN-Client-IP to a server that trusts it.
  it("applies the domain's parameter mappings on every route, beside the service-token mappings", () => {
    const routeLines = sstConfigLines.filter((line) => line.startsWith("api.routeUrl("))
    // The ApiGatewayV2 constructor's own `transform: {` block is not a route's.
    const routeTransformLines = sstConfigLines.filter(
      (line) => line.startsWith("transform:") && line !== "transform: {",
    )

    expect(sstConfigLines).toContain(
      "requestParameters: { ...originAccessParameters, ...gatewayDomain.requestParameters },",
    )
    expect(routeLines).toHaveLength(8)
    expect(routeTransformLines).toEqual(Array(8).fill("transform: routeTransform,"))
  })
})
