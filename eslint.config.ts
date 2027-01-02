import { readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import js from "@eslint/js"
import stylistic from "@stylistic/eslint-plugin"
import type { Linter } from "eslint"
import { defineConfig, includeIgnoreFile } from "eslint/config"
import tseslint from "typescript-eslint"
import eslintConfigPrettier from "eslint-config-prettier"
import {
  CONTRACT_FOLDER,
  FACTORY_FOLDER,
  isCapabilityFolder,
} from "./scripts/capability-folders.js"
import { COMPLEXITY_LIMIT } from "./scripts/complexity-limit.js"

// A rule's options replace rather than merge across overlapping config blocks,
// so any block that narrows the file set has to restate every selector or
// pattern it still wants. The selector arrays below are spread into each such
// block, and restrictedSyntaxBlocks and layerImportBlocks build the narrower
// blocks, so a new restriction can't silently lapse in one of them.

const TEST_FILES = ["**/__tests__/**", "**/*.test.ts"]

/** AGENTS.md → Code style: Luxon DateTime over the native Date API. */
const LUXON_OVER_DATE_RESTRICTIONS = [
  {
    selector: 'NewExpression[callee.name="Date"]',
    message: "Use Luxon DateTime over the native Date API (AGENTS.md → Code style)",
  },
  {
    selector: 'CallExpression[callee.object.name="Date"]',
    message:
      "Use Luxon (DateTime.now(), .toUnixInteger()) over Date static methods (AGENTS.md → Code style)",
  },
]

/** Bans direct use of `config.readOnlyMode` in tool/prompt modules —
 *  branching on the flag misses DISABLED_TOOLS and any future gating axis,
 *  so tool references must key on the enabled set instead. */
const ENABLED_SET_OVER_READONLY_FLAG_RESTRICTIONS = [
  {
    selector: 'MemberExpression[property.name="readOnlyMode"]',
    message:
      "Key tool references on the enabled set (isToolEnabled / whenToolEnabledText), not on config.readOnlyMode — the flag misses DISABLED_TOOLS (AGENTS.md → Module layering)",
  },
  {
    selector: 'ObjectPattern > Property[key.name="readOnlyMode"]',
    message:
      "Key tool references on the enabled set (isToolEnabled / whenToolEnabledText), not on config.readOnlyMode — the flag misses DISABLED_TOOLS (AGENTS.md → Module layering)",
  },
]

/** utils/ and obsidian-markdown/ never import these src/ modules outside
 *  vault-mcp/ at runtime. A new top-level src/ module goes here, so both
 *  layer blocks ban it. */
const SRC_INFRASTRUCTURE_MODULES = ["**/functions/**", "**/auth.js", "**/jwt.js", "**/logger.js"]

/** The protocol folders and vault-mcp/'s wiring files. Every layer below them
 *  bans their runtime import, so a new protocol folder or wiring file goes here. */
const PROTOCOL_AND_WIRING = [
  "**/mcp-core/**",
  "**/oauth/**",
  "**/setup/**",
  "**/uploads/**",
  "**/config.js",
  "**/server.js",
]

/**
 * The CLI's outside world (files, child processes, the terminal prompts) is
 * reached only through cli/src/adapters/, so rules, steps and commands ban
 * these imports at runtime.
 */
const CLI_IO_OUTSIDE_ADAPTERS_RESTRICTION = {
  group: [
    "node:fs",
    "node:fs/**",
    "fs",
    "fs/**",
    "node:child_process",
    "child_process",
    "@clack/prompts",
  ],
  allowTypeImports: true,
  message:
    "Only CLI adapters do file, process or prompt I/O — call an adapter instead (AGENTS.md → CLI layering)",
}

/**
 * A loose file under cli/src is the wiring (program, main, bin), which imports
 * every layer. Every other CLI module lives in a layer folder, so a "../x.js"
 * import from a step or a command can only name the wiring.
 */
const CLI_WIRING_RESTRICTION = {
  regex: "^\\.\\./[^/]+$",
  allowTypeImports: true,
  message:
    "CLI steps and commands never import the wiring (program, main, bin) or any loose file under cli/src — the wiring imports the layers, never the reverse (AGENTS.md → CLI layering)",
}

type SyntaxRestriction = { selector: string; message: string }

/** An exported const, the only way this codebase exports a function (func-style). */
const EXPORTED_DECLARATOR = "ExportNamedDeclaration > VariableDeclaration > VariableDeclarator"

/** Matches when the type annotation at `annotationPath` names `typeName`,
 *  written plainly (`Router`) or qualified (`express.Router`). */
const namesType = (annotationPath: string, typeName: string): string => {
  return `:matches([${annotationPath}.typeName.name=${typeName}], [${annotationPath}.typeName.right.name=${typeName}])`
}

/** `RequestHandler` or `ErrorRequestHandler`. */
const REQUEST_HANDLER_TYPE = "/^(Error)?RequestHandler$/"

const MIDDLEWARE_FOLDER = "**/middleware/**"

/**
 * AGENTS.md → Module layering: an export's kind matches its file's name or
 * folder. Each kind is allowed only in the files its `allowedIn` patterns match.
 */
const FILE_KIND_RULES: ReadonlyArray<{
  allowedIn: ReadonlyArray<string>
  restrictions: ReadonlyArray<SyntaxRestriction>
}> = [
  {
    allowedIn: ["**/*-handler.ts", "**/*-handlers.ts", MIDDLEWARE_FOLDER],
    restrictions: [
      `${EXPORTED_DECLARATOR} > ArrowFunctionExpression.init${namesType("returnType.typeAnnotation", REQUEST_HANDLER_TYPE)}`,
      `${EXPORTED_DECLARATOR}${namesType("id.typeAnnotation.typeAnnotation", REQUEST_HANDLER_TYPE)}`,
    ].map((selector) => ({
      selector,
      message:
        "An exported request handler goes in a file ending -handler.ts or -handlers.ts at the top of its domain folder; middleware goes in a middleware/ folder (AGENTS.md → Module layering)",
    })),
  },
  {
    allowedIn: [MIDDLEWARE_FOLDER],
    restrictions: [
      {
        selector: `${EXPORTED_DECLARATOR} > ArrowFunctionExpression.init > Identifier.params${namesType("typeAnnotation.typeAnnotation", "NextFunction")}`,
        message:
          "Exported middleware goes in vault-mcp/http/middleware/ when any route can use it, otherwise in its domain's middleware/ (AGENTS.md → Module layering)",
      },
    ],
  },
  {
    allowedIn: ["**/*-routes.ts"],
    restrictions: [
      {
        selector: `${EXPORTED_DECLARATOR} > ArrowFunctionExpression.init${namesType("returnType.typeAnnotation", "Router")}`,
        message:
          "A function returning a Router goes in a file ending -routes.ts at the top of its domain folder (AGENTS.md → Module layering)",
      },
    ],
  },
  {
    allowedIn: ["**/pages/*-page.ts"],
    restrictions: [
      {
        // A string return keeps out a helper that renders, say, a PDF page.
        selector: `${EXPORTED_DECLARATOR}[id.name=/^render.*Page$/] > ArrowFunctionExpression.init[returnType.typeAnnotation.type="TSStringKeyword"]`,
        message:
          "A page goes in its domain's pages/ folder, in a file ending -page.ts (AGENTS.md → Module layering)",
      },
    ],
  },
]

const ALL_FILE_KIND_RESTRICTIONS = FILE_KIND_RULES.flatMap((rule) => rule.restrictions)

const NON_MIDDLEWARE_PATTERNS = FILE_KIND_RULES.flatMap((rule) => rule.allowedIn).filter(
  (pattern) => pattern !== MIDDLEWARE_FOLDER,
)

/**
 * Every pattern a file-kind rule allows, middleware/ last: a file that matches
 * two patterns takes the later block's restrictions, and a -handler.ts file in
 * middleware/ keeps middleware's wider exemption.
 */
const ALLOWED_PATTERNS = [...NON_MIDDLEWARE_PATTERNS, MIDDLEWARE_FOLDER]

/**
 * The no-restricted-syntax blocks for one set of files and its own selectors:
 * one block with every file-kind rule, then one block per allowed pattern
 * that drops the rules that pattern allows. Each block restates the set's own
 * selectors, because a later block replaces an earlier one's options.
 */
const restrictedSyntaxBlocks = ({
  files,
  ignores = [],
  restrictions,
}: {
  files: ReadonlyArray<string>
  ignores?: ReadonlyArray<string>
  restrictions: ReadonlyArray<SyntaxRestriction>
}): ReadonlyArray<Linter.Config> => {
  const blockIgnores = [...TEST_FILES, ...ignores]
  const allFilesBlock = {
    files: [...files],
    ignores: blockIgnores,
    rules: {
      "no-restricted-syntax": ["error", ...restrictions, ...ALL_FILE_KIND_RESTRICTIONS],
    },
  } satisfies Linter.Config

  const allowedPatternBlocks = ALLOWED_PATTERNS.map((allowedPattern) => {
    const kindRestrictions = FILE_KIND_RULES.filter(
      (rule) => !rule.allowedIn.includes(allowedPattern),
    ).flatMap((rule) => rule.restrictions)

    return {
      // A nested array in `files` matches a file only when every pattern in it does.
      files: files.map((scope) => [scope, allowedPattern]),
      ignores: blockIgnores,
      rules: { "no-restricted-syntax": ["error", ...restrictions, ...kindRestrictions] },
    } satisfies Linter.Config
  })

  return [allFilesBlock, ...allowedPatternBlocks]
}

type ImportPattern = { allowTypeImports: boolean; message: string } & (
  { group: ReadonlyArray<string> } | { regex: string }
)

/**
 * AGENTS.md → Module layering: utils/ and pages/ support the files above them,
 * so they never import those files at runtime. The pattern matches a file of
 * the folder directly above ("../x.js"), never a sibling folder ("../db/x.js").
 */
const PARENT_FOLDER_IMPORT_RESTRICTION: ImportPattern = {
  regex: "^\\.\\./[^/]+$",
  allowTypeImports: true,
  message:
    "utils/ and pages/ never import the folder above them at runtime — pass the value in, or move the shared piece into utils/ (AGENTS.md → Module layering)",
}

/**
 * uploads/ builds on mcp-core/ (the route answers with its error remedies),
 * so mcp-core/ reads the upload store's types only; the link tool takes its
 * limits from the store it is handed.
 */
const UPLOADS_TYPES_ONLY_RESTRICTION: ImportPattern = {
  group: ["**/uploads/**"],
  allowTypeImports: true,
  message:
    "uploads/ builds on mcp-core/ — mcp-core/ imports its types only, and the link tool reads its limits from the store (AGENTS.md → Module layering)",
}

/** The capability folders in vault-operations/. */
const CAPABILITY_FOLDERS = readdirSync(
  new URL("src/vault-mcp/vault-operations/", import.meta.url),
  { withFileTypes: true },
)
  .filter((entry) => entry.isDirectory() && isCapabilityFolder(entry.name))
  .map((entry) => entry.name)

/**
 * AGENTS.md → Module layering: other folders import a capability folder's root,
 * its contract/ and its factory/, and no other subfolder, not even for a type.
 * - An import from outside has to name the folder ("./version-history/db/x.js"),
 *   and one from inside never does ("../db/x.js"), so the folder's own files
 *   need no exemption.
 * - It is a pattern of core no-restricted-imports, which reports a type-only
 *   import too. In the layer blocks below it would not: typescript-eslint's rule
 *   lets a type-only import pass as soon as one matching pattern allows types.
 */
const CAPABILITY_SUBFOLDER_RESTRICTION = {
  regex: `/(?:${CAPABILITY_FOLDERS.join("|")})/(?!(?:${CONTRACT_FOLDER}|${FACTORY_FOLDER})/)[^/]+/`,
  message:
    "import a tool operation from the capability folder's root, a type, error or constant from its contract/, and what start-up builds from its factory/; its other subfolders are private, for types too (AGENTS.md → Module layering)",
}

/**
 * A layer's no-restricted-imports blocks: one for the layer, and one for any
 * utils/ or pages/ folder inside it that keeps the layer's patterns and adds
 * the parent-folder rule, since a later block replaces an earlier one's
 * patterns.
 */
const layerImportBlocks = ({
  files,
  patterns,
}: {
  files: string
  patterns: ReadonlyArray<ImportPattern>
}): ReadonlyArray<Linter.Config> => {
  return [
    {
      files: [files],
      ignores: TEST_FILES,
      rules: { "@typescript-eslint/no-restricted-imports": ["error", { patterns }] },
    },
    {
      files: [
        [files, "**/utils/**"],
        [files, "**/pages/**"],
      ],
      ignores: TEST_FILES,
      rules: {
        "@typescript-eslint/no-restricted-imports": [
          "error",
          { patterns: [...patterns, PARENT_FOLDER_IMPORT_RESTRICTION] },
        ],
      },
    },
  ]
}

export default defineConfig(
  js.configs.recommended,
  tseslint.configs.strict,
  eslintConfigPrettier,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/consistent-type-assertions": ["error", { assertionStyle: "never" }],
      // AGENTS.md → Code style: no `function` declarations. Function
      // expressions stay allowed, for code that needs its own `this`.
      "func-style": ["error", "expression"],
      // AGENTS.md → Code style: `type` over `interface`.
      "@typescript-eslint/consistent-type-definitions": ["error", "type"],
      // AGENTS.md → Code style: early returns over nested if/else.
      "no-else-return": "error",
      // AGENTS.md → Code style: no nested ternaries.
      "no-nested-ternary": "error",
      // AGENTS.md → Code style: explicit names over abbreviations — no
      // single-char identifiers. Exceptions: `i` (loop index), `a`/`b`
      // (sort comparators), `k` (the RRF constant's literature name),
      // `_` (unused-param convention).
      "id-length": [
        "error",
        { min: 2, properties: "never", exceptions: ["i", "a", "b", "k", "_"] },
      ],
      // AGENTS.md → Structure and control flow: a function stays small enough
      // for a reviewer to hold.
      // - The recommended configs leave both rules off, and these limits are
      //   ESLint's own defaults.
      // - A function over the complexity limit carries
      //   `eslint-disable-next-line complexity` until a change splits it.
      // - ESLint reports an arrow function at its `=>`, and a method or a
      //   function-valued property at its key. The directive sits on the line
      //   above the reported line, inside the signature when the signature
      //   spans lines.
      complexity: ["error", { max: COMPLEXITY_LIMIT }],
      "max-depth": ["error", 4],
    },
  },
  {
    // AGENTS.md → Code style: blank lines separate logical sections — a
    // declaration never runs straight into the guard that consumes it.
    // Prettier does not manage blank lines, so this rule cannot conflict with it.
    plugins: { "@stylistic": stylistic },
    rules: {
      "@stylistic/padding-line-between-statements": [
        "error",
        { blankLine: "always", prev: ["const", "let"], next: "if" },
      ],
    },
  },
  {
    // Logging standard: console never ships in server code — the structured
    // logger is the only output channel. cli/ and scripts/ are exempt:
    // console IS their user interface.
    files: ["src/**/*.ts"],
    rules: {
      "no-console": "error",
    },
  },
  // AGENTS.md → Code style: Luxon DateTime over the native Date API; and the
  // file-kind rules. Tests are exempt — they build Date fixtures for fs
  // interop (utimes) and fake timers.
  ...restrictedSyntaxBlocks({
    files: ["src/**/*.ts"],
    restrictions: LUXON_OVER_DATE_RESTRICTIONS,
  }),
  {
    // Env access goes through the env-var package at the sanctioned read
    // site (config.ts) — never raw process.env scattered through the code.
    files: ["src/**/*.ts"],
    ignores: [...TEST_FILES, "src/vault-mcp/config.ts"],
    rules: {
      "no-restricted-properties": [
        "error",
        {
          object: "process",
          property: "env",
          message: "Read env via the env-var package in config.ts — never raw process.env",
        },
      ],
    },
  },
  {
    files: ["sst.config.ts"],
    rules: {
      "@typescript-eslint/triple-slash-reference": "off",
    },
  },
  {
    // Only this block and the utils/ block below set core no-restricted-imports,
    // so the capability-folder rule cannot lapse under the layer blocks. A script
    // is another folder too, so it gets the same rule.
    files: ["src/**/*.ts", "scripts/**/*.ts"],
    ignores: TEST_FILES,
    rules: {
      "no-restricted-imports": ["error", { patterns: [CAPABILITY_SUBFOLDER_RESTRICTION] }],
    },
  },
  {
    // AGENTS.md → Module layering: a utils/ helper knows no Express, not even its
    // types. The block restates the capability-folder pattern it replaces.
    files: ["src/**/utils/**/*.ts"],
    ignores: TEST_FILES,
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "express",
              message:
                "utils/ holds helpers that know no Express — an Express-typed step goes at the top of its domain folder, and middleware in a middleware/ folder (AGENTS.md → Module layering)",
            },
          ],
          patterns: [CAPABILITY_SUBFOLDER_RESTRICTION],
        },
      ],
    },
  },
  // Every file outside a layer block below: oauth/, setup/, uploads/, the loose
  // files and functions/. They get only the utils/ and pages/ rule.
  ...layerImportBlocks({
    files: "src/**/*.ts",
    patterns: [],
  }),
  // Layering boundaries (see AGENTS.md → Module layering): lower layers never
  // import upward or sideways at runtime. Type-only imports are allowed — they
  // are erased at compile time. Tests are exempt (they may compose layers to
  // build fixtures).
  // obsidian-markdown/ is a layer of pure parsers: no I/O, no SDKs, and no
  // runtime imports of other internal modules except the pure utils/ helpers
  // the group below re-allows one by one. Naming each helper keeps an I/O
  // helper such as utils/fs.ts out of reach.
  ...layerImportBlocks({
    files: "src/vault-mcp/obsidian-markdown/**/*.ts",
    patterns: [
      {
        group: [
          ...PROTOCOL_AND_WIRING,
          "**/vault-operations/**",
          "**/search/**",
          "**/http/**",
          ...SRC_INFRASTRUCTURE_MODULES,
          "**/utils/**",
          // A "!" pattern re-allows what an earlier pattern bans, so each
          // pure helper a parser needs is listed after "**/utils/**".
          "!**/utils/apply-text-edits.js",
          "!**/utils/assert-path-within-max-length.js",
          "!**/utils/batched-text.js",
          "!**/utils/compare-utf8-bytes.js",
          "!**/utils/find-first-index.js",
          "!**/utils/is-record.js",
          "!**/utils/levenshtein-distance.js",
          "!**/utils/to-composed-unicode.js",
          "!**/utils/truncate-to-code-point-limit.js",
        ],
        allowTypeImports: true,
        message:
          "obsidian-markdown/ imports no other internal module at runtime, except the pure utils/ helpers this rule re-allows (AGENTS.md → Module layering)",
      },
      {
        group: [
          "node:fs",
          "node:fs/**",
          "fs",
          "fs/**",
          "better-sqlite3",
          "sqlite-vec",
          "@modelcontextprotocol/**",
        ],
        allowTypeImports: true,
        message:
          "pure parsers do no I/O — no fs, SQLite, or MCP SDK in obsidian-markdown/ (AGENTS.md → Module layering)",
      },
    ],
  }),
  // utils/ is generic with zero domain knowledge; type-only imports from
  // infrastructure modules (Logger, config types) are fine.
  ...layerImportBlocks({
    files: "src/utils/**/*.ts",
    patterns: [
      {
        group: ["**/vault-mcp/**", ...SRC_INFRASTRUCTURE_MODULES],
        allowTypeImports: true,
        message:
          "utils/ has zero domain knowledge — no runtime imports of domain or infrastructure modules (AGENTS.md → utils/ admission)",
      },
    ],
  }),
  // vault-operations/ builds on the parsers and utils only.
  ...layerImportBlocks({
    files: "src/vault-mcp/vault-operations/**/*.ts",
    patterns: [
      {
        group: [...PROTOCOL_AND_WIRING, "**/search/**", "**/http/**"],
        allowTypeImports: true,
        message:
          "vault-operations/ builds on parsers and utils only — no runtime imports of search/, mcp-core/, oauth/, setup/, uploads/, http/, config.js or server.js (AGENTS.md → Module layering)",
      },
    ],
  }),
  // search/ uses the shared parsers — it never reaches sideways into
  // vault-operations/ or up into the protocol layer.
  ...layerImportBlocks({
    files: "src/vault-mcp/search/**/*.ts",
    patterns: [
      {
        group: [...PROTOCOL_AND_WIRING, "**/vault-operations/**", "**/http/**"],
        allowTypeImports: true,
        message:
          "search/ builds on parsers and utils only — no runtime imports of vault-operations/, mcp-core/, oauth/, setup/, uploads/, http/, config.js or server.js (AGENTS.md → Module layering)",
      },
    ],
  }),
  // http/ is HTTP code any route or entry point can use: it builds on utils/
  // and the loose files in src/, never on a domain folder or vault-mcp/'s wiring.
  ...layerImportBlocks({
    files: "src/vault-mcp/http/**/*.ts",
    patterns: [
      {
        group: [
          ...PROTOCOL_AND_WIRING,
          "**/search/**",
          "**/vault-operations/**",
          "**/obsidian-markdown/**",
        ],
        allowTypeImports: true,
        message:
          "http/ builds on utils/ and the loose files in src/ only — no runtime imports of a domain folder, config.js or server.js (AGENTS.md → Module layering)",
      },
    ],
  }),
  // CLI layering (see AGENTS.md → CLI layering): adapters → rules → steps →
  // commands, with bin, main and program at cli/src/ as wiring. Patterns match
  // the specifier as written, so a sibling import is "./x.js" and an import
  // from another layer carries that layer's folder ("../steps/x.js").
  {
    // Adapters wrap the outside world (Docker, the terminal, files) and import
    // nothing internal, not even another adapter.
    files: ["cli/src/adapters/**/*.ts"],
    ignores: TEST_FILES,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^\\.\\.?/",
              allowTypeImports: true,
              message: "CLI adapters import nothing internal at runtime (AGENTS.md → CLI layering)",
            },
          ],
        },
      ],
    },
  },
  {
    // Rules are pure decisions and text: other rules at runtime, and adapters
    // for their types only.
    files: ["cli/src/rules/**/*.ts"],
    ignores: TEST_FILES,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              // Any "../" path leaves rules/, so this pattern also catches the wiring, such as "../program.js".
              regex: "^\\.\\./",
              allowTypeImports: true,
              message:
                "CLI rules are pure — import other rules, and adapters for types only (AGENTS.md → CLI layering)",
            },
            CLI_IO_OUTSIDE_ADAPTERS_RESTRICTION,
          ],
        },
      ],
    },
  },
  {
    // Steps are the shared workflow pieces commands compose; they never
    // reach up into a command, and they reach the outside world through adapters.
    files: ["cli/src/steps/**/*.ts"],
    ignores: TEST_FILES,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              // Any path into the commands folder, such as "../commands/x".
              regex: "/commands/",
              allowTypeImports: true,
              message:
                "CLI steps never import a command — move what both need into a step (AGENTS.md → CLI layering)",
            },
            CLI_WIRING_RESTRICTION,
            CLI_IO_OUTSIDE_ADAPTERS_RESTRICTION,
          ],
        },
      ],
    },
  },
  {
    // A command never imports another command: shared logic moves down into
    // a step, so a fix lands in one place. Commands reach the outside world
    // through adapters.
    files: ["cli/src/commands/**/*.ts"],
    ignores: TEST_FILES,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              // "./x" names another command in this folder, and any other path
              // into the folder, such as "../commands/x", holds "/commands/".
              regex: "^\\./|/commands/",
              allowTypeImports: true,
              message:
                "CLI commands never import another command — move what both need into a step (AGENTS.md → CLI layering)",
            },
            CLI_WIRING_RESTRICTION,
            CLI_IO_OUTSIDE_ADAPTERS_RESTRICTION,
          ],
        },
      ],
    },
  },
  // Tool-surface boundaries (see AGENTS.md → Module layering): the registry
  // owns tool identity and annotations, and gating is derived from the enabled
  // set — not re-decided downstream.
  // mcp-core outside the group modules: the server factory and prompt
  // orchestrator consume the enabled set. tool-definitions.ts is the sanctioned
  // home of the READONLY_MODE predicate, so it is exempt.
  ...restrictedSyntaxBlocks({
    files: ["src/vault-mcp/mcp-core/**/*.ts"],
    ignores: [
      "src/vault-mcp/mcp-core/tool-definitions.ts",
      "src/vault-mcp/mcp-core/tools/**",
      "src/vault-mcp/mcp-core/prompts/**",
    ],
    restrictions: [...LUXON_OVER_DATE_RESTRICTIONS, ...ENABLED_SET_OVER_READONLY_FLAG_RESTRICTIONS],
  }),
  // The tool and prompt group modules. Same enabled-set rule, plus: tool
  // names live in the registry alone. Per-group name constants were a real
  // duplicate source of truth before the registry replaced them — a local
  // TOOL_NAMES would compile and pass tests while drifting from it.
  ...restrictedSyntaxBlocks({
    files: ["src/vault-mcp/mcp-core/tools/**/*.ts", "src/vault-mcp/mcp-core/prompts/**/*.ts"],
    restrictions: [
      ...LUXON_OVER_DATE_RESTRICTIONS,
      ...ENABLED_SET_OVER_READONLY_FLAG_RESTRICTIONS,
      {
        selector: 'VariableDeclarator[id.name="TOOL_NAMES"]',
        message:
          "Import TOOL_NAMES from tool-registry.js — the registry is the only source of tool names (AGENTS.md → Module layering)",
      },
    ],
  }),
  // The rest of mcp-core/; tools/ and prompts/ carry the same pattern in
  // their own blocks below, because a later block's options replace this one's.
  ...layerImportBlocks({
    files: "src/vault-mcp/mcp-core/**/*.ts",
    patterns: [UPLOADS_TYPES_ONLY_RESTRICTION],
  }),
  // Tool and prompt group modules are sibling surfaces, not a layer stack:
  // neither builds on the other. A helper both need goes in src/utils/ when it
  // is generic, and otherwise in mcp-core/utils/.
  ...layerImportBlocks({
    files: "src/vault-mcp/mcp-core/prompts/**/*.ts",
    patterns: [
      {
        // Patterns match the import string as written, not the resolved
        // path, so they key on the folder segment a sibling specifier
        // actually carries ("../tools/…") — not the mcp-core prefix.
        group: ["**/tools/**"],
        allowTypeImports: true,
        message:
          "prompts/ and tools/ are sibling surfaces — share via src/utils/ when generic, otherwise a module in mcp-core/utils/ (AGENTS.md → Module layering)",
      },
      UPLOADS_TYPES_ONLY_RESTRICTION,
    ],
  }),
  ...layerImportBlocks({
    files: "src/vault-mcp/mcp-core/tools/**/*.ts",
    patterns: [
      {
        // See the sibling block: matched against the written specifier.
        group: ["**/prompts/**"],
        allowTypeImports: true,
        message:
          "prompts/ and tools/ are sibling surfaces — share via src/utils/ when generic, otherwise a module in mcp-core/utils/ (AGENTS.md → Module layering)",
      },
      UPLOADS_TYPES_ONLY_RESTRICTION,
    ],
  }),
  // Lint skips what git ignores, such as build output and other checkouts under .claude/worktrees/.
  includeIgnoreFile(fileURLToPath(new URL(".gitignore", import.meta.url))),
  // sst-env.d.ts is generated but committed, so .gitignore cannot list it.
  { ignores: ["sst-env.d.ts"] },
)
