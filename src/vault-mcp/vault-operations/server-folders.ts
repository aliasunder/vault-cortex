/** Identifies the server folders that vault links and file watching refuse to enter. */
import env from "env-var"
import { lstatSync, readlinkSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { isMissingPathError } from "../../utils/fs.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { resolveDataFolder } from "./data-paths.js"

/** The real address of an absolute path. A missing target keeps the address
 *  that its links and existing parents lead to. */
const resolveFolderPath = (path: string): string => {
  try {
    return realpathSync(path)
  } catch (error) {
    if (!isMissingPathError(error)) throw error
  }

  const parentPath = dirname(path)

  if (parentPath === path) return path

  const storedPath = join(resolveFolderPath(parentPath), basename(path))

  // A dangling link still names a target that must be checked.
  try {
    const target = readlinkSync(storedPath)
    // A `..` in the target climbs from where the link before it leads, so the
    // target is passed on as written, never normalized as text.
    const targetPath = isAbsolute(target) ? target : `${dirname(storedPath)}/${target}`
    return resolveFolderPath(targetPath)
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

/** The path and each folder above it, below the vault root. A path outside the
 *  vault stands alone, because the links above the vault are the owner's setup. */
const listPathsBelowVault = (params: { path: string; vaultRoot: string }): string[] => {
  const { path, vaultRoot } = params

  if (!isWithinFolder({ folder: vaultRoot, path })) return [path]
  const segments = relative(vaultRoot, path).split(sep).filter(Boolean)
  return segments.map((_segment, index) => join(vaultRoot, ...segments.slice(0, index + 1)))
}

/** Whether a path in the vault goes through a link that leads into one of the
 *  server's folders, or to a folder that contains one, such as `/`. Only links
 *  are judged, so a data folder kept inside the vault stays an ordinary folder. */
export const leadsToServerFolder = (path: string): boolean => {
  const vaultRoot = resolve(env.get("VAULT_PATH").default("/vault").asString())
  const linkTargets = listPathsBelowVault({ path: resolve(path), vaultRoot })
    .filter(isSymbolicLinkPath)
    .map(resolveFolderPath)

  if (linkTargets.length === 0) return false
  const serverFolders = readServerFolders(vaultRoot)
  return linkTargets.some((linkTarget) => {
    return serverFolders.some((folder) => {
      return (
        isWithinFolder({ folder, path: linkTarget }) ||
        isWithinFolder({ folder: linkTarget, path: folder })
      )
    })
  })
}
