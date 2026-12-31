/** The vault's write functions with the settings every write takes filled in,
 *  for tests of what a write does. The default is no write limit. A test of the
 *  limit calls the real function, whose type refuses a call that leaves the
 *  limit out. */
import type { Logger } from "../../../../logger.js"
import { assetOperations as limitedAssetOperations } from "../../asset-operations.js"
import { taskMutations as limitedTaskMutations } from "../../task-mutations.js"
import { vaultFs as limitedVaultFs } from "../../vault-filesystem.js"
import { vaultPatcher as limitedVaultPatcher } from "../../vault-patcher.js"
import type { WriteLimit } from "../../writable-folders.js"

const withoutWriteLimit = <Params extends object, Result>(
  write: (params: Params & WriteLimit, logger: Logger) => Result,
): ((params: Params, logger: Logger) => Result) => {
  return (params, logger) => write({ ...params, writableFolders: null }, logger)
}

export const vaultFs = {
  ...limitedVaultFs,
  writeNote: withoutWriteLimit(limitedVaultFs.writeNote),
  updateProperties: withoutWriteLimit(limitedVaultFs.updateProperties),
  replaceProperties: withoutWriteLimit(limitedVaultFs.replaceProperties),
  deleteNote: withoutWriteLimit(limitedVaultFs.deleteNote),
  deleteAsset: withoutWriteLimit(limitedVaultFs.deleteAsset),
}

export const vaultPatcher = {
  patchNote: withoutWriteLimit(limitedVaultPatcher.patchNote),
  replaceInNote: withoutWriteLimit(limitedVaultPatcher.replaceInNote),
  deleteSpan: withoutWriteLimit(limitedVaultPatcher.deleteSpan),
  replaceSpan: withoutWriteLimit(limitedVaultPatcher.replaceSpan),
  insertAtAnchor: withoutWriteLimit(limitedVaultPatcher.insertAtAnchor),
}

export const taskMutations = {
  createTask: withoutWriteLimit(limitedTaskMutations.createTask),
  updateTask: withoutWriteLimit(limitedTaskMutations.updateTask),
}

export const assetOperations = {
  ...limitedAssetOperations,
  writeAssetContent: withoutWriteLimit(limitedAssetOperations.writeAssetContent),
  writeAssetBytes: withoutWriteLimit(limitedAssetOperations.writeAssetBytes),
}
