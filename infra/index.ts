/**
 * The AWS reference deployment (DEPLOY.md): a Lightsail instance, an API
 * Gateway HTTP API in front of it, and the Lambda authorizer that checks
 * tokens at the gateway. `npm run deploy` runs this program.
 */

import * as aws from "@pulumi/aws"
import * as pulumi from "@pulumi/pulumi"

import { bundleAuthorizer } from "./authorizer-bundle.js"
import { loadDeploymentSettings } from "./settings.js"

const settings = loadDeploymentSettings(process.env)
const stage = pulumi.getStack()

// ── Adopted from SST ─────────────────────────────────────────────
// A deployment that SST created keeps its resources:
// - Pulumi finds a resource in its state by name, type and parent. The
//   gateway's and the authorizer's resources had an SST component as their
//   parent, so each lists that parent as an alias. Their names are SST's too,
//   so renaming one here would replace it.
// - SST ended the physical names with random letters. The names below leave
//   them out, so the resources SST named ignore changes to `name`.
// - SST's tags stay as they are.
// ─────────────────────────────────────────────────────────────────
/** `qualifiedType` is the component's type after its parents' types, joined
 *  with `$`, as a Pulumi URN writes it. */
const sstParentAlias = ({
  qualifiedType,
  componentName,
}: {
  qualifiedType: string
  componentName: string
}): pulumi.Alias => {
  return {
    parent: `urn:pulumi:${stage}::${pulumi.getProject()}::${qualifiedType}::${componentName}`,
  }
}

const SST_API = sstParentAlias({
  qualifiedType: "sst:aws:ApiGatewayV2",
  componentName: "VaultCortexApi",
})
const SST_AUTHORIZER = sstParentAlias({
  qualifiedType: "sst:aws:ApiGatewayV2Authorizer",
  componentName: "VaultCortexApiAuthorizerBearerauth",
})
const SST_AUTHORIZER_FUNCTION = sstParentAlias({
  qualifiedType: "sst:aws:ApiGatewayV2Authorizer$sst:aws:Function",
  componentName: "VaultCortexApiAuthorizerBearerauthHandler",
})

// mergeOptions adds these to the ignoreChanges a resource sets itself.
pulumi.runtime.registerResourceTransform(({ props, opts }) => {
  return { props, opts: pulumi.mergeOptions(opts, { ignoreChanges: ["tags", "tagsAll"] }) }
})

// ── SSH key pair ─────────────────────────────────────────────────
// The dedicated deploy key (~/.ssh/vault-cortex.pub), the same one on a
// laptop and in CI.
//
// GOTCHA #1: Another public key replaces the key pair, and with it the
//            instance: the VM is destroyed and recreated, wiping Docker
//            volumes and /opt/vault-cortex. The StaticIp survives.
//            `protect` refuses both.
// GOTCHA #2: Lightsail resource names are unique ACROSS RESOURCE
//            TYPES within a region. The `-key` suffix avoids
//            colliding with the instance name. Unique names are also
//            why the key pair and the instance set deleteBeforeReplace:
//            once `protect` is cleared for a replacement, the new one
//            can't be created while the old one has the name.
// ─────────────────────────────────────────────────────────────────
const keyPair = new aws.lightsail.KeyPair(
  "VaultCortexKey",
  { name: `vault-cortex-key-${stage}`, publicKey: settings.sshPublicKey },
  { protect: true, deleteBeforeReplace: true },
)

// ── Lightsail ────────────────────────────────────────────────────
// medium_3_0 = 2 vCPU, 4 GB RAM, 80 GB SSD, 4 TB transfer, $24/mo —
// the second vCPU covers concurrent ONNX inference, and the RAM gives
// page-cache headroom. small_3_0 (1 vCPU, 2 GB, $12/mo) handles
// semantic search fine for a typical vault; moving between bundles is
// a snapshot-based restore — see RECOVERY.md.
//
// Auto-snapshot: daily disk-image backup retained 7 days by
// Lightsail. Captures everything on the boot disk (Docker volumes,
// /opt/vault-cortex, /etc edits, ad-hoc apt installs). snapshotTime
// is UTC. Restore path is in RECOVERY.md.
//
// protect + retainOnDelete are the IaC seatbelt. `protect` refuses
// any Pulumi operation that would destroy or replace this resource;
// `retainOnDelete` leaves the AWS resource running if Pulumi ever does
// delete it from its state (`npm run remove` once `protect` is cleared).
// A replacement needs both removed, because a retained instance keeps the
// name the new one takes.
//
// GOTCHA #1: Changing bundleId or keyPairName WOULD normally replace
//            the instance (userData would too, but ignoreChanges below
//            makes deploys skip it). With protect:true, Pulumi refuses
//            and the deploy fails loudly. For bundle upgrades, use a
//            snapshot-based upgrade (preserves everything on disk), then
//            reconcile the Pulumi state — see RECOVERY.md.
// GOTCHA #2: userData is visible via get-instance API/console.
//            Don't bake secrets here — pull from SSM at boot instead.
// ─────────────────────────────────────────────────────────────────
const instance = new aws.lightsail.Instance(
  "VaultCortexVm",
  {
    name: `vault-cortex-${stage}`,
    availabilityZone: `${settings.awsRegion}a`,
    blueprintId: "ubuntu_24_04",
    bundleId: "medium_3_0",
    keyPairName: keyPair.name,
    addOn: {
      type: "AutoSnapshot",
      snapshotTime: "03:00",
      status: "Enabled",
    },
    userData: [
      "#!/bin/bash",
      "set -eu",
      "export DEBIAN_FRONTEND=noninteractive",
      "apt-get update -y",
      "apt-get install -y docker.io docker-compose-v2 curl jq",
      "systemctl enable --now docker",
      "usermod -aG docker ubuntu",
      "mkdir -p /opt/vault-cortex",
      "chown ubuntu:ubuntu /opt/vault-cortex",
    ].join("\n"),
    // Only a new instance gets these: the transform above ignores changes to tags.
    tags: { Project: "vault-cortex", Stage: stage, ManagedBy: "pulumi" },
  },
  {
    protect: true,
    retainOnDelete: true,
    deleteBeforeReplace: true,
    // Lightsail treats userData and blueprintId as create-time-only
    // properties. Changing either triggers a full instance replacement
    // (not an in-place update). After a snapshot-based bundle upgrade
    // or an in-place OS update, these values in Pulumi state won't
    // match the program — ignore them so deploys stay clean.
    ignoreChanges: ["userData", "blueprintId"],
  },
)

// Protected because a new one has another address, which breaks whatever names
// this one: an ssh config, a DNS record, a firewall rule elsewhere.
const staticIp = new aws.lightsail.StaticIp(
  "VaultCortexIp",
  { name: `vault-cortex-ip-${stage}` },
  { protect: true },
)

new aws.lightsail.StaticIpAttachment("VaultCortexIpAttach", {
  staticIpName: staticIp.name,
  instanceName: instance.name,
})

// GOTCHA: port_info is ForceNew in the Pulumi/Terraform provider.
// Adding or removing entries triggers a REPLACEMENT, and the
// default create-before-delete order wipes newly created ports
// (PutInstancePublicPorts is a replace-all API). pulumi/pulumi-aws#1511.
// Two defenses:
//   1. Always keep both entries. SSH_CIDRS or MCP_PORT_CIDRS set to
//      "none" changes cidrs only (not ForceNew).
//   2. deleteBeforeReplace — if replacement is ever triggered,
//      delete runs first so create sets the final state.
new aws.lightsail.InstancePublicPorts(
  "VaultCortexPorts",
  {
    instanceName: instance.name,
    portInfos: [
      { protocol: "tcp", fromPort: 22, toPort: 22, cidrs: settings.sshCidrs },
      // With ORIGIN_URL set (tunnel/proxy), MCP_PORT_CIDRS=none blocks direct
      // access, because traffic arrives through the tunnel. Without it, API
      // Gateway needs this port open to every address.
      { protocol: "tcp", fromPort: 8000, toPort: 8000, cidrs: settings.mcpPortCidrs },
    ],
  },
  { deleteBeforeReplace: true },
)

// ── API Gateway ──────────────────────────────────────────────────
// The deploy workflows and scripts/instance-env.ts look the gateway up by
// the start of its name. It is protected because a new one has another
// default hostname, which every client would have to be pointed at.
const api = new aws.apigatewayv2.Api(
  "VaultCortexApiApi",
  {
    name: `vault-cortex-${stage}-VaultCortexApi`,
    protocolType: "HTTP",
    // SST's default, which an adopted stage's gateway already has.
    corsConfiguration: { allowHeaders: ["*"], allowMethods: ["*"], allowOrigins: ["*"] },
    disableExecuteApiEndpoint: settings.gatewayDomain.disableExecuteApiEndpoint,
  },
  { protect: true, aliases: [SST_API], ignoreChanges: ["name"] },
)

// A year of this log and the authorizer's, below, is about 100 MB. Both are
// protected because deleting a log group deletes the sign-in history in it.
const LOG_RETENTION_DAYS = 365

const accessLog = new aws.cloudwatch.LogGroup(
  "VaultCortexApiAccessLog",
  {
    // API Gateway needs no resource policy of its own to write under
    // /aws/vendedlogs/.
    name: `/aws/vendedlogs/apis/vault-cortex-${stage}`,
    retentionInDays: LOG_RETENTION_DAYS,
  },
  { protect: true, aliases: [SST_API], ignoreChanges: ["name"] },
)

/** One JSON line per request, in the format SST wrote, so old and new lines
 *  read alike: every value except `status` and `responseLatency` carries its
 *  own quotes inside the JSON string. */
const ACCESS_LOG_FORMAT = JSON.stringify({
  requestTime: `"$context.requestTime"`,
  requestId: `"$context.requestId"`,
  httpMethod: `"$context.httpMethod"`,
  path: `"$context.path"`,
  routeKey: `"$context.routeKey"`,
  status: `$context.status`,
  responseLatency: `$context.responseLatency`,
  integrationRequestId: `"$context.integration.requestId"`,
  integrationStatus: `"$context.integration.status"`,
  integrationLatency: `"$context.integration.latency"`,
  integrationServiceStatus: `"$context.integration.integrationStatus"`,
  ip: `"$context.identity.sourceIp"`,
  userAgent: `"$context.identity.userAgent"`,
})

const gatewayStage = new aws.apigatewayv2.Stage(
  "VaultCortexApiStage",
  {
    apiId: api.id,
    name: "$default",
    autoDeploy: true,
    accessLogSettings: { destinationArn: accessLog.arn, format: ACCESS_LOG_FORMAT },
    // GOTCHA: throttlingRateLimit (requests a second) and throttlingBurstLimit
    // must BOTH be set — partial config is interpreted as 0 and rejects all
    // traffic (pulumi/pulumi-aws#2363).
    defaultRouteSettings: { throttlingRateLimit: 20, throttlingBurstLimit: 40 },
  },
  { aliases: [SST_API] },
)

// DNS stays with your provider: after the deploy, a CNAME record points the
// domain at the gateway's target hostname (DEPLOY.md, Custom Domain). The
// domain is protected because a new one has another target hostname.
if (settings.gatewayDomain.domain) {
  const domainName = new aws.apigatewayv2.DomainName(
    "VaultCortexApiDomainName",
    {
      domainName: settings.gatewayDomain.domain.name,
      domainNameConfiguration: {
        certificateArn: settings.gatewayDomain.domain.certificateArn,
        endpointType: "REGIONAL",
        securityPolicy: "TLS_1_2",
      },
      // Undefined removes the certificate requirement from a live domain, so
      // clearing CUSTOM_DOMAIN_TRUSTSTORE_URI takes effect at the next deploy.
      mutualTlsAuthentication: settings.gatewayDomain.mutualTlsAuthentication,
    },
    { protect: true, aliases: [SST_API] },
  )

  new aws.apigatewayv2.ApiMapping(
    "VaultCortexApiDomainMapping",
    { apiId: api.id, domainName: domainName.id, stage: gatewayStage.name },
    { aliases: [SST_API] },
  )
}

// ── Lambda authorizer ────────────────────────────────────────────
// Bearer-token validation on the routes that require one. Verification
// details: src/lambda-functions/authorizer.ts.
//
// The parameter has no `name`, so Pulumi generates one and stages never share
// it. It has no alias, because SST declared it outside any component.
const serverTokenParameter = new aws.ssm.Parameter("VaultCortexServerToken", {
  type: "SecureString",
  value: pulumi.secret(settings.serverToken),
})

const authorizerRole = new aws.iam.Role(
  "VaultCortexApiAuthorizerBearerauthHandlerRole",
  {
    name: `vault-cortex-${stage}-authorizer`,
    assumeRolePolicy: aws.iam.assumeRolePolicyForPrincipal({ Service: "lambda.amazonaws.com" }),
    managedPolicyArns: ["arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"],
    inlinePolicies: [
      {
        name: "inline",
        // Decrypting needs no permission of its own: the parameter uses the
        // account's default SSM key, which serves whoever may read it.
        policy: pulumi.jsonStringify({
          Version: "2012-10-17",
          Statement: [
            { Effect: "Allow", Action: "ssm:GetParameter", Resource: serverTokenParameter.arn },
          ],
        }),
      },
    ],
  },
  { aliases: [SST_AUTHORIZER_FUNCTION], ignoreChanges: ["name"] },
)

const authorizerLog = new aws.cloudwatch.LogGroup(
  "VaultCortexApiAuthorizerBearerauthHandlerLogGroup",
  {
    name: `/aws/lambda/vault-cortex-${stage}-authorizer`,
    retentionInDays: LOG_RETENTION_DAYS,
  },
  { protect: true, aliases: [SST_AUTHORIZER_FUNCTION], ignoreChanges: ["name"] },
)

/** The address clients reach the server at, and the only one whose tokens the
 *  authorizer accepts. It is the program's only output: a deploy prints its
 *  outputs, so the instance's address is not one. */
export const publicUrl = settings.publicUrl ?? api.apiEndpoint

const authorizerBundle = await bundleAuthorizer()

const authorizerFunction = new aws.lambda.Function(
  "VaultCortexApiAuthorizerBearerauthHandlerFunction",
  {
    name: `vault-cortex-${stage}-authorizer`,
    description: "VaultCortexApi authorizer",
    role: authorizerRole.arn,
    // ci.yml runs this function's tests on the same Node major, and
    // authorizer-bundle.ts builds for it, so change the three together.
    runtime: "nodejs24.x",
    handler: "bundle.handler",
    code: new pulumi.asset.AssetArchive({
      "bundle.mjs": new pulumi.asset.StringAsset(authorizerBundle),
    }),
    // Seconds. More than the 3 that ssm-parameter-store.ts gives the token read.
    timeout: 5,
    // With the AWS client loaded, the function uses about 110 MB, too close
    // to a 128 MB limit.
    memorySize: 256,
    // Holds the parameter's name, never the token, because AWS prints this
    // environment whenever it lists functions.
    environment: {
      variables: {
        // Parameter Store reads `name:version` as one version of a parameter.
        // The version makes a new token restart the function, which reads the
        // token only once.
        MCP_AUTH_TOKEN_PARAMETER: pulumi.interpolate`${serverTokenParameter.name}:${serverTokenParameter.version}`,
        PUBLIC_URL: publicUrl,
      },
    },
    loggingConfig: { logFormat: "Text", logGroup: authorizerLog.name },
  },
  { aliases: [SST_AUTHORIZER_FUNCTION], ignoreChanges: ["name"] },
)

const authorizer = new aws.apigatewayv2.Authorizer(
  "VaultCortexApiAuthorizerBearerauthAuthorizer",
  {
    apiId: api.id,
    name: `vault-cortex-${stage}-bearer-auth`,
    authorizerType: "REQUEST",
    authorizerUri: authorizerFunction.invokeArn,
    authorizerPayloadFormatVersion: "2.0",
    // Asks the function on every request, so a new token applies at once.
    authorizerResultTtlInSeconds: 0,
    enableSimpleResponses: true,
    // Registering the Authorization header as the identity source makes
    // API Gateway answer tokenless requests with an automatic 401 — the
    // status MCP clients need to start the OAuth flow (that response has
    // no WWW-Authenticate, so clients use the RFC 9728 default
    // discovery location, https://www.rfc-editor.org/rfc/rfc9728#section-3).
    // A Lambda deny is a fixed 403 they treat as a broken server.
    identitySources: ["$request.header.Authorization"],
  },
  { aliases: [SST_AUTHORIZER], ignoreChanges: ["name"] },
)

new aws.lambda.Permission(
  "VaultCortexApiAuthorizerBearerauthPermission",
  {
    action: "lambda:InvokeFunction",
    function: authorizerFunction.arn,
    principal: "apigateway.amazonaws.com",
    sourceArn: pulumi.interpolate`${api.executionArn}/authorizers/${authorizer.id}`,
  },
  { aliases: [SST_AUTHORIZER] },
)

// ── Routes ───────────────────────────────────────────────────────
type GatewayRoute = {
  path: string
  /** The path the server gets. `{proxy}` is what `{proxy+}` matched. */
  forwardsTo: string
  requiresToken: boolean
  /** SST's name for the route, which an adopted stage's state still uses. A
   *  new route can take any unused name. */
  resourceNamePrefix: string
}

/**
 * - The OAuth discovery and sign-in paths must be reachable without a token
 *   (MCP/OAuth spec). Express owns their logic: registration, consent, token
 *   validation and rate limits.
 * - API Gateway always picks the most specific matching route, so the open
 *   ones win over the protected catch-alls whatever their order here.
 * - GOTCHA: {proxy+} matches one or more path segments but NOT the bare root
 *   "/", so the root has a route of its own.
 */
const GATEWAY_ROUTES: ReadonlyArray<GatewayRoute> = [
  {
    path: "/authorize",
    forwardsTo: "/authorize",
    requiresToken: false,
    resourceNamePrefix: "VaultCortexApiRouteVndzwo",
  },
  {
    path: "/token",
    forwardsTo: "/token",
    requiresToken: false,
    resourceNamePrefix: "VaultCortexApiRouteBdxtkm",
  },
  {
    path: "/register",
    forwardsTo: "/register",
    requiresToken: false,
    resourceNamePrefix: "VaultCortexApiRouteHsofwr",
  },
  {
    path: "/revoke",
    forwardsTo: "/revoke",
    requiresToken: false,
    resourceNamePrefix: "VaultCortexApiRouteFhuauf",
  },
  {
    path: "/healthz",
    forwardsTo: "/healthz",
    requiresToken: false,
    resourceNamePrefix: "VaultCortexApiRouteVestdx",
  },
  {
    path: "/.well-known/{proxy+}",
    forwardsTo: "/.well-known/{proxy}",
    requiresToken: false,
    resourceNamePrefix: "VaultCortexApiRouteWbfvxr",
  },
  {
    path: "/oauth/{proxy+}",
    forwardsTo: "/oauth/{proxy}",
    requiresToken: false,
    resourceNamePrefix: "VaultCortexApiRouteEksmzr",
  },
  {
    path: "/{proxy+}",
    forwardsTo: "/{proxy}",
    requiresToken: true,
    resourceNamePrefix: "VaultCortexApiRouteTzvnft",
  },
  {
    path: "/",
    // HTTP sends "/" for an empty path
    // (https://www.rfc-editor.org/rfc/rfc9112#section-3.2.1).
    forwardsTo: "",
    requiresToken: true,
    resourceNamePrefix: "VaultCortexApiRouteEtshvz",
  },
]

const serverUrl = settings.originUrl ?? pulumi.interpolate`http://${staticIp.ipAddress}:8000`

/**
 * Changes API Gateway makes to each request before it forwards it.
 * `overwrite:` replaces a client's own copy of a service-token header, and
 * never joins the two.
 */
const requestParameters: Record<string, pulumi.Input<string>> = {
  ...(settings.originAccess && {
    "overwrite:header.CF-Access-Client-Id": pulumi.secret(settings.originAccess.clientId),
    "overwrite:header.CF-Access-Client-Secret": pulumi.secret(settings.originAccess.clientSecret),
  }),
  ...settings.gatewayDomain.requestParameters,
}

for (const { path, forwardsTo, requiresToken, resourceNamePrefix } of GATEWAY_ROUTES) {
  const aliases = [
    sstParentAlias({
      qualifiedType: "sst:aws:ApiGatewayV2UrlRoute",
      componentName: resourceNamePrefix,
    }),
  ]
  const integration = new aws.apigatewayv2.Integration(
    `${resourceNamePrefix}Integration`,
    {
      apiId: api.id,
      integrationType: "HTTP_PROXY",
      integrationMethod: "ANY",
      integrationUri: pulumi.interpolate`${serverUrl}${forwardsTo}`,
      requestParameters,
    },
    { aliases },
  )

  new aws.apigatewayv2.Route(
    `${resourceNamePrefix}Route`,
    {
      apiId: api.id,
      routeKey: `ANY ${path}`,
      target: pulumi.interpolate`integrations/${integration.id}`,
      ...(requiresToken
        ? { authorizationType: "CUSTOM", authorizerId: authorizer.id }
        : { authorizationType: "NONE" }),
    },
    { aliases },
  )
}
