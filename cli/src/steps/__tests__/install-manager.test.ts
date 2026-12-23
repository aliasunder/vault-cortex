import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, onTestFinished } from "vitest"

import { createScriptedPrompts, dockerReady } from "../../__tests__/command-stubs.js"
import {
  LOCAL_IMAGE,
  REMOTE_IMAGE,
  type DaemonStatus,
  type DockerRunner,
  type InspectedMount,
  type InstallContainer,
  type Mode,
} from "../../adapters/docker.js"
import type { DoneBeforeRefusal } from "../../rules/messages.js"
import { resolveInstallManager, type InstallManager } from "../install-manager.js"

const LOCAL_CLI_MOUNTS: InspectedMount[] = [
  { type: "bind", name: "", destination: "/vault" },
  { type: "volume", name: "work_mcp_data", destination: "/data" },
]

const REMOTE_CLI_MOUNTS: InspectedMount[] = [
  { type: "volume", name: "work_vault_data", destination: "/vault" },
  { type: "volume", name: "work_mcp_data", destination: "/data" },
  { type: "volume", name: "work_obsidian_config", destination: "/home/obsidian/.config" },
]

/** A local install's container as the CLI runs it, with the differences a test gives. */
const workContainer = (overrides: Partial<InstallContainer> = {}): InstallContainer => {
  return {
    id: "3f9c",
    name: "work",
    image: LOCAL_IMAGE,
    state: "running",
    hostPort: 8001,
    installFolder: undefined,
    mounts: LOCAL_CLI_MOUNTS,
    ...overrides,
  }
}

const makeInstallFolder = (params: { withComposeFile: boolean }): string => {
  const targetDir = mkdtempSync(join(tmpdir(), "vault-cli-install-manager-"))
  onTestFinished(() => {
    rmSync(targetDir, { recursive: true, force: true })
  })
  if (params.withComposeFile) writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n")
  return targetDir
}

/**
 * Resolves the "work" install in a temp folder. `composeSearches` holds each
 * folder the Compose-project search was asked about.
 */
const resolveWorkInstall = (params: {
  mode?: Mode
  daemonStatus?: DaemonStatus
  lookup?: ReturnType<DockerRunner["lookUpInstallContainer"]>
  composeLookup?: ReturnType<DockerRunner["lookUpComposeProjectReading"]>
  withComposeFile?: boolean
  done?: DoneBeforeRefusal
}): {
  manager: InstallManager | undefined
  errors: string[]
  composeSearches: string[]
  targetDir: string
} => {
  const {
    mode = "local",
    daemonStatus = "running",
    lookup = { kind: "none" },
    composeLookup = "none",
    withComposeFile = false,
    done = "nothing",
  } = params
  const targetDir = makeInstallFolder({ withComposeFile })
  const { prompts, errors } = createScriptedPrompts()
  const composeSearches: string[] = []
  const docker: DockerRunner = {
    ...dockerReady,
    daemonStatus: () => daemonStatus,
    lookUpInstallContainer: () => lookup,
    lookUpComposeProjectReading: (installDir) => {
      composeSearches.push(installDir)
      return composeLookup
    },
  }
  const install = { targetDir, envFilePath: join(targetDir, ".env"), mode, instanceName: "work" }
  const manager = resolveInstallManager({ install, done }, { prompts, docker })
  return { manager, errors, composeSearches, targetDir }
}

describe("resolveInstallManager with a container under the install's name", () => {
  it("answers CLI for a container on every volume a CLI run mounts", () => {
    const container = workContainer()
    const { manager, errors } = resolveWorkInstall({ lookup: { kind: "found", container } })

    expect(manager).toEqual({ kind: "cli", container })
    expect(errors).toEqual([])
  })

  it("checks a remote install's container against the remote volumes", () => {
    const container = workContainer({ image: REMOTE_IMAGE, mounts: REMOTE_CLI_MOUNTS })
    const { manager } = resolveWorkInstall({
      mode: "remote",
      lookup: { kind: "found", container },
    })

    expect(manager).toEqual({ kind: "cli", container })
  })

  it("answers CLI though the folder holds a Compose file and a Compose project reads it", () => {
    const container = workContainer({
      installFolder: { managedBy: "cli", path: "/srv/vault-cortex" },
    })
    const { manager, composeSearches } = resolveWorkInstall({
      lookup: { kind: "found", container },
      composeLookup: "found",
      withComposeFile: true,
    })

    expect(manager).toEqual({ kind: "cli", container })
    expect(composeSearches).toEqual([])
  })

  it("answers Compose, with the container, for one that carries Compose's label", () => {
    const container = workContainer({
      installFolder: { managedBy: "compose", path: "/srv/vault-cortex" },
    })
    const { manager, errors } = resolveWorkInstall({ lookup: { kind: "found", container } })

    expect(manager).toEqual({ kind: "compose", evidence: "container", container })
    expect(errors).toEqual([])
  })

  it("answers Compose for a Compose container whose volumes are not the CLI's", () => {
    const container = workContainer({
      installFolder: { managedBy: "compose", path: "/srv/vault-cortex" },
      mounts: [{ type: "volume", name: "project_mcp_data", destination: "/data" }],
    })
    const { manager } = resolveWorkInstall({ lookup: { kind: "found", container } })

    expect(manager).toEqual({ kind: "compose", evidence: "container", container })
  })

  it.each([
    {
      label: "one volume at another path",
      mounts: [{ type: "volume", name: "work_mcp_data", destination: "/persist" }],
    },
    {
      label: "a volume with another name",
      mounts: [{ type: "volume", name: "mcp_data", destination: "/data" }],
    },
    {
      label: "a host folder at the data path",
      mounts: [{ type: "bind", name: "", destination: "/data" }],
    },
    { label: "no mounts Docker printed", mounts: [] },
  ])("answers other-storage for a container with $label", ({ mounts }) => {
    const container = workContainer({ mounts })
    const { manager, errors } = resolveWorkInstall({ lookup: { kind: "found", container } })

    expect(manager).toEqual({ kind: "other-storage", container })
    expect(errors).toEqual([])
  })

  it("answers other-storage for a remote container missing one of its three volumes", () => {
    const container = workContainer({
      image: REMOTE_IMAGE,
      mounts: REMOTE_CLI_MOUNTS.filter((mount) => mount.name !== "work_obsidian_config"),
    })
    const { manager } = resolveWorkInstall({
      mode: "remote",
      lookup: { kind: "found", container },
    })

    expect(manager).toEqual({ kind: "other-storage", container })
  })

  it("refuses another app's container, whatever label it carries", () => {
    const container = workContainer({
      image: "postgres:16",
      installFolder: { managedBy: "compose", path: "/srv/db" },
    })
    const { manager, errors, targetDir } = resolveWorkInstall({
      lookup: { kind: "found", container },
    })

    expect(manager).toBeUndefined()
    expect(errors).toEqual([
      'A container named "work" runs postgres:16, not Vault Cortex, so this command leaves it alone.\n' +
        "To keep this install's data, rename that container: docker rename work <new-name>\n" +
        `Or change INSTANCE_NAME in ${targetDir}/.env: the install then starts on new, empty volumes.`,
    ])
  })
})

describe("resolveInstallManager with no container under the install's name", () => {
  it("answers CLI, with no container, when nothing points to Compose", () => {
    const { manager, errors, composeSearches, targetDir } = resolveWorkInstall({})

    expect(manager).toEqual({ kind: "cli", container: undefined })
    expect(errors).toEqual([])
    expect(composeSearches).toEqual([targetDir])
  })

  it("answers Compose, with no container, when a Compose project's labels name the folder", () => {
    const { manager } = resolveWorkInstall({ composeLookup: "found", withComposeFile: true })

    expect(manager).toEqual({ kind: "compose", evidence: "container", container: undefined })
  })

  it("answers Compose by its file when only the folder's Compose file says so", () => {
    const { manager, errors } = resolveWorkInstall({ withComposeFile: true })

    expect(manager).toEqual({ kind: "compose", evidence: "compose-file" })
    expect(errors).toEqual([])
  })
})

describe("resolveInstallManager when Docker does not answer", () => {
  it.each([
    { daemonStatus: "not-running" as const, withComposeFile: false },
    { daemonStatus: "permission-denied" as const, withComposeFile: true },
    { daemonStatus: "not-installed" as const, withComposeFile: true },
  ])(
    "says Docker is unavailable ($daemonStatus) and whether the folder holds a Compose file ($withComposeFile)",
    ({ daemonStatus, withComposeFile }) => {
      const { manager, errors, composeSearches } = resolveWorkInstall({
        daemonStatus,
        withComposeFile,
        lookup: { kind: "found", container: workContainer() },
      })

      expect(manager).toEqual({
        kind: "docker-unavailable",
        daemonStatus,
        folderHoldsComposeFile: withComposeFile,
      })
      expect(errors).toEqual([])
      expect(composeSearches).toEqual([])
    },
  )

  it("refuses an answer about the container it cannot read, and asks nothing more", () => {
    const { manager, errors, composeSearches } = resolveWorkInstall({
      lookup: { kind: "unknown" },
      withComposeFile: true,
    })

    expect(manager).toBeUndefined()
    expect(errors).toEqual([
      'Docker did not say whether a container named "work" exists, so nothing was changed. Check that Docker is working, then run the command again.',
    ])
    expect(composeSearches).toEqual([])
  })

  it("refuses an answer about Compose projects it cannot read, though the folder holds a Compose file", () => {
    const { manager, errors, targetDir } = resolveWorkInstall({
      composeLookup: "unknown",
      withComposeFile: true,
    })

    expect(manager).toBeUndefined()
    expect(errors).toEqual([
      `Docker did not say whether a Docker Compose project reads ${targetDir}/.env, so nothing was changed. Check that Docker is working, then run the command again.`,
    ])
  })

  it("says the image was downloaded when it refuses after upgrade's pull", () => {
    const { errors } = resolveWorkInstall({ lookup: { kind: "unknown" }, done: "pulled" })

    expect(errors).toEqual([
      'Docker did not say whether a container named "work" exists, so the server was not re-created. The new image is downloaded. Check that Docker is working, then run the command again.',
    ])
  })

  it("says the settings were saved, and how to apply them, when it refuses after configure's save", () => {
    const { errors, targetDir } = resolveWorkInstall({ composeLookup: "unknown", done: "saved" })

    expect(errors).toEqual([
      `Docker did not say whether a Docker Compose project reads ${targetDir}/.env, so the server was not restarted. Your settings are saved in .env. Check that Docker is working, then apply them with:\n` +
        `  npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
  })
})
