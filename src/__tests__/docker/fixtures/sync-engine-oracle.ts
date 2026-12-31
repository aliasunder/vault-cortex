/**
 * Shows what the image's real Sync engine does with the three cases
 * init-first-sync handles before the first sync:
 * - a file the server lists but this device never downloaded (the queue step);
 * - a file this device synced and then lost from the vault folder (the queue
 *   step);
 * - a downloaded file edited here and then queued again in pull-only (the
 *   drop step).
 * The boot tests replace the Sync CLI with a stub, so they never run the engine.
 * first-sync-with-engine.test.ts runs it together with the script.
 *
 * For each scenario in SCENARIOS below, it runs one sync pass (the engine's
 * `_sync()` method) and prints one JSON line. A lost-file scenario runs the
 * engine's whole one-shot sync (`sync()`) instead, because the engine drops a
 * lost file's record at startup, outside `_sync()`. The scenarios vary the
 * sync mode, the local copy, what is queued, and whether the download fails or
 * the filter excludes the file. Each line gives:
 * - how the run ended, and the engine's log lines, including any deletion it
 *   pushed;
 * - whether the file is still queued and recorded locally afterwards;
 * - the file's contents on disk, and the stored hash of the server version it
 *   last synced from (`synchash`), each null when absent.
 *
 * With the path of the image's mover.js as a second argument, it instead runs
 * the server's renames of a synced note while the engine watches the vault, and
 * prints the order in which the engine pushes each one. One rename changes only
 * letter case, and one turns a no-break space into a plain one.
 *
 * The two remote-image-boot.test.ts blocks named "the image's Sync engine, …"
 * check every line exactly.
 *
 * Runs inside the `:remote` image (`node sync-engine-oracle.ts <cli.js>`),
 * so the engine under test is the exact one the image ships
 * (load-sync-engine.ts loads it). Each scenario points HOME and
 * XDG_CONFIG_HOME at a fresh temp directory and then loads its own copy, so
 * nothing is written under the real home directory.
 *
 * A stand-in replaces the server. Its `pull` returns the requested version's
 * bytes, or nothing to fail the download, and its `push` records the call, so
 * nothing reaches Obsidian.
 */
import { createHash } from "node:crypto"
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"
import type { Logger } from "../../../logger.js"

// A variable, because Node needs the `.ts` name here and TypeScript refuses it
// in an import.
const loaderPath = "./load-sync-engine.ts"
const { loadSyncEngine }: typeof import("./load-sync-engine.js") = await import(loaderPath)

type ServerRecord = {
  path: string
  uid: number
  folder: boolean
  deleted: boolean
  hash: string
  size: number
  ctime: number
  mtime: number
}

/** A version of the file on the server, and the text its download serves. */
type ServedVersion = {
  record: ServerRecord
  contents: string
}

/** The engine's record of a local file (a local_files row). */
type LocalRecord = {
  path: string
  previouspath: string
  ctime: number
  mtime: number
  size: number
  folder: boolean
  hash: string
  synchash: string
  synctime: number
}

/** What the server tells a device about a push, the device's own included. */
type PushNotice = ServerRecord & { wasJustPushed: boolean }

type FakeServer = {
  pull: (uid: number) => Promise<Uint8Array | null>
  push: (
    path: string,
    previousPath: string | null,
    folder: boolean,
    deleted: boolean,
    ctime: number,
    mtime: number,
    hash: string,
    contents: ArrayBuffer | null,
  ) => Promise<void>
}

/** The engine members the scenarios read or replace. */
type SyncEngine = {
  log: (message: string, path?: string) => void
  getServer: () => Promise<FakeServer>
  onChange: (...change: unknown[]) => void
  _sync: () => Promise<boolean>
  /** One whole sync, or, when the engine was built with `continuous: true`,
   *  watches the vault and syncs until stopped. */
  sync: () => Promise<void>
  /** True while a sync pass runs. */
  syncing: boolean
  handlePush: (notice: PushNotice) => void
  ready: boolean
  initial: boolean
  serverFiles: Record<string, ServerRecord>
  localFiles: Record<string, LocalRecord>
  newServerFiles: ServerRecord[]
  adapter: { watch: (handler: unknown) => Promise<void>; stopWatch: () => void }
  stateStore: {
    setServerFile: (record: ServerRecord) => void
    setLocalFile: (record: LocalRecord) => void
    addPendingFile: (record: ServerRecord) => void
    getPendingFiles: () => ServerRecord[]
    setVersion: (version: number) => void
    /** The store's better-sqlite3 connection; `name` is the file path. */
    db: { name: string }
  }
}

type Scenario = {
  label: string
  /** The value the CLI hands the engine (`bidirectional` when unset). */
  syncMode: "bidirectional" | "pull-only" | "mirror-remote"
  /** The version the server lists (server_files). A factory, because the
   *  engine marks the record deleted in place when it pushes a deletion. */
  listed: () => ServedVersion
  /** The version queued before the pass (pending_files), as init-first-sync
   *  or a filter change queues it; absent when nothing is queued. */
  queued?: () => ServedVersion
  /** The local copy's contents, edited here since it synced from the listed
   *  version; absent when this device never downloaded the file. */
  localEdit?: string
  /** True when this device synced the listed version and still records it,
   *  but the file is gone from the vault folder. */
  lostFromDisk?: boolean
  downloadFails: boolean
  /** The attachment types the filter allows; the file is a CSV. */
  fileTypes: string[]
}

/** The engine's own record hash: the SHA-256 hex of the file's bytes. */
const sha256Hex = (contents: string): string => {
  return createHash("sha256").update(contents).digest("hex")
}

/** A file the server lists that this device never downloaded. */
const neverDownloaded = (): ServedVersion => {
  return {
    record: {
      path: "Archive/old.csv",
      uid: 11,
      folder: false,
      deleted: false,
      hash: "old-hash",
      size: 3,
      ctime: 1,
      mtime: 1,
    },
    contents: "old",
  }
}

/** The version of Data/table.csv that this device last synced, when it has
 *  a local copy. */
const syncedTable = (): ServedVersion => {
  const contents = "server text\n"
  return {
    record: {
      path: "Data/table.csv",
      uid: 21,
      folder: false,
      deleted: false,
      hash: sha256Hex(contents),
      size: contents.length,
      ctime: 1,
      mtime: 1,
    },
    contents,
  }
}

/** The synced version at the vault root. In mirror-remote the engine removes a
 *  folder the server doesn't list, and the stand-in server lists none, so a
 *  whole sync of Data/table.csv would download and remove it forever. */
const syncedRootTable = (): ServedVersion => {
  const { record, contents } = syncedTable()
  return { record: { ...record, path: "table.csv" }, contents }
}

/** A newer version of Data/table.csv that another device uploaded. */
const updatedTable = (): ServedVersion => {
  const contents = "updated text\n"
  return {
    record: {
      path: "Data/table.csv",
      uid: 22,
      folder: false,
      deleted: false,
      hash: sha256Hex(contents),
      size: contents.length,
      ctime: 2,
      mtime: 2,
    },
    contents,
  }
}

/** The local copy's text in the scenarios with a local edit. */
const LOCAL_EDIT = "edited on this device\n"

const SCENARIOS: Scenario[] = [
  {
    label: "not queued",
    syncMode: "bidirectional",
    listed: neverDownloaded,
    downloadFails: false,
    fileTypes: ["unsupported"],
  },
  {
    label: "queued",
    syncMode: "bidirectional",
    listed: neverDownloaded,
    queued: neverDownloaded,
    downloadFails: false,
    fileTypes: ["unsupported"],
  },
  {
    label: "queued, download fails",
    syncMode: "bidirectional",
    listed: neverDownloaded,
    queued: neverDownloaded,
    downloadFails: true,
    fileTypes: ["unsupported"],
  },
  {
    label: "queued, excluded by the filter",
    syncMode: "bidirectional",
    listed: neverDownloaded,
    queued: neverDownloaded,
    downloadFails: false,
    fileTypes: [],
  },
  // init-first-sync lets these two modes continue past a failed first sync
  // with files still queued, because neither runs the deletion scan — with
  // or without a queued file.
  {
    label: "queued, pull-only",
    syncMode: "pull-only",
    listed: neverDownloaded,
    queued: neverDownloaded,
    downloadFails: false,
    fileTypes: ["unsupported"],
  },
  {
    label: "queued, mirror-remote",
    syncMode: "mirror-remote",
    listed: neverDownloaded,
    queued: neverDownloaded,
    downloadFails: false,
    fileTypes: ["unsupported"],
  },
  {
    label: "not queued, pull-only",
    syncMode: "pull-only",
    listed: neverDownloaded,
    downloadFails: false,
    fileTypes: ["unsupported"],
  },
  {
    label: "not queued, mirror-remote",
    syncMode: "mirror-remote",
    listed: neverDownloaded,
    downloadFails: false,
    fileTypes: ["unsupported"],
  },
  // The drop step's premise in pull-only. A download stores the record's
  // hash as synchash, and a local edit leaves it, so a queued row with that
  // hash brings back the synced version over the edit, while a real update
  // carries a new hash.
  {
    label: "downloaded, pull-only",
    syncMode: "pull-only",
    listed: syncedTable,
    queued: syncedTable,
    downloadFails: false,
    fileTypes: ["unsupported"],
  },
  {
    label: "edited, synced version queued, pull-only",
    syncMode: "pull-only",
    listed: syncedTable,
    queued: syncedTable,
    localEdit: LOCAL_EDIT,
    downloadFails: false,
    fileTypes: ["unsupported"],
  },
  {
    label: "edited, not queued, pull-only",
    syncMode: "pull-only",
    listed: syncedTable,
    localEdit: LOCAL_EDIT,
    downloadFails: false,
    fileTypes: ["unsupported"],
  },
  {
    label: "edited, update queued, pull-only",
    syncMode: "pull-only",
    listed: syncedTable,
    queued: updatedTable,
    localEdit: LOCAL_EDIT,
    downloadFails: false,
    fileTypes: ["unsupported"],
  },
  // Why the drop step leaves the other modes alone: two-way sync rejects the
  // queued synced version and keeps the edit, and mirror-remote overwrites it.
  {
    label: "edited, synced version queued, bidirectional",
    syncMode: "bidirectional",
    listed: syncedTable,
    queued: syncedTable,
    localEdit: LOCAL_EDIT,
    downloadFails: false,
    fileTypes: ["unsupported"],
  },
  {
    label: "edited, synced version queued, mirror-remote",
    syncMode: "mirror-remote",
    listed: syncedTable,
    queued: syncedTable,
    localEdit: LOCAL_EDIT,
    downloadFails: false,
    fileTypes: ["unsupported"],
  },
  // Why the queue step also takes a file that is recorded but missing from
  // disk: the engine deletes it everywhere unless it is queued first.
  {
    label: "lost from disk, not queued",
    syncMode: "bidirectional",
    listed: syncedTable,
    lostFromDisk: true,
    downloadFails: false,
    fileTypes: ["unsupported"],
  },
  {
    label: "lost from disk, queued",
    syncMode: "bidirectional",
    listed: syncedTable,
    queued: syncedTable,
    lostFromDisk: true,
    downloadFails: false,
    fileTypes: ["unsupported"],
  },
  {
    label: "lost from disk, queued, download fails",
    syncMode: "bidirectional",
    listed: syncedTable,
    queued: syncedTable,
    lostFromDisk: true,
    downloadFails: true,
    fileTypes: ["unsupported"],
  },
  // Why the queue step skips lost files in these two modes: neither deletes
  // one remotely.
  {
    label: "lost from disk, not queued, pull-only",
    syncMode: "pull-only",
    listed: syncedRootTable,
    lostFromDisk: true,
    downloadFails: false,
    fileTypes: ["unsupported"],
  },
  {
    label: "lost from disk, not queued, mirror-remote",
    syncMode: "mirror-remote",
    listed: syncedRootTable,
    lostFromDisk: true,
    downloadFails: false,
    fileTypes: ["unsupported"],
  },
]

const runScenario = async ({
  cliPath,
  scenario,
}: {
  cliPath: string
  scenario: Scenario
}): Promise<{
  label: string
  outcome: string
  events: string[]
  stillQueued: boolean
  recordedLocally: boolean
  contents: string | null
  synchash: string | null
}> => {
  const scenarioRoot = mkdtempSync(join(tmpdir(), "sync-engine-oracle-"))
  // Scenarios run sequentially (the top-level loop awaits each), so global mutation is safe.
  process.env.HOME = scenarioRoot
  process.env.XDG_CONFIG_HOME = join(scenarioRoot, "config")
  const SyncEngine = loadSyncEngine<SyncEngine>(cliPath)
  const vaultPath = join(scenarioRoot, "vault")
  mkdirSync(vaultPath)
  // A whole sync would upload this file, and the stand-in server never
  // acknowledges an upload, so the engine would upload it forever.
  if (!scenario.lostFromDisk) {
    mkdirSync(join(vaultPath, "Notes"))
    writeFileSync(join(vaultPath, "Notes", "kept.md"), "kept")
  }

  const engine = new SyncEngine({
    config: {
      vaultId: "oracle-vault",
      vaultPath,
      host: "sync.invalid",
      syncMode: scenario.syncMode,
      allowTypes: scenario.fileTypes,
    },
    token: "fake-token",
    continuous: false,
    encryption: {},
  })
  const events: string[] = []
  engine.log = (message, path) => {
    events.push(path ? `${message} ${path}` : message)
  }

  const listed = scenario.listed()
  const queued = scenario.queued?.()
  const { path } = listed.record
  // setServerFile persists to SQLite; serverFiles is the in-memory map
  // _sync() reads during the deletion scan. Both must be populated.
  engine.stateStore.setServerFile(listed.record)
  engine.serverFiles[path] = listed.record
  if (queued) {
    engine.stateStore.addPendingFile(queued.record)
    engine.newServerFiles = engine.stateStore.getPendingFiles()
  }
  if (scenario.localEdit) {
    writeLocalEdit({ engine, vaultPath, listed, localEdit: scenario.localEdit })
  }
  if (scenario.lostFromDisk) {
    recordAsSynced({ engine, listed })
  }
  // The "version" is the sync cursor — setting it to the newest uid tells
  // the engine it has already seen this point in the server's history.
  engine.stateStore.setVersion(Math.max(listed.record.uid, queued?.record.uid ?? 0))
  engine.initial = false

  const servedContents = new Map(
    [listed, queued]
      .filter((version) => version !== undefined)
      .map((version) => [version.record.uid, version.contents]),
  )
  const fakeServer: FakeServer = {
    pull: async (uid) => {
      const contents = servedContents.get(uid)
      return scenario.downloadFails || contents === undefined
        ? null
        : new TextEncoder().encode(contents)
    },
    push: async (pushedPath, ...details) => {
      events.push(`push ${pushedPath} ${JSON.stringify(details)}`)
    },
  }
  engine.getServer = async () => fakeServer

  engine.ready = true
  const outcome = scenario.lostFromDisk
    ? await describeOutcome(() => engine.sync())
    : await describeOutcome(() => runOnePass(engine))
  engine.adapter.stopWatch()
  // The next boot's queue step and refusal read this stored state, so a
  // download that logs success without recording the file would loop. Read
  // from the file: some runs (pull-only) close the engine's own connection.
  const { stillQueued, recordedLocally, synchash } = readStoredState({
    stateDbPath: engine.stateStore.db.name,
    path,
  })
  const filePath = join(vaultPath, path)
  const contents = existsSync(filePath) ? readFileSync(filePath, "utf8") : null
  return {
    label: scenario.label,
    outcome,
    events,
    stillQueued,
    recordedLocally,
    contents,
    synchash,
  }
}

/** Runs one `_sync()` pass. The engine lists the vault first, as its own
 *  startup does, so the deletion scan sees which files exist locally. */
const runOnePass = async (engine: SyncEngine): Promise<boolean> => {
  await engine.adapter.watch(engine.onChange.bind(engine))
  return engine._sync()
}

/** Writes an edited local copy of a file this device downloaded, with the
 *  local record the download left. The record's mtime differs from the
 *  file's, so the engine re-hashes the file as it would after an edit. */
const writeLocalEdit = ({
  engine,
  vaultPath,
  listed,
  localEdit,
}: {
  engine: SyncEngine
  vaultPath: string
  listed: ServedVersion
  localEdit: string
}): void => {
  const { path } = listed.record
  mkdirSync(dirname(join(vaultPath, path)), { recursive: true })
  writeFileSync(join(vaultPath, path), localEdit)
  recordAsSynced({ engine, listed })
}

/** Writes the local record a download of the listed version leaves: synchash
 *  is that version's hash. */
const recordAsSynced = ({
  engine,
  listed,
}: {
  engine: SyncEngine
  listed: ServedVersion
}): void => {
  const { path, hash, size, ctime, mtime } = listed.record
  const localRecord: LocalRecord = {
    path,
    previouspath: "",
    ctime,
    mtime,
    size,
    folder: false,
    hash,
    synchash: hash,
    synctime: 1,
  }
  // Both the stored table and the in-memory map, as for the server record.
  engine.stateStore.setLocalFile(localRecord)
  engine.localFiles[path] = localRecord
}

const readStoredState = ({
  stateDbPath,
  path,
}: {
  stateDbPath: string
  path: string
}): { stillQueued: boolean; recordedLocally: boolean; synchash: string | null } => {
  const db = new DatabaseSync(stateDbPath, { readOnly: true })
  const queuedRow = db.prepare("SELECT 1 FROM pending_files WHERE path = ?").get(path)
  const localRow = db
    .prepare("SELECT json_extract(data, '$.synchash') AS synchash FROM local_files WHERE path = ?")
    .get(path)
  db.close()
  const synchash = typeof localRow?.synchash === "string" ? localRow.synchash : null
  return { stillQueued: Boolean(queuedRow), recordedLocally: Boolean(localRow), synchash }
}

const describeOutcome = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    return `returned ${String(await run())}`
  } catch (error) {
    return `threw: ${error instanceof Error ? error.message : String(error)}`
  }
}

/** The server module the rename scenarios load from the image. */
type MoverModule = typeof import("../../../vault-mcp/vault-operations/mover.js")

const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
}

const RENAMED_NOTE_TEXT = "renamed note\n"

/** Polls until the condition holds, for at most 20 seconds. */
const waitUntil = async (params: {
  condition: () => boolean
  description: string
}): Promise<void> => {
  const deadline = performance.now() + 20_000

  while (!params.condition()) {
    if (performance.now() > deadline) throw new Error(`timed out: ${params.description}`)
    await sleep(20)
  }
}

/** A synced vault and the rename to make in it. Both paths are vault-relative. */
type NoteRename = { vaultPath: string; stateDbPath: string; oldPath: string; newPath: string }

/** The path the engine pushes a file under, which has plain spaces only. */
const toPushedPath = (path: string): string => path.replaceAll("\u00A0", " ")

/** Runs the engine as `sync --continuous` does, watching a vault that holds the
 *  synced note Notes/<oldName>. Once the note is uploaded, `renameNote` renames
 *  it to Notes/<newName>, and the result lists what the engine then pushed, in
 *  order, and the vault's files. */
const runRenameScenario = async (params: {
  cliPath: string
  label: string
  oldName: string
  newName: string
  renameNote: (rename: NoteRename) => Promise<void>
}): Promise<{ label: string; pushes: string[]; files: Record<string, string> }> => {
  const oldPath = `Notes/${params.oldName}`
  const newPath = `Notes/${params.newName}`
  const scenarioRoot = mkdtempSync(join(tmpdir(), "sync-engine-oracle-"))
  process.env.HOME = scenarioRoot
  process.env.XDG_CONFIG_HOME = join(scenarioRoot, "config")
  const SyncEngine = loadSyncEngine<SyncEngine>(params.cliPath)
  const vaultPath = join(scenarioRoot, "vault")
  const notesFolder = join(vaultPath, "Notes")
  mkdirSync(notesFolder, { recursive: true })
  writeFileSync(join(vaultPath, oldPath), RENAMED_NOTE_TEXT)

  const engine = new SyncEngine({
    config: { vaultId: "oracle-vault", vaultPath, host: "sync.invalid" },
    token: "fake-token",
    continuous: true,
    encryption: {},
  })
  engine.log = () => {}

  const pushes: string[] = []
  engine.getServer = async () => ({
    pull: async () => null,
    push: async (path, _previousPath, folder, deleted, ctime, mtime, hash) => {
      pushes.push(`${deleted ? "delete" : "upload"} ${path}`)
      // The real server tells the device about its own push, which is how the
      // engine learns that the file is on the server
      engine.handlePush({
        path,
        folder,
        deleted,
        ctime,
        mtime,
        hash,
        size: RENAMED_NOTE_TEXT.length,
        uid: pushes.length,
        wasJustPushed: true,
      })
    },
  })
  engine.initial = false
  engine.ready = true
  void engine.sync()

  await waitUntil({
    condition: () => pushes.includes(`upload ${toPushedPath(oldPath)}`) && !engine.syncing,
    description: `the first upload of ${oldPath}`,
  })
  const pushesBeforeRename = pushes.length
  await params.renameNote({ vaultPath, stateDbPath: engine.stateStore.db.name, oldPath, newPath })
  await waitUntil({
    condition: () => {
      const renamePushes = pushes.slice(pushesBeforeRename)
      return (
        renamePushes.includes(`delete ${toPushedPath(oldPath)}`) &&
        renamePushes.includes(`upload ${toPushedPath(newPath)}`)
      )
    },
    description: "the rename's deletion and upload",
  })
  engine.adapter.stopWatch()

  const noteNames = readdirSync(notesFolder)
  const files = Object.fromEntries(
    noteNames.map((name) => [name, readFileSync(join(notesFolder, name), "utf8")]),
  )
  return { label: params.label, pushes: pushes.slice(pushesBeforeRename), files }
}

/** Runs the rename scenarios and prints one JSON line per run: first the server's
 *  own renames, loaded from the image's built mover at `moverPath`, then the
 *  control that creates the new name first. */
const runRenameScenarios = async (params: {
  cliPath: string
  moverPath: string
}): Promise<void> => {
  const { mover }: MoverModule = await import(params.moverPath)
  /** The server's rename, as `vault_move_note` calls it on the `:remote`
   *  image. */
  const renameWithMover = async (rename: NoteRename): Promise<void> => {
    await mover.moveNote(
      {
        vaultPath: rename.vaultPath,
        oldPath: rename.oldPath,
        newPath: rename.newPath,
        protectedPaths: [],
        backlinkSources: [],
        linksNamingDestination: [],
        allNotePaths: [rename.oldPath],
        allAssetPaths: [],
        pruneEmptyFolders: false,
        windowsBindMount: false,
        syncClient: { kind: "in-container", stateDbPath: rename.stateDbPath },
      },
      silentLogger,
    )
  }
  /** The order that makes a synced device lose the note. It runs as a control,
   *  so the test fails if the scenario cannot tell the two orders apart. */
  const createNewNameFirst = async (rename: NoteRename): Promise<void> => {
    linkSync(join(rename.vaultPath, rename.oldPath), join(rename.vaultPath, rename.newPath))
    unlinkSync(join(rename.vaultPath, rename.oldPath))
  }
  const letterCaseNames = { oldName: "Spec.md", newName: "spec.md" }

  // The runs overlap, because each one takes about 10 seconds. A run reads its
  // folders from the environment before its first await, so they don't mix.
  const results = await Promise.all([
    runRenameScenario({
      cliPath: params.cliPath,
      label: "the server's letter-case rename",
      ...letterCaseNames,
      renameNote: renameWithMover,
    }),
    runRenameScenario({
      cliPath: params.cliPath,
      label: "the server's rename to a plain space",
      oldName: "Team\u00A0plan.md",
      newName: "Team plan.md",
      renameNote: renameWithMover,
    }),
    runRenameScenario({
      cliPath: params.cliPath,
      label: "new name first",
      ...letterCaseNames,
      renameNote: createNewNameFirst,
    }),
  ])

  for (const result of results) process.stdout.write(`${JSON.stringify(result)}\n`)
}

const [, , cliPath, moverPath] = process.argv

if (!cliPath) {
  throw new Error("usage: node sync-engine-oracle.ts <obsidian-headless cli.js> [mover.js]")
}

if (moverPath) {
  await runRenameScenarios({ cliPath, moverPath })
} else {
  for (const scenario of SCENARIOS) {
    process.stdout.write(`${JSON.stringify(await runScenario({ cliPath, scenario }))}\n`)
  }
}

// The engine leaves timers running after a sync, which would keep the process
// alive for about a minute.
process.exit(0)
