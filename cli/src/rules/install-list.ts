/** Works out the installs on a machine from its containers and volumes, and lays them out for `list`. */

import type {
  InspectedContainer,
  InspectedMount,
  InstallSources,
  Mode,
} from "../adapters/docker.js"
import { describeInvalidInstanceName } from "./env-values.js"

/** "unknown" when a container has neither layout's vault mount. */
type InstallMode = Mode | "unknown"

/** A container's state, or "data only" for volumes with no container. */
type InstallState = "running" | "restarting" | "stopped" | "data only"

export type InstallRow = {
  instanceName: string
  mode: InstallMode
  state: InstallState
  hostPort: number | undefined
  installDir: string | undefined
}

/**
 * The volume names an install's data lives in, after `<instance>`: the
 * names `instanceVolumeNames` in adapters/docker.ts gives, which init also
 * counts as an install in use. A test keeps the two lists equal.
 */
export const INSTALL_VOLUME_SUFFIXES = ["_mcp_data", "_vault_data", "_obsidian_config"] as const

type InstallVolumeSuffix = (typeof INSTALL_VOLUME_SUFFIXES)[number]

/** Only a remote install has these volumes. */
const REMOTE_VOLUME_SUFFIXES: ReadonlyArray<InstallVolumeSuffix> = [
  "_vault_data",
  "_obsidian_config",
]

/**
 * Remote when the vault is a volume, at /vault (the CLI and Compose layouts,
 * or the anonymous volume the image declares) or under /persist (the remote
 * guide's single-volume layout); local when /vault is a bind of the host folder.
 */
const readContainerMode = (mounts: ReadonlyArray<InspectedMount>): InstallMode => {
  if (mounts.some((mount) => mount.destination === "/persist")) return "remote"
  const vaultMount = mounts.find((mount) => mount.destination === "/vault")

  if (vaultMount?.type === "volume") return "remote"
  if (vaultMount?.type === "bind") return "local"
  return "unknown"
}

/** Every status that is neither running nor restarting (created, exited, paused, dead) reads as stopped. */
const readContainerState = (status: string): InstallState => {
  if (status === "running" || status === "restarting") return status
  return "stopped"
}

const buildContainerRow = (container: InspectedContainer): InstallRow => {
  return {
    instanceName: container.name,
    mode: readContainerMode(container.mounts),
    state: readContainerState(container.status),
    hostPort: container.hostPort,
    installDir: container.installDir,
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
): InstallRow[] => {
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
      instanceName,
      mode: remoteNames.has(instanceName) ? "remote" : "local",
      state: "data only",
      hostPort: undefined,
      installDir: undefined,
    }
  })
}

/** By name, comparing code units so the order does not depend on the locale. */
const compareInstanceNames = (first: InstallRow, second: InstallRow): number => {
  if (first.instanceName < second.instanceName) return -1
  if (first.instanceName > second.instanceName) return 1
  return 0
}

/** One row per Vault Cortex container, then per set of leftover data volumes, sorted by name. */
export const buildInstallList = (sources: InstallSources): InstallRow[] => {
  const containerRows = sources.containers
    .filter((container) => container.usesVaultCortexImage)
    .map(buildContainerRow)
  const namesWithContainerRow = new Set(containerRows.map((row) => row.instanceName))
  const dataOnlyRows = buildDataOnlyRows(sources, namesWithContainerRow)
  // The CLI's TypeScript lib predates toSorted, so this sorts the fresh
  // array built here in place.
  return [...containerRows, ...dataOnlyRows].sort(compareInstanceNames)
}

const describeInstallPlace = (row: InstallRow): string => {
  if (row.state === "data only") return "data only"
  return row.installDir ?? "folder unknown"
}

/**
 * Said by init before it sets up a new install on a machine that already has
 * some, so a user who ran it from the wrong folder can stop and use the one
 * they meant.
 */
export const describeOtherInstalls = (rows: ReadonlyArray<InstallRow>): string => {
  const installList = rows.map((row) => `${row.instanceName} (${describeInstallPlace(row)})`)
  return (
    `This machine already has Vault Cortex installs: ${installList.join(", ")}.\n` +
    "To manage one of them instead, press Ctrl-C and pass its folder to its commands with --dir."
  )
}

const TABLE_HEADINGS = ["NAME", "MODE", "STATE", "PORT", "FOLDER"]

const formatRowCells = (row: InstallRow): string[] => {
  return [
    row.instanceName,
    row.mode,
    row.state,
    row.hostPort ? String(row.hostPort) : "—",
    row.installDir ?? "unknown",
  ]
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
