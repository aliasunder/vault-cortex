import { describe, it, expect } from "vitest"
import { resolveGatewayDomain } from "../gateway-domain.js"

const CERT_ARN = "arn:aws:acm:us-east-1:123456789012:certificate/example"

describe("resolveGatewayDomain", () => {
  it.each([
    {
      label: "every setting unset",
      settings: {
        customDomain: undefined,
        customDomainCertArn: undefined,
        disableExecuteApiEndpoint: undefined,
      },
    },
    {
      label: "every setting empty, as CI passes an unset secret or Variable",
      settings: { customDomain: "", customDomainCertArn: "", disableExecuteApiEndpoint: "" },
    },
    {
      label: "a certificate without a custom domain",
      settings: {
        customDomain: undefined,
        customDomainCertArn: CERT_ARN,
        disableExecuteApiEndpoint: undefined,
      },
    },
  ])("keeps the default hostname only with $label", ({ settings }) => {
    expect(resolveGatewayDomain(settings)).toEqual({
      domain: undefined,
      disableExecuteApiEndpoint: false,
    })
  })

  it("serves the custom domain beside the default hostname", () => {
    expect(
      resolveGatewayDomain({
        customDomain: "mcp.example.com",
        customDomainCertArn: CERT_ARN,
        disableExecuteApiEndpoint: undefined,
      }),
    ).toEqual({
      domain: { name: "mcp.example.com", dns: false, cert: CERT_ARN },
      disableExecuteApiEndpoint: false,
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
        disableExecuteApiEndpoint: "true",
      })
    }).toThrow(
      new Error(
        "DISABLE_EXECUTE_API_ENDPOINT requires CUSTOM_DOMAIN — without a custom domain the API would have no hostname left.",
      ),
    )
  })
})
