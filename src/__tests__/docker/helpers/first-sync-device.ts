/** A device for the first-sync tests. It is a container of the image under test
 *  in which the image's own init-first-sync runs with the image's own Sync
 *  engine (fixtures/ob-with-engine.ts). The s6 init chain does not run, so a
 *  test starts the script itself, once per simulated container start. */

import { createHash } from "node:crypto"
import { inject } from "vitest"
import {
  FIXTURES_PATH,
  OB_CLI_PATH_IN_IMAGE,
  docker,
  dockerOrThrow,
  outputLines,
  runLabel,
} from "../docker-harness.js"

const FIRST_SYNC_SCRIPT_PATH = "/etc/s6-overlay/scripts/init-first-sync"
const SERVER_FILE = "/obsidian-server/server.json"

const VAULT_ID = "first-sync-test-vault"

/** Holds an `ob` that answers `sync-config` with the image's real Sync client
 *  and every other command with the stand-in, and a `sleep` that returns at once
 *  so a failing first sync does not wait out its two pauses. */
const COMMANDS_FOLDER = "/test-commands"

const INSTALL_COMMANDS_SCRIPT = `
  mkdir -p ${COMMANDS_FOLDER} /obsidian-server
  printf '#!/bin/sh\\nif [ "$1" = sync-config ]; then exec node ${OB_CLI_PATH_IN_IMAGE} "$@"; fi\\nexec node --no-warnings /fixtures/ob-with-engine.ts "$@"\\n' > ${COMMANDS_FOLDER}/ob
  printf '#!/bin/sh\\nexit 0\\n' > ${COMMANDS_FOLDER}/sleep
  chmod +x ${COMMANDS_FOLDER}/ob ${COMMANDS_FOLDER}/sleep
`

/** Does what init-setup-vault does before init-first-sync on every start:
 *  - `ob sync-setup` writes the Sync settings with the default filter and mode.
 *    It needs Obsidian's server, so this writes the same file itself.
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
export const STORAGE_LAYOUTS = {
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

/** The files on the Obsidian server, by path. A path ending in "/" is a folder. */
export type ServerFiles = Record<string, string>

type StartResult = { exitCode: number; stdout: string; stderr: string }

export type FirstSyncDevice = {
  /** Runs the Sync setup step and init-first-sync, as a container start does
   *  before any service. */
  start: (options?: { fileTypes?: string }) => Promise<StartResult>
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
  cleanup: () => Promise<void>
}

type ServerVersion = { uid: number; path: string; deleted: boolean }

const isServerState = (value: unknown): value is { history: ServerVersion[] } => {
  return typeof value === "object" && value !== null && "history" in value
}

/** A server history that adds each file once. */
const createServerState = (files: ServerFiles): string => {
  const history = Object.entries(files).map(([listedPath, contents], index) => {
    const folder = listedPath.endsWith("/")
    return {
      uid: index + 1,
      path: folder ? listedPath.slice(0, -1) : listedPath,
      folder,
      deleted: false,
      ctime: folder ? 0 : 1_700_000_000_000,
      mtime: folder ? 0 : 1_700_000_000_000,
      hash: folder ? "" : createHash("sha256").update(contents).digest("hex"),
      size: contents.length,
      contents,
    }
  })
  return JSON.stringify({ history, downloadsFail: false })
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
  layout: keyof typeof STORAGE_LAYOUTS
  serverFiles: ServerFiles
}): Promise<FirstSyncDevice> => {
  const { vaultPath, configDir, configEnv } = STORAGE_LAYOUTS[layout]

  // The container has no network, so a sync that tried to reach Obsidian would
  // fail instead of passing by accident.
  const containerId = await dockerOrThrow([
    "run",
    "-d",
    "--pull=never",
    "--network=none",
    "--label",
    runLabel(inject("remoteBootRunId")),
    "-v",
    `${FIXTURES_PATH}:/fixtures:ro`,
    "--entrypoint",
    "/bin/sleep",
    image,
    "infinity",
  ])
  const name = containerId.trim()

  const execShell = async (script: string, args: string[] = []): Promise<string> => {
    return dockerOrThrow(["exec", name, "sh", "-euc", script, "sh", ...args])
  }

  const writeServerState = async (serverState: string): Promise<void> => {
    await execShell(`printf '%s' "$1" > "$2"`, [serverState, SERVER_FILE])
  }

  const readServerState = async (): Promise<{ history: ServerVersion[] }> => {
    const serverState: unknown = JSON.parse(await execShell(`cat "$1"`, [SERVER_FILE]))

    if (!isServerState(serverState)) throw new Error("the server file holds no history")
    return serverState
  }

  await execShell(INSTALL_COMMANDS_SCRIPT)
  await writeServerState(createServerState(serverFiles))
  await execShell(`mkdir -p "$@" && chown -R obsidian:obsidian "$@"`, [
    vaultPath,
    configDir,
    "/obsidian-server",
  ])

  const start: FirstSyncDevice["start"] = async ({ fileTypes = ALL_FILE_TYPES } = {}) => {
    const env = {
      PATH: `${COMMANDS_FOLDER}:/command:/usr/local/bin:/usr/bin:/bin`,
      HOME: "/home/obsidian",
      ...configEnv,
      VAULT_PATH: vaultPath,
      MEMORY_ENABLED: "false",
      OB_CLI_PATH: OB_CLI_PATH_IN_IMAGE,
      OB_SERVER_FILE: SERVER_FILE,
      OB_SETTINGS_FILE: `${configDir}/obsidian-headless/sync/${VAULT_ID}/config.json`,
    }
    const envArgs = Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`])
    const defaultSettings = JSON.stringify({
      vaultId: VAULT_ID,
      vaultPath,
      host: "sync.invalid",
      conflictStrategy: "merge",
    })
    await dockerOrThrow([
      "exec",
      ...envArgs,
      name,
      "s6-setuidgid",
      "obsidian",
      "sh",
      "-euc",
      SET_UP_SYNC_SCRIPT,
      "sh",
      defaultSettings,
      fileTypes,
      syncMode,
    ])
    const result = await docker(["exec", ...envArgs, name, "sh", FIRST_SYNC_SCRIPT_PATH])
    return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr }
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
      const output = await dockerOrThrow(["exec", name, "node", "-e", READ_VAULT_SCRIPT, vaultPath])
      return JSON.parse(output)
    },
    readPushes: async () => {
      const { history } = await readServerState()
      const pushedVersions = history.slice(Object.keys(serverFiles).length)
      return pushedVersions.map(({ path, deleted }) => `${deleted ? "delete" : "upload"} ${path}`)
    },
    setDownloadsFail: async (downloadsFail) => {
      const serverState = await readServerState()
      await writeServerState(JSON.stringify({ ...serverState, downloadsFail }))
    },
    cleanup: async () => {
      await dockerOrThrow(["rm", "-f", "-v", name])
    },
  }
}

/** The script's own lines from one output stream, in order. The engine prints
 *  progress lines of its own. */
export const syncScriptLines = (output: string): string[] => {
  return outputLines(output).filter((line) => line.startsWith("[obsidian-sync]"))
}
