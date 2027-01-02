# Architecture

Vault Cortex is a remote MCP server that exposes an Obsidian vault over HTTPS
via the Model Context Protocol. Any MCP client — Claude Desktop, Claude Code,
Cursor, OpenCode — can read, write, and search your vault from anywhere.

## Contents

- [Why This Exists](#why-this-exists)
- [Capabilities](#capabilities)
- [Design Constraints](#design-constraints)
- [Architecture Invariants](#architecture-invariants)
- [Component Diagram](#component-diagram)
- [Data Flow](#data-flow)
- [MCP Tools](#mcp-tools) — [Vault read/write](#vault-readwrite) · [Search](#search) · [Properties](#property-discovery--daily-notes) · [Memory](#memory) · [Link queries](#link-queries) · [Files](#files) · [Tasks](#tasks) · [Version history](#version-history)
- [MCP Prompts](#mcp-prompts)
- [Hybrid Search](#hybrid-search)
- [Infrastructure](#infrastructure) — [Auth](#auth-oauth-21--defense-in-depth) · [Owner Dashboard](#owner-dashboard) · [Container Startup](#container-startup) · [Data Integrity](#data-integrity)
- [Cost](#cost)
- [Key Decisions](#key-decisions)

## Why This Exists

Vault Cortex packs the entire vault-to-agent chain into one always-on Docker
container:

- **Docker-based** — works directly with `.md` files on disk; no plugins, and no Obsidian desktop required to be running
- **Remote access** — Obsidian Sync in Docker keeps the vault current; works from your phone, a remote server, or any MCP client
- **MCP spec-compliant** — streamable-http transport, OAuth 2.1

It replaces the typical Obsidian + MCP setup — a local-only chain of three
moving parts: Obsidian running, the Local REST API plugin, and a separate MCP
server wrapping that API.

See the [README](./README.md) for the full value proposition.

Most of this document is deployment-independent, and Vault Cortex runs
anywhere Docker does. These parts describe the **reference deployment**, the
AWS setup this repo's own IaC provisions (Lightsail + API Gateway via SST,
walkthrough in [`DEPLOY.md`](./DEPLOY.md)):

- the [Component Diagram](#component-diagram)
- the Read, Write, Sync and Hybrid query flows at the top of
  [Data Flow](#data-flow)
- the Lambda authorizer (**Layer 1** under
  [Auth](#auth-oauth-21--defense-in-depth)),
  [Optional hardening + customization](#optional-hardening--customization)
  and [Durability](#durability)
- [Cost](#cost)

## Capabilities

The MCP surface is **tools + prompts** — model-driven tools plus user-initiated prompt workflows (see [MCP Prompts](#mcp-prompts)). Behind it, capabilities fall into three groups with different availability semantics:

- **Base surface — always on:** vault CRUD (read/write, heading-targeted patching, note moving with link rewriting), FTS5 keyword search, property discovery, daily notes, task queries and mutations, and the link graph.
- **Toggleable feature groups:** the About Me/ memory layer for AI personalization (`MEMORY_ENABLED`), the earlier versions of notes and text files (`VERSION_HISTORY_ENABLED`), and non-markdown file reading, writing, deleting and moving (`FILE_TOOLS_ENABLED`) — images, canvases, PDFs and data files, each in the form most useful to an agent. Each is an independent opt-out. `READONLY_MODE` and `DISABLED_TOOLS` are not group toggles; they remove tools from every group, the always-on base included, as **Tool gating** under [MCP Tools](#mcp-tools) describes.
- **Search enhancement ladder:** unlike the toggles above, each rung builds on the previous. Keyword search → sqlite-vec vector similarity fused via RRF (`EMBEDDING_ENABLED`; local ONNX embeddings, no external API) → cross-encoder reranking with position-aware score blending for intent-heavy queries where keywords and vectors both miss (`RERANK_MODE`). Each step is opt-out with graceful fallback to the one below.

## Design Constraints

The constraints that shaped every decision below:

- **One vault, always current** — the server operates on the same vault your Obsidian apps edit: bind-mounted locally, kept current by bidirectional Obsidian Sync remotely. Writes made over MCP appear in Obsidian and vice versa. No export step, no copy.
- **Design for the Obsidian user** — anything that mirrors an Obsidian concept (links, tags, properties, tasks, daily notes) must match what Obsidian itself does; recognizing a strict subset of Obsidian's behavior is a bug, not a limitation.
- **Personal scale, zero services** — one user's vault, not a multi-tenant platform. SQLite (for the index, OAuth state and earlier versions of notes) and the ONNX embedding models run in-process; PDF and image parsing runs in one managed child process. No external APIs, no second datastore, no per-query cost.
- **Low operational overhead** — always-on with no manual intervention; free to run locally, a modest VPS remotely; infrastructure as code.
- **Secure by default** — the MCP endpoint requires OAuth 2.1 or a bearer token in every deployment, and remote setups put HTTPS in front of it (see [Auth](#auth-oauth-21--defense-in-depth)).
- **Portable** — nothing depends on the author's machine: any Docker host works, and the reference AWS deployment is one option, not a requirement.

## Architecture Invariants

Each rule below holds everywhere in the server, as a deliberate absence or a bound that every path respects. The linked section carries the mechanism that keeps it.

- **The vault is the source of truth and the index is derived data.** A content edit over MCP writes a vault file, never the index; startup indexing and the watcher derive SQLite from the files, so the index can be deleted and built again at any time ([Indexing](#indexing)).
- **Only startup indexing and the watcher write vault content to the index.** A tool's own vault write reaches the index as a watcher event, so startup can hold back the watcher's events while it reads the vault. Records the tools write to the database directly, such as trash records, live in the same database but are not vault content ([Indexing](#indexing), [Data integrity](#data-integrity)).
- **`READONLY_MODE` and `DISABLED_TOOLS` never touch search, indexing or the file watcher.** They decide only which tools are served; the index database is written in every mode. The group toggles do reach indexing. `FILE_TOOLS_ENABLED=false` stops file-content indexing, and `MEMORY_ENABLED=false` stops memory-entry indexing ([MCP Tools](#mcp-tools), [Files](#files)).
- **A tool that is not served is never advertised.** A gated tool is absent from the served set rather than rejected at call time, and every cross-reference to it disappears with it, so a client never sees a tool it cannot call ([MCP Tools](#mcp-tools)).
- **The file tools stay a bounded set.** At most one tool per action Obsidian's file explorer offers on any file, plus at most one in-place edit tool and `vault_get_upload_link`, whose one-time link saves, with `vault_write_file`'s checks, a file too large to send inline; the partial-edit, properties and search tools have no file twin, because their mechanisms are markdown ([Files](#files)).
- **No vault write truncates its target.** Every write stages to a temp file, then renames or hard-links it into place, so Obsidian Sync and the watcher see old content or new content, never a partial file; without hard links, a newly created file can be seen empty for an instant ([Data integrity](#data-integrity)).
- **While version history is on, a tool's change to the vault is recorded before it is made.** Each save, create, move and delete goes through a recorder, which keeps the file's current text first. When a text cannot be kept, the change is refused ([Version history](#version-history)).
- **Every vault-relative path a tool names passes through `resolveSafePath`, or `resolveStoredPath` for `vault_read_file`, before any filesystem access.** The two exceptions are the `.obsidian/` config readers, which read fixed paths the server composes, and the memory store, which checks each file name itself ([Path traversal + boundary enforcement](#path-traversal--boundary-enforcement)).
- **A guard that cannot engage fails closed.** An `.obsidian/` settings file that a delete or move depends on, such as `daily-notes.json` for the protected folders, refuses that delete or move when it exists but cannot be read, and a PDF child whose memory limit cannot be applied serves no request, so a guard is never silently skipped ([Vault read/write](#vault-readwrite), [Files](#files), [Data integrity](#data-integrity)).
- **No token reaches the child that parses PDFs and images.** The PDF child receives a fixed allowlist of environment variables and is limited, replaced and outlived by the server, because pdfjs and libvips parse untrusted input; the server itself decodes no image and renders no PDF page ([Files](#files)).
- **A note-content parser does no I/O and does bounded work.** The `obsidian-markdown/` parsers take strings and return data, with the pdfjs bootstrap in `pdf-engine.ts` as the one side-effect exception; their work grows linearly with input size apart from the documented bounds, and AGENTS.md's lint rules keep the folder free of filesystem, SQLite and MCP imports, so one crafted note cannot stall the server ([Note-content parsers](#note-content-parsers)).
- **Model inference runs on the server's one JavaScript thread.** Background embedding therefore yields to tool calls under a bounded wait rather than running beside them, and the embedding and reranking models share that thread with every request ([Indexing](#indexing)).
- **Filters apply inside SQL on every retrieval leg (each ranked query whose results RRF fuses), before that leg's candidate limit,** so a leg's top candidates always come from the notes that pass, and no leg is filled by matches the filters exclude ([Query fusion](#query-fusion)).
- **No user input reaches SQL syntax.** Values are bound parameters, the one interpolated number is coerced first, FTS5 input is sanitized, and LIKE values are escaped ([SQL + search safety](#sql--search-safety)).
- **A prompt never embeds a procedure that can go stale.** Prompts assemble live vault content over the same data layer the tools use, plus thin durable instruction ([MCP Prompts](#mcp-prompts)).
- **Error responses never carry the server's own paths or stack traces.** Every tool handler is wrapped, a Node error's paths are rewritten vault-relative, and a library error that would quote install paths is replaced by the server's own message with the original kept as the cause ([Error boundary + info-leak prevention](#error-boundary--info-leak-prevention)).
- **The server never trusts an upstream authorizer.** Express verifies every token itself, so the reference deployment's Lambda authorizer is a second layer rather than the only one, and a direct hit on the instance port is still rejected ([Auth](#auth-oauth-21--defense-in-depth)).
- **`vault` is the only OAuth scope the server advertises.** Every sign-in is granted it whatever the client requests, and a refresh may narrow a grant but never widen it, so no token carries more authority than the static token ([Auth](#auth-oauth-21--defense-in-depth)).
- **The server never sends a server-initiated MCP message.** It therefore offers no standalone SSE stream and answers `GET /mcp` with 405, so no server-held stream sits open for a proxy to time out ([Key Decisions](#key-decisions)).

## Component Diagram

```mermaid
graph TB
    subgraph devices ["Your Devices"]
        OBS_PHONE["Obsidian Mobile"]
        OBS_LAPTOP["Obsidian Desktop"]
    end

    subgraph cloud ["Obsidian Cloud"]
        SYNC["Obsidian Sync"]
    end

    subgraph apigw_grp ["AWS — API Gateway"]
        APIGW["API Gateway HTTP API<br/>HTTPS + auto URL"]
        AUTH_FN["Lambda Authorizer<br/>protected routes only:<br/>validates static + JWT"]
        APIGW -->|validate| AUTH_FN
    end

    subgraph lightsail ["AWS — Lightsail $12–24/mo"]
        subgraph container ["vault-cortex:remote container (s6-overlay)"]
            OB_HEADLESS["obsidian-sync<br/>ob sync --continuous"]
            VAULT_FS[("/vault<br/>SOURCE OF TRUTH")]
            MCP_SERVER["MCP server :8000<br/>MCP streamable-http"]
            SQLITE[("SQLite\nFTS5 + sqlite-vec")]
            HISTORY[("history.db<br/>earlier text, 30 days")]
            OAUTH_DB[("oauth.db<br/>sign-ins + refresh tokens")]
            WATCHER["chokidar watcher"]
            PDF_READER["PDF child<br/>PDF text, page images, image decoding<br/>+ deferred indexing"]
        end
    end

    subgraph clients ["MCP Clients"]
        CC["Claude Code"]
        CD["Claude Desktop"]
        CU["Cursor / OpenCode"]
    end

    OBS_PHONE <-->|edit| SYNC
    OBS_LAPTOP <-->|edit| SYNC
    SYNC <-->|bidirectional| OB_HEADLESS
    OB_HEADLESS -->|read/write .md| VAULT_FS
    VAULT_FS -->|watch| WATCHER
    WATCHER -->|index + embed| SQLITE
    MCP_SERVER -->|read/write| VAULT_FS
    MCP_SERVER -->|FTS5 + vector| SQLITE
    MCP_SERVER -->|earlier text before each change| HISTORY
    MCP_SERVER -->|sign-ins + refresh tokens| OAUTH_DB
    MCP_SERVER -->|read requests| PDF_READER
    WATCHER -->|index requests after listen| PDF_READER
    PDF_READER -->|bounded file read| VAULT_FS
    PDF_READER -->|text and images via IPC| MCP_SERVER
    CC -->|OAuth 2.1| APIGW
    CD -->|OAuth 2.1| APIGW
    CU -->|OAuth 2.1 / Bearer token| APIGW
    APIGW -->|proxy| MCP_SERVER
```

## Data Flow

**Read:** MCP client → API Gateway (TLS + auth) → MCP server → filesystem or SQLite → response.

**Write:** MCP client → API Gateway → MCP server → the file's current text kept in `history.db` → filesystem write → the sync service detects → Obsidian Sync propagates. Watcher also updates SQLite index.

**Sync (from apps):** Obsidian app → Obsidian Sync → the sync service → `/vault/` → watcher → SQLite. Now searchable via MCP.

**Hybrid query:** MCP client → `vault_search` → FTS5 BM25 ranks (notes + file content) + sqlite-vec KNN ranks (notes + file content) → RRF fusion → cross-encoder reranking → response.

### MCP requests and sessions

`/mcp` speaks two MCP protocols, with the same tools, prompts and guards. After the guards, `mcp-core/mcp-routes.ts` reads the protocol version a request names and hands it to that protocol's handler:

- **2026-07-28** has no sessions. `mcp-core/sessionless-handler.ts` gives each request its own server instance and drops it once the answer is sent, so a client has nothing to reopen after a restart. The request acts under the sign-in its token names.
- **2025-11-25 and earlier** open with `initialize`, which gets a server instance and a session in `mcp-core/session-handler.ts`.

A session ends when:

- **its client sends DELETE:** the server closes it and answers 200.
- **it sits idle for 24 hours:** no request has started in that time.
- **the server holds 300 sessions and admits another:** the session whose last request started earliest closes. A request still running on it gets no response, though a write it started still completes.

A closed session's client gets `404 {"error":"session not found"}`, the same answer a restart gives, and starts a new session. A session answers only the sign-in whose token initialized it, with every raw-bearer request counting as one sign-in; a request that names it with another sign-in's token gets the same 404, even when the same client made both. A session idle for 24 hours closes at its next request or when a new session starts. No timer sweeps idle sessions, because sessions accumulate only when new ones start.

### Note-content parsers

The `obsidian-markdown/` parsers read text straight from vault files, so one crafted note must not be able to stall the server. Their work grows linearly with input size (sorting canvas nodes adds a log factor), and adversarial tests check that bound at doubling input sizes. Two exceptions remain:

- **Large canvases:** groups nest only while `content nodes × groups + groups²` stays at most 16,000,000 (2,800 groups with 2,800 nodes fit). A larger canvas renders flat, still listing every node, group label and connection.
- **Body tags:** the tag parser can still slow quadratically, so it runs in a worker with a time limit (see **Body tags column** → Worker under [Property discovery + daily notes](#property-discovery--daily-notes)).

Link targets have a length limit, because deduplicating longer targets costs more than linear time on crafted input (`isWithinLinkTargetLimit` in `links.ts`):

- **Up to 4,095 bytes** (Linux's longest path): any target.
- **Up to 10,236 bytes:** a target whose `..` segments all come first, which covers the longest link Obsidian writes from the current file.
- **Any other target:** skipped. The index stores no link for it, so it counts in no backlinks, outgoing links or broken-link count, and a move leaves it as written. A Canvas file card and a group background follow the same rule.

## MCP Tools

Common metadata on all discovery tools (`vault_search`, `vault_search_by_tag`, `vault_search_by_folder`, `vault_recent_notes`, `vault_search_by_property`, `vault_find_orphans` — introduced in the subsections below):

- `bytes` — each result's on-disk file size, so agents can decide whether to read a note in full or use `outline`/`heading` mode before committing
- `leading_callout` — the note's top-of-file callout when present (opt-in via `include_leading_callout` on `vault_search`; automatic on the rest)

**Tool gating (registry-driven):** every tool is one entry in a declarative registry (`tool-registry.ts` — name, feature group, MCP annotations), and the served tool set is the registry filtered through one AND-chain of predicates:

1. **Group toggles** — `MEMORY_ENABLED=false` removes the memory group (reads included), `FILE_TOOLS_ENABLED=false` removes the file tools, and `VERSION_HISTORY_ENABLED=false` removes the version tools.
2. **Read-only mode** — `READONLY_MODE=true` keeps exactly the tools whose own `readOnlyHint` annotation says they don't write; write tools are never advertised to clients rather than rejected at call time. The `memory-review` prompt follows its write tool, and the memory bootstrap is skipped. The one-way sync modes (`SYNC_MODE=pull-only` and `mirror-remote`) turn it on too, because the Sync client uploads nothing in them and can replace the server's copy without keeping a conflict copy, so an agent's edit could be lost.
3. **Per-tool disabling** — `DISABLED_TOOLS` subtracts individually named tools. Purely subtractive: it cannot re-enable a tool an earlier predicate removed. Unknown names fail the boot (a typo that silently disabled nothing would mislead the operator).
4. **Upload links** — `vault_get_upload_link` is served only with `UPLOAD_LINKS_ENABLED=true` and while `vault_write_file` is served, since every upload goes through that tool's write path.
5. **Restoring versions** — `vault_restore_version` is served only while `vault_write_note` is served, since a restore writes a whole note as that tool does. It restores other files only while `vault_write_file` is served.

Two more rules hold around the predicate chain:

- **Registration and cross-references** follow AGENTS.md → Module layering. Annotations are injected from the registry, and every reference to another tool is availability-keyed, so it disappears whenever its target does. A test disables each tool in turn and checks that no served tool's description or input schema still names it.
- **Unknown parameters are refused.** The gated wrapper builds each tool's input with `createStrictInputObject`, so a parameter the tool does not declare is rejected with an error naming the accepted ones. A tool with no parameters accepts any key.

### Vault read/write

| Tool                      | Input                                                                                                              | Annotation       |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------- |
| `vault_read_note`         | `path, properties_only?, outline?, heading_depth?, heading_prefix?, heading?, heading_level?, start_line?, limit?` | readOnlyHint     |
| `vault_write_note`        | `path, body, properties?, overwrite?, template?`                                                                   | destructiveHint  |
| `vault_patch_note`        | `path, operation, content, heading?, heading_level?, include_children?`                                            | destructiveHint  |
| `vault_replace_in_note`   | `path, old_text, new_text, replace_all_occurrences?`                                                               | destructiveHint  |
| `vault_delete_span`       | `path, start_anchor, end_anchor?, first_match?`                                                                    | destructiveHint  |
| `vault_replace_span`      | `path, start_anchor, end_anchor?, content, first_match?`                                                           | destructiveHint  |
| `vault_insert_at_anchor`  | `path, anchor, position, content, first_match?`                                                                    | !destructiveHint |
| `vault_list_notes`        | `folder?, glob?`                                                                                                   | readOnlyHint     |
| `vault_delete_note`       | `path, prune_empty_folders?`                                                                                       | destructiveHint  |
| `vault_move_note`         | `old_path, new_path, prune_empty_folders?`                                                                         | destructiveHint  |
| `vault_update_properties` | `path, properties, replace?`                                                                                       | destructiveHint  |
| `vault_rename_tag`        | `from, to, merge?, dry_run?`                                                                                       | destructiveHint  |

`vault_read_note` has four read shapes:

- The default returns the full note.
- `properties_only` returns the parsed properties.
- `heading` returns one section; `heading_level` picks among duplicate names.
- `outline` returns the note's headings and the text above the first one as JSON; `heading_depth` and `heading_prefix` narrow the headings.

In an outline, each heading's `bytes` is the size of the text a `heading` read of that section returns, so the outline doubles as a budget for section reads.

`start_line` and `limit` page the full note or a heading section by line range; the JSON shapes do not page.

The edit tools differ in how they locate the lines they change:

- **`vault_patch_note`** — by heading, with a file-level mode when no heading is given; four operations: `append`, `prepend`, `replace`, `insert_before`.
- **`vault_replace_in_note`** — by exact text in the note body.
- **The anchor tools** — by a short, case-sensitive substring that locates a full line; ambiguity is an error, and `first_match` takes the first match instead. `vault_delete_span` removes the matched span of whole lines, `vault_replace_span` swaps it for new content, and `vault_insert_at_anchor` adds content before or after the anchor line without removing it.

Empty lines at a replaced span's edges join the note's own run on that side, and each joined run keeps the wider side's count (`collapseEmptyLineRunsAtEdits` in `lines.ts`), so a replacement never doubles a blank line; content made only of line breaks touches both sides and joins them into one run.

`vault_list_notes` and `vault_list_files` match their glob in a worker thread (`utils/glob-filter.ts`) under a time limit, because picomatch can match slowly on a crafted glob and the server has one main thread. Both go through one helper, `filterVaultPathsByGlob`, which matches each path relative to the folder. Three bounds hold on the worker pool, and their constants in `vault-operations/vault-filesystem.ts` carry the reasons:

- **Running workers:** at most one per CPU core, and never more than four (`MAX_GLOB_WORKERS`).
- **Waiting calls:** up to four per worker (`MAX_WAITING_GLOB_CALLS`); a call beyond them fails at once rather than queueing.
- **Time limit:** a call still waiting or matching after 2 s (`GLOB_MATCH_TIMEOUT_MS`) returns a timeout error, and a worker still matching is stopped.

Every tool handles a note's properties block by the same rules, so a write never silently drops its properties:

- **Reads** accept any block the YAML parser can read. A list or single-value block reads as no properties. Reads that return no properties (`vault_read_note`'s `outline` and `heading` modes and `vault_get_memory`) split the block off without parsing it, and `vault_list_memory_files` lists a file whose block is not valid YAML under its file name, with a warning in the server log.
- **Body edits** write the block back as written, with LF line breaks, so they accept any block: the five body-edit tools, both memory writes, both task tools, and a `vault_write_note` overwrite that passes no properties.
- **Property edits** change the block's own text (`obsidian-markdown/properties-block-edits.ts`), so every property they do not change keeps its comments, its formatting and the form of its numbers (`007`, a 20-digit ID):
  - **A merge** (`vault_update_properties`, or an overwrite that passes properties) refuses invalid YAML, a list, a single value, and a new value for a property with a YAML tag. It keeps an edit only when the edited block reads back as the merged values. Any other block is written again from those values, without its comments, its formatting or a number form such as `007`.
  - **A move** replaces only the text values that hold a link it rewrites. It leaves a block that is not valid YAML as it is, because Obsidian reads no properties there.
  - **A tag rename** changes only the property the server reads tags from, and refuses a note whose block a merge would write again whole.
- **Property names** in a merge match exactly, except `tags` and `aliases`, which the server reads from the first key so spelled in any letter case: `tags` sent to a note that has only `Tags` changes `Tags`. On a note that has both `Tags` and `tags`, an update that names only one is refused unless it sets a value for the first, because the server can't tell which key the call means.
- **Results** are checked when body text could become the properties block. With no properties to write, a body that starts with `---` lines becomes that block, and the write is refused when the server could not read or keep it. That happens with a new body that starts with those lines, an edit that removes the text above them (deleting a heading), or a call that removes every property.
- **Refusals** carry the server's own message, with the YAML parser's line and column when it reports a position, plus the repair steps for that kind of refusal (`describeToolErrorRemedy` in `mcp-core/tools/tool-helpers.ts`). When those steps need a tool the server does not serve, the refusal points at Obsidian instead. `vault_update_properties` with `replace: true` writes the whole block without parsing the old one, so it repairs any block a merge refuses. The old block's comments are lost.

Unlike a read that parses the block, such as `vault_read_note` with `properties_only`, the search index accepts a block that is not valid YAML: it reads the note as its body with no properties, as Obsidian's metadata cache does. The note stays in search, tasks and the link graph, titled by its file name; the tags and links in its properties are not indexed, and a warning in the server log names the note as needing repair.

`vault_write_note` with `template` starts a new note from a template note (`vault-operations/note-templates.ts`):

- **Placeholders:** `{{title}}`, `{{date}}` and `{{time}}` are filled in as Obsidian's Templates plugin does, in the formats `.obsidian/templates.json` sets, with month and weekday names in English.
- **Daily notes:** a note made from the daily template in the daily notes folder is filled in as Obsidian's Daily notes plugin does it instead. `{{date}}` and `{{time}}` take Obsidian's default formats whatever `templates.json` sets, and `{{title}}` is the note's path below that folder, so a date format with folders keeps them (`2026/05/2026-05-13`).
- **Properties:** a property the call passes wins over the `AUTHOR_PROPERTY` default, which wins over the template's.
- **Templater commands** stay as text, because the server never runs vault content, and the result says so.
- **Refused:**
  - an existing note, even with `overwrite`
  - a template whose filled-in properties block is not valid YAML, because the server could not read the new note's properties
  - a template with over 1,000 placeholders, and a template or a new note over 5 MB

`vault_delete_note`, `vault_delete_file`, `vault_move_note` and `vault_move_file` refuse paths under the protected folders (**Protected paths** under [Data Integrity](#data-integrity) states the set and its defaults). A `daily-notes.json` that exists but cannot be read or parsed refuses the delete or move, because the folder to protect is unknown. With `DAILY_NOTES_FOLDER` set, the guard does not read the file.

`vault_move_note` moves or renames a note and rewrites every link across the vault that resolves to it, with the link-graph tools' own resolution, mirroring Obsidian's built-in rename. `vault_move_file` does the same for a non-markdown file, with the differences listed under [Files](#files). The two share one core in `vault-operations/mover.ts` and follow these rules:

- **Canvas files:** links in text cards are rewritten like note links. A file card or a group background that holds the moved path gets its new path. Obsidian opens a file card, and draws a background, by its exact path, so one that names the path any other way is left as it is. An edited Canvas is saved in Obsidian's own `.canvas` layout
- **Minimal rewrites:** a link is rewritten only when leaving it unchanged would break it, leave a `./` or `../` path that names no file, send it to another file, or keep the file's old letter case or extension. For example, `[[real]]` in `p/s.md` reaches `m/real.md`, and moving `archive/real.md` to `p/x/real.md` would take that link, so it becomes `[[m/real]]`. When a rename changes or adds an extension, a link that wrote the whole file name gets the new one, and any other link stays extensionless while it reaches the file
- **Stored spellings:** a move refuses a source or a destination folder that isn't spelled as the filesystem lists it, because the rewritten links would carry the wrong spelling. Only the source's letter case may differ (see Stored-entry checks under [Path traversal + boundary enforcement](#path-traversal--boundary-enforcement))
- **Letter case:** a move can change the letter case of a file name, but never that of a folder (see **Names that differ only in letter case** under [Data Integrity](#data-integrity))
- **Markdown link spellings:** a rewritten markdown link replaces only its target, along with any spaces between the target and its heading, so its link text, heading and title stay as written. Its new destination must read back as the new path. A bare destination that cannot is written in angle brackets, and a link no spelling can carry (a name holding `#`) is left as it is

`vault_rename_tag` renames a tag and the tags nested under it in every note, in the `tags` property and as `#tag` in the text, by the rules of Rename in Obsidian's Tags view (`obsidian-markdown/tag-rename-rules.ts`). **Plan-then-write tag rename** under [Data Integrity](#data-integrity) describes the writes. These choices are the server's own:

- **Finding the notes:** it reads every note in the vault, not the search index, because the index can lag a recent write
- **A new name already in use:** the rename is refused unless the call asks for a merge, because no later rename can take the merged tags apart
- **Protected folders:** the tag is renamed in their notes too, because the protection covers only deletes and moves

### Search

| Tool                     | Input                                                                | Annotation   |
| ------------------------ | -------------------------------------------------------------------- | ------------ |
| `vault_search`           | `query, filters?, limit?, snippet_tokens?, include_leading_callout?` | readOnlyHint |
| `vault_search_by_tag`    | `tag, exact?, limit?`                                                | readOnlyHint |
| `vault_search_by_folder` | `folder, recursive?, limit?`                                         | readOnlyHint |
| `vault_list_tags`        | `query?`                                                             | readOnlyHint |
| `vault_recent_notes`     | `sort_by?, limit?`                                                   | readOnlyHint |

`vault_search` is the entry point to the full hybrid ranking pipeline — keyword, vector, and cross-encoder reranking — described in [Hybrid Search](#hybrid-search).

`filters` AND-combine with the query: `folder`, `tags`, `related`, `type`, arbitrary `properties`, and `created`/`modified` calendar-day bounds — `created` reads the frontmatter property (a note without a parseable value never matches), `modified` the file's mtime, both on the server-local day.

Every tag query reads both tag columns (see **Body tags column** below): `vault_search_by_tag`, `vault_list_tags`, the shared SQL `tags` filter for keyword and vector note search in `vault_search`, and the untagged count in `vaultStats`.

Tag inputs share these rules:

- **What each input matches:** `vault_search_by_tag`'s `tag` and `vault_search`'s `tags` filter match a tag in the `tags` property or written as `#tag` in the body; `vault_list_tasks`' `tag` matches a tag on the task line, by the Tasks plugin's own task-line grammar.
- **Letter case:** every tag input ignores it. Both sides are folded with `toLowerCase()`, the rule Obsidian's Tags view groups spellings by.
- **Nesting:** every tag input matches the tags nested under it (`project` matches `project/a/b` but not `projects`), unless `exact: true` is set on `vault_search_by_tag`.
- **`#`:** a leading `#` on an input is dropped, and an input that is only `#` is rejected.

`vault_list_tags` counts property tags and body tags together, as Obsidian's Tags view does, and merges spellings that differ only in letter case into one entry. The entry shows the spelling with the most occurrences across both, where a repeat within one note counts again, and its count is the number of notes carrying any of the spellings in either place. With `query`, it returns at most 20 entries, those nearest the query ([Topic search](#topic-search-over-tasks-and-tags)).

### Property discovery + daily notes

| Tool                         | Input                         | Annotation   |
| ---------------------------- | ----------------------------- | ------------ |
| `vault_get_daily_note`       | `date?`                       | readOnlyHint |
| `vault_list_property_keys`   | `folder?`                     | readOnlyHint |
| `vault_list_property_values` | `key, folder?, limit?`        | readOnlyHint |
| `vault_search_by_property`   | `key, value, folder?, limit?` | readOnlyHint |

**Promoted properties:** Five frontmatter keys — `title`, `tags` (the first key so spelled in any letter case), `type`, `created`, `related` — get dedicated columns in the `notes` table for direct `WHERE`-clause filtering. The discovery tools return these as top-level fields, except that `vault_search` omits `related`. The others also return the remaining frontmatter keys under `additional_properties`, with any `title`, `type`, `created` or `tags` value that its column cannot fully hold. A `tags` value there is returned as written, so that a caller that writes it back keeps every entry.

- **Title, type and created columns:** `title` and `type` hold text only; with any other value the title is the file name and the type is null. `created` takes an ISO date, with or without a time. A space may stand in for the `T` (`2024-03-02 10:00`), the form [Templater](https://community.obsidian.md/plugins/templater-obsidian) writes by default and Obsidian reads as a date.
- **Tags column:** holds the tags Obsidian's Tags view shows for the note, read by `obsidian-markdown/tags.ts` from the first key spelled `tags` in any letter case. A text value is one tag, so `tags: a, b` gives no tags, because a tag name cannot contain `,`. A list keeps its text entries. Each entry loses a leading `#` and a trailing `/`, and only names Obsidian accepts as tags are kept (no spaces, none of the punctuation Obsidian rejects such as `,`, `:` or `+`, and not digits only).
- **Body tags column:** not a property, but stored beside them. `body_tags` holds every `#tag` written in the body, one entry per occurrence, as Obsidian's Tags view shows it (one trailing `/` removed, then the tags column's name test). Results return it as `body_tags` beside `tags`, each spelling once and absent when there are none, so a caller can tell the property, which `vault_update_properties` edits, from tags written in the text.
  - **Parser:** `obsidian-markdown/body-tags.ts` walks the tree that `obsidian-remark-parser.ts` builds: [remark-parse 8.0.3](https://github.com/remarkjs/remark/tree/remark-parse%408.0.3/packages/remark-parse), the parser Obsidian's metadata cache forked, with Obsidian's syntax (tags, wikilinks, highlights, `%%` comments, math, footnotes, callouts, block IDs) added as tokenizers. So a `#` inside code, a wikilink, a link destination, a URL or math is not a tag, while one in a Markdown link's text or right after another inline token is. remark-parse is pinned to that version; CONTRIBUTING.md → "Upgrading remark-parse" re-checks the parser against Obsidian's own.
  - **Worker:** remark-parse 8, like Obsidian's parser, slows quadratically on long paragraphs full of `_`, `[` or `=`, so `search/body-tag-parser.ts` runs the parser in a worker thread, one note at a time. A note still parsing after 2 s (`BODY_TAG_PARSE_TIMEOUT_MS`, in `search/body-tag-parser.ts`) is indexed without body tags and logged as an error; the main thread keeps answering requests while a note parses.
  - **Startup and write order:** a restart never loses stored body tags, and a newer write always beats an older parse:
    - a restart keeps each note's stored tags until a background pass (`search/search-index.ts`) parses it again, so tag queries answer without waiting for the parser; on a first index, a note has none until the pass reaches it
    - the pass and the file watcher (`search/file-watcher.ts`) each write a parse result only while the note version they read is still current
    - when the worker cannot start, or on SIGTERM, every note keeps its stored tags; `BodyTagParseResult` in `search/body-tag-parser.ts` documents the result kinds and their handling
- **Other properties:** every key lives in a JSON `properties` column, and an unpromoted one lives only there, so any property schema works. The property queries match a key as data through `json_each` over that column, never as a JSON path, so a property named `a.b` or `k[0]` is matched like any other. Array values are unpacked via `json_each`, so scalar and list properties both match.

Property queries count and match values by these rules:

- **Listing values:** `vault_list_property_values`, and the `sample_values` in `vault_list_property_keys`, count each value by the text the tool returns. The number `1` and the text `"1"` both return `"1"`, so they share one count; the text `"1.0"` keeps its own. Counting happens before `limit` and sample selection apply, and each item of a list property counts on its own.
- **Matching a value:** `vault_search_by_property` matches text exactly. A value written as a whole, finite number in [YAML 1.2 core schema](https://yaml.org/spec/1.2.2/#1032-tag-resolution) form (`4`, `-0.5`, `1e3`, `0x1F`, `0o17`) also matches stored numbers equal to it as [JavaScript numbers](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Number#number_encoding). So `"04"` matches the number `4` and the text `"04"`, but not the text `"4"`. Checkbox values match only `"1"` and `"0"`.

**Daily notes:** `vault_get_daily_note` resolves the vault's folder and date format, each independently: `DAILY_NOTES_FOLDER`/`DAILY_NOTES_FORMAT` env setting → `.obsidian/daily-notes.json` → fallback (`Daily Notes/YYYY-MM-DD.md`).

- **Read on every call:** a folder or format change in Obsidian applies to the next call, and a config file that arrives after boot needs no restart
- **Folder from `DAILY_NOTES_FOLDER`:** a value made only of slashes or backslashes (`/`, `\`, `//`), or one that collapses to `.` (`.`, `./`), is the vault root; any other value is validated as a vault folder name
- **File folder normalized like Obsidian:** in `daily-notes.json`, runs of `/` or `\` become one `/` and leading and trailing slashes are dropped, so Obsidian's `"/"` is the vault root; no-break spaces become plain spaces and the name is NFC-normalized
- **File folder `.` and `..` segments:** the server resolves them, so the delete and move guard protects `Journal` when the file says `./Journal`, and the file's `./` is the vault root. A `..` with no folder before it stays (`../Journal` names a folder outside the vault), so such a setting protects no vault folder and daily-note reads refuse it
- **Blank folder in the file:** Obsidian's new-note location (`newFileLocation: "folder"` plus `newFileFolderPath` in `.obsidian/app.json`), otherwise the vault root
- **Missing file:** takes the fallbacks
- **Unparseable file:** takes the fallbacks and logs a `warn`
- **Template:** for a day with no note, the result names the daily template `daily-notes.json` sets, and a `vault_write_note` call creates the note from it. The read never creates the note, so this tool stays read-only

Three further rules follow from the resolved folder and format:

- **Date formats:** [Moment.js](https://momentjs.com/docs/#/displaying/format/), the library Obsidian uses, writes each daily note's name, so every format token works. It writes in English whatever Obsidian's app language is, so month and weekday names are English and the weeks of `ww` and `gggg` start on Sunday
- **Forward references:** a broken link to a daily note not yet created is flagged `daily_note_forward_ref` by `vault_get_outgoing_links` and left out of `vault-orientation`'s broken-link count. Two rules find one:
  - **Into the daily folder:** the target starts with the daily folder, in any letter case, as a link resolves once its note exists
  - **Bare date:** the target has no folder, and its name, less a trailing `.md`, is a date written exactly as the format's file-name part writes it, ignoring letter case; that part must hold a year plus a month and day, or a day of the year
- **Shared folder:** a vault-root or blank folder setting puts daily notes beside other notes, so it adds no folder to the delete and move guard, the orphan exclusion, or the forward-reference folder rule; the bare-date rule still applies

### Memory

| Tool                      | Input                            | Annotation       |
| ------------------------- | -------------------------------- | ---------------- |
| `vault_get_memory`        | `file?, section?, on_or_after?`  | readOnlyHint     |
| `vault_update_memory`     | `file, section, entry, options?` | !destructiveHint |
| `vault_delete_memory`     | `file, section, date, entry`     | destructiveHint  |
| `vault_list_memory_files` | —                                | readOnlyHint     |
| `vault_memory_recall`     | `query, file?, limit?`           | readOnlyHint     |

**Entry-granular recall:** `vault_memory_recall` retrieves individual dated
entries — the granularity the other layers miss (`vault_get_memory` returns
whole files/sections, or date-scoped entries across them with `on_or_after`;
`vault_search` is note-granular).

**Indexing:**

- A pure entry parser (`obsidian-markdown/memory-entries.ts`) feeds dedicated
  index tables: `memory_entries` + FTS, plus `memory_entry_vectors` when
  embeddings are enabled
- Embedding and cross-encoder input include the file name as a prefix
  (`"Agents > Communication\n..."`) so queries like "how agents communicate"
  match the structural context, not just entry text
- Entries reconcile by content-hash identity, not position — a newest-first
  append re-embeds exactly one entry

**Query pipeline:** a recall runs four steps, and the constants in
`memory-recall.ts` carry the measurements behind their numbers:

1. **Retrieve** — all lexical matches and the vector top 100, fused by RRF;
   with `file`, both come from that file only
2. **Cut** — the cross-encoder scores a window of the first 200 candidates,
   because each pair costs tens of milliseconds; lexical hits always stay, and a
   vector-only one stays only above an adaptive relevance floor
3. **Fallbacks** — a distance-margin cut without the reranker, lexical-only
   without vectors, and any-term matching when the result would be empty
4. **Output** — ascending by date; truncation drops the least-relevant entries,
   never a date end

**Auto-initialization:** a two-layer bootstrap, so growth beyond the seeded structure needs no manual setup:

- **Startup:** when the memory folder is missing, `MEMORY_ENABLED` is true and the server is not read-only, the server seeds it with the template files `MEMORY_TEMPLATE_SPECS` in `memory-store.ts` defines (Me, Opinions, Principles, Routines, Agents; `templates/memory/` holds copies for a manual setup), each file opening with a `> [!info] Scope of this file` callout.
- **Write-time:** `vault_update_memory` creates a missing file or section on write; a new file gets a placeholder scope callout, and a new section heading gets "(newest first)".

**Section names:** every section heading must end in "(newest first)", and a caller's section name may leave the suffix off. A hand-written heading without it matches no name, and `vault_get_memory`, `vault_update_memory` and `vault_delete_memory` refuse and name that heading. A lookup that accepted both forms would keep `## Tax` working, so nothing would prompt anyone to add the suffix and files would mix the two forms.

**Listing:** `vault_list_memory_files` lists only the files a memory tool can name, so it skips hidden files and a file whose name ends in `.md` twice (`Opinions.md.md`), whether or not a file has frontmatter or a scope callout; [Memory file name rejection](#path-traversal--boundary-enforcement) has the name rules.

**Opt-out:** `MEMORY_ENABLED=false` removes the memory tools (**Tool gating** under [MCP Tools](#mcp-tools)) and the `memory-review` prompt, skips auto-initialization, and stops memory-entry indexing. Every reference to a memory tool disappears with it, and vault CRUD and search work as before.

### Link queries

| Tool                       | Input                      | Annotation   |
| -------------------------- | -------------------------- | ------------ |
| `vault_get_backlinks`      | `path`                     | readOnlyHint |
| `vault_get_outgoing_links` | `path`                     | readOnlyHint |
| `vault_find_orphans`       | `exclude_folders?, limit?` | readOnlyHint |

Link queries use a `links` table populated during indexing:

- **Sources in a note:** `[[wikilink]]` and `[text](target)` / `![alt](target)` links in the body, outside code and Templater `<% %>` expressions, plus `[[wikilink]]`s in property values (e.g. `related:`). Any vault target counts: a note, an image, a PDF, an extensionless path.
  - **Grammar:** the body is read with Obsidian's link grammar, angle-bracket destinations and titles included. An image or a wikilink in a link's text is stored as its own link, and so is the link around it (`[![Changelog](badge.svg)](CHANGELOG.md)` names both files); one in a destination or a title is part of that link. A wikilink ends at its first `]]`, so a name can hold a lone `]`. Unlike Obsidian, the scan balances no other bracket pair in link text, so it reads no link in `[a [b] c](Note.md)`.
  - **Stored target:** a markdown link's target is decoded as Obsidian decodes it, percent escapes like `decodeURI`, so a reserved escape stays encoded: `[x](Q%26A.md)` does not reach `Q&A.md`. A link with a malformed escape is skipped, while an embed keeps its text as written (`![alt](100%.png)`). A target holding a `:` is skipped unless it starts with `./` or `../`, because Obsidian reads it as a URL.
- **Sources in a Canvas:** two kinds of link.
  - **File cards and group backgrounds:** each one within the [link-target limit](#note-content-parsers) is stored as the exact vault path it names.
  - **Text cards:** the links typed in them are read with the note-body grammar and resolved like a note's links.
- **Resolution:** Each target other than a Canvas file card or group background is resolved against the note paths, then against the other files, by the rules Obsidian follows when several files share a name, for links in all three "New link format" settings:
  1. `/folder/Note` names one path from the vault root.
  2. `./Note` and `../Note` name one path from the linking note's folder. When their steps end at the vault root or climb past it, the rest is looked up by rule 3, as a link in a root note.
  3. Any other target reaches the file whose whole path it is, else a file whose path ends with it (`[[sub/Note]]` reaches `A/sub/Note.md`). Among several, a path that starts with the linking note's folder wins, then the shortest path.
  - Rule 3 compares text, not folder names: a note in `Trips/` also prefers a file in `Trips 2024/`. Only the file's own name must match whole.
  - A tie goes to byte order. Obsidian takes the file it indexed first, which can change when it restarts.
- **Letter case and accents:** neither decides which file a link reaches. `[[real]]` reaches `Folder/Real.md`, and accents are composed on both sides (Unicode NFC), so a link finds its file whichever way each of them stores an accented letter. The match is the stored path, and backlinks, orphans and both move tools follow it.
  - Two notes whose paths differ only in letter case, possible on a case-sensitive filesystem, are a tie: every spelling reaches the same one of them, as in Obsidian.
- **Non-markdown files:** Targets that don't resolve to a note go to `links.resolveAsset`, the file resolver both move tools use too, over the paths in a `non_md_files` table (brought up to date at startup, maintained by the file watcher). The resolver compares a target with each file's full name, then with each file's name without its extension, so `[[Trip Route]]` reaches `Trip Route.canvas`, a link Obsidian leaves broken. Both wikilinks and markdown-style links to `.canvas`, `.base`, images, PDFs, and other non-markdown files resolve as `kind: "file"` instead of being counted as broken.
- **Lookups:** `obsidian-markdown/path-lookup.ts` builds its lookups over a path list (the note paths or the non-markdown paths) when a link first needs them. After that no resolve visits every file, even for a name that many files share, and crafted links cannot grow a lookup, because its size depends on the files alone. The index keeps both path lists, and the lookups built over them, across edits. A write that adds or removes a note or a file clears that list inside its transaction, before anything resolves against it, and a failed write that could have changed either list clears both.
- **Stored rows:** Each row keeps the link's target as **Sources in a note** and **Sources in a Canvas** store it, and its kind: a typed link (in a note or a Canvas text card) or an exact path (a Canvas file card or group background). One note can hold two spellings that reach the same file (`[[../B]]` and `[[B]]`); each keeps its own row, and the link queries list the file once.
- **Re-resolution:** When the file watcher adds or removes a file, the affected links re-resolve from their text, so a renamed file's links end where a first index would put them, whichever of the rename's two events arrives first:
  - Adding a file new to the index re-resolves, by the rules above, the links whose last path segment is the file's name, with or without its extension. A link that already reached another file moves to the new one when the new file now ranks first.
  - Removing a file re-resolves the links that pointed at it against the remaining files; a link that matches none becomes broken.
  - Editing an existing file re-resolves nothing, and a Canvas file card or group background always keeps the exact path it names.
- **Outgoing links:** `vault_get_outgoing_links` returns a `kind` discriminator (`"note"` or `"file"`) plus each target's byte size (`bytes`), so clients can route notes to `vault_read_note` and files to `vault_read_file` with size awareness. A broken link keeps the target text the index stored: its original letter case, and for a markdown link, the stored target under **Sources in a note** → Stored target.
- **Orphans:** `vault_find_orphans` and `vault-orientation` resolve the default exclusions on each invocation: the daily notes folder (resolved as [Daily notes](#property-discovery--daily-notes) describes), `Templates`, and the memory dir.
  - `ORPHAN_EXCLUDE_FOLDERS` replaces that list, and a call's `exclude_folders` replaces it for that call.
  - Each excluded folder is one `NOT LIKE` clause, so SQLite's expression-depth limit caps the list at 994 folders; `findOrphans` reports a longer list as "too many excluded folders".

### Files

| Tool                    | Input                                      | Annotation      |
| ----------------------- | ------------------------------------------ | --------------- |
| `vault_read_file`       | `path, raw?, start_line?, limit?`          | readOnlyHint    |
| `vault_write_file`      | `path, content, overwrite?`                | destructiveHint |
| `vault_get_upload_link` | `path, overwrite?`                         | destructiveHint |
| `vault_delete_file`     | `path, prune_empty_folders?`               | destructiveHint |
| `vault_move_file`       | `old_path, new_path, prune_empty_folders?` | destructiveHint |
| `vault_list_files`      | `folder?, extensions?, glob?, limit?`      | readOnlyHint    |

`vault_read_file` reads non-markdown vault files, dispatching on the file's kind to the most useful representation per type. `obsidian-markdown/file-kinds.ts` maps the lowercased extension to a kind, so `Report.PDF` is a PDF, and reads, writes, indexing, the mover and the link tools all take the kind from it. The representations are these:

1. **Images** (`.png`/`.jpg`/`.jpeg`/`.gif`/`.webp`) return an MCP `image` content block plus a one-line metadata text block: the path, the delivered format, dimensions and bytes, and, when recompressed, the original dimensions and bytes.
   - **Fit:** an oversized image goes through a deterministic, terminating fit-to-byte-budget pipeline (`utils/fit-image-to-byte-budget.ts`, on sharp): auto-orient, cap the long edge at 1568px, walk a fixed quality ladder, then shrink dimensions down to a 64px floor. The budget (`MAX_IMAGE_OUTPUT_BYTES`, default 48 KiB binary) is sized for the tightest mainstream client cap.
   - **Decoding:** the image is decoded and fitted in the PDF child (see **PDF extraction** below), under its memory limits, because sharp's default `limitInputPixels` bounds pixels, not the memory a decode needs. There, sharp decodes only JPEG, PNG, GIF and WebP, whatever the file's name, so an image in another format fails as undecodable.
2. **Canvas** (`.canvas`) linearizes to markdown via the pure `obsidian-markdown/canvas.ts` parser ([JSON Canvas 1.0](https://jsoncanvas.org)): group membership by spatial rect containment within the [nesting limit](#note-content-parsers) (innermost group wins; equal rects tiebreak deterministically by id), nodes in reading order (y, then x), and an edge list with node ids resolved to display names, each cut at 100 code points. Parsing is lenient — a leading byte-order mark is skipped, unknown properties are ignored and malformed entries are skipped. `raw: true` skips the linearizer and returns the JSON source verbatim for full structural fidelity.
3. **Text formats** (`.svg`/`.json`/`.txt`/`.csv`/`.xml`/`.log`/`.yaml`/`.yml`/`.base`) pass through as text, byte-exact when read whole, capped at a fixed 100 KiB output size (explicit error over silent truncation). A text-format file is not tested for NUL bytes, unlike the unlisted kinds in item 5, so a NUL-padded log still reads. `start_line`/`limit` page any text result — text files, canvas renditions, PDF-extracted text — as a 1-based line window, and the cap applies to the window.
4. **PDFs** (`.pdf`) return structured markdown reconstructed from layout-aware extraction (`unpdf`, based on Mozilla's PDF.js):
   - A document metadata header (title, page count, link count)
   - Heading hierarchy inferred from font sizes relative to the dominant
     body size (the size carrying the most text) — only sizes larger than
     body become headings
   - Fenced code blocks for fully-monospace lines — with leading indentation
     reconstructed from glyph positions — and inline code spans for monospace
     runs inside mixed lines
   - Page separators and a deduplicated links footer

   Extraction runs in the PDF child process (see **PDF extraction** below), and the text it returns is paged and capped like any other text read.

   `raw: true` switches to page-image mode, which runs in the PDF child: each page is rendered at 2× scale via `unpdf`'s `renderPageAsImage` with `@napi-rs/canvas` (prebuilt Skia, no system deps), then fitted through the same byte-budget pipeline as regular images. The total image budget is divided evenly across the pages the render plans (at most `MAX_PDF_RENDER_PAGES`, default 5), so pages delivered before an early stop keep that share. After the first page, a page is rendered only when the render predicts it will finish before the request's deadline; otherwise the result holds the pages finished so far and says it stopped early. Scanned or image-only PDFs with no extractable text work in raw mode — the model's own vision handles recognition.

   **Fonts:** every PDF read, text extraction and page rendering alike, goes
   through `obsidian-markdown/pdf-engine.ts`, which swaps unpdf's bundled build
   for the `pdfjs-dist` legacy Node build and opens documents with
   `disableFontFace` plus the bundled standard fonts and cMaps, so glyphs come
   from font data, never host fonts. unpdf's own defaults fall back to system
   fonts when its `pdfjs-dist` lookup fails, silently, which in the fontless
   container drops every text glyph while vector graphics still draw.

5. **Every other file** — HTML pages, scripts, and files with an unlisted extension or none — returns its source as text, with the same cap and paging. `utils/decode-text-buffer.ts` refuses two cases:
   - a NUL byte in the first 8,000 bytes, git's test for binary data, which also catches UTF-16 text; the error names the readable types
   - bytes that are not UTF-8

The routing above is the `vault-operations/asset-operations.ts` use-case. Before it routes, the use-case turns a caller's `\` into `/` and runs the stored-entry checks (see [Path traversal + boundary enforcement](#path-traversal--boundary-enforcement)), refusing a hidden entry or one stored under a note's name. Beneath it, every read goes through `vaultFs.readAsset`, which applies `resolveStoredPath`'s traversal and hidden-path checks, enforces a stat-before-read cap (`MAX_FILE_BYTES`, default 50 MiB), and reads one byte more than the statted size, so a file that grows during the read (an Obsidian Sync download can) fills that byte and fails with "file changed while reading".

`vault_write_file` creates a non-markdown file, or with `overwrite` replaces one, through `assetOperations.writeAssetContent`, the read side's use-case, so the read and write type rules sit in one module. The path's extension decides how `content` is read: as text, or as base64 for an image or PDF. Its checks run in this order:

1. **By path:** a note path is refused in any letter case.
2. **By content, before any file access:**
   - Text: control characters other than tab and line breaks, and broken `.canvas`, `.json` or `.base` syntax (`obsidian-markdown/text-file-syntax.ts`), are refused.
   - Images and PDFs: the base64 must decode strictly, match the extension's format and reach the end the format declares (`utils/binary-file-format.ts`). A changed byte inside the file passes, so the result returns the size and SHA-256 for the caller to compare.
3. **Inside the fail-fast write lock:**
   - Items 1 and 2 and the hidden-name check run again on the names the path's entries are stored under (see Stored-entry checks under [Path traversal + boundary enforcement](#path-traversal--boundary-enforcement)).
   - A new name some filesystems would store as a note is refused (`SAVED_AS_NOTE_NAME_RE`).
   - An existing file is refused without `overwrite`, and with it when the path is of item 5's kinds and the file holds the NUL byte item 5 refuses.
4. **The save follows [Data Integrity](#data-integrity).** A path missing at the existence check is created exclusively even with `overwrite`, so a file Obsidian Sync delivers between the check and the save fails the create rather than being replaced unchecked. Without hard links, the reserve-then-rename fallback holds the path from the reserve on, so a delivery that lands after the reserve is replaced by the rename. An existing file is replaced by rename, and the last writer wins, as for notes.

`vault_get_upload_link` and `PUT /upload` (`src/vault-mcp/uploads/`) let a file too large for base64 reach the vault without passing through the model. Both exist only while the link tool is served (**Tool gating** item 4 under [MCP Tools](#mcp-tools)). The tool checks the path as item 1 above does and returns the link's URL and a `curl` command; the route writes the body through `assetOperations.writeAssetBytes`, which runs items 2–4 above on the raw bytes. [SECURITY.md → Upload links](./SECURITY.md#upload-links) states the code's strength, the attempt limit and why the route has no rate limit.

- **The credential:** the code travels as `Authorization: Bearer <code>`, never in the URL, and the store keeps only its SHA-256.
- **One upload per claim:** the route claims a code before it reads the body, so two requests with one code cannot both be admitted.
- **Settling:** a written file uses the link up, even when the answer never reaches the client.
- **Body size:** a text file is capped at the 5 MB of a `/mcp` request, because the server parses it whole; an image or PDF at `MAX_FILE_BYTES`, or at a proxy's lower limit (`PROXY_MAX_BODY_BYTES`).
- **Restart:** links live in memory, so a restart drops them.

`vault_delete_file` deletes any non-markdown file, images and PDFs included, through `vaultFs.deleteAsset`. It and `vault_delete_note` wrap one core, `deleteCanonicalPath` in `vault-filesystem.ts`, so the two tools share one protected-path rule, one fail-fast lock, one trash move with its retention bookkeeping, and one pruning step. Each wrapper checks its own side of the `.md` boundary first. The note wrapper checks the path as sent; the file wrapper checks the canonical path in any letter case, because canonicalizing drops a trailing separator, so `owned.md\` as sent would pass as a file and delete the note, and a case-insensitive mount opens `Plan.MD` as the note `Plan.md`. The file wrapper then checks the name the entry is stored under (see Stored-entry checks under [Path traversal + boundary enforcement](#path-traversal--boundary-enforcement)).

`vault_move_file` moves or renames any non-markdown file. It shares its core and its link rewriting with `vault_move_note` (see [Vault read/write](#vault-readwrite)) and refuses a markdown note by the same two checks as `vault_delete_file`. A file move differs from a note move in three ways:

- **The file's content never changes,** so a moved canvas keeps its own links as they were. The file is hard-linked to its new name, or copied where a hard link isn't possible (under `WINDOWS_MODE`, to another filesystem, or on a disk without hard links).
- **A symlink moves as a link.** One with a relative target can't move to another folder, because the target is read from the folder the link is in.
- **A large upload keeps its kind.** While upload links are served, an image or PDF over the 5 MB text cap can't be renamed to another kind, because the readers of other kinds parse a file whole.

A file tool is a separate tool from its note counterpart (`vault_delete_file` beside `vault_delete_note`) because `FILE_TOOLS_ENABLED` is a registry-group switch (see the tool gating paragraph under [MCP Tools](#mcp-tools)): a single tool serving notes and files needs a branch on that flag, as the version tools have ([Version history](#version-history)).

`vault_list_files` is the discovery surface (also `vault-operations/asset-operations.ts`): a filesystem walk (`vaultFs.listAssets` — filesystem truth, deliberately not the index), folder and case-insensitive extension filters, then the glob (matched as [Vault read/write](#vault-readwrite) describes), per-extension counts computed over the full filtered set, and byte sizes statted only for the returned slice.

While `FILE_TOOLS_ENABLED` is on, search indexes file content and gives every other visible non-markdown file a name-only row. A file's first 100 KiB of indexed text is its search row, which keyword search ranks and embeddings come from; its text from 100 KiB to 4 MiB goes to the deep-part table (below). Each kind is indexed as follows:

| Kind                         | Indexed text                                                                                                                                                                                                             | Embedded |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| Canvas                       | Linearized outline; file cards, group backgrounds and text-card links also go to the [link graph](#link-queries); a canvas over 5 MiB is found by file name only, with no links                                          | Yes      |
| PDF                          | Text from `obsidian-markdown/pdf.ts`, up to 4 MiB or 2,000 pages, extracted by the PDF child after the server listens; a scanned PDF, one over `MAX_FILE_BYTES` or one whose first read fails is found by file name only | Yes      |
| SVG (`.svg`)                 | Labels, titles and descriptions from `obsidian-markdown/html.ts`, read from the file's first 4 MiB of source; bytes that are not UTF-8 are replaced rather than refused                                                  | Yes      |
| Other text formats (item 3)  | The file's first 4 MiB, which is all indexing reads; bytes that are not UTF-8 are replaced rather than refused                                                                                                           | Yes      |
| HTML (`.html`/`.htm`)        | The text a browser shows, from `obsidian-markdown/html.ts`; a page over 16 MiB, or one that is not UTF-8 text, is found by file name only                                                                                | Yes      |
| Scripts (`.py`/`.sh`/`.ps1`) | The file's source; a script over 16 MiB, or one that is not UTF-8 text, is found by file name only                                                                                                                       | No       |
| Images and other extensions  | None: a name-only row                                                                                                                                                                                                    | No       |

- **Deep parts** (`file_content_deep_fts`, `search/search-row-text.ts`) are at most 100 KiB each and have their own FTS table, because BM25 takes its statistics from the whole table and parts beside the search rows would change the rank of every search-row match. They are searched only when no file's search row matches, and a part matches only when every query term falls within 30 words of the others. A file's parts are written with its search row. Two kinds come later: a PDF's later pages, and at startup the large files in the other text formats (the background passes under [Indexing](#indexing)). The reranker scores a deep-only file on its title and a 64-word snippet of its best part.
- **HTML extraction** (`obsidian-markdown/html.ts`) runs htmlparser2's tokenizer without an element stack, so unclosed tags cost no more than closed ones, and a hidden element ends only at a closing tag with its own name, so a stray closing tag never shows hidden text. Extraction stops at 4 MiB of visible text, runs on the main thread, and the 16 MiB page limit keeps its measured worst case under 2 seconds.
- **SVG extraction** (`extractSvgText`, the same module) reads an SVG file as SVG rather than HTML, so a self-closing element closes and CDATA is text. It keeps the file's titles and descriptions, the names its author gave the image, which HTML extraction drops inside an inline `<svg>`. `readFileSearchText` (`search/search-row-text.ts`) extracts an SVG's text as it reads the file, so indexing holds only the text.
- **HTML pages and scripts are read as bytes** and indexed only when `utils/decode-text-buffer.ts` accepts them, the test `vault_read_file` applies, so search never holds text a read refuses as binary or as not UTF-8. That test needs the whole file, so indexing reads a page or script whole and skips one over 16 MiB, which bounds one read's memory. Search finds such a file by name, even when `vault_read_file` would refuse it.
- **Name-only rows** hold a file's title (its name without the extension), size and modified time, with no text, chunks or vectors:
  - A query matches the row only when every term is in the title, and the reranker scores it on that title.
  - A file other than a PDF whose read fails, and a canvas whose JSON does not parse, get no row. A zero-byte canvas gets a row with no text.
- **Scripts are searched by keyword only.** The markdown chunker reads a script's `# comment` lines as headings, so embedding skips scripts before their text loads.

**PDF extraction:** pdfjs and libvips parse untrusted input, so every PDF text extraction, raw page render and image fit runs in one child process the server can limit, replace and outlive. The child reads the file itself, so the server holds only the result. `vault-operations/pdf-extractor.ts` owns the child; `pdf-extraction-child.ts` is its entry, `pdf-extraction-requests.ts` its request handling and `pdf-extraction-protocol.ts` its messages.

- **Limits:** a 512 MiB V8 heap, a 20 s deadline per request and, on Linux, a data limit of 512 MiB above the startup footprint. Neither memory limit is an RSS ceiling. When the data limit cannot be applied, every request fails. The limits bound memory and time, not code execution: the child runs as the server's user, and a fixed allowlist of environment variables keeps tokens out of it.
- **Replacement:** a child that crashes, misses its deadline or is left holding over three quarters of its data limit is replaced on the next request.
- **Scheduling:** one request at a time; tool reads go first, then a PDF's first read for search, then the reads of later pages.
- **Visible limits:**
  - A raw read leaves out a PDF page that needs more than 2^25 canvas pixels, such as an A4 page scanned at 600 dpi, and logs the error.
  - A PDF page whose images decode past the data limit fails the read, or renders partly white with no error.
  - A progressive JPEG above roughly 80 to 100 megapixels fails.
  - The server holds about 3.7 times the delivered image bytes per read, so a raised `MAX_IMAGE_OUTPUT_BYTES` costs that much more.

**Long PDFs:** search reads a PDF in steps of 100 KiB of text or 500 pages, so each request stays inside the child's deadline on a small host. The first read fills the search row; later reads (`search/pdf-later-pages.ts`) add deep parts, one read per PDF in turn. When a later read fails, the PDF keeps the text read before it.

How extracted text reaches the index, and when, is under [Indexing](#indexing).

**Opt-out:** `FILE_TOOLS_ENABLED=false` removes the file tools (**Tool gating** under [MCP Tools](#mcp-tools)) and stops file-content indexing, so canvases, PDFs, text files, SVGs, HTML pages and scripts leave `vault_search`; the link graph still indexes file targets and Canvas links, so `vault_get_outgoing_links` still reports them.

### Tasks

| Tool                | Input                                                                                                                                                                                                                                                    | Annotation       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `vault_list_tasks`  | `query?, status?, due?, scheduled?, start?, created?, done?, cancelled?, priority?, folder?, tag?, heading?, path?, top_level_only?, sort_by?, sort_direction?, limit?`                                                                                  | readOnlyHint     |
| `vault_create_task` | `path, description, block_id?, heading?, parent_block_id?, parent_line?, position?, priority?, recurrence?, on_completion?, due?, scheduled?, start?, task_id?, depends_on?, subtasks?, format?`                                                         | !destructiveHint |
| `vault_update_task` | `path, block_id?, line?, expected_description?, status?, priority?, recurrence?, on_completion?, description?, due?, scheduled?, start?, created?, task_id?, depends_on?, add_subtasks?, assign_block_id?, next_block_id?, heading?, position?, format?` | destructiveHint  |

A `tasks` table in the same SQLite database stores checkbox task lines, parsed by the pure `obsidian-markdown/tasks.ts` grammar — a reimplementation of the [Tasks plugin](https://publish.obsidian.md/tasks/)'s own parser:

- **Right-to-left signifier stripping** — status, all six dates, priority, recurrence, onCompletion, dependencies, inline tags, block IDs.
- **Both formats in one pass** — emoji and [Dataview](https://blacksmithgu.github.io/obsidian-dataview/) inline fields are recognized together (the plugin reads one configured format per vault), so mixed-format vaults index uniformly.
- **Fences, comments, and NON_TASK skipped** — task lines inside fenced code blocks and `%%` comment blocks are ignored, and an inline `%%note%%` hides nothing, as in Obsidian. Headings and memory entries use the same pass (`findLineKinds` in `lines.ts`), so the three agree on which lines are hidden. Checkboxes the Tasks plugin's status registry classifies as NON_TASK are also excluded — they are not tasks in the plugin's model.
- **Sub-task depth** — an indent stack during extraction gives each task a `depth` (0 for top-level, 1+ for sub-tasks) and a `parent_block_id` (the parent's block_id, when it has one). Blockquote markers are stripped before measuring indent; a plain list item at a task's indent closes that task's sub-task scope (a task nested under a non-task bullet is top-level); depth resets at heading boundaries.

Each row carries its attribution — note path, full parent folder, 1-based file line number, and the nearest heading when the task sits under one (the Kanban lane on a board) — so no follow-up reads are needed to locate a task. Rows are replaced per note inside `upsertNote` and deleted in `removeNote` — the same lifecycle as the FTS rows.

`vault_list_tasks` queries the table with structured filters, sort keys and an optional topic:

- **Filters** — status; six date fields (due, scheduled, start, created, done, cancelled), each with before/on/after bounds; priority; folder, tag, heading, and path scoping; `top_level_only`, which excludes sub-tasks from board reads.
- **Sort keys** — `due`, `scheduled`, `start`, `created`, `done`, `priority`, `note_mtime`, `position`.
- **Topic search** — `query` ranks the tasks the filters keep by how near their descriptions are to a topic ([Topic search](#topic-search-over-tasks-and-tags)).

Four design choices shape that query surface:

- **Array params for status and heading** — both accept `string | string[]`, OR-combined. This collapses multi-lane Kanban queries (e.g. Active + Up Next + Waiting On) into a single call instead of N sequential reads.
- **Checklist progress on parent entries** — `subtask_progress: { done, total }` aggregates each task's direct children in the same query (a grouped self-join on the parent line), so filtered or `top_level_only` reads still show how far along a card's checklist is. The field appears only on tasks that have a checklist; `done` counts status done only, and the counts ignore the query's filters — progress belongs to the card, not the query.
- **Date cascade sorting** — when the primary sort date is absent on a task, actionable date sorts fall back through the remaining fields in urgency order (due → scheduled → start → created), each using its own natural direction. (`done`, a terminal-state date, stands alone.) Tasks with sparse dates sort usably instead of clustering at the end.
- **Kanban awareness** — each task carries an `is_kanban_task` flag, derived via `json_extract` on the parent note's `kanban-plugin` frontmatter. When true, `heading` carries the lane name, and `sort_by: "position"` (file path then line number) preserves the board's card arrangement as the sort order. A `done_lanes` field (populated at index time by scanning for the Kanban plugin's `**Complete**` marker between headings and list items) tells agents which lane(s) represent task completion.

`vault_create_task` builds a task line (description, priority, recurrence, `on_completion`, dates, `task_id`, `depends_on`, `block_id`) plus optional checklist sub-item lines; a checklist sub-item carries text only, while a sub-task placed under a parent carries its own dates. The line builder is a pure string transform in `obsidian-markdown/tasks.ts`, and the I/O orchestration lives in `vault-operations/task-mutations.ts`. Four rules shape the line:

- **Field ordering is guaranteed** — description → priority → 🔁 recurrence → 🏁 onCompletion → ➕ created → 🛫 start → ⏳ scheduled → 📅 due → 🆔 task_id → ⛔ depends_on → ^block_id.
- **Always todo** (`[ ]` by default, or the status registry's configured todo symbol) — creating a task is not starting it.
- **Placement** — under a heading (required on Kanban boards), under a parent task (a sub-task never takes a heading), or at end of body; within a heading, `position` picks the slot among the lane's top-level cards.
- **Block IDs** — required on every task except a sub-task on a Kanban board, where a `block_id` is refused. On a board, checklist text ending in a block ID is refused too, since checklist items are always indented. When the [Kanban plugin](https://github.com/mgmeyers/obsidian-kanban) saves a board, it copies an indented line's block ID onto its card, replacing the card's own. The result's `line` is the handle for such a sub-task.

`vault_update_task` applies every field passed in one atomic read-modify-write under one exclusive file lock:

- **Mutations compose** — every field passed is applied in the same write cycle; clearing a field is always an explicit `null`.
- **Line splitting follows the parser** — the description is everything before the metadata tail, and a signifier only opens the tail when everything after it parses as fields (a priority emoji used as prose stays in the description). Description edits, priority changes, and the returned `description` all use that boundary.
- **Status** — toggles the checkbox character and stamps or strips done/cancelled dates. `status: "done"` on a top-level Kanban task without an explicit `heading` auto-detects the done lane. Completing a recurring task (🔁) spawns the next occurrence — dates advanced per the rule, block link, 🆔 id and ⛔ dependencies cleared — adjacent to the completed line (above by default, below with the plugin's `recurrenceOnNextLine` setting); the spawn stays in the source lane. A task with `🏁 delete` / `[onCompletion:: delete]` is removed from the file on completion instead of moving to done; when combined with recurrence, the spawn is written first and the completed line is then deleted.
- **Heading moves and position** — `heading` moves the task and its indented sub-items to another section; on a Kanban board that is a lane move, but any note with headings works. `position` (`"top"`, `"bottom"`, or a 1-based integer) selects where within the target heading the card lands; without a `heading`, it triggers a same-lane reorder (rejected when the task sits above the first heading or the lane's heading name is duplicated). A sub-task (depth > 0) never moves or reorders: an explicit `heading` or `position` is rejected, and `status: "done"` changes its checkbox in place.
- **Block IDs** — `assign_block_id` adds or replaces the line's ID, and `null` removes it. `next_block_id` gives a completed recurring task's next occurrence an ID the note does not hold yet, and is refused when the update creates no next occurrence. On a Kanban board, no new ID goes on an indented line, for the reason given above: `assign_block_id` and `next_block_id` are refused there, as is any edit that would leave the line ending in a new `^id`, such as a description ending in one with no fields after it. A checklist item ending in a `^id` is refused under any card on a board.

`vault_update_task` takes an optional `expected_description` and refuses the update, before any change, when the located task's description differs from it. The caller copies that value from `vault_list_tasks`, or from an earlier update result's `description` or `next_occurrence.description`; all three come from the parser the check uses, so a line number left stale by another write is caught whenever it now points at a task with different text.

Both tools refuse a `block_id` found at the end of more than one task line, as the task to update or as a new sub-task's parent, and list every matching line instead of acting on the first.

Both tools parse the written line back (`diffTaskRoundTrip` in `tasks.ts`) and return an advisory, not an error, for each field that does not read back as the call intended. Description or checklist text that ends in a signifier is read back according to that field's value grammar: a trailing `🔁` reads any following words as its recurrence rule, while `📅` followed by words that are not a `YYYY-MM-DD` date stays description text.

`vault_create_task` and `vault_update_task` read the Tasks plugin's format and date toggles on every write, so a change in Obsidian applies to the next write; when the plugin's settings file is absent, the format is emoji signifiers (`task-format-config.ts`). The plugin's status registry is read once at boot, so a status-type change needs a restart. After it, the two write tools use the new registry at once, and `vault_list_tasks` shows it for an unchanged note once the re-read pass ([Indexing](#indexing)) reaches that note.

### Version history

| Tool                    | Input                                     | Annotation      |
| ----------------------- | ----------------------------------------- | --------------- |
| `vault_list_versions`   | `path?, operation_id?, limit?`            | readOnlyHint    |
| `vault_read_version`    | `path, operation_id, start_line?, limit?` | readOnlyHint    |
| `vault_restore_version` | `path, operation_id, overwrite?`          | destructiveHint |

The server keeps the text a file had before each change a tool makes to it (`vault-operations/version-history/`). One tool call is one **operation**, with an ID, the time, the tool, the member who approved the sign-in and the client's own name. A version is named by a path and an operation: it is the text of that path just before that operation. So the ID that names one note's version also names everything a tag rename or a move did.

**A change and its restore:**

```mermaid
sequenceDiagram
    participant A as Agent
    participant T as Tool
    participant R as Recorder
    participant H as history.db
    participant V as Vault

    Note over A,V: An edit
    A->>T: vault_replace_in_note
    T->>V: write the new text to a temp file
    T->>R: the change, before it is made
    R->>V: read the file as it is now
    R->>H: one transaction with the operation, the change and the text<br/>(whole, or a zstd difference to the day's whole text)
    alt the text cannot be kept, as on a full disk
        R-->>T: refuse
        T-->>A: error, and the file is unchanged
    else kept
        R->>V: make the change (rename the temp file over the note)
        Note over R,V: a change that fails and was not made<br/>has its record removed
        T-->>A: the tool's answer
    end

    Note over A,V: Putting it back
    A->>T: vault_list_versions(path)
    T->>H: the path's changes, newest first
    T-->>A: operation IDs, with tool, app and time
    A->>T: vault_restore_version(path, operation_id)
    T->>H: the earlier bytes (whole text, plus a difference)
    T->>R: the restore, a change of its own
    R->>H: keep the text it replaces
    R->>V: write the earlier bytes
    T-->>A: restored

    Note over H: The oldest operations expire whole<br/>by age and size at the start and once a day<br/>and by size alone after a change
```

**Recording.** Each tool call gets a recorder, a required parameter of every function that changes the vault ([AGENTS.md → Adding a new tool](./AGENTS.md#adding-a-new-tool) has the steps). The recorder reads the file itself, right before the rename or unlink that changes it, so it keeps an edit that Obsidian saved while the call was running. A record whose change then fails is removed, unless the file changed all the same.

**What is kept.**

- **A note** keeps its bytes, whatever its size, and any other UTF-8 file keeps them up to 5 MiB, the largest text a client can write.
- **An image, a PDF or a larger file** gets a record without its content, so an operation still lists every file it changed.
- **A change made in Obsidian** gets no record. The text it left is kept when a tool next changes the file.

**Storage.** `history.db` lies beside the OAuth database in the data folder, outside the vault and the search index. A note's first version in 24 hours is stored whole, compressed with zstd. Each later one is stored as its difference to that text, which takes about 1 to 3 KB for a small edit, even in a note of 1.5 MB. Reading a version therefore touches two rows at most.

**Known techniques.**

- **The records are an undo log.** A database keeps the earlier image of each row a transaction changes ([InnoDB's undo logs](https://dev.mysql.com/doc/refman/8.4/en/innodb-undo-logs.html)); here a tool call is the transaction and a file the row.
- **The storage mixes whole texts and differences, as Mercurial's [revlog](https://www.mercurial-scm.org/wiki/Revlog) does.** A revlog takes each difference to the version before; here each is to the day's whole text, so removing a version never rewrites another.
- **Each difference is made the way zstd patches a file.** zstd compresses the text with the whole text as its dictionary ([Zstandard as a patching engine](https://github.com/facebook/zstd/wiki/Zstandard-as-a-patching-engine)).

**Expiry.** The oldest operation expires first, with everything it changed, because half an operation could not be undone. Expiry overwrites what it removes and returns the space to the disk. It also runs in read-only mode.

- **By age** (`VERSION_HISTORY_RETENTION_DAYS`), at the start and once a day.
- **By the space the versions take** (`VERSION_HISTORY_MAX_BYTES`), at the same times and after any change. The newest operation stays, whatever its size.

**When something fails.**

- **A change whose earlier text cannot be kept** is refused, because going ahead would lose the text for good. Every edit therefore needs free space on the data disk. A change with no text to lose, such as a new note, goes ahead without a record.
- **A damaged `history.db`,** or one whose layout another release wrote, is set aside as `history.damaged.db`, and a new one is started, so that one bad file does not stop every edit. The copy is deleted once the retention time has passed since its last write.
- **A power cut** can lose the versions of the last seconds, because the server forces neither them nor its saves in the vault to the disk. Forcing each one would hold up every request.

**Restoring.** `vault_restore_version` replaces the whole file with the version's exact bytes, or creates a deleted file again. A file that somebody changed outside the server, in Obsidian for example, since its last recorded change is replaced only when the call sets `overwrite`. A restore is recorded like any other change, so it can be taken back.

**Opt-out:** `VERSION_HISTORY_ENABLED=false` removes the version tools (**Tool gating** under [MCP Tools](#mcp-tools)) and records nothing new. Versions kept before still expire. With `FILE_TOOLS_ENABLED=false` the version tools serve only notes.

## MCP Prompts

Alongside tools, the server registers MCP **prompts** (`prompts/list` / `prompts/get`) — user-initiated workflows, distinct from the model-driven tools:

- **Registration:** mirrors the tools pattern — `prompt-definitions.ts` orchestrates group modules under `mcp-core/prompts/`, called for every server instance `mcp-server-factory.ts` builds.
- **Handlers degrade, never throw:** a failure returns a fallback message, so a prompt never hard-fails the client ([Error boundary](#error-boundary--info-leak-prevention)).
- **No drift by construction:** handlers assemble live vault content at invocation time over the same data layer the tools use — live content plus thin, durable instruction, never an embedded procedure that can go stale.

| Prompt              | Arguments             | Data it assembles                                                                                                                                        |
| ------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vault-orientation` | —                     | `vaultStats`, `listPropertyKeys`, `listAllTags`, `recentNotes`, folder counts from `listNotes`, `findOrphans`, `brokenLinkCount`, and the memory outline |
| `memory-review`     | `file?`, `max_chars?` | `listMemoryFiles` scope callouts and section counts, then `getMemory`'s dated entries as a timeline                                                      |
| `daily-review`      | `date?`, `max_chars?` | the daily note, `getOutgoingLinks` with broken-link flags, `getBacklinks`, `modifiedOnDate`, and `listTasks`                                             |

`max_chars` caps the content a prompt embeds, for clients with payload limits; the [README's prompts table](./README.md#prompts) says what each gives the user. `daily-review` uses `modifiedOnDate`, not `recentNotes`, so a past-date review shows activity from _that_ date, not today's globally recent notes.

## Hybrid Search

`vault_search` combines FTS5 keyword results with sqlite-vec vector similarity using [Reciprocal Rank Fusion](https://github.com/tobi/qmd#score-normalization--fusion) (RRF), refined by a cross-encoder reranker. All models run in-process — no external API, fully rebuildable from vault files. The `search/` folder separates index writes from read queries and pure logic; [Module decomposition](#module-decomposition) lists what each module owns.

| Component      | Model                                                                                    | Download | Query latency           | Peak memory |
| -------------- | ---------------------------------------------------------------------------------------- | -------- | ----------------------- | ----------- |
| **Embedding**  | [bge-small-en-v1.5](https://huggingface.co/Xenova/bge-small-en-v1.5) (33M, q8)           | ~35MB    | ~8ms                    | ~200MB      |
| **Reranker**   | [ms-marco-MiniLM-L-6-v2](https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2) (22M, q8) | ~24MB    | ~10–100ms per candidate | ~100MB      |
| **Vector KNN** | sqlite-vec (brute-force)                                                                 | in DB    | ~300ms at 4,000 notes   | negligible  |
| **RRF fusion** | application-layer                                                                        | —        | <1ms                    | negligible  |

Both models lazy-load on first use (~1–2 s cold start each, kept in memory after). The first load downloads each model in the table from a pinned Hugging Face commit, so every install that keeps the defaults runs the same weights. The files are kept in `models/` beside the search index, on the data volume, so a recreated container reuses them.

Both models can be replaced, for a vault that is not in English. A replacement downloads from the commit its setting names (`owner/name@commit`), or with no commit keeps the version it first downloaded from `main`. Each commit's files have a folder of their own under `models/`, so changing the commit keeps the earlier files.

`EMBEDDING_MODEL` replaces the embedding model ([steps](./deploy/remote/README.md#search-in-another-language)):

- **Width:** a vector that is not `EMBEDDING_DIMENSIONS` wide is refused, which leaves search on keywords.
- **Prefixes:** `EMBEDDING_QUERY_PREFIX` and `EMBEDDING_PASSAGE_PREFIX` are added as the model is called, so stored chunks, snippets and the reranker never see them.

`RERANKER_MODEL` replaces the reranker ([steps](./deploy/remote/README.md#rerank-in-another-language)), and `RERANKER_DTYPE` picks the precision of its weights:

- **Scores:** a model that returns anything but one score for a query and a text is refused, which leaves search on the fused order.
- **Memory recall:** the relevance floor in its [query pipeline](#memory) stays tuned to the default model's scores, so another model can keep more or fewer entries.

### Query fusion

`vault_search` calls `hybridSearch`, which embeds the query, runs up to four ranked retrieval legs and merges results via RRF. The flow:

1. **Note FTS5** keyword search (`fullTextSearch`):
   - Aliases are indexed beside the title ([aliases](https://obsidian.md/help/aliases)), so an alias match ranks like a title match.
   - A note whose title or alias equals the whole query sorts first, ignoring letter case and one pair of surrounding double quotes.
2. **File content FTS5** over the kinds the [Files](#files) table lists, name-only rows included (skipped when note-specific filters are active):
   - When no file's search row matches, the leg returns the files whose [deep parts](#files) do
3. **Note vector search** — query embedding → sqlite-vec KNN over `note_vectors` → deduplicate to best chunk per note
4. **File content vector search** — same query embedding → KNN over `file_content_vectors` → deduplicate to best chunk per file (same skip condition as step 2)
5. **RRF fusion** (`computeRrfScores`) — score = Σ(1/(k+rank)) across all available lists, k=60, with top-rank bonuses (+0.05 rank 1, +0.02 ranks 2–3):
   - The two file-content legs contribute at half weight (0.5, applied to base term + bonus together) — a large file matching scattered common words across its chunks earns leg rank too easily, so a file result needs a strong match or corroboration from another leg to reach the top ranks
   - Ties break by path so equal scores order deterministically
6. **Merged results** — FTS results keep their metadata and snippet, with the RRF score in place of the FTS score; vector-only results take their metadata from the notes or file-content tables and their snippet from the best-matching chunk's text
   - An FTS snippet of a text over 32 KiB, or of a deep part, comes from the best-matching passage (`large-text-snippet.ts`), because the cost of FTS5's `snippet()` grows with the square of how often the query's words occur in the text.

Filters apply inside SQL on every leg, before that leg's candidate limit, so each leg picks its top candidates from the notes that pass and closer matches the filters exclude cannot fill its result:

- **Folder:** a `LIKE 'folder/%'` predicate on the FTS queries and a `chunk_id IN (…)` pre-filter on the KNN queries, on all four legs; folder matching ignores ASCII letter case on every leg.
- **Other filters:** note FTS and note KNN build their clauses with one function, `buildNoteFilterSql` (folder, tags, type, related, properties, created and modified). The note KNN query keeps only chunks of notes that pass every filter (a `chunk_id IN (…)` subquery) before sqlite-vec picks the k nearest.
- **File-content legs** can filter only by folder, so a search skips both whenever any other filter is set.

### Cross-encoder reranking

After RRF fusion, the cross-encoder model from the component table above rescores the top candidates by evaluating each (query, document) pair jointly — unlike the bi-encoder, it captures query-document interaction and distinguishes intent ("how I feel about") from topic ("uses of"). Results are reordered via position-aware score blending (inspired by [qmd](https://github.com/tobi/qmd)):

- **Ranks 1–3:** 75% RRF / 25% reranker — protect strong retrieval hits
- **Ranks 4–10:** 50% / 50% — even blend in the middle
- **Ranks 11+:** 40% RRF / 60% reranker — let the reranker rescue demoted results

Both scores are min-max normalized to [0, 1] before blending. Reranker failure is non-fatal — the pipeline falls back to RRF-only ordering with a warning log, the ordering `RERANK_MODE=none` gives on purpose. A reranker that is still loading after the search has waited 5 s for it counts as a failure, because a first download can take longer than a client waits; the load goes on for later searches.

The reranker reads the top `limit` candidates and never fewer than five (`MIN_RANKING_LIMIT`): a search with a smaller `limit` ranks five and returns the first `limit` of them. With fewer, a file found only by its keywords, which fusion counts at half weight, is more often cut before the reranker can lift it.

**Hybrid query flow:**

```mermaid
flowchart LR
    Q[Query] --> NoteFTS[Note FTS5 BM25]
    Q --> FileFTS[File Content FTS5]
    Q --> EMB[Embed Query]
    EMB --> NoteKNN[Note KNN]
    EMB --> FileKNN[File Content KNN]
    NoteFTS --> |ranked paths| RRF[RRF Fusion\nk=60 + bonuses]
    FileFTS --> |ranked paths| RRF
    NoteKNN --> |ranked paths| RRF
    FileKNN --> |ranked paths| RRF
    RRF --> |top candidates| CE[Cross-Encoder\nms-marco-MiniLM]
    RRF --> |RRF scores| BL[Position-Aware\nBlend]
    CE --> |rerank scores| BL
    BL --> R[Results]

    style Q fill:#f9f,stroke:#333
    style RRF fill:#bbf,stroke:#333
    style CE fill:#fdb,stroke:#333
    style BL fill:#dbf,stroke:#333
    style R fill:#bfb,stroke:#333
```

### Graceful fallback

`hybridSearch` returns FTS-only results silently when:

- no embedder is configured (`EMBEDDING_ENABLED=false`)
- the embedding model is still loading after the search has waited 5 s for it (`QUERY_MODEL_WAIT_MS`)
- no vectors are indexed yet (startup)
- both vector searches return empty

The response includes `search_mode: "hybrid" | "fts"` and `reranked: boolean` so clients know which ranking produced the scores. The tool description is also conditional — hybrid-aware when embeddings are enabled, keyword-only when disabled.

### Search worker

better-sqlite3 queries are synchronous, so on the main thread a search over a large index or a slow disk would hold up every other request. The server therefore runs a search's database reads ([the four legs and their fusion](#query-fusion), and the reranker's texts) in one worker thread with a read-only connection of its own. Embedding the query and reranking stay on the main thread.

- **One snapshot per search:** a search's reads share one read transaction, so the search sees none of a write that commits during them.
- **One search at a time:** a second worker would read the same disk into a page cache of its own, so the other searches wait for the running one.
- **Wait limit:** a search that has waited more than 60 s (`MAX_QUEUE_WAIT_MS`) when its turn comes is refused, because its caller has most likely given up and reading for it would hold up the searches behind it.
- **Timings:** the `hybrid search` log line gives the time each stage took, and how long the search waited for the worker (`queueMs`).
- **Failure:** a worker that stops fails the search it was serving, and the next search starts a new worker. No search falls back to reading on the main thread.
- **Not covered:** every other read of the index runs on the main thread, `vault_memory_recall`'s included.

### Topic search over tasks and tags

`vault_list_tasks` and `vault_list_tags` take a `query`, and `search/task-tag-texts.ts` ranks their results:

- **Storage:** each distinct task description and tag is stored once, keyed by its text, with a keyword row and a vector, so saving a board, which replaces all its task rows, indexes and embeds only the descriptions that changed.
- **Ranking:** RRF fuses two lists: the candidates holding any query word, in BM25 order, and every candidate with a vector, by its distance from the query's. `vault_list_tasks`' filters choose the candidates, and neither list is cut before `limit`, because the vectors are few enough to scan in full.
- **No cross-encoder:** scoring the default 20 results would hold the server's one JavaScript thread for about half a second a call.
- **No relevance cut-off:** distances alone do not separate matches from the rest, so with embeddings on, a query returns the nearest tasks or tags even when none fits it. A task query returns no `total`, because the count would be every task the filters keep.

### Indexing

**Indexing at startup:** the index survives a restart. Before the server listens, `updateFromVault` (`search/search-index.ts`) reads every new or changed file and every memory file, and removes what is stored for files that are gone. A background pass reads the other files again.

Before the server listens:

1. **Compare** — list the vault and compare each file's modified time and size with the stored ones. A failed listing stops the start with the index untouched.
2. **Remove** — delete everything stored for files that are gone.
3. **Read** — read the new and changed files and every memory file, then write their rows, with every link resolved against the vault's listing. A PDF gets its file-name row now and its text in the PDF pass.

In the background:

1. **Embedding and body tags** — embed the files read above and parse their body tags in the body-tag worker thread (see **Body tags column**). Until a note's vectors exist, search finds it by keyword only.
2. **Re-read pass (after the server listens)** — read the rest of each large text file among the files above into [deep parts](#files), then read every unchanged file but the PDFs again and rewrite its rows, pausing for running tool calls. Body tags and vectors follow once every row is written.
   - A release's parser change reaches an unchanged file only here, and so does an edit that kept both the size and the modified time.
   - The log line `vault re-read pass complete` marks the last row written, and the last `body-tag pass complete` the last body tags.
3. **PDF pass (after the server listens)** — read the PDFs in the PDF child (see [Files](#files)), new and changed ones first, while search answers; publish each first read when the file is still the version that was read, then embed the published PDFs while their later pages are read into [deep parts](#files). An unchanged PDF is found by its stored text meanwhile.

**Startup order:** `watchVaultAndUpdateIndex` (`search/file-watcher.ts`) starts the file watcher before `updateFromVault` reads the vault, so a change that lands meanwhile is neither missed nor replaced by an older read:

1. **The watcher starts holding.** It records each path chokidar reports as changed instead of indexing it, and startup waits for chokidar's initial scan. A tool's vault write reaches the index as a watcher event, so nothing else indexes a vault change while `updateFromVault` runs.
2. **`updateFromVault` runs.**
3. **The watcher goes live** (`applyHeldChanges`). In the same step it removes each held path whose latest event was a deletion, and marks every held path so the step 4 batch drops its own read of a path that a live change then indexes.
4. **One batch re-reads the held paths** from disk, 16 at a time (`INDEXING_FILE_READ_CONCURRENCY` in `search-index.ts`). Each held PDF gets its file-name row and joins the PDF pass's queue.

The server accepts requests once the batch has written its non-PDF files, or after 10 s (`DEFAULT_HELD_CHANGES_DEADLINE_MS`) when a Sync backlog makes the batch longer; the batch then finishes in the background, so a live change that indexes a held path can finish just after the server starts.

A file that is created after the watcher starts and deleted within chokidar's 2 s write-stability window emits no event, so if `updateFromVault` read it, it stays searchable until the next restart.

**Vector persistence:** embedding calls the model only for chunks whose content hash (SHA-256 of the chunk text) has no stored vector in the same note or file, so an edit near the top of a long note re-embeds only the chunks whose text changed. An embedding failure deletes no vectors: chunks embedded before it keep their new vectors and the rest keep their old ones until the next successful indexing.

- **Changed embedding settings:** vectors made with different settings can't be compared, so the index records the model (with its commit, when the setting names one), width and passage prefix its vectors were made with. A start with different ones clears every stored vector and chunk, those of tasks and tags included, and the background passes embed the whole vault again.
- **PDFs:** a PDF that changed while the server was stopped keeps its chunks and vectors until the PDF pass publishes its new text; one that changes while the server runs loses them until it is embedded again. One over `MAX_FILE_BYTES`, or a new or changed one whose first read or publication fails, is found by file name only.

**Embedding freshness:** a background job that outlived its source writes nothing:

- Every successful write of a source (a note, a file, a memory file) returns a new `sourceVersion`; queued watcher jobs and the startup passes keep the version they read.
- Each job checks that version before model work and after each model await, so a deletion or replacement voids earlier work even when the content or modification time repeats. An obsolete job skips derived writes, chunk pruning and later memory batches.
- The watcher assigns an event token before reading each file and checks it before indexing, so an unlink or a newer event voids the earlier read.
- The watcher embeds a note or file right after indexing it, queued behind that path's previous embedding, so each reaches the keyword index before its embedding starts; a deletion removes its chunks and vectors.

**Background embedding and tool calls:** model inference runs synchronously on the server's one JavaScript thread.

- Before each background model call (a chunk, a task or tag, or a batch of 16 memory entries, `MEMORY_EMBED_BATCH_SIZE`), the job waits until no tool call or prompt is running, for at most 5 s (`BACKGROUND_EMBED_MAX_WAIT_MS`), so a tool call that outlasts that cap waits behind one model call each time the cap elapses. A tool call or prompt that arrives while a model call runs still waits for the model call to finish.
- The index runs one embedding job at a time for notes, files, tasks and tags, whether the watcher or a start queued it, so when that wait times out, one of these jobs' model calls runs, not one per waiting job. The server also holds one note's or file's chunks at a time.

**Vector table compaction:** a vector scan reads every slot of its table, the slots of deleted vectors included. sqlite-vec stores 1,024 vectors to a block, puts new ones into the newest block only and [frees a block only once all of its vectors are deleted](https://github.com/asg017/sqlite-vec/releases/tag/v0.1.7), so without upkeep a table whose vectors come and go would keep growing, and every search would slow down with it.

- A changed chunk of a note, or of a file other than a PDF, overwrites its vector in place, so the edit takes no new slot.
- A change that deletes a vector can leave its slot empty, such as a deleted note, an edited memory entry or a changed PDF.
- After the server embeds a note or file, and after the re-read and PDF passes, it compacts each sqlite-vec table with more than about 1.5 times the blocks its vectors need (`vector-table-compaction.ts`).
- Compaction moves the vectors of the emptiest blocks to the newest one until the table is back under that limit.
- Each block is a transaction of its own, so a restart keeps the moves already made. Before each block, compaction waits until no tool call or prompt is running, as a background model call does.
- Compaction does not shrink the database file, because SQLite keeps the freed pages for later writes, but a scan no longer reads them.

**Embedding pipeline:** markdown syntax is stripped before embedding (`plaintext.ts`). A short note (under 500 body words, `CHUNK_THRESHOLD_TOKENS`) stays one title-prefixed chunk, and splits like a long note only when the prefix pushes it past the chunk budget. A split that yields no fragment falls back to one whole-body chunk. A long note splits by heading in `chunker.ts`:

- **Two views per note:** each top-level heading spans its full subtree (the aggregate view, so child text embeds twice); deeper headings own only the lines above the next heading of any level (the disjoint leaf view)
- **Chunk prefixes:** every fragment starts with the note title, followed by the note's aliases when it has any (`Avery Quinn (also known as Avery, Mom)`), so the embedder and the reranker see a note's other names; section fragments add a `Section:` line naming the heading's ancestor path, cut to the remaining token budget from the leading end so the deepest segments stay
- **Table-of-contents chunk:** each split note with named headings emits one short chunk of its folder path, title and heading names in document order, so a broad query gets a compact view of the note's topics without one section having to represent the whole note
- **Sub-splitting:** an oversized section splits at paragraph boundaries within the chunk budget (450 words, `MAX_CHUNK_TOKENS`, minus the prefix's cost), and a trailing fragment under 50 words (`MIN_CHUNK_TOKENS`) merges into the one before it
- **Prefix part length:** the title, the metadata line and each heading name are cut to 2,000 code points (`MAX_CHUNK_PREFIX_PART_CODE_POINTS`) before joining a prefix, about 370 of the model's 512 tokens in English, so a long title cannot push the body out of view; the TOC chunk keeps them whole
- **Chunk limits:** a note's or file's chunks stop at 16,384 (`MAX_NOTE_CHUNKS`), or once their text reaches 50 times the stripped body's length (`MAX_CHUNK_TEXT_TO_BODY_RATIO`) or 50 million characters (`MAX_NOTE_CHUNK_TEXT_CHARACTERS`), whichever comes first, so embedding work stays proportional to note length; the first chunk and the TOC chunk always stay, and full-text search covers a note past the limit in full. The constants in `chunker.ts` carry the measurements behind them
- **Model input cut:** before the embedding model or the reranker reads a chunk, a memory entry, a task or tag, or a search result, its text is cut to 32,768 code points (`MAX_MODEL_INPUT_CODE_POINTS`), because tokenizing time grows with a text's length; both read only the first 512 tokens with any model (`MAX_INPUT_TOKENS`), so the cut changes no vector or score for ordinary text

**Schema:** the file and vector tables live in the same SQLite database as FTS5; memory entry vectors are described under [Memory](#memory):

- `file_content` + `file_content_fts`: each indexed file's search row (its first 100 KiB of text) and its FTS5 index, name-only rows included
- `file_content_deep_fts`: each file's text from 100 KiB to 4 MiB, in parts
- `note_chunks`: chunk text, position index and content hash per note
- `note_vectors` (vec0, sqlite-vec's table type): Float32 embeddings keyed by chunk ID, `EMBEDDING_DIMENSIONS` wide (384 by default)
- `file_content_chunks`: chunk text, position index and content hash per non-markdown file (canvas, PDF, text, SVG, HTML; scripts are never embedded)
- `file_content_vectors` (vec0): Float32 embeddings keyed by chunk ID, as wide as `note_vectors`
- `task_tag_texts` + `task_tag_texts_fts`: each distinct task description and tag, with its Float32 embedding in an ordinary column, and its FTS5 index
- `search_settings`: the embedding settings the stored vectors were made with

**New-directory rescan:** chokidar can lose a file created in a directory it has just discovered ([chokidar#1471](https://github.com/paulmillr/chokidar/issues/1471)), and the server's atomic write into a freshly created folder hits that window, leaving the note invisible to search until an unrelated event touches it. The watcher therefore rescans every new directory once, 4 s later (twice the 2 s write-stability threshold, so in-flight writes settle first), indexes what chokidar missed and registers it so later events fire (`rescanNewDirectory` in `file-watcher.ts`).

**Indexing pipeline (startup + incremental):**

```mermaid
flowchart TD
    VF[Vault Files] --> CMP[updateFromVault\ncompare times and sizes]
    CMP --> |gone| RSR[Remove stored rows]
    CMP --> |new or changed| RD[Read and write rows\nFTS5 + metadata + links]
    RD --> P3[Embed Notes and Files\nchunk → hash → embed → store]
    RD --> BTP[Body-Tag Pass\nparse in worker → write changed tags]
    RD --> PG[After HTTP Listen]
    PG --> RRP[Re-read Pass\nrest of large text files, then\nevery unchanged file, one at a time]
    RRP --> P3
    RRP --> BTP
    PG --> PX[Shared PDF Text Child\nsequential bounded extraction]
    PX --> PP[Publish Every PDF's First Read]
    PP --> PLP[Read Later Pages\nlong PDFs in turn → deep parts]

    FW[File Watcher\nchokidar] --> |.md add/change| BT[Parse Body Tags\nworker thread]
    BT --> UP[upsertNote]
    UP --> FTS[Update FTS5]
    UP --> LK[Update Links]
    UP --> RN[Re-resolve links\nnaming a new file]
    UP --> EM[embedAndStoreChunks]
    EM --> CH{Content\nhash match?}
    CH --> |unchanged| SK[Skip]
    CH --> |changed| EMB[Embed chunk\nbge-small q8]
    EMB --> VEC[Store in\nnote_vectors]

    FW --> |non-.md add/change| UNA[upsertNonMdFile]
    UNA --> RN
    FW --> |canvas or non-PDF\ncontent-indexed file add/change| UFC[upsertFileContent]
    FW --> |add/change of a PDF, or of a file\nindexed by name only| UFN[upsertFileNameOnly\nclear chunks + vectors]
    UFN --> FFTS
    UFN --> |PDF| PG
    PP --> FFTS
    PP --> EFC
    UFC --> FFTS[Update file_content_fts\nand its deep parts]
    UFC --> EFC[embedAndStoreFileChunks]
    EFC --> FCH{Content\nhash match?}
    FCH --> |unchanged| FSK[Skip]
    FCH --> |changed| FEMB[Embed chunk]
    FEMB --> FVEC[Store in\nfile_content_vectors]

    FW --> |.md delete| RM[removeNote]
    RM --> D1[Delete FTS + links]
    RM --> D2[Delete chunks + vectors]
    RM --> RR[Re-resolve links\nto the deleted file]

    FW --> |non-.md delete| RMN[removeNonMdFile]
    RMN --> RR
    FW --> |canvas delete, or any\nnon-.md delete with\nfile tools on| RMF[removeFileContent]
    RMF --> FD1[Delete FTS + links]
    RMF --> FD2[Delete file chunks + vectors]

    style VF fill:#f9f,stroke:#333
    style FW fill:#f9f,stroke:#333
    style CH fill:#ffd,stroke:#333
    style FCH fill:#ffd,stroke:#333
    style SK fill:#dfd,stroke:#333
    style FSK fill:#dfd,stroke:#333
```

### Module decomposition

| Module                                                   | Responsibility                                                                                                                                                                                                                                                        |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search-index.ts`                                        | `createSearchIndex` factory: schema, migrations, index writes (`upsertNote`, `removeNote`, `updateFromVault`, `upsertFileContent`, `upsertFileNameOnly`, `removeFileContent`), embedder and reranker wiring; binds the queries through a `SearchQueryContext` closure |
| `search-row-text.ts`                                     | A file's text for search: which reader supplies it, how much the search row keeps and the parts of the rest, for startup and the file watcher alike                                                                                                                   |
| `vault-comparison.ts`                                    | Lists the vault and compares it with stored paths, times and sizes; selects new, changed and memory files to read before listening                                                                                                                                    |
| `pdf-later-pages.ts`                                     | The pages a long PDF's first read left out: reads them and stores their text as deep parts, for startup and the file watcher alike                                                                                                                                    |
| `search-queries.ts`                                      | The read queries for keyword search, tags, properties, links, orphans and vault stats, the `SearchQueryContext` type, and the shared note-filter SQL (`buildNoteFilterSql`)                                                                                           |
| `hybrid-search.ts`                                       | `hybridSearch`: embeds the query, gets the candidates from `retrieveSearchCandidates`, reranks them and logs the search                                                                                                                                               |
| `search-retrieval.ts`                                    | `retrieveSearchCandidates`: every database read of one hybrid search (the four retrieval legs, RRF fusion, the reranker's texts), with the FTS-only fallback                                                                                                          |
| `search-statements.ts`                                   | The statements and SQL functions a hybrid search reads with, for the index's own connection and the search worker's                                                                                                                                                   |
| `search-retrieval-host.ts`, `search-retrieval-worker.ts` | The search worker thread, which runs `retrieveSearchCandidates` on a read-only connection, one search at a time                                                                                                                                                       |
| `memory-recall.ts`                                       | `memoryRecall`: the lexical and vector legs over memory entries, RRF fusion, the cross-encoder window and relevance floor, and the fallbacks                                                                                                                          |
| `task-queries.ts`, `tag-queries.ts`                      | `listTasks` and `searchTasks`, with the task filters and sort keys; `searchTags`, the topic search over tags                                                                                                                                                          |
| `task-tag-texts.ts`                                      | The stored text of each task and tag, with its keyword row and vector: the tables, their upkeep, the background embedding, and the ranking both topic searches use                                                                                                    |
| `vector-table-compaction.ts`                             | Moves vectors out of the emptiest blocks of a vector table, so the slots of deleted vectors do not pile up                                                                                                                                                            |
| `search-helpers.ts`                                      | Pure row mappers and tag comparison                                                                                                                                                                                                                                   |
| `fts-query.ts`                                           | FTS5 query sanitization                                                                                                                                                                                                                                               |
| `large-text-snippet.ts`                                  | The snippet of a text too large for FTS5's `snippet()`                                                                                                                                                                                                                |
| `rrf.ts`, `reranker.ts`                                  | `computeRrfScores`; the cross-encoder and the position-aware blend                                                                                                                                                                                                    |
| `chunker.ts`, `embedder.ts`, `search-models.ts`          | Chunking; the lazy-loading embedding model; building the models the config turns on                                                                                                                                                                                   |
| `model-loader.ts`                                        | Loading each search model once, on first use, with the 512-token input limit and the 5 s query wait both share                                                                                                                                                        |
| `file-watcher.ts`                                        | The chokidar watcher, startup holding and the new-directory rescan                                                                                                                                                                                                    |
| `body-tag-parser.ts`, `body-tag-worker.ts`               | The body-tag worker thread, one note at a time under its time limit                                                                                                                                                                                                   |

## Infrastructure

The reference deployment: API Gateway terminates TLS and authenticates at the
edge, fronting a Lightsail instance that runs the `:remote` container — all
provisioned via SST (`sst.config.ts` is the full IaC). The subsections cover
the reference deployment's edge (the Lambda authorizer, Optional hardening,
Durability), the server's own auth and the owner's dashboard, which run in every
deployment, the `:remote` image's container startup, and the app-level
[data integrity](#data-integrity) guarantees. The
[Component Diagram](#component-diagram) shows how the pieces connect.

### Auth: OAuth 2.1 + defense in depth

The server accepts two authentication methods, each validated by Express in every deployment and again by the Lambda authorizer in the reference deployment:

| Method                                | Used by                                                  | Token format                | Lifetime                                   |
| ------------------------------------- | -------------------------------------------------------- | --------------------------- | ------------------------------------------ |
| OAuth 2.1 (Authorization Code + PKCE) | Claude Desktop, Claude Code, claude.ai, any OAuth client | JWT (HS256)                 | 6h access, 60-day sliding refresh (SQLite) |
| Static bearer token                   | MCP Inspector, curl                                      | Raw string (MCP_AUTH_TOKEN) | No expiry                                  |

**Layer 1 — API Gateway Lambda authorizer** (`src/functions/authorizer.ts`):
Attached to protected routes only. OAuth discovery paths (`/.well-known/*`,
`/authorize`, `/token`, `/register`, `/revoke`, `/oauth/*`, `/healthz`) are
separate unauthenticated routes in `sst.config.ts` (required by the
OAuth/MCP spec) and never invoke the Lambda. Two more are open because they
check a credential of their own:

- `PUT /upload` checks an upload link's one-time code (see [Files](#files)).
- `/dashboard` and everything below it check the owner's password or session (see
  [Owner dashboard](#owner-dashboard)).

For protected requests, the authorizer:

- accepts the static `MCP_AUTH_TOKEN` through `safeEqual`
- checks the signature, issuer, and audience of JWTs bound to this deployment
  (see **JWT payload** below)
- forwards a correctly bound expired JWT to Express for the **401** refresh challenge
- denies every other token with a **403**

The authorizer reads `MCP_AUTH_TOKEN` from an encrypted SSM parameter when it
starts, and keeps it in memory. Its own settings hold only the parameter's name
and version, because AWS prints a function's settings whenever it lists
functions. A new token is a new version, which makes AWS start the function
afresh.

The Authorization header is the route's identity source, so a
tokenless request gets an automatic **401** from API Gateway without invoking
the Lambda — this lets MCP clients enter the OAuth connect flow on their first
unauthenticated probe. A Lambda deny is a fixed, uncustomizable **403** on HTTP
APIs, which MCP clients treat as a broken server rather than a sign-in prompt.

**Layer 2 — Express middleware** (MCP SDK's `requireBearerAuth`, applied to the
`/mcp` routes in `mcp-core/mcp-routes.ts`):
The OAuth provider's `verifyAccessToken()` accepts both static tokens and
JWTs. It independently verifies JWT signature and binding, then enforces expiry
and revocation. An expired token stops here with **401** and
`WWW-Authenticate`. No MCP handler runs. Ahead of `requireBearerAuth`, the
same routes refuse two kinds of request:

- one whose `Origin` header is not `PUBLIC_URL`'s origin, with **403**, as
  the Streamable HTTP spec requires; MCP clients send no `Origin`, so only
  browser pages are refused
- any request that carries a token, from a client IP whose refused tokens and
  unfinished requests this minute reach 30, answered **429** until the minute
  ends, valid tokens included; this limiter runs only while `MCP_AUTH_TOKEN`
  is under 32 characters, so a generated token leaves it off

Both layers verify JWTs with the same HMAC key (`MCP_AUTH_TOKEN`) and compare
the static token with `safeEqual` from `src/auth.ts`.

**Why both layers:** Lightsail port 8000 is open to the internet by default.
If the API Gateway authorizer is misconfigured, or someone hits the public IP
directly, Express still rejects. `/healthz` bypasses auth for docker-compose
healthchecks.

**OAuth flow:**

A client introduces itself in one of two ways:

- **With a metadata document.** Its `client_id` is the `https` address of a
  JSON document its maker publishes, a
  [Client ID Metadata Document](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-03).
  Nothing is registered, and the client has no secret.
- **By dynamic registration.** The server issues a per-client secret and
  declares `client_secret_post` as the client's token-endpoint authentication
  method. Clients persist that secret and include it in the request body for
  token exchange, refresh, and revocation.

S256 PKCE protects the authorization-code exchange for both. The redirect that
carries the code names the server in its `iss` parameter
([RFC 9207](https://www.rfc-editor.org/rfc/rfc9207)), so a client that signs in
to several servers can check which one sent the code before redeeming it.

```mermaid
sequenceDiagram
    participant C as MCP Client
    participant AG as API Gateway
    participant L as Lambda Authorizer
    participant E as Express (MCP server)
    participant DB as SQLite (oauth.db)

    Note over C,E: First-time OAuth Authorization
    C->>AG: POST /mcp (no token — initial probe)
    AG-->>C: 401 Unauthorized (identity source missing — Lambda not invoked)
    Note over C: 401 → client enters OAuth flow<br/>(both the RFC 9728 path-suffixed URL<br/>…/oauth-protected-resource/mcp and the<br/>root discovery location are served)
    C->>AG: GET /.well-known/oauth-protected-resource
    Note over AG: Open route — no authorizer
    AG->>E: Forward
    E-->>C: {authorization_servers: [...]}

    Note over C,E: Every client call below also traverses AG<br/>(open routes — no authorizer) — AG hop omitted for brevity
    C->>E: GET /.well-known/oauth-authorization-server
    E-->>C: {authorization_endpoint, token_endpoint, registration_endpoint, ...}

    alt Client has a metadata document
        C->>E: GET /authorize (opens browser, code_challenge, client_id = the document's address)
        E->>E: Download and check the document
    else Client registers
        C->>E: POST /register (dynamic client registration)
        E->>DB: Store client credentials
        E-->>C: {client_id, client_secret}
        C->>E: GET /authorize (opens browser, code_challenge)
    end
    E-->>C: Consent page HTML
    Note over C: User enters MCP_AUTH_TOKEN<br/>or their member secret
    C->>E: POST /oauth/decide (token + approve)
    E-->>C: 302 redirect with auth code and iss

    C->>E: POST /token (code + code_verifier + client_id,<br/>+ client_secret when registered)
    E->>DB: Store the sign-in and its refresh token
    E-->>C: {access_token: JWT, refresh_token}

    Note over C,E: Subsequent MCP Requests (dual-validated)
    C->>AG: POST /mcp (Bearer JWT)
    AG->>L: Authorize request
    L->>L: Verify JWT signature (HMAC), issuer and audience
    L-->>AG: isAuthorized: true
    AG->>E: Forward
    E->>E: requireBearerAuth (verify JWT again)
    E-->>C: MCP response

    Note over C,E: Silent Token Refresh (6h cycle)
    C->>E: POST /token (refresh_token + client_id,<br/>+ client_secret when registered)
    E->>DB: Consume old, store new refresh token
    E-->>C: {access_token: new JWT, refresh_token: new}
```

**Clients with a metadata document:**

- **The download** (`oauth/utils/fetch-public-json.ts`) happens only at
  `/authorize`, where a stranger can name any address. It connects only to
  public addresses it has checked, follows no redirect, and stops at 5 KB or
  5 seconds.
- **`CIMD_ENABLED`** decides how a new sign-in starts: with `false`, the discovery
  document no longer offers this way, and clients register. `/token` never reads
  it, so the server accepts a sign-in already made, with a document or by
  registration, whether it is `true` or `false`.

**JWT payload:** `{ sub: signInId, scope: "vault", iat: <unix>, exp: <unix>, iss, aud }`
Signed with HMAC-SHA256 using `MCP_AUTH_TOKEN` as the key. Both the Lambda
authorizer and Express independently verify the signature and binding claims.
Express also enforces expiry and revocation. No shared state is needed for the
cryptographic or binding checks. The binding claims
([RFC 8707](https://www.rfc-editor.org/rfc/rfc8707)):

- `iss` — the normalized `PUBLIC_URL` (a bare origin gains a trailing slash),
  the same string as `issuer` in the OAuth metadata and `iss` on the redirect
  that carries the code.
- `aud` — the MCP endpoint's canonical URI: the origin of `PUBLIC_URL` plus
  `/mcp`. `PUBLIC_URL` must be a bare origin; path prefixes are rejected when
  the MCP server starts.
- Each verifier checks both claims against its own copy of `PUBLIC_URL` — the
  Lambda reads its function environment, Express the instance `.env` — so a
  token minted for another `PUBLIC_URL` is rejected even when the two
  deployments share a secret.
- A client's `resource` parameter, when sent, must name one of the two
  identifiers the server's discovery documents advertise — the MCP endpoint
  or the server URL itself — compared in canonical form, so a trailing slash
  is fine. A mismatch is answered with `invalid_target` before any code or
  refresh token is consumed; clients that send no `resource` are accepted.

`vault` is the only scope the server advertises. Every new sign-in is granted
it at authorization time, whatever scope the client requests, so the access
token and every refresh carry the same authority as the static token.

**Registrations and sign-ins** are rows of the `clients` table in SQLite
(`/data/oauth.db`), so active clients don't re-authenticate after a deploy:

- **A registration** holds a client's ID, secret and redirect addresses.
- **A sign-in** is one approval of one client. Its random ID is the access
  token's `sub`. Several people or computers can use the same `client_id`, so
  this row is what lets one sign-in end while the others stay connected. It also
  keeps the client's name and the time of the approval, which the dashboard
  shows.

**Tokens and codes:**

- **Refresh tokens** — in the same database, stored under an HMAC of the token
  keyed by `MCP_AUTH_TOKEN`, so a copied `oauth.db` holds no token a client
  could present. Each works once, and only for the client that made its
  sign-in. A refresh may narrow the scope but never widen it.
- **Access tokens** — JWTs, checked against the revoked tokens and the ended
  sign-ins.
- **Auth codes** — held in memory for 10 minutes and redeemable only by the
  client they were issued to. Only an approved consent creates one, so they
  cannot pile up from unauthenticated requests, and no sweep runs.
- **Consent requests** — held in memory for up to 10 minutes while the page waits
  for the owner. Starting one needs no sign-in, so the server limits them, as
  [SECURITY.md → OAuth consent requests](./SECURITY.md#oauth-consent-requests)
  lists.

**The list of signed-in apps** (`oauth/sign-ins-section.ts`) is a section of
the [owner's dashboard](#owner-dashboard). It lists the sign-ins, ends the ones the
owner picks, and makes a member secret.

- **The list is read from the refresh tokens,** because a sign-in's row stays after
  it ends. Each refresh token saved under an `MCP_AUTH_TOKEN` of 32 characters or
  more stores a fingerprint of that value. The list leaves out tokens with an
  earlier value's fingerprint, because they can never renew.
- **Its steps for changing a setting fit the install.** Render and Railway set
  variables of their own, and the compose files and the CLI set `INSTALL_METHOD`.

**Ending a sign-in** happens when its client signs out or asks for a wider scope,
the owner ends it, a used refresh token is replayed, or the member who approved it
is removed:

- Its refresh tokens are deleted, and a cutoff stored under its ID rejects every
  access token issued for it.
- At `/revoke`, a client can end only its own sign-ins. A refresh token ends the
  whole sign-in, even a used one, because someone else may have used it first. An
  access token is revoked by itself.
- Revoked tokens and cutoffs are deleted once they are older than an access
  token can live, at boot and before each new one.

**Refresh token expiry:** 60-day sliding (inactivity) window — each successful
use rotates the token and restarts the window, so an active client never
re-authenticates and a dormant one does ([Key Decisions](#key-decisions)).
Expired rows are removed two ways:

- a row past its expiry is deleted when its token is presented;
- every remaining expired row is purged each time a new refresh token is
  issued, so rows left by dormant clients or by an `MCP_AUTH_TOKEN`
  rotation never accumulate.

**Rate limiting:** every limit is kept per client IP, an IPv6 client keyed by its
/56:

- **The OAuth endpoints** (`/token`, `/register`, `/authorize`, `/revoke`,
  `/oauth/decide`) each allow 5 requests a minute.
- **The setup page** has a limiter of its own, also 5 a minute.
- **The dashboard** counts wrong passwords and forms without a session, 5 a
  minute over all its addresses. The limit refuses neither a signed-in browser's
  other forms nor the right password, unless that is an `MCP_AUTH_TOKEN` under 32
  characters.

A page on another site sends its requests from the address of the person who
has it open, so it gets only a share of that person's limit:

- `/token`, `/register`, `/authorize` and `/revoke` let such requests take 2 of
  the 5. A limiter of their own counts them, so the ones it refuses use up none
  of the person's limit.
- `/oauth/decide` and the dashboard refuse posts from such a page, because
  only the server's own pages post there.
- `http/utils/is-other-site-request.ts` tells such a page's requests from the
  person's own by the headers browsers add. [SECURITY.md → OAuth rate
  limits](./SECURITY.md#oauth-rate-limits) says when such a page can still block
  a sign-in.

Three settings, read in this order, supply the client IP:

- `TRUST_CDN_CLIENT_IP_HEADER`: the `CDN-Client-IP` header, which a rule on
  the CDN writes over any copy a client sent. It exists because a gateway
  that requires the CDN's client certificate writes `Forwarded` with no
  `for=` element, and a Cloudflare Tunnel behind it rewrites
  `X-Forwarded-For` and `CF-Connecting-IP` with the gateway's address.
- `TRUST_FORWARDED_HOPS`: the trailing `for=` elements of the
  [RFC 7239](https://www.rfc-editor.org/rfc/rfc7239) `Forwarded` header that
  trusted proxies wrote. Behind API Gateway, which sends no
  `X-Forwarded-For`, it is the only standard header that can carry the
  client.
- `TRUST_PROXY_HOPS`: the `X-Forwarded-For` hops Express `trust proxy`
  counts for `req.ip`, the socket peer at `0`.

None of them stops a forged client IP unless direct access to the server is
blocked. While the gateway admits clients without the CDN's certificate, it
removes `CDN-Client-IP` from every request it forwards
(`scripts/gateway-domain.ts`), so a `TRUST_CDN_CLIENT_IP_HEADER=true` set
too early reads nothing a client wrote. The **Client-IP trust with
ORIGIN_URL** callout under
[Port 8000 Hardening in `DEPLOY.md`](./DEPLOY.md#port-8000-hardening-optional)
gives each topology's values.

Each limiter keys on `ipKeyGenerator` of the client IP that
`createClientIpResolver` (`http/client-ip.ts`) resolves, in place of
express-rate-limit's default key generator, so the library's proxy-header
checks, which live in that default, do not fire behind the reverse proxy;
its other validators still run. A tripped OAuth limiter emits an
`oauth_rate_limited` warn log with the client IP, the endpoint path and the
limit that was reached before returning the 429.

**Authorization errors:** an error never redirects to the address the client
gave, because anyone can register or publish one:

- **A request with a missing or wrong parameter** gets a 400 from `/authorize`
  itself, as a page when a browser asks and as JSON otherwise.
- **A denied consent** gets a page. The denial needs no token, so a link to
  `/authorize` and a click on Deny would otherwise send a visitor to any address.
- **An unusable metadata document** gets a page that names its host. The reason
  goes only to the log (`oauth_authorize_rejected`), because it could reveal the
  server's network.

**Registrations that never signed in:** an MCP client without a metadata
document registers itself through `/register` on first connect, and some
register more than once per connect, so the client store would grow with rows
no client ever uses. A registration that never signed in is deleted once it is
older than an hour
(`NEVER_SIGNED_IN_CLIENT_MAX_AGE_S`), at boot and before each new registration
is stored:

- The age cuts off only a late sign-in, because consent follows registration
  within minutes, and a consent request and an authorization code each live
  ten minutes
- A client that has signed in is never swept, even after its sign-ins have
  ended or its last refresh token expires, because it cannot recover from
  a sweep on its own — it keeps presenting its `client_id`, and `/authorize`
  answers an unknown one in the browser, where the client never sees the
  error, with a page that tells the user how to clear the sign-in saved in
  the client app
- Signing a client in requires entering `MCP_AUTH_TOKEN` or a
  member secret on the consent page, so only people holding one of them add
  rows that stay
- The per-IP `/register` rate limit bounds how fast rows that never sign in
  can appear, the sweep bounds how long they stay, and a request body cap of
  8 KB (`REGISTRATION_BODY_LIMIT_BYTES`) plus a stored-size cap of 9 KB
  (`MAX_STORED_CLIENT_BYTES`, answered with `invalid_client_metadata`; the
  extra 1 KB covers the credentials the server adds) bound what each costs
  to parse and store
- The sweep reads only the rows past their age (a partial index over the
  never-signed-in rows), so rows still inside it add nothing to the cost of
  a later registration

**Rotating `MCP_AUTH_TOKEN`**
([procedure in `DEPLOY.md`](./DEPLOY.md#rotating-mcp_auth_token)) ends every
OAuth session:

- existing access JWTs, signed with the old key, fail verification
  immediately (without a rotation they live for 6 hours);
- every stored refresh token becomes unreachable, because rows are keyed
  under the old token;
- the Lambda authorizer answers each client's old token with a **403**,
  which clients don't treat as a sign-in prompt, so each client goes back
  through the consent page once you reconnect it.

**Member secrets (`MEMBER_SECRETS`)** approve the consent page only;
`MCP_AUTH_TOKEN` keeps every other role, so the Lambda authorizer never sees
a member secret.

- **Recording:** redeeming a code a member approved stores their name and an
  HMAC of the secret with the sign-in.
- **Revoking:** at boot, every sign-in whose approval matches no entry ends.
- **Using the name:** the JWT carries no name. The server looks it up when a
  session starts, or on each request without one, and logs it as `approvedBy`.
  `AUTHOR_PROPERTY` defaults to it on a new note.

### Owner dashboard

The pages for the server's owner are sections of one dashboard at `/dashboard`
(`src/vault-mcp/dashboard/`), so one sign-in opens all of them. The list of
signed-in apps is its one section, and `SIGN_INS_PAGE_ENABLED=false` turns it off.
With every section off, no address of the dashboard answers.

| Part                                            | What it does                                                                                                                                                 |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A section (`dashboard-section.ts` has the type) | Says what stands below its own address, and answers only a signed-in owner. It lives in the folder of its subject, and `server.ts` hands it to the dashboard |
| `dashboard-addresses.ts`                        | Which addresses answer, and which section stands at each                                                                                                     |
| `dashboard-routes.ts`                           | Checks a request, then passes it to its section                                                                                                              |
| `dashboard-sign-in.ts`                          | Compares the password, which is `DASHBOARD_PASSWORD`, or `MCP_AUTH_TOKEN` while that is unset, and signs browsers in and out                                 |
| `dashboard-sessions.ts`                         | Starts, finds and ends sessions, which are rows of `oauth.db`, so a browser stays signed in over a restart                                                   |
| `session-transport.ts`                          | How the browser keeps its session and sends it back                                                                                                          |
| `dashboard-pages.ts`, `pages/`                  | The header around every section, and the pages for signing in and out                                                                                        |

A session's row holds an HMAC of its ID, under a key made from `MCP_AUTH_TOKEN` and
`DASHBOARD_PASSWORD`. A copy of the database signs nobody in, and a new value of either
setting ends every session.

`PUBLIC_URL` decides how the browser keeps the ID ([Key Decisions](#key-decisions) says
why there are two ways). On `https` it is in a cookie, which the browser sends by
itself:

```mermaid
sequenceDiagram
    participant B as Browser
    participant D as Dashboard
    participant DB as SQLite (oauth.db)

    B->>D: GET /dashboard/sign-ins
    D-->>B: Sign-in page
    B->>D: POST /dashboard/sign-ins (password)
    D->>DB: Store the session
    D-->>B: 303 to the same address, with the ID in a cookie
    B->>D: GET /dashboard/sign-ins (cookie)
    D->>DB: Find the session
    D-->>B: Signed-in apps
```

On `http://localhost` it is in the browser's storage for that port, and the pages'
script sends it in a header:

```mermaid
sequenceDiagram
    participant B as Browser tab
    participant S as Page's script
    participant D as Dashboard
    participant DB as SQLite (oauth.db)

    B->>D: GET /dashboard/sign-ins
    D-->>B: Sign-in page, with the script
    S->>D: POST /dashboard/sign-ins (password)
    D->>DB: Store the session
    D-->>S: 204, with the ID in X-Dashboard-Session
    S->>S: Keep the ID in the browser's storage
    S->>D: GET /dashboard/sign-ins (X-Dashboard-Session)
    D->>DB: Find the session
    D-->>S: Signed-in apps
    S->>B: Write the whole page into the tab

    Note over B,D: A later visit starts at the first step too. The script finds<br/>the stored ID and asks again with it, without a password.
```

**`/oauth/sign-ins`,** the deprecated address of the signed-in apps
([VERSIONING.md](./VERSIONING.md#how-a-covered-part-is-retired)), answers by itself
and not with a redirect. In the reference deployment, an update of the image alone
leaves the gateway closed for `/dashboard`, and the owner must still be able to sign
out the apps on a lost device.

[SECURITY.md → Dashboard](./SECURITY.md#dashboard) says what the sign-in protects and
what it doesn't.

### Optional hardening + customization

`sst.config.ts` takes three optional groups of settings, each walked through in `DEPLOY.md`:

- **Close port 8000** ([Port 8000 hardening](./DEPLOY.md#port-8000-hardening-optional)): `ORIGIN_URL` routes API Gateway through a tunnel or reverse proxy that terminates on the instance, and `MCP_PORT_CIDRS=none` closes the port on the Lightsail firewall, so no bearer token crosses a network in plaintext. `BIND_ADDRESS=127.0.0.1` also closes the port on interfaces that firewall does not filter, and `ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED` locks the tunnel host to the gateway.
- **Restrict SSH** ([SSH hardening](./DEPLOY.md#ssh-hardening-with-tailscale-optional)): `SSH_CIDRS=none` blocks public SSH, and the instance is reached over a Tailscale mesh, whose traffic bypasses the public-IP firewall.
- **Custom domain** ([Custom domain](./DEPLOY.md#custom-domain-optional)): `CUSTOM_DOMAIN` + `CUSTOM_DOMAIN_CERT_ARN` serve the gateway on your own hostname. The execute-api URL stays active beside it until `DISABLE_EXECUTE_API_ENDPOINT=true` closes it, and the ACM certificate and DNS records are managed outside SST. With a CDN in front, `CUSTOM_DOMAIN_TRUSTSTORE_URI` makes the domain refuse clients without the CDN's client certificate (mutual TLS), so the CDN is the only way in.

### Container startup

Inside the `:remote` container, s6-rc runs an init chain of oneshots, then
starts two supervised longruns in dependency order (service definitions live
in `rootfs/etc/s6-overlay/`). Background reading:
[s6-overlay](https://github.com/just-containers/s6-overlay) (the
container-init distribution this image uses — env knobs, service format),
built on skarnet's [s6 supervision suite](https://skarnet.org/software/s6/overview.html)
with [s6-rc](https://skarnet.org/software/s6-rc/) providing the
dependency-ordered service database.

```mermaid
graph LR
    A["init chain<br/>derive-env → setup-user (PUID/PGID) →<br/>check-auth → login →<br/>setup-vault → first sync"] --> B["svc-obsidian-sync<br/>(UID 1000)<br/>Obsidian Sync → /vault"]
    B --> C["svc-vault-mcp<br/>(UID 1000)<br/>MCP server :8000"]
    B -.->|shared volume| D[("/vault<br/>source of truth")]
    C -.->|shared volume| D
    C -.->|index, OAuth, versions, models| E[("/data<br/>index.db + oauth.db +<br/>history.db + models/")]
    B -.->|sync state| F[("config volume<br/>/home/obsidian/.config")]
```

1. **Init chain** — `init-derive-env` (publishes the boot-time defaults of
   [Single-volume layout](#single-volume-layout) and
   [`PUBLIC_URL` derivation](#public_url-derivation) to every later stage via
   `/run/s6/container_environment/`) → `init-setup-user` (adjusts the
   `obsidian` user to PUID/PGID and takes ownership of the vault, config and
   index directories) → `init-check-auth` (finds the Sync token, or switches
   the boot to [setup mode](#setup-mode)) → `init-obsidian-login`
   (`ob login`, with retries) → `init-setup-vault` → `init-first-sync`
   (one-shot `ob sync` run to _completion_, with retries; its guards are
   listed below). Any fatal init failure stops the container
   (`S6_BEHAVIOUR_IF_STAGE2_FAILS=2`) — the restart policy owns retry.

   `init-setup-vault` runs three steps, so the client syncs only
   `VAULT_NAME`'s vault, in the requested mode:

   1. Before anything is written, it stops the boot when `VAULT_NAME` is missing,
      when the volume holds a Sync setup file the Sync client would silently
      ignore, or when the volume's Sync setup is for a different vault than
      `VAULT_NAME` (`check-sync-vault`), so two vaults are never merged
      through Obsidian Sync.
   2. `ob sync-setup` with `--device-name`, then a check that the setup the
      client would use is `VAULT_NAME`'s; a failure of either stops the boot.
   3. The sync-config settings: `SYNC_MODE`, which stops the boot when it
      fails to apply, and the optional settings, whose failures only warn.

2. **`svc-obsidian-sync`** — continuous Obsidian Sync
   (`ob sync --continuous`) in the configured `SYNC_MODE`. Stores sync state in the config volume at
   `/home/obsidian/.config`, which persists across restarts so sync stays
   incremental.
3. **`svc-vault-mcp`** — MCP server. Drops to the same `obsidian` user, so
   both processes read/write the shared `/vault` volume. On startup it
   bootstraps the memory templates ([Memory](#memory)), then starts the file
   watcher and builds the index in the order **Startup order** under
   [Indexing](#indexing) gives.

`svc-vault-mcp` declares `svc-obsidian-sync` in its `dependencies.d`, so the
MCP server starts only after the full init chain has finished and the sync
process has spawned. The dependency and the first-sync oneshot have distinct jobs:

- **The longrun dependency gates startup order only.** It does not wait for
  sync health, and a later sync crash restarts just that service, not the
  MCP server.
- **`init-first-sync` keeps the first sync from deleting or overwriting
  files.** The script's header comment explains each step and failure
  branch. Its steps, in order:
  1. **Deletion-storm guard** (before sync runs): the container refuses to
     start when the Sync client's own record of the files this device holds
     lists files but the vault has no content, which means the vault volume
     was wiped, detached or replaced. Two-way sync would download the vault
     again through the missing-file queue, but the owner should see an empty
     volume before anything syncs, so the guard stops every mode. A record
     that cannot be read also stops the container; no record means a fresh
     device, which downloads without deleting.
  2. **Pull-only edit guard** (once, before the attempts, in `pull-only`
     only): the script drops each queued download that would only bring back
     the version a local edit replaced. Every boot re-applies the file-type
     filter, which queues downloaded files again, and such a download would
     overwrite an edit that Sync has no copy of. The server is read-only in
     this mode, so the edit was made under two-way sync and had not uploaded
     when `SYNC_MODE` changed, or it was made on the volume by hand.
  3. **Missing-file queue** (before each attempt, and once after the last):
     the script queues for download every file the Sync client knows is in
     the vault but this server does not hold, so the first sync does not
     delete it on every device. A file deleted through Vault Cortex whose
     deletion had not uploaded when the container restarted looks the same to
     this step, so it downloads again. The step protects:
     - a file a filter kept out, so widening `SYNC_FILE_TYPES`,
       `SYNC_EXCLUDED_FOLDERS` or `SYNC_CONFIGS` cannot delete it;
     - under two-way sync, a file this server had synced that is gone from
       the vault folder, such as after a restore that left some files out.
  4. **Failure policy:** the first sync runs to completion before any
     service starts. When it fails, the container stops if files are still
     queued for download under two-way sync, because continuous sync would
     delete them everywhere, or if the memory bootstrap could still write
     templates over real files (two-way sync, memory enabled, memory folder
     absent); otherwise it warns and continues while continuous sync
     retries. Under two-way sync, either the real `About Me/` files are on
     disk when the bootstrap check runs, or the container refuses to start.

#### Setup mode

With no Sync token in `OBSIDIAN_AUTH_TOKEN` or in the Sync client's token
file on the config volume, the two places `init-check-auth` looks, the boot
enters setup mode — the owner signs in to Obsidian from the browser instead of
running `get-sync-token` on their own computer. The boot also enters setup
mode when `init-obsidian-login` keeps failing to log in with the token from
that file, as the **When login keeps failing** paragraph below describes.

```mermaid
flowchart TD
    A["init-check-auth"] -->|token found| B["normal boot:<br/>login → setup-vault →<br/>first sync → MCP server"]
    A -->|no token| C["setup mode"]
    B -->|login with the file's token<br/>keeps failing| C
    C --> D["/setup sign-in page<br/>on :8000"]
    D -->|owner signs in| E["token written<br/>to volume"]
    E --> F["container exits 1"]
    F -->|restart policy| A
```

Setup mode is the smallest server that can take a sign-in, because the page
must be up seconds after a platform deploy, not after a vault download. Each
piece of the boot has one job in it:

- **`init-check-auth`** publishes `SETUP_MODE=1`, so the later init steps
  skip, `svc-obsidian-sync` holds its slot without running the Sync client,
  and `svc-vault-mcp` runs `setup-server.ts` instead of `server.ts`.
- **`setup-server.ts`** serves `/setup` and `/healthz` only, with no index,
  watcher or OAuth, and points every other request at `/setup`.
- **The sign-in** (`setup-routes.ts`) checks `MCP_AUTH_TOKEN` before
  anything else, so only the owner can sign the server in to an Obsidian
  account, then makes the same account API request `ob login` makes.
- **`vault-preflight.ts`** checks `VAULT_NAME` and `VAULT_PASSWORD` against
  the account before the token is written, so the owner fixes a wrong value
  from the page rather than from a crash-looping container's log. A check
  that cannot reach Obsidian does not block the sign-in.
- **`sync-token-store.ts`** writes the token where the Sync client reads
  it, and the setup server exits.
- **`svc-vault-mcp/finish`** halts the container, so the restart policy
  runs a normal boot with the token on the volume. The exit code is 1,
  because Railway's default policy treats 0 as finished and leaves the
  container down.
- **The last page** (`setup-page.ts`) waits in the browser through the
  restart. It asks `/healthz` until the full server answers, and offers the
  sign-in again when the server comes back in setup mode.

**When login keeps failing.** `init-obsidian-login` tries `ob login` five
times over about 75 seconds, so a short Obsidian outage does not fail the
boot. The Sync client exits the same way for an outage and for a rejected
token, so the script retries both. After the fifth failure:

- **Token from `OBSIDIAN_AUTH_TOKEN`** — the script stops the container,
  because a sign-in on `/setup` writes only the token file, which the env
  var overrides.
- **Token from the file** — the script keeps the file and publishes
  `SETUP_MODE=1` and `SETUP_REASON=login-failed`, and the sign-in page
  tells the owner that the server could not log in with the saved token.
  The owner signs in again, which overwrites the file, or restarts the
  container to retry the kept token.

The full server answers `/setup` with a static "already set up" page. When a
reload of the last page sends the sign-in form again, the server redirects the
browser to `/setup`.
Switching accounts requires setting `OBSIDIAN_AUTH_TOKEN`, which always
wins over the file.

#### Single-volume layout

Hosted container platforms (Railway, Render)
allow one persistent volume per service, while the image's default
layout spans three mounts. Setting `STORAGE_ROOT=<dir>` makes
`init-derive-env` place everything under that one directory:

- `$STORAGE_ROOT/vault` → `VAULT_PATH`
- `$STORAGE_ROOT/data/index.db` → `INDEX_DB_PATH` (OAuth state, earlier versions of notes and the search models live beside it)
- `$STORAGE_ROOT/data/logs` → `LOG_DIR`, where the server writes its daily log files
- `$STORAGE_ROOT/config` → `XDG_CONFIG_HOME` (the
  [XDG Base Directory](https://specifications.freedesktop.org/basedir-spec/latest/)
  variable for per-user config, `~/.config` when unset), where obsidian-headless
  keeps its Sync login, device registration and sync state — the state the
  init chain's guards read

`init-derive-env` refuses a `STORAGE_ROOT` or `VAULT_PATH` holding `*`, `?`
or `[`, because the deletion-storm guard's `find -path` patterns would read
them as wildcards. Derivation never overrides a variable that is already set
to a non-empty value. `LOG_DIR=none` turns log files off; the sentinel exists because every
deployment surface that defaults `LOG_DIR` on substitutes its default for an
empty value, so "empty" cannot mean "off". Without `STORAGE_ROOT`, the layout
is the three-mount one, and Compose and plain `docker run` deployments are
unaffected.

#### `PUBLIC_URL` derivation

Hosted platforms assign a service's public
address only at creation, so a template deploy cannot ask the user to type it
up front. When `PUBLIC_URL` is unset, `init-derive-env` checks these
platform variables in order and builds `PUBLIC_URL` from the first one that
is set:

- `RENDER_EXTERNAL_URL` — used as-is (Render supplies the full `https://` URL)
- `RAILWAY_PUBLIC_DOMAIN` → `https://$RAILWAY_PUBLIC_DOMAIN`

When none is present, `PUBLIC_URL` stays unset and the server's
required-variable error fires as usual.

#### Hosted platform templates

Two templates run the `:remote` image in
single-volume mode on container hosting platforms. Each sets
`STORAGE_ROOT=/persist`, `PORT=8000`, `DEVICE_NAME=vault-cortex`, and the
platform's `TRUST_PROXY_HOPS`, and leaves `PUBLIC_URL` to the derivation
above. `DEVICE_NAME` is fixed because the platform's container hostname is
random, so the Sync device name cannot fall back to it.

- `render.yaml` (repo root — Render reads Blueprints only from there) backs
  the "Deploy to Render" button; guide in `deploy/render/`
- the Railway template lives in Railway's Template Composer; its definition
  is recorded in `CONTRIBUTING.md` → Railway template

A platform qualifies only if it starts the image's entrypoint as PID 1, which
s6-overlay v3 requires, and both platforms above do.
[CONTRIBUTING.md → Adding a hosting platform](./CONTRIBUTING.md#adding-a-hosting-platform)
gives the check.

#### Local image

The local target (`:latest`) has no s6, no init chain and no sync; tini runs
the MCP server as PID 1's only child.

The image creates `/vault` for the server's user, because Docker gives a new,
empty volume the owner of the image's folder at that path. Notes written to that
folder outside a mount would be lost with the container, so the server guards
it:

- **Nothing mounted at or below it:** the server refuses to start.
- **Only folders below it mounted:** the rest may hold only the folders on the
  way to them, which become read-only.
- **Anything else in that rest,** such as a file, a symlink or a `LOG_DIR`: the
  server refuses to start.
- **A server running as root** with only folders below mounted: refused,
  because root writes through read-only modes.

### Docker runtime hardening

[SECURITY.md → Container hardening](./SECURITY.md#container-hardening) owns
the list of the runtime image's measures and what each prevents. This
document adds what belongs to the build and the host:

- The `Dockerfile`'s header comment carries the build-time reasons (why
  trixie, why Debian over Alpine, why the bindings run during the build).
- The deployment Compose files, both guides' `docker run` commands, the CLI's
  containers and the `docker run` arguments in `server.json` rotate the
  container log (`max-size: 10m`, `max-file: 3`) to prevent disk exhaustion.
- The proxy-trust settings that give the rate limiters a client IP behind a
  proxy are covered under **Rate limiting** in
  [Auth](#auth-oauth-21--defense-in-depth).

### Durability

Four layers protect the Lightsail VM, each against a different failure class:

- app-level Pulumi `protect: true`
- resource-level Pulumi `protect: true`
- resource-level `retainOnDelete: true`
- Lightsail's daily auto-snapshot (`addOn`, 7-day rolling retention)

Only the snapshot covers AWS-side events (hardware
failure, AZ outage) and in-VM mistakes (fat-finger `rm -rf`, container
compromise); the IaC seatbelts cover only Pulumi-driven replacement and
`sst remove`. The layer table, restore procedures, the intentional-replace
flow (unprotect → deploy → re-protect, e.g. for a bundle upgrade), SST state
reconciliation, and auth implications post-restore live in
[`RECOVERY.md`](./RECOVERY.md).

### Data integrity

The vault is source of truth — every write path is built to prevent
corruption, not just errors. These patterns complement the authentication,
Docker hardening, and durability seatbelts above.

#### File I/O safety

- **Atomic writes** (`atomicWriteFile` in `vault-filesystem.ts`):
  write-to-temp-then-rename. The target is never truncated — the
  Obsidian Sync process sees either old content or new content, never a
  0-byte or partial write. The temp file is `.<UUID>.tmp` beside the target:
  - dot-prefixed, so Obsidian Sync and the file watcher skip it;
  - 41 bytes whatever the target's name, so a note named near the
    filesystem's per-name limit still saves;
  - in the target's folder, so the rename (or the hard link of an
    exclusive create, below) stays atomic;
  - created with the target's permission bits, so an edit keeps a private
    file private and a script executable (the process umask still applies).

  A failed save removes its temp file, and an exclusive create removes it
  after every call, because after a link it is a second name for the new file.

- **Exclusive atomic creates** (`vault-filesystem.ts`, and `mover.ts` for a
  moved file): uses `link()` for POSIX no-clobber semantics — fails
  atomically with `EEXIST` if the target already exists, closing the TOCTOU
  race on a move's destination and on a new note or file (`vault_write_note`,
  `vault_write_file`). Without hard links (`WINDOWS_MODE`, or a disk such as
  FAT or exFAT that refuses `link()`), it reserves the target with a `'wx'`
  create, then renames the staged temp file over that empty placeholder, so
  only a newly created file can be seen empty, for an instant.
- **Graceful shutdown** (`server.ts`): the SIGTERM handler drains in-flight
  requests with a 10-second force-exit fallback, so a write is never
  interrupted mid-rename.
- **Per-file mutex** (`utils/file-write-lock.ts`): three modes sharing one
  lock map. `withFileLock` (serializing) queues writes behind the
  previous write on the same path — used by memory-store where
  append/delete must read inside the lock. `withExclusiveFileLock`
  (fail-fast) rejects immediately if a write is in progress — used by
  patch/replace/write where callers work from stale state.
  `withExclusiveMultiFileLock` (all-or-nothing fail-fast) acquires all
  locks in one synchronous tick — used by the mover, which must lock the
  source, destination, and every backlink source for the whole
  read-plan-write span, and by the tag rename, which locks the notes it
  changes while it writes them. The trash move and the cleanup in
  `trash-sweeper.ts` share one serializing key for the whole `.trash/`
  domain.
- **Properties-block guard** (`frontmatter.ts`,
  `properties-block-edits.ts`): a write leaves the text of every property it
  does not change, refuses a block it cannot merge into, and refuses body
  text that would become a block the server cannot keep, so no write silently
  drops a block's properties.
  [Vault read/write](#vault-readwrite) gives the full rules and the
  repair path.
- **Code-block guard** (`memory-store.ts`, `task-mutations.ts`,
  `vault-patcher.ts`): the memory and task tools refuse an entry or task that
  would land inside an unclosed fenced code block, because no tool reads it
  there. A `vault_patch_note` append there can be the rest of a code sample,
  so it is saved, and the reply says that part of it is read as code.
- **Section-end guard** (`vault-patcher.ts`): `vault_patch_note` refuses an
  edit that would stop a heading below it, or the `%% %%` comment that ends
  the note, from being read as one, so the sections below the edit stay
  readable and editable.
- **Trash handling** (`moveToTrash` in `vault-filesystem.ts`,
  `trash-sweeper.ts`): what a delete does depends on whether the server
  runs Obsidian Sync:
  - **Without Obsidian Sync:** the delete follows Obsidian's trash setting,
    read from `.obsidian/app.json` on every delete. Under `system` (the
    default) or `local`, the note or file moves into `.trash/` and never
    overwrites an existing trash copy. A settings file that exists but
    cannot be read or parsed refuses the delete, because the user may have
    chosen to keep trashed files.
  - **With Obsidian Sync** (the `:remote` image): the delete skips
    `.trash/`, which never syncs back, and reaches every device once it has
    uploaded; [version history](#version-history) and Sync's own are the
    recovery paths. A delete that
    has not uploaded can return at the next start (the **Missing-file
    queue** under [Container startup](#container-startup)).
  - **Retention sweep:** once a day the server deletes the files it trashed
    under `system` more than `TRASH_RETENTION_DAYS` ago. It deletes a file
    only while it is still the unchanged one the server trashed, so a file
    Obsidian later trashed under the same name is left alone.
- **Verify-then-preflight-then-commit move** (`mover.ts`): three rules
  keep a move from losing content or links:
  - **The backlink set is settled first.** Under the lock, a move scans
    notes and Canvas files for links to rewrite that the search index missed,
    because the index can lag a recent write and leaves out links inside
    Templater expressions, which a move still rewrites. New linking files join the
    lock set and the scan repeats; a set that keeps growing aborts the move
    with nothing written. An unreadable file, or a Canvas whose JSON does
    not parse, is skipped with a warning, and aborts the move only when the
    index lists it as a backlink or as holding a link the move would
    redirect.
  - **Nothing is written until everything is computed.** The move reads
    every affected file and computes every rewrite first, so a failed read
    mutates no file.
  - **The source goes last.** The destination is written first by exclusive
    create and the source deleted last, so a failure at any step leaves both
    copies rather than losing content. A rename that changes only letter case
    is the exception (see **Names that differ only in letter case**).
- **Plan-then-write tag rename** (`tag-renamer.ts`): a tag rename can change
  hundreds of notes in one call, and three rules keep it from losing an edit or
  ending half-done without saying so:
  - **Nothing is written until every note's new text is worked out.** A note
    that can't be read or edited safely stops the rename, and the error names
    it.
  - **Each note is read again just before it is saved,** so an edit saved since
    the plan is kept and gets the rename too.
  - **A failed write leaves the tag renamed in the other notes.** The error
    names the notes that still have the old tag and says how to finish.
- **Names that differ only in letter case** (`vault-filesystem.ts`,
  `letter-case-renamer.ts`): a Mac or a Windows PC holds `Spec.md` and `spec.md`
  as one file. When a synced vault has both, even for an instant, Obsidian Sync
  can delete the note on every device or replace its text.
  - **The server refuses to create a second spelling** of a note, file or
    folder.
  - **A case-only rename takes the old name away first.** The note or file waits
    in a folder in `.vault-cortex-tmp/` until Sync has noticed, and gets its old
    name back when Sync does not. Sync skips that folder. Other moves are refused
    meanwhile, because they would miss the links in a waiting note.
    - **The `:remote` image** reads the Sync client's own list of files.
    - **The `:latest` image** can only wait 5 seconds. An Obsidian app that
      takes longer to notice can still delete the note or file on every device;
      [version history](#version-history) and Sync's own are then the recovery
      paths.
- **Characters in a new name** (`obsidian-markdown/name-characters.ts`): each
  tool that can add a note, file or folder checks the names it adds.
  - **A colon or a control character is refused.** Obsidian refuses a colon in
    a name on every platform, and not every device can store a control
    character.
  - **Other characters are allowed,** as in Obsidian on macOS and Linux. The
    tool's result says when a new name has one of these limits:
    - Windows and Android can't store `* ? " < > |` in a name.
    - Links to a name holding one of `# ^ [ ] |` may not work.
  - **A name the vault has or had is never checked:**
    - a move or rename may keep a colon or a control character that the path
      it leaves already holds;
    - a restore may give a deleted note or file its old name again, whatever
      characters it holds.
- **Content-hash gating** (`search-index.ts`): each chunk's SHA-256 is
  saved in the same transaction as its vector, so a crash can never mark a
  chunk as embedded while its vector is missing — the gating
  [Indexing](#indexing) describes is a correctness guarantee, not just a
  performance one.
- **Symlink safety** (`filterValidSymlinks` in
  `utils/filter-valid-symlinks.ts`): broken symlinks and symlinks to
  non-file targets or the server's own folders are filtered from directory
  listings before indexing or tool output. Those folders are its runtime,
  data and Obsidian Sync configuration folders
  ([SECURITY.md → Symlink safety](./SECURITY.md#symlink-safety)).

#### Path traversal + boundary enforcement

- **`resolveSafePath()`** (`vault-filesystem.ts`): `resolve()` +
  prefix check. Every vault-relative path a caller sends passes through it
  before any filesystem access, except `vault_read_file`'s (see
  `resolveStoredPath()`).
  - It first reads each `\` as `/`, as Obsidian does, so every tool that
    opens a file names the same file for one path, and the checks see
    `a\.obsidian\x` as hidden and `\etc\x` as absolute.
  - It throws on absolute paths (`/vault/Note.md` — vault paths are always
    vault-relative, and an absolute spelling would tie behavior to the
    deployment's mount point), on traversal (`../../etc/passwd`), on a NUL
    character (Node's file calls would reject it with a bare `TypeError`),
    and on hidden paths — any segment whose first visible character is a
    dot (`.obsidian/x`, `.trash/y.md`), checked on the resolved relative
    path so `a/../.obsidian/x` is caught while `notes/./plan.md` passes.
  - The hidden-path predicate (`hasHiddenPathSegment` in
    `obsidian-markdown/vault-paths.ts`) is shared with the listing filter,
    file watcher, and startup indexing, so one definition of "hidden" holds in
    every layer, as `assertPathHasExtension` does for extensions.
  - The internal `.obsidian/` config readers (`daily-notes.ts`,
    `task-format-config.ts`, `template-config.ts`, `trash-config.ts`) read
    fixed paths the server composes itself, never a caller's path, so they
    call `readFile` directly without this guard.
- **`resolveStoredPath()`** (`vault-filesystem.ts`): the same checks with
  `\` kept as a character, for names read from the vault: listing stats,
  backlink scans and sources, a move's source in its listed spelling, folder
  pruning, and `readAsset`, which serves
  PDF indexing and `vault_read_file` once `asset-operations.ts` has read the
  caller's `\` as `/`. PDF indexing calls `readAsset` directly, which
  runs none of the stored-entry checks below, so the PDF child itself refuses
  a link to the server's own folders before it reads.
  - Linux stores `\` inside a name, so converting a stray name such as
    `a\..\..\x.png` would fail a whole listing page or a move with a
    traversal error.
  - A caller cannot name such a file, because its `\` reads as a
    separator; the file stays listed and searchable.
- **Stored-entry checks** (`readStoredPath()` and `readVisibleStoredPath()`
  in `stored-path.ts`): the checks above read a path's spelling, and some
  filesystems open one entry under several spellings, so every data-layer
  function that opens a caller's path also judges the entry the path opens,
  before its first read or write (inside the write lock for writes).
  - A link to one of the server's own folders is refused. The hidden-name and
    protected-folder checks compare `lstat` identities, so they judge any
    other link as the link itself.
  - A segment that does not exist yet keeps its requested spelling, and the
    operation creates it or refuses it with its own error.
  - It costs one folder listing per existing segment. The listed names are
    compared by device and inode only for a spelling the folder does not list.
  - The file tools also refuse a stored name that is a note.
    `vault_write_file`'s checks of the stored name's kind are step 3 of its
    list under [Files](#files).
- **`resolveVaultRelativePath()`** (`vault-filesystem.ts`): the
  canonical vault-relative form of a note path — normalize, resolve
  through `resolveSafePath()`, then take the path relative to the vault
  root. Prefix guards run on this form, so an aliased spelling (`\`
  separators, or `X/../About Me/Principles.md`) cannot evade protection.
- **Path length** (`utils/assert-path-within-max-length.ts`): a path over
  4,095 bytes, Linux's limit on any filesystem, is refused as sent, before
  normalizing, resolving or case-folding can spend time on it, even when
  its `..` segments would shorten it. The refusal mirrors the filesystem's
  `ENAMETOOLONG` and its remedy. It runs in `resolveVaultRelativePath()`,
  `resolveSafePath()`, `resolveStoredPath()`, PDF text reads, and memory
  updates and deletes; memory reads take no lock and skip it.
- **`vaultFolderName`** (Zod schema in `config.ts`): config-time
  validation of the folder settings, before they reach any file operation.
  - It reads `\` as `/`, then rejects absolute paths (`\etc` among them),
    traversal (`..`) and blank names.
  - It stores each folder in the spelling the protected-path check
    compares: `./`, `//` and `/./` collapse, and no-break spaces become
    plain spaces, as Obsidian names folders. These spelling rules live in
    `obsidian-markdown/vault-paths.ts`.
- **Memory file name rejection** (`memory-store.ts`): `memoryFilePath()`
  builds paths via `join`, bypassing `resolveSafePath`'s hidden-path guard,
  and rejects three kinds of name:
  - one holding `/` or `\`, so `../../outside` cannot escape the memory
    directory
  - a hidden one; a name whose stored name is hidden gets the same refusal
    (see Stored-entry checks)
  - one ending in `.md` in any letter case, which the tools add themselves
- **Protected paths** (`isProtectedPath()`, shared by delete and move)
  block deleting or moving a note or file in the configured folders, and
  moving one into them:
  - The folders are `PROTECTED_PATHS`, or by default `MEMORY_DIR` plus the
    daily notes folder (`DAILY_NOTES_FOLDER`, then
    `.obsidian/daily-notes.json`, then `Daily Notes`). A vault-root or blank
    daily folder setting adds none. Setting `PROTECTED_PATHS` replaces the
    default set entirely, so `daily-notes.json` is not read and its refusal
    cannot fire.
  - The canonical vault-relative path is compared against folder settings
    that are canonical as well (`vaultFolderName` for the environment
    settings, `normalizePathSetting` in `vault-paths.ts` for
    `daily-notes.json`), so a folder configured as `./About Me` protects
    `About Me`. Both sides are folded the same way first:
    - letter case, so a case-variant path on a case-insensitive filesystem
      is refused too;
    - no-break spaces, which read as plain spaces;
    - whitespace at either end of each name, which is ignored.
  - Inside their locks, delete and move also run
    `isInsideProtectedFolderEntry()`, so a spelling the fold keeps apart is
    refused too. It runs the name check on the stored path's names, and
    compares each existing folder on the stored path with each existing
    protected folder by `lstat` identity. Settings at the vault root or
    above are skipped, as in the name check.

#### SQL + search safety

- **Parameterized statements**: search text, paths and metadata values use bound
  parameters, so no user input reaches SQL syntax. Interpolated clauses are fixed
  SQL written in the code, and the one interpolated number (the snippet size)
  passes through `Number()`.
- **`sanitizeFtsQuery()`** (`fts-query.ts`): strips FTS5 metacharacters
  (`*^():`), the uppercase reserved words (`AND`/`OR`/`NOT`), and
  compound-joiner punctuation so user input can never produce FTS5 syntax
  errors or operator injection.
- **`escapeLikeWildcards()`** (`search-helpers.ts`): escapes `\`, `%`,
  `_` in LIKE clause values so folder and tag names are matched
  literally.

#### Prompt boundary safety

- **`wrapWithDataMarkers()`** (`prompt-helpers.ts`): vault content
  embedded in prompts is wrapped in `<vault-content>` XML tags with
  source-identifying attributes. LLMs treat the wrapper as a
  data/instruction boundary.
- **`escapeVaultContentClosingTag()`** (`prompt-helpers.ts`): any
  `</vault-content>` in vault content is HTML-entity-escaped, preventing
  tag-breakout injection from notes a synced collaborator could control.

#### Error boundary + info-leak prevention

- **`safeHandler()`** (built per server by `createSafeHandlers` in
  `tool-helpers.ts`): wraps every MCP tool handler with try/catch. Errors
  return a structured `isError` response with the error's name and message,
  plus one remedy sentence for a raw filesystem or search-index error
  (`coded-error-remedy.ts`, keyed on the error's code and syscall) or
  how to fix a refusal from the properties-block or section-end guard — no
  stack traces. A buggy tool never crashes the server. The prompts' fallback
  messages carry the same remedy sentence.
- **Library errors**: an image sharp cannot decode, a password-protected
  PDF, a damaged PDF, and a PDF reader that fails to start (pdf.js or the
  canvas library failing to load, whose error quotes install paths) each
  return the server's own message, with the library's error kept as the
  cause.
- **Vault-relative error paths**: `describeErrorRelativeTo`
  (`src/utils/describe-error.ts`) rewrites the paths in a Node error's
  message (a filesystem failure or an invalid path argument) relative to
  the vault root, for `safeHandler()` and the prompts' fallback messages.
  Errors the server throws itself keep their text, since they can quote the
  caller's input.
- **In-lock existence checks**: `deleteCanonicalPath` (behind `deleteNote` and
  `deleteAsset`) and `moveNoteOrFile` (behind `moveNote` and `moveFile`)
  check existence inside the lock, so a missing note or file returns the
  "not found" error the tools document instead of Node's ENOENT text.
- **Request bodies** (`mcp-core/mcp-routes.ts`,
  `http/middleware/error-handler.ts`): `POST /mcp` parses JSON up to 5 MB only
  after the token check, so a request without a valid token is refused before
  its body is read, and checks the token again once the body has arrived, so a
  token revoked during a slow upload runs nothing. A malformed or oversized
  body gets its 4xx and a one-line warning; other failures answer 500 and log
  their stack.

#### Memory layer safety

- **First-sync gate** (`:remote` image): the init chain runs the first
  Obsidian Sync to completion before the server starts, so the memory
  bootstrap can never race an incoming sync — see
  [Container startup](#container-startup).
- **Shrink guard** (`guardAgainstShrink` in `memory-store.ts`): refuses
  an update/delete that would remove >50% of a file's bytes —
  defense-in-depth against bugs that would silently erase most of a
  memory file. Files at or under 1250 bytes are exempt (a threshold just
  above the largest empty template, so a file with no real entries is
  never guarded).
- **Idempotency guard**: if the exact bullet already exists in the target
  section, `updateMemory` no-ops — prevents duplicate entries from MCP
  client retries after gateway timeouts.
- **Near-duplicate section guard** (`findNearMissSection` in
  `obsidian-markdown/memory-sections.ts`): `updateMemory` refuses to create
  a section whose name differs from an existing H2 heading only by an
  HTML-entity slip, a typo within a length-scaled edit budget, or spacing
  ("section not created"), so entries do not split across near-identical
  headings. Names that differ only in their digits ("2025" vs "2026") count
  as different.
- **Line-break rejection**: entry text, date, and section name all reject
  `\r` and `\n` — a multiline entry would corrupt the dated-bullet format
  and evade the duplicate guard.
- **Ambiguity guard on delete**: `deleteMemory` refuses to delete when
  more than one line matches — forces the caller to disambiguate rather
  than silently deleting the wrong entry.
- **One-entry guard on delete** (`assertHoldsNoOtherEntryOrSection` in
  `memory-store.ts`): `deleteMemory` refuses to delete an entry whose code
  block or `%%` comment holds a line that reads as another entry or section,
  because one call deletes one entry.

## Cost

**Local-only** is free — Docker on your machine, vault bind-mounted. No VPS, no Sync subscription.

**Remote** adds a VPS (the reference deployment uses Lightsail) and [Obsidian Sync](https://obsidian.md/sync) ($4 USD/mo); the [remote guide's Prerequisites](./deploy/remote/README.md#prerequisites) size the instance. The keyword-only footprint (`EMBEDDING_ENABLED=false`) is under 200 MiB without a running PDF child; the first PDF or image request, for a read or for indexing, starts a child with [separate allocation limits](#files).

| Component          | Cost                                               |
| ------------------ | -------------------------------------------------- |
| Lightsail instance | $12/mo (1 vCPU / 2 GiB) or $24/mo (2 vCPU / 4 GiB) |
| Auto-snapshots     | ~$0.50–1.50/mo (used disk × $0.05/GB-month)        |
| API Gateway        | <$1/mo                                             |
| Obsidian Sync      | $4 USD/mo                                          |
| **Total**          | **~$17–30/mo**                                     |

Any VPS with comparable specs works — the table above prices the Lightsail reference deployment.

## Key Decisions

| Decision                                       | Rationale                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lightsail over ECS                             | $12–24 vs ~$50+. Single-user server.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| API Gateway over Caddy                         | Free HTTPS URL without a custom domain, SST native, and per-route auth (OAuth endpoints, the dashboard, `/healthz` and `PUT /upload` pass through, a Lambda authorizer validates every other route). Tradeoff: the gateway closes a client's keep-alive connection after 10 idle minutes, so a client's first call after a long idle can fail with `Connection closed` before it reconnects.                                                                                                                                                                                                                                                                                                                                                                                                 |
| Obsidian Sync over git-based sync              | Bidirectional real-time sync to all devices, automatic conflict resolution, no manual push/pull. Tradeoff: dependency on Obsidian's proprietary cloud service.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Single image over a separate sync container    | The two processes have shared fate through `/vault` — the MCP server without sync serves a stale vault; sync without the server serves nothing — so a single supervised container is the semantically honest packaging, not a convenience bundle. One image also means one repo, one CI, one version, and no Compose requirement for users (`docker run`/Podman/nerdctl all work).                                                                                                                                                                                                                                                                                                                                                                                                           |
| OAuth 2.1 + static token                       | OAuth 2.1 (PKCE) for browser-capable clients — automatic token refresh, no `MCP_AUTH_TOKEN` in client config after consent. Static bearer token for CLI tools and scripts where a browser flow isn't practical. Both pass through independent Lambda and Express checks using the same HMAC key.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Own OAuth endpoints over the MCP SDK's         | The SDK freezes its authorization server in v2 and removes it in v3. It points servers to a dedicated identity provider instead, which every self-hoster would run beside this one container, against the [personal-scale, zero-services](#design-constraints) constraint. The SDK still supplies the bearer check on `/mcp` and the registration schema.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Metadata documents beside registration         | MCP deprecated dynamic registration in July 2026, and clients that publish a document prefer it; the ones that don't still register. Any public `https` address is accepted, because the person approving holds the vault's token and the consent page names the document's host. Documents aren't cached: a sign-in happens a few times a month, so a cache would help only during a short outage of the client's site.                                                                                                                                                                                                                                                                                                                                                                     |
| Custom JWT over JWT libraries                  | Small HS256 implementation instead of a 200KB+ library, so neither the server nor the Lambda authorizer needs a JWT dependency. Constant-time comparison prevents timing attacks. Acceptable for a single-algorithm use case.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| JWT over opaque tokens                         | Verifiable at Lambda edge without shared state. HS256 with MCP_AUTH_TOKEN.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Two ways to keep a dashboard session           | On `https` a cookie keeps the session from every script, and pages work without scripts. On `http://localhost` a cookie would reach every port of the computer, and a page of any other program there could collect it, so the browser's storage for the one port holds the ID. The storage for both would let any script in a page read an ID that works from the internet.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 60-day sliding refresh                         | Active clients never re-auth; leaked tokens bounded. Standard OAuth practice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Auto-snapshot (`addOn`)                        | Native Lightsail primitive over hand-rolled cron + S3. Daily, 7-day retention, captures full boot disk including SSH-installed state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Pulumi `protect` + `retainOnDelete`            | IaC seatbelt over `replaceOnChanges` gymnastics. Intentional replaces require explicit unprotect — the friction is the feature.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Debian slim over Alpine                        | `onnxruntime-node` (bundled by `@huggingface/transformers` for local embeddings) requires glibc. Alpine uses musl — no musl build exists. Hard architectural constraint, not a preference.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| SQLite FTS5                                    | The [personal-scale, zero-services](#design-constraints) constraint applied to search — embedded in-process, no search service to run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| sqlite-vec over pgvector/Pinecone              | Vectors live alongside FTS5 in the same SQLite database — loaded as an extension into the same connection (`sqliteVec.load(db)`), not a separate datastore or service. No network hop, no second process, no API key. Keeps vector search inside the [personal-scale, zero-services](#design-constraints) constraint.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| chokidar                                       | Node-native, same process as SQLite. Embedding hook for vector index updates.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Streamable HTTP                                | The transport of both MCP protocols this server speaks. SSE is deprecated.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Two MCP protocols side by side                 | Clients move at their own pace: some use 2026-07-28 as soon as a server offers it, and others still speak only the 2025 protocol. Both run on the MCP SDK's own implementation and share one set of tools, prompts and guards. Sessions stay for 2025 clients, so nothing changes for them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 405 on `GET /mcp` (no standalone stream)       | The server never sends server-initiated messages, so the optional GET-opened SSE stream would only ever sit idle until an upstream proxy timeout kills it — surfacing as gateway 5xx noise in monitoring. The Streamable HTTP spec explicitly allows servers that don't offer the stream to reject the GET with 405 (`Allow: POST, DELETE`). Clients fall back cleanly; POST responses still stream per request.                                                                                                                                                                                                                                                                                                                                                                             |
| GHCR over ECR                                  | GITHUB_TOKEN auth, no AWS IAM for images.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Express 5 over Fastify/Hono                    | Ecosystem maturity, middleware compatibility. Express 5's native async error handling eliminated wrapper boilerplate. MCP SDK reference implementation uses Express.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Atomic writes + per-file mutex                 | MCP handlers are concurrent — two tools could write the same file. Write-to-tmp-then-rename prevents partial writes, `link()` no-clobber closes the TOCTOU race on moves and on new notes and files, and a per-file mutex prevents conflicting operations — fail-fast for intent-based writes, serializing for read-inside-lock writes, all-or-nothing multi-file locking for moves and tag renames. (→ [Data Integrity](#data-integrity))                                                                                                                                                                                                                                                                                                                                                   |
| Version differences over whole copies or Git   | On a real vault, a month of tool edits replaced over 3 GB of note text, mostly by small edits to a few large notes. Whole compressed copies would take about 1 GB for that month and push other notes' versions out of any reasonable limit; one whole copy per note and day, with differences to it, takes about 140 MB. Git would need its program in the image and a rewritten history to expire anything.                                                                                                                                                                                                                                                                                                                                                                                |
| Own versions over Sync's history and backups   | Obsidian Sync's [version history](https://help.obsidian.md/Sync/Version+history) keeps earlier text note by note, with no record of which agent or call made a change. [File recovery](https://help.obsidian.md/Plugins/File+recovery) keeps snapshots of what Obsidian saw on one device, so a change from outside Obsidian usually leaves only the new text there. A backup tool such as restic takes snapshots on a schedule, so text that an agent replaces between two runs is never captured. An agent can list and put back only what the server itself keeps.                                                                                                                                                                                                                        |
| Refusing a change over losing its earlier text | When the data disk is full, going ahead would drop the only copy of the text without the user knowing. The error says what to free, and nothing is lost in the meantime.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Hybrid search over LightRAG                    | FTS-only misses natural-language queries whose words differ from the vault's: on a real vault, 6 of 20 such queries returned nothing with keywords alone and 3 more only tangential results, and those nine are the vocabulary-mismatch evaluation the rows below score. Vector-only loses precision on exact terms and technical jargon — hybrid keeps both strengths. LightRAG requires a ≥32B LLM for entity extraction (far too heavy for a VPS), and the vault's wikilinks already encode a hand-authored knowledge graph. [qmd](https://github.com/tobi/qmd) demonstrated the lightweight pattern — FTS5 + sqlite-vec + RRF in a single SQLite file — and vault-cortex applies it with far lighter ONNX models; opt-out via `EMBEDDING_ENABLED=false` with graceful FTS-only fallback. |
| RRF fusion (k=60)                              | Merges FTS keyword and vector similarity ranked lists by rank position, not score — BM25 scores and cosine distances are on incomparable scales, so any score-based combination would need normalization. Small top-rank bonuses reward results that either system placed highly. Validated at 8/9 on the vocabulary-mismatch evaluation, at the cost of a query embedding and a vector search (times in [Hybrid Search](#hybrid-search)). Inspired by [qmd](https://github.com/tobi/qmd).                                                                                                                                                                                                                                                                                                   |
| Position-aware blending over full reranker     | RRF alone bridged vocabulary gaps but missed intent-heavy queries; a pure reranker sort fixed those but over-prioritized topical relevance, demoting structurally correct results — both scored 8/9. Blending the two scores with position-dependent weights (top retrieval hits protected, lower ranks reranker-led — weights and times in [Hybrid Search](#hybrid-search)) was the only approach that scored 9/9 with 0 regressions, at the cost of running the reranker over every candidate. Opt-out via `RERANK_MODE=none`.                                                                                                                                                                                                                                                             |
