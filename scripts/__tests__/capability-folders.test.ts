import { cpSync, globSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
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

const PRIVATE_SUBFOLDER_ADVICE =
  "import a tool operation from the capability folder's root, a type, error or constant from its contract/, and what start-up builds from its factory/; its other subfolders are private, for types too (AGENTS.md → Module layering)"

const lintSource = async (params: {
  repoRoot: string
  path: string
  lines: ReadonlyArray<string>
}): Promise<Array<{ line: number; message: string }>> => {
  const { repoRoot, path, lines } = params
  const eslint = new ESLint({ cwd: repoRoot })
  const results = await eslint.lintText(`${lines.join("\n")}\n`, { filePath: join(repoRoot, path) })
  return results.flatMap(({ messages }) => messages.map(({ line, message }) => ({ line, message })))
}

it("keeps every capability folder's subfolders private, except contract/ and factory/, and no other folder's", async () => {
  const problems = await lintSource({
    repoRoot: createLintedRepo(["moves", "tags", "utils"]),
    path: "src/vault-mcp/server.ts",
    lines: [
      'import "./vault-operations/moves/move-note.js"',
      'import "./vault-operations/moves/contract/move-contract.js"',
      'import "./vault-operations/moves/factory/mover-factory.js"',
      'import "./vault-operations/moves/links/rewrite-links.js"',
      'import "./vault-operations/tags/parsing/find-tags.js"',
      'import "./vault-operations/utils/locks/file-write-lock.js"',
    ],
  })

  expect(problems).toEqual([
    {
      line: 4,
      message: `'./vault-operations/moves/links/rewrite-links.js' import is restricted from being used by a pattern. ${PRIVATE_SUBFOLDER_ADVICE}`,
    },
    {
      line: 5,
      message: `'./vault-operations/tags/parsing/find-tags.js' import is restricted from being used by a pattern. ${PRIVATE_SUBFOLDER_ADVICE}`,
    },
  ])
  // Loading the ESLint config can be slow on a busy machine
}, 30_000)

it.each([
  { label: "the wiring", path: "src/vault-mcp/server.ts", toVaultOperations: "./vault-operations" },
  {
    label: "another capability folder",
    path: "src/vault-mcp/vault-operations/tags/rename-tag.ts",
    toVaultOperations: "..",
  },
  {
    label: "a tool module",
    path: "src/vault-mcp/mcp-core/tools/vault-crud-tools.ts",
    toVaultOperations: "../../vault-operations",
  },
  {
    label: "a layer that may import types of vault-operations/",
    path: "src/vault-mcp/search/search-index.ts",
    toVaultOperations: "../vault-operations",
  },
  {
    label: "a utils/ helper",
    path: "src/vault-mcp/http/utils/page-html.ts",
    toVaultOperations: "../../vault-operations",
  },
  {
    label: "a script",
    path: "scripts/tool-surface-capture.ts",
    toVaultOperations: "../src/vault-mcp/vault-operations",
  },
])(
  "refuses $label a type from a private subfolder, and allows one from contract/",
  async ({ path, toVaultOperations }) => {
    const problems = await lintSource({
      repoRoot: createLintedRepo(["moves", "tags"]),
      path,
      lines: [
        `export type { Move } from "${toVaultOperations}/moves/contract/move-contract.js"`,
        `export type { MoveRow } from "${toVaultOperations}/moves/db/moves-store.js"`,
      ],
    })

    expect(problems).toEqual([
      {
        line: 2,
        message: `'${toVaultOperations}/moves/db/moves-store.js' import is restricted from being used by a pattern. ${PRIVATE_SUBFOLDER_ADVICE}`,
      },
    ])
  },
  30_000,
)

// A later config block that sets no-restricted-imports for some files replaces the
// rule's options there, and lint then reports nothing
it("refuses a type from a private subfolder in every production file of src/ and scripts/", async () => {
  const repoRoot = createLintedRepo(["moves"])
  const eslint = new ESLint({ cwd: repoRoot })
  const productionPaths = globSync(["src/**/*.ts", "scripts/**/*.ts"], {
    cwd: CHECKOUT_ROOT,
    exclude: ["**/__tests__/**", "**/*.test.ts"],
  })
  const specifier = "./moves/db/moves-store.js"
  const refusal = `'${specifier}' import is restricted from being used by a pattern. ${PRIVATE_SUBFOLDER_ADVICE}`

  const pathsWithoutRefusal: string[] = []
  for (const path of productionPaths) {
    const results = await eslint.lintText(`export type { MoveRow } from "${specifier}"\n`, {
      filePath: join(repoRoot, path),
    })
    const messages = results.flatMap((result) => result.messages.map(({ message }) => message))

    if (!messages.includes(refusal)) pathsWithoutRefusal.push(path)
  }

  // An empty list of files would pass the check below
  expect(productionPaths).toContain("src/vault-mcp/server.ts")
  expect(productionPaths).toContain("scripts/tool-surface-capture.ts")
  expect(pathsWithoutRefusal).toEqual([])
}, 30_000)
