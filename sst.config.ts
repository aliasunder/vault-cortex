/// <reference path="./.sst/platform/config.d.ts" />

// SST 4 forbids top-level imports in sst.config.ts — everything has
// to be dynamically imported inside `run()`. See readSshPublicKey
// below for the only filesystem access we need.

// Module-level so app() and run() share the same value.
// env-var can't be used here (SST forbids imports outside run()).
const awsRegion = process.env.AWS_REGION ?? "us-east-1"

export default $config({
  app() {
    return {
      name: "vault-cortex",
      removal: "retain",
      // Refuses `sst remove` and `sst dev` on every stage. Stages are named
      // after the deployer, so each one is a live deployment, not a scratch
      // stage. DEPLOY.md § Tearing down lists the steps to remove one.
      protect: true,
      home: "aws",
      providers: { aws: { region: awsRegion } },
    }
  },

  async run() {
    const { readFileSync, existsSync } = await import("node:fs")
    const { homedir } = await import("node:os")
    const env = (await import("env-var")).get
    const { urlHasCredentials } = await import("./src/utils/url-has-credentials.js")
    const { closesPublicPortWithoutOrigin } = await import("./scripts/instance-env.js")
    const { resolveGatewayDomain } = await import("./scripts/gateway-domain.js")

    // ── Environment ──────────────────────────────────────────────
    // process.env holds ~/.config/vault-cortex/.env only when SST runs through
    // `npm run sst` (scripts/run-sst.ts). A bare `npx sst deploy` sees only the
    // shell plus any repo-root `.env` / `.env.<stage>` (SST loads those itself),
    // so a setting found in neither falls back to its default.
    //
    // SSH key: SSH_PUBKEY (CI), else the file at SSH_PUBKEY_PATH, else ~/.ssh/vault-cortex.pub.
    // None is individually required — readSshPublicKey errors when the file it picks is missing.
    const sshPubkey = env("SSH_PUBKEY").asString()
    const sshPubkeyPath = env("SSH_PUBKEY_PATH").asString()

    // SSH firewall CIDRs. Comma-separated. Default: open (backward-compat).
    // Set to "none" to block public SSH (Tailscale-only).
    const sshCidrs = env("SSH_CIDRS").asString()

    // MCP port firewall CIDRs. Same format as SSH_CIDRS.
    // Set to "none" to block direct access to port 8000 (use with ORIGIN_URL).
    const mcpPortCidrs = env("MCP_PORT_CIDRS").asString()

    // When set, API Gateway routes through this URL instead of directly to
    // the Lightsail IP on port 8000. Use with a Cloudflare Tunnel, Caddy
    // reverse proxy, or any HTTPS frontend that proxies to localhost:8000.
    const originUrl = env("ORIGIN_URL").asString()

    // The instance's publish address (docker-compose.yml's ports line). This
    // deploy is what routes the gateway, so it refuses a BIND_ADDRESS that
    // would leave the gateway calling a closed public port. A rollback that
    // clears ORIGIN_URL before the instance drops BIND_ADDRESS then stops
    // here, before any resource changes. CI passes the repo Variable.
    const bindAddress = env("BIND_ADDRESS").asString()

    if (closesPublicPortWithoutOrigin({ bindAddress, originUrl })) {
      throw new Error(
        `BIND_ADDRESS=${bindAddress} takes port 8000 off the instance's public address, but ORIGIN_URL is empty, so API Gateway would call that address. Set ORIGIN_URL, or first remove BIND_ADDRESS and redeploy the instance (DEPLOY.md, Port 8000 Hardening, Rollback).`,
      )
    }

    // ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED=true: API Gateway presents a Cloudflare
    // Access service token (the OriginAccessClientId / OriginAccessClientSecret
    // secrets) to the ORIGIN_URL host on every request, so an Access policy
    // on that host can admit the gateway alone.
    //
    // Ignored without ORIGIN_URL — there is no host to present it to, and a
    // rollback deploy blanks ORIGIN_URL on the command line without having
    // to unset this flag too.
    //
    // Compared as a string, like the other optional vars here: CI passes an
    // unset repo Variable as "", which env-var's default() does not cover
    // and asBool() rejects.
    const originAccessServiceTokenEnabled =
      Boolean(originUrl) &&
      env("ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED").asString()?.toLowerCase() === "true"

    // Optional custom domain on API Gateway (e.g. mcp.example.com). The
    // auto-generated execute-api URL keeps answering beside it unless
    // DISABLE_EXECUTE_API_ENDPOINT closes it. DNS stays external (any provider):
    // SST only creates the API Gateway domain + mapping from an existing
    // ACM cert — after deploy, point a CNAME from the domain to the
    // gateway's target hostname (see DEPLOY.md § Custom Domain for the
    // aws CLI command). CUSTOM_DOMAIN_CERT_ARN must be an ISSUED
    // certificate in the API's region covering the name (wildcard or exact).
    const customDomain = env("CUSTOM_DOMAIN").asString()
    const customDomainCertArn = env("CUSTOM_DOMAIN_CERT_ARN").asString()

    // DISABLE_EXECUTE_API_ENDPOINT=true: the gateway stops answering on its
    // default execute-api hostname, so clients must use the custom domain.
    //
    // CUSTOM_DOMAIN_TRUSTSTORE_URI: the custom domain requires a client
    // certificate signed by an authority in this S3 file. With both set, a CDN
    // that holds such a certificate is the only way in (DEPLOY.md § Refuse
    // clients that skip the CDN).
    const gatewayDomain = resolveGatewayDomain({
      customDomain,
      customDomainCertArn,
      customDomainTruststoreUri: env("CUSTOM_DOMAIN_TRUSTSTORE_URI").asString(),
      disableExecuteApiEndpointSetting: env("DISABLE_EXECUTE_API_ENDPOINT").asString(),
    })

    // Must match PUBLIC_URL in the instance .env: the Lambda authorizer
    // verifies each JWT's issuer and audience against this value, and
    // Express mints them from that one. Unset, resolvePublicUrl() below
    // derives it, so a first deploy needs no value.
    const publicUrlOverride = env("PUBLIC_URL").asString()

    // A bare hostname or a non-http(s) scheme (whose origin is "null")
    // can never match a minted token, so it would 403 every client at
    // runtime — fail the deploy instead.
    const parsedPublicUrlOverride = publicUrlOverride ? URL.parse(publicUrlOverride) : undefined

    const publicUrlIsHttp =
      parsedPublicUrlOverride?.protocol === "https:" ||
      parsedPublicUrlOverride?.protocol === "http:"

    if (publicUrlOverride && !publicUrlIsHttp) {
      throw new Error("PUBLIC_URL must be an absolute http(s) URL, e.g. https://mcp.example.com")
    }

    // Credentials in the URL would be minted into every token's `iss`
    // claim and served by the discovery documents — fail the deploy.
    const publicUrlHasCredentials = parsedPublicUrlOverride
      ? urlHasCredentials(parsedPublicUrlOverride)
      : false

    if (publicUrlHasCredentials) {
      throw new Error("PUBLIC_URL must not contain credentials (user:password@)")
    }

    const expandHome = (path: string): string =>
      path.startsWith("~/") ? `${homedir()}${path.slice(1)}` : path

    /**
     * Resolve the SSH public key to upload to Lightsail.
     * Resolution order:
     *   1. SSH_PUBKEY env var (literal key contents) — for CI / GH Actions.
     *   2. SSH_PUBKEY_PATH env var (path) — for local overrides.
     *   3. ~/.ssh/vault-cortex.pub, only when SSH_PUBKEY_PATH is unset —
     *      dedicated deploy key (same key local + CI).
     */
    const readSshPublicKey = (): string => {
      if (sshPubkey) return sshPubkey
      const keyPath = expandHome(sshPubkeyPath || "~/.ssh/vault-cortex.pub")

      if (existsSync(keyPath)) return readFileSync(keyPath, "utf8").trim()
      throw new Error(
        `No SSH public key found. Tried env SSH_PUBKEY, then ${keyPath}. ` +
          `Generate a dedicated deploy key:\n` +
          `  ssh-keygen -t ed25519 -f ~/.ssh/vault-cortex -C vault-cortex-deploy\n` +
          `Or set SSH_PUBKEY_PATH / SSH_PUBKEY to override.`,
      )
    }

    // ── Secrets ────────────────────────────────────────────────────
    // Set once, then deploy:
    //   npm run sst -- secret set McpAuthToken "$(openssl rand -hex 32)"
    //   npm run deploy
    //
    // SST encrypts to S3 in your account. Names MUST be PascalCase.
    // OBSIDIAN_AUTH_TOKEN and VAULT_NAME are NOT SST secrets — they
    // flow to Docker containers via the .env file (local) or GitHub
    // secrets (CI). See deploy.yml and .env.example.
    // ──────────────────────────────────────────────────────────────
    const mcpAuthToken = new sst.Secret("McpAuthToken")
    const originAccessClientId = originAccessServiceTokenEnabled
      ? new sst.Secret("OriginAccessClientId")
      : undefined
    const originAccessClientSecret = originAccessServiceTokenEnabled
      ? new sst.Secret("OriginAccessClientSecret")
      : undefined

    // ── SSH key pair ──────────────────────────────────────────────
    // Uses a dedicated deploy key (~/.ssh/vault-cortex.pub) shared
    // by local dev and CI. Both sides use the same key so `sst
    // deploy` never sees a key change and never replaces the VM.
    //
    // Setup: ssh-keygen -t ed25519 -f ~/.ssh/vault-cortex -C vault-cortex-deploy
    // CI:    store the public key as SSH_PUBKEY secret, private as SSH_PRIVATE_KEY.
    //
    // GOTCHA #1: Changing the public key FORCES AN INSTANCE REPLACE.
    //            The VM is destroyed and recreated, wiping Docker
    //            volumes and /opt/vault-cortex. The StaticIp survives.
    // GOTCHA #2: Lightsail resource names are unique ACROSS RESOURCE
    //            TYPES within a region. The `-key` suffix avoids
    //            colliding with the instance name.
    // ──────────────────────────────────────────────────────────────
    const keyPair = new aws.lightsail.KeyPair("VaultCortexKey", {
      name: `vault-cortex-key-${$app.stage}`,
      publicKey: readSshPublicKey(),
    })

    // ── Lightsail ─────────────────────────────────────────────────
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
    // `retainOnDelete` orphans the AWS resource if SST ever does decide
    // to delete it (e.g. `sst remove` once `protect` is cleared) instead of
    // actually destroying. The app-level `removal: "retain"` keeps only data
    // stores (S3, DynamoDB), so it does not cover the VM.
    //
    // GOTCHA #1: Changing bundleId or keyPairName WOULD normally replace
    //            the instance (userData would too, but ignoreChanges below
    //            makes deploys skip it). With protect:true,
    //            Pulumi refuses and the deploy fails loudly. For
    //            bundle upgrades, use a snapshot-based upgrade
    //            (preserves all state) then reconcile SST state
    //            afterward — see RECOVERY.md.
    // GOTCHA #2: The deploy-key convention above keeps keyPairName
    //            stable across local and CI deploys.
    // GOTCHA #3: userData is visible via get-instance API/console.
    //            Don't bake secrets here — pull from SSM at boot instead.
    // ──────────────────────────────────────────────────────────────
    const instance = new aws.lightsail.Instance(
      "VaultCortexVm",
      {
        name: `vault-cortex-${$app.stage}`,
        availabilityZone: `${awsRegion}a`,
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
        tags: { Project: "vault-cortex", Stage: $app.stage, ManagedBy: "sst" },
      },
      {
        protect: true,
        retainOnDelete: true,
        // Lightsail treats userData and blueprintId as create-time-only
        // properties. Changing either triggers a full instance replacement
        // (not an in-place update). After a snapshot-based bundle upgrade
        // or an in-place OS update, these values in Pulumi state won't
        // match the config — ignore them so deploys stay clean.
        ignoreChanges: ["userData", "blueprintId"],
      },
    )

    const staticIp = new aws.lightsail.StaticIp("VaultCortexIp", {
      name: `vault-cortex-ip-${$app.stage}`,
    })

    new aws.lightsail.StaticIpAttachment("VaultCortexIpAttach", {
      staticIpName: staticIp.name,
      instanceName: instance.name,
    })

    /** RFC 5737 TEST-NET — no real source IP matches this CIDR. */
    const NON_ROUTABLE_CIDR = "192.0.2.1/32"
    const OPEN_TO_ALL = ["0.0.0.0/0"]

    /**
     * Parse a CIDR env var into a firewall allowlist.
     * - undefined → open to all
     * - "none" → non-routable CIDR (blocks all public access)
     * - "a/b,c/d" → split into individual CIDRs
     *
     * Host-level services (tunnels, VPNs) bypass the Lightsail firewall.
     */
    const parseCidrs = (raw: string | undefined): string[] => {
      if (!raw) return OPEN_TO_ALL
      if (raw.toLowerCase() === "none") return [NON_ROUTABLE_CIDR]
      return raw.split(",").map((cidr) => cidr.trim())
    }

    const sshFirewallCidrs = parseCidrs(sshCidrs)
    const mcpFirewallCidrs = parseCidrs(mcpPortCidrs)

    // GOTCHA: port_info is ForceNew in the Pulumi/Terraform provider.
    // Adding or removing entries triggers a REPLACEMENT, and the
    // default create-before-delete order wipes newly created ports
    // (PutInstancePublicPorts is a replace-all API). pulumi/pulumi-aws#1511.
    // Two defenses:
    //   1. Always keep both entries — "none" changes cidrs only (not ForceNew).
    //   2. deleteBeforeReplace — if replacement is ever triggered,
    //      delete runs first so create sets the final state.
    new aws.lightsail.InstancePublicPorts(
      "VaultCortexPorts",
      {
        instanceName: instance.name,
        portInfos: [
          {
            protocol: "tcp",
            fromPort: 22,
            toPort: 22,
            cidrs: sshFirewallCidrs,
          },
          // MCP_PORT_CIDRS controls who can reach port 8000 directly.
          // With ORIGIN_URL set (tunnel/proxy), set MCP_PORT_CIDRS=none
          // to block direct access — traffic flows through the tunnel.
          // Without ORIGIN_URL, 0.0.0.0/0 is the default (API GW needs it).
          {
            protocol: "tcp",
            fromPort: 8000,
            toPort: 8000,
            cidrs: mcpFirewallCidrs,
          },
        ],
      },
      // Prevents create-before-delete from wiping ports. See GOTCHA above.
      { deleteBeforeReplace: true },
    )

    const api = new sst.aws.ApiGatewayV2("VaultCortexApi", {
      domain: gatewayDomain.domain,
      // CloudWatch retention for the gateway access log (the authorizer's
      // log group below matches). SST defaults to 1 month, which caps how
      // far back an auth audit can look; a year of them is about 100 MB.
      accessLog: { retention: "1 year" },
      transform: {
        api: { disableExecuteApiEndpoint: gatewayDomain.disableExecuteApiEndpoint },
        // Undefined removes the certificate requirement from a live domain.
        domainName: { mutualTlsAuthentication: gatewayDomain.mutualTlsAuthentication },
        stage: {
          // Stage throttle: 20 req/sec, 40 burst. GOTCHA: throttlingRateLimit
          // and throttlingBurstLimit must BOTH be set — partial config is
          // interpreted as 0 and rejects all traffic (pulumi/pulumi-aws#2363).
          defaultRouteSettings: {
            throttlingRateLimit: 20,
            throttlingBurstLimit: 40,
          },
        },
      },
    })

    /**
     * The same precedence as resolvePublicUrl in scripts/instance-env.ts
     * (laptop lightsail:up) and deploy.yml's "Resolve public URL" step (CI):
     * the Lambda rejects tokens minted for any other URL.
     */
    const resolvePublicUrl = (): $util.Output<string> => {
      if (publicUrlOverride) return $output(publicUrlOverride)
      if (customDomain) return $output(`https://${customDomain}`)
      return api.url
    }

    // Pulumi generates the parameter's name, so stages never share one.
    const serverTokenParameter = new aws.ssm.Parameter("VaultCortexServerToken", {
      type: "SecureString",
      value: mcpAuthToken.value,
    })

    // Bearer-token validation on protected routes only; the OAuth discovery
    // paths are separate unauthenticated routes below. Verification details:
    // src/functions/authorizer.ts.
    const authorizer = api.addAuthorizer({
      name: "bearer-auth",
      lambda: {
        function: {
          handler: "src/functions/authorizer.handler",
          // Holds the parameter's name, never the token, because AWS prints this
          // environment whenever it lists functions.
          environment: {
            // The version makes a new token restart the function, which reads
            // the token only once.
            MCP_AUTH_TOKEN_PARAMETER: $interpolate`${serverTokenParameter.name}:${serverTokenParameter.version}`,
            PUBLIC_URL: resolvePublicUrl(),
          },
          // Decrypting needs no permission of its own: the parameter uses the
          // account's default SSM key, which serves whoever may read it.
          permissions: [{ actions: ["ssm:GetParameter"], resources: [serverTokenParameter.arn] }],
          // The newest Node.js runtime SST's types accept. ci.yml runs this
          // function's tests on the same major, so change both together.
          runtime: "nodejs24.x",
          timeout: "5 seconds",
          // With the AWS client loaded, the function uses about 110 MB, too close
          // to a 128 MB limit.
          memory: "256 MB",
          logging: { retention: "1 year" },
        },
        // Registering the Authorization header as the identity source makes
        // API Gateway answer tokenless requests with an automatic 401 — the
        // status MCP clients need to start the OAuth flow (that response has
        // no WWW-Authenticate, so clients use the RFC 9728 default
        // discovery location, https://www.rfc-editor.org/rfc/rfc9728#section-3).
        // A Lambda deny is a fixed 403 they treat as a broken server.
        // SST fills this field with a default when omitted.
        identitySources: ["$request.header.Authorization"],
      },
    })

    /**
     * ORIGIN_URL: when set, API GW routes through a tunnel/proxy (HTTPS)
     * instead of directly to the Lightsail IP (plaintext HTTP). Pair with
     * MCP_PORT_CIDRS=none to close port 8000 on the firewall.
     */
    const target = (path: string) =>
      originUrl ? `${originUrl}${path}` : $interpolate`http://${staticIp.ipAddress}:8000${path}`

    // Parameter mappings on every integration. The service-token headers use
    // `overwrite:`, so a client-supplied copy of either header is replaced,
    // never joined. gatewayDomain.requestParameters removes CDN-Client-IP
    // while the custom domain requires no client certificate.
    const originAccessParameters: Record<string, $util.Input<string>> = originAccessClientId &&
    originAccessClientSecret
      ? {
          "overwrite:header.CF-Access-Client-Id": originAccessClientId.value,
          "overwrite:header.CF-Access-Client-Secret": originAccessClientSecret.value,
        }
      : {}

    const routeTransform: sst.aws.ApiGatewayV2RouteArgs["transform"] = {
      integration: {
        requestParameters: { ...originAccessParameters, ...gatewayDomain.requestParameters },
      },
    }

    // ── Open routes — no authorizer ──────────────────────────────
    // OAuth discovery/flow endpoints must be reachable unauthenticated
    // (MCP/OAuth spec). Express owns their logic — DCR, consent, token
    // validation, and 5 req/min rate limiting. API Gateway always picks
    // the most specific matching route, so these win over the protected
    // catch-alls below regardless of declaration order.
    for (const path of ["/authorize", "/token", "/register", "/revoke", "/healthz"]) {
      api.routeUrl(`ANY ${path}`, target(path), {
        transform: routeTransform,
      })
    }
    api.routeUrl("ANY /.well-known/{proxy+}", target("/.well-known/{proxy}"), {
      transform: routeTransform,
    })
    // Opens the dashboard's former address too, /oauth/sign-ins.
    api.routeUrl("ANY /oauth/{proxy+}", target("/oauth/{proxy}"), {
      transform: routeTransform,
    })
    // The dashboard signs its owner in itself, in a browser, which sends no
    // bearer token. {proxy+} doesn't match the bare path, so that has a route
    // of its own.
    api.routeUrl("ANY /dashboard", target("/dashboard"), {
      transform: routeTransform,
    })
    api.routeUrl("ANY /dashboard/{proxy+}", target("/dashboard/{proxy}"), {
      transform: routeTransform,
    })
    // An upload link's one-time code is its credential, sent as a bearer
    // header the Lambda authorizer would refuse. With UPLOAD_LINKS_ENABLED
    // unset the server mounts no /upload, so this route answers 404 there.
    // API Gateway's 10 MB payload limit and 30-second integration timeout
    // bound an upload through this route.
    api.routeUrl("PUT /upload", target("/upload"), {
      transform: routeTransform,
    })

    // ── Protected routes — Lambda authorizer ─────────────────────
    // GOTCHA: {proxy+} matches one-or-more path segments but NOT
    // the bare root "/". You need both routes.
    api.routeUrl("ANY /{proxy+}", target("/{proxy}"), {
      auth: { lambda: authorizer.id },
      transform: routeTransform,
    })
    api.routeUrl("ANY /", target(""), {
      auth: { lambda: authorizer.id },
      transform: routeTransform,
    })

    // Deliberately NOT outputs: the Lightsail IP and the custom domain's
    // CNAME target. SST prints outputs at the end of every deploy — in CI
    // that means public Actions logs. Fetch them from AWS instead:
    //   aws lightsail get-static-ip --static-ip-name vault-cortex-ip-<stage> \
    //     --query staticIp.ipAddress --output text
    //   aws apigatewayv2 get-domain-name --domain-name <CUSTOM_DOMAIN> \
    //     --query 'DomainNameConfigurations[0].ApiGatewayDomainName' --output text
    return {
      apiUrl: api.url,
    }
  },
})
