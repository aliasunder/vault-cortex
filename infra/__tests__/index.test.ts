import { MockMonitor } from "@pulumi/pulumi/runtime/mocks.js"
import { describe, expect, it, vi } from "vitest"

import { type DeclaredResource, runProgram } from "./helpers/run-program.js"

const inputsOfKind = (
  resources: ReadonlyArray<DeclaredResource>,
  kind: string,
): Record<string, unknown>[] => {
  return resources.filter((resource) => resource.kind === kind).map(({ inputs }) => inputs)
}

/** The input named `inputName` on every resource of one kind. */
const inputValues = ({
  resources,
  kind,
  inputName,
}: {
  resources: ReadonlyArray<DeclaredResource>
  kind: string
  inputName: string
}): unknown[] => {
  return inputsOfKind(resources, kind).map((inputs) => inputs[inputName])
}

const CUSTOM_DOMAIN_SETTINGS = {
  CUSTOM_DOMAIN: "mcp.example.com",
  CUSTOM_DOMAIN_CERT_ARN: "arn:aws:acm:eu-west-2:123456789012:certificate/example",
}

const CLIENT_CERTIFICATE_SETTINGS = {
  ...CUSTOM_DOMAIN_SETTINGS,
  DISABLE_EXECUTE_API_ENDPOINT: "true",
  CUSTOM_DOMAIN_TRUSTSTORE_URI: "s3://example-bucket/mcp-client-ca.pem",
}

const ORIGIN_ACCESS_SETTINGS = {
  ORIGIN_URL: "https://origin.example.com",
  ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED: "true",
  ORIGIN_ACCESS_CLIENT_ID: "fake-client-id",
  ORIGIN_ACCESS_CLIENT_SECRET: "fake-client-secret",
}

// The value is the two-character string '': API Gateway reads "" in an
// update as deleting the mapping.
const STRIPS_CDN_CLIENT_IP = { "remove:header.CDN-Client-IP": "''" }

/** Every route, each pointed at its own integration. */
const ROUTE_COUNT = 9

describe("gateway routes", () => {
  it("ask the authorizer on the catch-all routes and leave the sign-in, discovery and health routes open", async () => {
    const resources = await runProgram()
    const integrationUris = new Map(
      resources
        .filter((resource) => resource.kind === "Integration")
        .map((integration) => [
          `integrations/id:${integration.name}`,
          integration.inputs.integrationUri,
        ]),
    )
    const routes = inputsOfKind(resources, "Route").map((route) => ({
      routeKey: route.routeKey,
      forwardsTo: integrationUris.get(String(route.target)),
      authorizationType: route.authorizationType,
      authorizerId: route.authorizerId,
    }))

    const openRoute = (path: string, forwardsTo: string): (typeof routes)[number] => ({
      routeKey: `ANY ${path}`,
      forwardsTo: `http://203.0.113.10:8000${forwardsTo}`,
      authorizationType: "NONE",
      authorizerId: undefined,
    })
    const protectedRoute = (path: string, forwardsTo: string): (typeof routes)[number] => ({
      routeKey: `ANY ${path}`,
      forwardsTo: `http://203.0.113.10:8000${forwardsTo}`,
      authorizationType: "CUSTOM",
      authorizerId: "id:VaultCortexApiAuthorizerBearerauthAuthorizer",
    })

    expect(routes).toEqual([
      openRoute("/authorize", "/authorize"),
      openRoute("/token", "/token"),
      openRoute("/register", "/register"),
      openRoute("/revoke", "/revoke"),
      openRoute("/healthz", "/healthz"),
      openRoute("/.well-known/{proxy+}", "/.well-known/{proxy}"),
      openRoute("/oauth/{proxy+}", "/oauth/{proxy}"),
      protectedRoute("/{proxy+}", "/{proxy}"),
      protectedRoute("/", ""),
    ])
  })

  it("go to ORIGIN_URL when it is set", async () => {
    const resources = await runProgram({ ORIGIN_URL: "https://origin.example.com" })

    expect(inputValues({ resources, kind: "Integration", inputName: "integrationUri" })).toEqual([
      "https://origin.example.com/authorize",
      "https://origin.example.com/token",
      "https://origin.example.com/register",
      "https://origin.example.com/revoke",
      "https://origin.example.com/healthz",
      "https://origin.example.com/.well-known/{proxy}",
      "https://origin.example.com/oauth/{proxy}",
      "https://origin.example.com/{proxy}",
      "https://origin.example.com",
    ])
  })

  // Without this an unlocked gateway passes a client's own CDN-Client-IP to a
  // server that trusts it.
  it("remove the CDN's visitor-address header while any client can reach the gateway", async () => {
    const resources = await runProgram()

    expect(inputValues({ resources, kind: "Integration", inputName: "requestParameters" })).toEqual(
      Array(ROUTE_COUNT).fill(STRIPS_CDN_CLIENT_IP),
    )
  })

  it("keep the CDN's visitor-address header once the domain requires the CDN's certificate", async () => {
    const resources = await runProgram(CLIENT_CERTIFICATE_SETTINGS)

    expect(inputValues({ resources, kind: "Integration", inputName: "requestParameters" })).toEqual(
      Array(ROUTE_COUNT).fill({}),
    )
  })

  it("present the Cloudflare Access service token beside the header removal, as Pulumi secrets", async () => {
    const resources = await runProgram(ORIGIN_ACCESS_SETTINGS)

    expect(inputValues({ resources, kind: "Integration", inputName: "requestParameters" })).toEqual(
      Array(ROUTE_COUNT).fill({
        "overwrite:header.CF-Access-Client-Id": "[secret] fake-client-id",
        "overwrite:header.CF-Access-Client-Secret": "[secret] fake-client-secret",
        ...STRIPS_CDN_CLIENT_IP,
      }),
    )
  })
})

describe("gateway hostnames", () => {
  it("are the default one alone when no custom domain is set", async () => {
    const resources = await runProgram()

    expect(inputValues({ resources, kind: "Api", inputName: "disableExecuteApiEndpoint" })).toEqual(
      [false],
    )
    expect(inputsOfKind(resources, "DomainName")).toEqual([])
    expect(inputsOfKind(resources, "ApiMapping")).toEqual([])
  })

  it("require a client certificate and close the default hostname when both settings are on", async () => {
    const resources = await runProgram(CLIENT_CERTIFICATE_SETTINGS)

    expect(inputValues({ resources, kind: "Api", inputName: "disableExecuteApiEndpoint" })).toEqual(
      [true],
    )
    expect(inputsOfKind(resources, "DomainName")).toEqual([
      {
        domainName: "mcp.example.com",
        domainNameConfiguration: {
          certificateArn: "arn:aws:acm:eu-west-2:123456789012:certificate/example",
          endpointType: "REGIONAL",
          securityPolicy: "TLS_1_2",
        },
        mutualTlsAuthentication: { truststoreUri: "s3://example-bucket/mcp-client-ca.pem" },
      },
    ])
    expect(inputsOfKind(resources, "ApiMapping")).toEqual([
      {
        apiId: "id:VaultCortexApiApi",
        domainName: "id:VaultCortexApiDomainName",
        stage: "$default",
      },
    ])
  })
})

describe("the authorizer", () => {
  it("gets the server token as an encrypted parameter that its role alone may read", async () => {
    const resources = await runProgram()
    const [role] = inputsOfKind(resources, "Role")

    expect(inputsOfKind(resources, "Parameter")).toEqual([
      { type: "SecureString", value: "[secret] fake-server-token" },
    ])
    expect(role?.inlinePolicies).toEqual([
      {
        name: "inline",
        policy: JSON.stringify({
          Version: "2012-10-17",
          Statement: [
            {
              Effect: "Allow",
              Action: "ssm:GetParameter",
              Resource: "arn:VaultCortexServerToken",
            },
          ],
        }),
      },
    ])
  })

  it("has the parameter's name and version in its environment, not the token", async () => {
    const resources = await runProgram()

    expect(inputValues({ resources, kind: "Function", inputName: "environment" })).toEqual([
      {
        variables: {
          MCP_AUTH_TOKEN_PARAMETER: "VaultCortexServerToken:7",
          PUBLIC_URL: "https://VaultCortexApiApi.example.com",
        },
      },
    ])
  })

  // ssm-parameter-store.ts gives the token read 3 seconds.
  it("may run longer than its token read may take", async () => {
    const resources = await runProgram()

    expect(inputValues({ resources, kind: "Function", inputName: "timeout" })).toEqual([5])
  })

  // API Gateway answers a request without this header with the 401 that makes
  // MCP clients sign in.
  it("is asked about the Authorization header, with no cached answers", async () => {
    const resources = await runProgram()
    const [authorizer] = inputsOfKind(resources, "Authorizer")

    expect({
      identitySources: authorizer?.identitySources,
      authorizerResultTtlInSeconds: authorizer?.authorizerResultTtlInSeconds,
    }).toEqual({
      identitySources: ["$request.header.Authorization"],
      authorizerResultTtlInSeconds: 0,
    })
  })

  // The same order as resolvePublicUrl in scripts/instance-env.ts, which writes
  // the server's copy. With another order, the authorizer refuses every token
  // the server mints.
  it.each([
    {
      label: "PUBLIC_URL over the custom domain",
      settings: { ...CUSTOM_DOMAIN_SETTINGS, PUBLIC_URL: "https://pinned.example.com" },
      expectedPublicUrl: "https://pinned.example.com",
    },
    {
      label: "the custom domain when PUBLIC_URL is empty",
      settings: { ...CUSTOM_DOMAIN_SETTINGS, PUBLIC_URL: "" },
      expectedPublicUrl: "https://mcp.example.com",
    },
    {
      label: "the gateway's own address when both are empty",
      settings: { PUBLIC_URL: "", CUSTOM_DOMAIN: "" },
      expectedPublicUrl: "https://VaultCortexApiApi.example.com",
    },
  ])("accepts tokens for $label", async ({ settings, expectedPublicUrl }) => {
    const resources = await runProgram(settings)

    expect(inputValues({ resources, kind: "Function", inputName: "environment" })).toEqual([
      {
        variables: {
          MCP_AUTH_TOKEN_PARAMETER: "VaultCortexServerToken:7",
          PUBLIC_URL: expectedPublicUrl,
        },
      },
    ])
  })
})

describe("the instance's firewall", () => {
  // A changed number of ports replaces the rules, and Lightsail then drops
  // every port unless the old rules go first.
  it("keeps an entry for both ports when each is closed, and deletes the old rules first on a replacement", async () => {
    const resources = await runProgram({ SSH_CIDRS: "none", MCP_PORT_CIDRS: "none" })
    const firewalls = resources.filter((resource) => resource.kind === "InstancePublicPorts")

    expect(
      firewalls.map(({ inputs, deleteBeforeReplace }) => ({
        portInfos: inputs.portInfos,
        deleteBeforeReplace,
      })),
    ).toEqual([
      {
        portInfos: [
          { protocol: "tcp", fromPort: 22, toPort: 22, cidrs: ["192.0.2.1/32"] },
          { protocol: "tcp", fromPort: 8000, toPort: 8000, cidrs: ["192.0.2.1/32"] },
        ],
        deleteBeforeReplace: true,
      },
    ])
  })

  it("applies SSH_CIDRS to port 22 and MCP_PORT_CIDRS to port 8000", async () => {
    const resources = await runProgram({
      SSH_CIDRS: "198.51.100.0/24",
      MCP_PORT_CIDRS: "203.0.113.0/24",
    })

    expect(inputValues({ resources, kind: "InstancePublicPorts", inputName: "portInfos" })).toEqual(
      [
        [
          { protocol: "tcp", fromPort: 22, toPort: 22, cidrs: ["198.51.100.0/24"] },
          { protocol: "tcp", fromPort: 8000, toPort: 8000, cidrs: ["203.0.113.0/24"] },
        ],
      ],
    )
  })
})

describe("protection", () => {
  it("covers every resource that a redeploy could not bring back as it was", async () => {
    const resources = await runProgram(CUSTOM_DOMAIN_SETTINGS)
    const protectedNames = resources.filter(({ protect }) => protect).map(({ name }) => name)

    expect(protectedNames.toSorted()).toEqual([
      "VaultCortexApiAccessLog",
      "VaultCortexApiApi",
      "VaultCortexApiAuthorizerBearerauthHandlerLogGroup",
      "VaultCortexApiDomainName",
      "VaultCortexIp",
      "VaultCortexKey",
      "VaultCortexVm",
    ])
  })

  it("keeps the instance when its start-up script or OS image changes, and in AWS when Pulumi deletes it", async () => {
    const resources = await runProgram()
    const instances = resources.filter((resource) => resource.kind === "Instance")

    expect(
      instances.map(({ ignoreChanges, retainOnDelete }) => ({ ignoreChanges, retainOnDelete })),
    ).toEqual([{ ignoreChanges: ["userData", "blueprintId"], retainOnDelete: true }])
  })

  // A Lightsail name is free again only once its old owner is deleted.
  it("lets a replacement that someone clears the protection for take over the old name", async () => {
    const resources = await runProgram()
    const deletedFirst = resources.filter(({ deleteBeforeReplace }) => deleteBeforeReplace)

    expect(deletedFirst.map(({ name }) => name).toSorted()).toEqual([
      "VaultCortexKey",
      "VaultCortexPorts",
      "VaultCortexVm",
    ])
  })
})

describe("a setting the deploy refuses", () => {
  // The program declares every resource after it reads the settings, so one
  // refusal stands for them all; settings.test.ts covers each.
  it("stops the program before its first resource", async () => {
    const registerResource = vi.spyOn(MockMonitor.prototype, "registerResource")

    await expect(runProgram({ BIND_ADDRESS: "127.0.0.1" })).rejects.toThrow(
      new Error(
        "BIND_ADDRESS=127.0.0.1 takes port 8000 off the instance's public address, but ORIGIN_URL is empty, so API Gateway would call that address. Set ORIGIN_URL, or first remove BIND_ADDRESS and redeploy the instance (DEPLOY.md, Port 8000 Hardening, Rollback).",
      ),
    )
    expect(registerResource).toHaveBeenCalledTimes(0)
  })
})
