/**
 * A stand-in for the `ob` command that syncs with the image's real Sync
 * engine. Only Obsidian's server is replaced, by a JSON file. So the store
 * init-first-sync reads and writes is one the engine itself wrote, and the rows
 * the script queues are handled by the engine.
 *
 * It answers the two commands init-first-sync runs:
 * - `ob sync-config --json` prints the vault ID and the sync mode.
 * - `ob sync` runs the engine's one-shot sync on the working folder and exits
 *   non-zero when it fails.
 *
 * Environment (set by helpers/first-sync-device.ts):
 * - OB_CLI_PATH: the image's obsidian-headless cli.js.
 * - OB_SERVER_FILE: the JSON file that holds the server's history.
 * - OB_SYNC_MODE: the sync mode.
 * - OB_FILE_TYPES: the attachment types the filter allows, comma-separated.
 */
import { readFileSync, writeFileSync } from "node:fs"

const VAULT_ID = "first-sync-test-vault"

/** One version in the server's history. `uid` grows with each version. */
type ServerVersion = {
  uid: number
  path: string
  folder: boolean
  deleted: boolean
  ctime: number
  mtime: number
  hash: string
  size: number
  contents: string
}

type ServerState = {
  history: ServerVersion[]
  /** True while the server answers no download. */
  downloadsFail: boolean
}

type ServerConnection = {
  perFileMax: number
  lastNetworkRequestTs: number
  disconnect: () => void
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

/** The engine members this command uses. */
type SyncEngine = {
  version: number
  ready: boolean
  initial: boolean
  stateStore: { setInitial: (initial: boolean) => void }
  getServer: () => Promise<ServerConnection>
  handlePush: (version: ServerVersion & { wasJustPushed?: boolean }) => void
  sync: () => Promise<void>
}

const requireEnv = (name: string): string => {
  const value = process.env[name]

  if (!value) throw new Error(`${name} is not set`)
  return value
}

const runSync = async (): Promise<void> => {
  // A variable, because Node needs the `.ts` name here and TypeScript refuses
  // it in an import.
  const loaderPath = "./load-sync-engine.ts"
  const { loadSyncEngine }: typeof import("./load-sync-engine.js") = await import(loaderPath)
  const Engine = loadSyncEngine<SyncEngine>(requireEnv("OB_CLI_PATH"))

  const serverFile = requireEnv("OB_SERVER_FILE")
  const server: ServerState = JSON.parse(readFileSync(serverFile, "utf8"))

  const engine = new Engine({
    config: {
      vaultId: VAULT_ID,
      vaultPath: process.cwd(),
      host: "sync.invalid",
      syncMode: requireEnv("OB_SYNC_MODE"),
      allowTypes: requireEnv("OB_FILE_TYPES").split(","),
      allowSpecialFiles: ["app"],
    },
    token: "fake-token",
    continuous: false,
    encryption: {},
  })

  const connection: ServerConnection = {
    perFileMax: 1_000_000,
    lastNetworkRequestTs: 0,
    disconnect: () => {},
    pull: async (uid) => {
      const version = server.history.find((candidate) => candidate.uid === uid)
      return server.downloadsFail || !version ? null : new TextEncoder().encode(version.contents)
    },
    push: async (path, _previousPath, folder, deleted, ctime, mtime, hash, contents) => {
      const version: ServerVersion = {
        uid: server.history.length + 1,
        path,
        folder,
        deleted,
        ctime,
        mtime,
        hash,
        size: contents?.byteLength ?? 0,
        contents: contents ? new TextDecoder().decode(contents) : "",
      }
      server.history.push(version)
      writeFileSync(serverFile, JSON.stringify(server))
      // The real server tells the device about its own push. Without that, the
      // engine keeps uploading the file.
      engine.handlePush({ ...version, wasJustPushed: true })
    },
  }

  // `let` because the first call connects and the engine asks again on each pass.
  let connected = false
  engine.getServer = async () => {
    if (connected) return connection

    connected = true
    // The real server sends every version newer than the one the device names.
    const missedVersions = server.history.filter((version) => version.uid > engine.version)

    for (const version of missedVersions) engine.handlePush(version)
    engine.ready = true
    engine.initial = false
    engine.stateStore.setInitial(false)
    return connection
  }

  await engine.sync()
}

const [verb] = process.argv.slice(2)

if (verb === "sync-config") {
  process.stdout.write(
    `${JSON.stringify({ vaultId: VAULT_ID, syncMode: requireEnv("OB_SYNC_MODE") })}\n`,
  )
} else if (verb === "sync") {
  await runSync()
} else {
  throw new Error(`init-first-sync ran an ob command this stand-in does not answer: ${verb}`)
}

// The engine leaves timers running after a sync, which would keep the process
// alive for about a minute.
process.exit(0)
