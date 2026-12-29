/** Identifies the server folders that vault links and file watching refuse to enter. */
import env from "env-var"
import { readlinkSync, realpathSync } from "node:fs"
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
  return (
    pathFromFolder === "" || (pathFromFolder.split(sep)[0] !== ".." && !isAbsolute(pathFromFolder))
  )
}

/** The server's folders, by their real paths. One that contains the vault is
 *  left out, because it would refuse every link inside the vault. */
const readServerFolders = (): string[] => {
  const vaultPath = resolveFolderPath(env.get("VAULT_PATH").default("/vault").asString())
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

/** Whether a link leads into one of the server's folders, or to a folder that
 *  holds one, such as `/`. */
export const leadsToServerFolder = (path: string): boolean => {
  const targetPath = resolveFolderPath(path)
  return readServerFolders().some((folder) => {
    return (
      isWithinFolder({ folder, path: targetPath }) ||
      isWithinFolder({ folder: targetPath, path: folder })
    )
  })
}

/** Whether a folder or file is one of the server's own. A folder that only
 *  holds one is not: the vault can hold the data folder. */
export const isInsideServerFolder = (path: string): boolean => {
  const targetPath = resolveFolderPath(path)
  return readServerFolders().some((folder) => isWithinFolder({ folder, path: targetPath }))
}
