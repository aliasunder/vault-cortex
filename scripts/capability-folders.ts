/** __tests__/ holds tests, and a domain's utils/ holds its shared helpers, which
 *  export what they need. */
const SUPPORT_FOLDERS = ["__tests__", "utils"]

/**
 * Whether a folder directly in src/vault-mcp/vault-operations/ is a capability
 * folder. For each one:
 * - lint-structure.ts checks the files at its root.
 * - eslint.config.ts keeps its subfolders private.
 */
export const isCapabilityFolder = (folderName: string): boolean => {
  return !SUPPORT_FOLDERS.includes(folderName)
}
