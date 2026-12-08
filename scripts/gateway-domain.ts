/**
 * Decides which hostnames API Gateway answers on, from the deploy settings.
 * sst.config.ts cannot be imported into a test (its globals come from SST), so
 * the rules live here and it applies the result.
 */

type GatewayDomain = {
  /** The `domain` argument of sst.aws.ApiGatewayV2. Undefined keeps the default hostname only. */
  domain: { name: string; dns: false; cert: string } | undefined
  /** True stops the gateway answering on its default execute-api hostname. */
  disableExecuteApiEndpoint: boolean
}

/**
 * Throws on a combination that would leave clients without a hostname to use.
 * CI passes an unset secret or Variable as "", which counts as unset here.
 */
export const resolveGatewayDomain = ({
  customDomain,
  customDomainCertArn,
  disableExecuteApiEndpoint,
}: {
  customDomain: string | undefined
  customDomainCertArn: string | undefined
  /** The DISABLE_EXECUTE_API_ENDPOINT value; only "true", in any letter case, turns it on. */
  disableExecuteApiEndpoint: string | undefined
}): GatewayDomain => {
  const closesDefaultHostname = disableExecuteApiEndpoint?.toLowerCase() === "true"

  if (!customDomain) {
    if (closesDefaultHostname) {
      throw new Error(
        "DISABLE_EXECUTE_API_ENDPOINT requires CUSTOM_DOMAIN — without a " +
          "custom domain the API would have no hostname left.",
      )
    }
    return { domain: undefined, disableExecuteApiEndpoint: false }
  }

  if (!customDomainCertArn) {
    throw new Error(
      "CUSTOM_DOMAIN requires CUSTOM_DOMAIN_CERT_ARN — the ARN of an " +
        "ISSUED ACM certificate (in this API's region) covering that domain.",
    )
  }

  return {
    // dns: false — SST skips DNS record creation (records live with the
    // external DNS provider) and requires the pre-issued cert instead of
    // provisioning one.
    domain: { name: customDomain, dns: false, cert: customDomainCertArn },
    disableExecuteApiEndpoint: closesDefaultHostname,
  }
}
