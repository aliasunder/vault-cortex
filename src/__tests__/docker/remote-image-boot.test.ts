/** Remote image boot tests — runs the built `:remote` image end-to-end with
 *  the obsidian-headless CLI replaced by `fixtures/ob`.
 *
 *  Covers the assembled s6 init chain (derive-env → setup-user → check-auth →
 *  login → setup-vault → first-sync → sync → mcp): script ordering, the
 *  `container_environment` files each script writes, the volume layout, and
 *  the safety checks that stop the container. The per-script tests in
 *  `src/vault-mcp/__tests__/` cannot see these cross-script interactions.
 *
 *  Needs Docker; `npm run test:remote-boot` builds an image for the run, runs
 *  the suite and removes what the run created (REMOTE_IMAGE points the tests
 *  at an image you built instead, which the run leaves in place).
 *
 *  One container per describe block: a boot is the expensive resource that
 *  justifies `beforeAll` over const-per-test. Each test then reads its own
 *  state from the container; nothing is mutated between tests. A nested
 *  "after docker restart" block does not boot a second container — it
 *  restarts the one its parent booted (same name, same volumes) and
 *  re-reads the published port, which Docker may reassign. */

import { createHash, randomBytes } from "node:crypto"
import { afterAll, beforeAll, describe, expect, inject, it, onTestFinished } from "vitest"
import { callTool, createTestClient, textContent } from "../integration/test-harness.js"
import {
  FAKE_OBSIDIAN_ACCOUNT,
  FAKE_OBSIDIAN_API_PORT,
  containerExitCode,
  containerLogs,
  containerLogStreams,
  countSyncStateFiles,
  docker,
  dockerOrThrow,
  execInContainer,
  listFilesInContainer,
  pathExistsInContainer,
  publishedPort,
  readContainerFile,
  readQueuedPaths,
  readVolumeFile,
  runContainer,
  runRenameOracle,
  runSyncEngineOracle,
  seedSyncSetup,
  seedSyncState,
  seedSyncToken,
  startContainer,
  startFakeObsidianApiInContainer,
  waitForHealthz,
  waitForStopped,
} from "./docker-harness.js"
import type { ContainerHandle } from "./docker-harness.js"

// The global setup (helpers/remote-boot-global-setup.ts) builds this run's
// image unless REMOTE_IMAGE names one, and gives every run an ID.
const IMAGE = inject("remoteImage")

// The run's part of each container name, which tells a reader of `docker ps`
// or the CI dump which run left a container. Teardown matches the label, not
// the name.
// - The dashes are dropped so the run is one segment of the dash-separated name.
// - Twelve hex characters keep names short and still tell runs apart.
const RUN_NAME_PREFIX = inject("dockerRunId").replaceAll("-", "").slice(0, 12)

/** Deliberately low-entropy fixtures so secret scanners never flag them. The
 *  Sync token only has to be non-empty (init-check-auth) — the stub ignores
 *  it; the MCP token is what the test client authenticates with. */
const FAKE_SYNC_TOKEN = "fake-obsidian-sync-token-for-ci"
const FAKE_MCP_TOKEN = "fake-mcp-token-for-ci"

const BOOT_DEADLINE_MS = 120_000
/** Set below the 30 s test timeout so that a safety check that fails to
 *  stop the container reports via waitForStopped's message (with logs)
 *  rather than a bare timeout. In practice the container halts within
 *  seconds. */
const STOP_DEADLINE_MS = 20_000

/** A first sync that keeps failing takes three attempts with two 10 s
 *  sleeps between them (init-first-sync's MAX_ATTEMPTS=3), so the
 *  failing-sync scenarios get their own, longer budgets. */
const FAILING_SYNC_TEST_TIMEOUT_MS = 120_000
const FAILING_SYNC_STOP_DEADLINE_MS = 90_000

/** A login that keeps failing takes five attempts with 75 s of waits between
 *  them (init-obsidian-login's MAX_ATTEMPTS=5, waits doubling from 5 s), so
 *  the boot that waits it out gets a longer deadline. Its hook gets a minute
 *  more for seeding the token volume and starting the container. */
const FAILING_LOGIN_BOOT_DEADLINE_MS = BOOT_DEADLINE_MS + 75_000
const FAILING_LOGIN_HOOK_TIMEOUT_MS = FAILING_LOGIN_BOOT_DEADLINE_MS + 60_000

/** init-first-sync's progress, retry, and outcome lines all name the step:
 *  "First sync (attempt …)", "First sync failed …", "First sync did not
 *  complete …". */
const isFirstSyncLine = (line: string): boolean => line.includes("First sync")

/** init-first-sync's lines from each output stream, kept apart because line
 *  order holds only within one stream.
 *  - init-first-sync prints attempts to stdout, and retries and outcomes to
 *    stderr.
 *  - A failing stub sync returns at once, so an attempt line and the retry
 *    line after it can come back from the merged logs in either order. */
const firstSyncLinesByStream = async (
  name: string,
): Promise<{ stdout: string[]; stderr: string[] }> => {
  const { stdout, stderr } = await containerLogStreams(name)
  return {
    stdout: stdout.split("\n").filter(isFirstSyncLine),
    stderr: stderr.split("\n").filter(isFirstSyncLine),
  }
}

/** The stdout lines init-first-sync prints across a fully failing run. */
const FIRST_SYNC_ATTEMPT_LINES = [
  "[obsidian-sync] First sync (attempt 1/3) — waiting for completion before starting services...",
  "[obsidian-sync] First sync (attempt 2/3) — waiting for completion before starting services...",
  "[obsidian-sync] First sync (attempt 3/3) — waiting for completion before starting services...",
]

/** The stderr lines it prints between those attempts, before its outcome. */
const FIRST_SYNC_RETRY_LINES = [
  "[obsidian-sync] First sync failed — retrying in 10s...",
  "[obsidian-sync] First sync failed — retrying in 10s...",
]

/** Environment variables every scenario shares. Embeddings stay off so the
 *  boot doesn't download a model; the init chain under test doesn't touch
 *  search ranking. */
const BASE_ENV = {
  OBSIDIAN_AUTH_TOKEN: FAKE_SYNC_TOKEN,
  VAULT_NAME: "ci-vault",
  DEVICE_NAME: "ci-device",
  MCP_AUTH_TOKEN: FAKE_MCP_TOKEN,
  EMBEDDING_ENABLED: "false",
}

/** The `ob` calls check-sync-vault makes before `sync-setup`: the account's
 *  vault list, then the setup the client uses for the vault folder now. */
const VAULT_CHECK_CALLS = ["sync-list-remote --json", "sync-config --json"]

/** The `ob` calls from `sync-setup` to the first sync's settings read, for
 *  BASE_ENV. The stub logs each call's arguments as "$*":
 *  - The first `sync-config --json` is init-setup-vault confirming that the
 *    client uses the setup `sync-setup` just wrote.
 *  - A `sync-config` flag whose variable is unset is skipped.
 *  - The folder filter always runs, so an emptied variable clears the
 *    setting. The empty argument shows as a trailing space.
 *  - `--file-types` and `--configs` always run, because SYNC_FILE_TYPES and
 *    SYNC_CONFIGS have built-in defaults.
 *  - The last `sync-config --json` is init-first-sync reading the settings back. */
const SETUP_CALLS = [
  "sync-setup --vault ci-vault --device-name ci-device",
  "sync-config --json",
  "sync-config --device-name ci-device",
  "sync-config --excluded-folders ",
  "sync-config --file-types image,audio,video,pdf,unsupported",
  "sync-config --configs core-plugin-data,community-plugin-data,app",
  "sync-config --json",
]

/** Every `ob` call that a first boot makes, in order: no setup exists yet. */
const FIRST_BOOT_SEQUENCE = [
  "login",
  ...VAULT_CHECK_CALLS,
  ...SETUP_CALLS,
  "sync",
  "sync --continuous",
]

/** A later boot finds this vault's setup, so the check also lists the local
 *  setups to warn about any for other vaults. */
const REBOOT_SEQUENCE = [
  "login",
  ...VAULT_CHECK_CALLS,
  "sync-list-local --json",
  ...SETUP_CALLS,
  "sync",
  "sync --continuous",
]

/** The call log the stub writes across the given boots, one call per line. */
const callLogOf = (...boots: ReadonlyArray<ReadonlyArray<string>>): string => {
  return boots
    .flat()
    .map((call) => `${call}\n`)
    .join("")
}

/** Test-owned copy of what the stub's one-shot sync writes. */
const REMOTE_BOOT_NOTE = `---
tags: [ci, remote-boot]
---

# Remote Boot

Delivered by the stubbed first sync. Links to [[Sync Log]].
`

const OWNERSHIP_LINE = "Ownership IDs changed"

/** In init-first-sync's warning about synced files gone from the vault folder. */
const LOST_FILES_TEXT = "are missing from the vault folder"

/** The random suffix gives every boot its own name, even a second boot of one
 *  scenario in the same run (`--retry`). Without it, the retry would collide
 *  with a container the failed attempt left, or reuse that attempt's volumes. */
const uniqueName = (scenario: string): string => {
  return `remote-boot-${RUN_NAME_PREFIX}-${scenario}-${randomBytes(4).toString("hex")}`
}

const bootedStartedAt = async (name: string): Promise<string> => {
  const result = await docker(["inspect", "-f", "{{.State.StartedAt}}", name])
  return result.stdout.trim()
}

const readSyncedNoteOverMcp = async (port: number): Promise<string> => {
  const client = await createTestClient(port, { bearer: FAKE_MCP_TOKEN })
  try {
    const result = await callTool({
      client,
      name: "vault_read_note",
      args: { path: "Projects/Remote Boot.md" },
    })
    return textContent(result)
  } finally {
    await client.close()
  }
}

describe("remote image boot — three-volume layout (anonymous /vault, /data, /home/obsidian/.config)", () => {
  const name = uniqueName("three-volume")
  // Memory off keeps the vault listing exact: with memory enabled, the
  // server would also bootstrap the About Me/ templates. The single-volume
  // scenario covers the bootstrap path.
  const env = {
    ...BASE_ENV,
    MEMORY_ENABLED: "false",
    PUBLIC_URL: "http://localhost:8000",
  }

  // Assigned once the container is up — the beforeAll boot is the one place
  // these are written; every test only reads them.
  let handle: ContainerHandle | undefined
  let port = 0

  beforeAll(async () => {
    handle = await runContainer({
      name,
      image: IMAGE,
      env,
      volumes: [],
      publishPort: true,
    })
    port = await publishedPort(name)
    await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
  })

  afterAll(async () => {
    await handle?.cleanup()
  })

  it("publishes VAULT_PATH and INDEX_DB_PATH to container_environment without a trailing newline", async () => {
    const vaultPath = await readContainerFile({
      name,
      path: "/run/s6/container_environment/VAULT_PATH",
    })
    const indexDbPath = await readContainerFile({
      name,
      path: "/run/s6/container_environment/INDEX_DB_PATH",
    })
    expect({ vaultPath, indexDbPath }).toEqual({
      vaultPath: "/vault",
      indexDbPath: "/data/index.db",
    })
  })

  it("publishes the path of the Sync client's record to container_environment", async () => {
    const syncStateDbPath = await readContainerFile({
      name,
      path: "/run/s6/container_environment/SYNC_STATE_DB_PATH",
    })
    expect(syncStateDbPath).toBe(
      "/home/obsidian/.config/obsidian-headless/sync/ci-vault-id/state.db",
    )
  })

  it("does not publish LOG_DIR or XDG_CONFIG_HOME when STORAGE_ROOT is unset", async () => {
    const logDirPublished = await pathExistsInContainer({
      name,
      path: "/run/s6/container_environment/LOG_DIR",
    })
    const xdgPublished = await pathExistsInContainer({
      name,
      path: "/run/s6/container_environment/XDG_CONFIG_HOME",
    })
    expect({ logDirPublished, xdgPublished }).toEqual({
      logDirPublished: false,
      xdgPublished: false,
    })
  })

  it("records the applied ownership IDs as 1000:1000 in the default config dir", async () => {
    const appliedIds = await readContainerFile({
      name,
      path: "/home/obsidian/.config/.applied-ids",
    })
    expect(appliedIds).toBe("1000:1000\n")
  })

  it("invokes the Sync client in the documented order, from login to sync --continuous", async () => {
    const callLog = await readContainerFile({
      name,
      path: "/home/obsidian/.config/ob-calls.log",
    })
    expect(callLog).toBe(callLogOf(FIRST_BOOT_SEQUENCE))
  })

  it("records the two synced notes in the sync state under /home/obsidian/.config", async () => {
    expect(await countSyncStateFiles({ name, configDir: "/home/obsidian/.config" })).toBe(2)
  })

  it("creates the search index at /data/index.db", async () => {
    expect(await pathExistsInContainer({ name, path: "/data/index.db" })).toBe(true)
  })

  it("keeps `ob sync --continuous` supervised as svc-obsidian-sync", async () => {
    const status = await execInContainer(name, [
      "/command/s6-svstat",
      "-o",
      "up",
      "/run/service/svc-obsidian-sync",
    ])
    expect(status.stdout.trim()).toBe("true")
  })

  it("runs the MCP server as the obsidian user (UID 1000)", async () => {
    const pidResult = await execInContainer(name, [
      "/command/s6-svstat",
      "-o",
      "pid",
      "/run/service/svc-vault-mcp",
    ])
    const pid = pidResult.stdout.trim()
    const owner = await execInContainer(name, ["stat", "-c", "%u", `/proc/${pid}`])
    expect(owner.stdout.trim()).toBe("1000")
  })

  it("keeps every path under /app unwritable by the server's user", async () => {
    const result = await dockerOrThrow([
      "exec",
      "--user",
      "1000:1000",
      name,
      "find",
      "/app",
      "-writable",
      "-print",
    ])
    expect(result).toBe("")
  })

  it("retains setuid or setgid only on s6-overlay-suexec", async () => {
    const result = await execInContainer(name, [
      "find",
      "/",
      "-xdev",
      "-type",
      "f",
      "-perm",
      "/6000",
      "-print",
    ])
    expect(result.code).toBe(0)
    expect(result.stdout.trim().split("\n")).toEqual([
      "/package/admin/s6-overlay-helpers-0.1.2.1/command/s6-overlay-suexec",
    ])
  })

  it("serves a note delivered by the first sync over MCP", async () => {
    expect(await readSyncedNoteOverMcp(port)).toBe(REMOTE_BOOT_NOTE)
  })

  it("indexes the first-sync notes before reporting healthy", async () => {
    const client = await createTestClient(port, { bearer: FAKE_MCP_TOKEN })
    try {
      const result = await callTool({
        client,
        name: "vault_search",
        args: { query: "stubbed first sync" },
      })
      const searchResponse: unknown = JSON.parse(textContent(result))
      // `modified` is the boot-time mtime and `score` is an RRF float — every
      // other field of the response is fixed by the fixture, so pin those.
      const isSearchResponse = (
        value: unknown,
      ): value is { results: Record<string, unknown>[] } => {
        return (
          typeof value === "object" &&
          value !== null &&
          Array.isArray(Reflect.get(value, "results"))
        )
      }

      if (!isSearchResponse(searchResponse)) {
        throw new Error(`unexpected vault_search response: ${textContent(result)}`)
      }
      const deterministicResults = searchResponse.results.map(
        ({ modified: _modified, score: _score, ...fixedFields }) => fixedFields,
      )
      expect({ ...searchResponse, results: deterministicResults }).toEqual({
        total: 1,
        search_mode: "fts",
        reranked: false,
        results: [
          {
            path: "Projects/Remote Boot.md",
            title: "Remote Boot",
            folder: "Projects",
            kind: "note",
            type: null,
            tags: ["ci", "remote-boot"],
            bytes: 108,
            snippet:
              "\n# Remote Boot\n\nDelivered by the stubbed first sync. Links to [[Sync Log]].\n",
          },
        ],
      })
    } finally {
      await client.close()
    }
  })

  it("leaves the vault containing exactly the first-sync notes when memory is disabled", async () => {
    expect(await listFilesInContainer({ name, directory: "/vault" })).toEqual([
      "/vault/Projects/Remote Boot.md",
      "/vault/Sync Log.md",
    ])
  })
})

describe("remote image boot — one-way sync (SYNC_MODE=pull-only)", () => {
  const name = uniqueName("pull-only")
  // READONLY_MODE=false is what the deploy compose files write by default. The
  // memory layer stays on, so a writable server would create its templates.
  const env = {
    ...BASE_ENV,
    SYNC_MODE: "pull-only",
    READONLY_MODE: "false",
    PUBLIC_URL: "http://localhost:8000",
  }

  // Assigned once the container is up — the beforeAll boot is the one place
  // these are written; every test only reads them.
  let handle: ContainerHandle | undefined
  let port = 0

  beforeAll(async () => {
    handle = await runContainer({ name, image: IMAGE, env, volumes: [], publishPort: true })
    port = await publishedPort(name)
    await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
  })

  afterAll(async () => {
    await handle?.cleanup()
  })

  it("serves the synced note, and no tool that changes the vault", async () => {
    const client = await createTestClient(port, { bearer: FAKE_MCP_TOKEN })
    onTestFinished(() => client.close())

    const { tools } = await client.listTools()

    const writeTools = tools.filter((tool) => !tool.annotations?.readOnlyHint)
    expect(writeTools.map((tool) => tool.name)).toEqual([])
    expect(await readSyncedNoteOverMcp(port)).toBe(REMOTE_BOOT_NOTE)
  })

  it("creates no memory folder", async () => {
    expect(await listFilesInContainer({ name, directory: "/vault" })).toEqual([
      "/vault/Projects/Remote Boot.md",
      "/vault/Sync Log.md",
    ])
  })
})

describe("remote image boot — single-volume layout (STORAGE_ROOT=/persist)", () => {
  const name = uniqueName("single-volume")
  const volume = `${name}-persist`
  const env = {
    ...BASE_ENV,
    STORAGE_ROOT: "/persist",
    RAILWAY_PUBLIC_DOMAIN: "ci.example.test",
  }

  // Assigned once the container is up — the beforeAll boot is the one place
  // these are written; every test only reads them.
  let handle: ContainerHandle | undefined
  let port = 0

  beforeAll(async () => {
    handle = await runContainer({
      name,
      image: IMAGE,
      env,
      volumes: [`${volume}:/persist`],
      publishPort: true,
    })
    port = await publishedPort(name)
    await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
  })

  afterAll(async () => {
    await handle?.cleanup()
  })

  it("derives VAULT_PATH, INDEX_DB_PATH, LOG_DIR, XDG_CONFIG_HOME and PUBLIC_URL under /persist", async () => {
    const published = Object.fromEntries(
      await Promise.all(
        ["VAULT_PATH", "INDEX_DB_PATH", "LOG_DIR", "XDG_CONFIG_HOME", "PUBLIC_URL"].map(
          async (variable) => [
            variable,
            await readContainerFile({
              name,
              path: `/run/s6/container_environment/${variable}`,
            }),
          ],
        ),
      ),
    )
    expect(published).toEqual({
      VAULT_PATH: "/persist/vault",
      INDEX_DB_PATH: "/persist/data/index.db",
      LOG_DIR: "/persist/data/logs",
      XDG_CONFIG_HOME: "/persist/config",
      PUBLIC_URL: "https://ci.example.test",
    })
  })

  it("advertises the PUBLIC_URL derived from RAILWAY_PUBLIC_DOMAIN to MCP clients", async () => {
    const response = await fetch(
      `http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp`,
    )
    const metadata: unknown = await response.json()
    expect(metadata).toEqual({
      resource: "https://ci.example.test/mcp",
      authorization_servers: ["https://ci.example.test/"],
      scopes_supported: ["vault"],
      resource_documentation: "https://github.com/aliasunder/vault-cortex",
    })
  })

  it("writes the ownership record and the sync state under /persist/config", async () => {
    const appliedIds = await readContainerFile({
      name,
      path: "/persist/config/.applied-ids",
    })
    const knownSyncFiles = await countSyncStateFiles({
      name,
      configDir: "/persist/config",
    })
    expect({ appliedIds, knownSyncFiles }).toEqual({
      appliedIds: "1000:1000\n",
      knownSyncFiles: 2,
    })
  })

  it("creates the search index and log directory under /persist/data", async () => {
    const indexPresent = await pathExistsInContainer({
      name,
      path: "/persist/data/index.db",
    })
    const logsDir = await execInContainer(name, ["test", "-d", "/persist/data/logs"])
    expect({ indexPresent, logsDirExit: logsDir.code }).toEqual({
      indexPresent: true,
      logsDirExit: 0,
    })
  })

  it("bootstraps the memory folder into the derived vault path after the first sync", async () => {
    const memoryDir = await execInContainer(name, ["test", "-d", "/persist/vault/About Me"])
    const syncedNotePresent = await pathExistsInContainer({
      name,
      path: "/persist/vault/Projects/Remote Boot.md",
    })
    expect({ memoryDirExit: memoryDir.code, syncedNotePresent }).toEqual({
      memoryDirExit: 0,
      syncedNotePresent: true,
    })
    // Existence alone holds in either order. The stub lists the vault's
    // top-level entries just before its one-shot sync delivers anything;
    // an empty listing proves the memory folder was not there yet.
    const entriesBeforeFirstSync = await readContainerFile({
      name,
      path: "/persist/config/pre-sync-entries.log",
    })
    expect(entriesBeforeFirstSync).toBe("")
  })

  it("writes nothing into the legacy /vault, /data and /home/obsidian/.config paths", async () => {
    const legacyEntries = await execInContainer(name, [
      "find",
      "/vault",
      "/data",
      "/home/obsidian/.config",
      "-mindepth",
      "1",
    ])
    // Assert both exit code and stdout: code 0 proves all three
    // directories exist (find errors on a missing path), stdout ""
    // proves they're empty. Without the code check, a missing directory
    // would coincidentally pass (find errors to stderr, stdout stays "").
    expect({ code: legacyEntries.code, stdout: legacyEntries.stdout }).toEqual({
      code: 0,
      stdout: "",
    })
  })

  describe("after docker restart", () => {
    let restartedAt = ""

    beforeAll(async () => {
      const beforeRestart = await bootedStartedAt(name)
      await docker(["restart", name])
      restartedAt = await bootedStartedAt(name)
      if (restartedAt === beforeRestart) {
        throw new Error("docker restart did not produce a new StartedAt")
      }
      port = await publishedPort(name)
      await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
    })

    it("becomes healthy again without re-fixing ownership", async () => {
      const logsSinceRestart = await containerLogs(name, restartedAt)
      expect(logsSinceRestart).toContain("[obsidian-sync] First sync complete.")
      expect(logsSinceRestart).not.toContain(OWNERSHIP_LINE)
    })

    it("keeps the ownership record unchanged", async () => {
      expect(await readContainerFile({ name, path: "/persist/config/.applied-ids" })).toBe(
        "1000:1000\n",
      )
    })

    it("runs the full Sync sequence again, appending to the first boot's log", async () => {
      expect(await readContainerFile({ name, path: "/persist/config/ob-calls.log" })).toBe(
        callLogOf(FIRST_BOOT_SEQUENCE, REBOOT_SEQUENCE),
      )
    })

    it("keeps the sync state and the synced notes", async () => {
      const knownSyncFiles = await countSyncStateFiles({
        name,
        configDir: "/persist/config",
      })
      const syncedNotes = (
        await listFilesInContainer({ name, directory: "/persist/vault" })
      ).filter((path) => !path.startsWith("/persist/vault/About Me/"))
      expect({ knownSyncFiles, syncedNotes }).toEqual({
        knownSyncFiles: 2,
        syncedNotes: ["/persist/vault/Projects/Remote Boot.md", "/persist/vault/Sync Log.md"],
      })
    })

    it("queues no synced note as lost", async () => {
      const queuedPaths = await readQueuedPaths({ name, configDir: "/persist/config" })
      expect(queuedPaths).toEqual([])
      expect(await containerLogs(name, restartedAt)).not.toContain(LOST_FILES_TEXT)
    })

    it("still serves the synced note over MCP", async () => {
      expect(await readSyncedNoteOverMcp(port)).toBe(REMOTE_BOOT_NOTE)
    })
  })
})

describe("remote image boot — first sync keeps failing (OB_STUB_SYNC_FAIL=1)", () => {
  describe("with the memory layer enabled and no memory folder synced", () => {
    it(
      "retries three times, then refuses to start so the server cannot bootstrap templates over unsynced notes",
      async () => {
        const name = uniqueName("failing-sync-memory-on")
        const handle = await runContainer({
          name,
          image: IMAGE,
          env: { ...BASE_ENV, OB_STUB_SYNC_FAIL: "1" },
          volumes: [],
          publishPort: false,
        })
        onTestFinished(handle.cleanup)
        await waitForStopped({
          name,
          deadlineMs: FAILING_SYNC_STOP_DEADLINE_MS,
        })
        expect(await firstSyncLinesByStream(name)).toEqual({
          stdout: FIRST_SYNC_ATTEMPT_LINES,
          stderr: [
            ...FIRST_SYNC_RETRY_LINES,
            "[obsidian-sync] ERROR: First sync failed and the memory folder ('About Me') has not synced yet.",
          ],
        })
        expect(await containerLogs(name)).toContain(
          "s6-rc: warning: unable to start service init-first-sync: command exited 1",
        )
      },
      FAILING_SYNC_TEST_TIMEOUT_MS,
    )
  })

  describe("with the memory layer disabled", () => {
    const name = uniqueName("failing-sync-memory-off")
    const env = {
      ...BASE_ENV,
      OB_STUB_SYNC_FAIL: "1",
      MEMORY_ENABLED: "false",
      PUBLIC_URL: "http://localhost:8000",
    }

    // Assigned once the container is up — the beforeAll boot is the one place
    // these are written; every test only reads them.
    let handle: ContainerHandle | undefined
    let port = 0

    beforeAll(async () => {
      handle = await runContainer({
        name,
        image: IMAGE,
        env,
        volumes: [],
        publishPort: true,
      })
      port = await publishedPort(name)
      await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
    })

    afterAll(async () => {
      await handle?.cleanup()
    })

    it("retries three times, warns, and starts the services anyway", async () => {
      expect(await firstSyncLinesByStream(name)).toEqual({
        stdout: FIRST_SYNC_ATTEMPT_LINES,
        stderr: [
          ...FIRST_SYNC_RETRY_LINES,
          "[obsidian-sync] WARNING: First sync did not complete — starting services anyway.",
        ],
      })
    })

    it("calls `ob sync` once per attempt before handing over to continuous sync", async () => {
      const callLog = await readContainerFile({
        name,
        path: "/home/obsidian/.config/ob-calls.log",
      })
      expect(callLog).toBe(
        callLogOf([
          "login",
          ...VAULT_CHECK_CALLS,
          ...SETUP_CALLS,
          "sync",
          "sync",
          "sync",
          "sync --continuous",
        ]),
      )
    })

    it("records no synced files", async () => {
      expect(
        await countSyncStateFiles({
          name,
          configDir: "/home/obsidian/.config",
        }),
      ).toBe(0)
    })

    it("serves an empty vault over MCP rather than refusing requests", async () => {
      const client = await createTestClient(port, { bearer: FAKE_MCP_TOKEN })
      try {
        const result = await callTool({
          client,
          name: "vault_list_notes",
          args: {},
        })
        expect(JSON.parse(textContent(result))).toEqual([])
      } finally {
        await client.close()
      }
    })
  })
})

describe("remote image boot — one Obsidian server error at login (OB_STUB_LOGIN_SERVER_ERRORS=1)", () => {
  // A passing Obsidian outage at boot: the login retries within the same
  // boot. The harness sets no restart policy, so a boot that gave up on the
  // login would stop the container and never reach a healthy full server.
  const name = uniqueName("login-server-error")
  // Assigned once the container is up — the beforeAll boot is the one place
  // these are written; every test only reads them.
  let handle: ContainerHandle | undefined
  let port = 0

  beforeAll(async () => {
    handle = await runContainer({
      name,
      image: IMAGE,
      env: {
        ...BASE_ENV,
        OB_STUB_LOGIN_SERVER_ERRORS: "1",
        PUBLIC_URL: "http://localhost:8000",
      },
      volumes: [],
      publishPort: true,
    })
    port = await publishedPort(name)
    await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
  })

  afterAll(async () => {
    await handle?.cleanup()
  })

  it("logs in on the second attempt and boots the full server", async () => {
    const callLog = await readContainerFile({
      name,
      path: "/home/obsidian/.config/ob-calls.log",
    })
    const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()
    expect({ callLog, health }).toEqual({
      callLog: callLogOf(["login", ...FIRST_BOOT_SEQUENCE]),
      health: { ok: true },
    })
  })
})

describe("remote image boot — empty remote vault with the memory layer disabled", () => {
  // Nothing ever lands in the vault: the stub delivers no notes and memory
  // is off, so no About Me/ templates are bootstrapped either. The device
  // must stay bootable across restarts — its sync state records no files,
  // so an empty vault is not a wiped one.
  const name = uniqueName("empty-vault")
  const env = {
    ...BASE_ENV,
    MEMORY_ENABLED: "false",
    PUBLIC_URL: "http://localhost:8000",
    OB_STUB_SYNC_EMPTY: "1",
  }
  let handle: ContainerHandle | undefined
  let port = 0

  beforeAll(async () => {
    handle = await runContainer({
      name,
      image: IMAGE,
      env,
      volumes: [],
      publishPort: true,
    })
    port = await publishedPort(name)
    await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
  })

  afterAll(async () => {
    await handle?.cleanup()
  })

  it("completes the first sync with an empty vault and records no files", async () => {
    expect(await containerLogs(name)).toContain("[obsidian-sync] First sync complete.")
    expect(await listFilesInContainer({ name, directory: "/vault" })).toEqual([])
    expect(await countSyncStateFiles({ name, configDir: "/home/obsidian/.config" })).toBe(0)
  })

  describe("after docker restart", () => {
    let restartedAt = ""

    beforeAll(async () => {
      const beforeRestart = await bootedStartedAt(name)
      await docker(["restart", name])
      restartedAt = await bootedStartedAt(name)
      if (restartedAt === beforeRestart) {
        throw new Error("docker restart did not produce a new StartedAt")
      }
      port = await publishedPort(name)
      await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
    })

    it("syncs again instead of stopping on the empty-vault guard", async () => {
      const logsSinceRestart = await containerLogs(name, restartedAt)
      expect(logsSinceRestart).toContain("[obsidian-sync] First sync complete.")
      expect(logsSinceRestart).not.toContain(
        "The vault is empty but this device has previously synced.",
      )
    })
  })
})

describe("remote image boot — vault wiped after files arrived while the container ran", () => {
  // The sync state records files that arrived while the container ran, so
  // if the vault volume is emptied afterward, the next boot must stop
  // before the engine can push those files as deletions.
  const name = uniqueName("wiped-while-running")
  const env = {
    ...BASE_ENV,
    MEMORY_ENABLED: "false",
    PUBLIC_URL: "http://localhost:8000",
    OB_STUB_SYNC_EMPTY: "1",
  }
  let handle: ContainerHandle | undefined
  let restartedAt = ""

  beforeAll(async () => {
    handle = await runContainer({
      name,
      image: IMAGE,
      env,
      volumes: [],
      publishPort: true,
    })
    const port = await publishedPort(name)
    await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
    // What continuous sync would do: deliver a note and record it in the
    // sync state. The exec runs as the `obsidian` user, which is the user
    // the stub normally runs as.
    await dockerOrThrow([
      "exec",
      "--user",
      "obsidian",
      "--env",
      "HOME=/home/obsidian",
      name,
      "sh",
      "-c",
      'printf "# Arrived later\n" > "/vault/Arrived Later.md" && ob sync-record "Arrived Later.md"',
    ])
    // The wipe: the vault volume emptied while device state is kept.
    await execInContainer(name, ["rm", "-f", "/vault/Arrived Later.md"])
    const beforeRestart = await bootedStartedAt(name)
    await docker(["restart", name])
    restartedAt = await bootedStartedAt(name)
    if (restartedAt === beforeRestart) {
      throw new Error("docker restart did not produce a new StartedAt")
    }
    await waitForStopped({ name, deadlineMs: STOP_DEADLINE_MS })
  })

  afterAll(async () => {
    await handle?.cleanup()
  })

  it("stops on the next boot before any sync attempt", async () => {
    // Only the restarted boot's logs: the first boot ran a sync on purpose,
    // so "no sync attempt" can only be asserted after the restart.
    const logsSinceRestart = await containerLogs(name, restartedAt)
    expect(logsSinceRestart).toContain(
      "[obsidian-sync] ERROR: The vault is empty but this device has previously synced.",
    )
    expect(logsSinceRestart).toContain(
      "s6-rc: warning: unable to start service init-first-sync: command exited 1",
    )
    expect(logsSinceRestart).not.toContain("First sync (attempt")
  })
})

describe("remote image boot — notes deleted by hand while the container ran", () => {
  // The engine drops a file's row from the sync state when the file is
  // deleted locally, so a vault emptied on purpose while the device runs
  // leaves an empty record. The next boot must read that as "nothing to
  // push" and start normally, not as a wipe.
  const name = uniqueName("emptied-by-hand")
  const env = {
    ...BASE_ENV,
    MEMORY_ENABLED: "false",
    PUBLIC_URL: "http://localhost:8000",
    OB_STUB_SYNC_EMPTY: "1",
  }
  let handle: ContainerHandle | undefined
  let restartedAt = ""

  beforeAll(async () => {
    handle = await runContainer({
      name,
      image: IMAGE,
      env,
      volumes: [],
      publishPort: true,
    })
    const port = await publishedPort(name)
    await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
    // A note arrives through continuous sync, then the user deletes it;
    // the engine records the arrival and then forgets the row.
    await dockerOrThrow([
      "exec",
      "--user",
      "obsidian",
      "--env",
      "HOME=/home/obsidian",
      name,
      "sh",
      "-c",
      'printf "# Arrived later\n" > "/vault/Arrived Later.md" && ob sync-record "Arrived Later.md" && rm "/vault/Arrived Later.md" && ob sync-forget "Arrived Later.md"',
    ])
    const beforeRestart = await bootedStartedAt(name)
    await docker(["restart", name])
    restartedAt = await bootedStartedAt(name)
    if (restartedAt === beforeRestart) {
      throw new Error("docker restart did not produce a new StartedAt")
    }
    const restartedPort = await publishedPort(name)
    await waitForHealthz({
      name,
      port: restartedPort,
      deadlineMs: BOOT_DEADLINE_MS,
    })
  })

  afterAll(async () => {
    await handle?.cleanup()
  })

  it("boots again after the restart without the deletion-storm guard firing", async () => {
    const logsSinceRestart = await containerLogs(name, restartedAt)
    expect(logsSinceRestart).toContain("[obsidian-sync] First sync complete.")
    expect(logsSinceRestart).not.toContain(
      "The vault is empty but this device has previously synced.",
    )
  })

  it("leaves the deleted note unqueued, so it does not come back", async () => {
    const queuedPaths = await readQueuedPaths({ name, configDir: "/home/obsidian/.config" })
    expect(queuedPaths).toEqual([])
    expect(await containerLogs(name, restartedAt)).not.toContain(LOST_FILES_TEXT)
  })

  it("records no files once the deleted note's row is gone", async () => {
    const knownFiles = await countSyncStateFiles({
      name,
      configDir: "/home/obsidian/.config",
    })
    expect(knownFiles).toBe(0)
  })
})

describe("remote image boot — remote vault holding only synced .obsidian/ settings", () => {
  // Settings are synced but there are no notes and memory is off. The
  // settings are recorded in the sync state, so on restart the guard must
  // read them as content too, or the device locks itself out.
  const name = uniqueName("config-only")
  const env = {
    ...BASE_ENV,
    MEMORY_ENABLED: "false",
    PUBLIC_URL: "http://localhost:8000",
    OB_STUB_SYNC_CONFIG_ONLY: "1",
  }
  let handle: ContainerHandle | undefined
  let port = 0

  beforeAll(async () => {
    handle = await runContainer({
      name,
      image: IMAGE,
      env,
      volumes: [],
      publishPort: true,
    })
    port = await publishedPort(name)
    await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
  })

  afterAll(async () => {
    await handle?.cleanup()
  })

  it("records the synced settings file in the sync state", async () => {
    expect(await listFilesInContainer({ name, directory: "/vault" })).toEqual([
      "/vault/.obsidian/appearance.json",
    ])
    expect(await countSyncStateFiles({ name, configDir: "/home/obsidian/.config" })).toBe(1)
  })

  describe("after docker restart", () => {
    let restartedAt = ""

    beforeAll(async () => {
      const beforeRestart = await bootedStartedAt(name)
      await docker(["restart", name])
      restartedAt = await bootedStartedAt(name)
      if (restartedAt === beforeRestart) {
        throw new Error("docker restart did not produce a new StartedAt")
      }
      port = await publishedPort(name)
      await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
    })

    it("reads the synced settings as content and syncs again", async () => {
      const logsSinceRestart = await containerLogs(name, restartedAt)
      expect(logsSinceRestart).toContain("[obsidian-sync] First sync complete.")
      expect(logsSinceRestart).not.toContain(
        "The vault is empty but this device has previously synced.",
      )
    })

    it("queues no synced settings file as lost", async () => {
      const queuedPaths = await readQueuedPaths({ name, configDir: "/home/obsidian/.config" })
      expect(queuedPaths).toEqual([])
      expect(await containerLogs(name, restartedAt)).not.toContain(LOST_FILES_TEXT)
    })
  })
})

describe("remote image boot — one synced note lost from the vault folder", () => {
  // The vault still has content, so the empty-vault guard does not fire. The
  // Sync client would read the missing note as deleted here and delete it on
  // every device, so the next boot must queue it for download first.
  const name = uniqueName("lost-note")
  const env = {
    ...BASE_ENV,
    MEMORY_ENABLED: "false",
    PUBLIC_URL: "http://localhost:8000",
  }
  let handle: ContainerHandle | undefined

  beforeAll(async () => {
    handle = await runContainer({
      name,
      image: IMAGE,
      env,
      volumes: [],
      publishPort: true,
    })
    const port = await publishedPort(name)
    await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
    // The stub's continuous sync does not watch the vault, so the note's
    // record stays, as it does when a file goes away while the real client is
    // stopped.
    await dockerOrThrow(["exec", name, "rm", "/vault/Sync Log.md"])
    await dockerOrThrow(["restart", name])
    const restartedPort = await publishedPort(name)
    await waitForHealthz({ name, port: restartedPort, deadlineMs: BOOT_DEADLINE_MS })
  })

  afterAll(async () => {
    await handle?.cleanup()
  })

  it("queues the note for download before the first sync and warns about it", async () => {
    const queuedPaths = await readQueuedPaths({ name, configDir: "/home/obsidian/.config" })
    expect(queuedPaths).toEqual(["Sync Log.md"])

    // The first boot had no sync state yet, so it printed none of these lines.
    const { stdout, stderr } = await containerLogStreams(name)
    const isQueueStepLine = (line: string): boolean => /Queued|on purpose/.test(line)
    expect({
      stdout: stdout.split("\n").filter(isQueueStepLine),
      stderr: stderr.split("\n").filter(isQueueStepLine),
    }).toEqual({
      stdout: [
        "[obsidian-sync] Queued 1 file(s) or folder(s) in total that are not on this device.",
      ],
      stderr: [
        "[obsidian-sync] WARNING: 1 synced file(s) or folder(s) are missing from the vault folder. Queued them to download again from Obsidian Sync.",
        "[obsidian-sync] If you removed them on purpose, delete them in Obsidian or through an AI agent once the server is running.",
      ],
    })
  })
})

describe("remote image boot — safety checks in the init chain stop the container", () => {
  type GuardScenario = {
    scenario: string
    env: Record<string, string>
    volumes?: string[]
    /** How long to wait for the stop; a guard that fires after the three
     *  failed first-sync attempts needs FAILING_SYNC_STOP_DEADLINE_MS. */
    deadlineMs?: number
  }

  /** Boot with the given env, register cleanup for the current test before
   *  anything can throw, and return the container's name once it has
   *  stopped on its own. */
  const bootUntilGuardStops = async ({
    scenario,
    env,
    volumes = [],
    deadlineMs = STOP_DEADLINE_MS,
  }: GuardScenario): Promise<string> => {
    const name = uniqueName(scenario)
    const handle = await runContainer({
      name,
      image: IMAGE,
      env,
      volumes,
      publishPort: false,
    })
    onTestFinished(handle.cleanup)
    await waitForStopped({ name, deadlineMs })
    return name
  }

  const logsAfterGuardStops = async (guardScenario: GuardScenario): Promise<string> => {
    const name = await bootUntilGuardStops(guardScenario)
    return containerLogs(name)
  }

  it("refuses STORAGE_ROOT=/ with the init-derive-env error", async () => {
    const logs = await logsAfterGuardStops({
      scenario: "storage-root-slash",
      env: { ...BASE_ENV, STORAGE_ROOT: "/" },
    })
    expect(logs).toContain(
      "[vault-cortex] ERROR: STORAGE_ROOT must be an absolute path to a directory inside a persistent mount (e.g. /persist), not '/'.",
    )
    expect(logs).toContain(
      "s6-rc: warning: unable to start service init-derive-env: command exited 1",
    )
  })

  it("refuses a relative INDEX_DB_PATH with the init-setup-user error", async () => {
    const logs = await logsAfterGuardStops({
      scenario: "relative-index-db",
      env: { ...BASE_ENV, INDEX_DB_PATH: "relative/index.db" },
    })
    expect(logs).toContain(
      "[obsidian-sync] ERROR: INDEX_DB_PATH must be an absolute path with at least one directory component (got 'relative/index.db').",
    )
    expect(logs).toContain(
      "s6-rc: warning: unable to start service init-setup-user: command exited 1",
    )
  })

  it("refuses to start without VAULT_NAME before registering the vault", async () => {
    const { VAULT_NAME: _omitted, ...envWithoutVaultName } = BASE_ENV
    const logs = await logsAfterGuardStops({
      scenario: "missing-vault-name",
      env: envWithoutVaultName,
    })
    expect(logs).toContain("[obsidian-sync] ERROR: VAULT_NAME is not set.")
    expect(logs).toContain(
      "s6-rc: warning: unable to start service init-setup-vault: command exited 1",
    )
    // init-setup-vault runs after login, so the guard fires with the
    // device authenticated but never registered against a vault.
    expect(logs).toContain("[obsidian-sync] Authenticated.")
    expect(logs).not.toContain("First sync (attempt")
  })

  it("refuses to sync another vault's Sync setup before ob sync-setup writes anything", async () => {
    // A config volume left set up for another vault: the Sync client would
    // sync that vault into /vault, whatever VAULT_NAME says. The stub's
    // account lists only VAULT_NAME's vault, so the other one reads as gone.
    const configVolume = `${uniqueName("other-vault-config")}-volume`
    const configHome = "/home/obsidian/.config"
    const otherVaultSetup = JSON.stringify({
      vaultId: "other-vault-id",
      vaultName: "Other Vault",
      vaultPath: "/vault",
    })
    await seedSyncSetup({
      image: IMAGE,
      volume: configVolume,
      mountPath: configHome,
      vaultId: "other-vault-id",
      configJson: otherVaultSetup,
    })
    const logs = await logsAfterGuardStops({
      scenario: "other-vault-setup",
      env: BASE_ENV,
      volumes: [`${configVolume}:${configHome}`],
    })
    expect(logs).toContain(
      "[obsidian-sync] ERROR: This install is set up to sync a different vault than VAULT_NAME.",
    )
    expect(logs).toContain(
      "[obsidian-sync] VAULT_NAME is 'ci-vault' (ci-vault-id), but its Sync setup is for 'Other Vault' (other-vault-id), which is no longer in your account.",
    )
    expect(logs).toContain(
      "s6-rc: warning: unable to start service init-setup-vault: command exited 1",
    )
    expect(logs).not.toContain("First sync (attempt")

    // The volume shows what ran: the check's reads only, no sync-setup, and
    // the other vault's setup unchanged.
    const callLog = await readVolumeFile({
      image: IMAGE,
      volume: configVolume,
      mountPath: configHome,
      path: `${configHome}/ob-calls.log`,
    })
    const setupAfter = await readVolumeFile({
      image: IMAGE,
      volume: configVolume,
      mountPath: configHome,
      path: `${configHome}/obsidian-headless/sync/other-vault-id/config.json`,
    })
    expect({ callLog, setupAfter }).toEqual({
      callLog: callLogOf(["login", ...VAULT_CHECK_CALLS]),
      setupAfter: otherVaultSetup,
    })
  })

  it("refuses to sync an empty vault when the device's sync state records files", async () => {
    // A kept config volume (sync state recording files) with a wiped vault
    // volume would have the sync engine push every recorded file as a
    // deletion. Seed the state the way a synced device carries it, then
    // boot against an empty anonymous /vault.
    const configVolume = `${uniqueName("synced-config")}-volume`
    await seedSyncState({
      image: IMAGE,
      volume: configVolume,
      mountPath: "/home/obsidian/.config",
      knownFiles: 3,
    })
    const logs = await logsAfterGuardStops({
      scenario: "empty-vault-after-sync",
      env: BASE_ENV,
      volumes: [`${configVolume}:/home/obsidian/.config`],
    })
    expect(logs).toContain(
      "[obsidian-sync] ERROR: The vault is empty but this device has previously synced.",
    )
    expect(logs).toContain(
      "s6-rc: warning: unable to start service init-first-sync: command exited 1",
    )
    // The guard sits before the first `ob sync`; the stub logs nothing
    // itself, but init-first-sync announces each attempt, so no attempt
    // line proves no sync was ever started.
    expect(logs).not.toContain("First sync (attempt")
  })

  it(
    "refuses two-way sync when every attempt failed with a never-downloaded file still queued",
    async () => {
      // The memory layer is off so the memory-folder refusal can't be what
      // stops the container.
      const name = await bootUntilGuardStops({
        scenario: "undownloaded-file-sync-fails",
        env: {
          ...BASE_ENV,
          MEMORY_ENABLED: "false",
          OB_STUB_SYNC_FAIL: "1",
          OB_STUB_UNDOWNLOADED_FILE: "1",
        },
        deadlineMs: FAILING_SYNC_STOP_DEADLINE_MS,
      })
      expect(await firstSyncLinesByStream(name)).toEqual({
        stdout: FIRST_SYNC_ATTEMPT_LINES,
        stderr: [
          ...FIRST_SYNC_RETRY_LINES,
          "[obsidian-sync] ERROR: First sync failed with 1 file(s) still waiting to download.",
        ],
      })
      expect(await containerLogs(name)).toContain(
        "s6-rc: warning: unable to start service init-first-sync: command exited 1",
      )
    },
    FAILING_SYNC_TEST_TIMEOUT_MS,
  )

  it("refuses an invalid SYNC_MODE with the init-setup-vault error", async () => {
    const logs = await logsAfterGuardStops({
      scenario: "invalid-sync-mode",
      env: { ...BASE_ENV, SYNC_MODE: "pull-onyl" },
    })
    expect(logs).toContain("[obsidian-sync] ERROR: ob sync-config --mode 'pull-onyl' failed.")
    expect(logs).toContain(
      "s6-rc: warning: unable to start service init-setup-vault: command exited 1",
    )
    expect(logs).not.toContain("First sync (attempt")
  })
})

describe("the image's Sync engine, run on the files init-first-sync queues or drops", () => {
  // `let` because beforeAll assigns it after the one oracle run; the tests
  // only read it.
  let scenarioResults: unknown[] = []

  beforeAll(async () => {
    scenarioResults = (await runSyncEngineOracle(IMAGE))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
  })

  /** The engine stores a download's SHA-256 hex as the record's synchash. */
  const sha256Hex = (contents: string): string => {
    return createHash("sha256").update(contents).digest("hex")
  }
  const syncedHash = sha256Hex("server text\n")
  const editThenDownloadEvents = [
    "Checking Data/table.csv",
    "Downloading Data/table.csv",
    "Downloaded Data/table.csv",
    "Accepted Data/table.csv",
  ]

  // The contract init-first-sync's queue step relies on, checked against the
  // real engine:
  // - Two-way sync pushes an unqueued never-downloaded file as a deletion.
  // - A queued one is downloaded, fails before the deletion scan, or is
  //   dropped by the filter — never deleted.
  // - pull-only and mirror-remote never delete it, queued or not, which is
  //   why the script lets those modes continue past a failed first sync.
  // - A download is recorded locally and leaves the queue, so the next
  //   boot neither re-queues it nor counts it as still waiting.
  it("deletes a never-downloaded file only in two-way sync, and only when it is not queued", () => {
    const downloadEvents = [
      "Downloading Archive/old.csv",
      "Downloaded Archive/old.csv",
      "Accepted Archive/old.csv",
    ]
    const downloadedHash = sha256Hex("old")
    expect(scenarioResults.slice(0, 8)).toEqual([
      {
        label: "not queued",
        outcome: "returned true",
        events: [
          "Deleting remote file Archive/old.csv",
          'push Archive/old.csv [null,false,true,0,0,"",null]',
        ],
        stillQueued: false,
        recordedLocally: false,
        contents: null,
        synchash: null,
      },
      {
        label: "queued",
        outcome: "returned true",
        events: downloadEvents,
        stillQueued: false,
        recordedLocally: true,
        contents: "old",
        synchash: downloadedHash,
      },
      {
        label: "queued, download fails",
        outcome: "threw: Failed to download file, no data.",
        events: ["Downloading Archive/old.csv"],
        stillQueued: true,
        recordedLocally: false,
        contents: null,
        synchash: null,
      },
      {
        label: "queued, excluded by the filter",
        outcome: "returned true",
        events: [],
        stillQueued: false,
        recordedLocally: false,
        contents: null,
        synchash: null,
      },
      {
        label: "queued, pull-only",
        outcome: "returned true",
        events: downloadEvents,
        stillQueued: false,
        recordedLocally: true,
        contents: "old",
        synchash: downloadedHash,
      },
      {
        label: "queued, mirror-remote",
        outcome: "returned true",
        events: downloadEvents,
        stillQueued: false,
        recordedLocally: true,
        contents: "old",
        synchash: downloadedHash,
      },
      {
        label: "not queued, pull-only",
        outcome: "returned false",
        events: ["Fully synced"],
        stillQueued: false,
        recordedLocally: false,
        contents: null,
        synchash: null,
      },
      {
        label: "not queued, mirror-remote",
        outcome: "returned true",
        events: [
          "Restoring Archive/old.csv",
          "Downloading Archive/old.csv",
          "Downloaded Archive/old.csv",
        ],
        stillQueued: false,
        recordedLocally: true,
        contents: "old",
        synchash: downloadedHash,
      },
    ])
  })

  // The premise of init-first-sync's pull-only drop step:
  // - A download stores the SHA-256 hex of the served bytes as synchash, the
  //   same value as the record's hash.
  // - A queued row with that hash writes the synced version over an edit.
  // - Without a queued row, pull-only runs no other pass, so the edit and
  //   its synchash stay.
  // - A real update carries a new hash, which the drop step never matches.
  it("writes a queued synced version over a pull-only edit, and keeps the edit when nothing is queued", () => {
    expect(scenarioResults.slice(8, 12)).toEqual([
      {
        label: "downloaded, pull-only",
        outcome: "returned true",
        events: [
          "Downloading Data/table.csv",
          "Downloaded Data/table.csv",
          "Accepted Data/table.csv",
        ],
        stillQueued: false,
        recordedLocally: true,
        contents: "server text\n",
        synchash: syncedHash,
      },
      {
        label: "edited, synced version queued, pull-only",
        outcome: "returned true",
        events: editThenDownloadEvents,
        stillQueued: false,
        recordedLocally: true,
        contents: "server text\n",
        synchash: syncedHash,
      },
      {
        label: "edited, not queued, pull-only",
        outcome: "returned false",
        events: ["Fully synced"],
        stillQueued: false,
        recordedLocally: true,
        contents: "edited on this device\n",
        synchash: syncedHash,
      },
      {
        label: "edited, update queued, pull-only",
        outcome: "returned true",
        events: editThenDownloadEvents,
        stillQueued: false,
        recordedLocally: true,
        contents: "updated text\n",
        synchash: sha256Hex("updated text\n"),
      },
    ])
  })

  // Why the drop step runs only in pull-only: two-way sync rejects a queued
  // synced version and keeps the edit, and mirror-remote writes over it.
  it("keeps the edit in two-way sync and writes the queued synced version over it in mirror-remote", () => {
    expect(scenarioResults.slice(12, 14)).toEqual([
      {
        label: "edited, synced version queued, bidirectional",
        outcome: "returned true",
        events: ["Checking Data/table.csv", "Rejected server change Data/table.csv"],
        stillQueued: false,
        recordedLocally: true,
        contents: "edited on this device\n",
        synchash: syncedHash,
      },
      {
        label: "edited, synced version queued, mirror-remote",
        outcome: "returned true",
        events: editThenDownloadEvents,
        stillQueued: false,
        recordedLocally: true,
        contents: "server text\n",
        synchash: syncedHash,
      },
    ])
  })

  // Why init-first-sync queues a file that this device synced and then lost
  // from the vault folder:
  // - At startup the engine drops the record of a file its vault listing
  //   lacks, and the deletion scan then deletes the file remotely.
  // - A queued one is downloaded before that scan, so it comes back.
  it("deletes a file lost from the vault folder remotely, or downloads it again when it is queued", () => {
    expect(scenarioResults.slice(14, 16)).toEqual([
      {
        label: "lost from disk, not queued",
        outcome: "returned undefined",
        events: [
          "Deleting remote file Data/table.csv",
          'push Data/table.csv [null,false,true,0,0,"",null]',
          "Fully synced",
        ],
        stillQueued: false,
        recordedLocally: false,
        contents: null,
        synchash: null,
      },
      {
        label: "lost from disk, queued",
        outcome: "returned undefined",
        events: [
          "Downloading Data/table.csv",
          "Downloaded Data/table.csv",
          "Accepted Data/table.csv",
          // The stand-in server lists no folders, so the engine adds this one.
          "Uploading Data",
          'push Data ["",true,false,0,0,"",null]',
          "Fully synced",
        ],
        stillQueued: false,
        recordedLocally: true,
        contents: "server text\n",
        synchash: syncedHash,
      },
    ])
  })

  // Why init-first-sync can retry, and then refuse two-way sync: the file's
  // local record is already gone, so its queued entry is what still counts it.
  it("stops before deleting anything when a lost file's queued download fails", () => {
    expect(scenarioResults.slice(16, 17)).toEqual([
      {
        label: "lost from disk, queued, download fails",
        outcome: "threw: Failed to download file, no data.",
        events: ["Downloading Data/table.csv"],
        stillQueued: true,
        recordedLocally: false,
        contents: null,
        synchash: null,
      },
    ])
  })

  // Why init-first-sync queues a lost file only in two-way sync. Pull-only
  // leaves it with no local record, so the next start queues it as a file this
  // device never downloaded.
  it("never deletes a lost file remotely in pull-only or mirror-remote, and restores it in mirror-remote", () => {
    expect(scenarioResults.slice(17)).toEqual([
      {
        label: "lost from disk, not queued, pull-only",
        outcome: "returned undefined",
        events: ["Fully synced"],
        stillQueued: false,
        recordedLocally: false,
        contents: null,
        synchash: null,
      },
      {
        label: "lost from disk, not queued, mirror-remote",
        outcome: "returned undefined",
        events: [
          "Restoring table.csv",
          "Downloading table.csv",
          "Downloaded table.csv",
          "Fully synced",
        ],
        stillQueued: false,
        recordedLocally: true,
        contents: "server text\n",
        synchash: syncedHash,
      },
    ])
  })
})

describe("the image's Sync engine, run while a synced note takes another spelling", () => {
  // Obsidian Sync or a device that ignores the difference holds both names as
  // one file, so it keeps the note only when the old name's deletion arrives
  // first. The last result is the control that shows the engine pushes the other
  // order when the new name appears first.
  it("pushes the old name's deletion before the new name's upload", async () => {
    const renameResults = (await runRenameOracle(IMAGE))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))

    expect(renameResults).toEqual([
      {
        label: "the server's letter-case rename",
        pushes: ["delete Notes/Spec.md", "upload Notes/spec.md"],
        files: { "spec.md": "renamed note\n" },
      },
      {
        // The engine pushes a no-break space as a plain one
        label: "the server's rename to a plain space",
        pushes: ["delete Notes/Team plan.md", "upload Notes/Team plan.md"],
        files: { "Team plan.md": "renamed note\n" },
      },
      {
        label: "new name first",
        pushes: ["upload Notes/spec.md", "delete Notes/Spec.md"],
        files: { "spec.md": "renamed note\n" },
      },
    ])
  })
})

describe("remote image boot — a file the device never downloaded", () => {
  const name = uniqueName("undownloaded-file")
  // `let` because beforeAll assigns it after the boot; the tests only read it.
  let handle: ContainerHandle | undefined

  beforeAll(async () => {
    handle = await runContainer({
      name,
      image: IMAGE,
      env: { ...BASE_ENV, OB_STUB_UNDOWNLOADED_FILE: "1", PUBLIC_URL: "http://localhost:8000" },
      volumes: [],
      publishPort: true,
    })
    await waitForHealthz({ name, port: await publishedPort(name), deadlineMs: BOOT_DEADLINE_MS })
  })

  afterAll(async () => {
    await handle?.cleanup()
  })

  it("queues it for download before the first sync", async () => {
    const queuedPaths = await readQueuedPaths({ name, configDir: "/home/obsidian/.config" })
    expect(queuedPaths).toEqual(["Archive/old.md"])
    expect(await containerLogs(name)).toContain(
      "[obsidian-sync] Queued 1 file(s) or folder(s) in total that are not on this device.",
    )
  })

  it("leaves the sync state owned by the obsidian user", async () => {
    const owners = await dockerOrThrow([
      "exec",
      name,
      "sh",
      "-c",
      "stat -c '%U' /home/obsidian/.config/obsidian-headless/sync/ci-vault-id/* | sort -u",
    ])
    expect(owners.trim()).toBe("obsidian")
  })
})

/** Where the Sync client keeps its token in the single-volume layout. */
const SYNC_TOKEN_FILE = "/persist/config/obsidian-headless/auth_token"

/** Setup-mode scenarios run single-volume with a named volume, so the token
 *  the /setup page writes lands under /persist/config and survives the
 *  container's own restart. */
const setupModeEnv = (): Record<string, string> => {
  const { OBSIDIAN_AUTH_TOKEN: _omitted, ...envWithoutToken } = BASE_ENV
  return {
    ...envWithoutToken,
    STORAGE_ROOT: "/persist",
    RAILWAY_PUBLIC_DOMAIN: "ci.example.test",
    OBSIDIAN_API_URL: `http://127.0.0.1:${FAKE_OBSIDIAN_API_PORT}`,
  }
}

const postSetupForm = (port: number, fields: Record<string, string>): Promise<Response> => {
  return fetch(`http://127.0.0.1:${port}/setup`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
    redirect: "manual",
  })
}

describe("remote image boot — setup mode (no Sync token anywhere)", () => {
  const name = uniqueName("setup-mode")
  const volume = `${name}-persist`
  let handle: ContainerHandle | undefined
  let port = 0

  beforeAll(async () => {
    handle = await runContainer({
      name,
      image: IMAGE,
      env: setupModeEnv(),
      volumes: [`${volume}:/persist`],
      publishPort: true,
    })
    port = await publishedPort(name)
    await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
  })

  afterAll(async () => {
    await handle?.cleanup()
  })

  it("answers /healthz with the setup marker instead of the full server's body", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`)
    expect(await response.json()).toEqual({ ok: true, mode: "setup" })
  })

  it("answers every other path 503 with the derived setup URL", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: "setup required",
      setup_url: "https://ci.example.test/setup",
    })
  })

  it("publishes SETUP_MODE and skips every init step without calling the Sync client", async () => {
    const setupMode = await readContainerFile({
      name,
      path: "/run/s6/container_environment/SETUP_MODE",
    })
    const obCallsLogged = await pathExistsInContainer({
      name,
      path: "/persist/config/ob-calls.log",
    })
    const logs = await containerLogs(name)
    expect({ setupMode, obCallsLogged }).toEqual({
      setupMode: "1",
      obCallsLogged: false,
    })
    expect(logs).toContain("[vault-cortex] No Obsidian Sync token yet — starting in setup mode.")
    expect(logs).toContain(
      "[vault-cortex] Sign in at https://ci.example.test/setup — you will need your MCP_AUTH_TOKEN.",
    )
    expect(logs).toContain("[obsidian-sync] Setup mode — skipping login.")
    expect(logs).toContain("[obsidian-sync] Setup mode — skipping vault setup.")
    expect(logs).toContain("[obsidian-sync] Setup mode — skipping the first sync.")
  })

  it("keeps svc-obsidian-sync up (idle) so the setup page can be served", async () => {
    const status = await execInContainer(name, [
      "/command/s6-svstat",
      "-o",
      "up",
      "/run/service/svc-obsidian-sync",
    ])
    expect(status.stdout.trim()).toBe("true")
  })

  it("serves the sign-in page and rejects a wrong MCP token without contacting Obsidian", async () => {
    const page = await fetch(`http://127.0.0.1:${port}/setup`)
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(html).toContain("<h1>Connect Obsidian Sync</h1>")
    // RAILWAY_PUBLIC_DOMAIN is a container env var, so the hint proves the
    // s6 longrun hands the platform variable to the setup server.
    expect(html).toContain(
      "value from the service's Variables tab on Railway — it proves this is your server.",
    )

    const rejected = await postSetupForm(port, {
      token: "not-the-token",
      email: FAKE_OBSIDIAN_ACCOUNT.email,
      password: FAKE_OBSIDIAN_ACCOUNT.password,
    })
    expect(rejected.status).toBe(401)
    expect(await rejected.text()).toContain("That MCP token does not match this server.")
  })

  describe("after signing in on /setup", () => {
    let restartedPort = 0

    beforeAll(async () => {
      await startFakeObsidianApiInContainer({
        name,
        vaultName: BASE_ENV.VAULT_NAME,
      })
      const response = await postSetupForm(port, {
        token: FAKE_MCP_TOKEN,
        email: FAKE_OBSIDIAN_ACCOUNT.email,
        password: FAKE_OBSIDIAN_ACCOUNT.password,
      })
      const html = await response.text()

      if (!html.includes("<h1>Starting your server</h1>")) {
        throw new Error(`setup did not complete:\n${html}`)
      }
      // The setup server exits, the finish script halts the container.
      await waitForStopped({ name, deadlineMs: STOP_DEADLINE_MS })
    }, 60_000)

    it("stops the container with exit code 1 after announcing the restart", async () => {
      const exitCode = await containerExitCode(name)
      const logs = await containerLogs(name)
      expect(exitCode).toBe(1)
      expect(logs).toContain(
        "[vault-cortex] Setup complete — restarting the container to start Obsidian Sync.",
      )
    })

    describe("on the next boot", () => {
      beforeAll(async () => {
        await startContainer(name)
        restartedPort = await publishedPort(name)
        await waitForHealthz({
          name,
          port: restartedPort,
          deadlineMs: BOOT_DEADLINE_MS,
        })
      })

      it("finds the token on the volume, mode 600, and runs the full Sync sequence", async () => {
        const token = await readContainerFile({ name, path: SYNC_TOKEN_FILE })
        const mode = await execInContainer(name, ["stat", "-c", "%a", SYNC_TOKEN_FILE])
        const callLog = await readContainerFile({
          name,
          path: "/persist/config/ob-calls.log",
        })
        const logs = await containerLogs(name)
        expect({ token, mode: mode.stdout.trim(), callLog }).toEqual({
          token: FAKE_OBSIDIAN_ACCOUNT.token,
          mode: "600",
          callLog: callLogOf(FIRST_BOOT_SEQUENCE),
        })
        expect(logs).toContain("[obsidian-sync] Auth token found on the volume.")
      })

      it("answers /healthz as the full server and serves the synced note over MCP", async () => {
        const response = await fetch(`http://127.0.0.1:${restartedPort}/healthz`)
        expect(await response.json()).toEqual({ ok: true })
        expect(await readSyncedNoteOverMcp(restartedPort)).toBe(REMOTE_BOOT_NOTE)
      })

      it("answers /setup with the already-configured page, and leads a second sign-in there", async () => {
        const page = await fetch(`http://127.0.0.1:${restartedPort}/setup`)
        const post = await postSetupForm(restartedPort, {
          token: FAKE_MCP_TOKEN,
          email: FAKE_OBSIDIAN_ACCOUNT.email,
          password: FAKE_OBSIDIAN_ACCOUNT.password,
        })
        expect(page.status).toBe(200)
        expect(await page.text()).toContain("<h1>Already set up</h1>")
        expect([post.status, post.headers.get("location")]).toEqual([303, "/setup"])
      })
    })
  })
})

describe("remote image boot — token file on the volume rejected by the Sync client", () => {
  // The device signed in through /setup on an earlier boot; now `ob login`
  // rejects the stored token. The boot must keep the file and land in
  // setup mode with the notice — never delete the token or crash-loop.
  const name = uniqueName("stale-file-token")
  const volume = `${name}-persist`
  let handle: ContainerHandle | undefined
  let port = 0

  beforeAll(async () => {
    await seedSyncToken({
      image: IMAGE,
      volume,
      mountPath: "/persist",
      configDir: "/persist/config",
      token: "fake-stale-sync-token",
    })
    handle = await runContainer({
      name,
      image: IMAGE,
      env: { ...setupModeEnv(), OB_STUB_LOGIN_FAIL: "1" },
      volumes: [`${volume}:/persist`],
      publishPort: true,
    })
    port = await publishedPort(name)
    await waitForHealthz({ name, port, deadlineMs: FAILING_LOGIN_BOOT_DEADLINE_MS })
  }, FAILING_LOGIN_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    await handle?.cleanup()
  })

  it("tries the login five times, then boots into setup mode with the reason published", async () => {
    const callLog = await readContainerFile({
      name,
      path: "/persist/config/ob-calls.log",
    })
    const setupReason = await readContainerFile({
      name,
      path: "/run/s6/container_environment/SETUP_REASON",
    })
    const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()
    const logs = await containerLogs(name)
    expect({ callLog, setupReason, health }).toEqual({
      callLog: callLogOf(["login", "login", "login", "login", "login"]),
      setupReason: "login-failed",
      health: { ok: true, mode: "setup" },
    })
    expect(logs).toContain("[obsidian-sync] Auth token found on the volume.")
    expect(logs).toContain(
      "[obsidian-sync] WARNING: the saved Obsidian Sync login failed after 5 attempts — starting in setup mode.",
    )
  })

  it("keeps the rejected token file and tells the user on the sign-in page", async () => {
    const token = await readContainerFile({ name, path: SYNC_TOKEN_FILE })
    const html = await (await fetch(`http://127.0.0.1:${port}/setup`)).text()
    expect(token).toBe("fake-stale-sync-token")
    expect(html).toContain(
      '<div class="notice">The server could not log in to Obsidian with your saved login. Sign in again to replace it. If that fails too, Obsidian may not be answering, so wait a few minutes.</div>',
    )
  })

  it("restarts the setup server, not the container, when it dies before a sign-in", async () => {
    // Killed, the way a crash looks to s6. The rejected token on the volume
    // must not read as a completed sign-in: the finish script leaves the
    // container up and s6 brings the page back.
    await execInContainer(name, ["/command/s6-svc", "-k", "/run/service/svc-vault-mcp"])
    await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
    const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()
    const logs = await containerLogs(name)
    expect(health).toEqual({ ok: true, mode: "setup" })
    expect(logs).not.toContain("[vault-cortex] Setup complete")
  })
})

describe("remote image boot — env var token wins over a token file on the volume", () => {
  const name = uniqueName("env-over-file")
  const volume = `${name}-persist`
  let handle: ContainerHandle | undefined

  beforeAll(async () => {
    await seedSyncToken({
      image: IMAGE,
      volume,
      mountPath: "/persist",
      configDir: "/persist/config",
      token: "fake-file-token",
    })
    handle = await runContainer({
      name,
      image: IMAGE,
      env: {
        ...BASE_ENV,
        STORAGE_ROOT: "/persist",
        RAILWAY_PUBLIC_DOMAIN: "ci.example.test",
      },
      volumes: [`${volume}:/persist`],
      publishPort: true,
    })
    const port = await publishedPort(name)
    await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
  })

  afterAll(async () => {
    await handle?.cleanup()
  })

  it("boots normally on the env var without entering setup mode", async () => {
    const setupModePublished = await pathExistsInContainer({
      name,
      path: "/run/s6/container_environment/SETUP_MODE",
    })
    const callLog = await readContainerFile({
      name,
      path: "/persist/config/ob-calls.log",
    })
    const logs = await containerLogs(name)
    expect({ setupModePublished, callLog }).toEqual({
      setupModePublished: false,
      callLog: callLogOf(FIRST_BOOT_SEQUENCE),
    })
    expect(logs).toContain("[obsidian-sync] Auth token present.")
  })
})
