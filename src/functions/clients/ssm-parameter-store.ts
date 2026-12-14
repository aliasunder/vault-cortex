/** Client for AWS Systems Manager (SSM) Parameter Store. */

import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm"

/** Covers every retry the AWS client makes, and leaves the authorizer time to
 *  answer inside the timeout sst.config.ts gives it. */
const READ_DEADLINE_MS = 3_000

/**
 * Builds a client that asks SSM for a parameter once and keeps its value for as
 * long as the Lambda environment lives.
 * - A kept value cannot go stale when the name ends in a version, as `name:3`
 *   does, because the value of a version never changes.
 * - A failed read is not kept, so the next call reads again.
 */
export const createSsmParameterStore = (): {
  getValue: (parameterName: string) => Promise<string>
} => {
  const ssmClient = new SSMClient({})
  // Reassigned by a read that succeeds.
  let kept: { parameterName: string; value: string } | undefined

  return {
    getValue: async (parameterName) => {
      if (kept?.parameterName === parameterName) return kept.value

      const { Parameter: parameter } = await ssmClient.send(
        new GetParameterCommand({ Name: parameterName, WithDecryption: true }),
        { abortSignal: AbortSignal.timeout(READ_DEADLINE_MS) },
      )

      if (!parameter?.Value) throw new Error("the parameter has no value")

      kept = { parameterName, value: parameter.Value }
      return kept.value
    },
  }
}
