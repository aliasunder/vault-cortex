import { applyEnvValues } from "./env-edits.js"
import { assertSingleLineEnvValues } from "./env-values.js"
import { vaultCortexCommand } from "./messages.js"

export type LocalEnvAnswers = {
  mcpAuthToken: string
  vaultPath: string
  /** True when init runs on Windows, where the vault sits on a Windows drive. */
  windowsMode: boolean
}

export type RemoteEnvAnswers = {
  mcpAuthToken: string
  publicUrl: string
  /** Undefined when no token was captured or found on disk. */
  obsidianAuthToken?: string
  vaultName: string
  /** Only set when the vault uses end-to-end encryption. */
  vaultPassword?: string
}

// Run npm run sync:cli-env-blocks after editing deploy/<mode>/.env.example.
// cli/src/rules/__tests__/templates.test.ts checks that both surfaces list the same optional vars.

// ┌─────────────────────────────────────────────────────────────────────────┐
// │ GENERATED — do not edit between sync markers.                          │
// │ Source: deploy/local/.env.example → npm run sync:cli-env-blocks         │
// │ The script replaces everything between :begin and :end on each run.    │
// └─────────────────────────────────────────────────────────────────────────┘
// sync:local-optional:begin
const LOCAL_OPTIONAL_BLOCK = `# Optional ──────────────────────────────────────────────────
# To change a setting: run "npx vault-cortex@latest configure --dir
# <this folder>", or edit its value here (uncommenting it first if
# needed) and apply with "npx vault-cortex@latest restart --dir
# <this folder>" (plain docker restart does not re-read this file).

# Public URL for OAuth issuer and access-token binding (default: http://localhost:8000).
# Override if you expose the server on an https URL (e.g. via a reverse proxy).
# When you change PORT, change the port here too, or MCP clients can't sign in.
PUBLIC_URL=http://localhost:8000

# Consent-page secrets for the people who share this vault, one per person
# (default: none). Entries are name:secret, separated by commas.
# "npx vault-cortex@latest member add <name> --dir <this folder>" makes a
# secret: on a CLI install it saves the entry here, and on a Compose install
# it prints the entry to paste. Or make each secret with: openssl rand -hex 32
# A person types their own secret on the consent page in place of
# MCP_AUTH_TOKEN, and their name goes on the server's log lines for that
# connection. Removing or renaming an entry, or changing its secret, ends
# that person's sign-ins once the container is re-created. Everyone still
# has full access to the vault. See
# https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#sharing-a-vault-with-several-people
# MEMBER_SECRETS=alex:<secret>,sam:<secret>

# Property set to the person's name when someone signed in with a
# member secret creates a note and leaves the property out
# (default: none). Notes they overwrite, and notes created with
# MCP_AUTH_TOKEN, are left as they are. Don't use tags, which Obsidian reads as
# the note's tags.
# AUTHOR_PROPERTY=author

# Let an MCP client sign in with the details its maker publishes at an https
# address (a Client ID Metadata Document) instead of registering with this
# server (default: true). The server downloads those details at each new sign-in.
# Clients already signed in stay connected whether this is true or false. Set to
# false when the server can't reach the internet, or when a sign-in keeps ending
# on a page that says the app's details couldn't be loaded. New sign-ins then
# register the client.
CIMD_ENABLED=true

# Password for the dashboard at <PUBLIC_URL>/dashboard, in place of
# MCP_AUTH_TOKEN (default: none, so MCP_AUTH_TOKEN opens it). Set one to keep
# out a program that holds MCP_AUTH_TOKEN. A program that can read this file
# can read the password too.
# Valid values: 32 or more letters and digits, and not MCP_AUTH_TOKEN or a
# member's secret. With a shorter value, one with a space, or one of those, the
# server doesn't start, and its log names this setting.
# Make one with: openssl rand -hex 32
# A new password signs every browser out of the dashboard, and no app. See
# https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#vault-cortex-dashboard
# DASHBOARD_PASSWORD=<password>

# The dashboard's page for the signed-in apps. It lists them, signs them out and
# makes entries to add to MEMBER_SECRETS (default: true). Set to false to turn it
# off, and the dashboard with it. Nothing else lists the signed-in apps or signs
# one out.
SIGN_INS_PAGE_ENABLED=true

# Largest file vault_read_file will read, in bytes (default: 52428800 = 50 MiB).
# Reading a larger file returns an error instead of content, and a larger PDF
# is found in search by name only. An upload link takes an image or PDF up to
# MAX_FILE_BYTES, or up to PROXY_MAX_BODY_BYTES (below) when that is set and
# lower, and a text file up to the lower of MAX_FILE_BYTES and 5 MiB.
MAX_FILE_BYTES=52428800

# Byte budget for images returned by vault_read_file, in binary bytes before
# base64 encoding (default: 49152 = 48 KiB, sized for Claude Code's response cap).
# Images exceeding the budget are downscaled/recompressed to fit. Raise it for clients
# that accept larger tool responses.
MAX_IMAGE_OUTPUT_BYTES=49152

# Maximum number of PDF pages to render as images when raw: true is set on
# vault_read_file (default: 5). The per-page byte budget is MAX_IMAGE_OUTPUT_BYTES
# divided evenly across the rendered pages. Fewer pages = higher quality each.
MAX_PDF_RENDER_PAGES=5

# Days a note or file deleted under Obsidian's default "Move to system trash"
# setting stays in the vault's .trash folder before the server cleans it up
# (default: 30). Set none to keep them forever. Only notes and files this
# server moved to .trash under that setting are cleaned up — anything you or
# Obsidian put there is never touched. The server tracks its trash moves even while
# this is none, so switching none to a number cleans up the older backlog on
# the next restart. Notes trashed by version 0.54.11 or earlier are kept;
# empty .trash by hand to remove them.
TRASH_RETENTION_DAYS=30

# Keep earlier versions of notes (default: true).
# Before a connected agent edits, overwrites, moves or deletes a note, or another
# UTF-8 text file up to 5 MiB, the server keeps the text it had, so the agent can
# list the versions and put one back. They are stored in history.db on the
# server's data volume, outside your vault. Set to false to hide the three version
# tools and keep no new versions; the ones already kept still expire on their
# dates.
VERSION_HISTORY_ENABLED=true

# Days a version is kept (default: 30). Whole number, 1 or more. Text you remove
# from a note on purpose stays in its versions this long too. To delete it sooner:
# https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#version-history
VERSION_HISTORY_RETENTION_DAYS=30

# The most disk space the versions take, in bytes (default: 524288000 = 500 MiB).
# Past it, the oldest versions go first. At least 1048576 (1 MiB).
VERSION_HISTORY_MAX_BYTES=524288000

# Your IANA timezone — affects daily note dates, timestamps, and the {{date}} and
# {{time}} of a note made from a template.
# TZ=America/New_York

# Enable or disable the embedding pipeline (default: true).
# When true, notes are chunked and embedded via a local ONNX model
# (bge-small-en-v1.5 by default) for hybrid search — FTS5 keyword + vector
# semantic similarity fused via RRF. Notes are embedded in the background, so
# search works as soon as the server starts and semantic matches appear
# as each note is embedded (a few minutes for a large vault). Later
# starts re-embed only changed notes.
# Set to false to disable model download and use FTS5 search only.
EMBEDDING_ENABLED=true

# Embedding model for semantic search. The default is trained on English; for a
# vault in another language, see
# https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#search-in-another-language
#   EMBEDDING_MODEL           a Hugging Face model id, owner/name, or
#                             owner/name@commit for one version
#   EMBEDDING_DIMENSIONS      how many dimensions its vectors have
#   EMBEDDING_QUERY_PREFIX    the words it expects before a search (query:)
#   EMBEDDING_PASSAGE_PREFIX  the words it expects before a note (passage:)
# The server puts a space after a prefix, so leave that space out.
# Changing the model, the dimensions or the passage prefix embeds the whole
# vault again at the next start.
# Only takes effect when EMBEDDING_ENABLED=true.
# EMBEDDING_MODEL=Xenova/bge-small-en-v1.5
# EMBEDDING_DIMENSIONS=384
# EMBEDDING_QUERY_PREFIX=
# EMBEDDING_PASSAGE_PREFIX=

# Reranking mode for hybrid search results (default: blended).
# "blended" uses a cross-encoder to refine result ordering with
# position-aware score blending, adding about 0.2 to 2 seconds per
# search on a two-core server.
# "none" skips reranking for lower latency, and suits a vault in another
# language, because the default reranker is trained on English.
# RERANK_MODE only takes effect when EMBEDDING_ENABLED=true.
RERANK_MODE=blended

# Reranker model. The default is trained on English; for a vault in another
# language, see
# https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#rerank-in-another-language
#   RERANKER_MODEL  a Hugging Face model id, owner/name, or
#                   owner/name@commit for one version
#   RERANKER_DTYPE  the precision of the model's weights. q8 downloads
#                   onnx/model_quantized.onnx, and fp32 downloads
#                   onnx/model.onnx. Use fp32 when the model has no
#                   onnx/model_quantized.onnx. Valid values: fp32, fp16, q8,
#                   int8, uint8, q4, bnb4, q4f16.
# RERANKER_MODEL and RERANKER_DTYPE only take effect when RERANK_MODE=blended.
# RERANKER_MODEL=Xenova/ms-marco-MiniLM-L-6-v2
# RERANKER_DTYPE=q8

# Enable or disable the memory layer (default: true).
# Set to false to hide memory tools and skip memory-folder creation.
# MEMORY_DIR still supplies default protected folders and orphan exclusions when false.
MEMORY_ENABLED=true
# Enable or disable file tools — vault_read_file, vault_write_file,
# vault_delete_file, vault_move_file, vault_list_files and, with
# UPLOAD_LINKS_ENABLED, vault_get_upload_link (default: true).
# To keep reading files but turn off writing, deleting and moving them, set
# DISABLED_TOOLS=vault_write_file,vault_delete_file,vault_move_file.
FILE_TOOLS_ENABLED=true
# Hand out one-time upload links (default: false). Set to true to add the
# vault_get_upload_link tool and the PUT /upload address it points to, so an
# agent that can run curl saves a large image, PDF or text file without
# sending its bytes through the conversation. A link writes one file, once,
# within 3 minutes, up to the sizes listed under MAX_FILE_BYTES. A proxy in
# front of the server must pass bodies of those sizes, or you set
# PROXY_MAX_BODY_BYTES (below) to the proxy's limit. A link's one-time code is
# its only credential, so /upload answers without your MCP token.
# Needs the file tools and vault_write_file; read-only mode hides it.
UPLOAD_LINKS_ENABLED=false
# Run the server in read-only mode (default: false).
# Set to true to hide every tool that changes the vault — clients can only
# read and search. The memory folder is not auto-created in this mode.
READONLY_MODE=false
# Hide individual tools by name, comma-separated (default: none hidden).
# Names match the README tools table: https://github.com/aliasunder/vault-cortex#tools
# Subtractive only — it cannot re-enable a tool another setting hides; an
# unknown tool name stops the server at startup so typos surface immediately.
# DISABLED_TOOLS=vault_delete_note,vault_move_note
# Memory folder name in your vault (default: About Me).
MEMORY_DIR=About Me

# Daily notes folder and filename format. Default: read from the vault's
# .obsidian/daily-notes.json, or "Daily Notes" and YYYY-MM-DD when that file
# is missing or unreadable. An empty folder in that file means Obsidian's
# location for new notes. Folder is any vault-relative path (Journal,
# Planner/Daily), or / for the vault root; format takes the same tokens as
# Obsidian's date format setting.
# DAILY_NOTES_FOLDER=Journal
# DAILY_NOTES_FORMAT=YYYY-MM-DD

# Comma-separated folders protected from deletion and moves. Default: MEMORY_DIR plus
# the daily notes folder, read from DAILY_NOTES_FOLDER or .obsidian/daily-notes.json
# (default "Daily Notes"; none when that setting is the vault root or empty).
# When set, replaces the whole default — include the daily notes folder in
# your list if needed.
# PROTECTED_PATHS=About Me,Daily Notes

# Comma-separated folders excluded from orphan detection.
# Default: the daily notes folder, Templates, and MEMORY_DIR.
# DAILY_NOTES_FOLDER wins; otherwise .obsidian/daily-notes.json is reread
# on each query, falling back to "Daily Notes". A vault-root or empty folder
# setting adds no daily folder, so those daily notes remain eligible.
# When set, replaces the whole default — include every folder to keep excluded.
# Set ORPHAN_EXCLUDE_FOLDERS=, to exclude nothing; an empty value uses the defaults.
# Environment changes apply when the container is re-created.
# Obsidian settings apply on the next query; daily-notes.json is read
# directly from your bind-mounted vault.
# ORPHAN_EXCLUDE_FOLDERS=Daily Notes,Templates,About Me

# URL shown in OAuth discovery metadata
# (default: https://github.com/aliasunder/vault-cortex).
# SERVICE_DOCUMENTATION_URL=https://github.com/youruser/your-fork

# Name of this install's container and search-index volume
# (<name>_mcp_data). To run more than one vault on this machine, give each
# install its own INSTANCE_NAME and PORT, with PUBLIC_URL on that port.
# Valid values: two or more lowercase letters, digits, hyphens or underscores,
# starting with a letter or digit.
# Default: vault-cortex
# Set it before the first start. To change it later, stop the container first,
# then change it to a name no other install uses: the install starts on a new,
# empty index volume, and the old one stays until you remove it
# (docker volume rm <old name>_mcp_data).
INSTANCE_NAME=vault-cortex

# Host port to expose (default: 8000).
PORT=8000

# Address on this computer the port is published on (default: 127.0.0.1).
# 127.0.0.1 keeps the server reachable from this machine only. 0.0.0.0 lets
# other devices on your network reach it; leave PUBLIC_URL as it is and have
# them send MCP_AUTH_TOKEN as a bearer token. The steps:
# https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#other-computers-on-your-network
BIND_ADDRESS=127.0.0.1

# These two settings choose the client IP used for OAuth rate limiting and
# logs (defaults shown below). Without the right values, every visitor
# behind a proxy shares one rate-limit budget. TRUST_PROXY_HOPS counts the
# proxies you control that write X-Forwarded-For; TRUST_FORWARDED_HOPS
# counts the ones that write the RFC 7239 Forwarded header
# (https://www.rfc-editor.org/rfc/rfc7239), and 0 ignores that header.
#
#   What sits in front of the server       TRUST_PROXY_HOPS  TRUST_FORWARDED_HOPS  Client IP is
#   Nothing (default)                      0                 0                     the visitor (socket peer)
#   A proxy or tunnel you control that     1                 0                     the visitor (X-Forwarded-For)
#     adds the address each request came
#     from to X-Forwarded-For (Caddy,
#     Cloudflare Tunnel; nginx with
#     proxy_add_x_forwarded_for)
#   A proxy that reports visitors in       0                 1                     the visitor (Forwarded)
#     Forwarded (e.g. AWS API Gateway)
#
# - With TRUST_FORWARDED_HOPS above 0, the Forwarded entry it counts to sets
#   the client IP: an address wins, and unknown or an obfuscated name puts
#   every such client in one shared rate-limit budget. When that entry is
#   missing or neither, or the header is ignored, TRUST_PROXY_HOPS decides.
# - Each setting counts entries back from the end of its header, and a
#   visitor can add entries ahead of them, so count only entries your own
#   proxies write.
# - A CDN in front of AWS API Gateway is the AWS reference deployment's
#   setup; its client-IP steps are in DEPLOY.md, "Refuse clients that skip
#   the CDN" (https://github.com/aliasunder/vault-cortex/blob/main/DEPLOY.md).
# - Block direct access to the server's port, or a visitor who connects
#   directly chooses its own client IP.
# TRUST_PROXY_HOPS=0
# TRUST_FORWARDED_HOPS=0

# Largest request body, in bytes, that the proxy or tunnel in front of the
# server passes on (default: unset, so links take an image or PDF up to
# MAX_FILE_BYTES). Set it when the proxy's limit is below MAX_FILE_BYTES and
# you can't raise it: links then take an image or PDF up to this size, and
# the agent is told that size before it sends. Cloudflare's Free and Pro
# plans stop at 100 MB, so set 100000000 there once MAX_FILE_BYTES is above
# it. A proxy limit under 5 MiB has to be raised instead: a text file's link
# and a large MCP request need up to 5 MiB. 0 or a value that isn't a whole
# number stops the server at startup.
# PROXY_MAX_BODY_BYTES=100000000

# Log verbosity: debug | info | warn | error (default: info).
LOG_LEVEL=info

# Directory for persistent log files inside the container (default: none).
# The container's own log (what \`docker logs\` shows) is always written, but
# Docker discards it whenever the container is re-created — on image updates
# or settings changes. Set a path (e.g. /data/logs) to also write date-stamped
# log files there; the /data volume keeps them.
LOG_DIR=none

# Days to keep log files; cleanup runs at startup and each day (default: 90).
# Use digits only (0 keeps today); invalid values warn and use 90.
# Only applies once LOG_DIR is a path.
# LOG_RETENTION_DAYS=90

# Maximum MB per daily log file (1 MB = 1,000,000 bytes; default: 25).
# Valid values: whole numbers of at least 1, or "none" to disable the cap.
# At the cap, file logging pauses until midnight in TZ (default: UTC).
# The container log continues.
# LOG_MAX_DAILY_MB=25

# Windows users: set this to true. Makes a vault stored on a C: drive work
# through Docker Desktop (switches the file watcher to polling, and note moves,
# file moves and new files to rename-based writes). Only strictly needed when
# your vault is on a C: drive rather than inside WSL2, but harmless to enable
# for any Windows setup.
WINDOWS_MODE=false
`

// sync:local-optional:end

// ┌─────────────────────────────────────────────────────────────────────────┐
// │ GENERATED — do not edit between sync markers.                          │
// │ Source: deploy/remote/.env.example → npm run sync:cli-env-blocks        │
// │ VAULT_PASSWORD is excluded (handled conditionally in buildRemoteEnv).  │
// └─────────────────────────────────────────────────────────────────────────┘
// sync:remote-optional:begin
const REMOTE_OPTIONAL_BLOCK = `# Optional ──────────────────────────────────────────────────
# To change a setting: run "npx vault-cortex@latest configure --dir
# <this folder>", or edit its value here (uncommenting it first if
# needed) and apply with "npx vault-cortex@latest restart --dir
# <this folder>" (plain docker restart does not re-read this file).

# Consent-page secrets for the people who share this vault, one per person
# (default: none). Entries are name:secret, separated by commas.
# "npx vault-cortex@latest member add <name> --dir <this folder>" makes a
# secret: on a CLI install it saves the entry here, and on a Compose install
# it prints the entry to paste. Or make each secret with: openssl rand -hex 32
# A person types their own secret on the consent page in place of
# MCP_AUTH_TOKEN, and their name goes on the server's log lines for that
# connection. Removing or renaming an entry, or changing its secret, ends
# that person's sign-ins once the container is re-created. Everyone still
# has full access to the vault. See
# https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md#sharing-a-vault-with-several-people
# MEMBER_SECRETS=alex:<secret>,sam:<secret>

# Property set to the person's name when someone signed in with a
# member secret creates a note and leaves the property out
# (default: none). Notes they overwrite, and notes created with
# MCP_AUTH_TOKEN, are left as they are. Don't use tags, which Obsidian reads as
# the note's tags.
# AUTHOR_PROPERTY=author

# Let an MCP client sign in with the details its maker publishes at an https
# address (a Client ID Metadata Document) instead of registering with this
# server (default: true). The server downloads those details at each new sign-in.
# Clients already signed in stay connected whether this is true or false. Set to
# false when the server can't reach the internet, or when a sign-in keeps ending
# on a page that says the app's details couldn't be loaded. New sign-ins then
# register the client.
CIMD_ENABLED=true

# Password for the dashboard at <PUBLIC_URL>/dashboard, in place of
# MCP_AUTH_TOKEN (default: none, so MCP_AUTH_TOKEN opens it). Set one to keep
# out a program that holds MCP_AUTH_TOKEN. A program that can read this file
# can read the password too.
# Valid values: 32 or more letters and digits, and not MCP_AUTH_TOKEN or a
# member's secret. With a shorter value, one with a space, or one of those, the
# server doesn't start, and its log names this setting.
# Make one with: openssl rand -hex 32
# A new password signs every browser out of the dashboard, and no app. See
# https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md#vault-cortex-dashboard
# DASHBOARD_PASSWORD=<password>

# The dashboard's page for the signed-in apps. It lists them, signs them out and
# makes entries to add to MEMBER_SECRETS (default: true). Set to false to turn it
# off, and the dashboard with it. Nothing else lists the signed-in apps or signs
# one out.
SIGN_INS_PAGE_ENABLED=true

# Your IANA timezone — affects daily note dates, timestamps, and the {{date}} and
# {{time}} of a note made from a template.
# TZ=America/New_York

# Enable or disable the embedding pipeline (default: true).
# When true, notes are chunked and embedded via a local ONNX model
# (bge-small-en-v1.5 by default) for hybrid search — FTS5 keyword + vector
# semantic similarity fused via RRF. Notes are embedded in the background, so
# search works as soon as the server starts and semantic matches appear
# as each note is embedded (a few minutes for a large vault). Later
# starts re-embed only changed notes.
# Set to false to disable model download and use FTS5 search only.
EMBEDDING_ENABLED=true

# Embedding model for semantic search. The default is trained on English; for a
# vault in another language, see
# https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md#search-in-another-language
#   EMBEDDING_MODEL           a Hugging Face model id, owner/name, or
#                             owner/name@commit for one version
#   EMBEDDING_DIMENSIONS      how many dimensions its vectors have
#   EMBEDDING_QUERY_PREFIX    the words it expects before a search (query:)
#   EMBEDDING_PASSAGE_PREFIX  the words it expects before a note (passage:)
# The server puts a space after a prefix, so leave that space out.
# Changing the model, the dimensions or the passage prefix embeds the whole
# vault again at the next start.
# Only takes effect when EMBEDDING_ENABLED=true.
# EMBEDDING_MODEL=Xenova/bge-small-en-v1.5
# EMBEDDING_DIMENSIONS=384
# EMBEDDING_QUERY_PREFIX=
# EMBEDDING_PASSAGE_PREFIX=

# Reranking mode for hybrid search results (default: blended).
# "blended" uses a cross-encoder to refine result ordering with
# position-aware score blending, adding about 0.2 to 2 seconds per
# search on a two-core server.
# "none" skips reranking for lower latency, and suits a vault in another
# language, because the default reranker is trained on English.
# RERANK_MODE only takes effect when EMBEDDING_ENABLED=true.
RERANK_MODE=blended

# Reranker model. The default is trained on English; for a vault in another
# language, see
# https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md#rerank-in-another-language
#   RERANKER_MODEL  a Hugging Face model id, owner/name, or
#                   owner/name@commit for one version
#   RERANKER_DTYPE  the precision of the model's weights. q8 downloads
#                   onnx/model_quantized.onnx, and fp32 downloads
#                   onnx/model.onnx. Use fp32 when the model has no
#                   onnx/model_quantized.onnx. Valid values: fp32, fp16, q8,
#                   int8, uint8, q4, bnb4, q4f16.
# RERANKER_MODEL and RERANKER_DTYPE only take effect when RERANK_MODE=blended.
# RERANKER_MODEL=Xenova/ms-marco-MiniLM-L-6-v2
# RERANKER_DTYPE=q8

# Windows bind-mount mode (default: false).
# Set to true when your vault is on a Windows drive (Docker Desktop).
# Enables polling for the file watcher and rename-based moves and file
# creation across the Docker Desktop/WSL2 bridge.
WINDOWS_MODE=false

# Largest file vault_read_file will read, in bytes (default: 52428800 = 50 MiB).
# Reading a larger file returns an error instead of content, and a larger PDF
# is found in search by name only. An upload link takes an image or PDF up to
# MAX_FILE_BYTES, or up to PROXY_MAX_BODY_BYTES (below) when that is set and
# lower, and a text file up to the lower of MAX_FILE_BYTES and 5 MiB.
MAX_FILE_BYTES=52428800

# Byte budget for images returned by vault_read_file, in binary bytes before
# base64 encoding (default: 49152 = 48 KiB, sized for Claude Code's response cap).
# Images exceeding the budget are downscaled/recompressed to fit. Raise it for clients
# that accept larger tool responses.
MAX_IMAGE_OUTPUT_BYTES=49152

# Maximum number of PDF pages to render as images when raw: true is set on
# vault_read_file (default: 5). The per-page byte budget is MAX_IMAGE_OUTPUT_BYTES
# divided evenly across the rendered pages. Fewer pages = higher quality each.
MAX_PDF_RENDER_PAGES=5

# Keep earlier versions of notes (default: true).
# Before a connected agent edits, overwrites, moves or deletes a note, or another
# UTF-8 text file up to 5 MiB, the server keeps the text it had, so the agent can
# list the versions and put one back. They are stored in history.db on the
# server's data volume, outside your vault. Set to false to hide the three version
# tools and keep no new versions; the ones already kept still expire on their
# dates.
VERSION_HISTORY_ENABLED=true

# Days a version is kept (default: 30). Whole number, 1 or more. Text you remove
# from a note on purpose stays in its versions this long too. To delete it sooner:
# https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md#version-history
VERSION_HISTORY_RETENTION_DAYS=30

# The most disk space the versions take, in bytes (default: 524288000 = 500 MiB).
# Past it, the oldest versions go first. At least 1048576 (1 MiB).
VERSION_HISTORY_MAX_BYTES=524288000

# Enable or disable the memory layer (default: true).
# Set to false to hide memory tools and skip memory-folder creation.
# MEMORY_DIR still supplies default protected folders and orphan exclusions when false.
MEMORY_ENABLED=true
# Enable or disable file tools — vault_read_file, vault_write_file,
# vault_delete_file, vault_move_file, vault_list_files and, with
# UPLOAD_LINKS_ENABLED, vault_get_upload_link (default: true).
# To keep reading files but turn off writing, deleting and moving them, set
# DISABLED_TOOLS=vault_write_file,vault_delete_file,vault_move_file.
FILE_TOOLS_ENABLED=true
# Hand out one-time upload links (default: false). Set to true to add the
# vault_get_upload_link tool and the PUT /upload address it points to, so an
# agent that can run curl saves a large image, PDF or text file without
# sending its bytes through the conversation. A link writes one file, once,
# within 3 minutes, up to the sizes listed under MAX_FILE_BYTES. A proxy in
# front of the server must pass bodies of those sizes, or you set
# PROXY_MAX_BODY_BYTES (below) to the proxy's limit. A link's one-time code is
# its only credential, so /upload answers without your MCP token.
# Needs the file tools and vault_write_file; read-only mode hides it.
UPLOAD_LINKS_ENABLED=false
# Run the server in read-only mode (default: false).
# Set to true to hide every tool that changes the vault — clients can only
# read and search. The memory folder is not auto-created in this mode.
# Always on when SYNC_MODE is pull-only or mirror-remote.
READONLY_MODE=false
# Hide individual tools by name, comma-separated (default: none hidden).
# Names match the README tools table: https://github.com/aliasunder/vault-cortex#tools
# Subtractive only — it cannot re-enable a tool another setting hides; an
# unknown tool name stops the server at startup so typos surface immediately.
# DISABLED_TOOLS=vault_delete_note,vault_move_note
# Memory folder name in your vault (default: About Me).
MEMORY_DIR=About Me

# Daily notes folder and filename format. Default: read from the vault's
# .obsidian/daily-notes.json, synced to the server via SYNC_CONFIGS below, or
# "Daily Notes" and YYYY-MM-DD when that file is missing or unreadable. An
# empty folder in that file means Obsidian's location for new notes, which
# syncs only when SYNC_CONFIGS includes app; without it, the server uses the
# vault root. Folder is any vault-relative path (Journal, Planner/Daily), or
# / for the vault root; format takes the same tokens as Obsidian's date format
# setting.
# DAILY_NOTES_FOLDER=Journal
# DAILY_NOTES_FORMAT=YYYY-MM-DD

# Comma-separated folders protected from deletion and moves. Default: MEMORY_DIR plus
# the daily notes folder, read from DAILY_NOTES_FOLDER or .obsidian/daily-notes.json
# (default "Daily Notes"; none when that setting is the vault root or empty).
# When set, replaces the whole default — include the daily notes folder in
# your list if needed.
# PROTECTED_PATHS=About Me,Daily Notes

# Comma-separated folders excluded from orphan detection.
# Default: the daily notes folder, Templates, and MEMORY_DIR.
# DAILY_NOTES_FOLDER wins; otherwise .obsidian/daily-notes.json is reread
# on each query, falling back to "Daily Notes". A vault-root or empty folder
# setting adds no daily folder, so those daily notes remain eligible.
# When set, replaces the whole default — include every folder to keep excluded.
# Set ORPHAN_EXCLUDE_FOLDERS=, to exclude nothing; an empty value uses the defaults.
# Environment changes apply when the container is re-created.
# Obsidian settings apply on the next query once daily-notes.json reaches the server.
# ORPHAN_EXCLUDE_FOLDERS=Daily Notes,Templates,About Me

# URL shown in OAuth discovery metadata
# (default: https://github.com/aliasunder/vault-cortex).
# SERVICE_DOCUMENTATION_URL=https://github.com/youruser/your-fork

# Name of this install's container and data volumes
# (<name>_vault_data, <name>_mcp_data and <name>_obsidian_config). To run more
# than one vault on this server, give each install its own INSTANCE_NAME, PORT
# and PUBLIC_URL.
# Valid values: two or more lowercase letters, digits, hyphens or underscores,
# starting with a letter or digit.
# Default: vault-cortex
# Set it before the first start. To change it later, stop the container first,
# then change it to a name no other install uses: the install starts on new,
# empty volumes and downloads the vault again as a new Obsidian Sync device,
# while the old volumes stay until you remove them.
INSTANCE_NAME=vault-cortex

# Host port to expose (default: 8000).
PORT=8000

# Address on this server the port is published on (default: empty). Leave it
# empty to publish on every address, IPv4 and IPv6. Set 127.0.0.1 once a
# tunnel or reverse proxy on this server fronts the MCP server, so clients can
# reach it only through that tunnel or proxy.
BIND_ADDRESS=

# These two settings choose the client IP used for OAuth rate limiting and
# logs (defaults shown below). Without the right values, every visitor
# behind a proxy shares one rate-limit budget. TRUST_PROXY_HOPS counts the
# proxies you control that write X-Forwarded-For; TRUST_FORWARDED_HOPS
# counts the ones that write the RFC 7239 Forwarded header
# (https://www.rfc-editor.org/rfc/rfc7239), and 0 ignores that header.
#
#   What sits in front of the server       TRUST_PROXY_HOPS  TRUST_FORWARDED_HOPS  Client IP is
#   Nothing (default)                      0                 0                     the visitor (socket peer)
#   A proxy or tunnel you control that     1                 0                     the visitor (X-Forwarded-For)
#     adds the address each request came
#     from to X-Forwarded-For (Caddy,
#     Cloudflare Tunnel; nginx with
#     proxy_add_x_forwarded_for)
#   A proxy that reports visitors in       0                 1                     the visitor (Forwarded)
#     Forwarded (e.g. AWS API Gateway)
#
# - With TRUST_FORWARDED_HOPS above 0, the Forwarded entry it counts to sets
#   the client IP: an address wins, and unknown or an obfuscated name puts
#   every such client in one shared rate-limit budget. When that entry is
#   missing or neither, or the header is ignored, TRUST_PROXY_HOPS decides.
# - Each setting counts entries back from the end of its header, and a
#   visitor can add entries ahead of them, so count only entries your own
#   proxies write.
# - A CDN in front of AWS API Gateway is the AWS reference deployment's
#   setup; its client-IP steps are in DEPLOY.md, "Refuse clients that skip
#   the CDN" (https://github.com/aliasunder/vault-cortex/blob/main/DEPLOY.md).
# - Block direct access to the server's port, or a visitor who connects
#   directly chooses its own client IP.
# TRUST_PROXY_HOPS=0
# TRUST_FORWARDED_HOPS=0

# Largest request body, in bytes, that the proxy or tunnel in front of the
# server passes on (default: unset, so links take an image or PDF up to
# MAX_FILE_BYTES). Set it when the proxy's limit is below MAX_FILE_BYTES and
# you can't raise it: links then take an image or PDF up to this size, and
# the agent is told that size before it sends. Cloudflare's Free and Pro
# plans stop at 100 MB, so set 100000000 there once MAX_FILE_BYTES is above
# it. A proxy limit under 5 MiB has to be raised instead: a text file's link
# and a large MCP request need up to 5 MiB. 0 or a value that isn't a whole
# number stops the server at startup.
# PROXY_MAX_BODY_BYTES=100000000

# Log verbosity: debug | info | warn | error (default: info).
LOG_LEVEL=info

# Directory for persistent log files inside the container (default: /data/logs).
# The container's own log (what \`docker logs\` shows) is always written, but
# Docker discards it whenever the container is re-created — on image updates
# or settings changes. Log files under LOG_DIR live on the data volume and
# survive. Set to "none" to keep only the container log.
LOG_DIR=/data/logs

# Days to retain log files; cleanup runs at startup and each day (default: 90).
# Use digits only (0 keeps today); invalid values warn and use 90.
LOG_RETENTION_DAYS=90

# Maximum MB per daily log file (1 MB = 1,000,000 bytes; default: 25).
# Valid values: whole numbers of at least 1, or "none" to disable the cap.
# At the cap, file logging pauses until midnight in TZ (default: UTC).
# The container log continues.
# LOG_MAX_DAILY_MB=25

# User/group IDs for obsidian-sync (default: 1000).
PUID=1000
PGID=1000

# Device name the container reports to Obsidian Sync — labels its changes in the sync log.
DEVICE_NAME=vault-cortex

# Obsidian Sync conflict resolution: merge | conflict (default: merge).
# 'merge' integrates changes automatically; 'conflict' writes a separate conflict file.
CONFLICT_STRATEGY=merge

# Sync direction: bidirectional | pull-only | mirror-remote (default: bidirectional).
# 'pull-only': the server receives changes and never uploads any;
# 'mirror-remote': the same, and Obsidian Sync also undoes any change made to
# the server's copy by hand.
# In both one-way modes, every tool that changes the vault is hidden, whatever
# READONLY_MODE says.
# An invalid value stops the container at boot.
SYNC_MODE=bidirectional

# Folders to leave out of sync, comma-separated — the same list as Obsidian's
# Sync → "Excluded folders". Empty keeps the Sync client's default (nothing excluded).
SYNC_EXCLUDED_FOLDERS=

# Attachment types to sync, comma-separated — the same toggles as Obsidian's
# Sync → "Selective sync".
#   Valid values: image | audio | video | pdf | unsupported
#   Empty (default): image,audio,video,pdf,unsupported; a set value replaces
#   the whole list
# "unsupported" is Obsidian Sync's "Sync all other types": the CSV, JSON, TXT,
# HTML, script and other UTF-8 files Vault Cortex reads and writes, plus
# archives and office files it stores but can't read. SVG syncs as "image",
# and notes, canvases, and bases always sync.
# While this list includes "unsupported", the server uploads these files in
# two-way sync, the ones an agent writes included. Other devices send and
# receive them only with "Sync all other types" turned on in their own Sync
# settings, so turn it on for every device that holds or should receive them.
# To stop syncing them, set SYNC_FILE_TYPES=image,audio,video,pdf; the copies
# already on the server stay.
# A value with an invalid entry is skipped whole, with a warning in the logs,
# and only image,audio,video,pdf sync.
SYNC_FILE_TYPES=

# Obsidian settings categories to sync into the server's .obsidian/ folder
# (default: daily notes and templates settings, community plugin settings such
# as the Tasks plugin's format, and app for the new-note location; "none"
# disables).
# A category only syncs after your desktop pushes it: Obsidian Settings →
# Sync → "Vault configuration sync" (per device). Some community plugins
# keep API keys in their settings — server tools never read .obsidian/,
# but synced settings do live on the server volume. Values: app,
# appearance, appearance-data, hotkey, core-plugin, core-plugin-data,
# community-plugin, community-plugin-data — comma-separated.
SYNC_CONFIGS=core-plugin-data,community-plugin-data,app
`

// sync:remote-optional:end

export const buildLocalEnv = (answers: LocalEnvAnswers): string => {
  assertSingleLineEnvValues({
    MCP_AUTH_TOKEN: answers.mcpAuthToken,
    VAULT_PATH: answers.vaultPath,
  })

  const envContent = `# vault-cortex — local quickstart
# Generated by \`${vaultCortexCommand("init")}\`. Full option reference:
# https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/.env.example

# Required ──────────────────────────────────────────────────

# Bearer token for MCP authentication (auto-generated).
MCP_AUTH_TOKEN=${answers.mcpAuthToken}

# Absolute path to your Obsidian vault on this machine.
VAULT_PATH=${answers.vaultPath}

${LOCAL_OPTIONAL_BLOCK}`

  // WINDOWS_MODE sits inside the block synced from deploy/local/.env.example,
  // so its line is rewritten here instead of interpolated.
  return applyEnvValues(envContent, { WINDOWS_MODE: String(answers.windowsMode) })
}

export const buildRemoteEnv = (answers: RemoteEnvAnswers): string => {
  assertSingleLineEnvValues({
    MCP_AUTH_TOKEN: answers.mcpAuthToken,
    PUBLIC_URL: answers.publicUrl,
    OBSIDIAN_AUTH_TOKEN: answers.obsidianAuthToken,
    VAULT_NAME: answers.vaultName,
    VAULT_PASSWORD: answers.vaultPassword,
  })

  const vaultPasswordLines =
    answers.vaultPassword === undefined
      ? `# Only if your vault has end-to-end encryption enabled.
# VAULT_PASSWORD=`
      : `# Vault end-to-end encryption password.
VAULT_PASSWORD=${answers.vaultPassword}`

  const obsidianTokenComment = answers.obsidianAuthToken
    ? `# Obsidian Sync auth token.`
    : `# Obsidian Sync auth token. Leave empty to sign in on the server's sign-in
# page at your PUBLIC_URL once it starts (over HTTPS), or generate one with:
#   ${vaultCortexCommand("get-sync-token")} --dir <this folder>`

  return `# vault-cortex — remote quickstart (Obsidian Sync)
# Generated by \`${vaultCortexCommand("init")}\`. Full option reference:
# https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/.env.example

# Required ──────────────────────────────────────────────────

# Bearer token for MCP authentication (auto-generated).
MCP_AUTH_TOKEN=${answers.mcpAuthToken}

# Public URL that MCP clients use to reach this server.
# Used as the OAuth issuer URL in discovery metadata and stamped on every
# access token; changing it invalidates connected clients' tokens.
PUBLIC_URL=${answers.publicUrl}

${obsidianTokenComment}
OBSIDIAN_AUTH_TOKEN=${answers.obsidianAuthToken ?? ""}

# Exact name of your Obsidian vault (case-sensitive).
VAULT_NAME=${answers.vaultName}

${vaultPasswordLines}

${REMOTE_OPTIONAL_BLOCK}`
}
