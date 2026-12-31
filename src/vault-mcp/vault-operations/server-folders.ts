/** Identifies the server's data folder and the folders its vault-link checks protect. */
import env from "env-var"
import { lstatSync, readlinkSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { caseFoldPath } from "../../utils/case-fold-path.js"
import { isMissingPathError } from "../../utils/fs.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"

/** An empty database setting uses the container's data volume. */
export const resolveDataFolder = (indexDbPathSetting: string | undefined): string => {
  return indexDbPathSetting ? dirname(indexDbPathSetting) : "/data"
}

/** Linux follows at most 40 links in one path, then fails with ELOOP. */
const MAX_FOLLOWED_LINKS = 40

/** The link's target, or null for an entry that is no link. */
const readLinkTargetOrNull = (path: string): string | null => {
  try {
    return readlinkSync(path)
  } catch (error) {
    if (isErrnoException(error, "EINVAL")) return null
    throw error
  }
}

/** The address a path to a missing entry leads to.
 *  - The path is walked name by name, as the filesystem walks it, so a `..`
 *    climbs from where the link before it leads.
 *  - The walk ends at the first missing name, because no link lies below it.
 *  - The limit on links ends a loop that appears during the walk. */
const resolveMissingPath = (path: string): string => {
  // The last name comes first, so the walk takes the next name with pop. The
  // empty name before a leading slash is walked too, and leads nowhere else.
  const pendingNames = path.split(sep).toReversed()
  // Each name is read below the address that the names before it led to
  let address = "/"
  let followedLinks = 0

  for (let name = pendingNames.pop(); name !== undefined; name = pendingNames.pop()) {
    const entryPath = join(address, name)

    try {
      const target = readLinkTargetOrNull(entryPath)

      if (target === null) {
        address = entryPath
        continue
      }

      followedLinks += 1
      if (isAbsolute(target)) address = "/"
      pendingNames.push(...target.split(sep).toReversed())
    } catch (error) {
      if (!isMissingPathError(error)) throw error
      return join(entryPath, ...pendingNames.toReversed())
    }

    if (followedLinks > MAX_FOLLOWED_LINKS) {
      throw Object.assign(new Error("ELOOP: too many links in one path"), { code: "ELOOP" })
    }
  }

  return address
}

/** The real address of an absolute path, whether or not an entry is there. */
const resolveFolderPath = (path: string): string => {
  try {
    return realpathSync(path)
  } catch (error) {
    if (!isMissingPathError(error)) throw error
    return resolveMissingPath(path)
  }
}

const isWithinFolder = (params: { folder: string; path: string }): boolean => {
  const pathFromFolder = relative(params.folder, params.path)
  return pathFromFolder.split(sep)[0] !== ".." && !isAbsolute(pathFromFolder)
}

/** The server's folders, by their real paths. One that contains the vault is
 *  left out, because it would refuse every link inside the vault. Their exact
 *  spellings are compared for that, because on a disk that tells letter case
 *  apart, `/srv/data` does not contain `/srv/DATA/vault`. */
const readServerFolders = (vaultRoot: string): string[] => {
  const vaultPath = resolveFolderPath(vaultRoot)
  const dataFolder = resolveDataFolder(env.get("INDEX_DB_PATH").asString())
  const syncEnabled = env.get("OBSIDIAN_SYNC").default("false").asBool()
  const syncFolders = syncEnabled
    ? [
        env.get("XDG_CONFIG_HOME").asString() ||
          join(env.get("HOME").asString() || homedir(), ".config"),
      ]
    : []
  const folders = ["/proc", "/sys", "/dev", "/run", dataFolder, ...syncFolders]
  const resolvedFolders = folders.map(resolveFolderPath)
  return resolvedFolders.filter((folder) => !isWithinFolder({ folder, path: vaultPath }))
}

const isSymbolicLinkPath = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch (error) {
    if (isMissingPathError(error)) return false
    throw error
  }
}

/** The path and each folder above it, below the vault root. A path outside the
 *  vault stands alone, because the links above the vault are the owner's setup. */
const listPathsBelowVault = (params: { path: string; vaultRoot: string }): string[] => {
  const { path, vaultRoot } = params

  if (!isWithinFolder({ folder: vaultRoot, path })) return [path]
  const segments = relative(vaultRoot, path).split(sep).filter(Boolean)
  return segments.map((_segment, index) => join(vaultRoot, ...segments.slice(0, index + 1)))
}

/** Whether a path in the vault goes through a link that leads into one of the
 *  server's folders, or to a folder that contains one, such as `/`.
 *  - Only links are judged, so a data folder kept inside the vault stays an
 *    ordinary folder.
 *  - Letter case is ignored, because some disks open a folder under any
 *    spelling and realpath can keep the one it is given. On other disks, a
 *    folder that differs from a server folder only in letter case is refused
 *    too. */
export const leadsToServerFolder = (path: string): boolean => {
  const vaultRoot = resolve(env.get("VAULT_PATH").default("/vault").asString())
  const linkTargets = listPathsBelowVault({ path: resolve(path), vaultRoot })
    .filter(isSymbolicLinkPath)
    .map((linkPath) => caseFoldPath(resolveFolderPath(linkPath)))

  if (linkTargets.length === 0) return false
  const serverFolders = readServerFolders(vaultRoot).map(caseFoldPath)
  return linkTargets.some((linkTarget) => {
    return serverFolders.some((folder) => {
      return (
        isWithinFolder({ folder, path: linkTarget }) ||
        isWithinFolder({ folder: linkTarget, path: folder })
      )
    })
  })
}
