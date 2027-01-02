# Versioning

vault-cortex follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
It ships as two things with their own version numbers: the server (a
Docker image) and the `vault-cortex` npm package (a CLI that sets the
server up and runs it). This document says which parts of each a version
number covers, how a covered part is retired, and how the two versions
relate.

The policy applies from v1.0.0 onward. The 0.x releases before it carried
no compatibility promise.

## What a version number promises

| Release | May contain                                                                                                                                                                                                                               |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Major   | Breaking changes to a covered part, each listed under ⚠ BREAKING CHANGES in the release notes                                                                                                                                             |
| Minor   | New tools, prompts (the guided workflows a client lists), optional parameters and prompt arguments, response fields and settings; a required parameter, prompt argument or setting made optional; and support for a call that was refused |
| Patch   | Bug fixes and dependency updates                                                                                                                                                                                                          |

Each row may also contain what the rows below it list, and any change the
"Not covered" list allows. A dependency update that changes a covered part,
such as the CLI's minimum Node.js version, takes that part's rule.

A change is breaking when a documented call, setting or read stops working,
returns different fields, or changes a field's type. These are not
breaking:

- A new tool, prompt, optional parameter or prompt argument, response field
  or setting
- A required parameter, prompt argument or setting made optional, because
  every call that worked before still works; making an optional one
  required is a breaking change
- Support for a call that a tool used to refuse
- A fix to behavior that only ever worked by accident and was never
  documented, such as a path spelling the tool's description already said
  is refused
- A new refusal of a call that can destroy a note or file the call does not
  name, such as creating `findings.md` beside `Findings.md`, which lets Obsidian
  Sync replace one note's text with the other's
- A new refusal to give a note, file or folder a name that holds a control
  character, or a name that Obsidian refuses on every platform, such as one
  holding `:`
- A new refusal of a property update on a note that spells that property in more
  than one way, such as `tags` on a note with `Tags` and `tags`, when the server
  can't tell which one the call means
- A new refusal to follow a link into the server's runtime, data or Sync
  configuration folders, or to a folder containing them
- A change to anything listed under "Not covered" below

## Covered

These change only in a major release:

- **MCP tool surface** — tool names, parameter names and types, response
  fields, the refusal of unknown parameters by every tool that takes any,
  prompt names and their arguments, and the MCP protocol versions the
  server accepts. An optional parameter or prompt argument becomes required
  only in a major release; a required one may become optional in a minor,
  as the list above says
- **Error contracts** — each tool's description, which your MCP client
  shows, lists its failures under `Errors:`. A listed failure stays
  refused until the server supports the call, and its message keeps naming
  the fix; the exact wording may change in any release
- **Settings** — environment variable names, their accepted values, what
  each value does, and their defaults, except that a numeric limit's
  default may rise, `SYNC_FILE_TYPES`'s default may gain a file type, and
  the default embedding model and reranker may change, as "Not covered"
  says
- **Deployment contract** — the image name, its Docker Hub mirror and the
  tags (`:latest` is the server alone, `:remote` bundles Obsidian Sync,
  `:vX.Y.Z` and `:vX.Y.Z-remote` pin a release), the container's port
  `8000`, the volume paths (`/vault` and `/data`, plus
  `/home/obsidian/.config` for Sync state in `:remote`, or one
  `STORAGE_ROOT` volume), the `PUID`/`PGID` settings of the `:remote`
  image, and the HTTP routes: `/mcp`, `/healthz`, `/setup`, `/upload` (with
  `UPLOAD_LINKS_ENABLED`), the owner's dashboard (`/dashboard` and
  `/dashboard/sign-ins`, and the deprecated `/oauth/sign-ins`), and the OAuth
  routes `/authorize`, `/token`, `/register`, `/revoke`, `/oauth/decide` and the
  `/.well-known/` discovery documents
- **CLI** — command names, flags, the files `init` writes and where it
  writes them, and the minimum Node.js version
- **Vault conventions the server reads and writes** — memory files (dated
  entries under headings in the `About Me/` folder), the Tasks plugin's
  emoji and Dataview fields, Kanban boards with lanes as headings,
  `^block-id` references, the Obsidian link forms the server resolves, and
  the settings it reads in `.obsidian/`: daily notes, templates, the trash
  setting, and the Tasks plugin's format, statuses and date stamping

## Not covered

These may change in any release:

- The wording of tool descriptions and parameter descriptions
- The text of MCP prompts, and the instructions the server sends a client
  when it connects
- Search result order: ranking weights, fusion tuning, and the default
  embedding and reranking models may change, so notes may rank differently,
  while each result's fields stay as covered above
- Raising a numeric limit's default, because a raise refuses nothing that
  worked before; lowering one is a breaking change
- Adding a file type to `SYNC_FILE_TYPES`'s default, because every file
  that synced before still syncs; removing one is a breaking change
- The defaults of the settings that choose a search model (a value you set
  yourself stays in use):
  - `EMBEDDING_MODEL`, `EMBEDDING_DIMENSIONS`, `EMBEDDING_QUERY_PREFIX` and
    `EMBEDDING_PASSAGE_PREFIX` change together with the default embedding model
  - `RERANKER_MODEL` and `RERANKER_DTYPE` change with the default reranker
- Log format and log fields
- How the earlier versions of notes are stored. A release that changes it starts
  a new history, and the versions kept until then can no longer be read. The
  release notes say so
- What the dashboard's pages say, and every address of the dashboard that
  "Covered" does not list, such as `/dashboard/sign-out` or one with something
  after a `?`
- Internal module layout and the search index's schema. The server updates
  the index's schema itself when it starts, so a schema change needs nothing
  from you

## How a covered part is retired

When a retirement starts, the release notes say so. One is in progress:

| Deprecated        | Replacement           | Works until            |
| ----------------- | --------------------- | ---------------------- |
| `/oauth/sign-ins` | `/dashboard/sign-ins` | The next major release |

When a covered part (a tool, parameter, setting, flag, route, tag, path or
convention) has to go:

1. Its replacement ships first.
2. The old form keeps working, and its tool description, its row in each
   configuration table that lists it, its `--help` text, or the page it opens
   says it is deprecated and names the replacement. The release notes say the
   same.
3. Both forms stay available for at least one minor release after the one
   that deprecates the old form.
4. The old form is removed in the next major release, listed under
   ⚠ BREAKING CHANGES.

## How breaking changes are announced

Every breaking change, to the server or to the CLI, is listed first in its
release's notes, under ⚠ BREAKING CHANGES, with a line saying what to
change. Both products' release notes are published on
[GitHub Releases](https://github.com/aliasunder/vault-cortex/releases), and
server release notes are also mirrored in [CHANGELOG.md](./CHANGELOG.md).
Contributors mark the pull request so the notes pick the change up; the
marks are in
[CONTRIBUTING.md → Breaking changes](./CONTRIBUTING.md#breaking-changes).

## Server and CLI versions

The server image and the CLI are versioned separately, each under this
policy:

- **Server** — the version of the Docker image
  `ghcr.io/aliasunder/vault-cortex`. `:latest` and `:remote` move with
  every release, including a major. A deployment that must not take a
  major pins a `:vX.Y.Z` or `:vX.Y.Z-remote` tag, and then takes no fixes
  either: only the latest release is maintained, and fixes are not
  backported (see
  [SECURITY.md → Supported Versions](./SECURITY.md#supported-versions)).
- **CLI** — the version of the npm package. `init` and `upgrade` pull the
  moving `:latest` and `:remote` tags, so a server major reaches a CLI
  install on its next `upgrade`; to pin a release, run the image with
  Docker directly, as the deploy guides show. A CLI major is cut when a
  command, flag or generated file changes incompatibly, or when its
  minimum Node.js version rises.

## What enforces this

Every check below detects a change; whether the change is breaking is a
reviewer's judgment against the Covered and Not covered lists.

| Covered part        | Check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tool surface        | A committed snapshot of every tool's schema, description and annotations, the prompts, and the connect-time instructions, for each combination of the settings that hide tools. A change must update the snapshot in the same pull request, so the diff is in review; the snapshot at each release commit is the reference for the next                                                                                                                                                                                 |
| Error contracts     | Integration tests call every tool over real HTTP, asserting each success response whole and each documented failure by its message, so a changed field or a dropped failure fails the suite                                                                                                                                                                                                                                                                                                                             |
| Settings            | Config-loading tests pin each setting's accepted values and defaults, and drift tests keep the deploy templates, compose files and CLI-generated `.env` files listing the same settings, so a rename or a new setting reaches review on every surface at once                                                                                                                                                                                                                                                           |
| Deployment contract | Boot tests check the `:remote` startup scripts, the environment variables they derive and the volume layout, and how `:latest` starts with `/vault` mounted, with only a folder below it mounted and with nothing mounted; for each image, upgrade tests start the last release, then the new build, on the same volumes, and fail when a vault file or folder changed, a search misses a known note, or an earlier sign-in stopped working (Obsidian Sync is not part of them); a test pins the Render deploy template |
| CLI                 | Pseudo-terminal tests drive each interactive command before a CLI release; every pull request builds the CLI and runs `init` on the minimum and newest supported Node.js                                                                                                                                                                                                                                                                                                                                                |
| Vault conventions   | Parser tests with vectors taken from the Tasks plugin's own test suite and from Obsidian's tag parser, and an integration suite over a fixture vault                                                                                                                                                                                                                                                                                                                                                                    |
