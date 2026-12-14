import { MockMonitor } from "@pulumi/pulumi/runtime/mocks.js"
import { describe, expect, it, vi } from "vitest"

import { bundleAuthorizer } from "../authorizer-bundle.js"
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

describe("the gateway's request limit", () => {
  // API Gateway reads a limit that is left out as 0, and then refuses every
  // request (pulumi/pulumi-aws#2363).
  it("sets both the rate and the burst", async () => {
    const resources = await runProgram()

    expect(inputValues({ resources, kind: "Stage", inputName: "defaultRouteSettings" })).toEqual([
      { throttlingRateLimit: 20, throttlingBurstLimit: 40 },
    ])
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

    expect(inputsOfKind(resources, "Parameter")).toEqual([
      { type: "SecureString", value: "[secret] fake-server-token" },
    ])
    expect(inputValues({ resources, kind: "Role", inputName: "inlinePolicies" })).toEqual([
      [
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
      ],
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
  // The function answers { isAuthorized }, which API Gateway reads only with
  // simple responses on.
  it("asks its function about the Authorization header on every request", async () => {
    const resources = await runProgram()

    expect(inputsOfKind(resources, "Authorizer")).toEqual([
      {
        apiId: "id:VaultCortexApiApi",
        name: "vault-cortex-teststage-bearer-auth",
        authorizerType: "REQUEST",
        authorizerUri: "invoke-arn:VaultCortexApiAuthorizerBearerauthHandlerFunction",
        authorizerPayloadFormatVersion: "2.0",
        authorizerResultTtlInSeconds: 0,
        enableSimpleResponses: true,
        identitySources: ["$request.header.Authorization"],
      },
    ])
  })

  // Without this the gateway answers every protected route with a 500.
  it("lets the gateway call its function", async () => {
    const resources = await runProgram()

    expect(inputsOfKind(resources, "Permission")).toEqual([
      {
        action: "lambda:InvokeFunction",
        function: "arn:VaultCortexApiAuthorizerBearerauthHandlerFunction",
        principal: "apigateway.amazonaws.com",
        sourceArn:
          "execution-arn:VaultCortexApiApi/authorizers/id:VaultCortexApiAuthorizerBearerauthAuthorizer",
      },
    ])
  })

  // Lambda finds the handler by its file's name, so the two must agree.
  it("runs the handler in the one file that the deploy ships", async () => {
    const resources = await runProgram()

    expect(inputValues({ resources, kind: "Function", inputName: "handler" })).toEqual([
      "bundle.handler",
    ])
    expect(inputValues({ resources, kind: "Function", inputName: "code" })).toEqual([
      expect.objectContaining({
        assets: { "bundle.mjs": expect.objectContaining({ text: await bundleAuthorizer() }) },
      }),
    ])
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
    ).toEqual([
      {
        ignoreChanges: ["userData", "blueprintId", "tags", "tagsAll"],
        retainOnDelete: true,
      },
    ])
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

// Pulumi finds an existing resource by its name, its type and its parent, so a
// changed name or parent here would replace that resource in AWS.
describe("a stage that SST created", () => {
  const SST_API = "sst:aws:ApiGatewayV2::VaultCortexApi"
  const SST_AUTHORIZER = "sst:aws:ApiGatewayV2Authorizer::VaultCortexApiAuthorizerBearerauth"
  const SST_AUTHORIZER_FUNCTION =
    "sst:aws:ApiGatewayV2Authorizer$sst:aws:Function::VaultCortexApiAuthorizerBearerauthHandler"

  /** SST's component for each route, by the route's path. */
  const SST_ROUTES = {
    "/authorize": "VaultCortexApiRouteVndzwo",
    "/token": "VaultCortexApiRouteBdxtkm",
    "/register": "VaultCortexApiRouteHsofwr",
    "/revoke": "VaultCortexApiRouteFhuauf",
    "/healthz": "VaultCortexApiRouteVestdx",
    "/.well-known/{proxy+}": "VaultCortexApiRouteWbfvxr",
    "/oauth/{proxy+}": "VaultCortexApiRouteEksmzr",
    "/{proxy+}": "VaultCortexApiRouteTzvnft",
    "/": "VaultCortexApiRouteEtshvz",
  }

  it("keeps each resource outside the routes under SST's name and parent", async () => {
    const resources = await runProgram(CUSTOM_DOMAIN_SETTINGS)
    const declared = resources
      .filter(({ kind }) => kind !== "Route" && kind !== "Integration")
      .map(({ kind, name, aliasParents }) => [name, { kind, aliasParents }])

    const inState = (kind: string, sstParent?: string): unknown => ({
      kind,
      aliasParents: sstParent ? [`urn:pulumi:teststage::vault-cortex::${sstParent}`] : [],
    })

    expect(Object.fromEntries(declared)).toEqual({
      VaultCortexKey: inState("KeyPair"),
      VaultCortexVm: inState("Instance"),
      VaultCortexIp: inState("StaticIp"),
      VaultCortexIpAttach: inState("StaticIpAttachment"),
      VaultCortexPorts: inState("InstancePublicPorts"),
      VaultCortexServerToken: inState("Parameter"),
      VaultCortexApiApi: inState("Api", SST_API),
      VaultCortexApiAccessLog: inState("LogGroup", SST_API),
      VaultCortexApiStage: inState("Stage", SST_API),
      VaultCortexApiDomainName: inState("DomainName", SST_API),
      VaultCortexApiDomainMapping: inState("ApiMapping", SST_API),
      VaultCortexApiAuthorizerBearerauthAuthorizer: inState("Authorizer", SST_AUTHORIZER),
      VaultCortexApiAuthorizerBearerauthPermission: inState("Permission", SST_AUTHORIZER),
      VaultCortexApiAuthorizerBearerauthHandlerFunction: inState(
        "Function",
        SST_AUTHORIZER_FUNCTION,
      ),
      VaultCortexApiAuthorizerBearerauthHandlerRole: inState("Role", SST_AUTHORIZER_FUNCTION),
      VaultCortexApiAuthorizerBearerauthHandlerLogGroup: inState(
        "LogGroup",
        SST_AUTHORIZER_FUNCTION,
      ),
    })
  })

  it("keeps each route and its integration under SST's name and parent", async () => {
    const resources = await runProgram()
    const declared = resources
      .filter(({ kind }) => kind === "Route" || kind === "Integration")
      .map(({ name, inputs, aliasParents }) => ({
        name,
        // An integration has no path of its own. Its route points at it.
        target: inputs.routeKey ? `${inputs.routeKey} -> ${inputs.target}` : undefined,
        aliasParents,
      }))

    const expected = Object.entries(SST_ROUTES).flatMap(([path, component]) => {
      const aliasParents = [
        `urn:pulumi:teststage::vault-cortex::sst:aws:ApiGatewayV2UrlRoute::${component}`,
      ]
      return [
        { name: `${component}Integration`, target: undefined, aliasParents },
        {
          name: `${component}Route`,
          target: `ANY ${path} -> integrations/id:${component}Integration`,
          aliasParents,
        },
      ]
    })
    const byName = (first: { name: string }, second: { name: string }): number => {
      return first.name.localeCompare(second.name)
    }

    expect(declared.toSorted(byName)).toEqual(expected.toSorted(byName))
  })

  // SST ended these names in AWS with random letters, and a new name would
  // replace the resource.
  it("keeps the names in AWS that SST ended with random letters", async () => {
    const resources = await runProgram(CUSTOM_DOMAIN_SETTINGS)
    const ignoringName = resources.filter(({ ignoreChanges }) => ignoreChanges.includes("name"))

    expect(ignoringName.map(({ name }) => name).toSorted()).toEqual([
      "VaultCortexApiAccessLog",
      "VaultCortexApiApi",
      "VaultCortexApiAuthorizerBearerauthAuthorizer",
      "VaultCortexApiAuthorizerBearerauthHandlerFunction",
      "VaultCortexApiAuthorizerBearerauthHandlerLogGroup",
      "VaultCortexApiAuthorizerBearerauthHandlerRole",
    ])
  })

  // A Lightsail resource is replaced when its name changes.
  it("keeps the names that SST gave the key pair, the instance and the static IP", async () => {
    const resources = await runProgram()
    const lightsailNames = ["KeyPair", "Instance", "StaticIp"].map((kind) => {
      return inputValues({ resources, kind, inputName: "name" })
    })

    expect(lightsailNames).toEqual([
      ["vault-cortex-key-teststage"],
      ["vault-cortex-teststage"],
      ["vault-cortex-ip-teststage"],
    ])
  })

  it("keeps the tags that SST set on every resource", async () => {
    const resources = await runProgram(CUSTOM_DOMAIN_SETTINGS)
    const withTagChanges = resources.filter(({ ignoreChanges }) => {
      return !ignoreChanges.includes("tags") || !ignoreChanges.includes("tagsAll")
    })

    expect(resources.length).toBeGreaterThan(0)
    expect(withTagChanges.map(({ name }) => name)).toEqual([])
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
