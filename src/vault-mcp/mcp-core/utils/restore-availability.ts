/** What an agent can take back through version history, as the tools and the
 *  server's instructions describe it. One rule for every text, so none offers a
 *  restore that vault_restore_version will not make. */

import type { ToolAvailability } from "./tool-availability.js"

export type RestoreAvailability = Readonly<{
  /** vault_list_versions finds what a call changed. */
  canFindVersions: boolean
  /** An agent can find a change and put the earlier text back. */
  canTakeBackChanges: boolean
  /** A restore writes a whole file, as vault_write_file does, so it puts back
   *  files other than notes only while that tool is served. */
  restoresFiles: boolean
}>

export const describeRestoreAvailability = ({
  isToolEnabled,
}: Pick<ToolAvailability, "isToolEnabled">): RestoreAvailability => {
  const canFindVersions = isToolEnabled("vault_list_versions")
  return {
    canFindVersions,
    canTakeBackChanges: canFindVersions && isToolEnabled("vault_restore_version"),
    restoresFiles: isToolEnabled("vault_write_file"),
  }
}
