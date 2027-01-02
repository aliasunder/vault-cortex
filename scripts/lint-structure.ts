/**
 * Checks what ESLint cannot see: where files sit, who imports them, and which
 * comments turn off its complexity rule. The rules are in AGENTS.md → Module
 * layering, Code style and Test conventions; import direction stays in
 * eslint.config.ts.
 * - `npm run lint:structure` fails on a violation scripts/structure-baseline.json
 *   does not list, and on a listed one that no longer occurs.
 * - `--update-baseline` rewrites that file from the files as they are now.
 * - `--compare-with <git ref>` also fails when the baseline lists more
 *   violations of a check than it does at that ref. It compares totals, not
 *   files, so a listed file can move. CI compares with the commit a pull
 *   request merges into.
 * - File arguments (lint-staged passes every staged file) are ignored: one
 *   file's change can move the importer count of any other, so every run reads
 *   the whole tree.
 */

import { execFileSync } from "node:child_process"
import { existsSync, globSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join, matchesGlob, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import ts from "typescript"
import { z } from "zod"
import { isMainModule } from "./is-main-module.js"

type CheckName =
  | "test-support-placement"
  | "single-use-helper"
  | "single-domain-helper"
  | "complexity-directive"
  | "loose-vault-operation"
  | "capability-folder-root"

/** Only the complexity check can report a file more than once, so only its
 *  entries say how many violations they allow. */
type AllowedFile = Readonly<{ path: string; reason: string }> &
  (
    | Readonly<{ check: "complexity-directive"; directiveCount: number }>
    | Readonly<{ check: Exclude<CheckName, "complexity-directive"> }>
  )

const STANDALONE_PRIMITIVE =
  "a complete standalone primitive (AGENTS.md → src/utils admission, bar 2)"

/** The named list: files that stay as they are although a check would report
 *  them. An entry exempts its file from the one check it names. */
const ALLOWED_FILES: ReadonlyArray<AllowedFile> = [
  {
    path: "src/utils/glob-filter-worker.ts",
    check: "single-use-helper",
    reason: "a worker entry: glob-filter.ts starts it by URL, so nothing imports it",
  },
  {
    path: "src/utils/levenshtein-distance.ts",
    check: "single-use-helper",
    reason: STANDALONE_PRIMITIVE,
  },
  {
    path: "src/utils/levenshtein-distance.ts",
    check: "single-domain-helper",
    reason: STANDALONE_PRIMITIVE,
  },
  {
    path: "src/vault-mcp/obsidian-markdown/remark-ports/list.ts",
    check: "complexity-directive",
    directiveCount: 2,
    reason:
      "a port of remark-parse whose two long functions match the original; splitting them loses that match",
  },
]

const VAULT_OPERATIONS_FOLDER = "src/vault-mcp/vault-operations"

/**
 * The folders whose root holds one file per operation. `contractFiles` names
 * the other root files: the folder's factory and what other folders import.
 * eslint.config.ts lists the same folders, to keep their subfolders private.
 */
const CAPABILITY_FOLDERS: ReadonlyArray<{
  folder: string
  contractFiles: ReadonlyArray<string>
}> = [
  {
    folder: `${VAULT_OPERATIONS_FOLDER}/version-history`,
    contractFiles: [
      "version-history.ts",
      "disabled-version-history.ts",
      "change-recorder.ts",
      "file-state.ts",
    ],
  },
]

const SCANNED_GLOBS = ["src/**/*", "cli/src/**/*", "scripts/**/*", "*.config.ts"]

const BASELINE_PATH = "scripts/structure-baseline.json"

/** Matches the extension an import is written with; the source file ends in .ts. */
const IMPORT_EXTENSION = /\.js$/

type SourceTree = Readonly<{
  /** Every scanned file, relative to the repo root and sorted. */
  paths: ReadonlyArray<string>
  /** The text of each scanned `.ts` file. */
  textByPath: ReadonlyMap<string, string>
  /** The production files that import each module, for its values or its types. */
  importersByPath: ReadonlyMap<string, ReadonlyArray<string>>
}>

type Violation = Readonly<{ path: string; found: string }>

type StructureCheck = Readonly<{
  name: CheckName
  rule: string
  fix: string
  findViolations: (tree: SourceTree) => ReadonlyArray<Violation>
}>

const isProductionFile = (path: string): boolean => {
  return (
    path.startsWith("src/") &&
    path.endsWith(".ts") &&
    !path.endsWith(".test.ts") &&
    !path.includes("/__tests__/")
  )
}

const listImporters = (tree: SourceTree, path: string): ReadonlyArray<string> => {
  return tree.importersByPath.get(path) ?? []
}

/** The folders under __tests__/ that may hold something other than tests. */
const TEST_SUPPORT_FOLDERS = ["helpers", "fixtures", "__snapshots__"]

const isMisplacedTestSupport = (path: string): boolean => {
  const folders = dirname(path).split("/")
  const testsFolderIndex = folders.indexOf("__tests__")

  if (testsFolderIndex === -1 || path.endsWith(".test.ts")) return false
  const foldersUnderTests = folders.slice(testsFolderIndex + 1)
  return !foldersUnderTests.some((folder) => TEST_SUPPORT_FOLDERS.includes(folder))
}

const findMisplacedTestSupport = (tree: SourceTree): Violation[] => {
  return tree.paths
    .filter(isMisplacedTestSupport)
    .map((path) => ({ path, found: "a test support file among the tests" }))
}

const isUtilsModule = (path: string): boolean => {
  const isInUtilsFolder =
    matchesGlob(path, "src/utils/**") || matchesGlob(path, "src/vault-mcp/**/utils/**")
  return isInUtilsFolder && isProductionFile(path)
}

const findSingleUseHelpers = (tree: SourceTree): Violation[] => {
  return (
    tree.paths
      // No importer counts too: a file started by URL goes on the named list.
      .filter((path) => isUtilsModule(path) && listImporters(tree, path).length < 2)
      .map((path) => {
        const [onlyImporter] = listImporters(tree, path)
        return { path, found: `imported by ${onlyImporter ?? "no production file"}` }
      })
  )
}

/** The folder whose files count as one domain: `src/vault-mcp/search`,
 *  `src/functions`, or the folder of a loose wiring file (`src/vault-mcp`, `src`). */
const findDomain = (path: string): string => {
  const folders = dirname(path).split("/")
  // A domain inside src/vault-mcp/ lies one folder deeper than src/functions/.
  const domainDepth = folders[1] === "vault-mcp" ? 3 : 2
  return folders.slice(0, domainDepth).join("/")
}

const findSingleDomainHelpers = (tree: SourceTree): Violation[] => {
  return tree.paths
    .filter((path) => matchesGlob(path, "src/utils/**") && isProductionFile(path))
    .flatMap((path) => {
      const [domain, ...otherDomains] = new Set(listImporters(tree, path).map(findDomain))

      // A helper that only other src/utils/ files import belongs to no domain.
      if (!domain || domain === "src/utils" || otherDomains.length > 0) return []
      return [{ path, found: `imported only from ${domain}/` }]
    })
}

/** Matches an ESLint disable comment without its `-- reason`. The form that
 *  lasts to the end of the file has no `scope`, and one that names no rule has
 *  no `rules`. */
const DISABLE_DIRECTIVE = /^eslint-disable(?<scope>-next-line|-line)?(?:\s+(?<rules>.+))?$/s

/** Matches an ESLint comment that sets the complexity rule for the whole file,
 *  such as `eslint complexity: off`, alone or among other rules. */
const COMPLEXITY_SETTING = /^eslint\s(?:.*[\s,"'])?complexity["']?\s*:/s

/** Matches ESLint's separator between a directive and the reason for it. */
const DIRECTIVE_REASON_SEPARATOR = /\s-{2,}\s/

const isComplexityDirective = (comment: string): boolean => {
  const isBlockComment = comment.startsWith("/*")
  const commentText = comment.slice(2, isBlockComment ? -2 : undefined)
  const [rawDirectiveText = ""] = commentText.split(DIRECTIVE_REASON_SEPARATOR, 1)
  const directiveText = rawDirectiveText.trim()

  // ESLint reads a rule's setting only from a block comment.
  if (isBlockComment && COMPLEXITY_SETTING.test(directiveText)) return true

  const directive = DISABLE_DIRECTIVE.exec(directiveText)

  if (!directive) return false

  const { scope, rules } = directive.groups ?? {}

  // ESLint reads the whole-file form only from a block comment.
  if (!scope && !isBlockComment) return false
  // A directive that names no rule turns off every rule.
  if (!rules) return true
  return rules
    .split(",")
    .map((rule) => rule.trim())
    .includes("complexity")
}

const parseSource = (path: string, text: string): ts.SourceFile => {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
}

/** Every real comment in the file, never comment-like text inside a string. */
const listComments = (sourceFile: ts.SourceFile): ts.CommentRange[] => {
  const listCommentsIn = (node: ts.Node): ts.CommentRange[] => {
    const children = node.getChildren(sourceFile)

    if (children.length > 0) return children.flatMap(listCommentsIn)

    // Only whitespace and comments stand between two tokens. TypeScript lists
    // the ones on the previous token's line apart from the ones below it.
    const tokenStart = node.getFullStart()
    return [
      ...(ts.getTrailingCommentRanges(sourceFile.text, tokenStart) ?? []),
      ...(ts.getLeadingCommentRanges(sourceFile.text, tokenStart) ?? []),
    ]
  }
  const comments = listCommentsIn(sourceFile)
  // Both lists hold the same comments at the start of the file.
  return [...new Map(comments.map((comment) => [comment.pos, comment])).values()]
}

const findComplexityDirectives = (tree: SourceTree): Violation[] => {
  return [...tree.textByPath].flatMap(([path, text]) => {
    if (!text.includes("eslint")) return []

    const sourceFile = parseSource(path, text)
    return listComments(sourceFile)
      .filter((comment) => isComplexityDirective(text.slice(comment.pos, comment.end)))
      .map((comment) => {
        const { line } = sourceFile.getLineAndCharacterOfPosition(comment.pos)
        return { path, found: `a complexity directive on line ${line + 1}` }
      })
  })
}

const findLooseVaultOperations = (tree: SourceTree): Violation[] => {
  return tree.paths
    .filter((path) => dirname(path) === VAULT_OPERATIONS_FOLDER && isProductionFile(path))
    .map((path) => ({ path, found: "a loose file at the root of vault-operations/" }))
}

type RuntimeExport = Readonly<{ name: string; isFunction: boolean }>

const isExported = (statement: ts.Statement): boolean => {
  if (!ts.canHaveModifiers(statement)) return false
  const modifiers = ts.getModifiers(statement) ?? []
  return modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
}

/** What one statement exports at runtime, which leaves out types. A name in an
 *  export list never counts as a function, because the list does not define it. */
const listStatementExports = (statement: ts.Statement): RuntimeExport[] => {
  if (ts.isExportAssignment(statement)) return [{ name: "default", isFunction: false }]

  if (ts.isExportDeclaration(statement)) {
    if (statement.isTypeOnly) return []

    const { exportClause } = statement

    if (!exportClause || !ts.isNamedExports(exportClause)) return [{ name: "*", isFunction: false }]
    return exportClause.elements
      .filter((element) => !element.isTypeOnly)
      .map((element) => ({ name: element.name.text, isFunction: false }))
  }

  if (!isExported(statement)) return []
  if (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) return []

  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.map(({ name, initializer }) => {
      const isFunction =
        initializer !== undefined &&
        (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
      return { name: name.getText(), isFunction }
    })
  }

  if (ts.isFunctionDeclaration(statement)) {
    return [{ name: statement.name?.text ?? "default", isFunction: true }]
  }
  // A class, an enum or a namespace.
  return [{ name: "a class, enum or namespace", isFunction: false }]
}

/** `restore-version.ts` → `restoreVersion`. */
const toOperationName = (path: string): string => {
  const [firstWord, ...otherWords] = basename(path, ".ts").split("-")
  const capitalizedWords = otherWords.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
  return [firstWord, ...capitalizedWords].join("")
}

const findMisplacedCapabilityRootFiles = (tree: SourceTree): Violation[] => {
  return CAPABILITY_FOLDERS.flatMap(({ folder, contractFiles }) => {
    const rootFiles = [...tree.textByPath].filter(([path]) => {
      return dirname(path) === folder && isProductionFile(path)
    })
    return rootFiles.flatMap(([path, text]) => {
      if (contractFiles.includes(basename(path))) return []

      const runtimeExports = parseSource(path, text).statements.flatMap(listStatementExports)
      const [operation] = runtimeExports
      const operationName = toOperationName(path)
      const isOperationFile =
        runtimeExports.length === 1 && operation?.isFunction && operation.name === operationName

      if (isOperationFile) return []

      const exportedNames = runtimeExports.map((runtimeExport) => runtimeExport.name).join(", ")
      return [
        {
          path,
          found: `exports ${exportedNames || "nothing at runtime"}, not the one function ${operationName}`,
        },
      ]
    })
  })
}

const STRUCTURE_CHECKS: ReadonlyArray<StructureCheck> = [
  {
    name: "test-support-placement",
    rule: "Under __tests__/, a file that is not a test sits in helpers/ or fixtures/",
    fix: "move it to __tests__/helpers/ (a module a test imports or runs) or __tests__/fixtures/ (data the code under test reads)",
    findViolations: findMisplacedTestSupport,
  },
  {
    name: "single-use-helper",
    rule: "A utils/ file has two or more production importers",
    fix: "used by one file: move it into that file, or into a named file in a subject folder if it is a step of the main logic",
    findViolations: findSingleUseHelpers,
  },
  {
    name: "single-domain-helper",
    rule: "A src/utils/ file has importers in two or more domains",
    fix: "used by one domain: move it to that domain's utils/ (or its one file)",
    findViolations: findSingleDomainHelpers,
  },
  {
    name: "complexity-directive",
    rule: "No function turns off ESLint's complexity rule",
    fix: "split the function; never add a disable",
    findViolations: findComplexityDirectives,
  },
  {
    name: "loose-vault-operation",
    rule: "vault-operations/ holds folders, not files",
    fix: "put it in a capability folder",
    findViolations: findLooseVaultOperations,
  },
  {
    name: "capability-folder-root",
    rule: "A capability folder's root holds operation files and the contract files scripts/lint-structure.ts names",
    fix: "name the file for the one function it exports (restore-version.ts exports restoreVersion), or move it into a subfolder named for its subject",
    findViolations: findMisplacedCapabilityRootFiles,
  },
]

/** The module a node imports: an import, an `export … from`, `import("./x.js")`
 *  in code, or `import("./x.js").Name` in a type. */
const findImportSpecifier = (node: ts.Node): ts.Node | undefined => {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier

  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    return node.arguments[0]
  }

  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    return node.argument.literal
  }
  return undefined
}

/** Walks the syntax tree, because TypeScript's faster `preProcessFile` misses
 *  an import that follows a regex literal holding a backtick. */
const listImportSpecifiers = (sourceFile: ts.SourceFile): string[] => {
  const specifiers: string[] = []
  const collectSpecifiersFrom = (node: ts.Node): void => {
    const specifier = findImportSpecifier(node)

    if (specifier && ts.isStringLiteralLike(specifier)) specifiers.push(specifier.text)
    ts.forEachChild(node, collectSpecifiersFrom)
  }
  collectSpecifiersFrom(sourceFile)
  return specifiers
}

/** The modules of the tree that `text`, the source of `importerPath`, imports. */
const listImportedPaths = ({
  importerPath,
  text,
  textByPath,
}: {
  importerPath: string
  text: string
  textByPath: ReadonlyMap<string, string>
}): string[] => {
  return listImportSpecifiers(parseSource(importerPath, text))
    .filter((specifier) => specifier.startsWith("."))
    .map((specifier) => join(dirname(importerPath), specifier).replace(IMPORT_EXTENSION, ".ts"))
    .filter((importedPath) => textByPath.has(importedPath))
}

const readSourceTree = (repoRoot: string): SourceTree => {
  const paths = globSync(SCANNED_GLOBS, { cwd: repoRoot, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(repoRoot, join(entry.parentPath, entry.name)))
    .toSorted()
  const textByPath = new Map(
    paths
      .filter((path) => path.endsWith(".ts"))
      .map((path) => [path, readFileSync(join(repoRoot, path), "utf-8")]),
  )

  const imports = [...textByPath]
    .filter(([path]) => isProductionFile(path))
    .flatMap(([importerPath, text]) => {
      const importedPaths = new Set(listImportedPaths({ importerPath, text, textByPath }))
      return [...importedPaths].map((importedPath) => ({ importerPath, importedPath }))
    })
  const importsByImportedPath = Map.groupBy(imports, ({ importedPath }) => importedPath)
  const importersByPath = new Map(
    [...importsByImportedPath].map(([importedPath, importsOfPath]) => [
      importedPath,
      importsOfPath.map(({ importerPath }) => importerPath),
    ]),
  )
  return { paths, textByPath, importersByPath }
}

/** Violations per check name, then per file: a file can hold more than one
 *  complexity directive, and adding another to it has to fail. */
const violationCountsSchema = z.record(
  z.string(),
  z.record(z.string(), z.number().int().positive()),
)

type ViolationCounts = z.infer<typeof violationCountsSchema>

const parseBaseline = (json: string): ViolationCounts => {
  return violationCountsSchema.parse(JSON.parse(json))
}

/** A missing file allows nothing, so every violation then fails. */
const readBaseline = (repoRoot: string): ViolationCounts => {
  const baselinePath = join(repoRoot, BASELINE_PATH)
  return existsSync(baselinePath) ? parseBaseline(readFileSync(baselinePath, "utf-8")) : {}
}

/** Returns null when the ref has no baseline. A ref git cannot resolve throws
 *  git's own error, so a run that cannot compare never passes. */
const readBaselineAtRef = ({
  repoRoot,
  gitRef,
}: {
  repoRoot: string
  gitRef: string
}): ViolationCounts | null => {
  const runGit = (gitArgs: ReadonlyArray<string>): string => {
    return execFileSync("git", gitArgs, { cwd: repoRoot, encoding: "utf-8" })
  }

  if (!runGit(["ls-tree", "--name-only", gitRef, "--", BASELINE_PATH])) return null
  return parseBaseline(runGit(["show", `${gitRef}:${BASELINE_PATH}`]))
}

type CheckResult = Readonly<{
  check: StructureCheck
  violationsByPath: ReadonlyMap<string, ReadonlyArray<Violation>>
}>

/** How many violations of a check the named list allows in a file. */
const countAllowedViolations = (checkName: CheckName, path: string): number => {
  const entry = ALLOWED_FILES.find((allowedFile) => {
    return allowedFile.check === checkName && allowedFile.path === path
  })

  if (!entry) return 0
  return entry.check === "complexity-directive" ? entry.directiveCount : 1
}

/** A file over its allowance keeps all its violations, because nothing tells
 *  which of its directives is the new one. */
const runChecks = (tree: SourceTree): CheckResult[] => {
  return STRUCTURE_CHECKS.map((check) => {
    const violationsByPath = Map.groupBy(check.findViolations(tree), ({ path }) => path)
    const filesOverAllowance = [...violationsByPath].filter(([path, violationsInFile]) => {
      return violationsInFile.length > countAllowedViolations(check.name, path)
    })
    return { check, violationsByPath: new Map(filesOverAllowance) }
  })
}

const countViolations = (results: ReadonlyArray<CheckResult>): ViolationCounts => {
  return Object.fromEntries(
    results.map(({ check, violationsByPath }) => {
      const countByPath = [...violationsByPath].map(([path, violationsInFile]) => {
        return [path, violationsInFile.length] as const
      })
      return [check.name, Object.fromEntries(countByPath)]
    }),
  )
}

const describeViolationsInFile = ({
  check,
  path,
  violationsInFile,
  baselineCount,
}: {
  check: StructureCheck
  path: string
  violationsInFile: ReadonlyArray<Violation>
  baselineCount: number
}): string => {
  const found = violationsInFile.map((violation) => violation.found).join("; ")
  const namedListCount = countAllowedViolations(check.name, path)
  const allowances = [
    baselineCount > 0 && ` (the baseline allows ${baselineCount})`,
    namedListCount > 0 && ` (the named list allows ${namedListCount})`,
  ]
  const allowance = allowances.filter(Boolean).join("")
  return (
    `✕ ${path} [${check.name}]\n` +
    `  Found: ${found}${allowance}\n` +
    `  Rule: ${check.rule}\n` +
    `  Fix: ${check.fix}`
  )
}

const describeNewViolations = ({
  results,
  baseline,
}: {
  results: ReadonlyArray<CheckResult>
  baseline: ViolationCounts
}): string[] => {
  return results.flatMap(({ check, violationsByPath }) => {
    return [...violationsByPath].flatMap(([path, violationsInFile]) => {
      const baselineCount = baseline[check.name]?.[path] ?? 0

      if (violationsInFile.length <= baselineCount) return []
      return [describeViolationsInFile({ check, path, violationsInFile, baselineCount })]
    })
  })
}

const describeStaleEntries = ({
  baseline,
  violationCounts,
}: {
  baseline: ViolationCounts
  violationCounts: ViolationCounts
}): string[] => {
  return Object.entries(baseline).flatMap(([checkName, countByPath]) => {
    return Object.entries(countByPath)
      .filter(([path, count]) => count > (violationCounts[checkName]?.[path] ?? 0))
      .map(([path]) => {
        return (
          `✕ ${path} [${checkName}]\n` +
          `  Found: fewer violations than ${BASELINE_PATH} lists\n` +
          "  Fixed: remove it with npm run lint:structure -- --update-baseline"
        )
      })
  })
}

const sumCounts = (countByPath: Readonly<Record<string, number>>): number => {
  return Object.values(countByPath).reduce((total, count) => total + count, 0)
}

/** Reports nothing when the ref has no baseline to compare with. */
const describeBaselineGrowth = ({
  repoRoot,
  baseline,
  gitRef,
}: {
  repoRoot: string
  baseline: ViolationCounts
  gitRef: string
}): string[] => {
  const earlierBaseline = readBaselineAtRef({ repoRoot, gitRef })

  if (!earlierBaseline) return []
  return Object.entries(baseline).flatMap(([checkName, countByPath]) => {
    const earlierCountByPath = earlierBaseline[checkName]

    // A check newer than the ref starts with the violations it found when added.
    if (!earlierCountByPath) return []

    const total = sumCounts(countByPath)
    const earlierTotal = sumCounts(earlierCountByPath)

    if (total <= earlierTotal) return []
    return [
      `✕ ${BASELINE_PATH} [${checkName}]\n` +
        `  Found: violations listed: ${total} now, ${earlierTotal} at ${gitRef}\n` +
        "  Fix: the baseline may only shrink; fix the file or add it to ALLOWED_FILES in scripts/lint-structure.ts with a reason",
    ]
  })
}

/** Returns the process exit status and the text to print. */
export const lintStructure = ({
  repoRoot,
  args,
}: {
  repoRoot: string
  args: ReadonlyArray<string>
}): { status: number; report: string } => {
  const { values: options } = parseArgs({
    args: [...args],
    options: { "update-baseline": { type: "boolean" }, "compare-with": { type: "string" } },
    allowPositionals: true,
  })
  const results = runChecks(readSourceTree(repoRoot))
  const violationCounts = countViolations(results)

  if (options["update-baseline"]) {
    const baselineJson = `${JSON.stringify(violationCounts, null, 2)}\n`
    writeFileSync(join(repoRoot, BASELINE_PATH), baselineJson)
  }

  const baseline = readBaseline(repoRoot)
  const gitRef = options["compare-with"]
  const problems = [
    ...describeNewViolations({ results, baseline }),
    ...describeStaleEntries({ baseline, violationCounts }),
    ...(gitRef ? describeBaselineGrowth({ repoRoot, baseline, gitRef }) : []),
  ]

  if (problems.length > 0) return { status: 1, report: problems.join("\n\n") }

  const checkTotals = Object.entries(violationCounts).map(([checkName, countByPath]) => {
    return `${checkName} ${sumCounts(countByPath)}`
  })
  return {
    status: 0,
    report: `✓ No new structure violations. In the baseline: ${checkTotals.join(", ")}`,
  }
}

if (isMainModule(import.meta.url)) {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url))
  const { status, report } = lintStructure({ repoRoot, args: process.argv.slice(2) })
  console.log(report)
  process.exitCode = status
}
