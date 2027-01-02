import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"
import { lintStructure } from "../lint-structure.js"

const BASELINE_PATH = "scripts/structure-baseline.json"

/** The report of a run that finds nothing and has an empty baseline. */
const CLEAN_RESULT = {
  status: 0,
  report:
    "✓ No new structure violations. In the baseline: test-support-placement 0, single-use-helper 0, single-domain-helper 0, complexity-directive 0, loose-vault-operation 0, capability-folder-root 0, capability-folder-factory 0, capability-folder-contract 0",
}

const TEST_SUPPORT_ADVICE =
  "  Rule: Under __tests__/, a file that is not a test sits in helpers/ or fixtures/\n" +
  "  Fix: move it to __tests__/helpers/ (a module a test imports or runs) or __tests__/fixtures/ (data the code under test reads)"

const SINGLE_USE_ADVICE =
  "  Rule: A file in a domain's utils/ has two or more production importers\n" +
  "  Fix: used by one file: move it into that file, or into a named file in a subject folder if it is a step of the main logic; started by URL, so no file imports it: add it to ALLOWED_FILES in scripts/lint-structure.ts with a reason; otherwise imported by nothing: delete it"

const SINGLE_DOMAIN_ADVICE =
  "  Rule: A src/utils/ file has importers in two or more domains\n" +
  "  Fix: used by one domain: move it to that domain's utils/ (or its one file); used only inside src/utils/: move it into the file that uses it; started by URL, or a complete standalone primitive (AGENTS.md → src/utils admission, bar 2): add it to ALLOWED_FILES in scripts/lint-structure.ts with a reason; otherwise imported by nothing: delete it"

const COMPLEXITY_ADVICE =
  "  Rule: No function is over ESLint's complexity limit, whatever comment exempts it\n" +
  "  Fix: split the function; a disable comment does not exempt it"

const LOOSE_FILE_ADVICE =
  "  Rule: vault-operations/ holds folders, not files\n" +
  "  Fix: put it in a capability folder, or in vault-operations/utils/ when two or more files use it and no module's header covers it"

const CAPABILITY_ROOT_ADVICE =
  "  Rule: A capability folder's root holds only tool operations: each file exports the one function it is named for, and a tool or prompt module, a route, a handler or a page imports it\n" +
  "  Fix: an operation: give it a file of its own, named for the one function it exports (restore-version.ts exports restoreVersion); what start-up calls to build the capability: move it to factory/, in a file ending -factory; types, errors and constants other folders depend on: move them to contract/, in a file ending -contract; anything else: move it into a subfolder named for its subject or its kind"

const CAPABILITY_FACTORY_ADVICE =
  "  Rule: A capability folder's factory/ holds its files ending -factory; each exports one create… function, and src/vault-mcp/server.ts imports it\n" +
  "  Fix: what start-up calls to build the capability: give each create… function a file of its own in factory/, ending -factory; a create… function that start-up does not call, and anything else: move it into a subfolder named for its subject or its kind, without that ending"

const CAPABILITY_CONTRACT_ADVICE =
  "  Rule: A capability folder's contract/ holds its files ending -contract; each exports no function, has an importer outside the capability folder and imports nothing from the folder's other subfolders\n" +
  "  Fix: types, errors and constants other folders depend on: put them in contract/, in a file ending -contract, with the types they are made of; a function: a tool operation goes to the folder's root, what start-up calls to factory/, any other into a subfolder named for its subject; an export list, a default export or another statement the check does not read: export each name as a const, a class or a type where it is defined; anything else: move it into a subfolder named for its subject or its kind, without that ending"

const HISTORY_FOLDER = "src/vault-mcp/vault-operations/version-history"

const SERVER_PATH = "src/vault-mcp/server.ts"

/** The server's entry point, with one import: the file at `path`. */
const serverImporting = (path: string): Record<string, string> => {
  const modulePath = path.slice("src/vault-mcp/".length, -".ts".length)
  return { [SERVER_PATH]: `import "./${modulePath}.js"\n` }
}

/** A function of 21 branches, one over the limit, on one line. */
const OVER_LIMIT_FUNCTION = `export const run = (value: number) => ${Array(21).fill("value").join(" || ")}\n`

/** One branch fewer: the longest function ESLint accepts. */
const AT_LIMIT_FUNCTION = `export const run = (value: number) => ${Array(20).fill("value").join(" || ")}\n`

/** Two lines: the comment, then the function it is for. */
const ALLOWED_FUNCTION = `// eslint-disable-next-line complexity\n${OVER_LIMIT_FUNCTION}`

const writeFiles = (repoRoot: string, files: Readonly<Record<string, string>>): void => {
  for (const [path, content] of Object.entries(files)) {
    const fullPath = join(repoRoot, path)
    mkdirSync(dirname(fullPath), { recursive: true })
    writeFileSync(fullPath, content)
  }
}

const createRepo = (files: Readonly<Record<string, string>>): string => {
  const repoRoot = mkdtempSync(join(tmpdir(), "vault-cortex-lint-structure-"))
  onTestFinished(() => rmSync(repoRoot, { recursive: true, force: true }))
  writeFiles(repoRoot, files)
  return repoRoot
}

const lintFiles = (files: Readonly<Record<string, string>>): { status: number; report: string } => {
  return lintStructure({ repoRoot: createRepo(files), args: [] })
}

/** Commits every file of the repo and returns the commit's SHA. */
const commitAll = (repoRoot: string): string => {
  // The commit must not depend on the developer's own git settings or hooks.
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.com",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.com",
  }
  const runGit = (gitArgs: ReadonlyArray<string>): string => {
    return execFileSync("git", gitArgs, { cwd: repoRoot, env, encoding: "utf-8", stdio: "pipe" })
  }
  runGit(["init", "--quiet"])
  runGit(["add", "--all"])
  runGit(["commit", "--quiet", "--message", "fixture"])
  return runGit(["rev-parse", "HEAD"]).trim()
}

describe("test support placement", () => {
  it("reports a support file directly in a __tests__/ folder", () => {
    expect(lintFiles({ "src/vault-mcp/setup/__tests__/fake-api.ts": "" })).toEqual({
      status: 1,
      report:
        "✕ src/vault-mcp/setup/__tests__/fake-api.ts [test-support-placement]\n" +
        "  Found: a test support file among the tests\n" +
        TEST_SUPPORT_ADVICE,
    })
  })

  it("reports a support file beside the tests of a tier folder", () => {
    expect(lintFiles({ "cli/src/__tests__/integration/pty-harness.ts": "" })).toEqual({
      status: 1,
      report:
        "✕ cli/src/__tests__/integration/pty-harness.ts [test-support-placement]\n" +
        "  Found: a test support file among the tests\n" +
        TEST_SUPPORT_ADVICE,
    })
  })

  it("reports a support file whose helpers/ folder lies above __tests__/", () => {
    expect(lintFiles({ "src/vault-mcp/helpers/__tests__/fake-api.ts": "" })).toEqual({
      status: 1,
      report:
        "✕ src/vault-mcp/helpers/__tests__/fake-api.ts [test-support-placement]\n" +
        "  Found: a test support file among the tests\n" +
        TEST_SUPPORT_ADVICE,
    })
  })

  it("accepts tests, and support files in helpers/, fixtures/ and __snapshots__/", () => {
    const result = lintFiles({
      "src/vault-mcp/setup/__tests__/setup-server.test.ts": "",
      "src/vault-mcp/setup/__tests__/helpers/fake-api.ts": "",
      "src/vault-mcp/setup/__tests__/__snapshots__/pages/setup.txt": "",
      "cli/src/__tests__/integration/fixtures/docker": "",
    })
    expect(result).toEqual(CLEAN_RESULT)
  })
})

describe("single-use helpers", () => {
  it("reports a utils/ file with one production importer, whatever tests and their helpers import", () => {
    const result = lintFiles({
      "src/vault-mcp/oauth/utils/public-address.ts": "",
      "src/vault-mcp/oauth/utils/__tests__/public-address.test.ts":
        'import "../public-address.js"\n',
      "src/vault-mcp/oauth/__tests__/helpers/fake-address.ts":
        'import "../../utils/public-address.js"\n',
      "src/vault-mcp/oauth/token-handler.ts": 'import "./utils/public-address.js"\n',
    })
    expect(result).toEqual({
      status: 1,
      report:
        "✕ src/vault-mcp/oauth/utils/public-address.ts [single-use-helper]\n" +
        "  Found: imported by src/vault-mcp/oauth/token-handler.ts\n" +
        SINGLE_USE_ADVICE,
    })
  })

  it.each([
    {
      label: "a static import",
      text: 'import { isPublic } from "../utils/public-address.js"\n',
    },
    {
      label: "a type import",
      text: 'import type { PublicAddress } from "../utils/public-address.js"\n',
    },
    {
      label: "a re-export",
      text: 'export { isPublic } from "../utils/public-address.js"\n',
    },
    {
      label: "a dynamic import inside a function",
      text: 'export const load = () => import("../utils/public-address.js")\n',
    },
    {
      label: "an import inside a type",
      text: 'export type Address = import("../utils/public-address.js").PublicAddress\n',
    },
    {
      label: "an import below a regex literal that holds a backtick",
      text: 'const quote = /[`"]/\nimport { isPublic } from "../utils/public-address.js"\n',
    },
  ])("accepts a utils/ file whose second importer has $label", ({ text }) => {
    const result = lintFiles({
      "src/vault-mcp/oauth/utils/public-address.ts": "",
      "src/vault-mcp/oauth/token-handler.ts": 'import "./utils/public-address.js"\n',
      "src/vault-mcp/oauth/apps/app-address.ts": text,
    })
    expect(result).toEqual(CLEAN_RESULT)
  })

  it("counts a file that imports a utils/ file in two statements as one importer", () => {
    const result = lintFiles({
      "src/vault-mcp/oauth/utils/public-address.ts": "",
      "src/vault-mcp/oauth/token-handler.ts":
        'import { isPublic } from "./utils/public-address.js"\n' +
        'import type { PublicAddress } from "./utils/public-address.js"\n',
    })
    expect(result).toEqual({
      status: 1,
      report:
        "✕ src/vault-mcp/oauth/utils/public-address.ts [single-use-helper]\n" +
        "  Found: imported by src/vault-mcp/oauth/token-handler.ts\n" +
        SINGLE_USE_ADVICE,
    })
  })

  it("reports a utils/ file nothing imports", () => {
    expect(lintFiles({ "src/vault-mcp/oauth/utils/other-worker.ts": "" })).toEqual({
      status: 1,
      report:
        "✕ src/vault-mcp/oauth/utils/other-worker.ts [single-use-helper]\n" +
        "  Found: imported by no production file\n" +
        SINGLE_USE_ADVICE,
    })
  })
})

describe("single-domain helpers", () => {
  it("reports a src/utils/ file whose importers all sit in one domain", () => {
    const result = lintFiles({
      "src/utils/group-by-size.ts": "",
      "src/vault-mcp/search/chunker.ts": 'import "../../utils/group-by-size.js"\n',
      "src/vault-mcp/search/db/rows.ts": 'import "../../../utils/group-by-size.js"\n',
    })
    expect(result).toEqual({
      status: 1,
      report:
        "✕ src/utils/group-by-size.ts [single-domain-helper]\n" +
        "  Found: imported only from src/vault-mcp/search/\n" +
        SINGLE_DOMAIN_ADVICE,
    })
  })

  it("reports a src/utils/ file with one importer once, as a single-domain helper", () => {
    const result = lintFiles({
      "src/utils/group-by-size.ts": "",
      "src/vault-mcp/search/chunker.ts": 'import "../../utils/group-by-size.js"\n',
    })
    expect(result).toEqual({
      status: 1,
      report:
        "✕ src/utils/group-by-size.ts [single-domain-helper]\n" +
        "  Found: imported only from src/vault-mcp/search/\n" +
        SINGLE_DOMAIN_ADVICE,
    })
  })

  it("reports a src/utils/ file nothing imports", () => {
    expect(lintFiles({ "src/utils/other-worker.ts": "" })).toEqual({
      status: 1,
      report:
        "✕ src/utils/other-worker.ts [single-domain-helper]\n" +
        "  Found: imported by no production file\n" +
        SINGLE_DOMAIN_ADVICE,
    })
  })

  it("accepts the worker entry and the standalone primitive on the named list", () => {
    const result = lintFiles({
      "src/utils/glob-filter-worker.ts": "",
      "src/utils/levenshtein-distance.ts": "",
      "src/vault-mcp/search/search-index.ts": 'import "../../utils/levenshtein-distance.js"\n',
    })
    expect(result).toEqual(CLEAN_RESULT)
  })

  it("counts src/functions/ and its subfolders as one domain", () => {
    const result = lintFiles({
      "src/utils/group-by-size.ts": "",
      "src/functions/authorizer.ts": 'import "../utils/group-by-size.js"\n',
      "src/functions/clients/parameter-store.ts": 'import "../../utils/group-by-size.js"\n',
    })
    expect(result).toEqual({
      status: 1,
      report:
        "✕ src/utils/group-by-size.ts [single-domain-helper]\n" +
        "  Found: imported only from src/functions/\n" +
        SINGLE_DOMAIN_ADVICE,
    })
  })

  it("accepts importers in two domains, and counts the wiring files as a domain", () => {
    const result = lintFiles({
      "src/utils/group-by-size.ts": "",
      "src/utils/describe-error.ts": "",
      "src/vault-mcp/search/chunker.ts":
        'import "../../utils/group-by-size.js"\nimport "../../utils/describe-error.js"\n',
      "src/vault-mcp/http/listen.ts": 'import "../../utils/group-by-size.js"\n',
      "src/vault-mcp/server.ts": 'import "../utils/describe-error.js"\n',
    })
    expect(result).toEqual(CLEAN_RESULT)
  })

  it("reports a src/utils/ file that only another src/utils/ file imports", () => {
    const result = lintFiles({
      "src/utils/is-record.ts": "",
      "src/utils/parse-json.ts": 'import "./is-record.js"\n',
      "src/vault-mcp/search/chunker.ts": 'import "../../utils/parse-json.js"\n',
      "src/vault-mcp/http/listen.ts": 'import "../../utils/parse-json.js"\n',
    })
    expect(result).toEqual({
      status: 1,
      report:
        "✕ src/utils/is-record.ts [single-domain-helper]\n" +
        "  Found: imported only from src/utils/\n" +
        SINGLE_DOMAIN_ADVICE,
    })
  })
})

describe("complexity directives", () => {
  it.each([
    { label: "for the next line", comment: "// eslint-disable-next-line complexity" },
    { label: "for the rest of the file", comment: "/* eslint-disable complexity */" },
    { label: "that sets the rule for the file", comment: "/* eslint complexity: off */" },
  ])("reports a function over the limit under a directive $label", ({ comment }) => {
    const text = `${comment}\n${OVER_LIMIT_FUNCTION}`
    expect(lintFiles({ "src/vault-mcp/search/run.ts": text })).toEqual({
      status: 1,
      report:
        "✕ src/vault-mcp/search/run.ts [complexity-directive]\n" +
        "  Found: a function over the complexity limit on line 2\n" +
        COMPLEXITY_ADVICE,
    })
  })

  it("reports a function over the limit in a config file at the repo root", () => {
    expect(lintFiles({ "eslint.config.ts": ALLOWED_FUNCTION })).toEqual({
      status: 1,
      report:
        "✕ eslint.config.ts [complexity-directive]\n" +
        "  Found: a function over the complexity limit on line 2\n" +
        COMPLEXITY_ADVICE,
    })
  })

  it("leaves a function over the limit that no comment exempts to ESLint itself", () => {
    expect(lintFiles({ "src/vault-mcp/search/run.ts": OVER_LIMIT_FUNCTION })).toEqual(CLEAN_RESULT)
  })

  it("accepts a function at the limit, whatever directive it carries", () => {
    const text = `// eslint-disable-next-line complexity\n${AT_LIMIT_FUNCTION}`
    expect(lintFiles({ "scripts/run.ts": text })).toEqual(CLEAN_RESULT)
  })

  const REMARK_LIST_PORT = "src/vault-mcp/obsidian-markdown/remark-ports/list.ts"

  it("accepts the two functions the named list allows in the remark port", () => {
    expect(lintFiles({ [REMARK_LIST_PORT]: ALLOWED_FUNCTION.repeat(2) })).toEqual(CLEAN_RESULT)
  })

  it("reports a function beyond the number the named list allows", () => {
    expect(lintFiles({ [REMARK_LIST_PORT]: ALLOWED_FUNCTION.repeat(3) })).toEqual({
      status: 1,
      report:
        `✕ ${REMARK_LIST_PORT} [complexity-directive]\n` +
        "  Found: a function over the complexity limit on line 2; a function over the complexity limit on line 4; a function over the complexity limit on line 6 (ALLOWED_FILES allows 2)\n" +
        COMPLEXITY_ADVICE,
    })
  })

  it("reports a function in a file the named list allows for another check", () => {
    expect(lintFiles({ "src/utils/glob-filter-worker.ts": ALLOWED_FUNCTION })).toEqual({
      status: 1,
      report:
        "✕ src/utils/glob-filter-worker.ts [complexity-directive]\n" +
        "  Found: a function over the complexity limit on line 2\n" +
        COMPLEXITY_ADVICE,
    })
  })
})

describe("loose files in vault-operations/", () => {
  it("reports a module at the root of vault-operations/", () => {
    expect(lintFiles({ "src/vault-mcp/vault-operations/mover.ts": "" })).toEqual({
      status: 1,
      report:
        "✕ src/vault-mcp/vault-operations/mover.ts [loose-vault-operation]\n" +
        "  Found: a loose file at the root of vault-operations/\n" +
        LOOSE_FILE_ADVICE,
    })
  })

  it("accepts a module in a folder of vault-operations/", () => {
    const result = lintFiles({
      "src/vault-mcp/vault-operations/moves/move-note.ts": "export const moveNote = () => 1\n",
      "src/vault-mcp/mcp-core/tools/vault-crud-tools.ts":
        'import "../../vault-operations/moves/move-note.js"\n',
    })
    expect(result).toEqual(CLEAN_RESULT)
  })
})

describe("capability folder root", () => {
  const RESTORE_VERSION = `${HISTORY_FOLDER}/restore-version.ts`
  const RESTORE_TOOL = {
    "src/vault-mcp/mcp-core/tools/version-tools.ts":
      'import "../../vault-operations/version-history/restore-version.js"\n',
  }

  it.each([
    {
      label: "whose function has another name",
      text: "export const restore = () => 1\n",
      found:
        "exports restore instead of only the const restoreVersion with a function written as its value",
    },
    {
      label: "with a second function",
      text: "export const restoreVersion = () => 1\nexport const readVersion = () => 2\n",
      found:
        "exports restoreVersion, readVersion instead of only the const restoreVersion with a function written as its value",
    },
    {
      label: "with a second function in the same statement",
      text: "export const restoreVersion = () => 1, readVersion = () => 2\n",
      found:
        "exports restoreVersion, readVersion instead of only the const restoreVersion with a function written as its value",
    },
    {
      label: "that exports a value under the operation's name",
      text: "export const restoreVersion = { run: () => 1 }\n",
      found:
        "exports restoreVersion instead of only the const restoreVersion with a function written as its value",
    },
    {
      label: "that re-exports the function of another file",
      text: 'export { restoreVersion } from "./lookup/restore.js"\n',
      found:
        'exports `export { restoreVersion } from "./lookup/restore.js"` instead of only the const restoreVersion with a function written as its value',
    },
    {
      label: "that re-exports all of another file",
      text: 'export * from "./lookup/restore.js"\n',
      found:
        'exports `export * from "./lookup/restore.js"` instead of only the const restoreVersion with a function written as its value',
    },
    {
      label: "with a default export",
      text: "export default () => 1\n",
      found:
        "exports `export default () => 1` instead of only the const restoreVersion with a function written as its value",
    },
    {
      label: "with an unnamed default function",
      text: "export default function () {}\n",
      found:
        "exports `export default function () {}` instead of only the const restoreVersion with a function written as its value",
    },
    {
      label: "with a default function of the operation's name",
      text: "export default function restoreVersion() {}\n",
      found:
        "exports `export default function restoreVersion() {}` instead of only the const restoreVersion with a function written as its value",
    },
    {
      label: "that only declares its function",
      text: "export declare function restoreVersion(): void\n",
      found:
        "exports `export declare function restoreVersion(): void` instead of only the const restoreVersion with a function written as its value",
    },
    {
      label: "that exports a class",
      text: "export class RestoreVersion {}\n",
      found:
        "exports RestoreVersion instead of only the const restoreVersion with a function written as its value",
    },
    {
      label: "that exports a function declaration",
      text: "export function restoreVersion() {}\n",
      found:
        "exports `export function restoreVersion() {}` instead of only the const restoreVersion with a function written as its value",
    },
    {
      label: "with a declaration of several lines, and quotes the first",
      text: "export function restoreVersion() {\n  return 1\n}\n",
      found:
        "exports `export function restoreVersion() {` instead of only the const restoreVersion with a function written as its value",
    },
    {
      label: "with a call's result and a destructured name beside its function",
      text:
        "export const restoreVersion = () => 1\n" +
        "export const restoreLater = wrap(restoreVersion)\n" +
        "export const { run: startRestore } = helpers\n",
      found:
        "exports restoreVersion, restoreLater, { run: startRestore } instead of only the const restoreVersion with a function written as its value",
    },
    {
      label: "with a type and a value in one export list",
      text: "const restoreVersion = () => 1\nexport { type RestoreScope as Scope, restoreVersion }\n",
      found:
        "exports `export { type RestoreScope as Scope, restoreVersion }` instead of only the const restoreVersion with a function written as its value",
    },
    {
      label: "that exports only types",
      text: "export type RestoreResult = { path: string }\n",
      found:
        "exports nothing at runtime instead of only the const restoreVersion with a function written as its value",
    },
  ])("reports a root file $label", ({ text, found }) => {
    expect(lintFiles({ ...RESTORE_TOOL, [RESTORE_VERSION]: text })).toEqual({
      status: 1,
      report:
        `✕ ${RESTORE_VERSION} [capability-folder-root]\n` +
        `  Found: ${found}\n` +
        CAPABILITY_ROOT_ADVICE,
    })
  })

  it("reports a root file with two operations in any capability folder, and accepts the files of its subfolders", () => {
    const result = lintFiles({
      "src/vault-mcp/vault-operations/moves/move-note.ts":
        "export const moveNote = () => 1\nexport const moveFile = () => 2\n",
      "src/vault-mcp/vault-operations/moves/links/rewrite-links.ts":
        "export const findLinks = () => 1\nexport const replaceLinks = () => 2\n",
      "src/vault-mcp/mcp-core/tools/vault-crud-tools.ts":
        'import "../../vault-operations/moves/move-note.js"\n',
    })
    expect(result).toEqual({
      status: 1,
      report:
        "✕ src/vault-mcp/vault-operations/moves/move-note.ts [capability-folder-root]\n" +
        "  Found: exports moveNote, moveFile instead of only the const moveNote with a function written as its value\n" +
        CAPABILITY_ROOT_ADVICE,
    })
  })

  it("accepts a utils/ file with several exports beside a capability folder it reports", () => {
    const importLock = 'import "../utils/file-write-lock.js"\n'
    const result = lintFiles({
      "src/vault-mcp/vault-operations/utils/file-write-lock.ts":
        "export const lockFile = () => 1\nexport const lockFiles = () => 2\nexport const unlock = () => 3\n",
      "src/vault-mcp/vault-operations/moves/move-note.ts": `${importLock}export const moveNote = () => 1\n`,
      "src/vault-mcp/vault-operations/moves/move-file.ts": `${importLock}export const move = () => 1\n`,
      "src/vault-mcp/mcp-core/tools/vault-crud-tools.ts":
        'import "../../vault-operations/moves/move-note.js"\nimport "../../vault-operations/moves/move-file.js"\n',
    })
    expect(result).toEqual({
      status: 1,
      report:
        "✕ src/vault-mcp/vault-operations/moves/move-file.ts [capability-folder-root]\n" +
        "  Found: exports move instead of only the const moveFile with a function written as its value\n" +
        CAPABILITY_ROOT_ADVICE,
    })
  })

  it("accepts an operation file with type exports beside its function", () => {
    const text =
      "type RestoreScope = { path: string }\n" +
      "export type RestoreResult = { path: string }\n" +
      "export type { RestoreScope }\n" +
      "export interface RestoreOptions { path: string }\n" +
      "export { type RestoreScope as Scope }\n" +
      "export {}\n" +
      "export const restoreVersion = async () => 1\n"
    expect(lintFiles({ ...RESTORE_TOOL, [RESTORE_VERSION]: text })).toEqual(CLEAN_RESULT)
  })

  it.each([
    { label: "expression", text: "export const restoreVersion = function () {}\n" },
    {
      label: "behind satisfies",
      text: "export const restoreVersion = (() => 1) satisfies () => number\n",
    },
  ])("accepts an operation file that exports a function $label", ({ text }) => {
    expect(lintFiles({ ...RESTORE_TOOL, [RESTORE_VERSION]: text })).toEqual(CLEAN_RESULT)
  })

  it.each([
    { label: "a tool module", importerPath: "src/vault-mcp/mcp-core/tools/version-tools.ts" },
    {
      label: "a prompt module",
      importerPath: "src/vault-mcp/mcp-core/prompts/daily-review-prompt.ts",
    },
    { label: "a route", importerPath: "src/vault-mcp/uploads/upload-routes.ts" },
    { label: "a handler", importerPath: "src/vault-mcp/oauth/token-handler.ts" },
    { label: "a file of handlers", importerPath: "src/vault-mcp/oauth/token-handlers.ts" },
    { label: "a page", importerPath: "src/vault-mcp/oauth/pages/changes-page.ts" },
  ])("accepts an operation that $label imports", ({ importerPath }) => {
    const specifier = relative(dirname(importerPath), RESTORE_VERSION).replace(/\.ts$/, ".js")
    const result = lintFiles({
      [RESTORE_VERSION]: "export const restoreVersion = () => 1\n",
      [importerPath]: `import { restoreVersion } from "${specifier}"\n`,
    })
    expect(result).toEqual(CLEAN_RESULT)
  })

  it("reports an operation that only the wiring, its own folder and a tool's test import", () => {
    const result = lintFiles({
      [RESTORE_VERSION]: "export const restoreVersion = () => 1\n",
      [`${HISTORY_FOLDER}/recording/recorder.ts`]: 'import "../restore-version.js"\n',
      "src/vault-mcp/server.ts": 'import "./vault-operations/version-history/restore-version.js"\n',
      "src/vault-mcp/mcp-core/tools/__tests__/version-tools.test.ts":
        'import "../../../vault-operations/version-history/restore-version.js"\n',
    })
    expect(result).toEqual({
      status: 1,
      report:
        `✕ ${RESTORE_VERSION} [capability-folder-root]\n` +
        "  Found: imported by no tool or prompt module, route, handler or page\n" +
        CAPABILITY_ROOT_ADVICE,
    })
  })

  it("reports a file with another export and no caller as one violation", () => {
    const helperPath = `${HISTORY_FOLDER}/file-state.ts`
    expect(lintFiles({ [helperPath]: "export const MAX_BYTES = 5\n" })).toEqual({
      status: 1,
      report:
        `✕ ${helperPath} [capability-folder-root]\n` +
        "  Found: exports MAX_BYTES instead of only the const fileState with a function written as its value; imported by no tool or prompt module, route, handler or page\n" +
        CAPABILITY_ROOT_ADVICE,
    })
  })
})

describe("capability folder factory/", () => {
  const FACTORY_PATH = `${HISTORY_FOLDER}/factory/version-history-factory.ts`

  it("accepts a file ending -factory that exports one create… function beside types", () => {
    const text =
      "export type VersionHistory = { path: string }\nexport const createVersionHistory = () => 1\n"
    expect(lintFiles({ ...serverImporting(FACTORY_PATH), [FACTORY_PATH]: text })).toEqual(
      CLEAN_RESULT,
    )
  })

  it("accepts a factory file whose create… function is behind satisfies", () => {
    const text = "export const createVersionHistory = (() => 1) satisfies () => number\n"
    expect(lintFiles({ ...serverImporting(FACTORY_PATH), [FACTORY_PATH]: text })).toEqual(
      CLEAN_RESULT,
    )
  })

  it.each([
    {
      label: "whose function does not start with create",
      text: "export const openVersionHistory = () => 1\n",
      found:
        "exports openVersionHistory instead of only one const create… with a function written as its value",
    },
    {
      label: "with a second function",
      text: "export const createHistory = () => 1\nexport const createDisabledHistory = () => 2\n",
      found:
        "exports createHistory, createDisabledHistory instead of only one const create… with a function written as its value",
    },
    {
      label: "that exports a value under a create… name",
      text: "export const createHistory = { run: () => 1 }\n",
      found:
        "exports createHistory instead of only one const create… with a function written as its value",
    },
    {
      label: "that re-exports the create… function of another file",
      text: 'export { createHistory } from "../db/history.js"\n',
      found:
        'exports `export { createHistory } from "../db/history.js"` instead of only one const create… with a function written as its value',
    },
    {
      label: "that exports only types",
      text: "export type VersionHistory = { path: string }\n",
      found:
        "exports nothing at runtime instead of only one const create… with a function written as its value",
    },
  ])("reports a factory file $label", ({ text, found }) => {
    expect(lintFiles({ ...serverImporting(FACTORY_PATH), [FACTORY_PATH]: text })).toEqual({
      status: 1,
      report:
        `✕ ${FACTORY_PATH} [capability-folder-factory]\n` +
        `  Found: ${found}\n` +
        CAPABILITY_FACTORY_ADVICE,
    })
  })

  it.each([
    { label: "with another name", path: `${HISTORY_FOLDER}/factory/version-history.ts` },
    { label: "named factory.ts", path: `${HISTORY_FOLDER}/factory/factory.ts` },
    { label: "in a folder inside it", path: `${HISTORY_FOLDER}/factory/db/open-history.ts` },
  ])("reports a file in factory/ without the ending: one $label", ({ path }) => {
    const result = lintFiles({
      ...serverImporting(path),
      [path]: "export const createVersionHistory = () => 1\n",
    })
    expect(result).toEqual({
      status: 1,
      report:
        `✕ ${path} [capability-folder-factory]\n` +
        "  Found: in factory/, without the ending -factory\n" +
        CAPABILITY_FACTORY_ADVICE,
    })
  })

  it.each([
    { label: "that no file imports", importers: {} },
    {
      label: "that only its own capability folder imports",
      importers: {
        [`${HISTORY_FOLDER}/recording/recorder.ts`]:
          'import "../factory/version-history-factory.js"\n',
      },
    },
    {
      label: "that only a tool module and a test of the server import",
      importers: {
        "src/vault-mcp/mcp-core/tools/version-tools.ts":
          'import "../../vault-operations/version-history/factory/version-history-factory.js"\n',
        "src/vault-mcp/__tests__/server.test.ts":
          'import "../vault-operations/version-history/factory/version-history-factory.js"\n',
      },
    },
  ])("reports a factory file $label, because start-up does not import it", ({ importers }) => {
    const result = lintFiles({
      ...importers,
      [FACTORY_PATH]: "export const createVersionHistory = () => 1\n",
    })
    expect(result).toEqual({
      status: 1,
      report:
        `✕ ${FACTORY_PATH} [capability-folder-factory]\n` +
        `  Found: not imported by ${SERVER_PATH}, which starts the server\n` +
        CAPABILITY_FACTORY_ADVICE,
    })
  })

  it.each([
    { label: "at the root", path: `${HISTORY_FOLDER}/version-history-factory.ts` },
    { label: "in another subfolder", path: `${HISTORY_FOLDER}/db/version-history-factory.ts` },
  ])("reports a file ending -factory $label, and no other check does", ({ path }) => {
    expect(lintFiles({ [path]: "export const createVersionHistory = () => 1\n" })).toEqual({
      status: 1,
      report:
        `✕ ${path} [capability-folder-factory]\n` +
        "  Found: ends -factory, outside the capability folder's factory/\n" +
        CAPABILITY_FACTORY_ADVICE,
    })
  })

  it("leaves a file ending -factory outside the capability folders, and tests, alone", () => {
    const result = lintFiles({
      "src/vault-mcp/mcp-core/mcp-server-factory.ts": "export const first = 1\n",
      [`${HISTORY_FOLDER}/factory/__tests__/version-history-factory.test.ts`]: "",
      [`${HISTORY_FOLDER}/__tests__/helpers/recorder-factory.ts`]: "export const first = 1\n",
    })
    expect(result).toEqual(CLEAN_RESULT)
  })
})

describe("capability folder contract/", () => {
  const CONTRACT_PATH = `${HISTORY_FOLDER}/contract/change-recorder-contract.ts`
  const OUTSIDE_IMPORTER = {
    "src/vault-mcp/vault-operations/moves/links/rewrite-links.ts":
      'import type { ChangeRecorder } from "../../version-history/contract/change-recorder-contract.js"\n',
  }

  it("accepts a contract that another capability folder imports and that imports from outside its own", () => {
    const result = lintFiles({
      ...OUTSIDE_IMPORTER,
      [CONTRACT_PATH]:
        'import "../../moves/links/rewrite-links.js"\nimport "./version-history-contract.js"\nexport const MAX_BYTES = 5\n',
      [`${HISTORY_FOLDER}/contract/version-history-contract.ts`]: "",
      "src/vault-mcp/server.ts":
        'import "./vault-operations/version-history/contract/version-history-contract.js"\n',
    })
    expect(result).toEqual(CLEAN_RESULT)
  })

  it("accepts a contract that imports an operation at the root of its capability folder", () => {
    const result = lintFiles({
      ...OUTSIDE_IMPORTER,
      [CONTRACT_PATH]: 'import type { RestoreResult } from "../restore-version.js"\n',
      [`${HISTORY_FOLDER}/restore-version.ts`]: "export const restoreVersion = () => 1\n",
      "src/vault-mcp/mcp-core/tools/version-tools.ts":
        'import "../../vault-operations/version-history/restore-version.js"\n',
    })
    expect(result).toEqual(CLEAN_RESULT)
  })

  it("accepts a contract whose only importer sits in a capability folder that starts with the same name", () => {
    const result = lintFiles({
      [CONTRACT_PATH]: "",
      [`${HISTORY_FOLDER}-export/files/write-export.ts`]:
        'import "../../version-history/contract/change-recorder-contract.js"\n',
    })
    expect(result).toEqual(CLEAN_RESULT)
  })

  it("reports a contract that only its own capability folder and tests import", () => {
    const result = lintFiles({
      [CONTRACT_PATH]: "",
      [`${HISTORY_FOLDER}/recording/recorder.ts`]:
        'import "../contract/change-recorder-contract.js"\n',
      "src/vault-mcp/__tests__/server.test.ts":
        'import "../vault-operations/version-history/contract/change-recorder-contract.js"\n',
    })
    expect(result).toEqual({
      status: 1,
      report:
        `✕ ${CONTRACT_PATH} [capability-folder-contract]\n` +
        "  Found: imported by no production file outside the capability folder\n" +
        CAPABILITY_CONTRACT_ADVICE,
    })
  })

  it("reports a contract that imports files of the folder's other subfolders, types included", () => {
    const result = lintFiles({
      ...OUTSIDE_IMPORTER,
      [CONTRACT_PATH]:
        'import type { Operation } from "../db/versions-store.js"\nimport { createHistory } from "../factory/history-factory.js"\n',
      [`${HISTORY_FOLDER}/db/versions-store.ts`]: "",
      [`${HISTORY_FOLDER}/factory/history-factory.ts`]: "export const createHistory = () => 1\n",
      ...serverImporting(`${HISTORY_FOLDER}/factory/history-factory.ts`),
    })
    expect(result).toEqual({
      status: 1,
      report:
        `✕ ${CONTRACT_PATH} [capability-folder-contract]\n` +
        `  Found: imports ${HISTORY_FOLDER}/db/versions-store.ts, ${HISTORY_FOLDER}/factory/history-factory.ts\n` +
        CAPABILITY_CONTRACT_ADVICE,
    })
  })

  it("accepts a contract that exports a class, objects with a method and a constant", () => {
    const result = lintFiles({
      ...OUTSIDE_IMPORTER,
      [CONTRACT_PATH]:
        "export class EarlierTextNotKeptError extends Error {}\n" +
        "export const unrecordedChanges = { recordChange: () => 1 }\n" +
        "export const refusedChanges = { recordChange: () => 1 } satisfies object\n" +
        "export const MAX_BYTES = 5\n",
    })
    expect(result).toEqual(CLEAN_RESULT)
  })

  it("reports a contract that exports functions, and leaves out its constant", () => {
    const result = lintFiles({
      ...OUTSIDE_IMPORTER,
      [CONTRACT_PATH]:
        "export const createRecorder = () => 1\n" +
        "export const MAX_BYTES = 5\n" +
        "export function restoreVersion() {}\n",
    })
    expect(result).toEqual({
      status: 1,
      report:
        `✕ ${CONTRACT_PATH} [capability-folder-contract]\n` +
        "  Found: exports createRecorder, `export function restoreVersion() {}`: a contract exports only types, classes and consts with no function written as their value\n" +
        CAPABILITY_CONTRACT_ADVICE,
    })
  })

  it("reports a function in a contract behind satisfies, as or parentheses", () => {
    const result = lintFiles({
      ...OUTSIDE_IMPORTER,
      [CONTRACT_PATH]:
        "export const createRecorder = (() => 1) satisfies () => number\n" +
        "export const restoreVersion = (function () {} as () => void)\n",
    })
    expect(result).toEqual({
      status: 1,
      report:
        `✕ ${CONTRACT_PATH} [capability-folder-contract]\n` +
        "  Found: exports createRecorder, restoreVersion: a contract exports only types, classes and consts with no function written as their value\n" +
        CAPABILITY_CONTRACT_ADVICE,
    })
  })

  it.each([
    {
      label: "an export list",
      text:
        "const createRecorder = () => 1\n" +
        "const openHistory = () => 2\n" +
        "export const MAX_BYTES = 5\n" +
        "export { createRecorder, openHistory as createHistory }\n",
      reportedNames: "`export { createRecorder, openHistory as createHistory }`",
    },
    {
      label: "a re-export",
      text: 'export { restoreVersion } from "../lookup/restore.js"\n',
      reportedNames: '`export { restoreVersion } from "../lookup/restore.js"`',
    },
    {
      label: "a star re-export",
      text: 'export * from "../lookup/restore.js"\n',
      reportedNames: '`export * from "../lookup/restore.js"`',
    },
    {
      label: "a star re-export with a name",
      text: 'export * as lookup from "../lookup/restore.js"\n',
      reportedNames: '`export * as lookup from "../lookup/restore.js"`',
    },
    {
      label: "an export import",
      text: "export import restoreVersion = lookup.restoreVersion\n",
      reportedNames: "`export import restoreVersion = lookup.restoreVersion`",
    },
    {
      label: "a default export",
      text: "export default () => 1\n",
      reportedNames: "`export default () => 1`",
    },
    {
      label: "a default function declaration",
      text: "export default function () {}\n",
      reportedNames: "`export default function () {}`",
    },
    {
      label: "a default class with a name",
      text: "export default class EarlierTextNotKeptError extends Error {}\n",
      reportedNames: "`export default class EarlierTextNotKeptError extends Error {}`",
    },
    {
      label: "a let",
      text: "export let maxBytes = 5\n",
      reportedNames: "`export let maxBytes = 5`",
    },
    {
      label: "a var",
      text: "export var maxBytes = 5\n",
      reportedNames: "`export var maxBytes = 5`",
    },
    {
      label: "an enum",
      text: "export enum ChangeKind { Edited }\n",
      reportedNames: "`export enum ChangeKind { Edited }`",
    },
    {
      label: "a namespace",
      text: "export namespace lookup { export const run = () => 1 }\n",
      reportedNames: "`export namespace lookup { export const run = () => 1 }`",
    },
  ])("reports a contract that exports through $label", ({ text, reportedNames }) => {
    expect(lintFiles({ ...OUTSIDE_IMPORTER, [CONTRACT_PATH]: text })).toEqual({
      status: 1,
      report:
        `✕ ${CONTRACT_PATH} [capability-folder-contract]\n` +
        `  Found: exports ${reportedNames}: a contract exports only types, classes and consts with no function written as their value\n` +
        CAPABILITY_CONTRACT_ADVICE,
    })
  })

  it("reads a function that is not written at its export as a value, which is the check's limit", () => {
    const result = lintFiles({
      ...OUTSIDE_IMPORTER,
      [CONTRACT_PATH]:
        "const run = () => 1\n" +
        "const helpers = { run }\n" +
        "export const startAlias = run\n" +
        "export const startMember = helpers.run\n" +
        "export const startCall = wrap(() => 1)\n" +
        "export const startBound = run.bind(null)\n" +
        "export const { run: startDestructured } = helpers\n",
    })
    expect(result).toEqual(CLEAN_RESULT)
  })

  it("accepts a type exported through a list and a type-only re-export", () => {
    const result = lintFiles({
      ...OUTSIDE_IMPORTER,
      [CONTRACT_PATH]:
        "type ChangeRecorder = { recordChange: () => void }\n" +
        "export type { ChangeRecorder }\n" +
        'export type { RestoreResult } from "../restore-version.js"\n',
      [`${HISTORY_FOLDER}/restore-version.ts`]: "export const restoreVersion = () => 1\n",
      "src/vault-mcp/mcp-core/tools/version-tools.ts":
        'import "../../vault-operations/version-history/restore-version.js"\n',
    })
    expect(result).toEqual(CLEAN_RESULT)
  })

  it("reports a file in contract/ without the ending", () => {
    const path = `${HISTORY_FOLDER}/contract/change-recorder.ts`
    const result = lintFiles({
      [path]: "",
      "src/vault-mcp/server.ts":
        'import "./vault-operations/version-history/contract/change-recorder.js"\n',
    })
    expect(result).toEqual({
      status: 1,
      report:
        `✕ ${path} [capability-folder-contract]\n` +
        "  Found: in contract/, without the ending -contract\n" +
        CAPABILITY_CONTRACT_ADVICE,
    })
  })

  it.each([
    { label: "at the root", path: `${HISTORY_FOLDER}/change-recorder-contract.ts` },
    { label: "in another subfolder", path: `${HISTORY_FOLDER}/db/change-recorder-contract.ts` },
  ])("reports a file ending -contract $label, and no other check does", ({ path }) => {
    expect(lintFiles({ [path]: "" })).toEqual({
      status: 1,
      report:
        `✕ ${path} [capability-folder-contract]\n` +
        "  Found: ends -contract, outside the capability folder's contract/\n" +
        CAPABILITY_CONTRACT_ADVICE,
    })
  })
})

describe("baseline", () => {
  const LOOSE_MOVER = "src/vault-mcp/vault-operations/mover.ts"
  const LOOSE_PATCHER = "src/vault-mcp/vault-operations/vault-patcher.ts"
  const MOVER_BASELINE = JSON.stringify({ "loose-vault-operation": { [LOOSE_MOVER]: 1 } })
  const TWO_FILE_BASELINE = JSON.stringify({
    "loose-vault-operation": { [LOOSE_MOVER]: 1, [LOOSE_PATCHER]: 1 },
  })

  /** The report of a run that finds only the one loose file its baseline lists. */
  const ONE_LOOSE_FILE_RESULT = {
    status: 0,
    report:
      "✓ No new structure violations. In the baseline: test-support-placement 0, single-use-helper 0, single-domain-helper 0, complexity-directive 0, loose-vault-operation 1, capability-folder-root 0, capability-folder-factory 0, capability-folder-contract 0",
  }

  it("accepts a violation it lists and reports the one it does not", () => {
    const files = { [LOOSE_MOVER]: "", [BASELINE_PATH]: MOVER_BASELINE }
    expect(lintFiles(files)).toEqual(ONE_LOOSE_FILE_RESULT)
    expect(lintFiles({ ...files, [LOOSE_PATCHER]: "" })).toEqual({
      status: 1,
      report:
        `✕ ${LOOSE_PATCHER} [loose-vault-operation]\n` +
        "  Found: a loose file at the root of vault-operations/\n" +
        LOOSE_FILE_ADVICE,
    })
  })

  it("reports a second function over the complexity limit in a file it lists with one", () => {
    const result = lintFiles({
      "scripts/run.ts": ALLOWED_FUNCTION.repeat(2),
      [BASELINE_PATH]: JSON.stringify({ "complexity-directive": { "scripts/run.ts": 1 } }),
    })
    expect(result).toEqual({
      status: 1,
      report:
        "✕ scripts/run.ts [complexity-directive]\n" +
        "  Found: a function over the complexity limit on line 2; a function over the complexity limit on line 4 (the baseline allows 1)\n" +
        COMPLEXITY_ADVICE,
    })
  })

  it("reports an entry whose violation is gone", () => {
    const result = lintFiles({ [LOOSE_MOVER]: "", [BASELINE_PATH]: TWO_FILE_BASELINE })
    expect(result).toEqual({
      status: 1,
      report:
        `✕ ${LOOSE_PATCHER} [loose-vault-operation]\n` +
        "  Found: fewer violations than scripts/structure-baseline.json lists\n" +
        "  Fixed: remove it with npm run lint:structure -- --update-baseline",
    })
  })

  it("reports an entry that allows more violations than its file still has", () => {
    const result = lintFiles({
      "scripts/run.ts": ALLOWED_FUNCTION,
      [BASELINE_PATH]: JSON.stringify({ "complexity-directive": { "scripts/run.ts": 2 } }),
    })
    expect(result).toEqual({
      status: 1,
      report:
        "✕ scripts/run.ts [complexity-directive]\n" +
        "  Found: fewer violations than scripts/structure-baseline.json lists\n" +
        "  Fixed: remove it with npm run lint:structure -- --update-baseline",
    })
  })

  it("is written in a fixed order by --update-baseline, and the same run then passes", () => {
    const repoRoot = createRepo({
      [BASELINE_PATH]: "{}",
      [LOOSE_PATCHER]: "",
      [LOOSE_MOVER]: "",
      "scripts/run.ts": ALLOWED_FUNCTION.repeat(2),
    })
    const { status } = lintStructure({ repoRoot, args: ["--update-baseline"] })

    expect(status).toBe(0)
    expect(readFileSync(join(repoRoot, BASELINE_PATH), "utf-8")).toBe(`{
  "test-support-placement": {},
  "single-use-helper": {},
  "single-domain-helper": {},
  "complexity-directive": {
    "scripts/run.ts": 2
  },
  "loose-vault-operation": {
    "${LOOSE_MOVER}": 1,
    "${LOOSE_PATCHER}": 1
  },
  "capability-folder-root": {},
  "capability-folder-factory": {},
  "capability-folder-contract": {}
}
`)
  })

  it("stays as it is when --update-baseline would list more violations of a check", () => {
    const repoRoot = createRepo({
      [LOOSE_MOVER]: "",
      [LOOSE_PATCHER]: "",
      [BASELINE_PATH]: MOVER_BASELINE,
    })

    expect(lintStructure({ repoRoot, args: ["--update-baseline"] })).toEqual({
      status: 1,
      report:
        `✕ ${LOOSE_PATCHER} [loose-vault-operation]\n` +
        "  Found: a loose file at the root of vault-operations/\n" +
        `${LOOSE_FILE_ADVICE}\n\n` +
        "✕ scripts/structure-baseline.json [loose-vault-operation]\n" +
        "  Found: violations to list: 2, already listed: 1; the baseline was not changed\n" +
        "  Fix: the baseline may only shrink; fix the file or add it to ALLOWED_FILES in scripts/lint-structure.ts with a reason",
    })
    expect(readFileSync(join(repoRoot, BASELINE_PATH), "utf-8")).toBe(MOVER_BASELINE)
  })

  it("stays as it is when --update-baseline finds one check grown and another shrunk as much", () => {
    const listedBaseline = JSON.stringify({
      "complexity-directive": {},
      "loose-vault-operation": { [LOOSE_MOVER]: 1 },
    })
    const repoRoot = createRepo({
      "scripts/run.ts": ALLOWED_FUNCTION,
      [BASELINE_PATH]: listedBaseline,
    })

    expect(lintStructure({ repoRoot, args: ["--update-baseline"] })).toEqual({
      status: 1,
      report:
        "✕ scripts/run.ts [complexity-directive]\n" +
        "  Found: a function over the complexity limit on line 2\n" +
        `${COMPLEXITY_ADVICE}\n\n` +
        "✕ scripts/structure-baseline.json [complexity-directive]\n" +
        "  Found: violations to list: 1, already listed: 0; the baseline was not changed\n" +
        "  Fix: the baseline may only shrink; fix the file or add it to ALLOWED_FILES in scripts/lint-structure.ts with a reason",
    })
    expect(readFileSync(join(repoRoot, BASELINE_PATH), "utf-8")).toBe(listedBaseline)
  })

  it.each([
    {
      label: "after a listed file was fixed",
      files: { [LOOSE_MOVER]: "", [BASELINE_PATH]: TWO_FILE_BASELINE },
      listedFile: LOOSE_MOVER,
    },
    {
      label: "after a listed file moved",
      files: { [LOOSE_PATCHER]: "", [BASELINE_PATH]: MOVER_BASELINE },
      listedFile: LOOSE_PATCHER,
    },
    {
      label: "when no baseline exists yet",
      files: { [LOOSE_MOVER]: "", "scripts/run.ts": "" },
      listedFile: LOOSE_MOVER,
    },
  ])("is written by --update-baseline $label", ({ files, listedFile }) => {
    const repoRoot = createRepo(files)

    expect(lintStructure({ repoRoot, args: ["--update-baseline"] })).toEqual(ONE_LOOSE_FILE_RESULT)
    expect(JSON.parse(readFileSync(join(repoRoot, BASELINE_PATH), "utf-8"))).toEqual({
      "test-support-placement": {},
      "single-use-helper": {},
      "single-domain-helper": {},
      "complexity-directive": {},
      "loose-vault-operation": { [listedFile]: 1 },
      "capability-folder-root": {},
      "capability-folder-factory": {},
      "capability-folder-contract": {},
    })
  })

  it.each([
    { label: "the plain check", args: [] },
    { label: "--update-baseline", args: ["--update-baseline"] },
  ])("stops $label when a merge conflict left markers in it", ({ args }) => {
    const conflictedBaseline = `<<<<<<< HEAD\n${MOVER_BASELINE}\n=======\n${TWO_FILE_BASELINE}\n>>>>>>> main\n`
    const repoRoot = createRepo({ [LOOSE_MOVER]: "", [BASELINE_PATH]: conflictedBaseline })

    expect(lintStructure({ repoRoot, args })).toEqual({
      status: 1,
      report:
        "✕ scripts/structure-baseline.json\n" +
        "  Found: the file is not valid JSON; an unresolved merge conflict is the usual cause\n" +
        "  Fix: take the base branch's copy with git checkout <base branch> -- scripts/structure-baseline.json, run npm run lint:structure -- --update-baseline, then stage the file with git add",
    })
    expect(readFileSync(join(repoRoot, BASELINE_PATH), "utf-8")).toBe(conflictedBaseline)
  })

  it("throws the schema's error, not the merge conflict advice, when its JSON has a wrong count", () => {
    const wrongBaseline = JSON.stringify({ "loose-vault-operation": { [LOOSE_MOVER]: 0 } })
    const repoRoot = createRepo({ [LOOSE_MOVER]: "", [BASELINE_PATH]: wrongBaseline })

    expect(() => lintStructure({ repoRoot, args: ["--update-baseline"] })).toThrow(
      expect.objectContaining({
        name: "ZodError",
        issues: [
          {
            origin: "number",
            code: "too_small",
            minimum: 0,
            inclusive: false,
            path: ["loose-vault-operation", LOOSE_MOVER],
            message: "Too small: expected number to be >0",
          },
        ],
      }),
    )
    expect(readFileSync(join(repoRoot, BASELINE_PATH), "utf-8")).toBe(wrongBaseline)
  })

  it("fails --compare-with when it lists more violations of a check than at the ref", () => {
    const repoRoot = createRepo({ [LOOSE_MOVER]: "", [BASELINE_PATH]: MOVER_BASELINE })
    const gitRef = commitAll(repoRoot)
    writeFiles(repoRoot, { [LOOSE_PATCHER]: "", [BASELINE_PATH]: TWO_FILE_BASELINE })

    expect(lintStructure({ repoRoot, args: [] }).status).toBe(0)
    expect(lintStructure({ repoRoot, args: ["--compare-with", gitRef] })).toEqual({
      status: 1,
      report:
        "✕ scripts/structure-baseline.json [loose-vault-operation]\n" +
        `  Found: violations listed: 2 now, 1 at ${gitRef}\n` +
        "  Fix: the baseline may only shrink; fix the file or add it to ALLOWED_FILES in scripts/lint-structure.ts with a reason",
    })
  })

  it("fails --compare-with on an --update-baseline run when it already listed more than at the ref", () => {
    const repoRoot = createRepo({ [LOOSE_MOVER]: "", [BASELINE_PATH]: MOVER_BASELINE })
    const gitRef = commitAll(repoRoot)
    writeFiles(repoRoot, { [LOOSE_PATCHER]: "", [BASELINE_PATH]: TWO_FILE_BASELINE })
    const args = ["--update-baseline", "--compare-with", gitRef]

    expect(lintStructure({ repoRoot, args })).toEqual({
      status: 1,
      report:
        "✕ scripts/structure-baseline.json [loose-vault-operation]\n" +
        `  Found: violations listed: 2 now, 1 at ${gitRef}\n` +
        "  Fix: the baseline may only shrink; fix the file or add it to ALLOWED_FILES in scripts/lint-structure.ts with a reason",
    })
  })

  it("fails --compare-with when one check grows while another shrinks as much", () => {
    const repoRoot = createRepo({
      [LOOSE_MOVER]: "",
      [BASELINE_PATH]: JSON.stringify({
        "complexity-directive": {},
        "loose-vault-operation": { [LOOSE_MOVER]: 1 },
      }),
    })
    const gitRef = commitAll(repoRoot)
    rmSync(join(repoRoot, LOOSE_MOVER))
    // Edited by hand, because --update-baseline refuses to write a grown baseline
    writeFiles(repoRoot, {
      "scripts/run.ts": ALLOWED_FUNCTION,
      [BASELINE_PATH]: JSON.stringify({
        "complexity-directive": { "scripts/run.ts": 1 },
        "loose-vault-operation": {},
      }),
    })

    expect(lintStructure({ repoRoot, args: ["--compare-with", gitRef] })).toEqual({
      status: 1,
      report:
        "✕ scripts/structure-baseline.json [complexity-directive]\n" +
        `  Found: violations listed: 1 now, 0 at ${gitRef}\n` +
        "  Fix: the baseline may only shrink; fix the file or add it to ALLOWED_FILES in scripts/lint-structure.ts with a reason",
    })
  })

  it("passes --compare-with when only a check the ref's baseline does not name has violations", () => {
    const repoRoot = createRepo({ [LOOSE_MOVER]: "", [BASELINE_PATH]: MOVER_BASELINE })
    const gitRef = commitAll(repoRoot)
    writeFiles(repoRoot, { "scripts/run.ts": ALLOWED_FUNCTION })
    const args = ["--update-baseline", "--compare-with", gitRef]

    expect(lintStructure({ repoRoot, args })).toEqual({
      status: 0,
      report:
        "✓ No new structure violations. In the baseline: test-support-placement 0, single-use-helper 0, single-domain-helper 0, complexity-directive 1, loose-vault-operation 1, capability-folder-root 0, capability-folder-factory 0, capability-folder-contract 0",
    })
  })

  it("passes --compare-with after a listed file moved with its violations", () => {
    const repoRoot = createRepo({
      "src/vault-mcp/search/search-index.ts": ALLOWED_FUNCTION.repeat(2),
      [BASELINE_PATH]: JSON.stringify({
        "complexity-directive": { "src/vault-mcp/search/search-index.ts": 2 },
      }),
    })
    const gitRef = commitAll(repoRoot)
    rmSync(join(repoRoot, "src/vault-mcp/search/search-index.ts"))
    writeFiles(repoRoot, { "src/vault-mcp/search/db/search-index.ts": ALLOWED_FUNCTION.repeat(2) })

    // The move still needs a baseline edit, which the comparison then accepts.
    expect(lintStructure({ repoRoot, args: ["--compare-with", gitRef] }).status).toBe(1)
    const args = ["--update-baseline", "--compare-with", gitRef]
    expect(lintStructure({ repoRoot, args })).toEqual({
      status: 0,
      report:
        "✓ No new structure violations. In the baseline: test-support-placement 0, single-use-helper 0, single-domain-helper 0, complexity-directive 2, loose-vault-operation 0, capability-folder-root 0, capability-folder-factory 0, capability-folder-contract 0",
    })
  })

  it("passes --compare-with when it lists less than it did at the ref", () => {
    const repoRoot = createRepo({
      [LOOSE_MOVER]: "",
      [LOOSE_PATCHER]: "",
      [BASELINE_PATH]: TWO_FILE_BASELINE,
    })
    const gitRef = commitAll(repoRoot)
    rmSync(join(repoRoot, LOOSE_PATCHER))
    writeFiles(repoRoot, { [BASELINE_PATH]: MOVER_BASELINE })

    expect(lintStructure({ repoRoot, args: ["--compare-with", gitRef] })).toEqual(
      ONE_LOOSE_FILE_RESULT,
    )
  })

  it("passes --compare-with when the ref has no baseline", () => {
    const repoRoot = createRepo({ [LOOSE_MOVER]: "" })
    const gitRef = commitAll(repoRoot)
    writeFiles(repoRoot, { [BASELINE_PATH]: MOVER_BASELINE })

    expect(lintStructure({ repoRoot, args: ["--compare-with", gitRef] })).toEqual(
      ONE_LOOSE_FILE_RESULT,
    )
  })

  it.each([
    { label: "git cannot resolve", gitRef: "origin/main" },
    { label: "that is empty", gitRef: "" },
  ])("throws git's error for a --compare-with ref $label", ({ gitRef }) => {
    const repoRoot = createRepo({ [LOOSE_MOVER]: "", [BASELINE_PATH]: MOVER_BASELINE })
    commitAll(repoRoot)

    // Node adds the process's status and output to this error, so only its
    // message can be compared whole
    expect(() => lintStructure({ repoRoot, args: ["--compare-with", gitRef] })).toThrow(
      expect.objectContaining({
        message: `Command failed: git ls-tree --name-only ${gitRef} -- scripts/structure-baseline.json\nfatal: Not a valid object name ${gitRef}\n`,
      }),
    )
  })

  it("keeps the entry of a file ESLint cannot parse, and throws the parse error", () => {
    const baselineJson = JSON.stringify({ "complexity-directive": { "scripts/run.ts": 1 } })
    const repoRoot = createRepo({
      "scripts/run.ts": `${ALLOWED_FUNCTION}const half = ;\n`,
      [BASELINE_PATH]: baselineJson,
    })

    expect(() => lintStructure({ repoRoot, args: ["--update-baseline"] })).toThrow(
      new Error("scripts/run.ts:3: Parsing error: Expression expected."),
    )
    expect(readFileSync(join(repoRoot, BASELINE_PATH), "utf-8")).toBe(baselineJson)
  })
})

it("refuses a file argument, because every run reads the whole tree", () => {
  const args = ["src/vault-mcp/server.ts"]
  expect(() => lintStructure({ repoRoot: createRepo({}), args })).toThrow(
    expect.objectContaining({
      code: "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL",
      message:
        "Unexpected argument 'src/vault-mcp/server.ts'. This command does not take positional arguments",
    }),
  )
})

it("runs nothing when another module imports it", () => {
  const importScript = 'await import("./scripts/lint-structure.ts"); console.log("imported")'
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", importScript],
    { cwd: resolve(import.meta.dirname, "../.."), encoding: "utf-8" },
  )

  expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: "imported\n", stderr: "" })
  // A process start that loads TypeScript can be slow on a busy machine
}, 30_000)

it("prints its report and exits with its status when it runs as a script", () => {
  const checkoutRoot = resolve(import.meta.dirname, "../..")
  const readScript = (name: string): string => {
    return readFileSync(join(checkoutRoot, "scripts", name), "utf-8")
  }
  const repoRoot = createRepo({
    "package.json": '{ "type": "module" }',
    "scripts/lint-structure.ts": readScript("lint-structure.ts"),
    "scripts/complexity-limit.ts": readScript("complexity-limit.ts"),
    "scripts/capability-folders.ts": readScript("capability-folders.ts"),
  })
  symlinkSync(join(checkoutRoot, "node_modules"), join(repoRoot, "node_modules"))
  const runScript = (): { status: number | null; stdout: string; stderr: string } => {
    const tsxCli = join(checkoutRoot, "node_modules/tsx/dist/cli.mjs")
    const scriptPath = join(repoRoot, "scripts/lint-structure.ts")
    const { status, stdout, stderr } = spawnSync(process.execPath, [tsxCli, scriptPath], {
      encoding: "utf-8",
    })
    return { status, stdout, stderr }
  }

  expect(runScript()).toEqual({ status: 0, stdout: `${CLEAN_RESULT.report}\n`, stderr: "" })

  writeFiles(repoRoot, { "src/vault-mcp/vault-operations/mover.ts": "" })

  expect(runScript()).toEqual({
    status: 1,
    stdout:
      "✕ src/vault-mcp/vault-operations/mover.ts [loose-vault-operation]\n" +
      "  Found: a loose file at the root of vault-operations/\n" +
      `${LOOSE_FILE_ADVICE}\n`,
    stderr: "",
  })
  // Two process starts that load TypeScript can be slow on a busy machine
}, 30_000)
