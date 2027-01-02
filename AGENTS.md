# AGENTS.md

Project conventions for AI-assisted development on vault-cortex — for Claude Code and other AI agents.

## What this project is

Remote MCP server exposing an Obsidian vault over HTTPS. One two-target
Dockerfile builds the `ghcr.io/aliasunder/vault-cortex` image: `local`
(`:latest`) is tini plus the MCP server, and `remote` (`:remote`) adds
s6-overlay supervising obsidian-sync beside it (services in `rootfs/`).
Both processes run as UID 1000 (`PUID`/`PGID` adjust it). The image's Debian
base (`node:26-trixie-slim`) is fixed by the glibc versions its native
packages need; the `Dockerfile` comments give them. The reference deployment
(Lightsail, API Gateway, a Lambda authorizer, SST v4), the search pipeline
and the memory layer are described in [ARCHITECTURE.md](./ARCHITECTURE.md).

All solutions must be portable — they can't rely on one-off manual fixes,
hardcoded paths, or user-specific configuration. If it works only on
the author's machine, it's not done.

Design for the Obsidian user. The end user is always an Obsidian user, so
anything that mirrors an Obsidian concept — backlinks, outgoing links, orphans,
the graph, tags, properties, daily notes — must match what Obsidian itself does.
At minimum, recognize every form Obsidian recognizes; behavior that is a strict
subset of Obsidian's is a bug, not a limitation. For link resolution
specifically, that means all of Obsidian's link styles (`[[wikilink]]`,
`[[wikilink|alias]]`, `[[wikilink#heading]]`, `![[embed]]`, `[md](path.md)`,
`![alt](image.png)`),
links in frontmatter properties (e.g. `related:`), and all three "New link
format" modes — shortest path, path from vault folder, and path from current
file (including relative `../` paths).

## Structure

The tree lists the main folders, a few root files, the loose files in `src/`
and `src/vault-mcp/`, and single-file folders. A folder's comment says what
belongs in it; run `ls` on the folder for its modules. A module is named there,
without `.ts`, or gets its own line only to state something its name does not
show, so most new modules add nothing here. Test folders appear only when
their harness needs explaining. Routine files (READMEs and other top-level docs,
compose files, tool configs such as `package.json`, `tsconfig.json`, and
`eslint.config.ts`, and the `.github/`, `.devin/`, and `.husky/` folders) are
left out.

```text
server.json # MCP server registry manifest
render.yaml # Render Blueprint; stays at the repo root, the only place Render reads it
Dockerfile # Two-target build: local (default) + remote
.claude/ # Committed dependency hooks (the rest is gitignored): settings.json runs hooks/install-deps.sh for Claude Code, and other clients can opt in through hooks/prepare-command.sh
obsidian-headless/ # Lockfile-pinned obsidian-headless Sync CLI for the :remote image
rootfs/ # Container filesystem overlay for the :remote image: s6 init chain and services in etc/s6-overlay/, and usr/local/bin/get-sync-token, an in-container terminal sign-in to Obsidian that prints the Sync token for .env
templates/memory/ # About Me/ memory file templates for new vaults
deploy/ # End-user quickstarts (no clone needed): local/ and remote/ (guide, compose file, .env.example), render/ and railway/ (one-click guides; the Railway template definition lives in CONTRIBUTING.md)
assets/ # Not shipped in Docker
scripts/ # Dev and ops helpers (not shipped in Docker); most open with a header comment saying what they do
  deployment-env.ts # Loads ~/.config/vault-cortex/.env; shell variables override its values
  instance-env.ts # Derives PUBLIC_URL for manual deploys (npm run lightsail:up) the same way sst.config.ts and deploy.yml do, or the Lambda authorizer rejects tokens
  tool-surface-capture.ts # Boots one server per settings combination for the tool-surface snapshot test, size report, and LobeHub manifest; a new setting that changes which tools are listed, or their words, goes in its SURFACE_AXES or SURFACE_COMBOS
  obsidian-tag-oracle.ts, generate-body-tag-vectors.ts, compare-body-tags-random.ts # Check body tags, stored links, the %% comment rule and the heading rules against Obsidian's own parser (see CONTRIBUTING.md → Upgrading remark-parse)
cli/src/ # npx vault-cortex CLI, run on the host: bin (entry) → main (wiring) → program (Commander); layers under "CLI layering"
  adapters/ # The outside world: Docker, files, prompts, the clipboard, the Obsidian API
  rules/ # Decisions and text, no I/O
  steps/ # Workflow pieces that commands compose
  commands/ # A module per command, except that lifecycle holds start, restart, logs and down
  __tests__/integration/ # Interactive flows in a real PTY, with fake docker and xclip binaries in fixtures/
src/
  logger.ts # Root logger (structured JSON, source location)
  auth.ts # Auth helpers shared by the Lambda authorizer and vault-mcp/
  jwt.ts # Minimal HS256 JWT sign and verify for the Lambda authorizer and the OAuth server
  utils/ # Generic helpers with no domain logic (admission rules under Module layering)
  functions/authorizer.ts # Lambda: validates the static token or a JWT on every protected route
  functions/clients/ssm-parameter-store.ts # Client for AWS SSM Parameter Store, where the authorizer reads the server token
  __tests__/integration/ # Server tests over real HTTP through the SDK Client, booted by test-harness over fixtures/vault/; see "Integration tests — when to add"
  __tests__/docker/ # Boot tests of the built images; see "Image boot tests — when to add"
  __tests__/embedding/ # Embedding tests; see "Embedding tests — when to add"
  __tests__/upgrade/ # Upgrade tests; see "Upgrade tests — when to add"
  vault-mcp/
    server.ts, config.ts # Entry point and env-var loader
    obsidian-markdown/ # Pure parsers and transforms with no I/O (pdf-engine excepted)
    vault-operations/ # Vault read, write, and patch; notably vault-filesystem (base I/O), stored-path (path checks on the names entries are stored under), sync-client-record (the Sync client's list of files), version-history/ (the earlier text of each changed file, and its restore)
      pdf-*.ts # One shared child parses PDFs and images: PDF text reads, raw page images, image fits and deferred indexing
    http/ # HTTP code any route or entry point can use; notably utils/page-html (the document that pages share, with its content policy, and their token field), utils/form-scripts (the browser code their forms share)
    mcp-core/ # MCP protocol surface; notably mcp-routes (the guards and the choice of handler), session-handler (the 2025 protocol's sessions), sessionless-handler (protocol 2026-07-28), mcp-server-factory (each client's server), server-metadata (the instructions and description every client gets)
      tools/ # One <domain>-tools module per data-layer domain, and what they share
      prompts/ # One <name>-prompt module per prompt, and what they share
      utils/ # What tools/, prompts/ and the modules above share
    search/ # SQLite FTS5, hybrid search, file watching, embedding; notably search-row-text (a file's search row and deep parts), task-tag-texts (the stored text of tasks and tags, and their ranking), search-retrieval (a hybrid search's database reads)
    oauth/ # OAuth 2.1: the provider, the route modules and the endpoint handlers; apps/ holds who is asking, sign-ins/ a sign-in from request to tokens, owner-page/ the open copies of the owner's sign-ins page and the member secrets it makes
    setup/ # Setup mode (browser sign-in to Obsidian Sync while the :remote image has no working token); setup-server is its entry point
    uploads/ # Upload links
```

### Module layering

The `vault-mcp/` tree is organized in dependency layers — the leaf layer
`src/utils/` → `obsidian-markdown/` parsers → I/O and use-cases
(`vault-operations/`, `search/`) → protocol (`mcp-core/`, `oauth/`, `setup/`,
which share `http/`) → `uploads/` → wiring (`server.ts`).
A module's folder is decided by **what it depends on**, not just its topic:

- **`obsidian-markdown/`** — pure parsers/transforms over Obsidian's file
  formats (frontmatter, lines, headings, callouts, links). **No fs, no SQLite,
  no MCP**; they take strings/lines and return data or transformed strings, so
  they're trivially unit-testable. A pure parser of any Obsidian format belongs
  here, whether the format is markdown, YAML or JSON: `canvas.ts` parses
  [JSON Canvas 1.0](https://jsoncanvas.org/spec/1.0/).
  - **Fences and comments:** `lines.ts` is the single home of the
    [CommonMark §4.5](https://spec.commonmark.org/0.31.2/#fenced-code-blocks)
    fence state machine and of the `%%` comment rule for every reader that
    walks a note line by line.
    - Code that reads headings, tasks or memory entries calls `findLineKinds`
      or `advanceLineState`.
    - Code that reads links calls `classifyLines`, which tracks fences only,
      because Obsidian also stores links inside comments.
    - Never add `$$` math blocks to `advanceLineState`: a stray `$$` would hide
      every heading and task below it.
  - **PDF engine exception:** `pdf-engine.ts` is the one module in this folder
    with side effects: it resolves `pdfjs-dist` paths from disk and sets the
    pdfjs build unpdf uses for the whole process. It stays here as the
    bootstrap for the `pdf.ts` extraction pipeline.
  - **Dual-format task mutations:** `tasks.ts` reads **and writes** both emoji
    signifiers (`✅`, `📅`, `⏫`) and Dataview inline fields
    (`[completion:: date]`, `[priority:: high]`). A mutation that removes a
    field strips both formats, or a Dataview task keeps an orphaned field. The
    format is a parameter; `vault-operations/task-format-config.ts` reads it
    from the user's Tasks plugin settings, and from the plugin's defaults
    (emoji) when `.obsidian/` is not synced to the server.
- **`vault-operations/`** — everything that reads/writes the vault.
  `vault-filesystem.ts` is the base I/O primitive (atomic writes, path-safety,
  read/list/delete); `vault-patcher`, `mover`, `tag-renamer` and `memory-store` are
  use-cases composing it with the parsers. The line between
  `vault-filesystem.ts` and `utils/fs.ts` is **policy vs. adapter**: `utils/fs.ts`
  holds only policy-free `node:fs` wrappers (`readFileOrNull`,
  `readDescendantEntriesOrNull`, `statOrNull`), while anything that encodes
  _how the vault is written or guarded_ — the atomic-write strategy,
  vault-root path-safety, the `vaultFs` data API — stays in
  `vault-filesystem.ts`, even when it would work on any file, as an atomic
  write does.
- **`mcp-core/`** — the MCP protocol surface.
  - **`tool-registry.ts`** holds every tool's wire name, feature group and MCP
    annotations in one leaf module with zero imports, so config validation and
    tests read it without loading the tool layer.
  - **`tool-definitions.ts`** computes the enabled tool set by filtering the
    registry through one AND-chain of predicates: group flags
    (`MEMORY_ENABLED`, `FILE_TOOLS_ENABLED`, `VERSION_HISTORY_ENABLED`),
    `UPLOAD_LINKS_ENABLED`, the note write tool that a restore depends on,
    read-only mode via each tool's own `readOnlyHint`, and the subtractive
    `DISABLED_TOOLS` list. Each group registers through its gated
    `registerTool`, which skips disabled names and injects the annotations. A
    new gating axis is one new predicate, never new branching in group modules.
  - **`utils/tool-availability.ts`** says how text may name a tool, given the
    enabled set: `isToolEnabled`, `whenToolEnabledText` and
    `formatEnabledToolList`. Tool descriptions, prompt steps and the server's
    metadata all build on it, so a cross-reference disappears whenever its
    target does.
  - **Tool group modules** (`tools/`) are self-contained: one register function
    and its data-layer imports, with tool names from the registry and
    `safeHandler` / `safeHandlerContent` from the registration context.
    `tool-helpers.ts` holds the registration plumbing and the `format*`
    helpers for result text built per call. The text after a write (its
    confirmation, then any advisories) is built with
    `utils/write-result-text.ts`, because `PUT /upload` returns it too.
    `tool-description-text.ts` holds description text that two or more tool
    groups state in the same words; text only one group states stays in that
    group's module.
  - **Tool handlers stay thin**: schema, wire mapping (snake_case ↔ camelCase),
    one data-layer call, and content-block/JSON formatting. Multi-step
    composition — filtering, counting, pagination, dispatching across parsers
    and I/O — is a _use-case_ and belongs in `vault-operations/`
    (`version-history/list-versions.ts` is the worked example). The
    smell: a handler importing a parser to orchestrate between two data-layer
    calls; the fix is a use-case module, not a bigger handler.
  - **Prompts** mirror the tools: `prompt-definitions.ts` composes
    `PROMPT_NAMES` from the modules in `prompts/`, and `prompt-helpers.ts`
    holds what they share, including `wrapWithDataMarkers`, which wraps vault
    content in `<vault-content>` tags so the model treats it as data.
- **`search/`** — SQLite FTS5 + sqlite-vec index, embedding pipeline, file watcher.
- **`oauth/`** — the OAuth 2.1 server (distinct from the shared `src/auth.ts`
  token utilities).
- **`setup/`** — the `:remote` image's setup mode (ARCHITECTURE.md → Setup
  mode). A sibling surface to `oauth/`, not a layer below it: builds on
  `config.ts`, `src/auth.ts`, `http/` and `utils/`; nothing lower imports it
  (lint-enforced).
- **`http/`** — HTTP code any route or entry point can use. It builds on the
  loose files and `utils/` in `src/`, never on a domain folder, `config.ts` or
  `server.ts` (lint-enforced).

Three rules keep this honest:

- **Dependency direction.** `utils/` depends on nothing internal (the leaf
  layer). `obsidian-markdown/` imports only the pure `utils/` helpers its lint
  block re-allows by name, never an I/O helper such as `utils/fs.ts`;
  re-allow another pure helper when a parser needs it, rather than copying
  it. `vault-operations/` and `search/` depend on those, and neither imports the
  other at runtime;
  `mcp-core/` depends on every layer below it and on the types in `uploads/`
  above it; the wiring depends on everything.
- **Group operations by shared dependency layer, not by topic.** A domain's
  operations live together only when they share a layer: asset read + browse
  are both filesystem work, so both sit in `vault-operations/`. Task list
  (a SQL query — lives with the queries in `search/`) and task update (a file
  mutation — `task-mutations.ts`) stay apart, and so do note search and note
  mutations.
- **Top level is wiring only.** Folders are domains; the only loose files at
  `vault-mcp/` are the entry point (`server.ts`) and its `config.ts` — the
  setup-mode entry point stays inside `setup/`.

The dependency-direction rule is lint-enforced per folder, type-only imports
and tests exempt.

**Tool-surface rules are lint-enforced too,** and each error names the fix. In
`mcp-core/`, lint bans `config.readOnlyMode` outside `tool-definitions.ts`,
runtime imports between `tools/` and `prompts/`, and a local `TOOL_NAMES` in
either folder.

Before editing these lint rules, read the comments in `eslint.config.ts` on
how an overlapping block replaces a rule's options and how import patterns
match the specifier, and confirm any new rule fires on a deliberately added
violation.

**Judge a structure as the person who will work in it.** Before settling a
folder's layout, a file's name or a module's split, read the listing that
results without this change's context and answer four questions: what does the
folder do, which file would I open for a given task, what kind is each file,
and where would a new one go. A structure that passes lint and fails that
reading is not done. What a tool can enforce decides how a rule is checked,
never what the rule is.

**A file's name and folder show what kind of file it is.** This covers every new
file and every file a change already touches. A move that needs a new folder is
a pull request of its own, never part of a behaviour change. Lint
checks the handler, route and page endings, where middleware and pages go, and
that `utils/` and `pages/` never import the folder above them.
`npm run lint:structure` checks where files sit and how many files use a helper.

- **Main logic** stays at the top of the folder, or, when the folder covers more
  than one subject, goes in a subfolder named for its subject (`oauth/apps/` for
  who is asking, `oauth/sign-ins/` for what a person approved). A capability
  folder has its own rule (below). A file is main
  logic when it is a step you would name while explaining to a newcomer how the
  folder does its job. In `oauth/`, checking an app's document against the rules
  is such a step, and telling whether an IP address is public is a detail inside
  one.
- **Request handlers** (`-handler`, `-handlers`) and **functions returning a
  `Router`** (`-routes`): the top of the domain folder.
- **Express middleware:** `http/middleware/` when any route can use it, else the
  domain's `middleware/`.
- **Pages:** the domain's `pages/`, ending `-page`.
- **Service wrappers:** the domain's `clients/`, named for the service.
- **SQL:** the domain's `db/`, ending `-store` for a table's reads and writes; a
  schema or database file is named for what it sets up.
- **What other folders depend on, in a capability folder:** its `contract/`,
  ending `-contract`.
- **What start-up calls to build a capability:** its `factory/`, ending
  `-factory`.
- **Helpers without Express:** named for their function and placed by kind, as
  the table below says; `http/utils/` holds the ones any route can use.
- **What the Lambda shares:** `src/`, outside `vault-mcp/`.

**What kind a function is decides where it lives.** Two facts decide most
kinds: what the header sentence of the function's file says that file is for,
and who imports the function. An importer is a production file with a
runtime or a type import. The first row that fits decides.

| Kind                          | Test                                                                             | Home                                                                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Tool operation                | A tool or prompt handler, a route or a page calls it to do what its caller asked | In a capability folder, its own file at the root, named for it; elsewhere, its module's namespace (Export style)     |
| Step of the main logic        | You would name it while explaining how the folder does its job                   | Where "Main logic" above puts it, also with one importer                                                             |
| Part of a module's stated job | It is no tool operation, and the module's header sentence covers it              | That module, exported only when another file imports it                                                              |
| Generic primitive             | It clears the `src/utils/` admission below                                       | `src/utils/`                                                                                                         |
| Private helper                | No header covers it, and one file uses it                                        | Inside that file, not exported                                                                                       |
| Domain util                   | No header covers it, and two or more files of one domain import it               | The domain's `utils/`, imported inside the domain or by a layer above it                                             |
| Shared domain building block  | Files of two or more domains need it, and it carries domain knowledge            | HTTP code: `http/`, as above. Anything else: the lower layer's module that owns the concept, never a `utils/` folder |

- Wrong: a compression helper in `version-history/utils/` that one file imports.
- Right: private functions of the module that stores the texts.
- If folding a function into its one caller would make that file's header need
  an "and", the function is a step: it gets a named file where "Main logic"
  puts it.

**A folder's listing says what a tool calls, what kind each file is, and how
the rest relates,** before any file is opened. Every folder directly under
`vault-operations/` is a capability folder, except `utils/` and `__tests__/`,
and `version-history/` is the model.

- **The root holds only tool operations:** one file per operation, named for it
  and exporting it by its full name (`restore-version.ts` exports
  `restoreVersion`). A tool or prompt handler, a route or a page imports it.
- **`contract/` holds what other folders depend on:** the types they are handed
  or get back, the errors they catch and the constants their texts quote. Each
  file ends `-contract` (`change-recorder-contract.ts`), exports no function
  and imports nothing from the folder's other subfolders. The result type of
  one operation stays in that operation's file (`RestoreResult` in
  `restore-version.ts`).
- **`factory/` holds what start-up calls to build the capability.** Each file
  ends `-factory`, exports one `create…` function
  (`version-history-factory.ts` exports `createVersionHistory`) and is imported
  by `server.ts`. It opens what the capability keeps open and joins its parts.
  How a part works stays in that part's subfolder, also when a `create…`
  function builds the part (`createHistoryReader` in `reading/`).
- **Every other file is how the capability works inside,** in a subfolder named
  for its subject (`reading/`, `recording/`, `retention/`) or its kind (`db/`,
  `utils/`).
- **Other folders import the root, `contract/` and `factory/`, and nothing
  else,** type-only imports included (lint-enforced; tests exempt).
- `npm run lint:structure` checks the three places.
- Wrong: the factory and the contract at the root beside the tool operations,
  told apart by a list in a script.
- Right: `factory/version-history-factory.ts` and
  `contract/change-recorder-contract.ts`, whose place and name say it.

**`src/utils/` admission:** a helper belongs here only if it is **generic with zero
domain knowledge** (no vault, Markdown, MCP, HTTP or sign-in concepts) **and**
clears one of two bars:

- **(1) It removes real duplication** — already called from two or more domains
  (`describeError`, `readFileOrNull`).
- **(2) It's a complete, standalone primitive** — you could name, describe, and
  test it without mentioning any caller or the vault, and it would look at home in
  a standard library (`mapWithConcurrency` — a bounded-concurrency async map). This
  bar admits a helper that only one domain uses, through the structure check's
  named list; bar (1) does not.

Premature-abstraction guard: if the only way to explain the helper is "the part of
`someFunction` that does X," it fails bar (2) — it's a _fragment_, not a primitive,
so keep it private until a second caller appears. Markdown logic is domain — it
goes in `obsidian-markdown/`, never `src/utils/`.

**Export style** depends on what kind of module it is:

- **Operation / data-layer modules** — anything that performs vault or index
  operations, tool-operation files excepted — export a **single namespace
  object** so call sites self-document which module an operation belongs to:
  `vaultFs.readNote(…)`, `vaultPatcher.patchNote(…)`, `mover.moveNote(…)`.
  One operation is enough for a namespace. Stateful modules use a
  **factory-closure** returning that object (`createSearchIndex`,
  `createMemoryStore`), so prepared statements / caches live in the closure.
  The `search/` query modules instead export functions that
  `createSearchIndex` returns.
- **Parser, small-helper, and config-reader modules** — the
  `obsidian-markdown/` parsers (`frontmatter`, `headings`, `callouts`,
  `lines`), `utils/`, and the config readers (`daily-notes`,
  `task-format-config`, `template-config`, `trash-config`) — export
  **named functions**. The shape tracks whether a module _performs
  operations_ (→ namespace) or _parses/reads configuration_ (→ named),
  **not** whether it does I/O: the config readers read files and still use
  named exports.
- **`links.ts` is the deliberate edge case** — a pure parser that nonetheless
  exports a single `links` namespace to keep link recognition private behind
  position-safe methods.

`vault-filesystem.ts` illustrates the nuance within one module: its high-level
data API is grouped under `vaultFs`, but its low-level shared primitives
(`resolveSafePath`, `atomicWriteFile`, `pruneEmptyParents`, …) are **named
exports** — infrastructure consumed à la carte by other modules, not part of the
vault data API.

### CLI layering

`cli/src/` follows the same rule as the server: a module's folder is decided by
what it depends on. `bin.ts`, `main.ts` and `program.ts` are the wiring and the
only loose files.

- **Runtime imports point down:**
  - `adapters/` imports nothing internal.
  - `rules/` imports only other rules.
  - `steps/` imports rules, adapters and other steps.
  - `commands/` imports all three.
- **Type-only imports cross any layer,** as in the server: `rules/` takes the
  `Mode`, `DaemonStatus` and `PublishedPort` types from `adapters/docker.ts`.
- **Shared logic moves down.** When two commands need the same step, it goes
  in `steps/`, never in one command for the other to import. A step can also
  hold one command's sub-flow that is too large for the command's file, as
  `instance-identity` does for init. A message or command line two modules
  print goes in `rules/messages.ts` (`vaultCortexCommand` builds every
  `npx vault-cortex@latest …` line outside the `.env` blocks synced from
  `deploy/*/.env.example`).
- **Pure decisions stay out of prompts.** A rule returns its decision as data
  (`decidePort`), and a step acts on it, so `--yes` and the interactive flow
  share one decision.
- **Export style** follows the server's test: a module that performs
  operations (runs or removes a container, writes a file, prints to the
  terminal) exports one namespace object (`envFile`), or a factory returning
  one (`createDockerRunner`, `createPrompts`), and a module that only
  decides, asks or reads exports named functions.

Lint enforces the direction: `eslint.config.ts` has one
`no-restricted-imports` block per CLI folder, and every folder but `adapters/`
also bans `node:fs`, `node:child_process` and `@clack/prompts`. Tests are
exempt.

## Logging

The root logger in `src/logger.ts` writes structured JSON to stdout and stderr.
[DEPLOY.md → Filtering with jq](./DEPLOY.md#filtering-with-jq) names the main
fields. Part of a line:

```text
{"message":"read note","source":"vault-filesystem.ts:67","tool":"vault_read_note","path":"Plan.md"}
```

**Logger chain — context flows via `.child()`:**

```text
root logger (src/logger.ts)
  → session logger, 2025 protocol (mcp-core/session-handler.ts):
    logger.child({ sessionId, clientIp, approvedBy })
  → HTTP request logger, protocol 2026-07-28 (mcp-core/sessionless-handler.ts):
    logger.child({ httpRequestId, signInId, clientName, clientIp, approvedBy })
    → under either, request logger: .child({ requestId, tool })
      → passed to data-layer functions as required `logger` param
```

- `approvedBy` is present only when a `MEMBER_SECRETS` entry approved the client
- Child props may be **function-valued** — resolved fresh on every emit.
  Use `() => value` for context that doesn't exist at child-creation
  time (the session logger's `sessionId` is generated by the SDK
  transport only while it handles the initialize request)
- The gated `registerTool` (`mcp-core/tool-definitions.ts`) creates a **request
  logger** per tool call, adding `requestId` (the SDK's
  `requestContext.mcpReq.id`) + `tool` name, and passes it to the handler. Each
  prompt handler creates its own, with `prompt` in place of `tool`
- Background modules (`file-watcher`) take the logger through their entry
  point. Startup wiring in `server.ts` has no request context, so it passes
  the root logger

**Two-arg `(params, logger)` pattern:**

All data-layer functions take named params and a **required** logger:

```typescript
vaultFs.readNote({ vaultPath, path }, reqLogger)
memoryStore.getMemory({ vaultPath, file, section }, reqLogger)
search.hybridSearch({ query, filters }, reqLogger) // search: the SearchIndex on ToolRegistrationContext
```

**Log levels:**

| Level   | Meaning                                       | Alert-worthy? |
| ------- | --------------------------------------------- | ------------- |
| `error` | Something is broken — needs investigation     | Yes           |
| `warn`  | Unexpected but not broken (bad client input)  | No            |
| `info`  | Normal operations (tool calls, reads, writes) | No            |
| `debug` | Verbose tracing (file watcher, dev only)      | No            |

**info vs debug boundary:** one summary line per tool call or lifecycle event
(startup, shutdown, an indexing pass) is `info`. One line per file, from the
file watcher or while a start indexes the vault, is `debug`; a failure is
`warn` or `error`.

**Log content and security:**

- Never log PII, credentials, tokens, or secrets — not in messages,
  not in structured fields, not in tests (fake fixtures only). Log
  identifiers (`sessionId`), never identity payloads such as an account
  email or name. A member's name (`approvedBy`) is the exception: the
  operator picks it, and each deploy `.env.example` says it is logged.
- Pass field values as they are: the logger caps every string it logs.
- Redact by destructuring the sensitive keys out:
  `const { password, token, ...safe } = payload`. Keep the payload typed
  (no `any`), and never `delete` keys from a copy.
- If a child-process command contains sensitive values, catch a failure
  at the call site and log a sanitized description. A rethrow must be a
  new error without `{ cause }`: the original message, and any cause chain
  carrying it, expose the full command.
- Layer-appropriate messages: internal/data-layer functions describe
  what went wrong in their own domain and never name API surfaces
  (tool names, routes) or prescribe caller-level remediation.
- Log full detail internally, return generic messages externally —
  error responses to clients never include the server's own paths,
  stack traces, or implementation state. A Node error's paths reach the
  client vault-relative, because the tool and prompt boundaries rewrite
  them (`describeErrorRelativeTo`), so a wrapper passes the Node error as
  `cause` and never copies its message into its own. Errors the server
  throws itself keep their text, since they can quote the caller's input
  (a refused absolute path stays absolute in its message).
- `/healthz` needs no sign-in, so never add deployment settings or host
  details to its response. The full server returns `{ ok: true }`, and
  setup mode adds `mode: "setup"` so the setup page can tell when the full
  server is back.

## Platform

The server runs in Linux Docker — even on Windows and macOS, Docker
Desktop runs a Linux VM internally. Path operations (`relative`,
`join`, `basename`) produce POSIX separators (`/`) in all deployment
paths; `WINDOWS_MODE=true` handles Docker Desktop's WSL2 bind mount
limitations (no hard links, polling for file watching) but does not
change path separator behavior. Native Windows execution (without
Docker) is not a supported deployment and would break path handling
throughout the codebase.

## Dependency setup for agent commands

Before integrating agent command setup, read [Agent command setup](./CONTRIBUTING.md#agent-command-setup).

## Code style

<!-- distilled from vault Reference/code-standards-* on 2026-12-29; refresh (merges, keeps hand edits): run the sync-code-standards skill -->

These rules are authoring guidance, not a review checklist. Apply them
while writing, not after, and only after the design step they cannot
replace: before adding to or splitting a function, a module or a doc
section, read what that unit is responsible for and who it serves (its
docstring, its header comment, the section's lead), write that sentence
when it is missing or says only "helpers" or "shared", and judge the
change against it. A change that does not fit goes to the unit that owns
it, or the sentence changes and the change says so. The rules below
constrain a unit's shape once its responsibility is known; none of them,
DRY included, can say what a unit is for, and a rule or a reviewer's
finding applied without that answer produces units that exist only to
satisfy it.

- Wrong: a delete core that switches on which wrapper called it so the
  two wrappers can share one kind check, and a word table that templates
  two tools' descriptions because their sentences differ by a noun.
- Right: each wrapper checks its own kind and the core's docstring says it
  deletes a canonical path, and each tool states its own description.

`eslint.config.ts` enforces this subset:

- No `function` declarations, and `type` over `interface`.
- No `any` or `!` non-null assertions, and no `as` casts other than
  `as const`.
- No nested ternaries, and no `else` after `return`.
- No single-character identifiers (lint allows `i`, `a`/`b`, `k`, `_`).
- No empty `catch {}` blocks (lint does not flag `.catch(() => {})`).
- A blank line between a declaration and the guard that consumes it.
- Function complexity at most 20, and control statements (`if`, loops,
  `switch`, `try`) nested at most 4 deep within one function.
- In `src/` only: no `console`; Luxon over `Date` and no `process.env`
  member access outside `config.ts` (tests exempt). The rule misses a
  destructured `import { env } from "node:process"`, which `logger.ts` uses
  and `pdf-extractor.ts` uses for the environment allowlist handed to the
  PDF child.
- The Module layering bans (layer imports, `config.readOnlyMode`, a local
  `TOOL_NAMES`).

The rest are the author's responsibility at write time.

### Tooling and project defaults

- TypeScript strict mode. `node:` prefix for built-ins. Explicit return
  types on exports. Zod for MCP tool schemas.
- Call only built-ins that exist in every Node version the code runs on:
  26 for the server, 24 for the Lambda authorizer and the modules it
  imports, and 22.12 for the CLI.
- Factory/closure pattern for stateful modules (see `search-index.ts`);
  export style is under "Module layering" above.
- Luxon `DateTime` over the native `Date` API (`DateTime.now()`,
  `.toISO()`, `.toISODate()`, `.toUnixInteger()`); no manual millisecond
  arithmetic or `setDate()` mutation. A date in a format the user set in
  Obsidian goes through `formatObsidianDate` (`moment-format.ts`), the one
  module that imports `moment`.
- Standalone scripts are TypeScript (`.ts`, tsx-compatible), never
  `.mjs`/`.js`; `scripts/` meets the same bar as `src/`.
- Default-on features get an explicit sentinel off switch
  (`SYNC_CONFIGS=none`), never empty/unset semantics: the sentinel is
  greppable and keeps `${VAR:-default}` compose interpolation working.
- Public config switches are named for the user's mental model
  (`READONLY_MODE`, the term users search for), not internal symmetry
  (`WRITE_TOOLS_ENABLED`).
- Pin what must match across machines: overrides to exact versions; a dev
  tool used locally and in CI to one version plus each platform's archive
  SHA-256, verified on first download, never a package manager's current
  version or an npm wrapper fetching an unverified binary.
- Vet a new dependency (maintainers, releases, downloads) before adopting
  it; at negligible adoption with a small core, write it locally.
  Established high-adoption libraries are exempt.

### Naming

- Values are named for what they are: `availableHeadings` not
  `available`, `searchText` not `needle`, `filesIndexed` not `count`.
  This holds everywhere, including callback params (`entry` not `e`),
  SQL aliases (`element` not `je`) and loop variables. A placeholder
  (`row`, `item`) fails whenever a domain noun exists.
- Category constants name the domain contrast they represent
  (`CONCRETE_STATUSES`, not `ALL_REAL_STATUSES`), and pipeline
  intermediates keep the domain noun on every step (`statusInput` →
  `statusValues` → `expandedStatusValues`).
- Alias generic destructured keys with their source when the use sites
  do not show the destructure (`{ on: modifiedOn }` from
  `filters.modified`). Bare keys are fine when self-describing or when
  every use stays nearby.
- Functions are named for their point. Side-effect functions say what
  they do (`collectWikilinksFrom` not `collect`); value-returning
  functions name the return (`getPdfEngine`, not `ensurePdfEngine`);
  converters go input noun → output noun. No trailing `Of`
  (`laneRecordOf` → `findLaneRecord`); rename an existing one only when a
  change already touches it. A docstring never excuses a vague name.
- An exported name reads complete at its call site, and the file's name never
  stands in for part of it: `restore-version.ts` exports `restoreVersion`, never
  `restore`. A private function may leave out what its file's name already
  says.
- A function that acts and also returns a value returns an object whose field
  names the value (`{ nameAdvisories }`, `{ needsRetentionPass }`), or is named
  for what it returns. It never returns a bare boolean or array.
- One word means one thing within a folder. Use the domain's word for each act
  (a change is recorded, its earlier text is stored, an operation is pruned),
  never an everyday stand-in (`keep` for all three), and never one name
  for two things at two layers.
- Booleans are named for the affirmative state: `hardLinksSupported: false`,
  never `hardLinksUnsupported: true`. Guard booleans name the action they
  control (`needsStatusFilter`). A double negative is a smell.
- No planning-session coinages in identifiers; sweep new identifiers
  before landing.
- Wire names (`snake_case`) and internal names (`camelCase`) are two
  layers mapped at the handler boundary; see "MCP naming conventions".

### Structure and control flow

- Early return from the simpler branch so the main path flows linearly;
  in loops, `if (cond) { …; continue }` over `if/else if` chains.
- `while (condition)` over `for (;;)` + `break` when the exit condition
  fits the loop head.
- Never a chained ternary or a `let` assigned through if/else branches:
  one `if … return` per branch in a small helper, or one named const per
  step.
- Extract a multi-clause condition into a named boolean:
  `if (hasDeletedNotes)` over
  `if (deletedPaths.length > 0 && deleteVectorsForNoteStmt && …)`.
- Blank lines separate logical sections inside a function; a comment
  never glues onto the previous statement.
- Block bodies `{}` for any multiline function response; expression
  bodies only for trivial one-liners.
- Break nested composition into named steps at about two nesting levels
  (`[...new Set(items.flatMap(transform))]` becomes two named consts); a
  single `items.map(f)` stays inline.
- Extract multi-step `.map()`/`.reduce()` callbacks into named functions
  when they build intermediates or nest chains; name non-trivial
  `.filter()` predicates. Conditional spreads and `.filter(Boolean)`
  assembly are both fine; don't convert one to the other.
- Named params when a positional value hides its role at the call site,
  even for one literal; always above two args or for adjacent same-typed
  args. Keep a clear one- or two-arg call positional.
- A boolean mode param means the function does two things: split it;
  the caller owns the gating.
- A parameter takes the general shape when it costs the same as the
  special case: a maximum heading level over a top-level-only switch. A
  tool input with only two meanings (`replace_all_occurrences`) stays a
  boolean.
- A function marked `eslint-disable-next-line complexity` takes no new
  branch, and a function that a new branch pushes over the limit gets no
  new disable. Split out the part being changed first, in its own commit.
- Decomposition must earn its seams; DRY targets shared decisions, not
  repeated text. A one-expression SDK or Zod wrapper stays inline; a
  parameter a function only forwards is a wrong seam (compile config into
  a closure); files that only import each other need an independent
  consumer.
- A helper copied into a second file is real duplication: before pushing,
  search for the body of each helper the PR adds.
- Plain values over thunks: when every caller passes
  `() => alreadyComputed`, accept the value.
- Named records over positional tuples (`{ start, end }` over
  `[start, end] as const`) and named locals over cryptic sub-expressions,
  where it helps a line read on its own; this is judgment, not mechanical
  extraction.
- Named constants over bare mode, permission and other magic literals,
  with the one-line why at the definition; scope constants to where they
  are used.
- Platform built-ins over hand-rolled parsing: check the stdlib (static
  `URL.parse`) before `split`/slice/regex over URLs, paths, headers or
  dates. With no built-in parser, compare exact values; use a
  doc-commented regex with named groups only when values genuinely vary.
- Cut user-visible text on whole graphemes: apply a code-point limit,
  then back up to the start of any grapheme the cut splits
  (`Intl.Segmenter`); never slice UTF-16 units. Internal byte caps only
  need whole code points.
- Cross-process locks use a kernel-released primitive (`flock`), never a
  lock file with a takeover; in-process concurrency uses the language's
  own primitives.
- A module reads top to bottom in the order the work happens: leaf
  helpers before their callers, and one place that owns each queue,
  lifecycle and outcome.
- Prefer simple over clever; working is the floor, not the bar. Before
  settling, ask whether fewer moving parts and fewer lines do the job.
  Each line says what it does on its own.

### Immutability and data flow

- `const` by default; no unjustified `let`. Prefer the immutable methods
  (`toSorted`, `with`, `at(-1)`) and stage multi-step work as named consts
  or pure helpers. A `let` that is necessary (caching, parser state) gets
  a comment saying why. Readability gates any refactor toward a more
  functional shape.
- Never disguise mutation as a fold: a `reduce` that mutates its
  accumulator (`acc.push(…)`, then `return acc`) is banned. A genuine
  immutable fold returns a new value each step; a plain commented
  `for…of` loop carries inherently sequential state (a parser threading
  line-by-line state). A map plus a named sum is not a reduce.
- A helper never mutates its inputs, and its signature says so: type
  collection params as `ReadonlyArray`, `ReadonlySet` or `Readonly<T>` and
  return new values. A `const` local collection may be mutated in a plain
  `for…of` loop.
- LLM-facing wire contracts omit an optional field whose absence is
  unambiguous; no always-present zero placeholders. Keep a field when
  `0`/`[]` is a legitimate value or it is structural attribution.
- One meaning per result field. Data from another source gets its own
  field (`body_tags` beside `tags`) so a caller can tell what it may
  edit, and each field's description names the tool that edits it.
- Data-layer functions do not truncate output or return observability
  data: presentation limits belong to the consumer, and the function has
  the logger, so it logs at the site.

### Types

- No `as` or `!` (`as const` exempt); runtime guards or type-guard
  functions instead. When a library returns `T | null` and the null case
  is unreachable (`DateTime.fromJSDate(date).toISODate()` on a `Date` known
  to be valid), throw on null, never `?? ""` or another sentinel.
- Truthy/falsy checks over explicit comparisons (`if (!taskLine)`),
  unless `0`, `""` or `false` are legitimate values. Optional chaining
  and nullish coalescing flatten guards (`heading?.text ?? "(none)"`).
  `Boolean(x)` over `!!x`. TS ≥5.5 infers `.filter()` predicates from
  bare null/undefined comparisons; `filter(Boolean)` does not narrow.
- A param consumed only for truthiness is a boolean: type it `boolean`,
  name it for the action it controls, and drop the dead value-or-`""`
  sentinel.
- `type` over `interface` unless declaration merging or `implements` is
  genuinely needed. Type-only imports over structural duplication.
- Model states in the type system. A field doc-commented "present only
  in mode X" becomes a discriminated union; a callback param with a
  closed set of instantiations becomes a discriminated field naming the
  domain choice (`format: "date" | "datetime"`). Branch on a union of
  outcomes with an exhaustive `switch` naming every member, never an `if`
  plus a ternary whose fallback catches the rest unnamed. Reuse
  [type predicates](https://www.typescriptlang.org/docs/handbook/2/narrowing.html#using-type-predicates)
  in filters over union members; keep `x is T` bodies to a short `&&`
  chain, and turn a negated `in` or `||` into early returns.
- One discriminant per fact. Two result shapes for the same outcome plus
  a converter between them is a smell: merge into one
  status-discriminated union, and add new cases as members, never a
  second vocabulary.

### Errors

- Per-operation try/catch: each catch encloses one operation with one
  failure meaning. Broad catch-alls are banned; bare `try/finally` for
  resource scoping is fine. `async/await` over `.then()`/`.catch()`
  chains; where `.then()` or `.finally()` is the natural idiom
  (promise-chain serialization queues), use it with a comment.
- Every catch logs or re-throws: `.catch(() => {})` and empty catch
  blocks are banned. Content rules are in "Logging" above.
- Three tiers at input boundaries: invalid → reject; valid with a
  surprising structural consequence → non-blocking advisory;
  machine-derived values (the stored value byte-exactly matches the
  tool's own earlier output) → auto-correct and report. User-authored
  values are never auto-corrected.
- A file that can't work without an env var reads it with `.required()`
  into a top-level const, so importing the file fails. Otherwise, the
  function that needs the variable reads it.
- Required inputs are enforced at every entry point: fail fast at
  boot/load, not only the friendliest launcher. Making an
  already-expected value mandatory is a bug fix, not a breaking change.
  Breaking means a documented, supported call or read stops working, outside
  the exceptions [VERSIONING.md](./VERSIONING.md) lists; accidental behaviour
  and undocumented wire fields can change.
- A declared schema and the runtime say the same thing: never advertise
  a rejection the runtime doesn't perform. A stricter contract is a
  runtime change first, then the schema.
- A guard that cannot engage fails closed (lock not taken, settings file
  present but unparseable): refuse and log why; never run unguarded. A
  missing settings file takes the defaults; readers affecting only reads
  or formatting fall back with a `warn`.
- Error messages use the layer's own names (`includeChildren`, not
  `include_children`); a remedy that names an API param belongs in the
  tool layer. The API-surface rule is under "Logging" above.
- A misleading error that invites destructive recovery is a bug: detect
  the real condition; refuse honestly at minimum, and implement the real
  behaviour when it traces small.
- Prevent a failure rather than document its remedy: make the input
  impossible to get wrong, or accept it, so no `Errors:` entry is needed.
- When a description promises more than the code keeps for malformed
  input, narrow the promise ("saved as given, encoded as UTF-8"); add a
  refusal and an `Errors:` entry only when the input would damage data or
  a file's format.
- Code whose only effect is a clearer message for a rare, non-default
  misconfiguration earns no place when it prevents no failure and removes
  no documented error text.

### Modules, SQL and lint

- Layering, file names and folders, and `src/utils/` admission are under
  "Module layering" above; genericize to decouple
  (`assertPathHasExtension(path, ".md")`) rather than moving domain
  policy into `src/utils/`.
- A migration that drops a table filled from the vault, or changes what a
  stored column holds, calls `markEveryFileUnread` (`vault-comparison.ts`). Give
  a new column a default that means "not known yet", because old rows hold it
  until the re-read pass. A parser change needs nothing: that pass reaches
  every file ([Indexing](./ARCHITECTURE.md#indexing)).
- Prepared statements at factory scope, compiled once; filter inside the
  query before any `LIMIT`/`k` window.
- SQL with branching logic (CASE, EXISTS subqueries) gets a comment
  explaining the overall strategy before the query.
- Multiplying config axes get a declarative registry plus an AND-composed
  predicate chain, never per-flag branching: a new axis is one predicate,
  generated cross-references key on the enabled set, and no alias layer
  survives to dodge migration churn.
- A dead-code-path claim is proven by enumerating every trigger, not by
  log silence; if the path runs, remove it or switch off its trigger.
- Lint-enforce the mechanically checkable conventions: layering via
  per-layer `no-restricted-imports` (`allowTypeImports: true`; tests
  exempt), style via core/typescript-eslint rules. Trial candidates
  against the codebase first; curated exceptions over blanket bans; never
  adopt a rule that fights an established idiom; a justified
  `eslint-disable` with a why-comment beats weakening the rule.
- **knip** (`knip.json`, pre-commit + CI) flags unused exports, types,
  dependencies and files. Remove a flagged `export` rather than adding an
  ignore comment.
- **markdownlint** (`.markdownlint-cli2.jsonc`, lint-staged with `--fix`,
  and CI) enforces blank lines around fences, a language on every fenced
  block and no bare URLs. Ignores are documented in the config.
- **ShellCheck** (`npm run lint:shell`, lint-staged + CI) checks only the
  scripts `SHELL_SCRIPT_GLOBS` in `scripts/lint-shell.ts` lists, so add a
  new shell script's path there. ShellCheck cannot read
  `#!/command/with-contenv sh`, so s6 scripts that start with it carry
  `# shellcheck shell=sh`. A disable directive gets a comment saying why.
- **Structure check** (`npm run lint:structure`, pre-commit + CI) reports what
  ESLint does not, such as a `src/utils/` file that one domain imports or a new
  loose file at the root of `vault-operations/`. Fix what it reports;
  `scripts/structure-baseline.json` only shrinks. The one way to allow a file is
  the named list in `scripts/lint-structure.ts`, with its reason.

### Comments

- Comment decision at write time (`/** */`, only when earned): the
  signature says it → no comment, which is most functions; something
  non-obvious → one-line JSDoc of the constraint the signature can't
  convey; restates the name (`/** Gets the PDF engine. */` on
  `getPdfEngine`) → delete it; explains what instead of why → rewrite as
  the constraint; over two lines → bullets or numbered steps, never
  prose that breaks the blob into smaller blobs.
- Inline comments at the relevant line, not everything in the docstring.
  The docstring states the outward contract; a guard or branch comment
  states the scenario, the mechanism and what breaks without it. When
  code moves into a helper, inline why-comments stay beside the call.
- Chosen numbers in declarative config (caps, timeouts, cadences,
  retention) get a comment directly above stating the why; fixed facts
  need none. Regex constants get a doc comment explaining what they
  match. Borrowed standard terms get a one-line gloss and a link.
- Comment prose uses short complete sentences, with no colon-hinged
  labels and no verbless fragments.
- Durable rationale only, never transition history, decision narrative or
  the maintainer's own infrastructure details. A genuine risk of
  retracing an abandoned error is rationale, not history. OSS boundary:
  issue/PR numbers, incident dates, deployment names, task-board IDs,
  remediation narration and investigation chronology never enter any
  public artifact (committed files, PR descriptions or comments). A PR
  description still links the issue it answers (`Closes #123`).

### Pages a person uses

- Check pages at 375 × 812 px:
  - Nothing exceeds the screen width.
  - Buttons are at least 44 px high.
  - Form text is 16 px to prevent iPhone Safari zoom.
- Every state says what happened and what to do next: "The password was
  wrong. Try again.", not "Authentication failed".
- Enter submits the main action, never Cancel or Deny.
- A page that opens without a sign-in shows no details of the
  installation, because anyone who has the address can read it.

### MCP tool definitions

These rules cover the two parts of a tool's definition that carry prose:
the description and each parameter's Zod `.describe()` text.

- **MCP tool descriptions include `Example:`, `When to use:`, and
  `Returns:` sections.** Include `Errors:` whenever the tool has
  failure modes; omit it only for tools that cannot meaningfully fail.
  An empty-result contract ("returns an empty array, not an error")
  goes under `Behavior:`, not `Errors:`. Include `Obsidian syntax:` on
  write tools.
- **`Errors:` lists only failures a client can receive, each proven end
  to end.** A failure is listed only when a schema-valid call over the
  real transport returns it and a test in
  `server-error-contracts.test.ts` makes that call; one the input
  schema rejects first is not listed.
- **An `Errors:` bullet opens with a short label, never a quoted message.**
  The label uses the message's own words, with parameters under their wire
  names (`block_id`, not `blockId`). It leaves out the parts that vary, such
  as the path the message quotes, and takes a placeholder (`N`, `<format>`)
  only where it makes no sense without one. After the dash comes only what
  the label does not say.
  - Wrong: `- "note not found" — path does not exist; verify path with vault_list_notes`
  - Right: `- note not found — verify path with vault_list_notes`
- **Errors sharing a remedy share one bullet.** Its label joins only the
  failures the tool can raise (`absolute, traversal or hidden path blocked`).
  Every bullet still keeps a remedy.
- **Split parameter facts between `.describe()` and the tool
  description.** The calling model receives `.describe()` inside the
  input schema, so the description earns its space (and its grader
  score, such as Glama's TDQS) only with what that text doesn't say.
  `.describe()` gives the parameter's plain meaning, format and default;
  the description gives interactions between parameters, consequences
  and non-obvious semantics. A semantic fact in both stays in the
  description. Never drop a fact only `.describe()` carries.
- **Every sentence changes what a calling agent does.** A sentence earns
  its place when it changes which tool or values the agent sends, what it
  does with the result or an error, whether it picks the tool at all (a
  purpose or sibling-contrast sentence stays), or when it corrects a
  wrong assumption the rest of the definition leaves open. Judge each
  claim on its own. How the server carries out the call (which
  `.obsidian` file holds a setting, how a save stages its write) goes in
  ARCHITECTURE.md, however accurate; the outcome the caller sees stays.
- **State a fact, never its absence, its implication or its mechanism.**
  The reader is an agent picking tools from text it pays for by the
  token. A definition never says that a limit, cap or restriction does
  not exist ("no upper cap"): a limit is named only where one applies,
  and an unnamed one is not assumed. It never spells out what a stated
  fact already implies ("in the server's timezone" already says the day
  may not be the caller's), and never explains a mechanism the agent
  cannot change ("until the index catches up"). The test for any clause:
  delete it, and if the agent would send the same call and read the
  result the same way, it stays deleted.
- **Tool input schemas stay at `.min(1)` — no `.refine`.** Rich
  validation (format, date validity, mutual exclusivity) lives in the
  data layer or handler, where failures flow through `safeHandler` as
  structured tool errors, with any remedy added by the tool layer, and are
  logged as `tool_error`. The SDK answers a Zod failure itself, as a tool error
  returned before `safeHandler` runs, so it carries no remedy and logs no
  `tool_error`. `.refine` also does not serialize into the JSON schema clients
  see; `.min(1)` does (`minLength`).
- **Edit only the tools a change is meant for.** A grader re-scores
  every definition whose text changes, so apply a shared wording change
  tool by tool and leave every other tool's text as it is.
- **`tool-surface-snapshot.test.ts` caps the tool list's size**, because
  clients such as claude.ai load every definition into each
  conversation. Each checked combo's total must stay within
  `CHARS_PER_TOOL_ALLOWANCE` times its tool count.
  `npm run report:tool-surface-size` prints per-tool sizes; run it
  before and after editing a description.

### Adding a new tool

1. **Registry entry** — add the name to `TOOL_NAMES`, then an entry to
   `TOOL_REGISTRY` in `tool-registry.ts`: name, group, and annotations.
2. **Handler** — add the tool in the appropriate `tools/*.ts` group
   module. It calls one data-layer function, placed as "Module layering"
   says: in a capability folder, a file of its own at the folder's root, named
   for the function. Write the description and input schema to the rules in "MCP tool
   definitions" above.
3. **Path guards** — if the tool opens a path the caller sends, resolve it
   as "MCP path conventions" below says. Some mounts open one entry under
   several spellings, so before the first read or write, inside the write
   lock (`utils/file-write-lock.ts`) for a write, check the names its
   entries are stored under:
   - a note read: `readExistingNote`;
   - any other read or write: `readVisibleStoredPath` (`stored-path.ts`),
     which refuses hidden entries, or `assertVisibleStoredPath` when the
     names aren't needed;
   - a file tool: also `assertNotMarkdownNote` on the stored names,
     lowercased unless the tool only reads;
   - a delete or move: also `isInsideProtectedFolderEntry` (the
     `PROTECTED_PATHS` folders);
   - a write that can create a note, file or folder: last,
     `checkNewNamesAndCreateParents` (`vault-filesystem.ts`) in place of
     `mkdir`. It refuses a new name that differs from an existing one only in
     letter case, or that holds a colon or a control character, and creates
     the parent folders. Add the advisories it returns to the tool's result.
4. **Version history** — a data-layer function that changes the vault takes
   `params: { … } & ChangeRecording`
   (`version-history/contract/change-recorder-contract.ts`), and its handler
   passes on the `changeRecorder` it gets as its third argument.
   `atomicWriteFile` and `atomicCreateFile` record themselves. Wrap a move or a
   delete in `changeRecorder.recordChange`; only the tool's case in `WRITE_CASES`
   (`server-version-history.test.ts`) notices when that is missing.
5. **Tests** — unit tests for the data-layer function beside its module,
   handler tests in `mcp-core/__tests__/tool-definitions.test.ts`, and a
   happy-path case in `server-integration.test.ts` (see "Integration tests —
   when to add"). Cover the handler's behavior, not just the schema.
   - For a path guard, in the data-layer function's test file: a test that
     makes `lstat` report the same entry for a second spelling
     (`stubLstatAliases` in
     `vault-operations/__tests__/helpers/stub-entry-identity.ts`) and asserts
     the refusal and that the operation never ran.
   - For `checkNewNamesAndCreateParents`, in the same test file, two tests
     that call the data-layer function and assert the refusal:
     - Create one name, then call the function with that name in another
       letter case. Mark this test `it.skipIf(tempDiskIgnoresLetterCase)`
       (`src/__tests__/helpers/temp-disk-ignores-letter-case.ts`), because a
       Mac's disk opens both names as one.
     - Call the function with a new name holding a colon.
6. **Availability keying** — if the tool's description names other
   tools, use `whenToolEnabledText` so references disappear when their
   target is disabled.
7. **Snapshot baseline** — run `npm run snapshot:update` and commit the
   regenerated `__snapshots__/tool-surface/` files; any change to the
   tool surface fails the drift test until the baseline matches. The
   size cap in `tool-surface-snapshot.test.ts` fails if the new tool is
   much larger than the per-tool average; trim the text, or raise
   `CHARS_PER_TOOL_ALLOWANCE` and give the reason in the PR.
8. **Feature-surface docs** — update the files listed for a new tool under
   "Files that track feature surface" below.

### Adding a new prompt

1. **Group module** — create or extend a module in `prompts/`. Export
   `PROMPT_NAMES` and a `register*Prompt` function taking
   `PromptRegistrationContext`. Wrap the handler in `trackedPromptHandler`
   (`prompt-helpers.ts`) so background embedding waits while the prompt
   runs. `tool-definitions.ts` wraps every tool handler centrally, but
   nothing wraps prompts for you.
2. **Registration** — add the register call in
   `prompt-definitions.ts`. If the prompt depends on a specific tool,
   gate it on `context.isToolEnabled(TOOL_NAMES.*)`.
3. **Tests** — unit tests in `prompts/__tests__/`, and an assembly test in
   `server-integration.test.ts` (see "Integration tests — when to add"). Use
   the shared `prompt-test-harness.ts` in `prompts/__tests__/` for
   registration capture.
   Add a foreground tracking test, like the existing prompts' ones, that
   spies on `trackForegroundWork` and fails when the handler skips the
   wrapper.
4. **Availability keying** — use `whenToolEnabledText`,
   `isToolEnabled`, and `formatEnabledToolList` from the context for
   any tool references in the prompt text or fallback paths.
5. **Snapshot baseline** — run `npm run snapshot:update` and commit the
   regenerated `__snapshots__/tool-surface/` files (prompts are part of
   the captured surface).
6. **Feature-surface docs** — update the prompt tables in `README.md` and
   `ARCHITECTURE.md` and the "Prompt Reference" page in `.devin/wiki.json`, and
   regenerate `DOCKERHUB.md`.

### MCP prompt conventions

Prompts (`mcp-core/prompts/`) are user-initiated workflows, distinct
from tools:

- **Kebab-case names** (`vault-orientation`, `memory-review`), exported
  via `PROMPT_NAMES` — mirroring `TOOL_NAMES`.
- **Short, picker-facing `title`/`description`** — they render in slash
  command / **+**-menu pickers, so no `Example:`/`Returns:` scaffolding;
  one or two sentences.
- **A prompt earns its place only through live content** — assembled at
  invocation time from the data layer — plus thin, durable instruction.
  Never re-encode a procedure that can drift. Zero-arg prompts **omit**
  `argsSchema` so the SDK calls back as `(requestContext) =>`.
- **Handlers degrade, never throw** — wrap data gathering so a failure
  returns a valid fallback message; a prompt must not hard-fail the client.
- **`memory-review` is append-only by design** — it reads the memory layer
  as a dated **evolution** (never "newest supersedes older"), proposes only
  append updates, and never prunes "stale" entries. The one exception is a
  memory file whose frontmatter declares `entry-policy: living` (surfaced
  by `vault_list_memory_files`; absent means append-only): a current-state
  snapshot whose expired entries the review may propose pruning.

### MCP naming conventions

Two naming layers — MCP (JSON wire format) and TypeScript (internal):

- **MCP inputs and outputs** use `snake_case`, the JSON shape clients see
  (`old_text`, `heading_level`, `outgoing_links`).
- **Internal TypeScript** uses `camelCase` for function params, local
  variables and types that never reach the wire (`oldText`,
  `headingLevel`).
- The mapping happens in each tool group module's handlers
  (`mcp-core/tools/*.ts`): `replaceAllOccurrences: replace_all_occurrences`.
- Types that ARE the JSON response shape (`PropertyKeyInfo`,
  `SearchResult`, `NoteMetadata`) use `snake_case` for any
  multi-word fields to match the wire format.

### MCP path conventions

- **Note-path tool inputs must end in `.md`.** Every input naming a single
  markdown note (`path` on read/write/patch/replace/delete/update_properties,
  the anchor tools and the task tools; `new_path` on move) requires the
  full filename; a bare `Projects/Plan` is rejected. The generic
  `assertPathHasExtension(path, ".md")` util
  (`src/utils/assert-path-has-extension.ts`) enforces it in the data-layer
  function each tool routes through. Folder, glob and memory-file (`file`)
  inputs are exempt.
- **`vault_read_file` is the deliberate inverse.** Its `path` names any
  non-markdown file and **must not** end in `.md` (matched exactly, so a
  `.MD` file reads as text; `vault_write_file`, `vault_delete_file` and
  `vault_move_file` refuse `.md` in any letter case);
  `vaultFs.readAsset` rejects notes so the `.md` boundary stays one rule with
  two sides (notes → `vault_read_note`, everything else → `vault_read_file`,
  and the same split for the write, delete and move tools). Error
  messages never name tools; routing guidance lives in each tool's
  description.
- **The two link tools take more than notes.** `vault_get_backlinks` accepts any
  path with an extension, and `vault_get_outgoing_links` accepts `.md` or
  `.canvas`. Their handlers check this, never the data layer: `vault_move_file`
  calls `getBacklinks` for files with no extension.
- **A `\` in an input that opens a file is a folder separator,** as
  Obsidian reads it: `resolveSafePath` turns it into `/` before its checks,
  so `Projects\Plan.md` opens `Projects/Plan.md` in every tool.
  - A new tool that opens a caller's path resolves it with
    `resolveSafePath`. A tool that shares a reader with stored names, as
    `vault_read_file` shares `readAsset` with PDF indexing, applies
    `toForwardSlashes` (`obsidian-markdown/vault-paths.ts`) first.
  - Names read from the vault (a listing, the search index, a link scan) go
    through `resolveStoredPath`, which keeps `\` as a character of the name.
  - Index lookups that open nothing (backlinks, outgoing links,
    `vault_list_tasks`'s `path`, search folder filters) match the path as
    sent.

### Test conventions

- A test that denies file access with `chmod` and expects the access to
  fail can't pass as root, because root ignores file permissions. Mark it
  `it.skipIf(runsAsRoot)`, importing `runsAsRoot` from
  `src/__tests__/runs-as-root.ts`. In a root shell, such as a cloud session,
  run these tests with `npm run test:as-nobody`, which takes the same
  arguments as `vitest run`.
- `npm test -- <file> --silent=false` shows a passing test's output.
- Tests read as a behavioral spec: one focused `it()` per behavior, named
  so a failure identifies the regressed behavior without reading the
  body, and matching what is asserted. For every guard or invariant,
  write the test that catches the unrelated change that would silently
  undo it.
- The two-bar rule: a test (1) fails when the behavior breaks and
  (2) passes only because the intended behavior occurred. Five traps
  against bar 2:
  - **Silent no-op.** "State X is retained" passes even if the operation
    never ran; also assert the trigger happened (the note was actually
    deleted or moved).
  - **Wrong-error pass.** `rejects.toThrow()` with no argument matches
    any error; assert the specific message and build the fixture so the
    intended rejection is the only one possible.
  - **Early-return pass.** A returned `0`/empty/`false` can come from the
    guard under test or from bailing before it; assert a side effect
    only the intended path produces (the expected `warn`).
  - **Wrong-item pass.** Seeding several items and asserting only
    "something came back"; assert the specific item (path/id/content).
  - **Coincidental-equality hazard.** When production and test read the
    same source (`err.stack`), both being `undefined` passes trivially;
    set a predictable value and assert it exactly. `expect.any(String)`
    still matches `""`.

  When in doubt, mutate the code and confirm the test fails for that
  reason, not a compile error or an unrelated assertion.

- Assert the full result (`toEqual` on the whole object, `toBe` on
  complete content) when output is deterministic and inputs are
  controlled; `toContain`/`toMatch`/`arrayContaining`/`toHaveLength` on
  deterministic output tolerate drift, so reserve them for a genuine
  fragment-only check. A looser neighboring test is never the standard:
  fix loose siblings in a file the PR already edits as a separate
  test-only commit; in a file the PR does not touch, report them.
- Never decompose: `toHaveLength(1)` plus index checks is weaker than
  `expect(results.map(result => result.path)).toEqual(["foo"])`.
  Ordered collections get positional assertions; deterministic error
  messages get exact assertions (pass `new Error(message)` to `toThrow`,
  which Vitest compares whole); objects are matched whole, not with
  `objectContaining`.
- Test-owned expected values for drift-catching tests: define the
  expected prompt text, config default or rendered output in the test
  file; importing the production constant makes both sides drift
  together.
- Assert mock interactions through the matcher API
  (`toHaveBeenCalledTimes(1)` + `toHaveBeenCalledWith(exactArgs)`), never
  positional call-log readback. Derive an expected value test-side with
  the mechanism production uses; production is never its own oracle.
- `const` per test via factory helpers (`const index = createTestIndex()`)
  is the strong default; `beforeEach` plus shared `let` only when
  per-test creation is genuinely impractical.
- Every test file maps to a real source module and lives in the
  `__tests__/` folder next to the module it tests, not in a centralized
  test directory higher up the tree. Don't spawn a standalone test file
  just to mock differently; use `vi.mock(path, { spy: true })` to keep
  the real implementation.

  **Exception — shell scripts outside vitest's include paths** (`src/`,
  `cli/src/`, `scripts/`). Each script's tests live in a folder vitest
  reaches, in a file named for the script:
  - `rootfs/etc/s6-overlay/scripts/` (the `:remote` image's init scripts) →
    `src/vault-mcp/__tests__/`
  - `.claude/hooks/` (`install-deps.test.ts` covers both hooks) and
    `.github/scripts/` → `src/__tests__/`

  These tests run the real script under its own shell (`sh` for the init
  scripts, `bash` for the others) with stub binaries on `PATH` or a temporary
  git repository. Don't move them next to the scripts or widen vitest's
  include for them.

- New test support files go in subfolders of their `__tests__/` folder:
  a module that a test imports or runs (a harness, an input generator,
  an oracle, a script the test spawns) in `helpers/`, and data that the
  code under test reads (a sample vault, JSON vectors, a stub binary) in
  `fixtures/`.
- Separate `it()` blocks over callback-pattern `it.each` when assertions
  are structurally different. `it.each` is for identical assertion
  shapes, with labeled case objects and `$label` in the title, never
  printf `%s` over positional arrays.
- Vitest helpers (`onTestFinished`, `vi.mocked`, `vi.restoreAllMocks`)
  before hand-rolled plumbing. No cleanup after assertions: register it
  in `afterEach`/`onTestFinished` at creation time, because trailing
  `rm`/`close()` is skipped when an assertion throws. Remove a folder only
  after the processes writing to it have exited.
- Every test abstraction justifies its existence by removing real
  duplication. A mock must not create a condition production cannot
  produce, and it preserves the dimension under test (order, timing,
  ranking, size) with deliberate variation and decoys; when it cannot,
  test against the real component.
- Error paths and boundaries are covered, not just the happy path:
  zero/one/empty inputs expose the special-case bugs, and filter tests
  seed data both inside and outside the filter.
- Prefer a controllable seam over fake timers for retry/polling logic
  (an injected deadline, or a named wrapper mocked with controlled
  outcomes). Fake timers are legitimate when timing is the contract
  (debounce, TTL, deadline expiry) or a wrapper seam would exist only for
  tests; assert outcomes after advancing the clock, never the
  tick-by-tick schedule.
- A speed check compares CPU growth between two input sizes
  (`assertLinearGrowth` in `obsidian-markdown/__tests__/helpers/linear-timing.ts`),
  not a fixed time bound: a bound loose enough for a slow machine misses a
  regression on a fast one. A fixed CPU ceiling fits only when the broken
  code takes many times longer than the ceiling on any machine.
- Production type rules apply in tests: no `!`, but `?.` and
  `?? fallback` are legitimate narrowing, and callback params are spelled
  out (`entry` not `e`).
- Production code never carries test-serving structure (cache keying,
  extra branches, widened semantics whose only job is isolating tests);
  tests own their isolation (`vi.resetModules`, factory-created
  instances), and review findings proposing production changes for
  test-only scenarios get declined. One setting read in `config.ts` through
  `env-var` with a default, whose only job is to unlock an otherwise
  impossible test tier, is acceptable; anything more is not, and a raw
  `process.env` read anywhere in `src/` stays banned.
- Real integration with blast-radius controls beats a structural check
  when the risky path touches an external system: run the real thing
  with the write path disabled (pull-only mode, throwaway identifiers).
- Mirroring a vendor's undocumented behaviour: the vendor's own code is
  the oracle, when the repo may read it. For the pinned `obsidian-headless`
  CLI, extract the functions verbatim from its bundle, pin their outputs
  for fixed inputs as test-owned vectors (each commented with its source),
  and keep the live end-to-end run as the final oracle. Obsidian's app
  code is never read; CONTRIBUTING.md's "Upgrading remark-parse" runs it
  as a black box.
- Test CI shell snippets under `bash -e`, as Actions runs them, but NEVER
  a line that pushes, publishes or deploys. Use `if/then/fi` over
  `[ test ] && cmd`.

### Integration tests — when to add

Integration tests (`src/__tests__/integration/`) boot a real server
and call tools over real HTTP via the MCP SDK Client, catching handler
miscalls, config-gated surface mismatches and transport-layer bugs. The
deciding question: **would this bug survive unit tests but break in
production?** Unless "Always add" names the change, skip the integration
test when the unit test already uses real I/O (temp dirs, real SQLite).

**Always add:**

- New tool → happy-path test in `server-integration.test.ts` + fixture
  data if needed. A tool that changes the vault gets a case in `WRITE_CASES`
  in `server-version-history.test.ts` as well, which compares its tools with
  the registry's.
- New error path in a tool's `Errors:` section → test in
  `server-error-contracts.test.ts` asserting the distinctive message
  prefix (include test-controlled variable parts like paths and
  section names). The unit test asserts the whole message.
- New config gating axis → config matrix test in
  `server-integration.test.ts` (tool count + key behavior), and add the
  setting to `SURFACE_AXES` or `SURFACE_COMBOS` in
  `scripts/tool-surface-capture.ts` so the snapshot combos cover it. The comment
  on `SURFACE_AXES` says which of the two.
- New prompt → assembly test verifying live vault data, not just the
  instruction wrapper.

**Never add:**

- Parser changes (pure, no I/O).
- Search query changes (`search-index.test.ts` uses a real SQLite DB).
- Config validation (`config.test.ts` tests `loadConfig` directly).
- Tool registration/annotation (`tool-definitions.test.ts` covers
  the registration layer via a mock server).

**Where a test goes:**

- `server-integration.test.ts` holds happy paths and config gating, with one
  server per config combo. The default config runs once for each MCP protocol,
  so an assertion on a whole tool result there spreads `resultMeta`.
- `server-error-contracts.test.ts` holds error paths, on the default config
  unless only another setting raises the error.
- `server-oauth-integration.test.ts` holds OAuth flows.
- `server-version-history.test.ts` holds what each write leaves in version
  history, and restores.

**When to split a test file:** when it holds distinct concerns that share
no setup or context. Split along those concerns (happy path vs error
contracts, by tool group, by config combo), not at an arbitrary size.

### CLI PTY tests — when to add

CLI PTY tests (`cli/src/__tests__/integration/`) drive the real CLI
binary in a pseudo-terminal via node-pty. They catch what unit tests
(which use `createScriptedPrompts` DI) structurally can't — real
keystroke processing, terminal rendering, and entry-point wiring.
Run via `npm run test:cli-pty` (separate vitest config, excluded
from `npm test`).

**Always add:**

- New interactive command → happy-path test driving the full prompt
  sequence.
- New prompt in an existing command → extend or add a scenario.
- Docker start/health-check changes → test with the fake `docker`
  binary's `/healthz` server.

**Never add:**

- Output/message changes — unit tests pin via `createScriptedPrompts`.
- Flag parsing — `program.test.ts` covers Commander.
- Prompt branching logic — unit tests cover via scripted answers.
- Docker interaction — unit tests inject `DockerRunner` stubs.

### Image boot tests — when to add

Image boot tests (`src/__tests__/docker/`) boot both built images:

- **`:latest`** (`local-image-boot.test.ts`): each scenario mounts `/vault`
  another way, or not at all. The tests catch what the unit tests of
  `image-vault-folder.ts` cannot: the owner of the folder and the mounts of a
  real container.
- **`:remote`**: the Sync CLI is replaced by the `fixtures/ob` stub. The tests
  catch what a single script's test file cannot: the ordering of init scripts,
  the `container_environment` files the init chain writes, the volume layout, and
  the guards that stop the container on bad state (such as the deletion-storm
  guard).

Run them via `npm run test:image-boot`, which uses a separate vitest config
excluded from `npm test`; [CONTRIBUTING.md](./CONTRIBUTING.md#quick-start) gives
the images it builds and the cleanup after a killed run.

The `:remote` tests in a `describe` block share one booted container. A scenario
with its own environment, mounts or exit outcome boots its own container, as
every `:latest` scenario does.

**Always add:**

- Change to the folders the `:latest` image creates, the user its server runs
  as, or the check of what is mounted at `/vault` → a scenario in
  `local-image-boot.test.ts`.
- New init script or ordering change → extend the expected `ob` call
  sequence.
- New variable that `init-derive-env` writes → assert its
  `container_environment` file.
- New safety check that stops the container → a guard-scenario test
  asserting the ERROR line.
- New Sync failure mode → a new stub switch (like
  `OB_STUB_SYNC_FAIL=1`).
- Change to what `init-first-sync` reads or writes in the Sync client's
  store → a scenario in `first-sync-with-engine.test.ts`, which runs that
  script with the image's real Sync engine.

**Never add:**

- Branch logic inside one script — that script's test file covers it.
- Server tool behaviour — the integration test suite covers it.
- Anything needing real Obsidian Sync — that stays a manual test
  deploy.

### Embedding tests — when to add

Embedding tests (`src/__tests__/embedding/`) boot the server with the real
embedding model and reranker. Unit tests use mock embedders with hand-set
vectors, so only these tests show whether the real models rank the right
result above its competitors. `npm test` skips them; run
`npm run test:embedding`.

Every server release runs them before it tags. Pull-request CI runs them
only when a PR changes `src/__tests__/embedding/`,
`vitest.embedding.config.ts`, `embedding_tests.yml` or the root
`package-lock.json`, as every bump of `@huggingface/transformers`,
`sqlite-vec` or `better-sqlite3` does. Run them yourself before merging a
change to `src/vault-mcp/search/`, `scripts/search-eval-plan.ts` or
`src/__tests__/integration/test-harness.ts`.

Ranking regressions live in `fixtures/judgment.json`, in the schema the
search eval (`npm run eval:search`) reads. At each of the limits 20, 5
and 3, a judgment query's first expected result must rank no lower than
its `max_rank`, which defaults to 3. Never quote a judgment query in a
fixture note: a note holding the query's exact words ranks high on
keywords whatever the vectors do.

**Always add:**

- A ranking regression found by the eval or a user → a judgment-file
  query, with fixture notes that reproduce it.
- New search leg, candidate window or fusion weight → a scenario that
  fails when that leg, window or weight is broken on purpose. Break the
  code it guards on your branch, confirm the scenario's test fails,
  revert the break, and name the failed test in the PR description.

**Never add:**

- Keyword-only behaviour —
  `src/vault-mcp/search/__tests__/hybrid-search.test.ts` and
  `search-index.test.ts` cover it on real SQLite with a mock embedder or
  none.
- Chunk shapes — `chunker.test.ts` pins them, including effects too
  small to change ranks at fixture scale.

### Upgrade tests — when to add

Upgrade tests (`src/__tests__/upgrade/`) start the last release on a sample
vault, then the new build on the same volumes. They fail when a vault file or
folder changes, or when a search or an earlier sign-in stops working. Run via
`npm run test:upgrade`; [CONTRIBUTING.md](./CONTRIBUTING.md#quick-start) gives
the image builds it needs.

**Always add:**

- New vault write at startup, or new background read of vault files → a
  state in `helpers/sample-vault.ts`.
- User-visible change to what the data folder stores → a check after the
  upgrade, beside those for search and sign-ins.

**Never add:**

- Tool behaviour — the integration test suite covers it.
- Anything needing real Obsidian Sync — that stays a manual test deploy.

## SST conventions

- Secrets via `sst.Secret`, PascalCase names. Never hardcode.
- Check the [SST v4 docs](https://sst.dev/docs/) before writing config you
  haven't used in this repo (secrets, outputs) — don't infer from other IaC
  tools or older SST versions.
- A Lambda gets its settings from `environment:`, never from `link:`, so
  handlers import nothing from SST.
- A Lambda's secret goes in an encrypted `aws.ssm.Parameter`, and
  `environment:` holds only the parameter's name and version.
- `$interpolate` for `Output<string>` composition.
- Raw Pulumi `aws.*` for Lightsail (no SST component exists).
- `sst.aws.ApiGatewayV2` + `routeUrl()` for HTTP proxy.
- SST bundles Lambda handlers with esbuild from entry file.

## Build pipeline gotcha

`npm run deploy` rewrites `sst-env.d.ts` at the project root after you add or
rename a secret or an SST component in `sst.config.ts`. No code reads its
types, but the `Dockerfile` copies the file, so keep it committed.

`sst.config.ts` is typechecked by `npm run build:sst` (part of
`npm run build`) through its own `tsconfig.sst.json`, whose comment says why
it cannot share `tsconfig.json`. The typecheck needs `.sst/platform`, which
exists only after `npx sst install` — CI runs it before the build; run it once
locally on a fresh clone.

## Upgrading pinned dependencies

Four pins track something outside this repo: `rrule` is the version the
Tasks plugin declares, `remark-parse` the release Obsidian's metadata cache
forked and `parse-entities` the version remark-parse 8 calls (all three
excluded from Dependabot), and `obsidian-headless` is the
Sync CLI whose observed behaviour the `:remote` init chain depends on
(Dependabot opens a PR for each of its releases). Before bumping any of them,
or merging such a PR, read
[CONTRIBUTING.md → Upgrading pinned dependencies](./CONTRIBUTING.md#upgrading-pinned-dependencies)
and run that package's re-verification first.

NEVER open, read or copy Obsidian's app code (`worker.js`, `app.js`) on any
edit, not only an upgrade, of this code in `src/vault-mcp/obsidian-markdown/`:

- `obsidian-remark-parser.ts`, `body-tags.ts` and `remark-ports/`
- the markdown link grammar and destination encoder in `links.ts`
- the `%%` comment and `$$` rules in `lines.ts`
- the setext and formula rules in `headings.ts`

Obsidian is proprietary and this repo is MIT, so the code above is written from
Obsidian's observed behaviour only. The only permitted contact is running
`worker.js` as a black box and reading its answers, as the scripts in
CONTRIBUTING.md's "Upgrading remark-parse" do.

## Operational docs

Keep this file focused on conventions. Contributor and release procedure
lives in `CONTRIBUTING.md`, and setup and deployment procedure in the
`deploy/` guides and `DEPLOY.md`.

**Write for each doc's reader.** The main docs serve these readers:

- **README.md** (and DOCKERHUB.md, generated from it) has two:
  - an Obsidian user deciding whether to run the server, who asks
    questions like: what can the agent do in my vault, does it work
    with my client and my phone, will it damage my notes, what does it
    cost, how do I start
  - an engineering reader evaluating the project, who asks questions
    like: what problem does it solve, which technical choices does it
    make, how is it tested, secured and versioned
- **ARCHITECTURE.md**: a contributor, who wants the design, its reasons
  and its visible limits. Branch conditions, error codes, permission bits
  and the order of checks stay in the comments beside the code.
- **The `deploy/` guides**: a self-hoster at a terminal or a deploy
  button.
- **DEPLOY.md**: someone who deploys or runs the AWS reference
  deployment.
- **SECURITY.md**: a vulnerability reporter.
- **cli/README.md**: someone who found the npm package first.

For a doc not listed, name its readers from what it covers. These
rules follow from each doc's readers:

- **Every passage answers a question its doc's readers ask.** A passage
  written for another doc's reader moves to that doc: how a mechanism
  works (RRF's rank constant, blend weights, chunk prefixes, temp-file
  naming) goes to ARCHITECTURE.md. A passage no doc's reader asks for
  is cut. But a doc that names a protection against data loss or attack
  (atomic writes, the per-file mutex) still says in a clause how that
  protection works ("stages to a temp file, then renames").
- **In the README, the `deploy/` guides and cli/README.md, features
  are stated as what the Obsidian user can do**, in their vocabulary
  ("complete a task," "move between lanes," "filter by due date"), never
  in the code's internal terms ("mutate," "atomic write cycle,"
  "composable mutations"); every other doc keeps its engineering terms.
  A feature claim names the kinds of file or action it covers and states
  the conditions a working file meets in normal use (its size, its
  encoding, a scanned PDF). A finding that asks it to add a failure
  state on damaged or unreadable input (a file the server cannot open, a
  canvas whose JSON does not parse) is answered by pointing to
  ARCHITECTURE.md, which records them.
- **In the README and SECURITY.md, sentences about how the project is
  built use the standard names** for the techniques it chose and the
  hazards it guards against (FTS5, RRF, cross-encoder, per-file mutex,
  TOCTOU, `link()`). An edit adds no gloss to those names, even when a
  review calls them jargon; the how-it-works clause the first rule
  keeps is not a gloss.
- **One home per fact; other docs link to it**, because a second copy
  goes stale when the first is edited. Windows setup lives in
  `deploy/local/`. Each setup's full settings reference is the
  Configuration table in its guide (`deploy/local/README.md`,
  `deploy/remote/README.md`). The README links to them. Deliberate
  copies stay: registry descriptions, the generated DOCKERHUB.md, each
  doc's env var table, the clause the first rule keeps beside a
  protection, an opt-out stated in its feature's section, the recovery
  path beside a destructive-outcome claim, and the README Development
  section's quick path (the dev commands and the MCP Inspector block)
  beside CONTRIBUTING.md's full setup.
- **Moving a section's settings to a deploy guide leaves the section
  stating what the reader can do.** A feature section cut to one
  sentence and a link answers no reader's question; the capability
  bullets stay and the pointer follows them.
- **A table of contents lists every feature section the reader looks
  for by name and every phrase the front door sells** (daily notes,
  one-click deploy). Matching labels to headings never drops an entry:
  a section folded into another keeps its entry, pointing at the
  heading that now holds it.
- **Before calling a doc done, walk the entire document start to finish
  as each reader it serves.** Line-level fact-checking cannot validate a
  doc; each sentence can be true while the doc as a whole misleads.

**Write-time format decision** — before committing any prose (code
comments, JSDoc, README sections, PR descriptions, env-file comments):
information gets structured format (table for lookups, bullets for
parallel items, numbered list for steps, one sentence for a single
constraint); narrative goes in the PR description, not committed files.
More than 3 sentences of prose → probably the wrong format. Sections
match their siblings' length and shape.

**Doc quality rules:**

- When a doc offers multiple paths (install methods, tools, runtimes),
  every operational section (update, restart, verify, troubleshoot)
  serves every offered path — or explicitly scopes itself.
- Structural self-references ("shown below", "the section above") are
  claims about the document — they must resolve against the current
  document after any restructuring.
- Sibling docs (local/remote guides, per-OS variants) are authored as
  a set — same lead method and section skeleton, diverging only where
  the variant genuinely differs.
- Factual claims match the implementation — capability lists and
  data-flow descriptions are verified against the code; conditional
  capabilities are stated conditionally (the reader rule on feature
  claims above covers failure states).
  - A claim is wrong only when its doc's reader, in a case they meet, would
    act on it and get a different result. Never qualify a sentence, or file
    a finding on it, for a code case that reader does not meet.
- Add an authoritative specification link when it helps a reader verify
  a specific requirement or implement a behavior. Do not require a link
  for every first mention, a bare protocol name, or a broad capability
  summary. Use a Markdown link in docs and a raw URL in explanatory code
  or env-file comments. Keep citation URLs out of MCP tool descriptions
  and test names (`it`/`describe` titles).
- Pair a destructive-outcome claim with its actual recovery path at
  the same point in the doc.
- Mechanism language is earned — "caches", "batches", "switches
  automatically" only when the code implements that mechanism. A credit
  line's idiom ("powered by", "inspired by") in Acknowledgments is not a
  mechanism claim and is never rewritten into which process runs what.
- Corrections leave no residue — fixing an over-claim states the
  current design directly, never a walk-back parenthetical explaining
  what "actually" handles it; in inventory-style sections, one
  mechanism per bullet.
- A note for setups older than a change stays only when following the
  current doc would break that deployment or overwrite its settings.
  One-time upgrade steps go in the PR description.
- Before cutting copy that survived earlier reviews as redundant,
  check why it exists. Preserve a useful explanation or replace it
  with a plainer one that carries the same information.
- Concrete referents at the point of use — when a specific name exists
  (a UI toggle, a filename, a section title), state it where the reader
  is; a "see below" names its target. Vague referents force backwards
  sentences — lead with the reader's action as the conditional's
  subject (cause → effect).
- Opt-outs surface at the point of decision — a section describing
  opinionated behavior (auto-created files, background writes) states
  its disable switch inline in that section, not only in the config
  reference.

Flag a **breaking change** with a `BREAKING CHANGE:` footer in the PR
description, so the generated release notes list it (other accepted flags are
in [`CONTRIBUTING.md`](./CONTRIBUTING.md#breaking-changes)).

A PR title takes its type from the table in
[CONTRIBUTING.md → Pull Request Process](./CONTRIBUTING.md#pull-request-process).
`feat` and `fix` are only for what this repo ships: the server's Docker images
and the `vault-cortex` npm CLI. Claude Code hooks, dev scripts and other local
tooling never take them, because the changelog would list them under Features
or Bug Fixes.

### Files that track feature surface

**No hardcoded tool or prompt counts in user-facing surfaces.** Never
write a specific number of tools or prompts in README, server.json,
the social preview, `.devin/wiki.json`, the image descriptions (in the
`Dockerfile`, `deploy.yml`, and `dockerhub-description.yml`), or any other
surface an end user or registry sees: a count goes stale on the next tool.
Use category names or capability descriptions. Internal docs (AGENTS.md,
code comments) may give counts where they help agents gauge module size.

Before you finish or review any PR, walk the list in
[CONTRIBUTING.md → Files that track feature surface](./CONTRIBUTING.md#files-that-track-feature-surface).
The most common changes:

- A new tool in an existing category updates the tool tables in `README.md`
  and `ARCHITECTURE.md`, `DOCKERHUB.md`, the Tool Reference page in
  `.devin/wiki.json`, and the tool-surface snapshot. A new file tool also joins
  each `FILE_TOOLS_ENABLED` tool list (`git grep vault_move_file`).
- A module rename updates `.devin/wiki.json` and `ARCHITECTURE.md`.
- A new CLI command updates `cli/README.md` (its command list and section), the
  README's two "Set up with the CLI?" lines, and every guide step it replaces.
- A new endpoint or credential kind, or a changed protection, updates
  `SECURITY.md`.

Rules for these files:

- **The README's opening and its "What you get" list** take only what would
  change a reader's decision. Fit a new feature into an existing item, or
  regroup the items to hold it, before adding a bullet.
- **Never edit generated text by hand:** `DOCKERHUB.md`, the tool-surface
  snapshots, and the optional blocks in `cli/src/rules/env-templates.ts`. When
  the source changes, run the script named in the file's CONTRIBUTING.md entry.
- **A PR that edits a table under
  [CONTRIBUTING.md → Railway template](./CONTRIBUTING.md#railway-template)**
  says so in its description, so the maintainer re-publishes the template.
- **ARCHITECTURE.md's diagrams change with the design they show.** The
  Component Diagram shows every process, database and connection. A flow
  across steps, stores or parties gets its own diagram; a single step does
  not. Label each in its section's words, and check it renders
  (`@mermaid-js/mermaid-cli`).

**Env var update checklist.** When adding, removing, or changing an env var
that the server or a `:remote` init script reads, walk
[CONTRIBUTING.md → Environment variables](./CONTRIBUTING.md#environment-variables).
