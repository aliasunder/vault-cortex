import { describe, expect, it } from "vitest"

import { instanceVolumeNames, type InspectedContainer } from "../../adapters/docker.js"
import {
  buildContainerInstalls,
  buildInstallList,
  formatInstallTable,
  INSTALL_VOLUME_SUFFIXES,
  isVaultCortexImage,
  type InstallRow,
} from "../install-list.js"

const vaultCortexContainer = (
  overrides: Partial<InspectedContainer> & Pick<InspectedContainer, "name">,
): InspectedContainer => {
  return {
    image: "ghcr.io/aliasunder/vault-cortex:latest",
    state: "running",
    hostPort: 8000,
    installFolder: undefined,
    mounts: [],
    ...overrides,
  }
}

const bindVault = { type: "bind", name: "", destination: "/vault" }

describe("INSTALL_VOLUME_SUFFIXES", () => {
  it("names the same volumes as the adapter's local and remote volume sets", () => {
    const adapterVolumeNames = [
      ...instanceVolumeNames({ mode: "local", instanceName: "work" }),
      ...instanceVolumeNames({ mode: "remote", instanceName: "work" }),
    ]
    const adapterSuffixes = [...new Set(adapterVolumeNames)].map((name) =>
      name.slice("work".length),
    )

    expect(adapterSuffixes.toSorted()).toEqual([...INSTALL_VOLUME_SUFFIXES].toSorted())
  })
})

describe("isVaultCortexImage", () => {
  it.each([
    { label: "the local tag on GHCR", image: "ghcr.io/aliasunder/vault-cortex:latest" },
    { label: "the remote tag on GHCR", image: "ghcr.io/aliasunder/vault-cortex:remote" },
    { label: "an untagged GHCR name", image: "ghcr.io/aliasunder/vault-cortex" },
    { label: "a Docker Hub tag", image: "aliasunder/vault-cortex:remote" },
    { label: "a fully named Docker Hub tag", image: "docker.io/aliasunder/vault-cortex:0.54.16" },
    { label: "a digest", image: "ghcr.io/aliasunder/vault-cortex@sha256:0123abcd" },
  ])("accepts $label", ({ image }) => {
    expect(isVaultCortexImage(image)).toBe(true)
  })

  it.each([
    { label: "another image", image: "postgres:16" },
    {
      label: "a repository that only starts with the name",
      image: "aliasunder/vault-cortex-fork:1",
    },
    { label: "another owner's image", image: "ghcr.io/someone/vault-cortex:latest" },
  ])("rejects $label", ({ image }) => {
    expect(isVaultCortexImage(image)).toBe(false)
  })
})

describe("buildContainerInstalls", () => {
  it("gives one row per Vault Cortex container, sorted by name, and leaves out other images", () => {
    const containers = [
      vaultCortexContainer({
        name: "work",
        installFolder: { managedBy: "cli", path: "/home/jane/work" },
        mounts: [bindVault],
      }),
      vaultCortexContainer({ name: "postgres", image: "postgres:17", mounts: [bindVault] }),
      vaultCortexContainer({ name: "home", state: "stopped", hostPort: undefined }),
    ]

    expect(buildContainerInstalls(containers)).toEqual([
      {
        kind: "container",
        instanceName: "home",
        mode: "unknown",
        state: "stopped",
        hostPort: undefined,
        installFolder: undefined,
      },
      {
        kind: "container",
        instanceName: "work",
        mode: "local",
        state: "running",
        hostPort: 8000,
        installFolder: { managedBy: "cli", path: "/home/jane/work" },
      },
    ])
  })
})

describe("buildInstallList", () => {
  it("reads each Vault Cortex container's mode, state, port, manager and folder, sorted by name", () => {
    const installRows = buildInstallList({
      containers: [
        vaultCortexContainer({
          name: "work",
          state: "restarting",
          hostPort: 8001,
          installFolder: { managedBy: "compose", path: "/vaults/work" },
          mounts: [bindVault],
        }),
        vaultCortexContainer({
          name: "remote-one",
          state: "stopped",
          hostPort: undefined,
          mounts: [{ type: "volume", name: "remote-one_vault_data", destination: "/vault" }],
        }),
        vaultCortexContainer({ name: "plain", state: "running", mounts: [] }),
      ],
      volumeNames: [],
    })

    expect(installRows).toEqual([
      {
        kind: "container",
        instanceName: "plain",
        mode: "unknown",
        state: "running",
        hostPort: 8000,
        installFolder: undefined,
      },
      {
        kind: "container",
        instanceName: "remote-one",
        mode: "remote",
        state: "stopped",
        hostPort: undefined,
        installFolder: undefined,
      },
      {
        kind: "container",
        instanceName: "work",
        mode: "local",
        state: "restarting",
        hostPort: 8001,
        installFolder: { managedBy: "compose", path: "/vaults/work" },
      },
    ])
  })

  it("reads the remote guide's single-volume container as remote", () => {
    const installRows = buildInstallList({
      containers: [
        vaultCortexContainer({
          name: "vault-cortex",
          mounts: [
            { type: "volume", name: "vault-cortex_storage", destination: "/persist" },
            { type: "volume", name: "0f3a9c", destination: "/vault" },
          ],
        }),
      ],
      volumeNames: ["vault-cortex_storage", "0f3a9c"],
    })

    expect(installRows.map((row) => row.mode)).toEqual(["remote"])
  })

  it("reads a container with a /persist mount and no /vault mount as remote", () => {
    const installRows = buildInstallList({
      containers: [
        vaultCortexContainer({
          name: "vault-cortex",
          mounts: [{ type: "volume", name: "vault-cortex_storage", destination: "/persist" }],
        }),
      ],
      volumeNames: ["vault-cortex_storage"],
    })

    expect(installRows.map((row) => row.mode)).toEqual(["remote"])
  })

  it("leaves out containers of other images", () => {
    const installRows = buildInstallList({
      containers: [
        vaultCortexContainer({ name: "postgres", image: "postgres:17" }),
        vaultCortexContainer({ name: "work", mounts: [bindVault] }),
      ],
      volumeNames: [],
    })

    expect(installRows.map((row) => row.instanceName)).toEqual(["work"])
  })

  it("lists leftover volume sets with no container as data only, local or remote", () => {
    const installRows = buildInstallList({
      containers: [],
      volumeNames: [
        "old-local_mcp_data",
        "old-remote_vault_data",
        "old-remote_mcp_data",
        "old-remote_obsidian_config",
      ],
    })

    expect(installRows).toEqual([
      { kind: "data-only", instanceName: "old-local", mode: "local" },
      { kind: "data-only", instanceName: "old-remote", mode: "remote" },
    ])
  })

  it("keeps a remote set remote after the guide's reset removes its obsidian_config volume", () => {
    const installRows = buildInstallList({
      containers: [],
      volumeNames: ["reset_vault_data", "reset_mcp_data"],
    })

    expect(installRows.map((row) => [row.instanceName, row.mode])).toEqual([["reset", "remote"]])
  })

  it("lists a set that has only its vault_data volume left", () => {
    const installRows = buildInstallList({ containers: [], volumeNames: ["lone_vault_data"] })

    expect(installRows).toEqual([{ kind: "data-only", instanceName: "lone", mode: "remote" }])
  })

  it("leaves out a data volume that a container of any image mounts", () => {
    const installRows = buildInstallList({
      containers: [
        vaultCortexContainer({
          name: "other-app",
          image: "postgres:17",
          mounts: [{ type: "volume", name: "app_mcp_data", destination: "/data" }],
        }),
      ],
      volumeNames: ["app_mcp_data", "stray_mcp_data"],
    })

    expect(installRows.map((row) => row.instanceName)).toEqual(["stray"])
  })

  it("does not list a container's own volumes again as data only", () => {
    const installRows = buildInstallList({
      containers: [
        vaultCortexContainer({
          name: "work",
          state: "stopped",
          mounts: [bindVault, { type: "volume", name: "work_mcp_data", destination: "/data" }],
        }),
      ],
      volumeNames: ["work_mcp_data"],
    })

    expect(installRows.map((row) => [row.instanceName, row.kind])).toEqual([["work", "container"]])
  })

  it("gives a name with a container one row, even when unused data volumes share its name", () => {
    const installRows = buildInstallList({
      containers: [
        vaultCortexContainer({
          name: "work",
          mounts: [bindVault, { type: "volume", name: "work_mcp_data", destination: "/data" }],
        }),
      ],
      volumeNames: ["work_mcp_data", "work_vault_data"],
    })

    expect(installRows.map((row) => [row.instanceName, row.kind])).toEqual([["work", "container"]])
  })

  it("leaves out volumes whose name is not an install name, and other volume names", () => {
    const installRows = buildInstallList({
      containers: [],
      volumeNames: [
        "_mcp_data",
        "-bad_mcp_data",
        "Work_mcp_data",
        "work_storage",
        "pgdata",
        "kept_mcp_data",
      ],
    })

    expect(installRows.map((row) => row.instanceName)).toEqual(["kept"])
  })
})

describe("formatInstallTable", () => {
  it("pads each column to its widest cell, with the manager beside the folder, unknown for a container with neither, and a dash for a missing port and what a data-only row lacks", () => {
    const installRows: InstallRow[] = [
      {
        kind: "container",
        instanceName: "vault-cortex",
        mode: "local",
        state: "running",
        hostPort: 8000,
        installFolder: { managedBy: "cli", path: "/home/jane/vault-cortex" },
      },
      {
        kind: "container",
        instanceName: "team",
        mode: "remote",
        state: "running",
        hostPort: 8001,
        installFolder: { managedBy: "compose", path: "/srv/team" },
      },
      {
        kind: "container",
        instanceName: "work",
        mode: "unknown",
        state: "stopped",
        hostPort: undefined,
        installFolder: undefined,
      },
      { kind: "data-only", instanceName: "old", mode: "remote" },
    ]

    expect(formatInstallTable(installRows)).toBe(
      [
        "NAME          MODE     STATE      PORT  MANAGED BY  FOLDER",
        "vault-cortex  local    running    8000  cli         /home/jane/vault-cortex",
        "team          remote   running    8001  compose     /srv/team",
        "work          unknown  stopped    —     unknown     unknown",
        "old           remote   data only  —     —           —",
      ].join("\n"),
    )
  })
})
