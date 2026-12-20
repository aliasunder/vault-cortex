import js from "@eslint/js"
import stylistic from "@stylistic/eslint-plugin"
import { defineConfig } from "eslint/config"
import tseslint from "typescript-eslint"
import eslintConfigPrettier from "eslint-config-prettier"

// A rule's options replace rather than merge across overlapping config blocks,
// so any block that narrows the file set has to restate every selector or
// pattern it still wants. The two no-restricted-syntax selector arrays below are
// spread into each such block so a new restriction can't silently lapse in the
// narrower one.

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
const SRC_INFRASTRUCTURE_MODULES = [
  "**/functions/**",
  "**/auth.js",
  "**/client-ip.js",
  "**/jwt.js",
  "**/http-error-middleware.js",
  "**/logger.js",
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
      complexity: ["error", { max: 20 }],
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
  {
    // AGENTS.md → Code style: Luxon DateTime over the native Date API.
    // Tests are exempt — they build Date fixtures for fs interop (utimes)
    // and fake timers.
    files: ["src/**/*.ts"],
    ignores: ["**/__tests__/**", "**/*.test.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...LUXON_OVER_DATE_RESTRICTIONS],
    },
  },
  {
    // Env access goes through the env-var package at the sanctioned read
    // site (config.ts) — never raw process.env scattered through the code.
    files: ["src/**/*.ts"],
    ignores: ["**/__tests__/**", "**/*.test.ts", "src/vault-mcp/config.ts"],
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
    files: ["**/__tests__/**/*.ts", "**/*.test.ts"],
    rules: {
      "@typescript-eslint/consistent-type-assertions": ["warn", { assertionStyle: "never" }],
      "@typescript-eslint/no-non-null-assertion": "warn",
    },
  },
  {
    files: ["sst.config.ts"],
    rules: {
      "@typescript-eslint/triple-slash-reference": "off",
    },
  },
  // Layering boundaries (see AGENTS.md → Module layering): lower layers never
  // import upward or sideways at runtime. Type-only imports are allowed — they
  // are erased at compile time. Tests are exempt (they may compose layers to
  // build fixtures).
  {
    // obsidian-markdown/ is a layer of pure parsers: no I/O, no SDKs, and no
    // runtime imports of other internal modules except the pure utils/
    // helpers the group below re-allows one by one. Naming each helper keeps
    // an I/O helper such as utils/fs.ts out of reach.
    files: ["src/vault-mcp/obsidian-markdown/**/*.ts"],
    ignores: ["**/__tests__/**", "**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "**/vault-operations/**",
                "**/search/**",
                "**/mcp-core/**",
                "**/oauth/**",
                "**/setup/**",
                "**/uploads/**",
                "**/config.js",
                "**/server.js",
                ...SRC_INFRASTRUCTURE_MODULES,
                "**/utils/**",
                // A "!" pattern re-allows what an earlier pattern bans, so each
                // pure helper a parser needs is listed after "**/utils/**".
                "!**/utils/apply-text-edits.js",
                "!**/utils/assert-path-within-max-length.js",
                "!**/utils/batched-text.js",
                "!**/utils/compare-utf8-bytes.js",
                "!**/utils/is-record.js",
                "!**/utils/levenshtein-distance.js",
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
        },
      ],
    },
  },
  {
    // utils/ is generic with zero domain knowledge; type-only imports from
    // infrastructure modules (Logger, config types) are fine.
    files: ["src/utils/**/*.ts"],
    ignores: ["**/__tests__/**", "**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/vault-mcp/**", ...SRC_INFRASTRUCTURE_MODULES],
              allowTypeImports: true,
              message:
                "utils/ has zero domain knowledge — no runtime imports of domain or infrastructure modules (AGENTS.md → utils/ admission)",
            },
          ],
        },
      ],
    },
  },
  {
    // vault-operations/ builds on the parsers and utils only.
    files: ["src/vault-mcp/vault-operations/**/*.ts"],
    ignores: ["**/__tests__/**", "**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "**/search/**",
                "**/mcp-core/**",
                "**/oauth/**",
                "**/setup/**",
                "**/uploads/**",
              ],
              allowTypeImports: true,
              message:
                "vault-operations/ builds on parsers and utils only — no runtime imports of search/, mcp-core/, oauth/, setup/, or uploads/ (AGENTS.md → Module layering)",
            },
          ],
        },
      ],
    },
  },
  {
    // search/ uses the shared parsers — it never reaches sideways into
    // vault-operations/ or up into the protocol layer.
    files: ["src/vault-mcp/search/**/*.ts"],
    ignores: ["**/__tests__/**", "**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "**/vault-operations/**",
                "**/mcp-core/**",
                "**/oauth/**",
                "**/setup/**",
                "**/uploads/**",
              ],
              allowTypeImports: true,
              message:
                "search/ builds on parsers and utils only — no runtime imports of vault-operations/, mcp-core/, oauth/, setup/, or uploads/ (AGENTS.md → Module layering)",
            },
          ],
        },
      ],
    },
  },
  // CLI layering (see AGENTS.md → CLI layering): adapters → rules → steps →
  // commands, with bin, main and program at cli/src/ as wiring. Patterns match
  // the specifier as written, so a sibling import is "./x.js" and an import
  // from another layer carries that layer's folder ("../steps/x.js").
  {
    // Adapters wrap the outside world (Docker, the terminal, files) and import
    // nothing internal, not even another adapter.
    files: ["cli/src/adapters/**/*.ts"],
    ignores: ["**/__tests__/**", "**/*.test.ts"],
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
    ignores: ["**/__tests__/**", "**/*.test.ts"],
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
    ignores: ["**/__tests__/**", "**/*.test.ts"],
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
    ignores: ["**/__tests__/**", "**/*.test.ts"],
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
  {
    // mcp-core outside the group modules: the server factory and prompt orchestrator
    // consume the enabled set. tool-definitions.ts is the sanctioned home of
    // the READONLY_MODE predicate, so it is exempt.
    files: ["src/vault-mcp/mcp-core/**/*.ts"],
    ignores: [
      "**/__tests__/**",
      "**/*.test.ts",
      "src/vault-mcp/mcp-core/tool-definitions.ts",
      "src/vault-mcp/mcp-core/tools/**",
      "src/vault-mcp/mcp-core/prompts/**",
    ],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...LUXON_OVER_DATE_RESTRICTIONS,
        ...ENABLED_SET_OVER_READONLY_FLAG_RESTRICTIONS,
      ],
    },
  },
  {
    // The tool and prompt group modules. Same enabled-set rule, plus: tool
    // names live in the registry alone. Per-group name constants were a real
    // duplicate source of truth before the registry replaced them — a local
    // TOOL_NAMES would compile and pass tests while drifting from it.
    files: ["src/vault-mcp/mcp-core/tools/**/*.ts", "src/vault-mcp/mcp-core/prompts/**/*.ts"],
    ignores: ["**/__tests__/**", "**/*.test.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...LUXON_OVER_DATE_RESTRICTIONS,
        ...ENABLED_SET_OVER_READONLY_FLAG_RESTRICTIONS,
        {
          selector: 'VariableDeclarator[id.name="TOOL_NAMES"]',
          message:
            "Import TOOL_NAMES from tool-registry.js — the registry is the only source of tool names (AGENTS.md → Module layering)",
        },
      ],
    },
  },
  {
    // The rest of mcp-core/; tools/ and prompts/ carry the same uploads/ ban in
    // their own blocks, because a later block's options replace this one's.
    files: ["src/vault-mcp/mcp-core/**/*.ts"],
    ignores: [
      "**/__tests__/**",
      "**/*.test.ts",
      "src/vault-mcp/mcp-core/tools/**",
      "src/vault-mcp/mcp-core/prompts/**",
    ],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              // uploads/ builds on mcp-core/ (the route answers with its
              // write-result text and remedies), so mcp-core/ reads the
              // upload store's types only; the link tool takes its limits
              // from the store it is handed.
              group: ["**/uploads/**"],
              allowTypeImports: true,
              message:
                "uploads/ builds on mcp-core/ — mcp-core/ imports its types only, and the link tool reads its limits from the store (AGENTS.md → Module layering)",
            },
          ],
        },
      ],
    },
  },
  {
    // Tool and prompt group modules are sibling surfaces, not a layer stack:
    // neither builds on the other. A helper both need goes in src/utils/ when it
    // is generic, and otherwise in mcp-core/utils/.
    files: ["src/vault-mcp/mcp-core/prompts/**/*.ts"],
    ignores: ["**/__tests__/**", "**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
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
            {
              // uploads/ builds on mcp-core/ (the route answers with its
              // write-result text and remedies), so mcp-core/ reads the
              // upload store's types only; the link tool takes its limits
              // from the store it is handed.
              group: ["**/uploads/**"],
              allowTypeImports: true,
              message:
                "uploads/ builds on mcp-core/ — mcp-core/ imports its types only, and the link tool reads its limits from the store (AGENTS.md → Module layering)",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/vault-mcp/mcp-core/tools/**/*.ts"],
    ignores: ["**/__tests__/**", "**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              // See the sibling block: matched against the written specifier.
              group: ["**/prompts/**"],
              allowTypeImports: true,
              message:
                "prompts/ and tools/ are sibling surfaces — share via src/utils/ when generic, otherwise a module in mcp-core/utils/ (AGENTS.md → Module layering)",
            },
            {
              // uploads/ builds on mcp-core/ (the route answers with its
              // write-result text and remedies), so mcp-core/ reads the
              // upload store's types only; the link tool takes its limits
              // from the store it is handed.
              group: ["**/uploads/**"],
              allowTypeImports: true,
              message:
                "uploads/ builds on mcp-core/ — mcp-core/ imports its types only, and the link tool reads its limits from the store (AGENTS.md → Module layering)",
            },
          ],
        },
      ],
    },
  },
  {
    ignores: ["dist/", "cli/dist/", ".sst/", "sst-env.d.ts"],
  },
)
