import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { describe, expect, it, onTestFinished } from "vitest"

import { runsAsRoot } from "../../__tests__/runs-as-root.js"
import { loadConfig } from "../config.js"

/**
 * Behavioral spec for the remote image's first-sync gate
 * (rootfs/etc/s6-overlay/scripts/init-first-sync). The script's failure
 * policy keeps memory templates and missing files from overwriting or
 * deleting the user's real notes — a flipped condition would silently
 * reopen that data-loss window with CI green — so every branch is
 * exercised here by running the real script under `sh` with stub `ob`,
 * `s6-setuidgid`, and `sleep` executables on PATH.
 */

const SCRIPT_PATH = resolve(__dirname, "../../../rootfs/etc/s6-overlay/scripts/init-first-sync")

/** Stub `ob`: logs each invocation. `ob sync-config --json` prints the config
 *  file the test wrote, or fails when there is none. `ob sync` exits with the
 *  Nth line of the outcomes file (last line repeats when calls exceed lines).
 *  With OB_SYNC_ERASES_QUEUE_IN set to a state.db path, `ob sync` first
 *  empties that store's queue, as the real client does when it skips a
 *  superseded entry and then fails the newer download. */
const OB_STUB = `#!/bin/sh
echo "$*" >> "$OB_CALL_LOG"
if [ "$1" = "sync-config" ]; then
  [ -f "$OB_SYNC_CONFIG_JSON" ] || exit 1
  cat "$OB_SYNC_CONFIG_JSON"
  exit 0
fi
if [ "$1" != "sync" ]; then exit 0; fi
if [ -n "$OB_SYNC_ERASES_QUEUE_IN" ]; then
  node --no-warnings -e '
    const { DatabaseSync } = require("node:sqlite")
    const db = new DatabaseSync(process.argv[1])
    db.exec("DELETE FROM pending_files")
    db.close()
  ' "$OB_SYNC_ERASES_QUEUE_IN"
fi
SYNC_CALL_COUNT=$(grep -c '^sync$' "$OB_CALL_LOG")
OUTCOME=$(sed -n "\${SYNC_CALL_COUNT}p" "$OB_SYNC_OUTCOMES")
if [ -z "$OUTCOME" ]; then OUTCOME=$(sed -n '$p' "$OB_SYNC_OUTCOMES"); fi
exit "$OUTCOME"
`

/** Stub `s6-setuidgid`: logs the user and command name, drops the user
 *  argument, and runs the command. With SETUIDGID_FAIL_IF_COMMAND_HAS set,
 *  a command containing that text exits 1 instead of running. */
const SETUIDGID_STUB = `#!/bin/sh
echo "$1 $2" >> "$SETUIDGID_CALL_LOG"
shift
if [ -n "\${SETUIDGID_FAIL_IF_COMMAND_HAS:-}" ]; then
  case "$*" in
    *"$SETUIDGID_FAIL_IF_COMMAND_HAS"*) exit 1 ;;
  esac
fi
exec "$@"
`

/** What `ob sync-config --json` prints for the active vault by default. */
const DEFAULT_SYNC_CONFIG = { vaultId: "vault-id", syncMode: "bidirectional" }

/** One row of the engine's server_files or pending_files table: the record
 *  the server pushed, stored as JSON in `data`. */
type SyncRecord = {
  path: string
  uid: number
  folder?: boolean
  deleted?: boolean
  hash?: string
}

/** One row of the engine's local_files table, stored as JSON in `data`.
 *  `synchash` is the hash of the server version the file last synced from. */
type LocalRecord = {
  path: string
  folder: boolean
  hash: string
  synchash: string
}

/** Stub `sleep`: no-op so retry pauses don't slow the suite down. */
const SLEEP_STUB = `#!/bin/sh
exit 0
`

type GateRun = {
  status: number | null
  stdout: string
  stderr: string
  syncCalls: number
  /** Obsidian config directory the script resolved. */
  configDir: string
  /** The VAULT_PATH the script ran with. */
  vaultPath: string
  /** Every `ob` invocation, in order (subcommand + args). */
  obCalls: string[]
  /** Every `s6-setuidgid` invocation as "<user> <command>". */
  setuidgidCalls: string[]
  /** The active store's state.db, for reading what the script wrote. */
  activeStateDbPath: string
}

type GateRunOptions = {
  /** One `ob sync` exit code per attempt; the last entry repeats. */
  syncOutcomes: number[]
  /** Run with SETUP_MODE=1 published by init-check-auth. */
  setupMode?: boolean
  vaultName?: string
  memoryDir?: string
  memoryEnabled?: string
  /** Vault-relative directories to create before running. */
  vaultDirs?: string[]
  /** Vault-relative empty files to create before running (parents created). */
  vaultFiles?: string[]
  /** Vault-relative symbolic links to create before running, each pointing
   *  at its target as written (parents created). */
  vaultSymlinks?: { path: string; target: string }[]
  /** Vault-relative folders whose permissions are all removed after the files
   *  above are written, so a non-root stat of anything inside fails (EACCES). */
  lockedVaultDirs?: string[]
  /** When false, VAULT_PATH points at a directory that doesn't exist. */
  vaultExists?: boolean
  /** Number of files to record in the device's sync state
   *  (`obsidian-headless/sync/<vaultId>/state.db`, `local_files` table) —
   *  what a prior sync would have left behind. Omit for a fresh device. */
  knownSyncFiles?: number
  /** Number of folder rows to record alongside the files — the engine keeps
   *  a row per folder too, marked `"folder": true`. These must not count. */
  knownSyncFolders?: number
  /** Number of files to record in a second store
   *  (`obsidian-headless/sync/<otherVaultId>/state.db`) — a device whose
   *  sync root holds more than one vault's state. Omit for one store. */
  secondStoreSyncFiles?: number
  /** When true, writes a state.db that is not a SQLite database. */
  corruptSyncState?: boolean
  /** When true, runs with XDG_CONFIG_HOME pointing at a directory outside
   *  $HOME (single-volume mode) — the sync state must be read from there. */
  xdgConfigHome?: boolean
  /** What `ob sync-config --json` prints, as raw text. `null` makes the
   *  command fail. Defaults to DEFAULT_SYNC_CONFIG. */
  syncConfigJson?: string | null
  /** Rows to write to the active store's server_files table. */
  serverRecords?: SyncRecord[]
  /** Rows to write to the active store's pending_files table. */
  pendingRecords?: SyncRecord[]
  /** When true, the active store's pending_files table also holds a row
   *  whose path column is NULL, which the engine's schema allows. */
  pathlessPendingRow?: boolean
  /** Paths to write to the active store's local_files table. */
  localPaths?: string[]
  /** Full records to write to the active store's local_files table. */
  localRecords?: LocalRecord[]
  /** Server rows to write to a second, inactive store. */
  inactiveStoreServerRecords?: SyncRecord[]
  /** When true, the active store has only a local_files table. */
  unrecognizedStoreSchema?: boolean
  /** SYNC_MODE as the container environment sets it. */
  syncModeEnv?: string
  /** When true, every `ob sync` empties the active store's queue first. */
  syncErasesQueue?: boolean
  /** When true, the queued-download count fails while the queue step still
   *  runs — the count reads the same columns, so no store layout can break
   *  it alone. */
  queuedDownloadCountFails?: boolean
}

/** The sync engine's own schema for the three tables the script reads. */
const SYNC_STATE_SCHEMA =
  "CREATE TABLE local_files (path TEXT PRIMARY KEY, data TEXT NOT NULL);" +
  "CREATE TABLE server_files (path TEXT PRIMARY KEY, data TEXT NOT NULL);" +
  "CREATE TABLE pending_files (uid INTEGER PRIMARY KEY, path TEXT, data TEXT NOT NULL);"

/** The row `pathlessPendingRow` writes to pending_files. */
const PATHLESS_PENDING_ROW = { uid: 99, path: null, data: JSON.stringify({ uid: 99 }) }

/** Mirror of the sync engine's store. local_files gets one row per known
 *  file and one per folder, each row's data carrying the engine's `folder`
 *  flag, plus a row per listed path. */
const writeSyncState = ({
  stateDbPath,
  knownFiles = 0,
  knownFolders = 0,
  localPaths = [],
  localRecords = [],
  serverRecords = [],
  pendingRecords = [],
  pathlessPendingRow = false,
  schema = SYNC_STATE_SCHEMA,
}: {
  stateDbPath: string
  knownFiles?: number
  knownFolders?: number
  localPaths?: string[]
  localRecords?: LocalRecord[]
  serverRecords?: SyncRecord[]
  pendingRecords?: SyncRecord[]
  pathlessPendingRow?: boolean
  schema?: string
}): void => {
  mkdirSync(dirname(stateDbPath), { recursive: true })
  const db = new DatabaseSync(stateDbPath)
  db.exec(schema)
  const insertLocal = db.prepare("INSERT INTO local_files VALUES (?, ?)")
  for (let fileIndex = 0; fileIndex < knownFiles; fileIndex += 1) {
    insertLocal.run(`note-${fileIndex}.md`, JSON.stringify({ folder: false }))
  }
  for (let folderIndex = 0; folderIndex < knownFolders; folderIndex += 1) {
    insertLocal.run(`folder-${folderIndex}`, JSON.stringify({ folder: true }))
  }
  for (const localPath of localPaths) {
    insertLocal.run(localPath, JSON.stringify({ path: localPath, folder: false }))
  }
  for (const localRecord of localRecords) {
    insertLocal.run(localRecord.path, JSON.stringify(localRecord))
  }
  for (const serverRecord of serverRecords) {
    db.prepare("INSERT INTO server_files VALUES (?, ?)").run(
      serverRecord.path,
      JSON.stringify(serverRecord),
    )
  }
  for (const pendingRecord of pendingRecords) {
    db.prepare("INSERT INTO pending_files VALUES (?, ?, ?)").run(
      pendingRecord.uid,
      pendingRecord.path,
      JSON.stringify(pendingRecord),
    )
  }
  if (pathlessPendingRow) {
    db.prepare("INSERT INTO pending_files VALUES (?, NULL, ?)").run(
      PATHLESS_PENDING_ROW.uid,
      PATHLESS_PENDING_ROW.data,
    )
  }
  db.close()
}

/** The pending_files rows of a store, in the engine's own order (by uid). */
const readPendingRows = (
  stateDbPath: string,
): { uid: number; path: string | null; data: string }[] => {
  const db = new DatabaseSync(stateDbPath, { readOnly: true })
  const rows = db.prepare("SELECT uid, path, data FROM pending_files ORDER BY uid").all()
  db.close()
  return rows.map((row) => ({
    uid: Number(row.uid),
    path: row.path === null ? null : String(row.path),
    data: String(row.data),
  }))
}

// eslint-disable-next-line complexity -- this function is over the limit; split it before adding a branch
const runGateScript = (options: GateRunOptions): GateRun => {
  const tempDir = mkdtempSync(join(tmpdir(), "init-first-sync-"))
  onTestFinished(() => rmSync(tempDir, { recursive: true, force: true }))
  const stubBinDir = join(tempDir, "bin")
  const vaultPath = join(tempDir, "vault")
  const homeDir = join(tempDir, "home")
  const legacyConfigDir = join(homeDir, ".config")
  const xdgConfigDir = join(tempDir, "persist", "config")
  const configDir = options.xdgConfigHome ? xdgConfigDir : legacyConfigDir
  const syncStateDir = join(configDir, "obsidian-headless", "sync", "vault-id")
  mkdirSync(stubBinDir)
  mkdirSync(legacyConfigDir, { recursive: true })
  mkdirSync(xdgConfigDir, { recursive: true })
  if (options.vaultExists ?? true) {
    mkdirSync(vaultPath)
  }
  for (const vaultDir of options.vaultDirs ?? []) {
    mkdirSync(join(vaultPath, vaultDir), { recursive: true })
  }
  for (const vaultFile of options.vaultFiles ?? []) {
    mkdirSync(dirname(join(vaultPath, vaultFile)), { recursive: true })
    writeFileSync(join(vaultPath, vaultFile), "")
  }
  for (const vaultSymlink of options.vaultSymlinks ?? []) {
    mkdirSync(dirname(join(vaultPath, vaultSymlink.path)), { recursive: true })
    symlinkSync(vaultSymlink.target, join(vaultPath, vaultSymlink.path))
  }
  for (const lockedVaultDir of options.lockedVaultDirs ?? []) {
    const lockedPath = join(vaultPath, lockedVaultDir)
    chmodSync(lockedPath, 0o000)
    // onTestFinished runs its callbacks in reverse order, so the folder is
    // searchable again before the temp folder's removal descends into it.
    onTestFinished(() => chmodSync(lockedPath, 0o755))
  }
  const activeStateDbPath = join(syncStateDir, "state.db")
  // knownSyncFiles: 0 is a real case (a store that records nothing), so it
  // needs the explicit undefined check.
  const activeStoreSeeded =
    options.knownSyncFiles !== undefined ||
    Boolean(
      options.serverRecords || options.pendingRecords || options.localPaths || options.localRecords,
    ) ||
    Boolean(options.unrecognizedStoreSchema)

  if (activeStoreSeeded) {
    writeSyncState({
      stateDbPath: activeStateDbPath,
      knownFiles: options.knownSyncFiles ?? 0,
      knownFolders: options.knownSyncFolders ?? 0,
      localPaths: options.localPaths ?? [],
      localRecords: options.localRecords ?? [],
      serverRecords: options.serverRecords ?? [],
      pendingRecords: options.pendingRecords ?? [],
      pathlessPendingRow: options.pathlessPendingRow ?? false,
      ...(options.unrecognizedStoreSchema
        ? { schema: "CREATE TABLE local_files (path TEXT PRIMARY KEY, data TEXT NOT NULL);" }
        : {}),
    })
  }
  if (options.inactiveStoreServerRecords) {
    writeSyncState({
      stateDbPath: join(dirname(syncStateDir), "vault-id-inactive", "state.db"),
      serverRecords: options.inactiveStoreServerRecords,
    })
  }
  if (options.secondStoreSyncFiles !== undefined) {
    // Despite the "second" in its name, the glob lists this store first:
    // "vault-id-second/state.db" sorts before "vault-id/state.db" because
    // "-" < "/". The two-store specs cover both positions.
    const secondStoreDir = join(dirname(syncStateDir), "vault-id-second")
    mkdirSync(secondStoreDir, { recursive: true })
    writeSyncState({
      stateDbPath: join(secondStoreDir, "state.db"),
      knownFiles: options.secondStoreSyncFiles,
    })
  }
  if (options.corruptSyncState) {
    mkdirSync(syncStateDir, { recursive: true })
    writeFileSync(join(syncStateDir, "state.db"), "not a database")
  }

  writeFileSync(join(stubBinDir, "ob"), OB_STUB, { mode: 0o755 })
  writeFileSync(join(stubBinDir, "s6-setuidgid"), SETUIDGID_STUB, {
    mode: 0o755,
  })
  writeFileSync(join(stubBinDir, "sleep"), SLEEP_STUB, { mode: 0o755 })

  const callLogPath = join(tempDir, "ob-calls.log")
  writeFileSync(callLogPath, "")
  const setuidgidCallLogPath = join(tempDir, "setuidgid-calls.log")
  writeFileSync(setuidgidCallLogPath, "")
  const outcomesPath = join(tempDir, "sync-outcomes")
  writeFileSync(outcomesPath, `${options.syncOutcomes.join("\n")}\n`)
  const syncConfigJsonPath = join(tempDir, "sync-config.json")
  const syncConfigJson =
    options.syncConfigJson === undefined
      ? JSON.stringify(DEFAULT_SYNC_CONFIG)
      : options.syncConfigJson

  if (syncConfigJson !== null) {
    writeFileSync(syncConfigJsonPath, syncConfigJson)
  }

  const result = spawnSync("sh", [SCRIPT_PATH], {
    encoding: "utf8",
    env: {
      PATH: `${stubBinDir}:${process.env.PATH ?? ""}`,
      HOME: homeDir,
      VAULT_PATH: vaultPath,
      OB_CALL_LOG: callLogPath,
      OB_SYNC_OUTCOMES: outcomesPath,
      OB_SYNC_CONFIG_JSON: syncConfigJsonPath,
      SETUIDGID_CALL_LOG: setuidgidCallLogPath,
      ...(options.setupMode ? { SETUP_MODE: "1" } : {}),
      ...(options.vaultName === undefined ? {} : { VAULT_NAME: options.vaultName }),
      ...(options.memoryDir === undefined ? {} : { MEMORY_DIR: options.memoryDir }),
      ...(options.memoryEnabled === undefined ? {} : { MEMORY_ENABLED: options.memoryEnabled }),
      ...(options.xdgConfigHome ? { XDG_CONFIG_HOME: xdgConfigDir } : {}),
      ...(options.syncModeEnv ? { SYNC_MODE: options.syncModeEnv } : {}),
      ...(options.syncErasesQueue ? { OB_SYNC_ERASES_QUEUE_IN: activeStateDbPath } : {}),
      ...(options.queuedDownloadCountFails
        ? { SETUIDGID_FAIL_IF_COMMAND_HAS: "COUNT(DISTINCT queued.path)" }
        : {}),
    },
  })

  const readLoggedCalls = (logPath: string): string[] => {
    return readFileSync(logPath, "utf8")
      .split("\n")
      .filter((loggedCall) => loggedCall !== "")
  }
  const obCalls = readLoggedCalls(callLogPath)
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    syncCalls: obCalls.filter((obCall) => obCall === "sync").length,
    configDir,
    vaultPath,
    obCalls,
    setuidgidCalls: readLoggedCalls(setuidgidCallLogPath),
    activeStateDbPath,
  }
}

describe("init-first-sync gate script", () => {
  const FAILED_ATTEMPT_RETRIES =
    "[obsidian-sync] First sync failed — retrying in 10s...\n" +
    "[obsidian-sync] First sync failed — retrying in 10s...\n"

  const WARN_AND_CONTINUE =
    "[obsidian-sync] WARNING: First sync did not complete — starting services anyway.\n" +
    "[obsidian-sync] Continuous sync will keep retrying; check the network and your Obsidian Sync login if this persists.\n"

  const attemptLine = (attempt: number): string => {
    return `[obsidian-sync] First sync (attempt ${attempt}/3) — waiting for completion before starting services...\n`
  }

  const SYNC_COMPLETE = "[obsidian-sync] First sync complete.\n"

  const MEMORY_FOLDER_REFUSAL =
    "[obsidian-sync] ERROR: First sync failed and the memory folder ('About Me') has not synced yet.\n" +
    "[obsidian-sync] Refusing to start: the MCP server would create memory template files\n" +
    "[obsidian-sync] that sync could push over your real notes once it recovers.\n" +
    "[obsidian-sync] Check the network and your Obsidian Sync login — the container's restart policy retries.\n"

  const emptyVaultRefusal = (configDir: string): string => {
    return (
      "[obsidian-sync] ERROR: The vault is empty but this device has previously synced.\n" +
      "[obsidian-sync] Two-way sync can delete files from your other devices when they are missing here, so the container stops instead.\n" +
      "[obsidian-sync] If the vault volume is detached, re-attach it.\n" +
      `[obsidian-sync] Otherwise, start fresh: remove the Obsidian config directory (${configDir} — the obsidian_config volume under Compose, or the config directory under STORAGE_ROOT). The server then downloads the vault from Obsidian Sync.\n` +
      "[obsidian-sync] That directory also holds a sign-in made on the /setup page. If you used it, sign in there again after the next start.\n" +
      "[obsidian-sync] If you restore a backup, restore the vault and that directory from the same backup. An older vault next to a newer config directory uploads old versions of your notes over newer ones.\n"
    )
  }

  /** Keeps only the script's own lines. A shell's cd error or a Node stack
   *  trace can come first, and its wording varies by shell and machine. */
  const scriptLinesFrom = (output: string): string => {
    const scriptLines = output.split("\n").filter((outputLine) => {
      return outputLine.startsWith("[obsidian-sync] ")
    })
    return scriptLines.map((scriptLine) => `${scriptLine}\n`).join("")
  }

  it("skips the first sync in setup mode, before the vault directory check", () => {
    // With no vault directory and no setup mode, the cd fails and the
    // script exits 1, so the exit 0 proves the guard ran first.
    const run = runGateScript({
      syncOutcomes: [0],
      setupMode: true,
      vaultExists: false,
    })

    expect(run.status).toBe(0)
    expect(run.syncCalls).toBe(0)
    expect(run.stdout).toBe("[obsidian-sync] Setup mode — skipping the first sync.\n")
    expect(run.stderr).toBe("")
  })

  it("exits 0 after a single attempt when the first sync succeeds", () => {
    const run = runGateScript({ syncOutcomes: [0], vaultName: "Test" })

    expect(run.status).toBe(0)
    expect(run.syncCalls).toBe(1)
    expect(run.stdout).toBe(attemptLine(1) + SYNC_COMPLETE)
  })

  it("retries and succeeds when a later attempt completes", () => {
    const run = runGateScript({ syncOutcomes: [1, 0], vaultName: "Test" })

    expect(run.status).toBe(0)
    expect(run.syncCalls).toBe(2)
    expect(run.stdout).toBe(attemptLine(1) + attemptLine(2) + SYNC_COMPLETE)
  })

  it("refuses to start when sync fails and the memory folder has not synced", () => {
    const run = runGateScript({ syncOutcomes: [1], vaultName: "Test" })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(3)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + MEMORY_FOLDER_REFUSAL)
  })

  it("refuses on a content-warm vault whose memory folder has not synced", () => {
    // Pins fatality to the memory folder specifically — a regression to a
    // vault-warmth check (any visible content ⇒ warn-and-continue) would
    // let templates overwrite real memory files on partially synced volumes.
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      vaultDirs: ["Projects"],
    })

    expect(run.status).toBe(1)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + MEMORY_FOLDER_REFUSAL)
  })

  it("still refuses when only hidden entries arrived before the failure", () => {
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      vaultDirs: [".obsidian"],
    })

    expect(run.status).toBe(1)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + MEMORY_FOLDER_REFUSAL)
  })

  it.each([
    { label: "pull-only", syncMode: "pull-only" },
    { label: "mirror-remote", syncMode: "mirror-remote" },
  ])(
    "warns and continues in $label mode when the memory folder has not synced, since that mode never uploads",
    ({ syncMode }) => {
      const run = runGateScript({
        syncOutcomes: [1],
        vaultName: "Test",
        syncConfigJson: JSON.stringify({ vaultId: "vault-id", syncMode }),
      })

      expect(run.status).toBe(0)
      expect(run.syncCalls).toBe(3)
      expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + WARN_AND_CONTINUE)
    },
  )

  it("warns and continues when sync fails but the memory folder is present", () => {
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      vaultDirs: ["About Me"],
    })

    expect(run.status).toBe(0)
    expect(run.syncCalls).toBe(3)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + WARN_AND_CONTINUE)
  })

  it("warns and continues when sync fails and the memory layer is disabled", () => {
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      memoryEnabled: "false",
    })

    expect(run.status).toBe(0)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + WARN_AND_CONTINUE)
  })

  it("warns and continues when the memory layer is disabled via the 0 spelling", () => {
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      memoryEnabled: "0",
    })

    expect(run.status).toBe(0)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + WARN_AND_CONTINUE)
  })

  it("treats MEMORY_ENABLED case-insensitively, matching config.ts asBool", () => {
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      memoryEnabled: "FALSE",
    })

    expect(run.status).toBe(0)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + WARN_AND_CONTINUE)
  })

  it("exits 1 without syncing when VAULT_PATH does not exist", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      vaultExists: false,
    })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    // The shell prints its own cd error first, worded differently by each sh.
    expect(scriptLinesFrom(run.stderr)).toBe(
      `[obsidian-sync] ERROR: Failed to change directory to VAULT_PATH='${run.vaultPath}'.\n`,
    )
  })

  it("retries three times and refuses when VAULT_NAME is unset and the memory folder is absent", () => {
    const run = runGateScript({ syncOutcomes: [1] })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(3)
    expect(run.stderr).toBe(
      "[obsidian-sync] First sync failed — retrying in 10s...\n" +
        "[obsidian-sync] First sync failed — retrying in 10s...\n" +
        "[obsidian-sync] ERROR: First sync failed and the memory folder ('About Me') has not synced yet.\n" +
        "[obsidian-sync] Refusing to start: the MCP server would create memory template files\n" +
        "[obsidian-sync] that sync could push over your real notes once it recovers.\n" +
        "[obsidian-sync] Check the network and your Obsidian Sync login — the container's restart policy retries.\n",
    )
  })

  it("retries three times and continues when VAULT_NAME is unset but the memory folder is present", () => {
    const run = runGateScript({ syncOutcomes: [1], vaultDirs: ["About Me"] })

    expect(run.status).toBe(0)
    expect(run.syncCalls).toBe(3)
    expect(run.stderr).toBe(
      "[obsidian-sync] First sync failed — retrying in 10s...\n" +
        "[obsidian-sync] First sync failed — retrying in 10s...\n" +
        "[obsidian-sync] WARNING: First sync did not complete — starting services anyway.\n" +
        "[obsidian-sync] Continuous sync will keep retrying; check the network and your Obsidian Sync login if this persists.\n",
    )
  })

  it("keys the fatality check on a custom MEMORY_DIR", () => {
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      memoryDir: "Memory Files",
      vaultDirs: ["Memory Files"],
    })

    expect(run.status).toBe(0)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + WARN_AND_CONTINUE)
  })

  it("trims MEMORY_DIR whitespace, matching config.ts normalization", () => {
    // config.ts trims MEMORY_DIR before applying the default; the script
    // must check the same normalized folder name or the two sides would
    // disagree about which folder protects a degraded start.
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      memoryDir: " About Me ",
      vaultDirs: ["About Me"],
    })

    expect(run.status).toBe(0)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + WARN_AND_CONTINUE)
  })

  it("reads a backslash in MEMORY_DIR as a folder separator, matching config.ts", () => {
    // config.ts loads "Area\Memory" as "Area/Memory"; a check of the literal
    // name would refuse to start while the memory folder is on disk.
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      memoryDir: "Area\\Memory",
      vaultDirs: ["Area/Memory"],
    })

    expect(run.status).toBe(0)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + WARN_AND_CONTINUE)
  })

  it.each([
    { label: "a no-break space", memoryDir: "Journal\u00A0Log" },
    { label: "a narrow no-break space", memoryDir: "Journal\u202FLog" },
    { label: "a trailing no-break space", memoryDir: "Journal Log\u00A0" },
  ])("reads $label in MEMORY_DIR as config.ts does", ({ memoryDir }) => {
    // config.ts loads each of these as "Journal Log", the folder Obsidian
    // creates; a check of the literal name would refuse to start.
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      memoryDir,
      vaultDirs: ["Journal Log"],
    })

    expect(run.status).toBe(0)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + WARN_AND_CONTINUE)
  })

  // -- Sync-state vault guard (recorded local files + vault without content) --

  it("refuses to sync when the vault is empty but the device recorded synced files", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFiles: 3,
    })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    expect(run.stderr).toBe(emptyVaultRefusal(run.configDir))
  })

  it.each([
    { label: "pull-only", syncMode: "pull-only" },
    { label: "mirror-remote", syncMode: "mirror-remote" },
  ])(
    "refuses to sync in $label too when the vault is empty but the device recorded synced files",
    ({ syncMode }) => {
      const run = runGateScript({
        syncOutcomes: [0],
        vaultName: "Test",
        knownSyncFiles: 3,
        syncConfigJson: JSON.stringify({ vaultId: "vault-id", syncMode }),
        syncModeEnv: syncMode,
      })

      expect(run.status).toBe(1)
      expect(run.syncCalls).toBe(0)
      expect(run.stderr).toBe(emptyVaultRefusal(run.configDir))
    },
  )

  it("refuses when the vault holds only the Sync client's own .obsidian/.sync.lock and a prior sync completed", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFiles: 3,
      vaultDirs: [".obsidian/.sync.lock"],
    })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    expect(run.stderr).toBe(emptyVaultRefusal(run.configDir))
  })

  it("refuses when the vault has only a non-Obsidian dotfile and a prior sync completed", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFiles: 3,
      vaultFiles: [".trash"],
    })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    expect(run.stderr).toBe(emptyVaultRefusal(run.configDir))
  })

  it("allows sync when the vault holds only synced Obsidian config and a prior sync completed", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFiles: 3,
      vaultFiles: [".obsidian/app.json"],
    })

    expect(run.status).toBe(0)
    expect(run.syncCalls).toBe(1)
    expect(run.stdout).toBe(attemptLine(1) + SYNC_COMPLETE)
  })

  it("allows sync when the vault holds a hidden non-lock entry under .obsidian/ and a prior sync completed", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFiles: 3,
      vaultFiles: [".obsidian/.hidden-plugin-data"],
    })

    expect(run.status).toBe(0)
    expect(run.syncCalls).toBe(1)
    expect(run.stdout).toBe(attemptLine(1) + SYNC_COMPLETE)
  })

  it("allows sync when the vault has a note inside a folder and a prior sync completed", () => {
    // The note sits in a subfolder with nothing at the vault root — a
    // common layout, so the content check must look below the top level.
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFiles: 3,
      vaultFiles: ["About Me/Principles.md"],
    })

    expect(run.status).toBe(0)
    expect(run.syncCalls).toBe(1)
    expect(run.stdout).toBe(attemptLine(1) + SYNC_COMPLETE)
  })

  it("refuses when only empty folders remain and a prior sync completed", () => {
    // A wipe that deleted the files but kept the folder tree must still
    // read as an empty vault — directories alone are not content.
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFiles: 3,
      vaultDirs: ["Projects", "About Me"],
    })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    expect(run.stderr).toBe(emptyVaultRefusal(run.configDir))
  })

  it("refuses when a dotfile inside a folder is the only file and a prior sync completed", () => {
    // Sync never delivers dotfiles outside .obsidian/, so a leftover
    // Projects/.hidden-note.md is not evidence that the vault's files
    // are still here.
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFiles: 3,
      vaultFiles: ["Projects/.hidden-note.md"],
    })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    expect(run.stderr).toBe(emptyVaultRefusal(run.configDir))
  })

  it("allows sync on a fresh device with an empty vault (no sync state)", () => {
    const run = runGateScript({ syncOutcomes: [0], vaultName: "Test" })

    expect(run.status).toBe(0)
    expect(run.syncCalls).toBe(1)
    expect(run.stdout).toBe(attemptLine(1) + SYNC_COMPLETE)
  })

  it("allows sync on a device whose sync state records zero files when the vault is empty", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFiles: 0,
    })

    expect(run.status).toBe(0)
    expect(run.syncCalls).toBe(1)
    expect(run.stdout).toBe(attemptLine(1) + SYNC_COMPLETE)
  })

  // The guard reads every store under the sync root, not just the first or
  // last match — a device that has registered more than one vault keeps a
  // store per vault, and rows in any of them mean files were delivered.
  it("refuses to sync when only the last of two stores records files and the vault is empty", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFiles: 0,
      secondStoreSyncFiles: 2,
    })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    expect(run.stderr).toBe(emptyVaultRefusal(run.configDir))
  })

  it("refuses to sync when only the first of two stores records files and the vault is empty", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFiles: 2,
      secondStoreSyncFiles: 0,
    })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    expect(run.stderr).toBe(emptyVaultRefusal(run.configDir))
  })

  it("allows sync when two stores both record zero files and the vault is empty", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFiles: 0,
      secondStoreSyncFiles: 0,
    })

    expect(run.status).toBe(0)
    expect(run.syncCalls).toBe(1)
    expect(run.stdout).toBe(attemptLine(1) + SYNC_COMPLETE)
  })

  it("allows sync when the record holds only folder rows and the vault is empty", () => {
    // Notes deleted by hand while the container ran: the engine dropped
    // their rows, but the rows for the (now empty) folders stay. Those
    // are not files the engine would push as deletions.
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFiles: 0,
      knownSyncFolders: 4,
    })

    expect(run.status).toBe(0)
    expect(run.syncCalls).toBe(1)
    expect(run.stdout).toBe(attemptLine(1) + SYNC_COMPLETE)
  })

  it("refuses to sync when file rows sit beside folder rows and the vault is empty", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFiles: 2,
      knownSyncFolders: 4,
    })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    expect(run.stderr).toBe(emptyVaultRefusal(run.configDir))
  })

  it("refuses to sync when the sync state exists but cannot be read", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      corruptSyncState: true,
    })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    // Node prints the failed read's stack first, and its file paths vary.
    expect(scriptLinesFrom(run.stderr)).toBe(
      `[obsidian-sync] ERROR: Could not read this device's sync state under ${join(run.configDir, "obsidian-headless", "sync")}.\n` +
        "[obsidian-sync] Refusing to sync without knowing which files this device has already synced.\n",
    )
  })

  // -- XDG_CONFIG_HOME relocation (single-volume mode) ---------------------

  it("stops when the vault is empty and the sync state sits under XDG_CONFIG_HOME", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFiles: 3,
      xdgConfigHome: true,
    })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    expect(run.stderr).toBe(emptyVaultRefusal(run.configDir))
  })

  it("fires the guard regardless of VAULT_NAME", () => {
    const run = runGateScript({ syncOutcomes: [0], knownSyncFiles: 3 })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    expect(run.stderr).toBe(emptyVaultRefusal(run.configDir))
  })

  // -- Never-downloaded files (queued before each attempt) --------------------

  it("queues a file the server lists that this device never downloaded", () => {
    const neverDownloaded = { path: "Archive/old.md", uid: 11, folder: false, deleted: false }
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      vaultFiles: ["Notes/kept.md"],
      serverRecords: [neverDownloaded, { path: "Notes/kept.md", uid: 12 }],
      localPaths: ["Notes/kept.md"],
    })

    expect(run.status).toBe(0)
    expect(run.stdout).toBe(
      "[obsidian-sync] Queued 1 file(s) or folder(s) in total that are not on this device.\n" +
        "[obsidian-sync] First sync (attempt 1/3) — waiting for completion before starting services...\n" +
        "[obsidian-sync] First sync complete.\n",
    )
    // Byte-identical to the server row, under the server's uid — the row the
    // Sync client itself writes when a filter change queues a file.
    expect(readPendingRows(run.activeStateDbPath)).toEqual([
      { uid: 11, path: "Archive/old.md", data: JSON.stringify(neverDownloaded) },
    ])
  })

  it("queues a folder the server lists that this device never downloaded", () => {
    // The deletion scan removes remote folders the same way it removes files.
    const neverDownloadedFolder = { path: "Archive", uid: 21, folder: true, deleted: false }
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      serverRecords: [neverDownloadedFolder],
    })

    expect(run.status).toBe(0)
    expect(readPendingRows(run.activeStateDbPath)).toEqual([
      { uid: 21, path: "Archive", data: JSON.stringify(neverDownloadedFolder) },
    ])
  })

  it("leaves a folder unqueued when the device has a local record of it", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFolders: 1,
      vaultDirs: ["folder-0"],
      serverRecords: [{ path: "folder-0", uid: 21, folder: true }],
    })

    expect(run.status).toBe(0)
    expect(readPendingRows(run.activeStateDbPath)).toEqual([])
  })

  it("leaves server files that are recorded locally or deleted on the server unqueued", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      vaultFiles: ["Notes/kept.md"],
      serverRecords: [
        { path: "Notes/kept.md", uid: 12 },
        { path: "Gone.md", uid: 13, deleted: true },
      ],
      localPaths: ["Notes/kept.md"],
    })

    expect(run.status).toBe(0)
    expect(run.stdout).toBe(
      "[obsidian-sync] First sync (attempt 1/3) — waiting for completion before starting services...\n" +
        "[obsidian-sync] First sync complete.\n",
    )
    expect(readPendingRows(run.activeStateDbPath)).toEqual([])
  })

  it("keeps an entry already queued for the path, which may be a newer version", () => {
    const newerVersion = { path: "Archive/old.md", uid: 20 }
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      knownSyncFiles: 1,
      vaultFiles: ["note-0.md"],
      serverRecords: [{ path: "Archive/old.md", uid: 11 }],
      pendingRecords: [newerVersion],
    })

    expect(run.status).toBe(0)
    expect(readPendingRows(run.activeStateDbPath)).toEqual([
      { uid: 20, path: "Archive/old.md", data: JSON.stringify(newerVersion) },
    ])
  })

  it("still queues a never-downloaded file when a queued row has no path", () => {
    const neverDownloaded = { path: "Archive/old.md", uid: 11 }
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      serverRecords: [neverDownloaded],
      pathlessPendingRow: true,
    })

    expect(run.status).toBe(0)
    expect(readPendingRows(run.activeStateDbPath)).toEqual([
      { uid: 11, path: "Archive/old.md", data: JSON.stringify(neverDownloaded) },
      PATHLESS_PENDING_ROW,
    ])
  })

  it("queues before every attempt and once more after the last one, as the Sync user", () => {
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      vaultDirs: ["About Me"],
      serverRecords: [{ path: "About Me/Principles.md", uid: 11 }],
      syncConfigJson: JSON.stringify({ vaultId: "vault-id", syncMode: "pull-only" }),
    })

    expect(run.obCalls).toEqual(["sync-config --json", "sync", "sync", "sync"])
    // The config read, the pull-only drop step, then a queue step and a sync
    // per attempt, then the final queue step and the count, all as the Sync
    // user.
    expect(run.setuidgidCalls).toEqual([
      "obsidian ob",
      "obsidian node",
      "obsidian node",
      "obsidian ob",
      "obsidian node",
      "obsidian ob",
      "obsidian node",
      "obsidian ob",
      "obsidian node",
      "obsidian node",
    ])
  })

  it("skips queueing on a device that has never synced (no store yet)", () => {
    const run = runGateScript({ syncOutcomes: [0], vaultName: "Test" })

    expect(run.status).toBe(0)
    expect(run.syncCalls).toBe(1)
    expect(run.setuidgidCalls).toEqual(["obsidian ob", "obsidian ob"])
  })

  it("skips the pull-only drop step on a device that has never synced (no store yet)", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      syncConfigJson: JSON.stringify({ vaultId: "vault-id", syncMode: "pull-only" }),
    })

    expect(run.status).toBe(0)
    expect(run.syncCalls).toBe(1)
    // The config read and the sync: no node step reads the missing store.
    expect(run.setuidgidCalls).toEqual(["obsidian ob", "obsidian ob"])
  })

  it("queues nothing from another vault's store", () => {
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      vaultDirs: ["About Me"],
      localPaths: [],
      inactiveStoreServerRecords: [{ path: "Other.md", uid: 11 }],
    })

    expect(run.status).toBe(0)
    expect(readPendingRows(run.activeStateDbPath)).toEqual([])
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + WARN_AND_CONTINUE)
  })

  it("refuses to sync when the Sync settings can't be read", () => {
    const run = runGateScript({ syncOutcomes: [0], vaultName: "Test", syncConfigJson: null })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    expect(run.stderr).toBe(
      "[obsidian-sync] ERROR: Could not read this vault's Sync settings (ob sync-config --json failed).\n",
    )
  })

  it.each([
    { label: "output that isn't JSON", syncConfigJson: "not json" },
    {
      label: "a config without a vault ID",
      syncConfigJson: JSON.stringify({ syncMode: "bidirectional" }),
    },
    {
      label: "a config without a sync mode",
      syncConfigJson: JSON.stringify({ vaultId: "vault-id" }),
    },
  ])("refuses to sync on $label", ({ syncConfigJson }) => {
    const run = runGateScript({ syncOutcomes: [0], vaultName: "Test", syncConfigJson })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    expect(run.stderr).toBe(
      "[obsidian-sync] ERROR: This vault's Sync settings have no vault ID or sync mode.\n",
    )
  })

  it("refuses to sync when the store's table layout is not the Sync client's", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      unrecognizedStoreSchema: true,
    })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    expect(run.stderr).toBe(
      "pending_files has no uid, path, data column\n" +
        `[obsidian-sync] ERROR: Could not queue the files missing from this device (${run.activeStateDbPath}).\n` +
        "[obsidian-sync] Refusing to sync: without that step, a sync could delete those files from Obsidian Sync and your other devices.\n",
    )
  })

  // -- Lost files (recorded as synced, missing from the vault folder) ---------

  const lostFilesWarning = (count: number): string => {
    return (
      `[obsidian-sync] WARNING: ${count} synced file(s) or folder(s) are missing from the vault folder. Queued them to download again from Obsidian Sync.\n` +
      "[obsidian-sync] If you removed them on purpose, delete them in Obsidian or through an AI agent once the server is running.\n"
    )
  }

  const LOST_NOTE = { path: "Projects/Plan.md", uid: 31, folder: false, deleted: false }

  it("queues a synced note, folder and settings file that are gone from the vault folder", () => {
    const lostFolder = { path: "Projects", uid: 30, folder: true, deleted: false }
    const lostSettings = { path: ".obsidian/app.json", uid: 32, folder: false, deleted: false }
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      vaultFiles: ["Notes/kept.md"],
      serverRecords: [lostFolder, LOST_NOTE, lostSettings, { path: "Notes/kept.md", uid: 33 }],
      localPaths: ["Projects/Plan.md", ".obsidian/app.json", "Notes/kept.md"],
      localRecords: [{ path: "Projects", folder: true, hash: "", synchash: "" }],
    })

    expect(run.status).toBe(0)
    expect(run.stderr).toBe(lostFilesWarning(3))
    expect(run.stdout).toBe(
      "[obsidian-sync] Queued 3 file(s) or folder(s) in total that are not on this device.\n" +
        attemptLine(1) +
        SYNC_COMPLETE,
    )
    expect(readPendingRows(run.activeStateDbPath)).toEqual([
      { uid: 30, path: "Projects", data: JSON.stringify(lostFolder) },
      { uid: 31, path: "Projects/Plan.md", data: JSON.stringify(LOST_NOTE) },
      { uid: 32, path: ".obsidian/app.json", data: JSON.stringify(lostSettings) },
    ])
  })

  it("warns about lost files only, not about the never-downloaded files queued with them", () => {
    const neverDownloaded = { path: "Archive/old.md", uid: 11, folder: false, deleted: false }
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      vaultFiles: ["Notes/kept.md"],
      serverRecords: [neverDownloaded, LOST_NOTE],
      localPaths: ["Projects/Plan.md"],
    })

    expect(run.stderr).toBe(lostFilesWarning(1))
    expect(run.stdout).toBe(
      "[obsidian-sync] Queued 2 file(s) or folder(s) in total that are not on this device.\n" +
        attemptLine(1) +
        SYNC_COMPLETE,
    )
    expect(readPendingRows(run.activeStateDbPath).map((row) => row.path)).toEqual([
      "Archive/old.md",
      "Projects/Plan.md",
    ])
  })

  it.each([
    {
      label: "the server lists it as deleted",
      serverRecords: [{ path: "Projects/Plan.md", uid: 31, deleted: true }],
    },
    { label: "the server has no row for it", serverRecords: [] },
  ])("leaves a lost file unqueued when $label", ({ serverRecords }) => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      vaultFiles: ["Notes/kept.md"],
      serverRecords,
      localPaths: ["Projects/Plan.md"],
    })

    expect(run.syncCalls).toBe(1)
    expect(run.stderr).toBe("")
    expect(readPendingRows(run.activeStateDbPath)).toEqual([])
  })

  it("keeps an entry already queued for a lost file, which may be a newer version", () => {
    const newerVersion = { path: "Projects/Plan.md", uid: 40 }
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      vaultFiles: ["Notes/kept.md"],
      serverRecords: [LOST_NOTE],
      pendingRecords: [newerVersion],
      localPaths: ["Projects/Plan.md"],
    })

    expect(run.syncCalls).toBe(1)
    expect(run.stderr).toBe("")
    expect(readPendingRows(run.activeStateDbPath)).toEqual([
      { uid: 40, path: "Projects/Plan.md", data: JSON.stringify(newerVersion) },
    ])
  })

  it.each([
    { label: "pull-only", syncMode: "pull-only" },
    { label: "mirror-remote", syncMode: "mirror-remote" },
  ])("leaves a lost file unqueued in $label, which never deletes it remotely", ({ syncMode }) => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      vaultFiles: ["Notes/kept.md"],
      serverRecords: [LOST_NOTE],
      localPaths: ["Projects/Plan.md"],
      syncConfigJson: JSON.stringify({ vaultId: "vault-id", syncMode }),
    })

    expect(run.syncCalls).toBe(1)
    expect(run.stderr).toBe("")
    expect(readPendingRows(run.activeStateDbPath)).toEqual([])
  })

  // The Sync client records composed Unicode and plain spaces, whatever form
  // the name has on disk, so these files are not lost.
  it.each([
    {
      label: "in decomposed Unicode",
      recordedPath: "Notes/Caf\u00E9.md",
      pathOnDisk: "Notes/Cafe\u0301.md",
    },
    {
      label: "with a folder name in decomposed Unicode",
      recordedPath: "Caf\u00E9/Plan.md",
      pathOnDisk: "Cafe\u0301/Plan.md",
    },
    {
      label: "with a no-break space",
      recordedPath: "Notes/Call at 5 PM.md",
      pathOnDisk: "Notes/Call at 5\u00A0PM.md",
    },
    {
      label: "with a narrow no-break space",
      recordedPath: "Notes/Call at 5 PM.md",
      pathOnDisk: "Notes/Call at 5\u202FPM.md",
    },
  ])("finds a file whose path is stored $label", ({ recordedPath, pathOnDisk }) => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      vaultFiles: [pathOnDisk],
      serverRecords: [{ path: recordedPath, uid: 31 }],
      localPaths: [recordedPath],
    })

    expect(run.syncCalls).toBe(1)
    expect(run.stderr).toBe("")
    expect(readPendingRows(run.activeStateDbPath)).toEqual([])
  })

  it("finds a file inside a folder that is a symbolic link", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      vaultFiles: ["Notes/kept.md", "../elsewhere/Shared.md"],
      vaultSymlinks: [{ path: "Linked", target: "../elsewhere" }],
      serverRecords: [{ path: "Linked/Shared.md", uid: 31 }],
      localPaths: ["Linked/Shared.md"],
    })

    expect(run.syncCalls).toBe(1)
    expect(run.stderr).toBe("")
    expect(readPendingRows(run.activeStateDbPath)).toEqual([])
  })

  it("queues a synced file that is now a symbolic link to a missing target", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      vaultFiles: ["Notes/kept.md"],
      vaultSymlinks: [{ path: "Projects/Plan.md", target: "../../elsewhere/Plan.md" }],
      serverRecords: [LOST_NOTE],
      localPaths: ["Projects/Plan.md"],
    })

    expect(run.syncCalls).toBe(1)
    expect(run.stderr).toBe(lostFilesWarning(1))
    expect(readPendingRows(run.activeStateDbPath)).toEqual([
      { uid: 31, path: "Projects/Plan.md", data: JSON.stringify(LOST_NOTE) },
    ])
  })

  it.skipIf(runsAsRoot)("looks for a lost note without listing linked folders", () => {
    // Listing linked folders would never end when links lead back up the
    // vault. Here the linked folder can't be listed, so entering it would stop
    // the script instead.
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      vaultDirs: ["../elsewhere"],
      vaultFiles: ["Notes/kept.md"],
      vaultSymlinks: [{ path: "Linked", target: "../elsewhere" }],
      lockedVaultDirs: ["../elsewhere"],
      serverRecords: [LOST_NOTE],
      localPaths: ["Projects/Plan.md"],
    })

    expect(run.syncCalls).toBe(1)
    expect(run.stderr).toBe(lostFilesWarning(1))
    expect(readPendingRows(run.activeStateDbPath)).toEqual([
      { uid: 31, path: "Projects/Plan.md", data: JSON.stringify(LOST_NOTE) },
    ])
  })

  it.skipIf(runsAsRoot)(
    "refuses to sync when a file is not found and the vault folder can't be listed",
    () => {
      const run = runGateScript({
        syncOutcomes: [0],
        vaultName: "Test",
        vaultFiles: ["Notes/kept.md", "Locked/inside.md"],
        lockedVaultDirs: ["Locked"],
        serverRecords: [{ path: "Locked/inside.md", uid: 31 }],
        localPaths: ["Locked/inside.md"],
      })

      expect(run.status).toBe(1)
      expect(run.syncCalls).toBe(0)
      // Node prints the failed listing's stack first, and its paths vary.
      expect(scriptLinesFrom(run.stderr)).toBe(
        `[obsidian-sync] ERROR: Could not queue the files missing from this device (${run.activeStateDbPath}).\n` +
          "[obsidian-sync] Refusing to sync: without that step, a sync could delete those files from Obsidian Sync and your other devices.\n",
      )
    },
  )

  it("warns once about a lost file when the first attempt fails", () => {
    const run = runGateScript({
      syncOutcomes: [1, 0],
      vaultName: "Test",
      vaultFiles: ["Notes/kept.md"],
      serverRecords: [LOST_NOTE],
      localPaths: ["Projects/Plan.md"],
    })

    expect(run.syncCalls).toBe(2)
    expect(run.stderr).toBe(
      lostFilesWarning(1) + "[obsidian-sync] First sync failed — retrying in 10s...\n",
    )
  })

  // -- Local edits in pull-only (queued replays dropped before the attempts) ---

  /** A file edited on this device since it last synced: the queued row carries
   *  the hash the local record says the file last synced from. */
  const EDITED_FILE = "Data/table.csv"
  const syncedVersion = {
    path: EDITED_FILE,
    uid: 11,
    folder: false,
    deleted: false,
    hash: "hash-a",
  }
  const editedFileRecord = { path: EDITED_FILE, folder: false, hash: "", synchash: "hash-a" }

  const SKIPPED_ONE_DOWNLOAD =
    "[obsidian-sync] Skipped 1 queued download(s) of the version this device last synced (pull-only).\n"

  /** The pending_files rows a store holds when nothing removed any. */
  const unchangedPendingRows = (
    pendingRecords: SyncRecord[],
  ): { uid: number; path: string; data: string }[] => {
    return pendingRecords.map((pendingRecord) => ({
      uid: pendingRecord.uid,
      path: pendingRecord.path,
      data: JSON.stringify(pendingRecord),
    }))
  }

  /** Runs one successful sync with the edited file on disk and recorded
   *  locally; `Notes/kept.md` keeps the vault non-empty when a case removes
   *  the edited file. */
  const runWithQueuedReplay = ({
    syncMode,
    pendingRecords = [syncedVersion],
    vaultFiles = ["Notes/kept.md", EDITED_FILE],
    vaultSymlinks = [],
    lockedVaultDirs = [],
    localRecords = [editedFileRecord],
  }: {
    syncMode: string
    pendingRecords?: SyncRecord[]
    vaultFiles?: string[]
    vaultSymlinks?: { path: string; target: string }[]
    lockedVaultDirs?: string[]
    localRecords?: LocalRecord[]
  }): GateRun => {
    return runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      vaultFiles,
      vaultSymlinks,
      lockedVaultDirs,
      serverRecords: [syncedVersion],
      pendingRecords,
      localRecords,
      syncConfigJson: JSON.stringify({ vaultId: "vault-id", syncMode }),
    })
  }

  it("drops a queued replay of the synced version in pull-only, and only that row", () => {
    // A real update on another path stays queued beside the dropped row.
    const otherUpdate = { path: "Data/other.csv", uid: 12, hash: "hash-new" }
    const run = runWithQueuedReplay({
      syncMode: "pull-only",
      pendingRecords: [syncedVersion, otherUpdate],
      vaultFiles: ["Notes/kept.md", EDITED_FILE, "Data/other.csv"],
      localRecords: [
        editedFileRecord,
        { path: "Data/other.csv", folder: false, hash: "", synchash: "hash-old" },
      ],
    })

    expect(run.status).toBe(0)
    expect(readPendingRows(run.activeStateDbPath)).toEqual(unchangedPendingRows([otherUpdate]))
    expect(run.stderr).toBe("")
    expect(run.stdout).toBe(
      SKIPPED_ONE_DOWNLOAD +
        "[obsidian-sync] First sync (attempt 1/3) — waiting for completion before starting services...\n" +
        "[obsidian-sync] First sync complete.\n",
    )
  })

  it.each([
    {
      label: "a queued hash that differs (a real update)",
      pendingRecords: [{ ...syncedVersion, hash: "hash-b" }],
    },
    {
      label: "a file missing on disk",
      pendingRecords: [syncedVersion],
      vaultFiles: ["Notes/kept.md"],
    },
    {
      label: "a folder record",
      pendingRecords: [{ ...syncedVersion, folder: true }],
    },
    {
      label: "a folder on disk at the file's path",
      pendingRecords: [syncedVersion],
      vaultFiles: ["Notes/kept.md", `${EDITED_FILE}/inner.md`],
    },
    {
      label: "a local folder record",
      pendingRecords: [syncedVersion],
      localRecords: [{ ...editedFileRecord, folder: true }],
    },
    {
      label: "a deletion record",
      pendingRecords: [{ ...syncedVersion, deleted: true }],
    },
    {
      label: "an empty queued hash",
      pendingRecords: [{ ...syncedVersion, hash: "" }],
      localRecords: [{ ...editedFileRecord, synchash: "" }],
    },
    {
      label: "two queued rows for the path, the synced version then a newer one",
      pendingRecords: [syncedVersion, { ...syncedVersion, uid: 12, hash: "hash-b" }],
    },
    {
      label: "the synced version queued again after a deletion",
      pendingRecords: [
        syncedVersion,
        { ...syncedVersion, uid: 12, deleted: true },
        { ...syncedVersion, uid: 13 },
      ],
    },
  ])("keeps every queued row in pull-only for $label", (keptCase) => {
    const run = runWithQueuedReplay({ syncMode: "pull-only", ...keptCase })

    expect(run.status).toBe(0)
    expect(readPendingRows(run.activeStateDbPath)).toEqual(
      unchangedPendingRows(keptCase.pendingRecords),
    )
    expect(run.stderr).toBe("")
  })

  it("drops a queued replay in pull-only when the file's path is a symbolic link to a file", () => {
    // The Sync client writes through the link, so the edit at its target needs
    // the same protection as one at the path itself.
    const run = runWithQueuedReplay({
      syncMode: "pull-only",
      vaultFiles: ["Notes/kept.md", "Data/real.csv"],
      vaultSymlinks: [{ path: EDITED_FILE, target: "real.csv" }],
    })

    expect(run.status).toBe(0)
    expect(readPendingRows(run.activeStateDbPath)).toEqual([])
    expect(run.stderr).toBe("")
    expect(run.stdout).toBe(
      SKIPPED_ONE_DOWNLOAD +
        "[obsidian-sync] First sync (attempt 1/3) — waiting for completion before starting services...\n" +
        "[obsidian-sync] First sync complete.\n",
    )
  })

  it("keeps the queued row and syncs when the file's path can't be checked on disk", () => {
    // A symbolic link that points at itself makes every stat of the path fail
    // (ELOOP), for any user, as an unreadable folder (EACCES) does for one
    // without root.
    const run = runWithQueuedReplay({
      syncMode: "pull-only",
      vaultFiles: ["Notes/kept.md"],
      vaultSymlinks: [{ path: EDITED_FILE, target: "table.csv" }],
    })

    expect(run.status).toBe(0)
    expect(run.syncCalls).toBe(1)
    expect(readPendingRows(run.activeStateDbPath)).toEqual(unchangedPendingRows([syncedVersion]))
    expect(run.stderr).toBe(
      `[obsidian-sync] Could not check ${EDITED_FILE} on disk (ELOOP); keeping its queued download.\n`,
    )
  })

  it("keeps the queued row and syncs when the file's name is too long for the filesystem", () => {
    // A name past the filesystem's 255-byte limit makes the stat fail with
    // ENAMETOOLONG, for any user. Its folder must exist, or the stat fails
    // first with ENOENT on the missing folder.
    const longPath = `Data/${"a".repeat(256)}.csv`
    const longVersion = { ...syncedVersion, path: longPath }
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      vaultDirs: ["Data"],
      vaultFiles: ["Notes/kept.md"],
      serverRecords: [longVersion],
      pendingRecords: [longVersion],
      localRecords: [{ ...editedFileRecord, path: longPath }],
      syncConfigJson: JSON.stringify({ vaultId: "vault-id", syncMode: "pull-only" }),
    })

    expect(run.status).toBe(0)
    expect(run.syncCalls).toBe(1)
    expect(readPendingRows(run.activeStateDbPath)).toEqual(unchangedPendingRows([longVersion]))
    expect(run.stderr).toBe(
      `[obsidian-sync] Could not check ${longPath} on disk (ENAMETOOLONG); keeping its queued download.\n`,
    )
  })

  it.skipIf(runsAsRoot)(
    "keeps the queued row and syncs when the file's folder can't be searched",
    () => {
      const run = runWithQueuedReplay({ syncMode: "pull-only", lockedVaultDirs: ["Data"] })

      expect(run.status).toBe(0)
      expect(run.syncCalls).toBe(1)
      expect(readPendingRows(run.activeStateDbPath)).toEqual(unchangedPendingRows([syncedVersion]))
      // The empty-vault check's `find` also meets the locked folder, and
      // whether it reports that before its search ends varies by run, so its
      // lines are left out of the comparison.
      const scriptStderr = run.stderr
        .split("\n")
        .filter((stderrLine) => !stderrLine.startsWith("find: "))
        .join("\n")
      expect(scriptStderr).toBe(
        `[obsidian-sync] Could not check ${EDITED_FILE} on disk (EACCES); keeping its queued download.\n`,
      )
    },
  )

  it("refuses to sync when the file's path fails the disk check for another reason", () => {
    // A NUL character makes the stat throw ERR_INVALID_ARG_VALUE, which is not
    // one of the codes that prove no file could be written over.
    const pathWithNul = `Data/ta${String.fromCodePoint(0)}ble.csv`
    const run = runWithQueuedReplay({
      syncMode: "pull-only",
      pendingRecords: [{ ...syncedVersion, path: pathWithNul }],
      localRecords: [{ ...editedFileRecord, path: pathWithNul }],
    })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    expect(readPendingRows(run.activeStateDbPath)).toEqual(
      unchangedPendingRows([{ ...syncedVersion, path: pathWithNul }]),
    )
    // Node prints the thrown error's stack before the script's own lines, and
    // the stack's file paths vary, so only the script's lines are pinned.
    expect(scriptLinesFrom(run.stderr)).toBe(
      `[obsidian-sync] ERROR: Could not check the queued downloads for edits made on this device (${run.activeStateDbPath}).\n` +
        "[obsidian-sync] Refusing to sync: without that step, a pull-only sync could overwrite those edits, and Obsidian Sync keeps no copy of them.\n",
    )
  })

  it.each([
    { label: "bidirectional", syncMode: "bidirectional" },
    { label: "mirror-remote", syncMode: "mirror-remote" },
  ])("keeps a queued replay of the synced version in $label", ({ syncMode }) => {
    const run = runWithQueuedReplay({ syncMode })

    expect(run.status).toBe(0)
    expect(readPendingRows(run.activeStateDbPath)).toEqual(unchangedPendingRows([syncedVersion]))
    expect(run.stderr).toBe("")
  })

  it("refuses to sync in pull-only when the store's table layout is not the Sync client's", () => {
    const run = runGateScript({
      syncOutcomes: [0],
      vaultName: "Test",
      unrecognizedStoreSchema: true,
      syncConfigJson: JSON.stringify({ vaultId: "vault-id", syncMode: "pull-only" }),
    })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(0)
    expect(run.stderr).toBe(
      "pending_files has no uid, path, data column\n" +
        `[obsidian-sync] ERROR: Could not check the queued downloads for edits made on this device (${run.activeStateDbPath}).\n` +
        "[obsidian-sync] Refusing to sync: without that step, a pull-only sync could overwrite those edits, and Obsidian Sync keeps no copy of them.\n",
    )
  })

  // -- Refusal before two-way continuous sync ---------------------------------

  const QUEUED_DOWNLOADS_REFUSAL =
    "[obsidian-sync] ERROR: First sync failed with 1 file(s) still waiting to download.\n" +
    "[obsidian-sync] Refusing to start two-way sync: it could delete those files from Obsidian Sync and your other devices.\n" +
    "[obsidian-sync] The count may include files excluded by SYNC_FILE_TYPES, SYNC_EXCLUDED_FOLDERS, or SYNC_CONFIGS — those are dropped from the queue during a successful sync.\n" +
    "[obsidian-sync] Check the network, your Obsidian Sync login, and the log above for a file that keeps failing to download — the container's restart policy retries.\n" +
    "[obsidian-sync] To start the MCP server while the downloads retry, set SYNC_MODE=pull-only — it never deletes anything from Obsidian Sync.\n"

  it("refuses two-way sync when every attempt failed with downloads still queued", () => {
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      vaultDirs: ["About Me"],
      serverRecords: [{ path: "Archive/old.md", uid: 11 }],
    })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(3)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + QUEUED_DOWNLOADS_REFUSAL)
  })

  it("counts a never-downloaded folder as still waiting to download", () => {
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      vaultDirs: ["About Me"],
      serverRecords: [{ path: "Archive", uid: 21, folder: true }],
    })

    expect(run.status).toBe(1)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + QUEUED_DOWNLOADS_REFUSAL)
  })

  it("stops when the queued-download count cannot be read", () => {
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      vaultDirs: ["About Me"],
      serverRecords: [{ path: "Archive/old.md", uid: 11 }],
      queuedDownloadCountFails: true,
    })

    expect(run.status).toBe(1)
    // The queue step ran and queued the file, so the stop came from the count.
    expect(readPendingRows(run.activeStateDbPath).map((row) => row.path)).toEqual([
      "Archive/old.md",
    ])
    expect(run.stderr).toBe(
      FAILED_ATTEMPT_RETRIES +
        `[obsidian-sync] ERROR: Could not read this device's sync state (${run.activeStateDbPath}).\n`,
    )
  })

  it("refuses regardless of the memory layer", () => {
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      memoryEnabled: "false",
      serverRecords: [{ path: "Archive/old.md", uid: 11 }],
    })

    expect(run.status).toBe(1)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + QUEUED_DOWNLOADS_REFUSAL)
  })

  it("refuses two-way sync when every attempt failed with a lost file still queued", () => {
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      vaultFiles: ["About Me/Principles.md"],
      serverRecords: [LOST_NOTE],
      localPaths: ["Projects/Plan.md"],
    })

    expect(run.status).toBe(1)
    expect(run.syncCalls).toBe(3)
    expect(run.stderr).toBe(lostFilesWarning(1) + FAILED_ATTEMPT_RETRIES + QUEUED_DOWNLOADS_REFUSAL)
  })

  it("counts a queued file even when a stale local record names it", () => {
    // A local record can outlive its file when the client's startup scan
    // fails, and the client would still delete the file remotely later.
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      vaultFiles: ["About Me/Principles.md"],
      serverRecords: [{ path: "Archive/old.md", uid: 11 }],
      pendingRecords: [{ path: "Archive/old.md", uid: 11 }],
      localPaths: ["Archive/old.md"],
    })

    expect(run.status).toBe(1)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + QUEUED_DOWNLOADS_REFUSAL)
  })

  it("re-queues after the last attempt, so an entry the client erased still counts", () => {
    // Every failed attempt leaves the queue empty, so only the queue step
    // after the last attempt can bring the count back to 1.
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      vaultDirs: ["About Me"],
      serverRecords: [{ path: "Archive/old.md", uid: 11 }],
      syncErasesQueue: true,
    })

    expect(readPendingRows(run.activeStateDbPath).map((row) => row.path)).toEqual([
      "Archive/old.md",
    ])
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + QUEUED_DOWNLOADS_REFUSAL)
  })

  it.each([
    { label: "pull-only", syncMode: "pull-only" },
    { label: "mirror-remote", syncMode: "mirror-remote" },
  ])("warns and continues in $label mode, which never pushes deletions", ({ syncMode }) => {
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      vaultDirs: ["About Me"],
      serverRecords: [{ path: "Archive/old.md", uid: 11 }],
      syncConfigJson: JSON.stringify({ vaultId: "vault-id", syncMode }),
    })

    expect(run.status).toBe(0)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + WARN_AND_CONTINUE)
  })

  it("takes the sync mode from the Sync client's settings, not SYNC_MODE", () => {
    // SYNC_MODE says pull-only, but the stored mode is what the client runs.
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      vaultDirs: ["About Me"],
      serverRecords: [{ path: "Archive/old.md", uid: 11 }],
      syncModeEnv: "pull-only",
    })

    expect(run.status).toBe(1)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + QUEUED_DOWNLOADS_REFUSAL)
  })

  it("does not count a queued file the server lists as deleted", () => {
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      vaultDirs: ["About Me"],
      serverRecords: [{ path: "Gone.md", uid: 13, deleted: true }],
      pendingRecords: [{ path: "Gone.md", uid: 13, deleted: true }],
    })

    expect(run.status).toBe(0)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + WARN_AND_CONTINUE)
  })

  it("does not count a queued push the server has no record of yet", () => {
    // A normal incoming push is queued before its server row exists, and the
    // deletion scan only reads server rows.
    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      vaultDirs: ["About Me"],
      localPaths: [],
      pendingRecords: [{ path: "Incoming.md", uid: 30 }],
    })

    expect(run.status).toBe(0)
    expect(run.stderr).toBe(FAILED_ATTEMPT_RETRIES + WARN_AND_CONTINUE)
  })

  // -- Drift guard -----------------------------------------------------------

  it("matches the server's config defaults for the memory layer", () => {
    // The script hardcodes fallbacks for MEMORY_DIR and MEMORY_ENABLED
    // that must mirror config.ts, so this guards against drift. The folder default is
    // proven behaviorally — a folder named after the server's default
    // suppresses fatality — and the enabled default is pinned directly.
    const serverDefaults = loadConfig({})
    expect(serverDefaults.memoryEnabled).toBe(true)

    const run = runGateScript({
      syncOutcomes: [1],
      vaultName: "Test",
      vaultDirs: [serverDefaults.memoryDir],
    })

    expect(run.status).toBe(0)
  })
})
