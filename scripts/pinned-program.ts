/**
 * Gets a command-line program this repo pins by version and SHA-256, so every
 * machine and CI run the same build. ShellCheck (scripts/lint-shell.ts) and the
 * Pulumi CLI (scripts/run-pulumi.ts) come from here.
 */

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, isAbsolute, join } from "node:path"

type ReleaseArchive = { url: string; sha256: string }

export type PinnedProgram = {
  /** The name messages use. */
  displayName: string
  /** The program's file name. It also names the cache directory. */
  fileName: string
  version: string
  /** The folder inside each archive that holds the program and the files it needs. */
  archiveFolder: string
  /** The release's archive for each supported `${process.platform}-${process.arch}`. */
  archives: ReadonlyMap<string, ReleaseArchive>
}

type PinnedProgramResult =
  { status: "ready"; programPath: string } | { status: "unavailable"; reason: string }

/**
 * - Unpacks the archive beside its final place and moves the program in last,
 *   so a run interrupted mid-download never leaves a partial install that a
 *   later run takes for a complete one.
 * - A failed command or hash check returns `unavailable`; a filesystem error
 *   in the cache directory throws Node's own error, which names the path.
 */
const downloadProgram = ({
  program,
  archive,
  cacheDirectory,
}: {
  program: PinnedProgram
  archive: ReleaseArchive
  cacheDirectory: string
}): PinnedProgramResult => {
  const archiveName = basename(archive.url)
  mkdirSync(cacheDirectory, { recursive: true })
  const downloadDirectory = mkdtempSync(join(cacheDirectory, "download-"))

  try {
    const archivePath = join(downloadDirectory, archiveName)
    console.error(`Downloading ${program.displayName} ${program.version} into ${cacheDirectory}`)
    const download = spawnSync("curl", ["-fsSL", "--retry", "3", "-o", archivePath, archive.url], {
      stdio: ["ignore", "ignore", "inherit"],
    })

    // spawnSync reports a command it could not start in .error.
    if (download.error) {
      return { status: "unavailable", reason: `could not run curl: ${download.error.message}` }
    }

    if (download.status !== 0) {
      return { status: "unavailable", reason: `could not download ${archive.url}` }
    }

    const archiveSha256 = createHash("sha256").update(readFileSync(archivePath)).digest("hex")

    if (archiveSha256 !== archive.sha256) {
      return {
        status: "unavailable",
        reason: `${archiveName} has SHA-256 ${archiveSha256}, not the pinned ${archive.sha256}`,
      }
    }

    // --no-same-owner: as root, tar would keep the archive's owner, leaving
    // the program writable by that unrelated user.
    const extraction = spawnSync(
      "tar",
      ["-xf", archivePath, "-C", downloadDirectory, "--no-same-owner"],
      { stdio: ["ignore", "ignore", "inherit"] },
    )

    if (extraction.error) {
      return { status: "unavailable", reason: `could not run tar: ${extraction.error.message}` }
    }

    if (extraction.status !== 0) {
      return { status: "unavailable", reason: `could not unpack ${archiveName}` }
    }

    const unpackedFolder = join(downloadDirectory, program.archiveFolder)
    // Pulumi's archive holds its language plugins as files beside the CLI, which
    // looks for them there.
    const supportingFiles = readdirSync(unpackedFolder).filter((fileName) => {
      return fileName !== program.fileName
    })

    for (const fileName of [...supportingFiles, program.fileName]) {
      renameSync(join(unpackedFolder, fileName), join(cacheDirectory, fileName))
    }
    return { status: "ready", programPath: join(cacheDirectory, program.fileName) }
  } finally {
    rmSync(downloadDirectory, { recursive: true, force: true })
  }
}

/**
 * Returns the program from the user's cache directory. The first call on a
 * machine downloads the official release archive there with curl and checks its
 * SHA-256.
 */
export const getPinnedProgram = (program: PinnedProgram): PinnedProgramResult => {
  const platform = `${process.platform}-${process.arch}`
  const archive = program.archives.get(platform)

  if (!archive) {
    return {
      status: "unavailable",
      reason: `no ${program.displayName} build is pinned for ${platform}`,
    }
  }

  // XDG_CACHE_HOME is the standard override, and ~/.cache its documented
  // default. The spec says to ignore a relative value: the callers start the
  // program from other directories, where a relative path would not find it.
  const xdgCacheHome = process.env.XDG_CACHE_HOME
  const cacheRoot =
    xdgCacheHome && isAbsolute(xdgCacheHome) ? xdgCacheHome : join(homedir(), ".cache")
  const cacheDirectory = join(cacheRoot, "vault-cortex", `${program.fileName}-${program.version}`)
  const programPath = join(cacheDirectory, program.fileName)

  if (existsSync(programPath)) return { status: "ready", programPath }
  return downloadProgram({ program, archive, cacheDirectory })
}
