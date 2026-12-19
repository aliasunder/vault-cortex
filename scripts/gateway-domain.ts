/**
 * Decides which hostnames API Gateway answers on, whether clients need a
 * certificate, and which headers it removes before a request goes on, from
 * the deploy settings. sst.config.ts cannot be imported into a test (its
 * globals come from SST), so the rules live here and it applies the result.
 */

/**
 * The header a CDN writes the visitor's address into, which the server trusts
 * when TRUST_CDN_CLIENT_IP_HEADER is true. Only the client-certificate
 * requirement keeps clients from sending it to the gateway themselves.
 * src/vault-mcp/http/client-ip.ts reads it under the same name.
 */
const CDN_CLIENT_IP_HEADER = "CDN-Client-IP"

/**
 * An API Gateway parameter mapping that removes every copy of the header from
 * the request it forwards
 * (https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-parameter-mapping.html).
 * The mapping's value is unused, but an update that sets it to "" deletes the
 * mapping, so the value is the two-character string '' from AWS's own
 * examples.
 */
const REMOVE_CDN_CLIENT_IP_HEADER = { [`remove:header.${CDN_CLIENT_IP_HEADER}`]: "''" }

type GatewayDomain = {
  /** The `domain` argument of sst.aws.ApiGatewayV2. Undefined keeps the default hostname only. */
  domain: { name: string; dns: false; cert: string } | undefined
  /** True stops the gateway answering on its default execute-api hostname. */
  disableExecuteApiEndpoint: boolean
  /** When set, the custom domain requires a client certificate signed by an authority in the truststore, a PEM file in S3. */
  mutualTlsAuthentication: { truststoreUri: string } | undefined
  /**
   * Parameter mappings every integration applies. Without a client-certificate
   * requirement any client reaches the gateway, so it removes the CDN's
   * visitor-address header before the request goes on.
   */
  requestParameters: Readonly<Record<string, string>>
}

/**
 * Throws when a setting is on without the one it requires. CI passes an unset
 * repo secret or Variable as "", which counts as unset here.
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
        "certificate. To reopen that hostname, clear CUSTOM_DOMAIN_TRUSTSTORE_URI as well.",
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
      requestParameters: REMOVE_CDN_CLIENT_IP_HEADER,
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
    // The check at the top closed the default hostname whenever a truststore
    // is set, so every client then presents the CDN's certificate.
    requestParameters: customDomainTruststoreUri ? {} : REMOVE_CDN_CLIENT_IP_HEADER,
  }
}
