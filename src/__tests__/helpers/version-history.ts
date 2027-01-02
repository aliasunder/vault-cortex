import { unrecordedChanges } from "../../vault-mcp/vault-operations/version-history/contract/change-recorder-contract.js"
import type { VersionHistory } from "../../vault-mcp/vault-operations/version-history/contract/version-history-contract.js"

const failUnexpectedRead = (): never => {
  throw new Error("unexpected version history read")
}

/** For a test whose calls record no version and read none. Its recorder is
 *  unrecordedChanges, so a test can compare the parameters a tool passes on. */
export const unusedVersionHistory: VersionHistory = {
  startRecorder: () => unrecordedChanges,
  listFileVersions: failUnexpectedRead,
  listOperationFiles: failUnexpectedRead,
  listRecentOperations: failUnexpectedRead,
  readEarlierText: failUnexpectedRead,
  isUnchangedSinceLastRecord: failUnexpectedRead,
  startRetentionSchedule: failUnexpectedRead,
}
