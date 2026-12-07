/** Stubs for the identity and listing reads stored-path.ts makes, so a test
 *  can stand in for a mount that opens one entry under two spellings. Each
 *  stub lasts until the test ends. A test file using them must mock
 *  node:fs/promises with `{ spy: true }`, so the stubbed functions are the
 *  ones production imports. */
import { lstat, readdir } from "node:fs/promises"
import type { PathLike } from "node:fs"
import { onTestFinished, vi } from "vitest"

const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")

/** Makes lstat of each alias path report the entry at its target path, as a
 *  mount that matches the alias to the target would. Every other lstat is
 *  real, and nothing at the alias path exists for any other call. */
export const stubLstatAliases = (aliasTargets: ReadonlyMap<string, string>): void => {
  vi.mocked(lstat).mockImplementation(async (path, options) => {
    const targetPath = aliasTargets.get(String(path)) ?? path
    return actualFs.lstat(targetPath, options)
  })
  onTestFinished(() => vi.mocked(lstat).mockRestore())
}

/** Makes every bigint lstat report inode 0, as some network and Windows
 *  mounts do for every entry. Alias paths report their target's entry, as in
 *  stubLstatAliases. */
export const stubZeroInodes = (aliasTargets: ReadonlyMap<string, string> = new Map()): void => {
  vi.mocked(lstat).mockImplementation(async (path, options) => {
    const targetPath = aliasTargets.get(String(path)) ?? path

    if (!options?.bigint) return actualFs.lstat(targetPath, options)

    const stats = await actualFs.lstat(targetPath, { bigint: true })
    stats.ino = 0n
    return stats
  })
  onTestFinished(() => vi.mocked(lstat).mockRestore())
}

/** Makes a plain readdir of `folderPath` return `listedNames` in that order;
 *  every other readdir is real. A test sets the order a scan meets names in,
 *  which a real listing leaves to the filesystem. */
export const stubFolderListing = (params: {
  folderPath: string
  listedNames: readonly string[]
}): void => {
  const listFolder = async (
    path: PathLike,
    options?: Parameters<typeof actualFs.readdir>[1],
  ): Promise<unknown> => {
    if (!options) {
      return String(path) === params.folderPath ? [...params.listedNames] : actualFs.readdir(path)
    }
    return actualFs.readdir(path, options)
  }

  // vi.mocked types a stub by readdir's last overload, which returns Dirents,
  // while the walk calls the overload that returns names, so no stub of the
  // names overload type-checks without an assertion.
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- see the comment above
  vi.mocked(readdir).mockImplementation(listFolder as typeof readdir)
  onTestFinished(() => vi.mocked(readdir).mockRestore())
}
