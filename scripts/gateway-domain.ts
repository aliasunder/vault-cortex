/**
 * Decides which hostnames API Gateway answers on and whether clients need a
 * certificate, from the deploy settings. sst.config.ts cannot be imported into
 * a test (its globals come from SST), so the rules live here and it applies the
 * result.
 */

type GatewayDomain = {
  /** The `domain` argument of sst.aws.ApiGatewayV2. Undefined keeps the default hostname only. */
  domain: { name: string; dns: false; cert: string } | undefined
  /** True stops the gateway answering on its default execute-api hostname. */
  disableExecuteApiEndpoint: boolean
  /** Set, the custom domain refuses clients without a certificate that the S3 file's authorities signed. */
  mutualTlsAuthentication: { truststoreUri: string } | undefined
}

/**
 * Throws on a combination that would leave clients without a hostname to use,
 * or leave one open that the settings mean to lock. CI passes an unset secret
 * or Variable as "", which counts as unset here.
 */
export const resolveGatewayDomain = ({
  customDomain,
  customDomainCertArn,
  customDomainTruststoreUri,
  disableExecuteApiEndpointSetting,
}: {
  customDomain: string | undefined
  customDomainCertArn: string | undefined
  customDomainTruststoreUri: string | undefined
  /** The DISABLE_EXECUTE_API_ENDPOINT value; only "true", in any letter case, turns it on. */
  disableExecuteApiEndpointSetting: string | undefined
}): GatewayDomain => {
  const closesDefaultHostname = disableExecuteApiEndpointSetting?.toLowerCase() === "true"

  if (customDomainTruststoreUri && !closesDefaultHostname) {
    throw new Error(
      "CUSTOM_DOMAIN_TRUSTSTORE_URI requires DISABLE_EXECUTE_API_ENDPOINT=true — " +
        "the default execute-api hostname would still accept clients without a " +
        "certificate. To reopen that hostname, clear CUSTOM_DOMAIN_TRUSTSTORE_URI first.",
    )
  }

  if (closesDefaultHostname && !customDomain) {
    throw new Error(
      "DISABLE_EXECUTE_API_ENDPOINT requires CUSTOM_DOMAIN — without a " +
        "custom domain the API would have no hostname left.",
    )
  }

  if (!customDomain) {
    return {
      domain: undefined,
      disableExecuteApiEndpoint: false,
      mutualTlsAuthentication: undefined,
    }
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
    mutualTlsAuthentication: customDomainTruststoreUri
      ? { truststoreUri: customDomainTruststoreUri }
      : undefined,
  }
}
