import { logger } from "../../../../../logger.js"
import type { VersionLookupScope } from "../../requested-version/version-lookup.js"
import type { TestHistory } from "./create-test-history.js"

export const createVersionScope = (
  { history, vaultPath }: TestHistory,
  notesOnly = false,
): VersionLookupScope => {
  return { versionHistory: history, vaultPath, notesOnly }
}

export const getNewestOperationId = ({ history }: TestHistory, path: string): string => {
  const [version] = history.listFileVersions(path, logger)

  if (!version) throw new Error(`no version of ${path}`)
  return version.operation.operationId
}
