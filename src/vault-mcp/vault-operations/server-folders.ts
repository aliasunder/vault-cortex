/** Identifies the server folders that vault links and file watching refuse to enter. */
import env from "env-var"
import { lstatSync, readlinkSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { isMissingPathError } from "../../utils/fs.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { resolveDataFolder } from "./data-paths.js"

/** Missing targets retain their address, with existing parents and link chains resolved. */
const resolveFolderPath = (path: string): string => {
  const fullPath = resolve(path)

  try {
    return realpathSync(fullPath)
  } catch (error) {
    if (!isMissingPathError(error)) throw error
  }

  const parentPath = dirname(fullPath)

  if (parentPath === fullPath) return fullPath

  // A dangling link still names a target that must be checked.
  const storedPath = join(resolveFolderPath(parentPath), basename(fullPath))

  try {
    const target = readlinkSync(storedPath)
    return resolveFolderPath(resolve(dirname(storedPath), target))
  } catch (error) {
    const hasNoLink = isMissingPathError(error) || isErrnoException(error, "EINVAL")

    if (!hasNoLink) throw error
    return storedPath
  }
}

const isWithinFolder = (params: { folder: string; path: string }): boolean => {
  const pathFromFolder = relative(params.folder, params.path)
  return pathFromFolder.split(sep)[0] !== ".." && !isAbsolute(pathFromFolder)
}

/** The server's folders, by their real paths. One that contains the vault is
 *  left out, because it would refuse every link inside the vault. */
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

/** The path and each folder above it, up to the vault root. A path outside the
 *  vault stands alone, because the links above the vault are the owner's setup. */
const listPathsBelowVault = (params: { path: string; vaultRoot: string }): string[] => {
  const { path, vaultRoot } = params

  if (!isWithinFolder({ folder: vaultRoot, path })) return [path]
  const segments = relative(vaultRoot, path).split(sep)
  return segments.map((_segment, index) => join(vaultRoot, ...segments.slice(0, index + 1)))
}

/** Whether a path opens something in one of the server's folders, or goes
 *  through a link to a folder that contains one, such as `/`. An ordinary
 *  folder may contain one: the data folder can be kept inside the vault. */
export const leadsToServerFolder = (path: string): boolean => {
  const fullPath = resolve(path)
  const vaultRoot = resolve(env.get("VAULT_PATH").default("/vault").asString())
  const serverFolders = readServerFolders(vaultRoot)
  const targetPath = resolveFolderPath(fullPath)
  const opensServerFolder = serverFolders.some((folder) => {
    return isWithinFolder({ folder, path: targetPath })
  })

  if (opensServerFolder) return true

  const linkTargets = listPathsBelowVault({ path: fullPath, vaultRoot })
    .filter(isSymbolicLinkPath)
    .map(resolveFolderPath)
  return linkTargets.some((linkTarget) => {
    return serverFolders.some((folder) => isWithinFolder({ folder: linkTarget, path: folder }))
  })
}
