/**
 * The deploy settings: read and checked once, before index.ts declares a
 * resource, so a deploy that a setting stops has changed nothing.
 * scripts/run-pulumi.ts puts them in the environment from
 * ~/.config/vault-cortex/.env, and in CI the workflow does.
 */

import { readFileSync } from "node:fs"
import envVar from "env-var"

import { expandHome } from "../scripts/expand-home.js"
import { gatewayWouldCallClosedPort } from "../scripts/instance-env.js"
import { parsePublicUrl } from "../src/public-url.js"
import { resolveGatewayDomain, type GatewayDomain } from "./gateway-domain.js"

export type DeploymentSettings = {
  awsRegion: string
  /** MCP_AUTH_TOKEN, which the Lambda authorizer and the server both check against. */
  serverToken: string
  sshPublicKey: string
  /** The addresses the firewall lets reach port 22. */
  sshCidrs: string[]
  /** The addresses the firewall lets reach port 8000. */
  mcpPortCidrs: string[]
  /** Where API Gateway sends requests. Unset, it calls port 8000 on the static IP. */
  originUrl: string | undefined
  /** The Cloudflare Access service token API Gateway presents to originUrl. */
  originAccess: { clientId: string; clientSecret: string } | undefined
  gatewayDomain: GatewayDomain
  /** The address clients use. Unset, it is the gateway's own, which exists only after the deploy. */
  publicUrl: string | undefined
}

const OPEN_TO_ALL = ["0.0.0.0/0"]

/** No real source address is in this RFC 5737 range
 *  (https://www.rfc-editor.org/rfc/rfc5737), so it stands for "nobody". */
const OPEN_TO_NOBODY = ["192.0.2.1/32"]

/**
 * Parses SSH_CIDRS and MCP_PORT_CIDRS: comma-separated CIDRs, or `none`.
 * Tunnels and VPNs on the instance don't pass through this firewall.
 */
const parseFirewallCidrs = (setting: string | undefined): string[] => {
  if (!setting) return OPEN_TO_ALL
  if (setting.toLowerCase() === "none") return OPEN_TO_NOBODY
  return setting.split(",").map((cidr) => cidr.trim())
}

/**
 * The same order as resolvePublicUrl in scripts/instance-env.ts and the
 * workflows' "Resolve public URL" step, which write the server's copy: the
 * authorizer refuses tokens minted for any other address.
 */
const findConfiguredPublicUrl = ({
  publicUrlSetting,
  customDomain,
}: {
  publicUrlSetting: string | undefined
  customDomain: string | undefined
}): string | undefined => {
  if (publicUrlSetting) {
    // Called only to refuse what the server would refuse. The server trims its
    // copy as well.
    parsePublicUrl(publicUrlSetting)
    return publicUrlSetting.trim()
  }
  return customDomain ? `https://${customDomain}` : undefined
}

/** Throws when a required setting is missing, when settings contradict each
 *  other, or when the server would refuse PUBLIC_URL. */
export const loadDeploymentSettings = (env: Readonly<NodeJS.ProcessEnv>): DeploymentSettings => {
  const readRequired = (name: string): string => envVar.from(env).get(name).required().asString()

  // An unset repo secret or Variable reaches the workflow as "", so an empty
  // value counts as unset. env-var's required() already refuses one.
  const readOptional = (name: string): string | undefined => {
    return envVar.from(env).get(name).asString() || undefined
  }

  // A value meant as on that isn't "true" would otherwise leave its protection
  // off, so anything but true or false stops the deploy.
  const readSwitch = (name: string): boolean => {
    const value = readOptional(name)?.toLowerCase()

    if (value === undefined || value === "false") return false
    if (value === "true") return true
    throw new Error(`${name} must be true or false`)
  }

  const originUrl = readOptional("ORIGIN_URL")
  const bindAddress = readOptional("BIND_ADDRESS")

  // BIND_ADDRESS is the instance's setting, read here only for this check. A
  // rollback that clears ORIGIN_URL while the instance still has it would send
  // the gateway to a closed port.
  if (gatewayWouldCallClosedPort({ bindAddress, originUrl })) {
    throw new Error(
      `BIND_ADDRESS=${bindAddress} takes port 8000 off the instance's public address, but ORIGIN_URL is empty, so API Gateway would call that address. Set ORIGIN_URL, or first remove BIND_ADDRESS and redeploy the instance (DEPLOY.md, Port 8000 Hardening, Rollback).`,
    )
  }

  // Without ORIGIN_URL there is no host to present the service token to, and
  // a rollback clears ORIGIN_URL without having to unset this flag too.
  const presentsServiceToken =
    Boolean(originUrl) && readSwitch("ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED")

  // The gateway sends the service token in two headers, which plain http
  // would carry across the network unencrypted.
  if (presentsServiceToken && URL.parse(originUrl ?? "")?.protocol !== "https:") {
    throw new Error(
      "ORIGIN_URL must start with https:// while ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED=true, or the gateway sends the service token unencrypted.",
    )
  }

  const customDomain = readOptional("CUSTOM_DOMAIN")
  const sshPublicKeyPath = expandHome(readOptional("SSH_PUBKEY_PATH") ?? "~/.ssh/vault-cortex.pub")

  return {
    awsRegion: readRequired("AWS_REGION"),
    serverToken: readRequired("MCP_AUTH_TOKEN"),
    // CI passes the key itself; a laptop names the file.
    sshPublicKey: readOptional("SSH_PUBKEY") ?? readFileSync(sshPublicKeyPath, "utf8").trim(),
    sshCidrs: parseFirewallCidrs(readOptional("SSH_CIDRS")),
    mcpPortCidrs: parseFirewallCidrs(readOptional("MCP_PORT_CIDRS")),
    originUrl,
    originAccess: presentsServiceToken
      ? {
          clientId: readRequired("ORIGIN_ACCESS_CLIENT_ID"),
          clientSecret: readRequired("ORIGIN_ACCESS_CLIENT_SECRET"),
        }
      : undefined,
    gatewayDomain: resolveGatewayDomain({
      customDomain,
      customDomainCertArn: readOptional("CUSTOM_DOMAIN_CERT_ARN"),
      customDomainTruststoreUri: readOptional("CUSTOM_DOMAIN_TRUSTSTORE_URI"),
      closesDefaultHostname: readSwitch("DISABLE_EXECUTE_API_ENDPOINT"),
    }),
    publicUrl: findConfiguredPublicUrl({
      publicUrlSetting: readOptional("PUBLIC_URL"),
      customDomain,
    }),
  }
}
