import { describe, it, expect, vi, onTestFinished } from "vitest"
import { createServer, type ServerResponse } from "node:http"
import { json } from "node:stream/consumers"
import { createSsmParameterStore } from "../ssm-parameter-store.js"

const PARAMETER_NAME = "VaultCortexServerToken-abc1234:3"

type Answer = (response: ServerResponse) => void

const valueAnswer =
  (value: string): Answer =>
  (response) => {
    response.setHeader("Content-Type", "application/x-amz-json-1.1")
    response.end(
      JSON.stringify({ Parameter: { Name: "VaultCortexServerToken-abc1234", Value: value } }),
    )
  }

const refusalAnswer: Answer = (response) => {
  response.statusCode = 400
  response.setHeader("Content-Type", "application/x-amz-json-1.1")
  response.end(JSON.stringify({ __type: "AccessDeniedException", message: "not allowed" }))
}

/** A stand-in for Parameter Store that the real AWS client calls over HTTP.
 *  It gives the answers in order, and the last one again after that. */
const startParameterStore = async (
  answers: readonly [Answer, ...Answer[]],
): Promise<{ requests: ReadonlyArray<{ target: unknown; body: unknown }> }> => {
  const requests: { target: unknown; body: unknown }[] = []
  const server = createServer(async (request, response) => {
    const answer = answers[requests.length] ?? answers.at(-1)
    requests.push({ target: request.headers["x-amz-target"], body: await json(request) })
    answer?.(response)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    vi.unstubAllEnvs()
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()

  if (!address || typeof address === "string") {
    throw new Error("expected a TCP address from a listening server")
  }
  vi.stubEnv("AWS_ENDPOINT_URL_SSM", `http://127.0.0.1:${address.port}`)
  vi.stubEnv("AWS_REGION", "us-east-1")
  vi.stubEnv("AWS_ACCESS_KEY_ID", "test-key-id")
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test-key")
  return { requests }
}

describe("createSsmParameterStore", () => {
  it("asks for the named version, decrypted, and returns its value", async () => {
    const { requests } = await startParameterStore([valueAnswer("the-value")])

    const value = await createSsmParameterStore().getValue(PARAMETER_NAME)

    expect(value).toBe("the-value")
    expect(requests).toEqual([
      {
        target: "AmazonSSM.GetParameter",
        body: { Name: PARAMETER_NAME, WithDecryption: true },
      },
    ])
  })

  it("answers later reads from memory", async () => {
    const { requests } = await startParameterStore([
      valueAnswer("the-value"),
      valueAnswer("a-second-answer"),
    ])
    const ssmParameterStore = createSsmParameterStore()
    await ssmParameterStore.getValue(PARAMETER_NAME)

    const value = await ssmParameterStore.getValue(PARAMETER_NAME)

    expect(value).toBe("the-value")
    expect(requests.map((request) => request.target)).toEqual(["AmazonSSM.GetParameter"])
  })

  it("caches the value of each parameter it has read", async () => {
    const { requests } = await startParameterStore([
      valueAnswer("first-value"),
      valueAnswer("second-value"),
      valueAnswer("an-extra-answer"),
    ])
    const ssmParameterStore = createSsmParameterStore()
    const readValues = [
      await ssmParameterStore.getValue("first-parameter:1"),
      await ssmParameterStore.getValue("second-parameter:1"),
    ]

    const valuesReadAgain = [
      await ssmParameterStore.getValue("first-parameter:1"),
      await ssmParameterStore.getValue("second-parameter:1"),
    ]

    expect(readValues).toEqual(["first-value", "second-value"])
    expect(valuesReadAgain).toEqual(["first-value", "second-value"])
    expect(requests.map((request) => request.body)).toEqual([
      { Name: "first-parameter:1", WithDecryption: true },
      { Name: "second-parameter:1", WithDecryption: true },
    ])
  })

  it("reads again after a refused read", async () => {
    await startParameterStore([refusalAnswer, valueAnswer("the-value")])
    const ssmParameterStore = createSsmParameterStore()
    await expect(ssmParameterStore.getValue(PARAMETER_NAME)).rejects.toMatchObject({
      name: "AccessDeniedException",
      message: "not allowed",
    })

    const value = await ssmParameterStore.getValue(PARAMETER_NAME)

    expect(value).toBe("the-value")
  })

  it("refuses a parameter with no value", async () => {
    await startParameterStore([valueAnswer("")])

    const reading = createSsmParameterStore().getValue(PARAMETER_NAME)

    await expect(reading).rejects.toThrow(new Error("the parameter has no value"))
  })

  it(
    "gives up after 3 seconds when Parameter Store never answers",
    { timeout: 10_000 },
    async () => {
      const { requests } = await startParameterStore([() => {}])
      const startedAt = performance.now()

      const reading = createSsmParameterStore().getValue(PARAMETER_NAME)

      await expect(reading).rejects.toMatchObject({ name: "AbortError" })
      const elapsedMs = performance.now() - startedAt
      // Inside the 10 seconds Lambda gives a first start, so its log shows why the
      // read failed.
      expect(elapsedMs).toBeGreaterThan(2_900)
      expect(elapsedMs).toBeLessThan(4_500)
      expect(requests.map((request) => request.target)).toEqual(["AmazonSSM.GetParameter"])
    },
  )
})
