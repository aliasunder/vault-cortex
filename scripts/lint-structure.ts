/**
 * Checks what ESLint does not report: where files sit, what they export, who
 * imports them, and which functions turn off its complexity rule. The rules are in
 * AGENTS.md → Module layering, Code style and Test conventions; import direction
 * stays in eslint.config.ts.
 * - `npm run lint:structure` fails on a violation scripts/structure-baseline.json
 *   does not list, and on a listed one that no longer occurs.
 * - `--update-baseline` rewrites that file from the files as they are now. It
 *   refuses to raise a check's total, except for a check the file does not name
 *   yet.
 * - `--compare-with <git ref>` also fails when the baseline lists more
 *   violations of a check than it does at that ref. It compares totals, not
 *   files, so a listed file can move. CI compares with the commit a pull
 *   request merges into.
 * - Every run reads the whole tree, because one file's change can move the
 *   importer count of any other.
 */

import { execFileSync } from "node:child_process"
import { existsSync, globSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join, matchesGlob, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { Linter } from "eslint"
import ts from "typescript"
import tseslint from "typescript-eslint"
import { z } from "zod"
import { CONTRACT_FOLDER, FACTORY_FOLDER, isCapabilityFolder } from "./capability-folders.js"
import { COMPLEXITY_LIMIT } from "./complexity-limit.js"

type CheckName =
  | "test-support-placement"
  | "single-use-helper"
  | "single-domain-helper"
  | "complexity-directive"
  | "loose-vault-operation"
  | "capability-folder-root"
  | "capability-folder-factory"
  | "capability-folder-contract"

/** Only the complexity check can report a file more than once, so only its
 *  entries say how many violations they allow. */
type AllowedFile = Readonly<{ path: string; reason: string }> &
  (
    | Readonly<{ check: "complexity-directive"; functionsOverLimit: number }>
    | Readonly<{ check: Exclude<CheckName, "complexity-directive"> }>
  )

const VAULT_OPERATIONS_FOLDER = "src/vault-mcp/vault-operations"

/** The named list: files that stay as they are although a check would report
 *  them. An entry exempts its file from the one check it names. */
const ALLOWED_FILES: ReadonlyArray<AllowedFile> = [
  {
    path: "src/utils/glob-filter-worker.ts",
    check: "single-domain-helper",
    reason: "a worker entry: glob-filter.ts starts it by URL, so nothing imports it",
  },
  {
    path: "src/utils/levenshtein-distance.ts",
    check: "single-domain-helper",
    reason: "a complete standalone primitive (AGENTS.md → src/utils admission, bar 2)",
  },
  {
    path: "src/utils/start-repeating-run.ts",
    check: "single-domain-helper",
    reason: "a complete standalone primitive (AGENTS.md → src/utils admission, bar 2)",
  },
  {
    path: "src/vault-mcp/obsidian-markdown/remark-ports/list.ts",
    check: "complexity-directive",
    functionsOverLimit: 2,
    reason:
      "a port of remark-parse whose two long functions match the original; splitting them loses that match",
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

const parseSource = ({ path, text }: { path: string; text: string }): ts.SourceFile => {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
}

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
  return listImportSpecifiers(parseSource({ path: importerPath, text }))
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

const findSingleUseHelpers = (tree: SourceTree): Violation[] => {
  return tree.paths
    .filter((path) => matchesGlob(path, "src/vault-mcp/**/utils/**") && isProductionFile(path))
    .filter((path) => listImporters(tree, path).length < 2)
    .map((path) => {
      const [onlyImporter] = listImporters(tree, path)
      return { path, found: `imported by ${onlyImporter ?? "no production file"}` }
    })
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

      if (otherDomains.length > 0) return []
      // No importer counts too: a file started by URL goes on the named list.
      const found = domain ? `imported only from ${domain}/` : "imported by no production file"
      return [{ path, found }]
    })
}

const linter = new Linter()

const findFunctionsOverLimitInFile = ({
  path,
  text,
}: {
  path: string
  text: string
}): Violation[] => {
  const messages = linter.verify(
    text,
    {
      files: ["**/*.ts"],
      languageOptions: { parser: tseslint.parser },
      rules: { complexity: ["error", { max: COMPLEXITY_LIMIT }] },
    },
    { filename: path, allowInlineConfig: false },
  )
  const parseError = messages.find(({ fatal }) => fatal)

  // ESLint ran no rule on the file, so the functions its baseline entry allows
  // would read as fixed
  if (parseError) throw new Error(`${path}:${parseError.line}: ${parseError.message}`)
  return messages
    .filter(({ ruleId }) => ruleId === "complexity")
    .map(({ line }) => ({ path, found: `a function over the complexity limit on line ${line}` }))
}

/** Finds the functions over ESLint's complexity limit that a comment exempts.
 *  - It runs the rule with ESLint's comments ignored, on the files that contain
 *    "eslint", which are the only ones that can hold such a comment.
 *  - `npm run lint` reports a function over the limit that no comment exempts. */
const findFunctionsOverLimit = (tree: SourceTree): Violation[] => {
  return [...tree.textByPath]
    .filter(([, text]) => text.includes("eslint"))
    .flatMap(([path, text]) => findFunctionsOverLimitInFile({ path, text }))
}

const findLooseVaultOperations = (tree: SourceTree): Violation[] => {
  return tree.paths
    .filter((path) => dirname(path) === VAULT_OPERATIONS_FOLDER && isProductionFile(path))
    .map((path) => ({ path, found: "a loose file at the root of vault-operations/" }))
}

/** One name a file exports at runtime.
 *  - `function`: written as a function at its export. That is an arrow function
 *    or a function expression, also behind `satisfies`, `as` or parentheses, or a
 *    `function` declaration.
 *  - `value`: anything else that is defined where it is exported, such as a
 *    constant, an object or a class.
 *  - `unreadable`: a name in an export list, an `export import`, the expression
 *    after `export default`, or `export *`. The check does not look up what such
 *    a name stands for, and does not read that expression. */
type RuntimeExport = Readonly<{ name: string; kind: "function" | "value" | "unreadable" }>

const hasModifier = (statement: ts.Statement, modifierKind: ts.ModifierSyntaxKind): boolean => {
  if (!ts.canHaveModifiers(statement)) return false
  const modifiers = ts.getModifiers(statement) ?? []
  return modifiers.some((modifier) => modifier.kind === modifierKind)
}

/** The expression inside `satisfies`, `as` and parentheses. */
const unwrapExpression = (expression: ts.Expression): ts.Expression => {
  if (
    ts.isSatisfiesExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isParenthesizedExpression(expression)
  ) {
    return unwrapExpression(expression.expression)
  }
  return expression
}

/** What one statement exports at runtime, which leaves out types. The check reads
 *  no types, so a function that is not written at its export counts as a value:
 *  an alias of one, a call's result such as `wrap(() => 1)`, or a destructured
 *  name. */
const listStatementExports = (statement: ts.Statement): RuntimeExport[] => {
  if (ts.isExportAssignment(statement)) return [{ name: "default", kind: "unreadable" }]

  if (ts.isExportDeclaration(statement)) {
    if (statement.isTypeOnly) return []

    const { exportClause } = statement

    if (!exportClause || !ts.isNamedExports(exportClause)) {
      return [{ name: "*", kind: "unreadable" }]
    }
    return exportClause.elements
      .filter((element) => !element.isTypeOnly)
      .map((element) => ({ name: element.name.text, kind: "unreadable" }))
  }

  if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword)) return []
  if (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) return []

  if (ts.isImportEqualsDeclaration(statement)) {
    return [{ name: statement.name.text, kind: "unreadable" }]
  }

  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.map(({ name, initializer }) => {
      const value = initializer && unwrapExpression(initializer)
      const isFunction =
        value !== undefined && (ts.isArrowFunction(value) || ts.isFunctionExpression(value))
      return { name: name.getText(), kind: isFunction ? "function" : "value" }
    })
  }

  if (ts.isFunctionDeclaration(statement)) {
    // An overload's signature has no body, and exports nothing at runtime
    if (!statement.body) return []

    // Importers get a default export as `default`, whatever the function is called
    const isDefault = hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
    const ownName = isDefault ? undefined : statement.name?.text
    return [{ name: ownName ?? "default", kind: "function" }]
  }
  // A class, an enum or a namespace.
  return [{ name: "a class, enum or namespace", kind: "value" }]
}

/** `restore-version.ts` → `restoreVersion`. */
const toOperationName = (path: string): string => {
  const [firstWord, ...otherWords] = basename(path, ".ts").split("-")
  const capitalizedWords = otherWords.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
  return [firstWord, ...capitalizedWords].join("")
}

type CapabilityFile = Readonly<{
  path: string
  capabilityFolder: string
  /** The folder directly in the capability folder that holds the file; null for a
   *  file at the root. */
  subfolder: string | null
}>

/** The production files of the capability folders. */
const listCapabilityFiles = (tree: SourceTree): CapabilityFile[] => {
  return tree.paths.flatMap((path) => {
    if (!path.startsWith(`${VAULT_OPERATIONS_FOLDER}/`) || !isProductionFile(path)) return []

    // The first name is empty for a loose file at the root of vault-operations/
    const folderNames = relative(VAULT_OPERATIONS_FOLDER, dirname(path)).split("/")
    const [folderName, subfolder = null] = folderNames

    if (!folderName || !isCapabilityFolder(folderName)) return []
    return [{ path, capabilityFolder: `${VAULT_OPERATIONS_FOLDER}/${folderName}`, subfolder }]
  })
}

/** The folders whose files carry the folder's name as their ending. */
const ENDING_FOLDERS = [CONTRACT_FOLDER, FACTORY_FOLDER]

const hasFolderEnding = ({ path, folderName }: { path: string; folderName: string }): boolean => {
  return path.endsWith(`-${folderName}.ts`)
}

const listRuntimeExports = (tree: SourceTree, path: string): RuntimeExport[] => {
  const text = tree.textByPath.get(path) ?? ""
  return parseSource({ path, text }).statements.flatMap(listStatementExports)
}

const describeExports = (runtimeExports: ReadonlyArray<RuntimeExport>): string => {
  const exportedNames = runtimeExports.map((runtimeExport) => runtimeExport.name).join(", ")
  return `exports ${exportedNames || "nothing at runtime"}`
}

/** The files that call an operation to do what their own caller asked. */
const OPERATION_CALLER_GLOBS = [
  "src/vault-mcp/mcp-core/tools/**",
  "src/vault-mcp/mcp-core/prompts/**",
  "src/**/*-routes.ts",
  "src/**/*-handler.ts",
  "src/**/*-handlers.ts",
  "src/**/pages/*-page.ts",
]

const isOperationCaller = (path: string): boolean => {
  return OPERATION_CALLER_GLOBS.some((glob) => matchesGlob(path, glob))
}

/** The file that starts the server. A capability's factory is what this file
 *  imports to build the capability. */
const SERVER_ENTRY_POINT = "src/vault-mcp/server.ts"

/** Joins a file's problems into one violation, because these checks count files. */
const toFileViolation = (path: string, problems: ReadonlyArray<string | false>): Violation[] => {
  const found = problems.filter(Boolean).join("; ")
  return found ? [{ path, found }] : []
}

const findMisplacedCapabilityRootFiles = (tree: SourceTree): Violation[] => {
  // A file with the ending of contract/ or factory/ is left to that folder's check
  const rootFiles = listCapabilityFiles(tree).filter(({ path, subfolder }) => {
    return !subfolder && !ENDING_FOLDERS.some((folderName) => hasFolderEnding({ path, folderName }))
  })
  return rootFiles.flatMap(({ path }) => {
    const runtimeExports = listRuntimeExports(tree, path)
    const [operation] = runtimeExports
    const operationName = toOperationName(path)
    const exportsOnlyItsOperation =
      runtimeExports.length === 1 &&
      operation?.kind === "function" &&
      operation.name === operationName
    const hasCaller = listImporters(tree, path).some(isOperationCaller)
    return toFileViolation(path, [
      !exportsOnlyItsOperation &&
        `${describeExports(runtimeExports)}, not the one function ${operationName} written at its export`,
      !hasCaller && "imported by no tool or prompt module, route, handler or page",
    ])
  })
}

/** Checks a subfolder whose files carry its name as their ending:
 *  - a file inside it needs the ending, and has the problems `findProblems` names;
 *  - a file elsewhere in the capability folder must not have the ending. */
const findEndingFolderViolations = (params: {
  tree: SourceTree
  folderName: string
  findProblems: (file: CapabilityFile) => ReadonlyArray<string | false>
}): Violation[] => {
  const { tree, folderName, findProblems } = params
  return listCapabilityFiles(tree).flatMap((file) => {
    const { path, subfolder } = file
    const hasEnding = hasFolderEnding({ path, folderName })

    if (subfolder !== folderName) {
      return toFileViolation(path, [
        hasEnding && `ends -${folderName}, outside the capability folder's ${folderName}/`,
      ])
    }
    return toFileViolation(path, [
      !hasEnding && `in ${folderName}/, without the ending -${folderName}`,
      ...findProblems(file),
    ])
  })
}

const findFactoryViolations = (tree: SourceTree): Violation[] => {
  return findEndingFolderViolations({
    tree,
    folderName: FACTORY_FOLDER,
    findProblems: ({ path }) => {
      const runtimeExports = listRuntimeExports(tree, path)
      const [factory] = runtimeExports
      const exportsOnlyAFactory =
        runtimeExports.length === 1 &&
        factory?.kind === "function" &&
        factory.name.startsWith("create")
      const isImportedAtStartUp = listImporters(tree, path).includes(SERVER_ENTRY_POINT)
      return [
        !exportsOnlyAFactory &&
          `${describeExports(runtimeExports)}, not one create… function written at its export`,
        !isImportedAtStartUp && `not imported by ${SERVER_ENTRY_POINT}, which starts the server`,
      ]
    },
  })
}

const findContractViolations = (tree: SourceTree): Violation[] => {
  const capabilityFiles = listCapabilityFiles(tree)
  return findEndingFolderViolations({
    tree,
    folderName: CONTRACT_FOLDER,
    findProblems: ({ path, capabilityFolder }) => {
      const runtimeExports = listRuntimeExports(tree, path)
      const listNamesOfKind = (kind: RuntimeExport["kind"]): string[] => {
        return runtimeExports
          .filter((runtimeExport) => runtimeExport.kind === kind)
          .map((runtimeExport) => runtimeExport.name)
      }
      const exportedFunctionNames = listNamesOfKind("function")
      const unreadableExportNames = listNamesOfKind("unreadable")
      const hasOutsideImporter = listImporters(tree, path).some((importerPath) => {
        return !importerPath.startsWith(`${capabilityFolder}/`)
      })
      const otherSubfolderFiles = capabilityFiles.filter((file) => {
        const isInSubfolder = file.subfolder !== null && file.subfolder !== CONTRACT_FOLDER
        return isInSubfolder && file.capabilityFolder === capabilityFolder
      })
      const importedSubfolderPaths = otherSubfolderFiles
        .map((file) => file.path)
        .filter((subfolderPath) => listImporters(tree, subfolderPath).includes(path))
      return [
        exportedFunctionNames.length > 0 &&
          `exports a function: ${exportedFunctionNames.join(", ")}`,
        // Refused, because such a name could be a function, which the rule keeps out
        unreadableExportNames.length > 0 &&
          `exports ${unreadableExportNames.join(", ")} in a form that does not show what it is: an export list, a re-export, an export import or a default export`,
        !hasOutsideImporter && "imported by no production file outside the capability folder",
        importedSubfolderPaths.length > 0 && `imports ${importedSubfolderPaths.join(", ")}`,
      ]
    },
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
    rule: "A file in a domain's utils/ has two or more production importers",
    fix: "used by one file: move it into that file, or into a named file in a subject folder if it is a step of the main logic; started by URL, so no file imports it: add it to ALLOWED_FILES in scripts/lint-structure.ts with a reason; otherwise imported by nothing: delete it",
    findViolations: findSingleUseHelpers,
  },
  {
    name: "single-domain-helper",
    rule: "A src/utils/ file has importers in two or more domains",
    fix: "used by one domain: move it to that domain's utils/ (or its one file); used only inside src/utils/: move it into the file that uses it; started by URL, or a complete standalone primitive (AGENTS.md → src/utils admission, bar 2): add it to ALLOWED_FILES in scripts/lint-structure.ts with a reason; otherwise imported by nothing: delete it",
    findViolations: findSingleDomainHelpers,
  },
  {
    name: "complexity-directive",
    rule: "No function is over ESLint's complexity limit, whatever comment exempts it",
    fix: "split the function; a disable comment does not exempt it",
    findViolations: findFunctionsOverLimit,
  },
  {
    name: "loose-vault-operation",
    rule: "vault-operations/ holds folders, not files",
    fix: "put it in a capability folder, or in vault-operations/utils/ when two or more files use it and no module's header covers it",
    findViolations: findLooseVaultOperations,
  },
  {
    name: "capability-folder-root",
    rule: "A capability folder's root holds only tool operations: each file exports the one function it is named for, and a tool or prompt module, a route, a handler or a page imports it",
    fix: "an operation: give it a file of its own, named for the one function it exports (restore-version.ts exports restoreVersion); what start-up calls to build the capability: move it to factory/, in a file ending -factory; types, errors and constants other folders depend on: move them to contract/, in a file ending -contract; anything else: move it into a subfolder named for its subject or its kind",
    findViolations: findMisplacedCapabilityRootFiles,
  },
  {
    name: "capability-folder-factory",
    rule: `A capability folder's factory/ holds its files ending -factory; each exports one create… function, and ${SERVER_ENTRY_POINT} imports it`,
    fix: "what start-up calls to build the capability: give each create… function a file of its own in factory/, ending -factory; a create… function that start-up does not call, and anything else: move it into a subfolder named for its subject or its kind, without that ending",
    findViolations: findFactoryViolations,
  },
  {
    name: "capability-folder-contract",
    rule: "A capability folder's contract/ holds its files ending -contract; each exports no function, has an importer outside the capability folder and imports nothing from the folder's other subfolders",
    fix: "types, errors and constants other folders depend on: put them in contract/, in a file ending -contract, with the types they are made of; a function: a tool operation goes to the folder's root, what start-up calls to factory/, any other into a subfolder named for its subject; a name in an export list, a re-export, an export import or a default export: export it by name where it is defined; anything else: move it into a subfolder named for its subject or its kind, without that ending",
    findViolations: findContractViolations,
  },
]

/** Violations per check name, then per file: a file can hold more than one
 *  function over the complexity limit, and adding another to it has to fail. */
const violationCountsSchema = z.record(
  z.string(),
  z.record(z.string(), z.number().int().positive()),
)

type ViolationCounts = z.infer<typeof violationCountsSchema>

const parseBaseline = (json: string): ViolationCounts => {
  return violationCountsSchema.parse(JSON.parse(json))
}

type BaselineFile =
  | Readonly<{ status: "loaded"; baseline: ViolationCounts }>
  | Readonly<{ status: "invalid-json"; problem: string }>

/** A missing file allows nothing, so every violation then fails. */
const readBaseline = (repoRoot: string): BaselineFile => {
  const baselinePath = join(repoRoot, BASELINE_PATH)

  if (!existsSync(baselinePath)) return { status: "loaded", baseline: {} }

  const json = readFileSync(baselinePath, "utf-8")
  try {
    return { status: "loaded", baseline: parseBaseline(json) }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return {
      status: "invalid-json",
      problem:
        `✕ ${BASELINE_PATH}\n` +
        "  Found: the file is not valid JSON; an unresolved merge conflict is the usual cause\n" +
        `  Fix: take the base branch's copy with git checkout <base branch> -- ${BASELINE_PATH}, run npm run lint:structure -- --update-baseline, then stage the file with git add`,
    }
  }
}

/**
 * - A ref without the file gives an empty baseline: there is no check to compare
 *   with, so no growth is found. In readBaseline the same empty result means
 *   that nothing is allowed.
 * - A ref git cannot resolve throws git's own error, so a run that cannot
 *   compare never passes.
 */
const readBaselineAtRef = ({
  repoRoot,
  gitRef,
}: {
  repoRoot: string
  gitRef: string
}): ViolationCounts => {
  const runGit = (gitArgs: ReadonlyArray<string>): string => {
    return execFileSync("git", gitArgs, { cwd: repoRoot, encoding: "utf-8" })
  }

  if (!runGit(["ls-tree", "--name-only", gitRef, "--", BASELINE_PATH])) return {}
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
  return entry.check === "complexity-directive" ? entry.functionsOverLimit : 1
}

/** A file over its allowance keeps all its violations, because nothing tells
 *  which of its functions is the new one. */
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
    namedListCount > 0 && ` (ALLOWED_FILES allows ${namedListCount})`,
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

type ViolationIncrease = Readonly<{
  checkName: string
  violationTotal: number
  earlierViolationTotal: number
}>

const findViolationIncreases = ({
  violationCounts,
  earlierViolationCounts,
}: {
  violationCounts: ViolationCounts
  earlierViolationCounts: ViolationCounts
}): ViolationIncrease[] => {
  return Object.entries(violationCounts).flatMap(([checkName, countByPath]) => {
    const earlierCountByPath = earlierViolationCounts[checkName]

    // A check the earlier counts do not name was added after them, so the
    // violations it starts with are no increase.
    if (!earlierCountByPath) return []

    const violationTotal = sumCounts(countByPath)
    const earlierViolationTotal = sumCounts(earlierCountByPath)
    return violationTotal > earlierViolationTotal
      ? [{ checkName, violationTotal, earlierViolationTotal }]
      : []
  })
}

const GROWTH_FIX =
  "  Fix: the baseline may only shrink; fix the file or add it to ALLOWED_FILES in scripts/lint-structure.ts with a reason"

const describeBaselineGrowth = ({
  repoRoot,
  baseline,
  gitRef,
}: {
  repoRoot: string
  baseline: ViolationCounts
  gitRef: string
}): string[] => {
  const violationIncreases = findViolationIncreases({
    violationCounts: baseline,
    earlierViolationCounts: readBaselineAtRef({ repoRoot, gitRef }),
  })
  return violationIncreases.map(({ checkName, violationTotal, earlierViolationTotal }) => {
    return (
      `✕ ${BASELINE_PATH} [${checkName}]\n` +
      `  Found: violations listed: ${violationTotal} now, ${earlierViolationTotal} at ${gitRef}\n` +
      GROWTH_FIX
    )
  })
}

/** Describes each check whose violation total `--update-baseline` would raise. The
 *  list is empty when the update may go ahead, as it always is when no baseline
 *  file exists yet. */
const describeRefusedUpdate = ({
  violationCounts,
  savedBaseline,
}: {
  violationCounts: ViolationCounts
  savedBaseline: ViolationCounts
}): string[] => {
  const violationIncreases = findViolationIncreases({
    violationCounts,
    earlierViolationCounts: savedBaseline,
  })
  return violationIncreases.map(({ checkName, violationTotal, earlierViolationTotal }) => {
    return (
      `✕ ${BASELINE_PATH} [${checkName}]\n` +
      `  Found: violations to list: ${violationTotal}, already listed: ${earlierViolationTotal}; the baseline was not changed\n` +
      GROWTH_FIX
    )
  })
}

/** Runs every check, and with `--update-baseline` also rewrites the baseline file.
 *  Returns the process exit status and the text to print. */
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
  })
  const baselineFile = readBaseline(repoRoot)

  if (baselineFile.status === "invalid-json") return { status: 1, report: baselineFile.problem }

  const { baseline: savedBaseline } = baselineFile
  const results = runChecks(readSourceTree(repoRoot))
  const violationCounts = countViolations(results)

  if (options["update-baseline"]) {
    const refusals = describeRefusedUpdate({ violationCounts, savedBaseline })

    if (refusals.length > 0) {
      const newViolations = describeNewViolations({ results, baseline: savedBaseline })
      return { status: 1, report: [...newViolations, ...refusals].join("\n\n") }
    }

    const baselineJson = `${JSON.stringify(violationCounts, null, 2)}\n`
    writeFileSync(join(repoRoot, BASELINE_PATH), baselineJson)
  }

  const baseline = options["update-baseline"] ? violationCounts : savedBaseline
  const gitRef = options["compare-with"]
  const problems = [
    ...describeNewViolations({ results, baseline }),
    ...describeStaleEntries({ baseline, violationCounts }),
    // An unset variable in CI gives an empty ref. It still goes to git, which
    // refuses it, because skipping the comparison would let the run pass.
    ...(gitRef === undefined ? [] : describeBaselineGrowth({ repoRoot, baseline, gitRef })),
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

if (import.meta.main) {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url))
  const { status, report } = lintStructure({ repoRoot, args: process.argv.slice(2) })
  console.log(report)
  process.exitCode = status
}
