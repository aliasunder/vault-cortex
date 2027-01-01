/** What an agent can take back through version history, as the tools and the
 *  server's instructions describe it. One rule for every text, so none offers a
 *  restore that vault_restore_version will not make. */

import type { ToolAvailability } from "./tool-availability.js"

export type RestoreAvailability = Readonly<{
  /** vault_list_versions is served, so an agent can find what a call changed. */
  canFindVersions: boolean
  /** An agent can find a change and put the earlier text back.
   *  vault_restore_version is served only while vault_write_note is enabled
   *  (tool-definitions.ts), so that tool needs no check here. */
  canRestoreVersions: boolean
  /** An agent can find a change and read the earlier text, so it can add a lost
   *  passage back with the edit tools it has. */
  canReadVersions: boolean
  /** An agent can put back files other than notes too, which
   *  vault_restore_version does only while vault_write_file is served. */
  canRestoreNonNoteFiles: boolean
}>

export const getRestoreAvailability = ({
  isToolEnabled,
}: Pick<ToolAvailability, "isToolEnabled">): RestoreAvailability => {
  const canFindVersions = isToolEnabled("vault_list_versions")
  const canRestoreVersions = canFindVersions && isToolEnabled("vault_restore_version")
  return {
    canFindVersions,
    canRestoreVersions,
    canReadVersions: canFindVersions && isToolEnabled("vault_read_version"),
    canRestoreNonNoteFiles: canRestoreVersions && isToolEnabled("vault_write_file"),
  }
}
