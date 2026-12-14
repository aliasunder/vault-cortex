/** Client for AWS Systems Manager (SSM) Parameter Store. */

import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm"

/** Covers every retry the AWS client makes, and ends inside the 10 seconds Lambda
 *  gives a function's first start, so the log shows why the read failed. */
const READ_DEADLINE_MS = 3_000

/**
 * Builds a client that caches each parameter it reads for as long as the Lambda
 * environment lives.
 * - A cached value cannot go stale when the name ends in a version, as `name:3`
 *   does, because the value of a version never changes.
 * - A failed read is not cached, so the next call reads again.
 */
export const createSsmParameterStore = (): {
  getValue: (parameterName: string) => Promise<string>
} => {
  const ssmClient = new SSMClient({})
  const cachedValues = new Map<string, string>()

  return {
    getValue: async (parameterName) => {
      const cachedValue = cachedValues.get(parameterName)

      if (cachedValue) return cachedValue

      const { Parameter: parameter } = await ssmClient.send(
        new GetParameterCommand({ Name: parameterName, WithDecryption: true }),
        { abortSignal: AbortSignal.timeout(READ_DEADLINE_MS) },
      )

      if (!parameter?.Value) throw new Error("the parameter has no value")

      cachedValues.set(parameterName, parameter.Value)
      return parameter.Value
    },
  }
}
