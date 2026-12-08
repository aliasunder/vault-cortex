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
        disableExecuteApiEndpoint: undefined,
      },
    },
    {
      label: "every setting empty, as CI passes an unset secret or Variable",
      settings: {
        customDomain: "",
        customDomainCertArn: "",
        customDomainTruststoreUri: "",
        disableExecuteApiEndpoint: "",
      },
    },
    {
      label: "a certificate without a custom domain",
      settings: {
        customDomain: undefined,
        customDomainCertArn: CERT_ARN,
        customDomainTruststoreUri: undefined,
        disableExecuteApiEndpoint: undefined,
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
          disableExecuteApiEndpoint: undefined,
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
        disableExecuteApiEndpoint: "true",
      }),
    ).toEqual({
      domain: { name: "mcp.example.com", dns: false, cert: CERT_ARN },
      disableExecuteApiEndpoint: true,
      mutualTlsAuthentication: { truststoreUri: TRUSTSTORE_URI },
    })
  })

  it.each([
    { disableExecuteApiEndpoint: "true", closesDefaultHostname: true },
    { disableExecuteApiEndpoint: "TRUE", closesDefaultHostname: true },
    { disableExecuteApiEndpoint: "false", closesDefaultHostname: false },
    { disableExecuteApiEndpoint: "1", closesDefaultHostname: false },
  ])(
    "reads DISABLE_EXECUTE_API_ENDPOINT=$disableExecuteApiEndpoint as $closesDefaultHostname",
    ({ disableExecuteApiEndpoint, closesDefaultHostname }) => {
      const gatewayDomain = resolveGatewayDomain({
        customDomain: "mcp.example.com",
        customDomainCertArn: CERT_ARN,
        customDomainTruststoreUri: undefined,
        disableExecuteApiEndpoint,
      })

      expect(gatewayDomain.disableExecuteApiEndpoint).toBe(closesDefaultHostname)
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
        disableExecuteApiEndpoint: "true",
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
        disableExecuteApiEndpoint: "true",
      })
    }).toThrow(
      new Error(
        "DISABLE_EXECUTE_API_ENDPOINT requires CUSTOM_DOMAIN — without a custom domain the API would have no hostname left.",
      ),
    )
  })

  it.each([
    { label: "unset", disableExecuteApiEndpoint: undefined },
    { label: "empty", disableExecuteApiEndpoint: "" },
    { label: "false", disableExecuteApiEndpoint: "false" },
  ])(
    "refuses a truststore while DISABLE_EXECUTE_API_ENDPOINT is $label",
    ({ disableExecuteApiEndpoint }) => {
      expect(() => {
        resolveGatewayDomain({
          customDomain: "mcp.example.com",
          customDomainCertArn: CERT_ARN,
          customDomainTruststoreUri: TRUSTSTORE_URI,
          disableExecuteApiEndpoint,
        })
      }).toThrow(
        new Error(
          "CUSTOM_DOMAIN_TRUSTSTORE_URI requires DISABLE_EXECUTE_API_ENDPOINT=true — the default execute-api hostname would still accept clients without a certificate. To reopen that hostname, clear CUSTOM_DOMAIN_TRUSTSTORE_URI first.",
        ),
      )
    },
  )

  // sst.config.ts cannot be imported into a test, so its use of the result is
  // pinned as source: without these lines the settings pass every test above and
  // the gateway still accepts any client. The call must also come before the
  // first resource, so a refusal changes nothing.
  it("is applied by sst.config.ts, before any resource", () => {
    const sstConfigSource = readFileSync(new URL("../../sst.config.ts", import.meta.url), "utf8")

    const truststoreArgument =
      'customDomainTruststoreUri: env("CUSTOM_DOMAIN_TRUSTSTORE_URI").asString(),'
    const apiTransform =
      "api: { disableExecuteApiEndpoint: gatewayDomain.disableExecuteApiEndpoint },"
    const domainNameTransform =
      "domainName: { mutualTlsAuthentication: gatewayDomain.mutualTlsAuthentication },"
    const firstResource = "new sst."

    expect(sstConfigSource).toContain(truststoreArgument)
    expect(sstConfigSource).toContain("domain: gatewayDomain.domain,")
    expect(sstConfigSource).toContain(apiTransform)
    expect(sstConfigSource).toContain(domainNameTransform)
    expect(sstConfigSource.indexOf(truststoreArgument)).toBeLessThan(
      sstConfigSource.indexOf(firstResource),
    )
  })
})
