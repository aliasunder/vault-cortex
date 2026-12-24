/** Tests of the first sync with the real Sync engine. The image's own
 *  `init-first-sync` drives the image's own obsidian-headless engine, with the
 *  settings the image's own `ob sync-config` writes. Obsidian's server and the
 *  two commands that need it (`ob sync-setup` and `ob sync`) are stand-ins.
 *
 *  - The script's test file (`init-first-sync.test.ts`) writes the Sync store
 *    itself, and `sync-engine-oracle.ts` queues its own rows. Neither sees
 *    whether the engine accepts what the script writes into a store the engine
 *    wrote.
 *  - A client upgrade that changes the store or the order of a sync fails here,
 *    even when both halves still pass on their own.
 *
 *  Each test simulates container starts on one device: a first start that
 *  downloads the vault, a change made while nothing runs, and the starts after
 *  it. */

import { describe, expect, inject, it, vi } from "vitest"
import { createFirstSyncDevice, syncScriptLines } from "./helpers/first-sync-device.js"
import type {
  FirstSyncDevice,
  ServerFiles,
  StorageLayout,
  SyncMode,
} from "./helpers/first-sync-device.js"

const IMAGE = inject("remoteImage")

// A failing first sync runs the engine three times.
vi.setConfig({ testTimeout: 120_000 })

const SERVER_FILES: ServerFiles = {
  "Notes/": "",
  "Notes/kept.md": "kept",
  "Projects/": "",
  "Projects/Plan.md": "the plan",
  "Projects/Café.md": "accented name",
  "data.csv": "1,2\n",
  "scan.pdf": "a scan",
  ".obsidian/app.json": '{"theme":"dark"}',
}

const ALL_VAULT_FILES = {
  ".obsidian/app.json": '{"theme":"dark"}',
  "Notes/kept.md": "kept",
  "Projects/Café.md": "accented name",
  "Projects/Plan.md": "the plan",
  "data.csv": "1,2\n",
  "scan.pdf": "a scan",
}

/** A folder with two notes, an attachment and a settings file. The script queues
 *  the folder and its notes. The setup step has already queued the other two,
 *  because the Sync client's default filter keeps them out. */
const LOST_PATHS = ["Projects", "data.csv", ".obsidian/app.json"]

const FIRST_ATTEMPT_LINE =
  "[obsidian-sync] First sync (attempt 1/3) — waiting for completion before starting services..."
const COMPLETE_LINE = "[obsidian-sync] First sync complete."

/** Creates a device whose first start has downloaded the whole vault. */
const createSyncedDevice = async (options: {
  syncMode: SyncMode
  layout: StorageLayout
}): Promise<FirstSyncDevice> => {
  const device = await createFirstSyncDevice({
    image: IMAGE,
    serverFiles: SERVER_FILES,
    ...options,
  })

  const firstStart = await device.start()

  // Every scenario needs the files on disk and recorded before it removes any.
  expect(firstStart.code).toBe(0)
  expect(await device.readVault()).toEqual(ALL_VAULT_FILES)
  return device
}

const LAYOUT_CASES: ReadonlyArray<{ layout: StorageLayout }> = [
  { layout: "three volumes" },
  { layout: "a single volume" },
]

describe("first sync with the image's Sync engine — two-way sync", () => {
  it.each(LAYOUT_CASES)(
    "downloads files lost from $layout again and deletes nothing remotely",
    async ({ layout }) => {
      const device = await createSyncedDevice({ syncMode: "bidirectional", layout })
      await device.removeFromVault(LOST_PATHS)

      const start = await device.start()

      expect(await device.readPushes()).toEqual([])
      expect(await device.readVault()).toEqual(ALL_VAULT_FILES)
      expect(start.code).toBe(0)
      expect(syncScriptLines(start.stderr)).toEqual([
        "[obsidian-sync] WARNING: 3 synced file(s) or folder(s) are missing from the vault folder. Queued them to download again from Obsidian Sync.",
        "[obsidian-sync] If you removed them on purpose, delete them in Obsidian or through an AI agent once the server is running.",
      ])
      expect(syncScriptLines(start.stdout)).toEqual([
        "[obsidian-sync] Queued 3 file(s) or folder(s) in total that are not on this device.",
        FIRST_ATTEMPT_LINE,
        COMPLETE_LINE,
      ])
    },
  )

  it("queues nothing on a start after the lost files came back", async () => {
    const device = await createSyncedDevice({
      syncMode: "bidirectional",
      layout: "three volumes",
    })
    await device.removeFromVault(LOST_PATHS)
    await device.start()

    const nextStart = await device.start()

    expect(await device.readPushes()).toEqual([])
    expect(await device.readVault()).toEqual(ALL_VAULT_FILES)
    expect(nextStart.code).toBe(0)
    expect(syncScriptLines(nextStart.stderr)).toEqual([])
    expect(syncScriptLines(nextStart.stdout)).toEqual([FIRST_ATTEMPT_LINE, COMPLETE_LINE])
  })

  it.each(LAYOUT_CASES)(
    "refuses to start while files lost from $layout can't download, and restores them once they can",
    async ({ layout }) => {
      const device = await createSyncedDevice({ syncMode: "bidirectional", layout })
      await device.removeFromVault(LOST_PATHS)
      await device.setDownloadsFail(true)

      const failingStart = await device.start()

      expect(await device.readPushes()).toEqual([])
      expect(failingStart.code).toBe(1)
      expect(syncScriptLines(failingStart.stderr)).toEqual([
        "[obsidian-sync] WARNING: 3 synced file(s) or folder(s) are missing from the vault folder. Queued them to download again from Obsidian Sync.",
        "[obsidian-sync] If you removed them on purpose, delete them in Obsidian or through an AI agent once the server is running.",
        "[obsidian-sync] First sync failed — retrying in 10s...",
        "[obsidian-sync] First sync failed — retrying in 10s...",
        // The folder came back without a download, so its two notes, the CSV and
        // the settings file are left.
        "[obsidian-sync] ERROR: First sync failed with 4 file(s) still waiting to download.",
        "[obsidian-sync] Refusing to start two-way sync: it could delete those files from Obsidian Sync and your other devices.",
        "[obsidian-sync] The count may include files excluded by SYNC_FILE_TYPES, SYNC_EXCLUDED_FOLDERS, or SYNC_CONFIGS — those are dropped from the queue during a successful sync.",
        "[obsidian-sync] Check the network, your Obsidian Sync login, and the log above for a file that keeps failing to download — the container's restart policy retries.",
        "[obsidian-sync] To start the MCP server while the downloads retry, set SYNC_MODE=pull-only — it never deletes anything from Obsidian Sync. The server is read-only until you set it back.",
      ])

      await device.setDownloadsFail(false)
      const nextStart = await device.start()

      expect(await device.readPushes()).toEqual([])
      expect(await device.readVault()).toEqual(ALL_VAULT_FILES)
      expect(nextStart.code).toBe(0)
    },
  )

  it("downloads a file the filter kept out once the filter allows it, and deletes nothing remotely", async () => {
    const device = await createFirstSyncDevice({
      image: IMAGE,
      syncMode: "bidirectional",
      layout: "three volumes",
      serverFiles: SERVER_FILES,
    })
    await device.start({ fileTypes: "image,audio,video,unsupported" })
    const { "scan.pdf": _filteredOut, ...filteredVaultFiles } = ALL_VAULT_FILES
    expect(await device.readVault()).toEqual(filteredVaultFiles)

    const start = await device.start()

    expect(await device.readPushes()).toEqual([])
    expect(await device.readVault()).toEqual(ALL_VAULT_FILES)
    expect(start.code).toBe(0)
    expect(syncScriptLines(start.stderr)).toEqual([])
  })
})

describe("first sync with the image's Sync engine — modes that never upload", () => {
  it("restores lost files on the same start in mirror-remote", async () => {
    const device = await createSyncedDevice({
      syncMode: "mirror-remote",
      layout: "three volumes",
    })
    await device.removeFromVault(LOST_PATHS)

    const start = await device.start()

    expect(await device.readPushes()).toEqual([])
    expect(await device.readVault()).toEqual(ALL_VAULT_FILES)
    expect(start.code).toBe(0)
    expect(syncScriptLines(start.stderr)).toEqual([])
  })

  it("restores lost files one start later in pull-only", async () => {
    const device = await createSyncedDevice({ syncMode: "pull-only", layout: "three volumes" })
    await device.removeFromVault(LOST_PATHS)

    const firstStart = await device.start()

    const {
      "Projects/Plan.md": _lostPlan,
      "Projects/Café.md": _lostCafe,
      ...firstStartFiles
    } = ALL_VAULT_FILES
    expect(await device.readVault()).toEqual(firstStartFiles)
    expect(firstStart.code).toBe(0)
    expect(syncScriptLines(firstStart.stderr)).toEqual([])

    const secondStart = await device.start()

    expect(await device.readPushes()).toEqual([])
    expect(await device.readVault()).toEqual(ALL_VAULT_FILES)
    expect(secondStart.code).toBe(0)
  })
})

describe("first sync with the image's Sync engine — pull-only edits", () => {
  it.each(LAYOUT_CASES)(
    "keeps a synced file edited on this device across a start ($layout)",
    async ({ layout }) => {
      const device = await createSyncedDevice({ syncMode: "pull-only", layout })
      await device.writeToVault("data.csv", "edited here")

      const start = await device.start()

      expect(await device.readVault()).toEqual({ ...ALL_VAULT_FILES, "data.csv": "edited here" })
      expect(await device.readPushes()).toEqual([])
      expect(start.code).toBe(0)
      // The setup step had queued the synced version, so the edit was at risk.
      expect(syncScriptLines(start.stdout)).toEqual([
        "[obsidian-sync] Skipped 1 queued download(s) of the version this device last synced (pull-only).",
        FIRST_ATTEMPT_LINE,
        COMPLETE_LINE,
      ])
    },
  )
})

describe("first sync with the image's Sync engine — SYNC_MODE changed between starts", () => {
  it("keeps a two-way edit that never uploaded through a pull-only start, and uploads it once sync is two-way again", async () => {
    const device = await createSyncedDevice({
      syncMode: "bidirectional",
      layout: "three volumes",
    })
    await device.writeToVault("data.csv", "edited here")

    const pullOnlyStart = await device.start({ syncMode: "pull-only" })

    expect(pullOnlyStart.code).toBe(0)
    expect(await device.readVault()).toEqual({ ...ALL_VAULT_FILES, "data.csv": "edited here" })
    expect(await device.readPushes()).toEqual([])

    const twoWayStart = await device.start({ syncMode: "bidirectional" })

    expect(twoWayStart.code).toBe(0)
    expect(await device.readVault()).toEqual({ ...ALL_VAULT_FILES, "data.csv": "edited here" })
    expect(await device.readPushes()).toEqual(["upload data.csv"])
  })
})

describe("first sync with the image's Sync engine — the whole vault is gone", () => {
  it.each([
    { syncMode: "bidirectional" },
    { syncMode: "pull-only" },
    { syncMode: "mirror-remote" },
  ] as const)(
    "stops in $syncMode before syncing, and downloads the vault once the Sync setup is deleted",
    async ({ syncMode }) => {
      const device = await createSyncedDevice({ syncMode, layout: "three volumes" })
      await device.removeFromVault(["Notes", "Projects", "data.csv", "scan.pdf", ".obsidian"])

      const stoppedStart = await device.start()

      expect(await device.readPushes()).toEqual([])
      expect(await device.readVault()).toEqual({})
      expect(stoppedStart.code).toBe(1)
      expect(syncScriptLines(stoppedStart.stderr).at(0)).toBe(
        "[obsidian-sync] ERROR: The vault is empty but this device has previously synced.",
      )

      await device.deleteSyncSetup()
      const freshStart = await device.start()

      expect(await device.readPushes()).toEqual([])
      expect(await device.readVault()).toEqual(ALL_VAULT_FILES)
      expect(freshStart.code).toBe(0)
    },
  )
})
