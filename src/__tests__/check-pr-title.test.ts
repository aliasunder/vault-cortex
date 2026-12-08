import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { describe, expect, it, onTestFinished } from "vitest"

/**
 * Behavioral spec for the pull request title check
 * (.github/scripts/check-pr-title.sh): which titles it passes and what it tells
 * the author of one it fails. The real script runs under `bash` with the real
 * release-notes generator, in a fresh empty repository per test.
 */

const SCRIPT_PATH = resolve(import.meta.dirname, "../../.github/scripts/check-pr-title.sh")

const runnerPath = (): string => {
  const path = process.env.PATH

  if (!path) throw new Error("the pull request title tests need a PATH")
  return path
}

type CheckRun = { status: number | null; stdout: string; stderr: string }

/** Runs the check with no git identity configured, as on a CI runner. */
const checkTitle = (title: string): CheckRun => {
  // realpath: macOS's tmpdir is a symlink.
  const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "check-pr-title-")))
  onTestFinished(() => rmSync(tempDir, { recursive: true, force: true }))
  const env = {
    PATH: runnerPath(),
    HOME: tempDir,
    GIT_CONFIG_NOSYSTEM: "1",
    // Stops git guessing an identity from the machine's user and host names.
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "user.useConfigOnly",
    GIT_CONFIG_VALUE_0: "true",
  }
  execFileSync("git", ["init", "--quiet", tempDir], { env, stdio: "pipe" })

  const result = spawnSync("bash", [SCRIPT_PATH, title], { cwd: tempDir, env, encoding: "utf8" })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

/** The types the failure message offers, in its order. */
const OFFERED_TYPES = [
  "feat",
  "fix",
  "perf",
  "refactor",
  "docs",
  "ci",
  "build",
  "test",
  "eval",
  "chore",
]

const failureFor = (title: string): CheckRun => ({
  status: 1,
  stdout:
    `::error title=Pull request title::"${title}" has no type the release notes know. ` +
    "Start it with `type: ` or `type(scope): `, where type is " +
    `${OFFERED_TYPES.slice(0, -1).join(", ")} or ${OFFERED_TYPES.at(-1)}. ` +
    "CONTRIBUTING.md (Pull Request Process) says when to use each.\n",
  stderr: "",
})

const PASSED: CheckRun = { status: 0, stdout: "", stderr: "" }

describe("check-pr-title.sh", () => {
  it.each([
    { label: "a type", title: "feat: file moves" },
    { label: "a type and a scope", title: "fix(search): empty queries" },
    { label: "a breaking mark", title: "feat(cli)!: Node 22.12 floor" },
    { label: "a scope the notes leave out", title: "chore(deps-dev): bump vitest" },
  ])("passes a title with $label", ({ title }) => {
    expect(checkTitle(title)).toEqual(PASSED)
  })

  it.each([
    { label: "a tool name in place of the type", title: "vault_move_file: moves for files" },
    { label: "no type", title: "Moves for files" },
    { label: "an unknown type", title: "infra: larger server" },
    { label: "a capitalized type", title: "Feat: file moves" },
    { label: "no space after the colon", title: "feat:file moves" },
    { label: "shell syntax in place of the type", title: '$(exit 3) `exit 4` "; exit 5' },
  ])("fails a title with $label and names the accepted types", ({ title }) => {
    expect(checkTitle(title)).toEqual(failureFor(title))
  })

  it.each(OFFERED_TYPES)("passes the type %s, which its failure message offers", (type) => {
    expect(checkTitle(`${type}: a change`)).toEqual(PASSED)
  })
})
