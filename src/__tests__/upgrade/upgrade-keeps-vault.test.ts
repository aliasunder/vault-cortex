/** Tests that upgrading either image preserves the vault, search and an existing sign-in,
 *  which the owner's dashboard then lists.
 *  - No vault difference is allowed; the sample starts with a memory folder and fresh trash so startup has nothing to write.
 *  - An intended difference must name the starting release version so the exception expires after the next release.
 *  - Stored search vectors cross the upgrade; the real Sync client stays outside this tier. */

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
  CLIENT_NAME,
  isIssuedTokens,
  refresh,
  registerClient,
} from "../integration/helpers/sign-in.js"
import type { IssuedTokens, RegisteredClient } from "../integration/helpers/sign-in.js"
import { mcpStatusWithBearer } from "../integration/helpers/mcp-opening.js"
import { SAMPLE_PATHS, seedSampleVault } from "./helpers/sample-vault.js"
import { readVaultRecord } from "./helpers/vault-record.js"

const AUTH_TOKEN = "upgrade-test-token".padEnd(64, "x")
// Each container start has its own readiness deadline.
const BOOT_DEADLINE_MS = 120_000
// Deferred PDF work can take twenty seconds; leave room for a loaded runner.
const PDF_DEADLINE_SECONDS = 60
// The last release first downloads the search models into its data volume.
const MEANING_DEADLINE_SECONDS = 120
// The only text in the sample PDF.
const PDF_WORD = "quartzfalcon"
const KNOWN_NOTE = "Notes/known.md"
// Stands in a comment of the known note. The text that gets vectors leaves comments out,
// so only the keyword index can find it.
const KEYWORD = "vextrolim"
// Shares no word with the known note, so only vectors can find it.
const MEANING_QUESTION = "Which insects fertilize flowering trees?"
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
type FirstResult = { path: string | undefined; searchMode: string }
type SignIn = { client: RegisteredClient; tokens: IssuedTokens }
/** The HTTP status of each step an app takes to stay signed in. */
type RenewedSignIn = {
  refreshStatus: number
  newAccessTokenStatus: number
  nextRefreshStatus: number
}
/** What the owner gets from the dashboard of the new build. */
type OpenedDashboard = { signInStatus: number; pageStatus: number; listsTheApp: boolean }
/** Requests to the new build are kept as settled results, so one that fails
 *  never hides the vault comparison. */
type UpgradeOutcome = {
  before: Record<string, string>
  after: Record<string, string>
  keywordPath: PromiseSettledResult<string | undefined>
  meaningResult: PromiseSettledResult<FirstResult>
  pdfPath: PromiseSettledResult<string | undefined>
  accessStatus: PromiseSettledResult<number>
  renewedSignIn: PromiseSettledResult<RenewedSignIn>
  noteVersions: PromiseSettledResult<NoteVersions>
  openedDashboard: PromiseSettledResult<OpenedDashboard>
}
/** What the new build says about a note it overwrote and then restored. */
type NoteVersions = { textBefore: string; textRestored: string; changes: string[] }

const findFirstResult = async ({
  port,
  query,
}: {
  port: number
  query: string
}): Promise<FirstResult> => {
  const client = await createTestClient(port, { bearer: AUTH_TOKEN })
  try {
    const result = await callTool({ client, name: "vault_search", args: { query, limit: 1 } })

    if (result.isError) throw new Error(textContent(result))
    const answer = z
      .object({ results: z.array(z.object({ path: z.string() })), search_mode: z.string() })
      .parse(JSON.parse(textContent(result)))
    return { path: answer.results.at(0)?.path, searchMode: answer.search_mode }
  } finally {
    await client.close()
  }
}

const findFirstPath = async (params: {
  port: number
  query: string
}): Promise<string | undefined> => {
  const { path } = await findFirstResult(params)
  return path
}

/** Asks until the known note comes first and vectors took part, or throws with the last answer. */
const waitForMeaningSearch = async (port: number): Promise<FirstResult> => {
  const deadline = DateTime.now().plus({ seconds: MEANING_DEADLINE_SECONDS })
  // Replaced on each try, because the error reports the last answer.
  let answer = await findFirstResult({ port, query: MEANING_QUESTION })

  while (answer.searchMode !== "hybrid" || answer.path !== KNOWN_NOTE) {
    if (DateTime.now() > deadline) {
      throw new Error(`search by meaning never found ${KNOWN_NOTE}: ${JSON.stringify(answer)}`)
    }
    await sleep(500)
    answer = await findFirstResult({ port, query: MEANING_QUESTION })
  }

  return answer
}

/** Leaves behind what the upgrade has to keep: stored vectors, a trashed note and a sign-in. */
const useLastRelease = async (port: number): Promise<SignIn> => {
  await waitForMeaningSearch(port)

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
  return { client: registered, tokens }
}

const waitForPdf = async (port: number): Promise<string | undefined> => {
  const deadline = DateTime.now().plus({ seconds: PDF_DEADLINE_SECONDS })

  while (DateTime.now() < deadline) {
    const path = await findFirstPath({ port, query: PDF_WORD })

    if (path === "reading.pdf") return path
    await sleep(500)
  }

  return undefined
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

/** Overwrites the known note and restores it, on a data folder the last release
 *  made. */
const overwriteAndRestore = async (port: number): Promise<NoteVersions> => {
  const client = await createTestClient(port, { bearer: AUTH_TOKEN })
  const callOrThrow = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const result = await callTool({ client, name, args: { path: KNOWN_NOTE, ...args } })

    if (result.isError) throw new Error(textContent(result))
    return textContent(result)
  }
  const listVersions = async (): Promise<Array<{ operation_id: string; tool: string }>> => {
    const answer = z
      .object({ versions: z.array(z.object({ operation_id: z.string(), tool: z.string() })) })
      .parse(JSON.parse(await callOrThrow("vault_list_versions", {})))
    return answer.versions
  }

  try {
    const textBefore = await callOrThrow("vault_read_note", {})
    await callOrThrow("vault_write_note", { body: "Overwritten.", overwrite: true })
    const [overwrite] = await listVersions()
    await callOrThrow("vault_restore_version", { operation_id: overwrite?.operation_id })
    const textRestored = await callOrThrow("vault_read_note", {})
    const versions = await listVersions()
    return { textBefore, textRestored, changes: versions.map(({ tool }) => tool) }
  } finally {
    await client.close()
  }
}

/** Signs in to the dashboard, which keeps its sessions in the database that the last release
 *  made, and opens the list of signed-in apps. */
const openDashboard = async (port: number): Promise<OpenedDashboard> => {
  const address = `http://127.0.0.1:${port}/dashboard/sign-ins`
  const signInAnswer = await fetch(address, {
    method: "POST",
    body: new URLSearchParams({ password: AUTH_TOKEN }),
  })
  const sessionId = signInAnswer.headers.get("x-dashboard-session") ?? ""
  const page = await fetch(address, { headers: { "x-dashboard-session": sessionId } })
  const pageHtml = await page.text()
  return {
    signInStatus: signInAnswer.status,
    pageStatus: page.status,
    listsTheApp: pageHtml.includes(CLIENT_NAME),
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
  signIn: SignIn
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
  const runReleased = async (): Promise<SignIn> => {
    try {
      const port = await boot({ image: imageCase.releasedImage, name: oldName })
      const signIn = await useLastRelease(port)
      await stopAndRemove(oldName)
      return signIn
    } catch (error) {
      throw new Error(
        `Last release ${releaseLabel || inject("releasedVersion")} (${imageCase.releasedImage}) failed`,
        { cause: error },
      )
    }
  }
  const signIn = await runReleased()
  const before = await readVaultRecord({ image: imageCase.image, volume, name: `${prefix}-before` })
  return { signIn, before }
}

const runNewBuild = async ({
  run: { imageCase, prefix, volume, boot },
  signIn,
  before,
}: {
  run: UpgradeRun
  signIn: SignIn
  before: Record<string, string>
}): Promise<UpgradeOutcome> => {
  const newName = `${prefix}-new`
  const port = await boot({ image: imageCase.image, name: newName })
  const [keywordPath, meaningResult, accessStatus] = await Promise.allSettled([
    findFirstPath({ port, query: KEYWORD }),
    waitForMeaningSearch(port),
    mcpStatusWithBearer(port, signIn.tokens.access_token),
  ])
  // The refresh comes after the old access token was tried, so it cannot affect that answer.
  const [renewedSignIn, pdfPath, openedDashboard] = await Promise.allSettled([
    renewSignIn({
      port,
      client: signIn.client,
      refreshToken: signIn.tokens.refresh_token,
    }),
    waitForPdf(port),
    openDashboard(port),
  ])
  await sleep(BACKGROUND_SETTLE_MS)
  await stopAndRemove(newName)
  const after = await readVaultRecord({ image: imageCase.image, volume, name: `${prefix}-after` })
  // On a start of its own, because it changes the note the record above holds
  const secondName = `${prefix}-new-again`
  const secondPort = await boot({ image: imageCase.image, name: secondName })
  const [noteVersions] = await Promise.allSettled([overwriteAndRestore(secondPort)])
  await stopAndRemove(secondName)
  return {
    before,
    after,
    keywordPath,
    meaningResult,
    pdfPath,
    accessStatus,
    renewedSignIn,
    noteVersions,
    openedDashboard,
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
    })
    const port = await publishedPort(name)
    await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
    return port
  }
  await seedSampleVault({ image: imageCase.image, volume, name: `${prefix}-seed` })
  const run = { imageCase, prefix, volume, boot }
  const { signIn, before } = await runLastRelease(run)
  return runNewBuild({ run, signIn, before })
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

  // Comparing before with after proves nothing about a mode, time or link the seed never set.
  // Each time follows the entry's place in sampleInputs, so a new entry goes below these two.
  it("records the read-only note and the link as they were seeded", () => {
    expect({
      note: outcome.before["read-only.md"],
      link: outcome.before["linked.md"],
    }).toEqual({
      note: "file sha256=7233756d9b945f702f2eb29fa6134d8b1216fba336d254194234e4a07ab83db4 size=21 mode=444 owner=1000:1000 mtimeNs=1577836824000000000 target=-",
      link: 'link sha256=- size=10 mode=777 owner=1000:1000 mtimeNs=1577836826000000000 target="windows.md" base64=d2luZG93cy5tZA==',
    })
  })

  it("the vault is exactly as the last release left it", () => {
    expect(outcome.after).toEqual(outcome.before)
  })

  it("a search by keyword finds the known note and the text of the PDF", () => {
    expect({ note: outcome.keywordPath, pdf: outcome.pdfPath }).toEqual({
      note: { status: "fulfilled", value: KNOWN_NOTE },
      pdf: { status: "fulfilled", value: "reading.pdf" },
    })
  })

  it("a search by meaning finds the known note", () => {
    expect(outcome.meaningResult).toEqual({
      status: "fulfilled",
      value: { path: KNOWN_NOTE, searchMode: "hybrid" },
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

  it("keeps a version of a note it changes, and puts it back", () => {
    const { noteVersions } = outcome

    if (noteVersions.status === "rejected") throw noteVersions.reason
    const { textBefore, textRestored, changes } = noteVersions.value
    expect(textBefore).toContain(KEYWORD)
    expect(textRestored).toBe(textBefore)
    expect(changes).toEqual(["vault_restore_version", "vault_write_note"])
  })

  it("the dashboard opens and lists the app that signed in before", () => {
    expect(outcome.openedDashboard).toEqual({
      status: "fulfilled",
      value: { signInStatus: 204, pageStatus: 200, listsTheApp: true },
    })
  })
})
