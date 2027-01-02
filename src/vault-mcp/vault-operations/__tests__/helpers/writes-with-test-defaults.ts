/** The vault's write functions with the settings every write takes filled in,
 *  for tests of what a write does. The default is no version history. A test of
 *  what a write records calls the real function, whose type refuses a call that
 *  leaves the recorder out. */
import type { Logger } from "../../../../logger.js"
import { assetOperations as recordedAssetOperations } from "../../asset-operations.js"
import { createMemoryStore as createRecordedMemoryStore } from "../../memory-store.js"
import { taskMutations as recordedTaskMutations } from "../../task-mutations.js"
import {
  atomicWriteFile as recordedAtomicWriteFile,
  vaultFs as recordedVaultFs,
} from "../../vault-filesystem.js"
import { vaultPatcher as recordedVaultPatcher } from "../../vault-patcher.js"
import { unrecordedChanges } from "../../version-history/contract/change-recorder-contract.js"
import type { ChangeRecording } from "../../version-history/contract/change-recorder-contract.js"

const withoutRecording = <Params extends object, Result>(
  write: (params: Params & ChangeRecording, logger: Logger) => Result,
): ((params: Params, logger: Logger) => Result) => {
  return (params, logger) => write({ ...params, changeRecorder: unrecordedChanges }, logger)
}

export const atomicWriteFile = withoutRecording(recordedAtomicWriteFile)

export const vaultFs = {
  ...recordedVaultFs,
  writeNote: withoutRecording(recordedVaultFs.writeNote),
  updateProperties: withoutRecording(recordedVaultFs.updateProperties),
  replaceProperties: withoutRecording(recordedVaultFs.replaceProperties),
  deleteNote: withoutRecording(recordedVaultFs.deleteNote),
  deleteAsset: withoutRecording(recordedVaultFs.deleteAsset),
}

export const vaultPatcher = {
  patchNote: withoutRecording(recordedVaultPatcher.patchNote),
  replaceInNote: withoutRecording(recordedVaultPatcher.replaceInNote),
  deleteSpan: withoutRecording(recordedVaultPatcher.deleteSpan),
  replaceSpan: withoutRecording(recordedVaultPatcher.replaceSpan),
  insertAtAnchor: withoutRecording(recordedVaultPatcher.insertAtAnchor),
}

export const taskMutations = {
  createTask: withoutRecording(recordedTaskMutations.createTask),
  updateTask: withoutRecording(recordedTaskMutations.updateTask),
}

export const assetOperations = {
  ...recordedAssetOperations,
  writeAssetContent: withoutRecording(recordedAssetOperations.writeAssetContent),
  writeAssetBytes: withoutRecording(recordedAssetOperations.writeAssetBytes),
}

export const createMemoryStore = (options: Parameters<typeof createRecordedMemoryStore>[0]) => {
  const memoryStore = createRecordedMemoryStore(options)
  return {
    ...memoryStore,
    updateMemory: withoutRecording(memoryStore.updateMemory),
    deleteMemory: withoutRecording(memoryStore.deleteMemory),
  }
}
