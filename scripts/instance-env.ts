/**
 * Rules for the instance .env that a laptop deploy ships (scripts/dev.ts
 * lightsail:up), some of which the gateway's deploy applies too.
 *
 * PUBLIC_URL is the one value both sides hold: the server mints tokens for it
 * and the Lambda authorizer refuses tokens minted for any other address. Three
 * places resolve it, in the same order:
 * - resolvePublicUrl below, for laptop deploys
 * - infra/settings.ts with infra/index.ts, for the authorizer, where the last
 *   step is the gateway resource's own address
 * - the deploy workflows' "Resolve public URL" step, for CI
 *
 * CI and this script have no reference to the gateway resource, so they find
 * it with the JMESPath query below.
 */

type PublicUrlSource = "PUBLIC_URL" | "CUSTOM_DOMAIN" | "API Gateway"

/**
 * JMESPath picking the newest API Gateway whose name carries the stage's
 * prefix — an API left over from an earlier deploy can carry the same
 * prefix, and picking it would bind tokens to a gateway the Lambda no
 * longer fronts. CI's deploy workflows embed the same expression (with the
 * `${PULUMI_STACK}` shell variable); the parity test in instance-env.test.ts
 * fails when the two copies diverge.
 */
export const gatewayApiEndpointQuery = (stage: string): string => {
  return `sort_by(Items[?starts_with(Name, 'vault-cortex-${stage}-VaultCortexApi')], &CreatedDate)[-1].ApiEndpoint`
}

export type ResolvedPublicUrl = {
  url: string
  source: PublicUrlSource
}

export const resolvePublicUrl = ({
  publicUrl,
  customDomain,
  queryGatewayUrl,
}: {
  publicUrl: string | undefined
  customDomain: string | undefined
  // A thunk so the aws CLI is only invoked when neither value is set.
  queryGatewayUrl: () => string
}): ResolvedPublicUrl => {
  if (publicUrl) return { url: publicUrl, source: "PUBLIC_URL" }
  if (customDomain) return { url: `https://${customDomain}`, source: "CUSTOM_DOMAIN" }

  const gatewayUrl = queryGatewayUrl()

  // `aws --output text` prints the literal "None" for an empty query result.
  if (!gatewayUrl || gatewayUrl === "None") {
    throw new Error(
      "could not resolve the public URL from PUBLIC_URL, CUSTOM_DOMAIN, or the API Gateway",
    )
  }
  return { url: gatewayUrl, source: "API Gateway" }
}

/**
 * True when BIND_ADDRESS is a loopback address while ORIGIN_URL is empty:
 * 127.0.0.0/8, or ::1, which Docker publishes on only when written `[::1]`.
 * API Gateway then calls the instance's public address, where nothing
 * answers, so every request would fail. Only loopback is refused because
 * only loopback is certain to close that path: the deploy can't tell which
 * interface the gateway's traffic arrives on, and a bind to the instance's
 * private address still answers through the public IP.
 */
export const gatewayWouldCallClosedPort = ({
  bindAddress,
  originUrl,
}: {
  bindAddress: string | undefined
  originUrl: string | undefined
}): boolean => {
  if (!bindAddress || originUrl) return false

  return bindAddress.startsWith("127.") || bindAddress === "::1" || bindAddress === "[::1]"
}

/**
 * Returns the .env content with its PUBLIC_URL line set to the resolved
 * value — replaced in place when a line exists (including an empty
 * `PUBLIC_URL=`), appended otherwise. Commented lines are left alone. So is a
 * line in another form, such as `export PUBLIC_URL=`, and the appended line
 * then wins as the last one.
 */
export const envContentWithPublicUrl = ({
  envFileContent,
  publicUrl,
}: {
  envFileContent: string
  publicUrl: string
}): string => {
  const publicUrlLine = `PUBLIC_URL=${publicUrl}`
  const lines = envFileContent.split("\n")
  const hasPublicUrlLine = lines.some((line) => line.startsWith("PUBLIC_URL="))

  if (hasPublicUrlLine) {
    return lines
      .map((line) => {
        if (!line.startsWith("PUBLIC_URL=")) return line
        // Keep a CRLF file's trailing \r so the rewrite doesn't mix endings.
        return line.endsWith("\r") ? `${publicUrlLine}\r` : publicUrlLine
      })
      .join("\n")
  }

  // Match the file's line endings so an appended line doesn't mix LF into a
  // CRLF file — the replace branch preserves the matched line's \r the same way.
  const lineEnding = envFileContent.includes("\r\n") ? "\r\n" : "\n"
  const separator = envFileContent === "" || envFileContent.endsWith(lineEnding) ? "" : lineEnding
  return `${envFileContent}${separator}${publicUrlLine}${lineEnding}`
}

/** The deploy's settings that must not reach the instance: the Pulumi ones,
 *  whose passphrase decrypts the state, and the Cloudflare Access service token
 *  that only API Gateway presents. Others that the instance ignores, such as
 *  SSH_CIDRS, stay in its copy. */
const DEPLOY_ONLY_SETTINGS = [
  "PULUMI_STACK",
  "PULUMI_BACKEND_URL",
  "PULUMI_CONFIG_PASSPHRASE",
  "ORIGIN_ACCESS_CLIENT_ID",
  "ORIGIN_ACCESS_CLIENT_SECRET",
]

/** Matches a line that sets one of them, in every one-line form parseEnv reads:
 *  with leading spaces, `export`, or spaces around the `=`. A commented-out
 *  line matches too, because it can still hold a secret. */
const DEPLOY_ONLY_SETTING_LINE = new RegExp(
  `^\\s*(?:#\\s*)?(?:export\\s+)?(?:${DEPLOY_ONLY_SETTINGS.join("|")})\\s*=`,
)

/** Returns the .env content without the settings the instance has no use for,
 *  so their secrets stay off it. */
export const removeDeployOnlySettings = (envFileContent: string): string => {
  return envFileContent
    .split("\n")
    .filter((line) => !DEPLOY_ONLY_SETTING_LINE.test(line))
    .join("\n")
}
