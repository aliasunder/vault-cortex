import { describe, expect, it, vi } from "vitest"

import type { DockerRunner, InspectedContainer } from "../../adapters/docker.js"
import type { InstallSources } from "../../rules/install-list.js"
import {
  COMPOSE_MANAGEMENT_LEAD,
  createScriptedPrompts,
  dockerDown,
  dockerReady,
  LOCAL_GUIDE_LINE,
  notRunningGuidance,
  REMOTE_GUIDE_LINE,
} from "../../__tests__/command-stubs.js"
import { runList } from "../list.js"

const container = (
  overrides: Partial<InspectedContainer> & Pick<InspectedContainer, "name">,
): InspectedContainer => {
  return {
    image: "ghcr.io/aliasunder/vault-cortex:latest",
    state: "running",
    hostPort: 8000,
    installFolder: undefined,
    mounts: [{ type: "bind", name: "", destination: "/vault" }],
    ...overrides,
  }
}

const dockerListing = (sources: InstallSources): DockerRunner => {
  return {
    ...dockerReady,
    listContainers: () => sources.containers,
    listVolumeNames: () => sources.volumeNames,
  }
}

const UNKNOWN_FOLDER_NOTE =
  "Unknown manager and folder: a CLI install records its folder each time start, restart or upgrade re-creates it.\n" +
  "A CLI install's folder is where its .env is: by default vault-cortex inside the folder you first ran init from."

const DATA_ONLY_NOTE =
  "Data only: volumes named like an install's data, with no container using them.\n" +
  "Another app's volumes can match, so check them with docker volume inspect before removing any."

describe("runList", () => {
  it("prints every install in a table, with a note for each kind of gap it shows", async () => {
    const scripted = createScriptedPrompts()
    const docker = dockerListing({
      containers: [
        container({
          name: "work",
          hostPort: 8001,
          installFolder: { managedBy: "cli", path: "/vaults/work" },
        }),
        container({
          name: "team",
          installFolder: { managedBy: "compose", path: "/srv/team" },
        }),
        container({ name: "vault-cortex", state: "stopped" }),
      ],
      volumeNames: ["old_mcp_data"],
    })

    const exitCode = await runList({ prompts: scripted.prompts, docker })

    expect(exitCode).toBe(0)
    expect(scripted.prints).toEqual([
      [
        "NAME          MODE   STATE      PORT  MANAGED BY  FOLDER",
        "old           local  data only  —     —           —",
        "team          local  running    8000  compose     /srv/team",
        "vault-cortex  local  stopped    8000  unknown     unknown",
        "work          local  running    8001  cli         /vaults/work",
      ].join("\n"),
    ])
    expect(scripted.logs).toEqual([
      UNKNOWN_FOLDER_NOTE,
      COMPOSE_MANAGEMENT_LEAD + LOCAL_GUIDE_LINE,
      DATA_ONLY_NOTE,
    ])
    expect(scripted.outros).toEqual([
      "Manage an install from its folder: pass the folder as --dir when MANAGED BY says cli, and run docker compose there when it says compose.",
    ])
  })

  it("links the setup guide of each mode a Compose install uses, and none for a CLI install's mode", async () => {
    const scripted = createScriptedPrompts()
    const docker = dockerListing({
      containers: [
        container({
          name: "team",
          installFolder: { managedBy: "compose", path: "/srv/team" },
          mounts: [{ type: "volume", name: "team_vault_data", destination: "/vault" }],
        }),
        container({
          name: "work",
          installFolder: { managedBy: "cli", path: "/vaults/work" },
        }),
      ],
      volumeNames: ["team_vault_data"],
    })

    const exitCode = await runList({ prompts: scripted.prompts, docker })

    expect(exitCode).toBe(0)
    expect(scripted.logs).toEqual([COMPOSE_MANAGEMENT_LEAD + REMOTE_GUIDE_LINE])
  })

  it("adds no note when every container has its manager and folder and no data-only row shows", async () => {
    const scripted = createScriptedPrompts()
    const docker = dockerListing({
      containers: [
        container({ name: "work", installFolder: { managedBy: "cli", path: "/vaults/work" } }),
      ],
      volumeNames: [],
    })

    const exitCode = await runList({ prompts: scripted.prompts, docker })

    expect(exitCode).toBe(0)
    expect(scripted.prints).toEqual([
      [
        "NAME  MODE   STATE    PORT  MANAGED BY  FOLDER",
        "work  local  running  8000  cli         /vaults/work",
      ].join("\n"),
    ])
    expect(scripted.logs).toEqual([])
    expect(scripted.outros).toEqual([
      "Manage an install from its folder: pass the folder as --dir when MANAGED BY says cli, and run docker compose there when it says compose.",
    ])
  })

  it("gives only the data-only note when every container has its manager and folder", async () => {
    const scripted = createScriptedPrompts()
    const docker = dockerListing({
      containers: [
        container({ name: "work", installFolder: { managedBy: "cli", path: "/vaults/work" } }),
      ],
      volumeNames: ["old_mcp_data"],
    })

    const exitCode = await runList({ prompts: scripted.prompts, docker })

    expect(exitCode).toBe(0)
    expect(scripted.prints).toEqual([
      [
        "NAME  MODE   STATE      PORT  MANAGED BY  FOLDER",
        "old   local  data only  —     —           —",
        "work  local  running    8000  cli         /vaults/work",
      ].join("\n"),
    ])
    expect(scripted.logs).toEqual([DATA_ONLY_NOTE])
  })

  it("gives only the unknown manager and folder note when no data-only row shows", async () => {
    const scripted = createScriptedPrompts()
    const docker = dockerListing({
      containers: [container({ name: "vault-cortex", state: "stopped" })],
      volumeNames: [],
    })

    const exitCode = await runList({ prompts: scripted.prompts, docker })

    expect(exitCode).toBe(0)
    expect(scripted.prints).toEqual([
      [
        "NAME          MODE   STATE    PORT  MANAGED BY  FOLDER",
        "vault-cortex  local  stopped  8000  unknown     unknown",
      ].join("\n"),
    ])
    expect(scripted.logs).toEqual([UNKNOWN_FOLDER_NOTE])
  })

  it("lists the data-only installs of a machine with no containers", async () => {
    const scripted = createScriptedPrompts()
    const docker = dockerListing({ containers: [], volumeNames: ["old_mcp_data"] })

    const exitCode = await runList({ prompts: scripted.prompts, docker })

    expect(exitCode).toBe(0)
    expect(scripted.prints).toEqual([
      [
        "NAME  MODE   STATE      PORT  MANAGED BY  FOLDER",
        "old   local  data only  —     —           —",
      ].join("\n"),
    ])
    expect(scripted.logs).toEqual([DATA_ONLY_NOTE])
  })

  it("says so when the machine has no installs", async () => {
    const scripted = createScriptedPrompts()
    const docker = dockerListing({
      containers: [container({ name: "postgres", image: "postgres:17" })],
      volumeNames: ["pgdata"],
    })

    const exitCode = await runList({ prompts: scripted.prompts, docker })

    expect(exitCode).toBe(0)
    expect(scripted.prints).toEqual([])
    expect(scripted.outros).toEqual([
      "No containers from the Vault Cortex image, and no volumes named like an install's data, found on this machine.",
    ])
  })

  it("exits 1 with the daemon guidance when Docker is not running", async () => {
    const scripted = createScriptedPrompts()

    const exitCode = await runList({ prompts: scripted.prompts, docker: dockerDown })

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([notRunningGuidance()])
    expect(scripted.prints).toEqual([])
  })

  it("exits 1 when Docker answers but cannot list its containers", async () => {
    const scripted = createScriptedPrompts()
    const docker = { ...dockerReady, listContainers: () => undefined }

    const exitCode = await runList({ prompts: scripted.prompts, docker })

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual(["Docker could not list its containers and volumes."])
    expect(scripted.outros).toEqual([])
  })

  it("reads no volume names once the container list fails, so a hung Docker costs one wait", async () => {
    const listVolumeNames = vi.fn(() => ["old_mcp_data"])
    const docker = { ...dockerReady, listContainers: () => undefined, listVolumeNames }

    const exitCode = await runList({ prompts: createScriptedPrompts().prompts, docker })

    expect(exitCode).toBe(1)
    expect(listVolumeNames).not.toHaveBeenCalled()
  })

  it("exits 1 when Docker lists the containers but not the volumes", async () => {
    const scripted = createScriptedPrompts()
    const docker = {
      ...dockerReady,
      listContainers: () => [
        container({ name: "work", installFolder: { managedBy: "cli", path: "/home/jane/work" } }),
      ],
      listVolumeNames: () => undefined,
    }

    const exitCode = await runList({ prompts: scripted.prompts, docker })

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual(["Docker could not list its containers and volumes."])
    expect(scripted.prints).toEqual([])
  })
})
