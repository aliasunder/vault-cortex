/** Reads the server token from SSM Parameter Store for the Lambda authorizer. */

import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm"

/** Covers every retry the AWS client makes, and leaves the authorizer time to
 *  answer inside the timeout sst.config.ts gives it. */
const READ_DEADLINE_MS = 3_000

/**
 * Builds a reader that asks Parameter Store once and keeps the token for as
 * long as the Lambda environment lives.
 * - A kept token cannot go stale: the name ends in the parameter's version, so
 *   a new token changes the function's settings, and AWS replaces every
 *   environment.
 * - A failed read is not kept, so the next request reads again.
 */
export const createServerTokenReader = (): ((parameterName: string) => Promise<string>) => {
  const ssmClient = new SSMClient({})
  // Reassigned by a read that succeeds.
  let kept: { parameterName: string; token: string } | undefined

  return async (parameterName) => {
    if (kept?.parameterName === parameterName) return kept.token

    const { Parameter: parameter } = await ssmClient.send(
      new GetParameterCommand({ Name: parameterName, WithDecryption: true }),
      { abortSignal: AbortSignal.timeout(READ_DEADLINE_MS) },
    )

    if (!parameter?.Value) throw new Error("the parameter has no value")

    kept = { parameterName, token: parameter.Value }
    return kept.token
  }
}
