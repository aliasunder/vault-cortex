/** Tests that upgrading either image preserves the vault, search and an existing sign-in.
 *  - No vault difference is allowed; the sample starts with a memory folder and fresh trash so startup has nothing to write.
 *  - An intended difference must name the starting release version so the exception expires after the next release.
 *  - The real Sync client and stored search vectors are outside this tier. */

import { randomBytes } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { DateTime } from "luxon"
import { beforeAll, describe, expect, inject, it } from "vitest"
import { z } from "zod"
import {
  dockerOrThrow,
  publishedPort,
  runContainer,
  runImageContainer,
  waitForHealthz,
} from "../docker/docker-harness.js"
import { callTool, createTestClient, textContent } from "../integration/test-harness.js"
import {
  authorize,
  isIssuedTokens,
  refresh,
  registerClient,
} from "../integration/helpers/sign-in.js"
import type { IssuedTokens, RegisteredClient } from "../integration/helpers/sign-in.js"
import { mcpStatusWithBearer } from "../integration/helpers/mcp-opening.js"
import { SAMPLE_PATHS, seedSampleVault } from "./helpers/sample-vault.js"
import { readVaultRecord } from "./helpers/vault-record.js"

const AUTH_TOKEN = "upgrade-test-token-of-generated-length-sixty-four-characters-long"
// Two starts and deferred PDF extraction must finish inside the hook's five minutes.
const BOOT_DEADLINE_MS = 120_000
// Deferred PDF work can take twenty seconds; leave room for a loaded runner.
const PDF_DEADLINE_SECONDS = 60
// Other background passes have no stable wire completion signal across releases.
const BACKGROUND_SETTLE_MS = 5_000

type ImageCase = {
  label: string
  image: string
  releasedImage: string
  start: typeof runImageContainer
  extraEnv: Record<string, string>
  extraVolumes: (prefix: string) => string[]
  expectedPaths: ReadonlyArray<string>
}
type UpgradeRun = {
  imageCase: ImageCase
  prefix: string
  volume: string
  boot: (options: { image: string; name: string }) => Promise<number>
}
type ReleasedState = { paths: string[]; client: RegisteredClient; tokens: IssuedTokens }
/** The HTTP status of each step an app takes to stay signed in. */
type RenewedSignIn = {
  refreshStatus: number
  newAccessTokenStatus: number
  nextRefreshStatus: number
}
/** Requests to the new build are kept as settled results, so one that fails
 *  never hides the vault comparison. */
type UpgradeOutcome = {
  before: Record<string, string>
  after: Record<string, string>
  beforeSearchPaths: string[]
  afterSearchPaths: PromiseSettledResult<string[]>
  pdfPaths: PromiseSettledResult<string[]>
  accessStatus: PromiseSettledResult<number>
  renewedSignIn: PromiseSettledResult<RenewedSignIn>
}

const searchPaths = async ({ port, query }: { port: number; query: string }): Promise<string[]> => {
  const client = await createTestClient(port, { bearer: AUTH_TOKEN })
  try {
    const result = await callTool({ client, name: "vault_search", args: { query } })

    if (result.isError) throw new Error(textContent(result))
    const answer = z
      .object({ results: z.array(z.object({ path: z.string() })) })
      .parse(JSON.parse(textContent(result)))
    return answer.results.map((entry) => entry.path)
  } finally {
    await client.close()
  }
}

const searchDeleteAndSignIn = async (port: number): Promise<ReleasedState> => {
  const paths = await searchPaths({ port, query: "amberorchard" })
  const client = await createTestClient(port, { bearer: AUTH_TOKEN })
  try {
    const result = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "delete-me.md" },
    })

    if (result.isError) throw new Error(textContent(result))
  } finally {
    await client.close()
  }

  const registered = await registerClient(port)
  const tokens = await authorize({ port, client: registered, authToken: AUTH_TOKEN })
  return { paths, client: registered, tokens }
}

const waitForPdf = async (port: number): Promise<string[]> => {
  const deadline = DateTime.now().plus({ seconds: PDF_DEADLINE_SECONDS })

  while (DateTime.now() < deadline) {
    const paths = await searchPaths({ port, query: "quartzfalcon" })

    if (paths.includes("reading.pdf")) return paths
    await sleep(500)
  }

  return []
}

/** Refreshes, then uses both new tokens: a server that hands out tokens it did
 *  not store would sign the app out at its next refresh. */
const renewSignIn = async ({
  port,
  client,
  refreshToken,
}: {
  port: number
  client: RegisteredClient
  refreshToken: string
}): Promise<RenewedSignIn> => {
  const response = await refresh({ port, client, refreshToken })
  const answer: unknown = await response.json()

  if (!isIssuedTokens(answer)) {
    throw new Error(`refresh answered ${response.status}: ${JSON.stringify(answer)}`)
  }
  const newAccessTokenStatus = await mcpStatusWithBearer(port, answer.access_token)
  const nextResponse = await refresh({ port, client, refreshToken: answer.refresh_token })
  return {
    refreshStatus: response.status,
    newAccessTokenStatus,
    nextRefreshStatus: nextResponse.status,
  }
}

const stopAndRemove = async (name: string): Promise<void> => {
  await dockerOrThrow(["stop", name])
  await dockerOrThrow(["rm", "-v", name])
}

const runLastRelease = async ({
  imageCase,
  prefix,
  volume,
  boot,
}: UpgradeRun): Promise<{
  released: ReleasedState
  before: Record<string, string>
}> => {
  const oldName = `${prefix}-released`
  const releaseLabel = (
    await dockerOrThrow([
      "image",
      "inspect",
      "-f",
      '{{with index .Config.Labels "org.opencontainers.image.version"}}{{.}}{{end}}',
      imageCase.releasedImage,
    ])
  ).trim()
  const runReleased = async (): Promise<ReleasedState> => {
    try {
      const port = await boot({ image: imageCase.releasedImage, name: oldName })
      const state = await searchDeleteAndSignIn(port)
      await stopAndRemove(oldName)
      return state
    } catch (error) {
      throw new Error(
        `Last release ${releaseLabel || inject("releasedVersion")} (${imageCase.releasedImage}) failed`,
        { cause: error },
      )
    }
  }
  const released = await runReleased()
  const before = await readVaultRecord({ image: imageCase.image, volume, name: `${prefix}-before` })
  return { released, before }
}

const runNewBuild = async ({
  run: { imageCase, prefix, volume, boot },
  released,
  before,
}: {
  run: UpgradeRun
  released: ReleasedState
  before: Record<string, string>
}): Promise<UpgradeOutcome> => {
  const newName = `${prefix}-new`
  const port = await boot({ image: imageCase.image, name: newName })
  const [afterSearchPaths, accessStatus] = await Promise.allSettled([
    searchPaths({ port, query: "amberorchard" }),
    mcpStatusWithBearer(port, released.tokens.access_token),
  ])
  // The refresh comes after the old access token was tried, so it cannot affect that answer.
  const [renewedSignIn, pdfPaths] = await Promise.allSettled([
    renewSignIn({
      port,
      client: released.client,
      refreshToken: released.tokens.refresh_token,
    }),
    waitForPdf(port),
  ])
  await sleep(BACKGROUND_SETTLE_MS)
  await stopAndRemove(newName)
  const after = await readVaultRecord({ image: imageCase.image, volume, name: `${prefix}-after` })
  return {
    before,
    after,
    beforeSearchPaths: released.paths,
    afterSearchPaths,
    pdfPaths,
    accessStatus,
    renewedSignIn,
  }
}

const runUpgrade = async (imageCase: ImageCase): Promise<UpgradeOutcome> => {
  const prefix = `upgrade-${inject("dockerRunId")}-${randomBytes(4).toString("hex")}`
  const volume = `${prefix}-vault`
  const env = {
    MCP_AUTH_TOKEN: AUTH_TOKEN,
    PUBLIC_URL: "http://localhost:8000",
    VAULT_PATH: "/vault",
    INDEX_DB_PATH: "/data/index.db",
    ...imageCase.extraEnv,
  }
  const volumes = [`${volume}:/vault`, `${prefix}-data:/data`, ...imageCase.extraVolumes(prefix)]
  const boot = async ({ image, name }: { image: string; name: string }): Promise<number> => {
    await imageCase.start({
      name,
      image,
      env,
      volumes,
      publishPort: true,
      blockedHosts: ["huggingface.co"],
    })
    const port = await publishedPort(name)
    await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
    return port
  }
  await seedSampleVault({ image: imageCase.image, volume, name: `${prefix}-seed` })
  const run = { imageCase, prefix, volume, boot }
  const { released, before } = await runLastRelease(run)
  return runNewBuild({ run, released, before })
}

const remainingPaths = SAMPLE_PATHS.filter((path) => path !== "delete-me.md")

describe.each<ImageCase>([
  {
    label: "server-only image",
    start: runImageContainer,
    extraEnv: {},
    extraVolumes: () => [],
    expectedPaths: [...remainingPaths, ".trash/delete-me.md"].toSorted(),
    image: inject("localImage"),
    releasedImage: inject("releasedLocalImage"),
  },
  {
    label: "image with Sync",
    start: runContainer,
    extraEnv: {
      OBSIDIAN_AUTH_TOKEN: "fake-sync-token-for-upgrade-tests",
      VAULT_NAME: "upgrade-vault",
      DEVICE_NAME: "upgrade-device",
      OB_STUB_SYNC_EMPTY: "1",
    },
    extraVolumes: (prefix) => [`${prefix}-config:/home/obsidian/.config`],
    expectedPaths: [...remainingPaths, ".obsidian/.sync.lock"].toSorted(),
    image: inject("remoteImage"),
    releasedImage: inject("releasedRemoteImage"),
  },
])("$label", (imageCase) => {
  // The upgrade is expensive and runs once; the tests only read the captured outcome.
  let outcome: UpgradeOutcome

  beforeAll(async () => {
    outcome = await runUpgrade(imageCase)
  })

  it("records every sample path after the last release", () => {
    expect(Object.keys(outcome.before).toSorted()).toEqual(imageCase.expectedPaths)
  })

  it("the vault is exactly as the last release left it", () => {
    expect(outcome.after).toEqual(outcome.before)
  })

  it("a search finds the known note, as it did before the upgrade", () => {
    expect({
      before: outcome.beforeSearchPaths,
      after: outcome.afterSearchPaths,
      pdf: outcome.pdfPaths,
    }).toEqual({
      before: ["Notes/known.md"],
      after: { status: "fulfilled", value: ["Notes/known.md"] },
      pdf: { status: "fulfilled", value: ["reading.pdf"] },
    })
  })

  it("the app's access token still opens a session", () => {
    expect(outcome.accessStatus).toEqual({ status: "fulfilled", value: 200 })
  })

  it("the app's refresh token still brings new tokens that work", () => {
    expect(outcome.renewedSignIn).toEqual({
      status: "fulfilled",
      value: { refreshStatus: 200, newAccessTokenStatus: 200, nextRefreshStatus: 200 },
    })
  })
})
