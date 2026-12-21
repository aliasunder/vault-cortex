/** Works out the installs on a machine from its containers and volumes, and lays them out for `list`. */

import type {
  InspectedContainer,
  InspectedContainerState,
  InspectedMount,
  InstallFolder,
  Mode,
} from "../adapters/docker.js"
import { describeInvalidInstanceName } from "./env-values.js"

/** The image on GHCR and on its Docker Hub mirror, which Docker also reports without docker.io/. */
const VAULT_CORTEX_IMAGE_REPOSITORIES = [
  "ghcr.io/aliasunder/vault-cortex",
  "aliasunder/vault-cortex",
  "docker.io/aliasunder/vault-cortex",
]

/** True for any tag or digest of the Vault Cortex image. */
export const isVaultCortexImage = (image: string): boolean => {
  return VAULT_CORTEX_IMAGE_REPOSITORIES.some((repository) => {
    return (
      image === repository ||
      image.startsWith(`${repository}:`) ||
      image.startsWith(`${repository}@`)
    )
  })
}

/** Every container and every volume name on the machine, for working out its installs. */
export type InstallSources = {
  containers: ReadonlyArray<InspectedContainer>
  volumeNames: ReadonlyArray<string>
}

/** "unknown" when a container has neither layout's vault mount. */
type InstallMode = Mode | "unknown"

/** A Vault Cortex container, running or not. */
export type ContainerInstall = {
  kind: "container"
  instanceName: string
  mode: InstallMode
  state: InspectedContainerState
  hostPort: number | undefined
  installFolder: InstallFolder | undefined
}

/** Data volumes named like an install's, with no container using them. */
type DataOnlyInstall = {
  kind: "data-only"
  instanceName: string
  mode: Mode
}

export type InstallRow = ContainerInstall | DataOnlyInstall

export const isContainerInstall = (row: InstallRow): row is ContainerInstall => {
  return row.kind === "container"
}

/**
 * An install's data volumes are named `<instance>` plus one of these suffixes:
 * the volumes `instanceVolumeNames` in adapters/docker.ts names. rules/ may
 * not import that module at runtime, so a test keeps the two lists equal.
 */
export const INSTALL_VOLUME_SUFFIXES = ["_mcp_data", "_vault_data", "_obsidian_config"] as const

type InstallVolumeSuffix = (typeof INSTALL_VOLUME_SUFFIXES)[number]

/** Only a remote install has these volumes. */
const REMOTE_VOLUME_SUFFIXES: ReadonlyArray<InstallVolumeSuffix> = [
  "_vault_data",
  "_obsidian_config",
]

/**
 * The mode a container's mounts show:
 * - remote when anything is mounted at /persist, where the remote guide's
 *   single-volume layout keeps the vault;
 * - remote when a volume is at /vault: the named one the CLI and Compose
 *   mount, or the anonymous one Docker creates from the remote image's
 *   `VOLUME /vault` when nothing else is mounted there;
 * - local when /vault is a bind of a host folder.
 */
const readContainerMode = (mounts: ReadonlyArray<InspectedMount>): InstallMode => {
  if (mounts.some((mount) => mount.destination === "/persist")) return "remote"
  const vaultMount = mounts.find((mount) => mount.destination === "/vault")

  if (vaultMount?.type === "volume") return "remote"
  if (vaultMount?.type === "bind") return "local"
  return "unknown"
}

const buildContainerRow = (container: InspectedContainer): ContainerInstall => {
  return {
    kind: "container",
    instanceName: container.name,
    mode: readContainerMode(container.mounts),
    state: container.state,
    hostPort: container.hostPort,
    installFolder: container.installFolder,
  }
}

/** The install a data volume belongs to, and the volume's suffix, when its name has an install's shape. */
const splitDataVolumeName = (
  volumeName: string,
): { instanceName: string; suffix: InstallVolumeSuffix } | undefined => {
  const suffix = INSTALL_VOLUME_SUFFIXES.find((volumeSuffix) => volumeName.endsWith(volumeSuffix))

  if (!suffix) return undefined
  const instanceName = volumeName.slice(0, -suffix.length)
  const invalidNameReason = describeInvalidInstanceName(instanceName)

  if (invalidNameReason) return undefined
  return { instanceName, suffix }
}

/**
 * Data volumes with no container, grouped by install name. A volume any
 * container mounts belongs to that container, so it is left out whatever the
 * container's image: another app's `<project>_mcp_data` in use is not an install.
 */
const buildDataOnlyRows = (
  sources: InstallSources,
  namesWithContainerRow: ReadonlySet<string>,
): DataOnlyInstall[] => {
  const mountedVolumeNames = new Set(
    sources.containers.flatMap((container) => container.mounts.map((mount) => mount.name)),
  )
  const unusedDataVolumes = sources.volumeNames
    .filter((volumeName) => !mountedVolumeNames.has(volumeName))
    .map(splitDataVolumeName)
    .filter((dataVolume) => dataVolume !== undefined)
    .filter((dataVolume) => !namesWithContainerRow.has(dataVolume.instanceName))
  const dataOnlyNames = new Set(unusedDataVolumes.map((dataVolume) => dataVolume.instanceName))
  const remoteNames = new Set(
    unusedDataVolumes
      .filter((dataVolume) => REMOTE_VOLUME_SUFFIXES.includes(dataVolume.suffix))
      .map((dataVolume) => dataVolume.instanceName),
  )

  return [...dataOnlyNames].map((instanceName) => {
    return {
      kind: "data-only",
      instanceName,
      mode: remoteNames.has(instanceName) ? "remote" : "local",
    }
  })
}

/** By name, comparing code units so the order does not depend on the locale. */
const compareInstanceNames = (first: InstallRow, second: InstallRow): number => {
  if (first.instanceName < second.instanceName) return -1
  if (first.instanceName > second.instanceName) return 1
  return 0
}

/** One row per Vault Cortex container, sorted by name. */
export const buildContainerInstalls = (
  containers: ReadonlyArray<InspectedContainer>,
): ContainerInstall[] => {
  // The CLI's TypeScript lib predates toSorted, so this sorts the fresh
  // array built here in place.
  return containers
    .filter((container) => isVaultCortexImage(container.image))
    .map(buildContainerRow)
    .sort(compareInstanceNames)
}

/** The modes of the installs Compose manages, for linking their setup guides. */
export const listComposeModes = (
  containerInstalls: ReadonlyArray<ContainerInstall>,
): InstallMode[] => {
  return containerInstalls
    .filter((install) => install.installFolder?.managedBy === "compose")
    .map((install) => install.mode)
}

/** One row per Vault Cortex container, and one per other name with unused data volumes, all sorted together by name. */
export const buildInstallList = (sources: InstallSources): InstallRow[] => {
  const containerRows = buildContainerInstalls(sources.containers)
  const namesWithContainerRow = new Set(containerRows.map((row) => row.instanceName))
  const dataOnlyRows = buildDataOnlyRows(sources, namesWithContainerRow)
  return [...containerRows, ...dataOnlyRows].sort(compareInstanceNames)
}

const TABLE_HEADINGS = ["NAME", "MODE", "STATE", "PORT", "MANAGED BY", "FOLDER"]

/**
 * A data-only row has no port, manager or folder at all, so those cells take the
 * dash a container's missing port takes. A container with neither tool's label
 * reads "unknown" in both the manager and folder cells.
 */
const formatRowCells = (row: InstallRow): string[] => {
  switch (row.kind) {
    case "container":
      return [
        row.instanceName,
        row.mode,
        row.state,
        row.hostPort ? String(row.hostPort) : "—",
        row.installFolder?.managedBy ?? "unknown",
        row.installFolder?.path ?? "unknown",
      ]
    case "data-only":
      return [row.instanceName, row.mode, "data only", "—", "—", "—"]
  }
}

/** The rows as a table with a heading line, each column padded to its widest cell. */
export const formatInstallTable = (rows: ReadonlyArray<InstallRow>): string => {
  const tableLines = [TABLE_HEADINGS, ...rows.map(formatRowCells)]
  const columnWidths = TABLE_HEADINGS.map((_, columnIndex) => {
    return Math.max(...tableLines.map((cells) => cells[columnIndex]?.length ?? 0))
  })
  return tableLines
    .map((cells) => {
      return cells
        .map((cell, columnIndex) => cell.padEnd(columnWidths[columnIndex] ?? 0))
        .join("  ")
        .trimEnd()
    })
    .join("\n")
}
