/** Which install folders the CLI refuses, and why. */

/** Matches a control character, such as a carriage return or an escape. */
const CONTROL_CHARACTER = /\p{Cc}/u

/**
 * The refusal for an install folder whose path holds a control character.
 * Every command prints the folder in its messages, and a terminal acts on a
 * control character instead of showing it, so the path would print wrong.
 */
export const describeUnprintableInstallFolder = (targetDir: string): string | undefined => {
  if (!CONTROL_CHARACTER.test(targetDir)) return undefined
  return "The install folder's path contains a control character, which a terminal cannot show. Choose another folder with --dir."
}

/** The bits of a stat mode that hold the file type, and the value they hold for a folder. */
const FILE_TYPE_BITS = 0o170000
const DIRECTORY_TYPE = 0o040000

/** The permission bit that lets every user on the machine change a folder's contents. */
const OTHERS_WRITE_BIT = 0o002

/**
 * The refusal for an install folder someone else controls. Its .env holds the
 * server's token and decides what the container mounts, so the CLI trusts it
 * only in a folder that root or the user it acts for owns, that not every user
 * can change, and that on macOS lets no one else in through its access list.
 * A folder that does not exist yet has nothing to check.
 */
export const describeUntrustedInstallFolder = (params: {
  targetDir: string
  folder: { ownerUid: number; mode: number; aclAllowsAccess: boolean } | undefined
  /** Undefined where folders have no Unix owner (Windows). */
  trustedOwnerIds: ReadonlyArray<number> | undefined
}): string | undefined => {
  const { targetDir, folder, trustedOwnerIds } = params

  if (!folder) return undefined
  // init would fail to create the folder only after its whole flow, sign-in included.
  if ((folder.mode & FILE_TYPE_BITS) !== DIRECTORY_TYPE) {
    return `${targetDir} is a file, not a folder. Choose a folder with --dir.`
  }
  if (!trustedOwnerIds) return undefined
  if (!trustedOwnerIds.includes(folder.ownerUid)) {
    return `${targetDir} belongs to another user, and the CLI uses only an install folder that you or root own. Choose a folder of your own with --dir.`
  }
  if ((folder.mode & OTHERS_WRITE_BIT) !== 0) {
    return `Every user on this machine can change ${targetDir}, so the CLI won't use it. Remove other users' write permission from it, or choose another folder with --dir.`
  }
  // macOS gives each new file in the folder its "allow" entries, so they would reach .env,
  // and a .env written there earlier keeps the entries it took.
  if (folder.aclAllowsAccess) {
    return `${targetDir} or its .env has access-list entries that let other users in, so the CLI won't use it. Remove them from the folder and its .env with chmod -h -N, or choose another folder with --dir.`
  }
  return undefined
}
