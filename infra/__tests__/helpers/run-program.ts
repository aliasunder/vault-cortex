import * as pulumi from "@pulumi/pulumi"
import type { Alias } from "@pulumi/pulumi/proto/alias_pb.js"
import type { RegisterResourceRequest } from "@pulumi/pulumi/proto/resource_pb.js"
import { MockMonitor } from "@pulumi/pulumi/runtime/mocks.js"
import { onTestFinished, vi } from "vitest"

/** Every setting infra/settings.ts reads. Each run sets all of them, so a
 *  deployer's own shell can't change a test's result. */
const SETTING_NAMES = [
  "AWS_REGION",
  "BIND_ADDRESS",
  "CUSTOM_DOMAIN",
  "CUSTOM_DOMAIN_CERT_ARN",
  "CUSTOM_DOMAIN_TRUSTSTORE_URI",
  "DISABLE_EXECUTE_API_ENDPOINT",
  "MCP_AUTH_TOKEN",
  "MCP_PORT_CIDRS",
  "ORIGIN_ACCESS_CLIENT_ID",
  "ORIGIN_ACCESS_CLIENT_SECRET",
  "ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED",
  "ORIGIN_URL",
  "PUBLIC_URL",
  "SSH_CIDRS",
  "SSH_PUBKEY",
  "SSH_PUBKEY_PATH",
]

/** What a deploy needs at the least. */
const REQUIRED_SETTINGS = {
  AWS_REGION: "eu-west-2",
  MCP_AUTH_TOKEN: "fake-server-token",
  SSH_PUBKEY: "ssh-ed25519 AAAAfake vault-cortex-deploy",
}

/** Values AWS would generate. Each names its resource, so a test can tell
 *  which one a reference points at. */
const generatedOutputs = (name: string): Record<string, unknown> => ({
  arn: `arn:${name}`,
  invokeArn: `invoke-arn:${name}`,
  executionArn: `execution-arn:${name}`,
  apiEndpoint: `https://${name}.example.com`,
  ipAddress: "203.0.113.10",
  version: 7,
})

export type DeclaredResource = {
  /** The last part of its type, such as `Route`. */
  kind: string
  name: string
  inputs: Record<string, unknown>
  protect: boolean
  retainOnDelete: boolean
  deleteBeforeReplace: boolean
  /** Its own, then what the program's transforms add to every resource. */
  ignoreChanges: string[]
  /** The URNs of the parents it may have in an adopted stage's state. */
  aliasParents: (string | undefined)[]
}

const { specialSecretSig, specialSigKey } = pulumi.runtime

/** Pulumi wraps a secret input in an object that carries a signature. Shows it
 *  as `[secret] <value>`, so an assertion covers both the value and that
 *  Pulumi encrypts it. */
const showSecrets = (inputs: unknown): Record<string, unknown> => {
  return JSON.parse(JSON.stringify(inputs), (_key, value) => {
    return value?.[specialSigKey] === specialSecretSig ? `[secret] ${value.value}` : value
  })
}

/** The mocks only record a transform, so this runs each as a deploy would. */
const findIgnoredChanges = async ({
  request,
  transforms,
}: {
  request: RegisterResourceRequest
  transforms: ReadonlyArray<pulumi.ResourceTransform>
}): Promise<string[]> => {
  // Each transform gets the options that the one before it returned.
  let opts: pulumi.ResourceOptions = { ignoreChanges: request.getIgnorechangesList() }

  for (const transform of transforms) {
    const transformed = await transform({
      custom: request.getCustom(),
      type: request.getType(),
      name: request.getName(),
      props: {},
      opts,
    })

    if (transformed) opts = transformed.opts
  }
  return opts.ignoreChanges ?? []
}

/**
 * Runs infra/index.ts on Pulumi's mocks, with only the given settings beside
 * the required ones, and returns the resources it declares. Nothing reaches AWS.
 */
export const runProgram = async (
  settings: Readonly<Record<string, string>> = {},
): Promise<DeclaredResource[]> => {
  const env: Record<string, string> = { ...REQUIRED_SETTINGS, ...settings }

  for (const name of SETTING_NAMES) vi.stubEnv(name, env[name])

  // The mock monitor receives each resource with its options, which the
  // newResource mock does not see.
  const registerResource = vi.spyOn(MockMonitor.prototype, "registerResource")
  onTestFinished(() => {
    registerResource.mockRestore()
    vi.unstubAllEnvs()
  })
  const transforms: pulumi.ResourceTransform[] = []
  await pulumi.runtime.setMocks(
    {
      newResource: ({ name, inputs }) => ({
        id: `id:${name}`,
        state: { name, ...generatedOutputs(name), ...inputs },
      }),
      call: ({ inputs }) => inputs,
      registerTransform: (transform) => {
        transforms.push(transform)
      },
    },
    "vault-cortex",
    "teststage",
  )

  // The program runs when it is imported, so each run needs a fresh import.
  vi.resetModules()

  try {
    await import("../../index.js")
  } finally {
    // Resources register in the background, also after the program throws.
    await pulumi.runtime.disconnect()
  }

  return Promise.all(
    registerResource.mock.calls.map(async ([request]) => ({
      kind: request.getType().split(":").at(-1),
      name: request.getName(),
      inputs: showSecrets(request.getObject().toJavaScript()),
      protect: request.getProtect(),
      retainOnDelete: request.getRetainondelete(),
      deleteBeforeReplace: request.getDeletebeforereplace(),
      ignoreChanges: await findIgnoredChanges({ request, transforms }),
      aliasParents: request.getAliasesList().map((alias: Alias) => alias.getSpec()?.getParenturn()),
    })),
  )
}
