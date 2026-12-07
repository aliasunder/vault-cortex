# Architecture

Vault Cortex is a remote MCP server that exposes an Obsidian vault over HTTPS
via the Model Context Protocol. Any MCP client — Claude Desktop, Claude Code,
Cursor, OpenCode — can read, write, and search your vault from anywhere.

## Contents

- [Why This Exists](#why-this-exists)
- [Capabilities](#capabilities)
- [Design Constraints](#design-constraints)
- [Component Diagram](#component-diagram)
- [Data Flow](#data-flow)
- [MCP Tools](#mcp-tools) — [Properties](#property-discovery--daily-notes) · [Memory](#memory) · [Files](#files) · [Tasks](#tasks)
- [MCP Prompts](#mcp-prompts)
- [Hybrid Search](#hybrid-search)
- [Infrastructure](#infrastructure) — [Auth](#auth-oauth-21--defense-in-depth) · [Container Startup](#container-startup) · [Data Integrity](#data-integrity)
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

Most of this document is deployment-independent. The
[Component Diagram](#component-diagram), [Infrastructure](#infrastructure), and
[Cost](#cost) sections describe the **reference deployment** — the AWS setup
this repo's own IaC provisions (Lightsail + API Gateway via SST, walkthrough in
[`DEPLOY.md`](./DEPLOY.md)) — but Vault Cortex runs anywhere Docker does.

## Capabilities

The MCP surface is **tools + prompts** — model-driven tools plus user-initiated prompt workflows (see [MCP Prompts](#mcp-prompts)). Behind it, capabilities fall into three groups with different availability semantics:

- **Base surface — always on:** vault CRUD (read/write, heading-targeted patching, note moving with link rewriting), FTS5 keyword search, property discovery, daily notes, task queries and mutations, and the link graph.
- **Toggleable feature groups:** the About Me/ memory layer for AI personalization (`MEMORY_ENABLED`) and non-markdown file reading, writing, deleting and moving (`FILE_TOOLS_ENABLED`) — images, canvases, PDFs, and data files, each in the form most useful to an agent, with text formats writable and any file deletable and movable. Independent opt-outs — either can be disabled without affecting anything else. A third switch cuts across the groups: `READONLY_MODE` hides every vault-writing tool while leaving all reads, search, and indexing untouched. A fourth, `DISABLED_TOOLS`, subtracts individually named tools for finer control.
- **Search enhancement ladder:** unlike the toggles above, each rung builds on the previous. Keyword search → sqlite-vec vector similarity fused via RRF (`EMBEDDING_ENABLED`; local ONNX embeddings, no external API) → cross-encoder reranking with position-aware score blending for intent-heavy queries where keywords and vectors both miss (`RERANK_MODE`). Each step is opt-out with graceful fallback to the one below.

## Design Constraints

The constraints that shaped every decision below:

- **One vault, always current** — the server operates on the same vault your Obsidian apps edit: bind-mounted locally, kept current by bidirectional Obsidian Sync remotely. Writes made over MCP appear in Obsidian and vice versa. No export step, no copy.
- **Design for the Obsidian user** — anything that mirrors an Obsidian concept (links, tags, properties, tasks, daily notes) must match what Obsidian itself does; recognizing a strict subset of Obsidian's behavior is a bug, not a limitation.
- **Personal scale, zero services** — one user's vault, not a multi-tenant platform. SQLite for the index and OAuth state and the ONNX embedding models run in-process; PDF text extraction runs in a managed child process. No external APIs, no second datastore, no per-query cost.
- **Low operational overhead** — always-on with no manual intervention; free to run locally, a modest VPS remotely; infrastructure as code.
- **Secure by default** — the client-facing endpoint uses HTTPS and requires OAuth 2.1 or a bearer token. The reference deployment checks protected requests at two independent layers. Express enforces JWT expiry and revocation.
- **Portable** — nothing depends on the author's machine: any Docker host works, and the reference AWS deployment is one option, not a requirement.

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
            WATCHER["chokidar watcher"]
            PDF_READER["PDF text child<br/>reads + deferred indexing"]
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
    MCP_SERVER -->|text read requests| PDF_READER
    WATCHER -->|index requests after listen| PDF_READER
    PDF_READER -->|bounded file read| VAULT_FS
    PDF_READER -->|text via IPC| MCP_SERVER
    CC -->|OAuth 2.1 / Bearer token| APIGW
    CD -->|OAuth 2.1| APIGW
    CU -->|OAuth 2.1 / Bearer token| APIGW
    APIGW -->|proxy| MCP_SERVER
```

## Data Flow

**Read:** MCP client → API Gateway (TLS + auth) → MCP server → filesystem or SQLite → response.

**Write:** MCP client → API Gateway → MCP server → filesystem write → the sync service detects → Obsidian Sync propagates. Watcher also updates SQLite index.

**Sync (from apps):** Obsidian app → Obsidian Sync → the sync service → `/vault/` → watcher → SQLite. Now searchable via MCP.

**Hybrid query:** MCP client → `vault_search` → FTS5 BM25 ranks (notes + file content) + sqlite-vec KNN ranks (notes + file content) → RRF fusion → cross-encoder reranking → response.

**Invariant — vault is source of truth:** Vault files are canonical. MCP content edits must write to those files, never directly to the index. The watcher and startup rebuild derive the SQLite search index from the files.

Embeddings persist across rebuilds to reuse unchanged content and can be regenerated from the vault.

### MCP sessions

Each MCP `initialize` gets its own server instance and session in `mcp-core/mcp-router.ts`. A session ends when:

- **its client sends DELETE:** the server closes it and answers 200.
- **it sits idle for 24 hours:** no request has started in that time.
- **the server holds 300 sessions and admits another:** the session whose last request started earliest closes. A request still running on it gets no response, though a write it started still completes.

A closed session's client gets `404 {"error":"session not found"}`, the same answer a restart gives, and starts a new session. A session idle for 24 hours closes at its next request or when a new session starts. No timer sweeps idle sessions, because sessions accumulate only when new ones start.

### Note-content parsers

The `obsidian-markdown/` parsers read text straight from vault files, so one crafted note must not be able to stall the server. Their work grows linearly with input size (sorting canvas nodes adds a log factor), and adversarial tests check that bound at doubling input sizes. Two exceptions remain:

- **Large canvases:** groups nest only while `content nodes × groups + groups²` stays at most 16,000,000 (2,800 groups with 2,800 nodes fit). A larger canvas renders flat, still listing every node, group label and connection.
- **Body tags:** the tag parser can still slow quadratically, so it runs in a worker with a time limit (see **Body tags column** → Worker under [Property discovery + daily notes](#property-discovery--daily-notes)).

Link targets have a length limit, because normalizing and deduplicating a longer target costs more than linear time on crafted input (`isWithinLinkTargetLimit` in `links.ts`):

- **Up to 4,095 bytes** (Linux's longest path): any target.
- **Up to 10,236 bytes:** a target whose `..` segments all come first, which covers the longest link Obsidian writes from the current file.
- **Any other target:** skipped. The index stores no link for it, so it counts in no backlinks, outgoing links or broken-link count, and a move leaves it as written. A Canvas file card follows the same rule.

## MCP Tools

Common metadata on all discovery tools (`vault_search`, `vault_search_by_tag`, `vault_search_by_folder`, `vault_recent_notes`, `vault_search_by_property`, `vault_find_orphans` — introduced in the subsections below):

- `bytes` — each result's on-disk file size, so agents can decide whether to read a note in full or use `outline`/`heading` mode before committing
- `leading_callout` — the note's top-of-file callout when present (opt-in via `include_leading_callout` on `vault_search`; automatic on the rest)

**Tool gating (registry-driven):** every tool is one entry in a declarative registry (`tool-registry.ts` — name, feature group, MCP annotations), and the served tool set is the registry filtered through one AND-chain of predicates:

1. **Group toggles** — `MEMORY_ENABLED=false` removes the memory group (reads included), `FILE_TOOLS_ENABLED=false` removes the file tools.
2. **Read-only mode** — `READONLY_MODE=true` keeps exactly the tools whose own `readOnlyHint` annotation says they don't write; write tools are never advertised to clients rather than rejected at call time. The `memory-review` prompt follows its write tool, and the memory bootstrap is skipped.
3. **Per-tool disabling** — `DISABLED_TOOLS` subtracts individually named tools. Purely subtractive: it cannot re-enable a tool an earlier predicate removed. Unknown names fail the boot (a typo that silently disabled nothing would mislead the operator).

How the served set is built and kept consistent:

- **Registration** — group modules register through a gated wrapper that skips disabled names and injects each tool's annotations from the registry, so annotations are declared once and a new gating axis is one new predicate. The wrapper also builds each tool's input with `createStrictInputObject`, so a parameter the tool doesn't declare is rejected with an error naming the accepted ones; tools with no parameters accept any key.
- **Cross-references** — references to other tools in tool descriptions and prompts are availability-keyed, so each disappears whenever its target does. A test disables each tool in turn and checks that no served tool's description or input schema still names it.
- **What gating leaves alone** — search, indexing and the file watcher ignore `READONLY_MODE` and `DISABLED_TOOLS`, because they write to the index database outside the vault, not to the vault itself.

### Vault read/write

| Tool                      | Input                                                                             | Annotation       |
| ------------------------- | --------------------------------------------------------------------------------- | ---------------- |
| `vault_read_note`         | `path, properties_only?, outline?, heading?, heading_level?, start_line?, limit?` | readOnlyHint     |
| `vault_write_note`        | `path, body, properties?, overwrite?`                                             | destructiveHint  |
| `vault_patch_note`        | `path, operation, content, heading?, heading_level?, include_children?`           | destructiveHint  |
| `vault_replace_in_note`   | `path, old_text, new_text, replace_all_occurrences?`                              | destructiveHint  |
| `vault_delete_span`       | `path, start_anchor, end_anchor?, first_match?`                                   | destructiveHint  |
| `vault_replace_span`      | `path, start_anchor, end_anchor?, content, first_match?`                          | destructiveHint  |
| `vault_insert_at_anchor`  | `path, anchor, position, content, first_match?`                                   | !destructiveHint |
| `vault_list_notes`        | `folder?, glob?`                                                                  | readOnlyHint     |
| `vault_delete_note`       | `path, prune_empty_folders?`                                                      | destructiveHint  |
| `vault_move_note`         | `old_path, new_path, prune_empty_folders?`                                        | destructiveHint  |
| `vault_update_properties` | `path, properties, replace?`                                                      | destructiveHint  |

`vault_read_note` supports four read shapes:

- The default returns the full note.
- `properties_only` returns parsed frontmatter. `heading` returns one section (`heading_level` disambiguates duplicate names).
- `outline` returns `{ bytes, modified, leading_callout?, leading_content?, headings }`. Top-level `bytes` is the whole file's on-disk size; `modified` is its filesystem modification time. Each heading's `bytes` is the exact UTF-8 byte length of the text that `heading` mode returns for that section.
- `start_line` and `limit` page a full note or heading section by line range. JSON modes do not support paging.

The edit tools differ in how they locate the lines they change — by heading, by exact text, or by a short anchor substring:

- **`vault_patch_note`** — heading-targeted, with an optional file-level mode. Four operations: `append`, `prepend`, `replace`, `insert_before`. A no-heading `prepend` whose content starts with a heading reports back when it nested pre-existing leading content inside that heading.
- **`vault_replace_in_note`** — exact-text find-and-replace in the note body.
- **`vault_delete_span`** — anchor-targeted; removes the matched span of whole lines.
- **`vault_replace_span`** — anchor-targeted; swaps the matched span for new content. Empty lines at the content's start or end join the note's empty lines on that side, and each joined run keeps the wider side's count (`collapseEmptyLineRunsAtEdits` in `lines.ts`). Content made only of line breaks touches both sides, so it joins them into one run of empty lines.
- **`vault_insert_at_anchor`** — anchor-targeted; inserts content before or after the anchor line without removing it.

The three anchor tools share one resolution rule: a short, case-sensitive substring locates a full line, ambiguity is an error, and `first_match` takes the first match instead.

`vault_list_notes` and `vault_list_files` match their glob in a worker thread with a time limit, through one helper (`filterVaultPathsByGlob`) that matches each path relative to the folder: `utils/glob-filter.ts` starts one worker per call, with at most one per CPU core (and never more than four) running at a time. A call still waiting or matching after `GLOB_MATCH_TIMEOUT_MS` (2 seconds, in `vault-operations/vault-filesystem.ts`) returns a timeout error, and a worker still matching is stopped. Up to four calls per worker wait for a running worker to finish, and a call beyond them returns a timeout error at once, saying too many glob calls are waiting.

`vault_update_properties` merges properties — sets new keys, overwrites matching keys, deletes keys set to `null` — and keeps the body, adding only a missing final newline. With `replace: true` it replaces the whole properties block instead, without parsing the old one, so it can repair any block a merge refuses.

Every tool handles a note's properties block by the same rules, so a write never silently drops its properties:

- **Reads** accept any block the YAML parser can read. A list or single-value block reads as no properties. Reads that return no properties (`vault_read_note`'s `outline` and `heading` modes and `vault_get_memory`) split the block off without parsing it, and `vault_list_memory_files` lists a file whose block is not valid YAML under its file name, with a warning in the server log.
- **Body edits** write the block back as written, with LF line breaks, so they accept any block: the five body-edit tools, both memory writes, and a move that changes links only in note bodies.
- **Rewrites** of the properties refuse a block they would lose: invalid YAML, a list, a single value, or a value with an explicit YAML tag. They are `vault_update_properties` merges, `vault_write_note` overwrites, the task tools (which write the note back from its parsed properties), and a move that must change a link inside the block. A move reads a block that is not valid YAML as no properties, as Obsidian does, so it rewrites that note's body links and leaves the links inside the block as they were.
- **Results** are checked unless the write keeps the block as written: a write is refused when the note would open with a block the server could not read or keep. With no properties to write, a body that starts with `---` lines becomes the properties block. This happens with a `vault_write_note` body that starts that way (when no properties are passed or kept from an overwritten note, or every key is set to `null`), an edit to a note without a properties block that removes the text above such lines (deleting a heading that sits above them), or a call that removes every property.
- **Refusals** carry the server's own message, with the line and column when the parser reports a position. The tool then adds how to fix the note:
  - For a block already in the vault, repair steps when every tool they name is served: `vault_read_note` and `vault_update_properties` with `replace: true`, plus `vault_patch_note` for a block that may hold prose to put back. Otherwise it points at Obsidian.
  - For a `vault_write_note` overwrite of such a note, which replaces the body anyway, the steps skip the prose: replace the block, then run the overwrite again. These steps need only `vault_read_note` and `vault_update_properties`; if either is not served, it points at Obsidian.
  - For a write that would open the note with a block the server could not read or keep, the ways around it: give the note a property, put text above the `---` lines, or remove them.
- **YAML comments** survive body edits. A rewrite of the properties writes the block from its parsed values, so it drops any comments, and a block holding only comments reads as no properties and is written back as none.

Unlike a read that parses the block, such as `vault_read_note` with `properties_only`, the search index accepts a block that is not valid YAML: it reads the note as its body with no properties, as Obsidian's metadata cache does. The note stays in search, tasks and the link graph, titled by its file name; the tags and links in its properties are not indexed, and a warning in the server log names the note as needing repair.

`vault_delete_note`, `vault_delete_file`, `vault_move_note` and `vault_move_file` refuse paths under protected folders as a server-side guardrail:

- **Default set:** the memory dir plus the daily notes folder, resolved on every delete and move as [Daily notes](#property-discovery--daily-notes) describes; a vault-root or blank folder setting adds no folder
- **Unreadable `daily-notes.json`:** a file that exists but cannot be read or parsed refuses the delete or move, because the folder to protect is unknown; setting `DAILY_NOTES_FOLDER` skips the file
- **Override:** `PROTECTED_PATHS` replaces the default set entirely, and `daily-notes.json` is not read

To remove a single entry from a memory file, use `vault_delete_memory`.

`vault_move_note` moves or renames a note and rewrites every link across the vault that resolves to it, mirroring Obsidian's built-in rename. `vault_move_file` does the same for a non-markdown file. Both call `vault-operations/mover.ts`: its two wrappers, `mover.moveNote` and `mover.moveFile`, share one core, `moveNoteOrFile`, that takes the kind being moved. [Files](#files) lists what differs for a file. Both rewrite links the same way:

- **Every link form:** wikilinks (including aliases, heading anchors, and embeds), markdown links, and frontmatter links, resolved with the same logic as the link-graph tools
- **Canvas files:** links in text cards are rewritten like note links. A file card that opens the moved path gets its new path. Obsidian opens a file card by its exact path, so a card that names the path any other way is left as it is. An edited Canvas is saved in Obsidian's own `.canvas` layout
- **Minimal rewrites:** a link is rewritten only when leaving it unchanged would break it, or would keep the old letter case after the file name changes. A rename that changes a file's extension keeps whether each link writes one: a link that carried the old extension gets the new one, and a link written without the extension stays without it while a spelling without one still reaches the file
- **Stored spellings:** the rewritten links always name the path the filesystem lists (see Stored-entry checks under [Path traversal + boundary enforcement](#path-traversal--boundary-enforcement)):
  - a note's case-only rename counts as one only when both spellings open one directory entry, with the same `lstat` identity and one stored pathname, so a symlink or a second hard link of the note takes the ordinary move and its destination check;
  - a source whose stored spelling differs from the one sent beyond letter case is refused, and so is an existing destination folder whose stored spelling differs in any way, letter case included
- **Markdown link spellings:** a rewritten markdown link replaces only its target, along with any spaces between the target and its heading, so its link text, heading and title stay as written. Its new destination must read back as the new path. A bare destination that cannot is written in angle brackets, and a link no spelling can carry (a name holding `#`) is left as it is
- **Guardrails:** refuses to overwrite an existing destination, and blocks moves out of or into protected folders

`vault_delete_note`, `vault_delete_file`, `vault_move_note` and `vault_move_file` support `prune_empty_folders` to clean up parent directories left empty by the operation.

### Search

| Tool                     | Input                                                                | Annotation   |
| ------------------------ | -------------------------------------------------------------------- | ------------ |
| `vault_search`           | `query, filters?, limit?, snippet_tokens?, include_leading_callout?` | readOnlyHint |
| `vault_search_by_tag`    | `tag, exact?, limit?`                                                | readOnlyHint |
| `vault_search_by_folder` | `folder, recursive?, limit?`                                         | readOnlyHint |
| `vault_list_tags`        | —                                                                    | readOnlyHint |
| `vault_recent_notes`     | `sort_by?, limit?`                                                   | readOnlyHint |

`vault_search` is the entry point to the full hybrid ranking pipeline — keyword, vector, and cross-encoder reranking — described in [Hybrid Search](#hybrid-search).

`filters` narrows results:

- `folder`, `tags`, `related`, `type`, and `properties` (arbitrary frontmatter keys)
- `created` / `modified` — date bounds `{ before, on, after }` in YYYY-MM-DD, both server-local (before/after exclusive, on exact). `created` matches the frontmatter created day and never matches notes without a parseable value for the property; `modified` matches the filesystem-mtime day

`limit`, `snippet_tokens`, and `include_leading_callout` sit beside `query`, outside `filters`: they set how many results come back and what each result carries.

`vault_search_by_tag` matches a tag in the `tags` property or written as `#tag` in the body, and every tag nested under it (`project` matches `project/a/b` but not `projects`), or the tag alone with `exact: true`. It returns the most recently modified notes first, up to `limit` (default 20).

Every tag query reads both tag columns (see **Body tags column** below): `vault_search_by_tag`, `vault_list_tags`, the shared SQL `tags` filter for keyword and vector note search in `vault_search`, and the untagged count in `vaultStats`. `vault_list_tasks`' `tag` filter keeps the Tasks plugin's own task-line grammar.

Every tag input (`tag` on `vault_search_by_tag` and `vault_list_tasks`, the `tags` filter on `vault_search`) ignores letter case and, unless `exact: true` is set on `vault_search_by_tag`, matches nested tags the same way. Both sides of a comparison are folded with `toLowerCase()`, the rule Obsidian's Tags view groups spellings by. A leading `#` on an input is dropped, and an input that is only `#` is rejected.

`vault_list_tags` counts property tags and body tags together, as Obsidian's Tags view does, and merges spellings that differ only in letter case into one entry. The entry shows the spelling with the most occurrences across both, where a repeat within one note counts again, and its count is the number of notes carrying any of the spellings in either place.

`vault_recent_notes` sorts by `sort_by` — `"created"` or `"modified"` (default `"modified"`).

### Property discovery + daily notes

| Tool                         | Input                         | Annotation   |
| ---------------------------- | ----------------------------- | ------------ |
| `vault_get_daily_note`       | `date?`                       | readOnlyHint |
| `vault_list_property_keys`   | `folder?`                     | readOnlyHint |
| `vault_list_property_values` | `key, folder?, limit?`        | readOnlyHint |
| `vault_search_by_property`   | `key, value, folder?, limit?` | readOnlyHint |

**Promoted properties:** Five frontmatter keys — `title`, `tags` (the first key so spelled in any letter case), `type`, `created`, `related` — get dedicated columns in the `notes` table for direct `WHERE`-clause filtering (no `json_extract` needed). In tool responses, these appear as top-level fields; remaining frontmatter keys are returned under `additional_properties` (via `formatNoteMetadata` in `tool-helpers.ts`).

- **Tags column:** holds the tags Obsidian's Tags view shows for the note, read by `obsidian-markdown/tags.ts` from the first key spelled `tags` in any letter case. A text value is one tag, so `tags: a, b` gives no tags, because a tag name cannot contain `,`. A list keeps its text entries. Each entry loses a leading `#` and a trailing `/`, and only names Obsidian accepts as tags are kept (no spaces, none of the punctuation Obsidian rejects such as `,`, `:` or `+`, and not digits only).
- **Body tags column:** not a property, but stored beside them. `body_tags` holds every `#tag` written in the body, one entry per occurrence, as Obsidian's Tags view shows it (one trailing `/` removed, then the tags column's name test). Results return it as `body_tags` beside `tags`, each spelling once and absent when there are none, so a caller can tell the property, which `vault_update_properties` edits, from tags written in the text.
  - **Parser:** `obsidian-markdown/body-tags.ts` walks the tree that `obsidian-remark-parser.ts` builds: [remark-parse 8.0.3](https://github.com/remarkjs/remark/tree/remark-parse%408.0.3/packages/remark-parse), the parser Obsidian's metadata cache forked, with Obsidian's syntax (tags, wikilinks, highlights, `%%` comments, math, footnotes, callouts, block IDs) added as tokenizers. So a `#` inside code, a wikilink, a link destination, a URL or math is not a tag, while one in a Markdown link's text or right after another inline token is. remark-parse is pinned to that version; CONTRIBUTING.md → "Upgrading remark-parse" re-checks the parser against Obsidian's own.
  - **Worker:** remark-parse 8, like Obsidian's parser, slows quadratically on long paragraphs full of `_`, `[` or `=`, so `search/body-tag-parser.ts` runs the parser in a worker thread, one note at a time. A note still parsing after `BODY_TAG_PARSE_TIMEOUT_MS` (2 seconds, in `search/body-tag-parser.ts`) is indexed without body tags and logged as an error; the main thread keeps answering requests while a note parses.
  - **Startup:** the rebuild writes each note with the body tags stored before it ran, and the server starts answering without waiting for the parser. A background pass then parses every note again, one at a time, so a note the watcher parses waits behind at most one note of the pass; it writes only tags that changed, and its `body-tag pass complete` log line counts the outcomes. Until the pass reaches a note, a tag query sees the tags stored for its path before the restart; on a first index, it sees none.
  - **When the parser stops:** the pass stops when the worker cannot start, and on SIGTERM, when the server closes the parser before draining requests. Every note then keeps its stored tags. A note the watcher re-indexes keeps its stored tags too, unless the parser is still open and a fresh worker starts for that note. While the parser is open, a re-indexed note whose body holds no `#` followed by a tag-name character gets no tags: every tag starts that way, and the check needs no worker.
  - **Write order:** the background pass writes a note's tags only while the rebuild's version of that note is still current, so a watcher write or removal during its parse wins. The file watcher checks its event before and after the parse: a note read that a newer event replaced is never parsed, a delete or newer edit during a slow parse wins, and a newer event aborts a parse still waiting in the queue.
- **Other properties:** every unpromoted key lives in a JSON `properties` column — functional for any schema, but without dedicated columns. The property queries match a key as data through `json_each` over that column, never as a JSON path, so a property named `a.b` or `k[0]` is matched like any other. Array values are unpacked via `json_each`, so scalar and list properties both match.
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
- **Month and weekday names:** a format with `MMMM` or `dddd` writes and matches them in English, whatever Obsidian's app language is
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

**Query pipeline:**

1. **Retrieve** — union all lexical matches with the vector top-100, fuse by RRF.
   With `file`, lexical matches are filtered to that file, and the vector top-100
   is drawn from that file's entries only
2. **Cut** — adaptive cross-encoder relevance floor: 10% of the best score,
   clamped between a 0.001 sanity floor and a 0.05 ceiling. Lexical hits always
   survive the cut
3. **Fallbacks** — degrades to a distance-margin cut without the reranker, and
   lexical-only without vectors. An empty result retries with any-term (OR)
   keyword matching (stopwords dropped) before giving up
4. **Output** — ascending by date; truncation drops the least-relevant entries,
   never a date end

**Auto-initialization:** A two-layer bootstrap — startup seeds the default structure, write-time handles growth beyond it:

- **Startup:** if the memory folder (default: `About Me/`) doesn't exist, the server creates it with template files (Me.md, Opinions.md, Principles.md, Routines.md, Agents.md), each opening with a `> [!info] Scope of this file` callout so agents discover a ready, self-documenting structure.
- **Write-time:** `vault_update_memory` auto-creates files and sections on write — agents can save preferences without manual setup; a newly-created file is seeded with a placeholder scope callout to fill in, and a newly-created section heading gets "(newest first)" appended.

**Listing:** `listMemoryFiles` (behind `vault_list_memory_files`) lists the `.md` files directly inside the memory folder, whether or not each has frontmatter or a scope callout. It skips hidden names and names ending in `.md` twice in any letter case (`Opinions.md.md`): `memoryFilePath` refuses both kinds, so no memory tool could reach them by name.

**Opt-out:** The memory layer is opt-out: set `MEMORY_ENABLED=false` to hide all memory tools and prompts, skip auto-initialization, and strip memory references from server metadata. `READONLY_MODE=true` also skips auto-initialization (no vault writes at startup). The vault CRUD and search layers continue to work normally.

### Link queries

| Tool                       | Input                      | Annotation   |
| -------------------------- | -------------------------- | ------------ |
| `vault_get_backlinks`      | `path`                     | readOnlyHint |
| `vault_get_outgoing_links` | `path`                     | readOnlyHint |
| `vault_find_orphans`       | `exclude_folders?, limit?` | readOnlyHint |

`vault_get_backlinks` and `vault_get_outgoing_links` take a note or canvas path, checked in their handlers (`assertLinkQueryPath`); the queries beneath them take any target the index stores, which [Files](#files) relies on.

Link queries use a `links` table populated during indexing:

- **Sources:** `[[wikilink]]` and `[text](target)` / `![alt](target)` markdown links in the note body (links inside code blocks, inline code and Templater `<% %>` expressions are skipped), plus `[[wikilink]]`s in frontmatter property values (e.g. `related:`). A Canvas contributes two kinds of link: each file card within the [link-target limit](#note-content-parsers), stored as the exact vault path it names, and the links typed in its text cards, read with the note-body grammar and resolved like a note's links. Markdown links to any vault target — notes (`.md`), images, PDFs, extensionless paths — are recognized:
  - **Forms:** a destination in angle brackets (`[x](<My Note.md>)`) or bare (`[x](My%20Note.md)`), where a bare one may hold balanced or backslash-escaped parentheses (`[x](New%20(Draft).md)`), each with an optional title (`[x](Note.md "tip")`).
  - **Inline code:** a code span hides any link whose `[` or `](` falls inside it, but a destination and its title keep their backticks, as Obsidian reads them: ``[x](<`draft`.md>)`` names `` `draft`.md ``. A wikilink's target keeps them too.
  - **Wikilinks inside:** Obsidian reads a wikilink in a markdown link's destination or title as part of that link, so it is not stored as a link of its own, even when the markdown link names a URL or a heading in the same note.
  - **Stored target:** each target is read the way Obsidian stores the link. Escape backslashes are dropped, character references decoded (`&amp;`), and percent escapes decoded like `decodeURI`, so reserved escapes such as `%26` stay encoded: `[x](Q%26A.md)` does not reach `Q&A.md`. A link with a malformed escape is skipped, while an embed (`![alt](100%.png)`) keeps its text undecoded. A link holding a `:` is skipped unless it starts with `./` or `../`, because Obsidian reads it as a URL.
- **Resolution:** Each target other than a Canvas file card is resolved against all known note paths covering Obsidian's three "New link format" modes:
  1. Exact vault-relative path (path from vault folder)
  2. Path relative to the linking note (path from current file, including upward `../`)
  3. Shortest path: the shortest path that ends with the target, folders included, so `[[sub/Note]]` reaches `A/sub/Note.md`
- **Lookups:** `obsidian-markdown/links.ts` answers each tier from lookups over a path list (the note paths or the non-markdown paths). It builds each lookup the first time a resolve needs it, and builds it again the first time a resolve needs it after that list gains or loses a path. A build reads the whole list; after it, a resolve's cost grows with the link's length, not with the vault's size. The lookups are:
  - a map from each spelling a tier compares to the shortest path with that spelling: the path itself, and for a non-markdown file also the path and the file name without the extension, each also in folded letter case;
  - for each last path segment a suffix tier compares, a tree of the paths ending in it, keyed by folder segments from the end, built when a link first asks for that segment.
- **Letter case:** Obsidian resolves a link whatever its letter case, so `[[real]]` and `[[folder/real]]` reach `Folder/Real.md`. Resolution walks the three tiers in the link's own letter case first, and walks them again with letter case folded only when every tier misses. A folded match returns the stored path, and backlinks, orphans and both move tools all follow it.
  - Note links fold every letter (`toLowerCase`), so `[[éclair]]` reaches `Éclair.md`. Notes are tried before files, so `[[photo]]` reaches `Photo.md` rather than `photo.png`.
  - File links fold ASCII letters only, so `![[éclair.png]]` stays broken beside `Éclair.png`. Their path-suffix tiers fold ASCII letter case in the first walk too: `![[photo.png]]` reaches the shorter `A/Photo.PNG` rather than `B/sub/photo.png`.
  - Two notes whose paths differ only in letter case, possible on a case-sensitive filesystem, each keep the links written in their own spelling; a third spelling goes to the shortest path, then byte order. This is the server's own rule, not a statement of Obsidian's behaviour.
- **Non-markdown files:** Targets that don't resolve to a note go to `links.resolveAsset`, the file resolver both move tools use too, over the paths in a `non_md_files` table (populated during rebuild, maintained by the file watcher). Both wikilinks and markdown-style links to `.canvas`, `.base`, images, PDFs, and other non-markdown files resolve as `kind: "file"` instead of being counted as broken.
- **Cached path lists:** The index reads the note paths and the non-markdown paths from their tables once and keeps both lists, and with them the lookups built over them, across edits. A write that adds or removes a note or a file clears that list inside its transaction, before anything resolves against it, and a failed write that could have changed either list clears both.
- **Stored rows:** Each row keeps the link's target as Sources stores it and its kind: a link typed in a note or a Canvas text card, or a Canvas file card. One note can hold two spellings that reach the same file (`[[../B]]` and `[[B]]`); each keeps its own row, and the link queries list the file once.
- **Re-resolution:** When the file watcher adds or removes a file, the affected links re-resolve from their text, so a renamed file's links end where a rebuild would put them, whichever of the rename's two events arrives first:
  - Adding a file new to the index re-resolves, by the rules above, the links whose last path segment names it: a note by its name without `.md` in any letter case, a non-markdown file by its full name or its name without the extension in ASCII letter case. A link that already reached another file moves to the new one when the new file now ranks first.
  - Removing a file re-resolves the links that pointed at it against the remaining files; a link that matches none becomes broken.
  - Editing an existing file re-resolves nothing, and a Canvas file card always keeps the exact path it names.
- **Outgoing links:** `vault_get_outgoing_links` returns a `kind` discriminator (`"note"` or `"file"`) plus each target's byte size (`bytes` — from the notes table for notes, from `non_md_files` for files), so clients can route notes to `vault_read_note` and files to `vault_read_file` with size awareness. A broken link keeps the target text the index stored: its original letter case, and for a markdown link, the stored target described under Sources.
- **Orphans:** `vault_find_orphans` and `vault-orientation` resolve default exclusions on each invocation: the daily notes folder (resolved as [Daily notes](#property-discovery--daily-notes) describes), `Templates`, and the memory dir.
  - `ORPHAN_EXCLUDE_FOLDERS` replaces that list; a tool call's `exclude_folders` replaces it for that call.
  - An unreadable or malformed config logs a warning and uses `Daily Notes`; a missing file uses that fallback without a warning.
  - A vault-root, blank, or whitespace-only folder setting adds no daily-folder exclusion, so those daily notes remain eligible.
  - Each excluded folder adds one `NOT LIKE` clause, and SQLite's expression-depth limit caps the list at 994 folders. `findOrphans` (`search-queries.ts`) translates SQLite's "Expression tree is too large" error to "too many excluded folders".

### Files

| Tool                | Input                                      | Annotation      |
| ------------------- | ------------------------------------------ | --------------- |
| `vault_read_file`   | `path, raw?, start_line?, limit?`          | readOnlyHint    |
| `vault_write_file`  | `path, content, overwrite?`                | destructiveHint |
| `vault_delete_file` | `path, prune_empty_folders?`               | destructiveHint |
| `vault_move_file`   | `old_path, new_path, prune_empty_folders?` | destructiveHint |
| `vault_list_files`  | `folder?, extensions?, glob?, limit?`      | readOnlyHint    |

`vault_read_file` reads non-markdown vault files, dispatching on the file's kind to the most useful representation per type. `obsidian-markdown/file-kinds.ts` maps the lowercased extension to a kind, so `Report.PDF` is a PDF. Reads, writes, indexing, the mover and the link tools take every non-markdown file's kind from it:

1. **Images** (`.png`/`.jpg`/`.jpeg`/`.gif`/`.webp`) return an MCP `image` content block plus a one-line metadata text block: the path, the delivered format, dimensions and bytes, and, when the image was recompressed, its original dimensions and bytes. A shared fit-to-byte-budget pipeline (`utils/fit-image-to-byte-budget.ts`, built on sharp) makes oversized images deliverable: EXIF auto-orient → resize long edge to ≤1568px → walk a fixed quality ladder (JPEG via mozjpeg for opaque images, WebP for alpha — PNG has no quality knob) → shrink dimensions by √(budget/actual) if the ladder floor still exceeds the budget. Deterministic and terminating (bounded attempts, 64px floor); sharp's default `limitInputPixels` stays active as the decompression-bomb guard. The budget (`MAX_IMAGE_OUTPUT_BYTES`, default 48 KiB binary) is sized for the tightest mainstream client cap.
2. **Canvas** (`.canvas`) linearizes to markdown via the pure `obsidian-markdown/canvas.ts` parser ([JSON Canvas 1.0](https://jsoncanvas.org)): group membership by spatial rect containment within the [nesting limit](#note-content-parsers) (innermost group wins; equal rects tiebreak deterministically by id), nodes in reading order (y, then x), and an edge list with node ids resolved to display names, each cut at 100 code points. Lenient parsing — a leading byte-order mark skipped, unknown properties ignored, malformed entries skipped. `raw: true` skips the linearizer and returns the JSON source verbatim for full structural fidelity. Canvas content is also FTS-indexed (linearized text in `file_content` + `file_content_fts` tables, gated behind `FILE_TOOLS_ENABLED`) so canvas files appear in `vault_search` results with `kind: "file"`. Canvas file cards and the links typed in text cards are extracted into the `links` table for graph queries regardless of the feature gate.
3. **Text formats** (`.svg`/`.json`/`.txt`/`.csv`/`.xml`/`.log`/`.yaml`/`.yml`/`.base`) pass through as text, byte-exact when read whole, capped at a fixed 100 KiB output size (explicit error over silent truncation). They skip the NUL-byte check in item 5, so a NUL-padded log still reads. `start_line`/`limit` page any text result — text files, canvas renditions, PDF-extracted text — as a 1-based line window preceded by a window-metadata block stating the range, total line count, and next `start_line`; the cap applies to the window.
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

   `raw: true` switches to page-image mode, which runs in the server process: each page is rendered at 2× scale via `unpdf`'s `renderPageAsImage` with `@napi-rs/canvas` (prebuilt Skia, no system deps), then fitted through the same byte-budget pipeline as regular images. The total image budget is divided evenly across rendered pages (capped at `MAX_PDF_RENDER_PAGES`, default 5). Scanned or image-only PDFs with no extractable text work in raw mode — the model's own vision handles recognition.

   **Why text works without system fonts:** every PDF read goes through `obsidian-markdown/pdf-engine.ts`, which swaps unpdf's bundled edge build for the `pdfjs-dist` legacy Node build and creates document proxies with `disableFontFace` + bundled standard fonts + cMaps. Glyphs render from font data (embedded or bundled), never from host system fonts, so text survives in the fontless container. unpdf's own defaults reach the bundled fonts only if a lookup of `pdfjs-dist` succeeds, and a failed lookup is silent: rendering falls back to system fonts, which drops all text glyphs where no fonts exist while vector graphics still draw.

5. **Every other file** — HTML pages, scripts, and files with an unlisted extension or none — returns its source as text, with the same cap and paging. `utils/decode-text-buffer.ts` refuses two cases:
   - a NUL byte in the first 8,000 bytes, git's test for binary data, which also catches UTF-16 text; the error names the readable types
   - bytes that are not UTF-8

The extension-to-representation routing above is implemented by the `vault-operations/asset-operations.ts` use-case. Before it routes, the use-case turns a caller's `\` into `/` and runs the stored-entry checks (see [Path traversal + boundary enforcement](#path-traversal--boundary-enforcement)), refusing a hidden entry or one stored under a note's name. Beneath it, every read goes through `vaultFs.readAsset`, which applies `resolveStoredPath`'s traversal and hidden-path checks, rejects `.md` paths (notes belong to `vault_read_note`), and enforces a stat-before-read size cap (`MAX_FILE_BYTES`, default 50 MiB). The read buffer is one byte longer than the statted size, so a file that grows during the read (an Obsidian Sync download can do this) fills that byte, and the read fails with "file changed while reading".

`vault_write_file` creates a non-markdown text file, or with `overwrite` replaces one, through `assetOperations.writeAssetContent` in the same use-case, so the read and write type rules sit in one module:

1. **By path,** the tool refuses `.md` in any letter case, because on a macOS or Windows bind mount `Plan.MD` opens the note `Plan.md`. It also refuses the image and PDF kinds, which text input cannot produce.
2. **By content, before any file access,** it refuses control characters other than tab and line breaks, as `vault_write_note` does, and syntax that would break the format (`obsidian-markdown/text-file-syntax.ts`): a `.canvas` file that isn't a JSON Canvas object, a `.json` file that isn't valid JSON, or a `.base` file that isn't valid YAML.
3. **Inside the fail-fast write lock,** it first judges the names the path's entries are stored under (see Stored-entry checks under [Path traversal + boundary enforcement](#path-traversal--boundary-enforcement)): the hidden-name check, item 1's type refusals and item 2's format check run again on the stored name, and a new file name that some filesystems would store as a note is refused (`SAVED_AS_NOTE_NAME_RE`). It then creates missing parent folders and refuses an existing file without `overwrite` and a folder or a broken symlink at the path. With `overwrite`, it also refuses an existing file that the read side's item 5 treats as binary under the name sent or its stored name.
4. **The save** is atomic. A path that was missing at the existence check is created exclusively (`atomicWriteFileExclusive`), even with `overwrite`, so outside `WINDOWS_MODE` a file Obsidian Sync delivers between the check and the save is never replaced unchecked. An existing file is overwritten by a rename over the path, so the last writer wins against writers outside the server, as for notes.

`vault_delete_file` deletes any non-markdown file, images and PDFs included, through `vaultFs.deleteAsset`. It and `vault_delete_note` wrap one core, `deleteCanonicalPath` in `vault-filesystem.ts`, so the two tools share one protected-path rule, one fail-fast lock, one trash move with its retention bookkeeping, and one pruning step. Each wrapper checks its own side of the `.md` boundary and canonicalizes the path before calling the core. The file side refuses a note twice:

- on the canonical path the delete acts on, in any letter case, because `owned.md\` ends in a backslash as sent but canonicalizes to the note, so a check on the input as sent would let it through;
- on the name the entry is stored under (see Stored-entry checks under [Path traversal + boundary enforcement](#path-traversal--boundary-enforcement)).

Past that boundary, a folder or a broken symlink at the path is reported as not found, as the readers report them.

`vault_move_file` moves or renames any non-markdown file through `mover.moveFile` (see [Vault read/write](#vault-readwrite) for the core and the link rewriting it shares with `vault_move_note`). What differs for a file:

- **The bytes are never decoded.** A moved file's own content is never edited, a canvas's own text-card links and self file card included. The commit hard-links the file to its new name, which fails with `EEXIST` when the destination appeared after the move found it free inside the lock, and unlinks the old name last. Where a hard link is impossible, the bytes are streamed into a staged temp name, so a file of any size moves without being held in memory and is published the way every exclusive write is:
  - on a destination on another filesystem, where `link` fails with `EXDEV`, the copy takes the mode a moved note's new file takes, where the destination's filesystem allows: the source's owner bits with owner read always on, and its group and other read and execute bits, never group or other write;
  - on a Windows-drive bind mount, that publication renames over a reservation, so a writer outside the server that replaces the reservation in that instant is overwritten, as for notes.
- **A symlink moves as the link,** recreated with the same target bytes wherever a regular file would be hard-linked or copied. One whose target is relative to its folder is refused every move to another folder, since the target is read from the link's own folder; a rename in place passes.
- **A move that changes only letter case is refused,** because Obsidian Sync can delete the file:
  - Sync sends the new name before it deletes the old one. A Mac, Windows PC or phone that ignores letter case writes the new file into the old one, loses it to that deletion and reports the new name as deleted, so Sync deletes the file everywhere.
  - A file name's letter case can change in two moves, through a different name, once the first move has synced. A folder's letter case has to stay, because two folders that differ only in letter case collide on such a device.
  - A note is not refused, because `vault_move_note` documents a case-only rename as a supported call.
- **The backlink scan looks for a file's full name and its stem,** since `![[photo.png]]` and `[[photo]]` both reach `photo.png`, and a link counts when it resolves to the moved path as a file; a note named like the file (`photo.md` beside `photo.png`) keeps the links that resolve to it.
- **The `.md` boundary is checked twice,** as `vault_delete_file`'s is: on the canonical paths in any letter case before the lock, and on the name the source is stored under inside it; a destination spelling that opens an existing note meets the destination-exists refusal. A destination name FAT and exFAT drives would store as a note (`x.md.`) is refused, as `vault_write_file` refuses it.
- **Backlinks come from the index for any target.** The `links` table stores a file target as it stores a note target, so the move handler reads a file's backlinks with the same query the note move uses.

The file tools stay a bounded set: at most one tool per action Obsidian's file explorer offers on any file, plus at most one in-place edit tool. The partial-edit note tools, the properties tools and the search variants have no file twin, because their mechanisms are markdown. A file tool is a separate tool from its note counterpart (`vault_delete_file` beside `vault_delete_note`) because `FILE_TOOLS_ENABLED` is a registry-group switch (see the tool gating paragraph under [MCP Tools](#mcp-tools)): a single tool serving notes and files would need a branch on that flag inside its handler.

`vault_list_files` is the discovery surface (also `vault-operations/asset-operations.ts`): a filesystem walk (`vaultFs.listAssets` — filesystem truth, deliberately not the index), folder and case-insensitive extension filters, then the glob (matched as [Vault read/write](#vault-readwrite) describes), per-extension counts computed over the full filtered set, and byte sizes statted only for the returned slice.

While `FILE_TOOLS_ENABLED` is on, search indexes file content in the `file_content` + `file_content_fts` tables, cut to 100 KiB before FTS insertion, and gives every other visible non-markdown file a name-only row there. Each kind is indexed as follows:

| Kind                         | Indexed text                                                                                                                                                                                                             | Embedded |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| Canvas                       | Linearized outline; file cards and text-card links also go to the link graph (see Canvas above)                                                                                                                          | Yes      |
| PDF                          | Text from `obsidian-markdown/pdf.ts`, up to 100 KiB or 500 pages, extracted by the PDF child after the server listens; a scanned PDF, one over `MAX_FILE_BYTES` or one whose extraction fails is found by file name only | Yes      |
| Text formats (item 3)        | The file's first 100 KiB, which is all indexing reads; bytes that are not UTF-8 are replaced rather than refused                                                                                                         | Yes      |
| HTML (`.html`/`.htm`)        | The text a browser shows, from `obsidian-markdown/html.ts`; a page over 16 MiB, or one that is not UTF-8 text, is found by file name only                                                                                | Yes      |
| Scripts (`.py`/`.sh`/`.ps1`) | The file's source; a script over 16 MiB, or one that is not UTF-8 text, is found by file name only                                                                                                                       | No       |
| Images and other extensions  | None: a name-only row                                                                                                                                                                                                    | No       |

- **HTML extraction** runs htmlparser2's tokenizer, which keeps no element stack, so unclosed tags cost no more than closed ones. Hidden elements (script, style, noscript, template, the fallback content of iframe, noembed and noframes, and an inline SVG's title and desc tooltips) end only at a closing tag with their own name, so a stray closing tag never shows hidden text. Block elements become line breaks, other whitespace collapses, and reading stops at the 100 KiB cap. Extraction stays on the main thread, and the 16 MiB page limit keeps its measured worst case under 2 seconds.
- **HTML pages and scripts are read as bytes**, and their text is indexed only when `utils/decode-text-buffer.ts` accepts them, the test `vault_read_file` applies, so search never holds text from a page or script that a read refuses as binary or as not UTF-8. That test needs the whole file, so indexing reads a page or script whole and skips one whose size is over 16 MiB, which limits the memory one read takes. Search finds such a file by name, even when `vault_read_file` would refuse it.
- **Name-only rows** hold a file's title (its name without the extension), size and modified time, with no text, chunks or vectors:
  - The search index's `getSearchRowReader` decides each kind's row, and `readSearchRowText` reads the text of each canvas, text file, page and script, for the rebuild and the watcher alike. The reader also decides whether a page or script keeps its text.
  - A query matches the row only when every term is in the title, and the reranker scores it on that title.
  - A file other than a PDF whose read fails, and a canvas whose JSON does not parse, get no row.
- **Scripts are searched by keyword only.** The markdown chunker reads a script's `# comment` lines as headings and turns `snake_case` names into one word, so embedding skips scripts before their text loads.

**PDF extraction:** pdfjs parses untrusted input, and one crafted PDF can exhaust a process's memory, so every PDF text extraction, for a tool read or for indexing, runs in one child process that the server can limit, replace and outlive. `server.ts` creates the `vault-operations/pdf-extractor.ts` instance at startup, and the instance starts its child on the first PDF request; `pdf-extraction-child.ts` is the child's entry point, and `pdf-extraction-protocol.ts` validates every message between them.

| Concern              | How it is handled                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Memory and time      | A 512 MiB V8 heap limit; on Linux, a data limit of 512 MiB above the child's startup footprint, applied with `prlimit` before the first request, and a best-effort `oom_score_adj=1000` so the kernel prefers the child to the server; a 20 s deadline per request. Neither limit is an RSS ceiling, and the data limit does not apply on macOS, where development relies on the heap limit and the deadline |
| Environment          | The child receives only `PATH`, `HOME`, `TMPDIR`, `TZ` and `LANG` from the server's environment, so no token or vault setting reaches the process that parses PDFs. Its own log output is discarded (`LOG_DIR=none`, stdout and stderr ignored); it reports each failure to the server, which logs it                                                                                                        |
| File size            | The server checks `MAX_FILE_BYTES` before queueing an index extraction, and the child's bounded read checks again. A file over the cap stays searchable by name; a file exactly at the cap is read                                                                                                                                                                                                           |
| Scheduling           | One request runs at a time. Index requests wait in the extractor's queue until the server listens; tool reads go ahead of queued indexing and are never held, and a tool read expires after 60 s in the queue. A new indexing request for a path replaces the one still queued for it                                                                                                                        |
| Failures             | A crashed child is reaped before its replacement starts, and a request it was serving fails. Shutdown kills the child before the server waits for requests to drain. When `prlimit` cannot apply the data limit, every PDF request fails as a reader start failure and the log names the cause                                                                                                               |
| Errors a caller sees | A resource failure (the heap limit, the data limit, the deadline) tells the caller to split or re-export the PDF or provide a text copy; queue expiry and shutdown tell the caller to retry later                                                                                                                                                                                                            |

How extracted text reaches the index, and when, is under [Indexing](#indexing).

**Opt-out:** File tools are opt-out: set `FILE_TOOLS_ENABLED=false` to hide `vault_read_file`, `vault_write_file`, `vault_delete_file`, `vault_move_file` and `vault_list_files`, and strip file tool references from server metadata and other tool descriptions. The `vault_get_outgoing_links` tool continues to report file links (it indexes from the links table, not the file tools). File config vars (`MAX_FILE_BYTES`, `MAX_IMAGE_OUTPUT_BYTES`, `MAX_PDF_RENDER_PAGES`) are still parsed when disabled.

### Tasks

| Tool                | Input                                                                                                                                                                                                                                                    | Annotation       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `vault_list_tasks`  | `status?, due?, scheduled?, start?, created?, done?, cancelled?, priority?, folder?, tag?, heading?, path?, top_level_only?, sort_by?, sort_direction?, limit?`                                                                                          | readOnlyHint     |
| `vault_create_task` | `path, description, block_id?, heading?, parent_block_id?, parent_line?, position?, priority?, recurrence?, on_completion?, due?, scheduled?, start?, task_id?, depends_on?, subtasks?, format?`                                                         | !destructiveHint |
| `vault_update_task` | `path, block_id?, line?, expected_description?, status?, priority?, recurrence?, on_completion?, description?, due?, scheduled?, start?, created?, task_id?, depends_on?, add_subtasks?, assign_block_id?, next_block_id?, heading?, position?, format?` | destructiveHint  |

A `tasks` table in the same SQLite database stores checkbox task lines, parsed by the pure `obsidian-markdown/tasks.ts` grammar — a reimplementation of the [Tasks plugin](https://publish.obsidian.md/tasks/)'s own parser:

- **Right-to-left signifier stripping** — status, all six dates, priority, recurrence, onCompletion, dependencies, inline tags, block IDs.
- **Both formats in one pass** — emoji and [Dataview](https://blacksmithgu.github.io/obsidian-dataview/) inline fields are recognized together (the plugin reads one configured format per vault), so mixed-format vaults index uniformly.
- **Fences, comments, and NON_TASK skipped** — task lines inside fenced code blocks and `%% %%` comments are ignored; the parser threads the same fence and comment state machines as heading and link extraction (`lines.ts`). Checkboxes the Tasks plugin's status registry classifies as NON_TASK are also excluded — they are not tasks in the plugin's model.
- **Sub-task depth** — an indent stack during extraction gives each task a `depth` (0 for top-level, 1+ for sub-tasks) and a `parent_block_id` (the parent's block_id, when it has one). Blockquote markers are stripped before measuring indent; a plain list item at a task's indent closes that task's sub-task scope (a task nested under a non-task bullet is top-level); depth resets at heading boundaries.

Each row carries its attribution — note path, full parent folder, 1-based file line number, and the nearest heading when the task sits under one (the Kanban lane on a board) — so no follow-up reads are needed to locate a task. Rows are replaced per note inside `upsertNote`, deleted in `removeNote`, and wiped on rebuild — the same lifecycle as the FTS rows.

`vault_list_tasks` queries the table with structured filters and sort keys:

- **Filters** — status; six date fields (due, scheduled, start, created, done, cancelled), each with before/on/after bounds; priority; folder, tag, heading, and path scoping; `top_level_only`, which excludes sub-tasks from board reads.
- **Sort keys** — `due`, `scheduled`, `start`, `created`, `done`, `priority`, `note_mtime`, `position`.

Four design choices shape the query surface:

- **Array params for status and heading** — both accept `string | string[]`, OR-combined. This collapses multi-lane Kanban queries (e.g. Active + Up Next + Waiting On) into a single call instead of N sequential reads.
- **Checklist progress on parent entries** — `subtask_progress: { done, total }` aggregates each task's direct children in the same query (a grouped self-join on the parent line), so filtered or `top_level_only` reads still show how far along a card's checklist is. The field appears only on tasks that have a checklist; `done` counts status done only, and the counts ignore the query's filters — progress belongs to the card, not the query.
- **Date cascade sorting** — when the primary sort date is absent on a task, actionable date sorts fall back through the remaining fields in urgency order (due → scheduled → start → created), each using its own natural direction. (`done`, a terminal-state date, stands alone.) Tasks with sparse dates sort usably instead of clustering at the end.
- **Kanban awareness** — each task carries an `is_kanban_task` flag, derived via `json_extract` on the parent note's `kanban-plugin` frontmatter (no schema changes). When true, `heading` carries the lane name, and `sort_by: "position"` (file path then line number) preserves the board's card arrangement as the sort order. A `done_lanes` field (populated at index time by scanning for the Kanban plugin's `**Complete**` marker between headings and list items) tells agents which lane(s) represent task completion.

`vault_create_task` builds a task line (description, priority, recurrence, `on_completion`, dates, `task_id`, `depends_on`, `block_id`) plus optional checklist sub-item lines. The line builder is a pure string transform in `obsidian-markdown/tasks.ts`; the I/O orchestration lives in `vault-operations/task-mutations.ts`:

- **Field ordering is guaranteed** — description → priority → 🔁 recurrence → 🏁 onCompletion → ➕ created → 🛫 start → ⏳ scheduled → 📅 due → 🆔 task_id → ⛔ depends_on → ^block_id.
- **Always todo** (`[ ]` by default, or the status registry's configured todo symbol) — creating a task is not starting it.
- **Placement** — a heading (required on Kanban boards), a parent task (for sub-tasks; mutually exclusive with a heading), or end-of-body. Within a heading, `position` selects the slot: `"top"`, `"bottom"`, or a 1-based integer for exact placement among the lane's top-level cards.
- **Block IDs** — required on every task except a sub-task on a Kanban board, where a `block_id` is refused. On a board, checklist text ending in a block ID is refused too, since checklist items are always indented. When the [Kanban plugin](https://github.com/mgmeyers/obsidian-kanban) saves a board, it copies an indented line's block ID onto its card, replacing the card's own. The result's `line` is the handle for such a sub-task.

`vault_update_task` applies status, priority, recurrence, on_completion, description, dates, task_id, depends_on, block_id assignment, heading moves, position reordering, and sub-task additions in one atomic read-modify-write under one exclusive file lock:

- **Mutations compose** — every field passed is applied in the same write cycle; clearing a field is always an explicit `null`.
- **Line splitting follows the parser** — the description is everything before the metadata tail, and a signifier only opens the tail when everything after it parses as fields (a priority emoji used as prose stays in the description). Description edits, priority changes, and the returned `description` all use that boundary.
- **Status** — toggles the checkbox character and stamps or strips done/cancelled dates. `status: "done"` on a top-level Kanban task without an explicit `heading` auto-detects the done lane. Completing a recurring task (🔁) spawns the next occurrence — dates advanced per the rule, block link, 🆔 id and ⛔ dependencies cleared — adjacent to the completed line (above by default, below with the plugin's `recurrenceOnNextLine` setting); the spawn stays in the source lane. A task with `🏁 delete` / `[onCompletion:: delete]` is removed from the file on completion instead of moving to done; when combined with recurrence, the spawn is written first and the completed line is then deleted.
- **Dates** — set or clear due, scheduled, start, and created at their position in the field ordering.
- **Heading moves and position** — `heading` moves the task and its indented sub-items to another section; on a Kanban board that is a lane move, but any note with headings works. `position` (`"top"`, `"bottom"`, or a 1-based integer) selects where within the target heading the card lands; without a `heading`, it triggers a same-lane reorder (rejected when the task sits above the first heading or the lane's heading name is duplicated). A sub-task (depth > 0) never moves or reorders: an explicit `heading` or `position` is rejected, and `status: "done"` changes its checkbox in place.
- **`add_subtasks`** — appends checklist items under the task's existing ones.
- **Block IDs** — `assign_block_id` adds or replaces the line's ID, and `null` removes it. `next_block_id` gives a completed recurring task's next occurrence an ID the note does not hold yet, and is refused when the update creates no next occurrence. On a Kanban board, no new ID goes on an indented line, for the reason given above: `assign_block_id` and `next_block_id` are refused there, as is any edit that would leave the line ending in a new `^id`, such as a description ending in one with no fields after it. A checklist item ending in a `^id` is refused under any card on a board.

`vault_update_task` takes an optional `expected_description` and refuses the update, before any change, when the located task's description differs from it. The caller copies that value from `vault_list_tasks`, or from an earlier update result's `description` or `next_occurrence.description`; all three come from the parser the check uses, so a line number left stale by another write is caught whenever it now points at a task with different text.

Both tools refuse a `block_id` found at the end of more than one task line, as the task to update or as a new sub-task's parent, and list every matching line instead of acting on the first.

Both tools parse the written line back (`diffTaskRoundTrip` in `tasks.ts`) and return an advisory, not an error, for each field that does not read back as the call intended. Description or checklist text that ends in a signifier is read back according to that field's value grammar: a trailing `🔁` reads any following words as its recurrence rule, while `📅` followed by words that are not a `YYYY-MM-DD` date stays description text.

`vault_create_task` and `vault_update_task` read the Tasks plugin's format and date toggles on every write, so a change in Obsidian applies to the next write. The plugin's status registry is read once at boot, so `vault_list_tasks` and the two write tools always agree on which checkboxes are tasks; a status-type change needs a restart.

## MCP Prompts

Alongside tools, the server registers MCP **prompts** (`prompts/list` / `prompts/get`) — user-initiated workflows, distinct from the model-driven tools:

- **Registration:** mirrors the tools pattern — `prompt-definitions.ts` orchestrates group modules under `mcp-core/prompts/`, called per session in `mcp-router.ts`.
- **Client surfacing:** varies by client — a **+** menu (Claude Desktop), slash commands (Claude Code), or similar (OpenCode, Zed); some clients (Cursor, Windsurf) currently expose tools only.
- **No drift by construction:** handlers assemble live vault content at invocation time over the same data layer the tools use — live content plus thin, durable instruction, never an embedded procedure that can go stale.

| Prompt              | Arguments             | Purpose                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vault-orientation` | —                     | Vault stats, folder note counts, property adoption rates, orphan detection, broken link count, tags, recent notes, memory outline, and contextual tool suggestions. Uses `findOrphans`, `brokenLinkCount`, `vaultStats` alongside the existing tag/property/recent queries.                                                                   |
| `memory-review`     | `file?`, `max_chars?` | Structural overview (scope callouts from `listMemoryFiles`, section entry counts) + dated content as a timeline. Guided reflection: evolution narrative, scope-fit against declared scopes, backfill gaps, coverage analysis. Append-only by design.                                                                                          |
| `daily-review`      | `date?`, `max_chars?` | Reconciles a day — daily note content + outgoing links (via `getOutgoingLinks`, with broken-link flags) + backlinks (via `getBacklinks`) + date-specific activity (via `modifiedOnDate`) + vault-wide task status (due/overdue, scheduled, daily-note-scoped via `listTasks`). Surfaces what happened, what's open, and what needs follow-up. |

- **Handlers degrade, never throw** — a failure returns a valid fallback message; a prompt never hard-fails the client.
- **`memory-review` reads the layer as a timeline** — each dated entry was true when written, never "newest supersedes older," and no pruning of "stale" entries. The one exception: a memory file declaring `entry-policy: living` (a current-state snapshot, e.g. the Routines template) may have expired entries proposed for pruning; `vault_list_memory_files` surfaces the policy as `entry_policy`.
- **`daily-review` uses `modifiedOnDate`, not `recentNotes`** — past-date reviews show activity from _that_ date, not today's globally recent notes.

## Hybrid Search

`vault_search` combines FTS5 keyword results with sqlite-vec vector similarity using [Reciprocal Rank Fusion](https://github.com/tobi/qmd#score-normalization--fusion) (RRF), refined by a cross-encoder reranker. All models run in-process — no external API, fully rebuildable from vault files.

| Component      | Model                                                                                    | Download | Query latency          | Peak memory |
| -------------- | ---------------------------------------------------------------------------------------- | -------- | ---------------------- | ----------- |
| **Embedding**  | [bge-small-en-v1.5](https://huggingface.co/Xenova/bge-small-en-v1.5) (33M, q8)           | ~35MB    | ~8ms                   | ~200MB      |
| **Reranker**   | [ms-marco-MiniLM-L-6-v2](https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2) (22M, q8) | ~24MB    | ~200ms (20 candidates) | ~100MB      |
| **Vector KNN** | sqlite-vec (brute-force)                                                                 | in DB    | <1ms                   | negligible  |
| **RRF fusion** | application-layer                                                                        | —        | <1ms                   | negligible  |

Both models lazy-load on first use (~1–2s cold start each, kept in memory after). The first load downloads them into `models/` beside the search index, on the data volume, so a recreated container reuses them. Total disk: ~59MB. Total peak memory: ~300MB above baseline. Opt-out: `EMBEDDING_ENABLED=false` disables both models; `RERANK_MODE=none` keeps vectors but skips the cross-encoder.

### Query fusion

`vault_search` calls `hybridSearch`, which runs up to four ranked retrieval legs and merges results via RRF. The flow:

1. **Note FTS5** keyword search (synchronous, `fullTextSearch`):
   - The title column holds the note's title and each of its [aliases](https://obsidian.md/help/aliases), one per line, so an alias match ranks like a title match. The metadata column keeps only alias entries that are not text, such as numbers.
   - A note whose title or alias equals the whole query sorts first, ignoring letter case and one pair of surrounding double quotes.
2. **File content FTS5** — linearized canvas, extracted PDF text, text files, HTML visible text, scripts, and the name-only rows of every other file (skipped when note-specific filters are active)
3. **Note vector search** — embed the query → sqlite-vec KNN over `note_vectors` → deduplicate to best chunk per note
4. **File content vector search** — same query embedding → KNN over `file_content_vectors` → deduplicate to best chunk per file (same skip condition as step 2)
5. **RRF fusion** (`computeRrfScores`) — score = Σ(1/(k+rank)) across all available lists, k=60, with top-rank bonuses (+0.05 rank 1, +0.02 ranks 2–3):
   - The two file-content legs contribute at half weight (0.5, applied to base term + bonus together) — a large file matching scattered common words across its chunks earns leg rank too easily, so a file result needs a strong match or corroboration from another leg to reach the top ranks
   - Under a note-specific filter only the two note legs fuse — steps 2 and 4 skipped the file legs
   - Ties break by path so equal scores order deterministically
6. Build merged results: FTS results keep their metadata and snippet (score replaced with RRF score); vector-only results get metadata from their respective tables and a snippet from their best-matching chunk text

A `folder` filter is applied inside SQL on all four legs — a `LIKE 'folder/%'` predicate on the FTS queries and a `chunk_id IN (…)` pre-filter on the KNN queries — so each leg picks its top candidates from inside the folder, and closer matches elsewhere in the vault cannot fill its result limit. Folder matching ignores ASCII letter case on every leg.

Note FTS and note KNN build their filter clauses with one function, `buildNoteFilterSql`, covering folder, tags, type, related, properties, created and modified:

- With any filter besides `folder`, the note KNN query keeps only chunks of notes that pass every filter (a `chunk_id IN (…)` subquery) before sqlite-vec picks the k nearest, so closer notes the filters exclude cannot fill the result.
- The same function reports whether a filter besides `folder` is set, and `hybridSearch` then skips both file-content legs, which can filter only by folder.

### Cross-encoder reranking

After RRF fusion, the cross-encoder model from the component table above rescores the top candidates by evaluating each (query, document) pair jointly — unlike the bi-encoder, it captures query-document interaction and distinguishes intent ("how I feel about") from topic ("uses of"). Results are reordered via position-aware score blending (inspired by [qmd](https://github.com/tobi/qmd)):

- **Ranks 1–3:** 75% RRF / 25% reranker — protect strong retrieval hits
- **Ranks 4–10:** 50% / 50% — even blend in the middle
- **Ranks 11+:** 40% RRF / 60% reranker — let the reranker rescue demoted results

Both scores are min-max normalized to [0, 1] before blending. Controlled by `RERANK_MODE` (default: `blended`; set `none` to skip reranking for ~200ms lower latency). Reranker failure is non-fatal — the pipeline falls back to RRF-only ordering with a warning log.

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

When no embedder is configured (`EMBEDDING_ENABLED=false`), no vectors are indexed yet (startup), or both vector searches return empty, `hybridSearch` returns FTS-only results silently. The response includes `search_mode: "hybrid" | "fts"` and `reranked: boolean` so clients know which ranking produced the scores. The tool description is also conditional — hybrid-aware when embeddings are enabled, keyword-only when disabled.

### Indexing

**Indexing flow:** `rebuildFromVault` runs passes 1 and 2, then returns while the remaining passes run in the background:

1. **Pass 1** — index notes (FTS5 + metadata), each with the body tags stored before the rebuild
2. **Pass 2** — extract links (with the complete path list for resolution), then index canvas, text, HTML and script content, and give images and files of other extensions a name-only row. A PDF gets its file-name row now and its text in the PDF pass
3. **Pass 3 (background)** — embed notes, then the file content pass 2 indexed. Until a note's vectors exist, search finds it by keyword only
4. **Body-tag pass (background)** — parse each note's body tags again in the body-tag worker thread and write the ones that changed (see **Body tags column**)
5. **PDF pass (after the server listens)** — extract the PDFs the rebuild and the watcher queued, one at a time in the PDF child (see [Files](#files)), while search answers; publish each PDF's text when the file is still the version that was read, then embed the published PDFs. A PDF whose extraction or publication fails keeps its file-name row

**Startup order:** `watchVaultAndBuildIndex` starts the file watcher before the rebuild, so a change that lands while the rebuild reads the vault is neither missed nor replaced by the rebuild's older read:

1. The watcher starts holding: from then on, it records each path chokidar reports as changed instead of indexing it. Startup waits for chokidar's initial scan to finish.
2. `rebuildFromVault` runs. The watcher is the index's only other writer, because a tool's vault write reaches the index as a watcher event. The watcher is holding, so nothing else writes while the rebuild reads.
3. The watcher goes live. In the same step, it removes each held path whose latest event was a deletion, and marks every held path so that the step 4 batch drops its own read of a path that a live change then indexes.
4. One batch checks each held path against the disk, `INDEXING_FILE_READ_CONCURRENCY` (16) at a time. Paths gone from disk are removed first. Other files are read again within the rebuild's limits, 16 at a time; each PDF gets its file-name row in the background and joins the PDF pass's queue.

The server starts accepting requests once the step 4 batch has finished writing its non-PDF files to the index, or after 10 s if a Sync backlog makes the batch longer; the batch then finishes in the background. A live change that indexes a held path can finish just after the server starts.

A file that is created after step 1 and deleted within chokidar's 2 s write-stability window emits no event, so if the rebuild read it, it stays searchable until the next restart.

**Startup cleanup:** before resetting the source tables, the rebuild removes vectors whose parent chunk or memory-entry row is missing and retains vectors with surviving parents.

Vector tables persist across restarts and rebuilds (only FTS, notes, links, tasks, non-md, and file content tables are cleared). Pass 3 cleans up vectors for deleted notes and files, then embeds only new or modified chunks via content-hash gating. An embedding failure deletes no vectors, so chunks embedded before it keep their new vectors and the rest keep their old ones until the next successful indexing.

- **PDFs:** a PDF within `MAX_FILE_BYTES` keeps its chunks and vectors when the rebuild writes its file-name row, so semantic search answers from them until the PDF pass re-embeds the chunks whose text changed. The file watcher sees only PDFs that changed, so it writes a changed PDF's row with `upsertFileNameOnly`, which removes its chunks and vectors.
- **PDFs left with only their file-name row:** the rebuild indexes a PDF over `MAX_FILE_BYTES` by its name only, which removes its chunks and vectors, and one whose extraction or publication fails loses them in the PDF pass.

**Incremental updates:** the file watcher calls `embedNote` after `upsertNote` and `embedFileContent` after `upsertFileContent`; deletion cleans up both vectors and chunks.

**Embedding freshness:**

- Each successful source upsert returns a unique `sourceVersion`. Queued watcher jobs and background rebuild snapshots retain that version, so deletion or replacement invalidates earlier work even when content or modification time repeats.
- Note, file-content and memory-entry writers check the captured version before model work and after each model await. Obsolete jobs skip derived writes, note/file tail pruning and later memory batches.
- The watcher assigns an event token before reading each file and checks it before indexing. Unlink or a newer event invalidates earlier reads.
- Each note and file reaches the keyword index before its own embedding is queued.

**Background embedding and tool calls:** model inference runs synchronously on the server's one JavaScript thread.

- Before each background model call (a chunk, or a 16-entry memory batch), the job waits until no tool call or prompt is running, for at most 5 seconds (`BACKGROUND_EMBED_MAX_WAIT_MS`). A tool call or prompt that arrives while a model call runs still waits for the model call to finish.
- The index runs one note or file embedding job at a time, whether the watcher or the rebuild queued it, so when that wait times out, one of these jobs' model calls runs, not one per waiting job. The server also holds one note's or file's chunks at a time.

**Embedding pipeline:** Controlled by `EMBEDDING_ENABLED` (default: `true`). Markdown syntax is stripped before embedding (`plaintext.ts`). Short notes (under 500 body tokens) stay a single title-prefixed chunk unless a metadata line pushes them past the chunk budget. Longer notes split into per-heading sections via `chunker.ts`:

- **Two views per note:** each top-level heading spans its full subtree (the aggregate view, so child text embeds twice); deeper headings own only the lines above the next heading of any level (the disjoint leaf view)
- **Chunk prefixes:** every fragment starts with the note title, followed by the note's aliases when it has any and its title is not empty (`Avery Quinn (also known as Avery, Mom)`), so the embedder and the reranker see a note's other names. Aggregate and leaf fragments add a `Section:` line naming the heading's ancestor path, with these exceptions:
  - Long ancestor paths drop their leading segments to fit the remaining token budget, keeping the deepest segments. The `Section:` line is omitted when the title and metadata exhaust the budget.
  - Preamble and TOC fragments omit the `Section:` line. The aggregate also omits it when one top-level heading opens the note with no preceding text or heading, because that heading wraps the whole note.
- **Prefix part length:** in chunk prefixes, the title, the metadata line and each heading name are cut to 2,000 characters, about 370 of the embedding model's 512 tokens in English; the TOC chunk keeps the full title and heading names, within the chunk length cut under Chunk limits
- **Empty sections:** a heading whose slice is empty emits no section chunk. Its name still appears in the TOC and in descendant chunks' `Section:` lines. A top-level heading with children still emits its aggregate even without text of its own, because its slice spans the subtree.
- **Table-of-contents chunk:** each split note with named headings emits one short chunk with its folder path and title on the first line, followed by heading names in document order within the chunk budget. This gives a broad query a compact view of the note's topics without requiring one section to represent the whole note
- **Sub-splitting:** oversized sections split at paragraph boundaries (MAX_CHUNK_TOKENS = 450, minus each chunk's prefix cost), with a sub-minimum trailing fragment merged backward
- **Chunk limits:** ordinary notes stay under these limits, and full-text search covers a note past them in full.
  - A note's or file's chunks stop at 16,384, or once their text reaches 50 times its stripped body or 50 million characters, whichever is smaller, so embedding work stays proportional to note length. The first chunk always stays, and the TOC chunk is kept outside these limits.
  - Before the embedding model or the reranker reads a chunk, a memory entry or a search result, its text is cut to 32,768 code points, because tokenizing time grows with a text's length. Both models read only the first 512 tokens, which ordinary text reaches long before that, so the cut changes no vector or score for ordinary text.

Content-hash gating (SHA-256 per chunk) skips re-embedding unchanged content on both incremental file-watcher updates and full rebuilds. A chunk whose text already has a stored vector elsewhere in the same note or file gets that vector copied, so an edit near the top of a long note re-embeds only the chunks whose text changed.

**Vector schema:** Four tables in the same SQLite database as FTS5 hold note and file vectors; memory entry vectors are described under [Memory](#memory):

- `note_chunks`: stores chunk text, position index, and content hash per note
- `note_vectors` (vec0): stores 384-dim Float32 embeddings keyed by chunk ID
- `file_content_chunks`: stores chunk text, position index, and content hash per non-markdown file (canvas, PDF, text, HTML; scripts are never embedded)
- `file_content_vectors` (vec0): stores 384-dim Float32 embeddings keyed by chunk ID

**New-directory rescan:** chokidar handles a newly-appeared directory in two steps: first it scans the directory's contents, then it registers the directory's `fs.watch`. A file created between the scan and the registration is silently lost ([chokidar#1471](https://github.com/paulmillr/chokidar/issues/1471)) — the scan didn't see it, and no watch existed to catch the event. The server's atomic write into a freshly created folder can hit exactly that window, leaving the note invisible to search. As a safety net, the watcher schedules a one-shot rescan of every new directory, delayed to twice chokidar's write-stability threshold (`awaitWriteFinish`, 2 s — a 4 s delay) so in-flight writes settle first. The rescan:

- lists the directory recursively (symlinked directories included) and skips everything chokidar already tracks
- indexes each settled file chokidar missed, and registers every missed entry with `watcher.add()` so future events fire for it
- leaves any file still mid-write for the `awaitWriteFinish` gate to index once it settles, retrying itself only where no watch exists yet

**Indexing pipeline (startup + incremental):**

```mermaid
flowchart TD
    VF[Vault Files] --> RB[rebuildFromVault]
    RB --> P1[Pass 1: Index Notes\nFTS5 + metadata]
    P1 --> P2[Pass 2: Extract Links\nresolve with full path list]
    P2 --> FC[Index File Content\ncanvas + text + HTML\n+ scripts; PDF and other\nfile names → FTS5]
    FC --> P3[Pass 3: Embed Notes\nchunk → hash → embed → store]
    P3 --> P3F[Embed File Content\nchunk → hash → embed → store]
    FC --> BTP[Body-Tag Pass\nparse in worker → write changed tags]
    FC --> PG[After HTTP Listen]
    PG --> PX[Shared PDF Text Child\nsequential bounded extraction]
    PX --> PP[Publish Every PDF's Text\nthen embed the published PDFs]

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
    UFC --> FFTS[Update file_content_fts]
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

The search query and indexing layer is split into nine modules (the embedding pipeline and file watcher are described above):

| Module               | Responsibility                                                                                                                                                                                                                                                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search-index.ts`    | Factory/closure (`createSearchIndex`), schema, migrations, write operations (`upsertNote`, `removeNote`, `rebuildFromVault`, `upsertFileContent`, `upsertFileNameOnly`, `removeFileContent`), embedder + reranker wiring                                                                                                                                                  |
| `search-queries.ts`  | `SearchQueryContext`, shared note-filter SQL (`buildNoteFilterSql`) + 16 query methods — `fullTextSearch`, `memoryRecall`, `searchByTag`, `searchByFolder`, `listTasks`, `recentNotes`, `listAllTags`, `listPropertyKeys`, `listPropertyValues`, `searchByProperty`, `getBacklinks`, `getOutgoingLinks`, `findOrphans`, `brokenLinkCount`, `modifiedOnDate`, `vaultStats` |
| `hybrid-search.ts`   | `hybridSearch` — runs the note FTS, note vector, file-content FTS, and file-content vector legs, fuses them with RRF, applies cross-encoder reranking; falls back to FTS-only when no embeddings are available                                                                                                                                                            |
| `search-helpers.ts`  | Pure data transforms — row mappers (`rowToMetadata`, `rowToTaskEntry`, `noteRowToSearchResult`, `fileContentRowToSearchResult`), tag comparison (`foldTag`, `NESTED_TAG_PREDICATE_SQL`), snippet construction                                                                                                                                                             |
| `fts-query.ts`       | FTS5 query sanitization — compound-term handling, reserved-word stripping, phrase extraction                                                                                                                                                                                                                                                                              |
| `rrf.ts`             | Reciprocal Rank Fusion scoring (`computeRrfScores`) — rank accumulation, k=60, top-rank bonuses                                                                                                                                                                                                                                                                           |
| `reranker.ts`        | Cross-encoder factory (`createReranker`, ms-marco-MiniLM-L-6-v2) + position-aware score blending (`blendScores`, `normalizeScores`)                                                                                                                                                                                                                                       |
| `body-tag-parser.ts` | `createBodyTagParser` — queues notes for the body-tag worker one at a time, enforces `BODY_TAG_PARSE_TIMEOUT_MS`, replaces a worker that crashes or passes the limit, and reports each note's outcome (`BodyTagParseResult`)                                                                                                                                              |
| `body-tag-worker.ts` | Worker-thread entry — runs `parseBodyTags` (`obsidian-markdown/body-tags.ts`) on each body the parser posts and answers with the tags or the parser's error                                                                                                                                                                                                               |

Write concerns (index mutations) are separated from read concerns (queries) and pure logic (helpers, RRF). `search-index.ts` remains the factory — it binds query functions to the database via a `SearchQueryContext` closure.

## Infrastructure

The reference deployment: API Gateway terminates TLS and authenticates at the
edge, fronting a Lightsail instance that runs the `:remote` container — all
provisioned via SST (`sst.config.ts` is the full IaC). The subsections cover
the deployment-specific pieces — auth, container startup, hardening,
durability — and close with the app-level [data integrity](#data-integrity)
guarantees that hold in any deployment. The
[Component Diagram](#component-diagram) shows how the pieces connect.

### Auth: OAuth 2.1 + defense in depth

Two authentication methods, both validated at two layers:

| Method                                | Used by                                                  | Token format                | Lifetime                                   |
| ------------------------------------- | -------------------------------------------------------- | --------------------------- | ------------------------------------------ |
| OAuth 2.1 (Authorization Code + PKCE) | Claude Desktop, Claude Code, claude.ai, any OAuth client | JWT (HS256)                 | 6h access, 60-day sliding refresh (SQLite) |
| Static bearer token                   | Claude Code, MCP Inspector, curl                         | Raw string (MCP_AUTH_TOKEN) | No expiry                                  |

**Layer 1 — API Gateway Lambda authorizer** (`src/functions/authorizer.ts`):
Attached to protected routes only. OAuth discovery paths (`/.well-known/*`,
`/authorize`, `/token`, `/register`, `/revoke`, `/oauth/*`, `/healthz`) are
separate unauthenticated routes in `sst.config.ts` (required by the
OAuth/MCP spec) and never invoke the Lambda.

For protected requests, the authorizer:

- accepts the static `MCP_AUTH_TOKEN` through `safeEqual`
- checks the signature, issuer, and audience of JWTs bound to this deployment
  (see **JWT payload** below)
- forwards a correctly bound expired JWT to Express for the **401** refresh challenge
- denies every other token with a **403**

The Authorization header is the route's identity source, so a
tokenless request gets an automatic **401** from API Gateway without invoking
the Lambda — this lets MCP clients enter the OAuth connect flow on their first
unauthenticated probe. A Lambda deny is a fixed, uncustomizable **403** on HTTP
APIs, which MCP clients treat as a broken server rather than a sign-in prompt.

**Layer 2 — Express middleware** (MCP SDK's `requireBearerAuth`, applied to the
`/mcp` routes in `mcp-core/mcp-router.ts`):
The OAuth provider's `verifyAccessToken()` accepts both static tokens and
JWTs. It independently verifies JWT signature and binding, then enforces expiry
and revocation. An expired token stops here with **401** and
`WWW-Authenticate`. No MCP handler runs. Ahead of `requireBearerAuth`, the
same routes refuse two kinds of request:

- one whose `Origin` header is not `PUBLIC_URL`'s origin, with **403**, as
  the Streamable HTTP spec requires; MCP clients send no `Origin`, so only
  browser pages are refused
- with an `MCP_AUTH_TOKEN` under 32 characters, any request from a client IP
  whose **401** answers and unfinished requests this minute reach 30, with
  **429** until the minute ends, valid tokens included; a generated token
  leaves this limiter off

Both layers share the same HMAC key (`MCP_AUTH_TOKEN`) for JWT verification
and `safeEqual`/`parseBearer` from `src/auth.ts`.

**Why both layers:** Lightsail port 8000 is open to the internet by default.
If the API Gateway authorizer is misconfigured, or someone hits the public IP
directly, Express still rejects. `/healthz` bypasses auth for docker-compose
healthchecks.

**OAuth flow at a glance:**

Dynamic registration issues a per-client secret and declares `client_secret_post`
as the client's token-endpoint authentication method.
Clients persist that secret and include it in the request body for token exchange,
refresh, and revocation. S256 PKCE also protects the authorization-code exchange.

```text
1. Client → POST /mcp (no token)                          → 401 → client starts OAuth
2. Client → GET /.well-known/oauth-protected-resource     → discover auth server
   (also served at the RFC 9728 path-suffixed URL
   /.well-known/oauth-protected-resource/mcp — same document,
   with resource: <origin>/mcp)
3. Client → GET /.well-known/oauth-authorization-server   → discover endpoints
4. Client → POST /register                                → dynamic client registration
5. Client → GET /authorize?...&code_challenge=...         → consent page in browser
6. User enters MCP_AUTH_TOKEN in consent page → POST /oauth/decide → redirect with auth code
7. Client → POST /token (code + code_verifier + client_id + client_secret) → JWT access token + refresh token
8. Client → POST /mcp (Authorization: Bearer <JWT>)       → MCP requests (dual-validated)
9. Token expires → POST /token (refresh_token + client_id + client_secret) → new JWT (silent, no browser)
```

**In detail:**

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

    C->>E: POST /register (dynamic client registration)
    E->>DB: Store client credentials
    E-->>C: {client_id, client_secret}

    C->>E: GET /authorize (opens browser, code_challenge)
    E-->>C: Consent page HTML
    Note over C: User enters MCP_AUTH_TOKEN
    C->>E: POST /oauth/decide (token + approve)
    E-->>C: 302 redirect with auth code

    C->>E: POST /token (code + code_verifier + client_id + client_secret)
    E->>DB: Store refresh token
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
    C->>E: POST /token (refresh_token + client_id + client_secret)
    E->>DB: Consume old, store new refresh token
    E-->>C: {access_token: new JWT, refresh_token: new}
```

**JWT payload:** `{ sub: clientId, scope: "vault", iat: <unix>, exp: <unix>, iss, aud }`
Signed with HMAC-SHA256 using `MCP_AUTH_TOKEN` as the key. Both the Lambda
authorizer and Express independently verify the signature and binding claims.
Express also enforces expiry and revocation. No shared state is needed for the
cryptographic or binding checks. The binding claims
([RFC 8707](https://www.rfc-editor.org/rfc/rfc8707)):

- `iss` — the normalized `PUBLIC_URL` (a bare origin gains a trailing slash).
- `aud` — the MCP endpoint's canonical URI: the origin of `PUBLIC_URL` plus
  `/mcp`. `PUBLIC_URL` must be a bare origin; path prefixes are rejected when
  the MCP server starts.
- Each verifier checks both claims against its own copy of `PUBLIC_URL` — the
  Lambda reads its function environment, Express the instance `.env` — so a
  token minted by another deployment is rejected even when the two share a
  secret.
- A client's `resource` parameter, when sent, must name one of the two
  identifiers the server's discovery documents advertise — the MCP endpoint
  or the server URL itself — compared in canonical form, so a trailing slash
  is fine. A mismatch is answered with `invalid_target` before any code or
  refresh token is consumed; clients that send no `resource` are accepted.

`vault` is the only scope the server advertises. Every new sign-in is granted
it at authorization time, whatever scope the client requests, so the access
token and every refresh carry the same value as the static token. A refresh
grant that an earlier version stored with another scope keeps that scope.

The consent page shows where Approve sends access (the redirect address's
scheme and host, or the whole address when it has no host) and a fixed
description of the grant.

**Token storage:** what each credential is and where it lives.

- **Registered clients** — persisted in SQLite (`/data/oauth.db`), so they
  survive container restarts and active clients don't re-authenticate after a
  deploy.
- **Refresh tokens** — persisted in the same database, stored under an HMAC of
  the token keyed by `MCP_AUTH_TOKEN`, never in plaintext. A row is only
  reachable under the auth token that wrote it, and a copied `oauth.db` holds
  no token a client could present.
- **Refresh grants** — bound to the issuing client; may narrow scope but
  never widen it. Reuse detection: each rotation records the consumed token,
  and replaying one revokes the entire grant: every refresh token the client
  holds and every access token issued strictly before the revocation. The
  revocation is logged as `oauth_refresh_token_reuse`. Consumed records
  expire with their parent token's window.
- **Consent requests** — held in memory for 10 minutes while the consent page
  waits for the owner. `/authorize` needs no sign-in, so the server bounds
  what anyone can make it hold:
  - the per-client-IP rate limit bounds how many requests arrive in those
    10 minutes, so the bound is only as strong as the client IP (see Rate
    limiting below);
  - each new request first removes the held requests that have expired,
    logged as `oauth_pending_requests_purged`;
  - a request whose parameters exceed 8 KB of JSON is refused with
    `invalid_request`, logged as `oauth_authorize_rejected`;
  - a held request keeps its client's ID rather than a copy of the
    registration, which can run to 9 KB, and lookups load the registration
    from the database.

  A restart drops them all.

- **Auth codes** — short-lived (10 minutes) and held in memory, so a restart
  drops any code not yet redeemed. A code is redeemable only by the client
  it was issued to. Only a consent approved with the server's auth token
  creates a code, so expired codes stay until a restart.
- **Access tokens** — JWTs with an `iat` (issued-at) claim. Verification
  checks per-token revocation and the client's grant-revocation cutoff
  (see Revoked tokens). Tokens without `iat` are rejected whenever a grant
  revocation exists for their client.
- **Revoked tokens** — revoked access tokens are tracked in SQLite; a revoked
  refresh token is simply deleted. Grant-level revocations (from reuse
  detection) insert a per-client cutoff that rejects tokens minted strictly
  before the revocation time. A revoked JWT outlives its revocation by at
  most the access-token lifetime, so rows older than that are purged at boot
  and before each new revocation, logged as `oauth_revoked_tokens_purged`
  and `oauth_revoked_clients_purged`.

**Refresh token expiry:** 60-day sliding (inactivity) window. Each successful
use rotates the token AND extends the window by another 60 days, so a daily
client never sees expiry. A client dormant for >60 days is forced through the
full OAuth flow on its next attempt. This bounds the blast radius of a leaked
refresh token without inconveniencing active sessions. Expired rows are
removed two ways:

- a row past `expires_at` is deleted when its token is presented;
- every remaining expired row is purged each time a new refresh token is
  issued, so rows left by dormant clients or by an `MCP_AUTH_TOKEN`
  rotation never accumulate.

**Rate limiting:** OAuth endpoints (`/token`, `/register`, `/authorize`,
`/revoke`, `/oauth/decide`) are rate-limited at 5 req/min per client IP,
bucketed by a client-IP key derived from the deployment's explicit
proxy-trust config:

- `TRUST_FORWARDED_HOPS` (default `0`) reads the client from the
  [RFC 7239](https://www.rfc-editor.org/rfc/rfc7239) `Forwarded` header.
  The proxy that writes the header appends its own peer as the **last**
  `for=` element; a client can prepend elements, but its entries land
  before the proxy's append. The value is how many trailing elements
  trusted proxies wrote:
  - `0` — the header is ignored.
  - `1` — the last element is the client (the proxy talks to clients
    directly).
  - `2` — the element before it is the client, for a gateway whose custom
    domain sits behind a CDN: the gateway's peer is the CDN, and the CDN
    recorded the client ahead of it. Only once the CDN is the sole way in:
    `DISABLE_EXECUTE_API_ENDPOINT=true` closes the default hostname, and the
    custom domain must refuse connections that skip the CDN (mutual TLS
    with the CDN), because a request on either path carries one fewer
    trusted element.
- Behind API Gateway, `Forwarded` is the only carrier of the client IP:
  the gateway writes that header, folds a client-supplied
  `X-Forwarded-For` into it as leading elements, and sends no
  `X-Forwarded-For` of its own. The reference deployment therefore keeps
  `TRUST_FORWARDED_HOPS=0` while port 8000 is open, when anyone reaching
  the port directly could write the header, and sets it to `1` once the
  hardening makes the gateway the only way in.
- `TRUST_PROXY_HOPS` (default `0`) sets Express `trust proxy` — how many
  `X-Forwarded-For` hops feed `req.ip`, the bucket key whenever `Forwarded`
  isn't trusted. Behind a tunnel it is `1`: the tunnel appends the
  connecting address. These counts prevent forged client IPs only when
  requests arrive through the counted proxies; direct access to the server
  must be blocked.
- Whichever setting supplies the client IP, an IPv6 client is keyed by its /56
  (express-rate-limit's `ipKeyGenerator`), because one host often holds a
  /64 and could otherwise get a fresh bucket for every address in it. The
  `/setup` limiter keys the same way.
- With the optional `ORIGIN_URL` hardening (a tunnel or reverse proxy
  between API Gateway and the instance —
  [`DEPLOY.md`](./DEPLOY.md#port-8000-hardening-optional)), the tunnel
  host is a second front door that passes a client-written `Forwarded`
  through unverified. `ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED` closes it: API Gateway
  presents a Cloudflare Access service token on every request and an
  Access policy on the tunnel host admits nothing else, so the only
  `Forwarded` header reaching the container is the gateway's.

express-rate-limit's built-in validators still run. Its proxy-header checks
live in the library's default key generator, and the custom
`extractClientIp` key generator replaces that default, so those checks
don't fire behind the reverse proxy. A tripped limiter
emits an `oauth_rate_limited` warn log with the client IP and endpoint path
before returning the 429.

**Authorization errors:** the SDK's `/authorize` handler reports a malformed
request by redirecting to the client's registered address, which anyone can
register. `oauth/authorize-guard.ts`, mounted ahead of it, answers each such
error directly with a 400 (500 for a server error) and never redirects. A
denied consent is answered with a page for the same reason: the denial
needs no token, so a page anyone serves could submit it.

**Registrations that never signed in:** every MCP client registers itself
through `/register` on first connect, and some register more than once per
connect, so the `clients` table would grow with rows no client ever uses.
A registration older than an hour that never signed in is deleted at boot
and before each new registration is stored, logged as `oauth_clients_swept`:

- A registration has signed in once the server has saved a refresh token
  for it, which sets its `signed_in_at` column
- Consent follows registration within minutes, and a consent request and
  an authorization code each live ten minutes, so a row not signed in after
  an hour never finished consent, or started it unusually late; a late
  sign-in the sweep cuts off reconnects through the `/authorize` page below
- A client that has signed in is never swept, even after its grant is
  revoked or its last refresh token expires
- Such a client cannot recover from a sweep on its own: it keeps presenting
  its `client_id`, and `/authorize` answers an unknown one in the browser,
  where the client never sees the error, with a page that tells the user
  how to clear the sign-in saved in the client app
- Signing a client in requires entering `MCP_AUTH_TOKEN` on the consent
  page, so only the owner adds rows that stay
- The per-IP `/register` rate limit bounds how fast rows that never sign in
  can appear, and the sweep bounds how long they stay
- A registration's JSON body is capped at 8 KB, which bounds what
  `/register` parses
- A registration whose stored JSON would exceed 9 KB is refused with
  `invalid_client_metadata`, which bounds how much disk each of those rows
  takes; the 1 KB over the body cap covers the credentials the server adds
- A partial index orders the registrations that never signed in by issue
  time, so each sweep reads only the rows past their hour, which it deletes;
  rows still inside their hour add nothing to the cost of a later
  registration
- The index cannot hold a registration whose JSON SQLite cannot read back
  (nested past its 1,000-level limit), so `/register` refuses one with
  `invalid_client_metadata`
- Boot deletes every registration that never signed in and that SQLite
  cannot read, logged as `oauth_unreadable_clients_deleted`, because one
  would stop the index build; a signed-in one stays, outside the index
- Adding `signed_in_at` to an existing `oauth.db` sets it on every row
  already there, in the same transaction, and logs
  `oauth_clients_marked_signed_in` with the count when there was at least
  one row
- The old schema cannot tell which rows signed in, so every registration
  present at the upgrade is kept, including any that never signed in

**Rotating `MCP_AUTH_TOKEN`:** update the SST secret AND the Lightsail `.env`,
then redeploy both
([`DEPLOY.md`](./DEPLOY.md#rotating-mcp_auth_token)). Rotation ends every
OAuth session:

- existing access JWTs, signed with the old key, fail verification
  immediately (without a rotation they live for 6 hours);
- every stored refresh token becomes unreachable, because rows are keyed
  under the old token;
- the Lambda authorizer answers each client's old token with a **403**,
  which clients don't treat as a sign-in prompt, so each client goes back
  through the consent page once you reconnect it.

### Optional hardening + customization

**Optional: close port 8000.** Set `ORIGIN_URL` to route API Gateway through
a tunnel or reverse proxy that terminates on the instance and forwards to
`localhost:8000` (e.g., Cloudflare Tunnel), then set `MCP_PORT_CIDRS=none` to
block direct access. With that topology, bearer tokens never travel in
plaintext on any network segment — every network hop is HTTPS or
tunnel-encrypted, and the final proxy-to-server hop stays on loopback. A proxy
on a separate host forwarding plain HTTP would not qualify.
`BIND_ADDRESS=127.0.0.1` also publishes the container's port on loopback only,
which closes it on VPN interfaces such as Tailscale that the Lightsail
firewall does not filter. See
[`DEPLOY.md`](./DEPLOY.md#port-8000-hardening-optional).

**Optional: restrict SSH.** Set `SSH_CIDRS=none` to block public SSH and
reach the instance exclusively via a Tailscale WireGuard mesh (Tailscale
traffic bypasses the public-IP firewall). See
[`DEPLOY.md`](./DEPLOY.md#ssh-hardening-with-tailscale-optional).

**Optional: custom domain.** Set `CUSTOM_DOMAIN` + `CUSTOM_DOMAIN_CERT_ARN`
to serve the API Gateway on your own hostname instead of the auto-generated
execute-api URL (which stays active alongside it until
`DISABLE_EXECUTE_API_ENDPOINT=true` closes it). The ACM cert and DNS
records are managed outside SST — any DNS provider works. See
[`DEPLOY.md`](./DEPLOY.md#custom-domain-optional).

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
    A["init chain<br/>derive-env → setup-user (PUID/PGID) →<br/>check-auth → login →<br/>sync-setup → first sync"] --> B["svc-obsidian-sync<br/>(UID 1000)<br/>Obsidian Sync → /vault"]
    B --> C["svc-vault-mcp<br/>(UID 1000)<br/>MCP server :8000"]
    B -.->|shared volume| D[("/vault<br/>source of truth")]
    C -.->|shared volume| D
    C -.->|index, OAuth, models| E[("/data<br/>index.db + oauth.db + models/")]
    B -.->|sync state| F[("config volume<br/>/home/obsidian/.config")]
```

1. **Init chain** — `init-derive-env` (publishes boot-time defaults to every
   later stage via `/run/s6/container_environment/`: `VAULT_PATH` and
   `INDEX_DB_PATH`, relocated under `STORAGE_ROOT` when set, and `PUBLIC_URL`
   filled from the hosting platform's variable when unset — see "Single-volume
   layout" below) → `init-setup-user` (adjusts the `obsidian` user to
   PUID/PGID and fixes ownership of the vault and config directories, the
   index directory with the search models in it, and `/home/obsidian`) →
   `init-check-auth` (looks for the Sync token in the env var, then in the
   Sync client's own credential file on the config volume; with neither,
   the boot switches to [setup mode](#setup-mode) instead of stopping) →
   `init-obsidian-login` (`ob login`, with retries) → `init-setup-vault` (sets up the
   vault's Sync in the steps listed after this chain) → `init-first-sync`
   (one-shot `ob sync` run to _completion_, with retries; its five steps,
   failure branches included, are listed below). Any
   fatal init failure stops the container
   (`S6_BEHAVIOUR_IF_STAGE2_FAILS=2`) — the restart policy owns retry.

   `init-setup-vault` fails fast when `VAULT_NAME` is missing or `SYNC_MODE`
   fails to apply. Its steps, in order:

   1. `check-sync-vault` stops the boot, before anything is written, when the
      volume's Sync setup is for a different vault than `VAULT_NAME`.
   2. `ob sync-setup` with `--device-name`, then a check that the Sync client
      now uses `VAULT_NAME`'s vault.
   3. Optional sync-config settings.

2. **`svc-obsidian-sync`** — bidirectional Obsidian Sync
   (`ob sync --continuous`). Stores sync state in the config volume at
   `/home/obsidian/.config` (persists across restarts for incremental sync —
   critical for embedding ingestion).
3. **`svc-vault-mcp`** — MCP server. Drops to the same `obsidian` user, so
   both processes read/write the shared `/vault` volume. On startup: bootstraps
   memory templates if the memory folder
   doesn't exist, `MEMORY_ENABLED` is not `false`, and the server is not in
   `READONLY_MODE`, starts the file watcher, builds the FTS5 search index
   including those templates, then applies the changes the watcher saw while
   the index was built (see **Startup order** under [Indexing](#indexing)).

`svc-vault-mcp` declares `svc-obsidian-sync` in its `dependencies.d`, so the
MCP server starts only after the full init chain has finished and the sync
process has spawned. Two mechanisms with distinct jobs:

- **The longrun dependency gates startup order only.** It does not wait for
  sync health, and a later sync crash restarts just that service, not the
  MCP server.
- **`init-first-sync` keeps the first sync from deleting or overwriting
  files.** Five steps, in order:
  1. **Deletion-storm guard** (before sync runs): the container refuses to
     start when the Sync client's file record lists files but the vault has
     no content.
     - The record is `obsidian-headless/sync/<vaultId>/state.db` on the
       config volume. At startup, the Sync client pushes every recorded file
       that is missing from disk as a deletion.
     - Content is a regular file: any file at any depth with no dot-named
       path component, or any file inside `.obsidian/` except under the
       Sync client's own `.sync.lock/`.
     - Empty folders do not count, so a wipe that deletes files but keeps
       the folder tree still reads as empty. Dotfiles outside `.obsidian/`
       are not synced and do not count either.
     - A record that exists but cannot be read also stops the container.
     - No record means a fresh device, which downloads without deleting.
  2. **Pull-only edit guard** (once, before the attempts, in `pull-only`
     only): the step drops each queued download that would only bring back
     the version an edit made through Vault Cortex replaced. Applying the
     file-type setting on every boot queues downloaded files again, and a
     `pull-only` edit has no copy in Sync.
  3. **Filtered-out file queue** (before each attempt and once after the
     last): the step queues for download every file the Sync client knows
     is in the vault but has no local record of, so widening a filter
     can't delete them.
     - Most of these are files a filter (`SYNC_FILE_TYPES`,
       `SYNC_EXCLUDED_FOLDERS`, `SYNC_CONFIGS`) kept out, which the Sync
       client still remembers as part of the vault. Without the queue, it
       would treat each newly allowed file as deleted here and push the
       deletion to every device.
     - A queued file downloads before the Sync client looks for deletions,
       or is skipped if the filter still excludes it.
     - A file deleted through Vault Cortex that hasn't uploaded when the
       container restarts looks the same to the step, so it downloads again.
  4. **Sync succeeds**: the first sync runs to completion before any service
     starts. A one-shot sync stops at the first failed download, before its
     deletion scan.
  5. **Sync fails**:
     - FATAL when files are still queued for download and the Sync client's
       stored mode is two-way. Continuous sync retries a failed download
       with a backoff and runs its deletion scan meanwhile, which would
       delete those files everywhere.
     - FATAL when the memory bootstrap could still overwrite real files:
       the Sync client's stored mode is two-way, the memory layer is
       enabled, and the memory folder is absent. `pull-only` and
       `mirror-remote` never upload the templates, so they continue.
     - Otherwise warn and continue: the server starts while continuous sync
       keeps retrying.

On a fresh volume in two-way sync, the gate closes the memory-bootstrap race:
either the vault already holds the user's real `About Me/` files when the
server's bootstrap check runs, or the container refuses to start — so default
templates are never created over a syncing vault and never pushed upstream.
In `pull-only` and `mirror-remote`, templates written before the real files
arrive are never uploaded. Files arriving
through later continuous sync self-heal — the file watcher indexes them as
they land — and the memory-write
[shrink guard](#memory-layer-safety) remains defense-in-depth for
update/delete writes.

#### Setup mode

`init-check-auth` looks for the Obsidian Sync token in the order the Sync
client itself uses: `OBSIDIAN_AUTH_TOKEN`, then the client's credential file
(`<config home>/obsidian-headless/auth_token`). With neither, the boot enters
setup mode — the owner signs in to Obsidian from the browser instead of
running `get-sync-token` on their own computer.

```mermaid
flowchart TD
    A["init-check-auth"] -->|token found| B["normal boot:<br/>login → sync-setup →<br/>first sync → MCP server"]
    A -->|no token| C["setup mode"]
    B -->|token file keeps failing at login| C
    C --> D["/setup sign-in page<br/>on :8000"]
    D -->|owner signs in| E["token written<br/>to volume"]
    E --> F["container exits 1"]
    F -->|restart policy| A
```

1. `init-check-auth` publishes `SETUP_MODE=1` to
   `/run/s6/container_environment/`. The login, vault-setup, and first-sync
   steps skip.
2. `svc-obsidian-sync` holds its slot with `sleep` so `svc-vault-mcp` can
   start.
3. `svc-vault-mcp` runs `setup-server.ts` instead of `server.ts`.
   `/healthz` answers `{ ok: true, mode: "setup" }` within seconds (so a
   platform deploy goes live), `/setup` serves the sign-in page, browser
   GETs to any other path redirect to `/setup`, and API requests answer
   503 with the setup URL. When `RENDER_EXTERNAL_URL` or
   `RAILWAY_PUBLIC_DOMAIN` identifies the host, the page names that
   platform's settings tab wherever it tells the owner to find or fix a
   variable.
4. `POST /setup` checks `MCP_AUTH_TOKEN` first, then signs in through
   Obsidian's account API (the same request `ob login` makes, two-factor
   included).
5. Before writing the token, a pre-flight checks for settings that would
   crash the next boot:
   - `VAULT_NAME` is matched against the account's vault list.
   - For an end-to-end encrypted vault, `VAULT_PASSWORD` must be set, and
     Obsidian must accept the key derived from it (the same `/vault/access`
     check `ob sync-setup` makes).
   - A definite answer blocks: missing name, no match, Obsidian rejecting
     the key, or an encryption version the pinned Sync client does not
     support. When the list or the key check cannot be reached, sign-in
     proceeds and the boot chain reports any problem.
6. The token is written where the Sync client reads it (directory 0700,
   file 0600).
7. The setup server exits. `svc-vault-mcp/finish` finds the token, writes
   exit code 1 to `/run/s6-linux-init-container-results/exitcode`, and
   halts. The restart policy boots the container again — a normal boot,
   with the token on the volume. The exit code is 1 rather than 0 because
   Railway's default policy ("On Failure") treats 0 as finished.

`init-obsidian-login` tries `ob login` five times, with waits doubling
from 5 s, so a short Obsidian outage does not end the login. The Sync
client exits the same way for an outage and for a rejected token, so a
rejected token gets the same five tries. When the last one fails:

- A token from `OBSIDIAN_AUTH_TOKEN` stops the container: a sign-in on
  `/setup` writes only the file, which the env var overrides.
- A file-sourced token is kept: the script publishes `SETUP_MODE=1` and
  `SETUP_REASON=login-failed`, and the sign-in page tells the owner their
  saved login stopped working. A fresh sign-in overwrites the file, and
  the next restart retries it.

Once a token exists, `/setup` on the full server answers a static "already
set up" page. Switching accounts requires setting `OBSIDIAN_AUTH_TOKEN`,
which always wins over the file.

#### Single-volume layout

Hosted container platforms (Railway, Render)
allow one persistent volume per service, while the image's default
layout spans three mounts. Setting `STORAGE_ROOT=<dir>` makes
`init-derive-env` place everything under that one directory
(`STORAGE_ROOT` and `VAULT_PATH` must not contain `*`, `?`, or `[` —
rejected at startup because `find -path` treats them as wildcards):

- `$STORAGE_ROOT/vault` → `VAULT_PATH`
- `$STORAGE_ROOT/data/index.db` → `INDEX_DB_PATH` (OAuth state and the search models live beside it)
- `$STORAGE_ROOT/data/logs` → `LOG_DIR`
- `$STORAGE_ROOT/config` → `XDG_CONFIG_HOME` — the
  [XDG Base Directory](https://specifications.freedesktop.org/basedir-spec/latest/)
  variable for per-user config, `~/.config` when unset; obsidian-headless
  keeps its Sync login and device registration under
  `$XDG_CONFIG_HOME/obsidian-headless/`, and `init-setup-user` /
  `init-first-sync` read the `.applied-ids` record and the Sync client's
  own state there

Derivation never overrides a variable that is already set to a non-empty
value. `LOG_DIR=none` turns log files off; the sentinel exists because every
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
required-variable error fires as usual. The derivations live in one pure
script, `print-derived-env`, which `init-derive-env` runs at boot and the unit
tests run directly under `sh`.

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

A platform qualifies only if it starts the image's entrypoint as PID 1 —
s6-overlay v3 refuses to run as a child of a platform-injected init
(`s6-overlay-suexec: fatal: can only run as pid 1`). Both platforms above
do; the probe is a deploy with no variables set, which must reach the
container's init scripts rather than fail in s6. With no Sync token,
`init-check-auth` selects setup mode.

`cli/src/rules/__tests__/templates.test.ts` pins `render.yaml` to the published
image, to the fixed values above (`PORT`, `STORAGE_ROOT`, `DEVICE_NAME`), to
the image's own defaults for the optional settings it pre-fills
(`MEMORY_ENABLED`, `EMBEDDING_ENABLED`, `READONLY_MODE`, `FILE_TOOLS_ENABLED`,
`SYNC_MODE`, `CONFLICT_STRATEGY`, `SYNC_EXCLUDED_FOLDERS`, `SYNC_FILE_TYPES`), and to
leaving the boot-derived variables unset.

The local target (`:latest`) skips all of this — no s6, no sync; tini runs
the MCP server as PID 1's only child.

### Docker runtime hardening

The runtime image (`Dockerfile`) minimizes the attack surface:

| Measure                        | What it does                                                                                                                                                                                                                                         |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Multi-stage build              | Build deps (`python3`, `make`, `g++`) stay in the build stage — never enter the runtime image                                                                                                                                                        |
| Digest-pinned base             | `node:24-trixie-slim@sha256:...` — reproducible builds, no tag-mutation supply-chain risk; trixie because better-sqlite3's linux-arm64 prebuild needs glibc >= 2.38                                                                                  |
| Non-root processes             | Local target: `USER node` (UID 1000). Remote target: s6 `/init` is PID 1 as root, both services drop to `obsidian` (UID 1000, PUID/PGID-adjustable) via `s6-setuidgid`                                                                               |
| PID 1 init                     | Local: `tini` forwards SIGTERM so SQLite WAL closes cleanly and reaps zombies. Remote: s6-overlay's `/init` does the same plus process supervision                                                                                                   |
| Package-manager removal        | `npm`, `npx`, `corepack`, `yarn` stripped from both targets — reduces CVE surface. `obsidian-headless` is installed under `/opt/obsidian-headless` from a sha512-pinned lockfile (`npm ci`)                                                          |
| Debian security fixes          | `apt-get upgrade` at build time covers the node-image rebuild window                                                                                                                                                                                 |
| Log rotation (Compose)         | `max-size: 10m`, `max-file: 3` — prevents disk exhaustion                                                                                                                                                                                            |
| Explicit proxy trust (Express) | `trust proxy` = `TRUST_PROXY_HOPS` (default 0 — direct exposure); the `Forwarded` header is honored only under a non-zero `TRUST_FORWARDED_HOPS` — injected forwarding headers can't spoof the client IP (OAuth rate-limit bucket key, request logs) |
| `Object.freeze` on config      | Prevents accidental mutation of the loaded `VaultConfig` — defense against programming errors                                                                                                                                                        |

### Durability

Four layers cover different failure classes:

| Layer                                 | What it does                                                                                                                | Where                         |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| App-level `protect: true`             | Refuses `sst remove` and `sst dev` on the stage before any resource is touched                                              | `sst.config.ts` `app()`       |
| Resource-level `protect: true`        | Refuses any Pulumi op that would destroy or replace the Instance                                                            | `sst.config.ts` instance opts |
| Resource-level `retainOnDelete: true` | If SST does decide to delete (`sst remove` once `protect` is cleared), orphan the AWS resource instead of destroying        | `sst.config.ts` instance opts |
| Lightsail auto-snapshot (`addOn`)     | Daily disk image at 03:00 UTC, 7-day rolling retention. Captures the full boot disk including ad-hoc SSH-installed packages | `addOn` on the Instance       |

The auto-snapshot is the only one that protects against AWS-side events
(hardware failure, AZ outage) and against in-VM mistakes (fat-finger
`rm -rf`, container compromise). The IaC seatbelts only protect against
Pulumi-driven replacement and `sst remove`.

Restore procedures, the intentional-replace flow (unprotect → deploy →
re-protect, e.g. for a bundle upgrade), SST state reconciliation,
and auth implications post-restore live in [`RECOVERY.md`](./RECOVERY.md).

### Data integrity

The vault is source of truth — every write path is built to prevent
corruption, not just errors. These patterns complement the authentication,
Docker hardening, and durability seatbelts above.

#### File I/O safety

- **Atomic writes** (`atomicWriteFile` in `vault-filesystem.ts`):
  write-to-temp-then-rename. The target is never truncated — the
  Obsidian Sync process sees either old content or new content, never a
  0-byte or partial write. The temp file is `.<UUID>.tmp` in the note's
  folder:
  - hidden: Obsidian Sync and the file watcher skip dot-prefixed names,
    so neither opens it;
  - 41 bytes whatever the note's name, so a note named near the
    filesystem's per-name limit still saves;
  - on the note's filesystem, so the rename (or the hard link of an
    exclusive create, below) stays atomic;
  - created with the target's permission bits, so an edit keeps a private
    file private and a script executable (the process umask still applies).

  A `catch` in `atomicWriteFile` removes the temp file after a failure. A
  `finally` in `publishStagedFileExclusive`, the step every staged exclusive
  create publishes through, removes it after every call, because after a
  link it is a second name for the new file.

- **Exclusive atomic creates** (`atomicWriteFileExclusive`): uses
  `link()` for POSIX no-clobber semantics — fails atomically with
  `EEXIST` if the target already exists, closing the TOCTOU race on
  a move's destination. On Windows-drive bind mounts, where
  hard links aren't supported, it reserves the target with a `'wx'` create,
  then renames the staged temp file over that empty placeholder.
- **Per-file mutex** (`file-write-lock.ts`): three modes sharing one
  lock map. `withFileLock` (serializing) queues writes behind the
  previous write on the same path — used by memory-store where
  append/delete must read inside the lock. `withExclusiveFileLock`
  (fail-fast) rejects immediately if a write is in progress — used by
  patch/replace/write where callers work from stale state.
  `withExclusiveMultiFileLock` (all-or-nothing fail-fast) acquires all
  locks in one synchronous tick — used by the mover, which must lock the
  source, destination, and every backlink source for the whole
  read-plan-write span. The trash move and the cleanup in
  `trash-sweeper.ts` share one serializing key for the whole `.trash/`
  domain.
- **Properties-block guard** (`frontmatter.ts`): every rewrite refuses a
  note whose properties block it cannot keep, and every other write either
  keeps the block as written or checks its result before it reaches disk,
  so no write silently drops a block's properties.
  [Vault read/write](#vault-readwrite) gives the full rules and the
  repair path.
- **Trash handling** (`moveToTrash` in `vault-filesystem.ts`,
  `trash-sweeper.ts`): a delete under Obsidian's `system` (default) or
  `local` trash setting moves the note or file into `.trash/` and never
  overwrites an existing trash copy. The server records `system` moves with the
  trashed file's identity, and its daily retention sweep deletes only
  those recorded files once they pass `TRASH_RETENTION_DAYS`. Before
  deleting, it checks that the file still sits inside `.trash/` and is
  still the unchanged file it trashed, so a corrupted record, a symlink,
  or an entry Obsidian later trashed under the same name is left alone.
  - A name already taken in `.trash/` gets Obsidian's suffixes (`Plan 1.md`,
    `Plan 2.md`, …); after `TRASH_NAME_SUFFIX_LIMIT` (100) numbered names the
    delete fails.
  - The setting is read from `.obsidian/app.json` on every delete
    (`trash-config.ts`), except on a server running Obsidian Sync, where a
    delete is always permanent and Sync's version history is the recovery
    path. A missing file, or a missing or unknown `trashOption`, means
    `system`; a file that exists but cannot be read or parsed refuses the
    delete, because a `system` fallback could let the sweep remove a note
    the user set to keep.
- **Verify-then-preflight-then-commit move** (`mover.ts`): under the
  lock, a move first scans notes and Canvas files for backlinks the
  search index missed (closing a lag race). The scan skips a file it
  cannot read, or a Canvas file whose JSON it cannot parse, with a
  warning, so such a file aborts the move only when the index lists it as
  a backlink. A note whose
  properties block is not valid YAML is scanned for its body links. When
  the scan finds new linking notes, the move releases the lock, adds them
  to the lock set and scans again, up to `MAX_BACKLINK_VERIFY_RETRIES` (3)
  retries; if new ones still appear, it aborts with nothing written. The
  move then reads every affected file and computes every rewrite _before_
  touching anything. If any read fails, no file is mutated. Destination is
  written first via exclusive create; source is deleted last — a failure
  at any step leaves both copies rather than losing content.
- **Content-hash gating** (`search-index.ts`): SHA-256 per chunk. Only
  changed content re-embeds on both incremental updates and full rebuilds.
  Each chunk's hash is saved in the same transaction as its vector, so a
  crash can never mark a chunk as embedded while its vector is missing; the
  gating is a correctness guarantee, not just a performance one.
- **Symlink safety** (`filterValidSymlinks` in
  `utils/filter-valid-symlinks.ts`): broken symlinks and symlinks to
  non-file targets are filtered from directory listings before indexing
  or tool output. Bounded concurrency (16).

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
    file watcher, and index rebuild — one definition of "hidden", every
    layer ("one rule, every layer", like `assertPathHasExtension`).
  - The internal `.obsidian/` config readers (`daily-notes.ts`,
    `task-format-config.ts`, `trash-config.ts`) deliberately bypass this
    guard via direct `readFile`.
- **`resolveStoredPath()`** (`vault-filesystem.ts`): the same checks with
  `\` kept as a character, for names read from the vault: listing stats,
  backlink scans and sources, a move's source in its listed spelling, folder
  pruning, and `readAsset`, which serves
  PDF indexing and `vault_read_file` once `asset-operations.ts` has read the
  caller's `\` as `/`. PDF indexing calls `readAsset` directly, so the
  stored-entry checks below do not walk it.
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
  - The walk reads each existing segment's device and inode with `lstat`,
    so a symlink is judged as the link. A name the parent folder lists
    exactly is the stored name; otherwise the listed names are compared by
    identity, case-fold-equal ones first, until a visible name matches.
  - A hidden match counts only when no visible name carries the identity,
    because a save links a dot-prefixed temp file to its target
    (`atomicWriteFileExclusive`).
  - A segment that does not exist yet, sits under a file or is longer than
    the filesystem allows keeps its requested spelling, and so does every
    segment after it; the operation then creates it or refuses it with its
    own error.
  - An existing spelling that no listed name carries is refused with an
    `ENOENT`-form message: the entry moved during the walk, or the mount
    reports inode 0, which matches nothing. A failed listing propagates.
  - It costs one folder listing per existing segment; the identity scan
    runs only for a spelling the folder does not list.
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
- **Memory file name rejection** (`memory-store.ts`):
  `memoryFilePath()` rejects `/` and `\` in memory file names — a name
  like `../../outside` cannot escape the memory directory — and hidden
  names (memory paths are built via `join`, bypassing `resolveSafePath`'s
  hidden-path guard). A name whose stored name is hidden gets the same
  refusal (see Stored-entry checks).
- **Protected paths** (`isProtectedPath()`, shared by delete and move)
  block deleting notes and files in, moving notes and files out of, and
  moving notes and files into the configured folders:
  - The folders are `PROTECTED_PATHS`, or by default `MEMORY_DIR` plus the
    daily notes folder (`DAILY_NOTES_FOLDER`, then
    `.obsidian/daily-notes.json`, then `Daily Notes`). A vault-root or blank
    daily folder setting adds none.
  - The canonical vault-relative path is compared against folder settings
    that are canonical as well (`vaultFolderName` for the environment
    settings, `normalizeFolderSetting` in `vault-paths.ts` for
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
  how to fix a properties-block refusal — no stack traces. A buggy tool
  never crashes the server. The prompts' fallback messages carry the same
  remedy sentence.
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
  caller's input. The `tool_error`, `prompt_error` and
  `pdf_page_render_failed` logs, and the logs of PDFs the search index or
  file watcher cannot read, keep the message
  and the cause of a wrapped error (`describeErrorForLog`).
- **Memory file read failures** (`memory-store.ts`): a failed read of a
  memory file is rethrown as "cannot read memory file …" with the
  vault-relative path and no Node error code, so the tool boundary adds no
  coded remedy. A read of a file name longer than the filesystem allows
  surfaces under this message, not as `ENAMETOOLONG`.
- **In-lock existence checks**: `deleteCanonicalPath` (behind `deleteNote` and
  `deleteAsset`) and `moveNoteOrFile` (behind `moveNote` and `moveFile`)
  check existence inside the lock, so a missing note or file returns the
  "not found" error the tools document instead of Node's ENOENT text.
- **Graceful shutdown** (`server.ts`): SIGTERM handler drains in-flight
  requests with a 10-second force-exit fallback, so a write is never
  interrupted mid-rename.
- **Request bodies** (`src/http-error-middleware.ts`): `POST /mcp` parses
  JSON up to 5 MB only after the token check, so a request without a valid
  token is refused before its body is read. A malformed or oversized body
  gets its 4xx and a one-line warning; other failures answer 500 and log
  their stack.
- **Log size** (`src/logger.ts`): the logger caps every string it logs, so
  no request value can bloat a line, and stops writing a day's file at
  `LOG_MAX_DAILY_MB` until midnight.
- **Log write failures** (`src/logger.ts`): if the log file or folder
  cannot be written, read or pruned, file logging stops with one console
  warning and the server keeps running.

#### Memory layer safety

- **First-sync gate** (`:remote` image): the init chain runs the first
  Obsidian Sync to completion before the server starts, so in two-way sync
  the memory bootstrap can never race an incoming sync. `pull-only` and
  `mirror-remote` never upload its templates — see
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
  `memory-store.ts`): `updateMemory` refuses to create a section whose name
  differs from an existing H2 heading only by an HTML-entity slip, a typo
  within a length-scaled edit budget, or spacing ("section not created"),
  so entries do not split across near-identical headings. Names
  that differ only in their digits ("2025" vs "2026") count as different.
- **Line-break rejection**: entry text, date, and section name all reject
  `\r` and `\n` — a multiline entry would corrupt the dated-bullet format
  and evade the duplicate guard.
- **Serializing locks**: `withFileLock` (serializing mode) ensures
  concurrent appends to the same memory file execute one at a time.
- **Ambiguity guard on delete**: `deleteMemory` refuses to delete when
  more than one line matches — forces the caller to disambiguate rather
  than silently deleting the wrong entry.

## Cost

**Local-only** is free — Docker on your machine, vault bind-mounted. No VPS, no Sync subscription.

**Remote** adds a VPS (the reference deployment uses Lightsail) and [Obsidian Sync](https://obsidian.md/sync) ($4 USD/mo). The server runs on modest hardware — a 2 GiB instance handles full semantic search for a typical vault (~1,000 notes); 4 GiB adds headroom for concurrent ONNX inference and larger vaults. Skip semantic search entirely (`EMBEDDING_ENABLED=false`) and even smaller instances work — the keyword-only footprint is under 200 MiB without a running PDF text child. PDF extraction adds a child process with [separate allocation limits](#files). Embeddings are generated locally by in-process ONNX models (~59 MB total) — no external API, no per-query cost.

| Component          | Cost                                               |
| ------------------ | -------------------------------------------------- |
| Lightsail instance | $12/mo (1 vCPU / 2 GiB) or $24/mo (2 vCPU / 4 GiB) |
| Auto-snapshots     | ~$0.50–1.50/mo (used disk × $0.05/GB-month)        |
| API Gateway        | <$1/mo                                             |
| Obsidian Sync      | $4 USD/mo                                          |
| **Total**          | **~$17–29/mo**                                     |

Any VPS with comparable specs works — the table above prices the Lightsail reference deployment.

## Key Decisions

| Decision                                    | Rationale                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lightsail over ECS                          | $12–24 vs ~$50+. Single-user server.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| API Gateway over Caddy                      | Free HTTPS URL without a custom domain, SST native, and per-route auth (OAuth endpoints and `/healthz` pass through, a Lambda authorizer validates every other route). Tradeoff: 10-minute idle timeout on HTTP connections can cause `Connection closed` on first call after idle.                                                                                                                                                                                                                                                                                                               |
| Obsidian Sync over git-based sync           | Bidirectional real-time sync to all devices, automatic conflict resolution, no manual push/pull. Tradeoff: dependency on Obsidian's proprietary cloud service.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Single image over a separate sync container | The two processes have shared fate through `/vault` — the MCP server without sync serves a stale vault; sync without the server serves nothing — so a single supervised container is the semantically honest packaging, not a convenience bundle. One image also means one repo, one CI, one version, and no Compose requirement for users (`docker run`/Podman/nerdctl all work). The `local` target runs the MCP server under tini and starts the managed PDF text child when needed.                                                                                                           |
| OAuth 2.1 + static token                    | OAuth 2.1 (PKCE) for browser-capable clients — automatic token refresh, no `MCP_AUTH_TOKEN` in client config after consent. Static bearer token for CLI tools and scripts where a browser flow isn't practical. Both pass through independent Lambda and Express checks using the same HMAC key.                                                                                                                                                                                                                                                                                                  |
| Custom JWT over JWT libraries               | Small HS256 implementation vs 200KB+ library bundle. Lambda authorizer stays tiny. Constant-time comparison prevents timing attacks. Acceptable for a single-algorithm use case.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| JWT over opaque tokens                      | Verifiable at Lambda edge without shared state. HS256 with MCP_AUTH_TOKEN.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 60-day sliding refresh                      | Active clients never re-auth; leaked tokens bounded. Standard OAuth practice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Auto-snapshot (`addOn`)                     | Native Lightsail primitive over hand-rolled cron + S3. Daily, 7-day retention, captures full boot disk including SSH-installed state.                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Pulumi `protect` + `retainOnDelete`         | IaC seatbelt over `replaceOnChanges` gymnastics. Intentional replaces require explicit unprotect — the friction is the feature.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Debian slim over Alpine                     | `onnxruntime-node` (bundled by `@huggingface/transformers` for local embeddings) requires glibc. Alpine uses musl — no musl build exists. Hard architectural constraint, not a preference.                                                                                                                                                                                                                                                                                                                                                                                                        |
| SQLite FTS5                                 | The [personal-scale, zero-services](#design-constraints) constraint applied to search — embedded in-process, no search service to run.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| sqlite-vec over pgvector/Pinecone           | Vectors live alongside FTS5 in the same SQLite database — loaded as an extension into the same connection (`sqliteVec.load(db)`), not a separate datastore or service. No network hop, no second process, no API key. Keeps vector search inside the [personal-scale, zero-services](#design-constraints) constraint.                                                                                                                                                                                                                                                                             |
| chokidar                                    | Node-native, same process as SQLite. Embedding hook for vector index updates.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Streamable HTTP                             | Current MCP spec (2025-11-25). SSE is deprecated.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 405 on `GET /mcp` (no standalone stream)    | The server never sends server-initiated messages, so the optional GET-opened SSE stream would only ever sit idle until an upstream proxy timeout kills it — surfacing as gateway 5xx noise in monitoring. The Streamable HTTP spec explicitly allows servers that don't offer the stream to reject the GET with 405 (`Allow: POST, DELETE`). Clients fall back cleanly; POST responses still stream per request.                                                                                                                                                                                  |
| GHCR over ECR                               | GITHUB_TOKEN auth, no AWS IAM for images.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Express 5 over Fastify/Hono                 | Ecosystem maturity, middleware compatibility. Express 5's native async error handling eliminated wrapper boilerplate. MCP SDK reference implementation uses Express.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Atomic writes + per-file mutex              | MCP handlers are concurrent — two tools could write the same file. Write-to-tmp-then-rename prevents partial writes; `link()` no-clobber (`atomicWriteFileExclusive`) closes the TOCTOU race on moves. Per-file mutex prevents conflicting operations: fail-fast for intent-based writes (patch/replace), serializing for read-inside-lock writes (memory append). Multi-file locking (`withExclusiveMultiFileLock`) covers moves, which must lock the moved path, its destination and every backlink source as one unit. (→ [Data Integrity](#data-integrity))                                   |
| Factory over class                          | Functional style. Closure holds db ref, no `this`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `type` over `interface`                     | Uniform syntax — `type` handles unions, intersections, tuples, mapped types, and object shapes; `interface` only handles objects, so you'd need both anyway. No accidental declaration merging (interfaces with the same name silently merge — a library augmentation feature that's a footgun in application code). Negligible performance difference in practice.                                                                                                                                                                                                                               |
| Hybrid search over LightRAG                 | 30% of natural-language queries fail on FTS-only (vocabulary mismatch), while vector-only loses precision on exact terms and technical jargon — hybrid keeps both strengths. LightRAG requires a ≥32B LLM for entity extraction (far too heavy for a VPS), and the vault's wikilinks already encode a hand-authored knowledge graph. [qmd](https://github.com/tobi/qmd) demonstrated the lightweight pattern — FTS5 + sqlite-vec + RRF in a single SQLite file — and vault-cortex applies it with far lighter ONNX models; opt-out via `EMBEDDING_ENABLED=false` with graceful FTS-only fallback. |
| RRF fusion (k=60)                           | Merges FTS keyword and vector similarity ranked lists by rank position, not score — BM25 scores and cosine distances are on incomparable scales, so any score-based combination would need normalization. Small top-rank bonuses reward results that either system placed highly. Validated at 8/9 on the vocabulary-mismatch evaluation, ~8ms added latency. Inspired by [qmd](https://github.com/tobi/qmd).                                                                                                                                                                                     |
| Position-aware blending over full reranker  | RRF alone bridged vocabulary gaps but missed intent-heavy queries; a pure reranker sort fixed those but over-prioritized topical relevance, demoting structurally correct results — both scored 8/9. Blending the two scores with position-dependent weights (top retrieval hits protected, lower ranks reranker-led — weights in [Hybrid Search](#hybrid-search)) was the only approach that scored 9/9 with 0 regressions, at ~200ms added latency. Opt-out via `RERANK_MODE=none`.                                                                                                             |
