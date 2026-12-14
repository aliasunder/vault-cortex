/**
 * Runs ShellCheck over the repo's shell scripts.
 * - With no arguments (`npm run lint:shell`, CI) it checks every script below.
 * - With file arguments (lint-staged passes every staged file) it checks only
 *   the ones that are shell scripts, so a commit that changes none never
 *   needs ShellCheck.
 * - It runs the ShellCheck release pinned below, so local runs and CI use
 *   the same version.
 */

import { spawnSync } from "node:child_process"
import { globSync } from "node:fs"
import { matchesGlob, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { getPinnedProgram, type PinnedProgram } from "./pinned-program.js"

/** Every shell script in the repo, relative to its root. A new script
 *  outside these paths is added here. */
const SHELL_SCRIPT_GLOBS = [
  ".claude/hooks/*.sh",
  ".github/scripts/*.sh",
  // The s6 init scripts, plus the two they run: print-derived-env
  // (init-derive-env) and check-sync-vault (init-setup-vault)
  "rootfs/etc/s6-overlay/scripts/*",
  "rootfs/etc/s6-overlay/s6-rc.d/*/run",
  "rootfs/etc/s6-overlay/s6-rc.d/*/finish",
  "rootfs/usr/local/bin/get-sync-token",
  // Stub of the obsidian-headless `ob` CLI for the remote-boot tests
  "src/__tests__/docker/fixtures/ob",
  // Stub `docker` CLI for the CLI PTY tests
  "cli/src/__tests__/integration/fixtures/docker",
]

const SHELLCHECK_VERSION = "0.11.0"

const shellcheckArchiveUrl = (platform: string): string => {
  return `https://github.com/koalaman/shellcheck/releases/download/v${SHELLCHECK_VERSION}/shellcheck-v${SHELLCHECK_VERSION}.${platform}.tar.xz`
}

/** A version bump replaces every hash, computed from the new release's files. */
const SHELLCHECK: PinnedProgram = {
  displayName: "ShellCheck",
  fileName: "shellcheck",
  version: SHELLCHECK_VERSION,
  archiveFolder: `shellcheck-v${SHELLCHECK_VERSION}`,
  archives: new Map([
    [
      "darwin-arm64",
      {
        url: shellcheckArchiveUrl("darwin.aarch64"),
        sha256: "56affdd8de5527894dca6dc3d7e0a99a873b0f004d7aabc30ae407d3f48b0a79",
      },
    ],
    [
      "darwin-x64",
      {
        url: shellcheckArchiveUrl("darwin.x86_64"),
        sha256: "3c89db4edcab7cf1c27bff178882e0f6f27f7afdf54e859fa041fca10febe4c6",
      },
    ],
    [
      "linux-arm64",
      {
        url: shellcheckArchiveUrl("linux.aarch64"),
        sha256: "12b331c1d2db6b9eb13cfca64306b1b157a86eb69db83023e261eaa7e7c14588",
      },
    ],
    [
      "linux-x64",
      {
        url: shellcheckArchiveUrl("linux.x86_64"),
        sha256: "8c3be12b05d5c177a04c29e3c78ce89ac86f1595681cab149b65b97c4e227198",
      },
    ],
  ]),
}

const repoRoot = fileURLToPath(new URL("..", import.meta.url))

const isShellScript = (repoRelativePath: string): boolean => {
  return SHELL_SCRIPT_GLOBS.some((shellScriptGlob) =>
    matchesGlob(repoRelativePath, shellScriptGlob),
  )
}

/** Returns repo-relative paths. A requested path may be absolute, as
 *  lint-staged passes them, or relative to the current directory. */
const listShellScripts = (requestedPaths: readonly string[]): string[] => {
  if (requestedPaths.length === 0) {
    return globSync(SHELL_SCRIPT_GLOBS, { cwd: repoRoot }).toSorted()
  }

  const repoRelativePaths = requestedPaths.map((requestedPath) => {
    return relative(repoRoot, resolve(requestedPath))
  })
  // A path no glob matches is skipped: lint-staged passes every staged file,
  // and a new script is checked only once SHELL_SCRIPT_GLOBS lists it.
  return repoRelativePaths.filter(isShellScript)
}

/** Returns the process exit status: ShellCheck's own, or 1 when it can't run. */
const lintShellScripts = (requestedPaths: readonly string[]): number => {
  const shellScripts = listShellScripts(requestedPaths)

  if (shellScripts.length === 0) return 0

  const shellcheck = getPinnedProgram(SHELLCHECK)

  if (shellcheck.status === "unavailable") {
    console.error(`✕ Could not get ShellCheck: ${shellcheck.reason}`)
    return 1
  }

  // The paths are repo-relative, so ShellCheck runs from the repo root.
  const result = spawnSync(shellcheck.programPath, shellScripts, {
    cwd: repoRoot,
    stdio: "inherit",
  })

  // spawnSync reports a command it could not start in result.error.
  if (result.error) {
    console.error(`✕ Could not start ${shellcheck.programPath}: ${result.error.message}`)
    return 1
  }

  // status is null when a signal ended ShellCheck; report that as a failure.
  return result.status ?? 1
}

process.exitCode = lintShellScripts(process.argv.slice(2))
