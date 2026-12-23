/** A device for the first-sync tests. It is a container of the image under test
 *  in which the image's own init-first-sync runs with the image's own Sync
 *  engine (fixtures/ob-with-engine.ts). The s6 init chain does not run, so a
 *  test starts the script itself, once per simulated container start. */

import { createHash } from "node:crypto"
import { onTestFinished } from "vitest"
import {
  FIXTURES_PATH,
  OB_CLI_PATH_IN_IMAGE,
  docker,
  dockerOrThrow,
  outputLines,
  runLabelArgs,
} from "../docker-harness.js"
import type { CommandResult } from "../docker-harness.js"
import type { ServerState } from "../fixtures/ob-with-engine.js"

const FIRST_SYNC_SCRIPT_PATH = "/etc/s6-overlay/scripts/init-first-sync"
const SERVER_FOLDER = "/obsidian-server"
const SERVER_FILE = `${SERVER_FOLDER}/server.json`

const SERVER_FILE_TIME_MS = 1_700_000_000_000

const VAULT_ID = "first-sync-test-vault"

/** Holds an `ob` that answers `sync-config` with the image's real Sync client
 *  and every other command with the stand-in, and a `sleep` that returns at once
 *  so a failing first sync does not wait out its two pauses. */
const COMMANDS_FOLDER = "/test-commands"

/** Stands in for s6's container_environment folder, where init-first-sync writes
 *  the Sync store's path for the server. Only the s6 init chain creates the
 *  real one. */
const CONTAINER_ENVIRONMENT_FOLDER = "/test-container-environment"

const INSTALL_COMMANDS_SCRIPT = `
  mkdir -p ${COMMANDS_FOLDER} ${SERVER_FOLDER} ${CONTAINER_ENVIRONMENT_FOLDER}

  cat > ${COMMANDS_FOLDER}/ob <<'OB'
#!/bin/sh
if [ "$1" = sync-config ]; then
  exec node ${OB_CLI_PATH_IN_IMAGE} "$@"
fi
exec node --no-warnings /fixtures/ob-with-engine.ts "$@"
OB

  cat > ${COMMANDS_FOLDER}/sleep <<'SLEEP'
#!/bin/sh
exit 0
SLEEP

  chmod +x ${COMMANDS_FOLDER}/ob ${COMMANDS_FOLDER}/sleep
`

/** Does what init-setup-vault does before init-first-sync on every start:
 *  - `ob sync-setup` writes the Sync settings with the default filter and mode.
 *    It needs Obsidian's server, so this writes those settings itself, without
 *    the vault name, encryption and device fields.
 *  - The real `ob sync-config` then applies the filter. That queues every server
 *    file the default filter keeps out, downloaded or not.
 *  Takes the default settings, the file types and the sync mode as arguments. */
const SET_UP_SYNC_SCRIPT = `
  mkdir -p "$(dirname "$OB_SETTINGS_FILE")"
  printf '%s' "$1" > "$OB_SETTINGS_FILE"
  cd "$VAULT_PATH"
  ob sync-config --excluded-folders ""
  ob sync-config --file-types "$2"
  ob sync-config --mode "$3"
  ob sync-config --configs app
`

/** The attachment types of the image's SYNC_FILE_TYPES default. A CSV is
 *  `unsupported`, Obsidian's name for every other type. */
const ALL_FILE_TYPES = "image,audio,video,pdf,unsupported"

export type SyncMode = "bidirectional" | "pull-only" | "mirror-remote"

/** Where the vault and the Sync client's setup live in each storage layout.
 *  Only the single-volume layout sets XDG_CONFIG_HOME, as init-derive-env does;
 *  the other uses the Sync client's default under HOME. */
const STORAGE_LAYOUTS = {
  "three volumes": {
    vaultPath: "/vault",
    configDir: "/home/obsidian/.config",
    configEnv: {},
  },
  "a single volume": {
    vaultPath: "/persist/vault",
    configDir: "/persist/config",
    configEnv: { XDG_CONFIG_HOME: "/persist/config" },
  },
} as const

export type StorageLayout = keyof typeof STORAGE_LAYOUTS

/** The files on the Obsidian server, by path. A path ending in "/" is a folder. */
export type ServerFiles = Record<string, string>

export type FirstSyncDevice = {
  /** Runs the Sync setup step and init-first-sync, as a container start does
   *  before any service. `syncMode` changes the mode for this start only. */
  start: (options?: { fileTypes?: string; syncMode?: SyncMode }) => Promise<CommandResult>
  /** Writes a file in the vault while nothing runs, as the Sync user. */
  writeToVault: (path: string, text: string) => Promise<void>
  /** Removes files and folders from the vault while nothing runs. */
  removeFromVault: (paths: string[]) => Promise<void>
  /** Deletes the Sync client's setup, as the guide's recovery command does. */
  deleteSyncSetup: () => Promise<void>
  /** The vault's files and their text, by path. */
  readVault: () => Promise<Record<string, string>>
  /** What the device pushed to the server since it was created, in order. */
  readPushes: () => Promise<string[]>
  setDownloadsFail: (downloadsFail: boolean) => Promise<void>
}

const isServerState = (value: unknown): value is ServerState => {
  return typeof value === "object" && value !== null && "history" in value
}

/** A server history that adds each file once. */
const createServerState = (files: ServerFiles): ServerState => {
  const history = Object.entries(files).map(([listedPath, contents], index) => {
    const folder = listedPath.endsWith("/")
    return {
      uid: index + 1,
      path: folder ? listedPath.slice(0, -1) : listedPath,
      folder,
      deleted: false,
      ctime: folder ? 0 : SERVER_FILE_TIME_MS,
      mtime: folder ? 0 : SERVER_FILE_TIME_MS,
      hash: folder ? "" : createHash("sha256").update(contents).digest("hex"),
      size: contents.length,
      contents,
    }
  })
  return { history, downloadsFail: false }
}

/** Prints the vault's files and their text as JSON. Takes the vault folder as
 *  its argument. */
const READ_VAULT_SCRIPT = `
  const { readdirSync, readFileSync } = require("node:fs")
  const { join, relative } = require("node:path")
  const vaultPath = process.argv[1]
  const files = readdirSync(vaultPath, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .toSorted()
  console.log(JSON.stringify(Object.fromEntries(
    files.map((file) => [relative(vaultPath, file), readFileSync(file, "utf8")]),
  )))
`

export const createFirstSyncDevice = async ({
  image,
  syncMode,
  layout,
  serverFiles,
}: {
  image: string
  syncMode: SyncMode
  layout: StorageLayout
  serverFiles: ServerFiles
}): Promise<FirstSyncDevice> => {
  const { vaultPath, configDir, configEnv } = STORAGE_LAYOUTS[layout]

  // The container has no network, so a sync that tried to reach Obsidian would
  // fail instead of passing by accident.
  const runOutput = await dockerOrThrow([
    "run",
    "-d",
    "--pull=never",
    "--network=none",
    ...runLabelArgs(),
    "-v",
    `${FIXTURES_PATH}:/fixtures:ro`,
    "--entrypoint",
    "/bin/sleep",
    image,
    "infinity",
  ])
  const containerId = runOutput.trim()
  onTestFinished(async () => {
    await dockerOrThrow(["rm", "-f", "-v", containerId])
  })

  const execShell = async (script: string, args: string[] = []): Promise<string> => {
    return dockerOrThrow(["exec", containerId, "sh", "-euc", script, "sh", ...args])
  }

  const writeServerState = async (serverState: ServerState): Promise<void> => {
    await execShell(`printf '%s' "$1" > "$2"`, [JSON.stringify(serverState), SERVER_FILE])
  }

  const readServerState = async (): Promise<ServerState> => {
    const serverState: unknown = JSON.parse(await execShell(`cat "$1"`, [SERVER_FILE]))

    if (!isServerState(serverState)) throw new Error("the server file holds no history")
    return serverState
  }

  await execShell(INSTALL_COMMANDS_SCRIPT)
  await writeServerState(createServerState(serverFiles))
  await execShell(`mkdir -p "$@" && chown -R obsidian:obsidian "$@"`, [
    vaultPath,
    configDir,
    SERVER_FOLDER,
  ])

  const env = {
    PATH: `${COMMANDS_FOLDER}:/command:/usr/local/bin:/usr/bin:/bin`,
    HOME: "/home/obsidian",
    ...configEnv,
    VAULT_PATH: vaultPath,
    OB_CLI_PATH: OB_CLI_PATH_IN_IMAGE,
    OB_SERVER_FILE: SERVER_FILE,
    OB_SETTINGS_FILE: `${configDir}/obsidian-headless/sync/${VAULT_ID}/config.json`,
    CONTAINER_ENVIRONMENT_DIR: CONTAINER_ENVIRONMENT_FOLDER,
  }
  const envArgs = Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`])
  const defaultSettings = JSON.stringify({
    vaultId: VAULT_ID,
    vaultPath,
    host: "sync.invalid",
    conflictStrategy: "merge",
  })

  const start: FirstSyncDevice["start"] = async ({
    fileTypes = ALL_FILE_TYPES,
    syncMode: startSyncMode = syncMode,
  } = {}) => {
    await dockerOrThrow([
      "exec",
      ...envArgs,
      containerId,
      "s6-setuidgid",
      "obsidian",
      "sh",
      "-euc",
      SET_UP_SYNC_SCRIPT,
      "sh",
      defaultSettings,
      fileTypes,
      startSyncMode,
    ])
    return docker(["exec", ...envArgs, containerId, "sh", FIRST_SYNC_SCRIPT_PATH])
  }

  return {
    start,
    writeToVault: async (path, text) => {
      await execShell(`cd "$1" && printf '%s' "$3" > "$2" && chown obsidian:obsidian "$2"`, [
        vaultPath,
        path,
        text,
      ])
    },
    removeFromVault: async (paths) => {
      await execShell(`cd "$1" && shift && rm -r -- "$@"`, [vaultPath, ...paths])
    },
    deleteSyncSetup: async () => {
      await execShell(`rm -r -- "$1/obsidian-headless"`, [configDir])
    },
    readVault: async () => {
      const output = await dockerOrThrow([
        "exec",
        containerId,
        "node",
        "-e",
        READ_VAULT_SCRIPT,
        vaultPath,
      ])
      return JSON.parse(output)
    },
    readPushes: async () => {
      const { history } = await readServerState()
      const pushedVersions = history.slice(Object.keys(serverFiles).length)
      return pushedVersions.map(({ path, deleted }) => `${deleted ? "delete" : "upload"} ${path}`)
    },
    setDownloadsFail: async (downloadsFail) => {
      const serverState = await readServerState()
      await writeServerState({ ...serverState, downloadsFail })
    },
  }
}

/** The script's own lines from one output stream, in order. The engine prints
 *  progress lines of its own. */
export const syncScriptLines = (output: string): string[] => {
  return outputLines(output).filter((line) => line.startsWith("[obsidian-sync]"))
}
