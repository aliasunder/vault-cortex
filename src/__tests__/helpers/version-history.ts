import { unrecordedChanges } from "../../vault-mcp/vault-operations/version-history/change-recorder.js"
import type { VersionHistory } from "../../vault-mcp/vault-operations/version-history/version-history.js"

const failUnexpectedRead = (): never => {
  throw new Error("unexpected version history read")
}

/** For a test whose calls record no version and read none. Its recorder is
 *  unrecordedChanges, so a test can compare the parameters a tool passes on. */
export const unusedVersionHistory: VersionHistory = {
  runOperation: (_source, runCall) => runCall(unrecordedChanges),
  readOperation: failUnexpectedRead,
  holdOperation: failUnexpectedRead,
  assertOperationNotInUse: failUnexpectedRead,
  findPlaceNow: failUnexpectedRead,
  listVersions: failUnexpectedRead,
  listOperationFiles: failUnexpectedRead,
  listOperations: failUnexpectedRead,
  readText: failUnexpectedRead,
  isAsLastRecorded: failUnexpectedRead,
  startExpirySchedule: failUnexpectedRead,
}
