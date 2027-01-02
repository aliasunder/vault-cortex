/**
 * The folders directly in src/vault-mcp/vault-operations/ that are not
 * capability folders: __tests__/ holds tests, and a domain's utils/ holds its
 * shared helpers, which export what they need. For every other folder:
 * - lint-structure.ts checks the files at its root.
 * - eslint.config.ts keeps its subfolders private.
 */
export const NON_CAPABILITY_FOLDERS = ["__tests__", "utils"]
