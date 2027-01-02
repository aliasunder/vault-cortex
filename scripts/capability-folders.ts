/** __tests__/ holds tests, and utils/ holds shared helpers, whose files may
 *  export several functions. */
const SUPPORT_FOLDERS = ["__tests__", "utils"]

/** The subfolder of a capability folder that holds what other folders depend on:
 *  types, errors and constants. */
export const CONTRACT_FOLDER = "contract"

/** The subfolder of a capability folder that holds what start-up calls to build
 *  the capability. */
export const FACTORY_FOLDER = "factory"

/**
 * Whether a folder directly in src/vault-mcp/vault-operations/ is a capability
 * folder. For each one:
 * - lint-structure.ts checks the files at its root, in contract/ and in factory/.
 * - eslint.config.ts keeps its other subfolders private.
 */
export const isCapabilityFolder = (folderName: string): boolean => {
  return !SUPPORT_FOLDERS.includes(folderName)
}
