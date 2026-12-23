import type { DockerRunner } from "../adapters/docker.js"
import type { Prompts } from "../adapters/prompts.js"
import {
  buildInstallList,
  formatInstallTable,
  isContainerInstall,
  listComposeModes,
} from "../rules/install-list.js"
import {
  buildDaemonUnavailableMessage,
  DATA_ONLY_NOTE,
  describeComposeManagement,
  INSTALL_LIST_FAILED_MESSAGE,
  LIST_OUTRO,
  NO_INSTALLS_FOUND_MESSAGE,
  UNKNOWN_FOLDER_NOTE,
} from "../rules/messages.js"

export type ListDeps = {
  prompts: Prompts
  docker: DockerRunner
}

/**
 * Prints the Vault Cortex containers Docker knows about, CLI or Compose, and the
 * volumes named like an install's data that no container uses.
 * It reads no .env, so it works from any folder.
 */
export const runList = async (deps: ListDeps): Promise<number> => {
  const { prompts, docker } = deps

  prompts.intro("vault-cortex list")

  const daemonStatus = docker.daemonStatus()

  if (daemonStatus !== "running") {
    prompts.error(buildDaemonUnavailableMessage({ daemonStatus }))
    return 1
  }
  const containers = docker.listContainers()
  // After a failed container read, the volume read is skipped: on the same
  // Docker it would only wait out its own timeout.
  const volumeNames = containers ? docker.listVolumeNames() : undefined

  if (!containers || !volumeNames) {
    prompts.error(INSTALL_LIST_FAILED_MESSAGE)
    return 1
  }
  const installRows = buildInstallList({ containers, volumeNames })

  if (installRows.length === 0) {
    prompts.outro(NO_INSTALLS_FOUND_MESSAGE)
    return 0
  }
  // print, not log: log puts clack's "│" border before each line, which a
  // copied folder path would carry.
  prompts.print(formatInstallTable(installRows))

  const containerInstalls = installRows.filter(isContainerInstall)
  const hasContainerWithUnknownFolder = containerInstalls.some((install) => !install.installFolder)
  const hasDataOnlyRow = installRows.some((row) => row.kind === "data-only")
  const composeModes = listComposeModes(containerInstalls)

  if (hasContainerWithUnknownFolder) prompts.log(UNKNOWN_FOLDER_NOTE)
  if (composeModes.length > 0) prompts.log(describeComposeManagement(composeModes))
  if (hasDataOnlyRow) prompts.log(DATA_ONLY_NOTE)
  prompts.outro(LIST_OUTRO)
  return 0
}
