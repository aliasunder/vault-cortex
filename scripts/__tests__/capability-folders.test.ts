import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { ESLint } from "eslint"
import { expect, it, onTestFinished } from "vitest"

const CHECKOUT_ROOT = resolve(import.meta.dirname, "../..")

/** Makes a repo with this checkout's ESLint config and the given folders in
 *  vault-operations/. The config reads those folders when it loads. */
const createLintedRepo = (vaultOperationsFolders: ReadonlyArray<string>): string => {
  const repoRoot = mkdtempSync(join(tmpdir(), "vault-cortex-capability-folders-"))
  onTestFinished(() => rmSync(repoRoot, { recursive: true, force: true }))

  for (const path of [
    "package.json",
    ".gitignore",
    "eslint.config.ts",
    "scripts/capability-folders.ts",
    "scripts/complexity-limit.ts",
  ]) {
    cpSync(join(CHECKOUT_ROOT, path), join(repoRoot, path))
  }
  for (const folder of vaultOperationsFolders) {
    mkdirSync(join(repoRoot, "src/vault-mcp/vault-operations", folder), { recursive: true })
  }
  symlinkSync(join(CHECKOUT_ROOT, "node_modules"), join(repoRoot, "node_modules"))
  return repoRoot
}

it("keeps the subfolders of every capability folder on the disk private, and no others", async () => {
  const repoRoot = createLintedRepo(["moves", "tags", "utils"])
  const eslint = new ESLint({ cwd: repoRoot })
  const serverSource = [
    'import "./vault-operations/moves/move-note.js"',
    'import "./vault-operations/moves/links/rewrite-links.js"',
    'import "./vault-operations/tags/parsing/find-tags.js"',
    'import "./vault-operations/utils/locks/file-write-lock.js"',
  ].join("\n")

  const [result] = await eslint.lintText(`${serverSource}\n`, {
    filePath: join(repoRoot, "src/vault-mcp/server.ts"),
  })

  const advice =
    "import from the folder's root: its operation files, factory and contract files are its public surface (AGENTS.md → Module layering)"
  expect(result?.messages.map(({ line, message }) => ({ line, message }))).toEqual([
    {
      line: 2,
      message: `'./vault-operations/moves/links/rewrite-links.js' import is restricted from being used by a pattern. ${advice}`,
    },
    {
      line: 3,
      message: `'./vault-operations/tags/parsing/find-tags.js' import is restricted from being used by a pattern. ${advice}`,
    },
  ])
  // Loading the ESLint config can be slow on a busy machine
}, 30_000)
