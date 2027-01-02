<p align="center">
  <img src="./assets/banner.svg" width="720" alt="Vault Cortex">
</p>

<div align="center">

[![CI](https://img.shields.io/github/actions/workflow/status/aliasunder/vault-cortex/ci.yml?branch=main&logo=github&label=CI&cacheSeconds=43200&v=2)](https://github.com/aliasunder/vault-cortex/actions/workflows/ci.yml)
[![Gitleaks](https://img.shields.io/github/actions/workflow/status/aliasunder/vault-cortex/gitleaks.yml?branch=main&logo=github&label=Gitleaks&cacheSeconds=43200&v=2)](https://github.com/aliasunder/vault-cortex/actions/workflows/gitleaks.yml)
[![Trivy](https://img.shields.io/github/actions/workflow/status/aliasunder/vault-cortex/trivy.yml?branch=main&logo=github&label=Trivy&cacheSeconds=43200&v=1)](https://github.com/aliasunder/vault-cortex/actions/workflows/trivy.yml)
[![GitHub Release](https://img.shields.io/github/v/release/aliasunder/vault-cortex?cacheSeconds=43200&v=1)](https://github.com/aliasunder/vault-cortex/releases)
[![npm](https://img.shields.io/npm/v/vault-cortex?logo=npm&label=npm&cacheSeconds=43200&v=1)](https://www.npmjs.com/package/vault-cortex)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/aliasunder/vault-cortex/badge)](https://scorecard.dev/viewer/?uri=github.com/aliasunder/vault-cortex)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/14162/badge)](https://www.bestpractices.dev/projects/14162)
[![Ask DeepWiki](./assets/deepwiki-badge.svg)](https://deepwiki.com/aliasunder/vault-cortex)
[![vault-cortex MCP server](https://glama.ai/mcp/servers/aliasunder/vault-cortex/badges/score.svg)](https://glama.ai/mcp/servers/aliasunder/vault-cortex)

</div>

**Vault Cortex** is a standalone MCP server that gives any AI agent **hybrid search, task management, structured memory, and read/write access** to your [Obsidian](https://obsidian.md) vault, from your laptop or your phone. Your vault becomes a persistent workspace where agents search your notes, reason over them, and write back what they learn. No plugins, no running Obsidian, no separate bridge. Run it on a remote server with Obsidian Sync, and the same vault is accessible from your phone, claude.ai, or any remote MCP client, secured with OAuth 2.1. Deploy it with one click or self-host it; either way, the vault is always yours.

**Contents** — [What you get](#what-you-get) · [Quick Start](#quick-start) · [One-click Deploy](#remote-access-from-anywhere) · [How It Works](#how-it-works) · [Hybrid Search](#hybrid-search) · [Memory](#memory) · [Tasks](#tasks) · [Files](#files) · [Templates](#templates) · [Version History](#version-history) · [Tools](#tools) · [Prompts](#prompts) · [Properties](#properties) · [Configuration](#configuration) · [Daily Notes](#daily-notes) · [Data Integrity](#data-integrity) · [Authentication](#authentication) · [Deployment Options](#deployment-options) · [Community Deployments](#community-deployments)

## What you get

<table align="center">
  <tr>
    <td align="center"><strong>Search the vault</strong></td>
    <td align="center"><strong>Reason over notes</strong></td>
    <td align="center"><strong>Write back to Obsidian</strong></td>
  </tr>
  <tr>
    <td><img src="./assets/demo-remember.gif" width="240" alt="Ask Claude about a past trip — it searches the vault and recalls the route, cities, and highlights"></td>
    <td><img src="./assets/demo-reason.gif" width="240" alt="Ask what went wrong — Claude synthesizes lessons from session logs and itinerary notes"></td>
    <td><img src="./assets/demo-writeback.gif" width="240" alt="Save lessons learned to the vault, update travel preferences, then see both in Obsidian"></td>
  </tr>
</table>

<p align="center"><em>All three demos run on Claude mobile. The vault is on a remote server, not the phone.</em></p>

- **[Remote access](#remote-access-from-anywhere)** — works from your phone, a remote server, or any MCP client via OAuth 2.1. One click on Render or Railway gets you there with no server to manage; a VPS works too.
- **[Plugin-free](#how-it-works)** — Obsidian doesn't need to be running. The server works directly with `.md` files on disk. Headless sync keeps the vault current.
- **[Hybrid search](#hybrid-search)** — FTS5 keyword matching + vector semantic similarity via RRF fusion, refined by cross-encoder reranking for intent-heavy queries. Keywords stay precise on exact terms and jargon; vectors find notes, tasks, and tags even when your words differ from the vault's. Every model runs inside the server, with no external API.
- **[Structured memory](#memory)** — dated, append-only entries accumulate into a personal knowledge layer, auto-initialized for AI personalization. Topic recall answers "what do I think about X?" with the current take and the dated history behind it — evolution included.
- **[Tasks](#tasks)** — [Kanban](https://community.obsidian.md/plugins/obsidian-kanban)-aware task queries and updates: triage by topic, status, dates, or priority, then complete, reprioritize, or move tasks between lanes in one call. Completing a recurring task spawns its next occurrence. Parses both [Tasks plugin](https://publish.obsidian.md/tasks/) emoji and [Dataview](https://blacksmithgu.github.io/obsidian-dataview/) inline-field formats.
- **[Obsidian-native](#properties)** — understands frontmatter, wikilinks, tags, headings, and [daily notes](#daily-notes). The agent can [read just one section](#tools) of a long note, edit a single line or property in place, and move notes and files without breaking the links to them, even while Obsidian is closed. The link graph is there too: backlinks, outgoing links, and orphan detection across the vault.
- **[Files](#files)** — read the vault's non-markdown files too: images arrive as actual images (shrunk to fit when needed), PDFs as structured text or rendered pages, canvases as readable outlines, data files, HTML pages, and scripts as text. Canvases, Bases, and other text files can be written back, and small images and PDFs can be saved; with upload links on, an agent that can run `curl` saves larger ones. Any non-markdown file can be deleted or moved.
- **[Version history](#version-history)** — every change an agent makes is recorded, with the name its app gave. For 30 days the agent can list what changed, read a note as it was, and put the earlier text back, even for a note it deleted, with or without Obsidian Sync.
- **[On your terms](#configuration)** — make the whole server read-only, [give the agent only part of your vault](#data-integrity), switch off any tool, or protect folders from deletes and moves. For a vault that isn't in English, you can [swap the search models](#search-in-another-language).
- **[Guided workflows](#prompts)** — built-in prompts for vault health, memory review, and daily reconciliation — assembled from live vault data each time.

**Tested across a 15-day trip through Europe.** 30+ sessions from a phone, 216 tool calls, zero laptop access needed. Writes in one session were immediately available in the next, across cities and days.

---

## Quick Start

**Want an AI agent to lead you through this?** [Paste one line](#let-your-ai-agent-set-it-up) into Claude Code, Cursor, or any agent that can run commands on your computer.

### Local (2 minutes — Docker + your vault folder)

**Prerequisites:** [Docker](https://docs.docker.com/get-docker/) (or a Docker-compatible runtime, e.g. OrbStack, Colima, Podman), [Node.js](https://nodejs.org/en/download) >= 22.12 (only for the CLI — the server itself runs in Docker), and an Obsidian vault (or any folder of `.md` files).

```bash
npx vault-cortex@latest init
```

That's it — the CLI asks for your vault path, writes the config files and the MCP token (`MCP_AUTH_TOKEN`) to a new `vault-cortex` folder, starts the server, and prints the token with the steps to connect an app ([CLI reference →](./cli/)). To see the token again later, run `npx vault-cortex@latest get-auth-token` from the folder you ran `init` in.

<p align="center"><img src="./assets/demo-cli-init.gif" width="720" alt="npx vault-cortex@latest init — the interactive setup wizard picks a mode, finds your vault, offers the optional settings, generates the config, and starts the server"></p>

**Set up with the CLI?** It manages the server from here on — `configure`, `upgrade`, `start`, `restart`, `logs`, `down`, `list`, `member`, `get-auth-token` ([CLI reference →](./cli/)).

<details>
<summary><strong>Manual setup</strong> (no Node.js needed)</summary>

```bash
# 1. Get the quickstart files
curl -O https://raw.githubusercontent.com/aliasunder/vault-cortex/main/deploy/local/docker-compose.yml
curl -O https://raw.githubusercontent.com/aliasunder/vault-cortex/main/deploy/local/.env.example

# 2. Configure
cp .env.example .env
# Edit .env — set MCP_AUTH_TOKEN (openssl rand -hex 32) and VAULT_PATH

# 3. Start
docker compose up
```

</details>

**Used the manual setup?** Stick with Compose for updates too (`docker compose pull && docker compose up -d`) — the CLI and Compose manage the container independently.

**[Full local guide →](./deploy/local/)** (includes [Windows setup](./deploy/local/#windows-docker-desktop))

### Remote (access from anywhere)

Your vault on a server, kept current by Obsidian Sync, reachable from any MCP client. This is the setup claude.ai and your phone connect to, and it keeps working while your laptop is closed.

Every remote setup asks for your vault name and, if your vault is encrypted, its password.

- **One click (Render or Railway):** you also give your timezone. The platform handles HTTPS, restarts and persistent storage, and generates the MCP token. The **Your URL and token** section of the [Render](./deploy/render/README.md#your-url-and-token) or [Railway](./deploy/railway/README.md#your-url-and-token) guide shows where to find the token.
- **Your own server:** the CLI also asks for your public URL, offers to sign in to Obsidian Sync for you, and generates the MCP token; [HTTPS](./deploy/remote/#https-access) is yours to set up before you run the CLI.

| **Setup**      | Railway                                                                                                                                                                             | Render                                                                                                                                                  | Self-hosted                                                  |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| **Start**      | [![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/vault-cortex?referralCode=_ldHIU&utm_medium=integration&utm_source=template&utm_campaign=generic) | [![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/aliasunder/vault-cortex) | **[CLI setup →](#self-hosted-your-own-vps)**                 |
| **Account**    | [Railway](https://railway.com) on the Hobby plan or higher — the 5 GB volume for your vault copy and search index is included                                                       | [Render](https://render.com) with a card on file                                                                                                        | A VPS with [Docker](https://docs.docker.com/engine/install/) |
| **Cost**       | Usage-metered: typically $20–30 USD/mo for a personal vault — a little under Render for a quiet vault, a little over for a busy one                                                 | Flat: about $26 USD/mo for the Standard instance (2 GB) and 5 GB disk, billed by the second                                                             | Whatever your VPS costs                                      |
| **Pick it if** | You want the easier start — the template lands you in a configured project                                                                                                          | You want a flat, predictable bill                                                                                                                       | You already run a server or want full control                |
| **Guide**      | **[Railway guide →](./deploy/railway/)**                                                                                                                                            | **[Render guide →](./deploy/render/)**                                                                                                                  | **[Remote guide →](./deploy/remote/)**                       |

All three need an [Obsidian Sync](https://obsidian.md/sync) subscription ($4 USD/mo).

**The setup page.** Deploy without an Obsidian Sync token, and opening the server's URL in a browser lands on a sign-in page. Enter your Obsidian account credentials once (two-factor supported), and the server keeps only the Sync token Obsidian returns, then restarts and downloads your vault.

<p align="center"><img src="./deploy/img/setup-sign-in.jpg" width="440" alt="The Connect Obsidian Sync setup page with MCP token, email, and password fields"></p>

<p align="center"><em>The sign-in page, gated by your MCP token. Each deploy guide walks through the full flow.</em></p>

#### Self-hosted: your own VPS

The [Vault Cortex CLI](./cli/) sets up the same container on any Linux box you run. The CLI needs Node.js >= 22.12, and the server itself runs in Docker. You manage the server, the image, and updates.

```bash
# On your VPS:
npx vault-cortex@latest init --mode remote
```

That's it — the CLI asks its questions and starts the server ([CLI reference →](./cli/)).

**Set up with the CLI?** It manages the server from here on — `configure`, `upgrade`, `start`, `restart`, `logs`, `down`, `list`, `member`, `get-auth-token` ([CLI reference →](./cli/)).

<details>
<summary><strong>Manual setup</strong> (no Node.js needed)</summary>

```bash
# On your VPS:
mkdir -p /opt/vault-cortex && cd /opt/vault-cortex
curl -O https://raw.githubusercontent.com/aliasunder/vault-cortex/main/deploy/remote/docker-compose.yml
curl -O https://raw.githubusercontent.com/aliasunder/vault-cortex/main/deploy/remote/.env.example
cp .env.example .env
# Edit .env — set MCP_AUTH_TOKEN, PUBLIC_URL, VAULT_NAME (OBSIDIAN_AUTH_TOKEN optional — /setup handles it)
docker compose up -d
```

Left `OBSIDIAN_AUTH_TOKEN` empty? The sign-in form sends your Obsidian password to the server, so set up [HTTPS](./deploy/remote/#https-access) first, then sign in at `<PUBLIC_URL>/setup` ([full walkthrough →](./deploy/remote/#sign-in-to-obsidian-sync)).

</details>

**Used the manual setup?** Stick with Compose for updates too (`docker compose pull && docker compose up -d`) — the CLI and Compose manage the container independently.

### Let your AI agent set it up

Paste this into Claude Code, Cursor, or any agent that can run commands on your computer:

```text
Install Vault Cortex for me. Download this guide with curl, read all of it, then follow it: https://raw.githubusercontent.com/aliasunder/vault-cortex/main/llms-install.md
```

The agent asks which apps and devices you want to use, suggests the setup that fits, runs what it can on your computer, and leads you through the rest until your apps are connected. You type your passwords and the MCP token yourself, never in the chat.

### Connect your MCP client

| Setup                    | Server URL                                                                                |
| ------------------------ | ----------------------------------------------------------------------------------------- |
| **Local**                | `http://localhost:8000/mcp`                                                               |
| **Remote (one-click)**   | `https://<host>/mcp` — `<host>` is the domain Render or Railway shows on the service page |
| **Remote (self-hosted)** | `<PUBLIC_URL>/mcp`                                                                        |

Add the server URL in any MCP client — Claude Code, Claude Desktop, Cursor, OpenCode, or any other. OAuth clients open a consent page in your browser — approve with your `MCP_AUTH_TOKEN`, and the client handles token renewal from then on. Clients without OAuth (MCP Inspector, scripts) send the token directly as an `Authorization: Bearer` header.

**Claude Code:** add the server, with your setup's URL from the table, then sign in:

```bash
claude mcp add --scope user --transport http vault-cortex http://localhost:8000/mcp
```

```bash
claude mcp login vault-cortex
```

`--scope user` registers the server for every project; omit it to scope it to the current directory only.

<details>
<summary><strong>Claude Desktop</strong> (http URLs require the mcp-remote bridge)</summary>

Claude Desktop's "Add custom connector" dialog accepts `https` URLs only. A remote server with a public `https` URL is added there with no file editing; a local or any other `http` server is registered in `claude_desktop_config.json` through the [mcp-remote](https://github.com/geelen/mcp-remote) stdio bridge. The [local guide](./deploy/local/#claude-desktop) has the config to paste, and an `http` address other than localhost also needs mcp-remote's `--allow-http` flag.

</details>

**claude.ai (web and mobile)** connects to the remote setup only — its connectors are fetched server-side and can never reach localhost. On claude.ai, add the server URL under Settings → Connectors → **Add custom connector**; the connector then works in the Claude mobile app too.

---

## How It Works

Everything runs in one Docker container, working directly with the `.md` files on disk:

- **Your vault stays the source of truth** — the server reads and writes the same plain Markdown files your Obsidian apps do.
- **Search is derived data** — a file watcher keeps the index (keywords + vectors) current as notes change, and it can be rebuilt from your notes at any time.
- **The remote image adds a sync loop** — a bundled Obsidian Sync service keeps the container's vault current with every device: edit a note on your phone and it's searchable moments later; an agent writes a note and it shows up in Obsidian.

```mermaid
graph LR
    subgraph container ["One Docker container"]
        Sync["sync service<br/>(remote image)"]
        Vault[("/vault<br/>.md files — source of truth")]
        Index[("search index<br/>keywords + vectors")]
        Server["MCP server"]
        Sync <-->|read/write| Vault
        Vault -->|file watcher| Index
        Server <-->|read/write| Vault
        Server -->|query| Index
    end
    Obsidian["Your Obsidian apps<br/>(phone, laptop)"] <-->|Obsidian Sync| Sync
    Client["Any MCP client<br/>(Claude, Cursor, claude.ai)"] -->|OAuth 2.1 / Bearer| Server
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full design, auth flow diagrams, and component breakdown.

---

## Hybrid Search

Keyword search alone fails when your vocabulary doesn't match the vault's — "aspirations" won't find a note about "targets", "coworkers" won't surface your job "references" file. In testing against a real vault, 6 of 20 natural-language queries returned nothing with keywords alone, and 3 more returned only tangential results. Hybrid search returned relevant notes for all nine of those queries in the same test.

Hybrid search fuses the keyword and vector rankings via Reciprocal Rank Fusion, then the reranker refines the fused result:

- **Keywords** (FTS5) stay precise on exact terms, jargon, and property values, and match a note's [aliases](https://obsidian.md/help/aliases) like its title
- **Vectors** (sqlite-vec) bridge the vocabulary gap by matching on meaning
- **Reranker** (cross-encoder) reads the query and each top fused result together and reorders them, so a note that matches the intent rather than the words rises

[Tasks](#tasks) and [tags](#properties) can be found by keyword and by meaning too.

All models run locally (~59MB total, no external API). Set `EMBEDDING_ENABLED=false` for keyword-only search, or `RERANK_MODE=none` to skip reranking for lower latency.

See [ARCHITECTURE.md → Hybrid Search](./ARCHITECTURE.md#hybrid-search) for model details, blend weights, and the full pipeline breakdown.

### Search in another language

The default embedding model and reranker are trained on English. For a vault in another language, choose another embedding model with `EMBEDDING_MODEL`, then either another reranker with `RERANKER_MODEL` or no reranking with `RERANK_MODE=none`; the [local](./deploy/local/README.md#search-in-another-language) and [remote](./deploy/remote/README.md#search-in-another-language) guides have the steps.

---

## Memory

A memory layer that only grows is only useful if agents can retrieve the right entries without reading everything back every time. Once you have hundreds of dated entries across multiple files — preferences, principles, communication style, ongoing commitments — whole-file reads bury the signal in irrelevant material. The memory system is designed for targeted retrieval.

The layer is a folder of plain Markdown files (default: `About Me/`) holding dated entries under topic headings — auto-created with starter templates on first run, grown by agents through `vault_update_memory`. Three properties make it work:

- **Append-only** — the memory tools add dated entries and never rewrite one, so a changed view arrives as a new entry and the layer captures your current state _and_ the evolution behind it
- **Topic recall** — `vault_memory_recall` retrieves every relevant entry across all memory files at once, matched by keyword and by meaning, oldest first. Ask "what do I think about X?" and get the current take plus the dated history of how it developed — no need to read entire files or guess which file holds what
- **Grows without degrading** — a capped result keeps the most relevant entries rather than the most recent. A memory layer with 500 entries serves a targeted query as well as one with 50

`vault_delete_memory` is for an entry that was wrong when it was written. Files that describe what's current rather than what has been true (routines, active commitments) can declare `entry-policy: living` in frontmatter; agents then also delete those files' expired entries, keeping the current-state picture accurate.

The whole layer is optional — set `MEMORY_ENABLED=false` to hide the memory tools and skip the folder auto-creation entirely.

See [ARCHITECTURE.md → Memory](./ARCHITECTURE.md#memory) for the recall pipeline, indexing model and auto-initialization, and [templates/memory](./templates/memory/) for the file format, entry-policy convention, and starter templates.

---

## Tasks

Task metadata lives in plain markdown — scattered across files, encoded in emoji signifiers or inline fields, organized under [Kanban](https://community.obsidian.md/plugins/obsidian-kanban) headings. An agent answering "what's overdue?" would need to parse every file and understand your chosen format; completing a task on a Kanban board means knowing the board's lane structure, the date syntax, and which heading is the done lane.

The task layer handles this so agents don't have to:

- **Find** — search by topic, matched by keyword and by meaning, or filter by status, any of the [Tasks plugin](https://publish.obsidian.md/tasks/)'s date fields, priority, folder, or Kanban lane. Each result says which note and line holds the task and the heading or lane it sits under, so no follow-up read is needed to locate it
- **Create** — add a correctly-formatted task in one step, with description, priority, dates, recurrence, "On completion" action, dependencies, block ID (`^id`) and checklist items, under a heading at a chosen position or nested under a parent task as a sub-task. On a Kanban board, a sub-task takes no block ID
- **Update** — reprioritize, edit the text, set or clear dates, recurrence, and the "On completion" action, add checklist items, move tasks between headings, and reorder within a lane in a single call
- **Complete** — marking a task done stamps the completion date when the Tasks plugin's "Set done date" setting is on, and on a Kanban board moves the card to the done lane; marking it not done removes the date. Completion also runs the plugin's own behaviors:
  - a recurring task spawns its next occurrence, dates advanced the way the plugin computes them
  - a task set to delete "On completion" disappears from the note
- **Both formats** — [Tasks plugin](https://publish.obsidian.md/tasks/) emoji signifiers or [Dataview](https://blacksmithgu.github.io/obsidian-dataview/) inline fields; the server reads both and writes in the format your Tasks plugin is set to, or emoji signifiers when the server has no copy of the plugin's settings

See [ARCHITECTURE.md → Tasks](./ARCHITECTURE.md#tasks) for the indexing model, date cascade sorting, and Kanban lane detection.

---

## Files

Your notes embed screenshots, reference architecture diagrams, and link out to canvases and data files — but to an agent reading markdown, `![[diagram.png]]` is just text. Vault Cortex treats files as part of the vault rather than clutter around it — linked, sized, readable, deletable, movable, and writable for text formats, images and PDFs, each in the form an agent can use:

- **Images** — the image itself, not the filename, shrunk when needed to fit the response size every mainstream MCP client accepts, so even a phone session can look at a 5MB architecture diagram
- **Canvases** — a [Canvas](https://help.obsidian.md/canvas) board as a readable outline, full-text searchable; the links and files on its cards and the backgrounds of its groups join the link graph like a note's links
- **PDFs** — text with headings, code blocks and hyperlinks kept, full-text searchable, or pages rendered as images when layout matters or the PDF is a scan
- **Text and data files** — TXT, JSON, XML, CSV, YAML, logs and [Bases](https://help.obsidian.md/bases) files as written, full-text searchable, big ones a line range at a time
- **SVG diagrams** — read as written, big ones a line range at a time, and searchable by the labels, titles and descriptions they store as text
- **HTML pages and scripts** — read as their source text; a saved page is searchable by the text a browser shows, and Python, shell and PowerShell scripts by keyword. Any other UTF-8 file (`.js`, `.toml`, no extension) reads as text too, and is found by its name alone
- **Browse** — the files in any non-hidden folder, with sizes and per-extension counts

**What the agent saves and changes:**

- **Write** — from any client, create or replace a canvas, a Base or any other text file, so a board can change from your phone. The agent can also save a PNG, JPEG, GIF, WebP or PDF of up to about 16 KB, the size it can write out as base64. A broken canvas, JSON or Base file is refused, and so is an image or PDF cut off partway. A file the agent overwrote can come back:
  - for 30 days, the agent can put back a canvas, a Base or another UTF-8 text file of up to 5 MiB ([Version History](#version-history))
  - an image or a PDF comes back only with Obsidian Sync, whose own [version history](https://obsidian.md/help/sync/version-history) holds attachments for two weeks
- **Upload** — save a large image or PDF, up to 50 MiB, or a text file up to 5 MB, without its bytes passing through the conversation. The agent gets a one-time link and sends the file with `curl` straight from its machine, so uploads need an agent that can run commands, such as Claude Code. An upload gets the same checks as a write. Upload links are off until you set `UPLOAD_LINKS_ENABLED=true`; the [local](./deploy/local/README.md#upload-links) and [remote](./deploy/remote/README.md#upload-links) guides cover the setup
- **Delete** — remove a canvas, an image, a PDF, or any other file from any client. Links and embeds to it in your notes break, as they do when you delete a file in Obsidian, and files in the protected folders (`PROTECTED_PATHS`) are refused. For 30 days the agent can put back a UTF-8 text file of up to 5 MiB that it deleted, as it can one it overwrote ([Version History](#version-history)). A deleted file goes where a deleted note goes:
  - without Obsidian Sync, Obsidian's default "Deleted files" setting, "Move to system trash", puts the file in the vault's `.trash/` folder, because the container has no system trash. Moving the file back restores it until the server clears it after `TRASH_RETENTION_DAYS`, and the [local guide](./deploy/local/README.md#deleting-notes-and-files) covers the other two settings
  - with Obsidian Sync the delete reaches every device, and Sync's version history keeps a deleted image, PDF or other attachment for two weeks
- **Move** — rename a canvas, an image, a PDF, or any other file, or move it to another folder, from any client. Links, embeds, Canvas cards and Canvas group backgrounds that point at it keep working, as they do when you rename a file in Obsidian. A move never overwrites an existing file, and files can't be moved out of or into the protected folders (`PROTECTED_PATHS`)

Search does not cover all of a big file, so a phrase far into a long CSV, log or PDF can be missed even though the agent can open the file and read it all. Each kind of search covers this much of a file's text:

- **Keyword search** — the first 100 KiB. When no file in your vault matches by name or in that first 100 KiB, keyword search goes on to the first 4 MiB of every file. There it matches only when your words sit close together, within about a sentence or one CSV row
- **Search by meaning** — the first 100 KiB

A scanned PDF with no text layer is found by name only, and so is a PDF over `MAX_FILE_BYTES` (50 MiB by default), the size above which the server refuses to read any file. Every file, images and videos included, is found by the words in its name.

Set `FILE_TOOLS_ENABLED=false` to hide the file tools and leave file content out of search, or `DISABLED_TOOLS=vault_write_file,vault_delete_file,vault_move_file` to keep reading files but turn off writing, deleting and moving them.

See [ARCHITECTURE.md → Files](./ARCHITECTURE.md#files) for the image pipeline, each format's size limits, and the checks a write passes.

---

## Templates

Ask for a note "from my meeting template" and `vault_write_note` fills the template in as Obsidian's [Templates](https://obsidian.md/help/plugins/templates) plugin does:

- **Title, date and time** — `{{title}}`, `{{date}}` and `{{time}}`, in the formats your Templates options or the template itself set
- **Properties** — the template's are kept, and the agent can add its own or change them
- **[Templater](https://community.obsidian.md/plugins/templater-obsidian) commands stay as text** — the server never runs `<% %>` scripts. It tells the agent they are there, so the agent can replace them

A template only ever starts a new note; it never replaces one. In remote mode, your Templates options reach the server once **Vault configuration sync** is on ([Daily notes](#daily-notes) has the step).

See [ARCHITECTURE.md → Vault read/write](./ARCHITECTURE.md#vault-readwrite) for the placeholder rules and the templates the server refuses.

---

## Version History

Ask what agents changed in your vault today, what a note said before, or for yesterday's version back. The server records every change an agent makes through it and keeps the text from before, so the agent can:

- **See what changed** — each change with its time, the tool that made it, the name the app gave and, in a [shared vault](#sharing-a-vault-with-several-people), the person who signed the app in
- **Read a note as it was** — to check it, or to copy one lost paragraph back
- **Put the earlier text back** — for a note that was edited or deleted. It replaces the whole note, every later edit included. When the latest edit is one you made in Obsidian, the server stops first, so the agent can ask you. A restore can itself be taken back

**What you can count on:**

- **Every note is covered,** and every other UTF-8 text file of up to 5 MiB, such as a canvas or a Base
- **The earlier text is stored before the change is made.** When it can't be stored, as on a full disk, the change is refused
- **Versions are kept for 30 days,** on the server and outside your vault, and can hold private text since removed from a note. Past 500 MiB in all, the oldest go sooner
- **It works with or without Obsidian Sync,** whose [own version history](https://obsidian.md/help/sync/version-history) also covers images, PDFs and your own edits

Set `VERSION_HISTORY_ENABLED=false` to turn it off. The [local](./deploy/local/README.md#version-history) and [remote](./deploy/remote/README.md#version-history) guides say how to keep versions longer, give them more space, or delete them.

See [ARCHITECTURE.md → Version history](./ARCHITECTURE.md#version-history) for how a change is recorded, stored and put back.

---

## Tools

Reads and edits can work on part of a note, so a long note doesn't fill the agent's context window. `vault_read_note` can return just a note's properties, its heading outline, one section, or a window of lines. `vault_replace_span` and `vault_delete_span` find a block by a short fragment of its first and last lines, and `vault_insert_at_anchor` places new lines beside a line found the same way, so the agent edits a block without reproducing it.

| Category        | Tool                         | Description                                                                                                                                     |
| --------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **Vault CRUD**  | `vault_read_note`            | Read a note — full body, properties, outline, or a section                                                                                      |
|                 | `vault_write_note`           | Create a note, from scratch or from a template (fails if the note already exists; set `overwrite` to replace it)                                |
|                 | `vault_patch_note`           | Heading-targeted edit (append, prepend, insert, or replace, which refuses a section with child headings unless told otherwise)                  |
|                 | `vault_replace_in_note`      | Find-and-replace text in a note (first match or `replace_all_occurrences`)                                                                      |
|                 | `vault_delete_span`          | Delete a block of lines by short anchors, no full re-quote                                                                                      |
|                 | `vault_replace_span`         | Replace a block of lines by short anchors with new content                                                                                      |
|                 | `vault_insert_at_anchor`     | Insert content before or after a line identified by a short anchor                                                                              |
|                 | `vault_list_notes`           | List notes with optional glob/folder filter                                                                                                     |
|                 | `vault_delete_note`          | Delete a note — trashed per Obsidian's "Deleted files" setting, or removed from every device under Sync (protected paths enforced)              |
|                 | `vault_move_note`            | Move or rename a note, rewriting links across the vault                                                                                         |
|                 | `vault_rename_tag`           | Rename a tag and its nested tags in every note's properties and text (fails if the new tag exists; `merge` joins the two tags)                  |
| **Search**      | `vault_search`               | Hybrid search with tag/folder/property/date filters                                                                                             |
|                 | `vault_search_by_tag`        | Find notes by tag, including the tags nested under it                                                                                           |
|                 | `vault_search_by_folder`     | Browse notes in a folder with metadata                                                                                                          |
|                 | `vault_recent_notes`         | Recently modified or created notes                                                                                                              |
|                 | `vault_list_tags`            | All tags with usage counts, or the ones nearest a topic                                                                                         |
| **Tasks**       | `vault_list_tasks`           | Vault-wide task index with sub-task depth — topic search, Kanban-aware, date/priority/heading filters                                           |
|                 | `vault_create_task`          | Create a correctly-formatted task — dates, priority, recurrence, on_completion, sub-tasks, block_id                                             |
|                 | `vault_update_task`          | Edit any task field in one call — completing a recurring task creates its next occurrence                                                       |
| **Memory**      | `vault_get_memory`           | Read structured memory (file, section, or all)                                                                                                  |
|                 | `vault_update_memory`        | Append a dated entry to a memory section                                                                                                        |
|                 | `vault_delete_memory`        | Remove a specific memory entry by date                                                                                                          |
|                 | `vault_list_memory_files`    | Discover memory files, their sections, and each file's entry policy                                                                             |
|                 | `vault_memory_recall`        | Entry-granular hybrid recall of a topic across memory files, oldest-first                                                                       |
| **Properties**  | `vault_list_property_keys`   | All property keys with sample values                                                                                                            |
|                 | `vault_list_property_values` | Distinct values for a property key                                                                                                              |
|                 | `vault_search_by_property`   | Find notes by property key-value                                                                                                                |
|                 | `vault_update_properties`    | Add, update, or replace properties without touching the body                                                                                    |
| **Links**       | `vault_get_backlinks`        | Notes and canvases that link to a given note or file                                                                                            |
|                 | `vault_get_outgoing_links`   | Links from a given note or canvas                                                                                                               |
|                 | `vault_find_orphans`         | Notes with no incoming links                                                                                                                    |
| **Files**       | `vault_read_file`            | Read a non-markdown file — images delivered as images, canvases as readable outlines                                                            |
|                 | `vault_write_file`           | Create or replace a canvas, Base or other text file (JSON and YAML checked first), or a small image or PDF                                      |
|                 | `vault_get_upload_link`      | Get a one-time link that saves a file sent with `curl`, so its bytes skip the conversation (with `UPLOAD_LINKS_ENABLED`)                        |
|                 | `vault_delete_file`          | Delete a non-markdown file — trashed per Obsidian's "Deleted files" setting, or removed from every device under Sync (protected paths enforced) |
|                 | `vault_move_file`            | Move or rename a non-markdown file, rewriting links across the vault                                                                            |
|                 | `vault_list_files`           | Browse the vault's non-markdown files with sizes and per-extension counts, filtered by folder, extension or glob                                |
| **Versions**    | `vault_list_versions`        | List the changes made to a note or text file, every file one change touched, or the vault's newest changes                                      |
|                 | `vault_read_version`         | Read the text a note or text file had before a change, whole or by lines                                                                        |
|                 | `vault_restore_version`      | Put back the text a note or text file had before a change, a deleted one included                                                               |
| **Daily Notes** | `vault_get_daily_note`       | Today's (or any date's) daily note, or the path and template for a day with no note yet                                                         |

---

## Prompts

Tools are model-driven — the assistant calls them. **Prompts** are workflows _you_ trigger. Each one queries the search index, link graph, and memory layer at invocation time, then assembles the results with guided instructions — so the session starts grounded in your vault's actual state, not assumptions.

| Prompt              | Arguments             | What it does                                                                                                                                                                                                                                                                                                |
| ------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vault-orientation` | —                     | Surveys vault stats, folder distribution, property adoption rates (flags low adoption), orphans, broken link count, tags, recent notes, and the memory layer — with contextual tool suggestions                                                                                                             |
| `memory-review`     | `file?`, `max_chars?` | Structural overview (scope callouts, section entry counts) + dated content as a timeline. Guided reflection: how entries changed over time, entries in the wrong file, facts not yet recorded, and topics not yet covered — append-only by default, pruning proposed only for `entry-policy: living` files. |
| `daily-review`      | `date?`, `max_chars?` | Reconciles a day — daily note, vault-wide task status (due/overdue, scheduled), modified notes, outgoing links (broken-link detection), and backlinks — surfaces what happened, what's open, and what needs follow-up                                                                                       |

`memory-review` is hidden when `MEMORY_ENABLED=false`, `READONLY_MODE=true` or `DISABLED_TOOLS` includes `vault_update_memory`.

Prompts work for any vault out of the box. `max_chars` caps the daily-note or memory text a prompt embeds, for clients with payload limits.

> **Client support:** Prompts work in Claude Desktop (Chat and Cowork — via the **+** menu under your connector), Claude Code (slash commands), and OpenCode. Support in other clients (Cursor, Windsurf) varies — see the [MCP clients matrix](https://modelcontextprotocol.io/clients) for the latest.

---

## Properties

Vault Cortex indexes every [property](https://help.obsidian.md/Editing+and+formatting/Properties) in your notes, but five get **promoted** treatment — they filter faster than the rest and appear as top-level fields in every search and discovery result:

| Property  | What you can do                                                                                                                                                       |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `title`   | Display name in search results; falls back to the filename when missing                                                                                               |
| `tags`    | Search and filter by tag, in the property or written as `#tag` in a note (`project` matches `project/a`), or find a tag by meaning ("job hunting" finds `job-search`) |
| `type`    | Filter by note type — `meeting`, `person`, `session-log`, or any value your vault uses                                                                                |
| `created` | Sort by creation date and see when each note was created alongside every search result                                                                                |
| `related` | Filter for notes that cross-reference a specific link — surfaces connections invisible without a graph query                                                          |

**All other properties** are fully queryable too, on their own or combined with a text search, and the property tools list which keys and values your vault uses. The five promoted names are conventions, not requirements, so Vault Cortex works with any property schema.

**Leading callouts** are promoted too. When a note opens with an Obsidian [callout](https://help.obsidian.md/Editing+and+formatting/Callouts) (`> [!type]`) — either right after frontmatter or right after the title heading — it's indexed and surfaced alongside discovery results. This makes notes self-describing: an agent scanning results can see what each note is _for_ before deciding which to read. The memory templates use `> [!info] Scope of this file` callouts for this, and any note in your vault can use the same pattern.

---

## Configuration

Settings are environment variables, set in `.env`, or in the service's **Variables** tab on Railway or **Environment** tab on Render. The table lists the required settings and the switches most installs change. Every optional setting, with its default and limits, is in the [local](./deploy/local/README.md#configuration) and [remote](./deploy/remote/README.md#configuration) guides' Configuration tables; the remote guide's table also covers Obsidian Sync's own settings.

| Variable                  | Required for | Default                                                     | Description                                                                                                                                                                                                                                                                        |
| ------------------------- | ------------ | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_AUTH_TOKEN`          | All          | —                                                           | Bearer token for authentication (also the JWT signing key)                                                                                                                                                                                                                         |
| `VAULT_PATH`              | Local        | —                                                           | Host path to your vault. Must not contain `*`, `?`, or `[`.                                                                                                                                                                                                                        |
| `PUBLIC_URL`              | Remote       | —                                                           | Public URL clients connect to, used for OAuth discovery. Filled in automatically on Render and Railway when left unset                                                                                                                                                             |
| `VAULT_NAME`              | Remote       | —                                                           | Exact name of your Obsidian vault (case-sensitive)                                                                                                                                                                                                                                 |
| `EMBEDDING_ENABLED`       | —            | `true`                                                      | Set `false` for keyword-only search: no model download, no vector index, no hybrid search.                                                                                                                                                                                         |
| `RERANK_MODE`             | —            | `blended`                                                   | `blended` reranks results with the cross-encoder, adding about 0.2 to 2 seconds per search on a two-core server; `none` skips reranking. Only takes effect when `EMBEDDING_ENABLED` is true.                                                                                       |
| `MEMORY_ENABLED`          | —            | `true`                                                      | Set `false` to hide the memory tools and skip creating the memory folder.                                                                                                                                                                                                          |
| `FILE_TOOLS_ENABLED`      | —            | `true`                                                      | Set `false` to hide the file tools and leave file content out of search. To keep reading files but turn off writing, deleting and moving them, set `DISABLED_TOOLS=vault_write_file,vault_delete_file,vault_move_file` instead.                                                    |
| `READONLY_MODE`           | —            | `false`                                                     | Set `true` to hide every tool that changes the vault and skip memory folder auto-creation — connected clients can read and search but never edit.                                                                                                                                  |
| `DISABLED_TOOLS`          | —            | —                                                           | Hide individual tools by name, comma-separated (e.g. `vault_delete_note,vault_move_note`); names match the Tool column in the [tools table](#tools). It cannot re-enable a tool another setting hides, and an unknown name stops the server at startup.                            |
| `PROTECTED_PATHS`         | —            | the memory folder (`MEMORY_DIR`) and the daily notes folder | Comma-separated folders whose notes and files can't be deleted or moved, and that no note or file can be moved into; their notes stay editable. A value you set replaces both default folders, so list them too to keep them protected.                                            |
| `TZ`                      | —            | `UTC`                                                       | IANA timezone for timestamps, daily note resolution and template dates                                                                                                                                                                                                             |
| `TRASH_RETENTION_DAYS`    | —            | `30`                                                        | Days a note or file the agent deletes under Obsidian's default "Move to system trash" setting stays in `.trash/` before the server cleans it up; `none` keeps it forever. Only what the server moved there is cleaned up. Unused with Obsidian Sync, whose deletes skip `.trash/`. |
| `VERSION_HISTORY_ENABLED` | —            | `true`                                                      | Keeps the text a note had before the agent changes or deletes it, for 30 days, so the agent can put it back. Set `false` to hide the version tools and keep no new versions.                                                                                                       |

### Daily notes

The server finds your daily notes the way Obsidian does, by the folder and filename date format set in Obsidian's [Daily notes](https://obsidian.md/help/plugins/daily-notes) options, and treats them as their own kind of note:

- **Read any day** — `vault_get_daily_note` returns today's note or any date's, past or future, with its path, so an agent can append to a section of it.
- **Start a day** — when a day has no note yet, the agent can create it where Obsidian would, from the template set in your Daily notes options if you have one ([Templates](#templates)).
- **Review a day** — the `daily-review` prompt pulls any day's note together with its tasks, edits and links into one pass over what happened and what's open ([Prompts](#prompts) lists what it gathers).
- **Links to days not yet written** — a link to next week's daily note, or any day's that doesn't exist yet, is flagged as a daily note not created yet rather than counted as a broken link.
- **Protected by default** — the daily notes folder is protected (no deletes, no moves in or out) and left out of orphan detection, except when your daily notes sit in the vault root or the **Default location for new notes** folder ([Data Integrity](#data-integrity) says why).

In remote mode, turn on Obsidian Settings → Sync → **Vault configuration sync** on each device so the Daily notes and Templates settings reach the server. The [local](./deploy/local/README.md#daily-notes) and [remote](./deploy/remote/README.md#daily-notes) guides' Daily notes sections cover the [Periodic Notes](https://community.obsidian.md/plugins/periodic-notes) plugin, the `DAILY_NOTES_FOLDER` and `DAILY_NOTES_FORMAT` overrides, and what to change when Obsidian runs in another language.

---

## Data Integrity

Vault Cortex writes to personal notes. You decide what the agent may see and change, and the file safety layer is built to prevent corruption, not just errors.

- **Read-only mode** — `READONLY_MODE=true` hides every tool that changes the vault, so a connected client can read and search but never change a note or file.
- **Only part of the vault** — point a local server at [one folder](./deploy/local/README.md#point-the-server-at-one-folder) (`VAULT_PATH`), or [keep folders off](./deploy/remote/README.md#keep-folders-off-the-server) a remote one (`SYNC_EXCLUDED_FOLDERS`). The agent can't read or search what you leave out.
- **Protected folders** — notes and files in `PROTECTED_PATHS`, by default the memory folder and the daily notes folder, can't be deleted, and no note or file moves out of or into them. The default does not protect daily notes kept in the vault root, or in the **Default location for new notes** folder when the Daily notes **New file location** is empty, because protecting that folder would protect every other note in it.
- **Deletes are recoverable by default** — without Obsidian Sync, the default "Deleted files" setting keeps a note or file the agent deletes restorable from the vault's `.trash/` folder for `TRASH_RETENTION_DAYS`; with Sync a delete reaches every device, and Sync's version history keeps what it removed ([Files → Delete](#files) has both cases).
- **Changes can be taken back** — for up to 30 days, the agent can put a note, or another UTF-8 text file of up to 5 MiB, back as it was before an agent changed or deleted it ([Version History](#version-history)).
- **Hidden paths are off-limits** — hidden files and folders (`.obsidian/`, `.trash/`) never appear in listings or search and can't be targeted, matching Obsidian, so plugin configs and their API keys stay out of reach unless a visible symlink in the vault leads to them.
- **Properties survive edits** — an edit leaves every property it isn't asked to change as you wrote it, comments and formatting included, and a move changes only the links. A property update is refused when the note's properties aren't valid `key: value` YAML. The note stays unchanged and the error says how to repair it.
- **Broken properties don't hide a note** — a note whose properties aren't valid YAML still shows in search and task lists, still counts in the link graph, and can be read, edited and moved with its properties left as written. The server log flags it for repair.
- **Atomic writes** — every write stages to a temp file, then renames, so a reader never sees a partial note. A move, a new note and a new file each reach their destination through `link()` (POSIX no-clobber), which closes the TOCTOU window. Where hard links aren't available, as under `WINDOWS_MODE=true`, the destination is reserved empty for an instant instead.
- **Per-file mutex** — concurrent tool calls on one file serialize or fail fast. A move locks the source, the destination and every backlink source as one unit, and a tag rename does the same for every note it changes.
- **Path traversal blocked** — every path is resolved, then prefix-checked against the vault folder, so `../` can't climb out of it.
- **Injection prevention** — search queries are parameterized and FTS5-sanitized, and vault content in prompts is wrapped as data with closing-tag escaping to prevent tag-breakout injection.
- **Container hardening** — a non-root user, a PID 1 init, a digest-pinned base image and no Node.js package managers in the runtime image.

See [ARCHITECTURE.md → Data Integrity](./ARCHITECTURE.md#data-integrity) for the mechanism behind each guarantee and [SECURITY.md → Runtime Hardening](./SECURITY.md#runtime-hardening) for how each part of the server is hardened.

---

## Authentication

For a server with read/write access to personal notes, authentication is not optional. Vault Cortex implements OAuth 2.1 with Authorization Code and PKCE, refresh-token rotation, Client ID Metadata Documents and dynamic client registration, so no Client ID or Secret is typed by hand. The [reference AWS deployment](#deployment-options) (SST) adds defense-in-depth: requests are validated at two independent layers (API Gateway Lambda authorizer + Express middleware). Per [BlueRock's 2026 MCP security analysis](https://www.bluerock.io/use-cases/safely-adopt-mcp), only 8.5% of MCP servers implement OAuth; 41% have no authentication at all.

Two methods:

| Method            | Used by                                                  | Token                                          |
| ----------------- | -------------------------------------------------------- | ---------------------------------------------- |
| **OAuth 2.1**     | Claude Desktop, Claude Code, claude.ai, any OAuth client | JWT (HS256), 6h access, 60-day sliding refresh |
| **Static bearer** | MCP Inspector, curl                                      | Raw `MCP_AUTH_TOKEN`                           |

Access tokens are bound to your server's URL, so a token minted for one `PUBLIC_URL` is never accepted by a server with another. Rotating `MCP_AUTH_TOKEN` ends every session — each client re-authorizes through the consent page.

To sign out one app and keep the others connected, open `/oauth/sign-ins` on your server with your `MCP_AUTH_TOKEN`. When a laptop goes missing, the page says what else to change. `SIGN_INS_PAGE_ENABLED=false` turns the page off.

See [ARCHITECTURE.md → Auth](./ARCHITECTURE.md#auth-oauth-21--defense-in-depth) for the full flow diagram.

### Sharing a vault with several people

Several people can share one server, each with their own consent-page secret: removing one person signs out only them, and the notes a person's agent creates can record their name. On a CLI install, `npx vault-cortex@latest member add <name>` makes and saves a person's secret, and `member remove <name>` signs them out. The [local](./deploy/local/README.md#sharing-a-vault-with-several-people), [remote](./deploy/remote/README.md#sharing-a-vault-with-several-people), [Render](./deploy/render/README.md#sharing-a-vault-with-several-people) and [Railway](./deploy/railway/README.md#sharing-a-vault-with-several-people) guides have the steps.

---

## Deployment Options

Local runs on your machine. Remote deployments run on a VPS or a hosted container platform — your vault is accessible even when your laptop is closed.

Whichever path you pick, the server is replaceable and your vault isn't. Your notes are plain Markdown files, synced by Obsidian to every device you own; the container holds a copy, an index it can rebuild from scratch, and, for up to 30 days, the text your agent changed or deleted. Shut down the VPS, delete the Render or Railway service, switch hosts — the same files are still on your machine and in Obsidian Sync, readable by anything. That's the difference from an AI notebook whose real home is the vendor's database: here the host is a convenience, not a custodian.

| Path                     | What                                                              | Guide                                                                         |
| ------------------------ | ----------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| **Local**                | Your vault on your machine — free, no cloud                       | [`deploy/local/`](./deploy/local/)                                            |
| **Remote · one-click**   | Render or Railway — one persistent volume, no server to manage    | [`deploy/render/`](./deploy/render/) · [`deploy/railway/`](./deploy/railway/) |
| **Remote · self-hosted** | VPS + Obsidian Sync — access from any device                      | [`deploy/remote/`](./deploy/remote/)                                          |
| **Remote · AWS (SST)**   | IaC reference deployment — automated infra, defense-in-depth auth | [`DEPLOY.md`](./DEPLOY.md)                                                    |

Every path runs the same image, `ghcr.io/aliasunder/vault-cortex`: `:latest` is the MCP server alone, and `:remote` adds Obsidian Sync in the same container. Docker Compose is optional: the CLI uses plain `docker run`, and Podman or another Docker-compatible runtime works in place of Docker.

> **Also on Docker Hub:** the same images are mirrored to [`aliasunder/vault-cortex`](https://hub.docker.com/r/aliasunder/vault-cortex). GHCR is the primary source; Hub tags are identical.

**More than one vault?** Each vault is its own install, with its own container, data and connector — see **Run more than one vault** in the [local](./deploy/local/README.md#run-more-than-one-vault) and [remote](./deploy/remote/README.md#run-more-than-one-vault) guides; on Render or Railway, deploy a separate service for each vault.

### Community deployments

Deployment templates built and maintained by the community — not tested here, and they may lag behind releases.

- [vault-cortex-aca](https://github.com/flytzen/vault-cortex-aca) — Bicep template for **Azure Container Apps** by [@flytzen](https://github.com/flytzen). Runs the `:remote` image behind Container Apps ingress with free managed HTTPS; storage is deliberately ephemeral, with Obsidian Sync as the source of truth.

Built a deployment for another platform? Open a PR to add it here.

---

## Development

```bash
# Run locally with hot reload
mkdir -p .data && PUBLIC_URL=http://localhost:8000 MCP_AUTH_TOKEN=local-dev-token VAULT_PATH=~/Vault INDEX_DB_PATH=.data/index.db npm run dev:mcp

# Tests
npm test

# Full check suite
npm run prettier:check && npm run lint && npm run markdownlint && npm run lint:shell && npm run knip && npm test && npm run build
```

`npm test` includes integration tests that boot a real server and call every
tool and prompt over HTTP — verifying auth enforcement, config-gated tool
surfaces, write mutation integrity (each write is read back), and boot
rejection on misconfiguration. See [SECURITY.md](./SECURITY.md#testing-verification)
for the security-relevant coverage.

**MCP Inspector** — interactive browser UI for testing tools:

```bash
# Start server (terminal 1), then:
npx @modelcontextprotocol/inspector
# Enter http://localhost:8000/mcp as URL, local-dev-token as Bearer token
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the full development setup.

---

## Companion: obsidian-vault skill

The MCP server works on its own with any client. For agents that support [skills](https://github.com/vercel-labs/skills) (Claude Code, Cursor, Windsurf, Cline, and [70+ others](https://github.com/vercel-labs/skills#supported-agents)), the **obsidian-vault** skill adds deeper knowledge of Obsidian-flavored markdown — frontmatter conventions, callout syntax, and plugin-specific formats like [Dataview](https://blacksmithgu.github.io/obsidian-dataview/), [Tasks](https://publish.obsidian.md/tasks/), and [Kanban](https://community.obsidian.md/plugins/obsidian-kanban).

```bash
npx skills add aliasunder/agent-skills --skill obsidian-vault
```

[Skill source →](https://github.com/aliasunder/agent-skills/tree/main/skills/obsidian-vault)

## Companion: vault-onboarding skill

Starting from scratch? The **vault-onboarding** skill bootstraps the collaboration system this server powers — memory files, session protocols, task boards, and per-client instruction files — through a conversational interview. It works standalone with native file tools; connected to vault-cortex, the generated setup unlocks remote access, hybrid search, and semantic memory recall.

```bash
npx skills add aliasunder/vault-onboarding
```

[Skill source →](https://github.com/aliasunder/vault-onboarding)

---

## Roadmap

Planned work, what's being explored, and explicit non-goals live in
[ROADMAP.md](./ROADMAP.md).

## Versioning

[VERSIONING.md](./VERSIONING.md) says which changes count as breaking, how
they are announced, and how the server and CLI versions relate.

---

## Acknowledgments

Obsidian sync is powered by [obsidian-headless](https://obsidian.md/help/headless) — containerization approach inspired by [@Belphemur](https://github.com/Belphemur)'s [obsidian-headless-sync-docker](https://github.com/Belphemur/obsidian-headless-sync-docker). The `:remote` image's s6-overlay supervision scaffolding was absorbed from that project's [maintained fork](https://github.com/aliasunder/obsidian-headless-sync-docker) and now lives in this repo.

The hybrid search pipeline draws on patterns from [@tobi](https://github.com/tobi)'s [qmd](https://github.com/tobi/qmd) — RRF fusion with rank bonuses, position-aware score blending for cross-encoder reranking, content-hash gating, and heading-aware chunking.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup, code conventions, and PR guidelines.

## License

[MIT](./LICENSE)

Running the `:remote` image requires an active Obsidian Sync subscription, because the
[`obsidian-headless`](https://github.com/obsidianmd/obsidian-headless) CLI (`ob`) it **bundles** syncs
through Obsidian Sync. That CLI is
**proprietary** — its `package.json` declares `"license": "UNLICENSED"` (© Dynalist Inc. / Obsidian).
It is installed from public npm at build time, and the MIT license here does **not** cover it. The
`:latest` (local) image contains no proprietary components.

## Security

Report vulnerabilities privately — see [SECURITY.md](./SECURITY.md).
