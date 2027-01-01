# Contributing

Thanks for your interest in Vault Cortex! This guide covers everything you need
to get started.

## Quick Start

1. **Prerequisites:** Node.js 26 (see `.nvmrc`), Docker (optional, for
   container mode), `curl`, and `tar` with xz support (both preinstalled on
   macOS and most Linux distributions). The first `npm run lint:shell`, or
   the first commit that changes a shell script, uses them to download the
   [ShellCheck](https://www.shellcheck.net) release the repo pins for macOS
   and Linux on x86_64 and arm64

   **Windows:** work from
   [WSL](https://learn.microsoft.com/windows/wsl/install). Native Windows
   can't run the server outside Docker, because its path handling assumes
   `/` separators. No ShellCheck build is pinned for Windows either, so
   `npm run lint:shell` and commits that change a shell script fail there.

2. **Clone and install:**

   ```bash
   git clone https://github.com/aliasunder/vault-cortex.git
   cd vault-cortex
   npm install
   npx sst install
   ```

   **Linux (x64):** run the install as
   `ONNXRUNTIME_NODE_INSTALL=skip npm install`. Without the variable,
   `onnxruntime-node`'s install script downloads GPU binaries the server
   never uses, and the download fails — its archive extractor (`adm-zip`)
   is stubbed out to resolve a security advisory. macOS and arm64 Linux
   skip the download on their own.

   **Windows:** this repo uses symlinks (`CLAUDE.md → AGENTS.md`). Run
   `git config core.symlinks true` before cloning, or re-clone after
   setting it — otherwise Git checks out symlinks as plain text files
   containing the target path.

   `npx sst install` fetches the SST platform types that `npm run build`
   typechecks `sst.config.ts` against.

3. **Run the checks:**

   ```bash
   npm test
   npm run lint
   npm run build
   ```

   Run the same npm checks as CI's `checks` job with:

   ```bash
   npm run prettier:check && npm run lint && npm run markdownlint && npm run lint:shell && npm run knip && npm test && npm run build
   ```

   After a change to the Lambda authorizer or a module it imports, switch your
   shell to Node 24, the version the Lambda runs, and run its tests:

   ```bash
   npx vitest run src/functions
   ```

`npm test` runs the default suite (the CLI PTY, remote-boot, upgrade and embedding
tiers have their own `npm run test:*` commands): unit tests for individual
modules, and integration tests that boot a real server as a child process and
call every tool and prompt over real HTTP. The integration tests verify that
each config combination serves the correct tool surface, that auth
rejects invalid tokens, that write operations actually mutate the vault
(read-back verified), and that misconfiguration fails fast at boot.

`npm test` prints a test's console output, `src/logger.ts`'s lines included,
only when the test fails. To see it for a passing test, run
`npm test -- <file> --silent=false`.

Some tests deny access to a file and expect the access to fail. Root
ignores file permissions, so those tests skip when you run the suite as
root (inside a container, for example). To run them from a root shell,
use `npm run test:as-nobody`, which runs the suite as the `nobody` user.

The tests that render the deploy Compose files need the `docker compose`
command, but Docker doesn't have to be running. Without the command they skip
on your machine; CI always runs them.

`npm run test:coverage` runs the same suite with a statement-coverage
report (V8 provider); the `coverage/` output directory is gitignored.

`npm run test:remote-boot` boots the `:remote` image with a stubbed Sync
client and needs Docker. Each run builds its own image unless
`REMOTE_IMAGE` names an image you built (`npm run build:remote-image`
builds `vault-cortex:remote-ci`). The run labels every container and
named volume it creates with `vault-cortex.test-run=<run ID>` (the ID is
printed when the run starts), and removes them and any image it built
when it ends. If a run is killed before it ends, remove what it left with
its ID (the last command applies only to a run that built its own image):

```bash
RUN_ID=<run ID>
for container in $(docker ps -aq --filter "label=vault-cortex.test-run=$RUN_ID"); do docker rm -f -v "$container"; done
for volume in $(docker volume ls -q --filter "label=vault-cortex.test-run=$RUN_ID"); do docker volume rm -f "$volume"; done
docker image rm "vault-cortex:remote-boot-$RUN_ID"
```

`npm run test:upgrade` starts the last release on a sample vault, then your
build on the same volumes, and needs Docker. It fails when a vault file or
folder changed, or when a search by keyword, a search by meaning or an earlier
sign-in stopped working. A run downloads about 59 MB of search models for each
image. Build both images, then name them with `LOCAL_IMAGE` and `REMOTE_IMAGE`:

```bash
docker build --target local -t vault-cortex:local-ci .
npm run build:remote-image
LOCAL_IMAGE=vault-cortex:local-ci REMOTE_IMAGE=vault-cortex:remote-ci npm run test:upgrade
```

The run starts from the release `package.json` names, or from `:latest` and
`:remote` when that release cannot be pulled. Set `RELEASED_VERSION` (`1.2.2`)
to start from another; the run stops when that one cannot be pulled. The run
labels its containers and volumes with `vault-cortex.test-run=<run ID>`, prints
the ID, and removes them when it ends. After a killed run, remove them with the
commands above, except the last one: the images are the ones you built.
[AGENTS.md](./AGENTS.md#upgrade-tests--when-to-add) says when to add a test.

`npm run test:embedding` boots the server with the real embedding model
and reranker over a synthetic vault and checks that searches rank their
expected results near the top. The first run downloads about 59 MB of
models into `vault-cortex-embedding-test-models` in your temp directory;
set `EMBEDDING_TEST_MODEL_CACHE` to use another folder.

`npm test` skips these tests.
[AGENTS.md → Embedding tests — when to add](./AGENTS.md#embedding-tests--when-to-add)
says when CI runs them and which changes need a run before merging.

A failing query prints its rank, the rank it needed (its `max_rank` in
`judgment.json`, or 3) and the top results. To see every query's rank at
every limit, run `npm run eval:search` over the same fixtures; its
`--json-out` file lists them:

```bash
npm run eval:search -- --judgment src/__tests__/embedding/fixtures/judgment.json --work-dir <dir> --json-out <file>
```

`--work-dir` keeps this run's vault copy, index and model download in a
folder of its own. Without it, the run uses the eval's default folder and
replaces the vault copy an earlier eval left there.

`npm run bench` runs the benchmarks in `src/__tests__/benchmarks/`: the
Markdown parsers indexing runs on each note, and the search index's writes
and queries, over a synthetic vault that `synthetic-vault.ts` builds the same
way on every run. The `CodSpeed` workflow (`.github/workflows/codspeed.yml`)
runs them under [CodSpeed](https://codspeed.io)'s CPU simulation on every
pull request and push to `main`, and CodSpeed comments on the pull request
when a benchmark gets faster or slower than on `main`. To upload a run from
your machine, install the [CodSpeed CLI](https://codspeed.io/docs/cli) and run
`codspeed run -m simulation -- npm run bench`.

## Development Modes

Vault Cortex can run in three modes during development:

### MCP server (no Docker)

The fastest feedback loop — runs the MCP server directly with hot reload:

```bash
mkdir -p .data && PUBLIC_URL=http://localhost:8000 MCP_AUTH_TOKEN=local-dev-token VAULT_PATH=~/your-vault INDEX_DB_PATH=.data/index.db npm run dev:mcp
```

### Docker (local)

Runs the MCP server in Docker from the Dockerfile's `local` target, with no
Lightsail and no Obsidian Sync. `docker-compose.local.yml` mounts `~/Vault`
read-only, so write tools fail until you change that mount:

```bash
npm run dev:docker
```

### MCP Inspector

Interactive browser UI for testing all tools:

```bash
# Terminal 1 — start the server
mkdir -p .data && PUBLIC_URL=http://localhost:8000 MCP_AUTH_TOKEN=local-dev-token VAULT_PATH=~/your-vault INDEX_DB_PATH=.data/index.db npm run dev:mcp

# Terminal 2 — launch the inspector
npx @modelcontextprotocol/inspector
```

In the Inspector, enter `http://localhost:8000/mcp` as the URL and
`local-dev-token` as the Bearer token.

## Agent command setup

Claude Code uses the committed session/worktree hook. Other clients can opt in
through `.claude/hooks/prepare-command.sh`:

| Operation     | Behavior                                          |
| ------------- | ------------------------------------------------- |
| `environment` | Select Node without writing install state         |
| `prepare`     | Select Node and wait for dependency and SST setup |

1. Invoke the entry point with the chosen operation. Send JSON with the
   checkout's `cwd` and `hook_event_name: "PreToolUse"` on stdin.
2. Require a successful exit and stdout containing one nonempty absolute
   directory with an executable `node`. Both operations print only the
   selected physical Node bin directory.
3. Prepend the validated directory to the original command's PATH.

Ordinary `install-deps.sh` calls keep empty stdout and their existing behavior.
With nvm, selection uses the checkout's `.nvmrc` version when installed, then
nvm's default alias. If neither lookup finds an executable, or nvm is
unavailable, selection uses the current PATH. Setup never downloads Node.

Setup keeps the existing per-worktree lock and nonblocking failure behavior;
an exit of zero does not prove dependencies are ready. Check the actual test or
build result. Callers must allow time for setup and its lock wait. A checkout
without this entry point has not opted in.

## The `cli/` Package

`cli/` is a separate npm package (`npx vault-cortex@latest init`) that scaffolds the
[deploy quickstarts](./deploy/). It is **not** an npm workspace — its two
runtime dependencies (`commander`, `@clack/prompts`) are also pinned in the
root `devDependencies` at identical versions, so the root `npm ci` covers
development. A test fails if the versions drift.

- Build: `npm run build` compiles both the server and `cli/` (or
  `npx tsc -p cli/tsconfig.json` alone)
- Test: `npm test` includes `cli/src/**/*.test.ts`
- Try it: `node cli/dist/bin.js init --help`

**Env block sync:** The optional env blocks in `cli/src/rules/env-templates.ts` are derived
from `deploy/*/.env.example`. If you change any `.env.example`, run
`npm run sync:cli-env-blocks` in the same PR — drift tests fail CI otherwise.

**Publishing:** CLI releases are explicit and independent of server releases —
nothing publishes to npm as a side effect of a server release. The maintainer
runs the **"Release CLI"** workflow (Actions tab), choosing a
`patch`/`minor`/`major` bump (or `none` to publish the current version); it
bumps `cli/package.json` on `main`, tags `cli-v<version>`, publishes to npm
via [Trusted Publishing](https://docs.npmjs.com/trusted-publishers) (OIDC) —
no npm token secret is stored in the repo — and creates a `cli-v<version>`
GitHub release (marked non-latest so server releases keep the "Latest"
badge). The trusted publisher is
configured in the npm package settings for this repo + `cli_release.yml`. PRs
that change `cli/` should **not** bump the version — the release workflow owns
it. The npm package is deliberately absent from `server.json` — it's a
scaffolder, not a way to run the server.

**Releases with nothing to list:** A `patch`, `minor` or `major` release whose
[notes](#release-process) would list no commit since the last CLI release stops before anything is
tagged or published. The maintainer can dispatch it again with `force` to
release anyway.

**Beta testing:** The same **"Release CLI"** workflow supports a `beta` bump
option that publishes a prerelease under the `beta` dist-tag for testing CLI
changes before a real release. Dispatch from any branch — the version is set
to `{current}-beta.{run_number}` ephemerally (no commits, no tags, no GitHub
release). Test with `npx vault-cortex@beta`. The `latest` dist-tag is never
touched.

## Code Conventions

All code conventions — style, naming, logging, test patterns, MCP tool naming —
are documented in [AGENTS.md](./AGENTS.md). That file is the single source of
truth. Key points:

- Functional over OOP, arrow functions, factory/closure pattern
- TypeScript strict mode, Zod for MCP schemas, no `any`
- MCP wire format uses `snake_case`; internal TypeScript uses `camelCase`
- Tests read as a behavioral spec — one focused `it()` per behavior

## Pull Request Process

**Before a feature PR:** a new feature (a tool, a prompt, a setting, a
parameter, a change to what a tool does) starts as a
[feature request](https://github.com/aliasunder/vault-cortex/issues/new?template=feature_request.yml),
so the design is agreed with the maintainer before you write code. A bug fix
can go straight to a PR. A feature PR ships with the tests
[AGENTS.md](./AGENTS.md) asks for.

**Before you finish any PR,** walk the checklist under
[Files that track feature surface](#files-that-track-feature-surface) and
update each doc or generated file the change affects. For a new, changed or
removed setting, also walk [Environment variables](#environment-variables).

1. **Branch from `main`** — use a descriptive prefix (`feat/`, `fix/`, `docs/`,
   `refactor/`, `chore/`)
2. **Keep PRs focused** — one logical change per PR
3. **Check before pushing** — every commit runs the pre-commit hook: the
   typecheck, knip, and ESLint, Prettier, markdownlint and ShellCheck on
   the staged files. Before pushing, run the two checks it leaves out:

   ```bash
   npm test && npm run build
   ```

4. **Start the PR title with a type** — `type: description` or
   `type(scope): description`. A squash merge makes the title the commit
   subject, and the [release notes](#release-process) file each commit by its
   type, so the `pr-title` check fails a title without one. Pick the type by
   the PR's main change:

   | Type            | Use it when the PR                                                              |
   | --------------- | ------------------------------------------------------------------------------- |
   | `feat` / `fix`  | Adds or repairs something in the server or the CLI                              |
   | `perf`          | Makes the server or the CLI faster with the same behavior                       |
   | `refactor`      | Restructures code with the same behavior                                        |
   | `docs`          | Changes what a reader learns from the documentation                             |
   | `ci` / `build`  | Changes CI or the AWS setup (`ci`), or how the code or image is built (`build`) |
   | `test` / `eval` | Changes only tests, or only the search eval                                     |
   | `chore`         | Does upkeep, such as dependency bumps, agent hooks or dev scripts               |

5. **Fill out the PR template** — its checklist repeats step 3
6. **Required checks must pass** — the `main` ruleset requires these;
   each blocks the merge and the finding details are in its job log:
   - `pr-title` — the PR title starts with a type (step 4)
   - `checks` — prettier, lint, markdownlint, lint:shell, knip, test, and
     build, then the Lambda authorizer's tests on Node 24, the version the
     Lambda runs
   - `cli-smoke (22)` / `cli-smoke (24)` / `cli-smoke (26)` — builds the
     CLI and runs `init` on the engines floor (22.12), on Node 24 and on
     Node 26, catching APIs too new for the CLI's `engines` range;
     `cli-smoke (22)` also asserts the too-old refusal on Node 20
   - `arch-smoke (amd64)` / `arch-smoke (arm64)` — builds the Docker image
     and boots it on a native runner for each architecture, runs the upgrade
     tests (`npm run test:upgrade`), then boots the
     remote image with a stubbed Sync client to run its init chain
     end-to-end (`npm run test:remote-boot`)
   - `gitleaks` — secret detection over `main` plus the PR's commits, so a
     finding on `main` fails every open PR until it is cleaned up
   - `trivy-pr` — vulnerability scan of the Docker image built from your
     branch; a fixable CRITICAL/HIGH CVE fails it

## Issues

- **Bug reports:** use the
  [bug report template](https://github.com/aliasunder/vault-cortex/issues/new?template=bug_report.yml)
  — include steps to reproduce and your environment
- **Feature requests:** use the
  [feature request template](https://github.com/aliasunder/vault-cortex/issues/new?template=feature_request.yml)
  — describe the problem before the solution; required before a feature PR
- **Security issues:** see [SECURITY.md](./SECURITY.md) — report privately, not
  as a public issue

## Breaking changes

Server and CLI release notes (`.github/scripts/generate-notes.sh` and
`.github/scripts/generate-cli-notes.sh`) lead with a **⚠ BREAKING CHANGES**
section when a commit they list is breaking; [Release Process](#release-process)
says which commits each script lists. Breaking changes are detected
from the **merged PR**, read via the API at release time — the reliable
source: a squash commit's body is often dropped at merge (e.g. the GitHub
mobile app), but the PR body and labels always survive.

A breaking PR that changes `cli/` and no file the server is built or installed
from (`generate-notes.sh` lists them) gets its breaking line in the CLI notes
only. The server notes still list the commit, with no line in the ⚠ section.

To mark a PR as breaking, add a **`BREAKING CHANGE:` footer** (its own
paragraph) at the **end of the PR description**. Its text becomes the
descriptive line in the ⚠ section. Example:

> BREAKING CHANGE: `vault_read_note` outline mode now returns an object
> `{ leading_callout?, headings }` instead of a bare array; clients parsing it
> as an array must read `.headings`.

Also recognized as breaking signals: a **`breaking-change` PR label** (optional —
create it once under repo Settings → Labels if you want a clickable flag) and a
**`!` type marker** in the squash subject (`feat(scope)!: …`), which survives the
merge even when the body is dropped. The `BREAKING CHANGE:` footer is preferred
because it carries the descriptive line; the label and `!` only flag that a change
is breaking.

The committed tool-surface baseline
(`src/vault-mcp/mcp-core/__tests__/__snapshots__/tool-surface/`) is the
byte-level record of the MCP wire surface. A PR that changes tool schemas,
descriptions, prompts, or server instructions regenerates it with
`npm run snapshot:update`, and the baseline diff is where reviewers judge
whether the change is breaking, against the covered surfaces in
[VERSIONING.md](./VERSIONING.md). The baseline captured at each release
commit is the regression reference for the next.

`tool-surface-snapshot.test.ts`, which checks the baseline, also caps the tool
list's size, because some clients load every tool definition into each
conversation. Each checked combo's total must stay within a per-tool allowance
(`CHARS_PER_TOOL_ALLOWANCE`) times its tool count.
`npm run report:tool-surface-size` prints per-tool sizes, and a PR that raises
the allowance states why.

## Release Process

Releases are cut by the maintainer: Actions tab → "Manual Release" → choose
`patch`/`minor`/`major`. The workflow runs the embedding and upgrade tests, then bumps the
version, deploys, and creates the GitHub Release. If either fails,
the release stops before the version bump;
[DEPLOY.md](./DEPLOY.md#cutting-a-release) lists the causes and what to do
for each.

Direct commits to `main` are blocked by a branch ruleset — all changes land
via PR. Only the release workflows push to `main` directly, for their
version-bump and CHANGELOG commits.

The CLI releases separately: Actions tab → "Release CLI" (see
[The `cli/` Package](#the-cli-package)).

After a server release that changes tools, prompts, the `server.json`
description or the `package.json` keywords, the maintainer runs
`npm run publish:lobehub` to regenerate the LobeHub manifest
(`lhm.plugin.json`, gitignored) and publish it.

What each release's notes list:

- **Server releases** (`.github/scripts/generate-notes.sh`): every commit
  since the last release, except:
  - release bumps
  - dev-dependency bumps: commits with the `deps-dev` scope, and commits that
    change only `devDependencies` or `overrides` in the root `package.json`,
    and in `package-lock.json` only packages marked `"dev": true`
  - Claude Code hook changes (commit scope `hooks`)
  - test changes (commit type `test`)
  - commits that change only these files:
    - `AGENTS.md` and `CHANGELOG.md`
    - dotfiles at the repository root, such as `.gitignore` and
      `.prettierignore`, except `.dockerignore` (it decides what the image
      build copies) and `.env.example` (DEPLOY.md has deployers copy it)
    - files under `.claude/`, `.devin/` or `.husky/`
- **CLI releases** (`.github/scripts/generate-cli-notes.sh`): every commit
  that changes `cli/`, including dependency bumps that edit
  `cli/package.json`, except commits whose added and removed lines under
  `cli/` are all:
  - blank
  - in files under any `__tests__/` folder in `cli/src/`
  - the `"version"` line of `cli/package.json` (the release bump)
  - lines in `.ts` files that start, after any indent, with `#`, `//`, `/*`
    or `*`, taken as comments (a code line that starts the same way, such as
    a `#private` field, is skipped too). The `#` case covers the comment text
    of the `.env` templates in `cli/src/rules/env-templates.ts`. A `#` line shaped like a setting (`# KEY=value`) still
    counts: the templates ship optional settings commented out, for the user
    to uncomment.

  The comment rule covers only `.ts` files: in `cli/README.md` and every
  other file, a line starting with `#`, `//`, `/*` or `*` counts.

See the [DEPLOY.md CI/CD section](./DEPLOY.md#cicd) for details on each workflow.

## Upgrading pinned dependencies

Four pins track something outside this repo. Treat each bump as a potential
regression and re-verify that package's contract below before merging.

| Package             | Pinned in                                                     | Tracks                                                                             | Dependabot       |
| ------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------- |
| `rrule`             | root `package.json`                                           | the version the Tasks plugin declares                                              | excluded         |
| `remark-parse`      | root `package.json`, with `overrides` for its dependency tree | the release Obsidian's metadata cache forked                                       | excluded         |
| `parse-entities`    | root `package.json`                                           | the version remark-parse 8 calls, which link destinations decode with              | excluded         |
| `obsidian-headless` | `obsidian-headless/package.json` and its lockfile             | the Sync CLI whose observed behaviour the `:remote` image's init scripts depend on | a PR per release |

### Upgrading rrule (recurrence parity)

`recurrence.ts` transliterates the Tasks plugin's recurrence logic
(`Recurrence.ts` + `Occurrence.ts`) and pins `rrule` to the exact version
the plugin declares, so rule parsing and next-hit computation match the
plugin by construction. The pin is deliberately excluded from Dependabot.
On any rrule bump — or when re-verifying against a newer Tasks plugin
release — re-check each of these against the plugin source before merging:

- The rule grammar split (`/^([a-zA-Z0-9, !]+?)( when done)?$/i`) and the
  `parseText` try/null handling.
- Reference-date priority (due → scheduled → start; flipped to due →
  start → scheduled under `removeScheduledDateOnRecurrence`).
- The month/year overflow walk-back: the rule's start date (rrule's
  `dtstart`) moves with each step, and a rule whose text contains `" on "`
  (an explicit day, "every month on the 31st") skips the walk-back — month
  rules only.
- The fields `createNextOccurrence` sets on the next occurrence: block
  link, 🆔, and ⛔ cleared; created date replaced per `setCreatedDate`,
  never carried forward.
- The `recurrence.test.ts` vectors lifted from the plugin's own
  `Recurrence.test.ts` — refresh them from the new release's tests.

Two deliberate divergences are pinned by tests, each contracted where it
lives: exhausted finite rules complete without spawning (`recurrence.ts`'s
docstring), and calendar-invalid dates are nulled at parse time
(`calendarValidOrNull` in `tasks.ts`). A behavior change in either is a
decision, not a drift fix.

### Upgrading remark-parse (body-tag, link, comment and heading parity)

`obsidian-markdown/body-tags.ts` finds a note's `#tags` with
`remark-parse@8.0.3`, the version Obsidian's metadata cache forked, plus
Obsidian's syntax as tokenizers in `obsidian-remark-parser.ts`. The pin is
excluded from Dependabot, and 8.0.3 is the last 8.x release, so an advisory
anywhere in its dependency tree is answered with an `overrides` entry, as
`trim` is. `obsidian-markdown/links.ts` decodes link destinations with
`parse-entities@2.0.0`, the version remark-parse 8 calls, so bump the
parse-entities pin only together with remark-parse.

Never open, read or copy Obsidian's app code (`worker.js`, `app.js`) when
editing the code this section re-checks.
[AGENTS.md](./AGENTS.md#upgrading-pinned-dependencies) lists the files.
Obsidian is proprietary and this repo is MIT, so those files are written from
Obsidian's observed behaviour only. The only permitted contact is running
`worker.js` as a black box and reading its answers, as the scripts below do.

Re-check the parser, the link scanner, the `%%` comment rule and the heading
rules against Obsidian when remark-parse changes and when Obsidian ships a new
release:

1. Extract `worker.js` from the installed app:
   `npx -y @electron/asar extract "<app-dir>/obsidian-<version>.asar" <dir>`
   (on macOS, `<app-dir>` is `~/Library/Application Support/obsidian`).
2. Regenerate the vectors:
   `npm run vectors:body-tags -- <dir>/worker.js <version>`. It asks that
   worker for every input in
   `src/vault-mcp/obsidian-markdown/__tests__/fixtures/obsidian-body-tag-vectors.json`
   and rewrites each expected answer.
3. Run `npx vitest run src/vault-mcp/obsidian-markdown/__tests__/body-tags.test.ts`
   and `npm run compare:body-tags -- <dir>/worker.js --documents 300000 --out disagreements.json`.
4. When the comparison finds disagreements, `disagreements.json` holds each
   shrunk input as a `{ label, input }` record. Pass that file as the third
   argument to step 2's command, then fix the parser until every row passes.
5. Re-record the link vectors, whose `obsidian` field holds the links
   Obsidian stored for each row's text:
   1. Put each row's text in a JSON array: `input` in `links.test.ts`,
      `written` in `mover.test.ts`.
   2. Run `npm run oracle:body-tags -- <dir>/worker.js <inputs.json>` and copy
      each `storedLinks` answer into its row's `obsidian` field.
   3. Run
      `npx vitest run src/vault-mcp/obsidian-markdown/__tests__/links.test.ts src/vault-mcp/vault-operations/__tests__/mover.test.ts`.
   4. Fix each failing row:
      - a `links.test.ts` row whose `expected` no longer follows from its
        `obsidian` answer: set `expected` to the targets that answer gives,
        then fix the scanner in `links.ts` until the row's extraction test
        passes;
      - a `mover.test.ts` row where Obsidian no longer stores the moved
        path for each written link: fix `encodeMarkdownDestination` in
        `links.ts`, then re-record the row's `written` text.
6. Re-record the `%%` comment and heading vectors:
   1. Run `npm run oracle:body-tags -- <dir>/worker.js <vectors.json>` on
      `obsidian-comment-vectors.json` and on `obsidian-heading-vectors.json`,
      both in `src/vault-mcp/obsidian-markdown/__tests__/fixtures/`. Copy each
      `headings` answer, and each comment row's `taskLines` answer, into its
      row.
   2. Run
      `npx vitest run src/vault-mcp/obsidian-markdown/__tests__/headings.test.ts src/vault-mcp/obsidian-markdown/__tests__/tasks.test.ts`.
   3. Fix each failing row, leaving the tests titled "unlike Obsidian" alone,
      because they differ on purpose:
      - a comment row: fix `advanceLineState` in `lines.ts`;
      - a heading row: fix `headings.ts`, or the `$$` rules in `lines.ts`. Body
        tags use those `$$` rules too, so after changing one, run the body-tag
        checks in the main list's step 3 again.

For a one-off question, `npm run oracle:body-tags -- <dir>/worker.js <inputs.json>`
prints Obsidian's raw tags, listed names, stored links, headings and task
lines for each input.

### Upgrading obsidian-headless

The Sync CLI's [documentation](https://obsidian.md/help/sync/headless)
covers usage, not internals, so the `:remote` init chain and the server's
letter-case renames depend on behaviour observed in the pinned `cli.js`.
Treat every bump of `obsidian-headless/package.json` as a potential
regression and re-verify each contract against the new source before merging:

- Verbs and flags the scripts call: `login`, `sync-config` (including
  `--mode` and `--json`), `sync`, `sync --continuous`,
  `sync-setup --vault --device-name`, `sync-list-remote --json` and
  `sync-list-local --json`. `sync-config --json` prints `vaultId`
  and `syncMode` (`bidirectional` when unset), and an unknown `--mode`
  value exits non-zero, which `init-setup-vault` treats as fatal.
- Each vault's setup is `obsidian-headless/sync/<vaultId>/config.json`, and
  every command uses the first setup, in folder-name order, whose
  `path.resolve(vaultPath)` is the working folder. `check-sync-vault` relies
  on these outputs, captured as vectors in its test file:
  - `sync-config --json` exits 3 when no setup matches the folder and 1 when
    a setup without `vaultPath` sorts first, and it skips a setup file it
    can't read or parse;
  - `sync-list-local --json` lists `{ id, path, host }` per setup;
  - `sync-list-remote --json` lists owned and shared vaults with `id` and
    `name`, and needs the token;
  - `sync-setup` resolves `--vault` by ID first, then by a unique name.
- `sync-setup` rewrites the whole config on every boot without the filter
  fields or `syncMode`. `sync-config --file-types` / `--excluded-folders` /
  `--configs` then queue only the recorded server files that the new value
  allows and the reset defaults block, so some changes queue nothing.
- `ob sync` creates `<vault>/.obsidian/` and a `.obsidian/.sync.lock`
  directory before transferring anything. `vault_has_content` in
  `init-first-sync` therefore treats an `.obsidian/` folder that holds
  nothing but `.sync.lock` as an empty vault.
- The device's file record is
  `obsidian-headless/sync/<vaultId>/state.db` under `$XDG_CONFIG_HOME`,
  table `local_files`. The deletion-storm guard in `init-first-sync` reads it.
- Files delivered by `sync --continuous` are recorded in that same
  table as they arrive, and a file deleted locally has its row removed at
  once. The stub's `sync-record` and `sync-forget` verbs mirror the two.
- A rename that changes only letter case (`letter-case-renamer.ts`) waits for
  that row's removal. The remote-boot oracle (`fixtures/sync-engine-oracle.ts`)
  runs the rename against the engine. It does not cover these three, so
  re-check them by hand:
  1. The engine removes a file's row and its own in-memory entry for the file
     in one step.
  2. The table's `path` is in Unicode NFC form, with U+00A0 and U+202F
     replaced by plain spaces.
  3. The database is in WAL mode, so the server can read it during a write.
- `init-first-sync` queues every file the engine knows about but this
  device does not hold, so that each one downloads before the engine's
  deletion scan. The script's header lists the steps of a sync in order and
  explains why. Two remote-boot tests run the image's own engine: the oracle
  takes it through those steps, and `first-sync-with-engine.test.ts` runs the
  script and the engine together. They do not cover these three, so re-check
  them by hand in the new `cli.js`:
  1. `sync --continuous` backs off a failed download and still runs the scan.
  2. Skipping a superseded queued entry deletes every queued row for that
     path (`DELETE FROM pending_files WHERE path = ?`).
  3. A folder's `server_files` row can have `uid` 0 (`_sync()` writes it when
     it uploads a folder), and a file's row never does. The queue step skips a
     second row with the same `uid`.
- In `pull-only`, `init-first-sync` also drops a queued download whose
  `hash` equals the local record's `synchash`, which would replay the synced
  version over a local edit. The oracle scenarios named in parentheses cover
  their behaviour, and the pull-only edit test in
  `first-sync-with-engine.test.ts` covers 1 and the cursor half of 4. Re-check
  by hand behaviour 5 and the upload half of 3:
  1. The re-queue in the `sync-setup` bullet above includes files this
     device already downloaded (`ss()`, `changeFilter`).
  2. `pull-only` and `mirror-remote` download a queued file over a differing
     local copy, and two-way sync keeps the copy ("edited, synced version
     queued" in each of the three modes).
  3. A download, or an upload, sets `synchash` to the SHA-256 hex of the
     bytes, equal to the record's `hash`; a local edit leaves it
     ("downloaded, pull-only", "edited, not queued, pull-only").
  4. `pull-only` runs neither an upload nor a deletion scan after the
     pending loop ("edited, not queued, pull-only", "not queued,
     pull-only"), and the sync cursor is past a dropped row, so the server
     never sends that row again.
  5. Pending rows load once, when the engine starts, in `uid` order, and a
     later row for the same path supersedes an earlier one.

- The setup page (`src/vault-mcp/setup/`) and the npm CLI
  (`cli/src/adapters/`) mirror `ob login` and the `/vault/list` and
  `/vault/access` calls `ob sync-setup` makes. No test runs the new
  `cli.js`, so check by hand that it still reads the sign-in error "2FA
  code" as a request for a code ("2FA code is incorrect" as a wrong one) and
  a listed `password: ""` as an end-to-end encrypted vault. Then recompute
  the key-hash vectors in both `vault-key.test.ts` files with its own
  functions; `obsidian-api-parity.test.ts` fails until the server and the
  CLI agree.

The remote-boot scenarios never run the real CLI — they run the stub
(`src/__tests__/docker/fixtures/ob`), which imitates the behaviour listed
above. So if a new CLI version behaves differently, those tests still pass,
because the stub still behaves the old way. Only the sync-engine oracle and
`first-sync-with-engine.test.ts` run the image's real engine. After updating
the pinned version:

1. Update these to match the new version:
   - the stub;
   - the settings `helpers/first-sync-device.ts` writes in place of
     `sync-setup`;
   - the minified names in `fixtures/load-sync-engine.ts`: the closing
     `x.parse();` call, and `is` as the engine class's name.
2. Run the remote-boot tests (those two among them) and the init-script
   tests.
3. Boot the new image once against real Obsidian Sync. Confirm the first
   sync and continuous sync in the logs, and check that `local_files`, the
   table the guard counts, lists the synced files.

## Files that track feature surface

Each file in this list describes part of the project or is generated from it,
so a change elsewhere can leave it out of date. Before you finish a PR, walk
the list and update each file whose entry names your change.
[AGENTS.md](./AGENTS.md#files-that-track-feature-surface) names the files for
the most common changes and holds more rules for editing them.

- `README.md`: New deployment mode, new feature worth mentioning in the value prop, new required setting or a switch most installs change (its Configuration table)
- `ARCHITECTURE.md`: New component, requirement, or design decision; component diagram changes. Write for scannability: bullet lists and numbered pipelines over dense prose.
- `ROADMAP.md`: Direction genuinely changes — a priority shifts between Planned and Exploring, or a non-goal is decided. Refreshed in periodic passes that remove completed Planned entries; not updated per feature PR, and shipped items are never promoted into Delivered, a static foundations sketch
- `server.json`: Description changes, and a new setting or changed default the `:latest` image reads (`templates.test.ts` compares only the names, with `deploy/local/.env.example`). `description` allows 100 code points, so em dashes are safe (CI guards it).
- `Dockerfile`: OCI `image.description` label — keep in sync with `server.json` and `deploy.yml` descriptions
- `assets/social-preview.svg` + `.png`: Feature category changes (rendered in the image); regenerate PNG after SVG edits (run `npm run render:social-preview`)
- `.devin/wiki.json`: New architectural area (new page), new tool or prompt, module renamed/moved (update `repo_notes` or `purpose` references). Purposes stay structural — what the page covers and which modules and tools — never capability narratives, counts, or tuning values. A generated page tends to leave out what its purpose doesn't name, so the Tool Reference purpose names every tool (`tool-registry.test.ts` compares the names).
- `src/vault-mcp/mcp-core/__tests__/__snapshots__/tool-surface/`: Any change to tool schemas, descriptions, annotations, prompts, or server instructions — run `npm run snapshot:update` and commit the result in the same PR. A dependency bump that changes the MCP SDK's schema serialization needs the same regen commit: that CI failure is the gate working, not flake.
- `deploy/local/` + `deploy/remote/`: New env var, changed default, new deployment step, or Docker Compose service change — update `.env.example` and `README.md` in the affected directory
- `render.yaml` + `deploy/render/` + `deploy/railway/`: A variable the image needs at boot is added or renamed, a shipped default changes (plan, disk size, hop count, health path, port), or the image tag changes. `templates.test.ts` pins `render.yaml`. A PR that edits a table under [Railway template](#railway-template) follows the steps there
- `.env.example` (root): New env var or changed default for the Lightsail reference deployment
- `cli/README.md`: Feature description or search capability changes — this is the npmjs.com landing page
- `llms-install.md`: A setup path, a CLI command it runs, `.env`, a client's sign-in, or a section it links changes. Link files there, never folders. Before a change merges, fresh agents on mid-tier models follow its final text in throwaway folders
- `cli/src/rules/env-templates.ts`: Auto-synced optional blocks from `deploy/*/.env.example` via `npm run sync:cli-env-blocks` — run the script after editing deploy/ env files
- `CONTRIBUTING.md`: CI pipeline, repo settings, or release conventions change
- `DEPLOY.md`: Infrastructure, env vars, or deployment procedure changes
- `GOVERNANCE.md`: Access to a sensitive resource changes — a registry, bot, or workflow credential is added or dropped, or a collaborator gains rights. The Access list and Continuity paragraph name concrete credentials, so they must track the workflows' secrets
- `SECURITY.md`: The attack surface or its protections change — a new endpoint, auth layer, guard, scanner, or credential kind. The scope, hardening, setup-mode, and Secrets Management sections state what the code and CI actually do, and a stale claim here misleads vulnerability reporters
- `VERSIONING.md`: A covered surface changes shape — a route, image tag, volume path or vault convention the server reads is added or removed — a covered part is deprecated, the breaking-change flags change, or an enforcement check is added or removed.
- `DOCKERHUB.md`: Auto-generated — regenerate via `npm run generate:dockerhub-readme` whenever README.md changes. Do not edit manually.
- `.github/workflows/dockerhub-description.yml`: Description changes. Reads from `DOCKERHUB.md`. Docker Hub limits short descriptions to 100 UTF-8 **bytes**, not characters — an em dash costs 3 (CI guards the byte length).
- `lhm.plugin.json`: Generated and gitignored — never edit or commit it.

## Environment variables

When adding, removing, or changing an env var that the server or a `:remote`
init script reads, update every downstream surface, with existing entries as a
pattern. Not every var goes in every file:

- Container-internal vars (`HOST`, `INDEX_DB_PATH`, `INSTALL_METHOD`) are
  hardcoded in compose and skip `.env.example` and the guides' Configuration
  tables.
- A var that `.env` must not change gets a hardcoded line in the deploy compose
  files, even an empty one (`STORAGE_ROOT: ""`), because they pass every line of
  `.env` to the container.
- A value one deployment's platform fixes is hardcoded in that deployment's
  compose file and skips its `.env.example` and workflows: the root
  `docker-compose.yml` sets `PROXY_MAX_BODY_BYTES` to API Gateway's limit, while
  the deploy compose files pass it through for self-hosters.
- Remote-only vars (`OBSIDIAN_AUTH_TOKEN`, `PUID`, etc.) only go in the remote
  surfaces.

The surfaces:

1. **Source** — where the image reads the var:
   - the server: an `env-var` definition in `src/vault-mcp/config.ts`,
     `server.ts` or `setup/setup-server.ts` (`src/logger.ts` reads `LOG_*`
     from `node:process` `env` directly)
   - a `:remote` init script under `rootfs/etc/s6-overlay/scripts/`: `$VAR` in
     that script (`init-setup-vault` reads `SYNC_FILE_TYPES`)
2. **Deploy compose** (`deploy/local/docker-compose.yml` and/or
   `deploy/remote/docker-compose.yml`) — add `${VAR:-default}` passthrough
   in `environment:`
3. **Deploy .env.example and Configuration table** (`deploy/local/` and/or
   `deploy/remote/`):
   - `.env.example`: the var with a comment and its default; these files
     are the source of truth for optional var documentation
   - the guide's `README.md`: a Configuration table row, which no drift
     test checks
   - the root `README.md`: a Configuration table row, only for a required
     var or a switch most installs change
4. **Run `npm run sync:cli-env-blocks`** — syncs the optional sections from
   step 3 into `cli/src/rules/env-templates.ts` (`LOCAL_OPTIONAL_BLOCK` /
   `REMOTE_OPTIONAL_BLOCK`).
5. **Root .env.example** — Lightsail reference deployment (if applicable)
6. **Root compose files**:
   - `docker-compose.yml` runs on the Lightsail instance: add the
     `${VAR:-default}` passthrough for every var the reference deployment
     reads, or the value step 7 writes to the instance `.env` never reaches
     the container
   - `docker-compose.local.yml` builds the `local` image for development on
     your machine: add the same passthrough for a server var you may set
     locally
7. **Deploy workflows** (`.github/workflows/deploy.yml`,
   `.github/workflows/test_deploy.yml`) — write the Lightsail `.env` from
   repo Variables, and from repo Secrets for a credential. A var the
   workflows never write can never reach the instance.
   - A required var goes in the always-written block; an optional var goes
     in the conditional block (unset Variable = no line written).
   - Each new Variable or Secret gets a row in its table under
     [DEPLOY.md → CI/CD configuration](./DEPLOY.md#cicd-configuration).
8. **Hosted templates** (`render.yaml` and the
   [Railway template](#railway-template) table below) — the Render and
   Railway guides' Configuration sections cover an optional var by reference
   to the remote guide's table, so add a var to the templates only when one of
   these holds:
   - the image needs it at boot, or it has no derivation
   - the maintainer chooses to pre-fill it with the image's default, so a
     user can edit it in place
9. **Registry manifest** (`server.json`) — an `environmentVariables` entry
   for a setting the `:latest` image reads, container-internal vars excepted.

CI drift tests in `cli/src/rules/__tests__/templates.test.ts` catch omissions in
the compose files, `.env.example` files and CLI templates (steps 2–4) and in
`server.json` (step 9) after the fact. They also pin `render.yaml` and the
[Railway template](#railway-template) table (step 8).

## Railway template

The Railway one-click template (`railway.com/deploy/vault-cortex`) lives in
Railway's Template Composer, not in this repository; `deploy/railway/README.md`
is the user-facing guide. Re-creating the template from scratch is mechanical —
these are its settings:

| Setting           | Value                                                 |
| ----------------- | ----------------------------------------------------- |
| Service name      | `vault-cortex`                                        |
| Source            | Docker image `ghcr.io/aliasunder/vault-cortex:remote` |
| Volume            | mount path `/persist`                                 |
| Public networking | HTTP, port `8000`                                     |
| Healthcheck path  | `/healthz`                                            |
| Restart policy    | On failure (Railway's default)                        |

Variables, in the order the deploy form shows them (everything after the six
inputs sits under **Pre-Configured Environment Variables**, collapsed):

| Variable                          | Value                                 | Description shown on the deploy form                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TZ`                              | _(optional input)_                    | Your timezone as an [IANA name](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones#List) (`America/Toronto`) — decides what "today" means for daily notes, task due dates, and memory timestamps. Leave empty for UTC                                                                                                                                                                                                                                                                                                                                                                      |
| `VAULT_NAME`                      | _(required input)_                    | Your vault's name, the same as it is in Obsidian                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `VAULT_PASSWORD`                  | _(optional input)_                    | Only if your vault uses end-to-end encryption; otherwise leave empty                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `SYNC_FILE_TYPES`                 | _(optional input)_                    | Attachment types to sync, comma-separated — the same toggles as Obsidian's Sync → Selective sync. **Valid values:** image, audio, video, pdf, unsupported. **Leave empty for the default:** image,audio,video,pdf,unsupported; a value you enter replaces the whole list. Text files such as CSV, JSON, TXT, HTML and scripts fall under unsupported, Obsidian's **Sync all other types**. The server uploads the ones an agent writes, and other devices send and receive them only with that option turned on in their own Sync settings. To keep them off the server, enter image,audio,video,pdf |
| `OBSIDIAN_AUTH_TOKEN`             | _(optional input)_                    | Leave empty to sign in through the `/setup` page after deploy, or paste a token from `npx vault-cortex@latest get-sync-token`                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SYNC_EXCLUDED_FOLDERS`           | _(optional input)_                    | Folders to leave out of sync, comma-separated — the same list as Obsidian's Sync → Excluded folders. Leave empty to exclude nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `MCP_AUTH_TOKEN`                  | `${{secret(64, "0123456789abcdef")}}` | Generated for you — the token your MCP client enters on the consent page                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `PORT`                            | `8000`                                | The port the image listens on. Leave as is.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `STORAGE_ROOT`                    | `/persist`                            | Where the volume is mounted — vault, search index and its models, Sync device state, and logs live under it. Leave as is.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `DEVICE_NAME`                     | `vault-cortex`                        | The device name that labels this container's changes in Obsidian's sync log                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `TRUST_PROXY_HOPS`                | `2`                                   | Railway proxies between a visitor and the container, so the server sees the visitor's real address                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `RAILWAY_HEALTHCHECK_TIMEOUT_SEC` | `900`                                 | How long Railway waits for the first health check — the first start downloads the vault and builds the index                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MEMORY_ENABLED`                  | `true`                                | The About Me/ memory layer and its tools. Set false to hide them and skip creating the folder                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `EMBEDDING_ENABLED`               | `true`                                | Semantic search. Set false to skip the models and use keyword search only — fits in much less memory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `READONLY_MODE`                   | `false`                               | Set true to hide every tool that changes the vault — clients can only read and search. Always on when SYNC_MODE is pull-only or mirror-remote                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `FILE_TOOLS_ENABLED`              | `true`                                | vault_read_file, vault_write_file, vault_delete_file, vault_move_file and vault_list_files. Set false to hide them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `UPLOAD_LINKS_ENABLED`            | `false`                               | Set true to let an agent that can run curl save a large image, PDF or text file straight from its machine, without sending it through the conversation. The agent gets a one-time link for one file, which works without your MCP token and has to be used within 3 minutes. It needs FILE_TOOLS_ENABLED on, and read-only mode hides it                                                                                                                                                                                                                                                             |
| `SYNC_MODE`                       | `bidirectional`                       | Sync direction: bidirectional, pull-only (the server receives changes and never uploads any), or mirror-remote (the same, and Obsidian Sync also undoes any change made to the server's copy by hand). In both one-way modes, every tool that changes the vault is hidden, whatever READONLY_MODE says. An invalid value stops the container at boot                                                                                                                                                                                                                                                 |
| `CONFLICT_STRATEGY`               | `merge`                               | Obsidian Sync conflict resolution: merge integrates changes automatically; conflict writes a separate conflict file                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

Any edit to these two tables is a change to the live template, whether it is
the image tag, a variable's presence, default or description, the port, or the
health path. No test checks the live template, and only the maintainer can
re-publish it:

1. A pull request that edits either table says so in its description.
2. When the pull request merges, the maintainer re-publishes the template in
   the Composer. Clicking Apply there publishes it; there is no separate
   publish step.

Until the re-publish, the deploy form keeps offering the old template. A
re-publish reaches new deployments only, because Railway sends no update to a
deployment made from a Docker-image template.

## Adding a hosting platform

Before adding a hosting platform, confirm it runs the image's entrypoint as
PID 1, which s6-overlay v3 requires. Deploy the `:remote` image there with
only `MCP_AUTH_TOKEN` set, then read the container log:

- A platform that injects its own init stops at
  `s6-overlay-suexec: fatal: can only run as pid 1`.
- A platform that passes reaches the init scripts, where `init-check-auth`
  finds no Sync token and selects setup mode, and `/healthz` answers
  `{"ok":true,"mode":"setup"}`.

## License

By contributing, you agree that your contributions will be licensed under the
[MIT License](./LICENSE). Note that the published `:remote` image bundles
Obsidian's proprietary `obsidian-headless` CLI (see the README license note) —
the MIT license covers this repository's code, not that component.
